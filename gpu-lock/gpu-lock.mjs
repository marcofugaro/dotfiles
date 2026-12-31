#!/usr/bin/env node
/**
 * Machine-wide GPU lock: runs a command once no other node-webgpu run holds the GPU, so the sessions, agents and
 * worktrees sharing this machine never overlap on it.
 *
 *   gpu-lock npm test
 *   GPU_LOCK_TIMEOUT_MIN=90 gpu-lock sh -c 'npm run test:fem && npm run test:grains'
 *   gpu-lock --first node render.mjs
 *   gpu-lock --last node bake.mjs
 *   gpu-lock -- npm test -- --watch=false   # a command with its own -- needs one before it
 *
 * Installed by setup.sh as /usr/local/lib/gpu-lock/gpu-lock.mjs and run as `gpu-lock`; each repo's scripts/gpu-lock.js
 * loads it.
 *
 * The lock is an atomic mkdir of /tmp/gpu-lock/gpu.lock; waiters queue in /tmp/gpu-lock/queue and get it in arrival
 * order, those started with --first ahead of all the others and those started with --last behind them, even behind
 * ones that arrive later; the run holding the lock is never stopped. A lock is
 * taken over only once its owner and every process of its command have exited, never by age. The command leads its own
 * process group, which is killed after GPU_LOCK_TIMEOUT_MIN minutes (default 60, 0 for no limit). A gpu-lock nested
 * inside the command runs its own command directly. The exit code is the command's.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'

const DIR = '/tmp/gpu-lock'
const LOCK = `${DIR}/gpu.lock`
const QUEUE = `${DIR}/queue`
const POLL_MS = 2000
const REPORT_MS = 30000
const HEARTBEAT_MS = 60000
const KILL_GRACE_MS = 5000
// Waiters rewrite their ticket every poll, so an older ticket belongs to a waiter that is gone.
const TICKET_STALE_MS = 30000
// A lock without an owner file for this long was left by an owner that died while taking it.
const OWNERLESS_STALE_MS = 60000
const TIMEOUT_MS = Number(process.env.GPU_LOCK_TIMEOUT_MIN ?? 60) * 60 * 1000

const args = process.argv.slice(2)
// Every lock script serves tickets in name order and reads the pid after the dash; '+' sorts before any digit, '~'
// after.
const rank = args[0] === '--first' ? '+' : args[0] === '--last' ? '~' : '0'
if (rank !== '0') args.shift()
const sep = args.indexOf('--')
const command = sep >= 0 ? args.slice(sep + 1) : args
if (command.length === 0) {
  console.error('usage: gpu-lock [--first | --last] [--] <command> [args...]')
  process.exit(2)
}

// A negative pid tests a whole process group.
const alive = (pid) => {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

const read = (file) => {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

const ownerPid = () => read(`${LOCK}/owner`).split(' ')[0]

if (process.env.GPU_LOCK_HELD && process.env.GPU_LOCK_HELD === ownerPid()) {
  process.exit(spawnSync(command[0], command.slice(1), { stdio: 'inherit' }).status ?? 1)
}

const ticketName = `${rank}${String(Date.now()).padStart(14, '0')}-${process.pid}`
const ticket = `${QUEUE}/${ticketName}`
let held = false
let child = null
let stopping = false

const release = () => {
  try {
    rmSync(ticket, { force: true })
    if (held) rmSync(LOCK, { recursive: true, force: true })
  } catch {}
  held = false
}
process.on('exit', release)

// Live tickets queued before this one; dead ones are cleared on the way.
const ahead = () => {
  let count = 0
  for (const name of readdirSync(QUEUE).sort()) {
    if (name === ticketName) break
    const file = `${QUEUE}/${name}`
    try {
      if (alive(Number(name.split('-')[1])) && Date.now() - statSync(file).mtimeMs < TICKET_STALE_MS) count++
      else rmSync(file, { force: true })
    } catch {}
  }
  return count
}

const abandoned = () => {
  if (!read(`${LOCK}/owner`)) return Date.now() - statSync(LOCK).mtimeMs > OWNERLESS_STALE_MS
  return !alive(Number(ownerPid())) && !alive(-Number(read(`${LOCK}/group`)))
}

const tryAcquire = () => {
  writeFileSync(ticket, `${command.join(' ')}\n`)
  if (ahead() > 0) return false
  try {
    mkdirSync(LOCK)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    try {
      if (abandoned()) {
        console.error(`[gpu-lock] taking over an abandoned lock: ${read(`${LOCK}/owner`)}`)
        rmSync(LOCK, { recursive: true, force: true })
      }
    } catch {}
    return false
  }
  held = true
  writeFileSync(`${LOCK}/owner`, `${process.pid} ${new Date().toISOString()} ${command.join(' ')}\n`)
  rmSync(ticket, { force: true })
  return true
}

const signalGroup = (signal) => {
  try {
    process.kill(-child.pid, signal)
  } catch {}
}

const stop = (signal) => {
  stopping = true
  signalGroup(signal)
  setTimeout(() => signalGroup('SIGKILL'), KILL_GRACE_MS).unref()
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    if (!child) process.exit(130)
    stop(signal)
  })
}

mkdirSync(QUEUE, { recursive: true })
const start = Date.now()
let lastReport = start
while (!tryAcquire()) {
  await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  if (Date.now() - lastReport >= REPORT_MS) {
    lastReport = Date.now()
    const holder = read(`${LOCK}/owner`).split(/\s+/).slice(2).join(' ').slice(0, 160)
    const waited = Math.round((lastReport - start) / 1000)
    console.error(`[gpu-lock] waiting ${waited} s, ${ahead()} ahead in the queue; held by: ${holder}`)
  }
}
const waited = Math.round((Date.now() - start) / 1000)
if (waited > 0) console.error(`[gpu-lock] acquired after ${waited} s`)

// The lock's mtime stays fresh for lock scripts that take a lock over by its age.
setInterval(() => {
  try {
    writeFileSync(`${LOCK}/heartbeat`, '')
    rmSync(`${LOCK}/heartbeat`)
  } catch {}
}, HEARTBEAT_MS).unref()

if (TIMEOUT_MS > 0) {
  setTimeout(() => {
    console.error(`[gpu-lock] the command ran for ${TIMEOUT_MS / 60000} min; killing it`)
    stop('SIGTERM')
  }, TIMEOUT_MS).unref()
}

// Leading its own process group lets a signal reach everything the command started.
child = spawn(command[0], command.slice(1), {
  stdio: 'inherit',
  detached: true,
  env: { ...process.env, GPU_LOCK_HELD: String(process.pid) },
})
if (child.pid) writeFileSync(`${LOCK}/group`, String(child.pid))
child.on('error', (error) => {
  console.error(`[gpu-lock] ${error.message}`)
  process.exit(127)
})
child.on('exit', (code) => {
  // Nothing a stopped command started keeps the GPU once the lock is released.
  if (stopping) signalGroup('SIGKILL')
  process.exit(code ?? 1)
})

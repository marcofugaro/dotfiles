// The index of the dev servers on the ports tailscale serve publishes: each one's repo, screenshot, link and
// console, and the repos of ~/Code whose dev server is stopped, to start them. It also keeps the tabs to chats and shells, moving a dev server or long job opened in the tmux session main
// to the session servers. mini-up.sh runs it as agent in the window index of the session servers, and tailscale serve publishes it at
// https://<mini>:5000. Node only, no packages.
import { createServer } from 'node:http'
import { execFile, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'

const PORT = Number(process.env.PORT) || 5000
// The dev servers' ports, as setup-mac-mini.sh publishes them
const FIRST = 5173
const LAST = 5199
const PORTS = Array.from({ length: LAST - FIRST + 1 }, (_, i) => FIRST + i)

// Screenshots are taken while someone has the page open, one per turn on the GPU, each this long after the app loads.
// Each is kept as a file named after its repo, worktree and page, and taken again only when asked, or this long after
// it failed
const SHOT_WAIT = 4000
const SHOT_RETRY = 5 * 60_000
const VIEWER_GONE = 60_000
const SHOTS = join(homedir(), '.cache/servers-index')
// How many times each repo or worktree was opened from the index, and the counts the day started with, which order the
// list so it changes once a day
const VISITS = join(SHOTS, 'visits.json')
const CODE = join(homedir(), 'Code')

// The windows of the dev servers listed last, the only ones whose console the page shows
let consoles = new Set()
const pages = new Map()
// port → its screenshot's file, as listed last
let files = new Map()
// port → its name in the visits, as listed last
let names = new Map()
// files to take again, and when each last failed
const retakes = new Set()
const failed = new Map()
let viewed = 0
// the screenshot under way: { file, taking }, waiting for the GPU until taking
let shooting = null
// The stopped repos listed last, the only ones the page can start, and those whose window is being opened
let startable = new Set()
const opening = new Set()
// repo → the last output of its dev server, when it exited with an error
const failures = new Map()

// A command's output, empty when it fails; lsof exits 1 when part of what it's asked for is missing
function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 3000 }, (error, stdout) => resolve(stdout ?? ''))
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// lsof -F output as pid → value of the field
function fields(out, field) {
  const values = new Map()
  let pid
  for (const line of out.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1))
    else if (line[0] === field) values.set(pid, line.slice(1))
  }
  return values
}

// Whether something takes connections on the port, whoever runs it
function listening(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port, timeout: 500 })
    const done = (up) => {
      socket.destroy()
      resolve(up)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
  })
}

// port → pid of this user's process listening on it
async function listeners() {
  const out = await run('lsof', ['-nP', `-iTCP:${FIRST}-${LAST}`, '-sTCP:LISTEN', '-Fpn'])
  const ports = new Map()
  let pid
  for (const line of out.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1))
    else if (line[0] === 'n') ports.set(Number(line.slice(line.lastIndexOf(':') + 1)), pid)
  }
  return ports
}

// pid → the tmux window it runs in, found through its parents
async function windows(pids) {
  const panes = new Map()
  const format = '#{pane_pid}\t#{window_id}\t#{window_name}\t#{session_name}\t#{session_group}\t#{pane_start_command}'
  for (const line of (await run('tmux', ['list-panes', '-a', '-F', format])).split('\n')) {
    const [pid, id, name, session, group, ...command] = line.split('\t')
    if (id) panes.set(Number(pid), { id, name, session, group, command: command.join('\t') })
  }
  const parents = new Map()
  for (const line of (await run('ps', ['-A', '-o', 'pid=,ppid='])).split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (pid) parents.set(pid, ppid)
  }
  const found = new Map()
  for (const pid of pids) {
    for (let p = pid; p > 1; p = parents.get(p)) {
      if (panes.has(p)) {
        found.set(pid, panes.get(p))
        break
      }
    }
  }
  return found
}

// The <title> of a page, '' without one, null when it doesn't load
async function titleOf(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) })
    if (!response.ok) return null
    const match = /<title[^>]*>([^<]*)<\/title>/i.exec(await response.text())
    return match ? decode(match[1].trim()) : ''
  } catch {
    return null
  }
}

// The path of the page a server shows, kept for 15 seconds: its root, or the repo's docs/ or website/ when the root
// lists the repo's files, as serve does
async function page(port) {
  const kept = pages.get(port)
  if (kept && Date.now() - kept.time < 15000) return kept.path
  let path = '/'
  const title = (await titleOf(`http://127.0.0.1:${port}/`)) ?? ''
  if (/^(Files within|Index of|Directory listing for) /.test(title)) {
    for (const dir of ['/docs/', '/website/']) {
      if ((await titleOf(`http://127.0.0.1:${port}${dir}`)) !== null) {
        path = dir
        break
      }
    }
  }
  pages.set(port, { path, time: Date.now() })
  return path
}

function decode(html) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return html.replace(/&(#x?[\da-f]+|\w+);/gi, (entity, code) =>
    code[0] === '#'
      ? String.fromCodePoint(parseInt(code.slice(code[1] === 'x' ? 2 : 1), code[1] === 'x' ? 16 : 10))
      : (entities[code.toLowerCase()] ?? entity),
  )
}

// The repo a server runs in, and its worktree if it runs in one
function describe(cwd) {
  const worktree = /^(.*)\/\.claude\/worktrees\/([^/]+)/.exec(cwd)
  return worktree ? { repo: basename(worktree[1]), worktree: worktree[2] } : { repo: basename(cwd) }
}

// A command that starts Claude or Codex, as tmux quotes it
const CHAT = /^["']?(\S*\/)?(claude|codex)(["'\s]|$)/

// The tabs keep chats and shells: windows in main whose panes were all started with another command, like a dev server
// or a long job, move to the session servers. What a chat runs in its own window stays.
async function tidy() {
  const format = '#{window_id}\t#{window_name}\t#{session_name}\t#{session_group}\t#{pane_start_command}'
  const tmux = new Map()
  for (const line of (await run('tmux', ['list-panes', '-a', '-F', format])).split('\n')) {
    const [id, name, session, group, ...command] = line.split('\t')
    if (!id || (session !== 'main' && group !== 'main')) continue
    const window = tmux.get(id) ?? { name, commands: new Set() }
    window.commands.add(command.join('\t'))
    tmux.set(id, window)
  }
  for (const [id, { name, commands }] of tmux) {
    if ([...commands].some((command) => !command || CHAT.test(command))) continue
    await run('tmux', ['move-window', '-d', '-s', id, '-t', '=servers:'])
    console.log(`Moved ${name} out of the tabs`)
  }
}

// The windows of the session servers
async function serverWindows() {
  const out = await run('tmux', ['list-windows', '-t', '=servers', '-F', '#{window_id}\t#{pane_dead}\t#{window_name}'])
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, dead, ...name] = line.split('\t')
      return { id, dead: dead === '1', name: name.join('\t') }
    })
}

const capture = (window) => run('tmux', ['capture-pane', '-p', '-J', '-t', window, '-S', '-300'])

// Starts a repo's dev server in a window named after it, which stays when it fails until reap keeps its output
async function start(repo) {
  if (opening.has(repo)) return
  opening.add(repo)
  try {
    if ((await serverWindows()).some(({ name, dead }) => name === repo && !dead)) return
    failures.delete(repo)
    const args = ['new-window', '-d', '-P', '-F', '#{window_id}', '-t', '=servers:', '-n', repo]
    const id = (await run('tmux', [...args, '-c', join(CODE, repo), 'npm run dev'])).trim()
    if (!id) throw new Error(`tmux didn't open a window for ${repo}`)
    await run('tmux', ['set-option', '-w', '-t', id, 'remain-on-exit', 'failed'])
  } finally {
    opening.delete(repo)
  }
}

// Closes the windows of the dev servers that failed, keeping their output for the page
async function reap() {
  for (const { id, dead, name } of await serverWindows()) {
    if (!dead) continue
    failures.set(name, (await capture(id)).replace(/\n{3,}/g, '\n\n').trimEnd())
    await run('tmux', ['kill-window', '-t', id])
  }
}

async function keepTidy() {
  await reap().catch((error) => console.error(error))
  await tidy().catch((error) => console.error(error))
  setTimeout(keepTidy, 5000)
}

// The GPU lock the repos' gpu-lock scripts share. A screenshot waits its turn in their queue, as they do, and holds the
// lock for one screenshot, so a GPU test never waits for more than one
const GPU = '/tmp/gpu-lock'
const GPU_LOCK = `${GPU}/gpu.lock`
const GPU_QUEUE = `${GPU}/queue`

function alive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

const readOr = (file, fallback = '') => {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return fallback
  }
}

// Whether a ticket queued before this one is live: its waiter lives and rewrites it every few seconds
function ahead(ticket) {
  return readdirSync(GPU_QUEUE)
    .filter((name) => name < ticket)
    .some((name) => {
      try {
        const fresh = Date.now() - statSync(`${GPU_QUEUE}/${name}`).mtimeMs < 30_000
        return fresh && alive(Number(name.split('-')[1]))
      } catch {
        return false
      }
    })
}

// A lock whose owner and command have exited, or that never got an owner
function abandoned() {
  const owner = readOr(`${GPU_LOCK}/owner`)
  if (!owner) return Date.now() - statSync(GPU_LOCK).mtimeMs > 60_000
  return !alive(Number(owner.split(' ')[0])) && !alive(-Number(readOr(`${GPU_LOCK}/group`)))
}

// Takes the lock once the tickets ahead are served; false once nobody has the page open
async function takeGpu() {
  const ticket = `${String(Date.now()).padStart(15, '0')}-${process.pid}`
  try {
    for (const dir of [GPU, GPU_QUEUE]) {
      try {
        mkdirSync(dir)
        chmodSync(dir, 0o1777)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    while (Date.now() - viewed < VIEWER_GONE) {
      writeFileSync(`${GPU_QUEUE}/${ticket}`, 'servers-index screenshot\n')
      if (!ahead(ticket)) {
        try {
          mkdirSync(GPU_LOCK)
          writeFileSync(`${GPU_LOCK}/owner`, `${process.pid} ${new Date().toISOString()} servers-index screenshot\n`)
          return true
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
          try {
            if (abandoned()) rmSync(GPU_LOCK, { recursive: true, force: true })
          } catch {}
        }
      }
      await sleep(2000)
    }
    return false
  } catch (error) {
    console.error(`No GPU lock: ${error.message}`)
    return false
  } finally {
    try {
      rmSync(`${GPU_QUEUE}/${ticket}`, { force: true })
    } catch {}
  }
}

function releaseGpu() {
  try {
    if (Number(readFileSync(`${GPU_LOCK}/owner`, 'utf8').split(' ')[0]) === process.pid) {
      rmSync(GPU_LOCK, { recursive: true, force: true })
    }
  } catch {}
}
process.on('exit', () => {
  releaseGpu()
  try {
    for (const name of readdirSync(GPU_QUEUE)) {
      if (name.endsWith(`-${process.pid}`)) rmSync(`${GPU_QUEUE}/${name}`)
    }
  } catch {}
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit())

// The newest headless Chrome that puppeteer downloaded for the repos
function chrome() {
  if (process.env.CHROME) return process.env.CHROME
  const dir = join(homedir(), '.cache/puppeteer/chrome-headless-shell')
  try {
    const versions = readdirSync(dir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const version of versions) {
      const bin = join(dir, version, 'chrome-headless-shell-mac-arm64/chrome-headless-shell')
      if (existsSync(bin)) return bin
    }
  } catch {}
}

// A minimal Chrome DevTools Protocol client over Node's WebSocket
async function devtools(url) {
  const socket = new WebSocket(url)
  const pending = new Map()
  const events = new Map()
  let id = 0
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    if (message.id) {
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    } else {
      events.get(message.method)?.(message.params)
    }
  }
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = () => reject(new Error('DevTools connection failed'))
  })
  return {
    send: (method, params = {}) =>
      new Promise((resolve, reject) => {
        pending.set(++id, { resolve, reject })
        socket.send(JSON.stringify({ id, method, params }))
      }),
    next: (method) => new Promise((resolve) => events.set(method, resolve)),
    close: () => socket.close(),
  }
}

// A WebP of the page at 1280×800, rendered on the GPU as the repos' screenshot scripts do
async function screenshot(url) {
  const bin = chrome()
  if (!bin) throw new Error('no headless Chrome in ~/.cache/puppeteer')
  const profile = mkdtempSync(join(tmpdir(), 'servers-index-'))
  const browser = spawn(
    bin,
    [
      '--headless',
      '--use-angle=metal',
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      '--hide-scrollbars',
      '--mute-audio',
      '--no-first-run',
      '--use-mock-keychain',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--window-size=1280,800',
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  const exited = new Promise((resolve) => browser.once('exit', resolve))
  const killer = setTimeout(() => browser.kill('SIGKILL'), 45_000)
  let tab
  try {
    let devtoolsPort
    for (let i = 0; i < 100 && !devtoolsPort; i++) {
      await sleep(100)
      try {
        devtoolsPort = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0])
      } catch {}
    }
    if (!devtoolsPort) throw new Error("headless Chrome didn't start")
    const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json()
    tab = await devtools(targets.find((target) => target.type === 'page').webSocketDebuggerUrl)
    await tab.send('Page.enable')
    const loaded = tab.next('Page.loadEventFired')
    const { errorText } = await tab.send('Page.navigate', { url })
    if (errorText) throw new Error(errorText)
    await Promise.race([loaded, sleep(15000)])
    await sleep(SHOT_WAIT)
    const { data } = await tab.send('Page.captureScreenshot', { format: 'webp', quality: 80 })
    return Buffer.from(data, 'base64')
  } finally {
    tab?.close()
    clearTimeout(killer)
    browser.kill()
    await Promise.race([exited, sleep(5000)])
    rmSync(profile, { recursive: true, force: true })
  }
}

// The file a server's screenshot is kept in: its repo, worktree and page, or its port when its repo is unknown
function shotFile({ port, repo, worktree, path }) {
  const parts = repo ? [repo, worktree, path.replace(/^\/+|\/+$/g, '')] : [`port-${port}`]
  return `${parts.filter(Boolean).join('--').replace(/[^\w.-]/g, '_')}.webp`
}

function shotTime(file) {
  try {
    return Math.round(statSync(join(SHOTS, file)).mtimeMs)
  } catch {
    return null
  }
}

// Takes a screenshot that's missing or asked for, after waiting for the GPU, while someone has the page open
async function shoot(list) {
  if (shooting || Date.now() - viewed > VIEWER_GONE) return
  const due = list.find(
    (server) =>
      server.up &&
      (retakes.has(server.file) || (!server.shot && !(Date.now() - (failed.get(server.file) ?? 0) < SHOT_RETRY))),
  )
  if (!due) return
  shooting = { file: due.file, taking: false }
  try {
    if (!(await takeGpu())) return
    try {
      // the port may have changed hands while waiting
      if ((await listeners()).get(due.port) !== due.pid || !(await listening(due.port))) return
      shooting.taking = true
      const image = await screenshot(`http://127.0.0.1:${due.port}${due.path}`)
      mkdirSync(SHOTS, { recursive: true })
      writeFileSync(join(SHOTS, `.${due.file}`), image)
      renameSync(join(SHOTS, `.${due.file}`), join(SHOTS, due.file))
      retakes.delete(due.file)
      failed.delete(due.file)
    } finally {
      releaseGpu()
    }
  } catch (error) {
    retakes.delete(due.file)
    failed.set(due.file, Date.now())
    console.error(`No screenshot of :${due.port}: ${error.message}`)
  } finally {
    shooting = null
  }
}

const visitName = ({ port, repo, worktree }) => (repo ? [repo, worktree].filter(Boolean).join('/') : `port-${port}`)

function saveVisits(visits) {
  mkdirSync(SHOTS, { recursive: true })
  writeFileSync(`${VISITS}.new`, JSON.stringify(visits, null, 2) + '\n')
  renameSync(`${VISITS}.new`, VISITS)
}

function readVisits() {
  let visits
  try {
    visits = JSON.parse(readFileSync(VISITS, 'utf8'))
  } catch {
    visits = { counts: {} }
  }
  const day = new Date().toDateString()
  if (visits.day !== day) {
    visits = { day, ranking: { ...visits.counts }, counts: visits.counts }
    saveVisits(visits)
  }
  return visits
}

function countVisit(name) {
  const visits = readVisits()
  visits.counts[name] = (visits.counts[name] ?? 0) + 1
  saveVisits(visits)
}

// The repos of ~/Code with a dev script, without links and git worktrees, and the port the script names if it's one the
// index doesn't cover
function projects() {
  const found = []
  for (const entry of readdirSync(CODE, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    try {
      const dir = join(CODE, entry.name)
      const { dev } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts
      if (!dev || !statSync(join(dir, '.git')).isDirectory()) continue
      const port = Number(/(?:\bPORT=|\s(?:-p|-l|--port|--listen)[ =])(?:\S*:)?(\d{4,5})\b/.exec(dev)?.[1])
      found.push({ repo: entry.name, otherPort: port && !PORTS.includes(port) ? port : undefined })
    } catch {}
  }
  return found
}

// The repos whose dev server isn't among the running ones, in the same order as them
async function stopped(running) {
  const up = new Set(running.filter((server) => !server.worktree).map((server) => server.repo))
  const tmux = await serverWindows()
  const { ranking } = readVisits()
  const list = projects()
    .filter(({ repo }) => !up.has(repo))
    .map(({ repo, otherPort }) => {
      const window = tmux.find(({ name, dead }) => name === repo && !dead)?.id
      const file = ['/', '/docs/', '/website/'].map((path) => shotFile({ repo, path })).find(shotTime)
      return {
        repo,
        otherPort,
        window,
        starting: Boolean(window) || opening.has(repo),
        failed: failures.has(repo),
        shot: file ? `shot/${file}?t=${shotTime(file)}` : null,
      }
    })
  startable = new Set(list.filter((project) => !project.otherPort).map((project) => project.repo))
  for (const { window } of list) if (window) consoles.add(window)
  return list.sort((a, b) => (ranking[b.repo] ?? 0) - (ranking[a.repo] ?? 0) || a.repo.localeCompare(b.repo))
}

// The ports' servers, the most visited before today first, then by port
async function servers() {
  const [ports, up] = await Promise.all([listeners(), Promise.all(PORTS.map(listening))])
  const pids = [...new Set(ports.values())]
  const folders = pids.length ? run('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fn']) : ''
  const [cwds, tmux] = await Promise.all([Promise.resolve(folders).then((out) => fields(out, 'n')), windows(pids)])
  const list = await Promise.all(
    PORTS.map(async (port, i) => {
      if (!up[i]) return { port, up: false }
      const pid = ports.get(port)
      const cwd = cwds.get(pid)
      const window = tmux.get(pid)
      const server = {
        port,
        up: true,
        pid,
        ...(cwd ? describe(cwd) : { repo: window?.name }),
        path: await page(port),
        window: window?.session === 'servers' ? window.id : undefined,
      }
      server.file = shotFile(server)
      const time = shotTime(server.file)
      server.shot = time ? `shot/${server.file}?t=${time}` : null
      server.shooting = shooting?.file === server.file ? (shooting.taking ? 'taking' : 'waiting') : null
      server.retaking = retakes.has(server.file)
      return server
    }),
  )
  consoles = new Set(list.map((server) => server.window).filter(Boolean))
  const running = list.filter((server) => server.up)
  files = new Map(running.map((server) => [server.port, server.file]))
  names = new Map(running.map((server) => [server.port, visitName(server)]))
  const { ranking } = readVisits()
  const count = (server) => ranking[names.get(server.port)] ?? 0
  return list.sort((a, b) => count(b) - count(a) || a.port - b.port)
}

function send(response, status, type, body) {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
  response.end(body)
}

createServer(async (request, response) => {
  // Only the addresses it's opened at, so another site can't reach it by pointing its name at 127.0.0.1
  const host = (request.headers.host ?? '').replace(/:\d+$/, '')
  if (!/^(localhost|127\.0\.0\.1|\[::1\]|[\w-]+\.[\w-]+\.ts\.net)$/.test(host)) {
    return send(response, 403, 'text/plain', 'Unknown host\n')
  }
  const url = new URL(request.url, 'http://localhost')
  try {
    if (url.pathname === '/') return send(response, 200, 'text/html; charset=utf-8', PAGE)
    if (url.pathname === '/servers.json') {
      const list = await servers()
      viewed = Date.now()
      shoot(list)
      return send(response, 200, 'application/json', JSON.stringify({ servers: list, stopped: await stopped(list.filter((server) => server.up)) }))
    }
    const starts = /^\/start\/([^/]+)$/.exec(url.pathname)
    if (starts && request.method === 'POST') {
      // It runs a command, so only from the index's own page
      if (request.headers.origin !== undefined && new URL(request.headers.origin).host !== request.headers.host) {
        return send(response, 403, 'text/plain', 'Not from this page\n')
      }
      const repo = decodeURIComponent(starts[1])
      if (!startable.has(repo)) return send(response, 404, 'text/plain', 'No such stopped dev server\n')
      await start(repo)
      return send(response, 202, 'text/plain', 'Starting\n')
    }
    const shot = /^\/shot\/([\w-][\w.-]*\.webp)$/.exec(url.pathname)
    if (shot) {
      let image
      try {
        image = readFileSync(join(SHOTS, shot[1]))
      } catch {
        return send(response, 404, 'text/plain', 'No screenshot\n')
      }
      response.writeHead(200, { 'Content-Type': 'image/webp', 'Cache-Control': 'max-age=31536000, immutable' })
      return response.end(image)
    }
    const retake = /^\/retake\/(\d+)$/.exec(url.pathname)
    if (retake && request.method === 'POST') {
      const file = files.get(Number(retake[1]))
      if (!file) return send(response, 404, 'text/plain', 'No such dev server\n')
      retakes.add(file)
      failed.delete(file)
      return send(response, 202, 'text/plain', 'Retaking\n')
    }
    const visit = /^\/visit\/(\d+)$/.exec(url.pathname)
    if (visit && request.method === 'POST') {
      const name = names.get(Number(visit[1]))
      if (!name) return send(response, 404, 'text/plain', 'No such dev server\n')
      countVisit(name)
      return send(response, 202, 'text/plain', 'Counted\n')
    }
    if (url.pathname === '/console') {
      const failure = failures.get(url.searchParams.get('failed'))
      if (failure !== undefined) return send(response, 200, 'text/plain; charset=utf-8', failure + '\n')
      const window = url.searchParams.get('window')
      if (!consoles.has(window)) return send(response, 404, 'text/plain', 'No such dev server\n')
      const out = await capture(window)
      return send(response, 200, 'text/plain; charset=utf-8', out.trimEnd() + '\n')
    }
    send(response, 404, 'text/plain', 'Not found\n')
  } catch (error) {
    send(response, 500, 'text/plain', `${error}\n`)
  }
}).listen(PORT, '127.0.0.1', () => console.log(`The dev servers' index is at http://localhost:${PORT}`))

keepTidy()

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#04080c">
<title>dev servers</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%2304080c'/%3E%3Cpath d='M3 4l4 4-4 4' stroke='%235eead4' stroke-width='2' fill='none'/%3E%3Cpath d='M8 12h5' stroke='%23a5b4fc' stroke-width='2'/%3E%3C/svg%3E">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;700&display=swap">
<style>
  /* webgpu-trace's theme: a dark blue CRT, JetBrains Mono, a teal → cyan → indigo → fuchsia ink */
  :root {
    --bg: #04080c;
    --bg-deep: #020405;
    --bg-glow: #07121a;
    --card: #061018;
    --line: rgba(94, 234, 212, 0.14);
    --line-strong: rgba(94, 234, 212, 0.32);
    --text: #d7e3ea;
    --bright: #ccfbf1;
    --muted: #94a3b8;
    --faint: #6f8191;
    --teal: #5eead4;
    --teal-deep: #2dd4bf;
    --ink: linear-gradient(90deg, #ccfbf1, #5eead4 20%, #67e8f9 40%, #a5b4fc 60%, #f0abfc 80%, #ccfbf1);
    --mono: 'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, 'Roboto Mono', monospace;
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  ::selection { background: rgba(94, 234, 212, 0.28); color: var(--bright); }
  html { background: var(--bg-deep); }
  body {
    margin: 0;
    min-height: 100vh;
    background:
      radial-gradient(ellipse 80% 60% at 50% 0%, var(--bg-glow) 0%, transparent 70%),
      radial-gradient(ellipse 60% 50% at 50% 100%, rgba(129, 140, 248, 0.05) 0%, transparent 70%), var(--bg);
    color: var(--text);
    font: 14px/1.5 var(--mono);
    font-variant-ligatures: none;
    -webkit-text-size-adjust: 100%;
  }
  main { max-width: 1240px; margin: 0 auto; padding: 24px 16px 48px; }
  header { margin-bottom: 24px; }
  h1 {
    margin: 0;
    font-size: clamp(24px, 5vw, 32px);
    line-height: 1.2;
    font-weight: 700;
    width: fit-content;
    background: var(--ink);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  h1::before { content: '$ '; }
  .status { margin: 0; color: var(--muted); }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr));
    gap: 16px;
    align-items: start;
  }
  .server {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 8px;
    overflow: hidden;
    transition: border-color 0.15s, box-shadow 0.15s;
  }
  .server:hover { border-color: var(--line-strong); box-shadow: 0 0 18px rgba(45, 212, 191, 0.12); }
  .shot {
    display: block;
    position: relative;
    aspect-ratio: 16 / 10;
    background: var(--bg-deep);
    border-bottom: 1px solid var(--line);
  }
  .shot img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top; }
  .shot span {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: var(--faint);
  }
  .shot span.badge {
    inset: 8px 8px auto auto;
    display: block;
    padding: 2px 8px;
    border: 1px solid var(--line-strong);
    border-radius: 4px;
    background: rgba(2, 4, 5, 0.8);
    color: var(--teal);
    font-size: 12px;
  }
  .server { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
  .server .console { -webkit-user-select: text; user-select: text; }
  .menu {
    position: fixed;
    z-index: 10;
    min-width: 200px;
    padding: 4px;
    background: var(--card);
    border: 1px solid var(--line-strong);
    border-radius: 6px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5), 0 0 18px rgba(45, 212, 191, 0.08);
  }
  .menu button {
    display: block;
    width: 100%;
    padding: 8px 12px;
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--text);
    font: inherit;
    text-align: left;
    white-space: nowrap;
    cursor: pointer;
  }
  .menu button:hover, .menu button:focus-visible { outline: none; background: rgba(94, 234, 212, 0.1); color: var(--bright); }
  .menu button:disabled { background: none; color: var(--faint); cursor: default; }
  .menu hr { margin: 4px 0; border: 0; border-top: 1px solid var(--line); }
  @media (pointer: coarse) { .menu button { padding: 12px 16px; } }
  .bar { display: flex; align-items: center; gap: 12px; padding: 12px; }
  .name {
    flex: 1;
    min-width: 0;
    color: var(--text);
    font-weight: 700;
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .name::before { content: '● '; color: var(--teal); text-shadow: 0 0 8px rgba(45, 212, 191, 0.6); }
  .name:hover, .name:focus-visible { color: var(--bright); text-decoration: underline; }
  .worktree { color: var(--muted); font-weight: 400; }
  .port {
    flex: none;
    padding: 0 8px;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: rgba(94, 234, 212, 0.06);
    color: var(--teal);
    text-decoration: none;
  }
  .server:hover .port, .port:focus-visible {
    border-color: var(--teal-deep);
    background: var(--teal-deep);
    color: var(--bg-deep);
    font-weight: 700;
  }
  .toggle {
    flex: none;
    padding: 0;
    border: 0;
    background: none;
    color: var(--faint);
    font: inherit;
    cursor: pointer;
  }
  .toggle:hover, .toggle:focus-visible { color: var(--teal); }
  .console {
    margin: 0;
    max-height: 50vh;
    overflow: auto;
    padding: 12px;
    border-top: 1px solid var(--line);
    background: var(--bg-deep);
    color: var(--text);
    font: 12px/1.5 var(--mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .empty { color: var(--muted); }
  h2 {
    display: flex;
    align-items: center;
    gap: 12px;
    margin: 40px 0 16px;
    color: var(--text);
    font-size: 16px;
    font-weight: 700;
  }
  h2::after { content: ''; flex: 1; height: 1px; background: linear-gradient(90deg, var(--line-strong), transparent); }
  .stopped .shot {
    background:
      radial-gradient(circle at 50% 50%, rgba(148, 163, 184, 0.12), transparent 65%),
      radial-gradient(rgba(148, 163, 184, 0.2) 1px, transparent 1px) 0 0 / 16px 16px, var(--bg-deep);
  }
  .stopped .shot img { opacity: 0.75; filter: grayscale(1); }
  .stopped .shot span { color: var(--muted); }
  .stopped.failed .shot span { border-color: rgba(240, 171, 252, 0.5); color: #f0abfc; }
  .stopped .name { color: var(--text); }
  .stopped .name::before { color: var(--muted); text-shadow: none; }
  .stopped .name:hover { color: var(--text); text-decoration: none; }
  .start {
    flex: none;
    padding: 0 12px;
    border: 1px solid var(--teal-deep);
    border-radius: 4px;
    background: none;
    color: var(--teal);
    font: inherit;
    cursor: pointer;
  }
  .start:hover:not(:disabled), .start:focus-visible { background: var(--teal-deep); color: var(--bg-deep); }
  .start:disabled { border-color: var(--line); color: var(--faint); cursor: default; }
  @media (pointer: coarse) { .start { padding: 8px 16px; } }
</style>
</head>
<body>
<main>
  <header>
    <h1>dev servers</h1>
    <p class="status" id="status" hidden></p>
  </header>
  <div class="grid" id="servers"></div>
  <p class="empty" id="empty" hidden>No dev server is running.</p>
  <h2 id="stopped-title" hidden>stopped</h2>
  <div class="grid" id="stopped"></div>
</main>
<div class="menu" id="menu" role="menu" hidden></div>
<script>
  const list = document.getElementById('servers')
  const status = document.getElementById('status')
  const shown = new Set()

  const origin = (port) => location.protocol + '//' + location.hostname + ':' + port

  function card(port) {
    const el = document.createElement('article')
    el.className = 'server'
    el.dataset.port = el.dataset.key = port
    el.innerHTML =
      '<a class="shot" tabindex="-1"><span></span></a>' +
      '<div class="bar"><a class="name"></a><button class="toggle" type="button"></button><a class="port"></a></div>' +
      '<pre class="console" hidden></pre>'
    // the port opens the server's root, the rest the page shown
    el.querySelector('.port').href = origin(port) + '/'
    el.querySelector('.port').textContent = ':' + port
    el.querySelector('.toggle').onclick = () => toggleConsole(el)
    return el
  }

  function toggleConsole(el) {
    const { key } = el.dataset
    shown.has(key) ? shown.delete(key) : shown.add(key)
    showConsole(el)
  }

  const stoppedList = document.getElementById('stopped')

  function stoppedCard(repo) {
    const el = document.createElement('article')
    el.className = 'server stopped'
    el.dataset.key = repo
    el.innerHTML =
      '<div class="shot"><span></span></div>' +
      '<div class="bar"><span class="name"></span><button class="toggle" type="button"></button>' +
      '<button class="start" type="button"></button></div><pre class="console" hidden></pre>'
    el.querySelector('.name').textContent = repo
    el.querySelector('.toggle').onclick = () => toggleConsole(el)
    const start = el.querySelector('.start')
    start.onclick = async () => {
      start.disabled = true
      start.textContent = 'starting…'
      await fetch('start/' + encodeURIComponent(repo), { method: 'POST' }).catch(() => {})
      refresh()
    }
    return el
  }

  function showStopped(projects) {
    projects.forEach((project, i) => {
      let el = [...stoppedList.children].find((child) => child.dataset.key === project.repo)
      if (!el) el = stoppedCard(project.repo)
      if (stoppedList.children[i] !== el) stoppedList.insertBefore(el, stoppedList.children[i] ?? null)
      const button = el.querySelector('.start')
      button.hidden = Boolean(project.otherPort)
      button.disabled = project.starting
      el.classList.toggle('failed', project.failed)
      button.textContent = project.starting ? 'starting…' : project.failed ? 'retry' : 'start'
      const box = el.querySelector('.shot')
      const img = box.querySelector('img')
      if (!project.shot) img?.remove()
      else if (img?.getAttribute('src') !== project.shot) {
        const next = img ?? box.insertBefore(new Image(), box.firstChild)
        next.alt = ''
        next.src = project.shot
      }
      const note = box.querySelector('span')
      // over the whole frame only when it's all there is to show
      note.classList.toggle('badge', Boolean(project.shot || !project.otherPort))
      note.textContent =
        project.otherPort ? 'uses port ' + project.otherPort + ', outside ${FIRST}–${LAST}'
        : project.failed ? 'exited with an error'
        : ''
      note.hidden = !note.textContent
      const query = project.window ? { window: project.window } : project.failed ? { failed: project.repo } : null
      el.dataset.console = query ? new URLSearchParams(query) : ''
      el.querySelector('.toggle').hidden = !query
      if (!query) shown.delete(project.repo)
      showConsole(el)
    })
    for (const el of [...stoppedList.children].slice(projects.length)) el.remove()
    document.getElementById('stopped-title').hidden = !projects.length
  }

  // A beacon is sent even as the page is left
  const visit = (port) => navigator.sendBeacon('visit/' + port)
  for (const type of ['click', 'auxclick']) {
    list.addEventListener(type, (event) => {
      if (event.button < 2 && event.target.closest('a')) visit(event.target.closest('.server').dataset.port)
    })
  }

  // The menu a right click or a long press opens on a card, in place of the browser's
  const menu = document.getElementById('menu')

  function openMenu(el, x, y) {
    const port = Number(el.dataset.port)
    const link = el.querySelector('.name').href
    const toggle = el.querySelector('.toggle')
    const items = [
      [
        'Open in new tab',
        () => {
          visit(port)
          window.open(link, '_blank', 'noopener')
        },
      ],
      ['Copy link', () => navigator.clipboard?.writeText(link).catch(() => {})],
      null,
      [el.dataset.busy ? 'Retaking the screenshot…' : 'Retake screenshot', retake, Boolean(el.dataset.busy)],
    ]
    if (!toggle.hidden) items.push([shown.has(el.dataset.key) ? 'Hide console' : 'Show console', () => toggle.click()])
    menu.replaceChildren(
      ...items.map((item) => {
        if (!item) return document.createElement('hr')
        const [label, action, disabled] = item
        const button = document.createElement('button')
        button.type = 'button'
        button.setAttribute('role', 'menuitem')
        button.textContent = label
        button.disabled = Boolean(disabled)
        button.onclick = () => {
          closeMenu()
          action()
        }
        return button
      }),
    )
    menu.hidden = false
    // kept inside the window
    const left = Math.min(x, innerWidth - menu.offsetWidth - 8)
    const top = y + menu.offsetHeight + 8 > innerHeight ? y - menu.offsetHeight : y
    menu.style.left = Math.max(8, left) + 'px'
    menu.style.top = Math.max(8, top) + 'px'
    menu.querySelector('button:not(:disabled)').focus({ preventScroll: true })

    async function retake() {
      el.dataset.busy = '1'
      await fetch('retake/' + port, { method: 'POST' }).catch(() => {})
      refresh()
    }
  }

  function closeMenu() {
    menu.hidden = true
  }

  list.addEventListener('contextmenu', (event) => {
    const el = event.target.closest('.server')
    // the browser's own menu for the console and selected text, to copy them
    if (!el || event.target.closest('.console') || getSelection().toString()) return closeMenu()
    event.preventDefault()
    let { clientX: x, clientY: y } = event
    if (!x && !y) ({ left: x, bottom: y } = el.querySelector('.name').getBoundingClientRect())
    openMenu(el, x, y)
  })
  document.addEventListener('pointerdown', (event) => menu.contains(event.target) || closeMenu())
  for (const type of ['scroll', 'resize', 'blur']) addEventListener(type, closeMenu, { passive: true })
  menu.addEventListener('keydown', (event) => {
    const buttons = [...menu.querySelectorAll('button:not(:disabled)')]
    const at = buttons.indexOf(document.activeElement)
    if (event.key === 'Escape') closeMenu()
    else if (event.key === 'ArrowDown') buttons[(at + 1) % buttons.length].focus()
    else if (event.key === 'ArrowUp') buttons[(at - 1 + buttons.length) % buttons.length].focus()
    else return
    event.preventDefault()
  })

  function showShot(el, server) {
    const box = el.querySelector('.shot')
    const note = box.querySelector('span')
    let img = box.querySelector('img')
    if (server.shot && img?.getAttribute('src') !== server.shot) {
      // swapped in once loaded, so the old one stays up meanwhile
      const next = new Image()
      next.alt = ''
      next.onload = () => (img ? img.replaceWith(next) : box.prepend(next))
      next.src = server.shot
    }
    if (!server.shot) img?.remove()
    const busy = Boolean(server.shooting || server.retaking)
    el.dataset.busy = busy ? '1' : ''
    // over the whole frame without a screenshot, in its corner while one is retaken
    note.hidden = Boolean(server.shot) && !busy
    note.classList.toggle('badge', Boolean(server.shot))
    note.textContent =
      server.shooting === 'taking' ? 'taking a screenshot…'
      : busy ? 'waiting for the GPU…'
      : 'no screenshot yet'
  }

  async function showConsole(el) {
    const pre = el.querySelector('.console')
    const open = shown.has(el.dataset.key)
    el.querySelector('.toggle').textContent = open ? '[hide console]' : '[console]'
    pre.hidden = !open
    if (!open) return
    const atEnd = !pre.textContent || pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24
    const response = await fetch('console?' + el.dataset.console)
    const text = response.ok ? await response.text() : 'The console is gone.'
    if (text !== pre.textContent) pre.textContent = text
    if (atEnd) pre.scrollTop = pre.scrollHeight
  }

  async function refresh() {
    let servers, stopped
    try {
      ;({ servers, stopped } = await (await fetch('servers.json')).json())
    } catch {
      status.textContent = 'the index is unreachable, retrying…'
      status.hidden = false
      return
    }
    status.hidden = true
    const up = servers.filter((server) => server.up)
    up.forEach((server, i) => {
      let el = list.querySelector('[data-port="' + server.port + '"]')
      if (!el) el = card(server.port)
      if (list.children[i] !== el) list.insertBefore(el, list.children[i] ?? null)
      const name = el.querySelector('.name')
      name.textContent = server.repo ?? 'port ' + server.port
      if (server.worktree) {
        const worktree = document.createElement('span')
        worktree.className = 'worktree'
        worktree.textContent = ' / ' + server.worktree
        name.append(worktree)
      }
      el.querySelector('.shot').href = el.querySelector('.name').href = origin(server.port) + server.path
      el.dataset.console = server.window ? new URLSearchParams({ window: server.window }) : ''
      el.querySelector('.toggle').hidden = !server.window
      if (!server.window) shown.delete(String(server.port))
      showShot(el, server)
      showConsole(el)
    })
    for (const el of [...list.children].slice(up.length)) el.remove()
    document.getElementById('empty').hidden = up.length > 0
    showStopped(stopped)
  }

  refresh()
  setInterval(() => document.hidden || refresh(), 5000)
  document.addEventListener('visibilitychange', () => document.hidden || refresh())
</script>
</body>
</html>
`

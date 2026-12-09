// The index of the dev servers on the ports tailscale serve publishes: each one's repo, screenshot, link and
// console. It also keeps them out of the tabs, moving a dev server opened in the tmux session main to the session
// servers. mini-up.sh runs it as agent in the window index of the session servers, and tailscale serve publishes it at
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
const LAST = 5180
const PORTS = Array.from({ length: LAST - FIRST + 1 }, (_, i) => FIRST + i)

// Screenshots are taken while someone has the page open, one at a time, each this long after the app loads, and again
// once they're this old or the server restarts
const SHOT_WAIT = 4000
const SHOT_EVERY = 5 * 60_000
const VIEWER_GONE = 60_000

// The windows of the dev servers listed last, the only ones whose console the page shows
let consoles = new Set()
const pages = new Map()
// port → { image, time, pid }
const shots = new Map()
let viewed = 0
let shooting = null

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

// Windows in main started with a command, not shells or chats, whose processes listen on a dev server's port, move to
// the session servers. A dev server a chat starts runs in the chat's window, and stays.
async function tidy() {
  const ports = await listeners()
  const tmux = await windows([...new Set(ports.values())])
  for (const window of new Map([...tmux.values()].map((window) => [window.id, window])).values()) {
    if (window.session !== 'main' && window.group !== 'main') continue
    if (!window.command || window.command.includes('claude')) continue
    await run('tmux', ['move-window', '-d', '-s', window.id, '-t', '=servers:'])
    console.log(`Moved ${window.name} out of the tabs`)
  }
}

async function keepTidy() {
  await tidy().catch((error) => console.error(error))
  setTimeout(keepTidy, 5000)
}

// The GPU lock the repos' gpu-lock scripts share. A screenshot takes it only when it's free and nobody is queued, so it
// never makes a GPU test wait for more than one screenshot
const GPU = '/tmp/gpu-lock'
const GPU_LOCK = `${GPU}/gpu.lock`

function alive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function takeGpu() {
  try {
    for (const dir of [GPU, `${GPU}/queue`]) {
      try {
        mkdirSync(dir)
        chmodSync(dir, 0o1777)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    // a ticket counts while its waiter lives and rewrites it, every few seconds
    const queued = readdirSync(`${GPU}/queue`).some((name) => {
      try {
        const fresh = Date.now() - statSync(`${GPU}/queue/${name}`).mtimeMs < 30_000
        return fresh && alive(Number(name.split('-')[1]))
      } catch {
        return false
      }
    })
    if (queued) return false
    mkdirSync(GPU_LOCK)
    writeFileSync(`${GPU_LOCK}/owner`, `${process.pid} ${new Date().toISOString()} servers-index screenshot\n`)
    return true
  } catch {
    return false
  }
}

function releaseGpu() {
  try {
    if (Number(readFileSync(`${GPU_LOCK}/owner`, 'utf8').split(' ')[0]) === process.pid) {
      rmSync(GPU_LOCK, { recursive: true, force: true })
    }
  } catch {}
}
process.on('exit', releaseGpu)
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
    await tab.send('Page.navigate', { url })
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

// The server whose screenshot is missing or oldest, if one is due, while the GPU is free
async function shoot(list) {
  if (shooting || Date.now() - viewed > VIEWER_GONE) return
  const due = list
    .filter((server) => {
      const shot = shots.get(server.port)
      if (!server.up) return false
      return !shot || shot.pid !== server.pid || shot.path !== server.path || Date.now() - shot.time > SHOT_EVERY
    })
    .sort((a, b) => (shots.get(a.port)?.time ?? 0) - (shots.get(b.port)?.time ?? 0))[0]
  if (!due || !takeGpu()) return
  shooting = due.port
  let image = shots.get(due.port)?.image
  try {
    image = await screenshot(`http://127.0.0.1:${due.port}${due.path}`)
  } catch (error) {
    console.error(`No screenshot of :${due.port}: ${error.message}`)
  } finally {
    releaseGpu()
    shooting = null
  }
  shots.set(due.port, { image, time: Date.now(), pid: due.pid, path: due.path })
}

async function servers() {
  const [ports, up] = await Promise.all([listeners(), Promise.all(PORTS.map(listening))])
  const pids = [...new Set(ports.values())]
  const folders = pids.length ? run('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fn']) : ''
  const [cwds, tmux] = await Promise.all([Promise.resolve(folders).then((out) => fields(out, 'n')), windows(pids)])
  const list = await Promise.all(
    PORTS.map(async (port, i) => {
      if (!up[i]) {
        shots.delete(port)
        return { port, up: false }
      }
      const pid = ports.get(port)
      const cwd = cwds.get(pid)
      const window = tmux.get(pid)
      const shot = shots.get(port)
      const path = await page(port)
      return {
        port,
        up: true,
        pid,
        ...(cwd ? describe(cwd) : { repo: window?.name }),
        path,
        window: window?.session === 'servers' ? window.id : undefined,
        shot: shot?.image ? shot.time : null,
        shooting: shooting === port,
      }
    }),
  )
  consoles = new Set(list.map((server) => server.window).filter(Boolean))
  return list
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
      return send(response, 200, 'application/json', JSON.stringify(list))
    }
    const shot = /^\/shot\/(\d+)$/.exec(url.pathname)
    if (shot) {
      const image = shots.get(Number(shot[1]))?.image
      if (!image) return send(response, 404, 'text/plain', 'No screenshot\n')
      response.writeHead(200, { 'Content-Type': 'image/webp', 'Cache-Control': 'max-age=31536000, immutable' })
      return response.end(image)
    }
    if (url.pathname === '/console') {
      const window = url.searchParams.get('window')
      if (!consoles.has(window)) return send(response, 404, 'text/plain', 'No such dev server\n')
      const out = await run('tmux', ['capture-pane', '-p', '-J', '-t', window, '-S', '-300'])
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
</main>
<script>
  const list = document.getElementById('servers')
  const status = document.getElementById('status')
  const shown = new Set()

  const origin = (port) => location.protocol + '//' + location.hostname + ':' + port

  function card(port) {
    const el = document.createElement('article')
    el.className = 'server'
    el.dataset.port = port
    el.innerHTML =
      '<a class="shot" tabindex="-1"><span></span></a>' +
      '<div class="bar"><a class="name"></a><button class="toggle" type="button"></button><a class="port"></a></div>' +
      '<pre class="console" hidden></pre>'
    // the port opens the server's root, the rest the page shown
    el.querySelector('.port').href = origin(port) + '/'
    el.querySelector('.port').textContent = ':' + port
    el.querySelector('.toggle').onclick = () => {
      shown.has(port) ? shown.delete(port) : shown.add(port)
      showConsole(el)
    }
    return el
  }

  function showShot(el, server) {
    const box = el.querySelector('.shot')
    const note = box.querySelector('span')
    let img = box.querySelector('img')
    if (server.shot && img?.dataset.time !== String(server.shot)) {
      // swapped in once loaded, so the old one stays up meanwhile
      const next = new Image()
      next.alt = ''
      next.dataset.time = server.shot
      next.onload = () => (img ? img.replaceWith(next) : box.prepend(next))
      next.src = 'shot/' + server.port + '?t=' + server.shot
    }
    note.hidden = Boolean(server.shot)
    note.textContent = server.shooting ? 'taking a screenshot…' : 'no screenshot yet'
  }

  async function showConsole(el) {
    const pre = el.querySelector('.console')
    const open = shown.has(Number(el.dataset.port))
    el.querySelector('.toggle').textContent = open ? '[hide console]' : '[console]'
    pre.hidden = !open
    if (!open) return
    const atEnd = !pre.textContent || pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24
    const response = await fetch('console?window=' + encodeURIComponent(el.dataset.window))
    const text = response.ok ? await response.text() : 'The console is gone.'
    if (text !== pre.textContent) pre.textContent = text
    if (atEnd) pre.scrollTop = pre.scrollHeight
  }

  async function refresh() {
    let servers
    try {
      servers = await (await fetch('servers.json')).json()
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
      el.dataset.window = server.window ?? ''
      el.querySelector('.toggle').hidden = !server.window
      if (!server.window) shown.delete(server.port)
      showShot(el, server)
      showConsole(el)
    })
    for (const el of [...list.children].slice(up.length)) el.remove()
    document.getElementById('empty').hidden = up.length > 0
  }

  refresh()
  setInterval(() => document.hidden || refresh(), 5000)
  document.addEventListener('visibilitychange', () => document.hidden || refresh())
</script>
</body>
</html>
`

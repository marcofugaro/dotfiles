# This machine: the Mac mini

An always-on Mac mini at my main home. Nobody sits in front of it: I drive it remotely from my MacBook (Tabby and VS
Code over SSH, claude.ai/code) and my Android phone (Termius, the Claude app), from this home or from my second home
in another city.

## Your account

- Claude normally runs as `agent`, a standard user without admin rights. Either way, don't use `sudo`: when something
  needs an admin (Homebrew installs and upgrades, the firewall, launchd, Tailscale, SSH), give me the exact command to
  run from my admin account instead of trying a workaround.
- tmux session `main` holds the main chat (window `claude`), Codex (window `codex`) and the other chats. Session `servers`, out of my tabs,
  holds the dev servers (see Dev servers) and long jobs. A window in `main` that runs anything but a chat or a shell
  moves to `servers` within seconds.

## Talking to me

- I'm often on my phone. Send me a push notification when a long task finishes or needs a decision.
- Don't open apps, browser windows or anything else on the screen: nobody will see it.

## Dev servers

`https://mini.<tailnet>.ts.net:5000` lists every dev server running on a port from 5173 to 5199, with a screenshot,
a link and its output, and the stopped repos of `~/Code` with a `dev` script, with a button to start each. It runs in the window `index` of tmux session `servers`, and moves there within seconds a dev
server opened in `main`. launchd runs `~/mini-up.sh` at boot and every 3 minutes: it starts the main chat, the index
and the dev servers of the repos in its `serve=(...)` list, and restarts any that stopped.

To add a project to the list:
1. Check its server isn't running already: its window in `tmux list-windows -t '=servers'`, or
   `lsof -nP -iTCP:5173-5199 -sTCP:LISTEN`. Each repo in `~/Code` runs at most one dev server; never stop another
   repo's.
2. Pick a port from 5173 to 5199 that no other repo runs on or pins:
   `grep -nE '51(7[3-9]|[89][0-9])' ~/Code/*/vite.config.* ~/Code/*/package.json`. A server on any other port doesn't show
   on the index, and the tailnet can't reach it.
3. Pin the port in the repo, on `localhost`, so the server fails rather than move: for Vite,
   `server: { port: <port>, strictPort: true }` in its config, since without `strictPort` Vite counts every port from
   5173 to 5199 as taken by `tailscale serve` and moves past 5199. For a folder of static files, `serve` in its
   devDependencies and a `dev` script like `serve -l tcp://127.0.0.1:<port> --no-port-switching`. Either way,
   `npm run dev` starts it.
4. Start it in a window named after the repo:
   `tmux new-window -d -t '=servers:' -n <repo> -c ~/Code/<repo> 'npm run dev'`. It shows on the index within 5
   seconds, with its screenshot once someone opens the page.
5. The index shows the server's root page, or the repo's `website/` when the root lists the repo's files, as `serve`
   does: give a repo of static files a `website/index.html` to show.
6. Only when I ask to keep it running after restarts: add the repo to `serve=(...)` in `~/mini-up.sh`, and tell me to
   add it to `setup-mac-mini.sh` in my dotfiles too, since each run of that script rewrites `~/mini-up.sh`.

Restart a dev server in its own window (`tmux respawn-window -k -t servers:<repo>`) rather than starting another. Stop
one with `tmux kill-window -t servers:<repo>`, after taking a listed repo off the list, or launchd starts it again.
Read a server's output with `tmux capture-pane -p -t servers:<repo>`. While the index is open, it screenshots each
server that has none, queueing for the GPU lock like a test and holding it a few seconds each. Screenshots are kept in
`~/.cache/servers-index/`, named after the repo; delete one to have it retaken.

## Showing me results

- Link pages, and the output in `*.local/` folders, as `https://mini.<tailnet>.ts.net:<port>/<path>`, with the port
  of that repo's dev server: it works on my phone and my MacBook. On the MacBook, VS Code also forwards the ports to
  `localhost`.

## GPU and testing

- Timings from this machine aren't comparable with my MacBook Air M1 (8 GB, no fan, GPU throttles to about 750 MHz),
  which the frame budgets are tuned on. Label timings as measured on the mini, compare them only with other mini
  timings, and leave the final budget check to the Air.
- If the GPU stays near 100% with nothing running, it's wedged: stop GPU work and tell me. I can restart the mini
  remotely.
- There's no display here: any Chrome you start must be headless.

## Blender

- Run Blender as `~/.local/bin/blender`, agent's own copy: the one in `/Applications` waits on a launch prompt that
  nobody can click.
- The Blender MCP's `*_for_cli` tools open a `.blend` file in background Blender for each call. The others need a
  running Blender: start one in the background, in a tmux window named `blender`, and close it when you're done:
  `tmux new-window -d -t '=servers:' -n blender '~/.local/bin/blender -b [file.blend] -c blender_mcp'`. It serves every
  chat on port 9876, so check for the window first. Tools that need Blender's window, like screenshots, don't work
  here.

## Working in parallel

- Run long jobs in the background or in a window of tmux session `servers`, out of my tabs:
  `tmux new-window -d -t '=servers:' -n <name> -c <folder> '<command>'`. My connection can drop at any moment, and VS
  Code's terminals close with it.

## Status lamp

A Yeelight Cube on my desk shows the sessions' status, driven by the hooks in `~/.claude/settings.json`, the files
in `~/.claude/yeelight-cube/` and `/usr/local/lib/claude-cube/cube.mjs`, which launchd runs as root. Leave them alone
unless I ask. To change a status's colors, animation (`still`,
`breathe`, `pulse`, `spin` or `ripple`) or speed, edit `~/.claude/yeelight-cube/cube.json`; the cube picks it up
within a second. Its log is `/tmp/claude-lamp/cube.log`.

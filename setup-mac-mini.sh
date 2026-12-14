#!/bin/bash

# Stop the whole script on Ctrl+C, even when the interrupted command catches it
trap 'exit 130' INT

# Colors and headings for the output
source "$(dirname "$0")/utils/print.sh"

# Say so whenever sudo stops for the admin password
export SUDO_PROMPT="${bold}${yellow}Please enter your admin password, for sudo:${reset} "

# Mac mini setup: run at the mini itself, from the admin account, after setup.sh.
# Before running it, in the Tailscale admin console: save the access policy that owns tag:mini, and turn on
# MagicDNS and HTTPS certificates (README-mac-mini.md, step 5).
# At the end it turns FileVault off and automatic login on, then asks for Find My, the phone on Tailscale, the SSH keys, the Claude,
# Codex and GitHub logins and the repos, explaining each. Safe to run again: it skips what's done, so run it again to add keys
# or repos.
#   ./setup-mac-mini.sh --lock-ssh   allows only key logins from the tailnet, done for you once both users have a key
#   ./setup-mac-mini.sh --update     updates Homebrew packages and refreshes what they leave behind
# The other manual steps are in README-mac-mini.md.
title "Mac mini setup"

# Ask for it once, and keep sudo from asking again while the script waits for you
sudo -v
while kill -0 "$$" 2> /dev/null; do sudo -n true; sleep 60; done 2> /dev/null &

# Let Mosh through the firewall, by the path of its current version
allow_mosh() {
  local mosh_server
  mosh_server="$(readlink -f "$(brew --prefix)/bin/mosh-server")"
  sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add "$mosh_server"
  sudo /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "$mosh_server"
}

# SSH with keys only, from the tailnet only
lock_ssh() {
  sudo tee /etc/ssh/sshd_config.d/000-hardening.conf > /dev/null <<EOF
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AuthenticationMethods publickey
AllowUsers agent@100.64.0.0/10 agent@fd7a:115c:a1e0::/48 $(whoami)@100.64.0.0/10 $(whoami)@fd7a:115c:a1e0::/48
EOF
  sudo sshd -t && ok "SSH locked to keys and the tailnet: please test it from a new connection before closing this one"
}

if [[ "$1" == "--lock-ssh" ]]; then
  lock_ssh
  exit
fi

# Install the Tailscale daemon that starts at boot, unless it's Homebrew's current one already: installing restarts
# Tailscale, which can drop SSH sessions over it for a moment
install_tailscaled() {
  [ -e /Library/LaunchDaemons/com.tailscale.tailscaled.plist ] &&
    cmp -s "$(brew --prefix)/bin/tailscaled" /usr/local/bin/tailscaled && return
  sudo tailscaled install-system-daemon
}

# Run a command as agent, from / since it can't enter the private admin home
as_agent() {
  (cd / && sudo -H -u agent "$@")
}

# Claude Code preferences kept in ~/.claude.json rather than settings.json, written under Claude's own lock: a
# selection is copied with Cmd-C, not on select. For you, or for agent with: claude_prefs as_agent
claude_prefs() {
  "$@" python3 -I - <<'PY'
import json, os, time

path = os.path.expanduser('~/.claude.json')
lock = path + '.lock'
for _ in range(30):
    try:
        os.mkdir(lock)
        break
    except FileExistsError:
        time.sleep(0.1)
else:
    raise SystemExit(f'{path} stayed locked, so Claude still copies on select')

try:
    config = json.load(open(path)) if os.path.exists(path) else {}
    if config.get('copyOnSelect') is not False:
        config['copyOnSelect'] = False
        temp = f'{path}.{os.getpid()}.tmp'
        with open(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
            json.dump(config, f, indent=2, ensure_ascii=False)
        os.replace(temp, path)
finally:
    os.rmdir(lock)
PY
}

# Blender Lab's MCP server for agent's Claude and Codex, with its add-on in agent's Blender, which runs in the background
# since the mini has no screen. Each Blender version keeps its own settings and add-ons, so --update copies and
# installs them again
blender_mcp_version=1.0.3
agent_blender=/Users/agent/.local/share/blender/Blender.app
install_blender_mcp() {
  # Homebrew's Blender waits on a first-launch Gatekeeper prompt that nobody can click, and macOS keeps scripts from
  # clearing it on apps in /Applications. So agent runs an APFS clone, which takes no space, with the flag cleared
  # before its first launch, after which macOS locks it too; a new clone comes with each Blender version
  local version config dir
  version="$(plutil -extract CFBundleShortVersionString raw /Applications/Blender.app/Contents/Info.plist)"
  if [ "$(as_agent plutil -extract CFBundleShortVersionString raw "$agent_blender/Contents/Info.plist" 2> /dev/null)" != "$version" ] ||
    as_agent xattr -p com.apple.quarantine "$agent_blender" &> /dev/null; then
    as_agent rm -rf "$agent_blender"
    as_agent mkdir -p "${agent_blender%/*}"
    as_agent /bin/cp -cR /Applications/Blender.app "$agent_blender" &&
      as_agent xattr -dr com.apple.quarantine "$agent_blender"
  fi
  if ! as_agent test -x "$agent_blender/Contents/MacOS/Blender" ||
    as_agent xattr -p com.apple.quarantine "$agent_blender" &> /dev/null; then
    warn "Blender MCP skipped: agent's copy of Blender couldn't be made"
    return
  fi
  # Its command, a script since Blender finds its files from the path it's started at
  as_agent tee /Users/agent/.local/bin/blender > /dev/null <<EOF
#!/bin/sh
exec "$agent_blender/Contents/MacOS/Blender" "\$@"
EOF
  as_agent chmod 755 /Users/agent/.local/bin/blender

  # Your Blender preferences, which enable the add-on, and startup file, read here since agent can't enter the admin home
  config="/Users/agent/Library/Application Support/Blender/$(cut -d . -f 1,2 <<< "$version")/config"
  as_agent mkdir -p "$config"
  for file in startup.blend userpref.blend; do
    as_agent tee "$config/$file" > /dev/null < "blender/$file"
  done

  dir="$(mktemp -d /tmp/blender-mcp.XXXXXX)"
  chmod 755 "$dir"
  curl -fsSL -o "$dir/mcp.zip" \
    "https://projects.blender.org/lab/blender_mcp/releases/download/v$blender_mcp_version/mcp-$blender_mcp_version.zip" &&
    chmod 644 "$dir/mcp.zip" &&
    as_agent /Users/agent/.local/bin/blender --command extension install-file -r user_default --enable "$dir/mcp.zip" \
      > /dev/null &&
    as_agent zsh -lc "uv tool install --managed-python --quiet \
      'git+https://projects.blender.org/lab/blender_mcp.git@v$blender_mcp_version#subdirectory=mcp'" &&
    as_agent zsh -lc "~/.local/bin/claude mcp remove blender -s user &> /dev/null
      ~/.local/bin/claude mcp add blender -s user -e BLENDER_PATH=$agent_blender/Contents/MacOS/Blender \
        -- ~/.local/bin/blender-mcp" > /dev/null &&
    as_agent zsh -lc "codex mcp add blender --env BLENDER_PATH=$agent_blender/Contents/MacOS/Blender \
      -- ~/.local/bin/blender-mcp" > /dev/null &&
    ok "Blender MCP $blender_mcp_version is ready for agent's Claude and Codex, from their next start" ||
    warn "Blender MCP failed, see above: please run this script again"
  rm -rf "$dir"
}

# Update, then re-allow Mosh and reinstall the Tailscale daemon, which brew upgrade leaves on the old version
# Restarting Tailscale can drop SSH sessions over it for a moment, so run it in tmux
if [[ "$1" == "--update" ]]; then
  section "Homebrew update"
  brew update && brew upgrade
  section "Mosh and Tailscale"
  allow_mosh
  install_tailscaled
  section "Blender MCP"
  install_blender_mcp
  [ -e /Library/LaunchDaemons/local.claude-cube.plist ] && ./setup-mac-mini-status-lamp.sh --update
  exit
fi

# The mini's MagicDNS name, like mini.<tailnet>.ts.net
tailnet_host() {
  tailscale status --json 2> /dev/null | python3 -c 'import json, sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2> /dev/null || echo 'mini.<tailnet>.ts.net'
}

# Whether a phone is on the tailnet, which Termius needs to reach the mini
phone_on_tailnet() {
  tailscale status --json 2> /dev/null | python3 -c '
import json, sys
peers = (json.load(sys.stdin).get("Peer") or {}).values()
sys.exit(not any(p.get("OS") in ("android", "iOS") for p in peers))' 2> /dev/null
}

# Show what to do by hand, then the details, then wait for Enter
wait_for() {
  echo
  ask "$1"
  echo "$2"
  prompt REPLY "Please press Enter when done."
}

# Add a public key to both users' authorized_keys, once
add_key() {
  ssh-keygen -l -f /dev/stdin <<< "$1" &> /dev/null || { warn "That's not a public key, skipped"; return; }
  for user in "$(whoami)" agent; do
    (cd / && sudo -H -u "$user" bash -c 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys &&
      chmod 600 ~/.ssh/authorized_keys && { grep -qxF "$1" ~/.ssh/authorized_keys || echo "$1" >> ~/.ssh/authorized_keys; }' _ "$1")
  done
  ok "Added for $(whoami) and agent"
}

# Clone a repo for agent into ~/Code and install it
add_repo() {
  as_agent zsh -lc '
    cd ~/Code || exit 1
    name="${1##*/}"
    [ -d "$name" ] || gh repo clone "$1" || exit 1
    cd "$name"
    [ ! -e package-lock.json ] || npm ci
  ' _ "$1"
}

# Install Homebrew packages, unless installed already: --update upgrades them
brew_install() {
  for package in "$@"; do
    brew list "$package" &> /dev/null || brew install "$package"
  done
}


section "System settings"

# Name the machine
sudo scutil --set ComputerName mini
sudo scutil --set HostName mini
sudo scutil --set LocalHostName mini

# Never sleep, wake on network access, start up whenever power returns
sudo pmset -a sleep 0 disksleep 0 womp 1 autorestart 1 autorestartatconnect 1

# Wi-Fi on even with Ethernet, since Find My locates the mini from the networks around it
wifi="$(networksetup -listallhardwareports | awk '/Wi-Fi/ { getline; print $2 }')"
[ -n "$wifi" ] && sudo networksetup -setairportpower "$wifi" on

# Firewall with stealth mode, the built-in SSH and Screen Sharing servers stay allowed
sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setglobalstate on
sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setstealthmode on

# Screen Sharing for only you: the access group is what "Only these users" lists
sudo dseditgroup -o read com.apple.access_screensharing &> /dev/null || sudo dseditgroup -o create -q com.apple.access_screensharing
sudo dseditgroup -o edit -a "$(whoami)" -t user com.apple.access_screensharing
sudo launchctl enable system/com.apple.screensharing
sudo launchctl print system/com.apple.screensharing &> /dev/null || sudo launchctl bootstrap system /System/Library/LaunchDaemons/com.apple.screensharing.plist

# Make the admin home folder private
sudo chmod 700 "$HOME"

# Developer Mode: debuggers and GPU tools like gpudebug reach your own processes without a password dialog, which
# nobody here can answer and which leaves gputoolsserviced waiting until a restart
sudo DevToolsSecurity -enable > /dev/null

# Set the Dock apps, after Finder
dock_item() {
  printf '<dict><key>tile-data</key><dict><key>file-data</key><dict><key>_CFURLString</key><string>%s</string><key>_CFURLStringType</key><integer>0</integer></dict></dict></dict>' "$1"
}
defaults write com.apple.dock persistent-apps -array \
  "$(dock_item /System/Applications/Utilities/Terminal.app)" \
  "$(dock_item /System/Applications/System\ Settings.app)"
killall Dock


section "Packages"

# Install tmux, the Tailscale daemon, Git LFS, and uv for the Blender MCP server
brew_install tmux tailscale git-lfs uv

# Install Codex, OpenAI's coding agent, for both users; --update upgrades it
brew list --cask codex &> /dev/null || brew install --cask codex

# Git LFS's filters in ~/.gitconfig, set again each run since setup.sh replaces it
git lfs install > /dev/null

allow_mosh


section "Tailscale"

# Start Tailscale at boot, then approve the device from the link it prints, unless it's connected already
install_tailscaled
if ! tailscale status &> /dev/null; then
  ask "Please approve the mini: open the link Tailscale prints, signed in as the tailnet's owner"
  if ! sudo tailscale up --hostname=mini --advertise-tags=tag:mini; then
    echo
    fail "Tailscale refused the login."
    cat <<'EOF'
If it says tag:mini is invalid or not permitted, please save the access policy with
"tagOwners": { "tag:mini": ["autogroup:owner", "autogroup:admin"] } in the admin console (README-mac-mini.md,
step 5), approve the link signed in as the tailnet's owner or an admin, then run this script again.
EOF
    exit 1
  fi
fi

# Publish the dev servers on ports 5173–5180, one per repo, and their index on 5000, to the tailnet only, each at
# https://<mini>:<port>
for port in 5000 {5173..5180}; do
  sudo tailscale serve --bg --https="$port" "$port"
done


section "Claude Code instructions"

# This machine's rules for Claude Code, with its tailnet address
mini_host="$(tailnet_host)"
claude_md="$(cat CLAUDE.md; echo; sed "s/mini\.<tailnet>\.ts\.net/$mini_host/" CLAUDE-mac-mini.md)"
printf "%s\n" "$claude_md" > ~/.claude/CLAUDE.md

# Cmd-C copies a selection, as in tmux
claude_prefs


section "Your tmux"

# xterm-mosh, xterm-256color by another name: Mosh's clients run tmux as it, so tmux can draw dim, which Mosh drops,
# as gray for them alone. Built with tmux's own ncurses, for both users
tic="$(brew --prefix ncurses)/bin/tic"
xterm_mosh='xterm-mosh|xterm-256color for tmux under Mosh, use=xterm-256color,'
"$tic" -x -o ~/.terminfo - <<< "$xterm_mosh"

# Mouse selection as in a terminal without tmux, for both users' tmux
tmux_selection() {
  cat <<'EOF'

# The mouse selects as in a terminal without tmux: the selection and the view stay put, and nothing is copied until
# Cmd-C. A double-click selects a word, a triple-click a line. These change copy mode's emacs keys, which tmux would
# swap for vi's when $EDITOR mentions vi
set -g mode-keys emacs
unbind -T copy-mode MouseDragEnd1Pane
bind -T copy-mode DoubleClick1Pane select-pane \; send -X select-word
bind -T copy-mode TripleClick1Pane select-pane \; send -X select-line
bind -T root DoubleClick1Pane select-pane -t = \; if -F '#{||:#{pane_in_mode},#{mouse_any_flag}}' { send -M } { copy-mode -H ; send -X select-word }
bind -T root TripleClick1Pane select-pane -t = \; if -F '#{||:#{pane_in_mode},#{mouse_any_flag}}' { send -M } { copy-mode -H ; send -X select-line }

# Cmd-C, which Hammerspoon sends from Tabby as Ctrl-Option-Shift-F12, copies tmux's selection to the device's clipboard
# and keeps it. A program that takes the mouse, like Claude, gets it as kitty's keyboard protocol sends Cmd-C, which
# Claude copies its own selection with
bind -T copy-mode C-M-S-F12 send -X copy-pipe-no-clear
bind -n C-M-S-F12 if -F '#{mouse_any_flag}' { set-buffer -b cmd-c "\e[99;9u" ; paste-buffer -S -d -b cmd-c }

# tmux sends its own copies to the device as OSC 52 with no selection, which Mosh drops: it passes only 52;c;. This
# adds the c when it's missing. A view picks it up when it connects
set -s 'terminal-overrides[2]' '*:Ms=\E]52;%?%p1%l%t%p1%s%ec%;;%p2%s\007'

# A click clears the selection, and at the bottom of the history goes back to the program. A key goes back too and
# reaches the program, letters included, while Escape and Ctrl-c only go back, so they never stop Claude. Any also
# catches mouse events, which have a position: those do nothing. A tap or scroll on a tab goes to the key table of
# that tab's window, so these keep the tab of a window in copy mode working like the others
bind -T copy-mode MouseDown1Pane select-pane \; send -X clear-selection \; if -F '#{==:#{scroll_position},0}' { send -X cancel }
bind -T copy-mode Any if -F '#{==:#{mouse_x},}' { send -X cancel ; send -K }
bind -T copy-mode MouseDown1Status switch-client -t =
bind -T copy-mode WheelUpStatus previous-window
bind -T copy-mode WheelDownStatus next-window
unbind -T copy-mode Space ; unbind -T copy-mode , ; unbind -T copy-mode ';' ; unbind -T copy-mode F
unbind -T copy-mode L ; unbind -T copy-mode N ; unbind -T copy-mode P ; unbind -T copy-mode R
unbind -T copy-mode T ; unbind -T copy-mode X ; unbind -T copy-mode f ; unbind -T copy-mode g
unbind -T copy-mode n ; unbind -T copy-mode q ; unbind -T copy-mode r ; unbind -T copy-mode t

# Ctrl-w, Ctrl-n and Ctrl-f go back too and then do what they do at the bottom, like closing the window, instead of
# copy mode's copy, line down and cursor right
unbind -T copy-mode C-w ; unbind -T copy-mode C-n ; unbind -T copy-mode C-f
EOF
}

# The session admin, which `mini-admin` lands in: the mouse scrolls its scrollback, which Mosh doesn't keep, and what
# runs there carries on when the connection drops
cat > ~/.tmux.conf <<'EOF'
set -g mouse on
set -g history-limit 100000

# No status bar: the screen looks like a plain shell
set -g status off

# Programs in a window can set the clipboard of every terminal showing it
set -s set-clipboard on

# Dim as gray for Mosh's clients, the shade Tabby gives dim white text. Without AX, tmux resets before going back to
# the default color, so dim text right after colored dim text is gray too
set -s 'terminal-overrides[1]' 'xterm-mosh:dim=\E[38;5;244m:AX@'

# The terminal's tab title is the one the shell sets, like marcofugaro@mini:~/Code/dotfiles. Another program's, like
# Claude's, gets user@host in front, which Hammerspoon on the MacBook goes by
set -g set-titles on
set -g set-titles-string '#{?#{m:#{user}@*,#T},#T,#{user}@#{host_short}: #T}'
EOF
tmux_selection >> ~/.tmux.conf

# A running tmux reads its config only when it starts
tmux source-file ~/.tmux.conf &> /dev/null


###############################################################################
# The agent user, a standard user that runs Claude                            #
###############################################################################

section "The agent user"

# Create it, asking for its password
if ! id agent &> /dev/null; then
  ask "Please choose a password for the new agent user: you'll need it again for the MacBook's and the phone's SSH keys"
  sudo sysadminctl -addUser agent -fullName agent -password -
fi
sudo createhomedir -c -u agent > /dev/null

# Remote Login for only you and agent: the access group is what "Only these users" lists
sudo dseditgroup -o read com.apple.access_ssh &> /dev/null || sudo dseditgroup -o create -q com.apple.access_ssh
sudo dseditgroup -o edit -a "$(whoami)" -t user com.apple.access_ssh
sudo dseditgroup -o edit -a agent -t user com.apple.access_ssh
sudo launchctl enable system/com.openssh.sshd
sudo launchctl print system/com.openssh.sshd &> /dev/null || sudo launchctl bootstrap system /System/Library/LaunchDaemons/ssh.plist

# Developer Mode covers admins and the _developer group: in it, agent's GPU tools work without a password dialog too
sudo dseditgroup -o edit -a agent -t user _developer

# Install Claude Code in its home, where it updates itself
as_agent test -x /Users/agent/.local/bin/claude || as_agent bash -c 'cd ~ && curl -fsSL https://claude.ai/install.sh | bash'

# Codex's default model, its login kept in a file, since agent has no keychain, and the bell when it needs you or
# finishes, which turns its tab red like a chat's: always, since tmux doesn't tell it when its window is hidden.
# Codex writes its own settings to the same file, so this sets only these keys, each in its table
as_agent mkdir -p /Users/agent/.codex
as_agent python3 -I - /Users/agent/.codex/config.toml <<'EOF' || warn "Codex settings skipped: ~/.codex/config.toml isn't valid TOML"
import re, sys, tomllib
from pathlib import Path

path = Path(sys.argv[1])
# Keys by table, "" for the top level
settings = {
    "": {"model": "gpt-6.3-astra", "cli_auth_credentials_store": "file"},
    "tui": {"notification_method": "bel", "notification_condition": "always"},
}
text = path.read_text() if path.exists() else ""
tomllib.loads(text)

# The file as sections, each a table's name and its lines, header included; None for an array of tables
sections = [["", []]]
for line in text.splitlines():
    header = re.match(r"\s*(\[\[?)([^\[\],]+)\]\]?\s*(#.*)?$", line)
    if header:
        sections.append([None if header[1] == "[[" else header[2].strip(), [line]])
    else:
        sections[-1][1].append(line)

for table, values in settings.items():
    section = next((s for s in sections if s[0] == table), None)
    if section is None:
        if sections[-1][1] and sections[-1][1][-1].strip():
            sections[-1][1].append("")
        section = [table, [f"[{table}]"]]
        sections.append(section)
    keys = re.compile(r"\s*(%s)\s*=" % "|".join(values))
    head = section[1][:1] if table else []
    body = [line for line in section[1][len(head):] if not keys.match(line)]
    section[1] = head + [f'{key} = "{value}"' for key, value in values.items()] + body

new = "\n".join(line for _, lines in sections for line in lines) + "\n"
tomllib.loads(new)
path.write_text(new)
EOF

# The same dotfiles as the admin
for file in .zshrc .vimrc .gitconfig .gitignore; do
  sudo install -o agent -g staff -m 644 "$file" /Users/agent/
done
# Git LFS's filters, set again each run since the line above replaces ~/.gitconfig
as_agent zsh -lc 'git lfs install' > /dev/null
[ -d /Users/agent/.zsh/zsh-shift-select ] || as_agent bash -c 'cd ~ && git clone --depth 1 https://github.com/jirutka/zsh-shift-select.git ~/.zsh/zsh-shift-select'

# For login shells, launchd's included: Homebrew on the path, and Vite answering on the tailnet address
as_agent tee /Users/agent/.zprofile > /dev/null <<EOF
eval "\$(/opt/homebrew/bin/brew shellenv)"
export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS='$mini_host'
EOF

# For every other shell too, like the one SSH runs a command in, which is how Mosh starts its server; for both users
zshenv='typeset -U PATH path
path=(/opt/homebrew/bin $path)

# a Mosh server whose device went away quits after a day, ending its session
export MOSH_SERVER_NETWORK_TMOUT=86400'
as_agent tee /Users/agent/.zshenv > /dev/null <<< "$zshenv"
echo "$zshenv" > ~/.zshenv

# xterm-mosh, which `chats` runs tmux as under Mosh
as_agent "$tic" -x -o /Users/agent/.terminfo - <<< "$xterm_mosh"

# On every SSH login, a view of the tmux session of its own: devices share the windows, each picks its own
as_agent tee -a /Users/agent/.zshrc > /dev/null <<'EOF'

# open a view of the main tmux session's windows, for this terminal only, on the main chat; it goes away when it
# detaches. Under Mosh it runs as xterm-mosh, for which tmux draws dim as gray
chats() {
  local term=$TERM
  [[ "$(ps -o comm= -p $PPID)" == *mosh-server ]] && term=xterm-mosh
  if ! tmux has-session -t '=main' 2> /dev/null; then
    if tmux list-sessions -F '#{session_group}' 2> /dev/null | grep -qxF main; then
      # main was closed while a view kept its windows: it takes them back
      tmux new-session -d -s main -t main -c ~/Code 2> /dev/null
    else
      tmux new-session -d -s main -n claude -c ~/Code "$HOME/.local/bin/claude -n main"
    fi
  fi
  TERM=$term tmux new-session -t '=main' -c ~/Code \; set-option destroy-unattached keep-last \; select-window -t '=claude'
}

# on SSH logins, except from VS Code, whose terminals run `chats` by hand
if [[ -n "$SSH_CONNECTION" && -z "$TMUX" && "$TERM_PROGRAM" != "vscode" && $- == *i* ]]; then
  chats
fi
EOF

# Trust ~/Code and its repos, so Claude and Codex start in them without asking; mini-up.sh, Ctrl-n, the shell's claude and
# every chat's start run it again, for new clones
as_agent rm -f /Users/agent/trust-folder.py
as_agent mkdir -p /Users/agent/.claude
sudo install -o agent -g staff -m 644 trust-code.py /Users/agent/.claude/trust-code.py
as_agent python3 -I /Users/agent/.claude/trust-code.py

as_agent tee /Users/agent/.tmux.conf > /dev/null <<'EOF'
set -g mouse on
set -g history-limit 100000

# Programs in a window, like Claude, can set the clipboard of every terminal showing it
set -s set-clipboard on

# Dim as gray for Mosh's clients, the shade Tabby gives dim white text. Without AX, tmux resets before going back to
# the default color, so dim text right after colored dim text is gray too
set -s 'terminal-overrides[1]' 'xterm-mosh:dim=\E[38;5;244m:AX@'

# A window opened without a name, like a new shell, is named after its folder as the prompt shows it, like ~ or
# ~/Code, and follows cd; one opened with a name, like a chat or a dev server, keeps it
set -g automatic-rename on
set -g automatic-rename-format "#{?#{==:#{pane_current_path},$HOME},~,#{s|^$HOME/|~/|:pane_current_path}}"

# The terminal's tab title: user@host and the window, like agent@mini: fix-login
set -g set-titles on
set -g set-titles-string '#{user}@#{host_short}: #W'

# A chat that needs you rings the bell: its tab turns red with a !, without a sound or a message
set -g bell-action none

# The status line is a row of tabs, in fixed colors that read in any terminal theme: the current tab white, one that
# needs you red. Spacing is on a 4px scale, as near as cells allow: 2 cells (16px) each side of the name, 1 cell (8px)
# between tabs and at the edges, and a blank row (16px) above and below
set -g status 3
set -g message-line 1
set -g status-style 'bg=default,fg=colour250'
set -g window-status-style 'bg=colour238,fg=colour252'
set -g window-status-current-style 'bg=colour255,fg=colour16,bold'
set -g window-status-bell-style 'bg=colour203,fg=colour16,bold'
set -g window-status-format '  #W#{?window_bell_flag,!,}  '
set -g window-status-current-format '  #W  '

# On the right the clock, or on a narrow screen a ! for each window that needs you
set -g status-right '#{?#{e|<:#{client_width},80},#{W:#{?window_bell_flag,!,}},%H:%M} '

# The names in the middle row. The blank rows above and below carry the tabs' ranges at the same widths, so a tap
# there opens the tab it touches, three rows tall to hit on the phone
%hidden TAB='#[range=window|#{window_index} #{?window_bell_flag,#{E:window-status-bell-style},#{E:window-status-style}}]'
%hidden CURRENT='#[range=window|#{window_index} list=focus #{E:window-status-current-style}]'
%hidden END='#[norange list=on default]#{?loop_last_flag,,#{E:window-status-separator}}'
%hidden BLANK="#[align=left] #[list=on]#[list=left-marker] #[list=right-marker] #[list=on]#{W:#[range=window|#{window_index}]#{R: ,#{w;T:window-status-format}}$END,#[range=window|#{window_index} list=focus]#{R: ,#{w;T:window-status-current-format}}$END}#[nolist align=right]#{R: ,#{w;T:status-right}}"
set -g status-format[0] "$BLANK"
set -g status-format[1] "#[align=left] #[list=on]#[list=left-marker]<#[list=right-marker]>#[list=on]#{W:$TAB#{T:window-status-format}$END,$CURRENT#{T:window-status-current-format}$END}#[nolist align=right]#{T:status-right}"
set -g status-format[2] "$BLANK"

# The keys used most are Ctrl and a letter, without Ctrl-b, so the programs in the windows never get them

# Ctrl-n: a new Claude chat in a window of its own, asking for a folder in ~/Code and a name; the folder is trusted
bind-key -N "New Claude chat in its own window" -n C-n command-prompt -p "repo in ~/Code:,chat name:" {
  if-shell "test -n '%2' && test -d ~/Code/'%1'" {
    new-window -S -n "%2" -c "~/Code/%1" "python3 -I ~/.claude/trust-code.py; exec ~/.local/bin/claude -n '%2'"
  } {
    display-message -d 5000 "No chat opened: it needs a name and a folder in ~/Code"
  }
}

# Ctrl-t: a new shell, like Ctrl-b c
bind-key -N "New shell" -n C-t new-window

# Ctrl-w: close this window, like Ctrl-b & without the question
bind-key -N "Close this window" -n C-w kill-window

# Ctrl-Option-Left and Right: the previous and next tab
bind-key -N "Previous tab" -n C-M-Left previous-window
bind-key -N "Next tab" -n C-M-Right next-window

# Ctrl-b w, n and p: nothing, instead of tmux's window list and next and previous window
unbind-key w
unbind-key n
unbind-key p

# Ctrl-a: to the program in the window
unbind-key -n C-a

# Ctrl-f: fit the window to this device, like Ctrl-b r
bind-key -N "Fit the window to this device" -n C-f refresh-client
EOF
tmux_selection | as_agent tee -a /Users/agent/.tmux.conf > /dev/null

# A running tmux reads its config only when it starts
as_agent zsh -lc 'tmux source-file ~/.tmux.conf' &> /dev/null

# The page at https://<mini>:5000 that lists the running dev servers, restarted if it's running so it serves this copy
sudo install -o agent -g staff -m 644 servers-index.mjs /Users/agent/servers-index.mjs
as_agent zsh -lc "tmux respawn-window -k -t '=servers:index'" &> /dev/null

# Starts Claude, Codex and the listed dev servers in tmux unless they're running, launchd runs it at boot and every 3 minutes
as_agent mkdir -p /Users/agent/Code
as_agent tee /Users/agent/mini-up.sh > /dev/null <<'EOF'
#!/bin/zsh -l
# Starts the main chat and Codex in the tmux session main, and in the session servers the index of the dev servers and each
# listed repo's dev server in a window named after it, unless running.
# launchd runs it at boot and every 3 minutes; you can also run it yourself: zsh -l ~/mini-up.sh
cd ~/Code || exit 1

# Trust ~/Code's folders, new clones included, so Claude and Codex start in them without asking
python3 -I ~/.claude/trust-code.py

# After a power cut the router can take minutes to come back, and Claude needs the internet
until curl -sS -m 5 -o /dev/null https://api.anthropic.com; do
  sleep 10
done

# Open a window in a session, unless one with that name is there: start <session> <window> <folder> <command>
start() {
  if ! tmux has-session -t "=$1" 2>/dev/null; then
    tmux new-session -d -s "$1" -n "$2" -c "$3" "$4"
  elif ! tmux list-windows -t "=$1" -F '#W' | grep -qxF "$2"; then
    tmux new-window -d -t "=$1:" -n "$2" -c "$3" "$4"
  fi
}

# main was closed while a view kept its windows: it takes them back
if ! tmux has-session -t '=main' 2>/dev/null &&
  tmux list-sessions -F '#{session_group}' 2>/dev/null | grep -qxF main; then
  tmux new-session -d -s main -t main -c ~/Code 2>/dev/null
fi
start main claude ~/Code "$HOME/.local/bin/claude -n main"
# Codex in the tab beside it, once agent is logged in to it
codex login status &> /dev/null && start main codex ~/Code codex

# The dev servers run in the session servers, out of the tabs. Its window index lists them at https://<mini>:5000,
# and moves there those opened among the tabs
start servers index ~ "node ~/servers-index.mjs"
# Repos whose dev server is kept running
serve=(vibecoding-playground)
for dir in ~/Code/*(/N); do
  (( ${serve[(Ie)${dir:t}]} )) || continue
  if grep -q '"dev":' "$dir/package.json" 2>/dev/null; then
    start servers "${dir:t}" "$dir" "npm run dev"
  fi
done
EOF

# Claude Code settings, adding the ones missing and keeping what's set, instructions and preferences
as_agent mkdir -p /Users/agent/.claude
as_agent python3 -I - <<'PY'
import json, os

path = '/Users/agent/.claude/settings.json'
settings = json.load(open(path)) if os.path.exists(path) else {}
defaults = {
    'remoteControlAtStartup': True,
    'inputNeededNotifEnabled': True,
    'agentPushNotifEnabled': True,
    'dialogExpiry': 'never',
    'modelSettings': {'claude-opus-5-5': {'effortLevel': 'xhigh'}},
    'permissions': {'defaultMode': 'auto'},
    'worktree': {'bgIsolation': 'none'},
    'preferredNotifChannel': 'terminal_bell',
}

def add_missing(target, values):
    for key, value in values.items():
        if isinstance(value, dict) and isinstance(target.get(key), dict):
            add_missing(target[key], value)
        else:
            target.setdefault(key, value)

add_missing(settings, defaults)

# The trust of ~/Code at every start, beside the lamp's hooks
start = settings.setdefault('hooks', {}).setdefault('SessionStart', [])
if not any('trust-code.py' in h.get('command', '') for entry in start for h in entry.get('hooks', [])):
    start.append({'hooks': [{'type': 'command', 'command': 'python3 -I ~/.claude/trust-code.py'}]})
with open(path, 'w') as f:
    json.dump(settings, f, indent=2, ensure_ascii=False)
    f.write('\n')
PY
printf "%s\n" "$claude_md" | as_agent tee /Users/agent/.claude/CLAUDE.md > /dev/null
claude_prefs as_agent


section "Blender MCP"

install_blender_mcp


###############################################################################
# Machine-wide                                                                #
###############################################################################

section "Claude Code rules and the boot job"

# Claude Code rules agent can't loosen
sudo mkdir -p "/Library/Application Support/ClaudeCode"
sudo tee "/Library/Application Support/ClaudeCode/managed-settings.json" > /dev/null <<'EOF'
{
  "permissions": {
    "disableBypassPermissionsMode": "disable",
    "deny": ["Read(~/.ssh/**)", "Read(~/.config/gh/**)", "Read(~/.claude/.credentials.json)", "Read(~/.codex/auth.json)"],
    "ask": ["Bash(git push *)"]
  }
}
EOF
sudo chown root:wheel "/Library/Application Support/ClaudeCode/managed-settings.json"
sudo chmod 644 "/Library/Application Support/ClaudeCode/managed-settings.json"

# Run mini-up.sh as agent at every boot and every 3 minutes, so what stops comes back. It starts as root to enter
# agent's login context, where tmux and its chats reach the services of agent's GUI session, like gputoolsserviced
# for gpudebug: a job that runs as agent from the start stays outside it
agent_uid=$(id -u agent)
sudo tee /Library/LaunchDaemons/local.mini-up.plist > /dev/null <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>local.mini-up</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/launchctl</string>
    <string>asuser</string>
    <string>$agent_uid</string>
    <string>/usr/bin/sudo</string>
    <string>-u</string>
    <string>agent</string>
    <string>-H</string>
    <string>/usr/bin/env</string>
    <string>LANG=en_US.UTF-8</string>
    <string>TERM=xterm-256color</string>
    <string>/bin/zsh</string>
    <string>-l</string>
    <string>/Users/agent/mini-up.sh</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>180</integer>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/tmp/mini-up.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/mini-up.log</string>
</dict>
</plist>
EOF
sudo chown root:wheel /Library/LaunchDaemons/local.mini-up.plist
sudo chmod 644 /Library/LaunchDaemons/local.mini-up.plist
# Reloaded every run, so a changed plist takes effect; tmux keeps running
sudo launchctl bootout system/local.mini-up 2> /dev/null
sudo launchctl bootstrap system /Library/LaunchDaemons/local.mini-up.plist


###############################################################################
# Keys and logins, which only you can provide                                 #
###############################################################################

section "FileVault"

# FileVault off, so the mini comes back by itself after a power cut instead of waiting at the unlock screen
if fdesetup isactive &> /dev/null; then
  ask "Turning FileVault off. Please enter your user name and password:"
  sudo fdesetup disable
fi


section "Automatic login"

# Log agent in at boot, so its GUI session's services run: gputoolsserviced, for its chats' gpudebug, needs one, and
# with nobody at the console macOS's audio service, audiomxd, loops on configd and keeps a CPU core busy. It needs
# FileVault off
# sysadminctl stores the password in /etc/kcpassword only from a desktop session, and sets the user without it otherwise
autologin_on() {
  [ "$(defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2> /dev/null)" = agent ] &&
    [ -e /etc/kcpassword ]
}
if autologin_on; then
  :
elif [ "$(launchctl managername)" != Aqua ]; then
  # Over SSH, or in a tmux started over SSH, sysadminctl fails with SACSetAutoLoginPassword error:22
  warn "Automatic login for agent is off. Only a run from Terminal on the mini's screen, over Screen Sharing, can turn
  it on: until then, after a restart agent's desktop session waits for someone to log in"
else
  prompt answer "Turn on automatic login for agent? It needs agent's current password. [y/N]"
  if [[ $answer == [yY]* ]]; then
    sudo sysadminctl -autologin set -userName agent -password -
    if autologin_on; then
      ok "Automatic login is on, from the next restart"
    else
      warn "Automatic login failed: please check agent's password and run this script again"
    fi
  fi
fi


section "Find My"

# Find My, to locate, lock or erase a stolen mini. The Apple Account sign-in has no command, so open its settings
# and carry on once Find My is on; macos.sh turns on Location Services
find_my_on() {
  [ "$(plutil -extract FMMEnabled raw /Library/Preferences/com.apple.FindMyMac.plist 2> /dev/null)" = true ]
}
if ! find_my_on; then
  open "x-apple.systempreferences:com.apple.systempreferences.AppleIDSettings"
  ask "Please turn on Find My, in the System Settings window that just opened:"
  cat <<'EOF'
1. Sign in with your Apple Account, then turn off what iCloud syncs: the mini only needs Find My
2. iCloud → Find My Mac: turn it on, and allow it the mini's location if it asks
The script carries on once Find My Mac is on. To skip it, please press Enter.
EOF
  until find_my_on || read -r -t 5; do :; done
  if find_my_on; then
    ok "Find My is on: please check from your phone at icloud.com/find that the mini is on the map"
  else
    warn "Find My skipped: please run this script again to turn it on"
  fi
fi


section "Phone on Tailscale"

# The phone on the tailnet, or Termius can't find the mini. Device approval keeps a new device off it until approved
if ! phone_on_tailnet; then
  ask "Please put the phone on the tailnet, which Termius needs to reach the mini:"
  cat <<'EOF'
1. On the phone, install the Tailscale app from the Play Store
2. Open it, sign in with the same account as the MacBook, and turn it on
3. At login.tailscale.com → Machines, if the phone is marked Needs approval, choose Approve from its ⋯ menu
The script carries on once the phone is on the tailnet. To skip it, please press Enter.
EOF
  until phone_on_tailnet || read -r -t 5; do :; done
  if phone_on_tailnet; then
    ok "The phone is on the tailnet"
  else
    warn "Phone skipped: Termius can't reach the mini until the phone is on the tailnet"
  fi
fi


section "SSH keys"

# SSH keys for both users, then SSH locked to them
mini_ip="$(tailscale ip -4 2> /dev/null)"
ask "Please add the SSH keys of the MacBook and the phone, for both your account and agent."
cat <<EOF
Until you press Enter, SSH also takes passwords, which is how the keys get here.

${bold}MacBook${reset}: in the dotfiles folder, run ./setup-macbook.sh again, which sends its key.

${bold}Phone${reset}, with the Tailscale app on:
1. Install the Termius app from the Play Store, and open it
2. Keychain → + → New SSH Key → Generate new SSH Key: name it "phone → mini", key type ED25519, with a passphrase
3. Hosts → + → New Host: label mini, address $mini_host, username agent. Save it.
4. One more host: label mini-admin, the same address, username $(whoami). Save it.
5. Keychain → tap the key → Export to… → mini → Export. It logs in as agent, so if it asks, use username agent and
   agent's password: the one you chose when this script created the agent user, not your own.
6. Export the key again, to mini-admin. It logs in as $(whoami), so if it asks, use your own password on the mini.
Exporting also attaches the key to the host, so mini and mini-admin log in with it from then on.
Forgot agent's password? Set a new one from your account: sudo sysadminctl -resetPasswordFor agent -newPassword -
If Termius says "no address" with the phone on the tailnet, use the mini's Tailscale IP instead: $mini_ip
EOF
echo
ask "Or paste public keys here, one per line. Press Enter on an empty line when they're in: SSH then takes keys only."
while prompt key ">" && [ -n "$key" ]; do
  add_key "$key"
done

# Locked once both users have a key, unless it is already
if [ ! -e /etc/ssh/sshd_config.d/000-hardening.conf ]; then
  if [ -s ~/.ssh/authorized_keys ] && sudo test -s /Users/agent/.ssh/authorized_keys; then
    lock_ssh
    wait_for "Please test SSH, now limited to keys and the tailnet:" \
"- MacBook: ssh mini 'echo key login works', then ssh -o PubkeyAuthentication=no mini, which must fail with \"Permission denied\"
- Phone: in Termius, connect to mini and to mini-admin, which must log in with the key and not ask for a password.
  mini opens the main chat in tmux, which this script logs in to Claude next
If a test fails, run sudo rm /etc/ssh/sshd_config.d/000-hardening.conf to allow passwords again, and check the keys."
  else
    warn "SSH stays open to passwords until both users have a key: please run this script again to add them"
  fi
fi


section "Claude login for agent"

if ! as_agent zsh -lc '~/.local/bin/claude auth status' &> /dev/null; then
  ask "Please log agent in to Claude: open the link it prints, approve with your claude.ai account, and paste the code back here."
  as_agent zsh -lc 'cd ~ && ~/.local/bin/claude auth login'
  # The boot job may have started Claude before the login, restart it logged in
  as_agent zsh -lc 'tmux respawn-window -k -t main:claude' 2> /dev/null
fi


section "Codex login for agent"

# ChatGPT's device login, since the mini has no browser: the code goes in on another device
if ! as_agent zsh -lc 'codex login status' &> /dev/null; then
  ask "Please log agent in to Codex with your ChatGPT account:"
  cat <<'EOF'
1. On the phone or the MacBook, turn on device code login in ChatGPT's settings, under Security, if it's off
2. Open the link it prints, enter the code it shows and approve Codex
EOF
  as_agent zsh -lc 'cd ~ && codex login --device-auth'
fi


section "GitHub login for agent"

# Its own login to all your repos, so Claude can manage them with gh; it never expires. GitHub's device login, since
# the mini has no browser: the code goes in on another device. Kept in a file, since agent has no keychain
if ! as_agent zsh -lc 'gh auth status' &> /dev/null; then
  ask "Please log agent in to GitHub, with access to all your repos:"
  cat <<'EOF'
1. When it asks to authenticate Git with your GitHub credentials, press Enter for yes
2. Note the one-time code it shows, then press Enter
3. On the phone or the MacBook, open github.com/login/device, enter the code and approve GitHub CLI
EOF
  as_agent zsh -lc 'GH_BROWSER=true gh auth login --hostname github.com --git-protocol https --web \
    --scopes workflow --insecure-storage'
fi
# Git over HTTPS with that login, set again each run since the dotfiles above replace ~/.gitconfig
as_agent zsh -lc 'gh auth status &> /dev/null && gh auth setup-git'


section "Repos"

# The repos, each with its dev server running
prompt repos "Please list the repos to clone into agent's ~/Code, space-separated (name or owner/name), or press Enter to skip:"
for repo in $repos; do
  add_repo "$repo"
done
if [ -n "$repos" ]; then
  # through the boot job, so the dev servers start in agent's login context too
  sudo launchctl kickstart -k system/local.mini-up
  ok "Their dev servers are starting, each in the tmux window named after its repo"
fi

echo
ok "Done"
ask "Please finish with README-mac-mini.md: pin each repo's dev server port in its Vite config (step 8), bring your
Claude memory over from the MacBook (step 9), then ssh mini and answer the main chat's first questions, and check
the boot job with a power cut (step 10)."

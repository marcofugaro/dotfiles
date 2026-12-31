# Helpers shared by setup-mac-mini.sh and update-mac-mini.sh, sourced by each after print.sh. Run from the dotfiles
# folder, since install_blender_mcp reads blender/ from there

# Run a command as agent, from / since it can't enter the private admin home
as_agent() {
  (cd / && sudo -H -u agent "$@")
}

# Let Mosh through the firewall, by the path of its current version
allow_mosh() {
  local mosh_server
  mosh_server="$(readlink -f "$(brew --prefix)/bin/mosh-server")"
  sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add "$mosh_server"
  sudo /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "$mosh_server"
}

# Install the Tailscale daemon that starts at boot, unless it's Homebrew's current one already: installing restarts
# Tailscale, which can drop SSH sessions over it for a moment
install_tailscaled() {
  [ -e /Library/LaunchDaemons/com.tailscale.tailscaled.plist ] &&
    cmp -s "$(brew --prefix)/bin/tailscaled" /usr/local/bin/tailscaled && return
  sudo tailscaled install-system-daemon
}

# Blender Lab's MCP server for agent's Claude and Codex, with its add-on in agent's Blender, which runs in the background
# since the mini has no screen. Each Blender version keeps its own settings and add-ons, so update-mac-mini.sh copies
# and installs them again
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

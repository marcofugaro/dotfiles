#!/bin/bash

# Stop the whole script on Ctrl+C, even when the interrupted command catches it
trap 'exit 130' INT

# Colors and headings for the output, and the helpers shared with setup-mac-mini.sh
source "$(dirname "$0")/utils/print.sh"
source "$(dirname "$0")/utils/mac-mini.sh"

# Say so whenever sudo stops for the admin password
export SUDO_PROMPT="${bold}${yellow}Please enter your admin password, for sudo:${reset} "

# Mac mini update: run from the admin account, in the dotfiles folder, after setup-mac-mini.sh. It updates Homebrew
# packages and refreshes what they leave behind. Restarting Tailscale can drop SSH sessions over it for a moment, so
# run it in tmux.
title "Mac mini update"

# Ask for it once, and keep sudo from asking again while the script runs
sudo -v
while kill -0 "$$" 2> /dev/null; do sudo -n true; sleep 60; done 2> /dev/null &


section "Homebrew update"

brew update && brew upgrade


section "Mosh and Tailscale"

# The new Mosh through the firewall, and the new Tailscale daemon, which brew upgrade leaves on the old version
allow_mosh
install_tailscaled


section "Blender MCP"

install_blender_mcp


# The new Node through the firewall for the status lamp, when it's installed
if [ -e /Library/LaunchDaemons/local.claude-cube.plist ]; then
  "$(dirname "$0")/setup-mac-mini-status-lamp.sh" --update
fi

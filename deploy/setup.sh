#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
CURRENT_USER="$(whoami)"
chmod +x "$SCRIPT_DIR/setup.sh"

echo "Provisioning qopy kiosk from: $REPO_DIR (user: $CURRENT_USER)"

# Install packages
sudo apt update
sudo xargs -a "$REPO_DIR/apt-packages.txt" apt install -y

# Enable CUPS and grant printer admin permissions
sudo usermod -a -G lpadmin "$CURRENT_USER"
sudo systemctl enable --now cups

# Python virtual environment
if [ ! -d "$REPO_DIR/.venv" ]; then
    python3 -m venv "$REPO_DIR/.venv"
fi
"$REPO_DIR/.venv/bin/pip" install -r "$REPO_DIR/requirements.txt"

# Enable systemd service
sudo tee /etc/systemd/system/qopy.service > /dev/null <<SERVICE
[Unit]
Description=qopy ko, qopy mo, qopy nating lahat!
After=local-fs.target

[Service]
Type=simple
User=$CURRENT_USER
WorkingDirectory=$REPO_DIR
ExecStart="$REPO_DIR/.venv/bin/python" "$REPO_DIR/app.py"
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
SERVICE

sudo systemctl daemon-reload
sudo systemctl enable qopy.service
sudo systemctl restart qopy.service

# Install cloudflared
if ! command -v cloudflared > /dev/null 2>&1; then
    ARCH="$(dpkg --print-architecture)"
    curl -L "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}.deb" -o /tmp/cloudflared.deb
    sudo dpkg -i /tmp/cloudflared.deb
    rm -f /tmp/cloudflared.deb
fi

# Enable Cloudflare
CLOUDFLARED_BIN="$(command -v cloudflared)"
sudo tee /etc/systemd/system/qopy-tunnel.service > /dev/null <<TUNNEL
[Unit]
Description=qopy Cloudflare HTTPS Tunnel
After=network-online.target qopy.service
Wants=network-online.target

[Service]
Type=simple
User=$CURRENT_USER
ExecStart=/bin/bash -c 'rm -f /tmp/qopy_tunnel.log && exec $CLOUDFLARED_BIN tunnel --url http://localhost:5000 > /tmp/qopy_tunnel.log 2>&1'
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
TUNNEL

sudo systemctl daemon-reload
sudo systemctl enable qopy-tunnel.service
sudo systemctl restart qopy-tunnel.service

# Configure labwc autostart
mkdir -p "$HOME/.config/labwc"
cat <<AUTOSTART > "$HOME/.config/labwc/autostart"
bash -c 'until curl -s http://localhost:5000/kiosk > /dev/null; do sleep 1; done; for i in {1..15}; do grep -q "trycloudflare.com" /tmp/qopy_tunnel.log 2>/dev/null && break; sleep 1; done; $BROWSER_BIN --kiosk --noerrdialogs --disable-infobars --incognito --password-store=basic http://localhost:5000/kiosk' &
AUTOSTART

# Enable Desktop Autologin and disable screen blanking
sudo raspi-config nonint do_boot_behaviour B4
sudo raspi-config nonint do_blanking 1 || true

echo "Done! Live tunnel URL:"
sleep 4
TUNNEL_URL="$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' /tmp/qopy_tunnel.log 2>/dev/null | head -n 1 || true)"
if [ -n "$TUNNEL_URL" ]; then
    echo "$TUNNEL_URL"
else
    echo "(Still connecting—check /tmp/qopy_tunnel.log in a few seconds)"
fi
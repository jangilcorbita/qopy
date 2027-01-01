#!/usr/bin/env bash
set -euo pipefail

# Provision a qopy Raspberry Pi kiosk unit.
# One-command zero-touch usage for a new unit:
#   QOPY_KIOSK_ID="kiosk-02" \
#   QOPY_CLOUD_URL="https://your-domain.com" \
#   QOPY_PI_SECRET="unique-secret-for-kiosk-02" \
#   QOPY_QRPH_ACCOUNT="..." \
#   QOPY_QRPH_SUFFIX="..." \
#   ./deploy/setup.sh
#
# Pass --force-env to overwrite an existing /etc/qopy.env.

FORCE_ENV=0
for arg in "$@"; do
    case "$arg" in
        --force-env) FORCE_ENV=1 ;;
        *)
            echo "ERROR: Unknown option '$arg'. Supported: --force-env"
            exit 1
            ;;
    esac
done

TARGET_USER="${SUDO_USER:-$(id -un)}"
if [ "$TARGET_USER" = "root" ]; then
    echo "ERROR: Do not run as root directly. Log in as your desktop user and run: ./deploy/setup.sh"
    exit 1
fi

TARGET_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"

run_as_user() {
    if [ "$(id -un)" = "$TARGET_USER" ]; then
        "$@"
    else
        sudo -u "$TARGET_USER" -H "$@"
    fi
}

chmod +x "$SCRIPT_DIR/setup.sh"
echo " Provisioning qopy kiosk"
echo "   Repo : $REPO_DIR"
echo "   User : $TARGET_USER ($TARGET_HOME)"

# System Packages
echo "Installing APT packages"
sudo apt-get update
mapfile -t APT_PKGS < <(grep -Ev '^\s*(#|$)' "$REPO_DIR/apt-packages.txt")

RESOLVED_PKGS=()
for pkg in "${APT_PKGS[@]}"; do
    if [ "$pkg" = "chromium" ] && ! apt-cache show chromium >/dev/null 2>&1; then
        RESOLVED_PKGS+=("chromium-browser")
    else
        RESOLVED_PKGS+=("$pkg")
    fi
done
sudo apt-get install -y "${RESOLVED_PKGS[@]}"

# Hardware Groups (CUPS printing + SANE scanning) and Services
echo "Configuring printer and scanner permissions"
for grp in lpadmin lp scanner; do
    if getent group "$grp" >/dev/null 2>&1; then
        sudo usermod -aG "$grp" "$TARGET_USER" || true
    fi
done
sudo systemctl enable --now cups

# Directories and Python Virtual Environment
echo "Setting up Python .venv and directories"
run_as_user mkdir -p "$REPO_DIR/uploads"
if [ ! -d "$REPO_DIR/.venv" ]; then
    run_as_user python3 -m venv "$REPO_DIR/.venv"
    run_as_user "$REPO_DIR/.venv/bin/pip" install --upgrade pip
fi
run_as_user "$REPO_DIR/.venv/bin/pip" install --prefer-binary -r "$REPO_DIR/requirements.txt"

# Per-Unit Environment File (/etc/qopy.env)
echo "Checking /etc/qopy.env..."
if [ ! -f /etc/qopy.env ] || [ "$FORCE_ENV" -eq 1 ]; then
    {
        printf '# Per-unit qopy configuration\n'
        printf 'QOPY_KIOSK_ID=%s\n' "${QOPY_KIOSK_ID:-kiosk-01}"
        printf 'QOPY_PRINTER_NAME=%s\n' "${QOPY_PRINTER_NAME:-Epson_L3210}"
        printf 'QOPY_DRY_RUN=%s\n' "${QOPY_DRY_RUN:-false}"
        printf 'QOPY_PRINT_TIMEOUT_PER_SHEET=%s\n' "${QOPY_PRINT_TIMEOUT_PER_SHEET:-35}"
        printf 'QOPY_RELEASE_PIN_ON_PRINT_ERROR=%s\n' "${QOPY_RELEASE_PIN_ON_PRINT_ERROR:-true}"
        printf 'QOPY_CLOUD_URL=%s\n' "${QOPY_CLOUD_URL:-}"
        printf 'QOPY_PI_SECRET=%s\n' "${QOPY_PI_SECRET:-}"
        printf 'QOPY_QRPH_ACCOUNT=%s\n' "${QOPY_QRPH_ACCOUNT:-}"
        printf 'QOPY_QRPH_SUFFIX=%s\n' "${QOPY_QRPH_SUFFIX:-}"
    } | sudo tee /etc/qopy.env >/dev/null
    sudo chmod 600 /etc/qopy.env
    echo "      Wrote /etc/qopy.env (chmod 600)."
else
    echo "      Keeping existing /etc/qopy.env (use --force-env to overwrite)."
    sudo sed -i -e '$a\' /etc/qopy.env
    if ! sudo grep -qE '^QOPY_PRINT_TIMEOUT_PER_SHEET=' /etc/qopy.env; then
        printf 'QOPY_PRINT_TIMEOUT_PER_SHEET=%s\n' "${QOPY_PRINT_TIMEOUT_PER_SHEET:-35}" | sudo tee -a /etc/qopy.env >/dev/null
        echo "      Appended QOPY_PRINT_TIMEOUT_PER_SHEET default to /etc/qopy.env."
    fi
    if ! sudo grep -qE '^QOPY_RELEASE_PIN_ON_PRINT_ERROR=' /etc/qopy.env; then
        printf 'QOPY_RELEASE_PIN_ON_PRINT_ERROR=%s\n' "${QOPY_RELEASE_PIN_ON_PRINT_ERROR:-true}" | sudo tee -a /etc/qopy.env >/dev/null
        echo "      Appended QOPY_RELEASE_PIN_ON_PRINT_ERROR default to /etc/qopy.env."
    fi
fi

# Read configured unit ID and printer name safely
UNIT_KIOSK_ID="$(sudo grep -E '^QOPY_KIOSK_ID=' /etc/qopy.env 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '[:space:]' || true)"
UNIT_KIOSK_ID="${UNIT_KIOSK_ID:-kiosk-01}"
PRINTER_NAME="$(sudo grep -E '^QOPY_PRINTER_NAME=' /etc/qopy.env 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '[:space:]' || true)"
PRINTER_NAME="${PRINTER_NAME:-Epson_L3210}"

# Auto-Register Connected Epson USB Printer in CUPS
echo "Checking CUPS printer queue ($PRINTER_NAME)"
if lpstat -p "$PRINTER_NAME" >/dev/null 2>&1; then
    echo "      CUPS queue '$PRINTER_NAME' already configured."
else
    USB_URI="$(sudo lpinfo -v 2>/dev/null | awk '/usb:\/\/EPSON/ {print $2; exit}' || true)"
    ESCPR_PPD="$(sudo lpinfo -m 2>/dev/null | awk 'tolower($0) ~ /l3210/ {print $1; exit}' || true)"
    if [ -z "$ESCPR_PPD" ]; then
        ESCPR_PPD="$(sudo lpinfo -m 2>/dev/null | awk '/escpr/ && tolower($0) ~ /epson/ {print $1; exit}' || true)"
    fi

    if [ -n "$USB_URI" ] && [ -n "$ESCPR_PPD" ]; then
        echo "      Found Epson USB printer: $USB_URI"
        echo "      Using driver PPD: $ESCPR_PPD"
        sudo lpadmin -p "$PRINTER_NAME" -E -v "$USB_URI" -m "$ESCPR_PPD"
        sudo lpadmin -d "$PRINTER_NAME"
        sudo cupsenable "$PRINTER_NAME"
        sudo cupsaccept "$PRINTER_NAME"
        echo "      Registered CUPS queue '$PRINTER_NAME'."
    else
        echo "      NOTE: Epson USB printer not detected right now. Plug it in later and re-run setup.sh"
        echo "            (or configure via http://localhost:631 -> queue name: $PRINTER_NAME)."
    fi
fi

# Enforce stop-printer policy so jams/disconnects pause cleanly for touchscreen recovery
if lpstat -p "$PRINTER_NAME" >/dev/null 2>&1; then
    sudo lpadmin -p "$PRINTER_NAME" -o printer-error-policy=stop-printer || true
    sudo cupsenable "$PRINTER_NAME" || true
    sudo cupsaccept "$PRINTER_NAME" || true
    echo "      Enforced CUPS printer-error-policy=stop-printer on '$PRINTER_NAME'."
fi

# Allow qopy.service user to resume/cancel CUPS queues without interactive sudo prompts
echo "Configuring passwordless CUPS recovery permissions"
CUPSENABLE_BIN="$(PATH="$PATH:/usr/sbin:/sbin" command -v cupsenable || echo /usr/sbin/cupsenable)"
CUPSACCEPT_BIN="$(PATH="$PATH:/usr/sbin:/sbin" command -v cupsaccept || echo /usr/sbin/cupsaccept)"
CANCEL_BIN="$(PATH="$PATH:/usr/sbin:/sbin" command -v cancel || echo /usr/bin/cancel)"
SUDOERS_TMP="$(mktemp)"
cat <<SUDOEOF > "$SUDOERS_TMP"
$TARGET_USER ALL=(root) NOPASSWD: $CUPSENABLE_BIN, $CUPSACCEPT_BIN, $CANCEL_BIN
SUDOEOF
if sudo visudo -cf "$SUDOERS_TMP" >/dev/null 2>&1; then
    sudo install -m 440 -o root -g root "$SUDOERS_TMP" /etc/sudoers.d/qopy-cups
    echo "      Installed /etc/sudoers.d/qopy-cups."
else
    rm -f "$SUDOERS_TMP"
    echo "ERROR: Generated sudoers rule failed visudo validation."
    exit 1
fi
rm -f "$SUDOERS_TMP"

# Validate Python modules before restarting services
echo "Validating Python modules"
run_as_user "$REPO_DIR/.venv/bin/python" -m py_compile \
    "$REPO_DIR/app.py" \
    "$REPO_DIR/pricing.py" \
    "$REPO_DIR/cloud_worker.py" \
    "$REPO_DIR/printer_monitor.py"

# Systemd Units
echo "Installing systemd services"
sudo tee /etc/systemd/system/qopy.service >/dev/null <<SERVICE
[Unit]
Description=qopy Self-Service Print Kiosk
After=network-online.target cups.service
Wants=network-online.target cups.service

[Service]
Type=simple
User=$TARGET_USER
WorkingDirectory=$REPO_DIR
Environment=PYTHONUNBUFFERED=1
EnvironmentFile=/etc/qopy.env
ExecStart="$REPO_DIR/.venv/bin/gunicorn" -w 1 --threads 4 -b 127.0.0.1:5000 app:app
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
SERVICE

sudo tee /etc/systemd/system/qopy-worker.service >/dev/null <<WORKER
[Unit]
Description=qopy Cloud Ink-Pricing Worker
After=network-online.target cups.service
Wants=network-online.target cups.service

[Service]
Type=simple
User=$TARGET_USER
WorkingDirectory=$REPO_DIR
Environment=PYTHONUNBUFFERED=1
EnvironmentFile=/etc/qopy.env
Nice=10
ExecStart="$REPO_DIR/.venv/bin/python" "$REPO_DIR/cloud_worker.py"
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
WORKER

sudo systemctl daemon-reload
sudo systemctl enable qopy.service qopy-worker.service
sudo systemctl restart qopy.service qopy-worker.service

# Chromium Kiosk Autostart
echo "Configuring Chromium kiosk autostart"
BROWSER_BIN="$(command -v chromium || command -v chromium-browser || true)"
if [ -z "$BROWSER_BIN" ]; then
    echo "ERROR: Neither 'chromium' nor 'chromium-browser' found in PATH."
    exit 1
fi

if ! command -v labwc >/dev/null 2>&1; then
    echo "  WARNING: 'labwc' compositor not detected. Autostart targets Raspberry Pi OS Desktop (labwc)."
fi

AUTOSTART_DIR="$TARGET_HOME/.config/labwc"
AUTOSTART_FILE="$AUTOSTART_DIR/autostart"
run_as_user mkdir -p "$AUTOSTART_DIR"
run_as_user touch "$AUTOSTART_FILE"

# Strip any previous qopy-kiosk block so re-runs stay idempotent without wiping other entries
TMP_AUTOSTART="$(mktemp)"
awk '
    /^# >>> qopy-kiosk >>>$/ { skip=1; next }
    /^# <<< qopy-kiosk <<<$/ { skip=0; next }
    !skip { print }
' "$AUTOSTART_FILE" > "$TMP_AUTOSTART"

if command -v lwrespawn >/dev/null 2>&1; then
    KIOSK_LAUNCH="bash -c 'until curl -fsS http://127.0.0.1:5000/kiosk >/dev/null; do sleep 1; done; exec lwrespawn $BROWSER_BIN --kiosk --disable-pinch --overscroll-history-navigation=0 --noerrdialogs --disable-infobars --no-first-run --incognito --disable-session-crashed-bubble --disable-features=Translate --check-for-update-interval=31536000 --password-store=basic http://127.0.0.1:5000/kiosk' &"
else
    KIOSK_LAUNCH="bash -c 'until curl -fsS http://127.0.0.1:5000/kiosk >/dev/null; do sleep 1; done; while true; do $BROWSER_BIN --kiosk --disable-pinch --overscroll-history-navigation=0 --noerrdialogs --disable-infobars --no-first-run --incognito --disable-session-crashed-bubble --disable-features=Translate --check-for-update-interval=31536000 --password-store=basic http://127.0.0.1:5000/kiosk; sleep 2; done' &"
fi

cat <<AUTOSTART >> "$TMP_AUTOSTART"
# >>> qopy-kiosk >>>
$KIOSK_LAUNCH
# <<< qopy-kiosk <<<
AUTOSTART

sudo install -m 644 -o "$TARGET_USER" -g "$TARGET_USER" "$TMP_AUTOSTART" "$AUTOSTART_FILE"
rm -f "$TMP_AUTOSTART"

# Display and Boot Settings
echo "Configuring kiosk display settings"
if command -v raspi-config >/dev/null 2>&1; then
    sudo raspi-config nonint do_boot_behaviour B4 || true
    sudo raspi-config nonint do_blanking 1 || true
fi

# Final Verification
PRINTER_POLICY="$(lpoptions -p "$PRINTER_NAME" 2>/dev/null | grep -oE 'printer-error-policy=[^ ]+' | cut -d= -f2 || true)"

echo ""
echo " qopy provisioning complete!"
printf "  Kiosk ID            : %s\n" "$UNIT_KIOSK_ID"
printf "  Printer queue       : %s (error-policy: %s)\n" "$PRINTER_NAME" "${PRINTER_POLICY:-not-configured}"
printf "  CUPS sudoers        : %s\n" "$([ -f /etc/sudoers.d/qopy-cups ] && echo installed || echo missing)"
printf "  qopy.service        : %s\n" "$(sudo systemctl is-active qopy.service || true)"
printf "  qopy-worker.service : %s\n" "$(sudo systemctl is-active qopy-worker.service || true)"
printf "  cups.service        : %s\n" "$(sudo systemctl is-active cups.service || true)"

if [ ! -f "$REPO_DIR/static/qr_emblem.png" ]; then
    echo "  WARNING: Missing $REPO_DIR/static/qr_emblem.png"
fi

if ! sudo grep -qE '^QOPY_CLOUD_URL=.+' /etc/qopy.env || ! sudo grep -qE '^QOPY_PI_SECRET=.+' /etc/qopy.env || ! sudo grep -qE '^QOPY_QRPH_ACCOUNT=.+' /etc/qopy.env || ! sudo grep -qE '^QOPY_QRPH_SUFFIX=.+' /etc/qopy.env; then
    echo ""
    echo "  ACTION REQUIRED:"
    echo "    1. Edit /etc/qopy.env with your unit's credentials:"
    echo "         sudo nano /etc/qopy.env"
    echo "    2. Restart services:"
    echo "         sudo systemctl restart qopy.service qopy-worker.service"
fi

echo ""
echo "  Reboot to apply group changes and launch kiosk mode:"
echo "  sudo reboot"
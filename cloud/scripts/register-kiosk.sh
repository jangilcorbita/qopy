#!/usr/bin/env bash
set -euo pipefail

# Register or update a kiosk unit in Cloudflare D1 (qopy-db).
# Usage:
#   KIOSK_ID=kiosk-02 \
#   KIOSK_NAME="Mapúa Makati" \
#   LOCATION_LABEL="Makati Campus · 2nd Floor" \
#   ADDRESS="1191 Pablo Ocampo Sr. Ext, Makati" \
#   LAT=14.5665 \
#   LNG=121.0155 \
#   HOURS="Mon–Sat · 7:00 AM – 8:00 PM" \
#   QRPH_ACCOUNT="..." \
#   QRPH_SUFFIX="..." \
#   PI_SECRET="unique-kiosk-02-pi-secret" \
#   DEVICE_SECRET="unique-kiosk-02-esp32-secret" \
#   ./scripts/register-kiosk.sh

: "${KIOSK_ID:?Set KIOSK_ID (e.g. kiosk-02)}"
: "${KIOSK_NAME:?Set KIOSK_NAME (e.g. 'Mapúa Makati')}"
LOCATION_LABEL="${LOCATION_LABEL:-Self-Service Print Unit}"
ADDRESS="${ADDRESS:-}"
LAT="${LAT:-NULL}"
LNG="${LNG:-NULL}"
HOURS="${HOURS:-Daily · Self-Service}"
ACTIVE="${ACTIVE:-1}"
QRPH_ACCOUNT="${QRPH_ACCOUNT:-}"
QRPH_SUFFIX="${QRPH_SUFFIX:-}"
PI_SECRET="${PI_SECRET:-}"
DEVICE_SECRET="${DEVICE_SECRET:-}"

sql_str() {
    local val="$1"
    if [ -z "$val" ]; then
        printf "NULL"
    else
        printf "'%s'" "${val//\'/\'\'}"
    fi
}

sha256_hex() {
    if command -v sha256sum >/dev/null 2>&1; then
        printf "%s" "$1" | sha256sum | awk '{print $1}'
    else
        printf "%s" "$1" | shasum -a 256 | awk '{print $1}'
    fi
}

PI_HASH=""
DEV_HASH=""
[ -n "$PI_SECRET" ] && PI_HASH="$(sha256_hex "$PI_SECRET")"
[ -n "$DEVICE_SECRET" ] && DEV_HASH="$(sha256_hex "$DEVICE_SECRET")"

SQL="INSERT INTO kiosks (kiosk_id, name, location_label, address, lat, lng, hours, active, qrph_account, qrph_suffix, pi_secret_hash, device_secret_hash)
VALUES ($(sql_str "$KIOSK_ID"), $(sql_str "$KIOSK_NAME"), $(sql_str "$LOCATION_LABEL"), $(sql_str "$ADDRESS"), ${LAT}, ${LNG}, $(sql_str "$HOURS"), ${ACTIVE}, $(sql_str "$QRPH_ACCOUNT"), $(sql_str "$QRPH_SUFFIX"), $(sql_str "$PI_HASH"), $(sql_str "$DEV_HASH"))
ON CONFLICT(kiosk_id) DO UPDATE SET
  name = excluded.name,
  location_label = excluded.location_label,
  address = excluded.address,
  lat = excluded.lat,
  lng = excluded.lng,
  hours = excluded.hours,
  active = excluded.active,
  qrph_account = COALESCE(excluded.qrph_account, kiosks.qrph_account),
  qrph_suffix = COALESCE(excluded.qrph_suffix, kiosks.qrph_suffix),
  pi_secret_hash = COALESCE(excluded.pi_secret_hash, kiosks.pi_secret_hash),
  device_secret_hash = COALESCE(excluded.device_secret_hash, kiosks.device_secret_hash);"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$(dirname "$SCRIPT_DIR")"

npx wrangler d1 execute qopy-db --remote --command "$SQL"
echo "Registered/updated kiosk '$KIOSK_ID' ($KIOSK_NAME) in qopy-db."
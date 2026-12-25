#!/usr/bin/env bash
set -euo pipefail

export BOXD_SCREEN_GEOMETRY="${BOXD_SCREEN_GEOMETRY:-1280x800}"

rm -f /tmp/.X*-lock /tmp/.X11-unix/X* 2>/dev/null || true
rm -f \
  /home/box/.config/chromium/SingletonLock \
  /home/box/.config/chromium/SingletonSocket \
  /home/box/.config/chromium/SingletonCookie \
  /home/box/.config/chromium-box/*/SingletonLock \
  /home/box/.config/chromium-box/*/SingletonSocket \
  /home/box/.config/chromium-box/*/SingletonCookie \
  2>/dev/null || true
mkdir -p /run/boxd /home/box/forks /home/box/.rokbot/cookies /workspace /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix
chmod 0700 /home/box/.rokbot/cookies

# Persist & sync machine-id so Chromium device identity and D-Bus agree across restarts.
mid_file="/home/box/.rokbot/machine-id"
mid=""
if [[ -f "${mid_file}" ]]; then
  mid="$(tr -d ' \r\n' < "${mid_file}" 2>/dev/null || true)"
fi
if ! [[ "${mid}" =~ ^[0-9a-f]{32}$ ]]; then
  mid="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
  printf '%s\n' "${mid}" > "${mid_file}"
  chmod 0644 "${mid_file}"
fi
mkdir -p /var/lib/dbus
printf '%s\n' "${mid}" > /etc/machine-id
printf '%s\n' "${mid}" > /var/lib/dbus/machine-id
chmod 0444 /etc/machine-id /var/lib/dbus/machine-id 2>/dev/null || true

# Persist 64-hex device seed for deterministic stealth persona selection.
seed_file="/home/box/.rokbot/device-seed"
seed=""
if [[ -f "${seed_file}" ]]; then
  seed="$(tr -d ' \r\n' < "${seed_file}" 2>/dev/null || true)"
fi
if ! [[ "${seed}" =~ ^[0-9a-f]{64}$ ]]; then
  seed="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
  printf '%s\n' "${seed}" > "${seed_file}"
  chmod 0600 "${seed_file}"
fi

token_file="${BOXD_TOKEN_FILE:-/run/boxd/token}"
if [[ -n "${BOXD_TOKEN:-}" ]]; then
  printf '%s\n' "${BOXD_TOKEN}" > "${token_file}"
  chmod 0600 "${token_file}"
  export BOXD_TOKEN_FILE="${token_file}"
  unset BOXD_TOKEN
elif [[ ! -f "${token_file}" ]]; then
  echo "boxd-entrypoint: WARNING: BOXD_TOKEN not set; generating ephemeral dev token" >&2
  python3 -c 'import secrets; print(secrets.token_hex(24))' > "${token_file}"
  chmod 0600 "${token_file}"
  export BOXD_TOKEN_FILE="${token_file}"
fi

if [[ ! -f /run/boxd/vnc-tokens ]]; then
  printf '1: 127.0.0.1:5901\n' > /run/boxd/vnc-tokens
fi

chown -R box:box /run/boxd /home/box /workspace
if [[ -f "${token_file}" ]]; then
  chmod 0600 "${token_file}"
fi
chmod 0700 /home/box/.rokbot/cookies
chmod 0600 "${seed_file}"

# Pre-initialize /run/boxd/stealth-state.json so immediate Chromium launches pick it up.
if [[ -f /usr/local/share/rokbot/stealth/stealth-daemon.mjs ]]; then
  su -s /bin/sh box -c "HOME=/home/box TZ='${TZ:-UTC}' /usr/bin/node /usr/local/share/rokbot/stealth/stealth-daemon.mjs --init-state >/dev/null 2>&1" || true
fi

exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/boxd.conf

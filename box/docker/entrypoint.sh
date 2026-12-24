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
mkdir -p /run/boxd /home/box/forks /workspace /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix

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

exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/boxd.conf

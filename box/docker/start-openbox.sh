#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:1}"
disp_num="${DISPLAY#:}"
disp_num="${disp_num%%.*}"

for _ in $(seq 1 50); do
  if [[ -S "/tmp/.X11-unix/X${disp_num}" ]] && xsetroot -solid "#1e293b" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

feh --no-fehbg --bg-scale /usr/share/rokbot/wallpaper.png || xsetroot -solid "#1e293b"

exec /usr/bin/openbox-session

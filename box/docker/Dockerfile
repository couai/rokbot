# syntax=docker/dockerfile:1

# --- Stage 1: build static boxd binary (linux/amd64 & linux/arm64) ---
FROM --platform=$BUILDPLATFORM golang:1.24-bookworm AS builder

ARG TARGETOS=linux
ARG TARGETARCH

WORKDIR /src
COPY daemon/go.mod ./
RUN go mod download || true

COPY daemon/ ./
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w" -o /out/boxd ./cmd/boxd

# --- Stage 2: runtime computer image ---
FROM debian:bookworm-slim

ARG DEBIAN_MIRROR=
ARG BOX_IMAGE_VERSION=
ARG BOX_IMAGE_DIGEST=

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    DISPLAY=:1 \
    BOXD_HOME=/home/box \
    BOXD_FS_ROOTS=/home/box:/workspace:/tmp:/data/agents \
    BOXD_GUI=x11 \
    BOXD_DISPLAY=:1 \
    BOXD_TOKEN_FILE=/run/boxd/token \
    BOXD_VNC_TOKEN_FILE=/run/boxd/vnc-tokens \
    BOXD_IMAGE_VERSION=${BOX_IMAGE_VERSION} \
    BOXD_IMAGE_DIGEST=${BOX_IMAGE_DIGEST} \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium

RUN if [ -n "${DEBIAN_MIRROR}" ]; then \
      MIRROR_URL="${DEBIAN_MIRROR}"; \
      case "${MIRROR_URL}" in http://*|https://*) ;; *) MIRROR_URL="http://${MIRROR_URL}" ;; esac; \
      sed -i "s|http://deb.debian.org/debian-security|${MIRROR_URL}/debian-security|g; s|http://deb.debian.org/debian|${MIRROR_URL}/debian|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
    && apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      jq \
      procps \
      supervisor \
      xvfb \
      openbox \
      tigervnc-standalone-server \
      novnc \
      websockify \
      xdotool \
      xclip \
      scrot \
      wmctrl \
      ffmpeg \
      tzdata \
      x11-utils \
      x11-xserver-utils \
      xterm \
      tint2 \
      feh \
      pcmanfm \
      adwaita-icon-theme \
      hicolor-icon-theme \
      chromium \
      nodejs \
      npm \
      python3 \
      python3-pip \
      python3-venv \
      libreoffice-writer \
      libreoffice-calc \
      libreoffice-impress \
      poppler-utils \
      fontconfig \
      fonts-opensymbol \
      fonts-dejavu-core \
      fonts-liberation \
      fonts-crosextra-carlito \
      fonts-crosextra-caladea \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
      fonts-wqy-zenhei \
      dbus-x11 \
    && pip3 install --no-cache-dir --break-system-packages \
      python-docx \
      openpyxl \
      python-pptx \
      pypdf \
      pdfplumber \
      pillow \
    && npm install -g @playwright/mcp \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/*

COPY docker/fonts/31-rokbot-office-substitutes.conf /etc/fonts/conf.d/31-rokbot-office-substitutes.conf

RUN fc-cache -f \
    && soffice --headless --version \
    && pdftoppm -v 2>&1 | head -n 1 \
    && python3 -c 'import docx, openpyxl, pptx, pypdf, pdfplumber, PIL' \
    && [ "$(fc-match -f '%{family[0]}' 'Calibri')" = "Carlito" ] \
    && [ "$(fc-match -f '%{family[0]}' 'Cambria')" = "Caladea" ]

RUN useradd -m -s /bin/bash -u 1000 box \
    && mkdir -p /workspace /home/box/forks /home/box/.rokbot/cookies /run/boxd /var/log/supervisor /tmp/.X11-unix /usr/local/share/rokbot/stealth \
    && chmod 1777 /tmp/.X11-unix \
    && chmod 0700 /home/box/.rokbot/cookies \
    && chown -R box:box /home/box /workspace /run/boxd /var/log/supervisor

COPY --from=builder /out/boxd /usr/local/bin/boxd
COPY docker/supervisord.conf /etc/supervisor/conf.d/boxd.conf
COPY docker/entrypoint.sh /usr/local/bin/boxd-entrypoint.sh
COPY docker/chromium-box /usr/local/bin/chromium-box
COPY docker/sand-box-timezone /usr/local/bin/sand-box-timezone
COPY docker/box-doctor /usr/local/bin/box-doctor
COPY docker/rokbot-office /usr/local/bin/rokbot-office
COPY docker/rokbot-stealth /usr/local/bin/rokbot-stealth
COPY docker/rokbot-shared-browser /usr/local/bin/rokbot-shared-browser
COPY docker/stealth/*.mjs /usr/local/share/rokbot/stealth/
COPY docker/chromium-policy.json /etc/chromium/policies/managed/rokbot-policy.json
COPY docker/start-openbox.sh /usr/local/bin/start-openbox.sh
COPY docker/openbox/autostart /etc/xdg/openbox/autostart
COPY docker/openbox/menu.xml /etc/xdg/openbox/menu.xml
COPY docker/tint2/tint2rc /etc/xdg/tint2/tint2rc
COPY docker/applications/*.desktop /usr/share/applications/
COPY docker/make-wallpaper.py /usr/local/share/rokbot/make-wallpaper.py
RUN chmod +x \
      /usr/local/bin/boxd \
      /usr/local/bin/boxd-entrypoint.sh \
      /usr/local/bin/chromium-box \
      /usr/local/bin/sand-box-timezone \
      /usr/local/bin/box-doctor \
      /usr/local/bin/rokbot-office \
      /usr/local/bin/rokbot-stealth \
      /usr/local/bin/rokbot-shared-browser \
      /usr/local/bin/start-openbox.sh \
      /etc/xdg/openbox/autostart \
      /usr/local/share/rokbot/make-wallpaper.py \
    && ln -sf /usr/local/bin/rokbot-office /usr/local/bin/office \
    && python3 /usr/local/share/rokbot/make-wallpaper.py /usr/share/rokbot/wallpaper.png \
    && chmod 0644 /etc/xdg/tint2/tint2rc /etc/chromium/policies/managed/rokbot-policy.json /etc/fonts/conf.d/31-rokbot-office-substitutes.conf /usr/share/applications/rokbot-*.desktop /usr/share/rokbot/wallpaper.png /usr/local/share/rokbot/stealth/*.mjs

EXPOSE 1337 1339 6080 6081 14001 14002 14003 14004 14005 14006 14007 14008

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:1337/health >/dev/null || exit 1

WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/boxd-entrypoint.sh"]

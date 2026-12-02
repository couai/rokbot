/**
 * Reusable Instabox host-direct box template specification.
 *
 * Captures the verified slim host-direct layout (rootfs unpacked at /srv/rokbot-box/rootfs,
 * systemd RootDirectory= + MountAPIVFS=yes, loopback execution gateway on 127.0.0.1:18443,
 * nftables table `inet rokbot_guard` blocking app ports externally while always keeping port 22,
 * and systemd unit masks for instabox-image/docker/containerd).
 *
 * Secrets (ROKBOT_NODE_TOKEN) are never embedded in scripts or logs; the install script reads
 * ROKBOT_NODE_TOKEN strictly from the process environment passed via Instabox exec `envs`.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

export const INSTABOX_HOST_DIRECT_GATEWAY_PORT = 18443;
export const INSTABOX_HOST_DIRECT_DESKTOP_PORT = 6080;
export const INSTABOX_EDGE_COOKIE_NAME = '__Host-instabox_port_auth';
export const INSTABOX_DEFAULT_TEMPLATE_ID = 'agent-browser';
export const INSTABOX_DEFAULT_BOX_IMAGE =
  'ghcr.io/hongfaqiu/rokbot-box-input:30aa71d-gw';

export const INSTABOX_DEFAULT_SPEC = Object.freeze({
  vcpus: 4,
  memMiB: 8192,
  rootDiskGiB: 16,
  persistentDiskGiB: 20,
});

/** Preferred ready snapshots in descending order of readiness and slimness. */
export const INSTABOX_PREFERRED_SNAPSHOTS = Object.freeze([
  'box-native-root-v2-slim',
  'box-native-root-v1',
  'box-7891cb0',
]);

export const INSTABOX_KNOWN_SLIM_SNAPSHOT_ID = 'sn_agrdfxohs2z75ps6apqhxckvoi';

/** Systemd units masked on host-direct machines so docker/instabox-image do not compete with box. */
export const INSTABOX_MASKED_UNITS = Object.freeze([
  'instabox-image.service',
  'containerd.service',
  'docker.service',
  'docker.socket',
]);

/** App ports restricted to loopback by inet rokbot_guard (port 22 is NEVER blocked). */
export const INSTABOX_GUARD_BLOCKED_PORTS = Object.freeze([
  1337, 1338, 1339, 5900, 6080, 6081, 18443,
]);
export const INSTABOX_GUARD_FORK_PORT_RANGE = '14000-14256';

/** Pure Node built-in files copied into /srv/rokbot-gateway when bootstrapping a fresh machine. */
export const INSTABOX_GATEWAY_FILES = Object.freeze([
  'deploy/execution-gateway.mjs',
  'deploy/execution-tailcat.mjs',
  'clients/shared/tailcat-process.mjs',
  'runtime/box-desktop-display.mjs',
  'server/storage.mjs',
  'server/security.mjs',
  'server/proxy.mjs',
]);

/** Rootfs directory that carries the 7 execution-gateway files inside the box image. */
export const INSTABOX_ROOTFS_IMAGE_DIR = '/opt/sand/sand-host';

export const INSTABOX_ROOTFS_GATEWAY_DIR = `${INSTABOX_ROOTFS_IMAGE_DIR}/gateway`;

/**
 * Large non-runtime paths excluded via `tar --exclude` when unpacking the box rootfs on a
 * fresh 16 GiB Instabox root disk. Keeps `/opt/google/chrome` (primary browser required by
 * `box-doctor` and browser automation) while dropping experimental Chrome channels and toolchains.
 */
export const INSTABOX_ROOTFS_TAR_EXCLUDES = Object.freeze([
  'usr/lib/rustlib',
  'usr/lib/jvm',
  'usr/lib/libreoffice',
  'usr/share/doc',
  'usr/share/man',
  'opt/rust',
  'opt/npm',
  'opt/google/chrome-157',
  'opt/google/chrome-next',
]);

/** Root-disk free-space threshold (KiB, ~7 GiB) below which all of `opt/google` is also excluded. */
export const INSTABOX_ROOTFS_TIGHT_DISK_KIB = 7_340_032;

const HOST_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function assertValidPort(port, label) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    throw new Error(`${label} must be an integer between 1024 and 65535`);
  }
  if (num === 22) {
    throw new Error('Port 22 is reserved for Instabox exec and must never be modified or blocked');
  }
  return num;
}

export function assertValidNodeToken(token) {
  const value = String(token ?? '');
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(value)) {
    throw new Error('ROKBOT_NODE_TOKEN must contain 32-256 URL-safe characters');
  }
  return value;
}

export function assertValidBoxImage(image) {
  const value = String(image ?? '').trim();
  if (!/^[a-z0-9][a-z0-9._\-/]*:[A-Za-z0-9._-]+$/i.test(value)) {
    throw new Error('Invalid box image reference');
  }
  return value;
}

/** Generate /etc/rokbot-guard.nft blocking app ports externally while always leaving port 22 open. */
export function renderRokbotGuardNft({ gatewayPort = INSTABOX_HOST_DIRECT_GATEWAY_PORT } = {}) {
  const port = assertValidPort(gatewayPort, 'gatewayPort');
  const blocked = [...new Set([...INSTABOX_GUARD_BLOCKED_PORTS, port])]
    .filter(p => p !== 22)
    .sort((a, b) => a - b);
  return [
    '#!/usr/sbin/nft -f',
    '# RokBot host-direct box guard: keep app ports on loopback only.',
    '# Instabox exec channel uses sshd:22; port 22 is never blocked.',
    'table inet rokbot_guard',
    'delete table inet rokbot_guard',
    'table inet rokbot_guard {',
    '\tchain input {',
    '\t\ttype filter hook input priority filter; policy accept;',
    '\t\tiif lo accept',
    `\t\ttcp dport { ${blocked.join(', ')} } drop`,
    `\t\ttcp dport ${INSTABOX_GUARD_FORK_PORT_RANGE} drop`,
    '\t}',
    '}',
    '',
  ].join('\n');
}

/** Generate /etc/systemd/system/rokbot-box.service (host-direct chroot via systemd RootDirectory=). */
export function renderRokbotBoxService() {
  return [
    '[Unit]',
    'Description=RokBot box (host-direct chroot)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'RootDirectory=/srv/rokbot-box/rootfs',
    'MountAPIVFS=yes',
    'BindPaths=/srv/rokbot-box/home:/home/box',
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectControlGroups=no',
    'CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_FSETID CAP_FOWNER CAP_MKNOD CAP_NET_RAW CAP_SETGID CAP_SETUID CAP_SETFCAP CAP_SETPCAP CAP_NET_BIND_SERVICE CAP_SYS_CHROOT CAP_KILL CAP_AUDIT_WRITE',
    'Delegate=yes',
    'KillMode=control-group',
    'Restart=no',
    'Environment=HOME=/root',
    'Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'Environment=DISPLAY=:1',
    'Environment=LANG=C.UTF-8',
    'Environment=LC_ALL=C.UTF-8',
    'Environment=EXEC_DAEMON_CWD=/workspace',
    'Environment=BROWSER=/usr/local/bin/box-chrome',
    'Environment=COREPACK_HOME=/usr/local/share/corepack',
    'Environment=DEBIAN_FRONTEND=noninteractive',
    'Environment=SAND_DISABLE_TELEMETRY=1',
    'Environment=SAND_BOX_SCRIPT_SYNC_DISABLED=1',
    'ExecStart=/usr/local/bin/start-sand-box',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

/** Generate /etc/systemd/system/rokbot-gateway.service (loopback execution gateway). */
export function renderRokbotGatewayService() {
  return [
    '[Unit]',
    'Description=RokBot execution gateway (host-direct, loopback only)',
    'After=network-online.target rokbot-box.service',
    'Wants=network-online.target rokbot-box.service',
    '',
    '[Service]',
    'Type=simple',
    'WorkingDirectory=/srv/rokbot-gateway',
    'EnvironmentFile=/etc/rokbot-gateway.env',
    'ExecStart=/usr/local/bin/node deploy/execution-gateway.mjs',
    'Restart=always',
    'RestartSec=3',
    'KillMode=mixed',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

/** Generate /etc/systemd/system/rokbot-guard.service. */
export function renderRokbotGuardService() {
  return [
    '[Unit]',
    'Description=RokBot guard: app ports loopback-only',
    'DefaultDependencies=no',
    'After=network-pre.target',
    'Before=network.target',
    'Wants=network-pre.target',
    '',
    '[Service]',
    'Type=oneshot',
    'RemainAfterExit=yes',
    'ExecStart=/usr/sbin/nft -f /etc/rokbot-guard.nft',
    'ExecStop=/usr/sbin/nft delete table inet rokbot_guard',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

/** Generate /etc/rokbot-gateway.env contents (intended for mode 0600, root:root). */
export function renderGatewayEnv({
  nodeToken,
  boxHost = '127.0.0.1',
  boxToken = 'local',
  gatewayPort = INSTABOX_HOST_DIRECT_GATEWAY_PORT,
  bind = '127.0.0.1',
  desktopPort = INSTABOX_HOST_DIRECT_DESKTOP_PORT,
  dataDir = '/srv/rokbot-gateway/data',
} = {}) {
  const token = assertValidNodeToken(nodeToken);
  const port = assertValidPort(gatewayPort, 'gatewayPort');
  const desktop = assertValidPort(desktopPort, 'desktopPort');
  if (!/^[A-Za-z0-9.-]+$/.test(boxHost)) throw new Error('Invalid boxHost');
  if (!/^[A-Za-z0-9.:-]+$/.test(bind)) throw new Error('Invalid bind address');
  if (!/^[A-Za-z0-9._-]+$/.test(boxToken)) throw new Error('Invalid boxToken');
  if (!/^\/[A-Za-z0-9._/-]+$/.test(dataDir)) throw new Error('Invalid dataDir');
  return [
    `ROKBOT_NODE_TOKEN=${token}`,
    `ROKBOT_BOX_HOST=${boxHost}`,
    `ROKBOT_BOX_TOKEN=${boxToken}`,
    `ROKBOT_NODE_PORT=${port}`,
    `ROKBOT_NODE_BIND=${bind}`,
    `ROKBOT_NODE_DATA_DIR=${dataDir}`,
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    `ROKBOT_DESKTOP_PORT=${desktop}`,
    '',
  ].join('\n');
}

/**
 * Reclaim root-disk space on a clean `agent-browser` host BEFORE pulling/unpacking the box rootfs.
 * Never touches `/data/containerd`, `/data/docker`, `/srv/rokbot-box`, `/etc/fstab`, or port 22.
 */
export function renderHostPreUnpackSlimSteps() {
  return [
    '# Reclaim host root disk space before unpacking rootfs (never touches /etc/fstab or port 22)',
    'sudo rm -rf /opt/rust /opt/npm /var/cache/apt/archives/*.deb /var/lib/apt/lists/* 2>/dev/null || true',
    'if command -v apt-get >/dev/null 2>&1; then',
    '  sudo env DEBIAN_FRONTEND=noninteractive apt-get purge -y "chromium*" "libreoffice*" "openjdk-*" "default-jre*" >/dev/null 2>&1 || true',
    '  sudo env DEBIAN_FRONTEND=noninteractive apt-get autoremove -y >/dev/null 2>&1 || true',
    '  sudo apt-get clean >/dev/null 2>&1 || true',
    'fi',
    'sudo rm -rf /usr/share/doc/* /usr/share/man/* /usr/share/info/* 2>/dev/null || true',
  ].join('\n');
}

/**
 * Relocate containerd and docker storage onto `/data` (20 GiB) before `docker pull` so image
 * layers never fill the 16 GiB root disk. Idempotent: preserves existing `/data/containerd` data.
 */
export function renderContainerRuntimeRelocationSteps() {
  return [
    '# Ensure containerd and docker store layers on /data instead of the 16 GiB root disk',
    'if [ -d /data ]; then',
    '  runtime_need_restart=0',
    '  sudo mkdir -p /data/containerd /data/docker /etc/containerd /etc/docker',
    '  if [ ! -f /etc/containerd/config.toml ] || ! grep -qE \'^root[[:space:]]*=[[:space:]]*.*\\/data\\/containerd\' /etc/containerd/config.toml; then',
    '    sudo systemctl stop docker.service docker.socket containerd.service >/dev/null 2>&1 || true',
    '    if [ ! -s /etc/containerd/config.toml ] && command -v containerd >/dev/null 2>&1; then',
    '      sudo containerd config default | sudo tee /etc/containerd/config.toml >/dev/null',
    '    fi',
    '    if [ -s /etc/containerd/config.toml ] && grep -qE \'^[[:space:]]*#?[[:space:]]*root[[:space:]]*=\' /etc/containerd/config.toml; then',
    '      sudo sed -i -E \'0,/^[[:space:]]*#?[[:space:]]*root[[:space:]]*=.*/s||root = "/data/containerd"|\' /etc/containerd/config.toml',
    '    elif [ -s /etc/containerd/config.toml ]; then',
    '      sudo sed -i \'1i root = "/data/containerd"\' /etc/containerd/config.toml',
    '    else',
    '      printf \'root = "/data/containerd"\\n\' | sudo tee /etc/containerd/config.toml >/dev/null',
    '    fi',
    '    sudo rm -rf /var/lib/containerd/* 2>/dev/null || true',
    '    runtime_need_restart=1',
    '  fi',
    '  if [ ! -f /etc/docker/daemon.json ] || ! grep -q \'"/data/docker"\' /etc/docker/daemon.json; then',
    '    sudo systemctl stop docker.service docker.socket >/dev/null 2>&1 || true',
    '    "$NODE_BIN" -e \'const fs=require("fs"); let cfg={}; try{ cfg=JSON.parse(fs.readFileSync("/etc/docker/daemon.json","utf8")); }catch{} cfg["data-root"]="/data/docker"; fs.writeFileSync("/tmp/rokbot-docker-daemon.json", JSON.stringify(cfg)+"\\n");\'',
    '    sudo mv -f /tmp/rokbot-docker-daemon.json /etc/docker/daemon.json',
    '    sudo chmod 644 /etc/docker/daemon.json',
    '    sudo rm -rf /var/lib/docker/* 2>/dev/null || true',
    '    runtime_need_restart=1',
    '  fi',
    '  if [ "$runtime_need_restart" -eq 1 ]; then',
    '    sudo systemctl unmask containerd.service docker.socket docker.service >/dev/null 2>&1 || true',
    '    sudo systemctl restart containerd.service docker.service',
    '  fi',
    'fi',
  ].join('\n');
}

/**
 * Reusable root-disk cleanup steps matching `box-native-root-v2-slim`.
 * Never modifies /etc/fstab, never reboots, and never touches /srv/rokbot-box or port 22.
 */
export function renderRootSlimSteps() {
  return [
    '# Slim root disk (matches box-native-root-v2-slim; never touches /etc/fstab or port 22)',
    'sudo rm -rf /data/containerd /data/docker /var/lib/containerd /var/lib/docker /opt/rust /opt/npm /var/cache/apt/archives/*.deb /var/lib/apt/lists/* 2>/dev/null || true',
    'if command -v apt-get >/dev/null 2>&1; then',
    '  sudo env DEBIAN_FRONTEND=noninteractive apt-get purge -y "chromium*" "libreoffice*" "openjdk-*" "default-jre*" >/dev/null 2>&1 || true',
    '  sudo env DEBIAN_FRONTEND=noninteractive apt-get autoremove -y >/dev/null 2>&1 || true',
    '  sudo apt-get clean >/dev/null 2>&1 || true',
    'fi',
    'sudo rm -rf /usr/share/doc/* /usr/share/man/* /usr/share/info/* 2>/dev/null || true',
  ].join('\n');
}

/**
 * Pack the pure-Node execution gateway files from the local Host tree into a compact base64 gzip
 * JSON archive so fresh Instabox machines can bootstrap /srv/rokbot-gateway without external repos.
 */
export async function packGatewayBundle(hostRoot = HOST_ROOT) {
  const files = {};
  for (const rel of INSTABOX_GATEWAY_FILES) {
    files[rel] = await readFile(join(hostRoot, rel), 'utf8');
  }
  return gzipSync(Buffer.from(JSON.stringify(files), 'utf8')).toString('base64');
}

/**
 * Build the idempotent shell script executed on the Instabox machine via `/exec`.
 *
 * Security invariants:
 * - `ROKBOT_NODE_TOKEN` is NEVER interpolated into the returned script; it is read from the exec
 *   environment (`$ROKBOT_NODE_TOKEN`) and written atomically with chmod 600.
 * - Never modifies `/etc/fstab`, never reboots, never blocks TCP port 22.
 * - Already-running `rokbot-box.service` is left running (no desktop reset).
 */
export function renderHostDirectInstallScript({
  gatewayPort = INSTABOX_HOST_DIRECT_GATEWAY_PORT,
  desktopPort = INSTABOX_HOST_DIRECT_DESKTOP_PORT,
  boxImage = INSTABOX_DEFAULT_BOX_IMAGE,
  slimRoot = false,
  updateGatewayEnv = true,
} = {}) {
  const port = assertValidPort(gatewayPort, 'gatewayPort');
  const desktop = assertValidPort(desktopPort, 'desktopPort');
  const safeImage = boxImage ? assertValidBoxImage(boxImage) : null;

  const lines = [
    'set -euo pipefail',
    'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'NODE_BIN="$(command -v node || echo /usr/local/bin/node)"',
    '',
  ];

  if (updateGatewayEnv) {
    lines.push(
      'if [ -z "${ROKBOT_NODE_TOKEN:-}" ]; then',
      '  echo "ROKBOT_NODE_TOKEN env var is required" >&2',
      '  exit 2',
      'fi',
      '',
    );
  }

  // 1. Ensure /srv/rokbot-box/rootfs is unpacked (skip when already present on pre-baked snapshot).
  lines.push(
    'sudo mkdir -p /srv/rokbot-box/home /srv/rokbot-box/workspace /srv/rokbot-box/etc',
    'if [ ! -x /srv/rokbot-box/rootfs/usr/local/bin/start-sand-box ]; then',
  );
  if (safeImage) {
    const indent = text => text.split('\n').map(line => `  ${line}`).join('\n');
    const tarExcludes = INSTABOX_ROOTFS_TAR_EXCLUDES.map(entry => `'--exclude=${entry}'`).join(' ');
    lines.push(
      `  echo "Unpacking host-direct box rootfs from ${safeImage}..."`,
      indent(renderHostPreUnpackSlimSteps()),
      indent(renderContainerRuntimeRelocationSteps()),
      '  sudo systemctl unmask docker.socket docker.service containerd.service >/dev/null 2>&1 || true',
      '  sudo systemctl start containerd.service docker.service >/dev/null 2>&1 || true',
      '  pull_log="/tmp/rokbot-box-pull.log"',
      '  if [ -d /data ]; then pull_log="/data/rokbot-box-pull.log"; fi',
      `  if ! sudo docker image inspect ${safeImage} >/dev/null 2>&1; then`,
      '    pull_ok=0',
      '    for attempt in 1 2 3; do',
      `      if sudo docker pull ${safeImage} >"$pull_log" 2>&1; then pull_ok=1; break; fi`,
      '      sleep 4',
      '    done',
      '    if [ "$pull_ok" -ne 1 ]; then',
      '      tail -n 20 "$pull_log" >&2 || true',
      '      exit 1',
      '    fi',
      '  fi',
      '  sudo rm -rf /srv/rokbot-box/rootfs.new',
      '  sudo mkdir -p /srv/rokbot-box/rootfs.new',
      `  tar_excludes=(${tarExcludes})`,
      '  avail_kb="$(df -Pk / | awk \'NR==2 {print $4}\')"',
      `  if [ -n "$avail_kb" ] && [ "$avail_kb" -lt ${INSTABOX_ROOTFS_TIGHT_DISK_KIB} ]; then`,
      '    tar_excludes+=(--exclude=opt/google)',
      '  fi',
      `  cid="$(sudo docker create ${safeImage})"`,
      '  cleanup_cid() { [ -n "${cid:-}" ] && sudo docker rm -f "$cid" >/dev/null 2>&1 || true; }',
      '  trap cleanup_cid EXIT',
      '  sudo docker export "$cid" | sudo tar -xf - "${tar_excludes[@]}" -C /srv/rokbot-box/rootfs.new',
      '  cleanup_cid',
      '  cid=""',
      '  trap - EXIT',
      '  if [ -d /srv/rokbot-box/rootfs.new/usr/share/locale ]; then',
      '    sudo find /srv/rokbot-box/rootfs.new/usr/share/locale -mindepth 1 -maxdepth 1 ! -name \'en*\' ! -name \'zh*\' -exec rm -rf {} + 2>/dev/null || true',
      '  fi',
      '  sudo rm -rf /srv/rokbot-box/rootfs',
      '  sudo mv /srv/rokbot-box/rootfs.new /srv/rokbot-box/rootfs',
    );
  } else {
    lines.push(
      '  echo "/srv/rokbot-box/rootfs/usr/local/bin/start-sand-box is missing and no boxImage was provided" >&2',
      '  exit 1',
    );
  }
  lines.push(
    'fi',
    '',
    '# Populate 0-byte /etc stubs left by `docker export` so localhost and DNS work inside RootDirectory=',
    'for netfile in hosts resolv.conf hostname; do',
    '  if [ -f "/etc/$netfile" ] && [ ! -s "/srv/rokbot-box/rootfs/etc/$netfile" ]; then',
    '    sudo install -m 644 "/etc/$netfile" "/srv/rokbot-box/rootfs/etc/$netfile"',
    '  fi',
    'done',
    '',
  );

  // 2. Copy the 7 pure-Node gateway files from unpacked rootfs into /srv/rokbot-gateway (fail loudly if missing).
  lines.push(
    'sudo mkdir -p /srv/rokbot-gateway/data',
    `IMAGE_SAND_DIR='${INSTABOX_ROOTFS_IMAGE_DIR}'`,
    'ROOTFS_GATEWAY_DIR="/srv/rokbot-box/rootfs$IMAGE_SAND_DIR/gateway"',
    'if [ ! -d "$ROOTFS_GATEWAY_DIR" ]; then',
    // The gateway ships only in the box image built from host/docker/box-gateway. Legacy images
    // (7891cb0 and older) carry no gateway, so fail loudly instead of silently degrading.
    '  echo "ERROR: box image has no execution gateway at $ROOTFS_GATEWAY_DIR" >&2',
    '  echo "ERROR: use the box image built from host/docker/box-gateway (rokbot-box-input:30aa71d-gw or newer)" >&2',
    '  exit 1',
    'fi',
    `for rel in ${INSTABOX_GATEWAY_FILES.join(' ')}; do`,
    '  src="$ROOTFS_GATEWAY_DIR/$rel"',
    '  dst="/srv/rokbot-gateway/$rel"',
    '  if [ ! -f "$src" ]; then',
    '    echo "ERROR: missing required gateway file in rootfs: $src" >&2',
    '    exit 1',
    '  fi',
    '  sudo mkdir -p "$(dirname "$dst")"',
    '  sudo cp -f "$src" "$dst"',
    '  sudo chmod 644 "$dst"',
    'done',
    '',
  );

  // 3. Write systemd units & nftables guard (idempotent, port 22 always preserved).
  lines.push(
    "sudo tee /etc/systemd/system/rokbot-box.service >/dev/null <<'EOF_ROKBOT_BOX_UNIT'",
    renderRokbotBoxService().trimEnd(),
    'EOF_ROKBOT_BOX_UNIT',
    '',
    "sudo tee /etc/systemd/system/rokbot-gateway.service >/dev/null <<'EOF_ROKBOT_GW_UNIT'",
    renderRokbotGatewayService().trimEnd(),
    'EOF_ROKBOT_GW_UNIT',
    '',
    "sudo tee /etc/systemd/system/rokbot-guard.service >/dev/null <<'EOF_ROKBOT_GUARD_UNIT'",
    renderRokbotGuardService().trimEnd(),
    'EOF_ROKBOT_GUARD_UNIT',
    '',
    "sudo tee /etc/rokbot-guard.nft >/dev/null <<'EOF_ROKBOT_GUARD_NFT'",
    renderRokbotGuardNft({ gatewayPort: port }).trimEnd(),
    'EOF_ROKBOT_GUARD_NFT',
    'sudo chmod 644 /etc/systemd/system/rokbot-box.service /etc/systemd/system/rokbot-gateway.service /etc/systemd/system/rokbot-guard.service /etc/rokbot-guard.nft',
    '',
  );

  // 4. Mask competing units (instabox-image, docker, containerd).
  lines.push(
    `for unit in ${INSTABOX_MASKED_UNITS.join(' ')}; do`,
    '  sudo systemctl stop "$unit" >/dev/null 2>&1 || true',
    '  sudo systemctl mask "$unit" >/dev/null 2>&1 || true',
    'done',
    '',
  );

  // 5. Optional root-disk slimming (safe cleanup matching box-native-root-v2-slim).
  if (slimRoot) {
    lines.push(renderRootSlimSteps(), '');
  }

  // 6. Atomically write /etc/rokbot-gateway.env (mode 0600, root:root) from $ROKBOT_NODE_TOKEN.
  if (updateGatewayEnv) {
    lines.push(
      '(',
      '  umask 077',
      '  tmp_env="$(sudo mktemp /etc/.rokbot-gateway.env.XXXXXX)"',
      '  sudo chmod 600 "$tmp_env"',
      '  sudo tee "$tmp_env" >/dev/null <<EOF_ROKBOT_GW_ENV',
      'ROKBOT_NODE_TOKEN=${ROKBOT_NODE_TOKEN}',
      'ROKBOT_BOX_HOST=127.0.0.1',
      'ROKBOT_BOX_TOKEN=local',
      `ROKBOT_NODE_PORT=${port}`,
      'ROKBOT_NODE_BIND=127.0.0.1',
      'ROKBOT_NODE_DATA_DIR=/srv/rokbot-gateway/data',
      'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      `ROKBOT_DESKTOP_PORT=${desktop}`,
      'EOF_ROKBOT_GW_ENV',
      '  sudo chown root:root "$tmp_env"',
      '  sudo chmod 600 "$tmp_env"',
      '  sudo mv -f "$tmp_env" /etc/rokbot-gateway.env',
      ')',
      '',
    );
  }

  // 7. Reload systemd and bring up guard, box (preserving active desktop), and gateway.
  lines.push(
    'sudo systemctl daemon-reload',
    'sudo systemctl enable rokbot-guard.service rokbot-box.service rokbot-gateway.service >/dev/null 2>&1 || true',
    'sudo /usr/sbin/nft -f /etc/rokbot-guard.nft',
    'sudo systemctl start rokbot-guard.service',
    'if ! sudo systemctl is-active --quiet rokbot-box.service; then',
    '  sudo systemctl start rokbot-box.service',
    'fi',
    updateGatewayEnv
      ? 'sudo systemctl restart rokbot-gateway.service'
      : 'sudo systemctl start rokbot-gateway.service',
    '',
  );

  // 8. Wait for local gateway health without ever printing ROKBOT_NODE_TOKEN.
  lines.push(
    `"$NODE_BIN" -e 'const port=${port}, token=process.env.ROKBOT_NODE_TOKEN||""; const deadline=Date.now()+45000; (async()=>{ let last=""; while(Date.now()<deadline){ try{ const r=await fetch("http://127.0.0.1:"+port+"/health",{headers:token?{authorization:"Bearer "+token}:{}}); if(r.ok){ const b=await r.json(); if(b.ready){ console.log(JSON.stringify({ok:true,gatewayPort:port,services:b.services})); process.exit(0); } last=JSON.stringify(b); } else { last="HTTP "+r.status; } }catch(e){ last=e.message; } await new Promise(r=>setTimeout(r,500)); } console.error("Gateway health timeout: "+last); process.exit(1); })();'`,
  );

  return lines.join('\n');
}

/** Static template metadata describing the solidified slim host-direct image contract. */
export const INSTABOX_HOST_DIRECT_TEMPLATE = Object.freeze({
  preferredSnapshots: INSTABOX_PREFERRED_SNAPSHOTS,
  slimSnapshotId: INSTABOX_KNOWN_SLIM_SNAPSHOT_ID,
  fallbackTemplateId: INSTABOX_DEFAULT_TEMPLATE_ID,
  defaultBoxImage: INSTABOX_DEFAULT_BOX_IMAGE,
  defaultSpec: INSTABOX_DEFAULT_SPEC,
  gatewayPort: INSTABOX_HOST_DIRECT_GATEWAY_PORT,
  desktopPort: INSTABOX_HOST_DIRECT_DESKTOP_PORT,
  edgeCookieName: INSTABOX_EDGE_COOKIE_NAME,
  maskedUnits: INSTABOX_MASKED_UNITS,
  guardBlockedPorts: INSTABOX_GUARD_BLOCKED_PORTS,
  guardForkPortRange: INSTABOX_GUARD_FORK_PORT_RANGE,
  preservedSshPort: 22,
});

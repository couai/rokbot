// up / down / status / logs / update / rollback. Image mode drives host/release/install-images.sh
// and docker compose on the instance's docker-compose.images.yml; source mode delegates to
// host/deploy.py, which builds, backs up and switches on its own.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseCommandArgs } from './args.mjs';
import { adminSession } from './admin.mjs';
import {
  composeCommand, deployGlobalArgs, deployScript, IMAGE_COMPOSE, localAdminOrigin, readInstanceEnv, RELEASE_DIR, requireState,
} from './config.mjs';
import { docker, imageExists, inspect, requireDocker, serviceContainer, waitHealthy } from './docker.mjs';
import {
  capture, confirm, defaultHome, err, expandHome, fail, isInteractive, out, run, runChecked, stamp, writePrivateFile,
} from './util.mjs';

function instance(values) {
  const home = values.home ? path.resolve(expandHome(values.home)) : defaultHome();
  return { home, state: requireState(home) };
}

const services = state => (state.mode === 'source' && state.hostOnly ? ['host'] : ['host', 'box']);

function configuredImages(home) {
  const env = readInstanceEnv(home);
  const compose = readFileSync(path.join(home, IMAGE_COMPOSE), 'utf8');
  const fallback = name => new RegExp(`\\$\\{ROKBOT_${name}_IMAGE:-([^}]+)\\}`).exec(compose)?.[1];
  return { host: env.ROKBOT_HOST_IMAGE || fallback('HOST'), box: env.ROKBOT_BOX_IMAGE || fallback('BOX') };
}

// ---------- up ----------
export const UP_OPTIONS = { pull: { type: 'boolean' }, 'no-wait': { type: 'boolean' } };

export async function upCommand(argv) {
  const { values, rest } = parseCommandArgs(argv, UP_OPTIONS);
  const { home, state } = instance(values);
  requireDocker();
  if (state.mode === 'image') {
    const images = configuredImages(home);
    const local = Object.values(images).every(ref => ref && imageExists(ref));
    const args = [path.join(RELEASE_DIR, 'install-images.sh'), '--local', ...(local && !values.pull ? ['--pull-never'] : [])];
    if (!local) out('本机缺少镜像，先按 .env 里的地址拉取（需要访问权限的镜像仓库先登录）…');
    return runChecked('bash', args, { cwd: home, input: '' }, '启动');
  }
  const host = serviceContainer(state.project, 'host');
  if (!host) {
    out('首次启动：由 host/deploy.py up 构建并启动（需要几分钟）…');
    return runChecked('python3', [deployScript(state), ...deployGlobalArgs(home, state), 'up', ...rest], { input: '' }, 'host/deploy.py up');
  }
  await runChecked('docker', [...composeCommand(home, state), 'start'], { input: '' }, '启动容器');
  if (!values['no-wait']) {
    out('等待 Host 健康检查…');
    if (!await waitHealthy(host)) fail('Host 在 5 分钟内没有变为健康，用 rokbot logs 查看日志');
  }
  out(`已启动。管理页：${localAdminOrigin(readInstanceEnv(home))}/admin`);
}

// ---------- down ----------
export const DOWN_OPTIONS = { remove: { type: 'boolean' } };

export async function downCommand(argv) {
  const { values } = parseCommandArgs(argv, DOWN_OPTIONS);
  const { home, state } = instance(values);
  requireDocker();
  if (values.remove && state.mode === 'source')
    fail('源码模式不移除容器：host/deploy.py 以现有容器判断安装状态。只停止服务请去掉 --remove。', 2);
  // Never `down -v`: volumes hold conversations, pairing and keys.
  await runChecked('docker', [...composeCommand(home, state), values.remove ? 'down' : 'stop'], { input: '' }, '停止');
  out(values.remove ? '已停止并移除容器，数据卷保留。' : '已停止，容器和数据卷保留。用 rokbot up 重新启动。');
}

// ---------- status ----------
export const STATUS_OPTIONS = { json: { type: 'boolean' } };

export async function statusCommand(argv) {
  const { values } = parseCommandArgs(argv, STATUS_OPTIONS);
  const { home, state } = instance(values);
  const env = readInstanceEnv(home);
  const origin = localAdminOrigin(env);
  const rows = services(state).map(service => {
    const id = serviceContainer(state.project, service);
    const info = id ? inspect(id) : null;
    return { service, state: info?.State?.Status ?? '未创建', health: info?.State?.Health?.Status ?? null, image: info?.Config?.Image ?? null };
  });
  const session = await adminSession(origin);
  const report = {
    home, mode: state.mode, project: state.project, adminUrl: `${env.ROKBOT_PUBLIC_URL || origin}/admin`, services: rows,
    admin: session.reachable ? (session.initialized === undefined ? `HTTP ${session.status}` : session.initialized ? 'initialized' : 'not-initialized') : 'unreachable',
  };
  if (values.json) { out(JSON.stringify(report, null, 2)); return; }
  out(`实例：${home}（${state.mode === 'image' ? '镜像模式' : '源码模式'}，项目 ${state.project}）`);
  for (const row of rows) out(`  ${row.service.padEnd(5)} ${row.state}${row.health ? ` / ${row.health}` : ''}${row.image ? `  ${row.image}` : ''}`);
  out(`管理页：${report.adminUrl}`,
    `管理员：${{ initialized: '已设置', 'not-initialized': '未设置（运行 rokbot admin）', unreachable: '管理服务不可达' }[report.admin] ?? report.admin}`);
}

// ---------- logs ----------
export const LOGS_OPTIONS = { follow: { type: 'boolean', short: 'f' }, tail: { type: 'string' } };

export async function logsCommand(argv) {
  const { values, positionals } = parseCommandArgs(argv, LOGS_OPTIONS, { positionals: 1 });
  const { home, state } = instance(values);
  const service = positionals[0];
  if (service && !services(state).includes(service)) fail(`服务只能是 ${services(state).join(' 或 ')}`, 2);
  const tail = values.tail ?? '100';
  if (!/^(\d{1,6}|all)$/.test(tail)) fail('--tail 需要行数或 all', 2);
  return run('docker', [...composeCommand(home, state), 'logs', '--tail', tail, ...(values.follow ? ['-f'] : []), ...(service ? [service] : [])]);
}

// ---------- update ----------
export const UPDATE_OPTIONS = { 'no-backup': { type: 'boolean' }, 'no-pull': { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } };

/** Tags the images the running containers use, so the previous version can be started again. */
export function tagRollbackImages(project, serviceNames, label) {
  const tags = {};
  for (const service of serviceNames) {
    const id = serviceContainer(project, service);
    const image = id ? inspect(id)?.Image : null;
    if (!image) continue;
    const tag = `rokbot-rollback/${project}-${service}:${label}`;
    if (docker(['tag', image, tag]).status !== 0) fail(`无法为 ${service} 打回滚标签`);
    tags[service] = tag;
  }
  return tags;
}

export async function updateCommand(argv) {
  const { values, rest } = parseCommandArgs(argv, UPDATE_OPTIONS);
  const { home, state } = instance(values);
  requireDocker();
  const label = stamp();
  if (state.mode === 'source') {
    const src = state.source;
    if (existsSync(path.join(src, '.git'))) {
      const head = capture('git', ['-C', src, 'rev-parse', 'HEAD']).stdout.trim();
      if (head) {
        await runChecked('git', ['-C', src, 'tag', `rokbot-rollback-${label}`, head], {}, '打回滚标签');
        out(`源码回滚标签：rokbot-rollback-${label}（${head.slice(0, 12)}）`);
      }
      if (!values['no-pull']) await runChecked('git', ['-C', src, 'pull', '--ff-only'], {}, '拉取新代码');
    } else if (!values['no-pull']) {
      err(`${src} 不是 git 仓库，跳过拉取；请先把新版源码解到该目录。`);
    }
    // deploy.py update builds a candidate, stops the project, backs up every volume and switches.
    out('运行 host/deploy.py update（构建候选镜像、停止、备份数据卷、切换）…');
    await runChecked('python3', [deployScript(state), ...deployGlobalArgs(home, state), 'update', ...rest], { input: '' }, 'host/deploy.py update');
    out('', `更新完成。备份在 ${path.join(home, 'backups')}。`,
      `需要退回旧代码时：git -C ${src} checkout rokbot-rollback-${label} 后再运行 rokbot update --no-pull。`);
    return;
  }

  const tags = tagRollbackImages(state.project, ['host', 'box'], label);
  if (Object.keys(tags).length) out(`回滚标签：${Object.values(tags).join('、')}`);
  else out('没有正在使用的容器，跳过回滚标签。');
  let backupDir = null;
  if (!values['no-backup'] && tags.host) {
    backupDir = path.join(home, 'backups', `${state.project}-${label}`);
    out(`备份数据卷到 ${backupDir}（host/release/backup.py）…`);
    const hostImage = inspect(serviceContainer(state.project, 'host'))?.Image;
    await runChecked('python3', [path.join(RELEASE_DIR, 'backup.py'), 'backup', '--project', state.project, '--directory', backupDir, '--image', hostImage],
      { input: '' }, '备份');
    // The backup pauses the containers; let the health check settle before Compose waits on it.
    out('等待 Host 恢复健康…');
    await waitHealthy(serviceContainer(state.project, 'host'), { timeoutMs: 180_000 });
  }
  await writePrivateFile(path.join(home, 'rollback.json'), `${JSON.stringify({ label, tags, backup: backupDir, createdAt: new Date().toISOString() }, null, 2)}\n`);
  await runChecked('bash', [path.join(RELEASE_DIR, 'install-images.sh'), '--local', ...(values['no-pull'] ? ['--pull-never'] : [])], { cwd: home, input: '' }, '拉取并重启');
  out('', '更新完成。', ...(Object.keys(tags).length ? [`新版本有问题时：rokbot rollback（切回 ${label} 的镜像）`] : []));
}

// ---------- rollback (image mode) ----------
export const ROLLBACK_OPTIONS = { yes: { type: 'boolean', short: 'y' } };

/** Points ROKBOT_HOST_IMAGE / ROKBOT_BOX_IMAGE in .env at the rollback tags, keeping every other line. */
export function rewriteImages(envText, tags) {
  const keys = { host: 'ROKBOT_HOST_IMAGE', box: 'ROKBOT_BOX_IMAGE' };
  let text = envText;
  for (const [service, tag] of Object.entries(tags)) {
    const key = keys[service];
    if (!key) continue;
    const pattern = new RegExp(`^${key}=.*$`, 'm');
    text = pattern.test(text) ? text.replace(pattern, `${key}=${tag}`) : `${text.replace(/\n?$/, '\n')}${key}=${tag}\n`;
  }
  return text;
}

export async function rollbackCommand(argv) {
  const { values } = parseCommandArgs(argv, ROLLBACK_OPTIONS);
  const { home, state } = instance(values);
  if (state.mode !== 'image') fail('源码模式请用 git 回滚标签：git checkout rokbot-rollback-<时间> 后运行 rokbot update --no-pull', 2);
  const file = path.join(home, 'rollback.json');
  if (!existsSync(file)) fail('没有回滚记录（rokbot update 会生成）。');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  requireDocker();
  for (const tag of Object.values(record.tags)) if (!imageExists(tag)) fail(`回滚镜像 ${tag} 不存在`);
  out(`切回 ${record.label} 的镜像：${Object.values(record.tags).join('、')}`,
    '注意：新版本若已迁移数据，旧镜像可能无法读取；最稳妥的办法是按 docs/AI-INSTALL.md 的卷恢复清单把备份恢复到新项目。',
    ...(record.backup ? [`本次更新前的备份：${record.backup}`] : []));
  const envFile = path.join(home, '.env');
  const before = readFileSync(envFile, 'utf8');
  await writePrivateFile(envFile, rewriteImages(before, record.tags));
  await runChecked('bash', [path.join(RELEASE_DIR, 'install-images.sh'), '--local', '--pull-never'], { cwd: home, input: '' }, '回滚启动');
  out('已回滚。之后要恢复跟随最新镜像，把 .env 中的 ROKBOT_HOST_IMAGE / ROKBOT_BOX_IMAGE 改回原值，再运行 rokbot update。');
}

// ---------- tenants (multi-tenant migration status / rollback / migrate) ----------
// Image mode only: the tenant data lives in the Host's /data volume, and host/tools/host-tenant.mjs
// runs inside the Host image next to the same tenant store. `status` reads while the Host runs;
// `rollback` / `migrate` stop the Host first so nothing writes tenants.json or the per-user copies
// mid-operation, run the tool in a one-shot container on the same image and volume, then restart.
// Source mode is not covered: its data lives where `host/deploy.py` put it and the operator can
// run node host/tools/host-tenant.mjs directly.
export const TENANTS_OPTIONS = { yes: { type: 'boolean', short: 'y' }, json: { type: 'boolean' } };

const TENANT_HOST_TOOL = 'tools/host-tenant.mjs';

/** Runs host/tools/host-tenant.mjs inside the Host image against the /data volume; returns parsed JSON. */
function runTenantTool({ image, volume, command, live }) {
  const scriptArg = ['--data-dir', '/data'];
  const args = live
    ? [...composeCommand(...live), 'exec', '-T', 'host', '/exec-daemon/node', TENANT_HOST_TOOL, command, ...scriptArg]
    : ['run', '--rm', '--pull=never', '--network', 'none', '--entrypoint', '/exec-daemon/node',
      '--mount', `type=volume,src=${volume},dst=/data`, image, TENANT_HOST_TOOL, command, ...scriptArg];
  const result = capture('docker', args);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    fail(detail ? `执行租户迁移工具失败：${detail}` : `执行租户迁移工具失败（退出码 ${result.status}）`);
  }
  const stdout = (result.stdout || '').trim();
  if (!stdout) fail('租户迁移工具未返回 JSON 输出');
  try {
    return JSON.parse(stdout);
  } catch (error) {
    fail(`无法解析租户迁移工具输出（${error.message}）：${stdout.slice(0, 200)}`);
  }
}

function hostVolumeOrFail(state) {
  const id = serviceContainer(state.project, 'host');
  if (!id) fail(`找不到项目 ${state.project} 的 Host 容器。先运行 rokbot up。`);
  const info = inspect(id);
  const volume = info?.Mounts?.find(mount => mount.Destination === '/data' && mount.Type === 'volume')?.Name;
  if (!volume) fail('Host 容器没有挂载 /data 数据卷，无法读取或回滚租户数据。');
  return { id, info, volume };
}

function formatUserMergeLine(user) {
  const label = user.isPrimary ? `${user.userId}（主管理员）` : user.userId;
  const conflict = user.conflictFiles
    ? `，${user.conflictFiles} 个重名文件写入 merged-from-${user.userId}/`
    : '';
  return `  - ${label}：记忆 ${user.mergedMemoryFiles ?? 0}，资料库 ${user.mergedLibraryFiles ?? 0}，笔记 ${user.mergedNotesFiles ?? 0}${conflict}`;
}

export async function tenantsCommand(argv) {
  const { values, positionals } = parseCommandArgs(argv, TENANTS_OPTIONS, { positionals: 1 });
  const action = positionals[0] ?? 'status';
  if (!['status', 'rollback', 'migrate'].includes(action)) {
    fail(`未知子命令：${action}（可用 status、rollback、migrate）`, 2);
  }
  const { home, state } = instance(values);
  if (state.mode !== 'image')
    fail('源码模式请在 Host 上直接运行 node host/tools/host-tenant.mjs <status|rollback|migrate>（数据在 host/deploy.py 的卷里）。', 2);

  if (action === 'status') {
    const status = runTenantTool({ live: [home, state], command: 'status' });
    if (values.json) {
      out(JSON.stringify(status, null, 2));
      return;
    }
    const migratedAt = status.migratedAt ?? status.completedAt;
    out(...[
      `多租户迁移状态：${status.status}`,
      `  主管理员：${status.primaryUserId ?? '-'}，默认租户：${status.defaultTenantId ?? '-'}`,
      `  已记录归属的 Bot：${status.ownedBots ?? 0}`,
      migratedAt ? `  迁移完成于：${migratedAt}` : null,
      status.rolledBackAt ? `  回滚于：${status.rolledBackAt}` : null,
    ].filter(Boolean));
    return;
  }

  requireDocker();
  const { id, info, volume } = hostVolumeOrFail(state);

  if (action === 'rollback') {
    if (!values.yes && isInteractive()) {
      const ok = await confirm('回滚多租户迁移会把所有用户的数据合并回旧路径，并标记为 rolled_back。确认继续？', false);
      if (!ok) fail('已取消。', 1);
    }
    const wasRunning = Boolean(info.State?.Running);
    if (wasRunning) {
      if (!values.json) out('正在停止 Host，避免回滚过程中有写入…');
      if (docker(['stop', '-t', '25', id], { timeout: 120_000 }).status !== 0) fail('无法停止 Host 容器');
    }
    let result;
    try {
      result = runTenantTool({ image: info.Image, volume, command: 'rollback' });
    } finally {
      if (wasRunning) docker(['start', id], { timeout: 60_000 });
    }
    if (values.json) {
      out(JSON.stringify(result, null, 2));
      return;
    }
    if (result.alreadyRolledBack) {
      out('多租户迁移此前已经回滚过，未做改动。');
    } else {
      const lines = [
        `已回滚多租户迁移（${result.rolledBackAt}）。`,
        `  合计合并回旧路径：记忆 ${result.mergedMemoryFiles ?? 0}，资料库 ${result.mergedLibraryFiles ?? 0}，笔记 ${result.mergedNotesFiles ?? 0}。`,
        ...(Array.isArray(result.users) ? result.users.map(formatUserMergeLine) : []),
        '  各用户的数据仍保留在 tenants/<id>/，没有删除；重启同一新版 Host 会保持 rolled_back，需显式运行 rokbot tenants migrate 才会重新迁移。',
      ];
      out(...lines);
    }
    if (wasRunning) out('Host 已重新启动。必要时运行 rokbot status 确认健康。');
    return;
  }

  // migrate
  if (!values.yes && isInteractive()) {
    const ok = await confirm('重新执行多租户迁移会把旧路径数据合并到主管理员目录并恢复 completed 状态。确认继续？', false);
    if (!ok) fail('已取消。', 1);
  }
  const wasRunning = Boolean(info.State?.Running);
  if (wasRunning) {
    if (!values.json) out('正在停止 Host，避免迁移过程中有写入…');
    if (docker(['stop', '-t', '25', id], { timeout: 120_000 }).status !== 0) fail('无法停止 Host 容器');
  }
  let result;
  try {
    result = runTenantTool({ image: info.Image, volume, command: 'migrate' });
  } finally {
    if (wasRunning) docker(['start', id], { timeout: 60_000 });
  }
  if (values.json) {
    out(JSON.stringify(result, null, 2));
    return;
  }
  if (result.alreadyCompleted) {
    out(`多租户迁移当前已是 completed 状态（${result.migratedAt ?? '-'}），未做改动。`);
  } else {
    out(`已完成多租户迁移（${result.migratedAt}）。`,
      `  主管理员归属迁移 Bot 数：${result.migratedAgentIds?.length ?? 0}`);
  }
  if (wasRunning) out('Host 已重新启动。必要时运行 rokbot status 确认健康。');
}

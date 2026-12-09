import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const MAX_ITEMS = 60;

const BUILTIN_COMMANDS = Object.freeze({
  antigravity: [
    { name: '/plan', description: '先进入规划模式讨论设计方案再实施' },
    { name: '/compact', description: '压缩当前对话上下文释放窗口空间' },
    { name: '/goal', description: '长程自主推进直到目标完全达成' },
    { name: '/grill-me', description: '通过交互问答对齐复杂方案与权衡' },
    { name: '/boost', description: '开启深度推理与多视角严格校验' },
    { name: '/swarm', description: '拉起多智能体协作团队并行分工' },
    { name: '/schedule', description: '创建定时触发或周期性后台任务' },
    { name: '/learn', description: '将当前偏好或环境配置沉淀为长期记忆' },
    { name: '/browser', description: '调用内置浏览器操作与检查网页应用' },
  ],
  claude: [
    { name: '/compact', description: '压缩会话历史并保留关键工作记忆' },
    { name: '/clear', description: '清空当前上下文重新开始任务' },
    { name: '/plan', description: '先制定只读实现计划再开始改代码' },
    { name: '/review', description: '审查当前仓库或分支的代码变更' },
    { name: '/init', description: '分析项目结构并生成或更新 CLAUDE.md' },
    { name: '/cost', description: '查看当前会话 Token 与费用统计' },
    { name: '/memory', description: '查看或编辑当前项目记忆配置' },
    { name: '/permissions', description: '检查或调整工具调用权限策略' },
    { name: '/mcp', description: '查看当前已连接的 MCP 服务状态' },
  ],
  codex: [
    { name: '/review', description: '审查当前工作区 Git 改动与潜在缺陷' },
    { name: '/compact', description: '压缩当前线程上下文长度' },
    { name: '/diff', description: '汇总工作区最新变更明细' },
    { name: '/init', description: '生成或更新项目 AGENTS.md 指南' },
    { name: '/approvals', description: '查看或调整沙箱与审批策略' },
    { name: '/status', description: '检查 Codex 线程与模型运行状态' },
    { name: '/model', description: '切换当前会话模型或推理强度' },
  ],
});

export const ENGINE_CAPABILITIES = Object.freeze({
  antigravity: {
    groupModelsByFamily: true,
    supportsEffort: false,
    effortLevels: [],
    modes: ['default', 'acceptEdits', 'plan'],
  },
  claude: {
    groupModelsByFamily: false,
    supportsEffort: true,
    effortLevels: ['low', 'medium', 'high', 'max'],
    modes: ['default', 'acceptEdits', 'plan'],
  },
  codex: {
    groupModelsByFamily: false,
    supportsEffort: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh'],
    modes: ['default', 'acceptEdits', 'plan'],
  },
});

function parseFrontmatter(raw = '') {
  const src = String(raw ?? '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src);
  const meta = {};
  const body = m ? src.slice(m[0].length) : src;
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
      if (!kv) continue;
      let val = kv[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      meta[kv[1].toLowerCase()] = val;
    }
  }
  if (!meta.description) {
    for (const line of body.split(/\r?\n/)) {
      const clean = line.trim().replace(/^#+\s*/, '');
      if (clean && !clean.startsWith('```')) {
        meta.description = clean.slice(0, 140);
        break;
      }
    }
  }
  return meta;
}

async function scanSkillsDir(dirPath, { readFileImpl = readFile, readdirImpl = readdir, source = 'global' } = {}) {
  if (!dirPath) return [];
  let entries;
  try {
    entries = await readdirImpl(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const ent of entries) {
    if (!ent || typeof ent.name !== 'string' || ent.name.startsWith('.')) continue;
    const isDir = typeof ent.isDirectory === 'function' ? ent.isDirectory() : Boolean(ent.isDir);
    const isSym = typeof ent.isSymbolicLink === 'function' ? ent.isSymbolicLink() : false;
    if (!isDir && !isSym) continue;
    const skillMdPath = path.join(dirPath, ent.name, 'SKILL.md');
    try {
      const content = await readFileImpl(skillMdPath, 'utf8');
      const meta = parseFrontmatter(content);
      const name = String(meta.name || ent.name).trim();
      if (!name) continue;
      found.push({
        id: name,
        name,
        description: String(meta.description || '').trim(),
        source,
      });
    } catch {}
    if (found.length >= MAX_ITEMS) break;
  }
  return found;
}

async function scanCommandsDir(dirPath, { readFileImpl = readFile, readdirImpl = readdir, prefix = '/' } = {}) {
  if (!dirPath) return [];
  let entries;
  try {
    entries = await readdirImpl(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const ent of entries) {
    if (!ent || typeof ent.name !== 'string' || !ent.name.endsWith('.md') || ent.name.startsWith('.')) continue;
    const base = ent.name.slice(0, -3).trim();
    if (!base) continue;
    try {
      const content = await readFileImpl(path.join(dirPath, ent.name), 'utf8');
      const meta = parseFrontmatter(content);
      found.push({
        name: `${prefix}${base}`,
        description: String(meta.description || 'Custom CLI command').trim(),
        custom: true,
      });
    } catch {
      found.push({
        name: `${prefix}${base}`,
        description: 'Custom CLI command',
        custom: true,
      });
    }
    if (found.length >= MAX_ITEMS) break;
  }
  return found;
}

async function readMcpNamesFromJson(filePath, readFileImpl = readFile) {
  if (!filePath) return [];
  try {
    const raw = JSON.parse(await readFileImpl(filePath, 'utf8'));
    if (raw?.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers)) {
      return Object.keys(raw.mcpServers).map(name => String(name).trim()).filter(Boolean);
    }
  } catch {}
  return [];
}

function dedupeByName(list, keyFn = x => String(x?.name || '').toLowerCase()) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const k = keyFn(item);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(item);
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

/**
 * Discover per-CLI slash commands, local skills, and configured MCP server names.
 */
export async function discoverCliTools({
  engine,
  home = homedir(),
  cwd = '',
  env = process.env,
  readFileImpl = readFile,
  readdirImpl = readdir,
} = {}) {
  const eng = String(engine || '').toLowerCase();
  const builtin = (BUILTIN_COMMANDS[eng] || []).map(c => ({ ...c, builtin: true }));
  const capabilities = ENGINE_CAPABILITIES[eng] || ENGINE_CAPABILITIES.claude;
  const io = { readFileImpl, readdirImpl };

  if (eng === 'antigravity') {
    const skillDirs = [];
    if (home) {
      skillDirs.push({ dir: path.join(home, '.gemini', 'config', 'skills'), source: 'config' });
      try {
        const pluginsDir = path.join(home, '.gemini', 'config', 'plugins');
        const plugins = await readdirImpl(pluginsDir, { withFileTypes: true });
        for (const p of plugins) {
          if (p?.name && !p.name.startsWith('.')) {
            skillDirs.push({ dir: path.join(pluginsDir, p.name, 'skills'), source: 'plugin' });
          }
        }
      } catch {}
      skillDirs.push({ dir: path.join(home, '.gemini', 'antigravity', 'builtin', 'skills'), source: 'builtin' });
    }
    if (cwd) {
      skillDirs.push({ dir: path.join(cwd, '.agents', 'skills'), source: 'workspace' });
      skillDirs.push({ dir: path.join(cwd, '.gemini', 'skills'), source: 'workspace' });
    }
    const skillLists = await Promise.all(skillDirs.map(d => scanSkillsDir(d.dir, { ...io, source: d.source })));
    const skills = dedupeByName(skillLists.flat());
    return {
      commands: builtin,
      skills,
      mcpServers: [],
      capabilities,
    };
  }

  if (eng === 'claude') {
    const claudeHome = typeof env?.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
      ? env.CLAUDE_CONFIG_DIR.trim()
      : (home ? path.join(home, '.claude') : '');
    const [homeCmds, cwdCmds, homeSkills, cwdSkills, homeMcps, cwdMcps] = await Promise.all([
      scanCommandsDir(claudeHome ? path.join(claudeHome, 'commands') : '', io),
      scanCommandsDir(cwd ? path.join(cwd, '.claude', 'commands') : '', io),
      scanSkillsDir(claudeHome ? path.join(claudeHome, 'skills') : '', { ...io, source: 'claude' }),
      scanSkillsDir(cwd ? path.join(cwd, '.claude', 'skills') : '', { ...io, source: 'workspace' }),
      readMcpNamesFromJson(claudeHome ? path.join(claudeHome, 'settings.json') : '', readFileImpl),
      readMcpNamesFromJson(cwd ? path.join(cwd, '.mcp.json') : '', readFileImpl),
    ]);
    return {
      commands: dedupeByName([...cwdCmds, ...homeCmds, ...builtin]),
      skills: dedupeByName([...cwdSkills, ...homeSkills]),
      mcpServers: dedupeByName([...cwdMcps, ...homeMcps].map(name => ({ name }))).map(x => x.name),
      capabilities,
    };
  }

  if (eng === 'codex') {
    const codexHome = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
      ? env.CODEX_HOME.trim()
      : (home ? path.join(home, '.codex') : '');
    const [homeSkills, cwdSkills, homePrompts, cwdPrompts] = await Promise.all([
      scanSkillsDir(codexHome ? path.join(codexHome, 'skills') : '', { ...io, source: 'codex' }),
      scanSkillsDir(cwd ? path.join(cwd, '.codex', 'skills') : '', { ...io, source: 'workspace' }),
      scanCommandsDir(codexHome ? path.join(codexHome, 'prompts') : '', io),
      scanCommandsDir(cwd ? path.join(cwd, '.codex', 'prompts') : '', io),
    ]);
    return {
      commands: dedupeByName([...cwdPrompts, ...homePrompts, ...builtin]),
      skills: dedupeByName([...cwdSkills, ...homeSkills]),
      mcpServers: [],
      capabilities,
    };
  }

  return {
    commands: builtin,
    skills: [],
    mcpServers: [],
    capabilities,
  };
}

/**
 * Discover CLI tools/skills/capabilities across Antigravity, Claude Code, and Codex.
 */
export async function discoverAllCliTools({ home = homedir(), cwd = '', env = process.env } = {}) {
  const [antigravity, claude, codex] = await Promise.all([
    discoverCliTools({ engine: 'antigravity', home, cwd, env }),
    discoverCliTools({ engine: 'claude', home, cwd, env }),
    discoverCliTools({ engine: 'codex', home, cwd, env }),
  ]);
  return { antigravity, claude, codex };
}

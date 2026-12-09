import {
  clearReviewNotes,
  formatReviewNotesPrompt,
  getReviewNotes,
  renderDiffPanel,
} from '/plugin-ui/coding-agents/diff.js';
import { renderTerminalPanel } from '/plugin-ui/coding-agents/terminal.js';

const PLUGIN_ID = 'coding-agents';
const IS_MAC = /(Mac|iPhone|iPad)/i.test(navigator.platform || navigator.userAgent || '');
const MOD_KEY_LABEL = IS_MAC ? '⌘' : 'Ctrl+';

function createSvgIcon(name, size = 14, className = '') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);

  const add = (tag, attrs) => {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.appendChild(el);
  };

  if (name === 'sun') {
    add('circle', { cx: 8, cy: 8, r: 3.1 });
    add('path', { d: 'M8 1.75v1.35M8 12.9v1.35M3.58 3.58l.95.95M11.47 11.47l.95.95M1.75 8h1.35M12.9 8h1.35M3.58 12.42l.95-.95M11.47 4.53l.95-.95' });
  } else if (name === 'moon') {
    add('path', { d: 'M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.6 5.6 0 1 0 7 7z' });
  } else if (name === 'chevron-right') {
    add('polyline', { points: '6 4 10 8 6 12' });
  } else if (name === 'chevron-down') {
    add('polyline', { points: '4 6 8 10 12 6' });
  } else if (name === 'plus') {
    add('line', { x1: 8, y1: 3.2, x2: 8, y2: 12.8 });
    add('line', { x1: 3.2, y1: 8, x2: 12.8, y2: 8 });
  } else if (name === 'terminal') {
    add('polyline', { points: '4 5.5 7 8 4 10.5' });
    add('line', { x1: 8, y1: 11, x2: 12.5, y2: 11 });
  } else if (name === 'file-text') {
    add('path', { d: 'M9.5 2H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5z' });
    add('polyline', { points: '9.5 2 9.5 5.5 13 5.5' });
    add('line', { x1: 5.5, y1: 8.5, x2: 10.5, y2: 8.5 });
    add('line', { x1: 5.5, y1: 11, x2: 8.8, y2: 11 });
  } else if (name === 'pencil') {
    add('path', { d: 'M11.2 2.4a1.4 1.4 0 0 1 2 2L5.5 12.1 2.5 13l.9-3z' });
  } else if (name === 'search') {
    add('circle', { cx: 7, cy: 7, r: 4.2 });
    add('line', { x1: 10.2, y1: 10.2, x2: 13.5, y2: 13.5 });
  } else if (name === 'sparkles') {
    add('path', { d: 'M8 2.2 9.1 5.9 12.8 7 9.1 8.1 8 11.8 6.9 8.1 3.2 7 6.9 5.9z' });
  } else if (name === 'code') {
    add('polyline', { points: '5.5 4.5 2 8 5.5 11.5' });
    add('polyline', { points: '10.5 4.5 14 8 10.5 11.5' });
  } else if (name === 'layers') {
    add('polygon', { points: '8 2 14 5.2 8 8.4 2 5.2 8 2' });
    add('polyline', { points: '2 8.2 8 11.4 14 8.2' });
    add('polyline', { points: '2 11.2 8 14.4 14 11.2' });
  } else if (name === 'wrench') {
    add('path', { d: 'M10.4 2.6a3.4 3.4 0 0 0-4.2 4.3L2.7 10.4a1.2 1.2 0 1 0 1.7 1.7l3.5-3.5a3.4 3.4 0 0 0 4.3-4.2l-1.9 1.9-1.5-1.5z' });
  } else if (name === 'folder') {
    add('path', { d: 'M2 4a1 1 0 0 1 1-1h3.2l1.3 1.4H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z' });
  } else if (name === 'git-branch') {
    add('circle', { cx: 4.5, cy: 3.5, r: 1.5 });
    add('circle', { cx: 4.5, cy: 12.5, r: 1.5 });
    add('circle', { cx: 11.5, cy: 5.5, r: 1.5 });
    add('path', { d: 'M4.5 5v6M4.5 9.5c0-1.5 7-1 7-2.5' });
  } else if (name === 'arrow-up') {
    add('line', { x1: 8, y1: 12.5, x2: 8, y2: 3.5 });
    add('polyline', { points: '4.5 7 8 3.5 11.5 7' });
  } else if (name === 'check') {
    add('polyline', { points: '3.2 8.5 6.5 11.8 12.8 4.6' });
  } else if (name === 'alert') {
    add('circle', { cx: 8, cy: 8, r: 5.8 });
    add('line', { x1: 8, y1: 5.2, x2: 8, y2: 8.6 });
    add('line', { x1: 8, y1: 10.8, x2: 8.01, y2: 10.8 });
  } else if (name === 'image') {
    add('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 });
    add('circle', { cx: 5.5, cy: 6, r: 1.1 });
    add('polyline', { points: '3.2 12.2 6.8 8.6 9.6 11 11.4 9.2 13.5 11.5' });
  } else if (name === 'close') {
    add('line', { x1: 4, y1: 4, x2: 12, y2: 12 });
    add('line', { x1: 12, y1: 4, x2: 4, y2: 12 });
  }
  return svg;
}

const ENGINE_META = {
  antigravity: { id: 'antigravity', short: 'AGY', name: 'Antigravity' },
  claude: { id: 'claude', short: 'Claude', name: 'Claude Code' },
  codex: { id: 'codex', short: 'Codex', name: 'Codex' },
};

// Minimal alias fallback only used when live CLI discovery has not populated `engine.models` yet.
const ENGINE_DEFAULT_MODELS = {
  antigravity: [],
  claude: [
    { id: 'sonnet', name: 'Sonnet', descZh: 'Claude 默认均衡别名', descEn: 'Balanced Claude alias' },
    { id: 'opus', name: 'Opus', descZh: 'Claude 深度推理别名', descEn: 'Deep reasoning Claude alias' },
    { id: 'haiku', name: 'Haiku', descZh: 'Claude 快速轻量别名', descEn: 'Fast lightweight Claude alias' },
  ],
  codex: [],
};

const PERMISSION_MODES = [
  { value: 'default', zh: 'default（危险操作需确认）', en: 'default (Ask before risky edits)' },
  { value: 'acceptEdits', zh: 'acceptEdits（自动允许文件编辑）', en: 'acceptEdits (Auto-approve edits)' },
  { value: 'plan', zh: 'plan（仅规划只读）', en: 'plan (Read-only planning)' },
];

const SLASH_COMMANDS = [
  { cmd: '/review', zh: '代码审查并指出潜在问题', en: 'Review recent changes for bugs', promptZh: '请审查当前工作区的代码变更，指出潜在 bug、边界条件和可改进之处：', promptEn: 'Review recent changes for bugs, edge cases, and improvements:' },
  { cmd: '/fix', zh: '定位并修复报错或异常', en: 'Diagnose and fix error', promptZh: '请定位并修复下面描述的问题：', promptEn: 'Diagnose and fix the following issue:' },
  { cmd: '/test', zh: '编写并运行单元测试', en: 'Write & run tests', promptZh: '请补充相关单元测试并运行验证通过：', promptEn: 'Add unit tests and run them to verify:' },
  { cmd: '/explain', zh: '解释模块结构与逻辑', en: 'Explain code architecture', promptZh: '请清晰解释以下文件或逻辑的工作原理：', promptEn: 'Explain how this module or logic works:' },
  { cmd: '/diff', zh: '总结当前 Git Diff', en: 'Summarize Git diff', promptZh: '请总结当前工作区的全部 Git Diff 变更内容。', promptEn: 'Summarize all current Git diff changes in this workspace.' },
];

const HIDDEN_TIMELINE_TYPES = new Set([
  'turn_started',
  'turn_completed',
  'session_status',
  'created',
  'diff_summary',
  'approval_resolved',
  'input_resolved',
]);

const I18N = {
  zh: {
    appTitle: '编码工作台',
    newWorktree: '新建 Worktree',
    filterAll: '全部',
    filterWorking: '运行中',
    filterAttention: '待处理',
    searchPlaceholder: '筛选仓库、分支、会话...',
    sidebarEmpty: '暂无工作区，点击下方「新建 Worktree」启动代理。',
    noMachines: '无可用桌面设备',
    emptyHeroTitle: '为每个任务启动独立 Git Worktree',
    emptyHeroSub: '并行运行 Antigravity、Claude Code 与 Codex，支持行级 Diff 批注、内置终端、源码浏览与即时接力。',
    recentRepos: '本地 Git 仓库',
    startWith: '用 {name} 新建',
    detected: '已就绪',
    notDetected: '未检测到',
    subtabDiff: '变更',
    subtabTerminal: '终端',
    subtabFiles: '文件',
    subtabPreview: '预览',
    mnavWorktrees: '工作区',
    mnavAgent: '对话',
    mnavDiff: '变更',
    mnavTerminal: '终端',
    composerEngine: '引擎',
    composerMode: '权限',
    composerHint: '⌘↵ 发送 · 随时切引擎接力',
    composerPlaceholder: '向工作区编码代理发送指令（可随时切换引擎接力）...',
    send: '发送',
    stop: '停止',
    refreshDiff: '刷新',
    diffEmpty: '选择 Worktree 后即可审查 Git 变更与行级 Diff。',
    noDiff: '工作区干净，暂无未提交变更。',
    notGitRepo: '当前目录非 Git 仓库，无 Diff 可显示。',
    diffFilterAll: '全部',
    diffFilterStaged: '已暂存',
    diffFilterUnstaged: '未暂存',
    diffUnified: '单栏',
    diffSplit: '双栏',
    stageAll: '全部暂存',
    unstageAll: '取消暂存',
    stageFile: '暂存此文件',
    unstageFile: '取消暂存',
    discardFile: '还原此文件修改',
    confirmDiscard: '再次点击确认还原',
    reviewNotesBanner: '已有 {n} 条行级代码批注待发送给代理',
    sendReviewNotes: '发送 {n} 条批注给代理',
    reviewQueueAttached: '将附带 {n} 条 Diff 行级批注一并发送给代理',
    addReviewNote: '添加批注',
    commentPlaceholder: '输入针对此行代码的修改意见 (⌘↵ 保存)...',
    remove: '删除',
    clear: '清空',
    commitPlaceholder: 'Commit 提交说明 (⌘↵ 提交)...',
    commit: '提交',
    push: '推送',
    stageAllOnCommit: '提交时自动暂存全部变更',
    gitHistory: '最近提交',
    hideHistory: '收起历史',
    noCommits: '暂无提交记录',
    removeWorktree: '同时清理 Worktree',
    deleteSession: '删除会话',
    confirmDeleteSession: '再次点击确认删除',
    terminalEmpty: '选择 Worktree 后可在其目录运行命令。',
    termWelcome: 'Worktree Shell 就绪',
    termPlaceholder: '输入命令，↑/↓ 切换历史，Enter 执行...',
    termRun: '执行',
    termStop: '中断',
    filesFilterPlaceholder: '筛选工作区文件...',
    filesEmpty: '选择左侧文件查看只读源码内容。',
    fileBinary: '二进制文件，无法文本预览。',
    previewOpen: '打开',
    previewNote: '提示：若目标服务设置了 X-Frame-Options 拒绝内嵌，请点击右上角 ↗ 在外部浏览器打开。',
    modalTitle: '新建编码 Worktree',
    modalMachine: '目标设备',
    modalRepos: '快速选择本地仓库',
    modalEngine: '编码引擎',
    modalCwd: '项目目录 (cwd)',
    modalWorktree: '创建独立 Git Worktree 隔离分支开发',
    modalBranchPlaceholder: '分支名称（留空则自动生成 rokbot/...）',
    modalMode: '权限模式',
    modalPrompt: '初始指令（可选）',
    modalPromptPlaceholder: '描述希望编码代理完成的首个任务...',
    cancel: '取消',
    createAndStart: '创建并启动',
    creating: '创建中...',
    allowOnce: '批准一次',
    allowSession: '本会话允许',
    deny: '拒绝',
    answerPlaceholder: '输入你的回答...',
    submitAnswer: '提交回答',
    thinking: '思考过程',
    toolInput: '输入参数',
    toolOutput: '执行输出',
    copy: '复制',
    copied: '已复制',
    copiedPath: '已复制工作区路径',
    streaming: '输出中...',
    you: '你',
    system: '系统',
    error: '错误',
    fileChanges: '变更文件',
    approvalRequired: '需要审批操作',
    justNow: '刚刚',
    minsAgo: '{n}m',
    hoursAgo: '{n}h',
    daysAgo: '{n}d',
    untitled: '未命名工作区',
    cwdRequired: '请从列表中选择一个项目目录',
    machineRequired: '请先连接一台桌面设备',
    browseFolders: '浏览文件夹',
    hideBrowser: '收起目录',
    manualInput: '手动输入',
    noFolderSelected: '未选择目录',
    clickBelowToPick: '从下方文件夹列表直接点选，无需输入',
    parentDir: '↑ 上一级',
    useCurrentFolder: '选择当前',
    dirFilterPlaceholder: '筛选当前目录下的文件夹...',
    loadingFolders: '正在读取本机目录...',
    noSubfolders: '此目录下没有更多子文件夹',
    selectFolder: '选择',
    importHistory: '继续本机历史会话',
    importModalTitle: '导入并继续本机历史会话',
    importFilterAll: '全部',
    importRefresh: '刷新列表',
    importSearchPlaceholder: '搜索本机历史标题、项目目录或分支...',
    loadingHistory: '正在扫描 Antigravity 与 Claude 历史会话...',
    noExternalHistory: '暂无匹配的本机历史会话',
    resumeSession: '继续工作',
    openExisting: '已导入 · 打开',
    palettePlaceholder: '搜索 Worktree、切换布局、或执行操作...',
    paletteEmpty: '未找到匹配的 Worktree 或命令',
    statuses: {
      idle: '空闲',
      starting: '启动中',
      running: '运行中',
      needs_approval: '待审批',
      needs_input: '待输入',
      completed: '已完成',
      failed: '失败',
      interrupted: '已中断',
    },
    sseLive: '实时流已连接',
    sseConnecting: '正在重连实时流...',
    committedToast: '已提交 {sha}',
    pushedToast: '已推送到远端仓库',
  },
  en: {
    appTitle: 'Coding Workbench',
    newWorktree: 'New Worktree',
    filterAll: 'All',
    filterWorking: 'Working',
    filterAttention: 'Attention',
    searchPlaceholder: 'Filter repos, branches, sessions...',
    sidebarEmpty: 'No workspaces yet. Click "New Worktree" below to launch.',
    noMachines: 'No connected desktop',
    emptyHeroTitle: 'Launch an isolated Git Worktree per task',
    emptyHeroSub: 'Run Antigravity, Claude Code, and Codex in parallel with inline diff review, terminal, files, and handoff.',
    recentRepos: 'Local Git Repositories',
    startWith: 'New with {name}',
    detected: 'Ready',
    notDetected: 'Unavailable',
    subtabDiff: 'Changes',
    subtabTerminal: 'Terminal',
    subtabFiles: 'Files',
    subtabPreview: 'Preview',
    mnavWorktrees: 'Worktrees',
    mnavAgent: 'Agent',
    mnavDiff: 'Diff',
    mnavTerminal: 'Terminal',
    composerEngine: 'Engine',
    composerMode: 'Mode',
    composerHint: '⌘↵ Send · Handoff anytime',
    composerPlaceholder: 'Instruct the coding agent (switch engine anytime)...',
    send: 'Send',
    stop: 'Stop',
    refreshDiff: 'Refresh',
    diffEmpty: 'Select a worktree to inspect changes, review lines, and commit.',
    noDiff: 'Working tree clean — no uncommitted changes.',
    notGitRepo: 'Directory is not a Git repository.',
    diffFilterAll: 'All',
    diffFilterStaged: 'Staged',
    diffFilterUnstaged: 'Unstaged',
    diffUnified: 'Unified',
    diffSplit: 'Split',
    stageAll: 'Stage All',
    unstageAll: 'Unstage All',
    stageFile: 'Stage file',
    unstageFile: 'Unstage file',
    discardFile: 'Discard changes',
    confirmDiscard: 'Click again to discard',
    reviewNotesBanner: '{n} inline review comment(s) ready',
    sendReviewNotes: 'Send {n} Notes to Agent',
    reviewQueueAttached: '{n} inline diff review note(s) will be included',
    addReviewNote: 'Add Comment',
    commentPlaceholder: 'Leave line-specific feedback (⌘↵ to save)...',
    remove: 'Remove',
    clear: 'Clear',
    commitPlaceholder: 'Commit message (⌘↵ to commit)...',
    commit: 'Commit',
    push: 'Push',
    stageAllOnCommit: 'Stage all on commit',
    gitHistory: 'History',
    hideHistory: 'Hide History',
    noCommits: 'No commits yet',
    removeWorktree: 'Remove Git Worktree',
    deleteSession: 'Delete Session',
    confirmDeleteSession: 'Click again to confirm',
    terminalEmpty: 'Select a worktree to run shell commands.',
    termWelcome: 'Worktree Shell ready',
    termPlaceholder: 'Run command, ↑/↓ history, Enter...',
    termRun: 'Run',
    termStop: 'Stop',
    filesFilterPlaceholder: 'Filter workspace files...',
    filesEmpty: 'Select a file on the left to inspect its contents.',
    fileBinary: 'Binary file cannot be previewed as text.',
    previewOpen: 'Go',
    previewNote: 'Tip: If the server sets X-Frame-Options, click ↗ in the toolbar to open externally.',
    modalTitle: 'New Coding Worktree',
    modalMachine: 'Target Machine',
    modalRepos: 'Quick Select Repository',
    modalEngine: 'Coding Engine',
    modalCwd: 'Project Directory (cwd)',
    modalWorktree: 'Isolate in new Git Worktree branch',
    modalBranchPlaceholder: 'Branch name (optional, auto-generated if blank)',
    modalMode: 'Permission Mode',
    modalPrompt: 'Initial Prompt (optional)',
    modalPromptPlaceholder: 'Describe the task for the coding agent...',
    cancel: 'Cancel',
    createAndStart: 'Create & Start',
    creating: 'Creating...',
    allowOnce: 'Allow',
    allowSession: 'Allow Session',
    deny: 'Deny',
    answerPlaceholder: 'Type your answer...',
    submitAnswer: 'Submit',
    thinking: 'Thinking',
    toolInput: 'Input',
    toolOutput: 'Output',
    copy: 'Copy',
    copied: 'Copied',
    copiedPath: 'Copied workspace path',
    streaming: 'Streaming...',
    you: 'You',
    system: 'System',
    error: 'Error',
    fileChanges: 'Changed Files',
    approvalRequired: 'Approval Required',
    justNow: 'now',
    minsAgo: '{n}m',
    hoursAgo: '{n}h',
    daysAgo: '{n}d',
    untitled: 'Untitled Workspace',
    cwdRequired: 'Please select a project directory',
    machineRequired: 'No connected desktop machine available',
    browseFolders: 'Browse Folders',
    hideBrowser: 'Hide Browser',
    manualInput: 'Type Path',
    noFolderSelected: 'No directory selected',
    clickBelowToPick: 'Pick any folder below without typing',
    parentDir: '↑ Up',
    useCurrentFolder: 'Use Current',
    dirFilterPlaceholder: 'Filter subfolders...',
    loadingFolders: 'Loading directories...',
    noSubfolders: 'No subfolders in this directory',
    selectFolder: 'Select',
    importHistory: 'Resume Local History',
    importModalTitle: 'Import & Resume Local History',
    importFilterAll: 'All',
    importRefresh: 'Refresh',
    importSearchPlaceholder: 'Search Antigravity or Claude history, folder, branch...',
    loadingHistory: 'Scanning local Antigravity & Claude sessions...',
    noExternalHistory: 'No matching local historical sessions found',
    resumeSession: 'Resume',
    openExisting: 'Open Imported',
    palettePlaceholder: 'Jump to worktree, switch layout, or run command...',
    paletteEmpty: 'No matching worktrees or commands',
    statuses: {
      idle: 'Idle',
      starting: 'Starting',
      running: 'Running',
      needs_approval: 'Needs Approval',
      needs_input: 'Needs Input',
      completed: 'Completed',
      failed: 'Failed',
      interrupted: 'Interrupted',
    },
    sseLive: 'Live stream connected',
    sseConnecting: 'Reconnecting live stream...',
    committedToast: 'Committed {sha}',
    pushedToast: 'Pushed to origin',
  },
};

function safeStorageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function safeStorageSet(key, val) {
  try { localStorage.setItem(key, val); } catch {}
}

function initChromeAndTheme() {
  const params = new URLSearchParams(location.search);
  const chrome = params.get('chrome') || (/\bElectron\b/i.test(navigator.userAgent || '') ? 'desktop' : 'web');
  const platform = params.get('platform') || (/(Mac|iPhone|iPad)/i.test(navigator.platform || navigator.userAgent || '') ? 'darwin' : 'other');
  const embed = params.get('embed') || '';
  document.body.dataset.chrome = chrome;
  document.body.dataset.platform = platform;
  if (embed) document.documentElement.dataset.embed = embed;

  const queryTheme = params.get('theme');
  const saved = safeStorageGet('rokbot.orca.theme');
  const sysDark = typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = (queryTheme === 'dark' || queryTheme === 'light')
    ? queryTheme
    : (saved === 'dark' || saved === 'light' ? saved : (sysDark ? 'dark' : 'light'));
  document.documentElement.dataset.theme = theme;
  return theme;
}

function applyThemeAtomic(nextTheme) {
  const root = document.documentElement;
  root.classList.add('theme-transition-disabled');
  root.dataset.theme = nextTheme;
  void root.offsetHeight;
  requestAnimationFrame(() => root.classList.remove('theme-transition-disabled'));
}

function initLang() {
  const params = new URLSearchParams(location.search);
  const qLang = params.get('lang');
  const saved = safeStorageGet('rokbot.orca.lang');
  if (qLang === 'zh' || qLang === 'en') return qLang;
  if (saved === 'zh' || saved === 'en') return saved;
  return String(navigator.language || '').toLowerCase().startsWith('en') ? 'en' : 'zh';
}

const initialTheme = initChromeAndTheme();
const initialParams = new URLSearchParams(location.search);
const pendingDeepLink = {
  machineId: initialParams.get('machine') || null,
  sessionId: initialParams.get('session') || null,
};

const state = {
  lang: initLang(),
  theme: initialTheme,
  sidebarCollapsed: safeStorageGet('rokbot.orca.sidebarCollapsed') === '1',
  sidebarWidth: Number.parseInt(safeStorageGet('rokbot.orca.sidebarWidth') || '272', 10) || 272,
  inspectorRatio: Number.parseFloat(safeStorageGet('rokbot.orca.inspectorRatio') || '44') || 44,
  layout: safeStorageGet('rokbot.orca.layout') || 'split',
  inspectorTab: safeStorageGet('rokbot.orca.inspectorTab') || 'diff',
  mobilePanel: 'worktrees',
  machines: [],
  selectedMachineId: null,
  enginesByMachine: new Map(),
  toolsByKey: new Map(),
  reposByMachine: new Map(),
  sessionsByMachine: new Map(),
  openTabIds: [],
  collapsedRepos: new Set(),
  selectedSessionId: null,
  sessionDetails: new Map(),
  diffs: new Map(),
  selectedDiffFile: null,
  diffFilter: 'all',
  diffMode: safeStorageGet('rokbot.orca.diffMode') || 'unified',
  confirmDiscardFile: null,
  confirmDeleteSessionId: null,
  commitDrafts: new Map(),
  commitBusy: false,
  stageAllOnCommit: true,
  commitsBySession: new Map(),
  commitsOpen: false,
  terminalStates: new Map(),
  terminalDrafts: new Map(),
  filesBySession: new Map(),
  filesFilter: '',
  selectedFilePath: new Map(),
  fileContents: new Map(),
  previewUrl: safeStorageGet('rokbot.orca.previewUrl') || 'http://localhost:3000',
  previewActive: false,
  previewViewport: 'desktop',
  filterStatus: 'all',
  searchQuery: '',
  drafts: new Map(),
  composerConfigBySession: new Map(),
  attachmentsBySession: new Map(),
  suggestState: { open: false, mode: null, query: '', startIdx: -1, items: [], activeIdx: 0 },
  questionDrafts: new Map(),
  expandedDetails: new Set(),
  modalMachineId: null,
  modalEngine: 'claude',
  modalModel: '',
  modalMode: 'acceptEdits',
  dirBrowserOpen: true,
  dirBrowserData: null,
  dirBrowserLoading: false,
  dirBrowserError: '',
  dirBrowserFilter: '',
  manualCwdOpen: false,
  modalCwdIsGit: true,
  importLoading: false,
  importError: '',
  importSessions: [],
  importEngineFilter: 'all',
  importSearch: '',
  paletteOpen: false,
  paletteActiveIndex: 0,
  userScrolledUp: false,
  sseState: 'connecting',
};

const els = {};

function t(key, vars = {}) {
  const dict = I18N[state.lang] || I18N.zh;
  let value = key.split('.').reduce((acc, part) => acc?.[part], dict);
  if (typeof value !== 'string') value = key;
  for (const [k, v] of Object.entries(vars)) {
    value = value.replaceAll(`{${k}}`, String(v));
  }
  return value;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return t('justNow');
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t('minsAgo', { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('hoursAgo', { n: hours });
  return t('daysAgo', { n: Math.floor(hours / 24) });
}

function basename(pathStr) {
  if (!pathStr || typeof pathStr !== 'string') return '';
  const parts = pathStr.replace(/[/\\]+$/, '').split(/[/\\]/);
  return parts[parts.length - 1] || pathStr;
}

function showToast(message, { error = false } = {}) {
  const toast = document.createElement('div');
  toast.className = `orca-toast${error ? ' is-error' : ''}`;
  const icon = createSvgIcon(error ? 'alert' : 'check', 14);
  const textEl = document.createElement('span');
  textEl.textContent = String(message || '');
  toast.append(icon, textEl);
  els.toastRoot.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 200);
  }, 3400);
}

async function apiJson(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) throw new Error(payload?.error || `HTTP ${response.status}`);
  return payload;
}

async function sendCommand(machineId, command, args = {}) {
  const res = await apiJson(
    `/local/plugins/${encodeURIComponent(machineId)}/${encodeURIComponent(PLUGIN_ID)}/command`,
    { method: 'POST', body: JSON.stringify({ command, args }) },
  );
  return res?.data;
}

function hasCodingAgentsPlugin(machine) {
  const plugins = machine?.plugins;
  if (!Array.isArray(plugins)) return false;
  return plugins.some(p => (typeof p === 'string' ? p === PLUGIN_ID : (p?.id === PLUGIN_ID || p?.pluginId === PLUGIN_ID)));
}

function getPluginRecord(machine) {
  const plugins = machine?.plugins;
  if (!Array.isArray(plugins)) return null;
  return plugins.find(p => typeof p === 'object' && (p?.id === PLUGIN_ID || p?.pluginId === PLUGIN_ID)) || null;
}

function normalizeEngineMap(rawEngines) {
  if (Array.isArray(rawEngines)) return rawEngines;
  if (rawEngines && typeof rawEngines === 'object') {
    return Object.entries(rawEngines).map(([key, val]) => ({ id: key, ...(val && typeof val === 'object' ? val : {}) }));
  }
  return [];
}

function getEngines(machineId = state.selectedMachineId) {
  const cached = machineId ? state.enginesByMachine.get(machineId) : null;
  if (Array.isArray(cached) && cached.length > 0) return cached;
  const machine = state.machines.find(m => m.machineId === machineId);
  const pluginRec = getPluginRecord(machine);
  const fromPlugin = normalizeEngineMap(pluginRec?.engines || pluginRec?.status?.engines);
  if (fromPlugin.length > 0) return fromPlugin;
  return Object.values(ENGINE_META).map(meta => ({ id: meta.id, name: meta.name, available: false }));
}

function normalizeModelEntry(m) {
  if (!m) return null;
  if (typeof m === 'string') {
    const id = m.trim();
    return id ? { id, name: id } : null;
  }
  if (typeof m === 'object') {
    const id = String(m.id ?? m.modelId ?? m.slug ?? '').trim();
    if (!id) return null;
    const name = String(m.name ?? m.display_name ?? m.label ?? id).trim() || id;
    return {
      id,
      name,
      ...(m.description ? { description: String(m.description) } : {}),
      ...(m.descZh ? { descZh: String(m.descZh) } : {}),
      ...(m.descEn ? { descEn: String(m.descEn) } : {}),
    };
  }
  return null;
}

function normalizeEngine(item) {
  const id = String(item?.id || item?.engine || '').toLowerCase();
  const meta = ENGINE_META[id] || { id, short: id || 'agent', name: item?.name || id };
  const rawModels = Array.isArray(item?.models) ? item.models : [];
  const models = [];
  const seen = new Set();
  for (const entry of rawModels) {
    const norm = normalizeModelEntry(entry);
    if (norm && !seen.has(norm.id)) {
      seen.add(norm.id);
      models.push(norm);
    }
  }
  const defaultModel = typeof item?.defaultModel === 'string' ? item.defaultModel.trim() : '';
  const defaultEffort = typeof item?.defaultEffort === 'string' ? item.defaultEffort.trim().toLowerCase() : '';
  const tools = item?.tools && typeof item.tools === 'object' ? item.tools : null;
  return {
    id: meta.id,
    short: meta.short,
    name: item?.name || meta.name,
    available: Boolean(item?.available ?? item?.installed ?? item?.detected),
    version: item?.version || null,
    models,
    defaultModel,
    defaultEffort,
    tools,
  };
}

function getSessions(machineId = state.selectedMachineId) {
  return (machineId && state.sessionsByMachine.get(machineId)) || [];
}

function getSelectedSession() {
  if (!state.selectedSessionId) return null;
  const fromList = getSessions().find(s => s.id === state.selectedSessionId);
  const detail = state.sessionDetails.get(state.selectedSessionId);
  if (detail?.session) return { ...fromList, ...detail.session };
  return fromList || null;
}

function getSessionDetail(sessionId = state.selectedSessionId) {
  if (!sessionId) return null;
  let detail = state.sessionDetails.get(sessionId);
  if (!detail) {
    detail = { session: null, events: [], pendingApprovals: [], pendingQuestions: [] };
    state.sessionDetails.set(sessionId, detail);
  }
  return detail;
}

function applySplitSizes() {
  const clampSidebar = Math.min(420, Math.max(210, state.sidebarWidth));
  const clampInspector = Math.min(68, Math.max(30, state.inspectorRatio));
  els.workspace.style.setProperty('--orca-sidebar-w', `${clampSidebar}px`);
  els.workspace.style.setProperty('--orca-inspector-w', `${clampInspector}%`);
  els.workspace.dataset.sidebarCollapsed = state.sidebarCollapsed ? '1' : '0';
  els.workspace.dataset.layout = state.layout;
  els.workspace.dataset.mobilePanel = state.mobilePanel;
}

// --- Safe Markdown Renderer (zero innerHTML) ---
function appendInlineFormatted(parent, text) {
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s\n]+\))/g;
  let last = 0;
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'orca-inline-code';
      code.textContent = tok.slice(1, -1);
      parent.appendChild(code);
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = tok.slice(2, -2);
      parent.appendChild(strong);
    } else if (tok.startsWith('[')) {
      const linkMatch = /^\[([^\]\n]+)\]\(([^)\s\n]+)\)$/.exec(tok);
      if (linkMatch) {
        const [, label, href] = linkMatch;
        if (/^https?:\/\//i.test(href)) {
          const a = document.createElement('a');
          a.className = 'orca-md-link';
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = label;
          parent.appendChild(a);
        } else {
          const code = document.createElement('code');
          code.className = 'orca-inline-code';
          code.title = href;
          code.textContent = label;
          parent.appendChild(code);
        }
      } else {
        parent.appendChild(document.createTextNode(tok));
      }
    }
    last = tokenRe.lastIndex;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

function appendProseBlock(parent, text) {
  const lines = String(text).split('\n');
  let listEl = null;
  let listTag = null;
  const flushList = () => {
    if (listEl) {
      parent.appendChild(listEl);
      listEl = null;
      listTag = null;
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushList();
      continue;
    }
    const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      flushList();
      const h = document.createElement(hMatch[1].length === 1 ? 'h3' : 'h4');
      h.className = 'orca-md-heading';
      appendInlineFormatted(h, hMatch[2]);
      parent.appendChild(h);
      continue;
    }
    const ulMatch = /^[-*]\s+(.+)$/.exec(trimmed);
    if (ulMatch) {
      if (listTag !== 'ul') {
        flushList();
        listEl = document.createElement('ul');
        listEl.className = 'orca-md-list';
        listTag = 'ul';
      }
      const li = document.createElement('li');
      appendInlineFormatted(li, ulMatch[1]);
      listEl.appendChild(li);
      continue;
    }
    const olMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
    if (olMatch) {
      if (listTag !== 'ol') {
        flushList();
        listEl = document.createElement('ol');
        listEl.className = 'orca-md-list';
        listTag = 'ol';
      }
      const li = document.createElement('li');
      appendInlineFormatted(li, olMatch[1]);
      listEl.appendChild(li);
      continue;
    }
    const bqMatch = /^>\s?(.*)$/.exec(trimmed);
    if (bqMatch) {
      flushList();
      const bq = document.createElement('blockquote');
      bq.className = 'orca-md-quote';
      appendInlineFormatted(bq, bqMatch[1]);
      parent.appendChild(bq);
      continue;
    }
    flushList();
    const p = document.createElement('p');
    appendInlineFormatted(p, rawLine);
    parent.appendChild(p);
  }
  flushList();
}

function appendCodeBlock(parent, lang, codeText) {
  const wrap = document.createElement('div');
  wrap.className = 'orca-code-block';

  const head = document.createElement('div');
  head.className = 'orca-code-head';
  const langEl = document.createElement('span');
  langEl.className = 'mono';
  langEl.textContent = lang || 'text';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'orca-link-btn';
  copyBtn.textContent = t('copy');
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard?.writeText(codeText);
      copyBtn.textContent = t('copied');
      setTimeout(() => { copyBtn.textContent = t('copy'); }, 1400);
    } catch {}
  });
  head.append(langEl, copyBtn);

  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = codeText;
  pre.appendChild(code);
  wrap.append(head, pre);
  parent.appendChild(wrap);
}

function renderSafeRichText(container, rawText) {
  const text = String(rawText ?? '');
  const fenceRe = /```([a-zA-Z0-9_.-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIndex) appendProseBlock(container, text.slice(lastIndex, match.index));
    appendCodeBlock(container, match[1], match[2]);
    lastIndex = fenceRe.lastIndex;
  }
  const rest = text.slice(lastIndex);
  if (rest) {
    const openFence = /```([a-zA-Z0-9_.-]*)\n([\s\S]*)$/.exec(rest);
    if (openFence) {
      const before = rest.slice(0, openFence.index);
      if (before) appendProseBlock(container, before);
      appendCodeBlock(container, openFence[1], openFence[2]);
    } else {
      appendProseBlock(container, rest);
    }
  }
}

function formatJsonOrText(val) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  try { return JSON.stringify(val, null, 2); } catch { return String(val); }
}

function compactToolTitle(rawName) {
  const s = String(rawName || 'tool');
  if (!s.includes('/')) return s;
  return s
    .split(' ')
    .map(p => (p.includes('/') ? p.replace(/^(?:\.\.\/)+/, '').split('/').slice(-2).join('/') : p))
    .join(' ');
}

function summarizeToolCall(ev) {
  if (ev.title && ev.title !== ev.name && ev.title !== 'Tool call') {
    const raw = String(ev.title);
    if (raw.includes('/')) {
      const clean = raw.replace(/^(?:\.\.\/)+/, '/').split('/').slice(-2).join('/');
      return clean || raw;
    }
    return raw;
  }
  const input = ev.input;
  if (input && typeof input === 'object') {
    if (typeof input.command === 'string') return input.command;
    if (typeof input.file_path === 'string') return basename(input.file_path);
    if (typeof input.path === 'string') return basename(input.path);
    if (typeof input.pattern === 'string') return input.pattern;
  }
  return ev.summary ? String(ev.summary) : '';
}

function makeStatusDotClass(status) {
  if (status === 'running' || status === 'starting') return 'orca-dot is-running';
  if (status === 'needs_approval' || status === 'needs_input') return 'orca-dot is-approval';
  if (status === 'completed') return 'orca-dot is-completed';
  if (status === 'failed') return 'orca-dot is-failed';
  return 'orca-dot';
}

// --- Custom Pickers, Model/Engine Sheet, File Attachments & @ / Tools (Zero Native Selects) ---
function getComposerConfig(session) {
  if (!session) return { engine: 'antigravity', model: '', effort: '', permissionMode: 'acceptEdits' };
  let cfg = state.composerConfigBySession.get(session.id);
  if (!cfg) {
    cfg = {
      engine: String(session.engine || 'claude').toLowerCase(),
      model: session.model || '',
      effort: session.effort || '',
      permissionMode: session.permissionMode || 'acceptEdits',
    };
    state.composerConfigBySession.set(session.id, cfg);
  }
  return cfg;
}

function setComposerConfig(sessionId, patch) {
  if (!sessionId) return;
  const cur = state.composerConfigBySession.get(sessionId) || { engine: 'claude', model: '', effort: '', permissionMode: 'acceptEdits' };
  state.composerConfigBySession.set(sessionId, { ...cur, ...patch });
}

function parseModelDisplayParts(entry) {
  const rawName = String(entry?.zh || entry?.en || entry?.name || entry?.id || '').trim();
  const id = String(entry?.id || '').trim();
  if (!id) return { family: rawName, variant: '', id: '' };
  const m = /^(.+?)\s*\(([^)]+)\)\s*$/.exec(rawName);
  if (m) {
    return { family: m[1].trim(), variant: m[2].trim(), id };
  }
  return { family: rawName, variant: '', id };
}

function groupModelsByFamily(models = [], defaultModelId = '') {
  const groups = [];
  const byFamily = new Map();
  for (const entry of models) {
    if (!entry?.id) continue;
    const parts = parseModelDisplayParts(entry);
    let grp = byFamily.get(parts.family);
    if (!grp) {
      grp = { family: parts.family, variants: [], hasDefault: false };
      byFamily.set(parts.family, grp);
      groups.push(grp);
    }
    const isDef = Boolean(defaultModelId && entry.id === defaultModelId) || Boolean(entry.isLiveDefault);
    if (isDef) grp.hasDefault = true;
    grp.variants.push({
      id: entry.id,
      name: entry.zh || entry.name || entry.id,
      variant: parts.variant || entry.id,
      isDefault: isDef,
      desc: entry.descEn || entry.description || entry.id,
    });
  }
  return groups;
}

const DEFAULT_ENGINE_TOOLS = {
  antigravity: {
    commands: [],
    skills: [],
    mcpServers: [],
    capabilities: { groupModelsByFamily: true, supportsEffort: false, effortLevels: [], modes: ['default', 'acceptEdits', 'plan'] },
  },
  claude: {
    commands: [],
    skills: [],
    mcpServers: [],
    capabilities: { groupModelsByFamily: false, supportsEffort: true, effortLevels: ['low', 'medium', 'high', 'max'], modes: ['default', 'acceptEdits', 'plan'] },
  },
  codex: {
    commands: [],
    skills: [],
    mcpServers: [],
    capabilities: { groupModelsByFamily: false, supportsEffort: true, effortLevels: ['low', 'medium', 'high', 'xhigh'], modes: ['default', 'acceptEdits', 'plan'] },
  },
};

function getToolsForEngine(engineId, session = getSelectedSession(), machineId = state.selectedMachineId) {
  const key = String(engineId || 'claude').toLowerCase();
  const sessKey = `${machineId || ''}:${session?.id || ''}:${key}`;
  const cached = state.toolsByKey.get(sessKey);
  if (cached) return cached;
  const eng = getEngines(machineId).map(normalizeEngine).find(e => e.id === key);
  if (eng?.tools) return eng.tools;
  return DEFAULT_ENGINE_TOOLS[key] || DEFAULT_ENGINE_TOOLS.claude;
}

async function loadEngineTools(machineId, engineId, session) {
  if (!machineId || !engineId) return null;
  const key = String(engineId).toLowerCase();
  const sessKey = `${machineId}:${session?.id || ''}:${key}`;
  if (state.toolsByKey.has(sessKey)) return state.toolsByKey.get(sessKey);
  state.toolsByKey.set(sessKey, getToolsForEngine(key, session, machineId));
  try {
    const res = await sendCommand(machineId, 'tools.list', {
      engine: key,
      ...(session?.id ? { sessionId: session.id } : {}),
      ...(session?.cwd ? { cwd: session.cwd } : {}),
    });
    if (res?.tools) {
      state.toolsByKey.set(sessKey, res.tools);
      return res.tools;
    }
  } catch {}
  return state.toolsByKey.get(sessKey);
}

function getModelsForEngine(engineId, machineId = state.selectedMachineId) {
  const key = String(engineId || '').toLowerCase();
  const engineObj = getEngines(machineId).map(normalizeEngine).find(e => e.id === key);
  const live = Array.isArray(engineObj?.models) ? engineObj.models : [];
  const defaultModelId = engineObj?.defaultModel || '';
  const fallback = live.length > 0 ? [] : (ENGINE_DEFAULT_MODELS[key] || []);
  const items = [];
  const seen = new Set();
  for (const m of [...live, ...fallback]) {
    const norm = normalizeModelEntry(m);
    if (norm && !seen.has(norm.id)) {
      seen.add(norm.id);
      items.push(norm);
    }
  }
  if (defaultModelId && !seen.has(defaultModelId)) {
    seen.add(defaultModelId);
    items.unshift({ id: defaultModelId, name: defaultModelId });
  }
  const defaultMatch = defaultModelId ? items.find(m => m.id === defaultModelId) : null;
  const defaultHint = defaultMatch ? (defaultMatch.name || defaultModelId) : (defaultModelId || '');
  const defaultOpt = {
    id: '',
    zh: defaultHint ? `默认 (${defaultHint})` : '默认模型 (CLI)',
    en: defaultHint ? `Default (${defaultHint})` : 'Default (CLI)',
    descZh: '跟随本机 CLI 当前配置',
    descEn: 'Use local CLI default setting',
    isDefault: true,
  };
  return [
    defaultOpt,
    ...items.map(m => ({
      id: m.id,
      zh: m.name || m.id,
      en: m.name || m.id,
      descZh: m.descZh || m.description || (m.name && m.name !== m.id ? m.id : (m.id === defaultModelId ? '本机默认模型' : 'CLI 可用模型')),
      descEn: m.descEn || m.description || (m.name && m.name !== m.id ? m.id : (m.id === defaultModelId ? 'Local CLI default' : 'Available via local CLI')),
      isLiveDefault: m.id === defaultModelId,
    })),
  ];
}

function findModelLabel(engine, modelId, machineId = state.selectedMachineId) {
  const list = getModelsForEngine(engine, machineId);
  if (!modelId) {
    const def = list[0];
    return state.lang === 'zh' ? (def?.zh || '默认') : (def?.en || 'Default');
  }
  const hit = list.find(m => m.id === modelId);
  if (hit) return state.lang === 'zh' ? hit.zh : hit.en;
  return modelId;
}

function formatModelPillLabel(cfg) {
  const engName = ENGINE_META[cfg.engine]?.name || cfg.engine || 'Agent';
  const engineObj = getEngines(state.selectedMachineId).map(normalizeEngine).find(e => e.id === String(cfg.engine || '').toLowerCase());
  const effTag = cfg.effort ? ` · ${cfg.effort[0].toUpperCase()}${cfg.effort.slice(1)}` : '';
  if (!cfg.model) {
    const defId = engineObj?.defaultModel;
    if (defId) {
      const defModel = (engineObj.models || []).find(m => m.id === defId);
      const parts = parseModelDisplayParts({ id: defId, name: defModel?.name || defId });
      const shortModel = parts.variant ? `${parts.family} · ${parts.variant}` : parts.family;
      return `${engName} · ${shortModel}${effTag}`;
    }
    return `${engName} · ${state.lang === 'zh' ? '默认' : 'Auto'}${effTag}`;
  }
  const foundName = findModelLabel(cfg.engine, cfg.model);
  const parts = parseModelDisplayParts({ id: cfg.model, name: foundName });
  const shortModel = parts.variant ? `${parts.family} · ${parts.variant}` : parts.family;
  return `${engName} · ${shortModel}${effTag}`;
}

async function refreshEngineModels(machineId = state.selectedMachineId) {
  if (!machineId) return null;
  try {
    const res = await sendCommand(machineId, 'models.list', { refresh: true });
    const byEngine = res?.modelsByEngine || res?.engines;
    if (byEngine && typeof byEngine === 'object') {
      const cur = getEngines(machineId).map(normalizeEngine);
      const merged = ['antigravity', 'claude', 'codex'].map(engId => {
        const base = cur.find(e => e.id === engId) || { id: engId, name: ENGINE_META[engId]?.name || engId, available: false };
        const rec = Array.isArray(byEngine) ? byEngine.find(e => e.id === engId) : byEngine[engId];
        if (!rec || typeof rec !== 'object') return base;
        return {
          ...base,
          ...(typeof rec.available === 'boolean' ? { available: rec.available } : {}),
          ...(Array.isArray(rec.models) ? { models: rec.models } : {}),
          ...(typeof rec.defaultModel === 'string' ? { defaultModel: rec.defaultModel } : {}),
        };
      });
      state.enginesByMachine.set(machineId, merged);
      renderAgentPane();
    }
    return res;
  } catch (err) {
    showToast(err.message, { error: true });
    return null;
  }
}

function closeCustomPicker() {
  if (!els.pickerRoot) return;
  els.pickerRoot.hidden = true;
  els.pickerRoot.replaceChildren();
}

function positionPickerPanel(panel, anchorEl) {
  if (window.innerWidth <= 860 || !anchorEl?.getBoundingClientRect) return;
  const rect = anchorEl.getBoundingClientRect();
  const maxW = 340;
  const left = Math.max(12, Math.min(window.innerWidth - maxW - 12, rect.left));
  panel.style.left = `${Math.round(left)}px`;
  if (rect.top > window.innerHeight * 0.55) {
    panel.style.bottom = `${Math.round(window.innerHeight - rect.top + 8)}px`;
  } else {
    panel.style.top = `${Math.round(rect.bottom + 8)}px`;
  }
}

function openCustomPicker({ title, options, value, anchorEl, onSelect }) {
  if (!els.pickerRoot) return;
  closeCustomPicker();
  const backdrop = document.createElement('div');
  backdrop.className = 'orca-picker-backdrop';
  backdrop.addEventListener('click', closeCustomPicker);

  const panel = document.createElement('div');
  panel.className = 'orca-picker-panel';
  panel.setAttribute('role', 'listbox');
  positionPickerPanel(panel, anchorEl);

  const head = document.createElement('div');
  head.className = 'orca-picker-head';
  const titleEl = document.createElement('span');
  titleEl.textContent = title || '';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'orca-icon-btn';
  closeBtn.appendChild(createSvgIcon('close', 13));
  closeBtn.addEventListener('click', closeCustomPicker);
  head.append(titleEl, closeBtn);
  panel.appendChild(head);

  for (const opt of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isSel = opt.value === value;
    btn.className = `orca-picker-opt${isSel ? ' is-selected' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(isSel));
    const copy = document.createElement('span');
    copy.className = 'orca-picker-opt-copy';
    const tEl = document.createElement('span');
    tEl.className = 'orca-picker-opt-title';
    tEl.textContent = opt.label;
    copy.appendChild(tEl);
    if (opt.sub) {
      const sEl = document.createElement('span');
      sEl.className = 'orca-picker-opt-sub';
      sEl.textContent = opt.sub;
      copy.appendChild(sEl);
    }
    btn.appendChild(copy);
    if (isSel) {
      btn.appendChild(createSvgIcon('check', 14, 'orca-picker-check'));
    }
    btn.addEventListener('click', () => {
      closeCustomPicker();
      onSelect(opt.value, opt);
    });
    panel.appendChild(btn);
  }

  els.pickerRoot.append(backdrop, panel);
  els.pickerRoot.hidden = false;
}

function openEngineModelSheet(anchorEl) {
  const session = getSelectedSession();
  if (!session || !els.pickerRoot) return;
  closeCustomPicker();

  const cfg = { ...getComposerConfig(session) };
  const backdrop = document.createElement('div');
  backdrop.className = 'orca-picker-backdrop';
  backdrop.addEventListener('click', closeCustomPicker);

  const panel = document.createElement('div');
  panel.className = 'orca-picker-panel';
  panel.setAttribute('role', 'dialog');
  positionPickerPanel(panel, anchorEl);

  let modelQuery = '';
  let refreshingModels = false;
  let expandedFamily = null;
  void loadEngineTools(state.selectedMachineId, cfg.engine, session).then(() => {
    if (!els.pickerRoot.hidden) renderSheet();
  });

  const renderSheet = () => {
    panel.replaceChildren();
    const handle = document.createElement('div');
    handle.className = 'orca-sheet-handle';
    panel.appendChild(handle);

    const head = document.createElement('div');
    head.className = 'orca-picker-head';
    const titleEl = document.createElement('span');
    titleEl.textContent = state.lang === 'zh' ? 'Model' : 'Model';
    const headActions = document.createElement('div');
    headActions.className = 'orca-sheet-head-actions';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'orca-btn orca-btn-ghost orca-btn-xs';
    refreshBtn.disabled = refreshingModels;
    refreshBtn.textContent = refreshingModels
      ? (state.lang === 'zh' ? '扫描中...' : 'Scanning...')
      : (state.lang === 'zh' ? '刷新' : 'Refresh');
    refreshBtn.addEventListener('click', async () => {
      refreshingModels = true;
      renderSheet();
      await refreshEngineModels(state.selectedMachineId);
      state.toolsByKey.delete(`${state.selectedMachineId || ''}:${session.id}:${cfg.engine}`);
      await loadEngineTools(state.selectedMachineId, cfg.engine, session);
      refreshingModels = false;
      renderSheet();
    });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'orca-icon-btn';
    closeBtn.appendChild(createSvgIcon('close', 13));
    closeBtn.addEventListener('click', closeCustomPicker);
    headActions.append(refreshBtn, closeBtn);
    head.append(titleEl, headActions);
    panel.appendChild(head);

    const engSeg = document.createElement('div');
    engSeg.className = 'orca-segmented orca-sheet-eng-seg';
    for (const eng of ['antigravity', 'claude', 'codex']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `orca-seg-btn${cfg.engine === eng ? ' is-active' : ''}`;
      b.textContent = ENGINE_META[eng]?.name || eng;
      b.addEventListener('click', () => {
        cfg.engine = eng;
        modelQuery = '';
        expandedFamily = null;
        const catalog = getModelsForEngine(eng);
        if (cfg.model && catalog.length > 1 && !catalog.some(m => m.id === cfg.model)) cfg.model = '';
        setComposerConfig(session.id, { engine: cfg.engine, model: cfg.model, effort: cfg.effort });
        void loadEngineTools(state.selectedMachineId, eng, session).then(() => {
          if (!els.pickerRoot.hidden) renderSheet();
        });
        renderAgentPane();
        renderSheet();
      });
      engSeg.appendChild(b);
    }
    panel.appendChild(engSeg);

    const catalog = getModelsForEngine(cfg.engine);
    const engineRec = getEngines(state.selectedMachineId).map(normalizeEngine).find(e => e.id === cfg.engine);
    const cliTools = getToolsForEngine(cfg.engine, session, state.selectedMachineId);
    const caps = cliTools?.capabilities || DEFAULT_ENGINE_TOOLS[cfg.engine]?.capabilities || {};
    const useGroupedFamilies = Boolean(caps.groupModelsByFamily) && catalog.length > 1;

    if (catalog.length > 8) {
      const searchIn = document.createElement('input');
      searchIn.type = 'search';
      searchIn.className = 'orca-input-sm orca-sheet-filter';
      searchIn.placeholder = state.lang === 'zh' ? '筛选模型...' : 'Filter models...';
      searchIn.value = modelQuery;
      searchIn.addEventListener('input', () => {
        modelQuery = searchIn.value;
        renderSheet();
        const nextSearch = panel.querySelector('.orca-sheet-filter');
        if (nextSearch) {
          nextSearch.focus();
          nextSearch.setSelectionRange(modelQuery.length, modelQuery.length);
        }
      });
      panel.appendChild(searchIn);
    }

    const needle = modelQuery.trim().toLowerCase();
    const listWrap = document.createElement('div');
    listWrap.className = 'orca-sheet-model-list';

    if (useGroupedFamilies && !needle) {
      const activeModelId = cfg.model || engineRec?.defaultModel || '';
      const families = groupModelsByFamily(catalog.slice(1), engineRec?.defaultModel || '');
      for (const fam of families) {
        const activeVariant = fam.variants.find(v => v.id === activeModelId) || null;
        const isGroupActive = Boolean(activeVariant);
        const isExpanded = expandedFamily === fam.family || (expandedFamily === null && isGroupActive && fam.variants.length > 1);
        const primaryVar = activeVariant || fam.variants[0];

        const row = document.createElement('button');
        row.type = 'button';
        row.className = `orca-family-row${isGroupActive ? ' is-selected' : ''}`;

        const copy = document.createElement('span');
        copy.className = 'orca-family-copy';
        const famName = document.createElement('span');
        famName.className = 'orca-family-name';
        famName.textContent = fam.family;
        const famTier = document.createElement('span');
        famTier.className = 'orca-family-tier';
        famTier.textContent = primaryVar?.variant || '';
        copy.append(famName, famTier);

        if (fam.hasDefault) {
          const badge = document.createElement('span');
          badge.className = 'orca-family-badge';
          badge.textContent = state.lang === 'zh' ? '默认' : 'Default';
          copy.appendChild(badge);
        }
        row.appendChild(copy);

        const right = document.createElement('span');
        right.className = 'orca-family-right';
        if (isGroupActive) right.appendChild(createSvgIcon('check', 15, 'orca-picker-check'));
        if (fam.variants.length > 1) {
          right.appendChild(createSvgIcon(isExpanded ? 'chevron-down' : 'chevron-right', 13, 'orca-family-chev'));
        }
        row.appendChild(right);

        row.addEventListener('click', () => {
          if (fam.variants.length <= 1) {
            cfg.model = primaryVar?.id || '';
            setComposerConfig(session.id, { engine: cfg.engine, model: cfg.model, effort: cfg.effort, permissionMode: cfg.permissionMode });
            closeCustomPicker();
            renderAgentPane();
            return;
          }
          expandedFamily = (expandedFamily === fam.family || (expandedFamily === null && isGroupActive)) ? '' : fam.family;
          renderSheet();
        });
        listWrap.appendChild(row);

        if (isExpanded && fam.variants.length > 1) {
          const chips = document.createElement('div');
          chips.className = 'orca-variant-chips';
          for (const v of fam.variants) {
            const chip = document.createElement('button');
            chip.type = 'button';
            const chipSel = (cfg.model ? cfg.model === v.id : v.isDefault);
            chip.className = `orca-variant-chip${chipSel ? ' is-active' : ''}`;
            chip.textContent = v.variant;
            chip.title = v.id;
            chip.addEventListener('click', () => {
              cfg.model = v.id;
              setComposerConfig(session.id, { engine: cfg.engine, model: cfg.model, effort: cfg.effort, permissionMode: cfg.permissionMode });
              closeCustomPicker();
              renderAgentPane();
            });
            chips.appendChild(chip);
          }
          listWrap.appendChild(chips);
        }
      }
    } else {
      const visibleModels = needle
        ? catalog.filter(m => !m.id || m.id.toLowerCase().includes(needle) || String(m.zh || '').toLowerCase().includes(needle) || String(m.en || '').toLowerCase().includes(needle))
        : catalog;
      for (const m of visibleModels) {
        const opt = document.createElement('button');
        opt.type = 'button';
        const isSel = cfg.model === m.id;
        opt.className = `orca-picker-opt${isSel ? ' is-selected' : ''}`;
        const copy = document.createElement('span');
        copy.className = 'orca-picker-opt-copy';
        const title = document.createElement('span');
        title.className = 'orca-picker-opt-title';
        title.textContent = state.lang === 'zh' ? m.zh : m.en;
        const sub = document.createElement('span');
        sub.className = 'orca-picker-opt-sub mono';
        sub.textContent = state.lang === 'zh' ? m.descZh : m.descEn;
        copy.append(title, sub);
        opt.appendChild(copy);
        if (isSel) opt.appendChild(createSvgIcon('check', 14, 'orca-picker-check'));
        opt.addEventListener('click', () => {
          cfg.model = m.id;
          setComposerConfig(session.id, { engine: cfg.engine, model: cfg.model, effort: cfg.effort, permissionMode: cfg.permissionMode });
          closeCustomPicker();
          renderAgentPane();
        });
        listWrap.appendChild(opt);
      }
    }

    if (catalog.length <= 1) {
      const hint = document.createElement('div');
      hint.className = 'orca-sheet-empty-hint';
      hint.textContent = state.lang === 'zh'
        ? '未检测到该 CLI 的模型列表，可点击右上角“刷新”或手动输入模型 ID。'
        : 'No models discovered from local CLI. Click Refresh or enter a model ID below.';
      listWrap.appendChild(hint);
    }
    panel.appendChild(listWrap);

    if (caps.supportsEffort && Array.isArray(caps.effortLevels) && caps.effortLevels.length > 0) {
      const effLbl = document.createElement('div');
      effLbl.className = 'orca-sheet-section-lbl';
      effLbl.textContent = cfg.engine === 'codex'
        ? (state.lang === 'zh' ? '推理强度 (Reasoning Effort)' : 'Reasoning Effort')
        : (state.lang === 'zh' ? '思考深度 (Thinking Effort)' : 'Thinking Effort');
      panel.appendChild(effLbl);

      const effSeg = document.createElement('div');
      effSeg.className = 'orca-segmented';
      for (const lv of ['', ...caps.effortLevels]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `orca-seg-btn${(cfg.effort || '') === lv ? ' is-active' : ''}`;
        b.textContent = lv ? `${lv[0].toUpperCase()}${lv.slice(1)}` : (state.lang === 'zh' ? '默认' : 'Auto');
        b.addEventListener('click', () => {
          cfg.effort = lv;
          setComposerConfig(session.id, { effort: lv });
          renderAgentPane();
          renderSheet();
        });
        effSeg.appendChild(b);
      }
      panel.appendChild(effSeg);
    }

    const customRow = document.createElement('div');
    customRow.className = 'orca-sheet-custom-row';
    const customIn = document.createElement('input');
    customIn.type = 'text';
    customIn.className = 'orca-input-sm mono';
    customIn.placeholder = state.lang === 'zh' ? '自定义模型 ID (可选)...' : 'Custom model ID...';
    customIn.value = cfg.model || '';
    const customApply = document.createElement('button');
    customApply.type = 'button';
    customApply.className = 'orca-btn orca-btn-secondary orca-btn-xs';
    customApply.textContent = state.lang === 'zh' ? '应用' : 'Apply';
    customApply.addEventListener('click', () => {
      cfg.model = customIn.value.trim();
      setComposerConfig(session.id, { engine: cfg.engine, model: cfg.model, effort: cfg.effort, permissionMode: cfg.permissionMode });
      closeCustomPicker();
      renderAgentPane();
    });
    customRow.append(customIn, customApply);
    panel.appendChild(customRow);

    const permLbl = document.createElement('div');
    permLbl.className = 'orca-sheet-section-lbl';
    permLbl.textContent = state.lang === 'zh' ? '执行权限' : 'Permission Mode';
    panel.appendChild(permLbl);

    const permSeg = document.createElement('div');
    permSeg.className = 'orca-segmented';
    for (const pm of ['default', 'acceptEdits', 'plan']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `orca-seg-btn${cfg.permissionMode === pm ? ' is-active' : ''}`;
      b.textContent = pm;
      b.addEventListener('click', () => {
        cfg.permissionMode = pm;
        setComposerConfig(session.id, { permissionMode: pm });
        renderAgentPane();
        renderSheet();
      });
      permSeg.appendChild(b);
    }
    panel.appendChild(permSeg);

    const skillCount = Array.isArray(cliTools?.skills) ? cliTools.skills.length : 0;
    const cmdCount = Array.isArray(cliTools?.commands) ? cliTools.commands.length : 0;
    const mcpList = Array.isArray(cliTools?.mcpServers) ? cliTools.mcpServers : [];
    const totalToolsCount = skillCount + cmdCount + mcpList.length;
    const toolsFooter = document.createElement('button');
    toolsFooter.type = 'button';
    toolsFooter.className = 'orca-tools-footer-btn';
    const tfLeft = document.createElement('span');
    tfLeft.className = 'orca-tools-footer-left';
    tfLeft.appendChild(createSvgIcon('code', 14));
    const tfText = document.createElement('span');
    const summaryParts = [];
    if (skillCount > 0) summaryParts.push(state.lang === 'zh' ? `${skillCount} 技能` : `${skillCount} skills`);
    if (cmdCount > 0) summaryParts.push(state.lang === 'zh' ? `${cmdCount} 命令` : `${cmdCount} commands`);
    if (mcpList.length > 0) summaryParts.push(`MCP: ${mcpList.slice(0, 3).join(', ')}`);
    const detailStr = summaryParts.length > 0 ? summaryParts.join(' · ') : (state.lang === 'zh' ? '打开 / 快捷指令与技能' : 'Open / tools & skills');
    tfText.textContent = `${ENGINE_META[cfg.engine]?.name || cfg.engine} 工具与技能 (${totalToolsCount}) · ${detailStr}`;
    tfLeft.appendChild(tfText);
    toolsFooter.append(tfLeft, createSvgIcon('chevron-right', 14, 'orca-family-chev'));
    toolsFooter.addEventListener('click', () => {
      closeCustomPicker();
      triggerMentionInsert('/');
    });
    panel.appendChild(toolsFooter);
  };

  renderSheet();
  els.pickerRoot.append(backdrop, panel);
  els.pickerRoot.hidden = false;
}

function getAttachments(sessionId) {
  if (!sessionId) return [];
  let list = state.attachmentsBySession.get(sessionId);
  if (!list) {
    list = [];
    state.attachmentsBySession.set(sessionId, list);
  }
  return list;
}

function addAttachment(sessionId, item) {
  if (!sessionId) return;
  const list = getAttachments(sessionId);
  if (item.dedupeKey && list.some(x => x.dedupeKey === item.dedupeKey)) return;
  list.push({ id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, ...item });
  renderComposerAttachments(sessionId);
}

function removeAttachment(sessionId, attId) {
  const list = getAttachments(sessionId).filter(x => x.id !== attId);
  state.attachmentsBySession.set(sessionId, list);
  renderComposerAttachments(sessionId);
}

function renderComposerAttachments(sessionId) {
  if (!els.composerAttachments) return;
  const list = getAttachments(sessionId);
  els.composerAttachments.replaceChildren();
  if (list.length === 0) {
    els.composerAttachments.hidden = true;
    return;
  }
  els.composerAttachments.hidden = false;
  for (const att of list) {
    if (att.kind === 'image' && att.dataUrl) {
      const thumb = document.createElement('div');
      thumb.className = 'orca-att-thumb';
      const img = document.createElement('img');
      img.src = att.dataUrl;
      img.alt = att.name || 'image';
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'orca-att-remove';
      rm.textContent = '×';
      rm.addEventListener('click', () => removeAttachment(sessionId, att.id));
      thumb.append(img, rm);
      els.composerAttachments.appendChild(thumb);
    } else if (att.kind === 'plugin') {
      const chip = document.createElement('div');
      chip.className = 'orca-att-chip is-plugin';
      chip.title = att.pluginMeta?.description || att.label || att.pluginId || 'plugin';
      const icon = createSvgIcon('terminal', 13);
      const lbl = document.createElement('span');
      lbl.className = 'orca-att-chip-label';
      lbl.textContent = att.label || `@${att.pluginId}`;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'orca-att-remove';
      rm.textContent = '×';
      rm.addEventListener('click', ev => {
        ev.stopPropagation();
        removeAttachment(sessionId, att.id);
      });
      chip.addEventListener('click', () => openPluginDetailPicker(sessionId, att, chip));
      chip.append(icon, lbl, rm);
      els.composerAttachments.appendChild(chip);
    } else {
      const chip = document.createElement('div');
      chip.className = 'orca-att-chip mono';
      const icon = createSvgIcon(att.kind === 'context' ? 'sparkles' : 'file-text', 13);
      const lbl = document.createElement('span');
      lbl.className = 'orca-att-chip-label';
      lbl.textContent = att.label || att.path || att.name || 'file';
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'orca-att-remove';
      rm.textContent = '×';
      rm.addEventListener('click', () => removeAttachment(sessionId, att.id));
      chip.append(icon, lbl, rm);
      els.composerAttachments.appendChild(chip);
    }
  }
}

function openPluginDetailPicker(sessionId, att, anchorEl) {
  const zh = state.lang === 'zh';
  const meta = att.pluginMeta || {};
  const pid = att.pluginId || '';
  const desc = (typeof meta.description === 'object'
    ? (zh ? meta.description.zh || meta.description.en : meta.description.en || meta.description.zh)
    : meta.description) || '';
  const uiHref = meta.ui?.entry || (pid === 'coding-agents' ? '/plugin-ui/coding-agents/' : '');
  const options = [
    {
      value: 'info',
      label: att.label || `@${pid}`,
      sub: [pid, meta.version ? `v${meta.version}` : '', desc].filter(Boolean).join(' · '),
    },
    ...(uiHref ? [{
      value: 'open-ui',
      label: zh ? '打开插件界面' : 'Open Plugin UI',
      sub: uiHref,
    }] : []),
    {
      value: 'remove',
      label: zh ? '移除插件引用' : 'Remove Plugin Reference',
      sub: att.label || `@${pid}`,
    },
  ];
  openCustomPicker({
    title: zh ? `插件详情 · ${att.label || pid}` : `Plugin Details · ${att.label || pid}`,
    value: 'info',
    anchorEl,
    options,
    onSelect: val => {
      if (val === 'open-ui' && uiHref && typeof window !== 'undefined') {
        try { window.open(uiHref, '_blank', 'noopener'); } catch {}
      } else if (val === 'remove') {
        removeAttachment(sessionId, att.id);
      }
    },
  });
}

async function compressImageFile(file) {
  const rawDataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read image'));
    reader.readAsDataURL(file);
  });
  if (file.size <= 160 * 1024 || typeof Image !== 'function') {
    const comma = rawDataUrl.indexOf(',');
    return {
      dataUrl: rawDataUrl,
      base64: comma >= 0 ? rawDataUrl.slice(comma + 1) : rawDataUrl,
      mime: file.type || 'image/png',
    };
  }
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxDim = 1280;
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (w > maxDim || h > maxDim) {
          const scale = maxDim / Math.max(w, h);
          w = Math.max(1, Math.round(w * scale));
          h = Math.max(1, Math.round(h * scale));
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const outUrl = canvas.toDataURL('image/jpeg', 0.82);
        const comma = outUrl.indexOf(',');
        resolve({ dataUrl: outUrl, base64: outUrl.slice(comma + 1), mime: 'image/jpeg' });
      } catch {
        const comma = rawDataUrl.indexOf(',');
        resolve({ dataUrl: rawDataUrl, base64: rawDataUrl.slice(comma + 1), mime: file.type || 'image/png' });
      }
    };
    img.onerror = () => {
      const comma = rawDataUrl.indexOf(',');
      resolve({ dataUrl: rawDataUrl, base64: rawDataUrl.slice(comma + 1), mime: file.type || 'image/png' });
    };
    img.src = rawDataUrl;
  });
}

async function handleComposerFilesSelected(fileList) {
  const session = getSelectedSession();
  if (!session || !fileList || fileList.length === 0) return;
  for (const file of [...fileList].slice(0, 6)) {
    if (file.type && file.type.startsWith('image/')) {
      try {
        const compressed = await compressImageFile(file);
        addAttachment(session.id, {
          kind: 'image',
          name: file.name || `photo-${Date.now()}.jpg`,
          mime: compressed.mime,
          dataUrl: compressed.dataUrl,
          base64: compressed.base64,
          size: compressed.base64.length,
        });
      } catch (err) {
        showToast(err.message, { error: true });
      }
    } else {
      if (file.size > 64 * 1024) {
        showToast(state.lang === 'zh' ? `${file.name} 超过 64 KB，已跳过` : `${file.name} exceeds 64 KB limit`, { error: true });
        continue;
      }
      const content = await file.text();
      addAttachment(session.id, {
        kind: 'textfile',
        name: file.name || 'file.txt',
        label: file.name || 'file.txt',
        content,
      });
    }
  }
}

function openComposerAddSheet(anchorEl) {
  const session = getSelectedSession();
  if (!session) return;
  const zh = state.lang === 'zh';
  const options = [
    { value: 'upload', label: zh ? '上传图片或本地文件' : 'Upload image or local file', sub: zh ? '支持截图、照片与源码文本附带发送' : 'Attach screenshots or text files' },
    { value: 'mention-file', label: zh ? '引用工作区文件或插件 (@)' : 'Reference workspace files or plugins (@)', sub: zh ? '键入 @ 选择项目文件或插件 capability' : 'Type @ to pick files, context, or plugins' },
    { value: 'ctx-diff', label: zh ? '附带当前 Git Diff (@diff)' : 'Attach Git Diff (@diff)', sub: zh ? '将未提交变更摘要随本条指令发送' : 'Include uncommitted changes summary' },
    { value: 'ctx-terminal', label: zh ? '附带最近终端输出 (@terminal)' : 'Attach Terminal output (@terminal)', sub: zh ? '将最近命令执行日志作为上下文' : 'Include recent terminal output' },
    { value: 'ctx-git', label: zh ? '附带最近提交历史 (@git)' : 'Attach Git log (@git)', sub: zh ? '将最近 5 次提交附带给代理' : 'Include last 5 commit subjects' },
  ];
  openCustomPicker({
    title: zh ? '添加文件与上下文工具' : 'Add Files & Context Tools',
    value: '',
    anchorEl,
    options,
    onSelect: val => {
      if (val === 'upload') {
        els.composerFileInput?.click();
      } else if (val === 'mention-file') {
        triggerMentionInsert('@');
      } else if (val === 'ctx-diff') {
        addAttachment(session.id, { kind: 'context', ctxId: 'diff', dedupeKey: 'ctx:diff', label: '@diff' });
      } else if (val === 'ctx-terminal') {
        addAttachment(session.id, { kind: 'context', ctxId: 'terminal', dedupeKey: 'ctx:terminal', label: '@terminal' });
      } else if (val === 'ctx-git') {
        addAttachment(session.id, { kind: 'context', ctxId: 'git', dedupeKey: 'ctx:git', label: '@git' });
      }
    },
  });
}

function triggerMentionInsert(char) {
  if (!els.composerInput) return;
  const ta = els.composerInput;
  const pos = ta.selectionStart ?? ta.value.length;
  const before = ta.value.slice(0, pos);
  const after = ta.value.slice(pos);
  const needSpace = (char === '@' || char === '/') && before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const inserted = `${needSpace}${char}`;
  ta.value = `${before}${inserted}${after}`;
  const nextPos = before.length + inserted.length;
  ta.focus();
  try { ta.setSelectionRange(nextPos, nextPos); } catch {}
  const session = getSelectedSession();
  if (session) state.drafts.set(session.id, ta.value);
  updateComposerSuggest();
}

function hideComposerSuggest() {
  state.suggestState = { open: false, mode: null, query: '', startIdx: -1, items: [], activeIdx: 0 };
  if (els.composerSuggest) {
    els.composerSuggest.hidden = true;
    els.composerSuggest.replaceChildren();
  }
}

function renderComposerSuggest() {
  if (!els.composerSuggest) return;
  const { open, items, activeIdx } = state.suggestState;
  if (!open || items.length === 0) {
    els.composerSuggest.hidden = true;
    els.composerSuggest.replaceChildren();
    return;
  }
  els.composerSuggest.replaceChildren();
  items.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `orca-suggest-item${idx === activeIdx ? ' is-active' : ''}`;
    const main = document.createElement('span');
    main.className = 'orca-suggest-main';
    main.appendChild(createSvgIcon(item.icon || 'file-text', 14, 'orca-suggest-icon'));
    const title = document.createElement('span');
    title.className = `orca-suggest-title${item.mode === 'slash' ? '' : ' mono'}`;
    title.textContent = item.title;
    main.appendChild(title);
    const sub = document.createElement('span');
    sub.className = 'orca-suggest-sub';
    sub.textContent = item.sub || '';
    main.appendChild(sub);
    btn.appendChild(main);
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', () => applySuggestItem(item));
    els.composerSuggest.appendChild(btn);
  });
  els.composerSuggest.hidden = false;
}

function applySuggestItem(item) {
  const session = getSelectedSession();
  if (!session || !els.composerInput) return;
  const ta = els.composerInput;
  const { startIdx, mode } = state.suggestState;
  const pos = ta.selectionStart ?? ta.value.length;
  if (mode === 'slash') {
    const zh = state.lang === 'zh';
    const insertion = item.insertText || `${zh ? item.promptZh : item.promptEn} `;
    const before = startIdx >= 0 ? ta.value.slice(0, startIdx) : '';
    const after = ta.value.slice(pos).replace(/^\s*/, '');
    ta.value = `${before}${insertion}${after}`;
    const nextCursor = before.length + insertion.length;
    hideComposerSuggest();
    state.drafts.set(session.id, ta.value);
    syncComposerActionButtons(session);
    syncComposerHeight();
    ta.focus();
    try { ta.setSelectionRange(nextCursor, nextCursor); } catch {}
    return;
  }
  if (item.ctxId) {
    addAttachment(session.id, { kind: 'context', ctxId: item.ctxId, dedupeKey: `ctx:${item.ctxId}`, label: item.title });
  } else if (item.pluginId) {
    addAttachment(session.id, {
      kind: 'plugin',
      pluginId: item.pluginId,
      dedupeKey: `plugin:${item.pluginId}`,
      label: item.title,
      pluginMeta: item.pluginMeta || null,
    });
  } else if (item.filePath) {
    addAttachment(session.id, { kind: 'workspace-file', path: item.filePath, dedupeKey: `file:${item.filePath}`, label: `@${item.filePath}` });
  }
  const replacement = item.pluginId ? '' : (item.ctxId ? `${item.title} ` : `@${item.filePath} `);
  const before = startIdx >= 0 ? ta.value.slice(0, startIdx) : ta.value;
  const after = ta.value.slice(pos).replace(/^ /, item.pluginId ? '' : '$&');
  ta.value = `${before}${replacement}${after}`.replace(/^\s+/, '');
  const nextCursor = before.length + replacement.length;
  state.drafts.set(session.id, ta.value);
  hideComposerSuggest();
  syncComposerActionButtons(session);
  syncComposerHeight();
  ta.focus();
  try { ta.setSelectionRange(nextCursor, nextCursor); } catch {}
}

function updateComposerSuggest() {
  const session = getSelectedSession();
  if (!session || !els.composerInput) {
    hideComposerSuggest();
    return;
  }
  const ta = els.composerInput;
  const pos = ta.selectionStart ?? ta.value.length;
  const before = ta.value.slice(0, pos);
  const cfg = getComposerConfig(session);
  const zh = state.lang === 'zh';

  const slashMatch = /(^|\s)\/([a-zA-Z0-9_:-]*)$/.exec(before);
  if (slashMatch) {
    const q = slashMatch[2].toLowerCase();
    const startIdx = before.length - slashMatch[2].length - 1;
    const toolsData = getToolsForEngine(cfg.engine, session, state.selectedMachineId);
    if (state.selectedMachineId && !state.toolsByKey.has(`${state.selectedMachineId}:${session.id}:${cfg.engine}`)) {
      void loadEngineTools(state.selectedMachineId, cfg.engine, session).then(() => {
        if (state.suggestState.open && state.suggestState.mode === 'slash') updateComposerSuggest();
      });
    }

    const seen = new Set();
    const rawItems = [];
    for (const sk of (toolsData?.skills || [])) {
      const name = String(sk?.name || sk?.id || '').trim();
      if (!name || seen.has(`skill:${name}`)) continue;
      seen.add(`skill:${name}`);
      rawItems.push({
        mode: 'slash',
        icon: 'code',
        title: name,
        sub: sk.description || (zh ? `${ENGINE_META[cfg.engine]?.short || ''} 技能` : 'Skill'),
        insertText: `/${name} `,
        searchKey: `${name} ${sk.description || ''}`.toLowerCase(),
      });
    }
    for (const cmd of (toolsData?.commands || [])) {
      const cname = String(cmd?.name || '').trim();
      if (!cname || seen.has(cname)) continue;
      seen.add(cname);
      rawItems.push({
        mode: 'slash',
        icon: 'sparkles',
        title: cname,
        sub: cmd.description || (zh ? 'CLI 斜杠指令' : 'CLI slash command'),
        insertText: `${cname} `,
        searchKey: `${cname} ${cmd.description || ''}`.toLowerCase(),
      });
    }
    for (const mcpName of (toolsData?.mcpServers || [])) {
      const mname = String(mcpName || '').trim();
      if (!mname || seen.has(`mcp:${mname}`)) continue;
      seen.add(`mcp:${mname}`);
      rawItems.push({
        mode: 'slash',
        icon: 'wrench',
        title: `mcp:${mname}`,
        sub: zh ? '已配置 MCP 服务工具' : 'Configured MCP server',
        insertText: zh ? `使用 ${mname} MCP 工具 ` : `Use ${mname} MCP server `,
        searchKey: `mcp ${mname}`.toLowerCase(),
      });
    }
    for (const c of SLASH_COMMANDS) {
      if (seen.has(c.cmd)) continue;
      seen.add(c.cmd);
      rawItems.push({
        mode: 'slash',
        icon: 'sparkles',
        title: c.cmd,
        sub: zh ? c.zh : c.en,
        promptZh: c.promptZh,
        promptEn: c.promptEn,
        searchKey: `${c.cmd} ${c.zh} ${c.en}`.toLowerCase(),
      });
    }

    const items = rawItems
      .filter(it => !q || it.searchKey.includes(q))
      .slice(0, 14);
    state.suggestState = { open: items.length > 0, mode: 'slash', query: q, startIdx, items, activeIdx: 0 };
    renderComposerSuggest();
    return;
  }

  const atMatch = /(^|\s)[@\uFF20]([^\s@\uFF20]*)$/.exec(before);
  if (atMatch) {
    const q = atMatch[2].toLowerCase();
    const startIdx = before.length - atMatch[2].length - 1;
    const files = state.filesBySession.get(session.id);
    if (!files && state.selectedMachineId) {
      void loadWorkspaceFiles(state.selectedMachineId, session.id).then(() => {
        if (state.suggestState.open && state.suggestState.mode === 'at') updateComposerSuggest();
      });
    }
    const zh = state.lang === 'zh';
    const ctxTools = [
      { icon: 'sparkles', title: '@diff', sub: zh ? '当前 Git 变更' : 'Git diff', ctxId: 'diff' },
      { icon: 'terminal', title: '@terminal', sub: zh ? '最近终端日志' : 'Terminal output', ctxId: 'terminal' },
      { icon: 'git-branch', title: '@git', sub: zh ? '最近提交记录' : 'Recent commits', ctxId: 'git' },
    ].filter(x => !q || x.title.toLowerCase().includes(q));

    const machine = state.machines.find(m => m.machineId === (session.machineId || state.selectedMachineId));
    const pluginMatches = (Array.isArray(machine?.plugins) ? machine.plugins : [])
      .filter(p => p && p.id && p.id !== 'coding-agents' && p.enabled !== false)
      .map(p => {
        const pname = (p.name && typeof p.name === 'object') ? (zh ? (p.name.zh || p.name.en) : (p.name.en || p.name.zh)) : (p.name || p.id);
        const desc = p.description && typeof p.description === 'object'
          ? (zh ? (p.description.zh || p.description.en || p.id) : (p.description.en || p.description.zh || p.id))
          : (p.description || p.id);
        return { p, pname, desc };
      })
      .filter(({ p, pname }) => !q || pname.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
      .map(({ p, pname, desc }) => ({
        icon: 'terminal',
        title: `@${pname}`,
        sub: desc,
        pluginId: p.id,
        pluginMeta: p,
      }));

    const fileMatches = (files || [])
      .filter(f => f.type === 'file' && (!q || f.path.toLowerCase().includes(q)))
      .slice(0, 12)
      .map(f => ({
        icon: 'file-text',
        title: `@${f.path}`,
        sub: zh ? '文件' : 'File',
        filePath: f.path,
      }));
    const items = [...pluginMatches, ...ctxTools, ...fileMatches].slice(0, 16);
    state.suggestState = { open: items.length > 0, mode: 'at', query: q, startIdx, items, activeIdx: 0 };
    renderComposerSuggest();
    return;
  }

  hideComposerSuggest();
}

// --- Rendering: Top Bar, Worktree Tabs & Mobile Header ---
function renderTopBar() {
  document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
  if (document.documentElement.dataset.theme !== state.theme) {
    applyThemeAtomic(state.theme);
  }
  const themeIconName = state.theme === 'dark' ? 'sun' : 'moon';
  els.btnTheme.replaceChildren(createSvgIcon(themeIconName, 14));
  els.btnMobileTheme.replaceChildren(createSvgIcon(themeIconName, 15));
  if (els.btnCmdPalette) {
    const kbdSpan = els.btnCmdPalette.querySelector('span');
    if (kbdSpan) kbdSpan.textContent = `${MOD_KEY_LABEL}K`;
  }
  els.btnLang.textContent = state.lang === 'zh' ? 'EN' : '中文';
  els.btnMobileLang.textContent = state.lang === 'zh' ? 'EN' : '中文';

  const sseCls = `orca-sse-dot ${state.sseState === 'live' ? 'is-live' : 'is-connecting'}`;
  const sseTitle = state.sseState === 'live' ? t('sseLive') : t('sseConnecting');
  els.sseIndicator.className = sseCls;
  els.sseIndicator.title = sseTitle;
  els.mobileSseDot.className = sseCls;

  const eligible = state.machines.filter(hasCodingAgentsPlugin);
  const machinesToShow = eligible.length > 0 ? eligible : state.machines;
  if (machinesToShow.length === 0) {
    if (els.machineSelectLabel) els.machineSelectLabel.textContent = t('noMachines');
    els.machineSelect.disabled = true;
  } else {
    els.machineSelect.disabled = false;
    const current = machinesToShow.find(m => m.machineId === state.selectedMachineId) || machinesToShow[0];
    if (els.machineSelectLabel) els.machineSelectLabel.textContent = current.label || current.machineId;
  }

  for (const btn of els.layoutSwitcher.querySelectorAll('.orca-seg-btn')) {
    btn.classList.toggle('is-active', btn.dataset.layout === state.layout);
  }

  // Open Worktree Tabs
  const allSessions = getSessions();
  state.openTabIds = state.openTabIds.filter(id => allSessions.some(s => s.id === id));
  if (state.selectedSessionId && !state.openTabIds.includes(state.selectedSessionId)) {
    state.openTabIds.push(state.selectedSessionId);
  }
  els.worktreeTabs.replaceChildren();
  for (const tabId of state.openTabIds) {
    const s = allSessions.find(item => item.id === tabId);
    if (!s) continue;
    const active = tabId === state.selectedSessionId;
    const tab = document.createElement('div');
    tab.className = `orca-tab${active ? ' is-active' : ''}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(active));

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'orca-tab-main';
    mainBtn.addEventListener('click', () => selectSession(s.id));

    const dot = document.createElement('span');
    dot.className = makeStatusDotClass(s.status);
    const label = document.createElement('span');
    label.className = 'orca-tab-label';
    label.textContent = s.worktreeBranch || s.branch || s.title || basename(s.cwd) || t('untitled');
    mainBtn.append(dot, label);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'orca-tab-close';
    closeBtn.setAttribute('aria-label', 'Close tab');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', e => {
      e.stopPropagation();
      closeTab(s.id);
    });

    tab.append(mainBtn, closeBtn);
    els.worktreeTabs.appendChild(tab);
  }

  const activeSession = getSelectedSession();
  els.mobileHeaderTitle.textContent = activeSession
    ? (activeSession.worktreeBranch || activeSession.title || basename(activeSession.cwd))
    : t('appTitle');
  if (els.mobileHeaderStatus) {
    if (activeSession) {
      els.mobileHeaderStatus.hidden = false;
      els.mobileHeaderStatus.dataset.status = activeSession.status || 'idle';
      els.mobileHeaderStatus.textContent = t(`statuses.${activeSession.status || 'idle'}`) || activeSession.status || '';
    } else {
      els.mobileHeaderStatus.hidden = true;
    }
  }
}

function closeTab(sessionId) {
  state.openTabIds = state.openTabIds.filter(id => id !== sessionId);
  if (state.selectedSessionId === sessionId) {
    const nextId = state.openTabIds[state.openTabIds.length - 1] || null;
    if (nextId) void selectSession(nextId);
    else {
      state.selectedSessionId = null;
      renderAll();
    }
  } else {
    renderTopBar();
  }
}

// --- Rendering: Left Sidebar Repo -> Worktree Tree ---
function renderSidebar() {
  els.filterAll.textContent = t('filterAll');
  els.filterWorking.textContent = t('filterWorking');
  els.filterAttention.textContent = t('filterAttention');
  els.sessionSearch.placeholder = t('searchPlaceholder');
  els.lblBtnNewSession.textContent = t('newWorktree');
  els.lblBtnImportHistory.textContent = t('importHistory');

  for (const pill of els.statusFilters.querySelectorAll('.orca-filter-pill')) {
    pill.classList.toggle('is-active', pill.dataset.filter === state.filterStatus);
  }

  const query = state.searchQuery.trim().toLowerCase();
  const filtered = getSessions()
    .filter(s => {
      if (state.filterStatus === 'working') return s.status === 'running' || s.status === 'starting';
      if (state.filterStatus === 'attention') {
        return s.status === 'needs_approval' || s.status === 'needs_input' || s.status === 'failed';
      }
      return true;
    })
    .filter(s => {
      if (!query) return true;
      const hay = [s.repoName, s.repoDir, s.title, s.cwd, s.worktreeBranch, s.branch, s.engine]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(query);
    })
    .sort((a, b) => {
      const ta = Date.parse(b.updatedAt || b.createdAt || 0) || Number(b.updatedAt || 0) || 0;
      const tb = Date.parse(a.updatedAt || a.createdAt || 0) || Number(a.updatedAt || 0) || 0;
      return ta - tb;
    });

  // Group by repoDir
  const groups = new Map();
  for (const s of filtered) {
    const key = s.repoDir || s.worktree?.repoDir || s.cwd || 'workspace';
    let group = groups.get(key);
    if (!group) {
      group = {
        repoDir: key,
        repoName: s.repoName || basename(key) || 'Workspace',
        sessions: [],
      };
      groups.set(key, group);
    }
    group.sessions.push(s);
  }

  els.repoTree.replaceChildren();
  els.sidebarEmpty.textContent = t('sidebarEmpty');
  els.sidebarEmpty.hidden = groups.size > 0;

  for (const group of groups.values()) {
    const collapsed = state.collapsedRepos.has(group.repoDir);
    const repoBlock = document.createElement('div');
    repoBlock.className = 'orca-repo-group';

    const repoHead = document.createElement('div');
    repoHead.className = 'orca-repo-head';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'orca-repo-toggle';
    toggleBtn.addEventListener('click', () => {
      if (state.collapsedRepos.has(group.repoDir)) state.collapsedRepos.delete(group.repoDir);
      else state.collapsedRepos.add(group.repoDir);
      renderSidebar();
    });

    const chevron = document.createElement('span');
    chevron.className = `orca-chevron${collapsed ? ' is-collapsed' : ''}`;
    chevron.appendChild(createSvgIcon('chevron-down', 12));

    const repoTitle = document.createElement('span');
    repoTitle.className = 'orca-repo-name';
    repoTitle.textContent = group.repoName;
    repoTitle.title = group.repoDir;

    const repoCount = document.createElement('span');
    repoCount.className = 'orca-repo-count';
    repoCount.textContent = String(group.sessions.length);

    toggleBtn.append(chevron, repoTitle, repoCount);

    const addWtBtn = document.createElement('button');
    addWtBtn.type = 'button';
    addWtBtn.className = 'orca-repo-add-btn';
    addWtBtn.title = t('newWorktree');
    addWtBtn.appendChild(createSvgIcon('plus', 13));
    addWtBtn.addEventListener('click', e => {
      e.stopPropagation();
      openNewSessionModal({ cwd: group.repoDir, worktree: true });
    });

    repoHead.append(toggleBtn, addWtBtn);
    repoBlock.appendChild(repoHead);

    if (!collapsed) {
      const itemsWrap = document.createElement('div');
      itemsWrap.className = 'orca-wt-list';

      for (const s of group.sessions) {
        const selected = s.id === state.selectedSessionId;
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `orca-wt-item${selected ? ' is-selected' : ''}`;
        item.setAttribute('role', 'treeitem');
        item.setAttribute('aria-selected', String(selected));
        item.addEventListener('click', () => selectSession(s.id));

        const topRow = document.createElement('div');
        topRow.className = 'orca-wt-top';

        const dot = document.createElement('span');
        dot.className = makeStatusDotClass(s.status);

        const branch = s.worktreeBranch || s.worktree?.branch || s.branch;
        const nameEl = document.createElement('span');
        nameEl.className = 'orca-wt-name';
        nameEl.textContent = branch || s.title || basename(s.cwd) || t('untitled');

        const timeEl = document.createElement('span');
        timeEl.className = 'orca-wt-time';
        timeEl.textContent = formatRelativeTime(s.updatedAt || s.createdAt);

        topRow.append(dot, nameEl, timeEl);

        const subRow = document.createElement('div');
        subRow.className = 'orca-wt-sub';

        const engId = String(s.engine || 'claude').toLowerCase();
        const engPill = document.createElement('span');
        engPill.className = 'orca-engine-tag';
        engPill.dataset.engine = engId;
        engPill.textContent = ENGINE_META[engId]?.short || engId;

        const titleSpan = document.createElement('span');
        titleSpan.className = 'orca-wt-subtitle';
        titleSpan.textContent = branch ? (s.title || '') : (t(`statuses.${s.status || 'idle'}`) || s.status || '');

        subRow.append(engPill, titleSpan);

        const diffStat = state.diffs.get(s.id)?.stats || s.diffSummary;
        if (diffStat && (diffStat.additions > 0 || diffStat.deletions > 0)) {
          const statPair = document.createElement('span');
          statPair.className = 'orca-stat-pair mono';
          if (diffStat.additions > 0) {
            const add = document.createElement('span');
            add.className = 'is-add';
            add.textContent = `+${diffStat.additions}`;
            statPair.appendChild(add);
          }
          if (diffStat.deletions > 0) {
            const del = document.createElement('span');
            del.className = 'is-del';
            del.textContent = `-${diffStat.deletions}`;
            statPair.appendChild(del);
          }
          subRow.appendChild(statPair);
        }

        item.append(topRow, subRow);
        itemsWrap.appendChild(item);
      }

      repoBlock.appendChild(itemsWrap);
    }

    els.repoTree.appendChild(repoBlock);
  }

  // Compact engine readiness footer
  const engines = getEngines().map(normalizeEngine);
  els.engineChips.replaceChildren();
  for (const eng of engines) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'orca-engine-mini';
    chip.title = `${eng.name}: ${eng.available ? t('detected') : t('notDetected')}${eng.version ? ` (${eng.version})` : ''}`;
    chip.addEventListener('click', () => openNewSessionModal({ engine: eng.id }));
    const dot = document.createElement('span');
    dot.className = `orca-dot${eng.available ? ' is-completed' : ''}`;
    const txt = document.createElement('span');
    txt.textContent = eng.short;
    chip.append(dot, txt);
    els.engineChips.appendChild(chip);
  }
}

// --- Rendering: Empty Center Hero ---
function renderEmptyCenter() {
  els.emptyHeroTitle.textContent = t('emptyHeroTitle');
  els.emptyHeroSub.textContent = t('emptyHeroSub');
  els.lblRecentRepos.textContent = t('recentRepos');

  const engines = getEngines().map(normalizeEngine);
  els.emptyEngineCards.replaceChildren();
  for (const eng of engines) {
    const card = document.createElement('div');
    card.className = 'orca-engine-card';

    const top = document.createElement('div');
    top.className = 'orca-engine-card-head';
    const nameEl = document.createElement('strong');
    nameEl.textContent = eng.name;
    const dot = document.createElement('span');
    dot.className = `orca-dot${eng.available ? ' is-completed' : ''}`;
    top.append(nameEl, dot);

    const sub = document.createElement('div');
    sub.className = 'orca-engine-card-sub';
    sub.textContent = `${eng.available ? t('detected') : t('notDetected')}${eng.version ? ` · ${eng.version}` : ''}`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `orca-btn ${eng.available ? 'orca-btn-primary' : 'orca-btn-secondary'} orca-btn-sm orca-btn-full`;
    btn.textContent = t('startWith', { name: eng.short });
    btn.addEventListener('click', () => openNewSessionModal({ engine: eng.id }));

    card.append(top, sub, btn);
    els.emptyEngineCards.appendChild(card);
  }

  const repos = (state.selectedMachineId && state.reposByMachine.get(state.selectedMachineId)) || [];
  els.emptyReposWrap.hidden = repos.length === 0;
  els.emptyRepoChips.replaceChildren();
  for (const r of repos.slice(0, 8)) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'orca-repo-chip';
    chip.addEventListener('click', () => openNewSessionModal({ cwd: r.path, worktree: true }));
    const nameEl = document.createElement('span');
    nameEl.textContent = r.name || basename(r.path);
    const brEl = document.createElement('span');
    brEl.className = 'orca-repo-chip-branch mono';
    brEl.textContent = r.branch || 'main';
    chip.append(nameEl, brEl);
    els.emptyRepoChips.appendChild(chip);
  }
}

// --- Rendering: Agent Timeline & Approvals ---
function createTimelineItemNode(ev, idx) {
  const kind = ev.type || ev.kind || 'system';
  if (HIDDEN_TIMELINE_TYPES.has(kind)) return null;
  const itemKey = ev.id || `${kind}-${idx}`;

  if (kind === 'user_message') {
    const wrap = document.createElement('div');
    wrap.className = 'orca-msg orca-msg-user';
    const body = document.createElement('div');
    body.className = 'orca-msg-body';
    renderSafeRichText(body, ev.text ?? ev.content ?? ev.prompt ?? '');
    wrap.appendChild(body);
    return wrap;
  }

  if (kind === 'assistant_message') {
    const wrap = document.createElement('div');
    wrap.className = 'orca-msg orca-msg-assistant';
    const head = document.createElement('div');
    head.className = 'orca-msg-head';
    const engId = String(ev.engine || '').toLowerCase();
    if (engId) {
      const badge = document.createElement('span');
      badge.className = 'orca-engine-tag';
      badge.dataset.engine = engId;
      badge.textContent = ENGINE_META[engId]?.name || engId;
      head.appendChild(badge);
    }
    if (ev.timestamp) {
      const tm = document.createElement('span');
      tm.textContent = formatRelativeTime(ev.timestamp);
      head.appendChild(tm);
    }
    if (ev.streaming) {
      const stream = document.createElement('span');
      stream.className = 'orca-streaming-tag';
      stream.textContent = t('streaming');
      head.appendChild(stream);
    }
    const body = document.createElement('div');
    body.className = 'orca-msg-body';
    renderSafeRichText(body, ev.text ?? ev.content ?? '');
    if (head.childNodes.length > 0) wrap.appendChild(head);
    wrap.appendChild(body);
    return wrap;
  }

  if (kind === 'thought') {
    const textVal = String(ev.text ?? ev.content ?? '').trim();
    if (!textVal) return null;
    const details = document.createElement('details');
    details.className = 'orca-accordion is-thought';
    details.open = state.expandedDetails.has(itemKey);
    details.addEventListener('toggle', () => {
      if (details.open) state.expandedDetails.add(itemKey);
      else state.expandedDetails.delete(itemKey);
    });
    const summary = document.createElement('summary');
    const chev = createSvgIcon('chevron-right', 12, 'orca-acc-chevron');
    const icon = createSvgIcon('sparkles', 13, 'orca-acc-icon');
    const lbl = document.createElement('span');
    lbl.className = 'orca-tool-name';
    lbl.textContent = t('thinking');
    const preview = document.createElement('span');
    preview.className = 'orca-acc-preview';
    preview.textContent = textVal.replace(/\s+/g, ' ').slice(0, 72);
    summary.append(chev, icon, lbl, preview);

    const body = document.createElement('div');
    body.className = 'orca-acc-body';
    const pre = document.createElement('pre');
    pre.className = 'orca-acc-pre mono';
    pre.textContent = textVal;
    body.appendChild(pre);
    details.append(summary, body);
    return details;
  }

  if (kind === 'tool_call') {
    const details = document.createElement('details');
    details.className = 'orca-accordion is-tool';
    details.open = state.expandedDetails.has(itemKey);
    details.addEventListener('toggle', () => {
      if (details.open) state.expandedDetails.add(itemKey);
      else state.expandedDetails.delete(itemKey);
    });
    const summary = document.createElement('summary');
    const toolLabel = compactToolTitle(ev.toolName || ev.name || 'tool');
    const lowerTool = `${toolLabel} ${ev.toolName || ''} ${ev.name || ''}`.toLowerCase();
    const iconName = /(edit|write|patch|replace)/.test(lowerTool)
      ? 'pencil'
      : (/(bash|exec|shell|terminal|command|run_command|\brun\b)/.test(lowerTool)
        ? 'terminal'
        : (/(read|view|cat|file|open)/.test(lowerTool)
          ? 'file-text'
          : (/(grep|glob|find|search|ripgrep|list_dir)/.test(lowerTool) ? 'search' : 'wrench')));

    const chev = createSvgIcon('chevron-right', 12, 'orca-acc-chevron');
    const icon = createSvgIcon(iconName, 13, 'orca-acc-icon');
    const nameEl = document.createElement('span');
    nameEl.className = 'orca-tool-name mono';
    nameEl.textContent = toolLabel;

    summary.append(chev, icon, nameEl);

    const descText = summarizeToolCall(ev);
    if (descText) {
      const desc = document.createElement('span');
      desc.className = 'orca-acc-preview mono';
      desc.textContent = descText;
      summary.appendChild(desc);
    } else {
      summary.classList.add('has-no-preview');
    }

    const statusVal = ev.status || 'completed';
    const st = document.createElement('span');
    st.className = 'orca-tool-status';
    st.dataset.status = statusVal;
    const stDot = document.createElement('span');
    stDot.className = 'orca-tool-status-dot';
    const stTxt = document.createElement('span');
    stTxt.textContent = statusVal === 'completed' ? 'done' : statusVal;
    st.append(stDot, stTxt);
    summary.appendChild(st);

    const body = document.createElement('div');
    body.className = 'orca-acc-body';
    if (ev.input !== undefined) {
      const lbl = document.createElement('div');
      lbl.className = 'orca-acc-label';
      lbl.textContent = t('toolInput');
      const pre = document.createElement('pre');
      pre.className = 'orca-acc-pre mono';
      pre.textContent = formatJsonOrText(ev.input);
      body.append(lbl, pre);
    }
    if (ev.output !== undefined) {
      const lbl = document.createElement('div');
      lbl.className = 'orca-acc-label';
      lbl.textContent = t('toolOutput');
      const pre = document.createElement('pre');
      pre.className = 'orca-acc-pre mono';
      pre.textContent = formatJsonOrText(ev.output);
      body.append(lbl, pre);
    }
    details.append(summary, body);
    return details;
  }

  if (kind === 'file_change') {
    const row = document.createElement('div');
    row.className = 'orca-file-changes';
    const label = document.createElement('span');
    label.className = 'orca-fc-label';
    label.textContent = t('fileChanges');
    row.appendChild(label);
    const files = Array.isArray(ev.files) ? ev.files : (ev.path ? [{ path: ev.path, action: ev.action }] : []);
    for (const f of files) {
      const filePath = typeof f === 'string' ? f : (f.path || f.file || '');
      if (!filePath) continue;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'orca-fc-chip mono';
      chip.textContent = basename(filePath);
      chip.title = filePath;
      chip.addEventListener('click', () => {
        state.selectedDiffFile = filePath;
        focusInspectorPanel('diff');
      });
      row.appendChild(chip);
    }
    return row;
  }

  if (kind === 'error' || kind === 'system' || kind === 'approval' || kind === 'approval_requested') {
    const msg = ev.text ?? ev.message ?? ev.title ?? '';
    if (!msg) return null;
    const banner = document.createElement('div');
    banner.className = `orca-banner${kind === 'error' ? ' is-error' : (kind.startsWith('approval') ? ' is-approval' : '')}`;
    banner.textContent = String(msg);
    return banner;
  }

  return null;
}

function parseApprovalDisplay(appr) {
  let obj = null;
  if (appr?.input && typeof appr.input === 'object') {
    obj = appr.input;
  } else if (typeof appr?.input === 'string') {
    try {
      const parsed = JSON.parse(appr.input);
      if (parsed && typeof parsed === 'object') obj = parsed;
    } catch {}
  }
  const detailStr = typeof appr?.detail === 'string' ? appr.detail.trim() : '';
  if (!obj && detailStr.startsWith('{') && detailStr.endsWith('}')) {
    try {
      const parsed = JSON.parse(detailStr);
      if (parsed && typeof parsed === 'object') obj = parsed;
    } catch {}
  }

  const command = String(
    appr?.command
    || obj?.CommandLine || obj?.commandLine || obj?.command || obj?.cmd || obj?.script
    || '',
  ).trim();
  const cwd = String(
    appr?.cwd || obj?.Cwd || obj?.cwd || obj?.workdir || obj?.working_directory || '',
  ).trim();
  const filePath = String(
    appr?.filePath
    || obj?.TargetFile || obj?.targetFile || obj?.file_path || obj?.filePath || obj?.path || obj?.AbsolutePath
    || '',
  ).trim();
  const rawTitle = String(appr?.title || appr?.toolName || '').trim();
  const zh = state.lang === 'zh';

  if (command) {
    return {
      badge: zh ? '命令执行' : 'Command',
      tone: 'command',
      headerTitle: rawTitle && rawTitle !== command && rawTitle.length <= 44 ? rawTitle : t('approvalRequired'),
      codeText: command,
      cwd,
      filePath: '',
      bodyText: '',
    };
  }
  if (filePath) {
    const isEdit = /edit|write|replace|patch|create|modify|delete/i.test(`${rawTitle} ${appr?.toolName || ''}`);
    const contentSnippet = String(obj?.ReplacementContent || obj?.CodeContent || obj?.new_string || obj?.content || '').trim();
    return {
      badge: isEdit ? (zh ? '文件修改' : 'File Edit') : (zh ? '文件访问' : 'File Access'),
      tone: isEdit ? 'edit' : 'file',
      headerTitle: t('approvalRequired'),
      codeText: '',
      cwd,
      filePath,
      bodyText: contentSnippet ? contentSnippet.slice(0, 260) : '',
    };
  }

  const summaryLines = [];
  if (obj) {
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null || v === '' || typeof v === 'object') continue;
      if (/^(wait|blocking|safe|id|callId)/i.test(k)) continue;
      summaryLines.push(`${k}: ${String(v)}`);
      if (summaryLines.length >= 4) break;
    }
  }
  const cleanDetail = detailStr && !(detailStr.startsWith('{') && detailStr.endsWith('}')) ? detailStr : '';
  return {
    badge: String(appr?.toolName || (zh ? '工具操作' : 'Tool')),
    tone: 'tool',
    headerTitle: rawTitle && rawTitle.length <= 52 ? rawTitle : t('approvalRequired'),
    codeText: '',
    cwd,
    filePath: '',
    bodyText: cleanDetail || summaryLines.join('\n'),
  };
}

function renderPendingBar(detail) {
  const approvals = detail?.pendingApprovals || [];
  const questions = detail?.pendingQuestions || [];
  els.pendingBar.replaceChildren();
  if (approvals.length === 0 && questions.length === 0) {
    els.pendingBar.hidden = true;
    return;
  }
  els.pendingBar.hidden = false;
  if (els.btnScrollBottom) els.btnScrollBottom.hidden = true;

  for (const appr of approvals) {
    const card = document.createElement('div');
    card.className = 'orca-pending-card';
    const info = parseApprovalDisplay(appr);

    const head = document.createElement('div');
    head.className = 'orca-pending-head';
    const badge = document.createElement('span');
    badge.className = `orca-pending-badge is-${info.tone}`;
    badge.textContent = info.badge;
    const title = document.createElement('span');
    title.className = 'orca-pending-title';
    title.textContent = info.headerTitle;
    head.append(badge, title);
    card.appendChild(head);

    if (info.filePath) {
      const pathRow = document.createElement('div');
      pathRow.className = 'orca-pending-path mono';
      pathRow.textContent = compactToolTitle(info.filePath);
      pathRow.title = info.filePath;
      card.appendChild(pathRow);
    }

    if (info.codeText) {
      const pre = document.createElement('pre');
      pre.className = 'orca-pending-cmd mono';
      pre.textContent = `$ ${info.codeText}`;
      card.appendChild(pre);
    } else if (info.bodyText) {
      const pre = document.createElement('pre');
      pre.className = 'orca-pending-detail mono';
      pre.textContent = info.bodyText;
      card.appendChild(pre);
    }

    if (info.cwd) {
      const cwdEl = document.createElement('div');
      cwdEl.className = 'orca-pending-cwd mono';
      cwdEl.textContent = compactToolTitle(info.cwd);
      cwdEl.title = info.cwd;
      card.appendChild(cwdEl);
    }

    const actions = document.createElement('div');
    actions.className = 'orca-pending-actions';

    const mkBtn = (label, cls, decision) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `orca-btn ${cls}`;
      btn.textContent = label;
      btn.addEventListener('click', () => handleApprove(appr.id, decision, btn));
      return btn;
    };

    actions.append(
      mkBtn(t('allowOnce'), 'orca-btn-accent orca-btn-sm', 'allow'),
      mkBtn(t('allowSession'), 'orca-btn-secondary orca-btn-sm', 'allow_session'),
      mkBtn(t('deny'), 'orca-btn-danger-soft orca-btn-sm', 'deny'),
    );
    card.appendChild(actions);
    els.pendingBar.appendChild(card);
  }

  for (const q of questions) {
    const card = document.createElement('div');
    card.className = 'orca-pending-card';

    const title = document.createElement('div');
    title.className = 'orca-pending-title';
    title.textContent = String(q.question || q.prompt || q.title || '');
    card.appendChild(title);

    if (Array.isArray(q.options) && q.options.length > 0) {
      const optRow = document.createElement('div');
      optRow.className = 'orca-pending-actions';
      for (const opt of q.options) {
        const label = typeof opt === 'string' ? opt : (opt.label || opt.value || '');
        const val = typeof opt === 'string' ? opt : (opt.value ?? opt.label ?? '');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'orca-btn orca-btn-secondary orca-btn-sm';
        btn.textContent = label;
        btn.addEventListener('click', () => handleAnswer(q.id, val));
        optRow.appendChild(btn);
      }
      card.appendChild(optRow);
    }

    const row = document.createElement('div');
    row.className = 'orca-question-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'orca-input-sm';
    input.placeholder = t('answerPlaceholder');
    input.value = state.questionDrafts.get(q.id) || '';
    input.addEventListener('input', () => state.questionDrafts.set(q.id, input.value));

    const submit = document.createElement('button');
    submit.type = 'button';
    submit.className = 'orca-btn orca-btn-primary orca-btn-sm';
    submit.textContent = t('submitAnswer');
    submit.addEventListener('click', () => handleAnswer(q.id, input.value));

    row.append(input, submit);
    card.appendChild(row);
    els.pendingBar.appendChild(card);
  }
}

function syncComposerHeight() {
  if (!els.composerInput) return;
  els.composerInput.style.height = 'auto';
  const next = Math.min(180, Math.max(38, els.composerInput.scrollHeight));
  els.composerInput.style.height = `${next}px`;
}

function updateScrollBottomBtn() {
  if (!els.timeline || !els.btnScrollBottom) return;
  if (els.timeline.hidden || (els.pendingBar && !els.pendingBar.hidden)) {
    els.btnScrollBottom.hidden = true;
    return;
  }
  const distFromBottom = els.timeline.scrollHeight - els.timeline.scrollTop - els.timeline.clientHeight;
  state.userScrolledUp = distFromBottom > 96;
  els.btnScrollBottom.hidden = !state.userScrolledUp;
}

function isSessionActiveStatus(status) {
  return ['starting', 'running', 'needs_approval', 'needs_input'].includes(status);
}

function syncComposerActionButtons(session) {
  if (!els.btnStop || !els.btnSend) return;
  const active = Boolean(session && isSessionActiveStatus(session.status));
  const hasDraft = Boolean(els.composerInput?.value?.trim());
  const attachments = session ? (state.attachmentsBySession.get(session.id) || []) : [];
  const reviewNotes = session ? getReviewNotes(session.id) : [];
  const hasPayload = hasDraft || attachments.length > 0 || reviewNotes.length > 0;
  const showStop = active && !hasPayload;
  els.btnStop.hidden = !showStop;
  els.btnSend.hidden = showStop;
}

function isWorkLogCandidate(ev) {
  const kind = ev?.type || ev?.kind || '';
  if (kind === 'thought') {
    return !ev.streaming && Boolean(String(ev.text ?? ev.content ?? '').trim());
  }
  if (kind === 'tool_call') {
    return (ev.status || 'completed') !== 'running' && (ev.status || 'completed') !== 'starting';
  }
  return false;
}

function appendTimelineGroupedEvents(timelineEl, events) {
  const list = Array.isArray(events) ? events : [];
  let i = 0;
  while (i < list.length) {
    if (isWorkLogCandidate(list[i])) {
      let j = i;
      while (j < list.length && isWorkLogCandidate(list[j])) j += 1;
      const runLen = j - i;
      if (runLen >= 3) {
        const worklogKey = `worklog-${list[i]?.id || i}-${runLen}`;
        const details = document.createElement('details');
        details.className = 'orca-worklog';
        details.open = state.expandedDetails.has(worklogKey);
        details.addEventListener('toggle', () => {
          if (details.open) state.expandedDetails.add(worklogKey);
          else state.expandedDetails.delete(worklogKey);
        });
        const summary = document.createElement('summary');
        summary.className = 'orca-worklog-summary';
        const chev = createSvgIcon('chevron-right', 12, 'orca-acc-chevron');
        const ico = createSvgIcon('layers', 13, 'orca-acc-icon');
        let toolCount = 0;
        let thoughtCount = 0;
        for (let k = i; k < j; k += 1) {
          const kind = list[k]?.type || list[k]?.kind;
          if (kind === 'tool_call') toolCount += 1;
          else if (kind === 'thought') thoughtCount += 1;
        }
        const label = document.createElement('span');
        label.className = 'orca-worklog-title';
        const zh = state.lang === 'zh';
        if (toolCount > 0 && thoughtCount > 0) {
          label.textContent = zh ? `执行轨迹 · ${toolCount} 项工具, ${thoughtCount} 次思考` : `Work log · ${toolCount} tools, ${thoughtCount} thoughts`;
        } else if (toolCount > 0) {
          label.textContent = zh ? `工作轨迹 · ${toolCount} 项工具调用` : `Worked · ${toolCount} tool calls`;
        } else {
          label.textContent = zh ? `思考轨迹 · ${thoughtCount} 步` : `Thinking · ${thoughtCount} steps`;
        }
        const badge = document.createElement('span');
        badge.className = 'orca-tool-status';
        badge.dataset.status = 'completed';
        const bDot = document.createElement('span');
        bDot.className = 'orca-tool-status-dot';
        const bTxt = document.createElement('span');
        bTxt.textContent = `${runLen}`;
        badge.append(bDot, bTxt);
        summary.append(chev, ico, label, badge);

        const body = document.createElement('div');
        body.className = 'orca-worklog-body';
        for (let k = i; k < j; k += 1) {
          const node = createTimelineItemNode(list[k], k);
          if (node) body.appendChild(node);
        }
        details.append(summary, body);
        timelineEl.appendChild(details);
        i = j;
        continue;
      }
    }
    const node = createTimelineItemNode(list[i], i);
    if (node) timelineEl.appendChild(node);
    i += 1;
  }
}

function renderAgentPane() {
  const session = getSelectedSession();
  if (!session) {
    els.sessionHeader.hidden = true;
    els.timeline.hidden = true;
    if (els.btnScrollBottom) els.btnScrollBottom.hidden = true;
    els.pendingBar.hidden = true;
    els.composer.hidden = true;
    els.centerEmpty.hidden = false;
    renderEmptyCenter();
    return;
  }

  els.centerEmpty.hidden = true;
  els.sessionHeader.hidden = false;
  els.timeline.hidden = false;
  els.composer.hidden = false;

  const engId = String(session.engine || 'claude').toLowerCase();
  els.sessionStatusDot.className = makeStatusDotClass(session.status);
  els.sessionTitle.textContent = session.title || session.repoName || basename(session.cwd) || t('untitled');
  els.sessionEngineBadge.dataset.engine = engId;
  els.sessionEngineBadge.textContent = ENGINE_META[engId]?.name || engId;
  els.sessionStatusBadge.dataset.status = session.status || 'idle';
  els.sessionStatusBadge.textContent = t(`statuses.${session.status || 'idle'}`) || session.status || '';
  els.sessionCwd.textContent = (() => {
    if (session.repoName) return session.repoName;
    if (session.repoDir) return basename(session.repoDir);
    const base = basename(session.cwd);
    if (/^[0-9a-f]{8}-[0-9a-f-]{12,}$/i.test(base)) return 'worktree';
    return base || session.cwd || '';
  })();
  els.sessionCwd.title = session.cwd || '';

  const branch = session.worktree?.branch || session.worktreeBranch || session.branch;
  if (branch) {
    els.sessionBranchBadge.hidden = false;
    els.sessionBranchText.textContent = branch;
  } else {
    els.sessionBranchBadge.hidden = true;
  }

  const active = isSessionActiveStatus(session.status);
  els.btnHeaderStop.hidden = !active;
  els.btnHeaderStop.textContent = t('stop');
  els.btnHeaderDiff.textContent = t('subtabDiff');

  const detail = getSessionDetail(session.id);
  const timelineEl = els.timeline;
  const wasNearBottom = !state.userScrolledUp && (timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight < 96);

  timelineEl.replaceChildren();
  appendTimelineGroupedEvents(timelineEl, detail.events || []);

  renderPendingBar(detail);
  if (wasNearBottom) {
    timelineEl.scrollTop = timelineEl.scrollHeight;
  }
  updateScrollBottomBtn();

  // Composer Review Notes queue badge
  const reviewNotes = getReviewNotes(session.id);
  if (reviewNotes.length > 0) {
    els.composerReviewQueue.hidden = false;
    els.composerReviewText.textContent = t('reviewQueueAttached', { n: reviewNotes.length });
    els.btnClearReviewNotes.textContent = t('clear');
  } else {
    els.composerReviewQueue.hidden = true;
  }

  const cfg = getComposerConfig(session);
  els.composerInput.placeholder = t('composerPlaceholder');
  els.composerHint.textContent = `${MOD_KEY_LABEL}↵`;
  if (els.composerModelLabel) els.composerModelLabel.textContent = formatModelPillLabel(cfg);
  if (els.composerModeDot) els.composerModeDot.dataset.mode = cfg.permissionMode || 'default';
  renderComposerAttachments(session.id);

  const draft = state.drafts.get(session.id) || '';
  if (els.composerInput.value !== draft) {
    els.composerInput.value = draft;
  }
  syncComposerActionButtons(session);
  syncComposerHeight();
}

// --- Rendering: Inspector (Diff / Terminal / Files / Preview) & Mobile Nav ---
function renderFilesPanel(session) {
  els.filesFilter.placeholder = t('filesFilterPlaceholder');
  els.btnRefreshFiles.textContent = t('refreshDiff');
  els.filesEmpty.textContent = t('filesEmpty');

  if (!session) {
    els.filesList.replaceChildren();
    els.filesViewer.replaceChildren(els.filesEmpty);
    return;
  }

  const list = state.filesBySession.get(session.id) || [];
  const q = state.filesFilter.trim().toLowerCase();
  const visible = list.filter(f => !q || f.path.toLowerCase().includes(q));
  const activeFile = state.selectedFilePath.get(session.id) || null;

  els.filesList.replaceChildren();
  for (const item of visible) {
    if (item.type === 'dir') {
      const dirEl = document.createElement('div');
      dirEl.className = 'orca-file-dir mono';
      dirEl.textContent = `▸ ${item.path}/`;
      els.filesList.appendChild(dirEl);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `orca-file-item mono${activeFile === item.path ? ' is-active' : ''}`;
    btn.textContent = item.path;
    btn.title = item.path;
    btn.addEventListener('click', () => openWorkspaceFile(session.id, item.path));
    els.filesList.appendChild(btn);
  }

  els.filesViewer.replaceChildren();
  const contentObj = activeFile ? state.fileContents.get(`${session.id}:${activeFile}`) : null;
  if (!activeFile || !contentObj) {
    els.filesViewer.appendChild(els.filesEmpty);
    return;
  }
  if (contentObj.binary) {
    const bin = document.createElement('div');
    bin.className = 'orca-panel-empty';
    bin.textContent = t('fileBinary');
    els.filesViewer.appendChild(bin);
    return;
  }
  const pre = document.createElement('pre');
  pre.className = 'orca-file-code mono';
  pre.textContent = contentObj.content || '';
  els.filesViewer.appendChild(pre);
}

function renderPreviewPanel() {
  els.btnPreviewGo.textContent = t('previewOpen');
  els.previewNote.textContent = t('previewNote');
  if (els.previewEmptyTitle) {
    els.previewEmptyTitle.textContent = state.lang === 'zh' ? '实时预览尚未加载' : 'Preview Idle';
  }
  if (els.previewEmptyDesc) {
    els.previewEmptyDesc.textContent = state.lang === 'zh'
      ? '在上方输入本地或局域网开发服务地址并点击「打开」即可内嵌预览。手机端访问电脑服务时请填写电脑局域网 IP。'
      : 'Enter a dev server URL above and tap Go to preview. On mobile, use your desktop LAN IP instead of localhost.';
  }
  if (els.btnPreviewStart) {
    els.btnPreviewStart.textContent = state.lang === 'zh' ? '加载当前地址' : 'Load URL';
  }
  if (document.activeElement !== els.previewUrl) {
    els.previewUrl.value = state.previewUrl;
  }
  els.btnPreviewExternal.href = state.previewUrl;
  els.previewStage.dataset.vp = state.previewViewport;
  for (const b of els.previewViewportSwitcher.querySelectorAll('.orca-seg-btn')) {
    b.classList.toggle('is-active', b.dataset.vp === state.previewViewport);
  }
  if (els.previewEmpty) els.previewEmpty.hidden = state.previewActive;
  els.previewFrame.hidden = !state.previewActive;
  if (state.previewActive && els.previewFrame.src !== state.previewUrl && (state.layout === 'preview' || state.inspectorTab === 'preview')) {
    els.previewFrame.src = state.previewUrl;
  }
}

function renderInspector() {
  els.lblSubtabDiff.textContent = t('subtabDiff');
  els.lblSubtabTerminal.textContent = t('subtabTerminal');
  els.lblSubtabFiles.textContent = t('subtabFiles');
  els.lblSubtabPreview.textContent = t('subtabPreview');

  for (const btn of els.inspectorTabs.querySelectorAll('.orca-subtab')) {
    btn.classList.toggle('is-active', btn.dataset.subtab === state.inspectorTab);
  }

  const session = getSelectedSession();
  const diffData = session ? (state.diffs.get(session.id) || {}) : {};
  const diffFilesCount = Array.isArray(diffData.files) ? diffData.files.length : 0;
  els.diffCount.textContent = String(diffFilesCount);

  const termState = session ? (state.terminalStates.get(session.id) || null) : null;
  const termRunning = Boolean(termState?.running);
  els.terminalRunDot.hidden = !termRunning;
  els.terminalRunDot.className = `orca-dot${termRunning ? ' is-running' : ''}`;

  const activeTab = state.inspectorTab;
  els.panelDiff.hidden = activeTab !== 'diff';
  els.panelTerminal.hidden = activeTab !== 'terminal';
  els.panelFiles.hidden = activeTab !== 'files';
  els.panelPreview.hidden = activeTab !== 'preview';

  const isMobile = window.innerWidth <= 860;
  if (activeTab === 'diff') {
    renderDiffPanel(els.panelDiff, {
      session,
      diffData,
      selectedFile: state.selectedDiffFile,
      diffFilter: state.diffFilter,
      diffMode: state.diffMode,
      mobileView: isMobile,
      confirmDiscardFile: state.confirmDiscardFile,
      confirmDeleteSessionId: state.confirmDeleteSessionId,
      commits: session ? state.commitsBySession.get(session.id) : [],
      commitsOpen: state.commitsOpen,
      commitBusy: state.commitBusy,
      commitDraft: session ? (state.commitDrafts.get(session.id) || '') : '',
      stageAllOnCommit: state.stageAllOnCommit,
      t,
      onSelectFile: file => {
        state.selectedDiffFile = file;
        renderInspector();
      },
      onSetDiffFilter: filter => {
        state.diffFilter = filter;
        renderInspector();
      },
      onSetDiffMode: mode => {
        state.diffMode = mode;
        safeStorageSet('rokbot.orca.diffMode', mode);
        renderInspector();
      },
      onRefreshDiff: () => {
        if (state.selectedMachineId && session) {
          void loadSessionDiff(state.selectedMachineId, session.id);
        }
      },
      onGitAction: (cmd, args) => handleGitAction(cmd, args),
      onToggleCommits: () => handleToggleCommits(),
      onUpdateCommitDraft: val => {
        if (session) state.commitDrafts.set(session.id, val);
      },
      onUpdateStageAll: val => {
        state.stageAllOnCommit = Boolean(val);
      },
      onDeleteSession: removeWt => handleDeleteSession(removeWt),
      onSendReviewNotes: notes => handleSendReviewNotes(notes),
      onCommentChanged: () => {
        renderAgentPane();
        renderInspector();
      },
    });
  } else if (activeTab === 'terminal') {
    renderTerminalPanel(els.panelTerminal, {
      session,
      termState,
      draft: session ? (state.terminalDrafts.get(session.id) || '') : '',
      t,
      onUpdateDraft: val => {
        if (session) state.terminalDrafts.set(session.id, val);
      },
      onExec: command => handleTerminalExec(command),
      onKill: () => handleTerminalKill(),
      onClear: () => handleTerminalClear(),
    });
  } else if (activeTab === 'files') {
    renderFilesPanel(session);
  } else if (activeTab === 'preview') {
    renderPreviewPanel();
  }
}

function renderMobileNav() {
  els.lblMnavWorktrees.textContent = t('mnavWorktrees');
  els.lblMnavAgent.textContent = t('mnavAgent');
  els.lblMnavDiff.textContent = t('mnavDiff');
  els.lblMnavTerminal.textContent = t('mnavTerminal');

  for (const btn of els.mobileNav.querySelectorAll('.orca-mnav-btn')) {
    btn.classList.toggle('is-active', btn.dataset.tab === state.mobilePanel);
  }

  const session = getSelectedSession();
  const diffFilesCount = session ? (state.diffs.get(session.id)?.files?.length || 0) : 0;
  els.mnavDiffBadge.hidden = diffFilesCount === 0;
  els.mnavDiffBadge.textContent = String(diffFilesCount);

  const termRunning = session ? Boolean(state.terminalStates.get(session.id)?.running) : false;
  els.mnavTerminalDot.hidden = !termRunning;
}

function renderAll() {
  applySplitSizes();
  renderTopBar();
  renderSidebar();
  renderAgentPane();
  renderInspector();
  renderMobileNav();
}

// --- Navigation & Layout Helpers ---
function setLayout(nextLayout) {
  state.layout = nextLayout;
  safeStorageSet('rokbot.orca.layout', nextLayout);
  if (nextLayout === 'diff' || nextLayout === 'terminal' || nextLayout === 'preview') {
    state.inspectorTab = nextLayout;
    safeStorageSet('rokbot.orca.inspectorTab', nextLayout);
  }
  renderAll();
  const s = getSelectedSession();
  if (s && state.selectedMachineId) {
    if (state.inspectorTab === 'terminal') void loadTerminalState(state.selectedMachineId, s.id);
    if (state.inspectorTab === 'files') void loadWorkspaceFiles(state.selectedMachineId, s.id);
  }
}

function focusInspectorPanel(subtab) {
  state.inspectorTab = subtab;
  safeStorageSet('rokbot.orca.inspectorTab', subtab);
  if (window.innerWidth <= 860) {
    if (subtab === 'diff') state.mobilePanel = 'diff';
    else if (subtab === 'terminal') state.mobilePanel = 'terminal';
  } else if (state.layout === 'agent') {
    state.layout = 'split';
    safeStorageSet('rokbot.orca.layout', 'split');
  } else if (['diff', 'terminal', 'preview'].includes(state.layout)) {
    state.layout = subtab === 'files' ? 'split' : subtab;
    safeStorageSet('rokbot.orca.layout', state.layout);
  }
  renderAll();
  const s = getSelectedSession();
  if (s && state.selectedMachineId) {
    if (subtab === 'terminal') void loadTerminalState(state.selectedMachineId, s.id);
    if (subtab === 'files') void loadWorkspaceFiles(state.selectedMachineId, s.id);
  }
}

function setMobilePanel(panel) {
  state.mobilePanel = panel;
  if (panel === 'diff') state.inspectorTab = 'diff';
  else if (panel === 'terminal') state.inspectorTab = 'terminal';
  renderAll();
  const s = getSelectedSession();
  if (s && state.selectedMachineId && panel === 'terminal') {
    void loadTerminalState(state.selectedMachineId, s.id);
  }
}

// --- Data Loaders & Commands ---
async function loadMachinesAndState() {
  try {
    const data = await apiJson('/local/plugins');
    state.machines = Array.isArray(data?.machines) ? data.machines : [];
    const eligible = state.machines.filter(hasCodingAgentsPlugin);
    if (pendingDeepLink.machineId && state.machines.some(m => m.machineId === pendingDeepLink.machineId)) {
      state.selectedMachineId = pendingDeepLink.machineId;
      pendingDeepLink.machineId = null;
    } else if (!state.selectedMachineId || !state.machines.some(m => m.machineId === state.selectedMachineId)) {
      state.selectedMachineId = eligible[0]?.machineId || state.machines[0]?.machineId || null;
    }
    renderTopBar();
    if (state.selectedMachineId && hasCodingAgentsPlugin(state.machines.find(m => m.machineId === state.selectedMachineId))) {
      await refreshMachineData(state.selectedMachineId);
    } else {
      renderAll();
    }
  } catch (err) {
    showToast(err.message, { error: true });
    renderAll();
  }
}

async function refreshMachineData(machineId) {
  if (!machineId) return;
  await Promise.allSettled([
    (async () => {
      const res = await sendCommand(machineId, 'engines', {});
      const list = normalizeEngineMap(res?.engines ?? res);
      if (list.length > 0) state.enginesByMachine.set(machineId, list);
    })(),
    (async () => {
      const res = await sendCommand(machineId, 'repos.list', {});
      if (Array.isArray(res?.repos)) state.reposByMachine.set(machineId, res.repos);
    })(),
    (async () => {
      const res = await sendCommand(machineId, 'sessions.list', {});
      const list = Array.isArray(res) ? res : (res?.sessions || []);
      state.sessionsByMachine.set(machineId, list);
    })(),
  ]);
  if (pendingDeepLink.sessionId) {
    state.selectedSessionId = pendingDeepLink.sessionId;
    if (!state.openTabIds.includes(pendingDeepLink.sessionId)) {
      state.openTabIds.push(pendingDeepLink.sessionId);
    }
    state.mobilePanel = 'agent';
    pendingDeepLink.sessionId = null;
  } else if (!state.selectedSessionId) {
    const list = getSessions(machineId);
    if (list.length > 0) {
      state.selectedSessionId = list[0].id;
      if (!state.openTabIds.includes(list[0].id)) state.openTabIds.push(list[0].id);
    }
  }
  renderAll();
  if (state.selectedSessionId) {
    await Promise.allSettled([
      loadSessionDetail(machineId, state.selectedSessionId),
      loadSessionDiff(machineId, state.selectedSessionId),
      loadTerminalState(machineId, state.selectedSessionId),
    ]);
  }
}

async function loadSessionDetail(machineId, sessionId) {
  try {
    const res = await sendCommand(machineId, 'sessions.get', { sessionId });
    if (!res) return;
    const prev = getSessionDetail(sessionId);
    const sessionObj = res.session || res;
    const events = Array.isArray(sessionObj.timeline)
      ? sessionObj.timeline
      : (Array.isArray(sessionObj.events) ? sessionObj.events : (Array.isArray(res.events) ? res.events : prev.events));
    const pendingApprovals = Array.isArray(sessionObj.pendingApprovals)
      ? sessionObj.pendingApprovals
      : (sessionObj.pendingApproval ? [sessionObj.pendingApproval] : []);
    const pendingQuestions = Array.isArray(sessionObj.pendingQuestions)
      ? sessionObj.pendingQuestions
      : (Array.isArray(sessionObj.pendingInput?.questions) ? sessionObj.pendingInput.questions : []);

    state.sessionDetails.set(sessionId, {
      session: sessionObj || prev.session,
      events,
      pendingApprovals,
      pendingQuestions,
    });
    if (res.diff) state.diffs.set(sessionId, res.diff);
    if (state.selectedSessionId === sessionId) renderAll();
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

async function loadSessionDiff(machineId, sessionId) {
  if (!machineId || !sessionId) return;
  try {
    const res = await sendCommand(machineId, 'sessions.diff', { sessionId });
    if (res) state.diffs.set(sessionId, res);
    if (state.selectedSessionId === sessionId) {
      renderSidebar();
      renderInspector();
      renderMobileNav();
    }
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

async function loadTerminalState(machineId, sessionId) {
  if (!machineId || !sessionId) return;
  try {
    const res = await sendCommand(machineId, 'terminal.state', { sessionId });
    if (res) state.terminalStates.set(sessionId, res);
    if (state.selectedSessionId === sessionId) {
      renderInspector();
      renderMobileNav();
    }
  } catch {}
}

async function loadWorkspaceFiles(machineId, sessionId) {
  if (!machineId || !sessionId) return;
  try {
    const res = await sendCommand(machineId, 'files.list', { sessionId });
    if (Array.isArray(res?.files)) state.filesBySession.set(sessionId, res.files);
    if (state.selectedSessionId === sessionId && state.inspectorTab === 'files') renderInspector();
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

async function openWorkspaceFile(sessionId, relPath) {
  state.selectedFilePath.set(sessionId, relPath);
  renderInspector();
  if (!state.selectedMachineId) return;
  try {
    const res = await sendCommand(state.selectedMachineId, 'files.read', { sessionId, path: relPath });
    if (res) state.fileContents.set(`${sessionId}:${relPath}`, res);
    if (state.selectedSessionId === sessionId && state.inspectorTab === 'files') renderInspector();
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

async function selectSession(sessionId) {
  state.selectedSessionId = sessionId;
  state.selectedDiffFile = null;
  state.confirmDiscardFile = null;
  state.confirmDeleteSessionId = null;
  state.commitsOpen = false;
  state.userScrolledUp = false;
  hideComposerSuggest();
  if (!state.openTabIds.includes(sessionId)) state.openTabIds.push(sessionId);
  if (window.innerWidth <= 860) state.mobilePanel = 'agent';
  renderAll();
  if (state.selectedMachineId) {
    await Promise.allSettled([
      loadSessionDetail(state.selectedMachineId, sessionId),
      loadSessionDiff(state.selectedMachineId, sessionId),
      loadTerminalState(state.selectedMachineId, sessionId),
      loadWorkspaceFiles(state.selectedMachineId, sessionId),
    ]);
  }
}

async function handleApprove(approvalId, decision, btn) {
  const machineId = state.selectedMachineId;
  const sessionId = state.selectedSessionId;
  if (!machineId || !sessionId) return;
  if (btn) btn.disabled = true;
  try {
    await sendCommand(machineId, 'sessions.approve', { sessionId, requestId: approvalId, approvalId, decision });
    const detail = getSessionDetail(sessionId);
    detail.pendingApprovals = detail.pendingApprovals.filter(a => a.id !== approvalId);
    renderAgentPane();
    await loadSessionDetail(machineId, sessionId);
  } catch (err) {
    showToast(err.message, { error: true });
    if (btn) btn.disabled = false;
  }
}

async function handleAnswer(questionId, answer) {
  const machineId = state.selectedMachineId;
  const sessionId = state.selectedSessionId;
  if (!machineId || !sessionId || !String(answer || '').trim()) return;
  try {
    await sendCommand(machineId, 'sessions.approve', {
      sessionId,
      answers: { [questionId]: [String(answer)] },
    });
    state.questionDrafts.delete(questionId);
    const detail = getSessionDetail(sessionId);
    detail.pendingQuestions = detail.pendingQuestions.filter(q => q.id !== questionId);
    renderAgentPane();
    await loadSessionDetail(machineId, sessionId);
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

async function handleSendPrompt(event) {
  event?.preventDefault();
  const machineId = state.selectedMachineId;
  const session = getSelectedSession();
  const sessionId = session?.id;
  if (!machineId || !sessionId) return;
  const rawPrompt = els.composerInput.value.trim();
  const notes = getReviewNotes(sessionId);
  const atts = [...getAttachments(sessionId)];
  if (!rawPrompt && notes.length === 0 && atts.length === 0) return;

  const cfg = getComposerConfig(session);
  const engine = cfg.engine;
  const permissionMode = cfg.permissionMode;
  const model = cfg.model || '';
  els.btnSend.disabled = true;

  try {
    const contextBlocks = [];
    for (const att of atts) {
      if (att.kind === 'image') {
        const up = await sendCommand(machineId, 'files.attach', {
          sessionId,
          name: att.name,
          mime: att.mime,
          dataBase64: att.base64,
        });
        if (up?.path) contextBlocks.push(`[Attached image file: ${up.path}]`);
      } else if (att.kind === 'workspace-file') {
        contextBlocks.push(`Referenced workspace file: @${att.path}`);
      } else if (att.kind === 'plugin') {
        contextBlocks.push(`Referenced plugin ${att.pluginId} (${att.label || '@' + att.pluginId})`);
      } else if (att.kind === 'textfile') {
        contextBlocks.push(`Attached file \`${att.name}\`:\n\`\`\`\n${String(att.content || '').slice(0, 12000)}\n\`\`\``);
      } else if (att.kind === 'context') {
        if (att.ctxId === 'diff') {
          const d = state.diffs.get(sessionId) || await sendCommand(machineId, 'sessions.diff', { sessionId }).catch(() => null);
          const fList = Array.isArray(d?.files) ? d.files.map(f => `- ${f.path} (+${f.additions || 0}/-${f.deletions || 0})`).join('\n') : '';
          if (fList) contextBlocks.push(`Current Git Diff Summary:\n${fList}`);
        } else if (att.ctxId === 'terminal') {
          const ts = state.terminalStates.get(sessionId) || await sendCommand(machineId, 'terminal.state', { sessionId }).catch(() => null);
          const tail = (ts?.entries || []).slice(-12).map(e => e.text || '').join('\n').trim();
          if (tail) contextBlocks.push(`Recent Terminal Output:\n\`\`\`\n${tail.slice(-3000)}\n\`\`\``);
        } else if (att.ctxId === 'git') {
          const g = await sendCommand(machineId, 'git.log', { sessionId, limit: 5 }).catch(() => null);
          const commits = (g?.commits || []).map(c => `- ${c.shortSha || ''} ${c.subject || ''}`).join('\n');
          if (commits) contextBlocks.push(`Recent Git Commits:\n${commits}`);
        }
      }
    }

    const parts = [];
    if (notes.length > 0) parts.push(formatReviewNotesPrompt(notes));
    if (contextBlocks.length > 0) parts.push(contextBlocks.join('\n\n'));
    if (rawPrompt) parts.push(rawPrompt);
    const finalPrompt = parts.join('\n\n');

    state.drafts.set(sessionId, '');
    state.attachmentsBySession.set(sessionId, []);
    els.composerInput.value = '';
    hideComposerSuggest();
    renderComposerAttachments(sessionId);
    syncComposerHeight();
    state.userScrolledUp = false;
    clearReviewNotes(sessionId);
    await sendCommand(machineId, 'sessions.send', {
      sessionId,
      prompt: finalPrompt,
      engine,
      permissionMode,
      ...(model ? { model } : {}),
      ...(cfg.effort ? { effort: cfg.effort } : {}),
    });
    await loadSessionDetail(machineId, sessionId);
  } catch (err) {
    state.drafts.set(sessionId, rawPrompt);
    state.attachmentsBySession.set(sessionId, atts);
    els.composerInput.value = rawPrompt;
    renderComposerAttachments(sessionId);
    syncComposerHeight();
    showToast(err.message, { error: true });
  } finally {
    els.btnSend.disabled = false;
  }
}

async function handleSendReviewNotes(notes) {
  const machineId = state.selectedMachineId;
  const sessionId = state.selectedSessionId;
  if (!machineId || !sessionId || !Array.isArray(notes) || notes.length === 0) return;
  const prompt = formatReviewNotesPrompt(notes);
  try {
    clearReviewNotes(sessionId);
    if (window.innerWidth <= 860) state.mobilePanel = 'agent';
    else if (state.layout === 'diff') setLayout('split');
    renderAll();
    await sendCommand(machineId, 'sessions.send', { sessionId, prompt });
    await loadSessionDetail(machineId, sessionId);
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

async function handleStopSession() {
  const machineId = state.selectedMachineId;
  const sessionId = state.selectedSessionId;
  if (!machineId || !sessionId) return;
  try {
    await sendCommand(machineId, 'sessions.cancel', { sessionId });
    await loadSessionDetail(machineId, sessionId);
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

async function handleGitAction(command, args) {
  const machineId = state.selectedMachineId;
  const sessionId = state.selectedSessionId;
  if (!machineId || !sessionId) return;

  if (command === 'git.discard' && state.confirmDiscardFile !== args?.filePath) {
    state.confirmDiscardFile = args?.filePath || null;
    renderInspector();
    return;
  }
  state.confirmDiscardFile = null;

  if (command === 'git.commit' || command === 'git.push') {
    state.commitBusy = true;
    renderInspector();
  }

  try {
    const res = await sendCommand(machineId, command, { sessionId, ...args });
    if (res?.diff) state.diffs.set(sessionId, res.diff);
    if (command === 'git.commit') {
      state.commitDrafts.set(sessionId, '');
      showToast(t('committedToast', { sha: res?.shortSha || '' }));
    } else if (command === 'git.push') {
      showToast(t('pushedToast'));
    }
    if (state.commitsOpen) {
      const logRes = await sendCommand(machineId, 'git.log', { sessionId, limit: 15 }).catch(() => null);
      if (logRes?.commits) state.commitsBySession.set(sessionId, logRes.commits);
    }
    renderSidebar();
    renderInspector();
    renderMobileNav();
  } catch (err) {
    showToast(err.message, { error: true });
  } finally {
    state.commitBusy = false;
    renderInspector();
  }
}

async function handleToggleCommits() {
  state.commitsOpen = !state.commitsOpen;
  renderInspector();
  const machineId = state.selectedMachineId;
  const sessionId = state.selectedSessionId;
  if (state.commitsOpen && machineId && sessionId) {
    try {
      const res = await sendCommand(machineId, 'git.log', { sessionId, limit: 15 });
      if (res?.commits) state.commitsBySession.set(sessionId, res.commits);
      renderInspector();
    } catch (err) {
      showToast(err.message, { error: true });
    }
  }
}

async function handleTerminalExec(command) {
  const machineId = state.selectedMachineId;
  const sessionId = state.selectedSessionId;
  if (!machineId || !sessionId) return;
  try {
    const res = await sendCommand(machineId, 'terminal.exec', { sessionId, command });
    if (res?.state) state.terminalStates.set(sessionId, res.state);
    renderInspector();
    renderMobileNav();
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

async function handleTerminalKill() {
  const machineId = state.selectedMachineId;
  const sessionId = state.selectedSessionId;
  if (!machineId || !sessionId) return;
  try {
    await sendCommand(machineId, 'terminal.kill', { sessionId });
    await loadTerminalState(machineId, sessionId);
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

async function handleTerminalClear() {
  const machineId = state.selectedMachineId;
  const sessionId = state.selectedSessionId;
  if (!machineId || !sessionId) return;
  try {
    const res = await sendCommand(machineId, 'terminal.clear', { sessionId });
    if (res) state.terminalStates.set(sessionId, res);
    renderInspector();
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

async function handleDeleteSession(removeWorktree = true) {
  const machineId = state.selectedMachineId;
  const sessionId = state.selectedSessionId;
  if (!machineId || !sessionId) return;
  if (state.confirmDeleteSessionId !== sessionId) {
    state.confirmDeleteSessionId = sessionId;
    renderInspector();
    return;
  }
  try {
    await sendCommand(machineId, 'sessions.delete', { sessionId, removeWorktree });
    state.confirmDeleteSessionId = null;
    state.sessionDetails.delete(sessionId);
    state.diffs.delete(sessionId);
    state.terminalStates.delete(sessionId);
    clearReviewNotes(sessionId);
    state.openTabIds = state.openTabIds.filter(id => id !== sessionId);
    const list = getSessions(machineId).filter(s => s.id !== sessionId);
    state.sessionsByMachine.set(machineId, list);
    state.selectedSessionId = state.openTabIds[state.openTabIds.length - 1] || list[0]?.id || null;
    renderAll();
  } catch (err) {
    showToast(err.message, { error: true });
  }
}

// --- Modal: New Worktree / Session & Visual Folder Browser ---
function updateSelectedDirCard() {
  const dir = els.modalCwd.value.trim();
  if (!dir) {
    els.modalDirName.textContent = t('noFolderSelected');
    els.modalDirPath.textContent = t('clickBelowToPick');
    els.modalDirGitPill.hidden = true;
    return;
  }
  els.modalDirName.textContent = basename(dir) || dir;
  els.modalDirPath.textContent = dir;
  els.modalDirGitPill.hidden = !state.modalCwdIsGit;
}

function selectModalDirectory(dirPath, isGit = true) {
  els.modalCwd.value = dirPath;
  state.modalCwdIsGit = Boolean(isGit);
  els.modalWorktree.checked = Boolean(isGit);
  els.modalBranch.hidden = !els.modalWorktree.checked;
  els.modalError.hidden = true;
  updateSelectedDirCard();
  renderDirBrowser();
}

function renderDirBrowser() {
  els.dirBrowser.hidden = !state.dirBrowserOpen;
  els.btnToggleDirBrowser.textContent = state.dirBrowserOpen ? t('hideBrowser') : t('browseFolders');
  els.btnToggleManualCwd.textContent = t('manualInput');
  els.modalCwd.hidden = !state.manualCwdOpen;
  const upLabel = document.createElement('span');
  upLabel.textContent = t('parentDir').replace(/^↑\s*/, '');
  els.btnDirUp.replaceChildren(createSvgIcon('arrow-up', 12), upLabel);
  els.btnSelectCurrentDir.textContent = t('useCurrentFolder');
  els.dirBrowserFilter.placeholder = t('dirFilterPlaceholder');

  const data = state.dirBrowserData;
  if (!state.dirBrowserOpen) return;

  const machineId = state.modalMachineId || state.selectedMachineId;

  els.dirBrowserRoots.replaceChildren();
  if (Array.isArray(data?.roots)) {
    for (const r of data.roots) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `orca-dir-root-btn${data.currentDir === r.path ? ' is-active' : ''}`;
      btn.textContent = r.label;
      btn.addEventListener('click', () => {
        void loadDirBrowser(machineId, r.path);
      });
      els.dirBrowserRoots.appendChild(btn);
    }
  }

  els.btnDirUp.disabled = state.dirBrowserLoading || !data?.parentDir;
  els.dirBrowserCrumb.replaceChildren();
  const curPath = String(data?.currentDir || '');
  els.dirBrowserCrumb.title = curPath;
  if (curPath) {
    const isWin = /^[A-Za-z]:/.test(curPath);
    const sep = isWin ? '\\' : '/';
    const segments = curPath.split(/[/\\]+/).filter(Boolean);
    const crumbs = [];
    if (!isWin) {
      crumbs.push({ label: '/', path: '/' });
    }
    let acc = isWin ? '' : '';
    segments.forEach((seg, idx) => {
      if (isWin) {
        acc = idx === 0 ? `${seg}\\` : `${acc.replace(/\\$/, '')}\\${seg}`;
      } else {
        acc = `${acc}/${seg}`;
      }
      crumbs.push({ label: seg, path: acc });
    });
    const visibleCrumbs = crumbs.length > 4 ? [crumbs[0], { label: '…', path: null }, ...crumbs.slice(-3)] : crumbs;
    visibleCrumbs.forEach((c, idx) => {
      const prev = idx > 0 ? visibleCrumbs[idx - 1] : null;
      if (idx > 0 && prev?.label !== '/') {
        const sepEl = document.createElement('span');
        sepEl.className = 'orca-crumb-sep';
        sepEl.textContent = '/';
        els.dirBrowserCrumb.appendChild(sepEl);
      }
      if (!c.path) {
        const dots = document.createElement('span');
        dots.textContent = c.label;
        els.dirBrowserCrumb.appendChild(dots);
        return;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `orca-crumb-btn${c.path === curPath ? ' is-current' : ''}`;
      btn.textContent = c.label;
      btn.addEventListener('click', () => {
        state.dirBrowserFilter = '';
        els.dirBrowserFilter.value = '';
        void loadDirBrowser(machineId, c.path);
      });
      els.dirBrowserCrumb.appendChild(btn);
    });
  }
  els.btnSelectCurrentDir.disabled = state.dirBrowserLoading || !data?.canSelectCurrent;

  els.dirBrowserList.replaceChildren();
  if (state.dirBrowserLoading) {
    const msg = document.createElement('div');
    msg.className = 'orca-dir-empty';
    msg.textContent = t('loadingFolders');
    els.dirBrowserList.appendChild(msg);
    return;
  }
  if (state.dirBrowserError) {
    const errEl = document.createElement('div');
    errEl.className = 'orca-dir-empty is-error';
    errEl.textContent = state.dirBrowserError;
    els.dirBrowserList.appendChild(errEl);
    return;
  }

  const q = state.dirBrowserFilter.trim().toLowerCase();
  const entries = (data?.entries || []).filter(e => !q || e.name.toLowerCase().includes(q));
  if (entries.length === 0) {
    const msg = document.createElement('div');
    msg.className = 'orca-dir-empty';
    msg.textContent = t('noSubfolders');
    els.dirBrowserList.appendChild(msg);
    return;
  }

  const chosenDir = els.modalCwd.value.trim();

  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = `orca-dir-row${chosenDir === entry.path ? ' is-selected' : ''}`;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(chosenDir === entry.path));

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'orca-dir-open';
    openBtn.addEventListener('click', () => {
      state.dirBrowserFilter = '';
      els.dirBrowserFilter.value = '';
      void loadDirBrowser(machineId, entry.path);
    });

    const icon = document.createElement('span');
    icon.className = 'orca-dir-icon';
    icon.appendChild(createSvgIcon(entry.isGit ? 'git-branch' : 'folder', 13));

    const name = document.createElement('span');
    name.className = 'orca-dir-name';
    name.textContent = entry.name;
    openBtn.append(icon, name);

    if (entry.isGit) {
      const gitTag = document.createElement('span');
      gitTag.className = 'orca-git-badge';
      gitTag.textContent = 'Git';
      openBtn.appendChild(gitTag);
    }

    const pickBtn = document.createElement('button');
    pickBtn.type = 'button';
    pickBtn.className = `orca-btn ${chosenDir === entry.path ? 'orca-btn-accent' : 'orca-btn-secondary'} orca-btn-xs`;
    pickBtn.textContent = t('selectFolder');
    pickBtn.addEventListener('click', e => {
      e.stopPropagation();
      selectModalDirectory(entry.path, entry.isGit);
    });

    row.append(openBtn, pickBtn);
    els.dirBrowserList.appendChild(row);
  }
}

async function loadDirBrowser(machineId, dir = '') {
  if (!machineId) return;
  state.dirBrowserLoading = true;
  state.dirBrowserError = '';
  renderDirBrowser();
  try {
    const res = await sendCommand(machineId, 'fs.dirs', dir ? { dir } : {});
    state.dirBrowserData = res;
  } catch (err) {
    state.dirBrowserError = err.message;
  } finally {
    state.dirBrowserLoading = false;
    renderDirBrowser();
  }
}

function syncModalPickerLabels() {
  const zh = state.lang === 'zh';
  const eligible = state.machines.filter(hasCodingAgentsPlugin);
  const list = eligible.length > 0 ? eligible : state.machines;
  const machine = list.find(m => m.machineId === state.modalMachineId) || state.machines.find(m => m.machineId === state.modalMachineId);
  if (els.modalMachineLabel) {
    els.modalMachineLabel.textContent = machine?.label || state.modalMachineId || (zh ? '选择设备' : 'Select Machine');
  }
  const mid = state.modalMachineId || state.selectedMachineId;
  const catalog = getModelsForEngine(state.modalEngine, mid);
  const modelEntry = catalog.find(m => m.id === state.modalModel) || catalog[0];
  if (els.modalModelLabel && modelEntry) {
    els.modalModelLabel.textContent = zh ? modelEntry.zh : modelEntry.en;
  }
  const modeEntry = PERMISSION_MODES.find(pm => pm.value === state.modalMode) || PERMISSION_MODES[0];
  if (els.modalModeLabel && modeEntry) {
    els.modalModeLabel.textContent = zh ? modeEntry.zh : modeEntry.en;
  }
}

function openNewSessionModal({ engine = null, cwd = null, worktree = null } = {}) {
  const zh = state.lang === 'zh';
  els.modalTitle.textContent = t('modalTitle');
  els.lblModalMachine.textContent = t('modalMachine');
  els.lblModalRepos.textContent = t('modalRepos');
  els.lblModalEngine.textContent = t('modalEngine');
  if (els.lblModalModel) els.lblModalModel.textContent = zh ? '默认模型' : 'Model';
  els.lblModalCwd.textContent = t('modalCwd');
  els.lblModalWorktree.textContent = t('modalWorktree');
  els.modalBranch.placeholder = t('modalBranchPlaceholder');
  els.lblModalMode.textContent = t('modalMode');
  els.lblModalPrompt.textContent = t('modalPrompt');
  els.modalPrompt.placeholder = t('modalPromptPlaceholder');
  els.btnModalCancel.textContent = t('cancel');
  els.btnModalCreate.textContent = t('createAndStart');
  els.modalError.hidden = true;

  const eligible = state.machines.filter(hasCodingAgentsPlugin);
  const list = eligible.length > 0 ? eligible : state.machines;
  const preferredMachine = list.find(m => m.machineId === (state.modalMachineId || state.selectedMachineId)) || list[0];
  state.modalMachineId = preferredMachine?.machineId || state.selectedMachineId || '';

  const machineId = state.modalMachineId || state.selectedMachineId;
  const repos = (machineId && state.reposByMachine.get(machineId)) || [];
  els.modalReposField.hidden = repos.length === 0;
  els.modalRepoChips.replaceChildren();
  for (const r of repos) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'orca-repo-chip';
    const nameEl = document.createElement('span');
    nameEl.textContent = r.name || basename(r.path);
    const brEl = document.createElement('span');
    brEl.className = 'orca-repo-chip-branch mono';
    brEl.textContent = r.branch || 'main';
    chip.append(nameEl, brEl);
    chip.addEventListener('click', () => {
      selectModalDirectory(r.path, true);
    });
    els.modalRepoChips.appendChild(chip);
  }

  state.manualCwdOpen = false;
  if (cwd) {
    els.modalCwd.value = cwd;
    state.modalCwdIsGit = worktree !== null ? Boolean(worktree) : true;
    state.dirBrowserOpen = false;
  } else {
    state.dirBrowserOpen = true;
    if (!els.modalCwd.value && repos[0]?.path) {
      els.modalCwd.value = repos[0].path;
      state.modalCwdIsGit = true;
    }
  }
  if (worktree !== null) {
    els.modalWorktree.checked = Boolean(worktree);
  } else {
    els.modalWorktree.checked = Boolean(state.modalCwdIsGit);
  }
  els.modalBranch.hidden = !els.modalWorktree.checked;
  updateSelectedDirCard();

  const engines = getEngines(machineId).map(normalizeEngine);
  if (engine) state.modalEngine = engine;
  else {
    const firstAvail = engines.find(e => e.available);
    if (firstAvail) state.modalEngine = firstAvail.id;
  }
  const catalog = getModelsForEngine(state.modalEngine, machineId);
  if (state.modalModel && catalog.length > 1 && !catalog.some(m => m.id === state.modalModel)) state.modalModel = '';
  syncModalPickerLabels();
  renderModalEngineCards(engines);
  els.newSessionModal.hidden = false;
  state.dirBrowserFilter = '';
  els.dirBrowserFilter.value = '';
  renderDirBrowser();
  if (state.dirBrowserOpen && machineId) {
    void loadDirBrowser(machineId, cwd || '');
  }
}

function renderModalEngineCards(engines) {
  els.modalEngines.replaceChildren();
  for (const eng of engines) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `orca-modal-engine-btn${state.modalEngine === eng.id ? ' is-selected' : ''}`;
    btn.addEventListener('click', () => {
      state.modalEngine = eng.id;
      const catalog = getModelsForEngine(eng.id, state.modalMachineId || state.selectedMachineId);
      if (state.modalModel && catalog.length > 1 && !catalog.some(m => m.id === state.modalModel)) state.modalModel = '';
      syncModalPickerLabels();
      renderModalEngineCards(engines);
    });
    const top = document.createElement('div');
    top.className = 'orca-engine-card-head';
    const name = document.createElement('strong');
    name.textContent = eng.name;
    const dot = document.createElement('span');
    dot.className = `orca-dot${eng.available ? ' is-completed' : ''}`;
    top.append(name, dot);

    const sub = document.createElement('span');
    sub.className = 'orca-engine-card-sub';
    sub.textContent = eng.available ? (eng.version || t('detected')) : t('notDetected');
    btn.append(top, sub);
    els.modalEngines.appendChild(btn);
  }
}

async function handleCreateSession(event) {
  event.preventDefault();
  const machineId = state.modalMachineId || state.selectedMachineId;
  if (!machineId) {
    els.modalError.textContent = t('machineRequired');
    els.modalError.hidden = false;
    return;
  }
  const cwd = els.modalCwd.value.trim();
  if (!cwd) {
    els.modalError.textContent = t('cwdRequired');
    els.modalError.hidden = false;
    return;
  }
  els.modalError.hidden = true;
  els.btnModalCreate.disabled = true;
  els.btnModalCreate.textContent = t('creating');

  try {
    const res = await sendCommand(machineId, 'sessions.create', {
      engine: state.modalEngine,
      model: state.modalModel || undefined,
      cwd,
      worktree: Boolean(els.modalWorktree.checked),
      branch: els.modalWorktree.checked ? (els.modalBranch.value.trim() || undefined) : undefined,
      permissionMode: state.modalMode || 'acceptEdits',
      prompt: els.modalPrompt.value.trim() || undefined,
    });
    els.newSessionModal.hidden = true;
    els.modalPrompt.value = '';
    els.modalBranch.value = '';
    state.selectedMachineId = machineId;
    const created = res?.session || res;
    await refreshMachineData(machineId);
    if (created?.id) await selectSession(created.id);
  } catch (err) {
    els.modalError.textContent = err.message;
    els.modalError.hidden = false;
  } finally {
    els.btnModalCreate.disabled = false;
    els.btnModalCreate.textContent = t('createAndStart');
  }
}

// --- Import & Resume External Antigravity / Claude History ---
function renderImportHistoryList() {
  els.importModalTitle.textContent = t('importModalTitle');
  els.importFilterAll.textContent = t('importFilterAll');
  els.btnRefreshImport.textContent = t('importRefresh');
  els.importSearch.placeholder = t('importSearchPlaceholder');

  for (const btn of els.importEngineFilter.querySelectorAll('.orca-seg-btn')) {
    btn.classList.toggle('is-active', btn.dataset.engine === state.importEngineFilter);
  }

  els.importHistoryList.replaceChildren();
  if (state.importLoading) {
    const msg = document.createElement('div');
    msg.className = 'orca-dir-empty';
    msg.textContent = t('loadingHistory');
    els.importHistoryList.appendChild(msg);
    return;
  }
  if (state.importError) {
    const errEl = document.createElement('div');
    errEl.className = 'orca-dir-empty is-error';
    errEl.textContent = state.importError;
    els.importHistoryList.appendChild(errEl);
    return;
  }

  const q = state.importSearch.trim().toLowerCase();
  const visible = state.importSessions
    .filter(item => state.importEngineFilter === 'all' || item.engine === state.importEngineFilter)
    .filter(item => {
      if (!q) return true;
      const hay = [item.title, item.cwd, item.branch, item.engine].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });

  if (visible.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'orca-dir-empty';
    empty.textContent = t('noExternalHistory');
    els.importHistoryList.appendChild(empty);
    return;
  }

  for (const item of visible) {
    const row = document.createElement('div');
    row.className = 'orca-import-row';

    const info = document.createElement('div');
    info.className = 'orca-import-info';

    const top = document.createElement('div');
    top.className = 'orca-import-top';
    const engTag = document.createElement('span');
    engTag.className = 'orca-engine-tag';
    engTag.dataset.engine = item.engine;
    engTag.textContent = ENGINE_META[item.engine]?.short || item.engine;
    const titleEl = document.createElement('span');
    titleEl.className = 'orca-import-title';
    titleEl.textContent = item.title || basename(item.cwd);
    top.append(engTag, titleEl);

    const meta = document.createElement('div');
    meta.className = 'orca-import-meta mono';
    const parts = [basename(item.cwd) || item.cwd];
    if (item.branch) parts.push(item.branch);
    const rel = formatRelativeTime(item.updatedAt);
    if (rel) parts.push(rel);
    meta.textContent = parts.join(' · ');
    meta.title = item.cwd || '';

    info.append(top, meta);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `orca-btn ${item.alreadyImported ? 'orca-btn-secondary' : 'orca-btn-primary'} orca-btn-xs`;
    btn.textContent = item.alreadyImported ? t('openExisting') : t('resumeSession');
    btn.addEventListener('click', () => handleImportExternalSession(item, btn));

    row.append(info, btn);
    els.importHistoryList.appendChild(row);
  }
}

async function loadExternalSessions() {
  const machineId = state.selectedMachineId;
  if (!machineId) return;
  state.importLoading = true;
  state.importError = '';
  renderImportHistoryList();
  try {
    const res = await sendCommand(machineId, 'external.list', { limit: 40 });
    state.importSessions = Array.isArray(res?.sessions) ? res.sessions : [];
  } catch (err) {
    state.importError = err.message;
  } finally {
    state.importLoading = false;
    renderImportHistoryList();
  }
}

function openImportHistoryModal() {
  state.importSearch = '';
  els.importSearch.value = '';
  els.importHistoryModal.hidden = false;
  renderImportHistoryList();
  void loadExternalSessions();
}

async function handleImportExternalSession(item, btn) {
  const machineId = state.selectedMachineId;
  if (!machineId) return;
  if (btn) btn.disabled = true;
  try {
    const res = await sendCommand(machineId, 'external.import', {
      engine: item.engine,
      externalSessionId: item.externalSessionId,
      cwd: item.cwd,
      title: item.title,
      branch: item.branch,
      filePath: item.filePath,
      updatedAt: item.updatedAt,
    });
    const sess = res?.session || res;
    els.importHistoryModal.hidden = true;
    await refreshMachineData(machineId);
    if (sess?.id) {
      await selectSession(sess.id);
    }
  } catch (err) {
    showToast(err.message, { error: true });
    if (btn) btn.disabled = false;
  }
}

// --- ⌘K Command Palette ---
function getPaletteItems(query) {
  const q = query.trim().toLowerCase();
  const items = [];

  for (const s of getSessions()) {
    const label = s.worktreeBranch || s.title || basename(s.cwd);
    const sub = `${s.repoName || basename(s.cwd)} · ${ENGINE_META[s.engine]?.short || s.engine}`;
    const hay = `${label} ${sub} ${s.cwd}`.toLowerCase();
    if (!q || hay.includes(q)) {
      items.push({ kind: 'session', label, sub, run: () => selectSession(s.id) });
    }
  }

  const actions = [
    { label: t('newWorktree'), sub: '⌘N', run: () => openNewSessionModal() },
    { label: t('importHistory'), sub: 'History', run: () => openImportHistoryModal() },
    { label: 'Layout: Split View (Agent + Inspector)', sub: 'View', run: () => setLayout('split') },
    { label: 'Layout: Diff Review', sub: 'View', run: () => setLayout('diff') },
    { label: 'Layout: Terminal', sub: 'View', run: () => setLayout('terminal') },
    { label: 'Layout: Browser Preview', sub: 'View', run: () => setLayout('preview') },
    { label: 'Toggle Sidebar', sub: '⌘B', run: () => toggleSidebar() },
    {
      label: state.theme === 'dark' ? 'Switch to Light Theme' : 'Switch to Dark Theme',
      sub: 'Theme',
      run: () => toggleTheme(),
    },
  ];

  for (const act of actions) {
    if (!q || `${act.label} ${act.sub}`.toLowerCase().includes(q)) {
      items.push({ kind: 'action', ...act });
    }
  }
  return items;
}

function renderPaletteList() {
  const items = getPaletteItems(els.cmdPaletteInput.value);
  if (state.paletteActiveIndex >= items.length) state.paletteActiveIndex = Math.max(0, items.length - 1);
  els.cmdPaletteList.replaceChildren();
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'orca-palette-empty';
    empty.textContent = t('paletteEmpty');
    els.cmdPaletteList.appendChild(empty);
    return;
  }
  items.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `orca-palette-item${idx === state.paletteActiveIndex ? ' is-active' : ''}`;
    btn.addEventListener('click', () => {
      closePalette();
      item.run();
    });
    const lbl = document.createElement('span');
    lbl.className = 'orca-palette-label';
    lbl.textContent = item.label;
    const sub = document.createElement('span');
    sub.className = 'orca-palette-sub mono';
    sub.textContent = item.sub;
    btn.append(lbl, sub);
    els.cmdPaletteList.appendChild(btn);
  });
}

function openPalette() {
  state.paletteOpen = true;
  state.paletteActiveIndex = 0;
  els.cmdPaletteInput.placeholder = t('palettePlaceholder');
  els.cmdPaletteInput.value = '';
  els.cmdPaletteModal.hidden = false;
  renderPaletteList();
  els.cmdPaletteInput.focus();
}

function closePalette() {
  state.paletteOpen = false;
  els.cmdPaletteModal.hidden = true;
}

function toggleSidebar() {
  if (window.innerWidth <= 860) {
    setMobilePanel(state.mobilePanel === 'worktrees' ? 'agent' : 'worktrees');
    return;
  }
  state.sidebarCollapsed = !state.sidebarCollapsed;
  safeStorageSet('rokbot.orca.sidebarCollapsed', state.sidebarCollapsed ? '1' : '0');
  applySplitSizes();
}

function toggleTheme() {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  safeStorageSet('rokbot.orca.theme', state.theme);
  applyThemeAtomic(state.theme);
  renderTopBar();
  if (state.inspectorTab === 'terminal' || state.mobilePanel === 'terminal') {
    renderInspector();
  }
}

window.__rokbotApplySystemTheme = nextTheme => {
  if (nextTheme !== 'dark' && nextTheme !== 'light') return;
  if (safeStorageGet('rokbot.orca.theme')) return;
  if (state.theme === nextTheme) return;
  state.theme = nextTheme;
  applyThemeAtomic(nextTheme);
  renderTopBar();
  if (state.inspectorTab === 'terminal' || state.mobilePanel === 'terminal') {
    renderInspector();
  }
};

// --- Live SSE Plugin Event Consumer ---
function applyPluginEvent(raw) {
  if (!raw || typeof raw !== 'object') return;
  if (raw.pluginId && raw.pluginId !== PLUGIN_ID) return;

  const machineId = raw.machineId || state.selectedMachineId;

  if (raw.event === 'engines.updated' && raw.data && machineId) {
    const list = normalizeEngineMap(raw.data.engines ?? raw.data);
    if (list.length > 0) state.enginesByMachine.set(machineId, list);
    renderSidebar();
    return;
  }

  if (raw.event === 'terminal.output' && raw.data?.sessionId) {
    const sid = raw.data.sessionId;
    const termState = state.terminalStates.get(sid) || { running: true, entries: [], history: [] };
    termState.running = raw.data.running !== false;
    if (raw.data.entry) {
      termState.entries.push(raw.data.entry);
      if (termState.entries.length > 400) termState.entries.shift();
    }
    if (raw.data.stream === 'command' && raw.data.chunk) {
      if (!Array.isArray(termState.history)) termState.history = [];
      if (termState.history[termState.history.length - 1] !== raw.data.chunk) {
        termState.history.push(raw.data.chunk);
      }
    }
    state.terminalStates.set(sid, termState);
    if (state.selectedSessionId === sid && (state.inspectorTab === 'terminal' || state.mobilePanel === 'terminal')) {
      renderInspector();
    }
    renderMobileNav();
    return;
  }

  if (raw.event === 'terminal.exit' && raw.data?.sessionId) {
    const sid = raw.data.sessionId;
    const termState = state.terminalStates.get(sid) || { running: false, entries: [], history: [] };
    termState.running = false;
    if (raw.data.entry) termState.entries.push(raw.data.entry);
    state.terminalStates.set(sid, termState);
    if (state.selectedSessionId === sid) {
      renderInspector();
      renderMobileNav();
      void loadSessionDiff(machineId, sid);
    }
    return;
  }

  let ev;
  if (raw.event === 'session.updated' && raw.data && typeof raw.data === 'object') {
    const sessionSummary = raw.data.session;
    const delta = raw.data.delta && typeof raw.data.delta === 'object' ? raw.data.delta : {};
    if (delta.type === 'deleted' && sessionSummary?.id && machineId) {
      const next = getSessions(machineId).filter(s => s.id !== sessionSummary.id);
      state.sessionsByMachine.set(machineId, next);
      state.sessionDetails.delete(sessionSummary.id);
      state.openTabIds = state.openTabIds.filter(id => id !== sessionSummary.id);
      if (state.selectedSessionId === sessionSummary.id) state.selectedSessionId = next[0]?.id || null;
      renderAll();
      return;
    }
    if (sessionSummary?.id && machineId) {
      const list = [...getSessions(machineId)];
      const idx = list.findIndex(s => s.id === sessionSummary.id);
      if (idx >= 0) list[idx] = { ...list[idx], ...sessionSummary };
      else list.unshift(sessionSummary);
      state.sessionsByMachine.set(machineId, list);
      const det = getSessionDetail(sessionSummary.id);
      det.session = { ...(det.session || {}), ...sessionSummary };
      if (sessionSummary.pendingApproval) det.pendingApprovals = [sessionSummary.pendingApproval];
      else if (sessionSummary.pendingApproval === null) det.pendingApprovals = [];
      if (Array.isArray(sessionSummary.pendingInput?.questions)) det.pendingQuestions = sessionSummary.pendingInput.questions;
      else if (sessionSummary.pendingInput === null) det.pendingQuestions = [];
    }
    ev = { ...raw, ...delta, session: sessionSummary, sessionId: sessionSummary?.id };
  } else {
    ev = raw.event && typeof raw.event === 'object' ? { ...raw, ...raw.event } : raw;
  }

  const type = ev.type || ev.kind;
  const sessionId = ev.sessionId || ev.session?.id;
  if (!sessionId) return;

  const detail = getSessionDetail(sessionId);

  if (type === 'models_discovered' && Array.isArray(ev.models) && machineId) {
    const targetEng = String(ev.engine || detail.session?.engine || '').toLowerCase();
    if (targetEng) {
      const list = getEngines(machineId).map(normalizeEngine);
      const next = list.map(e => (e.id === targetEng
        ? {
            ...e,
            models: ev.models,
            ...(typeof ev.defaultModel === 'string' && ev.defaultModel ? { defaultModel: ev.defaultModel } : {}),
          }
        : e));
      state.enginesByMachine.set(machineId, next);
      if (state.selectedSessionId === sessionId) renderAgentPane();
    }
    return;
  }

  if (type === 'commands_discovered' && machineId) {
    const targetEng = String(ev.engine || detail.session?.engine || '').toLowerCase();
    if (targetEng) {
      const sessKey = `${machineId}:${sessionId}:${targetEng}`;
      const existing = getToolsForEngine(targetEng, detail.session, machineId);
      const nextTools = {
        ...existing,
        ...(Array.isArray(ev.commands) && ev.commands.length > 0 ? { commands: ev.commands } : {}),
        ...(Array.isArray(ev.mcpServers) && ev.mcpServers.length > 0 ? { mcpServers: ev.mcpServers } : {}),
      };
      state.toolsByKey.set(sessKey, nextTools);
      if (state.suggestState.open && state.suggestState.mode === 'slash') updateComposerSuggest();
    }
    return;
  }

  if (type === 'diff_summary') {
    renderSidebar();
    if (state.selectedSessionId === sessionId) void loadSessionDiff(machineId, sessionId);
    return;
  }

  if (type === 'assistant_delta' || type === 'message_delta' || type === 'text_delta') {
    const delta = String(ev.delta ?? ev.text ?? '');
    const last = detail.events[detail.events.length - 1];
    if (last && last.type === 'assistant_message' && last.streaming) {
      last.text = `${last.text || ''}${delta}`;
    } else {
      detail.events.push({
        id: ev.messageId || `delta-${Date.now()}`,
        type: 'assistant_message',
        engine: ev.engine || detail.session?.engine,
        text: delta,
        streaming: true,
        timestamp: ev.timestamp || Date.now(),
      });
    }
  } else if (type === 'thought_delta') {
    const delta = String(ev.delta ?? ev.text ?? '');
    const last = detail.events[detail.events.length - 1];
    if (last && last.type === 'thought' && last.streaming) {
      last.text = `${last.text || ''}${delta}`;
    } else {
      detail.events.push({
        id: `thought-${Date.now()}`,
        type: 'thought',
        text: delta,
        streaming: true,
        timestamp: ev.timestamp || Date.now(),
      });
    }
  } else if (type === 'turn_completed' || type === 'turn_failed' || type === 'turn_interrupted') {
    for (const item of detail.events) {
      if (item.streaming) item.streaming = false;
    }
    const statusMap = { turn_completed: 'completed', turn_failed: 'failed', turn_interrupted: 'interrupted' };
    const nextStatus = ev.status || statusMap[type];
    const list = [...getSessions(machineId)];
    const idx = list.findIndex(s => s.id === sessionId);
    if (idx >= 0) {
      list[idx] = { ...list[idx], status: nextStatus, updatedAt: Date.now() };
      state.sessionsByMachine.set(machineId, list);
    }
    if (detail.session) detail.session.status = nextStatus;
    if (state.selectedSessionId === sessionId) void loadSessionDiff(machineId, sessionId);
  } else if (type === 'approval_resolved') {
    detail.pendingApprovals = ev.approvalId
      ? detail.pendingApprovals.filter(a => a.id !== ev.approvalId)
      : [];
  } else if (type === 'question_resolved' || type === 'input_resolved') {
    detail.pendingQuestions = ev.questionId
      ? detail.pendingQuestions.filter(q => q.id !== ev.questionId)
      : [];
  } else if ((type === 'approval' || type === 'approval_requested') && (ev.approval || ev.approvalId || ev.id)) {
    const appr = ev.approval || ev;
    const id = appr.id || appr.approvalId;
    if (id && !detail.pendingApprovals.some(a => a.id === id)) detail.pendingApprovals.push({ ...appr, id });
  } else if ((type === 'question' || type === 'input_requested') && (ev.input || ev.questionObj || ev.questionId || ev.id)) {
    const questions = Array.isArray(ev.input?.questions) ? ev.input.questions : [ev.questionObj || ev];
    for (const q of questions) {
      const id = q.id || q.questionId;
      if (id && !detail.pendingQuestions.some(item => item.id === id)) detail.pendingQuestions.push({ ...q, id });
    }
  } else if (type === 'tool_result' && ev.toolCallId) {
    const existing = detail.events.find(item => item.type === 'tool_call' && (item.id === ev.toolCallId || item.toolCallId === ev.toolCallId));
    if (existing) {
      existing.output = ev.output ?? ev.result;
      existing.status = ev.status || 'completed';
    } else {
      detail.events.push(ev);
    }
  } else if (type === 'assistant_message' || type === 'thought') {
    const last = detail.events[detail.events.length - 1];
    if (last && last.type === type && last.streaming) {
      last.streaming = false;
      if (ev.text) last.text = ev.text;
    } else {
      detail.events.push(ev);
    }
  } else if (['user_message', 'tool_call', 'file_change', 'error', 'system'].includes(type)) {
    const existingIdx = ev.id ? detail.events.findIndex(item => item.id === ev.id) : -1;
    if (existingIdx >= 0) detail.events[existingIdx] = { ...detail.events[existingIdx], ...ev };
    else detail.events.push(ev);
    if (type === 'file_change' && state.selectedSessionId === sessionId) {
      void loadSessionDiff(machineId, sessionId);
    }
  }

  renderTopBar();
  renderSidebar();
  if (state.selectedSessionId === sessionId) renderAgentPane();
}

let eventSource = null;
function connectEvents() {
  if (eventSource) eventSource.close();
  state.sseState = 'connecting';
  renderTopBar();

  eventSource = new EventSource('/local/plugins/events');
  eventSource.addEventListener('open', () => {
    state.sseState = 'live';
    renderTopBar();
  });
  eventSource.addEventListener('error', () => {
    state.sseState = 'connecting';
    renderTopBar();
  });
  eventSource.addEventListener('snapshot', msg => {
    state.sseState = 'live';
    try {
      const data = JSON.parse(msg.data);
      if (Array.isArray(data.machines)) {
        state.machines = data.machines;
        const eligible = state.machines.filter(hasCodingAgentsPlugin);
        if (!state.selectedMachineId || !state.machines.some(m => m.machineId === state.selectedMachineId)) {
          state.selectedMachineId = eligible[0]?.machineId || state.machines[0]?.machineId || null;
        }
      }
      if (Array.isArray(data.events)) {
        for (const ev of data.events) applyPluginEvent(ev);
      }
    } catch {}
    renderAll();
  });
  eventSource.addEventListener('plugin_event', msg => {
    try { applyPluginEvent(JSON.parse(msg.data)); } catch {}
  });
}

// --- Drag Resizers ---
function wireResizers() {
  els.resizerSidebar.addEventListener('pointerdown', e => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = state.sidebarWidth;
    const onMove = mv => {
      state.sidebarWidth = Math.min(420, Math.max(210, startW + (mv.clientX - startX)));
      applySplitSizes();
    };
    const onUp = () => {
      safeStorageSet('rokbot.orca.sidebarWidth', String(Math.round(state.sidebarWidth)));
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  els.resizerInspector.addEventListener('pointerdown', e => {
    e.preventDefault();
    const stageRect = els.stage.getBoundingClientRect();
    if (!stageRect.width) return;
    const onMove = mv => {
      const rightPx = stageRect.right - mv.clientX;
      state.inspectorRatio = Math.min(68, Math.max(30, (rightPx / stageRect.width) * 100));
      applySplitSizes();
    };
    const onUp = () => {
      safeStorageSet('rokbot.orca.inspectorRatio', state.inspectorRatio.toFixed(1));
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
}

function bindDomRefs() {
  const ids = [
    'topbar', 'btn-toggle-sidebar', 'sse-indicator', 'machine-select', 'machine-select-label', 'worktree-tabs', 'btn-new-tab',
    'layout-switcher', 'mode-agent', 'mode-split', 'mode-diff', 'mode-terminal', 'mode-preview',
    'btn-cmd-palette', 'btn-refresh', 'btn-theme', 'btn-lang',
    'mobile-header', 'btn-mobile-drawer', 'mobile-sse-dot', 'mobile-header-title', 'mobile-header-status', 'btn-mobile-new',
    'btn-mobile-theme', 'btn-mobile-lang',
    'workspace', 'sidebar', 'session-search', 'status-filters', 'filter-all', 'filter-working',
    'filter-attention', 'repo-tree', 'sidebar-empty', 'engine-chips', 'btn-new-session', 'lbl-btn-new-session',
    'btn-import-history', 'lbl-btn-import-history',
    'resizer-sidebar', 'stage', 'agent-pane', 'session-header', 'session-status-dot', 'session-title',
    'session-branch-badge', 'session-branch-text', 'session-engine-badge', 'session-status-badge',
    'session-cwd', 'btn-header-diff', 'btn-header-stop',
    'center-empty', 'empty-hero-title', 'empty-hero-sub', 'empty-engine-cards', 'empty-repos-wrap',
    'lbl-recent-repos', 'empty-repo-chips', 'timeline', 'btn-scroll-bottom', 'pending-bar',
    'composer', 'composer-review-queue', 'composer-review-text', 'btn-clear-review-notes',
    'composer-suggest', 'composer-attachments', 'composer-input', 'btn-composer-add',
    'btn-composer-model', 'composer-mode-dot', 'composer-model-label', 'btn-composer-at',
    'btn-composer-slash', 'composer-hint', 'btn-stop', 'btn-send', 'composer-file-input',
    'resizer-inspector', 'inspector-pane', 'inspector-tabs', 'subtab-diff', 'lbl-subtab-diff', 'diff-count',
    'subtab-terminal', 'terminal-run-dot', 'lbl-subtab-terminal', 'subtab-files', 'lbl-subtab-files',
    'subtab-preview', 'lbl-subtab-preview',
    'panel-diff', 'panel-terminal', 'panel-files', 'files-filter', 'btn-refresh-files',
    'files-list', 'files-viewer', 'files-empty',
    'panel-preview', 'preview-url-form', 'preview-url', 'btn-preview-go', 'btn-preview-reload',
    'preview-viewport-switcher', 'btn-preview-external', 'preview-stage', 'preview-empty',
    'preview-empty-title', 'preview-empty-desc', 'btn-preview-start', 'preview-frame', 'preview-note',
    'mobile-nav', 'mnav-worktrees', 'lbl-mnav-worktrees', 'mnav-agent', 'lbl-mnav-agent',
    'mnav-diff', 'mnav-diff-badge', 'lbl-mnav-diff', 'mnav-terminal', 'mnav-terminal-dot', 'lbl-mnav-terminal',
    'new-session-modal', 'modal-title', 'btn-modal-close', 'new-session-form', 'lbl-modal-machine', 'modal-machine', 'modal-machine-label',
    'modal-repos-field', 'lbl-modal-repos', 'modal-repo-chips', 'lbl-modal-engine', 'modal-engines',
    'lbl-modal-model', 'modal-model', 'modal-model-label',
    'lbl-modal-cwd', 'btn-toggle-dir-browser', 'btn-toggle-manual-cwd', 'modal-selected-dir',
    'modal-dir-name', 'modal-dir-git-pill', 'modal-dir-path', 'dir-browser', 'dir-browser-roots',
    'btn-dir-up', 'dir-browser-crumb', 'btn-select-current-dir', 'dir-browser-filter', 'dir-browser-list',
    'modal-cwd', 'lbl-modal-worktree', 'modal-worktree', 'modal-branch',
    'lbl-modal-mode', 'modal-mode', 'modal-mode-label', 'lbl-modal-prompt', 'modal-prompt', 'modal-error',
    'btn-modal-cancel', 'btn-modal-create',
    'import-history-modal', 'import-modal-title', 'btn-import-close', 'import-engine-filter',
    'import-filter-all', 'import-filter-agy', 'import-filter-claude', 'btn-refresh-import',
    'import-search', 'import-history-list',
    'cmd-palette-modal', 'cmd-palette-input', 'cmd-palette-list', 'picker-root', 'toast-root',
  ];
  for (const id of ids) {
    const camel = id.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    els[camel] = document.getElementById(id);
  }
}

function wireEvents() {
  els.btnToggleSidebar.addEventListener('click', toggleSidebar);
  els.btnNewTab.addEventListener('click', () => openNewSessionModal());
  els.btnNewSession.addEventListener('click', () => openNewSessionModal());
  els.btnImportHistory.addEventListener('click', openImportHistoryModal);
  els.btnMobileNew.addEventListener('click', () => openNewSessionModal());
  els.btnMobileDrawer.addEventListener('click', () => {
    setMobilePanel(state.mobilePanel === 'worktrees' ? 'agent' : 'worktrees');
  });

  els.btnRefresh.addEventListener('click', () => refreshMachineData(state.selectedMachineId));
  els.btnTheme.addEventListener('click', toggleTheme);
  els.btnMobileTheme.addEventListener('click', toggleTheme);

  const flipLang = () => {
    state.lang = state.lang === 'zh' ? 'en' : 'zh';
    safeStorageSet('rokbot.orca.lang', state.lang);
    renderAll();
  };
  els.btnLang.addEventListener('click', flipLang);
  els.btnMobileLang.addEventListener('click', flipLang);

  els.machineSelect.addEventListener('click', () => {
    const eligible = state.machines.filter(hasCodingAgentsPlugin);
    const list = eligible.length > 0 ? eligible : state.machines;
    if (list.length === 0) return;
    openCustomPicker({
      title: t('modalMachine'),
      value: state.selectedMachineId,
      anchorEl: els.machineSelect,
      options: list.map(m => ({ value: m.machineId, label: m.label || m.machineId, sub: m.platform || '' })),
      onSelect: async mid => {
        if (!mid || mid === state.selectedMachineId) return;
        state.selectedMachineId = mid;
        state.selectedSessionId = null;
        state.openTabIds = [];
        await refreshMachineData(mid);
      },
    });
  });

  els.layoutSwitcher.addEventListener('click', e => {
    const btn = e.target.closest('.orca-seg-btn');
    if (btn?.dataset.layout) setLayout(btn.dataset.layout);
  });

  els.inspectorTabs.addEventListener('click', e => {
    const btn = e.target.closest('.orca-subtab');
    if (btn?.dataset.subtab) focusInspectorPanel(btn.dataset.subtab);
  });

  els.mobileNav.addEventListener('click', e => {
    const btn = e.target.closest('.orca-mnav-btn');
    if (btn?.dataset.tab) setMobilePanel(btn.dataset.tab);
  });

  els.statusFilters.addEventListener('click', e => {
    const pill = e.target.closest('.orca-filter-pill');
    if (!pill) return;
    state.filterStatus = pill.dataset.filter || 'all';
    renderSidebar();
  });

  els.sessionSearch.addEventListener('input', () => {
    state.searchQuery = els.sessionSearch.value;
    renderSidebar();
  });

  els.sessionCwd.addEventListener('click', async () => {
    const s = getSelectedSession();
    if (!s?.cwd) return;
    try {
      await navigator.clipboard?.writeText(s.cwd);
      showToast(`${t('copiedPath')}: ${s.cwd}`);
    } catch {}
  });
  els.btnHeaderDiff.addEventListener('click', () => focusInspectorPanel('diff'));
  els.btnHeaderStop.addEventListener('click', handleStopSession);

  els.btnClearReviewNotes.addEventListener('click', () => {
    if (state.selectedSessionId) {
      clearReviewNotes(state.selectedSessionId);
      renderAll();
    }
  });

  els.composer.addEventListener('submit', handleSendPrompt);
  els.composerInput.addEventListener('input', () => {
    if (state.selectedSessionId) state.drafts.set(state.selectedSessionId, els.composerInput.value);
    syncComposerActionButtons(getSelectedSession());
    syncComposerHeight();
    updateComposerSuggest();
  });
  els.composerInput.addEventListener('click', () => updateComposerSuggest());
  els.btnComposerAdd?.addEventListener('click', () => openComposerAddSheet(els.btnComposerAdd));
  els.btnComposerModel?.addEventListener('click', () => openEngineModelSheet(els.btnComposerModel));
  els.btnComposerAt?.addEventListener('click', () => triggerMentionInsert('@'));
  els.btnComposerSlash?.addEventListener('click', () => triggerMentionInsert('/'));
  els.composerFileInput?.addEventListener('change', async () => {
    await handleComposerFilesSelected(els.composerFileInput.files);
    els.composerFileInput.value = '';
  });
  els.timeline.addEventListener('scroll', updateScrollBottomBtn);
  els.btnScrollBottom.addEventListener('click', () => {
    state.userScrolledUp = false;
    els.timeline.scrollTo({ top: els.timeline.scrollHeight, behavior: 'smooth' });
    els.btnScrollBottom.hidden = true;
  });
  els.composerInput.addEventListener('keydown', e => {
    if (state.suggestState.open && state.suggestState.items.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.suggestState.activeIdx = (state.suggestState.activeIdx + 1) % state.suggestState.items.length;
        renderComposerSuggest();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.suggestState.activeIdx = (state.suggestState.activeIdx - 1 + state.suggestState.items.length) % state.suggestState.items.length;
        renderComposerSuggest();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applySuggestItem(state.suggestState.items[state.suggestState.activeIdx]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideComposerSuggest();
        return;
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      handleSendPrompt();
    }
  });
  els.btnStop.addEventListener('click', handleStopSession);

  // Files & Preview
  els.filesFilter.addEventListener('input', () => {
    state.filesFilter = els.filesFilter.value;
    renderInspector();
  });
  els.btnRefreshFiles.addEventListener('click', () => {
    if (state.selectedMachineId && state.selectedSessionId) {
      void loadWorkspaceFiles(state.selectedMachineId, state.selectedSessionId);
    }
  });
  els.previewUrlForm.addEventListener('submit', e => {
    e.preventDefault();
    const raw = els.previewUrl.value.trim();
    if (!raw) return;
    state.previewUrl = raw;
    state.previewActive = true;
    safeStorageSet('rokbot.orca.previewUrl', raw);
    els.previewFrame.src = raw;
    els.btnPreviewExternal.href = raw;
    renderPreviewPanel();
  });
  els.btnPreviewStart?.addEventListener('click', () => {
    const raw = els.previewUrl.value.trim() || state.previewUrl;
    if (!raw) return;
    state.previewUrl = raw;
    state.previewActive = true;
    els.previewFrame.src = raw;
    renderPreviewPanel();
  });
  els.btnPreviewReload.addEventListener('click', () => {
    state.previewActive = true;
    els.previewFrame.src = state.previewUrl;
    renderPreviewPanel();
  });
  els.previewViewportSwitcher.addEventListener('click', e => {
    const btn = e.target.closest('.orca-seg-btn');
    if (!btn?.dataset.vp) return;
    state.previewViewport = btn.dataset.vp;
    renderPreviewPanel();
  });

  // Modal & Folder Browser
  els.btnToggleDirBrowser.addEventListener('click', () => {
    state.dirBrowserOpen = !state.dirBrowserOpen;
    renderDirBrowser();
    if (state.dirBrowserOpen && !state.dirBrowserData) {
      const mid = state.modalMachineId || state.selectedMachineId;
      void loadDirBrowser(mid, '');
    }
  });
  els.btnToggleManualCwd.addEventListener('click', () => {
    state.manualCwdOpen = !state.manualCwdOpen;
    renderDirBrowser();
    if (state.manualCwdOpen) els.modalCwd.focus();
  });
  els.modalCwd.addEventListener('input', updateSelectedDirCard);
  els.btnDirUp.addEventListener('click', () => {
    const parent = state.dirBrowserData?.parentDir;
    const mid = state.modalMachineId || state.selectedMachineId;
    if (parent && mid) {
      state.dirBrowserFilter = '';
      els.dirBrowserFilter.value = '';
      void loadDirBrowser(mid, parent);
    }
  });
  els.btnSelectCurrentDir.addEventListener('click', () => {
    const data = state.dirBrowserData;
    if (data?.currentDir && data.canSelectCurrent) {
      selectModalDirectory(data.currentDir, data.currentIsGit);
    }
  });
  els.dirBrowserFilter.addEventListener('input', () => {
    state.dirBrowserFilter = els.dirBrowserFilter.value;
    renderDirBrowser();
  });
  els.modalWorktree.addEventListener('change', () => {
    els.modalBranch.hidden = !els.modalWorktree.checked;
  });
  els.modalMachine.addEventListener('click', () => {
    const eligible = state.machines.filter(hasCodingAgentsPlugin);
    const list = eligible.length > 0 ? eligible : state.machines;
    if (list.length === 0) return;
    openCustomPicker({
      title: t('modalMachine'),
      value: state.modalMachineId,
      anchorEl: els.modalMachine,
      options: list.map(m => ({ value: m.machineId, label: m.label || m.machineId, sub: m.platform || '' })),
      onSelect: mid => {
        state.modalMachineId = mid;
        syncModalPickerLabels();
        const engines = getEngines(mid).map(normalizeEngine);
        renderModalEngineCards(engines);
        if (state.dirBrowserOpen && mid) void loadDirBrowser(mid, '');
      },
    });
  });
  els.modalModel?.addEventListener('click', () => {
    const mid = state.modalMachineId || state.selectedMachineId;
    const catalog = getModelsForEngine(state.modalEngine, mid);
    const zh = state.lang === 'zh';
    openCustomPicker({
      title: zh ? '选择模型' : 'Choose Model',
      value: state.modalModel,
      anchorEl: els.modalModel,
      options: catalog.map(m => ({ value: m.id, label: zh ? m.zh : m.en, sub: zh ? m.descZh : m.descEn })),
      onSelect: modelId => {
        state.modalModel = modelId;
        syncModalPickerLabels();
      },
    });
  });
  els.modalMode.addEventListener('click', () => {
    const zh = state.lang === 'zh';
    openCustomPicker({
      title: t('modalMode'),
      value: state.modalMode,
      anchorEl: els.modalMode,
      options: PERMISSION_MODES.map(pm => ({ value: pm.value, label: zh ? pm.zh : pm.en })),
      onSelect: mode => {
        state.modalMode = mode;
        syncModalPickerLabels();
      },
    });
  });
  els.btnModalClose.addEventListener('click', () => { els.newSessionModal.hidden = true; });
  els.btnModalCancel.addEventListener('click', () => { els.newSessionModal.hidden = true; });
  els.newSessionModal.addEventListener('click', e => {
    if (e.target === els.newSessionModal) els.newSessionModal.hidden = true;
  });
  els.newSessionForm.addEventListener('submit', handleCreateSession);

  // Import Local History Modal
  els.btnImportClose.addEventListener('click', () => { els.importHistoryModal.hidden = true; });
  els.importHistoryModal.addEventListener('click', e => {
    if (e.target === els.importHistoryModal) els.importHistoryModal.hidden = true;
  });
  els.btnRefreshImport.addEventListener('click', () => void loadExternalSessions());
  els.importEngineFilter.addEventListener('click', e => {
    const btn = e.target.closest('.orca-seg-btn');
    if (!btn?.dataset.engine) return;
    state.importEngineFilter = btn.dataset.engine;
    renderImportHistoryList();
  });
  els.importSearch.addEventListener('input', () => {
    state.importSearch = els.importSearch.value;
    renderImportHistoryList();
  });

  // Command Palette & Shortcuts
  els.btnCmdPalette.addEventListener('click', openPalette);
  els.cmdPaletteModal.addEventListener('click', e => {
    if (e.target === els.cmdPaletteModal) closePalette();
  });
  els.cmdPaletteInput.addEventListener('input', () => {
    state.paletteActiveIndex = 0;
    renderPaletteList();
  });
  els.cmdPaletteInput.addEventListener('keydown', e => {
    const items = getPaletteItems(els.cmdPaletteInput.value);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.paletteActiveIndex = Math.min(Math.max(0, items.length - 1), state.paletteActiveIndex + 1);
      renderPaletteList();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      state.paletteActiveIndex = Math.max(0, state.paletteActiveIndex - 1);
      renderPaletteList();
    } else if (e.key === 'Enter' && items[state.paletteActiveIndex]) {
      e.preventDefault();
      closePalette();
      items[state.paletteActiveIndex].run();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePalette();
    }
  });

  window.addEventListener('keydown', e => {
    const modPressed = IS_MAC ? e.metaKey : e.ctrlKey;
    if (modPressed && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (state.paletteOpen) closePalette();
      else openPalette();
    } else if (modPressed && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      toggleSidebar();
    } else if (modPressed && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      openNewSessionModal();
    } else if (modPressed && !e.shiftKey && !e.altKey && ['1', '2', '3', '4', '5'].includes(e.key)) {
      const layouts = ['agent', 'split', 'diff', 'terminal', 'preview'];
      e.preventDefault();
      setLayout(layouts[Number(e.key) - 1]);
    } else if (e.key === 'Escape') {
      if (els.pickerRoot && !els.pickerRoot.hidden) closeCustomPicker();
      else if (state.suggestState.open) hideComposerSuggest();
      else if (state.paletteOpen) closePalette();
      else if (!els.importHistoryModal.hidden) els.importHistoryModal.hidden = true;
      else if (!els.newSessionModal.hidden) els.newSessionModal.hidden = true;
    }
  });

  if (typeof matchMedia === 'function') {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const onSystemScheme = ev => {
      window.__rokbotApplySystemTheme?.(ev.matches ? 'dark' : 'light');
    };
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onSystemScheme);
  }

  // Only re-render when horizontal width changes so mobile IME height changes never dismiss focus.
  let lastResizeWidth = window.innerWidth;
  window.addEventListener('resize', () => {
    const nextW = window.innerWidth;
    if (Math.abs(nextW - lastResizeWidth) >= 2) {
      lastResizeWidth = nextW;
      renderAll();
    }
  });
  wireResizers();
}

function bootstrap() {
  bindDomRefs();
  wireEvents();
  renderAll();
  connectEvents();
  void loadMachinesAndState();
}

document.addEventListener('DOMContentLoaded', bootstrap);

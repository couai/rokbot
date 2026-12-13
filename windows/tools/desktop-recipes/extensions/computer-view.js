
// Appended to the original 1.11.1 Computer settings module; d, RokRemoteRow, RokRemoteButton,
// RokRemoteTypeStyles and h are its section, row, button, type styles and JSX runtime. The Host page manages the Bot's computer.
function GrokRemoteDesktop() {
  return (0, h.jsx)(d, { anchorId: 'remote-desktop', title: grokText('远程桌面', 'Remote desktop'), children: (0, h.jsx)(RokRemoteRow, {
    anchorId: null, label: grokText('Bot 的运行环境', 'Where your Bot runs'), variant: 'card',
    children: (0, h.jsx)(RokRemoteButton, { onClick: () => window.localBot.openManagement(), size: 'md', style: RokRemoteTypeStyles.sm, type: 'button', variant: 'secondary', children: grokText('管理', 'Manage') }),
  }) });
}

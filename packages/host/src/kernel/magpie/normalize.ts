export function mapNpmToApiFormat(npm?: string | null): 'openai' | 'openai-responses' | 'anthropic' {
  const low = String(npm || '').toLowerCase();
  if (low.includes('anthropic')) return 'anthropic';
  if (low === '@ai-sdk/openai' || low.includes('openai-responses')) return 'openai-responses';
  return 'openai';
}

export function guessIconKey(providerId: string, pkgName?: string): string {
  const hay = `${providerId} ${pkgName || ''}`.toLowerCase();
  if (hay.includes('opencode') || hay.includes('zen')) return 'opencode';
  if (hay.includes('zcode')) return 'zcode';
  if (hay.includes('qoder') || hay.includes('qwenwork')) return 'qoder';
  if (hay.includes('devin')) return 'devin';
  if (hay.includes('factory')) return 'factory';
  if (hay.includes('commandcode')) return 'commandcode';
  if (hay.includes('mimo')) return 'mimo';
  if (hay.includes('zed')) return 'zed';
  if (hay.includes('grok')) return 'grok';
  if (hay.includes('kiro')) return 'kiro';
  if (hay.includes('workbuddy')) return 'workbuddy';
  if (hay.includes('cursor')) return 'cursor';
  if (hay.includes('trae')) return 'trae';
  if (hay.includes('claude') || hay.includes('anthropic')) return 'claude';
  if (hay.includes('gemini')) return 'gemini';
  if (hay.includes('qwen')) return 'qwen';
  if (hay.includes('deepseek')) return 'deepseek';
  if (hay.includes('copilot')) return 'githubcopilot';
  if (hay.includes('minimax')) return 'minimax';
  return 'custom-oauth';
}

export function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

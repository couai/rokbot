import fs from 'node:fs';
import path from 'node:path';

export function safeReadJson(filePath: string): unknown | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function safeReadText(filePath: string): string {
  try {
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

export function readMemoryDir(memoryDir: string): string {
  const parts: string[] = [];
  if (!fs.existsSync(memoryDir)) return '';
  const profile = safeReadText(path.join(memoryDir, 'profile.md')).trim();
  if (profile) parts.push(profile);
  const logDir = path.join(memoryDir, 'log');
  if (fs.existsSync(logDir)) {
    const files = fs
      .readdirSync(logDir)
      .filter((f) => f.endsWith('.md'))
      .sort();
    for (const f of files) {
      const content = safeReadText(path.join(logDir, f)).trim();
      if (content) parts.push(`## ${f}\n\n${content}`);
    }
  }
  return parts.join('\n\n').trim();
}

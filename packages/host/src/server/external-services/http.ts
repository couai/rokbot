export async function readErrorSnippet(resp: Response): Promise<string> {
  try {
    const raw = (await resp.text()).replace(/\s+/g, ' ').trim();
    return raw.slice(0, 200);
  } catch {
    return '';
  }
}

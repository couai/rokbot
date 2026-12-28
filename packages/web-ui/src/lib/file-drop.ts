const handledFileDropEvents = new WeakSet<Event>();

/** True when a drag DataTransfer carries files (works for DOMStringList or array `types`). */
export function hasDraggedFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  if (dt.files && dt.files.length > 0) return true;
  if (dt.types && Array.from(dt.types).includes('Files')) return true;
  if (dt.items) {
    for (let i = 0; i < dt.items.length; i += 1) {
      if (dt.items[i]?.kind === 'file') return true;
    }
  }
  return false;
}

/** Snapshot dropped File objects before the browser clears DataTransfer after dispatch. */
export function extractDroppedFiles(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return [];
  if (dt.files && dt.files.length > 0) {
    return Array.from(dt.files);
  }
  const out: File[] = [];
  if (dt.items) {
    for (let i = 0; i < dt.items.length; i += 1) {
      const item = dt.items[i];
      if (item?.kind === 'file') {
        const f = item.getAsFile();
        if (f) out.push(f);
      }
    }
  }
  return out;
}

/** Mark a native drop event as handled so ancestor drop targets skip duplicate uploads. */
export function markFileDropHandled(event: Event | null | undefined): void {
  if (event) handledFileDropEvents.add(event);
}

/** True when a descendant handler already processed this native drop event. */
export function isFileDropHandled(event: Event | null | undefined): boolean {
  return event ? handledFileDropEvents.has(event) : false;
}

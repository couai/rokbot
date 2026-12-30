(() => {
  let reqSeq = 0;
  const pending = new Map();
  let currentAgentId = null;

  function callHost(method, params) {
    return new Promise((resolve, reject) => {
      const id = `an-${++reqSeq}`;
      pending.set(id, { resolve, reject });
      window.parent.postMessage({ type: 'rokbot:plugin:request', id, method, params }, '*');
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('Bridge request timed out'));
        }
      }, 10000);
    });
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'rokbot:plugin:response' || !pending.has(data.id)) return;
    const entry = pending.get(data.id);
    pending.delete(data.id);
    if (data.ok) entry.resolve(data.result);
    else entry.reject(new Error(data.error || 'Unknown error'));
  });

  const listEl = document.getElementById('notes-list');
  const statusEl = document.getElementById('status');
  const scopeEl = document.getElementById('scope-label');
  const formEl = document.getElementById('note-form');
  const inputEl = document.getElementById('note-input');

  function stateOpts() {
    return currentAgentId ? { scope: 'agent', agentId: currentAgentId } : { scope: 'user' };
  }

  function render(items) {
    listEl.innerHTML = '';
    if (!Array.isArray(items) || items.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'notes-empty';
      empty.textContent = 'No notes yet.';
      listEl.appendChild(empty);
      return;
    }
    items.forEach((item, idx) => {
      const li = document.createElement('li');
      li.className = 'note-row';
      const span = document.createElement('span');
      span.textContent = typeof item === 'object' && item && item.text ? item.text : String(item);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Delete';
      btn.onclick = async () => {
        const next = items.filter((_, i) => i !== idx);
        await callHost('state.set', { key: 'notes', value: next, ...stateOpts() });
        render(next);
      };
      li.appendChild(span);
      li.appendChild(btn);
      listEl.appendChild(li);
    });
  }

  async function loadNotes() {
    statusEl.textContent = '';
    try {
      const ctx = await callHost('context.get', {});
      currentAgentId = ctx.agentId || null;
      scopeEl.textContent = currentAgentId ? `bot:${currentAgentId}` : 'user';
      const res = await callHost('state.get', { key: 'notes', ...stateOpts() });
      render(Array.isArray(res.value) ? res.value : []);
    } catch (err) {
      statusEl.textContent = err.message;
    }
  }

  formEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = '';
    try {
      const cur = await callHost('state.get', { key: 'notes', ...stateOpts() });
      const items = Array.isArray(cur.value) ? cur.value.slice() : [];
      items.push({ id: String(Date.now()), text, createdAtMs: Date.now() });
      await callHost('state.set', { key: 'notes', value: items.slice(-200), ...stateOpts() });
      render(items.slice(-200));
    } catch (err) {
      statusEl.textContent = err.message;
    }
  });

  loadNotes();
})();

export const COMPOSER_JS: string = `
  // Composer & Images
  $('selEngine').onchange = () => renderModelSelect();
  $('selModel').onchange = () => { $('inpCustomModel').style.display = $('selModel').value === '__custom__' ? 'inline-block' : 'none'; };
  function chosenModel(){
    const v = $('selModel').value;
    return v === '__custom__' ? $('inpCustomModel').value.trim() : v;
  }
  function addImageFile(file){
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      state.pendingImages.push({ name: file.name, mimeType: file.type, dataBase64: dataUrl, previewUrl: dataUrl });
      renderImages();
    };
    reader.readAsDataURL(file);
  }
  $('imgFileInput').onchange = (e) => { for (const f of e.target.files || []) addImageFile(f); e.target.value = ''; };
  $('promptInput').onpaste = (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const it of items) { if (it.type.startsWith('image/')) addImageFile(it.getAsFile()); }
  };
  $('imgPreview').onclick = (e) => {
    const rm = e.target.closest('[data-rm-img]');
    if (rm) { state.pendingImages.splice(parseInt(rm.dataset.rmImg, 10), 1); renderImages(); }
  };

  async function sendTurn(){
    const t = activeThread();
    if (!t) return;
    const prompt = $('promptInput').value.trim();
    const images = state.pendingImages.map((i) => ({ name: i.name, mimeType: i.mimeType, dataBase64: i.dataBase64 }));
    if (!prompt && !images.length) return;
    $('promptInput').value = '';
    state.pendingImages = [];
    renderImages();
    try {
      await req('/api/threads/' + encodeURIComponent(t.id) + '/turns', {
        method: 'POST',
        body: JSON.stringify({
          prompt,
          images,
          engine: $('selEngine').value,
          model: chosenModel() || undefined,
          effort: $('selEffort').value || undefined,
          permissionMode: $('selMode').value,
        }),
      });
    } catch (err) {
      $('promptInput').value = prompt;
      toast(err.message, true);
    }
  }
  $('btnSend').onclick = () => void sendTurn();
  $('promptInput').onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void sendTurn(); } };
  $('btnStop').onclick = async () => {
    if (!activeThread()) return;
    try { await req('/api/threads/' + encodeURIComponent(activeThread().id) + '/interrupt', { method: 'POST' }); } catch (err) { toast(err.message, true); }
  };
`;

// Painel admin → 🔧 Frisos: a memória do aviso "Para-brisas sem friso".
// Um NÃO GASTA memoriza o eurocode; aqui corrige-se um engano (passa a
// "Precisa friso" e o aviso volta a perguntar) ou o contrário.
(function () {
  const API = '/.netlify/functions/friso-check';
  let loaded = false;
  let rows = [];

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  function fmtWhen(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('pt-PT', { timeZone: 'Europe/Lisbon', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  async function call(method, body, query) {
    const res = await authClient.authenticatedFetch(API + (query || ''), {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    try { return await res.json(); } catch (_e) { return { success: false, error: `Erro do servidor (${res.status})` }; }
  }

  async function load() {
    const tbody = document.getElementById('frisosTableBody');
    if (!tbody) return;
    tbody.innerHTML = '<tr><td colspan="6" class="loading">A carregar...</td></tr>';
    const data = await call('GET', null, '?action=eurocodes');
    if (!data.success) {
      tbody.innerHTML = `<tr><td colspan="6" class="loading">${esc(data.error || 'Erro ao carregar')}</td></tr>`;
      return;
    }
    loaded = true;
    rows = data.eurocodes || [];
    render();
  }

  function render() {
    const tbody = document.getElementById('frisosTableBody');
    if (!tbody || !loaded) return;
    const q = (document.getElementById('fxSearch')?.value || '').trim().toLowerCase();
    const filter = document.getElementById('fxFilter')?.value || 'all';
    const list = rows.filter(r => {
      if (filter === 'nao' && r.needs_friso) return false;
      if (filter === 'sim' && !r.needs_friso) return false;
      if (!q) return true;
      return [r.eurocode, r.code_key, r.car, r.plate, r.portal_name, r.n_obra, r.decided_by]
        .some(v => String(v || '').toLowerCase().includes(q));
    });
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="loading">Ainda não há eurocodes memorizados. Aparecem aqui quando uma equipa responde ao aviso das 13h.</td></tr>';
      return;
    }
    if (!list.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="loading">Nenhum eurocode corresponde à pesquisa.</td></tr>';
      return;
    }
    tbody.innerHTML = list.map(r => {
      const key = esc(r.code_key);
      const changed = r.changed_at
        ? `<div class="fx-small">corrigido por ${esc(r.changed_by || '—')} · ${fmtWhen(r.changed_at)}</div>` : '';
      return `
      <tr>
        <td><span class="fx-code">${esc(r.eurocode)}</span></td>
        <td>${r.needs_friso
          ? '<span class="fx-badge sim">🔧 Precisa friso</span>'
          : '<span class="fx-badge nao">✓ Não gasta</span>'}${changed}</td>
        <td>${esc(r.car || '—')}
          <div class="fx-small">${[r.plate, r.n_obra ? `FS ${r.n_obra}` : '', r.portal_name].filter(Boolean).map(esc).join(' · ')}</div></td>
        <td>${esc(r.decided_by || '—')}<div class="fx-small">${fmtWhen(r.decided_at)}</div></td>
        <td style="text-align:center">${Number(r.times) || 1}</td>
        <td>${r.needs_friso
          ? `<button type="button" class="btn-secondary fx-btn" onclick="frisosAdmin.set('${key}', false)" title="Memorizar que este para-brisas não gasta friso">✓ Passar a não gasta</button>`
          : `<button type="button" class="btn-danger fx-btn" onclick="frisosAdmin.set('${key}', true)" title="Foi engano: este para-brisas gasta friso e volta a ser perguntado">🔧 Passar a precisa friso</button>`}</td>
      </tr>`;
    }).join('');
  }

  async function set(codeKey, needsFriso) {
    const r = rows.find(x => x.code_key === codeKey);
    const label = r ? r.eurocode : codeKey;
    const question = needsFriso
      ? `Passar ${label} a "Precisa friso"?\nAs FS com este para-brisas voltam a aparecer no aviso das 13h.`
      : `Passar ${label} a "Não gasta friso"?\nAs FS com este para-brisas deixam de aparecer no aviso das 13h.`;
    if (!confirm(question)) return;
    const data = await call('POST', { action: 'eurocode', code_key: codeKey, needs_friso: needsFriso });
    if (!data.success) { showToast(data.error || 'Não foi possível guardar', 'error'); return; }
    showToast(needsFriso ? `${label}: precisa friso` : `${label}: não gasta friso`, 'success');
    load();
  }

  document.querySelectorAll('.nav-tab[data-tab="frisos"]').forEach(tab => {
    tab.addEventListener('click', () => { if (!loaded) load(); });
  });

  window.frisosAdmin = { load, render, set };
})();

// Painel admin → 🤝 Clientes: contas da EG Agenda - Cliente (Mycar)
(function () {
  const API = '/.netlify/functions/cliente';
  let loaded = false;

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  function fmtWhen(value) {
    if (!value) return '<span style="color:#9ca3af">nunca</span>';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('pt-PT', { timeZone: 'Europe/Lisbon', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  async function call(method, body, query) {
    const res = await authClient.authenticatedFetch(API + (query || ''), {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json;
    try { json = await res.json(); } catch (_e) { json = { success: false, error: `Erro do servidor (${res.status})` }; }
    return json;
  }

  async function load() {
    const tbody = document.getElementById('clientsTableBody');
    if (!tbody) return;
    tbody.innerHTML = '<tr><td colspan="6" class="loading">A carregar...</td></tr>';
    const data = await call('GET', null, '?action=accounts');
    if (!data.success) {
      tbody.innerHTML = `<tr><td colspan="6" class="loading">${esc(data.error || 'Erro ao carregar')}</td></tr>`;
      return;
    }
    loaded = true;
    if (data.registerUrl) document.getElementById('clRegisterUrl').value = data.registerUrl;
    if (data.domains?.length) document.getElementById('clDomains').textContent = ' de ' + data.domains.map(d => '@' + d).join(' ou ');

    const accounts = data.accounts || [];
    if (!accounts.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="loading">Ainda ninguém pediu acesso. Envie o link acima aos colaboradores da Mycar.</td></tr>';
      return;
    }
    tbody.innerHTML = accounts.map(a => `
      <tr>
        <td><strong>${esc(a.name || a.username)}</strong>${a.name ? `<div style="font-size:12px;color:#6b7280">${esc(a.username)}</div>` : ''}
          ${a.created_by ? `<div style="font-size:11px;color:#6b7280">criado por ${esc(a.created_by)}</div>` : ''}</td>
        <td>${a.email ? `<a href="mailto:${esc(a.email)}">${esc(a.email)}</a>` : '—'}</td>
        <td>${fmtWhen(a.created_at)}</td>
        <td>${fmtWhen(a.last_login)}</td>
        <td style="text-align:center">${Number(a.logins_30d) || 0}</td>
        <td style="white-space:nowrap">
          <button type="button" class="btn-primary cl-btn" onclick="clientsAdmin.generate(${Number(a.id)}, '${esc(a.email || a.username)}')" title="Gera uma password nova e mostra-a aqui, para a transmitir">👁️ Gerar password</button>
          <button type="button" class="btn-secondary cl-btn" onclick="clientsAdmin.reset(${Number(a.id)}, '${esc(a.email)}')" title="Gera uma password nova e envia-a por email">📧 Enviar por email</button>
          <button type="button" class="btn-danger cl-btn" onclick="clientsAdmin.remove(${Number(a.id)}, '${esc(a.email || a.username)}')">🗑️ Apagar</button>
        </td>
      </tr>`).join('');
  }

  function openCreate() {
    document.getElementById('clientCreateForm').reset();
    openModal('clientCreateModal');
    setTimeout(() => document.getElementById('clName').focus(), 50);
  }

  async function create(e) {
    e.preventDefault();
    const btn = document.getElementById('clCreateBtn');
    btn.disabled = true;
    const data = await call('POST', {
      action: 'admin-create',
      name: document.getElementById('clName').value,
      email: document.getElementById('clEmail').value,
    });
    btn.disabled = false;
    if (!data.success) { showToast(data.error || 'Não foi possível criar o acesso', 'error'); return; }
    closeModal('clientCreateModal');
    showToast(data.message || 'Acesso criado', 'success');
    load();
  }

  async function reset(id, email) {
    if (!confirm(`Enviar uma nova password para ${email}?\nA password atual deixa de funcionar.`)) return;
    const data = await call('POST', { action: 'admin-reset', user_id: id });
    showToast(data.success ? data.message : (data.error || 'Erro'), data.success ? 'success' : 'error');
  }

  async function generate(id, label) {
    if (!confirm(`Gerar uma nova password para ${label}?\nA password atual deixa de funcionar. A nova aparece aqui para a transmitir (não vai por email).`)) return;
    const data = await call('POST', { action: 'admin-reset', user_id: id, show: true });
    if (!data.success || !data.password) { showToast(data.error || 'Não foi possível gerar a password', 'error'); return; }
    document.getElementById('clPwEmail').textContent = data.email || label;
    document.getElementById('clPwValue').value = data.password;
    document.getElementById('clPwLink').value = (document.getElementById('clRegisterUrl').value || '').replace(/\?registo$/, '');
    openModal('clientPasswordModal');
    setTimeout(() => document.getElementById('clPwValue').select(), 50);
  }

  async function copyText(id) {
    const input = document.getElementById(id);
    try {
      await navigator.clipboard.writeText(input.value);
    } catch (_e) {
      input.select();
      document.execCommand('copy');
    }
    showToast('Copiado', 'success');
  }

  function copyMessage() {
    const email = document.getElementById('clPwEmail').textContent;
    const pw = document.getElementById('clPwValue').value;
    const link = document.getElementById('clPwLink').value;
    const msg = `EG Agenda - Cliente\nEndereço: ${link}\nEmail: ${email}\nPassword: ${pw}`;
    const tmp = document.createElement('textarea');
    tmp.value = msg; document.body.appendChild(tmp);
    (navigator.clipboard ? navigator.clipboard.writeText(msg) : Promise.reject())
      .catch(() => { tmp.select(); document.execCommand('copy'); })
      .finally(() => { tmp.remove(); showToast('Mensagem copiada', 'success'); });
  }

  async function remove(id, label) {
    if (!confirm(`Apagar o acesso de ${label}?\nDeixa de conseguir entrar. Não dá para desfazer.`)) return;
    const data = await call('POST', { action: 'admin-delete', user_id: id });
    showToast(data.success ? 'Acesso apagado' : (data.error || 'Erro'), data.success ? 'success' : 'error');
    if (data.success) load();
  }

  async function copyLink() {
    const input = document.getElementById('clRegisterUrl');
    try {
      await navigator.clipboard.writeText(input.value);
    } catch (_e) {
      input.select();
      document.execCommand('copy');
    }
    showToast('Link copiado', 'success');
  }

  document.querySelectorAll('.nav-tab[data-tab="clients"]').forEach(tab => {
    tab.addEventListener('click', () => { if (!loaded) load(); });
  });

  window.clientsAdmin = { load, openCreate, create, reset, generate, copyText, copyMessage, remove, copyLink };
})();

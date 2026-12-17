// admin-script.js
// Script principal do painel administrativo

// ===== VERIFICAR AUTENTICAÇÃO =====
(async () => {
  if (!authClient.isAuthenticated()) {
    window.location.href = '/login.html';
    return;
  }

  const result = await authClient.verifyAuth();
  const user = authClient.getUser();
  
  if (!result.success || (user.role !== 'admin' && user.role !== 'coordenador')) {
    alert('Acesso negado');
    authClient.logout();
    window.location.href = '/login.html';
    return;
  }

  // Mostrar nome do utilizador
  document.getElementById('userInfo').textContent = user.username;

  // Coordenador: esconder todas as tabs admin-only e activar relatórios
  if (user.role === 'coordenador') {
    document.getElementById('userInfo').textContent = user.username + ' (Coord.)';
    document.querySelectorAll('.admin-only-tab').forEach(btn => {
      btn.style.display = 'none';
      const content = document.getElementById(btn.dataset.tab + 'Tab');
      if (content) content.style.display = 'none';
    });
    document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
    const rTab = document.querySelector('.nav-tab[data-tab="reports"]');
    const rContent = document.getElementById('reportsTab');
    if (rTab) rTab.classList.add('active');
    if (rContent) rContent.classList.add('active');
    // Título do painel
    const h1 = document.querySelector('.admin-header h1');
    if (h1) h1.textContent = 'Painel de Coordenação';
    // Fazer tabs wrapping para que todos os 4 fiquem visíveis em mobile sem scroll
    const adminNav = document.querySelector('.admin-nav');
    if (adminNav) {
      adminNav.style.flexWrap = 'wrap';
      adminNav.style.padding = '0 8px';
    }
  }

  // Admin: carregar dados iniciais
  if (user.role === 'admin') {
    loadPortals();
    loadUsers();
  } else {
    // Coordenador: carregar só portais para o select de relatórios
    loadPortalsForReports();
  }
})();

// ===== LOGOUT =====
document.getElementById('logoutBtn').addEventListener('click', () => {
  authClient.logout();
  window.location.href = '/login.html';
});

// ===== NAVEGAÇÃO ENTRE TABS =====
const navTabs = document.querySelectorAll('.nav-tab');
const tabContents = document.querySelectorAll('.tab-content');

navTabs.forEach(tab => {
  tab.addEventListener('click', () => {
    const targetTab = tab.dataset.tab;
    
    // Remover active de todos
    navTabs.forEach(t => t.classList.remove('active'));
    tabContents.forEach(c => c.classList.remove('active'));
    
    // Adicionar active ao selecionado
    tab.classList.add('active');
    document.getElementById(`${targetTab}Tab`).classList.add('active');
  });
});

// ===== CARREGAR PORTAIS PARA RELATÓRIOS (coordenador) =====
async function loadPortalsForReports() {
  const user = authClient.getUser();

  // Mês atual por omissão (a tab é ativada programaticamente, initReportFilters não corre)
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
  const fromEl = document.getElementById('reportFrom');
  const toEl = document.getElementById('reportTo');
  if (fromEl && !fromEl.value) fromEl.value = ym;
  if (toEl && !toEl.value) toEl.value = ym;
  const seen = new Set();
  const list = [];
  const add = (arr) => {
    if (!arr?.length) return;
    arr.forEach(p => { if (p?.id && !seen.has(p.id)) { seen.add(p.id); list.push(p); } });
  };

  add(user.portals);
  if (user.portal?.id) add([user.portal]);
  add(user.consultablePortals);

  // Fallback: DB query via API (covers cases where JWT cache is incomplete)
  if (!list.length) {
    try {
      const res = await authClient.authenticatedFetch('/.netlify/functions/glass-reception?list_portals=true');
      const data = await res.json();
      if (data.success && data.data?.length) data.data.forEach(p => list.push(p));
    } catch (_) {}
  }

  if (!list.length) {
    const sel = document.getElementById('reportPortal');
    if (sel) sel.innerHTML = '<option value="">⚠️ Sem portais atribuídos</option>';
    console.warn('loadPortalsForReports: nenhum portal encontrado', {
      portals: user.portals, portal: user.portal, consultable: user.consultablePortals
    });
    return;
  }
  portals = list;
  window._adminPortals = list;
  populateReportPortalSelect(list);
}

function populateReportPortalSelect(portalList) {
  const sel = document.getElementById('reportPortal');
  if (!sel) return;
  sel.innerHTML = '<option value="">Selecionar portal</option>' +
    portalList.map(p => `<option value="${p.id}">${p.name}</option>`).join('');
  // Pré-selecionar quando só existe um portal
  if (portalList.length === 1) sel.value = String(portalList[0].id);
}

// ===== GESTÃO DE PORTAIS =====
let portals = [];
let editingPortalId = null;

async function loadPortals() {
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/portals');
    const data = await response.json();
    
    if (data.success) {
      portals = data.data;
      window._adminPortals = portals; // para relatórios
      renderPortals();
      updatePortalSelect(); // Atualizar dropdown de portais no formulário de utilizadores
    } else {
      showToast('Erro ao carregar portais', 'error');
    }
  } catch (error) {
    console.error('Erro ao carregar portais:', error);
    showToast('Erro ao carregar portais', 'error');
  }
}

function renderPortals() {
  const tbody = document.getElementById('portalsTableBody');
  
  if (portals.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="loading">Nenhum portal criado</td></tr>';
    return;
  }

  const sorted = [...portals].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt'));
  
  tbody.innerHTML = sorted.map(portal => {
    const lastImport = portal.last_import_at
      ? new Date(portal.last_import_at).toLocaleString('pt-PT', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' })
      : '<span style="color:#9ca3af">—</span>';
    const typeLabel = portal.portal_type === 'loja'
      ? '<span style="background:#f0fdf4;color:#16a34a;padding:2px 8px;border-radius:4px;font-size:12px;">Loja</span>'
      : portal.portal_type === 'pesados'
      ? '<span style="background:#fff7ed;color:#c2410c;padding:2px 8px;border-radius:4px;font-size:12px;">Pesados</span>'
      : portal.portal_type === 'recalibra'
      ? '<span style="background:#f5f3ff;color:#7c3aed;padding:2px 8px;border-radius:4px;font-size:12px;">Recalibra</span>'
      : '<span style="background:#eff6ff;color:#2563eb;padding:2px 8px;border-radius:4px;font-size:12px;">SM</span>';
    const poweringBadge = portal.powering_loja_id
      ? `<span title="PoweringEG #${portal.powering_loja_id}" style="background:#f5f3ff;color:#7c3aed;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600;margin-left:4px;">⚡ EG</span>`
      : '';
    const plateBadge = portal.vehicle_plate
      ? `<span style="display:inline-flex;align-items:stretch;border:2px solid #374151;border-radius:4px;overflow:hidden;font-family:monospace;font-size:12px;font-weight:700;letter-spacing:1px;"><span style="background:#003399;color:#fff;font-size:10px;padding:2px 4px;display:flex;align-items:center;">P</span><span style="background:#fff;color:#111;padding:2px 6px;display:flex;align-items:center;">${portal.vehicle_plate}</span></span>`
      : '<span style="color:#9ca3af">—</span>';
    return `
    <tr>
      <td><strong>${portal.name}</strong> ${typeLabel}${poweringBadge}</td>
      <td>${portal.departure_address}</td>
      <td>${portal.nmdos_code || '<span style="color:#9ca3af">—</span>'}</td>
      <td>${plateBadge}</td>
      <td>${portal.service_count || 0}</td>
      <td>${lastImport}</td>
      <td class="table-actions">
        <button class="btn-edit" onclick="editPortal(${portal.id})">Editar</button>
        <button class="btn-danger" onclick="deletePortal(${portal.id})">Eliminar</button>
      </td>
    </tr>
  `}).join('');
}

// Paleta de cores para localidades
const colorPalette = [
  '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6',
  '#ec4899', '#14b8a6', '#f97316', '#06b6d4', '#84cc16',
  '#6366f1', '#a855f7', '#f43f5e', '#22c55e', '#eab308'
];
let colorIndex = 0;

// ===== CÓDIGOS NMDOS =====
// Fichas de serviço móvel: nomes próprios, não seguem numeração.
const NMDOS_CODES_SMOVEL = [
  "Ficha S.Movel 1-Porto","Ficha S.Movel 2-Braga","Ficha S.Movel 3-Camarate",
  "Ficha S.Movel 5-Setubal","Ficha S.Movel 6-Coimbra","Ficha S.Movel 7-Leiria",
  "Ficha S.Movel-Rep.Coimbr","Ficha S.Movel-Rep.Leiria","Ficha S.Movel-Rep.Lisboa",
  "Ficha S.Movel-Rep.Minho","Ficha S.Movel-Rep.Porto"
];

// Armazéns: a gama completa 01–97, gerada.
// Isto era uma lista escrita à mão, tirada de um Excel de certa altura, e
// faltavam-lhe 25 códigos. De cada vez que um armazém em falta era preciso,
// ficava impossível atribuí-lo sem editar o código e fazer deploy — aconteceu
// com o 59 (#596) e com o 33.
// Oferecer a gama toda não tem custo: quem manda na importação é o Excel, um
// código que não exista por lá simplesmente não corresponde a nenhuma linha,
// e os já usados continuam a aparecer marcados como "(já atribuído)".
const NMDOS_ARMAZEM_MAX = 97;

const NMDOS_CODES = [
  ...NMDOS_CODES_SMOVEL,
  ...Array.from(
    { length: NMDOS_ARMAZEM_MAX },
    (_, i) => `Ficha Servico ${String(i + 1).padStart(2, '0')}`
  )
];

// ===== POWERING EG — Lojas =====
let _poweringLojasCache = null;
let _poweringLojasLoading = null;

async function loadPoweringLojas() {
  if (_poweringLojasCache) return _poweringLojasCache;
  if (_poweringLojasLoading) return _poweringLojasLoading;

  _poweringLojasLoading = (async () => {
    try {
      const resp = await authClient.authenticatedFetch('/.netlify/functions/powering-kpis?action=lojas');
      const data = await resp.json();
      const lojas = Array.isArray(data?.lojas) ? data.lojas : [];
      _poweringLojasCache = lojas.sort((a, b) => (a.nome || '').localeCompare(b.nome || '', 'pt'));
      return _poweringLojasCache;
    } catch (e) {
      console.warn('Erro ao carregar lojas PoweringEG:', e);
      return [];
    } finally {
      _poweringLojasLoading = null;
    }
  })();

  return _poweringLojasLoading;
}

async function populatePoweringLojaSelect(selectedId = null) {
  const select = document.getElementById('portalPoweringLoja');
  const hint = document.getElementById('portalPoweringHint');
  if (!select) return;

  select.innerHTML = '<option value="">-- Sem associação PoweringEG --</option>';
  if (hint) hint.textContent = 'A carregar lojas do PoweringEG...';

  const lojas = await loadPoweringLojas();

  if (!lojas.length) {
    if (hint) hint.textContent = '⚠️ Nenhuma loja PoweringEG disponível';
    return;
  }

  // Lista de IDs já usados por outros portais
  const usedIds = new Set(
    portals
      .filter(p => p.powering_loja_id && p.id !== editingPortalId)
      .map(p => parseInt(p.powering_loja_id))
  );

  lojas.forEach(loja => {
    const opt = document.createElement('option');
    opt.value = loja.id;
    const numero = loja.numeroLoja ? ` (#${loja.numeroLoja})` : '';
    opt.textContent = `${loja.nome}${numero}`;
    if (usedIds.has(parseInt(loja.id))) {
      opt.disabled = true;
      opt.textContent += ' (já atribuída)';
    }
    select.appendChild(opt);
  });

  if (selectedId) {
    select.value = String(selectedId);
  }

  if (hint) hint.textContent = `${lojas.length} lojas disponíveis no PoweringEG`;
}

function populateNmdosSelect() {
  const select = document.getElementById('portalNmdos');
  if (!select) return;
  // Manter a primeira opção (vazia)
  select.innerHTML = '<option value="">-- Sem código atribuído --</option>';
  // Obter códigos já usados por outros portais
  const usedCodes = new Set(portals.filter(p => p.nmdos_code && p.id !== editingPortalId).map(p => p.nmdos_code));
  NMDOS_CODES.forEach(code => {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = code;
    if (usedCodes.has(code)) {
      opt.disabled = true;
      opt.textContent += ' (já atribuído)';
    }
    select.appendChild(opt);
  });
}

function togglePortalTypeFields() {
  const type = document.getElementById('portalType').value;
  const localitiesSection = document.getElementById('localitiesSection');
  if (localitiesSection) {
    localitiesSection.style.display = type === 'loja' ? 'none' : 'block';
  }
  const vpSection = document.getElementById('vehiclePlateSection');
  if (vpSection) {
    vpSection.style.display = (type === 'sm' || type === 'pesados') ? 'block' : 'none';
  }
}

// Gestão de localidades - REMOVIDO (308 concelhos automáticos no frontend)
let localitiesData = [];

document.getElementById('addPortalBtn').addEventListener('click', () => {
  editingPortalId = null;
  document.getElementById('portalModalTitle').textContent = 'Novo Portal';
  document.getElementById('portalForm').reset();
  document.getElementById('portalType').value = 'sm';

  populateNmdosSelect();
  populatePoweringLojaSelect(null);
  togglePortalTypeFields();
  document.getElementById('portalReportEmails').value = '';
  document.getElementById('reportEmailsActions').style.display = 'none';

  openModal('portalModal');
});

// ===== Relatório semanal (atividade + almoços) =====
async function previewWeeklyReport() {
  if (!editingPortalId) return;
  try {
    const res = await authClient.authenticatedFetch(`/.netlify/functions/weekly-report?portal_id=${editingPortalId}`);
    const data = await res.json();
    if (!data.success) { showToast(data.error || 'Erro ao gerar o relatório', 'error'); return; }
    const win = window.open('', '_blank');
    if (!win) { showToast('O browser bloqueou a janela de pré-visualização', 'error'); return; }
    win.document.open();
    win.document.write(data.html);
    win.document.close();
  } catch (error) {
    console.error('Erro na pré-visualização:', error);
    showToast('Erro ao gerar o relatório', 'error');
  }
}

// Gestores de zona do PoweringEG como responsáveis do relatório semanal
async function openGestoresImport() {
  const body = document.getElementById('gestoresImportBody');
  const saveBtn = document.getElementById('gestoresImportSave');
  body.innerHTML = '<p style="color:#64748b;">A ler o PoweringEG…</p>';
  saveBtn.disabled = true;
  openModal('gestoresImportModal');
  try {
    const res = await authClient.authenticatedFetch('/.netlify/functions/weekly-report?action=gestores');
    const data = await res.json();
    if (!data.success) { body.innerHTML = `<p style="color:#dc2626;">${escapeUserHtml(data.error || 'Erro')}</p>`; return; }
    const rows = data.plan.map(p => {
      const origem = p.origem === 'loja_principal' ? ' <small style="color:#64748b;">(da loja principal)</small>' : '';
      const gestores = p.gestores.length
        ? p.gestores.map(g => `${escapeUserHtml(g.nome)} &lt;${escapeUserHtml(g.email)}&gt;`).join('<br>') + origem
        : `<span style="color:#b45309;">${escapeUserHtml(p.motivo || '—')}</span>`;
      const atuais = p.atuais.length ? p.atuais.map(escapeUserHtml).join('<br>') : '<span style="color:#94a3b8;">—</span>';
      const estado = p.alterado ? '' : (p.gestores.length ? '<small style="color:#16a34a;">já está</small>' : '');
      return `<tr>
        <td style="padding:6px;"><input type="checkbox" class="gi-check" value="${p.portal_id}" ${p.alterado ? 'checked' : 'disabled'}></td>
        <td style="padding:6px;font-weight:600;">${escapeUserHtml(p.portal)}${p.loja ? `<br><small style="color:#64748b;">${escapeUserHtml(p.loja)}</small>` : ''}</td>
        <td style="padding:6px;font-size:13px;">${gestores}</td>
        <td style="padding:6px;font-size:13px;">${atuais} ${estado}</td>
      </tr>`;
    }).join('');
    body.innerHTML = `<table class="data-table" style="width:100%;">
      <thead><tr><th></th><th>Portal</th><th>Gestores no PoweringEG</th><th>Responsáveis atuais</th></tr></thead>
      <tbody>${rows}</tbody></table>`;
    const update = () => { saveBtn.disabled = !body.querySelector('.gi-check:checked'); };
    body.querySelectorAll('.gi-check').forEach(c => c.addEventListener('change', update));
    update();
  } catch (error) {
    console.error('Erro ao ler gestores:', error);
    body.innerHTML = '<p style="color:#dc2626;">Não foi possível ler os gestores do PoweringEG.</p>';
  }
}

async function saveGestoresImport() {
  const ids = [...document.querySelectorAll('#gestoresImportBody .gi-check:checked')].map(c => Number(c.value));
  if (!ids.length) return;
  const saveBtn = document.getElementById('gestoresImportSave');
  saveBtn.disabled = true;
  try {
    const res = await authClient.authenticatedFetch('/.netlify/functions/weekly-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'gestores', portal_ids: ids })
    });
    const data = await res.json();
    if (!data.success) { showToast(data.error || 'Não foi possível gravar', 'error'); saveBtn.disabled = false; return; }
    showToast(`Responsáveis atualizados em ${data.updated.length} portal(is)`, 'success');
    closeModal('gestoresImportModal');
    loadPortals();
  } catch (error) {
    console.error('Erro ao gravar gestores:', error);
    showToast('Não foi possível gravar', 'error');
    saveBtn.disabled = false;
  }
}

async function sendWeeklyReportNow() {
  if (!editingPortalId) return;
  const typed = document.getElementById('portalReportEmails').value.trim();
  const portal = portals.find(p => p.id === editingPortalId);
  const saved = (portal?.report_emails || []).join(', ');
  if (typed !== saved) {
    showToast('Guarde primeiro o portal com os emails novos', 'error');
    return;
  }
  if (!saved) { showToast('Indique pelo menos um email', 'error'); return; }
  if (!confirm(`Enviar já o relatório da última semana (sábado a sexta) para:\n${saved}?`)) return;
  try {
    const res = await authClient.authenticatedFetch('/.netlify/functions/weekly-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ portal_id: editingPortalId })
    });
    const data = await res.json();
    if (data.success) showToast(`Relatório enviado para ${data.recipients.join(', ')}`, 'success');
    else showToast(data.error || 'Não foi possível enviar', 'error');
  } catch (error) {
    console.error('Erro ao enviar relatório:', error);
    showToast('Não foi possível enviar', 'error');
  }
}

function editPortal(id) {
  const portal = portals.find(p => p.id === id);
  if (!portal) return;

  editingPortalId = id;
  document.getElementById('portalModalTitle').textContent = 'Editar Portal';
  document.getElementById('portalName').value = portal.name;
  document.getElementById('portalAddress').value = portal.departure_address;
  document.getElementById('portalType').value = portal.portal_type || 'sm';
  document.getElementById('portalVehiclePlate').value = portal.vehicle_plate || '';

  populateNmdosSelect();
  document.getElementById('portalNmdos').value = portal.nmdos_code || '';
  populatePoweringLojaSelect(portal.powering_loja_id || null);
  togglePortalTypeFields();
  document.getElementById('portalReportEmails').value = (portal.report_emails || []).join(', ');
  document.getElementById('reportEmailsActions').style.display = 'flex';

  openModal('portalModal');
}

async function deletePortal(id) {
  const portal = portals.find(p => p.id === id);
  if (!portal) return;
  
  if (!confirm(`Tem a certeza que deseja eliminar o portal "${portal.name}"?`)) {
    return;
  }
  
  try {
    const response = await authClient.authenticatedFetch(`/.netlify/functions/portals/${id}`, {
      method: 'DELETE'
    });
    
    const data = await response.json();
    
    if (data.success) {
      showToast('Portal eliminado com sucesso', 'success');
      loadPortals();
    } else {
      showToast(data.error || 'Erro ao eliminar portal', 'error');
    }
  } catch (error) {
    console.error('Erro ao eliminar portal:', error);
    showToast('Erro ao eliminar portal', 'error');
  }
}

document.getElementById('portalForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  
  const name = document.getElementById('portalName').value.trim();
  const address = document.getElementById('portalAddress').value.trim();
  const portalType = document.getElementById('portalType').value;
  
  const portalData = {
    id: editingPortalId || undefined,
    name,
    departure_address: address,
    localities: {},
    nmdos_code: document.getElementById('portalNmdos').value || null,
    powering_loja_id: document.getElementById('portalPoweringLoja')?.value || null,
    portal_type: portalType,
    vehicle_plate: document.getElementById('portalVehiclePlate').value.trim().toUpperCase() || null,
    report_emails: document.getElementById('portalReportEmails').value
  };
  
  try {
    const url = editingPortalId 
      ? `/.netlify/functions/portals/${editingPortalId}`
      : '/.netlify/functions/portals';
    
    const method = editingPortalId ? 'PUT' : 'POST';
    
    const response = await authClient.authenticatedFetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(portalData)
    });
    
    const data = await response.json();
    
    if (data.success) {
      showToast(editingPortalId ? 'Portal atualizado' : 'Portal criado', 'success');
      closeModal('portalModal');
      loadPortals();
    } else {
      showToast(data.error || 'Erro ao guardar portal', 'error');
    }
  } catch (error) {
    console.error('Erro ao guardar portal:', error);
    showToast('Erro ao guardar portal', 'error');
  }
});

// ===== GESTÃO DE UTILIZADORES =====
let users = [];
let editingUserId = null;
let registrationRequests = [];
let pendingRegistrationRequestId = null;

function escapeUserHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

async function loadUsers() {
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/users');
    const data = await response.json();
    
    if (data.success) {
      users = data.data;
      renderUsers();
      loadRegistrationRequests();
    } else {
      showToast('Erro ao carregar utilizadores', 'error');
    }
  } catch (error) {
    console.error('Erro ao carregar utilizadores:', error);
    showToast('Erro ao carregar utilizadores', 'error');
  }
}

function renderUsers() {
  const tbody = document.getElementById('usersTableBody');
  
  if (users.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="loading">Nenhum utilizador criado</td></tr>';
    return;
  }

  const sorted = [...users].sort((a, b) => (a.username || '').localeCompare(b.username || '', 'pt'));
  
  tbody.innerHTML = sorted.map(user => {
    const pending = user.accountStatus === 'invited';
    const access = pending
      ? `<span class="access-state pending">Convite pendente</span>
         <small>${user.inviteExpiresAt ? 'Expira ' + new Date(user.inviteExpiresAt).toLocaleString('pt-PT', { dateStyle: 'short', timeStyle: 'short' }) : 'A aguardar ativação'}</small>`
      : user.email
        ? '<span class="access-state">Conta ativa</span><small>Email ou username</small>'
        : '<span class="access-state">Conta ativa</span><small>Username e password</small>';
    return `
    <tr>
      <td class="user-identity"><strong>${escapeUserHtml(user.username)}</strong></td>
      <td class="user-email-cell">${user.email
        ? `<a href="mailto:${escapeUserHtml(user.email)}" style="color:#0b2d64;text-decoration:none;">${escapeUserHtml(user.email)}</a>`
        : '<span style="color:#94a3b8;">sem email</span>'}</td>
      <td>${access}</td>
      <td>${escapeUserHtml(user.portalName || '-')}</td>
      <td><span class="badge ${escapeUserHtml(user.role)}">${user.role === 'admin' ? 'Admin' : user.role === 'coordenador' ? 'Coordenador' : user.role === 'comercial' ? 'Comercial' : user.role === 'orcamento' ? 'Orçamento' : user.role === 'cliente' ? 'Cliente Mycar' : 'Técnico'}</span></td>
      <td class="table-actions">
        ${pending ? `<button class="btn-secondary" onclick="resendUserInvite(${user.id})">Reenviar</button>` : ''}
        <button class="btn-edit" onclick="editUser(${user.id})">Editar</button>
        <button class="btn-danger" onclick="deleteUser(${user.id})">Eliminar</button>
      </td>
    </tr>
  `;
  }).join('');
}

function updatePortalSelect() {
  const select = document.getElementById('userPortal');
  select.innerHTML = '<option value="">Selecione um portal</option>' +
    portals.map(p => `<option value="${p.id}">${p.name}</option>`).join('');
}

document.getElementById('addUserBtn').addEventListener('click', () => {
  prepareNewUserForm();
});

function prepareNewUserForm(prefill = null) {
  editingUserId = null;
  window.editingUserId = null;
  pendingRegistrationRequestId = prefill?.id || null;
  document.getElementById('userModalTitle').textContent = 'Novo Utilizador';
  document.getElementById('userForm').reset();
  document.querySelector('input[name="userAccessMethod"][value="email"]').checked = true;
  document.getElementById('userNotifyPopups').checked = true;
  document.getElementById('userEmail').value = prefill?.email || '';
  document.getElementById('userUsername').value = prefill?.name || '';
  if (prefill?.role) document.getElementById('userRole').value = prefill.role;
  toggleUserAccessMethod();
  togglePortalSelect();
  if (prefill?.role === 'user' && prefill.portal_name) {
    const portal = portals.find(item =>
      String(item.name || '').toLowerCase().includes(String(prefill.portal_name).toLowerCase()) ||
      String(prefill.portal_name).toLowerCase().includes(String(item.name || '').toLowerCase())
    );
    if (portal) document.getElementById('userPortal').value = String(portal.id);
  }
  openModal('userModal');
}
window.prepareNewUserForm = prepareNewUserForm;

function editUser(id) {
  const user = users.find(u => u.id === id);
  if (!user) return;
  
  editingUserId = id;
  window.editingUserId = id;
  pendingRegistrationRequestId = null;
  document.getElementById('userModalTitle').textContent = 'Editar Utilizador';
  document.getElementById('userUsername').value = user.username;
  document.getElementById('userEmail').value = user.email || '';
  document.getElementById('userPassword').value = '';
  document.getElementById('userPassword').required = false;
  document.getElementById('userPassword').placeholder = 'Deixe em branco para manter';
  document.getElementById('passwordHint').style.display = 'block';
  document.getElementById('userRole').value = user.role;
  document.getElementById('userNotifyPopups').checked = user.notifyPopups !== false;
  document.getElementById('userPortal').value = user.portalId || '';
  toggleUserAccessMethod();
  if (user.accountStatus === 'invited') {
    document.getElementById('userEmail').required = true;
    document.getElementById('userEmailLabel').textContent = 'Email *';
    document.getElementById('userEmailHint').textContent =
      'Se alterares o email, será enviado automaticamente um novo convite.';
  }
  togglePortalSelect();
  
  // Se coordenador, carregar portais atribuídos
  if (user.role === 'coordenador' && user.portalIds) {
    populateMultiPortalCheckboxes(user.portalIds);
    // E também carregar os portais de consulta (apenas leitura)
    populateConsultablePortalCheckboxes(user.consultablePortalIds || []);
  }
  // Se comercial, carregar SMs atribuídos
  if (user.role === 'comercial') {
    setTimeout(() => {
      populateComercialPortalCheckboxes(user.portalIds || user.assigned_portal_ids || []);
    }, 50);
  }
  const telegramInput = document.getElementById('userTelegramChatId');
  const telegramInput2 = document.getElementById('userTelegramChatId2');
  if (telegramInput) telegramInput.value = user.telegramChatId || '';
  if (telegramInput2) telegramInput2.value = user.telegramChatId2 || '';
  
  openModal('userModal');
}

function toggleUserAccessMethod() {
  const currentId = editingUserId || window.editingUserId;
  const editing = Boolean(currentId);
  const methodGroup = document.getElementById('userAccessMethodGroup');
  const emailInput = document.getElementById('userEmail');
  const emailLabel = document.getElementById('userEmailLabel');
  const emailHint = document.getElementById('userEmailHint');
  const usernameInput = document.getElementById('userUsername');
  const usernameLabel = document.getElementById('userUsernameLabel');
  const passwordInput = document.getElementById('userPassword');
  const passwordGroup = document.getElementById('userPasswordGroup');
  const passwordHint = document.getElementById('passwordHint');
  const submitButton = document.getElementById('userSubmitBtn');
  const method = document.querySelector('input[name="userAccessMethod"]:checked')?.value || 'email';

  if (editing) {
    methodGroup.style.display = 'none';
    emailInput.required = false;
    emailLabel.textContent = 'Email (opcional)';
    emailHint.textContent = 'Permite também entrar com email. O username atual mantém-se.';
    usernameInput.required = true;
    usernameLabel.textContent = 'Username *';
    passwordGroup.style.display = 'block';
    passwordInput.required = false;
    passwordInput.placeholder = 'Deixe em branco para manter';
    passwordHint.style.display = 'block';
    submitButton.textContent = 'Guardar';
    return;
  }

  methodGroup.style.display = 'block';
  const emailInvite = method === 'email';
  emailInput.required = emailInvite;
  emailLabel.textContent = emailInvite ? 'Email *' : 'Email (opcional)';
  emailHint.textContent = emailInvite
    ? 'Será enviado um convite válido durante 48 horas.'
    : 'Se preenchido, também poderá ser usado para entrar.';
  usernameInput.required = !emailInvite;
  usernameLabel.textContent = emailInvite ? 'Username (opcional)' : 'Username *';
  usernameInput.placeholder = emailInvite
    ? 'Gerado automaticamente a partir do email'
    : 'Ex: joao.silva';
  passwordGroup.style.display = emailInvite ? 'none' : 'block';
  passwordInput.required = !emailInvite;
  passwordHint.style.display = 'none';
  submitButton.textContent = emailInvite ? 'Enviar convite' : 'Criar utilizador';
}
window.toggleUserAccessMethod = toggleUserAccessMethod;

document.addEventListener('change', event => {
  if (event.target.matches('input[name="userAccessMethod"]')) toggleUserAccessMethod();
});

async function loadRegistrationRequests() {
  const section = document.getElementById('registrationRequestsSection');
  const badge = document.getElementById('requestsBadge');
  if (!section) return;
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/registration-request');
    const data = await response.json();
    registrationRequests = data.success ? data.requests || [] : [];
  } catch (error) {
    console.warn('[registration-requests]', error.message);
    registrationRequests = [];
  }

  loadPasswordResetRequests();

  if (registrationRequests.length === 0) {
    section.style.display = 'none';
    section.innerHTML = '';
    updateRequestsBadge();
    return;
  }

  updateRequestsBadge();
  const roleLabels = { user: 'Técnico', coordenador: 'Coordenador', comercial: 'Comercial' };
  section.className = 'registration-requests';
  section.style.display = 'block';
  section.innerHTML = `
    <div class="registration-requests__title">
      <h3>Pedidos de acesso</h3>
      <span>${registrationRequests.length} pendente${registrationRequests.length === 1 ? '' : 's'}</span>
    </div>
    ${registrationRequests.map(request => `
      <div class="registration-request">
        <div>
          <strong>${escapeUserHtml(request.name)}</strong>
          <small>${escapeUserHtml(request.email)}</small>
        </div>
        <div>
          <span>${escapeUserHtml(roleLabels[request.role] || request.role)}</span>
          <small>${escapeUserHtml(request.portal_name || 'Loja/região não indicada')}</small>
        </div>
        <div class="registration-request__actions">
          <button class="btn-primary" type="button" onclick="openRegistrationInvite(${Number(request.id)})">Criar convite</button>
          <button class="btn-danger" type="button" onclick="rejectRegistrationRequest(${Number(request.id)})">Recusar</button>
        </div>
      </div>
    `).join('')}
  `;
}

// O número no separador Utilizadores soma os pedidos de acesso e os de
// recuperação de password por tratar.
function updateRequestsBadge() {
  const badge = document.getElementById('requestsBadge');
  if (!badge) return;
  const total = registrationRequests.length + passwordResetRequests.length;
  badge.textContent = String(total);
  badge.style.display = total ? 'inline-block' : 'none';
}

// ===== PEDIDOS DE "ESQUECI A PALAVRA-PASSE" =====
// Chegam aqui quando o email indicado não pertence a nenhuma conta (contas
// antigas, que entram por username). Ao associar o email ao utilizador, a
// conta passa a entrar por email e a pessoa recebe o link para a password.
let passwordResetRequests = [];

function resetUserOptions(request) {
  const hint = String(request.hint || '').toLowerCase();
  const local = String(request.email || '').split('@')[0].toLowerCase();
  const score = u => {
    const name = String(u.username || '').toLowerCase();
    if (hint && (name === hint || hint.includes(name) || name.includes(hint))) return 2;
    if (local && (name.includes(local) || local.includes(name))) return 1;
    return 0;
  };
  const eligible = users.filter(u => u.accountStatus !== 'disabled');
  const best = eligible.map(u => [u, score(u)]).filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]);
  const suggestion = best.length ? best[0][0].id : null;
  const option = u => {
    const where = u.portalName ? ` — ${u.portalName}` : '';
    const mail = u.email ? ` (já entra com ${u.email})` : '';
    return `<option value="${Number(u.id)}"${u.id === suggestion ? ' selected' : ''}>${escapeUserHtml(u.username + where + mail)}</option>`;
  };
  const byName = (a, b) => String(a.username).localeCompare(String(b.username), 'pt');
  const semEmail = eligible.filter(u => !u.email).sort(byName);
  const comEmail = eligible.filter(u => u.email).sort(byName);
  return `<option value="">Escolher o utilizador…</option>
    <optgroup label="Sem email (entram por username)">${semEmail.map(option).join('')}</optgroup>
    <optgroup label="Já com email">${comEmail.map(option).join('')}</optgroup>`;
}

async function loadPasswordResetRequests() {
  const section = document.getElementById('passwordResetSection');
  if (!section) return;
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/password-reset');
    const data = await response.json();
    passwordResetRequests = data.success ? data.requests || [] : [];
  } catch (error) {
    console.warn('[password-reset-requests]', error.message);
    passwordResetRequests = [];
  }
  updateRequestsBadge();

  if (passwordResetRequests.length === 0) {
    section.style.display = 'none';
    section.innerHTML = '';
    return;
  }
  section.className = 'registration-requests registration-requests--reset';
  section.style.display = 'block';
  section.innerHTML = `
    <div class="registration-requests__title">
      <h3>🔑 Pedidos de recuperação de password</h3>
      <span>${passwordResetRequests.length} por associar</span>
    </div>
    <p style="margin:0 0 6px;font-size:13px;color:#475569;">Estes emails não pertencem a nenhuma conta. Escolha o utilizador: o email fica associado, a conta passa a entrar por email e a pessoa recebe o link para definir a password.</p>
    ${passwordResetRequests.map(request => `
      <div class="registration-request">
        <div>
          <strong>${escapeUserHtml(request.email)}</strong>
          <small>${request.hint ? 'Indicou: ' + escapeUserHtml(request.hint) : 'Sem nome indicado'} · ${new Date(request.created_at).toLocaleString('pt-PT', { dateStyle: 'short', timeStyle: 'short' })}</small>
        </div>
        <div>
          <select id="resetUser-${Number(request.id)}" aria-label="Utilizador a associar">${resetUserOptions(request)}</select>
        </div>
        <div class="registration-request__actions">
          <button class="btn-primary" type="button" onclick="associateResetRequest(${Number(request.id)})">Associar e enviar link</button>
          <button class="btn-danger" type="button" onclick="dismissResetRequest(${Number(request.id)})">Arquivar</button>
        </div>
      </div>
    `).join('')}
  `;
}

async function associateResetRequest(id) {
  const request = passwordResetRequests.find(item => Number(item.id) === Number(id));
  const select = document.getElementById(`resetUser-${Number(id)}`);
  const userId = Number(select?.value);
  if (!request || !userId) { showToast('Escolha o utilizador a associar', 'error'); return; }
  const user = users.find(u => Number(u.id) === userId);
  const question = user?.email
    ? `O utilizador "${user.username}" já entra com ${user.email}.\n\nSubstituir por ${request.email} e enviar o link de nova password?`
    : `Associar ${request.email} ao utilizador "${user?.username}"?\n\nA conta passa a entrar com este email e a pessoa recebe o link para definir a password.`;
  if (!confirm(question)) return;
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/password-reset', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action: 'associate', user_id: userId })
    });
    const data = await response.json();
    if (!data.success) throw new Error(data.error || 'Não foi possível associar o email');
    showToast(data.emailSent
      ? `Email associado a ${data.username}. Link enviado.`
      : `Email associado a ${data.username}, mas o envio falhou: ${data.warning}`, data.emailSent ? 'success' : 'error');
    loadUsers();
  } catch (error) {
    showToast(error.message, 'error');
  }
}
window.associateResetRequest = associateResetRequest;

async function dismissResetRequest(id) {
  const request = passwordResetRequests.find(item => Number(item.id) === Number(id));
  if (!request || !confirm(`Arquivar o pedido de ${request.email} sem associar a nenhuma conta?`)) return;
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/password-reset', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action: 'dismiss' })
    });
    const data = await response.json();
    if (!data.success) throw new Error(data.error || 'Não foi possível arquivar o pedido');
    showToast('Pedido arquivado', 'success');
    loadPasswordResetRequests();
  } catch (error) {
    showToast(error.message, 'error');
  }
}
window.dismissResetRequest = dismissResetRequest;

function openRegistrationInvite(id) {
  const request = registrationRequests.find(item => Number(item.id) === Number(id));
  if (!request) return;
  prepareNewUserForm(request);
  showToast('Confirma o portal e envia o convite', 'success');
}
window.openRegistrationInvite = openRegistrationInvite;

async function rejectRegistrationRequest(id) {
  const request = registrationRequests.find(item => Number(item.id) === Number(id));
  if (!request || !confirm(`Recusar o pedido de acesso de "${request.name}"?`)) return;
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/registration-request', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, status: 'rejected' })
    });
    const data = await response.json();
    if (!data.success) throw new Error(data.error || 'Não foi possível recusar o pedido');
    showToast('Pedido recusado', 'success');
    loadRegistrationRequests();
  } catch (error) {
    showToast(error.message, 'error');
  }
}
window.rejectRegistrationRequest = rejectRegistrationRequest;

async function resendUserInvite(id) {
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resend_invite', user_id: id })
    });
    const data = await response.json();
    if (!data.success) throw new Error(data.error || 'Não foi possível reenviar o convite');
    showToast(data.emailSent ? 'Convite reenviado' : (data.warning || 'Convite criado, mas o email falhou'), data.emailSent ? 'success' : 'error');
    loadUsers();
  } catch (error) {
    showToast(error.message, 'error');
  }
}
window.resendUserInvite = resendUserInvite;

async function deleteUser(id) {
  const user = users.find(u => u.id === id);
  if (!user) return;
  
  if (!confirm(`Tem a certeza que deseja eliminar o utilizador "${user.username}"?`)) {
    return;
  }
  
  try {
    const response = await authClient.authenticatedFetch(`/.netlify/functions/users/${id}`, {
      method: 'DELETE'
    });
    
    const data = await response.json();
    
    if (data.success) {
      showToast('Utilizador eliminado com sucesso', 'success');
      loadUsers();
    } else {
      showToast(data.error || 'Erro ao eliminar utilizador', 'error');
    }
  } catch (error) {
    console.error('Erro ao eliminar utilizador:', error);
    showToast('Erro ao eliminar utilizador', 'error');
  }
}

// Mostrar/esconder campo de portal baseado no role
document.getElementById('userRole').addEventListener('change', togglePortalSelect);
// Alias para o onchange inline do HTML
window.onRoleChange = togglePortalSelect;

function populateComercialPortalCheckboxes(selectedIds = []) {
  const container = document.getElementById('comercialPortalCheckboxes');
  if (!container) return;
  // Normalizar IDs para inteiros para comparação correcta
  const normalizedIds = (selectedIds || []).map(id => parseInt(id)).filter(id => !isNaN(id));
  // Mostrar apenas portais do tipo SM
  const smPortals = portals.filter(p => (p.portal_type || p.portalType) === 'sm');
  container.innerHTML = smPortals.map(p => `
    <label style="display:flex;align-items:center;gap:10px;padding:8px 12px;cursor:pointer;border-bottom:1px solid #f3f4f6;text-align:left;">
      <input type="checkbox" class="comercial-portal-cb" value="${p.id}" ${normalizedIds.includes(parseInt(p.id)) ? 'checked' : ''} style="width:18px;height:18px;min-width:18px;">
      <span style="flex:1;text-align:left;">${p.name}</span>
    </label>
  `).join('');
}

function populateMultiPortalCheckboxes(selectedIds = []) {
  const container = document.getElementById('multiPortalCheckboxes');
  if (!container) return;
  container.innerHTML = portals.map(p => `
    <label style="display:flex;align-items:center;gap:10px;padding:8px 12px;cursor:pointer;border-bottom:1px solid #f3f4f6;text-align:left;">
      <input type="checkbox" class="coord-portal-cb" value="${p.id}" ${selectedIds.includes(p.id) ? 'checked' : ''} style="width:18px;height:18px;min-width:18px;">
      <span style="flex:1;text-align:left;">${p.name} <span style="color:#9ca3af;font-size:12px;">(${p.portal_type === 'loja' ? 'Loja' : p.portal_type === 'pesados' ? 'Pesados' : p.portal_type === 'recalibra' ? 'Recalibra' : 'SM'})</span></span>
    </label>
  `).join('');
  // Quando muda os coordenados, refrescar consulta para desactivar os que estão coordenados
  container.querySelectorAll('.coord-portal-cb').forEach(cb => {
    cb.addEventListener('change', refreshConsultableCheckboxesAvailability);
  });
}

// Popular checkboxes de Portais de Consulta (coordenador)
// Mostra apenas portais SM e Pesados (não Loja). Desactiva os que já estão na lista de coordenados.
function populateConsultablePortalCheckboxes(selectedIds = []) {
  const container = document.getElementById('consultablePortalCheckboxes');
  if (!container) return;
  // IDs já selecionados como coordenados (para não permitir duplicação)
  const coordCbs = Array.from(document.querySelectorAll('.coord-portal-cb:checked'));
  const coordIds = new Set(coordCbs.map(cb => parseInt(cb.value)));
  // Normalizar IDs selecionados para inteiros
  const normalizedIds = (selectedIds || []).map(id => parseInt(id)).filter(id => !isNaN(id));
  // Mostrar apenas portais SM e Pesados (faz sentido consultar agendas operacionais)
  const filtered = portals.filter(p => ['sm', 'pesados'].includes(p.portal_type || 'sm'));
  container.innerHTML = filtered.map(p => {
    const isCoord = coordIds.has(parseInt(p.id));
    const isChecked = normalizedIds.includes(parseInt(p.id)) && !isCoord;
    const typeLabel = p.portal_type === 'pesados' ? 'Pesados' : 'SM';
    return `
      <label style="display:flex;align-items:center;gap:10px;padding:8px 12px;cursor:${isCoord ? 'not-allowed' : 'pointer'};border-bottom:1px solid #f3f4f6;text-align:left;${isCoord ? 'opacity:0.45;' : ''}">
        <input type="checkbox" class="consult-portal-cb" value="${p.id}"
               ${isChecked ? 'checked' : ''} ${isCoord ? 'disabled' : ''}
               style="width:18px;height:18px;min-width:18px;">
        <span style="flex:1;text-align:left;">${p.name}
          <span style="color:#9ca3af;font-size:12px;">(${typeLabel})</span>
          ${isCoord ? '<span style="color:#7c3aed;font-size:11px;margin-left:6px;font-weight:700;">já coordena</span>' : ''}
        </span>
      </label>
    `;
  }).join('');
}

// Quando muda a lista de coordenados, atualizar a lista de consulta
// (preserva escolhas mas desactiva portais que passaram a ser coordenados)
function refreshConsultableCheckboxesAvailability() {
  const cg = document.getElementById('consultablePortalGroup');
  if (!cg || cg.style.display === 'none') return;
  const currentChecked = Array.from(document.querySelectorAll('.consult-portal-cb:checked')).map(cb => parseInt(cb.value));
  populateConsultablePortalCheckboxes(currentChecked);
}

function togglePortalSelect() {
  const role = document.getElementById('userRole').value;
  const portalGroup = document.getElementById('portalSelectGroup');
  const multiGroup = document.getElementById('multiPortalGroup');
  const consultableGroup = document.getElementById('consultablePortalGroup');
  const portalSelect = document.getElementById('userPortal');
  
  if (role === 'admin' || role === 'cliente' || role === 'orcamento') {
    // Orçamento: todas as agendas, não há portais a escolher
    portalGroup.style.display = 'none';
    if (document.getElementById('comercialPortalGroup')) document.getElementById('comercialPortalGroup').style.display = 'none';
    multiGroup.style.display = 'none';
    if (consultableGroup) consultableGroup.style.display = 'none';
    portalSelect.required = false;
  } else if (role === 'coordenador') {
    portalGroup.style.display = 'none';
    multiGroup.style.display = 'block';
    if (consultableGroup) consultableGroup.style.display = 'block';
    portalSelect.required = false;
    document.getElementById('comercialPortalGroup').style.display = 'none';
    populateMultiPortalCheckboxes();
    populateConsultablePortalCheckboxes();
  } else if (role === 'comercial') {
    portalGroup.style.display = 'none';
    multiGroup.style.display = 'none';
    if (consultableGroup) consultableGroup.style.display = 'none';
    portalSelect.required = false;
    const cg = document.getElementById('comercialPortalGroup');
    if (cg) { cg.style.display = 'block'; populateComercialPortalCheckboxes(); }
  } else {
    portalGroup.style.display = 'block';
    if (document.getElementById('comercialPortalGroup')) document.getElementById('comercialPortalGroup').style.display = 'none';
    multiGroup.style.display = 'none';
    if (consultableGroup) consultableGroup.style.display = 'none';
    portalSelect.required = true;
  }
}

async function handleUserFormSubmit(e) {
  e.preventDefault();

  const currentId = editingUserId || window.editingUserId;
  const isNew = !currentId;
  const method = document.querySelector('input[name="userAccessMethod"]:checked')?.value || 'email';
  const inviteByEmail = isNew && method === 'email';
  const email = document.getElementById('userEmail').value.trim();
  const username = document.getElementById('userUsername').value.trim();
  const password = document.getElementById('userPassword').value;
  const role = document.getElementById('userRole').value;
  const portalId = document.getElementById('userPortal').value;

  if (inviteByEmail && !email) {
    showToast('Indica o email para enviar o convite', 'error');
    return;
  }
  if (!inviteByEmail && isNew && (!username || !password)) {
    showToast('Preenche o username e a password', 'error');
    return;
  }
  if (password && password.length < 6) {
    showToast('Password deve ter no mínimo 6 caracteres', 'error');
    return;
  }

  const userData = { username, email, role };
  userData.notify_popups = document.getElementById('userNotifyPopups')?.checked !== false;
  if (inviteByEmail) userData.invite_by_email = true;
  if (password) {
    userData.password = password;
  }

  const pendingRequest = registrationRequests.find(item =>
    Number(item.id) === Number(pendingRegistrationRequestId)
  );
  if (pendingRequest) {
    userData.name = pendingRequest.name;
    userData.registration_request_id = pendingRequest.id;
  }

  if (role === 'user' && portalId) {
    userData.portal_id = parseInt(portalId);
  }

  if (role === 'coordenador') {
    const checked = document.querySelectorAll('.coord-portal-cb:checked');
    const portalIds = Array.from(checked).map(cb => parseInt(cb.value));
    if (portalIds.length === 0) {
      showToast('Selecione pelo menos um portal para o coordenador', 'error');
      return;
    }
    userData.portal_id = portalIds[0]; // Portal principal (primeiro)
    userData.portal_ids = portalIds;   // Todos os portais

    const consultChecked = document.querySelectorAll('.consult-portal-cb:checked, .consultable-portal-cb:checked');
    const consultIds = Array.from(consultChecked).map(cb => parseInt(cb.value));
    const coordSet = new Set(portalIds);
    userData.consultable_portal_ids = consultIds.filter(id => !coordSet.has(id));
  }

  if (role === 'comercial') {
    const allCbs = Array.from(document.querySelectorAll('.comercial-portal-cb'));
    const smIds = allCbs.filter(cb => cb.checked).map(cb => parseInt(cb.value));
    if (smIds.length === 0) {
      showToast('Selecione pelo menos um SM para o comercial', 'error');
      return;
    }
    userData.assigned_portal_ids = smIds;
    userData.portal_ids = smIds;
    userData.portal_id = smIds[0];
    const telegram = document.getElementById('userTelegramChatId')?.value.trim();
    const telegram2 = document.getElementById('userTelegramChatId2')?.value.trim();
    userData.telegram_chat_id = telegram || null;
    userData.telegram_chat_id_2 = telegram2 || null;
  }

  const submitButton = document.getElementById('userSubmitBtn');
  submitButton.disabled = true;
  try {
    const url = currentId
      ? `/.netlify/functions/users/${currentId}`
      : '/.netlify/functions/users';
    const requestMethod = currentId ? 'PUT' : 'POST';
    const response = await authClient.authenticatedFetch(url, {
      method: requestMethod,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(userData)
    });
    const data = await response.json();

    if (data.success) {
      if (data.invited) {
        showToast(
          data.emailSent ? 'Convite enviado por email' : (data.warning || 'Conta criada, mas o email não foi enviado'),
          data.emailSent ? 'success' : 'error'
        );
      } else {
        showToast(currentId ? 'Utilizador atualizado' : 'Utilizador criado', 'success');
      }
      editingUserId = null;
      window.editingUserId = null;
      pendingRegistrationRequestId = null;
      closeModal('userModal');
      loadUsers();
    } else {
      showToast(data.error || 'Erro ao guardar utilizador', 'error');
    }
  } catch (error) {
    console.error('Erro ao guardar utilizador:', error);
    showToast('Erro ao guardar utilizador', 'error');
  } finally {
    submitButton.disabled = false;
    toggleUserAccessMethod();
  }
}
window.handleUserFormSubmit = handleUserFormSubmit;
document.getElementById('userForm').addEventListener('submit', handleUserFormSubmit);

// ===== MODAL =====
function openModal(modalId) {
  document.getElementById(modalId).classList.add('show');
}

function closeModal(modalId) {
  document.getElementById(modalId).classList.remove('show');
}

// Fechar modal ao clicar no X ou fora do conteúdo
document.querySelectorAll('.modal-close').forEach(btn => {
  btn.addEventListener('click', function() {
    this.closest('.modal').classList.remove('show');
  });
});

document.querySelectorAll('.modal').forEach(modal => {
  modal.addEventListener('click', function(e) {
    if (e.target === this) {
      this.classList.remove('show');
    }
  });
});

// ===== TOAST =====
function showToast(message, type = 'success') {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = `toast ${type} show`;
  
  setTimeout(() => {
    toast.classList.remove('show');
  }, 3000);
}

// ===== IMPORTAÇÃO EXCEL GLOBAL =====
let importExcelData = []; // Raw rows from Excel
let importHeaders = [];

// Excel date serial → JS Date
function excelDateToISO(serial) {
  if (!serial || typeof serial !== 'number') return null;
  const epoch = new Date(1899, 11, 30);
  return new Date(epoch.getTime() + Math.floor(serial) * 86400000).toISOString();
}

// Normalizar matrícula — extrai padrão XX-XX-XX de strings como "TORIZA 36-57-VU"
function normalizePlate(plate) {
  if (!plate) return '';
  const s = String(plate).trim().toUpperCase();
  const m = s.match(/\b([A-Z0-9]{2}-[A-Z0-9]{2}-[A-Z0-9]{2})\b/);
  if (m) return m[1];
  let n = s.replace(/\s+/g, '');
  if (!n.includes('-') && n.length === 6) {
    n = n.slice(0,2) + '-' + n.slice(2,4) + '-' + n.slice(4,6);
  }
  return n;
}

// Setup upload area
(function setupImportUpload() {
  const area = document.getElementById('importUploadArea');
  const input = document.getElementById('importExcelFile');
  if (!area || !input) return;

  area.addEventListener('click', () => input.click());
  area.addEventListener('dragover', (e) => { e.preventDefault(); area.style.borderColor = '#3b82f6'; });
  area.addEventListener('dragleave', () => { area.style.borderColor = '#d1d5db'; });
  area.addEventListener('drop', (e) => {
    e.preventDefault();
    area.style.borderColor = '#d1d5db';
    if (e.dataTransfer.files.length) handleImportFile(e.dataTransfer.files[0]);
  });
  input.addEventListener('change', (e) => {
    if (e.target.files.length) handleImportFile(e.target.files[0]);
  });
})();

async function handleImportFile(file) {
  if (!file.name.match(/\.(xlsx|xls)$/i)) {
    showToast('Por favor selecione um ficheiro Excel', 'error');
    return;
  }

  try {
    const data = await file.arrayBuffer();
    const wb = XLSX.read(data, { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const json = XLSX.utils.sheet_to_json(ws, { header: 1 });

    if (json.length < 2) {
      showToast('Ficheiro vazio ou sem dados', 'error');
      return;
    }

    importHeaders = json[0].map(h => String(h || '').trim());
    importExcelData = json.slice(1).filter(row => row.some(c => c != null && String(c).trim() !== ''));

    // Mostrar info do ficheiro
    document.getElementById('importFileName').textContent = file.name;
    document.getElementById('importFileStats').textContent = `${importExcelData.length} linhas · ${importHeaders.length} colunas`;
    document.getElementById('importFileInfo').style.display = 'block';

    // Analisar distribuição por portal
    analyzeDistribution();

  } catch (err) {
    console.error('Erro ao ler Excel:', err);
    showToast('Erro ao ler ficheiro: ' + err.message, 'error');
  }
}

function analyzeDistribution() {
  // Col B (index 1) = nmdos
  const nmdosCol = importHeaders.findIndex(h => h.toLowerCase() === 'nmdos');
  if (nmdosCol < 0) {
    // Not an appointments Excel — might be an orders Excel. Don't show error; just skip analysis.
    return;
  }

  // Contar serviços por nmdos
  const countByNmdos = {};
  importExcelData.forEach(row => {
    const code = String(row[nmdosCol] || '').trim();
    if (code) countByNmdos[code] = (countByNmdos[code] || 0) + 1;
  });

  // Mapear portais com código nmdos
  const tbody = document.getElementById('importSummaryBody');
  let matched = 0, unmatched = 0;
  const rows = [];

  portals.forEach(portal => {
    if (!portal.nmdos_code) return;
    const count = countByNmdos[portal.nmdos_code] || 0;
    matched += count;
    const isRecalibra = portal.portal_type === 'recalibra';
    rows.push(`
      <tr>
        <td><strong>${portal.name}</strong></td>
        <td>${portal.nmdos_code}</td>
        <td>${count}${isRecalibra ? ' <em style="color:#d97706;font-size:11px;">(ignorado — usa Importar Encomendas)</em>' : ''}</td>
      </tr>
    `);
  });

  // Total de linhas no Excel
  const totalExcel = importExcelData.length;
  unmatched = totalExcel - matched;

  // Portais sem código
  const portaisSemCodigo = portals.filter(p => !p.nmdos_code);
  portaisSemCodigo.forEach(portal => {
    rows.push(`
      <tr style="opacity:0.5">
        <td>${portal.name}</td>
        <td><em>sem código</em></td>
        <td>—</td>
      </tr>
    `);
  });

  tbody.innerHTML = rows.join('');

  // Info de não correspondidos
  const info = document.getElementById('importUnmatchedInfo');
  if (unmatched > 0) {
    info.textContent = `⚠️ ${unmatched} serviços no Excel não correspondem a nenhum portal configurado (códigos nmdos não atribuídos).`;
    info.style.display = 'block';
  } else {
    info.style.display = 'none';
  }

  document.getElementById('importPortalSummary').style.display = 'block';
}

async function startImport() {
  const nmdosCol = importHeaders.findIndex(h => h.toLowerCase() === 'nmdos');
  const obraCol  = importHeaders.findIndex(h => h.toLowerCase() === 'obrano');
  const plateCol = importHeaders.findIndex(h => h.toLowerCase() === 'matricula');
  const marcaCol = importHeaders.findIndex(h => h.toLowerCase() === 'marca');
  const modeloCol = importHeaders.findIndex(h => h.toLowerCase() === 'modelo');
  const refCol = importHeaders.findIndex(h => h.toLowerCase() === 'ref');
  const statusCol = importHeaders.findIndex(h => h.toLowerCase() === 'status');
  const obsCol = importHeaders.findIndex(h => h.toLowerCase() === 'obs');
  const seguradoCol = importHeaders.findIndex(h => h.toLowerCase() === 'segurado');
  const nomeCol = importHeaders.findIndex(h => h.toLowerCase() === 'nome');
  const dataObraCol = importHeaders.findIndex(h => h.toLowerCase() === 'dataobra');
  const dataServicoCol = importHeaders.findIndex(h => h.toLowerCase().replace('í','i').replace('ç','c') === 'dataservico');
  const phoneCol = importHeaders.findIndex(h => h.toLowerCase() === 'u_contsega');
  const emailCol = importHeaders.findIndex(h => h.toLowerCase() === 'email');
  const eurocodeCol = importHeaders.findIndex(h => h.toLowerCase() === 'eurocode');
  const horaInicioCol = importHeaders.findIndex(h => h.toLowerCase().replace('í','i') === 'hora_inicio');
  const horaFimCol = importHeaders.findIndex(h => h.toLowerCase() === 'hora_fim');
  const encCol = importHeaders.findIndex(h => h.toLowerCase() === 'numeros_encomendas');
  const recCol = importHeaders.findIndex(h => h.toLowerCase() === 'numeros_rececao_mercadorias');

  // Mapear nmdos_code → {portal_id, portal_type}
  const codeToPortal = {};
  portals.forEach(p => {
    if (p.nmdos_code) codeToPortal[p.nmdos_code] = { id: p.id, type: p.portal_type || 'sm' };
  });

  // Helper: converter hora Excel (decimal ou string) em minutos desde 00:00
  function parseHoraToMinutes(val) {
    if (val == null || val === '') return null;
    // Excel time: número decimal (0.375 = 09:00, 0.583 = 14:00)
    if (typeof val === 'number' && val < 1) {
      return Math.round(val * 24 * 60);
    }
    // String "09:00" ou "14:00"
    const str = String(val).trim();
    const match = str.match(/^(\d{1,2}):(\d{2})/);
    if (match) {
      return parseInt(match[1]) * 60 + parseInt(match[2]);
    }
    return null;
  }

  // Helper: converter data Excel para YYYY-MM-DD
  function excelDateToYMD(serial) {
    if (!serial) return null;
    if (typeof serial === 'number') {
      const epoch = new Date(1899, 11, 30);
      const d = new Date(epoch.getTime() + Math.floor(serial) * 86400000);
      return d.toISOString().slice(0, 10);
    }
    // Já é string de data
    const s = String(serial).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    return null;
  }

  // Preparar serviços
  const services = [];
  importExcelData.forEach(row => {
    const code = String(row[nmdosCol] || '').trim();
    const portalInfo = codeToPortal[code];
    if (!portalInfo) return;
    if (portalInfo.type === 'recalibra') return; // Recalibra: só entra via Importar Encomendas

    const plate = normalizePlate(row[plateCol]);
    if (!plate) return;

    const marca = row[marcaCol] ? String(row[marcaCol]).trim() : '';
    const modelo = row[modeloCol] ? String(row[modeloCol]).trim() : '';
    const car = [marca, modelo].filter(Boolean).join(' ') || 'Sem modelo';

    const ref = refCol >= 0 && row[refCol] ? String(row[refCol]).trim() : '';
    const status = statusCol >= 0 && row[statusCol] ? String(row[statusCol]).trim() : '';
    const obs = obsCol >= 0 && row[obsCol] ? String(row[obsCol]).trim() : '';
    const segurado = seguradoCol >= 0 && row[seguradoCol] ? String(row[seguradoCol]).trim() : '';
    const nome = nomeCol >= 0 && row[nomeCol] ? String(row[nomeCol]).trim() : '';
    const phone = phoneCol >= 0 && row[phoneCol] ? String(row[phoneCol]).trim() : '';
    const email = emailCol >= 0 && row[emailCol] ? String(row[emailCol]).trim() : '';
    const eurocode = eurocodeCol >= 0 && row[eurocodeCol] ? String(row[eurocodeCol]).trim() : '';
    const n_obra = obraCol >= 0 && row[obraCol] ? String(row[obraCol]).trim() : null;

    // ✅ MAPEAMENTO CORRECTO (confirmado com utilizador):
    // Nome do cliente (DB: client_name) → col K - Segurado
    const client_name = segurado || '';
    // Eurocode (DB: extra) → col N - Ref
    const extra = ref || '';
    // Observações (DB: notes) → vazio
    const notes = '';

    const createdAt = dataObraCol >= 0 ? excelDateToISO(row[dataObraCol]) : null;

    // === AGENDAMENTO AUTOMÁTICO: Loja E SM, com hora entre 09:00-18:00 ===
    let scheduleDate = null;
    let schedulePeriod = null;

    const horaMin = horaInicioCol >= 0 ? parseHoraToMinutes(row[horaInicioCol]) : null;
    if (horaMin !== null && horaMin >= 540 && horaMin < 1080) {
      scheduleDate = (dataServicoCol >= 0 ? excelDateToYMD(row[dataServicoCol]) : null)
                  || (dataObraCol >= 0 ? excelDateToYMD(row[dataObraCol]) : null);
      if (scheduleDate && portalInfo.type === 'loja') {
        schedulePeriod = horaMin < 840 ? 'Manhã' : 'Tarde';
      }
      // SM: entra na agenda com data mas SEM localidade/morada → coordenador preenche depois
    }
    // Fora de horas → pendentes (sem data)

    services.push({
      portal_id: portalInfo.id,
      plate,
      car,
      // Ref do PHC "R001.VR-315" = artigo de reparação, não um vidro
      service: /^R\d+\.VR/i.test(String(ref || '').trim()) ? 'REP' : 'PB',
      notes,
      extra,
      client_name,
      phone,
      status: 'NE',
      createdAt,
      date: scheduleDate || null,
      period: schedulePeriod || null,
      confirmed: false,  // sempre pré-agendamento ao importar do Excel
      n_obra: n_obra || null,
      order_ref: encCol >= 0 && row[encCol] ? String(row[encCol]).trim().replace(/\.0$/, '') : null,
      reception_ref: recCol >= 0 && row[recCol] ? String(row[recCol]).trim().replace(/\.0$/, '') : null
    });
  });

  if (services.length === 0) {
    showToast('Nenhum serviço para importar (portais sem código atribuído?)', 'error');
    return;
  }

  // Mostrar progress
  document.getElementById('importProgress').style.display = 'block';

  // Enviar em batches de 50
  const batchSize = 50;
  let totalCreated = 0, totalUpdated = 0, totalErrors = 0;

  for (let i = 0; i < services.length; i += batchSize) {
    const batch = services.slice(i, i + batchSize);
    const pct = Math.round(((i + batch.length) / services.length) * 100);

    document.getElementById('importProgressBar').style.width = pct + '%';
    document.getElementById('importProgressText').textContent = `A importar... ${i + batch.length} / ${services.length} (${pct}%)`;

    try {
      const response = await authClient.authenticatedFetch('/.netlify/functions/import-services', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ services: batch })
      });
      const result = await response.json();
      if (result.success) {
        totalCreated += result.data.created;
        totalUpdated += result.data.updated;
        totalErrors += result.data.errors;
      }
    } catch (err) {
      console.error('Erro no batch:', err);
      totalErrors += batch.length;
    }
  }

  // Mostrar resultados
  document.getElementById('importProgressBar').style.width = '100%';
  document.getElementById('importProgressText').textContent = 'Concluído!';

  const resultsHtml = `
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:12px;">
      <div style="text-align:center;padding:16px;background:#f0fdf4;border-radius:8px;border:1px solid #bbf7d0;">
        <div style="font-size:28px;font-weight:700;color:#16a34a;">${totalCreated}</div>
        <div style="font-size:13px;color:#6b7280;">Criados</div>
      </div>
      <div style="text-align:center;padding:16px;background:#eff6ff;border-radius:8px;border:1px solid #bfdbfe;">
        <div style="font-size:28px;font-weight:700;color:#2563eb;">${totalUpdated}</div>
        <div style="font-size:13px;color:#6b7280;">Atualizados</div>
      </div>
      <div style="text-align:center;padding:16px;background:#fef2f2;border-radius:8px;border:1px solid #fecaca;">
        <div style="font-size:28px;font-weight:700;color:#dc2626;">${totalErrors}</div>
        <div style="font-size:13px;color:#6b7280;">Erros</div>
      </div>
    </div>
  `;
  document.getElementById('importResultsContent').innerHTML = resultsHtml;
  document.getElementById('importResults').style.display = 'block';

  showToast(`Importação concluída: ${totalCreated} criados, ${totalUpdated} atualizados`, 'success');
}

// ===== SINCRONIZAÇÃO COMPLETA COM EXCEL (apaga o que não está no Excel) =====
async function startSync() {
  if (!confirm('🔄 SINCRONIZAR COM EXCEL\n\nO que vai acontecer:\n✅ Cria os serviços que faltam\n✅ Move para agenda os que têm hora\n🗑️ Apaga os pendentes (sem data) que não estão no Excel\n🔒 Nunca toca nos já agendados (com data)\n\nTens a certeza?')) return;

  const nmdosCol = importHeaders.findIndex(h => h.toLowerCase() === 'nmdos');
  const obraCol  = importHeaders.findIndex(h => h.toLowerCase() === 'obrano');
  const plateCol = importHeaders.findIndex(h => h.toLowerCase() === 'matricula');
  const marcaCol = importHeaders.findIndex(h => h.toLowerCase() === 'marca');
  const modeloCol = importHeaders.findIndex(h => h.toLowerCase() === 'modelo');
  const refCol = importHeaders.findIndex(h => h.toLowerCase() === 'ref');
  const obsCol = importHeaders.findIndex(h => h.toLowerCase() === 'obs');
  const seguradoCol = importHeaders.findIndex(h => h.toLowerCase() === 'segurado');
  const nomeCol = importHeaders.findIndex(h => h.toLowerCase() === 'nome');
  const phoneCol = importHeaders.findIndex(h => h.toLowerCase() === 'u_contsega');
  const eurocodeCol = importHeaders.findIndex(h => h.toLowerCase() === 'eurocode');
  const dataObraCol = importHeaders.findIndex(h => h.toLowerCase() === 'dataobra');
  const dataServicoCol = importHeaders.findIndex(h => h.toLowerCase().replace('í','i').replace('ç','c') === 'dataservico');
  const horaInicioCol = importHeaders.findIndex(h => h.toLowerCase().replace('í','i') === 'hora_inicio');

  function parseHoraToMinutes(val) {
    if (val == null || val === '') return null;
    if (typeof val === 'number' && val < 1) return Math.round(val * 24 * 60);
    const str = String(val).trim();
    const match = str.match(/^(\d{1,2}):(\d{2})/);
    if (match) return parseInt(match[1]) * 60 + parseInt(match[2]);
    return null;
  }

  function excelDateToYMD(serial) {
    if (!serial) return null;
    if (typeof serial === 'number') {
      const epoch = new Date(1899, 11, 30);
      const d = new Date(epoch.getTime() + Math.floor(serial) * 86400000);
      return d.toISOString().slice(0, 10);
    }
    const s = String(serial).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    return null;
  }

  const encColSync = importHeaders.findIndex(h => h.toLowerCase() === 'numeros_encomendas');
  const recColSync = importHeaders.findIndex(h => h.toLowerCase() === 'numeros_rececao_mercadorias');
  const statusColSync = importHeaders.findIndex(h => h.toLowerCase() === 'status');
  const inactivePhcStatuses = new Set(['ANULADO', 'SEM EFEITO', 'REVISAR', 'SEM QIV', 'ORÇAMENTO', 'ORÇAMENTO - ENVIADO', 'Serviço Pronto', 'Serviço Realizado']);

  const codeToPortal = {};
  portals.forEach(p => { if (p.nmdos_code) codeToPortal[p.nmdos_code] = { id: p.id, type: p.portal_type || 'sm' }; });

  // Agrupar serviços por portal
  const byPortal = {};
  const recusadosByPortal = {}; // alimenta o aviso diário das 9h (não altera a importação)
  importExcelData.forEach(row => {
    const code = String(row[nmdosCol] || '').trim();
    const portalInfo = codeToPortal[code];
    if (!portalInfo) return;
    if (portalInfo.type === 'recalibra') return; // Recalibra: só entra via Importar Encomendas
    const plate = normalizePlate(row[plateCol]);
    if (!plate) return;
    const phcStatus = statusColSync >= 0 ? String(row[statusColSync] || '').trim() : '';
    if (phcStatus && inactivePhcStatuses.has(phcStatus)) return;

    const marca = row[marcaCol] ? String(row[marcaCol]).trim() : '';
    const modelo = row[modeloCol] ? String(row[modeloCol]).trim() : '';
    const car = [marca, modelo].filter(Boolean).join(' ') || 'Sem modelo';
    const ref = refCol >= 0 && row[refCol] ? String(row[refCol]).trim() : '';
    const eurocode = eurocodeCol >= 0 && row[eurocodeCol] ? String(row[eurocodeCol]).trim() : '';
    const segurado = seguradoCol >= 0 && row[seguradoCol] ? String(row[seguradoCol]).trim() : '';
    const obs = obsCol >= 0 && row[obsCol] ? String(row[obsCol]).trim() : '';
    const phone = phoneCol >= 0 && row[phoneCol] ? String(row[phoneCol]).trim() : '';
    const n_obra = obraCol >= 0 && row[obraCol] ? String(row[obraCol]).trim() : null;
    const createdAt = dataObraCol >= 0 ? excelDateToISO(row[dataObraCol]) : null;

    // ✅ MAPEAMENTO CORRECTO (confirmado com utilizador):
    // Nome do cliente (DB: client_name) → col K - Segurado
    const client_name = segurado || '';
    // Eurocode (DB: extra) → col N - Ref
    const extra = ref || '';
    // Observações (DB: notes) → vazio
    const notes = '';

    // Loja e SM: agenda automática se hora entre 09:00-18:00
    let scheduleDate = null, schedulePeriod = null;
    const horaMinSync = horaInicioCol >= 0 ? parseHoraToMinutes(row[horaInicioCol]) : null;
    if (horaMinSync !== null && horaMinSync >= 540 && horaMinSync < 1080) {
      scheduleDate = (dataServicoCol >= 0 ? excelDateToYMD(row[dataServicoCol]) : null)
                  || (dataObraCol >= 0 ? excelDateToYMD(row[dataObraCol]) : null);
      if (scheduleDate && portalInfo.type === 'loja') {
        schedulePeriod = horaMinSync < 840 ? 'Manhã' : 'Tarde';
      }
    }

    if (!byPortal[portalInfo.id]) byPortal[portalInfo.id] = [];
    byPortal[portalInfo.id].push({
      portal_id: portalInfo.id, plate, car,
      service: /^R\d+\.VR/i.test(String(ref || '').trim()) ? 'REP' : 'PB', // R001.VR-315 = reparação
      notes, extra, client_name, phone, status: 'NE', createdAt,
      date: scheduleDate || null, period: schedulePeriod || null,
      confirmed: false,  // sempre pré-agendamento ao importar do Excel
      n_obra: n_obra || null,
      order_ref: encColSync >= 0 && row[encColSync] ? String(row[encColSync]).trim().replace(/\.0$/, '') : null,
      reception_ref: recColSync >= 0 && row[recColSync] ? String(row[recColSync]).trim().replace(/\.0$/, '') : null
    });

    // RECUSADOS → aviso diário das 9h (além da importação normal)
    if (phcStatus === 'RECUSADO') {
      if (!recusadosByPortal[portalInfo.id]) recusadosByPortal[portalInfo.id] = [];
      recusadosByPortal[portalInfo.id].push({
        plate, car, n_obra: n_obra || null,
        data_obra: dataObraCol >= 0 ? excelDateToYMD(row[dataObraCol]) : null,
        data_servico: dataServicoCol >= 0 ? excelDateToYMD(row[dataServicoCol]) : null,
        client_name: client_name || null, obs: obs || null
      });
    }
  });

  const portalIds = Object.keys(byPortal);
  if (portalIds.length === 0) {
    showToast('Nenhum portal reconhecido no Excel', 'error');
    return;
  }

  document.getElementById('importProgress').style.display = 'block';
  document.getElementById('btnSyncImport').disabled = true;

  let totalCreated = 0, totalUpdated = 0, totalDeleted = 0, totalSkipped = 0, totalErrors = 0;
  const allErrorSamples = [];
  let done = 0;
  const total = portalIds.length;

  for (const portalId of portalIds) {
    const services = byPortal[portalId];
    const pct = Math.round(((done + 1) / total) * 100);
    document.getElementById('importProgressBar').style.width = pct + '%';
    document.getElementById('importProgressText').textContent = `A sincronizar portal ${done + 1}/${total} (${services.length} serviços)...`;

    try {
      const response = await authClient.authenticatedFetch('/.netlify/functions/sync-portal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ portal_id: parseInt(portalId), services })
      });
      const rawText = await response.text();
      let result;
      try {
        result = JSON.parse(rawText);
      } catch (parseErr) {
        throw new Error(`resposta inválida do servidor (HTTP ${response.status}): ${rawText.slice(0, 120)}`);
      }
      if (result.success) {
        totalCreated += result.data.created || 0;
        totalUpdated += result.data.updated || 0;
        totalDeleted += result.data.deleted || 0;
        totalSkipped += result.data.skipped || 0;
        totalErrors  += result.data.errors  || 0;
        if (result.data.error_samples?.length) allErrorSamples.push(...result.data.error_samples);
      }
    } catch (err) {
      console.error('Erro sync portal', portalId, err);
      totalErrors++;
      allErrorSamples.push('Erro de rede: ' + err.message);
    }
    done++;
  }

  // Sincronizar RECUSADOS por portal (alimenta o aviso das 9h; substitui o conjunto de cada loja)
  document.getElementById('importProgressText').textContent = 'A sincronizar recusados...';
  for (const portalId of portalIds) {
    try {
      await authClient.authenticatedFetch('/.netlify/functions/recusados', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ portal_id: parseInt(portalId), recusados: recusadosByPortal[portalId] || [] })
      });
    } catch (e) { console.warn('Sync recusados portal', portalId, e); }
  }

  document.getElementById('importProgressBar').style.width = '100%';
  document.getElementById('importProgressText').textContent = 'Sincronização concluída!';
  document.getElementById('btnSyncImport').disabled = false;

  const errorSamplesHtml = (totalErrors > 0 && allErrorSamples.length > 0)
    ? `<div style="margin-top:12px;padding:12px;background:#fef2f2;border-radius:8px;border:1px solid #fecaca;">
        <div style="font-size:13px;font-weight:700;color:#dc2626;margin-bottom:6px;">⚠️ Primeiros erros registados:</div>
        ${allErrorSamples.slice(0,5).map(e => `<div style="font-size:12px;color:#7f1d1d;font-family:monospace;margin-bottom:2px;">${e}</div>`).join('')}
       </div>`
    : '';

  document.getElementById('importResultsContent').innerHTML = `
    <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:12px;">
      <div style="text-align:center;padding:16px;background:#f0fdf4;border-radius:8px;border:1px solid #bbf7d0;">
        <div style="font-size:28px;font-weight:700;color:#16a34a;">${totalCreated}</div>
        <div style="font-size:13px;color:#6b7280;">Criados</div>
      </div>
      <div style="text-align:center;padding:16px;background:#eff6ff;border-radius:8px;border:1px solid #bfdbfe;">
        <div style="font-size:28px;font-weight:700;color:#2563eb;">${totalUpdated}</div>
        <div style="font-size:13px;color:#6b7280;">Agendados</div>
      </div>
      <div style="text-align:center;padding:16px;background:#fff7ed;border-radius:8px;border:1px solid #fed7aa;">
        <div style="font-size:28px;font-weight:700;color:#ea580c;">${totalDeleted}</div>
        <div style="font-size:13px;color:#6b7280;">Apagados</div>
      </div>
      <div style="text-align:center;padding:16px;background:#fef2f2;border-radius:8px;border:1px solid #fecaca;">
        <div style="font-size:28px;font-weight:700;color:#dc2626;">${totalErrors}</div>
        <div style="font-size:13px;color:#6b7280;">Erros</div>
      </div>
    </div>
    ${errorSamplesHtml}
  `;
  document.getElementById('importResults').style.display = 'block';
  showToast(`Sync concluído: ${totalCreated} criados, ${totalUpdated} agendados, ${totalDeleted} apagados`, 'success');
}

// ===== IMPORTAR ENCOMENDAS (actualiza existentes; cria novos só para portais Recalibra) =====
async function startSyncOrders() {
  if (!importExcelData.length) { showToast('Carrega primeiro um ficheiro Excel', 'error'); return; }
  if (!confirm('📦 IMPORTAR ENCOMENDAS\n\nO que vai acontecer:\n✅ Actualiza order_ref, eurocode e reception_ref nos processos existentes\n✅ Actualiza marca/modelo para serviços de portais Recalibra\n✅ Cria processos novos já confirmados para portais Recalibra\n❌ Não cria nem apaga processos dos outros portais\n\nTens a certeza?')) return;

  const norm = h => String(h || '').toLowerCase().trim();
  const plateCol     = importHeaders.findIndex(h => norm(h) === 'matricula');
  const encCol       = importHeaders.findIndex(h => norm(h) === 'numeros_encomendas');
  const recCol       = importHeaders.findIndex(h => norm(h) === 'numeros_rececao_mercadorias');
  const euroCol      = importHeaders.findIndex(h => norm(h) === 'eurocode');
  const refCol       = importHeaders.findIndex(h => norm(h) === 'ref');
  const nmdosCol     = importHeaders.findIndex(h => norm(h) === 'nmdos');
  const marcaCol     = importHeaders.findIndex(h => norm(h) === 'marca');
  const modeloCol    = importHeaders.findIndex(h => norm(h) === 'modelo');
  const dataServicoCol = importHeaders.findIndex(h => String(h||'').toLowerCase().trim().replace(/ç/g,'c').replace(/í/g,'i') === 'dataservico');
  const dataObraCol    = importHeaders.findIndex(h => norm(h) === 'dataobra');

  console.log('[SyncOrders] Colunas detectadas:', { plateCol, encCol, recCol, euroCol, refCol, dataServicoCol, dataObraCol, headers: importHeaders });

  if (plateCol < 0) {
    showToast(`❌ Coluna "matricula" não encontrada.\nColunas no Excel: ${importHeaders.map((h,i)=>`[${i}] ${h}`).join(', ')}`, 'error');
    return;
  }

  // Fetch all appointments portal by portal (endpoint requires portal_id)
  document.getElementById('importProgress').style.display = 'block';
  document.getElementById('importProgressText').textContent = 'A carregar processos...';
  document.getElementById('importProgressBar').style.width = '5%';

  let allAppts = [];
  const codeToPortalNorm = {};
  try {
    const portalList = portals && portals.length ? portals : (window._adminPortals || []);
    if (!portalList.length) {
      // Fallback: load portals first
      const pr = await authClient.authenticatedFetch('/.netlify/functions/portals');
      const pd = await pr.json();
      if (pd.success) portalList.push(...pd.data);
    }
    portalList.forEach(p => { if (p.nmdos_code) codeToPortalNorm[norm(p.nmdos_code)] = { id: p.id, type: p.portal_type || 'sm' }; });
    for (let pi = 0; pi < portalList.length; pi++) {
      const pct = Math.round(5 + (pi / Math.max(portalList.length, 1)) * 30);
      document.getElementById('importProgressBar').style.width = pct + '%';
      document.getElementById('importProgressText').textContent = `A carregar portal ${pi + 1}/${portalList.length}...`;
      const resp = await authClient.authenticatedFetch(`/.netlify/functions/appointments?portal_id=${portalList[pi].id}`);
      const json = await resp.json();
      if (json.success && json.data) {
        // Tag each appointment with its portal so the PUT body can include _portalId
        json.data.forEach(a => a._portalId = portalList[pi].id);
        allAppts.push(...json.data);
      }
    }
  } catch (e) {
    showToast('Erro ao carregar processos: ' + e.message, 'error');
    return;
  }

  const plateMap = {};
  allAppts.forEach(a => {
    const key = normalizePlate(a.plate);
    if (!plateMap[key]) plateMap[key] = [];
    plateMap[key].push(a);
  });

  let created = 0, updated = 0, notFound = 0, skipped = 0, errors = 0;
  const notFoundPlates = [];
  const createdDetails = []; // { plate, car }
  const updatedDetails = []; // { plate, order_ref, reception_ref, extra }
  const errorDetails = [];   // { plate, msg }
  const matchedSample = [];  // first 5 matched rows: { plate, encVal, recVal, refVal, euroVal }

  const rows = importExcelData.filter(row => row[plateCol]);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    document.getElementById('importProgressBar').style.width = Math.round(10 + (i / rows.length) * 88) + '%';
    document.getElementById('importProgressText').textContent = `A processar ${i + 1}/${rows.length}...`;

    const plate = normalizePlate(row[plateCol]);
    if (!plate) continue;

    const orderRef = encCol >= 0 && row[encCol]  ? String(row[encCol]).trim().replace(/\.0$/, '')  : null;
    const recRef   = recCol >= 0 && row[recCol]   ? String(row[recCol]).trim().replace(/\.0$/, '')  : null;
    const eurocode = euroCol >= 0 && row[euroCol] ? String(row[euroCol]).trim() : null;
    const refVal   = refCol  >= 0 && row[refCol]  ? String(row[refCol]).trim()  : null;
    const nmdosVal = nmdosCol >= 0 && row[nmdosCol] ? norm(row[nmdosCol]) : '';
    const matchedPortalInfo = nmdosVal ? codeToPortalNorm[nmdosVal] : null;
    const isRecalibra = matchedPortalInfo?.type === 'recalibra';
    const marca  = marcaCol  >= 0 && row[marcaCol]  ? String(row[marcaCol]).trim()  : '';
    const modelo = modeloCol >= 0 && row[modeloCol] ? String(row[modeloCol]).trim() : '';
    const carJoined = [marca, modelo].filter(Boolean).join(' ');
    const carVal = (isRecalibra && carJoined) ? carJoined : null;

    // Data do serviço a partir da coluna dataservico (para portais Recalibra)
    const rawSvcDate = dataServicoCol >= 0 && typeof row[dataServicoCol] === 'number'
      ? (excelDateToISO(row[dataServicoCol]) || '').slice(0, 10) || null : null;
    const serviceDate = (rawSvcDate && rawSvcDate > '1990-01-01') ? rawSvcDate : null;

    const existingList = plateMap[plate] || [];

    if (isRecalibra && matchedPortalInfo) {
      // Recalibra: verificar apenas dentro deste portal específico.
      // Matrículas que existem noutros portais não impedem a criação aqui.
      const existingInPortal = existingList.filter(a => a._portalId === matchedPortalInfo.id);

      if (!existingInPortal.length) {
        // Processo novo para este portal Recalibra → criar já confirmado, com data se disponível
        try {
          const resp = await authClient.authenticatedFetch('/.netlify/functions/appointments', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              plate: row[plateCol],
              car: carJoined || 'Sem modelo',
              service: 'CAL',
              status: recRef ? 'ST' : (orderRef ? 'VE' : 'NE'),
              order_ref: orderRef ? ('Enc.Axial ' + orderRef) : null,
              reception_ref: recRef || null,
              glass_eurocode: eurocode || null,
              extra: refVal || null,
              date: serviceDate || null,
              confirmed: true,
              _portalId: matchedPortalInfo.id
            })
          });
          const json = await resp.json();
          if (json.success) {
            created++;
            createdDetails.push({ plate, car: json.data?.car || carJoined || 'Sem modelo' });
            console.log(`[SyncOrders] ✅ criado ${plate} (Recalibra, data=${serviceDate||'sem data'})`);
          } else {
            errors++;
            errorDetails.push({ plate, msg: json.error || 'erro desconhecido ao criar' });
            console.error(`[SyncOrders] ❌ ${plate} erro ao criar:`, json);
          }
        } catch (e) { errors++; errorDetails.push({ plate, msg: e.message }); console.error(`[SyncOrders] ❌ ${plate} exceção ao criar:`, e); }
        continue;
      }

      // Processo já existe neste portal Recalibra → actualizar campos
      for (const existing of existingInPortal) {
        const updates = {};
        if (orderRef) updates.order_ref = 'Enc.Axial ' + orderRef;
        if (recRef)      updates.reception_ref  = recRef;
        if (eurocode)    updates.glass_eurocode = eurocode;
        if (refVal) {
          const existExtra = existing.extra || '';
          let extraParsed = null;
          try { extraParsed = JSON.parse(existExtra); } catch(e) {}
          updates.extra = (extraParsed && typeof extraParsed === 'object')
            ? JSON.stringify({ ...extraParsed, eurocode: refVal })
            : refVal;
        }
        if (recRef)    updates.status = 'ST';
        else if (orderRef && (!existing.status || existing.status === 'NE')) updates.status = 'VE';
        if (carVal) updates.car = carVal;
        // Preencher data de serviço se ainda não tem (não sobrescreve data manual já definida)
        if (serviceDate && !existing.date) updates.date = serviceDate;
        // Garantir que agendamentos Recalibra ficam com service=CAL
        if (existing.service !== 'CAL') updates.service = 'CAL';
        if (!Object.keys(updates).length) { skipped++; continue; }
        console.log(`[SyncOrders] PUT ${existing.id} (${plate}):`, updates);
        try {
          const resp = await authClient.authenticatedFetch(`/.netlify/functions/appointments/${existing.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...existing, ...updates, _portalId: existing._portalId })
          });
          const json = await resp.json();
          if (json.success || json.data) {
            updated++;
            updatedDetails.push({ plate, order_ref: json.data?.order_ref || null, reception_ref: json.data?.reception_ref || null, extra: json.data?.extra || null, status: json.data?.status || null, car: json.data?.car || null });
            console.log(`[SyncOrders] ✅ ${plate} (${existing.id}) → order_ref=${json.data?.order_ref} status=${json.data?.status}`);
          } else {
            errors++;
            const errMsg = json.error || json.message || resp.status || 'erro desconhecido';
            errorDetails.push({ plate, msg: errMsg });
            console.error(`[SyncOrders] ❌ ${plate} error:`, json);
          }
        } catch (e) { errors++; errorDetails.push({ plate, msg: e.message }); console.error(`[SyncOrders] ❌ ${plate} exception:`, e); }
      }
      continue;
    }

    // Portais não-Recalibra: criar se não existe no portal matched, ou actualizar os existentes
    if (!existingList.length) {
      if (matchedPortalInfo) {
        // Matrícula não existe → criar no portal correspondente
        try {
          const resp = await authClient.authenticatedFetch('/.netlify/functions/appointments', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              plate: row[plateCol],
              car: carJoined || 'Sem modelo',
              status: recRef ? 'ST' : (orderRef ? 'VE' : 'NE'),
              order_ref: orderRef ? ('Enc.Axial ' + orderRef) : null,
              reception_ref: recRef || null,
              glass_eurocode: eurocode || null,
              extra: refVal || null,
              confirmed: false,
              _portalId: matchedPortalInfo.id
            })
          });
          const json = await resp.json();
          if (json.success) {
            created++;
            createdDetails.push({ plate, car: json.data?.car || carJoined || 'Sem modelo' });
            console.log(`[SyncOrders] ✅ criado ${plate} (portal ${matchedPortalInfo.id})`);
          } else {
            errors++;
            errorDetails.push({ plate, msg: json.error || 'erro ao criar' });
          }
        } catch (e) { errors++; errorDetails.push({ plate, msg: e.message }); }
        continue;
      }
      notFound++; notFoundPlates.push(plate); continue;
    }

    if (matchedSample.length < 5) matchedSample.push({
      plate,
      enc: encCol >= 0 ? (row[encCol] != null && row[encCol] !== '' ? String(row[encCol]) : '(vazio)') : '(col N/A)',
      rec: recCol >= 0 ? (row[recCol] != null && row[recCol] !== '' ? String(row[recCol]) : '(vazio)') : '(col N/A)',
      ref: refCol >= 0 ? (row[refCol] != null && row[refCol] !== '' ? String(row[refCol]) : '(vazio)') : '(col N/A)',
    });

    for (const existing of existingList) {
      const updates = {};
      if (orderRef) updates.order_ref = 'Enc.Axial ' + orderRef;
      if (recRef)      updates.reception_ref  = recRef;
      if (eurocode)    updates.glass_eurocode = eurocode;
      if (refVal) {
        // ref column → glass code shown on card (extra field); preserve JSON if needed
        const existExtra = existing.extra || '';
        let extraParsed = null;
        try { extraParsed = JSON.parse(existExtra); } catch(e) {}
        updates.extra = (extraParsed && typeof extraParsed === 'object')
          ? JSON.stringify({ ...extraParsed, eurocode: refVal })
          : refVal;
      }
      // Status: 'ST' if glass received; 'VE' if glass ordered from supplier (numeros_encomendas)
      if (recRef)    updates.status = 'ST';
      else if (orderRef && (!existing.status || existing.status === 'NE')) updates.status = 'VE';

      if (carVal) updates.car = carVal;

      if (!Object.keys(updates).length) { skipped++; continue; }

      console.log(`[SyncOrders] PUT ${existing.id} (${plate}):`, updates);
      try {
        const resp = await authClient.authenticatedFetch(`/.netlify/functions/appointments/${existing.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...existing, ...updates, _portalId: existing._portalId })
        });
        const json = await resp.json();
        if (json.success || json.data) {
          updated++;
          updatedDetails.push({ plate, order_ref: json.data?.order_ref || null, reception_ref: json.data?.reception_ref || null, extra: json.data?.extra || null, status: json.data?.status || null, car: json.data?.car || null });
          console.log(`[SyncOrders] ✅ ${plate} (${existing.id}) → order_ref=${json.data?.order_ref} status=${json.data?.status}`);
        } else {
          errors++;
          const errMsg = json.error || json.message || resp.status || 'erro desconhecido';
          errorDetails.push({ plate, msg: errMsg });
          console.error(`[SyncOrders] ❌ ${plate} error:`, json);
        }
      } catch (e) { errors++; errorDetails.push({ plate, msg: e.message }); console.error(`[SyncOrders] ❌ ${plate} exception:`, e); }
    }
  }

  document.getElementById('importProgressBar').style.width = '100%';
  document.getElementById('importProgressText').textContent = 'Importação de encomendas concluída!';

  const colInfo = [
    encCol >= 0         ? `✅ encomendas[${encCol}]`      : '❌ encomendas',
    recCol >= 0         ? `✅ receção[${recCol}]`          : '❌ receção',
    refCol >= 0         ? `✅ ref[${refCol}]`              : '❌ ref',
    euroCol >= 0        ? `✅ eurocode[${euroCol}]`        : '❌ eurocode',
    dataServicoCol >= 0 ? `✅ dataservico[${dataServicoCol}]` : '❌ dataservico',
  ].join(' · ');

  document.getElementById('importResultsContent').innerHTML = `
    <div style="margin-top:10px;padding:8px 12px;background:#eff6ff;border-radius:8px;font-size:11px;color:#1d4ed8;font-family:monospace;">
      Colunas: ${colInfo}
    </div>
    <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin-top:12px;">
      <div style="text-align:center;padding:16px;background:#eff6ff;border-radius:8px;border:1px solid #bfdbfe;">
        <div style="font-size:28px;font-weight:700;color:#2563eb;">${created}</div>
        <div style="font-size:13px;color:#6b7280;">Criados</div>
      </div>
      <div style="text-align:center;padding:16px;background:#f0fdf4;border-radius:8px;border:1px solid #bbf7d0;">
        <div style="font-size:28px;font-weight:700;color:#16a34a;">${updated}</div>
        <div style="font-size:13px;color:#6b7280;">Actualizados</div>
      </div>
      <div style="text-align:center;padding:16px;background:#f9fafb;border-radius:8px;border:1px solid #e5e7eb;">
        <div style="font-size:28px;font-weight:700;color:#6b7280;">${skipped}</div>
        <div style="font-size:13px;color:#6b7280;">Sem dados novos</div>
      </div>
      <div style="text-align:center;padding:16px;background:#fef3c7;border-radius:8px;border:1px solid #fcd34d;">
        <div style="font-size:28px;font-weight:700;color:#d97706;">${notFound}</div>
        <div style="font-size:13px;color:#6b7280;">Não encontrados</div>
      </div>
      <div style="text-align:center;padding:16px;background:#fef2f2;border-radius:8px;border:1px solid #fecaca;">
        <div style="font-size:28px;font-weight:700;color:#dc2626;">${errors}</div>
        <div style="font-size:13px;color:#6b7280;">Erros</div>
      </div>
    </div>
    ${createdDetails.length ? `<div style="margin-top:14px;padding:10px 14px;background:#eff6ff;border-radius:8px;font-size:12px;color:#1d4ed8;">
      <strong>Criados (${createdDetails.length}) — Recalibra:</strong>
      <div style="margin-top:6px;display:flex;flex-direction:column;gap:3px;max-height:160px;overflow-y:auto;">
        ${createdDetails.map(d => `<span><strong>${d.plate}</strong> → 🚗 ${d.car} · ✅ confirmado</span>`).join('')}
      </div>
    </div>` : ''}
    ${updatedDetails.length ? `<div style="margin-top:14px;padding:10px 14px;background:#f0fdf4;border-radius:8px;font-size:12px;color:#166534;">
      <strong>Actualizados (${updatedDetails.length}):</strong>
      <div style="margin-top:6px;display:flex;flex-direction:column;gap:3px;max-height:160px;overflow-y:auto;">
        ${updatedDetails.map(d => `<span><strong>${d.plate}</strong> → ${[d.order_ref ? '📦 '+d.order_ref : '', d.reception_ref ? '✅ '+d.reception_ref : '', d.status ? '🔵 '+d.status : '', d.car ? '🚗 '+d.car : '', d.extra ? '🔲 '+(d.extra.length>30?d.extra.slice(0,30)+'…':d.extra) : ''].filter(Boolean).join(', ') || '(sem dados)'}</span>`).join('')}
      </div>
    </div>` : ''}
    ${matchedSample.length ? `<div style="margin-top:10px;padding:10px 14px;background:#f5f3ff;border-radius:8px;font-size:11px;color:#5b21b6;font-family:monospace;">
      <strong>Amostra de matrículas encontradas (primeiras ${matchedSample.length}):</strong>
      <div style="margin-top:6px;display:flex;flex-direction:column;gap:3px;">
        ${matchedSample.map(d => `<span><strong>${d.plate}</strong> → encomenda: <em>${d.enc}</em> | receção: <em>${d.rec}</em> | ref: <em>${d.ref}</em></span>`).join('')}
      </div>
    </div>` : ''}
    ${errorDetails.length ? `<div style="margin-top:10px;padding:10px 14px;background:#fef2f2;border-radius:8px;font-size:12px;color:#dc2626;">
      <strong>Erros (${errorDetails.length}) — primeiros 5:</strong>
      <div style="margin-top:6px;display:flex;flex-direction:column;gap:3px;">
        ${errorDetails.slice(0,5).map(d => `<span><strong>${d.plate}</strong>: ${d.msg}</span>`).join('')}
      </div>
    </div>` : ''}
  `;
  document.getElementById('importResults').style.display = 'block';
  showToast(`Encomendas importadas: ${created} criados, ${updated} actualizados, ${notFound} não encontrados`, (created > 0 || updated > 0) ? 'success' : 'info');
}
// Normaliza order_refs existentes que são apenas números (sem prefixo "Enc.Axial")
async function fixEncAxialPrefix() {
  if (!confirm('🔧 NORMALIZAR PREFIXO "Enc.Axial"\n\nVai adicionar "Enc.Axial " a todos os order_refs que são apenas números (sem prefixo).\n\nTens a certeza?')) return;

  const btn = document.getElementById('btnFixEncAxial');
  if (btn) { btn.disabled = true; btn.textContent = '🔄 A normalizar...'; }

  try {
    const portalsResp = await window.authClient.authenticatedFetch('/.netlify/functions/portals');
    const portalsData = await portalsResp.json();
    const portalList = portalsData.portals || portalsData || [];

    let allAppts = [];
    for (const portal of portalList) {
      try {
        const resp = await window.authClient.authenticatedFetch(`/.netlify/functions/appointments?portal_id=${portal.id}&limit=9999`);
        const json = await resp.json();
        if (json.data) {
          json.data.forEach(a => { a._portalId = portal.id; });
          allAppts.push(...json.data);
        }
      } catch(e) { console.warn(`[fixEncAxial] portal ${portal.id}:`, e.message); }
    }

    const toFix = allAppts.filter(a => {
      if (!a.order_ref) return false;
      const v = String(a.order_ref).trim();
      if (v.toLowerCase().startsWith('enc.axial')) return false;
      return /^\d+$/.test(v);
    });

    if (!toFix.length) {
      showToast('✅ Todos os order_refs já têm o prefixo Enc.Axial', 'success');
      return;
    }

    let fixed = 0, errors = 0;
    for (const a of toFix) {
      try {
        const resp = await window.authClient.authenticatedFetch(`/.netlify/functions/appointments/${a.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...a, order_ref: 'Enc.Axial ' + a.order_ref.trim(), _portalId: a._portalId })
        });
        if (resp.ok) fixed++;
        else errors++;
      } catch(e) { errors++; }
    }

    showToast(`✅ ${fixed} order_refs corrigidos${errors ? `, ${errors} erros` : ''}`, fixed > 0 ? 'success' : 'error');
  } catch(e) {
    showToast('❌ Erro: ' + e.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔧 Normalizar Enc.Axial'; }
  }
}

function generatePassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let pass = '';
  for (let i = 0; i < 8; i++) {
    pass += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  document.getElementById('userPassword').value = pass;
}

function copyPassword() {
  const pass = document.getElementById('userPassword').value;
  if (!pass) {
    showToast('Nenhuma password para copiar', 'error');
    return;
  }
  navigator.clipboard.writeText(pass).then(() => {
    showToast('Password copiada!', 'success');
  }).catch(() => {
    // Fallback para browsers antigos
    const temp = document.createElement('input');
    temp.value = pass;
    document.body.appendChild(temp);
    temp.select();
    document.execCommand('copy');
    document.body.removeChild(temp);
    showToast('Password copiada!', 'success');
  });
}

// ===== CONFIGURAÇÕES =====
let settingsLoaded = false;

async function loadSettings() {
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/settings');
    const data = await response.json();
    if (data.success) {
      const s = data.data;
      // Ligeiros
      document.getElementById('timePB_L').value = s.serviceTimes?.PB_L ?? s.serviceTimes?.PB ?? 90;
      document.getElementById('timeLT_L').value = s.serviceTimes?.LT_L ?? s.serviceTimes?.LT ?? 45;
      document.getElementById('timeOC_L').value = s.serviceTimes?.OC_L ?? s.serviceTimes?.OC ?? 60;
      document.getElementById('timeTETO_L').value = s.serviceTimes?.TETO_L ?? 90;
      document.getElementById('timeREP_L').value = s.serviceTimes?.REP_L ?? s.serviceTimes?.REP ?? 30;
      document.getElementById('timePOL_L').value = s.serviceTimes?.POL_L ?? s.serviceTimes?.POL ?? 45;
      document.getElementById('timeRV_L').value = s.serviceTimes?.RV_L ?? 30;
      // Pesados
      document.getElementById('timePB_P').value = s.serviceTimes?.PB_P ?? 120;
      document.getElementById('timeLT_P').value = s.serviceTimes?.LT_P ?? 60;
      document.getElementById('timeOC_P').value = s.serviceTimes?.OC_P ?? 90;
      document.getElementById('timeTETO_P').value = s.serviceTimes?.TETO_P ?? 120;
      document.getElementById('timeREP_P').value = s.serviceTimes?.REP_P ?? 45;
      document.getElementById('timePOL_P').value = s.serviceTimes?.POL_P ?? 60;
      document.getElementById('timeRV_P').value = s.serviceTimes?.RV_P ?? 45;
      // Autocarros
      document.getElementById('timePB_A').value = s.serviceTimes?.PB_A ?? 150;
      document.getElementById('timeLT_A').value = s.serviceTimes?.LT_A ?? 75;
      document.getElementById('timeOC_A').value = s.serviceTimes?.OC_A ?? 105;
      document.getElementById('timeTETO_A').value = s.serviceTimes?.TETO_A ?? 150;
      document.getElementById('timeREP_A').value = s.serviceTimes?.REP_A ?? 45;
      document.getElementById('timePOL_A').value = s.serviceTimes?.POL_A ?? 60;
      document.getElementById('timeRV_A').value = s.serviceTimes?.RV_A ?? 60;
      // Calibragem ADAS
      document.getElementById('timeCALIB_EXTRA_L').value = s.serviceTimes?.CALIB_EXTRA_L ?? 30;
      document.getElementById('timeCALIB_EXTRA_P').value = s.serviceTimes?.CALIB_EXTRA_P ?? 45;
      document.getElementById('timeCALIB_EXTRA_A').value = s.serviceTimes?.CALIB_EXTRA_A ?? 45;
      // Vistoria (um só tempo, seja qual for o veículo)
      document.getElementById('timeVIST').value = s.serviceTimes?.VIST_L ?? 180;
      // Rota
      document.getElementById('avgSpeed').value = s.avgSpeedKmh ?? 50;
      document.getElementById('fuelConsumption').value = s.fuelPer100km ?? 7.5;
      document.getElementById('fuelPrice').value = s.fuelPricePerLiter ?? 1.65;
      settingsLoaded = true;
    }
  } catch (err) {
    console.error('Erro ao carregar configurações:', err);
  }
}

async function saveSettings() {
  const settings = {
    serviceTimes: {
      PB_L: parseInt(document.getElementById('timePB_L').value) || 90,
      LT_L: parseInt(document.getElementById('timeLT_L').value) || 45,
      OC_L: parseInt(document.getElementById('timeOC_L').value) || 60,
      TETO_L: parseInt(document.getElementById('timeTETO_L').value) || 90,
      REP_L: parseInt(document.getElementById('timeREP_L').value) || 30,
      POL_L: parseInt(document.getElementById('timePOL_L').value) || 45,
      RV_L: parseInt(document.getElementById('timeRV_L').value) || 30,
      PB_P: parseInt(document.getElementById('timePB_P').value) || 120,
      LT_P: parseInt(document.getElementById('timeLT_P').value) || 60,
      OC_P: parseInt(document.getElementById('timeOC_P').value) || 90,
      TETO_P: parseInt(document.getElementById('timeTETO_P').value) || 120,
      REP_P: parseInt(document.getElementById('timeREP_P').value) || 45,
      POL_P: parseInt(document.getElementById('timePOL_P').value) || 60,
      RV_P: parseInt(document.getElementById('timeRV_P').value) || 45,
      PB_A: parseInt(document.getElementById('timePB_A').value) || 150,
      LT_A: parseInt(document.getElementById('timeLT_A').value) || 75,
      OC_A: parseInt(document.getElementById('timeOC_A').value) || 105,
      TETO_A: parseInt(document.getElementById('timeTETO_A').value) || 150,
      REP_A: parseInt(document.getElementById('timeREP_A').value) || 45,
      POL_A: parseInt(document.getElementById('timePOL_A').value) || 60,
      RV_A: parseInt(document.getElementById('timeRV_A').value) || 60,
      CALIB_EXTRA_L: parseInt(document.getElementById('timeCALIB_EXTRA_L').value) || 30,
      CALIB_EXTRA_P: parseInt(document.getElementById('timeCALIB_EXTRA_P').value) || 45,
      CALIB_EXTRA_A: parseInt(document.getElementById('timeCALIB_EXTRA_A').value) || 45,
      VIST_L: parseInt(document.getElementById('timeVIST').value) || 180,
      VIST_P: parseInt(document.getElementById('timeVIST').value) || 180,
      VIST_A: parseInt(document.getElementById('timeVIST').value) || 180
    },
    avgSpeedKmh: parseFloat(document.getElementById('avgSpeed').value) || 50,
    fuelPer100km: parseFloat(document.getElementById('fuelConsumption').value) || 7.5,
    fuelPricePerLiter: parseFloat(document.getElementById('fuelPrice').value) || 1.65
  };

  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings)
    });
    const data = await response.json();
    if (data.success) {
      showToast('Configurações guardadas', 'success');
      const status = document.getElementById('settingsSaveStatus');
      status.style.display = 'inline';
      setTimeout(() => { status.style.display = 'none'; }, 3000);
    } else {
      showToast(data.error || 'Erro ao guardar', 'error');
    }
  } catch (err) {
    console.error('Erro ao guardar configurações:', err);
    showToast('Erro ao guardar configurações', 'error');
  }
}

async function cleanupImported() {
  if (!confirm('Eliminar PERMANENTEMENTE todos os serviços importados por confirmar com data até hoje, em todas as lojas?\n\nEsta ação não pode ser revertida.')) return;
  const btn = document.getElementById('btnCleanupImported');
  const status = document.getElementById('cleanupImportedStatus');
  if (btn) { btn.disabled = true; btn.style.opacity = '0.6'; }
  if (status) { status.style.display = 'inline'; status.style.color = '#6b7280'; status.textContent = 'A eliminar...'; }
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/cleanup-imported', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    });
    const data = await response.json();
    if (data.success) {
      if (status) { status.style.color = '#16a34a'; status.textContent = `✅ ${data.removed} serviço(s) eliminado(s)`; }
      showToast(`${data.removed} serviço(s) importado(s) eliminado(s)`, 'success');
    } else {
      if (status) { status.style.color = '#dc2626'; status.textContent = '❌ ' + (data.error || 'Erro'); }
      showToast(data.error || 'Erro ao limpar', 'error');
    }
  } catch (err) {
    console.error('Erro ao limpar importados:', err);
    if (status) { status.style.color = '#dc2626'; status.textContent = '❌ Erro de ligação'; }
    showToast('Erro ao limpar importados', 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
  }
}

// Carregar settings ao abrir a tab
document.querySelectorAll('.nav-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    if (tab.dataset.tab === 'settings' && !settingsLoaded) {
      loadSettings();
      loadDGEGPrice();
    }
    if (tab.dataset.tab === 'reports') {
      initReportFilters();
    }
  });
});

// Buscar preço DGEG
async function loadDGEGPrice() {
  const el = document.getElementById('dgegPrice');
  if (!el) return;
  el.textContent = 'A carregar...';
  try {
    const response = await authClient.authenticatedFetch('/.netlify/functions/fuel-price');
    const data = await response.json();
    if (data.success && data.data) {
      const d = data.data;
      const sourceText = d.source === 'DGEG' ? 'DGEG (média de ' + (d.stations || '?') + ' postos)' : d.source;
      const dateText = d.date ? new Date(d.date).toLocaleString('pt-PT', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' }) : '';
      el.innerHTML = '<strong style="font-size:18px;color:#1e40af;">' + d.price.toFixed(3) + ' €/litro</strong>' +
        '<br><span style="color:#6b7280;font-size:11px;">Fonte: ' + sourceText + (d.cached ? ' (cache)' : '') + ' · ' + dateText + '</span>';
      
      document.getElementById('fuelPriceInfo').textContent = 'Este valor é usado como fallback se a DGEG estiver indisponível';
    }
  } catch (err) {
    el.textContent = 'Erro ao carregar preço da DGEG';
    console.error('Erro DGEG:', err);
  }
}

async function refreshFuelPrice() {
  showToast('A atualizar preço da DGEG...', 'info');
  await loadDGEGPrice();
  showToast('Preço DGEG atualizado', 'success');
}

// ===== BACKUP GERAL (admin) =====
document.getElementById('adminBtnExportBackup')?.addEventListener('click', async () => {
  const btn = document.getElementById('adminBtnExportBackup');
  btn.textContent = '⏳ A exportar...';
  btn.disabled = true;
  try {
    const token = authClient?.getToken?.() || '';
    const resp = await fetch('/.netlify/functions/backup-all', {
      headers: { 'Authorization': `Bearer ${token}` }
    });

    // Verificar se é JSON válido antes de fazer parse
    const contentType = resp.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error(`Função não encontrada (HTTP ${resp.status}). Verifica se backup-all.js está em netlify/functions/.`);
    }

    const data = await resp.json();
    if (!data.success) throw new Error(data.error || 'Erro');
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}_${String(now.getHours()).padStart(2,'0')}${String(now.getMinutes()).padStart(2,'0')}`;
    const filename = `backup_GERAL_${stamp}.json`;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.click();
    URL.revokeObjectURL(url);
    showToast(`✅ Backup guardado: ${filename} (${data.total} agendamentos)`, 'success');
  } catch(e) {
    showToast('❌ Erro no backup: ' + e.message, 'error');
  } finally {
    btn.textContent = '💾 Fazer Backup Agora';
    btn.disabled = false;
  }
});

document.getElementById('adminBtnChooseRestore')?.addEventListener('click', () => {
  document.getElementById('adminRestoreFile')?.click();
});

document.getElementById('adminRestoreFile')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const statusEl = document.getElementById('adminRestoreStatus');
  statusEl.style.display = 'block';
  statusEl.style.color = '#6b7280';
  statusEl.textContent = '⏳ A ler ficheiro...';
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    const toRestore = data.appointments || (Array.isArray(data) ? data : []);
    if (!toRestore.length) { statusEl.style.color='#dc2626'; statusEl.textContent='❌ Ficheiro vazio ou inválido.'; return; }
    statusEl.textContent = `⏳ A restaurar ${toRestore.length} agendamentos...`;
    const token = authClient?.getToken?.() || '';
    let created = 0, skipped = 0, errors = 0;
    for (const appt of toRestore) {
      const { id, portal_name, ...payload } = appt;
      try {
        const resp = await fetch(`/.netlify/functions/appointments?portal_id=${appt.portal_id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
          body: JSON.stringify(payload)
        });
        const r = await resp.json();
        if (resp.status === 409 || !r.success) skipped++;
        else created++;
      } catch { errors++; }
    }
    statusEl.style.color = '#16a34a';
    statusEl.textContent = `✅ ${created} restaurados, ${skipped} ignorados (já existiam)${errors ? `, ${errors} erros` : ''}.`;
  } catch(err) {
    statusEl.style.color = '#dc2626';
    statusEl.textContent = '❌ Erro: ' + err.message;
  }
  e.target.value = '';
});

// ===== RELATÓRIOS =====
let reportCharts = {};

function initReportFilters() {
  // Preencher selector de portais
  const sel = document.getElementById('reportPortal');
  if (!sel || sel.options.length > 1) return;
  const portals = window._adminPortals || [];
  portals.forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    sel.appendChild(opt);
  });

  // Default: mês actual
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
  document.getElementById('reportFrom').value = ym;
  document.getElementById('reportTo').value = ym;
}

let _currentReportParams = null; // portal_id, date_from, date_to for detail drill-down

async function showKpiDetail(type) {
  if (!_currentReportParams) return;
  const { portalId, dateFrom, dateTo } = _currentReportParams;

  const titles = { agendados: 'Agendados', realizados: 'Realizados', nao_realizados: 'Não Realizados' };
  const modal = document.getElementById('kpiDetailModal');
  const body  = document.getElementById('kpiDetailBody');
  document.getElementById('kpiDetailTitle').textContent = titles[type] || 'Detalhe';
  body.innerHTML = '<p style="color:#6b7280;padding:20px 0;">A carregar…</p>';
  modal.classList.add('show');

  try {
    const token = authClient.getToken();
    const resp = await fetch(
      `/.netlify/functions/reports?portal_id=${portalId}&date_from=${dateFrom}&date_to=${dateTo}&list=${type}`,
      { headers: { Authorization: 'Bearer ' + token } }
    );
    const data = await resp.json();
    if (!data.success) throw new Error(data.error || 'Erro');

    const rows = data.data;
    if (!rows.length) {
      body.innerHTML = '<p style="text-align:center;color:#6b7280;padding:32px 0;">Nenhum registo encontrado.</p>';
      return;
    }

    const isNR = type === 'nao_realizados';
    const fmtD = iso => {
      if (!iso) return '—';
      const s = String(iso).slice(0, 10); // extract YYYY-MM-DD regardless of backend format
      const d = new Date(s + 'T12:00:00');
      return isNaN(d) ? '—' : d.toLocaleDateString('pt-PT', { day: '2-digit', month: '2-digit', year: '2-digit' });
    };

    const thStyle = 'padding:9px 12px;text-align:left;font-size:12px;font-weight:700;color:#6b7280;text-transform:uppercase;letter-spacing:.04em;border-bottom:2px solid #e2e8f0;white-space:nowrap;';
    const tdStyle = 'padding:9px 12px;font-size:13px;border-bottom:1px solid #f1f5f9;vertical-align:middle;';

    const extraTh = isNR ? `<th style="${thStyle}">Motivo</th><th style="${thStyle}">Dias em aberto</th>` : '';

    const rowsHTML = rows.map(r => {
      let extra = '';
      if (isNR) {
        const motivo = r.not_done_reason || '—';
        const days = r.days_to_close != null ? r.days_to_close : '—';
        const daysBadge = r.days_to_close != null
          ? `<span style="background:${r.days_to_close > 3 ? '#fee2e2' : '#f0fdf4'};color:${r.days_to_close > 3 ? '#dc2626' : '#16a34a'};font-weight:700;border-radius:6px;padding:2px 8px;font-size:12px;">${days === 0 ? 'mesmo dia' : days + 'd'}</span>`
          : '—';
        extra = `<td style="${tdStyle}">${motivo}</td><td style="${tdStyle}">${daysBadge}</td>`;
      }
      return `<tr>
        <td style="${tdStyle}">${fmtD(r.date)}</td>
        <td style="${tdStyle}"><strong>${r.plate || '—'}</strong></td>
        <td style="${tdStyle}">${r.car || '—'}</td>
        <td style="${tdStyle}">${r.service || '—'}</td>
        <td style="${tdStyle}">${r.locality || '—'}</td>
        ${extra}
      </tr>`;
    }).join('');

    body.innerHTML = `
      <div style="margin-bottom:10px;font-size:13px;color:#6b7280;">${rows.length} registo${rows.length > 1 ? 's' : ''}</div>
      <div style="overflow-x:auto;">
        <table style="width:100%;border-collapse:collapse;">
          <thead><tr>
            <th style="${thStyle}">Data</th>
            <th style="${thStyle}">Matrícula</th>
            <th style="${thStyle}">Viatura</th>
            <th style="${thStyle}">Serviço</th>
            <th style="${thStyle}">Localidade</th>
            ${extraTh}
          </tr></thead>
          <tbody>${rowsHTML}</tbody>
        </table>
      </div>`;
  } catch(e) {
    body.innerHTML = `<p style="color:#dc2626;padding:20px 0;">Erro: ${e.message}</p>`;
  }
}

async function generateReport() {
  const portalId = document.getElementById('reportPortal').value;
  const fromMonth = document.getElementById('reportFrom').value;
  const toMonth   = document.getElementById('reportTo').value;
  if (!portalId || !fromMonth || !toMonth) { showToast('Preenche todos os campos', 'error'); return; }

  const dateFrom = fromMonth + '-01';
  const dateTo   = toMonth + '-' + new Date(toMonth.split('-')[0], toMonth.split('-')[1], 0).getDate();
  _currentReportParams = { portalId, dateFrom, dateTo };

  document.getElementById('reportLoading').style.display = 'block';
  document.getElementById('reportContent').style.display = 'none';
  document.getElementById('btnDownloadPDF').style.display = 'none';

  try {
    const token = authClient.getToken();
    const resp = await fetch(`/.netlify/functions/reports?portal_id=${portalId}&date_from=${dateFrom}&date_to=${dateTo}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await resp.json();
    if (!data.success) throw new Error(data.error);
    renderReport(data);
  } catch(e) {
    showToast('Erro: ' + e.message, 'error');
  } finally {
    document.getElementById('reportLoading').style.display = 'none';
  }
}

function _renderTeamSection(teamStats) {
  const sec = document.getElementById('reportTeamSection');
  if (!sec) return;
  if (!teamStats || !teamStats.length) {
    sec.innerHTML = `
      <div style="border-top:2px solid #7c3aed;padding-top:24px;margin-top:32px;">
        <h3 style="font-size:16px;font-weight:700;color:#7c3aed;margin-bottom:12px;">⏱️ Equipa — Tempos e Rentabilidade</h3>
        <p style="color:#94a3b8;font-size:13px;">Sem registos de check-in/check-out para o período selecionado.</p>
      </div>`;
    sec.style.display = 'block';
    return;
  }

  const fmtT = iso => iso ? new Date(iso).toLocaleTimeString('pt-PT',{hour:'2-digit',minute:'2-digit'}) : '—';
  const fmtD = d => d ? new Date(String(d).slice(0,10)+'T12:00:00').toLocaleDateString('pt-PT',{weekday:'short',day:'2-digit',month:'2-digit'}) : '—';
  const fmtH = h => (h==null||isNaN(h)) ? '—' : `${Math.floor(h)}h${String(Math.round((h-Math.floor(h))*60)).padStart(2,'0')}`;

  const daysWithBoth = teamStats.filter(r => r.checkin_at && r.checkout_at);
  const totalNetHrs = daysWithBoth.reduce((s,r) => s + Math.max(0, parseFloat(r.hours_raw||0) - 1), 0);
  const avgNetHrs = daysWithBoth.length ? totalNetHrs / daysWithBoth.length : 0;
  const totalServices = teamStats.reduce((s,r) => s + parseInt(r.services_done||0), 0);
  const avgServices = teamStats.length ? totalServices / teamStats.length : 0;
  const totalKm = teamStats.reduce((s,r) => s + parseFloat(r.km_day||0), 0);
  const servicesPerHour = totalNetHrs > 0 ? totalServices / totalNetHrs : 0;

  const fuelPer100 = parseFloat(document.getElementById('fuelConsumption')?.value) || 7.5;
  const fuelPricePerLtr = parseFloat(document.getElementById('fuelPrice')?.value) || 1.65;
  const calcFuelCost = km => km * fuelPer100 / 100 * fuelPricePerLtr;
  const totalFuelCost = calcFuelCost(totalKm);
  const avgCostPerService = totalServices > 0 ? totalFuelCost / totalServices : 0;
  // Média do período: total de km a dividir pelo total de serviços — não a
  // média das médias diárias, que daria peso igual a um dia de 1 serviço e a
  // um de 4.
  const avgKmPerService = totalServices > 0 ? (totalKm / totalServices).toFixed(1) + ' km' : '—';

  sec.innerHTML = `
    <div style="border-top:2px solid #7c3aed;padding-top:24px;margin-top:32px;">
      <h3 style="font-size:16px;font-weight:700;color:#7c3aed;margin-bottom:16px;">⏱️ Equipa — Tempos e Rentabilidade</h3>
      <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin-bottom:20px;">
        <div style="background:#f5f3ff;border-radius:10px;padding:14px;text-align:center;">
          <div style="font-size:11px;font-weight:700;color:#7c3aed;margin-bottom:4px;">DIAS REGISTADOS</div>
          <div style="font-size:26px;font-weight:900;color:#7c3aed;">${teamStats.length}</div>
        </div>
        <div style="background:#f0fdf4;border-radius:10px;padding:14px;text-align:center;">
          <div style="font-size:11px;font-weight:700;color:#16a34a;margin-bottom:4px;">MÉDIA HORAS/DIA</div>
          <div style="font-size:26px;font-weight:900;color:#16a34a;">${fmtH(avgNetHrs)}</div>
        </div>
        <div style="background:#eff6ff;border-radius:10px;padding:14px;text-align:center;">
          <div style="font-size:11px;font-weight:700;color:#1d4ed8;margin-bottom:4px;">MÉDIA SERV./DIA</div>
          <div style="font-size:26px;font-weight:900;color:#1d4ed8;">${avgServices.toFixed(1)}</div>
        </div>
        <div style="background:#fff7ed;border-radius:10px;padding:14px;text-align:center;">
          <div style="font-size:11px;font-weight:700;color:#ea580c;margin-bottom:4px;">SERV./HORA</div>
          <div style="font-size:26px;font-weight:900;color:#ea580c;">${servicesPerHour.toFixed(2)}</div>
        </div>
        <div style="background:#fdf4ff;border-radius:10px;padding:14px;text-align:center;">
          <div style="font-size:11px;font-weight:700;color:#9333ea;margin-bottom:4px;">CUSTO/SERVIÇO</div>
          <div style="font-size:26px;font-weight:900;color:#9333ea;">${avgCostPerService.toFixed(2)}€</div>
          <div style="font-size:10px;color:#94a3b8;margin-top:2px;">${totalFuelCost.toFixed(2)}€ total combust.</div>
        </div>
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead><tr style="background:#f5f3ff;">
          <th style="padding:9px 10px;text-align:left;font-weight:700;color:#7c3aed;border-bottom:2px solid #e2e8f0;">Data</th>
          <th style="padding:9px 10px;text-align:center;font-weight:700;color:#7c3aed;border-bottom:2px solid #e2e8f0;">Entrada</th>
          <th style="padding:9px 10px;text-align:center;font-weight:700;color:#7c3aed;border-bottom:2px solid #e2e8f0;">Saída</th>
          <th style="padding:9px 10px;text-align:center;font-weight:700;color:#7c3aed;border-bottom:2px solid #e2e8f0;">Horas líq.</th>
          <th style="padding:9px 10px;text-align:center;font-weight:700;color:#7c3aed;border-bottom:2px solid #e2e8f0;">Serviços</th>
          <th style="padding:9px 10px;text-align:center;font-weight:700;color:#7c3aed;border-bottom:2px solid #e2e8f0;">KM</th>
          <th style="padding:9px 10px;text-align:center;font-weight:700;color:#0891b2;border-bottom:2px solid #e2e8f0;">KM/serviço</th>
          <th style="padding:9px 10px;text-align:center;font-weight:700;color:#7c3aed;border-bottom:2px solid #e2e8f0;">Serv./hora</th>
          <th style="padding:9px 10px;text-align:center;font-weight:700;color:#9333ea;border-bottom:2px solid #e2e8f0;">Custo combust.</th>
          <th style="padding:9px 10px;text-align:center;font-weight:700;color:#9333ea;border-bottom:2px solid #e2e8f0;">€/serviço</th>
        </tr></thead>
        <tbody>
          ${teamStats.map((r,i) => {
            const hrsRaw = r.checkin_at && r.checkout_at ? parseFloat(r.hours_raw||0) : null;
            const net = hrsRaw != null ? Math.max(0, hrsRaw - 1) : null;
            const svcs = parseInt(r.services_done||0);
            const sph = net > 0 ? (svcs / net).toFixed(2) : '—';
            const km = parseFloat(r.km_day||0);
            const fuelCost = calcFuelCost(km);
            const cps = svcs > 0 ? (fuelCost / svcs).toFixed(2) + '€' : '—';
            const kps = svcs > 0 ? (km / svcs).toFixed(1) + ' km' : '—';
            return `<tr style="border-bottom:1px solid #f1f5f9;${i%2===0?'background:#fafafa':''}">
              <td style="padding:8px 10px;font-weight:600;">${fmtD(r.date)}</td>
              <td style="padding:8px 10px;text-align:center;color:${r.checkin_auto?'#94a3b8':'#16a34a'};font-weight:600;">${fmtT(r.checkin_at)}${r.checkin_auto?' *':''}</td>
              <td style="padding:8px 10px;text-align:center;color:${r.checkout_auto?'#94a3b8':'#1d4ed8'};font-weight:600;">${fmtT(r.checkout_at)}${r.checkout_auto?' *':''}</td>
              <td style="padding:8px 10px;text-align:center;font-weight:700;color:#7c3aed;">${fmtH(net)}</td>
              <td style="padding:8px 10px;text-align:center;font-weight:700;">${svcs}</td>
              <td style="padding:8px 10px;text-align:center;">${km.toFixed(0)} km</td>
              <td style="padding:8px 10px;text-align:center;font-weight:700;color:#0891b2;">${kps}</td>
              <td style="padding:8px 10px;text-align:center;font-weight:700;color:#ea580c;">${sph}</td>
              <td style="padding:8px 10px;text-align:center;color:#9333ea;">${fuelCost.toFixed(2)}€</td>
              <td style="padding:8px 10px;text-align:center;font-weight:700;color:#9333ea;">${cps}</td>
            </tr>`;
          }).join('')}
          <tr style="background:#f5f3ff;font-weight:700;border-top:2px solid #e2e8f0;">
            <td style="padding:8px 10px;">TOTAL</td>
            <td colspan="2" style="padding:8px 10px;text-align:center;color:#64748b;font-size:12px;">${daysWithBoth.length} dias completos</td>
            <td style="padding:8px 10px;text-align:center;color:#7c3aed;">${fmtH(totalNetHrs)}</td>
            <td style="padding:8px 10px;text-align:center;">${totalServices}</td>
            <td style="padding:8px 10px;text-align:center;">${totalKm.toFixed(0)} km</td>
            <td style="padding:8px 10px;text-align:center;color:#0891b2;">${avgKmPerService}</td>
            <td style="padding:8px 10px;text-align:center;color:#ea580c;">${servicesPerHour.toFixed(2)}</td>
            <td style="padding:8px 10px;text-align:center;color:#9333ea;">${totalFuelCost.toFixed(2)}€</td>
            <td style="padding:8px 10px;text-align:center;font-weight:700;color:#9333ea;">${avgCostPerService.toFixed(2)}€</td>
          </tr>
        </tbody>
      </table>
      <p style="font-size:11px;color:#94a3b8;margin-top:8px;">* preenchido automaticamente · Horas líquidas = horas brutas − 1h almoço · Custo = combustível (${fuelPer100}L/100km × ${fuelPricePerLtr}€/L)</p>
    </div>`;
  sec.style.display = 'block';
}

function renderReport(data) {
  const { portal, period, totals, byLocality, byWeekday, byWeek, byService, byComercial, byMotivo } = data;
  window._lastReportData = data;
  // Repor a secção de análise IA a cada novo relatório
  const _aiContent = document.getElementById('reportAIContent');
  if (_aiContent) { _aiContent.style.display = 'none'; _aiContent.innerHTML = ''; }

  // Header
  const portalDisplayName = portal.name || 'Portal';
  document.getElementById('reportTitle').textContent = portalDisplayName;

  // Título da página com portal + período
  const fmtDate = d => new Date(d+'T12:00:00').toLocaleDateString('pt-PT',{day:'2-digit',month:'long',year:'numeric'});
  const fromDate = new Date(period.from + 'T12:00:00');
  const toDate = new Date(period.to + 'T12:00:00');
  const sameMonth = fromDate.getMonth() === toDate.getMonth() && fromDate.getFullYear() === toDate.getFullYear();
  const periodLabel = sameMonth
    ? fromDate.toLocaleDateString('pt-PT', {month:'long', year:'numeric'})
    : `${fmtDate(period.from)} → ${fmtDate(period.to)}`;
  document.getElementById('reportPeriod').textContent = `${fmtDate(period.from)} → ${fmtDate(period.to)}`;
  // Atualizar título do documento para impressão
  document.title = `${portalDisplayName} — ${periodLabel.charAt(0).toUpperCase() + periodLabel.slice(1)} | ExpressGlass`;

  // KPIs calculados
  const total = parseInt(totals.total_agendados)||0;
  const realiz = parseInt(totals.total_realizados)||0;
  const nRealiz = parseInt(totals.total_nao_realizados)||0;
  const taxa = total > 0 ? Math.round((realiz/total)*100) : 0;
  const km = parseInt(totals.total_km)||0;
  const diasComServicos = parseInt(totals.dias_com_servicos)||1;
  const mediaDiaria = diasComServicos > 0 ? (total/diasComServicos).toFixed(1) : '—';
  const travelMin = parseInt(totals.total_travel_min)||0;
  const travelHoras = Math.floor(travelMin/60);
  const travelMins = travelMin%60;
  const travelStr = travelMin > 0 ? `${travelHoras}h${String(travelMins).padStart(2,'0')}` : '—';

  // Tempo total de trabalho estimado (km / velocidade média 80kmh → horas estrada + serviços a 60min cada)
  const horasEstrada = km > 0 ? (km/80) : 0;
  const horasServico = total * 1; // 60min por serviço em horas
  const horasTotal = horasEstrada + horasServico;
  const horasTotalStr = horasTotal > 0 ? `${Math.floor(horasTotal)}h${String(Math.round((horasTotal%1)*60)).padStart(2,'0')}` : '—';

  // Custos
  const fuelLitros = (km * 7.5 / 100);
  const custoGasoleo = (fuelLitros * 1.95).toFixed(2);
  const custoTotal = custoGasoleo; // pode expandir com portagens, etc

  document.getElementById('kpiTotal').textContent = total;
  document.getElementById('kpiRealizados').textContent = realiz;
  document.getElementById('kpiNaoRealizados').textContent = nRealiz;
  document.getElementById('kpiTaxa').textContent = taxa + '%';
  document.getElementById('kpiKm').textContent = km + ' km';
  document.getElementById('kpiPendentes').textContent = parseInt(totals.total_pendentes)||0;
  document.getElementById('kpiMediaDiaria').textContent = mediaDiaria;
  document.getElementById('kpiTempoEstrada').textContent = travelStr;
  document.getElementById('kpiCusto').textContent = custoGasoleo + '€';

  // Destruir charts anteriores
  Object.values(reportCharts).forEach(c => c?.destroy());
  reportCharts = {};

  const COLORS = ['#2563eb','#16a34a','#dc2626','#d97706','#7c3aed','#db2777','#0891b2','#65a30d','#ea580c','#6366f1'];

  // Gráfico: por localidade (bar horizontal)
  const locLabels = byLocality.map(r => r.locality);
  const locTotals = byLocality.map(r => parseInt(r.total));
  const locRealizados = byLocality.map(r => parseInt(r.realizados));
  reportCharts.locality = new Chart(document.getElementById('chartLocality'), {
    type: 'bar',
    data: {
      labels: locLabels,
      datasets: [
        { label: 'Total', data: locTotals, backgroundColor: '#bfdbfe', borderColor: '#2563eb', borderWidth: 1.5, borderRadius: 4 },
        { label: 'Realizados', data: locRealizados, backgroundColor: '#bbf7d0', borderColor: '#16a34a', borderWidth: 1.5, borderRadius: 4 }
      ]
    },
    options: { indexAxis: 'y', responsive: true, plugins: { legend: { position: 'top' } }, scales: { x: { beginAtZero: true, ticks: { precision: 0 } } } }
  });

  // Gráfico: Dias Aberto — criar imediatamente com dados vazios, actualizar com fetch
  const _bucketsInit = [0,0,0,0,0];
  reportCharts.weekly = new Chart(document.getElementById('chartWeekly'), {
    type: 'bar',
    data: {
      labels: ['0-2 dias', '3-6 dias', '7-13 dias', '14-29 dias', '30+ dias'],
      datasets: [{
        label: 'Serviços',
        data: _bucketsInit,
        backgroundColor: ['#16a34a','#65a30d','#d97706','#ea580c','#dc2626'],
        borderRadius: 6
      }]
    },
    options: {
      responsive: true,
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }
    }
  });

  // Carregar dados reais de forma assíncrona e actualizar gráfico + vidros retirados
  (async () => {
    try {
      const token = authClient.getToken();
      const portalId = document.getElementById('reportPortal').value;
      const resp2 = await fetch(`/.netlify/functions/appointments?portal_id=${portalId}`, {
        headers: { 'Authorization': 'Bearer ' + token }
      });
      const apptData = await resp2.json();
      const normDate = s => s ? String(s).slice(0, 10) : null;
      const allAppts = apptData.data || [];
      const appts = allAppts.filter(a => {
        const d = normDate(a.date);
        return a.created_at && d && d >= normDate(period.from) && d <= normDate(period.to);
      });

      const diasList = appts.map(a => {
        const criacao = new Date(a.created_at); criacao.setHours(0,0,0,0);
        const servico = new Date(normDate(a.date) + 'T00:00:00');
        return Math.max(0, Math.floor((servico - criacao) / 86400000));
      }).filter(d => !isNaN(d) && d >= 0);

      const buckets = [0,0,0,0,0];
      diasList.forEach(d => {
        if (d <= 2)       buckets[0]++;
        else if (d <= 6)  buckets[1]++;
        else if (d <= 13) buckets[2]++;
        else if (d <= 29) buckets[3]++;
        else              buckets[4]++;
      });

      // Actualizar gráfico com dados reais
      reportCharts.weekly.data.datasets[0].data = buckets;
      reportCharts.weekly.update();

      // Actualizar KPI média
      const media = diasList.length > 0
        ? (diasList.reduce((s,d) => s+d, 0) / diasList.length).toFixed(1)
        : '—';
      document.getElementById('kpiMediaDiaria').textContent = media + (media !== '—' ? ' dias' : '');

      // ── Vidros Retirados ──────────────────────────────────────────────
      const vidrosSection = document.getElementById('reportVidrosSection');
      if (vidrosSection) {
        // Todos os vidros com glass_removed=true (não filtrar por período — mostrar pendentes)
        const vidrosAppts = allAppts
          .filter(a => !!a.glass_removed)
          .sort((a, b) => {
            const dA = a.glass_removed_date ? Date.now() - new Date(normDate(a.glass_removed_date) + 'T00:00:00').getTime() : -1;
            const dB = b.glass_removed_date ? Date.now() - new Date(normDate(b.glass_removed_date) + 'T00:00:00').getTime() : -1;
            return dB - dA;
          });

        if (vidrosAppts.length > 0) {
          const fmtD = d => {
            const s = normDate(d);
            if (!s) return '—';
            const [y, m, day] = s.split('-');
            return `${day}/${m}/${y}`;
          };

          vidrosSection.innerHTML = `
            <div style="border-top:2px solid #2563eb;padding-top:24px;margin-top:32px;">
              <h3 style="font-size:16px;font-weight:700;color:#2563eb;margin-bottom:16px;">🪟 Vidros Retirados (${vidrosAppts.length} pendente${vidrosAppts.length !== 1 ? 's' : ''})</h3>
              <table style="width:100%;border-collapse:collapse;font-size:14px;">
                <thead>
                  <tr style="background:#eff6ff;">
                    <th style="padding:10px 12px;text-align:left;font-weight:700;color:#2563eb;">Matrícula</th>
                    <th style="padding:10px 12px;text-align:left;font-weight:700;">Carro / Serviço</th>
                    <th style="padding:10px;text-align:center;font-weight:700;">Retirado em</th>
                    <th style="padding:10px;text-align:center;font-weight:700;">Dias aguarda</th>
                    <th style="padding:10px;text-align:center;font-weight:700;">Reagendado</th>
                  </tr>
                </thead>
                <tbody>
                  ${vidrosAppts.map((a, i) => {
                    const grNorm = normDate(a.glass_removed_date);
                    const grMs = grNorm ? new Date(grNorm + 'T00:00:00').getTime() : NaN;
                    const dias = !isNaN(grMs) ? Math.floor((Date.now() - grMs) / 86400000) : null;
                    const diasCor = dias === null ? '#64748b' : dias >= 14 ? '#dc2626' : dias >= 7 ? '#f59e0b' : '#2563eb';
                    const diasLabel = dias === null ? '?' : dias + 'd';
                    // "Reagendado" só conta se a data do agendamento for POSTERIOR à retirada.
                    // Se for igual/anterior, ainda não houve reagendamento real → "—".
                    const schedNorm = normDate(a.date);
                    const isRescheduled = schedNorm && grNorm && schedNorm > grNorm;
                    const scheduledDate = isRescheduled ? fmtD(a.date) : '<span style="color:#94a3b8;">—</span>';
                    return `<tr style="border-bottom:1px solid #f1f5f9;${i%2===0?'background:#fafafa':''}">
                      <td style="padding:10px 12px;font-weight:800;color:#1e293b;">${(a.plate||'').toUpperCase()}</td>
                      <td style="padding:10px 12px;color:#374151;">${(a.car||'').toUpperCase()}<br><span style="font-size:12px;color:#6b7280;">${a.service||''}</span></td>
                      <td style="text-align:center;padding:10px;color:#6b7280;">${fmtD(a.glass_removed_date)}</td>
                      <td style="text-align:center;padding:10px;"><span style="background:${diasCor};color:#fff;font-weight:800;padding:3px 10px;border-radius:12px;font-size:13px;">${diasLabel}</span></td>
                      <td style="text-align:center;padding:10px;">${scheduledDate}</td>
                    </tr>`;
                  }).join('')}
                </tbody>
              </table>
            </div>`;
          vidrosSection.style.display = 'block';
        } else {
          vidrosSection.style.display = 'none';
        }
      }

    } catch(e) { console.warn('Erro ao gerar gráfico dias aberto:', e); }
  })();

  // Gráfico: por dia da semana (bar)
  const dowNames = ['Segunda','Terça','Quarta','Quinta','Sexta','Sábado','Domingo'];
  const dowData = Array(7).fill(0);
  byWeekday.forEach(r => { const i = parseInt(r.dow_num)-1; if(i>=0&&i<7) dowData[i]=parseInt(r.total); });
  reportCharts.weekday = new Chart(document.getElementById('chartWeekday'), {
    type: 'bar',
    data: {
      labels: dowNames,
      datasets: [{ label: 'Serviços', data: dowData, backgroundColor: COLORS, borderRadius: 6 }]
    },
    options: { responsive: true, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } }
  });

  // Gráfico: por tipo de serviço (doughnut)
  const svcMap = { PB:'Para-brisas', LT:'Lateral', OC:'Óculo', TETO:'Teto', REP:'Reparação', POL:'Polimento', MO:'Montante' };
  reportCharts.service = new Chart(document.getElementById('chartService'), {
    type: 'doughnut',
    data: {
      labels: byService.map(r => svcMap[r.service]||r.service),
      datasets: [{ data: byService.map(r=>parseInt(r.total)), backgroundColor: COLORS, borderWidth: 2 }]
    },
    options: { responsive: true, plugins: { legend: { position: 'bottom' } }, cutout: '55%' }
  });

  // Tabela localidades
  const tbody = document.getElementById('reportLocalityTable');
  tbody.innerHTML = byLocality.map((r,i) => {
    const t = parseInt(r.total), rl = parseInt(r.realizados);
    const tx = t > 0 ? Math.round((rl/t)*100) : 0;
    const taxaColor = tx>=80?'#16a34a':tx>=50?'#d97706':'#dc2626';
    return `<tr style="border-bottom:1px solid #f1f5f9;${i%2===0?'background:#fafafa':''}">
      <td style="padding:10px 12px;font-weight:600;">${r.locality}</td>
      <td style="text-align:center;padding:10px;">${t}</td>
      <td style="text-align:center;padding:10px;color:#16a34a;font-weight:700;">${rl}</td>
      <td style="text-align:center;padding:10px;"><span style="background:${taxaColor}15;color:${taxaColor};font-weight:700;padding:2px 8px;border-radius:20px;">${tx}%</span></td>
      <td style="text-align:center;padding:10px;color:#7c3aed;font-weight:600;">${parseInt(r.km)||0} km</td>
    </tr>`;
  }).join('');

  // ===== SECÇÃO COMERCIAL =====
  const comercialSection = document.getElementById('reportComercialSection');
  if (comercialSection) {
    if (byComercial && byComercial.length > 0) {
      const totalCom = byComercial.reduce((s, r) => s + parseInt(r.total), 0);
      const realizCom = byComercial.reduce((s, r) => s + parseInt(r.realizados), 0);
      const taxaCom = totalCom > 0 ? Math.round((realizCom / totalCom) * 100) : 0;
      comercialSection.innerHTML = `
        <div style="border-top:2px solid #7c3aed;padding-top:24px;margin-top:32px;">
          <h3 style="font-size:16px;font-weight:700;color:#7c3aed;margin-bottom:16px;">🤝 Serviços Encaminhados por Comercial</h3>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:20px;">
            <div style="background:#f5f3ff;border-radius:12px;padding:16px;text-align:center;">
              <div style="font-size:28px;font-weight:800;color:#7c3aed;">${totalCom}</div>
              <div style="font-size:12px;color:#6b7280;margin-top:4px;">Total encaminhados</div>
            </div>
            <div style="background:#f0fdf4;border-radius:12px;padding:16px;text-align:center;">
              <div style="font-size:28px;font-weight:800;color:#16a34a;">${realizCom}</div>
              <div style="font-size:12px;color:#6b7280;margin-top:4px;">Realizados</div>
            </div>
            <div style="background:#fefce8;border-radius:12px;padding:16px;text-align:center;">
              <div style="font-size:28px;font-weight:800;color:#d97706;">${taxaCom}%</div>
              <div style="font-size:12px;color:#6b7280;margin-top:4px;">Taxa realização</div>
            </div>
          </div>
          <table style="width:100%;border-collapse:collapse;font-size:14px;">
            <thead>
              <tr style="background:#f5f3ff;">
                <th style="padding:10px 12px;text-align:left;font-weight:700;color:#7c3aed;">Comercial</th>
                <th style="padding:10px;text-align:center;font-weight:700;">Total</th>
                <th style="padding:10px;text-align:center;font-weight:700;color:#16a34a;">Realizados</th>
                <th style="padding:10px;text-align:center;font-weight:700;color:#dc2626;">Não real.</th>
                <th style="padding:10px;text-align:center;font-weight:700;color:#d97706;">Pendentes</th>
                <th style="padding:10px;text-align:center;font-weight:700;">Taxa</th>
                <th style="padding:10px;text-align:center;font-weight:700;">Média dias</th>
              </tr>
            </thead>
            <tbody>
              ${byComercial.map((r, i) => {
                const t = parseInt(r.total), rl = parseInt(r.realizados);
                const nr = parseInt(r.nao_realizados), p = parseInt(r.pendentes);
                const tx = t > 0 ? Math.round((rl/t)*100) : 0;
                const txColor = tx>=80?'#16a34a':tx>=50?'#d97706':'#dc2626';
                const md = r.media_dias ? parseFloat(r.media_dias).toFixed(1) + ' dias' : '—';
                return `<tr style="border-bottom:1px solid #f1f5f9;${i%2===0?'background:#fafafa':''}">
                  <td style="padding:10px 12px;font-weight:700;">${r.comercial_name}</td>
                  <td style="text-align:center;padding:10px;font-weight:700;color:#7c3aed;">${t}</td>
                  <td style="text-align:center;padding:10px;color:#16a34a;font-weight:700;">${rl}</td>
                  <td style="text-align:center;padding:10px;color:#dc2626;font-weight:700;">${nr}</td>
                  <td style="text-align:center;padding:10px;color:#d97706;font-weight:700;">${p}</td>
                  <td style="text-align:center;padding:10px;"><span style="background:${txColor}15;color:${txColor};font-weight:700;padding:2px 10px;border-radius:20px;">${tx}%</span></td>
                  <td style="text-align:center;padding:10px;color:#6b7280;">${md}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>`;
      comercialSection.style.display = 'block';
      comercialSection.style.visibility = 'visible';
    } else {
      comercialSection.style.display = 'none';
    }
  }

  // ===== MOTIVOS DE NÃO REALIZAÇÃO =====
  const motivosSection = document.getElementById('reportMotivosSection');
  if (motivosSection) {
    if (byMotivo && byMotivo.length > 0) {
      motivosSection.innerHTML = `
        <div style="border-top:2px solid #dc2626;padding-top:24px;margin-top:32px;">
          <h3 style="font-size:16px;font-weight:700;color:#dc2626;margin-bottom:16px;">❌ Motivos de Não Realização</h3>
          <table style="width:100%;border-collapse:collapse;font-size:14px;">
            <thead>
              <tr style="background:#fef2f2;">
                <th style="padding:10px 12px;text-align:left;font-weight:700;color:#dc2626;">Motivo</th>
                <th style="padding:10px;text-align:center;font-weight:700;">Ocorrências</th>
              </tr>
            </thead>
            <tbody>
              ${byMotivo.map((r, i) => `
                <tr style="border-bottom:1px solid #f1f5f9;${i%2===0?'background:#fafafa':''}">
                  <td style="padding:10px 12px;color:#374151;">${r.motivo}</td>
                  <td style="text-align:center;padding:10px;"><span style="background:#fef2f2;color:#dc2626;font-weight:700;padding:2px 12px;border-radius:20px;">${r.total}×</span></td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>`;
      motivosSection.style.display = 'block';
      motivosSection.style.visibility = 'visible';
    } else {
      motivosSection.style.display = 'none';
    }
  }

  _renderTeamSection(data.teamStats);

  document.getElementById('reportContent').style.display = 'block';
  document.getElementById('btnDownloadPDF').style.display = 'inline-block';
}

function downloadReportPDF() {
  window.print();
}

async function gerarAnaliseIA() {
  const data = window._lastReportData;
  if (!data) { showToast('Gere primeiro um relatório', 'error'); return; }
  const btn = document.getElementById('btnGerarAnaliseIA');
  const content = document.getElementById('reportAIContent');
  if (btn) { btn.disabled = true; btn.style.opacity = '0.6'; btn.textContent = '✨ A analisar...'; }
  if (content) {
    content.style.display = 'block';
    content.innerHTML = '<span style="color:#0f766e;">🤖 A analisar os resultados...</span>';
  }
  try {
    const resp = await authClient.authenticatedFetch('/.netlify/functions/report-ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ report: {
        portal: data.portal, period: data.period, totals: data.totals,
        byLocality: data.byLocality, byComercial: data.byComercial, byMotivo: data.byMotivo
      } })
    });
    const json = await resp.json();
    if (json.success) {
      // Converter markdown simples (**negrito**) e quebras de linha em HTML
      const html = json.analysis
        .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/\n/g, '<br>');
      content.innerHTML = html;
    } else {
      content.innerHTML = `<span style="color:#dc2626;">❌ ${json.error || 'Erro ao gerar análise'}</span>`;
    }
  } catch (err) {
    console.error('Erro análise IA:', err);
    if (content) content.innerHTML = '<span style="color:#dc2626;">❌ Erro de ligação ao gerar análise.</span>';
  } finally {
    if (btn) { btn.disabled = false; btn.style.opacity = '1'; btn.textContent = '✨ Gerar análise'; }
  }
}


// ===== PESQUISA GLOBAL =====
async function runGlobalSearch() {
  const q = (document.getElementById('gsFreeQuery')?.value.trim() || '') || document.getElementById('gsQuery').value.trim();
  const out = document.getElementById('gsResults');
  if (q.length < 3) {
    out.innerHTML = '<p style="color:#dc2626;text-align:center;padding:20px;">Introduza pelo menos 3 caracteres num dos campos.</p>';
    return;
  }
  out.innerHTML = '<p style="color:#94a3b8;text-align:center;padding:30px;">⏳ A pesquisar...</p>';
  try {
    const res = await authClient.authenticatedFetch('/.netlify/functions/global-search?q=' + encodeURIComponent(q));
    const json = await res.json();
    if (!json.success) throw new Error(json.error);
    _renderGlobalSearch(json.data);
  } catch (e) {
    out.innerHTML = `<p style="color:#dc2626;text-align:center;padding:20px;">Erro: ${e.message}</p>`;
  }
}

function _renderGlobalSearch(data) {
  const out = document.getElementById('gsResults');
  const { appointments = [], receptions = [], mycar = [] } = data;
  const total = appointments.length + receptions.length + mycar.length;
  if (!total) {
    out.innerHTML = '<p style="color:#94a3b8;text-align:center;padding:30px;">Sem resultados.</p>';
    return;
  }

  const fmtD = d => d ? new Date(d).toLocaleDateString('pt-PT') : '—';
  const statusBadge = s => {
    const map = { NE: ['#fef2f2', '#dc2626', 'Não encomendado'], VE: ['#fffbeb', '#d97706', 'Encomendado'], ST: ['#f0fdf4', '#16a34a', 'Stock'] };
    const [bg, col, label] = map[s] || ['#f8fafc', '#64748b', s || '—'];
    return `<span style="background:${bg};color:${col};font-size:11px;font-weight:700;padding:2px 8px;border-radius:6px;white-space:nowrap;">${label}</span>`;
  };
  const th = t => `<th style="padding:8px 10px;text-align:left;white-space:nowrap;">${t}</th>`;
  const td = (t, extra) => `<td style="padding:7px 10px;border-bottom:1px solid #e2e8f0;${extra || ''}">${t}</td>`;
  const section = (title, count, inner) => `
    <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px;margin-bottom:18px;">
      <div style="font-weight:700;font-size:14px;color:#1e293b;margin-bottom:12px;">${title} <span style="color:#64748b;font-weight:600;">(${count})</span></div>
      ${count ? `<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:13px;">${inner}</table></div>` : '<p style="color:#94a3b8;font-size:13px;margin:0;">Sem resultados.</p>'}
    </div>`;

  const aptRows = appointments.map((a, i) => `
    <tr style="background:${i % 2 ? '#f8fafc' : '#fff'};">
      ${td(fmtD(a.date))}
      ${td((a.plate || '—').toUpperCase(), 'font-family:monospace;font-weight:700;white-space:nowrap;')}
      ${td(a.car || '—')}
      ${td(a.portal_name || '—', 'white-space:nowrap;')}
      ${td(a.service || '—')}
      ${td(statusBadge(a.status))}
      ${td(a.executed ? '✅' : '—', 'text-align:center;')}
      ${td(a.order_ref || '—', 'white-space:nowrap;')}
      ${td(a.reception_ref || '—', 'white-space:nowrap;')}
    </tr>`).join('');

  const recRows = receptions.map((r, i) => `
    <tr style="background:${i % 2 ? '#f8fafc' : '#fff'};">
      ${td(fmtD(r.created_at))}
      ${td(r.is_return ? '↩️ Devolução' : '📦 Receção', 'white-space:nowrap;')}
      ${td((r.apt_plate || '—').toUpperCase(), 'font-family:monospace;font-weight:700;white-space:nowrap;')}
      ${td(r.apt_car || '—')}
      ${td(r.portal_label || '—', 'white-space:nowrap;')}
      ${td(r.eurocode || '—', 'font-family:monospace;')}
      ${td(r.order_ref || '—', 'white-space:nowrap;')}
      ${td(r.technician_name || '—', 'white-space:nowrap;')}
    </tr>`).join('');

  const mycarRows = mycar.map((m, i) => `
    <tr style="background:${i % 2 ? '#f8fafc' : '#fff'};">
      ${td(fmtD(m.data_servico || m.created_at))}
      ${td((m.matricula || '—').toUpperCase(), 'font-family:monospace;font-weight:700;white-space:nowrap;')}
      ${td(m.car || '—')}
      ${td(m.n_obra || '—', 'white-space:nowrap;')}
      ${td(m.status || '—')}
    </tr>`).join('');

  out.innerHTML =
    section('📅 Agendamentos', appointments.length,
      `<thead><tr style="background:#0f172a;color:#fff;">${['Data','Matrícula','Carro','Portal','Serviço','Estado','Real.','Encomenda','Receção'].map(th).join('')}</tr></thead><tbody>${aptRows}</tbody>`) +
    section('🪟 Receções de Vidro', receptions.length,
      `<thead><tr style="background:#0f172a;color:#fff;">${['Data','Tipo','Matrícula','Carro','Loja','Eurocode','Encomenda','Técnico'].map(th).join('')}</tr></thead><tbody>${recRows}</tbody>`) +
    section('🚗 Mural MyCar', mycar.length,
      `<thead><tr style="background:#0f172a;color:#fff;">${['Data','Matrícula','Carro','Nº Obra','Estado'].map(th).join('')}</tr></thead><tbody>${mycarRows}</tbody>`);
}

// ===== ALERTAS DE VIDROS =====
let _alertsLoaded = false;

async function loadGlassAlerts(force) {
  if (_alertsLoaded && !force) return;
  const out = document.getElementById('alertsContent');
  if (!out) return;
  out.innerHTML = '<p style="color:#94a3b8;text-align:center;padding:30px;">⏳ A carregar...</p>';
  try {
    const res = await authClient.authenticatedFetch('/.netlify/functions/glass-alerts');
    const json = await res.json();
    if (!json.success) throw new Error(json.error);
    _alertsLoaded = true;
    _renderGlassAlerts(json.data);
    _updateAlertsBadge(json.data);
  } catch (e) {
    out.innerHTML = `<p style="color:#dc2626;text-align:center;padding:20px;">Erro: ${e.message}</p>`;
  }
}

function _updateAlertsBadge(data) {
  const badge = document.getElementById('alertsBadge');
  if (!badge) return;
  const total = (data.stalled_stock?.length || 0) + (data.pending_orders?.length || 0);
  badge.textContent = total;
  badge.style.display = total ? 'inline' : 'none';
}

function _renderGlassAlerts(data) {
  const out = document.getElementById('alertsContent');
  const { stalled_stock = [], pending_orders = [], stock_days = 5, order_days = 7 } = data;

  const fmtD = d => d ? new Date(d).toLocaleDateString('pt-PT') : '—';
  const daysBadge = n => {
    const col = n >= 14 ? '#dc2626' : n >= 7 ? '#d97706' : '#64748b';
    return `<span style="color:${col};font-weight:800;">${n} dia${n !== 1 ? 's' : ''}</span>`;
  };
  const th = t => `<th style="padding:8px 10px;text-align:left;white-space:nowrap;">${t}</th>`;
  const td = (t, extra) => `<td style="padding:7px 10px;border-bottom:1px solid #e2e8f0;${extra || ''}">${t}</td>`;

  const renderRows = rows => rows.map((a, i) => `
    <tr style="background:${i % 2 ? '#f8fafc' : '#fff'};">
      ${td((a.plate || '—').toUpperCase(), 'font-family:monospace;font-weight:700;white-space:nowrap;')}
      ${td(a.car || '—')}
      ${td(a.portal_name || '—', 'white-space:nowrap;')}
      ${td(a.locality || '—', 'white-space:nowrap;')}
      ${td(a.order_ref || '—', 'white-space:nowrap;')}
      ${td(a.reception_ref || '—', 'white-space:nowrap;')}
      ${td(fmtD(a.updated_at), 'white-space:nowrap;')}
      ${td(daysBadge(a.days_waiting), 'white-space:nowrap;')}
    </tr>`).join('');

  const section = (icon, title, desc, rows, emptyMsg, accentBg, accentBorder) => `
    <div style="background:#fff;border:1px solid ${rows.length ? accentBorder : '#e2e8f0'};border-radius:12px;padding:16px;margin-bottom:18px;${rows.length ? 'background:' + accentBg + ';' : ''}">
      <div style="font-weight:700;font-size:15px;color:#1e293b;margin-bottom:4px;">${icon} ${title} <span style="color:#64748b;font-weight:600;">(${rows.length})</span></div>
      <p style="color:#64748b;font-size:12px;margin:0 0 12px;">${desc}</p>
      ${rows.length
        ? `<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:13px;background:#fff;border-radius:8px;">
             <thead><tr style="background:#0f172a;color:#fff;">${['Matrícula','Carro','Portal','Localidade','Encomenda','Receção','Últ. atualização','Em espera'].map(th).join('')}</tr></thead>
             <tbody>${renderRows(rows)}</tbody></table></div>`
        : `<p style="color:#16a34a;font-size:13px;font-weight:600;margin:0;">✅ ${emptyMsg}</p>`}
    </div>`;

  out.innerHTML =
    section('📦', 'Vidros em stock sem agendamento', `Vidros recebidos (ST) sem data de serviço marcada há mais de ${stock_days} dias.`, stalled_stock, 'Nenhum vidro parado em stock.', '#fffbeb', '#fde68a') +
    section('⏳', 'Encomendas sem receção', `Vidros encomendados (VE) sem receção registada há mais de ${order_days} dias.`, pending_orders, 'Nenhuma encomenda pendente há demasiado tempo.', '#fff1f2', '#fecdd3');
}

// Lazy-load das novas tabs + badge de alertas ao arrancar
document.querySelectorAll('.nav-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    if (tab.dataset.tab === 'alerts') loadGlassAlerts();
    if (tab.dataset.tab === 'search') setTimeout(() => document.getElementById('gsQuery')?.focus(), 50);
  });
});

// Pesquisa Global: formato matrícula (igual aos campos de matrícula)
// — maiúsculas, sem pontuação, hífens automáticos XX-XX-XX, máx. 8 caracteres
(function () {
  const el = document.getElementById('gsQuery');
  if (!el) return;
  el.addEventListener('input', () => {
    let v = el.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (v.length > 2) v = v.slice(0, 2) + '-' + v.slice(2);
    if (v.length > 5) v = v.slice(0, 5) + '-' + v.slice(5, 7);
    el.value = v;
  });
  el.addEventListener('keydown', (e) => {
    const allowed = ['Backspace', 'Delete', 'Tab', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter'];
    if (!allowed.includes(e.key) && !/^[A-Za-z0-9]$/.test(e.key)) e.preventDefault();
  });
})();

(async () => {
  // Aguardar auth estar pronta antes de carregar o badge
  if (!window.authClient?.isAuthenticated?.()) return;
  try {
    const res = await authClient.authenticatedFetch('/.netlify/functions/glass-alerts');
    const json = await res.json();
    if (json.success) _updateAlertsBadge(json.data);
  } catch (e) { /* badge é opcional */ }
})();

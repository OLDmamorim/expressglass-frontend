// ═══════════════════════════════════════════════════════════════════════════
// vistorias.js — Vistorias periódicas das equipas SM
// Cria-se uma vistoria num SM (empresa procurada no Google, que dá a morada;
// periodicidade; dia da semana; pessoa de contacto) e as datas aparecem
// sozinhas na agenda desse SM como serviço "VIST - Vistoria" (3 horas).
// A lista mostra cada vistoria pelo nome do cliente (a empresa).
// ═══════════════════════════════════════════════════════════════════════════
(function () {
  'use strict';

  const API = '/.netlify/functions/inspections';
  const FREQ = { semanal: 'Semanal', quinzenal: 'Quinzenal', mensal: 'Mensal' };
  const DIAS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
  const PORTAL_KEY = 'eg_vistorias_portal';

  let lista = [];
  let portalAtual = null;

  function esc(v) {
    return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function toast(msg, type) {
    if (typeof window.showToast === 'function') window.showToast(msg, type);
    else alert(msg);
  }
  function user() { return window.authClient?.getUser?.() || null; }
  function token() { return window.authClient?.getToken?.() || ''; }
  function role() {
    return user()?.role || (() => { try { return JSON.parse(localStorage.getItem('user_data') || 'null')?.role; } catch (_e) { return null; } })();
  }
  function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function dm(iso) {
    if (!iso) return '';
    const [, m, d] = String(iso).slice(0, 10).split('-');
    return `${d}/${m}`;
  }
  function diaDaSemana(iso) {
    return DIAS[new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).getUTCDay()];
  }

  // SM a que o utilizador pode juntar vistorias (coordenador: os seus SM)
  function portais() {
    const list = (window.coordPortals || [])
      .filter((p) => !p._readonly && (p.portalType || p.portal_type || 'sm') === 'sm');
    if (list.length) return list.map((p) => ({ id: p.id, name: p.name || `Portal ${p.id}` }));
    const pid = window.activePortalId || user()?.portal?.id || null;
    const tipo = window.portalConfig?.portalType || user()?.portal?.portalType || 'sm';
    return pid && tipo === 'sm' ? [{ id: pid, name: window.portalConfig?.name || user()?.portal?.name || '' }] : [];
  }

  async function api(method, query, body) {
    const res = await fetch(API + (query || ''), {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) throw new Error(data.error || 'Erro ao falar com o servidor');
    return data;
  }

  function refreshAgenda() {
    try { if (typeof window.load === 'function') window.load(); } catch (_e) { /* a agenda volta a carregar sozinha */ }
  }

  // ── Estilos ─────────────────────────────────────────────────────────────
  function garantirEstilo() {
    if (document.getElementById('vistoriasStyle')) return;
    const st = document.createElement('style');
    st.id = 'vistoriasStyle';
    st.textContent = `
      .vt-overlay{position:fixed;inset:0;z-index:9999;background:rgba(7,30,69,.55);display:flex;align-items:center;justify-content:center;padding:12px;}
      .vt-modal{background:#fff;border-radius:10px;max-width:640px;width:100%;max-height:92vh;overflow:auto;box-shadow:0 20px 60px rgba(0,0,0,.3);font-family:Figtree,system-ui,sans-serif;color:#1f2a3d;}
      .vt-modal header{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:16px 18px;border-bottom:1px solid #e3e8ef;border-top:4px solid #0b2d64;border-radius:10px 10px 0 0;position:sticky;top:0;background:#fff;z-index:1;}
      .vt-modal h3{margin:0;font-size:17px;font-weight:700;color:#0b2d64;font-family:Poppins,Figtree,sans-serif;}
      .vt-close{background:none;border:none;font-size:22px;cursor:pointer;color:#6b7280;}
      .vt-body{padding:14px 18px 18px;}
      .vt-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px;}
      .vt-bar select{padding:7px 10px;border:1.5px solid #e5e7eb;border-radius:8px;font-size:14px;}
      .vt-btn{border:none;border-radius:8px;padding:8px 14px;font-size:13px;font-weight:700;cursor:pointer;font-family:inherit;}
      .vt-btn.primary{background:#0b2d64;color:#fff;}
      .vt-btn.ghost{background:#eef2f7;color:#0b2d64;}
      .vt-btn.danger{background:#fee2e2;color:#b91c1c;}
      .vt-item{border:1px solid #e3e8ef;border-left:4px solid #0d9488;border-radius:8px;padding:10px 12px;margin-bottom:8px;}
      .vt-item .vt-nome{font-weight:800;font-size:15px;color:#0b2d64;}
      .vt-item .vt-linha{font-size:13px;color:#475569;margin-top:2px;}
      .vt-item .vt-acoes{display:flex;gap:6px;margin-top:8px;}
      .vt-chip{display:inline-block;background:#ccfbf1;color:#115e59;border-radius:10px;padding:1px 8px;font-size:12px;font-weight:700;margin-right:6px;}
      .vt-vazio{color:#64748b;font-size:14px;padding:18px 4px;text-align:center;}
      .vt-form .vt-row{display:flex;gap:10px;flex-wrap:wrap;}
      .vt-form .vt-field{flex:1 1 180px;margin-bottom:10px;}
      .vt-form label{display:block;font-size:12px;font-weight:700;color:#475569;margin-bottom:4px;}
      .vt-form input,.vt-form select,.vt-form textarea{width:100%;box-sizing:border-box;padding:8px 10px;border:1.5px solid #e5e7eb;border-radius:8px;font-size:14px;font-family:inherit;}
      .vt-form .vt-hint{font-size:11px;color:#64748b;margin-top:3px;}
      .vt-form .vt-foot{display:flex;gap:8px;justify-content:flex-end;margin-top:6px;}
      .pac-container{z-index:10050 !important;}
    `;
    document.head.appendChild(st);
  }

  // ── Lista ───────────────────────────────────────────────────────────────
  function open() {
    const ps = portais();
    if (!ps.length) { toast('As vistorias são só para equipas SM', 'error'); return; }
    garantirEstilo();
    document.getElementById('vistoriasModal')?.remove();
    const guardado = sessionStorage.getItem(PORTAL_KEY);
    const atual = window.activePortalId;
    portalAtual = (ps.find((p) => String(p.id) === String(atual)) || ps.find((p) => String(p.id) === guardado) || ps[0]).id;

    const ov = document.createElement('div');
    ov.className = 'vt-overlay';
    ov.id = 'vistoriasModal';
    ov.innerHTML = `
      <div class="vt-modal" role="dialog" aria-label="Vistorias">
        <header><h3>🔍 Vistorias</h3><button class="vt-close" aria-label="Fechar">×</button></header>
        <div class="vt-body">
          <div class="vt-bar">
            ${ps.length > 1 ? `<select id="vtPortal" aria-label="SM">${ps.map((p) => `<option value="${esc(p.id)}"${String(p.id) === String(portalAtual) ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>` : `<strong style="color:#0b2d64;">${esc(ps[0].name)}</strong>`}
            <span style="flex:1"></span>
            <button class="vt-btn primary" id="vtNova">+ Nova vistoria</button>
          </div>
          <div id="vtLista"><div class="vt-vazio">A carregar…</div></div>
        </div>
      </div>`;
    document.body.appendChild(ov);
    ov.addEventListener('click', (e) => { if (e.target === ov) ov.remove(); });
    ov.querySelector('.vt-close').onclick = () => ov.remove();
    ov.querySelector('#vtNova').onclick = () => abrirForm(null);
    const sel = ov.querySelector('#vtPortal');
    if (sel) sel.onchange = () => { portalAtual = sel.value; sessionStorage.setItem(PORTAL_KEY, sel.value); carregar(); };
    carregar();
  }

  async function carregar() {
    const box = document.getElementById('vtLista');
    if (!box) return;
    const pedido = portalAtual;
    try {
      const r = await api('GET', `?portal_id=${encodeURIComponent(pedido)}`);
      if (pedido !== portalAtual) return;
      lista = r.data || [];
      desenhar();
    } catch (e) {
      box.innerHTML = `<div class="vt-vazio">${esc(e.message)}</div>`;
    }
  }

  function desenhar() {
    const box = document.getElementById('vtLista');
    if (!box) return;
    if (!lista.length) {
      box.innerHTML = '<div class="vt-vazio">Ainda não há vistorias neste SM. Use “+ Nova vistoria”.</div>';
      return;
    }
    box.innerHTML = lista.map((v) => `
      <div class="vt-item">
        <div class="vt-nome">${esc(v.company)}</div>
        <div class="vt-linha"><span class="vt-chip">${esc(FREQ[v.frequency] || v.frequency)}</span>${esc(DIAS[v.weekday] || '')} · ${esc(v.period)}${v.next_date ? ` · próxima <strong>${esc(diaDaSemana(v.next_date))} ${esc(dm(v.next_date))}</strong>` : ''}</div>
        ${v.address ? `<div class="vt-linha">📍 ${esc(v.address)}</div>` : ''}
        ${v.contact_name || v.contact_phone ? `<div class="vt-linha">👤 ${esc([v.contact_name, v.contact_phone].filter(Boolean).join(' · '))}</div>` : ''}
        ${v.last_done ? `<div class="vt-linha">✅ Última feita: ${esc(dm(v.last_done))}</div>` : ''}
        <div class="vt-acoes">
          <button class="vt-btn ghost" data-edit="${esc(v.id)}">Editar</button>
          <button class="vt-btn danger" data-del="${esc(v.id)}">Terminar</button>
        </div>
      </div>`).join('');
    box.querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => abrirForm(lista.find((v) => String(v.id) === b.dataset.edit)); });
    box.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => terminar(lista.find((v) => String(v.id) === b.dataset.del)); });
  }

  async function terminar(v) {
    if (!v) return;
    if (!confirm(`Terminar a vistoria de ${v.company}?\n\nAs vistorias futuras ainda por fazer saem da agenda. As que já foram feitas ficam.`)) return;
    try {
      const r = await api('DELETE', `?id=${encodeURIComponent(v.id)}`);
      toast(`Vistoria terminada${r.removed ? ` · ${r.removed} tirada(s) da agenda` : ''}`, 'success');
      await carregar();
      refreshAgenda();
    } catch (e) { toast(e.message, 'error'); }
  }

  // ── Formulário ──────────────────────────────────────────────────────────
  function abrirForm(v) {
    const box = document.getElementById('vtLista');
    if (!box) return;
    document.getElementById('vtNova')?.setAttribute('disabled', 'disabled');
    const val = (k, def = '') => esc(v ? (v[k] ?? def) : def);
    box.innerHTML = `
      <form class="vt-form" id="vtForm" autocomplete="off">
        <div class="vt-field">
          <label for="vtEmpresa">Empresa *</label>
          <input id="vtEmpresa" required placeholder="Escreva o nome e escolha no Google" value="${val('company')}">
          <div class="vt-hint">Ao escolher a empresa da lista do Google, a morada e a localidade ficam preenchidas.</div>
        </div>
        <div class="vt-row">
          <div class="vt-field" style="flex:2 1 260px;"><label for="vtMorada">Morada</label><input id="vtMorada" value="${val('address')}"></div>
          <div class="vt-field"><label for="vtLocalidade">Localidade</label><input id="vtLocalidade" value="${val('locality')}"></div>
        </div>
        <div class="vt-row">
          <div class="vt-field"><label for="vtFreq">Periodicidade *</label>
            <select id="vtFreq">${Object.entries(FREQ).map(([k, t]) => `<option value="${k}"${(v ? v.frequency : 'semanal') === k ? ' selected' : ''}>${t}</option>`).join('')}</select></div>
          <div class="vt-field"><label for="vtDia">Dia da semana *</label>
            <select id="vtDia">${[1, 2, 3, 4, 5, 6].map((d) => `<option value="${d}"${Number(v ? v.weekday : 1) === d ? ' selected' : ''}>${DIAS[d]}</option>`).join('')}</select></div>
          <div class="vt-field"><label for="vtPeriodo">Período</label>
            <select id="vtPeriodo">${['Manhã', 'Tarde'].map((p) => `<option${(v ? v.period : 'Manhã') === p ? ' selected' : ''}>${p}</option>`).join('')}</select></div>
        </div>
        <div class="vt-row">
          <div class="vt-field"><label for="vtInicio">A partir de</label><input type="date" id="vtInicio" value="${val('start_date', todayISO())}">
            <div class="vt-hint" id="vtInicioHint"></div></div>
          <div class="vt-field"><label for="vtContacto">Pessoa de contacto</label><input id="vtContacto" value="${val('contact_name')}"></div>
          <div class="vt-field"><label for="vtTelefone">Telefone</label><input id="vtTelefone" type="tel" value="${val('contact_phone')}"></div>
        </div>
        <div class="vt-field"><label for="vtNotas">Notas</label><textarea id="vtNotas" rows="2">${val('notes')}</textarea></div>
        <div class="vt-foot">
          <button type="button" class="vt-btn ghost" id="vtCancelar">Cancelar</button>
          <button type="submit" class="vt-btn primary" id="vtGravar">${v ? 'Gravar alterações' : 'Criar vistoria'}</button>
        </div>
      </form>`;
    const placeId = { value: v ? v.place_id : null };
    ligarGoogle(placeId);
    const atualizarHint = () => {
      const hint = document.getElementById('vtInicioHint');
      const freq = document.getElementById('vtFreq').value;
      hint.textContent = `Serviço de 3 horas · ${FREQ[freq].toLowerCase()} à ${DIAS[document.getElementById('vtDia').value].toLowerCase()}`
        + (freq === 'mensal' ? ' (a mesma semana do mês da primeira)' : '');
    };
    ['vtFreq', 'vtDia'].forEach((id) => document.getElementById(id).addEventListener('change', atualizarHint));
    atualizarHint();
    document.getElementById('vtCancelar').onclick = () => { document.getElementById('vtNova')?.removeAttribute('disabled'); desenhar(); };
    document.getElementById('vtForm').onsubmit = (e) => { e.preventDefault(); gravar(v, placeId.value); };
    document.getElementById('vtEmpresa').focus();
  }

  // Procura da empresa no Google: preenche morada, localidade e telefone
  function ligarGoogle(placeId) {
    const input = document.getElementById('vtEmpresa');
    if (!(window.google && google.maps && google.maps.places)) return;
    const ac = new google.maps.places.Autocomplete(input, {
      types: ['establishment'],
      componentRestrictions: { country: ['pt'] },
      fields: ['place_id', 'name', 'formatted_address', 'address_components', 'formatted_phone_number'],
    });
    ac.addListener('place_changed', () => {
      const p = ac.getPlace();
      if (!p) return;
      if (p.name) input.value = p.name;
      placeId.value = p.place_id || null;
      if (p.formatted_address) document.getElementById('vtMorada').value = p.formatted_address;
      const comps = p.address_components || [];
      for (const type of ['administrative_area_level_2', 'postal_town', 'locality']) {
        const c = comps.find((x) => x.types.includes(type));
        if (c) { document.getElementById('vtLocalidade').value = c.long_name; break; }
      }
      const tel = document.getElementById('vtTelefone');
      if (p.formatted_phone_number && !tel.value) tel.value = p.formatted_phone_number;
    });
  }

  async function gravar(v, placeId) {
    const btn = document.getElementById('vtGravar');
    const body = {
      portal_id: portalAtual,
      company: document.getElementById('vtEmpresa').value,
      address: document.getElementById('vtMorada').value,
      locality: document.getElementById('vtLocalidade').value,
      place_id: placeId,
      frequency: document.getElementById('vtFreq').value,
      weekday: document.getElementById('vtDia').value,
      period: document.getElementById('vtPeriodo').value,
      start_date: document.getElementById('vtInicio').value,
      contact_name: document.getElementById('vtContacto').value,
      contact_phone: document.getElementById('vtTelefone').value,
      notes: document.getElementById('vtNotas').value,
    };
    btn.disabled = true;
    try {
      const r = v ? await api('PUT', `?id=${encodeURIComponent(v.id)}`, body) : await api('POST', '', body);
      const n = r.created || 0;
      toast(v
        ? (r.rescheduled ? `Vistoria alterada · ${n} data(s) refeitas na agenda` : 'Vistoria alterada')
        : `Vistoria criada · ${n} data(s) na agenda`, 'success');
      document.getElementById('vtNova')?.removeAttribute('disabled');
      await carregar();
      refreshAgenda();
    } catch (e) {
      toast(e.message, 'error');
      btn.disabled = false;
    }
  }

  // Botão do menu: admin, coordenadores e as equipas SM (não comerciais)
  document.addEventListener('DOMContentLoaded', () => {
    const btn = document.getElementById('btnVistoriasDesk');
    if (!btn) return;
    const r = role();
    const tipo = window.portalConfig?.portalType || user()?.portal?.portalType || 'sm';
    if (r === 'admin' || r === 'coordenador' || (r && r !== 'comercial' && tipo === 'sm')) btn.style.display = '';
  });

  window.vistorias = { open };
})();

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
  const FREQ = { semanal: 'Semanal', quinzenal: 'Quinzenal', mensal: 'Mensal', bimensal: 'Bimensal (de 2 em 2 meses)', trimestral: 'Trimestral (de 3 em 3 meses)' };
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
  // Duração configurada no painel (Configurações → Vistoria); 3 horas por omissão
  function duracaoVistoria() {
    const min = (typeof SERVICE_TIMES !== 'undefined' && SERVICE_TIMES.VIST_L) || 180; // eslint-disable-line no-undef
    const h = Math.floor(min / 60);
    const m = min % 60;
    return h ? `${h}h${m ? String(m).padStart(2, '0') : ''}` : `${m} min`;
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
      .vt-opcoes{display:flex;gap:8px;flex-wrap:wrap;}
      .vt-opcao{flex:1 1 150px;display:flex !important;align-items:center;gap:8px;padding:10px 12px;border:1.5px solid #e5e7eb;border-radius:8px;cursor:pointer;font-size:14px !important;font-weight:700 !important;color:#1f2a3d !important;margin:0 !important;}
      .vt-opcao input{width:auto !important;accent-color:#dc2626;}
      .vt-tabs{display:flex;gap:4px;border-bottom:2px solid #e3e8ef;margin-bottom:12px;}
      .vt-tab{background:none;border:none;padding:8px 14px;font-weight:700;font-size:13px;color:#64748b;cursor:pointer;border-bottom:3px solid transparent;margin-bottom:-2px;font-family:inherit;}
      .vt-tab.on{color:#0b2d64;border-bottom-color:#0d9488;}
      .vt-kpis{display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin-bottom:12px;}
      .vt-kpi{background:#f8fafc;border-radius:8px;padding:10px;text-align:center;}
      .vt-kpi-v{font-size:22px;font-weight:800;}
      .vt-kpi-l{font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.4px;}
      .vt-h4{margin:14px 0 6px;font-size:13px;color:#334155;}
      .vt-table{width:100%;border-collapse:collapse;font-size:13px;}
      .vt-table th{text-align:left;padding:6px 8px;border-bottom:2px solid #e2e8f0;font-size:12px;color:#475569;}
      .vt-table td{padding:6px 8px;border-bottom:1px solid #f1f5f9;vertical-align:top;}
      @media (max-width:520px){.vt-kpis{grid-template-columns:repeat(2,1fr);}}
      .pac-container{z-index:10050 !important;}
    `;
    document.head.appendChild(st);
  }

  // ── Lista ───────────────────────────────────────────────────────────────
  let aba = 'lista';

  function open() {
    const ps = portais();
    if (!ps.length) { toast('As vistorias são só para equipas SM', 'error'); return; }
    garantirEstilo();
    document.getElementById('vistoriasModal')?.remove();
    const guardado = sessionStorage.getItem(PORTAL_KEY);
    const atual = window.activePortalId;
    portalAtual = (ps.find((p) => String(p.id) === String(atual)) || ps.find((p) => String(p.id) === guardado) || ps[0]).id;
    aba = 'lista';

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
          <div class="vt-tabs" role="tablist">
            <button class="vt-tab on" data-aba="lista" role="tab">Vistorias</button>
            <button class="vt-tab" data-aba="historico" role="tab">Histórico</button>
          </div>
          <div id="vtLista"><div class="vt-vazio">A carregar…</div></div>
        </div>
      </div>`;
    document.body.appendChild(ov);
    ov.addEventListener('click', (e) => { if (e.target === ov) ov.remove(); });
    ov.querySelector('.vt-close').onclick = () => ov.remove();
    ov.querySelector('#vtNova').onclick = () => { mudarAba('lista', false); abrirForm(null); };
    ov.querySelectorAll('.vt-tab').forEach((t) => { t.onclick = () => mudarAba(t.dataset.aba, true); });
    const sel = ov.querySelector('#vtPortal');
    if (sel) sel.onchange = () => { portalAtual = sel.value; sessionStorage.setItem(PORTAL_KEY, sel.value); mudarAba(aba, true); };
    carregar();
  }

  function mudarAba(nova, recarregar) {
    aba = nova;
    document.querySelectorAll('#vistoriasModal .vt-tab').forEach((t) => t.classList.toggle('on', t.dataset.aba === nova));
    document.getElementById('vtNova')?.removeAttribute('disabled');
    if (!recarregar) return;
    if (nova === 'historico') carregarHistorico();
    else carregar();
  }

  async function carregar() {
    const box = document.getElementById('vtLista');
    if (!box) return;
    const pedido = portalAtual;
    try {
      const r = await api('GET', `?portal_id=${encodeURIComponent(pedido)}`);
      if (pedido !== portalAtual || aba !== 'lista') return;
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
        ${v.done_count ? `<div class="vt-linha">✅ ${esc(v.done_count)} feita(s) · <strong>${esc(v.repairs_total)}</strong> reparação(ões)${v.last_done ? ` · última a ${esc(dm(v.last_done))}` : ''}</div>` : ''}
        <div class="vt-acoes">
          <button class="vt-btn ghost" data-edit="${esc(v.id)}">Editar</button>
          <button class="vt-btn danger" data-del="${esc(v.id)}">Terminar</button>
        </div>
      </div>`).join('');
    box.querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => abrirForm(lista.find((v) => String(v.id) === b.dataset.edit)); });
    box.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => terminar(lista.find((v) => String(v.id) === b.dataset.del)); });
  }

  // ── Histórico ───────────────────────────────────────────────────────────
  const PERIODOS = [
    ['3m', 'Últimos 3 meses'], ['ano', 'Este ano'], ['12m', 'Últimos 12 meses'], ['tudo', 'Tudo'],
  ];
  let periodoHist = '12m';

  function intervalo(p) {
    const hoje = todayISO();
    const d = new Date();
    if (p === 'ano') return [`${d.getFullYear()}-01-01`, hoje];
    if (p === '3m' || p === '12m') {
      const back = new Date(d.getFullYear(), d.getMonth() - (p === '3m' ? 3 : 12), d.getDate());
      return [`${back.getFullYear()}-${String(back.getMonth() + 1).padStart(2, '0')}-${String(back.getDate()).padStart(2, '0')}`, hoje];
    }
    return ['2000-01-01', hoje];
  }

  // Totais do histórico: feitas, não feitas, reparações e por empresa
  function resumoHistorico(rows) {
    const feitas = rows.filter((r) => r.executed === true);
    const canceladas = rows.filter((r) => r.executed === false && r.cancelled === true);
    const naoFeitas = rows.filter((r) => r.executed === false && r.cancelled !== true);
    const reparacoes = feitas.reduce((s, r) => s + (Number(r.repairs) || 0), 0);
    const semNumero = feitas.filter((r) => r.repairs == null).length;
    const porEmpresa = new Map();
    for (const r of rows) {
      const k = r.company || '—';
      if (!porEmpresa.has(k)) porEmpresa.set(k, { company: k, feitas: 0, naoFeitas: 0, canceladas: 0, reparacoes: 0, ultima: null });
      const e = porEmpresa.get(k);
      if (r.executed === true) {
        e.feitas += 1;
        e.reparacoes += Number(r.repairs) || 0;
        if (!e.ultima || r.date > e.ultima) e.ultima = r.date;
      } else if (r.cancelled === true) {
        e.canceladas += 1;
      } else {
        e.naoFeitas += 1;
      }
    }
    return {
      feitas: feitas.length,
      naoFeitas: naoFeitas.length,
      canceladas: canceladas.length,
      reparacoes,
      semNumero,
      media: feitas.length ? reparacoes / feitas.length : 0,
      empresas: [...porEmpresa.values()].sort((a, b) => b.reparacoes - a.reparacoes || a.company.localeCompare(b.company, 'pt')),
    };
  }

  async function carregarHistorico() {
    const box = document.getElementById('vtLista');
    if (!box) return;
    box.innerHTML = '<div class="vt-vazio">A carregar…</div>';
    const pedido = portalAtual;
    const [from, to] = intervalo(periodoHist);
    try {
      const r = await api('GET', `?history=1&portal_id=${encodeURIComponent(pedido)}&from=${from}&to=${to}`);
      if (pedido !== portalAtual || aba !== 'historico') return;
      desenharHistorico(r.data || []);
    } catch (e) {
      box.innerHTML = `<div class="vt-vazio">${esc(e.message)}</div>`;
    }
  }

  function desenharHistorico(rows) {
    const box = document.getElementById('vtLista');
    if (!box) return;
    const s = resumoHistorico(rows);
    const kpi = (v, l, c) => `<div class="vt-kpi"><div class="vt-kpi-v" style="color:${c}">${esc(v)}</div><div class="vt-kpi-l">${esc(l)}</div></div>`;
    box.innerHTML = `
      <div class="vt-bar" style="margin-bottom:10px;">
        <select id="vtPeriodo" aria-label="Período">${PERIODOS.map(([k, t]) => `<option value="${k}"${k === periodoHist ? ' selected' : ''}>${t}</option>`).join('')}</select>
      </div>
      <div class="vt-kpis">
        ${kpi(s.feitas, 'Feitas', '#0d9488')}
        ${kpi(s.reparacoes, 'Reparações', '#0b2d64')}
        ${kpi(s.media.toFixed(1).replace('.', ','), 'Média / vistoria', '#2563eb')}
        ${kpi(s.naoFeitas, 'Não feitas', '#dc2626')}
        ${kpi(s.canceladas, 'Canceladas', '#64748b')}
      </div>
      ${s.semNumero ? `<div class="vt-linha" style="margin:-4px 0 10px;color:#b45309;">${esc(s.semNumero)} vistoria(s) feita(s) sem nº de reparações registado.</div>` : ''}
      ${rows.length ? `
        <h4 class="vt-h4">Por empresa</h4>
        <table class="vt-table"><thead><tr><th>Cliente</th><th>Feitas</th><th>Reparações</th><th>Média</th><th>Não feitas</th><th>Canceladas</th><th>Última</th></tr></thead><tbody>
          ${s.empresas.map((e) => `<tr><td><strong>${esc(e.company)}</strong></td><td>${esc(e.feitas)}</td><td><strong>${esc(e.reparacoes)}</strong></td><td>${e.feitas ? esc((e.reparacoes / e.feitas).toFixed(1).replace('.', ',')) : '—'}</td><td>${esc(e.naoFeitas)}</td><td>${esc(e.canceladas)}</td><td>${e.ultima ? esc(dm(e.ultima)) : '—'}</td></tr>`).join('')}
        </tbody></table>
        <h4 class="vt-h4">Vistorias</h4>
        <table class="vt-table"><thead><tr><th>Data</th><th>Cliente</th><th>Reparações</th><th>Observações</th></tr></thead><tbody>
          ${rows.map((r) => `<tr>
            <td>${esc(diaDaSemana(r.date).slice(0, 3))} ${esc(dm(r.date))}/${esc(String(r.date).slice(2, 4))}</td>
            <td>${esc(r.company)}${r.ended ? ' <span style="color:#94a3b8;">(terminada)</span>' : ''}</td>
            <td>${r.executed === true ? (r.repairs == null ? '<span style="color:#b45309;">—</span>' : `<strong>${esc(r.repairs)}</strong>`) : (r.cancelled ? '<span style="color:#64748b;">Cancelada</span>' : '<span style="color:#dc2626;">Não feita</span>')}</td>
            <td style="color:#475569;">${esc(r.executed === true ? (r.report || '') : (r.not_done_reason || ''))}</td>
          </tr>`).join('')}
        </tbody></table>` : '<div class="vt-vazio">Sem vistorias feitas neste período.</div>'}`;
    const sel = document.getElementById('vtPeriodo');
    if (sel) sel.onchange = () => { periodoHist = sel.value; carregarHistorico(); };
  }

  // ── Realizado numa vistoria: nº de reparações ──────────────────────────
  // opts.markDone: vem da pergunta do dia seguinte e já a dá como realizada no servidor
  function askRepairs(appt, opts = {}) {
    garantirEstilo();
    return new Promise((resolve) => {
      document.getElementById('vistoriaRealizada')?.remove();
      const ov = document.createElement('div');
      ov.className = 'vt-overlay';
      ov.id = 'vistoriaRealizada';
      ov.innerHTML = `
        <div class="vt-modal" role="dialog" aria-label="Vistoria realizada" style="max-width:420px;">
          <header><h3>✅ Vistoria realizada</h3><button class="vt-close" aria-label="Fechar">×</button></header>
          <form class="vt-body vt-form" id="vtRealForm">
            <div class="vt-linha" style="margin-bottom:12px;"><strong>${esc(appt.client_name || appt.car || '')}</strong> · ${esc(diaDaSemana(appt.date || todayISO()))} ${esc(dm(appt.date || todayISO()))}</div>
            <div class="vt-field">
              <label for="vtRepairs">Nº de reparações efetuadas *</label>
              <input id="vtRepairs" type="number" inputmode="numeric" min="0" max="9999" step="1" required style="font-size:22px;font-weight:800;text-align:center;">
            </div>
            <div class="vt-field">
              <label for="vtReport">Observações</label>
              <textarea id="vtReport" rows="2" placeholder="Opcional"></textarea>
            </div>
            <div class="vt-foot">
              <button type="button" class="vt-btn ghost" id="vtRealCancel">Cancelar</button>
              <button type="submit" class="vt-btn primary" id="vtRealOk">Gravar e dar como realizada</button>
            </div>
          </form>
        </div>`;
      document.body.appendChild(ov);
      const fechar = (val) => { ov.remove(); resolve(val); };
      ov.querySelector('.vt-close').onclick = () => fechar(false);
      ov.querySelector('#vtRealCancel').onclick = () => fechar(false);
      ov.addEventListener('click', (e) => { if (e.target === ov) fechar(false); });
      const input = ov.querySelector('#vtRepairs');
      input.focus();
      ov.querySelector('#vtRealForm').onsubmit = async (e) => {
        e.preventDefault();
        const n = parseInt(input.value, 10);
        if (!(n >= 0)) { input.focus(); return; }
        const btn = ov.querySelector('#vtRealOk');
        btn.disabled = true;
        try {
          await api('POST', '', { action: 'visit', appointment_id: appt.id, repairs: n, report: ov.querySelector('#vtReport').value, mark_done: !!opts.markDone });
          appt.inspection_repairs = n;
          fechar(true);
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
        }
      };
    });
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
      hint.textContent = `Serviço de ${duracaoVistoria()} · ${FREQ[freq].toLowerCase()} à ${DIAS[document.getElementById('vtDia').value].toLowerCase()}`
        + (['mensal', 'bimensal', 'trimestral'].includes(freq) ? ' (a mesma semana do mês da primeira)' : '');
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

  // ── Vistoria não feita: motivo e nova data obrigatórios ─────────────────
  const MOTIVOS_NAO_FEITA = ['Cliente sem disponibilidade', 'Empresa fechada', 'Contacto não disponível', 'Cliente pediu para adiar', 'Falta de tempo', 'Condições meteorológicas'];

  function askNotDone(appt) {
    garantirEstilo();
    return new Promise((resolve) => {
      document.getElementById('vistoriaNaoFeita')?.remove();
      const ov = document.createElement('div');
      ov.className = 'vt-overlay';
      ov.id = 'vistoriaNaoFeita';
      ov.style.zIndex = '10001';
      const amanha = (() => { const d = new Date(); d.setDate(d.getDate() + 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
      ov.innerHTML = `
        <div class="vt-modal" role="dialog" aria-label="Vistoria não feita" style="max-width:440px;">
          <header style="border-top-color:#dc2626;"><h3>✗ Vistoria não feita</h3><button class="vt-close" aria-label="Fechar">×</button></header>
          <form class="vt-body vt-form" id="vtNdForm">
            <div class="vt-linha" style="margin-bottom:12px;"><strong>${esc(appt.company || appt.client_name || appt.car || '')}</strong> · ${esc(diaDaSemana(appt.date))} ${esc(dm(appt.date))}</div>
            <div class="vt-field">
              <label for="vtNdMotivo">Motivo *</label>
              <select id="vtNdMotivo" required>
                <option value="">— Escolher —</option>
                ${MOTIVOS_NAO_FEITA.map((m) => `<option>${esc(m)}</option>`).join('')}
                <option value="__outro__">Outro…</option>
              </select>
              <input id="vtNdOutro" placeholder="Descreva o motivo" style="display:none;margin-top:6px;">
            </div>
            <div class="vt-field">
              <label>O que fazer? *</label>
              <div class="vt-opcoes">
                <label class="vt-opcao"><input type="radio" name="vtNdAcao" value="reagendar" checked> 📅 Reagendar</label>
                <label class="vt-opcao"><input type="radio" name="vtNdAcao" value="cancelar"> ✗ Cancelar esta vistoria</label>
              </div>
            </div>
            <div class="vt-field" id="vtNdDataBox">
              <label for="vtNdData">Nova data da vistoria *</label>
              <input type="date" id="vtNdData" required min="${todayISO()}" value="">
              <div class="vt-hint">Obrigatório: a vistoria fica marcada nesse dia na agenda. Sugestão: ${esc(diaDaSemana(amanha))} ${esc(dm(amanha))}.</div>
            </div>
            <div class="vt-hint" id="vtNdCancelHint" style="display:none;margin:-4px 0 10px;">Só esta data é cancelada (por exemplo, o cliente não tem disponibilidade). As próximas vistorias continuam na agenda.</div>
            <div class="vt-foot">
              <button type="button" class="vt-btn ghost" id="vtNdCancel">Voltar</button>
              <button type="submit" class="vt-btn primary" style="background:#dc2626;" id="vtNdOk">Gravar e reagendar</button>
            </div>
          </form>
        </div>`;
      document.body.appendChild(ov);
      const fechar = (val) => { ov.remove(); resolve(val); };
      ov.querySelector('.vt-close').onclick = () => fechar(false);
      ov.querySelector('#vtNdCancel').onclick = () => fechar(false);
      const sel = ov.querySelector('#vtNdMotivo');
      const outro = ov.querySelector('#vtNdOutro');
      const dataInput = ov.querySelector('#vtNdData');
      const acao = () => ov.querySelector('input[name="vtNdAcao"]:checked').value;
      sel.onchange = () => { outro.style.display = sel.value === '__outro__' ? '' : 'none'; outro.required = sel.value === '__outro__'; };
      ov.querySelectorAll('input[name="vtNdAcao"]').forEach((r) => {
        r.onchange = () => {
          const cancelar = acao() === 'cancelar';
          ov.querySelector('#vtNdDataBox').style.display = cancelar ? 'none' : '';
          ov.querySelector('#vtNdCancelHint').style.display = cancelar ? '' : 'none';
          dataInput.required = !cancelar;
          ov.querySelector('#vtNdOk').textContent = cancelar ? 'Cancelar vistoria' : 'Gravar e reagendar';
          if (cancelar && !sel.value) sel.value = 'Cliente sem disponibilidade';
        };
      });
      sel.focus();
      ov.querySelector('#vtNdForm').onsubmit = async (e) => {
        e.preventDefault();
        const cancelar = acao() === 'cancelar';
        const reason = sel.value === '__outro__' ? outro.value.trim() : sel.value;
        const newDate = dataInput.value;
        if (!reason) { (sel.value === '__outro__' ? outro : sel).focus(); return; }
        if (!cancelar && (!newDate || newDate < todayISO())) { dataInput.focus(); toast('Escolha a nova data (hoje ou depois)', 'error'); return; }
        const btn = ov.querySelector('#vtNdOk');
        btn.disabled = true;
        try {
          const r = await api('POST', '', cancelar
            ? { action: 'not_done', appointment_id: appt.id, reason, cancel: true }
            : { action: 'not_done', appointment_id: appt.id, reason, new_date: newDate });
          toast(cancelar ? 'Vistoria cancelada' : `Vistoria reagendada para ${diaDaSemana(newDate)} ${dm(newDate)}`, 'success');
          fechar(r.rescheduled || true);
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
        }
      };
    });
  }

  // ── No dia útil seguinte: "A vistoria foi feita?" ──────────────────────
  // Aparece às equipas (não a admin, coordenadores nem comerciais) para cada
  // vistoria passada ainda sem Realizado / Não realizado. Não se fecha sem
  // responder: Sim → nº de reparações; Não → motivo e nova data.
  const GESTAO = ['admin', 'coordenador', 'comercial', 'pesados_coord', 'orcamento'];
  let aPerguntar = false;
  let ultimaVerificacao = 0;

  function perguntaFeita(appt) {
    garantirEstilo();
    return new Promise((resolve) => {
      const ov = document.createElement('div');
      ov.className = 'vt-overlay';
      ov.id = 'vistoriaPergunta';
      ov.innerHTML = `
        <div class="vt-modal" role="dialog" aria-label="A vistoria foi feita?" style="max-width:420px;">
          <header><h3>🔍 A vistoria foi feita?</h3></header>
          <div class="vt-body">
            <div style="font-size:16px;font-weight:800;color:#0b2d64;">${esc(appt.company || '')}</div>
            <div class="vt-linha" style="margin:2px 0 4px;">${esc(diaDaSemana(appt.date))} ${esc(dm(appt.date))} · ${esc(appt.period || '')}</div>
            ${appt.address ? `<div class="vt-linha">📍 ${esc(appt.address)}</div>` : ''}
            <p style="font-size:13px;color:#475569;margin:12px 0 14px;">Esta vistoria ainda não foi dada como realizada. Foi feita?</p>
            <div style="display:flex;gap:8px;">
              <button class="vt-btn" id="vtPNao" style="flex:1;background:#fee2e2;color:#b91c1c;padding:12px;">✗ Não</button>
              <button class="vt-btn primary" id="vtPSim" style="flex:1;background:#059669;padding:12px;">✓ Sim, foi feita</button>
            </div>
          </div>
        </div>`;
      document.body.appendChild(ov);
      const responder = async (sim) => {
        ov.style.display = 'none';
        const ok = sim
          ? await askRepairs({ ...appt, client_name: appt.company }, { markDone: true })
          : await askNotDone(appt);
        if (ok) { ov.remove(); resolve(true); } else { ov.style.display = ''; }
      };
      ov.querySelector('#vtPSim').onclick = () => responder(true);
      ov.querySelector('#vtPNao').onclick = () => responder(false);
    });
  }

  async function verificarPendentes() {
    const r = role();
    if (!r || GESTAO.includes(r) || aPerguntar || !token()) return;
    const tipo = window.portalConfig?.portalType || user()?.portal?.portalType || 'sm';
    if (tipo !== 'sm') return;
    const pid = window.activePortalId || user()?.portal?.id || user()?.portalId;
    if (!pid) return;
    ultimaVerificacao = Date.now();
    let pendentes = [];
    try {
      pendentes = (await api('GET', `?pending=1&portal_id=${encodeURIComponent(pid)}`)).data || [];
    } catch (_e) { return; }
    if (!pendentes.length) return;
    aPerguntar = true;
    try {
      for (const p of pendentes) await perguntaFeita(p);
      refreshAgenda();
    } finally {
      aPerguntar = false;
    }
  }

  // Ao abrir a agenda (dá tempo ao portal para carregar) e quando se volta
  // à página depois de mais de uma hora
  window.addEventListener('load', () => setTimeout(verificarPendentes, 4000));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - ultimaVerificacao > 3600000) verificarPendentes();
  });

  // Botão do menu: admin, coordenadores e as equipas SM (não comerciais)
  document.addEventListener('DOMContentLoaded', () => {
    const btn = document.getElementById('btnVistoriasDesk');
    if (!btn) return;
    const r = role();
    const tipo = window.portalConfig?.portalType || user()?.portal?.portalType || 'sm';
    if (r === 'admin' || r === 'coordenador' || (r && r !== 'comercial' && r !== 'orcamento' && tipo === 'sm')) btn.style.display = '';
  });

  window.vistorias = { open, askRepairs, askNotDone, verificarPendentes, _resumoHistorico: resumoHistorico };
})();

// Aviso diário (13h) das FS de para-brisas sem friso.
//
// No PHC, uma FS de para-brisas que leva friso traz os dois códigos na
// coluna "ref" separados por ";" (ex.: 2459AGSMV6P;2459ASMST). As que trazem
// só o eurocode do para-brisas aparecem aqui para a equipa responder:
//   NÃO GASTA      → fica registado na FS e o eurocode fica memorizado: as
//                    FS com esse para-brisas deixam de aparecer (corrige-se
//                    em Admin → 🔧 Frisos)
//   NÃO SEI        → sai por hoje e volta a aparecer amanhã
//   PRECISA FRISO  → fica registado e a loja recebe um email (noreply)
(function () {
  'use strict';

  const SHOW_HOUR = 13;
  const CHECK_EVERY_MS = 60 * 1000;
  const API = '/.netlify/functions/friso-check';
  let decisions = {}; // id → 'nao_gasta' | 'precisa' (vindas do servidor)
  // Memória: eurocodes (sem # / *) que alguém já disse que não gastam friso.
  // Corrige-se em Admin → 🔧 Frisos.
  let naoGasta = new Set();

  function portalKey() {
    return String(window.activePortalId || window.portalConfig?.id || 'x');
  }
  function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function store(fn) { try { return fn(); } catch (_e) { return null; } }
  const shownKey = () => `frisoReminder_${portalKey()}_${todayISO()}`;
  const unsureKey = (id) => `frisoNaoSei_${id}_${todayISO()}`;

  function authHeaders() {
    const token = window.authClient?.getToken?.() || store(() => localStorage.getItem('eg_auth_token'));
    return { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  }

  async function loadDecisions() {
    try {
      const pid = window.activePortalId || window.portalConfig?.id;
      const res = await fetch(API + (pid ? `?portal_id=${encodeURIComponent(pid)}` : ''), { headers: authHeaders() });
      const json = await res.json();
      if (json.success) {
        decisions = json.decisions || {};
        naoGasta = new Set((json.nao_gasta || []).map(k => String(k).toUpperCase()));
      }
    } catch (_e) { /* sem rede: mostra o que houver */ }
  }

  function toastMsg(msg, type) {
    if (typeof window.showToast === 'function') window.showToast(msg, type || 'info');
    else alert(msg);
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // A ref da FS: texto simples ou o JSON interno {"eurocode": ...}
  function refOf(a) {
    let raw = a.extra;
    if (raw && typeof raw === 'string' && raw.trim().startsWith('{')) {
      try { raw = JSON.parse(raw).eurocode; } catch (_e) { /* fica o texto */ }
    } else if (raw && typeof raw === 'object') {
      raw = raw.eurocode;
    }
    if (typeof window.cleanEurocode === 'function') raw = window.cleanEurocode(raw);
    return String(raw || a.glass_eurocode || '').trim();
  }

  function codesOf(ref) {
    return ref.split(/[;,|/+]+|\s{2,}/)
      .map(s => s.trim().toUpperCase().replace(/^[#*]+\s*/, ''))
      .filter(s => /^\d{4}[A-Z]/.test(s));
  }

  // Eurocode de para-brisas: 4 algarismos e um A (AG, AC, AB, ...)
  function isWindscreen(code) { return /^\d{4}A/.test(code); }

  function needsCheck(a) {
    if (!a || a.executed === true) return false;
    if (decisions[a.id] || a.friso_status) return false;
    if (store(() => localStorage.getItem(unsureKey(a.id))) === '1') return false;
    if (a.service && a.service !== 'PB') return false;
    if (a.date && String(a.date).slice(0, 10) < todayISO()) return false;
    // Se alguém já escreveu algo sobre o friso, não incomoda
    if (/fris/i.test(`${a.notes || ''} ${a.observations || ''}`)) return false;
    const codes = codesOf(refOf(a));
    if (codes.length !== 1 || !isWindscreen(codes[0])) return false;
    // Este para-brisas já foi dado como "não gasta friso" noutra FS
    return !naoGasta.has(codes[0].replace(/\s+/g, ''));
  }

  function list() {
    // `appointments` é o let de topo do script.js (os agendamentos do portal)
    const all = (typeof appointments !== 'undefined' && Array.isArray(appointments)) ? appointments : [];
    return all.filter(needsCheck).sort((x, y) =>
      String(x.date || '9999').localeCompare(String(y.date || '9999')) || String(x.plate).localeCompare(String(y.plate)));
  }

  function fmtDay(d) {
    if (!d) return 'Sem data';
    const [y, m, day] = String(d).slice(0, 10).split('-');
    return `${day}/${m}/${y}`;
  }

  function render() {
    const items = list();
    const box = document.getElementById('frisoReminderModal');
    if (!items.length) { box?.remove(); return 0; }
    const html = `
      <div class="fr-box" role="dialog" aria-modal="true" aria-labelledby="frTitle">
        <div class="fr-head">
          <div>
            <div class="fr-title" id="frTitle">🔎 Para-brisas sem friso</div>
            <div class="fr-sub">${items.length} FS só com o eurocode do para-brisas. Confirme se vai precisar de friso.<br>
              <b>Precisa friso</b> avisa a loja por email · <b>Não sei</b> volta a aparecer amanhã.</div>
          </div>
          <button type="button" class="fr-close" onclick="frisoReminder.close()" aria-label="Fechar">×</button>
        </div>
        <div class="fr-list">
          ${items.map(a => {
            const code = codesOf(refOf(a))[0];
            return `
            <div class="fr-item">
              <div class="fr-main">
                <button type="button" class="fr-plate" onclick="frisoReminder.open(${Number(a.id)})" title="Abrir o serviço">${esc(String(a.plate || '').toUpperCase())}</button>
                <div class="fr-info">
                  <div class="fr-car">${esc(a.car || 'Sem modelo')}</div>
                  <div class="fr-meta">${a.n_obra ? `FS ${esc(a.n_obra)} · ` : ''}${esc(fmtDay(a.date))} · <span class="fr-code">${esc(code)}</span></div>
                  <div class="fr-warn">⚠️ Esta FS não tem friso — verificar que não gasta.</div>
                </div>
              </div>
              <div class="fr-actions">
                <button type="button" class="fr-act fr-no" onclick="frisoReminder.decide(${Number(a.id)}, 'nao_gasta', this)">NÃO GASTA</button>
                <button type="button" class="fr-act fr-unsure" onclick="frisoReminder.decide(${Number(a.id)}, 'nao_sei', this)">NÃO SEI</button>
                <button type="button" class="fr-act fr-yes" onclick="frisoReminder.decide(${Number(a.id)}, 'precisa', this)">PRECISA FRISO</button>
              </div>
            </div>`;
          }).join('')}
        </div>
        <div class="fr-foot">
          <button type="button" class="fr-btn" onclick="frisoReminder.close()">Fechar</button>
        </div>
      </div>`;
    if (box) { box.innerHTML = html; return items.length; }
    const overlay = document.createElement('div');
    overlay.id = 'frisoReminderModal';
    overlay.className = 'fr-overlay';
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    overlay.innerHTML = html;
    document.body.appendChild(overlay);
    return items.length;
  }

  function close() { document.getElementById('frisoReminderModal')?.remove(); }

  async function decide(id, decision, btn) {
    if (decision === 'nao_sei') {
      store(() => localStorage.setItem(unsureKey(id), '1'));
      render();
      return;
    }
    const row = btn && btn.closest('.fr-item');
    row?.querySelectorAll('button').forEach(b => { b.disabled = true; });
    if (btn) btn.textContent = decision === 'precisa' ? 'A avisar a loja…' : 'A guardar…';
    try {
      const res = await fetch(API, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ appointment_id: id, decision }) });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Não foi possível guardar');
      decisions[id] = decision;
      const a = (typeof appointments !== 'undefined' ? appointments : []).find(x => x.id === id);
      if (a) a.friso_status = decision;
      if (decision === 'precisa') {
        if (json.sent) toastMsg(`🔧 Loja avisada por email (${json.sent} destinatário${json.sent === 1 ? '' : 's'}).`, 'success');
        else toastMsg(json.warning || 'Registado, mas o email não saiu — avise a loja.', 'error');
      } else {
        // As outras FS com o mesmo para-brisas saem também da lista
        if (json.code_key) naoGasta.add(String(json.code_key).toUpperCase());
        toastMsg(json.memorized
          ? `Registado: não gasta friso. O eurocode ${json.memorized} fica memorizado.`
          : 'Registado: não gasta friso.', 'success');
      }
      render();
    } catch (e) {
      toastMsg(e.message || 'Sem ligação — tente outra vez.', 'error');
      row?.querySelectorAll('button').forEach(b => { b.disabled = false; });
      render();
    }
  }

  function open(id) {
    close();
    if (typeof window.editAppointment === 'function') window.editAppointment(id);
    else if (typeof editAppointment === 'function') editAppointment(id);
  }

  // Às 13h (ou na primeira vez que a agenda se abre depois), uma vez por dia e portal
  function check() {
    if (!window.authClient?.isAuthenticated?.()) return;
    if (window.podeMostrarPopups && !window.podeMostrarPopups()) return;
    if (new Date().getHours() < SHOW_HOUR) return;
    if (store(() => localStorage.getItem(shownKey())) === '1') return;
    if (!(typeof appointments !== 'undefined' && appointments.length)) return; // ainda a carregar
    store(() => localStorage.setItem(shownKey(), '1'));
    loadDecisions().then(render);
  }

  async function show() { await loadDecisions(); return render(); }

  const css = document.createElement('style');
  css.textContent = `
    .fr-overlay { position: fixed; inset: 0; background: rgba(15,23,42,.5); z-index: 10050; display: flex; align-items: center; justify-content: center; padding: 16px; }
    .fr-box { background: #fff; border-radius: 14px; width: 100%; max-width: 560px; max-height: 88vh; display: flex; flex-direction: column; box-shadow: 0 24px 60px rgba(0,0,0,.3); overflow: hidden; font-family: inherit; }
    .fr-head { display: flex; align-items: flex-start; gap: 12px; padding: 16px 18px; background: #fef3c7; border-bottom: 3px solid #f59e0b; }
    .fr-head > div { flex: 1; }
    .fr-title { font-weight: 800; font-size: 1.08rem; color: #78350f; }
    .fr-sub { font-size: .84rem; color: #92400e; margin-top: 3px; }
    .fr-close { background: none; border: 0; font-size: 1.6rem; line-height: 1; color: #92400e; cursor: pointer; }
    .fr-list { overflow-y: auto; padding: 8px 12px; }
    .fr-item { display: flex; align-items: center; gap: 12px; padding: 12px 6px; border-bottom: 1px solid #f1f5f9; }
    .fr-item:last-child { border-bottom: 0; }
    .fr-main { flex: 1; display: flex; gap: 12px; align-items: flex-start; min-width: 0; }
    .fr-plate { flex-shrink: 0; font-weight: 800; letter-spacing: .06em; font-size: .9rem; background: #fff; border: 2px solid #1f2937; border-radius: 5px; padding: 3px 8px 3px 14px; box-shadow: inset 7px 0 0 #1d4ed8; cursor: pointer; color: #111827; }
    .fr-info { min-width: 0; }
    .fr-car { font-weight: 700; color: #111827; font-size: .92rem; }
    .fr-meta { font-size: .78rem; color: #64748b; margin-top: 2px; }
    .fr-code { font-family: monospace; font-weight: 700; color: #0f172a; }
    .fr-warn { font-size: .82rem; font-weight: 700; color: #b45309; margin-top: 5px; }
    .fr-actions { display: flex; flex-direction: column; gap: 5px; flex-shrink: 0; }
    .fr-act { border-radius: 7px; padding: 7px 10px; font-weight: 800; font-size: .74rem; letter-spacing: .02em; cursor: pointer; white-space: nowrap; border: 1px solid; min-width: 118px; }
    .fr-act:disabled { opacity: .55; cursor: default; }
    .fr-no { background: #dcfce7; color: #166534; border-color: #86efac; }
    .fr-no:hover:not(:disabled) { background: #bbf7d0; }
    .fr-unsure { background: #f1f5f9; color: #475569; border-color: #cbd5e1; }
    .fr-unsure:hover:not(:disabled) { background: #e2e8f0; }
    .fr-yes { background: #dc2626; color: #fff; border-color: #dc2626; }
    .fr-yes:hover:not(:disabled) { background: #b91c1c; }
    .fr-foot { padding: 12px 18px; border-top: 1px solid #e5e7eb; display: flex; justify-content: flex-end; }
    .fr-btn { background: #0b2d64; color: #fff; border: 0; border-radius: 8px; padding: 9px 18px; font-weight: 700; cursor: pointer; }
    @media (max-width: 560px) {
      .fr-item { flex-direction: column; align-items: stretch; }
      .fr-actions { flex-direction: row; }
      .fr-act { flex: 1; min-width: 0; }
    }`;
  document.head.appendChild(css);

  // Para abrir à mão (ex.: na consola ou num botão futuro)
  window.frisoReminder = { show, close, decide, open, list, _render: render, _codesOf: codesOf, _needsCheck: needsCheck };

  let started = false;
  function start() {
    if (started) return;
    started = true;
    setTimeout(check, 3000);
    setInterval(check, CHECK_EVERY_MS);
  }
  if (window._portalReadyFired) start();
  else {
    window.addEventListener('portalReady', start, { once: true });
    setTimeout(start, 5000);
  }
})();

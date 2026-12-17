// ═══════════════════════════════════════════════════════════════════════════
// lunch-break.js — Almoço da equipa SM entre os cards do dia
// A timeline sugere a hora e o sítio (a localidade do serviço antes da pausa).
// A equipa confirma quando almoça (fica a hora da confirmação) e corrige a
// localidade se for preciso, com sugestões à medida que escreve.
// Coordenadores e admin consultam tudo em "🍽️ Almoços".
// ═══════════════════════════════════════════════════════════════════════════
(function () {
  'use strict';

  const API = '/.netlify/functions/lunches';
  const STALE_MS = 90 * 1000;

  // cache[portalId|monday] = { at, loading, byDate: { iso: registo } }
  const cache = {};
  // Última sugestão desenhada para cada dia (usada ao confirmar)
  const suggestions = {};
  // Onde o card ficou desenhado: serviço antes e serviço depois do almoço
  const placements = {};
  let knownLocalities = null; // [{ locality, uses }] dos almoços anteriores

  // ── Utilitários ─────────────────────────────────────────────────────────
  function esc(v) {
    return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function norm(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  }
  function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function mondayOf(iso) {
    const d = new Date(`${iso}T12:00:00Z`);
    const dow = d.getUTCDay() || 7;
    return new Date(d.getTime() - (dow - 1) * 86400000).toISOString().slice(0, 10);
  }
  function addDaysISO(iso, n) {
    return new Date(new Date(`${iso}T12:00:00Z`).getTime() + n * 86400000).toISOString().slice(0, 10);
  }
  function fmtHM(totalMin) {
    const h = Math.floor(totalMin / 60);
    const m = Math.round(totalMin % 60);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  function timeOf(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
  }
  function dateOf(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function dm(iso) {
    const [, m, d] = String(iso).split('-');
    return `${d}/${m}`;
  }
  function toast(msg, type) {
    if (typeof window.showToast === 'function') window.showToast(msg, type);
    else if (typeof showToast === 'function') showToast(msg, type); // eslint-disable-line no-undef
    else alert(msg);
  }
  function user() {
    return window.authClient?.getUser?.() || null;
  }
  function portalId() {
    return window.activePortalId || user()?.portal?.id || null;
  }
  function token() {
    return window.authClient?.getToken?.() || '';
  }
  function isSmPortal() {
    const type = window.portalConfig?.portalType || user()?.portal?.portalType || 'sm';
    return type !== 'loja' && type !== 'recalibra';
  }
  function canConfirm(iso) {
    const role = user()?.role;
    return role !== 'comercial' && role !== 'orcamento' && iso <= todayISO();
  }
  async function api(path, options = {}) {
    const res = await fetch(API + path, {
      ...options,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}`, ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // ── Dados ───────────────────────────────────────────────────────────────
  function bucket(iso) {
    const pid = portalId();
    if (!pid) return null;
    return cache[`${pid}|${mondayOf(iso)}`] || null;
  }

  function getRecord(iso) {
    return bucket(iso)?.byDate?.[iso] || null;
  }

  function rerender() {
    try { if (typeof renderSchedule === 'function') renderSchedule(); } catch (e) { console.warn('[almoço] renderSchedule', e); } // eslint-disable-line no-undef
    try { if (typeof renderMobileDay === 'function') renderMobileDay(); } catch (e) { console.warn('[almoço] renderMobileDay', e); } // eslint-disable-line no-undef
  }

  function ensureWeek(iso) {
    const pid = portalId();
    if (!pid || !token()) return;
    const monday = mondayOf(iso);
    const key = `${pid}|${monday}`;
    const entry = cache[key];
    if (entry && (entry.loading || Date.now() - entry.at < STALE_MS)) return;
    const previous = JSON.stringify(entry?.byDate || {});
    cache[key] = { at: Date.now(), loading: true, byDate: entry?.byDate || {} };
    const sunday = addDaysISO(monday, 6);
    api(`?portal_id=${pid}&date_from=${monday}&date_to=${sunday}`)
      .then((data) => {
        const byDate = {};
        (data.data || []).forEach((r) => { byDate[r.date] = r; });
        cache[key] = { at: Date.now(), loading: false, byDate };
        if (JSON.stringify(byDate) !== previous) rerender();
      })
      .catch((e) => {
        console.warn('[almoço] não foi possível ler os almoços:', e.message);
        cache[key] = { at: Date.now(), loading: false, byDate: entry?.byDate || {} };
      });
  }

  function storeRecord(record) {
    const pid = portalId();
    const key = `${pid}|${mondayOf(record.date)}`;
    if (!cache[key]) cache[key] = { at: Date.now(), loading: false, byDate: {} };
    cache[key].byDate[record.date] = record;
  }

  function dropRecord(iso) {
    const b = bucket(iso);
    if (b) delete b.byDate[iso];
  }

  // ── Sugestão (a mesma lógica da timeline) ───────────────────────────────
  function suggest(items) {
    const withLoc = items.filter((a) => !!a.locality);
    if (!withLoc.length || typeof window.calcularTimeline !== 'function') return null;
    let events;
    try { events = window.calcularTimeline(withLoc); } catch (_e) { return null; }
    const idx = events.findIndex((e) => e.type === 'almoco');
    if (idx < 0) return null;
    let before = null;
    for (let i = idx - 1; i >= 0; i--) {
      if (events[i].type === 'servico') { before = events[i].appt; break; }
    }
    if (!before) return null;
    return { time: fmtHM(events[idx].time), locality: before.locality || '', afterId: String(before.id) };
  }

  // ── Card ────────────────────────────────────────────────────────────────
  function cardHtml(iso, variant, record, sug) {
    const cls = `lunch-card lunch-card--${variant}`;
    const click = `onclick="event.stopPropagation();window.lunchBreak.open('${iso}')"`;
    // Mesma estrutura dos cards de serviço: etiqueta no lugar da matrícula,
    // hora em destaque, localidade e ação em baixo.
    const tag = '<div class="lc-tag"><span class="lc-tag-icon">🍽️</span><span class="lc-tag-text">ALMOÇO</span></div>';
    const loc = (name) => (name ? `<span class="lc-loc">📍 ${esc(name)}</span>` : '');
    if (record) {
      const late = dateOf(record.confirmed_at) !== iso;
      return `<div class="${cls} is-confirmed" data-lunch-date="${iso}" role="button" tabindex="0" ${click}
        title="Almoço confirmado${record.confirmed_by_name ? ' por ' + esc(record.confirmed_by_name) : ''} — tocar para corrigir">
        ${tag}
        <div class="lc-row"><span class="lc-time">${esc(timeOf(record.confirmed_at))}</span>${loc(record.locality)}</div>
        <div class="lc-foot"><span class="lc-state">✓ Confirmado${late ? ` a ${esc(dm(dateOf(record.confirmed_at)))}` : ''}</span></div>
      </div>`;
    }
    const today = todayISO();
    if (iso > today) {
      return `<div class="${cls} is-future" data-lunch-date="${iso}" title="Almoço sugerido pela timeline">
        ${tag}
        <div class="lc-row"><span class="lc-time">~${esc(sug.time)}</span>${loc(sug.locality)}</div>
        <div class="lc-foot"><span class="lc-state">Previsto</span></div>
      </div>`;
    }
    const allowed = canConfirm(iso);
    const isToday = iso === today;
    return `<div class="${cls} ${isToday ? 'is-pending' : 'is-missed'}" data-lunch-date="${iso}" ${allowed ? `role="button" tabindex="0" ${click}` : ''}>
      ${tag}
      <div class="lc-row"><span class="lc-time">~${esc(sug.time)}</span>${loc(sug.locality)}</div>
      <div class="lc-foot">
        <span class="lc-state">${isToday ? 'Sugerido' : 'Não confirmado'}</span>
        ${allowed ? `<span class="lc-btn">${isToday ? 'Confirmar almoço' : 'Registar'}</span>` : ''}
      </div>
    </div>`;
  }

  // Junta os cards do dia com o do almoço no sítio certo.
  // build: função que desenha um card de serviço; variant: 'mobile' | 'desk'
  function mergeCards(iso, items, build, variant) {
    const plain = () => items.map(build).join('');
    if (!iso || !items.length || !isSmPortal()) return plain();
    ensureWeek(iso);

    const sug = suggest(items);
    if (sug) suggestions[iso] = sug;
    const record = getRecord(iso);
    if (!record && !sug) return plain();

    const ids = items.map((a) => String(a.id));
    let afterId = record?.after_appointment_id && ids.includes(String(record.after_appointment_id))
      ? String(record.after_appointment_id)
      : sug?.afterId;
    if (!afterId || !ids.includes(afterId)) afterId = ids[ids.length - 1];
    // Serviço a seguir ao almoço, na ordem mostrada (vai para o relatório)
    const nextItem = items.slice(ids.indexOf(afterId) + 1).find((a) => !!a.locality);
    placements[iso] = { afterId, nextId: nextItem ? String(nextItem.id) : null };

    const lunch = cardHtml(iso, variant, record, sug || { time: '', locality: '' });
    return items.map((a) => build(a) + (String(a.id) === afterId ? lunch : '')).join('');
  }

  // ── Localidades sugeridas ───────────────────────────────────────────────
  async function loadKnownLocalities() {
    if (knownLocalities) return knownLocalities;
    try {
      const data = await api('?localities=1');
      knownLocalities = data.data || [];
    } catch (_e) {
      knownLocalities = [];
    }
    return knownLocalities;
  }

  function localityPool() {
    const map = new Map();
    const add = (name, weight) => {
      const clean = String(name || '').trim();
      if (!clean) return;
      const k = norm(clean);
      const cur = map.get(k);
      if (cur) cur.weight += weight;
      else map.set(k, { name: clean, key: k, weight });
    };
    (knownLocalities || []).forEach((l) => add(l.locality, 100 + (l.uses || 0) * 10));
    (window.appointments || []).forEach((a) => add(a.locality, 1));
    try { (typeof CONCELHOS_PT !== 'undefined' ? CONCELHOS_PT : []).forEach((c) => add(c, 0)); } catch (_e) { /* sem lista */ } // eslint-disable-line no-undef
    return [...map.values()];
  }

  function matchLocalities(query, max = 8) {
    const q = norm(query);
    const all = localityPool();
    if (!q) return all.filter((l) => l.weight > 0).sort((a, b) => b.weight - a.weight).slice(0, max).map((l) => l.name);
    return all
      .map((l) => {
        let rank = -1;
        if (l.key.startsWith(q)) rank = 0;
        else if (l.key.split(/[\s-]+/).some((w) => w.startsWith(q))) rank = 1;
        else if (l.key.includes(q)) rank = 2;
        return { ...l, rank };
      })
      .filter((l) => l.rank >= 0)
      .sort((a, b) => a.rank - b.rank || b.weight - a.weight || a.name.localeCompare(b.name, 'pt'))
      .slice(0, max)
      .map((l) => l.name);
  }

  function attachAutocomplete(input, list) {
    let active = -1;
    let current = [];
    const paint = () => {
      current = matchLocalities(input.value);
      active = -1;
      if (!current.length) { list.hidden = true; list.innerHTML = ''; return; }
      list.innerHTML = current.map((name, i) => `<li role="option" data-i="${i}">${esc(name)}</li>`).join('');
      list.hidden = false;
    };
    const highlight = () => {
      [...list.children].forEach((li, i) => li.classList.toggle('is-active', i === active));
    };
    const pick = (i) => {
      if (current[i] == null) return;
      input.value = current[i];
      list.hidden = true;
    };
    input.addEventListener('input', paint);
    input.addEventListener('focus', paint);
    input.addEventListener('keydown', (e) => {
      if (list.hidden) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, current.length - 1); highlight(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); highlight(); }
      else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(active); }
      else if (e.key === 'Escape') { list.hidden = true; }
    });
    list.addEventListener('mousedown', (e) => {
      const li = e.target.closest('li[data-i]');
      if (!li) return;
      e.preventDefault();
      pick(Number(li.dataset.i));
    });
    input.addEventListener('blur', () => setTimeout(() => { list.hidden = true; }, 120));
  }

  // ── Janela de confirmação ───────────────────────────────────────────────
  function closeModal() {
    document.getElementById('lunchModal')?.remove();
  }

  async function open(iso) {
    if (!canConfirm(iso)) return;
    closeModal();
    const record = getRecord(iso);
    const sug = suggestions[iso] || { time: '', locality: '' };
    const isToday = iso === todayISO();
    const title = record ? `Almoço de ${dm(iso)}` : isToday ? 'Confirmar almoço' : `Registar almoço de ${dm(iso)}`;
    const when = record
      ? `Confirmado às <strong>${esc(timeOf(record.confirmed_at))}</strong>${record.confirmed_by_name ? ` por ${esc(record.confirmed_by_name)}` : ''}. Pode corrigir a localidade; a hora fica.`
      : isToday
        ? `Fica registada a hora de agora (<strong>${esc(timeOf(new Date()))}</strong>).${sug.time ? ` Sugerido: ${esc(sug.time)}.` : ''}`
        : `Dia ${esc(dm(iso))} já passou: fica registada a hora de agora, marcada como registo tardio.`;

    const modal = document.createElement('div');
    modal.id = 'lunchModal';
    modal.className = 'lunch-modal';
    modal.innerHTML = `
      <div class="lunch-modal__box" role="dialog" aria-modal="true" aria-labelledby="lunchModalTitle">
        <div class="lunch-modal__head">
          <span id="lunchModalTitle">🍽️ ${esc(title)}</span>
          <button type="button" class="lunch-modal__x" aria-label="Fechar">×</button>
        </div>
        <p class="lunch-modal__when">${when}</p>
        <label class="lunch-modal__label" for="lunchLocality">Onde almoçaram?</label>
        <div class="lunch-ac">
          <input id="lunchLocality" type="text" autocomplete="off" placeholder="Escreva a localidade" value="${esc(record?.locality || sug.locality || '')}">
          <ul id="lunchLocalityList" class="lunch-ac__list" role="listbox" hidden></ul>
        </div>
        <div class="lunch-modal__actions">
          ${record ? '<button type="button" class="lunch-btn lunch-btn--ghost" data-act="undo">Anular confirmação</button>' : ''}
          <button type="button" class="lunch-btn lunch-btn--ghost" data-act="cancel">Cancelar</button>
          <button type="button" class="lunch-btn lunch-btn--primary" data-act="save">${record ? 'Guardar' : 'Confirmar'}</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    const input = modal.querySelector('#lunchLocality');
    const list = modal.querySelector('#lunchLocalityList');
    attachAutocomplete(input, list);
    loadKnownLocalities();
    setTimeout(() => { input.focus(); input.select(); }, 50);

    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('.lunch-modal__x') || e.target.closest('[data-act="cancel"]')) closeModal();
    });
    modal.querySelector('[data-act="save"]').addEventListener('click', () => save(iso, input.value, modal));
    modal.querySelector('[data-act="undo"]')?.addEventListener('click', () => undo(iso, modal));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && list.hidden) { e.preventDefault(); save(iso, input.value, modal); }
      if (e.key === 'Escape' && list.hidden) closeModal();
    });
  }

  async function save(iso, locality, modal) {
    const value = String(locality || '').trim();
    if (!value) { toast('Indique a localidade onde almoçaram', 'error'); return; }
    const btn = modal.querySelector('[data-act="save"]');
    btn.disabled = true;
    const sug = suggestions[iso] || {};
    try {
      const data = await api('', {
        method: 'POST',
        body: JSON.stringify({
          date: iso,
          locality: value,
          suggested_time: sug.time || null,
          suggested_locality: sug.locality || null,
          after_appointment_id: placements[iso]?.afterId || sug.afterId || null,
          next_appointment_id: placements[iso]?.nextId || null,
          _portalId: portalId(),
        }),
      });
      storeRecord(data.data);
      knownLocalities = null;
      closeModal();
      toast(`Almoço registado às ${timeOf(data.data.confirmed_at)} em ${data.data.locality}`, 'success');
      rerender();
    } catch (e) {
      btn.disabled = false;
      toast(e.message || 'Não foi possível gravar o almoço', 'error');
    }
  }

  async function undo(iso, modal) {
    if (!confirm('Anular a confirmação do almoço deste dia?')) return;
    const btn = modal.querySelector('[data-act="undo"]');
    if (btn) btn.disabled = true;
    try {
      await api(`?date=${iso}&portal_id=${portalId()}`, { method: 'DELETE' });
      dropRecord(iso);
      closeModal();
      toast('Confirmação do almoço anulada', 'success');
      rerender();
    } catch (e) {
      if (btn) btn.disabled = false;
      toast(e.message || 'Não foi possível anular', 'error');
    }
  }

  // ── Relatório "🍽️ Almoços" ──────────────────────────────────────────────
  const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
  let reportRows = [];

  // Primeiro dia com confirmação de almoços (igual a LUNCH_START no servidor)
  const LUNCH_START = '2026-11-30';

  // "+12 min", "+3h24", "−1h" (igual a formatLunchDiff no servidor)
  function fmtDiff(min) {
    if (min == null || !Number.isFinite(min)) return '—';
    const sign = min > 0 ? '+' : min < 0 ? '−' : '';
    const abs = Math.abs(Math.round(min));
    if (abs < 60) return `${sign}${abs} min`;
    const m = abs % 60;
    return `${sign}${Math.floor(abs / 60)}h${m ? String(m).padStart(2, '0') : ''}`;
  }

  // O mesmo critério do relatório por email (lib/lunch-breaks.js)
  function localityCheck(locality, before, after) {
    if (!before && !after) return null;
    const same = (a, b) => !!norm(a) && norm(a).replace(/\s+/g, ' ') === norm(b).replace(/\s+/g, ' ');
    return same(locality, before) || same(locality, after) ? 'ok' : 'diferente';
  }

  function minutesOf(hhmm) {
    if (!hhmm) return null;
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  }

  // Armazéns que o relatório pode mostrar: os do coordenador (só SM, onde há
  // almoços); para os outros utilizadores, o portal aberto.
  function reportPortals() {
    const list = (window.coordPortals || [])
      .filter((p) => !p._readonly && (p.portalType || p.portal_type || 'sm') === 'sm');
    if (list.length) return list.map((p) => ({ id: p.id, name: p.name || `Portal ${p.id}` }));
    const pid = portalId();
    return pid ? [{ id: pid, name: window.portalConfig?.name || '' }] : [];
  }

  function selectedPortals() {
    const all = reportPortals();
    const boxes = [...document.querySelectorAll('#lrPortals input[type="checkbox"][data-pid]')];
    if (!boxes.length) return all;
    const on = new Set(boxes.filter((b) => b.checked).map((b) => String(b.dataset.pid)));
    return all.filter((p) => on.has(String(p.id)));
  }

  function openReport() {
    document.getElementById('lunchReport')?.remove();
    const today = todayISO();
    const from = mondayOf(addDaysISO(today, -21));
    const portals = reportPortals();
    const multi = portals.length > 1;
    // Por omissão: todos os armazéns. Guarda-se a última escolha nesta sessão.
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem('eg_lunch_portals') || 'null'); } catch (_e) { saved = null; }
    const isOn = (p) => !Array.isArray(saved) || !saved.length || saved.map(String).includes(String(p.id));
    const el = document.createElement('div');
    el.id = 'lunchReport';
    el.className = 'lunch-modal';
    el.innerHTML = `
      <div class="lunch-modal__box lunch-report" role="dialog" aria-modal="true" aria-labelledby="lunchReportTitle">
        <div class="lunch-modal__head">
          <span id="lunchReportTitle">🍽️ Almoços${!multi && portals[0]?.name ? ' — ' + esc(portals[0].name) : ''}</span>
          <button type="button" class="lunch-modal__x" aria-label="Fechar">×</button>
        </div>
        ${multi ? `<div class="lunch-report__portals" id="lrPortals">
          <label class="lr-portal lr-portal--all"><input type="checkbox" id="lrAll"> Todos</label>
          ${portals.map((p) => `<label class="lr-portal"><input type="checkbox" data-pid="${esc(p.id)}" ${isOn(p) ? 'checked' : ''}> ${esc(p.name)}</label>`).join('')}
        </div>` : ''}
        <div class="lunch-report__filters">
          <label>De <input type="date" id="lrFrom" value="${from}"></label>
          <label>a <input type="date" id="lrTo" value="${today}"></label>
          <button type="button" class="lunch-btn lunch-btn--primary" id="lrGo">Ver</button>
          <button type="button" class="lunch-btn lunch-btn--ghost" id="lrCsv">⬇️ Excel (CSV)</button>
        </div>
        <div id="lrSummary" class="lunch-report__summary"></div>
        <div id="lrBody" class="lunch-report__body"><p class="lunch-report__empty">A carregar…</p></div>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener('click', (e) => {
      if (e.target === el || e.target.closest('.lunch-modal__x')) el.remove();
    });
    el.querySelector('#lrGo').addEventListener('click', loadReport);
    el.querySelector('#lrCsv').addEventListener('click', exportCsv);
    if (multi) {
      const all = el.querySelector('#lrAll');
      const boxes = [...el.querySelectorAll('#lrPortals input[data-pid]')];
      const syncAll = () => { all.checked = boxes.every((b) => b.checked); };
      syncAll();
      all.addEventListener('change', () => { boxes.forEach((b) => { b.checked = all.checked; }); loadReport(); });
      boxes.forEach((b) => b.addEventListener('change', () => { syncAll(); loadReport(); }));
    }
    loadReport();
  }

  let reportToken = 0;
  async function loadReport() {
    const from = document.getElementById('lrFrom').value;
    const to = document.getElementById('lrTo').value;
    const body = document.getElementById('lrBody');
    const summary = document.getElementById('lrSummary');
    if (!from || !to || from > to) { body.innerHTML = '<p class="lunch-report__empty">Período inválido.</p>'; return; }
    const portals = selectedPortals();
    const multi = reportPortals().length > 1;
    if (multi) {
      try { sessionStorage.setItem('eg_lunch_portals', JSON.stringify(portals.map((p) => p.id))); } catch (_e) { /* sem storage */ }
    }
    if (!portals.length) {
      reportRows = [];
      summary.innerHTML = '';
      body.innerHTML = '<p class="lunch-report__empty">Escolha pelo menos um armazém.</p>';
      return;
    }
    const token = ++reportToken;
    body.innerHTML = '<p class="lunch-report__empty">A carregar…</p>';
    try {
      const results = await Promise.all(portals.map((p) =>
        api(`?portal_id=${p.id}&date_from=${from}&date_to=${to}&with_days=1`).then((data) => ({ p, data }))));
      if (token !== reportToken) return; // entretanto houve outro pedido
      const rows = [];
      results.forEach(({ p, data }) => {
        const lunches = new Map((data.data || []).map((r) => [r.date, r]));
        const days = new Map((data.serviceDays || []).map((d) => [d.date, d.services]));
        // Só desde o dia em que os almoços começaram a ser confirmados
        const dates = [...new Set([...lunches.keys(), ...days.keys()])]
          .filter((d) => d <= todayISO() && (d >= LUNCH_START || lunches.has(d)));
        dates.forEach((date) => {
          const r = lunches.get(date);
          const confirmedTime = r ? timeOf(r.confirmed_at) : '';
          const late = r && dateOf(r.confirmed_at) !== date;
          const diff = r && r.suggested_time && !late ? minutesOf(confirmedTime) - minutesOf(r.suggested_time) : null;
          rows.push({
            date,
            portal: p.name,
            weekday: WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()],
            services: days.get(date) || 0,
            suggested: r?.suggested_time || '',
            suggestedLocality: r?.suggested_locality || '',
            confirmed: confirmedTime,
            late,
            diff,
            locality: r?.locality || '',
            before: r?.before_locality || '',
            after: r?.after_locality || '',
            check: r ? localityCheck(r.locality, r.before_locality, r.after_locality) : null,
            by: r?.confirmed_by_name || '',
            ok: !!r,
          });
        });
      });
      // Ordem cronológica: dia e, dentro do dia, hora do almoço
      // (os não confirmados ficam no fim desse dia)
      const hourKey = (r) => (r.ok && !r.late ? r.confirmed : '') || r.suggested || '99:99';
      rows.sort((a, b) => a.date.localeCompare(b.date)
        || hourKey(a).localeCompare(hourKey(b))
        || String(a.portal).localeCompare(String(b.portal), 'pt'));
      reportRows = rows;

      const confirmed = reportRows.filter((r) => r.ok);
      const onTime = confirmed.filter((r) => !r.late);
      const avg = onTime.length ? Math.round(onTime.reduce((s, r) => s + minutesOf(r.confirmed), 0) / onTime.length) : null;
      const counts = {};
      confirmed.forEach((r) => { counts[r.locality] = (counts[r.locality] || 0) + 1; });
      const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 3);
      const checked = confirmed.filter((r) => r.check);
      const matches = checked.filter((r) => r.check === 'ok').length;
      summary.innerHTML = `
        ${multi ? `<div class="lr-chip"><strong>${portals.length}</strong> ${portals.length === 1 ? 'armazém' : 'armazéns'}</div>` : ''}
        <div class="lr-chip"><strong>${confirmed.length}</strong> de ${reportRows.length} ${multi ? 'almoços' : 'dias'} confirmados</div>
        <div class="lr-chip">Local bate com a rota <strong>${checked.length ? `${matches} de ${checked.length}` : '—'}</strong></div>
        <div class="lr-chip">Hora média <strong>${avg == null ? '—' : fmtHM(avg)}</strong></div>
        <div class="lr-chip">Mais frequente <strong>${top.length ? top.map(([l, n]) => `${esc(l)} (${n})`).join(', ') : '—'}</strong></div>`;

      if (!reportRows.length) { body.innerHTML = '<p class="lunch-report__empty">Sem dias com serviços neste período.</p>'; return; }
      let lastDate = null;
      body.innerHTML = `<table class="lunch-report__table">
        <thead><tr><th>Dia</th>${multi ? '<th>Armazém</th>' : ''}<th>Serv.</th><th>Sugerido</th><th>Confirmado</th><th>Dif.</th><th>Antes</th><th>Almoço</th><th>Depois</th><th>Por</th></tr></thead>
        <tbody>${reportRows.map((r) => {
          const newDay = r.date !== lastDate;
          lastDate = r.date;
          return `<tr class="${r.ok ? '' : 'is-missing'}${multi && newDay ? ' lr-newday' : ''}">
          <td>${!multi || newDay ? `${r.weekday} ${dm(r.date)}` : ''}</td>
          ${multi ? `<td class="lr-portal-cell">${esc(r.portal)}</td>` : ''}
          <td>${r.services || '—'}</td>
          <td>${esc(r.suggested || '—')}</td>
          <td>${r.ok ? esc(r.confirmed) + (r.late ? ' <em>(tardio)</em>' : '') : '<span class="lr-miss">não confirmado</span>'}</td>
          <td>${fmtDiff(r.diff)}</td>
          <td class="lr-ctx">${r.ok ? esc(r.before || '—') : '—'}</td>
          <td>${r.ok ? `<span class="lr-loc lr-loc--${r.check || 'na'}" title="${r.check === 'ok' ? 'Bate com a localidade de um dos serviços à volta do almoço' : r.check === 'diferente' ? 'Não é a localidade do serviço antes nem do serviço depois' : 'Sem serviços à volta para comparar'}">${r.check === 'ok' ? '✓' : r.check === 'diferente' ? '⚠️' : ''} ${esc(r.locality)}</span>` : '—'}</td>
          <td class="lr-ctx">${r.ok ? esc(r.after || '—') : '—'}</td>
          <td>${esc(r.by || '—')}</td>
        </tr>`;
        }).join('')}</tbody></table>`;
    } catch (e) {
      if (token !== reportToken) return;
      body.innerHTML = `<p class="lunch-report__empty">${esc(e.message || 'Erro ao carregar')}</p>`;
    }
  }

  function exportCsv() {
    if (!reportRows.length) { toast('Sem dados para exportar', 'error'); return; }
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [
      ['Data', 'Dia', 'Armazém', 'Serviços', 'Hora sugerida', 'Localidade sugerida', 'Hora confirmada', 'Registo tardio', 'Diferença (min)', 'Localidade antes', 'Localidade do almoço', 'Localidade depois', 'Bate com a rota', 'Confirmado por'].map(q).join(';'),
      ...reportRows.map((r) => [r.date, r.weekday, r.portal, r.services, r.suggested, r.suggestedLocality, r.confirmed, r.late ? 'sim' : '', r.diff ?? '',
        r.before, r.locality, r.after, r.check === 'ok' ? 'sim' : r.check === 'diferente' ? 'não' : '', r.by].map(q).join(';')),
    ];
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `almocos-${document.getElementById('lrFrom').value}-a-${document.getElementById('lrTo').value}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  // Botão do menu: coordenadores e admin
  document.addEventListener('DOMContentLoaded', () => {
    const role = user()?.role || (() => { try { return JSON.parse(localStorage.getItem('user_data') || 'null')?.role; } catch (_e) { return null; } })();
    const btn = document.getElementById('btnAlmocosDesk');
    if (btn && (role === 'admin' || role === 'coordenador')) btn.style.display = '';
  });

  // Teclado: Enter/Espaço num card de almoço abre a confirmação
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest?.('.lunch-card[role="button"]');
    if (!card) return;
    e.preventDefault();
    open(card.dataset.lunchDate);
  });

  window.lunchBreak = {
    mergeCards,
    open,
    openReport,
    getRecord,
    suggest,
    matchLocalities,
    _cache: cache,
  };
})();

// Painel admin → ⚠️ Reclamações: quantas por loja/equipa, porquê e quanto
// tempo levaram a resolver. As reclamações continuam a contar como serviço e
// para o objetivo; aqui só se vêem à parte.
(function () {
  const API = '/.netlify/functions/claims-report';
  const REASONS = {
    infiltracao: 'Infiltração', ruido: 'Ruído', vidro_defeito: 'Vidro com defeito',
    friso: 'Friso / acabamento', sensor: 'Sensor / calibragem', outro: 'Outro'
  };
  let loaded = false;
  let rows = [];

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }
  function fmtDate(value) {
    if (!value) return '';
    const d = new Date(String(value).length === 10 ? value + 'T12:00:00' : value);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('pt-PT', { timeZone: 'Europe/Lisbon', day: '2-digit', month: '2-digit', year: 'numeric' });
  }
  function reasonOf(r) { return REASONS[r.claim_reason] || (r.claim_reason ? r.claim_reason : 'Sem motivo'); }
  function opened(r) { return r.claim_at || r.created_at; }
  function isResolved(r) { return r.executed === true; }
  // Dias entre abrir e resolver (ou até hoje, se ainda está aberta)
  function daysOpen(r) {
    const start = new Date(opened(r));
    const end = isResolved(r) && r.claim_resolved_at ? new Date(r.claim_resolved_at) : new Date();
    if (Number.isNaN(start.getTime())) return null;
    return Math.max(0, Math.round((end - start) / 86400000));
  }

  async function load() {
    const body = document.getElementById('rcTableBody');
    const sum = document.getElementById('rcSummaryBody');
    if (!body || !sum) return;
    body.innerHTML = '<tr><td colspan="7" class="loading">A carregar...</td></tr>';
    sum.innerHTML = '<tr><td colspan="6" class="loading">A carregar...</td></tr>';
    const days = document.getElementById('rcDays')?.value || '90';
    let data;
    try {
      const res = await authClient.authenticatedFetch(API + '?days=' + encodeURIComponent(days));
      data = await res.json();
    } catch (e) {
      data = { success: false, error: 'Erro de ligação' };
    }
    if (!data.success) {
      body.innerHTML = `<tr><td colspan="7" class="loading">${esc(data.error || 'Erro ao carregar')}</td></tr>`;
      sum.innerHTML = '';
      return;
    }
    loaded = true;
    rows = data.claims || [];
    render();
  }

  function render() {
    if (!loaded) return;
    const body = document.getElementById('rcTableBody');
    const sum = document.getElementById('rcSummaryBody');
    const kpis = document.getElementById('rcKpis');
    const filter = document.getElementById('rcFilter')?.value || 'all';
    const q = (document.getElementById('rcSearch')?.value || '').trim().toLowerCase();

    // Resumo por loja/equipa (sempre sobre o período inteiro)
    const byPortal = new Map();
    rows.forEach(r => {
      const k = r.portal_name || '—';
      if (!byPortal.has(k)) byPortal.set(k, { total: 0, abertas: 0, resolvidas: 0, diasRes: [], motivos: {} });
      const g = byPortal.get(k);
      g.total++;
      if (isResolved(r)) {
        g.resolvidas++;
        if (r.claim_resolved_at) { const d = daysOpen(r); if (d != null) g.diasRes.push(d); }
      } else g.abertas++;
      const m = reasonOf(r);
      g.motivos[m] = (g.motivos[m] || 0) + 1;
    });
    const avg = arr => arr.length ? (arr.reduce((s, x) => s + x, 0) / arr.length) : null;
    const allRes = rows.filter(r => isResolved(r) && r.claim_resolved_at).map(daysOpen).filter(d => d != null);
    const abertas = rows.filter(r => !isResolved(r)).length;
    if (kpis) {
      const a = avg(allRes);
      kpis.innerHTML = `
        <div class="rc-kpi"><b>${rows.length}</b><span>reclamações</span></div>
        <div class="rc-kpi rc-open"><b>${abertas}</b><span>em aberto</span></div>
        <div class="rc-kpi rc-ok"><b>${rows.length - abertas}</b><span>resolvidas</span></div>
        <div class="rc-kpi"><b>${a == null ? '—' : a.toFixed(1) + ' d'}</b><span>tempo médio a resolver</span></div>`;
    }
    const portals = [...byPortal.entries()].sort((x, y) => y[1].total - x[1].total);
    sum.innerHTML = portals.length ? portals.map(([name, g]) => {
      const a = avg(g.diasRes);
      const mot = Object.entries(g.motivos).sort((x, y) => y[1] - x[1]).map(([m, n]) => `${esc(m)} (${n})`).join(', ');
      return `<tr>
        <td><b>${esc(name)}</b></td>
        <td style="text-align:center">${g.total}</td>
        <td style="text-align:center">${g.abertas ? `<span class="rc-badge open">${g.abertas}</span>` : '0'}</td>
        <td style="text-align:center">${g.resolvidas}</td>
        <td style="text-align:center">${a == null ? '—' : a.toFixed(1) + ' d'}</td>
        <td class="rc-small">${mot}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="6" class="loading">Sem reclamações neste período.</td></tr>';

    // Lista detalhada
    const list = rows.filter(r => {
      if (filter === 'open' && isResolved(r)) return false;
      if (filter === 'done' && !isResolved(r)) return false;
      if (!q) return true;
      return [r.plate, r.car, r.portal_name, r.client_name, r.n_obra, r.claim_ref, reasonOf(r)]
        .some(v => String(v || '').toLowerCase().includes(q));
    });
    body.innerHTML = list.length ? list.map(r => {
      const d = daysOpen(r);
      const estado = isResolved(r)
        ? '<span class="rc-badge ok">✓ Resolvida</span>'
        : (r.executed === false && r.not_done_reason
          ? `<span class="rc-badge open">✗ Não resolvida</span><div class="rc-small">${esc(r.not_done_reason)}</div>`
          : '<span class="rc-badge open">Em aberto</span>');
      return `<tr>
        <td><b>${esc(r.plate || '—')}</b><div class="rc-small">${esc(r.car || '')}</div></td>
        <td>${esc(r.portal_name || '—')}</td>
        <td>${esc(reasonOf(r))}<div class="rc-small">${[r.service, r.claim_ref ? 'Recl. FS ' + r.claim_ref : '', r.n_obra ? 'FS ' + r.n_obra : ''].filter(Boolean).map(esc).join(' · ')}</div></td>
        <td>${fmtDate(opened(r))}${r.claim_at ? '' : '<div class="rc-small">data da FS</div>'}</td>
        <td>${r.date ? fmtDate(String(r.date).slice(0, 10)) : '—'}</td>
        <td>${estado}${isResolved(r) && r.claim_resolved_at ? `<div class="rc-small">${fmtDate(r.claim_resolved_at)}</div>` : ''}</td>
        <td style="text-align:center">${d == null ? '—' : d + ' d'}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="7" class="loading">Nenhuma reclamação corresponde ao filtro.</td></tr>';
  }

  document.querySelectorAll('.nav-tab[data-tab="reclamacoes"]').forEach(tab => {
    tab.addEventListener('click', () => { if (!loaded) load(); });
  });

  window.reclamacoesAdmin = { load, render };
})();

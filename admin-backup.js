// Painel admin → 💾 Backup: descarrega a base de dados da agenda num ficheiro
// .sql, que se restaura numa base PostgreSQL vazia (psql -f ficheiro.sql).
// Lê tabela a tabela, aos bocados (netlify/functions/db-backup.js).
(function () {
  const API = '/.netlify/functions/db-backup';
  // Tabelas com linhas grandes (PDFs, imagens em base64): de fora por omissão
  const HEAVY_ROW_BYTES = 40 * 1024;
  let tables = [];
  let generatedAt = null;
  let running = false;

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fmtBytes(n) {
    if (!n) return '0 KB';
    if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB';
    return (n / 1024 / 1024).toFixed(1).replace('.', ',') + ' MB';
  }
  const isHeavy = (t) => t.approx_rows > 0 && t.bytes / t.approx_rows > HEAVY_ROW_BYTES;
  const el = (id) => document.getElementById(id);

  async function get(query) {
    const res = await authClient.authenticatedFetch(API + query);
    let json;
    try { json = await res.json(); } catch (_e) { json = { success: false, error: `Erro do servidor (${res.status})` }; }
    if (!json.success) throw new Error(json.error || 'Erro');
    return json;
  }

  async function load() {
    const box = el('bkTables');
    box.innerHTML = '<div class="loading">A ler as tabelas...</div>';
    try {
      const data = await get('?action=tables');
      tables = data.tables || [];
      generatedAt = data.generated_at;
      render();
    } catch (e) {
      box.innerHTML = `<div class="loading">${esc(e.message)}</div>`;
    }
  }

  function render() {
    const total = tables.reduce((s, t) => s + t.bytes, 0);
    el('bkTables').innerHTML = `
      <div class="bk-head">
        <label><input type="checkbox" id="bkAll" onchange="backupAdmin.toggleAll(this.checked)"> Todas</label>
        <span>${tables.length} tabelas · ${fmtBytes(total)} na base de dados</span>
      </div>
      <div class="bk-grid">
        ${tables.map((t, i) => `
          <label class="bk-row${isHeavy(t) ? ' heavy' : ''}">
            <input type="checkbox" class="bk-check" data-i="${i}" ${isHeavy(t) ? '' : 'checked'} onchange="backupAdmin.summary()">
            <span class="bk-name">${esc(t.name)}</span>
            <span class="bk-meta">${t.approx_rows.toLocaleString('pt-PT')} linhas · ${fmtBytes(t.bytes)}${isHeavy(t) ? ' · <b>anexos/imagens</b>' : ''}</span>
          </label>`).join('')}
      </div>`;
    summary();
  }

  function toggleAll(on) {
    document.querySelectorAll('.bk-check').forEach((c) => { c.checked = on; });
    summary();
  }

  function selected() {
    return [...document.querySelectorAll('.bk-check:checked')].map((c) => tables[Number(c.dataset.i)]);
  }

  function summary() {
    const sel = selected();
    const all = el('bkAll');
    if (all) all.checked = sel.length === tables.length;
    el('bkSummary').textContent = sel.length
      ? `${sel.length} de ${tables.length} tabelas selecionadas (≈ ${fmtBytes(sel.reduce((s, t) => s + t.bytes, 0))})`
      : 'Nenhuma tabela selecionada';
    el('bkRun').disabled = running || !sel.length;
  }

  const lit = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

  async function run() {
    const sel = selected();
    if (!sel.length || running) return;
    const anon = el('bkAnon').checked;
    running = true;
    el('bkRun').disabled = true;
    el('bkRun').textContent = 'A fazer o backup…';
    const bar = el('bkBar');
    const status = el('bkStatus');
    el('bkProgress').style.display = 'block';

    const stamp = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const name = `egagenda-backup-${stamp.getFullYear()}-${p(stamp.getMonth() + 1)}-${p(stamp.getDate())}-${p(stamp.getHours())}${p(stamp.getMinutes())}${anon ? '-testes' : ''}.sql`;
    const parts = [
      `-- Backup da EG Agenda · ${stamp.toLocaleString('pt-PT')}${anon ? ' · VERSÃO PARA TESTES (dados pessoais e segredos trocados)' : ''}\n`,
      `-- Tabelas: ${sel.map((t) => t.name).join(', ')}\n`,
      '-- Restaurar numa base PostgreSQL VAZIA:  psql "<ligação>" -f ' + name + '\n',
      '-- (Numa base com dados dá erro de chave duplicada e não altera nada.)\n\n',
      "SET client_encoding = 'UTF8';\nSET standard_conforming_strings = on;\nBEGIN;\n\n",
    ];
    const seqs = sel.flatMap((t) => t.sequences.map((s) => ({ ...s, table: t.name })));
    [...new Set(seqs.map((s) => s.seq))].forEach((s) => parts.push(`CREATE SEQUENCE IF NOT EXISTS ${s};\n`));
    parts.push('\n');
    sel.forEach((t) => parts.push(`${t.ddl}\n\n`));

    const totalBytes = sel.reduce((s, t) => s + Math.max(t.bytes, 1), 0);
    let doneBytes = 0;
    let rowsTotal = 0;
    try {
      for (const t of sel) {
        const colList = t.columns.map((c) => '"' + c.replace(/"/g, '""') + '"').join(', ');
        let offset = 0;
        let count = 0;
        for (;;) {
          status.textContent = `${t.name}: ${count.toLocaleString('pt-PT')} linhas…`;
          const page = await get(`?table=${encodeURIComponent(t.name)}&offset=${offset}${anon ? '&anon=1' : ''}`);
          for (let i = 0; i < page.rows.length; i += 100) {
            const chunk = page.rows.slice(i, i + 100);
            parts.push(`INSERT INTO "${t.name.replace(/"/g, '""')}" (${colList}) VALUES\n${chunk.map((r) => '(' + r.map(lit).join(', ') + ')').join(',\n')};\n`);
          }
          count += page.rows.length;
          offset = page.next_offset;
          const frac = t.approx_rows > 0 ? Math.min(count / t.approx_rows, 1) : 1;
          bar.style.width = Math.min(100, ((doneBytes + frac * Math.max(t.bytes, 1)) / totalBytes) * 100).toFixed(1) + '%';
          if (page.done || !page.rows.length) break;
        }
        rowsTotal += count;
        doneBytes += Math.max(t.bytes, 1);
        parts.push('\n');
      }
      seqs.forEach((s) => parts.push(`SELECT setval('${s.seq}', COALESCE((SELECT MAX("${s.col}") FROM "${s.table}"), 0) + 1, false);\n`));
      parts.push('\nCOMMIT;\n');

      const blob = new Blob(parts, { type: 'application/sql' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
      bar.style.width = '100%';
      status.textContent = `✅ ${name} · ${sel.length} tabelas · ${rowsTotal.toLocaleString('pt-PT')} linhas · ${fmtBytes(blob.size)}`;
      showToast('Backup descarregado', 'success');
    } catch (e) {
      status.textContent = '❌ ' + (e.message || 'Erro') + ' — tente outra vez.';
      showToast('O backup falhou: ' + (e.message || 'erro'), 'error');
    } finally {
      running = false;
      el('bkRun').textContent = '💾 Fazer backup e descarregar';
      summary();
    }
  }

  document.querySelectorAll('.nav-tab[data-tab="backup"]').forEach((tab) => {
    tab.addEventListener('click', () => { if (!tables.length) load(); });
  });

  window.backupAdmin = { load, run, toggleAll, summary };
})();

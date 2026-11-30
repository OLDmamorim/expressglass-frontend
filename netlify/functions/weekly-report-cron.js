// netlify/functions/weekly-report-cron.js
// Sexta às 17h (Lisboa): envia a cada portal com emails de relatório definidos o
// relatório da semana, de sábado a sexta (atividade + almoços). Agendado no
// netlify.toml às 16h e 17h UTC; só avança quando em Lisboa são 17h.
const { Pool } = require('pg');
const { reportWeekRange, lisbonHour, ensureSchema } = require('../lib/lunch-breaks');
const { sendWeeklyReport, alreadySent } = require('../lib/weekly-report');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

exports.handler = async () => {
  const now = new Date();
  if (lisbonHour(now) !== 17) {
    return { statusCode: 200, body: JSON.stringify({ skipped: 'fora das 17h em Lisboa' }) };
  }
  const range = reportWeekRange(now);
  const summary = [];
  try {
    await ensureSchema(pool);
    const { rows: portals } = await pool.query(`
      SELECT id, name FROM portals
       WHERE report_emails IS NOT NULL AND cardinality(report_emails) > 0
       ORDER BY id`);

    for (const p of portals) {
      try {
        if (await alreadySent(pool, p.id, range.from)) {
          summary.push(`${p.name}: já enviado`);
          continue;
        }
        const r = await sendWeeklyReport(pool, { portalId: p.id, from: range.from, to: range.to });
        summary.push(`${p.name}: ${r.sent ? 'enviado' : `falhou (${r.error})`}`);
      } catch (error) {
        console.error(`[weekly-report-cron] portal ${p.id}`, error);
        summary.push(`${p.name}: erro`);
      }
    }
  } catch (error) {
    console.error('[weekly-report-cron]', error);
    return { statusCode: 500, body: 'erro' };
  }
  console.log(`[weekly-report-cron] ${range.from}..${range.to}: ${summary.join(' | ') || 'nenhum portal com emails'}`);
  return { statusCode: 200, body: JSON.stringify({ range, summary }) };
};

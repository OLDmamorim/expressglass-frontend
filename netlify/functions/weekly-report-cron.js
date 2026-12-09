// netlify/functions/weekly-report-cron.js
// Sexta às 17h (Lisboa): envia o relatório da semana, de sábado a sexta
// (atividade + almoços), só das equipas SM. Cada responsável recebe um único
// email com todas as suas equipas (os emails de relatório de cada portal).
// Agendado no netlify.toml às 16h e 17h UTC; só avança quando em Lisboa são 17h.
const { Pool } = require('pg');
const { reportWeekRange, lisbonHour, ensureSchema } = require('../lib/lunch-breaks');
const { sendWeeklyReportsByRecipient } = require('../lib/weekly-report');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

exports.handler = async () => {
  const now = new Date();
  if (lisbonHour(now) !== 17) {
    return { statusCode: 200, body: JSON.stringify({ skipped: 'fora das 17h em Lisboa' }) };
  }
  const range = reportWeekRange(now);
  let summary = [];
  try {
    await ensureSchema(pool);
    summary = await sendWeeklyReportsByRecipient(pool, { from: range.from, to: range.to });
  } catch (error) {
    console.error('[weekly-report-cron]', error);
    return { statusCode: 500, body: 'erro' };
  }
  console.log(`[weekly-report-cron] ${range.from}..${range.to}: ${summary.join(' | ') || 'nenhuma equipa SM com emails'}`);
  return { statusCode: 200, body: JSON.stringify({ range, summary }) };
};

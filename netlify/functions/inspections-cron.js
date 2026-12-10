// netlify/functions/inspections-cron.js
// Todos os dias de madrugada: mantém as vistorias periódicas na agenda dos SM
// sempre 12 semanas à frente (agendado no netlify.toml).
const { Pool } = require('pg');
const { ensureInspectionsSchema, generateAppointments, lisbonToday } = require('../lib/inspections');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

exports.handler = async () => {
  const today = lisbonToday();
  let created = 0;
  try {
    await ensureInspectionsSchema(pool);
    const { rows } = await pool.query('SELECT * FROM inspections WHERE active ORDER BY id');
    for (const insp of rows) {
      try {
        created += await generateAppointments(pool, insp, today);
      } catch (error) {
        console.error(`[inspections-cron] vistoria ${insp.id}`, error);
      }
    }
  } catch (error) {
    console.error('[inspections-cron]', error);
    return { statusCode: 500, body: 'erro' };
  }
  console.log(`[inspections-cron] ${today}: ${created} vistoria(s) postas na agenda`);
  return { statusCode: 200, body: JSON.stringify({ today, created }) };
};

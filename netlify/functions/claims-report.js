// Admin → ⚠️ Reclamações: reclamações por loja/equipa, com motivo e tempo até
// ficarem resolvidas. Uma reclamação é um serviço marcado à mão (claim = true)
// ou detetado (serviço RECL ou "RECLAMAÇÃO" no texto, com claim por marcar).
// Continuam a contar como serviço e para o objetivo; isto é só a vista à parte.
//   GET ?days=90  → reclamações abertas nos últimos N dias (máx. 730)
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const JWT_SECRET = process.env.JWT_SECRET;

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json',
};
const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });

function adminFrom(event) {
  const auth = event.headers.authorization || event.headers.Authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  try {
    const user = jwt.verify(auth.slice(7), JWT_SECRET);
    return user && user.role === 'admin' ? user : null;
  } catch (_e) {
    return null;
  }
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return reply(200, {});
  if (event.httpMethod !== 'GET') return reply(405, { success: false, error: 'Método não permitido' });
  if (!adminFrom(event)) return reply(403, { success: false, error: 'Só para administradores' });

  const days = Math.min(Math.max(parseInt((event.queryStringParameters || {}).days, 10) || 90, 1), 730);
  try {
    // As colunas podem ainda não existir se a agenda não tiver sido aberta
    // desde a atualização (a migração corre em appointments.js).
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS claim BOOLEAN`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS claim_reason TEXT`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS claim_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS claim_resolved_at TIMESTAMPTZ`);

    const { rows } = await pool.query(`
      SELECT a.id, a.portal_id, p.name AS portal_name, a.plate, a.car, a.service, a.date,
             a.client_name, a.n_obra, a.claim, a.claim_reason, a.claim_ref,
             a.claim_at, a.claim_resolved_at, a.executed, a.not_done_reason, a.created_at
        FROM appointments a
        LEFT JOIN portals p ON p.id = a.portal_id
       WHERE (a.claim = true
              OR (a.claim IS NULL AND (
                    a.service = 'RECL'
                 OR CONCAT_WS(' ', a.notes, a.client_name, a.extra) ~* 'reclama[cç][aã]o')))
         AND COALESCE(a.claim_at, a.created_at) >= NOW() - ($1 || ' days')::interval
       ORDER BY COALESCE(a.claim_at, a.created_at) DESC
       LIMIT 2000`, [String(days)]);
    return reply(200, { success: true, days, claims: rows });
  } catch (e) {
    console.error('claims-report:', e);
    return reply(500, { success: false, error: 'Erro ao ler as reclamações' });
  }
};

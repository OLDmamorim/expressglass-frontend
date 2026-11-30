// netlify/functions/lunches.js
// Almoços das equipas SM.
//   GET    ?date_from&date_to[&portal_id]   → almoços confirmados no período
//   GET    ?localities=1                    → localidades já usadas em almoços (sugestões)
//   POST   { date, locality, suggested_time, suggested_locality, after_appointment_id, _portalId }
//          → confirma (ou corrige a localidade de) o almoço desse dia
//   DELETE ?date[&portal_id]                → anula a confirmação
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const {
  ensureSchema,
  isIsoDate,
  resolvePortalAccess,
  parseLunchInput,
  LUNCH_CONTEXT_SQL,
} = require('../lib/lunch-breaks');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const JWT_SECRET = process.env.JWT_SECRET || 'expressglass-secret-key-change-in-production';

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Content-Type': 'application/json',
};

function reply(statusCode, body) {
  return { statusCode, headers, body: JSON.stringify(body) };
}

function userFromEvent(event) {
  const auth = event.headers.authorization || event.headers.Authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  try { return jwt.verify(auth.substring(7), JWT_SECRET); } catch (_e) { return null; }
}

const SELECT_COLUMNS = `
  id, portal_id, date::text AS date, suggested_time, suggested_locality, locality,
  after_appointment_id, next_appointment_id, confirmed_at, confirmed_by_name, updated_at`;

// O mesmo, com as localidades dos serviços antes e depois do almoço.
const SELECT_WITH_CONTEXT = `
  lb.id, lb.portal_id, lb.date::text AS date, lb.suggested_time, lb.suggested_locality, lb.locality,
  lb.after_appointment_id, lb.next_appointment_id, lb.confirmed_at, lb.confirmed_by_name, lb.updated_at,
  antes.locality AS before_locality, depois.locality AS after_locality`;

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };

  const user = userFromEvent(event);
  if (!user) return reply(401, { success: false, error: 'Não autenticado' });

  const params = event.queryStringParameters || {};
  let body = {};
  if (event.body) {
    try { body = JSON.parse(event.body); } catch (_e) { return reply(400, { success: false, error: 'Pedido inválido' }); }
  }

  try {
    await ensureSchema(pool);

    if (event.httpMethod === 'GET' && params.localities) {
      const { rows } = await pool.query(`
        SELECT locality, COUNT(*)::int AS uses
          FROM lunch_breaks
         GROUP BY locality
         ORDER BY uses DESC, locality ASC
         LIMIT 500`);
      return reply(200, { success: true, data: rows });
    }

    const write = event.httpMethod === 'POST' || event.httpMethod === 'DELETE';
    const access = resolvePortalAccess(user, params.portal_id || body._portalId, { write });
    if (access.error) return reply(access.status, { success: false, error: access.error });
    const portalId = access.portalId;

    if (event.httpMethod === 'GET') {
      const from = params.date_from;
      const to = params.date_to;
      if (!isIsoDate(from) || !isIsoDate(to)) return reply(400, { success: false, error: 'date_from e date_to obrigatórios' });
      const { rows } = await pool.query(
        `SELECT ${SELECT_WITH_CONTEXT}
           FROM lunch_breaks lb
           ${LUNCH_CONTEXT_SQL}
          WHERE lb.portal_id = $1 AND lb.date BETWEEN $2 AND $3
          ORDER BY lb.date ASC`,
        [portalId, from, to]
      );
      // Para o relatório: dias com serviços na rua, para mostrar os que
      // ficaram sem almoço confirmado.
      let serviceDays;
      if (params.with_days) {
        const days = await pool.query(
          `SELECT date::text AS date, COUNT(*)::int AS services
             FROM appointments
            WHERE portal_id = $1 AND date BETWEEN $2 AND $3 AND locality IS NOT NULL AND locality <> ''
            GROUP BY date ORDER BY date`,
          [portalId, from, to]
        );
        serviceDays = days.rows;
      }
      return reply(200, { success: true, data: rows, serviceDays });
    }

    if (event.httpMethod === 'POST') {
      const parsed = parseLunchInput(body);
      if (parsed.error) return reply(400, { success: false, error: parsed.error });
      const v = parsed.value;
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Lisbon' });
      if (v.date > today) return reply(400, { success: false, error: 'Só se confirma o almoço no próprio dia' });

      // A hora da primeira confirmação é a do almoço; corrigir a localidade
      // depois não a muda.
      const { rows } = await pool.query(
        `INSERT INTO lunch_breaks
           (portal_id, date, suggested_time, suggested_locality, locality,
            after_appointment_id, next_appointment_id, confirmed_by, confirmed_by_name)
         VALUES ($1, $2, $3, $4, $5, $6, $9, $7, $8)
         ON CONFLICT (portal_id, date) DO UPDATE
           SET locality = EXCLUDED.locality,
               after_appointment_id = COALESCE(EXCLUDED.after_appointment_id, lunch_breaks.after_appointment_id),
               next_appointment_id = COALESCE(EXCLUDED.next_appointment_id, lunch_breaks.next_appointment_id),
               updated_at = NOW()
         RETURNING ${SELECT_COLUMNS}`,
        [portalId, v.date, v.suggestedTime, v.suggestedLocality, v.locality,
          v.afterAppointmentId, user.userId || null, user.username || null, v.nextAppointmentId]
      );
      return reply(200, { success: true, data: rows[0] });
    }

    if (event.httpMethod === 'DELETE') {
      const date = params.date;
      if (!isIsoDate(date)) return reply(400, { success: false, error: 'Data inválida' });
      const { rowCount } = await pool.query(
        'DELETE FROM lunch_breaks WHERE portal_id = $1 AND date = $2',
        [portalId, date]
      );
      return reply(200, { success: true, deleted: rowCount });
    }

    return reply(405, { success: false, error: 'Método não permitido' });
  } catch (error) {
    console.error('[lunches]', error);
    return reply(500, { success: false, error: 'Erro ao gravar o almoço' });
  }
};

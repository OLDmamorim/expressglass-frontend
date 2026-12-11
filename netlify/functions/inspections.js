// netlify/functions/inspections.js
// Vistorias periódicas das equipas SM.
//   GET    ?portal_id                → vistorias do SM (e mete na agenda as datas em falta)
//   POST   { portal_id, company, address, locality, place_id, frequency, weekday,
//            period, start_date, contact_name, contact_phone, notes }
//          → cria a vistoria e os serviços "VIST" na agenda (12 semanas à frente)
//   PUT    ?id + os mesmos campos    → altera; se mudar o dia/periodicidade, refaz as datas futuras
//   DELETE ?id                       → desativa e tira da agenda as vistorias futuras por fazer
//   GET    ?pending=1&portal_id      → vistorias passadas por confirmar (a partir do dia útil seguinte)
//   POST   { action:'visit', appointment_id, repairs, report, mark_done }  → nº de reparações
//   POST   { action:'not_done', appointment_id, reason, new_date }         → não feita + reagenda
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const { resolvePortalAccess } = require('../lib/lunch-breaks');
const {
  ensureInspectionsSchema,
  parseInspectionInput,
  generateAppointments,
  removeFutureAppointments,
  refreshFutureAppointments,
  lisbonToday,
  dateStr,
  askConfirmation,
} = require('../lib/inspections');

function dm(iso) {
  const [, m, d] = String(iso || '').slice(0, 10).split('-');
  return d && m ? `${d}/${m}` : '';
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const JWT_SECRET = process.env.JWT_SECRET;

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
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

// Corre fn(db) numa transação: ou fica tudo gravado, ou nada.
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const LIST_SQL = `
  SELECT i.id, i.portal_id, i.company, i.address, i.locality, i.place_id, i.frequency, i.weekday,
         i.period, i.start_date::text AS start_date, i.contact_name, i.contact_phone, i.notes,
         i.created_by, i.created_at,
         (SELECT MIN(a.date)::text FROM appointments a
           WHERE a.inspection_id = i.id AND a.date >= $2 AND a.executed IS NOT TRUE) AS next_date,
         (SELECT MAX(a.date)::text FROM appointments a
           WHERE a.inspection_id = i.id AND a.executed IS TRUE) AS last_done,
         (SELECT COUNT(*)::int FROM appointments a
           WHERE a.inspection_id = i.id AND a.executed IS TRUE) AS done_count,
         (SELECT COALESCE(SUM(a.inspection_repairs), 0)::int FROM appointments a
           WHERE a.inspection_id = i.id AND a.executed IS TRUE) AS repairs_total
    FROM inspections i
   WHERE i.portal_id = $1 AND i.active
   ORDER BY i.company`;

// Histórico: vistorias realizadas e não realizadas do SM num período (as
// criadas pelo menu e as marcadas à mão como serviço VIST)
const HISTORY_SQL = `
  SELECT a.id, a.date::text AS date, a.period, a.inspection_id,
         COALESCE(i.company, a.client_name, a.car) AS company,
         a.executed, a.not_done_reason, a.inspection_repairs AS repairs, a.inspection_report AS report,
         COALESCE(a.inspection_cancelled, FALSE) AS cancelled,
         (i.id IS NOT NULL AND NOT i.active) AS ended
    FROM appointments a
    LEFT JOIN inspections i ON i.id = a.inspection_id
   WHERE a.portal_id = $1
     AND (a.inspection_id IS NOT NULL OR a.service = 'VIST')
     AND a.date BETWEEN $2 AND $3
     AND (a.executed IS TRUE OR (a.executed IS FALSE AND a.not_done_reason IS NOT NULL))
   ORDER BY a.date DESC, company`;

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };

  const user = userFromEvent(event);
  if (!user) return reply(401, { success: false, error: 'Não autenticado' });

  const params = event.queryStringParameters || {};
  let body = {};
  if (event.body) {
    try { body = JSON.parse(event.body); } catch (_e) { return reply(400, { success: false, error: 'Pedido inválido' }); }
  }
  const today = lisbonToday();

  try {
    await ensureInspectionsSchema(pool);

    // Realizado numa vistoria: nº de reparações feitas (e observações)
    if (event.httpMethod === 'POST' && body.action === 'visit') {
      const apptId = parseInt(body.appointment_id, 10);
      const repairs = parseInt(body.repairs, 10);
      if (!apptId) return reply(400, { success: false, error: 'Indique o serviço' });
      if (!(repairs >= 0 && repairs <= 9999)) return reply(400, { success: false, error: 'Indique o número de reparações (0 ou mais)' });
      const { rows: appt } = await pool.query('SELECT id, portal_id FROM appointments WHERE id = $1', [apptId]);
      if (!appt[0]) return reply(404, { success: false, error: 'Serviço não encontrado' });
      const access = resolvePortalAccess(user, appt[0].portal_id, { write: true });
      if (access.error) return reply(access.status, { success: false, error: access.error });
      const report = String(body.report || '').trim().slice(0, 2000) || null;
      // mark_done: vem da pergunta do dia seguinte, que também a dá como realizada
      await pool.query(
        `UPDATE appointments
            SET inspection_repairs = $1, inspection_report = $2,
                executed = CASE WHEN $4::boolean THEN TRUE ELSE executed END,
                not_done_reason = CASE WHEN $4::boolean THEN NULL ELSE not_done_reason END,
                updated_at = NOW()
          WHERE id = $3`,
        [repairs, report, apptId, !!body.mark_done]
      );
      return reply(200, { success: true, repairs, report });
    }

    // Vistoria não feita: motivo obrigatório e, ou nova data (reagendamento),
    // ou cancelada (cancel: true — p.ex. o cliente não tem disponibilidade;
    // só esta data sai, a periodicidade continua)
    if (event.httpMethod === 'POST' && body.action === 'not_done') {
      const apptId = parseInt(body.appointment_id, 10);
      const reason = String(body.reason || '').trim().slice(0, 300);
      const cancel = body.cancel === true;
      const newDate = String(body.new_date || '').slice(0, 10);
      if (!apptId) return reply(400, { success: false, error: 'Indique o serviço' });
      if (!reason) return reply(400, { success: false, error: 'Indique o motivo' });
      if (!cancel && (!/^\d{4}-\d{2}-\d{2}$/.test(newDate) || newDate < today)) {
        return reply(400, { success: false, error: 'Indique a nova data (hoje ou depois)' });
      }
      const { rows: found } = await pool.query('SELECT * FROM appointments WHERE id = $1', [apptId]);
      const a = found[0];
      if (!a) return reply(404, { success: false, error: 'Serviço não encontrado' });
      const access = resolvePortalAccess(user, a.portal_id, { write: true });
      if (access.error) return reply(access.status, { success: false, error: access.error });
      const result = await withTransaction(async (db) => {
        await db.query(
          `UPDATE appointments SET executed = FALSE, not_done_reason = $1, inspection_cancelled = $3, updated_at = NOW()
            WHERE id = $2`,
          [cancel ? `Cancelada: ${reason}`.slice(0, 300) : reason, apptId, cancel]
        );
        if (cancel) return null;
        const notes = [`Reagendada de ${dm(dateStr(a.date))} (${reason})`, a.notes].filter(Boolean).join(' — ');
        const { rows } = await db.query(
          `INSERT INTO appointments (
             date, period, plate, car, service, locality, status, notes, address, phone,
             client_name, portal_id, inspection_id, sortIndex, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, 'NE', $7, $8, $9, $10, $11, $12,
             COALESCE((SELECT MAX(sortIndex) FROM appointments WHERE portal_id = $11 AND date = $1), 0) + 1,
             NOW(), NOW()
           ) RETURNING id, date::text AS date`,
          [newDate, a.period, a.plate, a.car, a.service || 'VIST', a.locality, notes.slice(0, 2000), a.address,
            a.phone, a.client_name, a.portal_id, a.inspection_id]
        );
        return rows[0];
      });
      return reply(200, { success: true, cancelled: cancel, rescheduled: result });
    }

    // Vistorias passadas por confirmar: a partir do dia útil seguinte, ainda
    // sem Realizado nem Não realizado (últimos 60 dias)
    if (event.httpMethod === 'GET' && params.pending) {
      const access = resolvePortalAccess(user, params.portal_id);
      if (access.error) return reply(access.status, { success: false, error: access.error });
      const { rows } = await pool.query(
        `SELECT a.id, a.date::text AS date, a.period, a.inspection_id,
                COALESCE(i.company, a.client_name, a.car) AS company, a.client_name, a.car, a.address
           FROM appointments a
           LEFT JOIN inspections i ON i.id = a.inspection_id
          WHERE a.portal_id = $1
            AND (a.inspection_id IS NOT NULL OR a.service = 'VIST')
            AND a.date < $2 AND a.date >= ($2::date - 60)
            AND a.executed IS NOT TRUE
            AND NOT (a.executed IS FALSE AND a.not_done_reason IS NOT NULL)
          ORDER BY a.date`,
        [access.portalId, today]
      );
      return reply(200, { success: true, data: rows.filter((r) => askConfirmation(r.date, today)), today });
    }

    if (event.httpMethod === 'GET' && params.history) {
      const access = resolvePortalAccess(user, params.portal_id);
      if (access.error) return reply(access.status, { success: false, error: access.error });
      const from = /^\d{4}-\d{2}-\d{2}$/.test(params.from || '') ? params.from : '2000-01-01';
      const to = /^\d{4}-\d{2}-\d{2}$/.test(params.to || '') ? params.to : today;
      const { rows } = await pool.query(HISTORY_SQL, [access.portalId, from, to]);
      return reply(200, { success: true, data: rows, from, to });
    }

    if (event.httpMethod === 'GET') {
      const access = resolvePortalAccess(user, params.portal_id);
      if (access.error) return reply(access.status, { success: false, error: access.error });
      const { rows: active } = await pool.query(
        'SELECT * FROM inspections WHERE portal_id = $1 AND active', [access.portalId]
      );
      for (const insp of active) {
        try { await withTransaction((db) => generateAppointments(db, insp, today)); } catch (error) {
          console.error(`[inspections] gerar vistoria ${insp.id}`, error);
        }
      }
      const { rows } = await pool.query(LIST_SQL, [access.portalId, today]);
      return reply(200, { success: true, data: rows });
    }

    if (event.httpMethod === 'POST') {
      const access = resolvePortalAccess(user, body.portal_id, { write: true });
      if (access.error) return reply(access.status, { success: false, error: access.error });
      const { rows: portal } = await pool.query('SELECT portal_type FROM portals WHERE id = $1', [access.portalId]);
      if (!portal[0]) return reply(404, { success: false, error: 'Portal não encontrado' });
      if ((portal[0].portal_type || 'sm') !== 'sm') {
        return reply(400, { success: false, error: 'As vistorias são só para equipas SM' });
      }
      const parsed = parseInspectionInput(body);
      if (parsed.error) return reply(400, { success: false, error: parsed.error });
      const v = parsed.value;
      // Tudo ou nada: se a agenda falhar, a vistoria também não fica gravada
      const result = await withTransaction(async (db) => {
        const { rows } = await db.query(
          `INSERT INTO inspections (portal_id, company, address, locality, place_id, frequency, weekday,
                                    period, start_date, contact_name, contact_phone, notes, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
          [access.portalId, v.company, v.address, v.locality, v.place_id, v.frequency, v.weekday,
            v.period, v.start_date, v.contact_name, v.contact_phone, v.notes, user.username || user.name || null]
        );
        const created = await generateAppointments(db, rows[0], today);
        return { data: rows[0], created };
      });
      return reply(201, { success: true, ...result });
    }

    if (event.httpMethod === 'PUT' || event.httpMethod === 'DELETE') {
      const id = parseInt(params.id || body.id, 10);
      if (!id) return reply(400, { success: false, error: 'Indique a vistoria' });
      const { rows: found } = await pool.query('SELECT * FROM inspections WHERE id = $1 AND active', [id]);
      const current = found[0];
      if (!current) return reply(404, { success: false, error: 'Vistoria não encontrada' });
      const access = resolvePortalAccess(user, current.portal_id, { write: true });
      if (access.error) return reply(access.status, { success: false, error: access.error });

      if (event.httpMethod === 'DELETE') {
        await pool.query('UPDATE inspections SET active = FALSE, updated_at = NOW() WHERE id = $1', [id]);
        const removed = await removeFutureAppointments(pool, id, today);
        return reply(200, { success: true, removed });
      }

      const parsed = parseInspectionInput(body);
      if (parsed.error) return reply(400, { success: false, error: parsed.error });
      const v = parsed.value;
      const scheduleChanged = v.frequency !== current.frequency
        || Number(v.weekday) !== Number(current.weekday)
        || v.period !== current.period
        || v.start_date !== dateStr(current.start_date);
      const result = await withTransaction(async (db) => {
        const { rows } = await db.query(
          `UPDATE inspections
              SET company = $1, address = $2, locality = $3, place_id = $4, frequency = $5, weekday = $6,
                  period = $7, start_date = $8, contact_name = $9, contact_phone = $10, notes = $11,
                  generated_until = CASE WHEN $12::boolean THEN NULL ELSE generated_until END,
                  updated_at = NOW()
            WHERE id = $13 RETURNING *`,
          [v.company, v.address, v.locality, v.place_id, v.frequency, v.weekday, v.period, v.start_date,
            v.contact_name, v.contact_phone, v.notes, scheduleChanged, id]
        );
        let created = 0;
        if (scheduleChanged) {
          await removeFutureAppointments(db, id, today);
          created = await generateAppointments(db, rows[0], today);
        } else {
          await refreshFutureAppointments(db, rows[0], today);
        }
        return { data: rows[0], created };
      });
      return reply(200, { success: true, ...result, rescheduled: scheduleChanged });
    }

    return reply(405, { success: false, error: 'Método não suportado' });
  } catch (error) {
    console.error('[inspections]', error);
    return reply(500, { success: false, error: `Erro ao gravar a vistoria: ${String(error.message || error).slice(0, 200)}` });
  }
};

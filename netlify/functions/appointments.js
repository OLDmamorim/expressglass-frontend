// netlify/functions/appointments.js
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const {
  normalizeEurocode: normalizeEurocodeMatch,
  normalizeOrderRef: normalizeOrderRefMatch
} = require('../lib/glass-reception-match');
const { ensureSingleFirstOfDay } = require('./lib/first-of-day-invariant');
const { syncMycarFromAppointment } = require('../lib/mycar-sync');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const JWT_SECRET = process.env.JWT_SECRET;

// Km de um serviço: 0 é um valor (o serviço é no mesmo sítio que o anterior);
// vazio é que é "por calcular". Com `|| null` o 0 virava vazio e o dia
// ficava sempre por calcular.
function kmOuNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}

// Nunca gravar o JSON interno ({"eurocode":…,"photo_url":…,"history":…}) no
// campo do eurocode — chegou a ser reescrito a cada edição e aparecia em bruto
// nos cards. Desembrulha o blob e devolve só o eurocode real (ou null).
function cleanEurocode(v) {
  let s = (v == null) ? '' : String(v).trim();
  for (let i = 0; i < 5 && s; i++) {
    if (s[0] !== '{' && s[0] !== '"') break;
    let parsed, ok = true;
    try { parsed = JSON.parse(s); } catch (e) { ok = false; }
    if (!ok) break;
    if (parsed && typeof parsed === 'object') { s = (parsed.eurocode == null) ? '' : String(parsed.eurocode).trim(); continue; }
    if (typeof parsed === 'string') { s = parsed.trim(); continue; }
    break;
  }
  if (!s || s.includes('"eurocode"') || s.includes('"photo_url"') || s.includes('"history"')) return null;
  return s;
}

function normalizeOrderRef(v) {
  if (!v) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (s.toLowerCase().startsWith('enc.axial')) return s;
  if (/^\d+$/.test(s)) return `Enc.Axial ${s}`;
  return s;
}

function normalizeReceptionRef(v) {
  if (!v) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (s.toLowerCase().startsWith('rec.')) return s;
  if (/^\d+$/.test(s)) return `Rec.${s}`;
  return s;
}

function getUserFromToken(event) {
  const authHeader = event.headers.authorization || event.headers.Authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) throw new Error('Não autenticado');
  const token = authHeader.substring(7);
  return jwt.verify(token, JWT_SECRET);
}

// Devolve o nome do portal a partir do id. Usado na auditoria para registar o
// portal REAL onde o agendamento foi gravado (não o portal de origem do utilizador).
async function getPortalName(id) {
  if (!id) return null;
  try {
    const { rows } = await pool.query('SELECT name FROM portals WHERE id = $1', [id]);
    return rows[0]?.name || null;
  } catch (e) { return null; }
}

// Regista uma acção sobre agendamentos no audit_log. Nunca lança — falha de log
// não pode quebrar a operação principal.
async function auditLog({ user, action, entity_id, details, event }) {
  try {
    const ip = event?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || null;
    const ua = event?.headers?.['user-agent'] || null;
    await pool.query(
      `INSERT INTO audit_log (user_id, username, action, entity, entity_id, details, ip, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        user?.userId || null,
        user?.username || null,
        action,
        'appointment',
        entity_id != null ? String(entity_id) : null,
        details ? JSON.stringify(details) : null,
        ip, ua
      ]
    );
  } catch (e) { console.warn('[audit appointments]', e.message); }
}

// ===== HISTÓRICO DE ALTERAÇÕES =====
// Campos seguidos no histórico do serviço, com a etiqueta que o utilizador vê.
// Deliberadamente fora: 'extra' (guarda o blob interno eurocode/photo_url/history,
// que muda a cada gravação) e os campos de controlo (updated_at, sort_index).
const CAMPOS_HISTORICO = [
  ['date',                'Data'],
  ['period',              'Período'],
  ['locality',            'Localidade'],
  ['address',             'Morada'],
  ['service',             'Serviço'],
  ['status',              'Estado do vidro'],
  ['plate',               'Matrícula'],
  ['car',                 'Viatura'],
  ['client_name',         'Cliente'],
  ['phone',               'Telefone'],
  ['notes',               'Observações'],
  ['damage_details',      'Detalhe de danos'],
  ['km',                  'Km'],
  ['vehicle_type',        'Tipo de viatura'],
  ['calibration',         'Calibragem'],
  ['first_of_day',        '1.º serviço'],
  ['second_of_day',       '2.º serviço'],
  ['confirmed',           'Confirmado'],
  ['executed',            'Realizado'],
  ['not_done_reason',     'Motivo de não realizado'],
  ['glass_removed',       'Vidro retirado'],
  ['glass_removed_date',  'Data de retirada do vidro'],
  ['glass_eurocode',      'Eurocode'],
  ['n_obra',              'Nº de obra'],
  ['order_ref',           'Nº de encomenda'],
  ['reception_ref',       'Nº de receção'],
  ['reception_date',      'Data de receção'],
  ['claim',               'Reclamação'],
  ['claim_reason',        'Motivo da reclamação'],
  ['claim_ref',           'FS de reclamação'],
  ['custom_service_time', 'Tempo personalizado'],
  ['comp_sales_desc',     'Venda complementar'],
  ['comp_sales_faturado', 'Venda faturada'],
  ['portal_id',           'Portal'],
];

// Normaliza um valor para comparação e leitura. Datas podem chegar do pg como
// objecto Date ou como string, conforme o tipo da coluna — tratar os dois.
function valorHistorico(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) {
    const iso = v.toISOString();
    return iso.slice(11, 19) === '00:00:00' ? iso.slice(0, 10) : iso.slice(0, 16).replace('T', ' ');
  }
  if (typeof v === 'boolean') return v ? 'Sim' : 'Não';
  if (Array.isArray(v) || (typeof v === 'object')) { try { return JSON.stringify(v); } catch (e) { return String(v); } }
  const s = String(v);
  // Datas em texto ISO: cortar a hora para ficar legível
  return /^\d{4}-\d{2}-\d{2}T/.test(s) ? s.slice(0, 10) : s;
}

// Compara a linha antes e depois do UPDATE. Diferente de comparar com o payload:
// apanha o que a base de dados realmente mudou, venha o pedido de onde vier.
function diffHistorico(antes, depois) {
  const changes = [];
  for (const [campo, label] of CAMPOS_HISTORICO) {
    if (!(campo in antes) && !(campo in depois)) continue;
    const de   = valorHistorico(antes[campo]);
    const para = valorHistorico(depois[campo]);
    if (de !== para) changes.push({ campo, label, de, para });
  }
  return changes;
}

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };

  // Auto-migração: garantir colunas novas sem precisar de correr SQL manual
  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS glass_removed_date DATE`);
  } catch(migErr) { console.warn('Migration warning:', migErr.message); }

  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS second_of_day BOOLEAN DEFAULT FALSE`);
  } catch(migErr) { console.warn('Migration second_of_day warning:', migErr.message); }

  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS n_obra VARCHAR(50)`);
  } catch(migErr) { console.warn('Migration n_obra warning:', migErr.message); }

  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS order_ref TEXT`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS glass_eurocode TEXT`);
  } catch(migErr) { console.warn('Migration order_ref/eurocode warning:', migErr.message); }

  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS not_done_at TIMESTAMPTZ`);
  } catch(migErr) { console.warn('Migration not_done_at warning:', migErr.message); }

  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS reception_ref TEXT`);
  } catch(migErr) { console.warn('Migration reception_ref warning:', migErr.message); }

  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS claim_ref TEXT`);
  } catch(migErr) { console.warn('Migration claim_ref warning:', migErr.message); }

  // Quem criou o agendamento (os do perfil Orçamento ficam marcados no cartão)
  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS created_by_user TEXT`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS created_by_role VARCHAR(20)`);
  } catch(migErr) { console.warn('Migration created_by warning:', migErr.message); }

  // Reclamação em qualquer tipo de serviço. claim NULL = deteção automática
  // (serviço RECL ou "RECLAMAÇÃO" no texto); TRUE/FALSE = marcado à mão.
  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS claim BOOLEAN`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS claim_reason TEXT`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS claim_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS claim_resolved_at TIMESTAMPTZ`);
  } catch(migErr) { console.warn('Migration claim warning:', migErr.message); }

  // Uma vez só: reclamações que herdaram o Realizado do serviço original
  // (ficaram "resolvidas" no mesmo minuto em que abriram) voltam a por tratar.
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS mycar_poller_state (k TEXT PRIMARY KEY, v TEXT)`);
    const { rows: mk } = await pool.query(`SELECT 1 FROM mycar_poller_state WHERE k = 'reclamacoes_herdadas_corrigidas'`);
    if (!mk.length) {
      const r = await pool.query(`
        UPDATE appointments
           SET executed = NULL, claim_resolved_at = NULL, updated_at = NOW()
         WHERE executed IS TRUE
           AND claim_at IS NOT NULL AND claim_resolved_at IS NOT NULL
           AND claim_resolved_at <= claim_at + INTERVAL '2 minutes'`);
      await pool.query(
        `INSERT INTO mycar_poller_state (k, v) VALUES ('reclamacoes_herdadas_corrigidas', $1) ON CONFLICT (k) DO NOTHING`,
        [String(r.rowCount || 0)]
      );
      console.log(`[appointments] reclamações herdadas corrigidas: ${r.rowCount || 0}`);
    }
  } catch(migErr) { console.warn('Migration reclamacoes_herdadas warning:', migErr.message); }

  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS reception_date DATE`);
  } catch(migErr) { console.warn('Migration reception_date warning:', migErr.message); }

  try {
    await pool.query(`
      UPDATE appointments a
      SET reception_date = gr.created_at::date
      FROM glass_receptions gr
      WHERE gr.appointment_id = a.id
        AND a.reception_date IS NULL
        AND gr.is_return = false
        AND gr.status != 'return'
    `);
  } catch(migErr) { console.warn('Migration reception_date backfill warning:', migErr.message); }

  try {
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS comp_sales_desc TEXT`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS comp_sales_nif VARCHAR(20)`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS comp_sales_name VARCHAR(255)`);
    await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS comp_sales_faturado BOOLEAN DEFAULT FALSE`);
  } catch(migErr) { console.warn('Migration comp_sales warning:', migErr.message); }

  // Migração: actualizar constraint de service para incluir RV, OUT e TETO
  try {
    await pool.query(`ALTER TABLE appointments DROP CONSTRAINT IF EXISTS appointments_service_check`);
    await pool.query(`ALTER TABLE appointments ADD CONSTRAINT appointments_service_check CHECK (service IS NULL OR service IN ('PB', 'LT', 'OC', 'TETO', 'REP', 'POL', 'RV', 'OUT', 'CAL', 'RECL', 'VIST'))`);
  } catch(migErr) { console.warn('Migration service_check warning:', migErr.message); }

  // Migração: permitir hora (HH:MM) no period, além de Manhã/Tarde (Recalibra usa hora)
  try {
    await pool.query(`ALTER TABLE appointments DROP CONSTRAINT IF EXISTS appointments_period_check`);
    await pool.query(`ALTER TABLE appointments ADD CONSTRAINT appointments_period_check CHECK (period IS NULL OR period IN ('Manhã', 'Tarde') OR period ~ '^[0-9]{1,2}:[0-9]{2}(-[0-9]{1,2}:[0-9]{2})?$')`);
  } catch(migErr) { console.warn('Migration period_check warning:', migErr.message); }

  try {
    await ensureSingleFirstOfDay(pool);
  } catch(migErr) {
    console.warn('Migration single first_of_day warning:', migErr.message);
  }

  try {
    const user = getUserFromToken(event);
    let portalId = user.portalId;
    const params = event.queryStringParameters || {};

    if (user.role === 'admin') {
      const reqId = params.portal_id
        ? parseInt(params.portal_id)
        : (() => { try { return JSON.parse(event.body || '{}')._portalId; } catch(e) { return null; } })();
      if (reqId) portalId = reqId;
    } else if (user.role === 'coordenador' || user.role === 'coordinator' || user.role === 'comercial' || user.role === 'orcamento') {
      let requestedId = params.portal_id ? parseInt(params.portal_id) : null;
      if (!requestedId && event.body) {
        try { requestedId = JSON.parse(event.body)._portalId; } catch(e) { console.warn('appointments _portalId parse warning:', e.message); }
      }
      if (requestedId) {
        const geridos = user.portalIds || (user.portalId ? [user.portalId] : []);
        // Agendas de consulta podem ser LIDAS, nunca escritas. Sem as incluir
        // aqui, pedir uma agenda de consulta não dava erro: o portalId ficava
        // silenciosamente no portal próprio e a agenda mostrava os serviços
        // errados por baixo do cabeçalho certo.
        const consultaveis = user.consultablePortalIds || [];
        const souLeitura = event.httpMethod === 'GET';

        if (geridos.includes(requestedId)) {
          portalId = requestedId;
        } else if (consultaveis.includes(requestedId)) {
          if (!souLeitura) {
            // Escrever numa agenda de consulta não é "cair para a minha":
            // seria gravar no portal errado sem ninguém dar por isso.
            return {
              statusCode: 403, headers,
              body: JSON.stringify({ success: false, error: 'Agenda de consulta — só leitura' })
            };
          }
          portalId = requestedId;
        } else {
          // Pedir uma agenda sem acesso devolvia em silêncio a agenda própria:
          // a pessoa trocava de agenda no seletor e continuava a ver a
          // anterior, sem erro nenhum. Melhor falhar à vista.
          // A causa mais comum é a sessão: a lista de agendas é fixada no
          // login, por isso uma agenda criada ou atribuída depois disso está
          // no seletor mas não na sessão.
          return {
            statusCode: 403, headers,
            body: JSON.stringify({
              success: false,
              error: 'Sem acesso a esta agenda nesta sessão. Sair e voltar a entrar actualiza a lista de agendas.'
            })
          };
        }
      }
      // Sem portal_id pedido (ex.: primeiro carregamento): usar o primeiro gerido.
      if (!portalId && user.portalIds?.length > 0) portalId = user.portalIds[0];
    }

    const isCrossPortalSearch = !!(params.search_eurocode || params.search_order_ref || params.search_plate);
    const isHistoryRequest = params.history === 'true';
    if (!portalId && !isCrossPortalSearch && !isHistoryRequest) {
      return { statusCode: 403, headers, body: JSON.stringify({ success: false, error: 'Utilizador sem portal atribuído' }) };
    }

    // ---------- GET ----------
    if (event.httpMethod === 'GET') {
      // History report: all portals the user has access to, with date range
      if (params.history === 'true') {
        let allowedPortalIds;
        if (user.role === 'admin') {
          const { rows: allPortals } = await pool.query('SELECT id FROM portals');
          allowedPortalIds = allPortals.map(r => r.id);
        } else {
          const ids = new Set([
            ...(user.portalIds || []),
            ...(user.consultablePortalIds || []),
            ...(user.portalId ? [user.portalId] : [])
          ]);
          allowedPortalIds = [...ids];
        }
        if (!allowedPortalIds.length) {
          return { statusCode: 200, headers, body: JSON.stringify({ success: true, data: [] }) };
        }
        const fromDate = params.from || (() => { const d = new Date(); d.setMonth(d.getMonth() - 3); return d.toISOString().slice(0,10); })();
        const toDate   = params.to   || new Date().toISOString().slice(0,10);
        const { rows } = await pool.query(`
          SELECT a.id, a.date, a.period, a.plate, a.car, a.service, a.locality, a.status,
                 a.notes, a.client_name, a.phone, a.executed, a.confirmed,
                 a.not_done_reason, a.not_done_at, a.glass_removed, a.glass_removed_date,
                 a.order_ref, a.glass_eurocode, a.portal_id,
                 p.name AS portal_name
          FROM appointments a
          LEFT JOIN portals p ON p.id = a.portal_id
          WHERE a.portal_id = ANY($1)
            AND a.date >= $2
            AND a.date <= $3
          ORDER BY a.date DESC, a.created_at DESC
          LIMIT 2000
        `, [allowedPortalIds, fromDate, toDate]);
        return { statusCode: 200, headers, body: JSON.stringify({ success: true, data: rows }) };
      }

      // Cross-portal search for glass reception matching
      if (params.search_eurocode || params.search_order_ref || params.search_plate) {
        let allowedPortalIds;
        if (user.role === 'admin') {
          const { rows: allPortals } = await pool.query('SELECT id FROM portals');
          allowedPortalIds = allPortals.map(r => r.id);
        } else {
          // Reception searches are read-only and must cover every agenda the
          // coordinator can consult, not only the agendas they manage.
          const uid = Number(user.userId || user.id);
          if (uid) {
            const { rows: accessRows } = await pool.query(`
              SELECT DISTINCT portal_id FROM (
                SELECT portal_id FROM coordinator_portals WHERE user_id = $1
                UNION SELECT portal_id FROM consultable_portals WHERE user_id = $1
                UNION SELECT portal_id FROM users WHERE id = $1 AND portal_id IS NOT NULL
              ) accessible
              WHERE portal_id IS NOT NULL
            `, [uid]);
            allowedPortalIds = accessRows.map(row => Number(row.portal_id)).filter(Boolean);
          } else {
            allowedPortalIds = [...new Set([
              ...(user.portalIds || []),
              ...(user.consultablePortalIds || []),
              ...(user.portalId ? [user.portalId] : [])
            ].map(Number).filter(Boolean))];
          }
        }
        if (!allowedPortalIds.length) {
          return { statusCode: 200, headers, body: JSON.stringify({ success: true, data: [] }) };
        }

        const conditions = [];
        const vals = [allowedPortalIds];
        let idx = 2;

        if (params.search_eurocode) {
          const normalizedEurocode = normalizeEurocodeMatch(params.search_eurocode);
          if (!normalizedEurocode) {
            conditions.push('FALSE');
          } else {
            const escapedEurocode = normalizedEurocode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const eurocodePattern = `(^|[^a-z0-9#*])${escapedEurocode}($|[^a-z0-9])`;

            // Normalize I↔1 and O↔0 to handle OCR character confusion. The
            // boundary deliberately excludes #/* so supplier-prefixed codes do
            // not match an ordinary Eurocode with the same body.
            conditions.push(`(
              REPLACE(REPLACE(LOWER(REGEXP_REPLACE(COALESCE(a.glass_eurocode, ''), '[[:space:]-]', '', 'g')), 'i', '1'), 'o', '0') = $${idx}
              OR REPLACE(REPLACE(LOWER(COALESCE(a.notes, '')), 'i', '1'), 'o', '0') ~ $${idx + 1}
              OR REPLACE(REPLACE(LOWER(COALESCE(a.extra::text, '')), 'i', '1'), 'o', '0') ~ $${idx + 1}
            )`);
            vals.push(normalizedEurocode.toLowerCase(), eurocodePattern.toLowerCase());
            idx += 2;
          }
        }
        if (params.search_order_ref) {
          const normalizedOrder = normalizeOrderRefMatch(params.search_order_ref);
          if (!normalizedOrder) {
            conditions.push('FALSE');
          } else {
            conditions.push(`(
              REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(a.order_ref, '')), '[^a-z0-9]', '', 'g'), '^(encomendaaxial|encaxial|encomenda|enc)', '') = $${idx}
              OR REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(a.n_obra, '')), '[^a-z0-9]', '', 'g'), '^(encomendaaxial|encaxial|encomenda|enc)', '') = $${idx}
              OR REGEXP_REPLACE(LOWER(COALESCE(a.notes, '')), '[^a-z0-9]', '', 'g') LIKE '%' || $${idx} || '%'
              OR REGEXP_REPLACE(LOWER(COALESCE(a.extra::text, '')), '[^a-z0-9]', '', 'g') LIKE '%' || $${idx} || '%'
            )`);
            vals.push(normalizedOrder);
            idx++;
          }
        }
        if (params.search_plate) {
          // Normalize plate for comparison (remove dashes/spaces)
          conditions.push(`REGEXP_REPLACE(LOWER(a.plate), '[^a-z0-9]', '', 'g') = REGEXP_REPLACE(LOWER($${idx}), '[^a-z0-9]', '', 'g')`);
          vals.push(params.search_plate.trim());
          idx++;
        }

        const searchQ = `
          SELECT a.id, a.date, a.period, a.plate, a.car, a.service, a.locality, a.status,
                 a.notes, a.address, a.extra, a.phone, a.km, a.sortIndex, a."glassOrdered",
                 a.vehicle_type, a.travel_time, a.auto_imported, a.executed, a.confirmed,
                 a.calibration, a.first_of_day, a.second_of_day, a.not_done_reason, a.commercial_user_id,
                 a.return_km, a.return_time, a.client_name, a.damage_details, a.glass_removed, a.glass_removed_date,
                 a.custom_service_time, a.foreign_plate, a.extra_services, a.n_obra, a.claim_ref,
                 a.claim, a.claim_reason, a.claim_at, a.claim_resolved_at,
                 a.order_ref, a.glass_eurocode, a.reception_ref, a.reception_date,
                 a.comp_sales_desc, a.comp_sales_nif, a.comp_sales_name, a.comp_sales_faturado,
                 a.created_at, a.updated_at, a.not_done_at, a.portal_id, a.created_by_user, a.created_by_role,
                 p.name AS portal_name
          FROM appointments a
          LEFT JOIN portals p ON p.id = a.portal_id
          WHERE a.portal_id = ANY($1)
            ${params.include_executed !== 'true' ? 'AND a.executed IS NOT TRUE' : ''}
            AND (a.date IS NULL OR a.date >= CURRENT_DATE - INTERVAL '180 days')
            AND (${conditions.join(' OR ')})
          ORDER BY a.date ASC NULLS LAST, a.created_at ASC
          LIMIT 50
        `;
        const { rows } = await pool.query(searchQ, vals);
        return { statusCode: 200, headers, body: JSON.stringify({ success: true, data: rows }) };
      }

      // Pending conclusion: appointments from previous days without a final service status
      if (params.pending_conclusion === 'true') {
        const { rows } = await pool.query(`
          SELECT id, date, period, plate, car, service, locality
          FROM appointments
          WHERE portal_id = $1
            AND date < CURRENT_DATE
            AND date >= CURRENT_DATE - INTERVAL '7 days'
            AND (
              executed IS NULL
              OR (executed = false AND (not_done_reason IS NULL OR not_done_reason = ''))
            )
            AND glass_removed IS NOT TRUE
          ORDER BY date ASC
        `, [portalId]);

        return { statusCode: 200, headers, body: JSON.stringify({ success: true, data: rows }) };
      }

      const q = `
        SELECT a.id, a.date, a.period, a.plate, a.car, a.service, a.locality, a.status,
               a.notes, a.address, a.extra, a.phone, a.km, a.sortIndex, a."glassOrdered",
               a.vehicle_type, a.travel_time, a.auto_imported, a.executed, a.confirmed,
               a.calibration, a.first_of_day, a.second_of_day, a.not_done_reason, a.commercial_user_id,
               a.return_km, a.return_time, a.client_name, a.damage_details, a.glass_removed, a.glass_removed_date,
               a.custom_service_time, a.foreign_plate, a.extra_services, a.n_obra, a.claim_ref,
                 a.claim, a.claim_reason, a.claim_at, a.claim_resolved_at,
               a.order_ref, a.glass_eurocode, a.reception_ref, a.reception_date,
               a.comp_sales_desc, a.comp_sales_nif, a.comp_sales_name, a.comp_sales_faturado,
               a.created_at, a.updated_at, a.not_done_at, a.portal_id, a.created_by_user, a.created_by_role,
               p.name AS portal_name
        FROM appointments a
        LEFT JOIN portals p ON p.id = a.portal_id
        WHERE a.portal_id = $1
        ORDER BY a.date ASC NULLS LAST, a.sortIndex ASC NULLS LAST, a.created_at ASC
      `;
      const { rows } = await pool.query(q, [portalId]);

      // Fire-and-forget: clean notes that accidentally contain extra JSON (eurocode/photo_url/history)
      pool.query(
        `UPDATE appointments SET notes = NULL
         WHERE portal_id = $1
           AND notes IS NOT NULL
           AND notes LIKE '%"eurocode":%'`,
        [portalId]
      ).catch(() => {});

      // O mesmo blob chegou a ficar gravado em glass_eurocode (editar um
      // agendamento reescrevia-o), aparecendo em bruto nos cards.
      pool.query(
        `UPDATE appointments SET glass_eurocode = NULL
         WHERE portal_id = $1
           AND glass_eurocode IS NOT NULL
           AND (glass_eurocode LIKE '%"eurocode":%'
             OR glass_eurocode LIKE '%"photo_url":%'
             OR glass_eurocode LIKE '%"history":%')`,
        [portalId]
      ).catch(() => {});

      return { statusCode: 200, headers, body: JSON.stringify({ success: true, data: rows }) };
    }

    // ---------- POST ----------
    if (event.httpMethod === 'POST') {
      const data = JSON.parse(event.body || '{}');

      if (!data.plate || !data.car) {
        return { statusCode: 400, headers, body: JSON.stringify({ success: false, error: 'Campos obrigatórios: plate, car' }) };
      }

      // Agendamentos genéricos (matrícula estrangeira / campo livre, ex.:
      // "REC VIDRO", "APOIO SM", "AUTO RACING") NÃO são matrículas reais e
      // podem repetir-se — não se aplica a verificação de duplicados.
      if (data.foreign_plate !== true) {
        const dupCheck = await pool.query(
          `SELECT id FROM appointments
           WHERE portal_id = $1
             AND COALESCE(foreign_plate, false) = false
             AND UPPER(REGEXP_REPLACE(plate, '[^A-Z0-9]', '', 'g')) = UPPER(REGEXP_REPLACE($2, '[^A-Z0-9]', '', 'g'))
           LIMIT 1`,
          [portalId, String(data.plate).trim()]
        );
        if (dupCheck.rows.length > 0) {
          return { statusCode: 409, headers, body: JSON.stringify({ success: false, error: 'Matrícula já existe', existingId: dupCheck.rows[0].id }) };
        }
      }

      const createdAt = data.createdAt ? new Date(data.createdAt).toISOString() : new Date().toISOString();
      const q = `
        INSERT INTO appointments (
          date, period, plate, car, service, locality, status,
          notes, address, extra, phone, km, sortIndex, "glassOrdered",
          vehicle_type, travel_time, confirmed, calibration, first_of_day, second_of_day,
          not_done_reason, commercial_user_id, return_km, return_time, client_name, damage_details,
          glass_removed_date, custom_service_time, foreign_plate, extra_services, n_obra,
          order_ref, glass_eurocode, portal_id, created_at, updated_at,
          comp_sales_desc, comp_sales_nif, comp_sales_name, comp_sales_faturado, claim_ref,
          claim, claim_reason, claim_at, created_by_user, created_by_role
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46
        ) RETURNING *
      `;
      // Nunca gravar o JSON interno (eurocode/photo_url/history) no campo notas
      const cleanNotes = (function() {
        const n = data.notes || null;
        if (!n) return n;
        if (n.includes('"eurocode":') || n.includes('"photo_url":') || n.includes('"history":')) return null;
        return n;
      })();
      const v = [
        data.date || null, data.period || null,
        String(data.plate).trim(), String(data.car).trim(),
        data.service || null, data.locality || null, data.status || 'NE',
        cleanNotes, data.address || null, data.extra || null,
        data.phone || null, kmOuNull(data.km), data.sortIndex || 1,
        data.glassOrdered || false,
        data.vehicleType || data.vehicle_type || 'L',
        data.travelTime || data.travel_time || null,
        data.confirmed !== undefined ? data.confirmed : true,
        data.calibration || false, data.first_of_day || false, data.second_of_day || false,
        data.not_done_reason || null,
        data.commercial_user_id ? parseInt(data.commercial_user_id) : null,
        data.return_km != null ? parseInt(data.return_km) : null,
        data.return_time != null ? parseInt(data.return_time) : null,
        data.client_name || null,
        data.damage_details || null,
        data.glass_removed_date || null,
        data.custom_service_time ? parseInt(data.custom_service_time) : null,
        data.foreign_plate === true,
        data.extra_services ? JSON.stringify(data.extra_services) : null,
        data.n_obra || null,
        normalizeOrderRef(data.order_ref),
        cleanEurocode(data.glass_eurocode || data.eurocode),
        portalId, createdAt, new Date().toISOString(),
        data.comp_sales_desc || null,
        data.comp_sales_nif || null,
        data.comp_sales_name || null,
        data.comp_sales_faturado === true,
        // Nº da FS de reclamação — só faz sentido no serviço RECL ou marcado como reclamação
        (data.service === 'RECL' || data.claim === true) ? (data.claim_ref ? String(data.claim_ref).trim() : null) : null,
        typeof data.claim === 'boolean' ? data.claim : null,
        (data.claim === true || data.service === 'RECL') ? (data.claim_reason || null) : null,
        // Os dias em aberto de uma reclamação contam a partir daqui, não da FS original
        (data.claim === true || data.service === 'RECL') ? new Date().toISOString() : null,
        // Quem criou: vem sempre da sessão, nunca do pedido
        user.username ? String(user.username).slice(0, 100) : null,
        user.role ? String(user.role).slice(0, 20) : null
      ];
      const { rows } = await pool.query(q, v);
      await auditLog({
        user, action: 'appt_created', entity_id: rows[0].id, event,
        details: {
          plate: rows[0].plate, car: rows[0].car, date: rows[0].date,
          locality: rows[0].locality, service: rows[0].service,
          confirmed: rows[0].confirmed, portal_id: rows[0].portal_id,
          portal: await getPortalName(rows[0].portal_id),
          // Estado inicial, para a primeira linha do histórico do cartão
          changes: diffHistorico({}, rows[0])
        }
      });
      return { statusCode: 201, headers, body: JSON.stringify({ success: true, data: rows[0] }) };
    }

    // ---------- PUT ----------
    if (event.httpMethod === 'PUT') {
      const id = (event.path || '').split('/').pop();
      const data = JSON.parse(event.body || '{}');

      // Ler valores atuais para preservar executed e not_done_reason
      // Admin e coordenadores: procurar por id primeiro, depois verificar autorização
      const isAdmin = user.role === 'admin';
      const isCoord = user.role === 'coordinator' || user.role === 'coordenador' || user.role === 'orcamento';
      // Linha completa: além dos campos preservados, serve de base ao diff do
      // histórico (ver diffHistorico mais abaixo).
      const checkResult = await pool.query(
        'SELECT * FROM appointments WHERE id = $1',
        [id]
      );
      if (checkResult.rows.length === 0) {
        return { statusCode: 404, headers, body: JSON.stringify({ success: false, error: 'Agendamento não encontrado' }) };
      }
      const existing = checkResult.rows[0];
      // Verificar autorização: admin pode tudo; coord verifica portalIds; outros verificam portal exacto
      if (!isAdmin) {
        const allowedPortals = isCoord
          ? (user.portalIds || (user.portalId ? [user.portalId] : []))
          : [portalId];
        if (!allowedPortals.includes(existing.portal_id)) {
          return { statusCode: 403, headers, body: JSON.stringify({ success: false, error: 'Sem permissão para editar este agendamento' }) };
        }
      }
      const effectivePortalId = existing.portal_id;
      let executedVal = data.executed !== undefined ? data.executed : existing.executed;
      // Auto-clear not_done_reason when date changes (rescheduling exits "não realizado" status).
      // If caller explicitly sends not_done_reason, honour it; otherwise auto-clear on date change.
      const existingDate = existing.date ? String(existing.date).slice(0, 10) : null;
      const newDate = data.date ? String(data.date).slice(0, 10) : null;
      const dateChanged = newDate && existingDate !== newDate;
      let notDoneReasonVal = data.not_done_reason !== undefined
        ? data.not_done_reason
        : (dateChanged && existing.not_done_reason ? null : existing.not_done_reason);
      // Set not_done_at when reason is first set; keep it as historical record even when reason is cleared.
      // If existing record already had a reason but not_done_at is NULL (pre-migration), fill it now.
      const notDoneAtVal = notDoneReasonVal
        ? (existing.not_done_reason ? (existing.not_done_at || new Date().toISOString()) : new Date().toISOString())
        : (existing.not_done_at || null);

      // Reclamação: marcada à mão (claim TRUE/FALSE) ou detetada (serviço RECL
      // ou "RECLAMAÇÃO" no texto). Conta como serviço e para o objetivo; aqui só
      // se regista quando abriu e quando ficou resolvida.
      const claimVal = data.claim !== undefined
        ? (typeof data.claim === 'boolean' ? data.claim : null)
        : (existing.claim === undefined ? null : existing.claim);
      const claimActive = (function() {
        if (claimVal === true) return true;
        if (claimVal === false) return false;
        const svc = data.service !== undefined ? data.service : existing.service;
        if (svc === 'RECL') return true;
        const txt = [
          data.notes !== undefined ? data.notes : existing.notes,
          data.client_name !== undefined ? data.client_name : existing.client_name,
          data.extra !== undefined ? data.extra : existing.extra
        ].filter(x => typeof x === 'string').join(' ');
        return /reclama[cç][aã]o/i.test(txt);
      })();
      // Um serviço que passa agora a reclamação (já realizado, por exemplo)
      // não herda o Realizado/Não realizado: a reclamação começa por tratar.
      const wasClaim = (function() {
        if (existing.claim === true) return true;
        if (existing.claim === false) return false;
        if (existing.service === 'RECL') return true;
        const txt = [existing.notes, existing.client_name, existing.extra].filter(x => typeof x === 'string').join(' ');
        return /reclama[cç][aã]o/i.test(txt);
      })();
      if (claimActive && !wasClaim) {
        executedVal = null;
        notDoneReasonVal = null;
      }
      const claimAtVal = claimActive ? (existing.claim_at || new Date().toISOString()) : null;
      const claimResolvedAtVal = (claimActive && executedVal === true)
        ? (existing.executed === true && existing.claim_resolved_at ? existing.claim_resolved_at : new Date().toISOString())
        : null;

      const q = `
        UPDATE appointments SET
          date = $1, period = $2, plate = $3, car = $4,
          service = $5, locality = $6, status = $7,
          notes = $8, address = $9, extra = $10, phone = $11,
          km = $12, sortIndex = $13, "glassOrdered" = $14,
          vehicle_type = $15, travel_time = $16, auto_imported = $17,
          executed = $18, confirmed = $19, calibration = $20,
          first_of_day = $21, second_of_day = $22, not_done_reason = $23, commercial_user_id = $24,
          return_km = $25, return_time = $26, client_name = $27, damage_details = $28, glass_removed = $29, extra_services = $30,
          glass_removed_date = $31, n_obra = $32, updated_at = $33, not_done_at = $36, reception_ref = $37,
          comp_sales_desc = $38, comp_sales_nif = $39, comp_sales_name = $40, comp_sales_faturado = $41,
          order_ref = $42, glass_eurocode = $43, custom_service_time = $44, claim_ref = $45,
          claim = $46, claim_reason = $47, claim_at = $48, claim_resolved_at = $49
        WHERE id = $34 AND portal_id = $35
        RETURNING *
      `;
      const v = [
        data.date || null, data.period || null,
        data.plate ? String(data.plate).trim() : null,
        data.car ? String(data.car).trim() : null,
        data.service || null, data.locality || null, data.status || 'NE',
        // Clean notes if it accidentally contains the extra JSON (eurocode/photo_url/history)
        (function() {
          const n = data.notes || null;
          if (!n) return n;
          if (n.includes('"eurocode":') || n.includes('"photo_url":') || n.includes('"history":')) return null;
          return n;
        })(),
        data.address || null, data.extra || null,
        data.phone || null, kmOuNull(data.km), data.sortIndex || null,
        data.glassOrdered !== undefined ? data.glassOrdered : null,
        data.vehicleType || data.vehicle_type || 'L',
        data.travelTime || data.travel_time || null,
        data.auto_imported !== undefined ? data.auto_imported : false,
        executedVal,
        data.confirmed !== undefined ? data.confirmed : true,
        data.calibration === true,
        data.first_of_day === true,
        data.second_of_day === true,
        notDoneReasonVal,
        data.commercial_user_id !== undefined ? (data.commercial_user_id || null) : existing.commercial_user_id,
        data.return_km != null ? parseInt(data.return_km) : null,
        data.return_time != null ? parseInt(data.return_time) : null,
        data.client_name !== undefined ? (data.client_name || null) : null,
        data.damage_details !== undefined ? (data.damage_details || null) : null,
        data.glass_removed !== undefined ? (!!data.glass_removed) : (existing.glass_removed || false),
        JSON.stringify(data.extra_services !== undefined ? (data.extra_services || []) : (existing.extra_services || [])),
        data.glass_removed_date !== undefined ? (data.glass_removed_date || null) : (existing.glass_removed_date || null),
        data.n_obra !== undefined ? (data.n_obra || null) : null,
        new Date().toISOString(), id, effectivePortalId, notDoneAtVal,
        data.reception_ref !== undefined ? normalizeReceptionRef(data.reception_ref) : null,
        data.comp_sales_desc !== undefined ? (data.comp_sales_desc || null) : null,
        data.comp_sales_nif !== undefined ? (data.comp_sales_nif || null) : null,
        data.comp_sales_name !== undefined ? (data.comp_sales_name || null) : null,
        data.comp_sales_faturado !== undefined ? (!!data.comp_sales_faturado) : false,
        data.order_ref !== undefined ? normalizeOrderRef(data.order_ref) : null,
        data.glass_eurocode !== undefined ? cleanEurocode(data.glass_eurocode) : null,
        // Preservar tempo personalizado: usar o valor enviado; se não vier no payload,
        // manter o que já está na BD (evita perder o tempo em updates parciais).
        data.custom_service_time !== undefined
          ? (data.custom_service_time ? parseInt(data.custom_service_time) : null)
          : (existing.custom_service_time || null),
        // Nº da FS de reclamação: limpa-se quando deixa de ser reclamação
        (function() {
          if (!claimActive) return null;
          if (data.claim_ref !== undefined) return data.claim_ref ? String(data.claim_ref).trim() : null;
          return existing.claim_ref || null;
        })(),
        claimVal,
        claimActive
          ? (data.claim_reason !== undefined ? (data.claim_reason || null) : (existing.claim_reason || null))
          : null,
        claimAtVal,
        claimResolvedAtVal
      ];
      const { rows } = await pool.query(q, v);
      if (!rows.length) return { statusCode: 404, headers, body: JSON.stringify({ success: false, error: 'Agendamento não encontrado' }) };
      // Realizado na agenda → todos os vidros desse pedido no Mural MyCar
      await syncMycarFromAppointment(pool, existing, rows[0], { by: user.username || null });
      const changes = diffHistorico(existing, rows[0]);
      await auditLog({
        user, action: 'appt_updated', entity_id: id, event,
        details: {
          plate: rows[0].plate, car: rows[0].car,
          date_de: existingDate || '—', date_para: newDate || '—',
          date_mudou: dateChanged,
          locality: rows[0].locality, confirmed: rows[0].confirmed,
          status: rows[0].status, portal_id: rows[0].portal_id,
          portal: await getPortalName(rows[0].portal_id),
          // Alterações campo a campo, para o histórico do cartão
          changes
        }
      });
      return { statusCode: 200, headers, body: JSON.stringify({ success: true, data: rows[0] }) };
    }

    // ---------- DELETE ----------
    if (event.httpMethod === 'DELETE') {
      const id = (event.path || '').split('/').pop();
      console.log(`🗑️ DELETE - ID: ${id}, Portal: ${portalId}`);

      const checkResult = await pool.query('SELECT id, portal_id, plate FROM appointments WHERE id = $1', [id]);
      if (checkResult.rows.length === 0) {
        return { statusCode: 404, headers, body: JSON.stringify({ success: false, error: 'Agendamento não encontrado' }) };
      }
      const appt = checkResult.rows[0];
      if (appt.portal_id !== portalId) {
        return { statusCode: 403, headers, body: JSON.stringify({ success: false, error: 'Não tem permissão' }) };
      }

      const { rows } = await pool.query(
        'DELETE FROM appointments WHERE id = $1 AND portal_id = $2 RETURNING *',
        [id, portalId]
      );
      if (!rows.length) return { statusCode: 404, headers, body: JSON.stringify({ success: false, error: 'Agendamento não encontrado' }) };
      console.log(`✅ DELETE - ${id} eliminado | plate: ${rows[0].plate} | car: ${rows[0].car} | locality: ${rows[0].locality} | date: ${rows[0].date}`);
      await auditLog({
        user, action: 'appt_deleted', entity_id: id, event,
        details: {
          plate: rows[0].plate, car: rows[0].car, date: rows[0].date,
          locality: rows[0].locality, service: rows[0].service,
          portal_id: rows[0].portal_id, portal: await getPortalName(rows[0].portal_id)
        }
      });
      return { statusCode: 200, headers, body: JSON.stringify({ success: true, data: rows[0] }) };
    }

    return { statusCode: 405, headers, body: JSON.stringify({ success: false, error: `Método ${event.httpMethod} não permitido` }) };

  } catch (err) {
    console.error('Erro na function appointments:', err);
    if (err.message === 'Não autenticado' || err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
      return { statusCode: 401, headers, body: JSON.stringify({ success: false, error: 'Não autenticado ou token inválido' }) };
    }
    return { statusCode: 500, headers, body: JSON.stringify({ success: false, error: err.message }) };
  }
};

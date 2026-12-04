// Aviso das 13h "Para-brisas sem friso" (friso-reminder.js):
//   GET  ?portal_id=N                → decisões já tomadas nas FS desse portal
//   POST { appointment_id, decision } → 'nao_gasta' | 'precisa' | 'reset'
// "Precisa friso" envia um email (noreply) só à loja: o email da loja no
// PoweringEG (pelo powering_loja_id do portal; um SM usa o da loja principal)
// e os utilizadores desse portal com email (sem gestores, coordenadores nem admins).
const https = require('https');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const { sendTransactionalEmail } = require('../lib/email-service');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const JWT_SECRET = process.env.JWT_SECRET;
const DECISIONS = new Set(['nao_gasta', 'precisa', 'reset']);
const POWERING_KEY = process.env.POWERING_EG_API_KEY;
const POWERING_HOST = process.env.POWERING_EG_HOST || 'poweringeg.pt';

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json',
};
const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });

function userFrom(event) {
  const auth = event.headers.authorization || event.headers.Authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  try {
    const user = jwt.verify(auth.slice(7), JWT_SECRET);
    return user && user.role !== 'cliente' ? user : null;
  } catch (_e) {
    return null;
  }
}

let ready = false;
async function ensureColumns() {
  if (ready) return;
  await pool.query('ALTER TABLE appointments ADD COLUMN IF NOT EXISTS friso_status VARCHAR(20)');
  await pool.query('ALTER TABLE appointments ADD COLUMN IF NOT EXISTS friso_checked_by TEXT');
  await pool.query('ALTER TABLE appointments ADD COLUMN IF NOT EXISTS friso_checked_at TIMESTAMPTZ');
  ready = true;
}

function esc(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function refOf(extra, glassEurocode) {
  let raw = extra;
  if (raw && typeof raw === 'string' && raw.trim().startsWith('{')) {
    try { raw = JSON.parse(raw).eurocode; } catch (_e) { /* texto */ }
  }
  return String(raw || glassEurocode || '').trim();
}

function fmtDay(d) {
  if (!d) return 'sem data';
  const iso = d instanceof Date
    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    : String(d).slice(0, 10);
  const [y, m, day] = iso.split('-');
  return `${day}/${m}/${y}`;
}

// Só a própria loja: os utilizadores cuja loja é este portal. Os gestores
// (responsáveis do relatório, coordenadores, admins) não recebem.
function poweringGet(path) {
  return new Promise((resolve, reject) => {
    if (!POWERING_KEY) { reject(new Error('POWERING_EG_API_KEY não configurada')); return; }
    const req = https.request({
      hostname: POWERING_HOST, path: `/api/external${path}`, method: 'GET',
      headers: { 'X-API-Key': POWERING_KEY }, timeout: 8000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error(`PoweringEG HTTP ${res.statusCode}`)); return; }
        try { resolve(JSON.parse(data)); } catch (_e) { reject(new Error('PoweringEG sem esta consulta')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('tempo limite')));
    req.on('error', reject);
    req.end();
  });
}

// Email da loja no PoweringEG (GET /api/external/loja-email/:lojaId). Se o
// PoweringEG não responder, segue só com os utilizadores da agenda.
async function poweringStoreEmail(portalId) {
  try {
    const { rows } = await pool.query('SELECT powering_loja_id FROM portals WHERE id = $1', [portalId]);
    const lojaId = rows[0]?.powering_loja_id;
    if (!lojaId) return null;
    const data = await poweringGet(`/loja-email/${encodeURIComponent(lojaId)}`);
    const email = String(data?.email || '').trim().toLowerCase();
    return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : null;
  } catch (e) {
    console.warn('[friso-check] email da loja no PoweringEG:', e.message);
    return null;
  }
}

async function storeRecipients(portalId) {
  const lojaEmail = await poweringStoreEmail(portalId);
  const { rows } = await pool.query(`
    SELECT DISTINCT LOWER(TRIM(u.email)) AS email FROM users u
     WHERE u.portal_id = $1 AND u.email IS NOT NULL AND u.email <> ''
       AND COALESCE(u.account_status, 'active') = 'active'
       AND u.role NOT IN ('cliente', 'admin', 'coordenador', 'comercial')`, [portalId]);
  return [...new Set([lojaEmail, ...rows.map(r => r.email)].filter(e => e && /@/.test(e)))];
}

function precisaEmail({ appt, portalName, by }) {
  const plate = String(appt.plate || '').toUpperCase();
  const fs = appt.n_obra ? `FS ${appt.n_obra}` : 'sem FS';
  const code = refOf(appt.extra, appt.glass_eurocode) || '—';
  const subject = `Precisa friso — ${plate} (${fs})`;
  const rows = [
    ['Matrícula', plate],
    ['Viatura', appt.car || '—'],
    ['Ficha de serviço', fs],
    ['Data', fmtDay(appt.date)],
    ['Eurocode na FS', code],
    ['Loja', portalName || '—'],
    ['Indicado por', by || '—'],
  ];
  const html = `
    <div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;color:#111827">
      <div style="background:#0b2d64;color:#fff;padding:16px 20px;border-bottom:3px solid #e1251b;border-radius:10px 10px 0 0">
        <div style="font-size:18px;font-weight:700">🔧 Este para-brisas precisa de friso</div>
        <div style="font-size:13px;opacity:.85;margin-top:2px">A FS só tem o eurocode do para-brisas — falta juntar o friso.</div>
      </div>
      <table style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;border-top:0">
        ${rows.map(([k, v]) => `<tr><td style="padding:9px 14px;background:#f8fafc;color:#64748b;font-size:13px;width:150px;border-bottom:1px solid #eef1f5">${esc(k)}</td><td style="padding:9px 14px;font-weight:600;font-size:14px;border-bottom:1px solid #eef1f5">${esc(v)}</td></tr>`).join('')}
      </table>
      <p style="font-size:13px;color:#b45309;font-weight:600;margin:14px 2px">Por favor, acrescente o friso à ficha de serviço e garanta que o material está disponível.</p>
      <p style="font-size:11px;color:#9ca3af;margin:0 2px">Email automático da EG Agenda (aviso "Para-brisas sem friso"). Não responda a este email.</p>
    </div>`;
  const text = `Este para-brisas precisa de friso.\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nAcrescente o friso à ficha de serviço.`;
  return { subject, html, text };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  const user = userFrom(event);
  if (!user) return reply(401, { success: false, error: 'Não autenticado' });

  try {
    await ensureColumns();

    if (event.httpMethod === 'GET') {
      const portalId = parseInt((event.queryStringParameters || {}).portal_id, 10) || user.portalId;
      if (!portalId) return reply(200, { success: true, decisions: {} });
      const { rows } = await pool.query(
        `SELECT id, friso_status FROM appointments
          WHERE portal_id = $1 AND friso_status IS NOT NULL
            AND (date IS NULL OR date >= CURRENT_DATE - INTERVAL '7 days')`, [portalId]);
      return reply(200, { success: true, decisions: Object.fromEntries(rows.map(r => [r.id, r.friso_status])) });
    }

    if (event.httpMethod !== 'POST') return reply(405, { success: false, error: 'Método não permitido' });
    let input;
    try { input = JSON.parse(event.body || '{}'); } catch (_e) { return reply(400, { success: false, error: 'Pedido inválido' }); }
    const id = parseInt(input.appointment_id, 10);
    const decision = String(input.decision || '');
    if (!id || !DECISIONS.has(decision)) return reply(400, { success: false, error: 'Pedido inválido' });

    const by = user.name || user.username || user.email || null;
    const { rows } = await pool.query(
      `UPDATE appointments
          SET friso_status = $2, friso_checked_by = $3, friso_checked_at = NOW()
        WHERE id = $1
        RETURNING id, plate, car, n_obra, date, extra, glass_eurocode, portal_id,
                  (SELECT name FROM portals WHERE id = appointments.portal_id) AS portal_name`,
      [id, decision === 'reset' ? null : decision, decision === 'reset' ? null : by]
    );
    if (!rows.length) return reply(404, { success: false, error: 'Serviço não encontrado' });
    const appt = rows[0];

    if (decision !== 'precisa') return reply(200, { success: true });

    const to = appt.portal_id ? await storeRecipients(appt.portal_id) : [];
    if (!to.length) {
      return reply(200, { success: true, sent: 0, warning: 'A loja não tem emails registados — avise por telefone.' });
    }
    const mail = precisaEmail({ appt, portalName: appt.portal_name, by });
    const sent = await sendTransactionalEmail({ to, ...mail });
    if (!sent.sent) {
      console.error('[friso-check] email', sent.error);
      return reply(200, { success: true, sent: 0, warning: 'Ficou registado, mas o email não saiu — avise a loja.' });
    }
    console.log(`🔧 Precisa friso: ${appt.plate} → ${to.length} destinatário(s)`);
    return reply(200, { success: true, sent: to.length });
  } catch (error) {
    console.error('[friso-check]', error);
    return reply(500, { success: false, error: 'Erro interno. Tente mais tarde.' });
  }
};

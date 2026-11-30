// netlify/functions/weekly-report.js — só admin
//   GET  ?portal_id[&from&to]            → pré-visualização (HTML) do relatório
//   POST { portal_id, from?, to?, to_emails? } → envia já (por omissão a última semana, de sábado a sexta,
//        aos emails do portal; to_emails substitui os destinatários)
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const https = require('https');
const { isIsoDate, reportWeekRange, parseReportEmails, ensureSchema } = require('../lib/lunch-breaks');
const { planGestoresImport } = require('../lib/report-recipients');

const POWERING_KEY = process.env.POWERING_EG_API_KEY;
const POWERING_HOST = process.env.POWERING_EG_HOST || 'poweringeg.pt';

function fetchPowering(path) {
  return new Promise((resolve, reject) => {
    if (!POWERING_KEY) { reject(new Error('POWERING_EG_API_KEY não configurada')); return; }
    const req = https.request(
      {
        hostname: POWERING_HOST,
        path: `/api/external${path}`,
        method: 'GET',
        headers: { 'X-API-Key': POWERING_KEY, 'Content-Type': 'application/json' },
        timeout: 15000,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          if (res.statusCode !== 200) { reject(new Error(`PoweringEG HTTP ${res.statusCode}`)); return; }
          // Uma página em vez de JSON: o PoweringEG ainda não tem esta consulta
          try { resolve(JSON.parse(data)); } catch (_e) { reject(new Error('o PoweringEG ainda não tem esta consulta publicada')); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('tempo limite')));
    req.on('error', reject);
    req.end();
  });
}
const { loadWeeklyData, buildWeeklyReportEmail, sendWeeklyReport } = require('../lib/weekly-report');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const JWT_SECRET = process.env.JWT_SECRET || 'expressglass-secret-key-change-in-production';

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json',
};

function reply(statusCode, body) {
  return { statusCode, headers, body: JSON.stringify(body) };
}

function isAdmin(event) {
  const auth = event.headers.authorization || event.headers.Authorization || '';
  if (!auth.startsWith('Bearer ')) return false;
  try { return jwt.verify(auth.substring(7), JWT_SECRET).role === 'admin'; } catch (_e) { return false; }
}

function rangeFrom(input) {
  if (isIsoDate(input.from) && isIsoDate(input.to) && input.from <= input.to) {
    return { from: input.from, to: input.to };
  }
  return reportWeekRange(new Date());
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (!isAdmin(event)) return reply(403, { success: false, error: 'Apenas administradores' });

  const params = event.queryStringParameters || {};
  let body = {};
  if (event.body) {
    try { body = JSON.parse(event.body); } catch (_e) { return reply(400, { success: false, error: 'Pedido inválido' }); }
  }
  const input = event.httpMethod === 'GET' ? params : body;

  // Gestores de zona do PoweringEG como responsáveis:
  //   GET  ?action=gestores                         → proposta por portal (não grava)
  //   POST { action: 'gestores', portal_ids: [..] } → grava a proposta nesses portais
  if (input.action === 'gestores') {
    try {
      await ensureSchema(pool);
      const { rows: portals } = await pool.query(
        `SELECT id, name, powering_loja_id, COALESCE(report_emails, '{}') AS report_emails
           FROM portals ORDER BY name`
      );
      const data = await fetchPowering('/gestores-lojas');
      const plan = planGestoresImport(portals, data.lojas || []);
      if (event.httpMethod === 'GET') return reply(200, { success: true, plan });

      const wanted = new Set((Array.isArray(input.portal_ids) ? input.portal_ids : []).map(Number));
      const toSave = plan.filter((p) => p.alterado && wanted.has(p.portal_id));
      for (const p of toSave) {
        await pool.query('UPDATE portals SET report_emails = $1 WHERE id = $2', [p.propostos, p.portal_id]);
      }
      return reply(200, { success: true, updated: toSave.map((p) => ({ portal_id: p.portal_id, portal: p.portal, emails: p.propostos })) });
    } catch (error) {
      console.error('[weekly-report] gestores', error.message);
      return reply(502, { success: false, error: `Não foi possível ler os gestores do PoweringEG (${error.message})` });
    }
  }

  const portalId = parseInt(input.portal_id, 10);
  if (!portalId) return reply(400, { success: false, error: 'Indique o portal' });
  const range = rangeFrom(input);

  try {
    if (event.httpMethod === 'GET') {
      const data = await loadWeeklyData(pool, portalId, range.from, range.to);
      if (!data) return reply(404, { success: false, error: 'Portal não encontrado' });
      const email = buildWeeklyReportEmail(data);
      return reply(200, { success: true, range, subject: email.subject, html: email.html, recipients: data.portal.report_emails || [] });
    }

    if (event.httpMethod === 'POST') {
      let recipients = null;
      if (input.to_emails) {
        const parsed = parseReportEmails(input.to_emails);
        if (parsed.invalid.length) return reply(400, { success: false, error: `Email inválido: ${parsed.invalid.join(', ')}` });
        recipients = parsed.emails;
      }
      const result = await sendWeeklyReport(pool, {
        portalId, from: range.from, to: range.to, recipients, manual: true,
      });
      if (!result.sent) return reply(result.skipped ? 400 : 502, { success: false, error: result.error });
      return reply(200, { success: true, range, recipients: result.recipients });
    }

    return reply(405, { success: false, error: 'Método não permitido' });
  } catch (error) {
    console.error('[weekly-report]', error);
    return reply(500, { success: false, error: 'Erro ao gerar o relatório' });
  }
};

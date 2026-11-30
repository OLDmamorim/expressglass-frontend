// netlify/functions/weekly-report.js — só admin
//   GET  ?portal_id[&from&to]            → pré-visualização (HTML) do relatório
//   POST { portal_id, from?, to?, to_emails? } → envia já (por omissão a última semana, de sábado a sexta,
//        aos emails do portal; to_emails substitui os destinatários)
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const { isIsoDate, reportWeekRange, parseReportEmails } = require('../lib/lunch-breaks');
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

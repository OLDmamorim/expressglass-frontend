'use strict';

// Relatório semanal por portal: atividade da semana + almoços da equipa.
// Enviado à sexta às 17h aos responsáveis definidos no portal
// (portals.report_emails). Quem envia é o weekly-report-cron; o
// weekly-report.js permite ao admin pré-visualizar e enviar à mão.

const { sendTransactionalEmail } = require('./email-service');
const {
  ensureSchema, lisbonTime, lisbonDate, LUNCH_CONTEXT_SQL, lunchLocalityCheck, LUNCH_START, formatLunchDiff,
} = require('./lunch-breaks');

const LOG_SQL = `
  CREATE TABLE IF NOT EXISTS weekly_report_log (
    id SERIAL PRIMARY KEY,
    portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
    week_start DATE NOT NULL,
    recipients TEXT[],
    sent BOOLEAN NOT NULL DEFAULT FALSE,
    error TEXT,
    manual BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;

const WEEKDAYS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function int(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : 0;
}

function dm(iso) {
  const [, m, d] = String(iso).slice(0, 10).split('-');
  return `${d}/${m}`;
}

function weekday(iso) {
  return WEEKDAYS[new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).getUTCDay()];
}

function hoursBetween(a, b) {
  if (!a || !b) return null;
  const h = (new Date(b) - new Date(a)) / 3600000;
  return h > 0 && h < 24 ? h : null;
}

function fmtHours(h) {
  if (h == null) return '—';
  const whole = Math.floor(h);
  const min = Math.round((h - whole) * 60);
  return `${whole}h${String(min).padStart(2, '0')}`;
}

// Diferença em minutos entre a hora sugerida ("HH:MM") e a confirmação.
function lunchDelayMinutes(suggestedTime, confirmedAt) {
  if (!suggestedTime || !confirmedAt) return null;
  const real = lisbonTime(confirmedAt);
  if (!real) return null;
  const toMin = (t) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  };
  return toMin(real) - toMin(suggestedTime);
}

async function loadWeeklyData(pool, portalId, from, to) {
  await ensureSchema(pool);

  const { rows: portalRows } = await pool.query(
    'SELECT id, name, portal_type, report_emails FROM portals WHERE id = $1', [portalId]
  );
  const portal = portalRows[0];
  if (!portal) return null;

  const { rows: totalsRows } = await pool.query(`
    SELECT
      COUNT(*) AS agendados,
      COUNT(*) FILTER (WHERE executed = true) AS realizados,
      COUNT(*) FILTER (WHERE executed = false AND not_done_reason IS NOT NULL) AS nao_realizados,
      COALESCE(SUM(km), 0)
        + COALESCE((SELECT SUM(r.km) FROM (
            SELECT DISTINCT ON (date) COALESCE(return_km, 0) AS km
              FROM appointments
             WHERE portal_id = $1 AND date BETWEEN $2 AND $3
             ORDER BY date, sortIndex DESC NULLS LAST, id DESC) r), 0) AS km
    FROM appointments
    WHERE portal_id = $1 AND date BETWEEN $2 AND $3`, [portalId, from, to]);

  const { rows: byDay } = await pool.query(`
    SELECT a.date::text AS date,
           COUNT(*) AS total,
           COUNT(*) FILTER (WHERE a.executed = true) AS realizados,
           COUNT(*) FILTER (WHERE a.executed = false AND a.not_done_reason IS NOT NULL) AS nao_realizados,
           COALESCE(SUM(a.km), 0) AS km
      FROM appointments a
     WHERE a.portal_id = $1 AND a.date BETWEEN $2 AND $3
     GROUP BY a.date
     ORDER BY a.date`, [portalId, from, to]);

  let checkins = [];
  try {
    const { rows } = await pool.query(`
      SELECT date::text AS date, checkin_at, checkout_at
        FROM team_checkins
       WHERE portal_id = $1 AND date BETWEEN $2 AND $3`, [portalId, from, to]);
    checkins = rows;
  } catch (_e) { /* tabela pode não existir em portais sem check-in */ }

  const { rows: byLocality } = await pool.query(`
    SELECT COALESCE(locality, 'Sem localidade') AS locality,
           COUNT(*) AS total,
           COUNT(*) FILTER (WHERE executed = true) AS realizados
      FROM appointments
     WHERE portal_id = $1 AND date BETWEEN $2 AND $3
     GROUP BY 1 ORDER BY total DESC LIMIT 10`, [portalId, from, to]);

  const { rows: byMotivo } = await pool.query(`
    SELECT not_done_reason AS motivo, COUNT(*) AS total
      FROM appointments
     WHERE portal_id = $1 AND date BETWEEN $2 AND $3
       AND executed = false AND not_done_reason IS NOT NULL
     GROUP BY 1 ORDER BY total DESC`, [portalId, from, to]);

  const { rows: lunches } = await pool.query(`
    SELECT lb.date::text AS date, lb.suggested_time, lb.suggested_locality, lb.locality,
           lb.confirmed_at, lb.confirmed_by_name,
           antes.locality AS before_locality, depois.locality AS after_locality
      FROM lunch_breaks lb
      ${LUNCH_CONTEXT_SQL}
     WHERE lb.portal_id = $1 AND lb.date BETWEEN $2 AND $3
     ORDER BY lb.date`, [portalId, from, to]);

  return {
    portal,
    range: { from, to },
    totals: totalsRows[0] || {},
    byDay,
    checkins,
    byLocality,
    byMotivo,
    lunches,
  };
}

function table(head, rows, emptyText) {
  if (!rows.length) {
    return `<p style="margin:6px 0 18px;color:#64748b;font-size:13px;">${esc(emptyText)}</p>`;
  }
  const th = head.map((h) => `<th style="text-align:left;padding:6px 8px;border-bottom:2px solid #e2e8f0;font-size:12px;color:#475569;">${esc(h)}</th>`).join('');
  const tr = rows.map((cells) => `<tr>${cells.map((c) => `<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;font-size:13px;color:#0f172a;">${c}</td>`).join('')}</tr>`).join('');
  return `<table cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;margin:6px 0 18px;"><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table>`;
}

function kpi(label, value, color) {
  return `<td style="padding:10px 12px;background:#f8fafc;border-radius:8px;text-align:center;">
    <div style="font-size:22px;font-weight:800;color:${color};">${esc(value)}</div>
    <div style="font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.5px;">${esc(label)}</div>
  </td>`;
}

// Constrói { subject, html, text } a partir dos dados de loadWeeklyData.
function buildWeeklyReportEmail(data) {
  const { portal, range, totals, byDay, checkins, byLocality, byMotivo, lunches } = data;
  const agendados = int(totals.agendados);
  const realizados = int(totals.realizados);
  const naoRealizados = int(totals.nao_realizados);
  const km = Math.round(Number(totals.km) || 0);
  const taxa = agendados ? Math.round((realizados / agendados) * 100) : 0;

  const checkinByDate = new Map(checkins.map((c) => [c.date, c]));
  const lunchByDate = new Map(lunches.map((l) => [l.date, l]));
  // Dias com serviços desde que os almoços começaram a ser confirmados
  const workDays = byDay.map((d) => d.date).filter((d) => d >= LUNCH_START);

  const dayRows = byDay.map((d) => {
    const c = checkinByDate.get(d.date);
    const l = lunchByDate.get(d.date);
    return [
      `${esc(weekday(d.date))} ${esc(dm(d.date))}`,
      esc(int(d.total)),
      esc(int(d.realizados)),
      esc(int(d.nao_realizados)),
      esc(Math.round(Number(d.km) || 0)),
      c ? `${esc(lisbonTime(c.checkin_at) || '—')} – ${esc(lisbonTime(c.checkout_at) || '—')}` : '—',
      c ? esc(fmtHours(hoursBetween(c.checkin_at, c.checkout_at))) : '—',
      l ? `${esc(lisbonTime(l.confirmed_at))} · ${esc(l.locality)}`
        : d.date < LUNCH_START ? '—' : '<span style="color:#b45309;">não confirmado</span>',
    ];
  });

  const lunchRows = lunches.map((l) => {
    const delay = lunchDelayMinutes(l.suggested_time, l.confirmed_at);
    const sameDay = lisbonDate(l.confirmed_at) === l.date;
    const check = lunchLocalityCheck(l.locality, l.before_locality, l.after_locality);
    const mark = check === 'ok'
      ? '<span style="color:#15803d;font-weight:700;">✓</span> '
      : check === 'diferente' ? '<span style="color:#b45309;font-weight:700;">⚠️</span> ' : '';
    return [
      `${esc(weekday(l.date))} ${esc(dm(l.date))}`,
      esc(l.suggested_time || '—'),
      sameDay
        ? esc(lisbonTime(l.confirmed_at))
        : `<span style="color:#b45309;">${esc(lisbonTime(l.confirmed_at))} (a ${esc(dm(lisbonDate(l.confirmed_at)))})</span>`,
      delay == null || !sameDay ? '—' : esc(formatLunchDiff(delay)),
      `<span style="color:#64748b;">${esc(l.before_locality || '—')}</span>`,
      check === 'diferente'
        ? `${mark}<span style="color:#b45309;font-weight:700;">${esc(l.locality)}</span>`
        : `${mark}<strong>${esc(l.locality)}</strong>`,
      `<span style="color:#64748b;">${esc(l.after_locality || '—')}</span>`,
      esc(l.confirmed_by_name || '—'),
    ];
  });
  const lunchesMissing = workDays.filter((d) => !lunchByDate.has(d));
  const lunchChecks = lunches.map((l) => lunchLocalityCheck(l.locality, l.before_locality, l.after_locality)).filter(Boolean);
  const lunchMatches = lunchChecks.filter((c) => c === 'ok').length;

  const title = `Relatório semanal — ${portal.name}`;
  const period = `${dm(range.from)} a ${dm(range.to)}`;
  const subject = `${title} (${period})`;

  const html = `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;">
<div style="max-width:720px;margin:0 auto;padding:20px;">
  <div style="background:#0b2d64;color:#fff;border-radius:12px 12px 0 0;padding:18px 22px;">
    <div style="font-size:11px;letter-spacing:1.5px;text-transform:uppercase;opacity:.75;">ExpressGlass — EG Agenda</div>
    <div style="font-size:20px;font-weight:800;margin-top:4px;">${esc(title)}</div>
    <div style="font-size:13px;opacity:.85;margin-top:2px;">Semana de ${esc(period)}</div>
  </div>
  <div style="background:#fff;border-radius:0 0 12px 12px;padding:20px 22px;">
    <h2 style="font-size:15px;color:#0b2d64;margin:0 0 10px;">Atividade da semana</h2>
    <table cellspacing="6" cellpadding="0" style="width:100%;margin:0 0 14px;"><tr>
      ${kpi('Agendados', agendados, '#0b2d64')}
      ${kpi('Realizados', realizados, '#16a34a')}
      ${kpi('Não realizados', naoRealizados, '#dc2626')}
      ${kpi('Taxa', `${taxa}%`, '#2563eb')}
      ${kpi('Km', km, '#475569')}
    </tr></table>

    <h3 style="font-size:13px;color:#334155;margin:14px 0 0;">Por dia</h3>
    ${table(['Dia', 'Serv.', 'Realiz.', 'Não real.', 'Km', 'Entrada – Saída', 'Horas', 'Almoço'], dayRows, 'Sem serviços nesta semana.')}

    <h3 style="font-size:13px;color:#334155;margin:14px 0 0;">Por localidade</h3>
    ${table(['Localidade', 'Serviços', 'Realizados'], byLocality.map((r) => [esc(r.locality), esc(int(r.total)), esc(int(r.realizados))]), 'Sem serviços nesta semana.')}

    ${byMotivo.length ? `<h3 style="font-size:13px;color:#334155;margin:14px 0 0;">Motivos de não realização</h3>
    ${table(['Motivo', 'Serviços'], byMotivo.map((r) => [esc(r.motivo), esc(int(r.total))]), '')}` : ''}

    <h2 style="font-size:15px;color:#0b2d64;margin:22px 0 4px;">Almoços</h2>
    <p style="margin:0 0 4px;font-size:13px;color:#475569;">${lunches.length} confirmado(s)${workDays.length ? ` em ${workDays.length} dia(s) com serviços` : ''}.${lunchesMissing.length ? ` Sem confirmação: ${esc(lunchesMissing.map((d) => `${weekday(d)} ${dm(d)}`).join(', '))}.` : ''}${lunchChecks.length ? ` Local bate com a rota em ${lunchMatches} de ${lunchChecks.length}.` : ''}</p>
    ${table(['Dia', 'Sugerido', 'Confirmado', 'Diferença', 'Antes', 'Almoço', 'Depois', 'Por'], lunchRows, 'Nenhum almoço confirmado nesta semana.')}
    ${lunchRows.length ? '<p style="margin:-10px 0 14px;font-size:11px;color:#64748b;">Antes / Depois: localidade do serviço antes e do serviço a seguir ao almoço. ✓ o local do almoço é uma delas; ⚠️ não é nenhuma.</p>' : ''}

    <p style="margin:18px 0 0;font-size:11px;color:#94a3b8;">Email automático da EG Agenda. Para mudar quem recebe, editar o portal no painel de administração.</p>
  </div>
</div></body></html>`;

  const text = [
    subject,
    '',
    `Agendados: ${agendados} · Realizados: ${realizados} · Não realizados: ${naoRealizados} · Taxa: ${taxa}% · Km: ${km}`,
    '',
    'Almoços:',
    ...(lunches.length
      ? lunches.map((l) => `- ${weekday(l.date)} ${dm(l.date)}: ${lisbonTime(l.confirmed_at)} em ${l.locality}${l.suggested_time ? ` (sugerido ${l.suggested_time})` : ''}`)
      : ['- nenhum confirmado']),
  ].join('\n');

  return { subject, html, text };
}

// Envia o relatório de um portal. `to` substitui os destinatários do portal
// (envio de teste). Regista sempre o resultado em weekly_report_log.
async function sendWeeklyReport(pool, { portalId, from, to: dateTo, recipients, manual = false, deps = {} }) {
  await pool.query(LOG_SQL);
  const data = await loadWeeklyData(pool, portalId, from, dateTo);
  if (!data) return { sent: false, error: 'Portal não encontrado' };
  const list = recipients && recipients.length ? recipients : (data.portal.report_emails || []);
  if (!list.length) return { sent: false, error: 'Portal sem emails de relatório', skipped: true };

  const email = buildWeeklyReportEmail(data);
  const result = await sendTransactionalEmail({ to: list, subject: email.subject, html: email.html, text: email.text }, deps);
  await pool.query(
    `INSERT INTO weekly_report_log (portal_id, week_start, recipients, sent, error, manual)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [portalId, from, list, !!result.sent, result.sent ? null : (result.error || 'falhou'), manual]
  );
  return { sent: !!result.sent, error: result.sent ? null : result.error, recipients: list };
}

// Já foi enviado (automaticamente) o relatório desta semana para o portal?
async function alreadySent(pool, portalId, from) {
  await pool.query(LOG_SQL);
  const { rows } = await pool.query(
    'SELECT 1 FROM weekly_report_log WHERE portal_id = $1 AND week_start = $2 AND sent AND NOT manual LIMIT 1',
    [portalId, from]
  );
  return rows.length > 0;
}

module.exports = {
  loadWeeklyData,
  buildWeeklyReportEmail,
  sendWeeklyReport,
  alreadySent,
  lunchDelayMinutes,
};

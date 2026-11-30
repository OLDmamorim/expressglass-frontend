'use strict';

// Almoços das equipas SM: a agenda sugere a hora e a localidade (a do serviço
// antes da pausa), a equipa confirma quando almoça e o sistema guarda a hora
// da confirmação. Um registo por portal e por dia.

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS lunch_breaks (
    id SERIAL PRIMARY KEY,
    portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
    date DATE NOT NULL,
    suggested_time TEXT,
    suggested_locality TEXT,
    locality TEXT NOT NULL,
    after_appointment_id TEXT,
    confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    confirmed_by INTEGER,
    confirmed_by_name TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (portal_id, date)
  );
  ALTER TABLE portals ADD COLUMN IF NOT EXISTS report_emails TEXT[];
  ALTER TABLE lunch_breaks ADD COLUMN IF NOT EXISTS next_appointment_id TEXT;
`;

// Localidade do serviço antes do almoço (after_appointment_id) e do serviço
// a seguir (next_appointment_id, guardado ao confirmar). Nos registos sem
// next_appointment_id, o seguinte na ordem da agenda: 1.º e 2.º serviço,
// depois a ordem da rota e a data de criação (rotas por otimizar têm todas a
// mesma ordem). Usar com "FROM lunch_breaks lb".
const LUNCH_CONTEXT_SQL = `
  LEFT JOIN LATERAL (
    SELECT a.locality FROM appointments a
     WHERE a.id::text = lb.after_appointment_id LIMIT 1
  ) antes ON true
  LEFT JOIN LATERAL (
    WITH dia AS (
      SELECT a.id::text AS id, a.locality,
             ROW_NUMBER() OVER (
               ORDER BY (a.first_of_day IS TRUE) DESC, (a.second_of_day IS TRUE) DESC,
                        a.sortindex ASC NULLS LAST, a.created_at ASC NULLS LAST, a.id ASC) AS rn
        FROM appointments a
       WHERE a.portal_id = lb.portal_id AND a.date = lb.date
         AND a.locality IS NOT NULL AND a.locality <> ''
    )
    SELECT d.locality FROM dia d
     WHERE CASE WHEN lb.next_appointment_id IS NOT NULL
                THEN d.id = lb.next_appointment_id
                ELSE d.rn > (SELECT x.rn FROM dia x WHERE x.id = lb.after_appointment_id) END
     ORDER BY d.rn
     LIMIT 1
  ) depois ON true`;

function sameLocality(a, b) {
  const n = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
  return !!n(a) && n(a) === n(b);
}

// O local do almoço bate certo com a rota? 'ok' se for a localidade do
// serviço antes ou do seguinte; 'diferente' se não for nenhuma; null sem dados.
function lunchLocalityCheck(locality, before, after) {
  if (!before && !after) return null;
  return sameLocality(locality, before) || sameLocality(locality, after) ? 'ok' : 'diferente';
}

// Primeiro dia em que as equipas confirmam almoços: os dias antes não contam
// como "não confirmado".
const LUNCH_START = '2026-11-30';

// Diferença entre a hora sugerida e a confirmada: "+12 min", "+3h24", "−1h".
function formatLunchDiff(min) {
  if (min == null || !Number.isFinite(min)) return '—';
  const sign = min > 0 ? '+' : min < 0 ? '−' : '';
  const abs = Math.abs(Math.round(min));
  if (abs < 60) return `${sign}${abs} min`;
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sign}${h}h${m ? String(m).padStart(2, '0') : ''}`;
}

let schemaReady = null;
function ensureSchema(pool) {
  if (!schemaReady) {
    schemaReady = pool.query(SCHEMA_SQL).catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}

const ISO_DATE_RX = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RX = /^([01]\d|2[0-3]):[0-5]\d$/;
const EMAIL_RX = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

function isIsoDate(value) {
  if (!ISO_DATE_RX.test(String(value || ''))) return false;
  const d = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// "  vila   verde " -> "Vila Verde"; mantém "de/da/do/das/dos/e" em minúsculas.
function normalizeLocality(value) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!clean) return '';
  const small = new Set(['de', 'da', 'do', 'das', 'dos', 'e']);
  return clean
    .toLocaleLowerCase('pt-PT')
    .split(' ')
    .map((word, i) => {
      if (i > 0 && small.has(word)) return word;
      return word
        .split('-')
        .map((part) => part.charAt(0).toLocaleUpperCase('pt-PT') + part.slice(1))
        .join('-');
    })
    .join(' ');
}

function normalizeTime(value) {
  const v = String(value || '').trim();
  return HHMM_RX.test(v) ? v : null;
}

// Aceita lista ou texto separado por vírgulas, ponto e vírgula ou linhas.
// Devolve { emails, invalid } sem repetidos, em minúsculas.
function parseReportEmails(value) {
  const parts = Array.isArray(value) ? value : String(value || '').split(/[\s,;]+/);
  const emails = [];
  const invalid = [];
  for (const raw of parts) {
    const email = String(raw || '').trim().toLowerCase();
    if (!email) continue;
    if (!EMAIL_RX.test(email) || email.length > 200) invalid.push(email);
    else if (!emails.includes(email)) emails.push(email);
  }
  return { emails, invalid };
}

// O mesmo critério do appointments.js: admin pode tudo; coordenador e
// comercial só os portais que gerem (consulta = só leitura); os restantes só
// o seu portal.
function resolvePortalAccess(user, requestedId, { write = false } = {}) {
  const requested = requestedId ? parseInt(requestedId, 10) || null : null;
  if (!user) return { error: 'Não autenticado', status: 401 };

  if (user.role === 'admin') {
    return requested ? { portalId: requested } : { error: 'Indique o portal', status: 400 };
  }

  if (user.role === 'coordenador' || user.role === 'coordinator' || user.role === 'comercial') {
    if (write && user.role === 'comercial') return { error: 'Sem permissão', status: 403 };
    const geridos = user.portalIds || (user.portalId ? [user.portalId] : []);
    const consulta = user.consultablePortalIds || [];
    const portalId = requested || user.portalId || geridos[0] || null;
    if (!portalId) return { error: 'Utilizador sem portal atribuído', status: 403 };
    if (geridos.includes(portalId) || portalId === user.portalId) return { portalId };
    if (consulta.includes(portalId)) {
      return write ? { error: 'Agenda de consulta — só leitura', status: 403 } : { portalId };
    }
    return { error: 'Sem acesso a esta agenda', status: 403 };
  }

  if (!user.portalId) return { error: 'Utilizador sem portal atribuído', status: 403 };
  if (requested && requested !== user.portalId) return { error: 'Sem acesso a esta agenda', status: 403 };
  return { portalId: user.portalId };
}

// Valida o corpo de uma confirmação de almoço.
function parseLunchInput(body) {
  const date = String(body?.date || '').trim();
  if (!isIsoDate(date)) return { error: 'Data inválida' };
  const locality = normalizeLocality(body?.locality);
  if (!locality) return { error: 'Indique a localidade onde almoçaram' };
  return {
    value: {
      date,
      locality,
      suggestedTime: normalizeTime(body?.suggested_time),
      suggestedLocality: normalizeLocality(body?.suggested_locality) || null,
      afterAppointmentId: body?.after_appointment_id != null && body.after_appointment_id !== ''
        ? String(body.after_appointment_id).slice(0, 40)
        : null,
      nextAppointmentId: body?.next_appointment_id != null && body.next_appointment_id !== ''
        ? String(body.next_appointment_id).slice(0, 40)
        : null,
    },
  };
}

// O relatório sai à sexta às 17h e cobre os 7 dias que acabam nessa sexta
// (de sábado a sexta), para não deixar de fora os sábados de trabalho.
// Noutro dia qualquer devolve a última semana fechada, a da sexta anterior.
function reportWeekRange(now = new Date()) {
  const iso = lisbonDate(now);
  const d = new Date(`${iso}T12:00:00Z`);
  const sinceFriday = (d.getUTCDay() - 5 + 7) % 7; // 0 = sexta
  const to = new Date(d.getTime() - sinceFriday * 86400000);
  const from = new Date(to.getTime() - 6 * 86400000);
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

// Hora atual em Lisboa (0-23), para o agendamento em UTC acertar nas 17h
// tanto no inverno como no verão.
function lisbonHour(now = new Date()) {
  return parseInt(now.toLocaleString('en-GB', { timeZone: 'Europe/Lisbon', hour: '2-digit', hour12: false }), 10) % 24;
}

function lisbonTime(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('pt-PT', { timeZone: 'Europe/Lisbon', hour: '2-digit', minute: '2-digit' });
}

function lisbonDate(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-CA', { timeZone: 'Europe/Lisbon' }); // YYYY-MM-DD
}

module.exports = {
  SCHEMA_SQL,
  LUNCH_CONTEXT_SQL,
  lunchLocalityCheck,
  LUNCH_START,
  formatLunchDiff,
  ensureSchema,
  isIsoDate,
  normalizeLocality,
  normalizeTime,
  parseReportEmails,
  resolvePortalAccess,
  parseLunchInput,
  reportWeekRange,
  lisbonHour,
  lisbonTime,
  lisbonDate,
};

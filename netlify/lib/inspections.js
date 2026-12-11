'use strict';

// Vistorias periódicas das equipas SM.
// Uma vistoria (empresa, morada, periodicidade, dia da semana, contacto) gera
// sozinha os serviços "VIST" (3 horas) na agenda do SM, sempre até
// HORIZON_DAYS à frente. generated_until guarda até onde já se gerou, para um
// serviço apagado ou mudado de dia na agenda não voltar a aparecer.

const HORIZON_DAYS = 84; // 12 semanas
const FREQUENCIES = { semanal: 'Semanal', quinzenal: 'Quinzenal', mensal: 'Mensal', bimensal: 'Bimensal', trimestral: 'Trimestral' };
// Periodicidades contadas em meses (sempre na mesma semana do mês)
const MONTH_STEP = { mensal: 1, bimensal: 2, trimestral: 3 };
const WEEKDAYS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const PERIODS = ['Manhã', 'Tarde'];
const SERVICE_CHECK_SQL = `CHECK (service IS NULL OR service IN ('PB', 'LT', 'OC', 'TETO', 'REP', 'POL', 'RV', 'OUT', 'CAL', 'RECL', 'VIST'))`;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS inspections (
    id SERIAL PRIMARY KEY,
    portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
    company TEXT NOT NULL,
    address TEXT,
    locality TEXT,
    place_id TEXT,
    frequency TEXT NOT NULL DEFAULT 'semanal',
    weekday SMALLINT NOT NULL,
    period TEXT NOT NULL DEFAULT 'Manhã',
    start_date DATE NOT NULL,
    contact_name TEXT,
    contact_phone TEXT,
    notes TEXT,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    generated_until DATE,
    created_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS inspections_portal_idx ON inspections (portal_id) WHERE active;
  ALTER TABLE appointments ADD COLUMN IF NOT EXISTS inspection_id INTEGER;
  ALTER TABLE appointments ADD COLUMN IF NOT EXISTS inspection_repairs INTEGER;
  ALTER TABLE appointments ADD COLUMN IF NOT EXISTS inspection_report TEXT;
  ALTER TABLE appointments ADD COLUMN IF NOT EXISTS inspection_cancelled BOOLEAN;
  CREATE INDEX IF NOT EXISTS appointments_inspection_idx ON appointments (inspection_id) WHERE inspection_id IS NOT NULL;
`;

let schemaReady = null;
function ensureInspectionsSchema(pool) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(SCHEMA_SQL);
      await loadColumnLimits(pool);
      // O serviço Vistoria tem de caber na regra dos tipos de serviço
      const { rows } = await pool.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'appointments_service_check'`
      );
      if (!rows[0] || !/'VIST'/.test(rows[0].def)) {
        await pool.query('ALTER TABLE appointments DROP CONSTRAINT IF EXISTS appointments_service_check');
        await pool.query(`ALTER TABLE appointments ADD CONSTRAINT appointments_service_check ${SERVICE_CHECK_SQL}`);
      }
    })().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}

// ── Datas ───────────────────────────────────────────────────────────────
function toDate(iso) { return new Date(`${String(iso).slice(0, 10)}T12:00:00Z`); }
function iso(d) { return d.toISOString().slice(0, 10); }
function addDays(isoDate, n) { return iso(new Date(toDate(isoDate).getTime() + n * 86400000)); }
function weekdayOf(isoDate) { return toDate(isoDate).getUTCDay(); }

// Data "AAAA-MM-DD" a partir do que vier da base de dados: o pg devolve as
// colunas DATE como Date (meia-noite local), não como texto.
function dateStr(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  return String(v).slice(0, 10);
}

// Primeiro dia >= isoDate que cai no dia da semana pedido
function firstOnWeekday(isoDate, weekday) {
  const diff = (weekday - weekdayOf(isoDate) + 7) % 7;
  return addDays(isoDate, diff);
}


// Dia útil seguinte (segunda a sexta): a vistoria de sexta ou de sábado só
// se pergunta na segunda.
function nextWorkday(isoDate) {
  let d = addDays(isoDate, 1);
  while ([0, 6].includes(weekdayOf(d))) d = addDays(d, 1);
  return d;
}

// Já se deve perguntar ao técnico se a vistoria desse dia foi feita?
function askConfirmation(isoDate, today) {
  return nextWorkday(isoDate) <= today;
}

// Ordem do dia no mês: 1.ª, 2.ª, 3.ª ou 4.ª (a 5.ª conta como 4.ª)
function ordinalInMonth(isoDate) {
  return Math.min(4, Math.ceil(toDate(isoDate).getUTCDate() / 7));
}

// O n-ésimo dia da semana do mês de (year, month0)
function nthWeekdayOfMonth(year, month0, weekday, n) {
  const first = iso(new Date(Date.UTC(year, month0, 1, 12)));
  return addDays(firstOnWeekday(first, weekday), (n - 1) * 7);
}

// Datas da vistoria entre from e to (inclusive). A primeira é o primeiro dia
// certo a partir da data de início; quinzenal conta de 2 em 2 semanas a partir
// dela; mensal, bimensal (2 em 2 meses) e trimestral repetem a mesma ordem
// no mês (ex.: 2.ª terça-feira).
function occurrences(insp, from, to) {
  const weekday = Number(insp.weekday);
  const first = firstOnWeekday(dateStr(insp.start_date), weekday);
  const out = [];
  if (MONTH_STEP[insp.frequency]) {
    const stepMonths = MONTH_STEP[insp.frequency];
    const n = ordinalInMonth(first);
    let y = toDate(first).getUTCFullYear();
    let m = toDate(first).getUTCMonth();
    for (let i = 0; i < 400; i++) {
      const d = nthWeekdayOfMonth(y, m, weekday, n);
      if (d > to) break;
      if (d >= first && d >= from) out.push(d);
      m += stepMonths;
      while (m > 11) { m -= 12; y += 1; }
    }
    return out;
  }
  const step = insp.frequency === 'quinzenal' ? 14 : 7;
  for (let d = first, i = 0; d <= to && i < 2000; d = addDays(d, step), i++) {
    if (d >= from) out.push(d);
  }
  return out;
}

// ── Validação do formulário ─────────────────────────────────────────────
function clean(v, max = 500) {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
}

function parseInspectionInput(body) {
  const company = clean(body.company, 200);
  if (!company) return { error: 'Indique a empresa' };
  const frequency = String(body.frequency || '').toLowerCase();
  if (!FREQUENCIES[frequency]) return { error: 'Periodicidade inválida' };
  const weekday = parseInt(body.weekday, 10);
  if (!(weekday >= 1 && weekday <= 6)) return { error: 'Escolha o dia da semana (segunda a sábado)' };
  const period = PERIODS.includes(body.period) ? body.period : 'Manhã';
  const startDate = String(body.start_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || Number.isNaN(toDate(startDate).getTime())) {
    return { error: 'Data de início inválida' };
  }
  return {
    value: {
      company,
      address: clean(body.address, 300),
      locality: clean(body.locality, 120),
      place_id: clean(body.place_id, 300),
      frequency,
      weekday,
      period,
      start_date: startDate,
      contact_name: clean(body.contact_name, 120),
      contact_phone: clean(body.contact_phone, 40),
      notes: clean(body.notes, 1000),
    },
  };
}

// Tamanho máximo de cada coluna de texto de appointments (VARCHAR(n)); lido
// uma vez da base de dados para não estourar com nomes de empresa compridos.
const colLimits = {};
async function loadColumnLimits(pool) {
  const { rows } = await pool.query(
    `SELECT column_name, character_maximum_length AS max
       FROM information_schema.columns
      WHERE table_name = 'appointments' AND character_maximum_length IS NOT NULL`
  );
  for (const r of rows) colLimits[String(r.column_name).toLowerCase()] = Number(r.max);
}

function cut(value, column, limits) {
  if (value == null) return null;
  const max = limits[column];
  const s = String(value);
  return max && s.length > max ? s.slice(0, max) : s;
}

// Campos do serviço na agenda a partir da vistoria. Na agenda a matrícula é
// "VISTORIA", o carro "Vistoria" e o cliente é o nome da empresa.
function appointmentFields(insp, limits = colLimits) {
  const contacto = [insp.contact_name, insp.contact_phone].filter(Boolean).join(' · ');
  const notes = [
    `Vistoria ${String(FREQUENCIES[insp.frequency] || '').toLowerCase()}`,
    contacto ? `Contacto: ${contacto}` : null,
    insp.notes || null,
  ].filter(Boolean).join(' — ');
  return {
    plate: cut('VISTORIA', 'plate', limits),
    car: cut('Vistoria', 'car', limits),
    client_name: cut(insp.company, 'client_name', limits),
    service: 'VIST',
    address: cut(insp.address || null, 'address', limits),
    locality: cut(insp.locality || null, 'locality', limits),
    phone: cut(insp.contact_phone || null, 'phone', limits),
    notes: cut(notes, 'notes', limits),
    period: insp.period || 'Manhã',
  };
}

// Mete na agenda as datas que faltam até ao horizonte. Devolve quantas criou.
async function generateAppointments(pool, insp, today) {
  if (!insp.active) return 0;
  const horizon = addDays(today, HORIZON_DAYS);
  const from = insp.generated_until ? addDays(dateStr(insp.generated_until), 1) : today;
  const start = from < today ? today : from;
  if (start > horizon) return 0;
  const dates = occurrences(insp, start, horizon);
  const f = appointmentFields(insp);
  for (const date of dates) {
    await pool.query(
      `INSERT INTO appointments (
         date, period, plate, car, service, locality, status, notes, address, phone,
         client_name, portal_id, inspection_id, sortIndex, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, 'NE', $7, $8, $9, $10, $11, $12,
         COALESCE((SELECT MAX(sortIndex) FROM appointments WHERE portal_id = $11 AND date = $1), 0) + 1,
         NOW(), NOW()
       )`,
      [date, f.period, f.plate, f.car, f.service, f.locality, f.notes, f.address, f.phone, f.client_name, insp.portal_id, insp.id]
    );
  }
  await pool.query('UPDATE inspections SET generated_until = $1 WHERE id = $2', [horizon, insp.id]);
  return dates.length;
}

// Tira da agenda os serviços futuros ainda por fazer de uma vistoria
async function removeFutureAppointments(pool, inspectionId, today) {
  const { rowCount } = await pool.query(
    `DELETE FROM appointments
      WHERE inspection_id = $1 AND date >= $2 AND executed IS NOT TRUE`,
    [inspectionId, today]
  );
  return rowCount || 0;
}

// Copia empresa, morada e contacto para os serviços futuros por fazer
async function refreshFutureAppointments(pool, insp, today) {
  const f = appointmentFields(insp);
  await pool.query(
    `UPDATE appointments
        SET car = $1, client_name = $2, address = $3, locality = $4, phone = $5, notes = $6, updated_at = NOW()
      WHERE inspection_id = $7 AND date >= $8 AND executed IS NOT TRUE`,
    [f.car, f.client_name, f.address, f.locality, f.phone, f.notes, insp.id, today]
  );
}

function lisbonToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon' }).format(now);
}

module.exports = {
  HORIZON_DAYS,
  FREQUENCIES,
  WEEKDAYS,
  ensureInspectionsSchema,
  occurrences,
  parseInspectionInput,
  appointmentFields,
  generateAppointments,
  removeFutureAppointments,
  refreshFutureAppointments,
  lisbonToday,
  addDays,
  dateStr,
  nextWorkday,
  askConfirmation,
};

// Agenda → Mural MyCar: quando uma equipa dá o serviço como realizado na
// agenda, todos os vidros em aberto desse pedido no mural (a mesma
// matrícula, pedidos de antes desse dia) passam a realizado, com o dia do
// agendamento. Se a equipa desfizer o "realizado", os vidros voltam ao
// estado em que estavam.
//
// Nunca lança: uma falha aqui não pode impedir a agenda de gravar.

const PLATE_SQL = (col) => `REGEXP_REPLACE(UPPER(${col}), '[^A-Z0-9]', '', 'g')`;

let schemaReady = null;
function ensureSyncColumns(db) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.query('ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS realizado_at TIMESTAMP');
      // O agendamento que o deu como realizado e o estado de antes (para desfazer)
      await db.query('ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS realizado_appt_id INTEGER');
      await db.query('ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS status_antes_agenda VARCHAR(20)');
      // N.E. dada verbalmente: conta como tendo N.E. até chegar a nota escrita
      await db.query('ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS ne_verbal_at TIMESTAMP');
      await db.query('ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS ne_verbal_by TEXT');
      // Serviço criado a partir de um agendamento (aberto no PHC, sem email)
      await db.query('ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS appt_id INTEGER');
      await db.query('ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS origem VARCHAR(30)');
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

function plainPlate(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// A coluna DATE chega do pg como Date (meia-noite local) ou já como texto
function apptDay(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const p = (n) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${p(value.getMonth() + 1)}-${p(value.getDate())}`;
  }
  const m = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function stamp(now = new Date()) {
  return now.toLocaleString('pt-PT', { timeZone: 'Europe/Lisbon' });
}

// Serviços da Mycar abertos diretamente no PHC (sem pedido por email): chegam
// à agenda pela importação, com o Segurado "MYCARCENTER - ...", mas nunca
// tinham entrada no mural. Cria-a — realizada no dia do agendamento se a
// equipa já o executou, pendente se não. Não duplica: salta se o mural já tem
// esse agendamento, a mesma FS, um pedido em aberto da matrícula ou um pedido
// da matrícula perto dessa data (o do email).
const MYCAR_CLIENT_SQL = `a.client_name::text ~* 'my\\s*car'`;
// A importação do PHC dava tudo como PB: a Ref "R001.VR-315" (artigo de
// reparação) diz que é uma reparação, seja qual for o tipo gravado.
const REPAIR_REF_SQL = `CONCAT_WS(' ', a.glass_eurocode::text, a.extra::text) ~* '(^|[\\s"])R[0-9]+\\.VR'`;
const SERVICE_LABEL_SQL = `CASE WHEN ${REPAIR_REF_SQL} THEN 'Reparação' ELSE CASE a.service::text
    WHEN 'PB' THEN 'Para-brisas' WHEN 'LT' THEN 'Vidro lateral' WHEN 'OC' THEN 'Óculo traseiro'
    WHEN 'TETO' THEN 'Teto' WHEN 'REP' THEN 'Reparação' WHEN 'POL' THEN 'Polimento'
    WHEN 'RV' THEN 'Retrovisor' WHEN 'CAL' THEN 'Calibração' WHEN 'VIST' THEN 'Vistoria' ELSE NULLIF(a.service::text, '') END END`;
// Só o eurocode: o extra pode ser um JSON com o histórico todo, maior do que
// a coluna (VARCHAR 100) — e um valor grande demais fazia falhar a importação
// inteira. Primeiro glass_eurocode, senão o "eurocode" do JSON, senão o texto.
// Só um Eurocode a sério (começa por um algarismo, com o # ou * da origem):
// numa reparação a agenda traz o código de artigo do PHC ("R001.VR-315").
const EUROCODE_SQL = `(SELECT CASE WHEN ec.v ~ '^[#*]*[0-9][A-Za-z0-9]{3,29}$' THEN ec.v END
   FROM (SELECT LEFT(COALESCE(
    NULLIF(TRIM(a.glass_eurocode::text), ''),
    NULLIF(SUBSTRING(a.extra::text FROM '"eurocode"\\s*:\\s*"([^"]*)"'), ''),
    CASE WHEN a.extra::text !~ '^\\s*\\{' THEN NULLIF(TRIM(a.extra::text), '') END), 100) AS v) ec)`;
let lastAgendaImport = 0;
async function importMycarFromAgenda(db, { force = false, apptId = null } = {}) {
  // A página do cliente lê de 30 em 30 s: no máximo de 5 em 5 minutos
  if (!force && Date.now() - lastAgendaImport < 5 * 60 * 1000) return 0;
  try {
    await ensureSyncColumns(db);
    const { rows } = await db.query(`
      INSERT INTO mycar_services
        (matricula, car, descricao, eurocode, n_obra, status, email_received_at, created_at, updated_at,
         origem, appt_id, realizado_at, realizado_appt_id, historico)
      SELECT CASE WHEN ${PLATE_SQL('a.plate')} ~ '^[A-Z0-9]{6}$'
                  THEN REGEXP_REPLACE(${PLATE_SQL('a.plate')}, '^([A-Z0-9]{2})([A-Z0-9]{2})([A-Z0-9]{2})$', '\\1-\\2-\\3')
                  ELSE LEFT(UPPER(TRIM(a.plate::text)), 20) END,
             NULLIF(a.car::text, ''),
             ${SERVICE_LABEL_SQL},
             ${EUROCODE_SQL},
             LEFT(NULLIF(a.n_obra::text, ''), 50),
             CASE WHEN a.executed IS TRUE THEN 'realizado' ELSE 'pendente' END,
             COALESCE(a.created_at::timestamp, NOW()), NOW(), NOW(),
             'agenda', a.id,
             CASE WHEN a.executed IS TRUE THEN COALESCE(a.date::date, CURRENT_DATE)::timestamp + INTERVAL '12 hours' END,
             CASE WHEN a.executed IS TRUE THEN a.id END,
             '[' || to_char(NOW() AT TIME ZONE 'Europe/Lisbon', 'DD/MM/YYYY, HH24:MI:SS') ||
               '] Criado a partir da agenda (aberto no PHC sem pedido por email' ||
               COALESCE(', FS ' || NULLIF(a.n_obra::text, ''), '') || ')'
        FROM appointments a
       WHERE ${MYCAR_CLIENT_SQL}
         -- Matrículas portuguesas (6) e também as outras, como "A-002959":
         -- de 5 a 10 caracteres, com pelo menos um algarismo
         AND ${PLATE_SQL('a.plate')} ~ '^[A-Z0-9]{5,10}$'
         AND ${PLATE_SQL('a.plate')} ~ '[0-9]'
         AND COALESCE(a.created_at::timestamp, a.updated_at::timestamp) >= NOW() - INTERVAL '120 days'
         ${apptId ? 'AND a.id = $1' : ''}
         AND NOT EXISTS (
           SELECT 1 FROM mycar_services ms
            WHERE ms.appt_id = a.id OR ms.realizado_appt_id = a.id
               OR (${PLATE_SQL('ms.matricula')} = ${PLATE_SQL('a.plate')} AND (
                    ms.status IN ('pendente', 'encomendado')
                    OR (NULLIF(REGEXP_REPLACE(COALESCE(ms.n_obra, ''), '\\D', '', 'g'), '')
                        = NULLIF(REGEXP_REPLACE(COALESCE(a.n_obra::text, ''), '\\D', '', 'g'), ''))
                    OR COALESCE(ms.email_received_at, ms.created_at)
                       BETWEEN COALESCE(a.created_at::timestamp, a.updated_at::timestamp) - INTERVAL '60 days'
                           AND COALESCE(a.created_at::timestamp, a.updated_at::timestamp) + INTERVAL '30 days')))
       RETURNING matricula, status`, apptId ? [Number(apptId)] : []);
    if (!apptId) lastAgendaImport = Date.now();
    if (rows.length) console.log(`🚗 Mural MyCar: ${rows.length} serviço(s) criados a partir da agenda (PHC)`, rows.map(r => `${r.matricula}:${r.status}`).join(', '));
    return rows.length;
  } catch (e) {
    console.warn('[mycar-sync] agenda → mural', e.message);
    return 0;
  }
}

// O agendamento passou a realizado: fecha os vidros em aberto da matrícula
async function markMycarDone(db, appt, { by = null } = {}) {
  try {
    if (!appt || !plainPlate(appt.plate)) return 0;
    await ensureSyncColumns(db);
    const note = `[${stamp()}] Realizado na agenda${by ? ` por ${by}` : ''} (${apptDay(appt.date) || 'sem data'})`;
    const { rowCount } = await db.query(
      `UPDATE mycar_services
          SET status_antes_agenda = status,
              status = 'realizado',
              realizado_at = COALESCE($2::date, CURRENT_DATE)::timestamp + INTERVAL '12 hours',
              realizado_appt_id = $3,
              n_obra = COALESCE(n_obra, NULLIF($4, '')),
              historico = COALESCE(NULLIF(historico, '') || E'\\n', '') || $5,
              updated_at = NOW()
        WHERE ${PLATE_SQL('matricula')} = $1
          AND status IN ('pendente', 'encomendado')
          AND COALESCE(email_received_at, created_at)::date <= COALESCE($2::date, CURRENT_DATE)`,
      [plainPlate(appt.plate), apptDay(appt.date), Number(appt.id) || null,
       appt.n_obra ? String(appt.n_obra) : null, note]
    );
    if (rowCount) console.log(`🚗 Mural MyCar: ${appt.plate} → realizado (${rowCount} vidro(s))`);
    // Nada em aberto no mural: se for da Mycar (aberto no PHC), cria-o já realizado
    if (!rowCount && appt.id) return importMycarFromAgenda(db, { force: true, apptId: appt.id });
    return rowCount;
  } catch (e) {
    console.warn('[mycar-sync] realizado', e.message);
    return 0;
  }
}

// O "realizado" foi desfeito na agenda: os vidros que ele fechou voltam atrás
async function undoMycarDone(db, appt, { by = null } = {}) {
  try {
    if (!appt || !appt.id) return 0;
    await ensureSyncColumns(db);
    const note = `[${stamp()}] "Realizado" desfeito na agenda${by ? ` por ${by}` : ''}`;
    const { rowCount } = await db.query(
      `UPDATE mycar_services
          SET status = COALESCE(status_antes_agenda, 'pendente'),
              realizado_at = NULL,
              realizado_appt_id = NULL,
              status_antes_agenda = NULL,
              historico = COALESCE(NULLIF(historico, '') || E'\\n', '') || $2,
              updated_at = NOW()
        WHERE realizado_appt_id = $1 AND status = 'realizado'`,
      [Number(appt.id), note]
    );
    return rowCount;
  } catch (e) {
    console.warn('[mycar-sync] desfazer', e.message);
    return 0;
  }
}

// Chamado depois de gravar um agendamento: decide pela mudança de "executed"
async function syncMycarFromAppointment(db, before, after, opts) {
  const was = before && before.executed === true;
  const is = after && after.executed === true;
  if (is && !was) return markMycarDone(db, after, opts);
  if (was && !is) return undoMycarDone(db, after || before, opts);
  return 0;
}

// Uma vez por arranque: os pedidos em aberto cuja matrícula a agenda já deu
// como realizada (num dia igual ou depois do pedido) ficam realizados.
let backfillDone = false;
async function backfillMycarFromAgenda(db) {
  if (backfillDone) return 0;
  try {
    await ensureSyncColumns(db);
    const { rowCount } = await db.query(`
      UPDATE mycar_services ms
         SET status_antes_agenda = ms.status,
             status = 'realizado',
             realizado_at = done.date::timestamp + INTERVAL '12 hours',
             realizado_appt_id = done.id,
             historico = COALESCE(NULLIF(ms.historico, '') || E'\\n', '') ||
                         '[' || to_char(NOW() AT TIME ZONE 'Europe/Lisbon', 'DD/MM/YYYY, HH24:MI:SS') ||
                         '] Realizado na agenda (' || to_char(done.date, 'YYYY-MM-DD') || ')',
             updated_at = NOW()
        FROM (
          SELECT open.id AS service_id, first_done.id, first_done.date
            FROM mycar_services open
            JOIN LATERAL (
              SELECT a.id, a.date FROM appointments a
               WHERE a.executed IS TRUE
                 AND ${PLATE_SQL('a.plate')} = ${PLATE_SQL('open.matricula')}
                 AND a.date >= COALESCE(open.email_received_at, open.created_at)::date
               ORDER BY a.date LIMIT 1
            ) first_done ON true
           WHERE open.status IN ('pendente', 'encomendado')
        ) done
       WHERE ms.id = done.service_id`);
    backfillDone = true;
    if (rowCount) console.log(`🚗 Mural MyCar: ${rowCount} vidro(s) acertados com a agenda`);
    return rowCount;
  } catch (e) {
    console.warn('[mycar-sync] acerto', e.message);
    return 0;
  }
}

module.exports = { syncMycarFromAppointment, markMycarDone, undoMycarDone, backfillMycarFromAgenda, importMycarFromAgenda, ensureSyncColumns, plainPlate, apptDay };

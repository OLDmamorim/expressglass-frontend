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

module.exports = { syncMycarFromAppointment, markMycarDone, undoMycarDone, backfillMycarFromAgenda, ensureSyncColumns, plainPlate, apptDay };

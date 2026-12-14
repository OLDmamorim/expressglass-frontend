'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { syncMycarFromAppointment, apptDay, plainPlate } = require('../netlify/lib/mycar-sync');

function fakeDb() {
  const calls = [];
  return {
    calls,
    query(sql, params) {
      calls.push({ sql, params });
      return Promise.resolve({ rowCount: /SET status_antes_agenda = status/.test(sql) ? 2 : 1, rows: [] });
    },
  };
}

test('o dia do agendamento sai certo de Date ou de texto', () => {
  assert.equal(apptDay(new Date(2026, 11, 2)), '2026-12-02');
  assert.equal(apptDay('2026-12-02T00:00:00.000Z'), '2026-12-02');
  assert.equal(apptDay(null), null);
  assert.equal(plainPlate('br-04 qa'), 'BR04QA');
});

test('ao passar a realizado na agenda, fecha todos os vidros em aberto da matrícula', async () => {
  const db = fakeDb();
  const n = await syncMycarFromAppointment(db,
    { id: 9, plate: 'BR-04-QA', executed: null },
    { id: 9, plate: 'BR-04-QA', executed: true, date: new Date(2026, 11, 2), n_obra: '18233' },
    { by: 'mycar1' });
  assert.equal(n, 2);
  const update = db.calls.find(c => /SET status_antes_agenda = status/.test(c.sql));
  assert.ok(update);
  assert.match(update.sql, /status IN \('pendente', 'encomendado'\)/);
  assert.deepEqual(update.params.slice(0, 4), ['BR04QA', '2026-12-02', 9, '18233']);
  assert.match(update.params[4], /Realizado na agenda por mycar1 \(2026-12-02\)/);
});

test('desfazer o realizado na agenda devolve os vidros ao estado anterior', async () => {
  const db = fakeDb();
  await syncMycarFromAppointment(db, { id: 9, plate: 'BR-04-QA', executed: true }, { id: 9, plate: 'BR-04-QA', executed: false });
  const undo = db.calls.find(c => /realizado_appt_id = \$1/.test(c.sql));
  assert.ok(undo);
  assert.equal(undo.params[0], 9);
});

test('gravar sem mudar o realizado não mexe no mural', async () => {
  const db = fakeDb();
  assert.equal(await syncMycarFromAppointment(db, { id: 1, plate: 'AA-11-BB', executed: true }, { id: 1, plate: 'AA-11-BB', executed: true }), 0);
  assert.equal(await syncMycarFromAppointment(db, { id: 1, plate: 'AA-11-BB', executed: null }, { id: 1, plate: 'AA-11-BB', executed: false }), 0);
  assert.equal(db.calls.length, 0);
});

test('realizado na agenda sem nada em aberto no mural: cria o serviço Mycar aberto no PHC', async () => {
  const calls = [];
  const db = {
    query(sql, params) {
      calls.push({ sql, params });
      if (/SET status_antes_agenda = status/.test(sql)) return Promise.resolve({ rowCount: 0, rows: [] });
      if (/INSERT INTO mycar_services/.test(sql)) return Promise.resolve({ rowCount: 1, rows: [{ matricula: 'BI-72-QD', status: 'realizado' }] });
      return Promise.resolve({ rowCount: 0, rows: [] });
    },
  };
  const n = await syncMycarFromAppointment(db, { id: 77, plate: 'BI72QD', executed: false }, { id: 77, plate: 'BI72QD', executed: true, date: '2026-12-02' });
  assert.equal(n, 1);
  const insert = calls.find(c => /INSERT INTO mycar_services/.test(c.sql));
  assert.ok(insert, 'cria a entrada no mural');
  assert.match(insert.sql, /client_name::text ~\* 'my\\s\*car'/); // só agendamentos da Mycar
  assert.match(insert.sql, /AND a\.id = \$1/);
  assert.deepEqual(insert.params, [77]);
  // O extra pode trazer o histórico todo: só o eurocode, cortado ao tamanho da coluna
  assert.doesNotMatch(insert.sql, /NULLIF\(a\.extra::text, ''\),/);
  assert.match(insert.sql, /"eurocode"/);
  assert.match(insert.sql, /, 100\)/);
  // Matrículas fora do formato português (A-002959) também entram
  assert.match(insert.sql, /\{5,10\}/);
  assert.doesNotMatch(insert.sql, /AND REGEXP_REPLACE\(UPPER\(a\.plate\), '\[\^A-Z0-9\]', '', 'g'\) ~ '\^\[A-Z0-9\]\{6\}\$'/);
});

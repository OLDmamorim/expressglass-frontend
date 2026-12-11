'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  occurrences, parseInspectionInput, appointmentFields, generateAppointments, addDays,
} = require('../netlify/lib/inspections');

test('semanal: todas as terças a partir da data de início', () => {
  // 10/12/2026 é quinta; a primeira terça é 15/12
  const d = occurrences({ frequency: 'semanal', weekday: 2, start_date: '2026-12-10' }, '2026-12-10', '2027-01-05');
  assert.deepEqual(d, ['2026-12-15', '2026-12-22', '2026-12-29', '2027-01-05']);
});

test('quinzenal: de duas em duas semanas a contar da primeira', () => {
  const d = occurrences({ frequency: 'quinzenal', weekday: 4, start_date: '2026-12-10' }, '2026-12-20', '2027-01-31');
  // 10/12 (quinta) é a primeira; depois 24/12, 07/01, 21/01
  assert.deepEqual(d, ['2026-12-24', '2027-01-07', '2027-01-21']);
});

test('mensal: a mesma semana do mês (2.ª quinta-feira)', () => {
  const d = occurrences({ frequency: 'mensal', weekday: 4, start_date: '2026-12-10' }, '2026-12-01', '2027-03-31');
  assert.deepEqual(d, ['2026-12-10', '2027-01-14', '2027-02-11', '2027-03-11']);
});

test('mensal: a 5.ª semana conta como 4.ª, para existir em todos os meses', () => {
  // 29/12/2026 é a 5.ª terça de dezembro
  const d = occurrences({ frequency: 'mensal', weekday: 2, start_date: '2026-12-29' }, '2026-12-01', '2027-02-28');
  assert.deepEqual(d, ['2027-01-26', '2027-02-23']);
});

test('o formulário exige empresa, periodicidade e dia útil', () => {
  assert.equal(parseInspectionInput({}).error, 'Indique a empresa');
  assert.equal(parseInspectionInput({ company: 'X', frequency: 'anual', weekday: 1, start_date: '2026-12-10' }).error, 'Periodicidade inválida');
  assert.match(parseInspectionInput({ company: 'X', frequency: 'semanal', weekday: 0, start_date: '2026-12-10' }).error, /dia da semana/);
  const ok = parseInspectionInput({ company: '  Auto  Minho ', frequency: 'mensal', weekday: '3', period: 'Tarde', start_date: '2026-12-10' });
  assert.equal(ok.value.company, 'Auto Minho');
  assert.equal(ok.value.weekday, 3);
  assert.equal(ok.value.period, 'Tarde');
});

test('na agenda a vistoria fica com o nome do cliente e o contacto', () => {
  const f = appointmentFields({ company: 'Auto Minho', frequency: 'semanal', contact_name: 'Rui', contact_phone: '912345678', period: 'Manhã' });
  assert.equal(f.service, 'VIST');
  assert.equal(f.client_name, 'Auto Minho');
  assert.equal(f.plate, 'VISTORIA');
  assert.match(f.notes, /Contacto: Rui · 912345678/);
});

test('gera 12 semanas à frente e não volta a gerar o que já gerou', async () => {
  const inserts = [];
  const updates = [];
  const pool = {
    async query(sql, params) {
      if (/INSERT INTO appointments/.test(sql)) inserts.push(params[0]);
      if (/UPDATE inspections SET generated_until/.test(sql)) updates.push(params[0]);
      return { rows: [] };
    },
  };
  const insp = { id: 7, portal_id: 3, active: true, company: 'Auto Minho', frequency: 'semanal', weekday: 2, period: 'Manhã', start_date: '2026-12-10', generated_until: null };
  const n = await generateAppointments(pool, insp, '2026-12-10');
  assert.equal(n, 12);
  assert.equal(inserts[0], '2026-12-15');
  assert.equal(updates[0], addDays('2026-12-10', 84));
  // Na manhã seguinte só entra o que passou a caber no horizonte
  inserts.length = 0;
  const n2 = await generateAppointments(pool, { ...insp, generated_until: updates[0] }, '2026-12-11');
  assert.equal(n2, 0);
  // Desativada: nada
  assert.equal(await generateAppointments(pool, { ...insp, active: false }, '2026-12-10'), 0);
});

test('aceita as datas como vêm da base de dados (Date) e corta textos compridos', async () => {
  const { dateStr, appointmentFields } = require('../netlify/lib/inspections');
  assert.equal(dateStr(new Date(2027, 0, 9)), '2027-01-09');
  assert.equal(dateStr('2027-01-09'), '2027-01-09');
  // Como o pg devolve uma vistoria acabada de gravar: start_date é um Date
  const d = occurrences({ frequency: 'mensal', weekday: 6, start_date: new Date(2027, 0, 9) }, '2026-12-10', '2027-03-31');
  assert.deepEqual(d, ['2027-01-09', '2027-02-13', '2027-03-13']);
  const f = appointmentFields(
    { company: 'My Work Construção e Serviços Unipessoal Lda', frequency: 'mensal', period: 'Manhã' },
    { car: 30, client_name: 20 }
  );
  assert.equal(f.car, 'Vistoria');
  assert.equal(f.client_name, 'My Work Construção e');
});

test('bimensal e trimestral: a mesma semana do mês, de 2 em 2 e de 3 em 3 meses', () => {
  // 14/12/2026 é a 2.ª segunda-feira de dezembro
  const bi = occurrences({ frequency: 'bimensal', weekday: 1, start_date: '2026-12-10' }, '2026-12-01', '2027-08-31');
  assert.deepEqual(bi, ['2026-12-14', '2027-02-08', '2027-04-12', '2027-06-14', '2027-08-09']);
  const tri = occurrences({ frequency: 'trimestral', weekday: 1, start_date: '2026-12-10' }, '2026-12-01', '2027-12-31');
  assert.deepEqual(tri, ['2026-12-14', '2027-03-08', '2027-06-14', '2027-09-13', '2027-12-13']);
  assert.equal(parseInspectionInput({ company: 'X', frequency: 'trimestral', weekday: 1, start_date: '2026-12-10' }).value.frequency, 'trimestral');
});

test('a pergunta "foi feita?" aparece a partir do dia útil seguinte', () => {
  const { nextWorkday, askConfirmation } = require('../netlify/lib/inspections');
  // Quinta 10/12 → sexta 11/12; sexta 11/12 e sábado 12/12 → segunda 14/12
  assert.equal(nextWorkday('2026-12-10'), '2026-12-11');
  assert.equal(nextWorkday('2026-12-11'), '2026-12-14');
  assert.equal(nextWorkday('2026-12-12'), '2026-12-14');
  assert.equal(askConfirmation('2026-12-10', '2026-12-10'), false);
  assert.equal(askConfirmation('2026-12-10', '2026-12-11'), true);
  assert.equal(askConfirmation('2026-12-12', '2026-12-13'), false);
  assert.equal(askConfirmation('2026-12-12', '2026-12-14'), true);
});

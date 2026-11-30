'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeLocality,
  parseReportEmails,
  resolvePortalAccess,
  parseLunchInput,
  reportWeekRange,
  lisbonHour,
  lunchLocalityCheck,
  formatLunchDiff,
  isIsoDate,
} = require('../netlify/lib/lunch-breaks');
const { buildWeeklyReportEmail, lunchDelayMinutes } = require('../netlify/lib/weekly-report');

test('a localidade do almoço fica arrumada', () => {
  assert.equal(normalizeLocality('  vila   verde '), 'Vila Verde');
  assert.equal(normalizeLocality('PÓVOA DE VARZIM'), 'Póvoa de Varzim');
  assert.equal(normalizeLocality('vila nova de famalicão'), 'Vila Nova de Famalicão');
  assert.equal(normalizeLocality('   '), '');
});

test('os emails do relatório aceitam vírgulas, ponto e vírgula e linhas', () => {
  const r = parseReportEmails('A@expressglass.pt; b@expressglass.pt\nb@expressglass.pt, errado');
  assert.deepEqual(r.emails, ['a@expressglass.pt', 'b@expressglass.pt']);
  assert.deepEqual(r.invalid, ['errado']);
  assert.deepEqual(parseReportEmails('').emails, []);
  assert.deepEqual(parseReportEmails(['x@y.pt']).emails, ['x@y.pt']);
});

test('quem pode ver e confirmar almoços de cada portal', () => {
  assert.equal(resolvePortalAccess({ role: 'user', portalId: 3 }, null).portalId, 3);
  assert.equal(resolvePortalAccess({ role: 'user', portalId: 3 }, 4).status, 403);
  assert.equal(resolvePortalAccess({ role: 'admin' }, 7).portalId, 7);
  assert.equal(resolvePortalAccess({ role: 'admin' }, null).status, 400);
  const coord = { role: 'coordenador', portalIds: [1, 2], consultablePortalIds: [9] };
  assert.equal(resolvePortalAccess(coord, 2, { write: true }).portalId, 2);
  assert.equal(resolvePortalAccess(coord, 9).portalId, 9);
  assert.equal(resolvePortalAccess(coord, 9, { write: true }).status, 403);
  assert.equal(resolvePortalAccess(coord, 5).status, 403);
  assert.equal(resolvePortalAccess({ role: 'comercial', portalIds: [1] }, 1, { write: true }).status, 403);
});

test('a confirmação exige data válida e localidade', () => {
  assert.equal(parseLunchInput({ date: '2026-02-30', locality: 'Braga' }).error, 'Data inválida');
  assert.match(parseLunchInput({ date: '2026-11-30', locality: ' ' }).error, /localidade/);
  const ok = parseLunchInput({ date: '2026-11-30', locality: 'braga', suggested_time: '12:45', suggested_locality: 'braga', after_appointment_id: 812, next_appointment_id: 813 });
  assert.deepEqual(ok.value, {
    date: '2026-11-30', locality: 'Braga', suggestedTime: '12:45', suggestedLocality: 'Braga', afterAppointmentId: '812', nextAppointmentId: '813',
  });
  assert.equal(parseLunchInput({ date: '2026-11-30', locality: 'Braga' }).value.nextAppointmentId, null);
});

test('o local do almoço bate certo se for o do serviço antes ou depois', () => {
  assert.equal(lunchLocalityCheck('Barcelos', 'Barcelos', 'Esposende'), 'ok');
  assert.equal(lunchLocalityCheck('Esposende', 'Barcelos', 'Esposende'), 'ok');
  assert.equal(lunchLocalityCheck('Famalicão', 'famalicao', null), 'ok');
  assert.equal(lunchLocalityCheck('Braga', 'Barcelos', 'Esposende'), 'diferente');
  assert.equal(lunchLocalityCheck('Braga', null, null), null);
  assert.equal(parseLunchInput({ date: '2026-11-30', locality: 'Braga', suggested_time: '25:00' }).value.suggestedTime, null);
});

test('o relatório de sexta cobre de sábado a essa sexta', () => {
  // Sexta 4/12 às 17h: sábado 28/11 a sexta 4/12
  assert.deepEqual(reportWeekRange(new Date('2026-12-04T17:00:00Z')), { from: '2026-11-28', to: '2026-12-04' });
  // Noutro dia, a última semana fechada (a da sexta anterior)
  assert.deepEqual(reportWeekRange(new Date('2026-12-07T09:00:00Z')), { from: '2026-11-28', to: '2026-12-04' });
  assert.deepEqual(reportWeekRange(new Date('2026-12-03T09:00:00Z')), { from: '2026-11-21', to: '2026-11-27' });
  assert.equal(isIsoDate('2026-11-31'), false);
});

test('o envio acerta nas 17h de Lisboa no inverno e no verão', () => {
  assert.equal(lisbonHour(new Date('2026-12-04T17:00:00Z')), 17); // inverno: UTC
  assert.equal(lisbonHour(new Date('2026-12-04T16:00:00Z')), 16);
  assert.equal(lisbonHour(new Date('2026-07-03T16:00:00Z')), 17); // verão: UTC+1
  assert.equal(lisbonHour(new Date('2026-07-03T17:00:00Z')), 18);
});

test('diferença entre a hora sugerida e a confirmada (hora de Lisboa)', () => {
  assert.equal(lunchDelayMinutes('12:45', '2026-11-24T13:05:00Z'), 20); // inverno: UTC = Lisboa
  assert.equal(lunchDelayMinutes('13:00', '2026-07-14T11:50:00Z'), -10); // verão: UTC+1
  assert.equal(lunchDelayMinutes(null, '2026-07-14T11:50:00Z'), null);
});

test('o email semanal junta atividade e almoços e escapa o texto', () => {
  const email = buildWeeklyReportEmail({
    portal: { name: 'SM <Braga>' },
    range: { from: '2026-11-23', to: '2026-11-29' },
    totals: { agendados: '10', realizados: '8', nao_realizados: '1', km: '312.4' },
    byDay: [
      { date: '2026-11-24', total: '5', realizados: '4', nao_realizados: '1', km: '150' },
      { date: '2026-11-25', total: '5', realizados: '4', nao_realizados: '0', km: '160' },
    ],
    checkins: [{ date: '2026-11-24', checkin_at: '2026-11-24T08:55:00Z', checkout_at: '2026-11-24T18:10:00Z' }],
    byLocality: [{ locality: 'Braga', total: '6', realizados: '5' }],
    byMotivo: [{ motivo: 'Cliente ausente', total: '1' }],
    lunches: [{
      date: '2026-11-24', suggested_time: '12:45', suggested_locality: 'Braga', locality: 'Vila Verde',
      confirmed_at: '2026-11-24T13:05:00Z', confirmed_by_name: 'equipa1',
      before_locality: 'Braga', after_locality: 'Barcelos',
    }],
  });
  assert.equal(email.subject, 'Relatório semanal — SM <Braga> (23/11 a 29/11)');
  assert.match(email.html, /SM &lt;Braga&gt;/);
  assert.match(email.html, /80%/);
  assert.match(email.html, /Vila Verde/);
  assert.match(email.html, /<th[^>]*>Antes<\/th>/);
  assert.match(email.html, /⚠️<\/span> <span[^>]*>Vila Verde/);
  assert.match(email.html, /Local bate com a rota em 0 de 1/);
  assert.match(email.html, /\+20 min/);
  // Antes de os almoços começarem (30/11) os dias não aparecem como "não confirmado"
  assert.doesNotMatch(email.html, /Sem confirmação/);
  assert.doesNotMatch(email.html, /não confirmado/);
  assert.match(email.html, /9h15/);
  assert.match(email.text, /Terça 24\/11: 13:05 em Vila Verde/);
});

test('a diferença da hora do almoço passa a horas a partir de 60 min', () => {
  assert.equal(formatLunchDiff(20), '+20 min');
  assert.equal(formatLunchDiff(-15), '−15 min');
  assert.equal(formatLunchDiff(204), '+3h24');
  assert.equal(formatLunchDiff(60), '+1h');
  assert.equal(formatLunchDiff(-125), '−2h05');
  assert.equal(formatLunchDiff(0), '0 min');
  assert.equal(formatLunchDiff(null), '—');
});

test('depois de 30/11, os dias com serviços sem almoço contam como não confirmados', () => {
  const email = buildWeeklyReportEmail({
    portal: { name: 'Braga SM' },
    range: { from: '2026-11-28', to: '2026-12-04' },
    totals: {},
    byDay: [
      { date: '2026-11-28', total: '2', realizados: '2', nao_realizados: '0', km: '10' },
      { date: '2026-11-30', total: '5', realizados: '5', nao_realizados: '0', km: '90' },
      { date: '2026-12-01', total: '4', realizados: '4', nao_realizados: '0', km: '80' },
    ],
    checkins: [], byLocality: [], byMotivo: [],
    lunches: [{ date: '2026-11-30', suggested_time: '12:36', locality: 'Braga', confirmed_at: '2026-11-30T16:00:00Z' }],
  });
  assert.match(email.html, /1 confirmado\(s\) em 2 dia\(s\) com serviços/);
  assert.match(email.html, /Sem confirmação: Terça 01\/12\./);
  assert.match(email.html, /\+3h24/);
});

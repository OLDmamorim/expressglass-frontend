const test = require('node:test');
const assert = require('node:assert/strict');
const { analisar, conteudo, vesperaDe, seguinteDe } = require('../localidades-alerta.js');

// 2026-12-23 é quarta-feira; 2026-12-21 é segunda-feira
const s = (id, date, locality, plate = 'AA-00-0' + id) => ({ id, date, locality, plate });

test('avisa quando a localidade já teve serviço na véspera', () => {
  const novo = s(9, '2026-12-23', 'Barcelos');
  const r = analisar(novo, [s(1, '2026-12-22', 'Barcelos', 'CE-14-CS'), novo]);
  assert.equal(r.vespera.dia, '2026-12-22');
  assert.deepEqual(r.vespera.matriculas, ['CE-14-CS']);
  assert.equal(r.localidades, null);
});

test('acentos, maiúsculas e espaços não escondem a repetição', () => {
  const r = analisar(s(9, '2026-12-23', 'guimaraes '), [s(1, '2026-12-22', 'GUIMARÃES')]);
  assert.ok(r && r.vespera);
});

test('outra localidade, ou a mesma há dois dias, não avisa', () => {
  const novo = s(9, '2026-12-23', 'Barcelos');
  assert.equal(analisar(novo, [s(1, '2026-12-22', 'Esposende'), novo]), null);
  assert.equal(analisar(novo, [s(1, '2026-12-21', 'Barcelos'), novo]), null);
});

test('duas localidades no dia passam, três avisam', () => {
  const novo = s(9, '2026-12-23', 'Barcelos');
  const dois = [s(1, '2026-12-23', 'Esposende'), s(2, '2026-12-23', 'esposende'), novo];
  assert.equal(analisar(novo, dois), null);
  const r = analisar(novo, [...dois, s(3, '2026-12-23', 'Famalicão')]);
  assert.deepEqual(r.localidades, ['Esposende', 'Barcelos', 'Famalicão']);
  assert.equal(r.vespera, null);
});

test('conta o agendamento gravado mesmo que ainda não esteja na lista', () => {
  const r = analisar(s(9, '2026-12-23', 'Braga'), [s(1, '2026-12-23', 'Esposende'), s(2, '2026-12-23', 'Barcelos')]);
  assert.equal(r.localidades.length, 3);
});

test('à segunda-feira a véspera é o sábado com serviços, senão a sexta', () => {
  assert.equal(vesperaDe('2026-12-21', []), '2026-12-18');
  assert.equal(vesperaDe('2026-12-21', [s(1, '2026-12-19', 'Braga')]), '2026-12-19');
  assert.equal(vesperaDe('2027-01-01', []), '2026-12-31');
});

test('mover o próprio serviço da véspera não conta como repetição', () => {
  const novo = s(9, '2026-12-23', 'Barcelos');
  assert.equal(analisar(novo, [s(9, '2026-12-22', 'Barcelos')]), null);
});

test('sem data, sem localidade ou "Outra" não avisa', () => {
  const lista = [s(1, '2026-12-22', 'Outra'), s(2, '2026-12-22', '')];
  assert.equal(analisar(s(9, null, 'Barcelos'), lista), null);
  assert.equal(analisar(s(9, '2026-12-23', ''), lista), null);
  assert.equal(analisar(s(9, '2026-12-23', 'Outra'), lista), null);
});

test('o texto do popup não deixa passar HTML', () => {
  const r = analisar(s(9, '2026-12-23', '<b>X</b>'), [s(1, '2026-12-22', '<b>X</b>', '<img>')]);
  assert.doesNotMatch(conteudo(r), /<b>|<img>/);
});

test('avisa quando a localidade já está marcada no dia seguinte', () => {
  const novo = s(9, '2026-12-23', 'Barcelos');
  const r = analisar(novo, [s(1, '2026-12-24', 'barcelos', '74-16-EG'), novo]);
  assert.equal(r.vespera, null);
  assert.equal(r.seguinte.dia, '2026-12-24');
  assert.deepEqual(r.seguinte.matriculas, ['74-16-EG']);
  assert.match(conteudo(r), /em 2 dias seguidos/);
  assert.equal(analisar(novo, [s(1, '2026-12-25', 'Barcelos'), novo]), null);
});

test('véspera e dia seguinte juntam-se no mesmo aviso', () => {
  const r = analisar(s(9, '2026-12-23', 'Braga'), [s(1, '2026-12-22', 'Braga'), s(2, '2026-12-24', 'Braga')]);
  assert.match(conteudo(r), /em 3 dias seguidos/);
});

test('depois de sexta vem o sábado com serviços, senão a segunda', () => {
  assert.equal(seguinteDe('2026-12-18', []), '2026-12-21');
  assert.equal(seguinteDe('2026-12-18', [s(1, '2026-12-19', 'Braga')]), '2026-12-19');
  assert.equal(seguinteDe('2026-12-19', []), '2026-12-21');
});

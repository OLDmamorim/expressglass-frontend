'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  clientTokenSecret,
  allowedClientDomains,
  isAllowedClientEmail,
  generateClientPassword,
  extractWip,
  shapeClientService,
} = require('../netlify/lib/client-access');

test('só emails da Mycar se registam sozinhos', () => {
  assert.equal(isAllowedClientEmail('Joao@MyCarCenter.pt'), true);
  assert.equal(isAllowedClientEmail('ana@mycar.pt'), true);
  assert.equal(isAllowedClientEmail('ana@oficina.mycar.pt'), true);
  assert.equal(isAllowedClientEmail('ana@gmail.com'), false);
  assert.equal(isAllowedClientEmail('ana@notmycar.pt'), false);
  assert.equal(isAllowedClientEmail('mycar.pt'), false);
  assert.deepEqual(allowedClientDomains({ MYCAR_CLIENT_DOMAINS: '@a.pt, b.com' }), ['a.pt', 'b.com']);
  assert.equal(isAllowedClientEmail('x@b.com', ['a.pt', 'b.com']), true);
});

test('o token de cliente usa outro segredo', () => {
  assert.equal(clientTokenSecret('s') === 's', false);
});

test('a password gerada tem letras e números', () => {
  const p = generateClientPassword(n => Array.from({ length: n }, (_, i) => i * 37));
  assert.equal(p.length, 10);
  assert.match(p, /^[A-Za-z]/);
  assert.match(p, /\d$/);
  assert.doesNotMatch(p, /[0O1lI]/);
});

test('o cliente vê os dados do serviço e as obs do técnico, sem notas internas', () => {
  assert.equal(extractWip('WIP: 61336'), '61336');
  assert.equal(extractWip(null), null);
  const s = shapeClientService({
    id: 7, matricula: 'aa-11-bb', car: 'Golf', descricao: 'Para-brisas', valor: '245.50',
    eurocode: '#2448AGNMV', notas: 'WIP: 61336', n_obra: 'FS1234', nota_encomenda: 'NE 998',
    status: 'faturado', email_received_at: '2026-11-20T10:00:00Z', realizado_at: '2026-11-27T15:00:00Z',
    email_body: 'segredo', historico: 'interno', obs_tecnico: '  Vidro com risco de fábrica  ',
  });
  assert.deepEqual(s, {
    id: 7, matricula: 'AA-11-BB', viatura: 'Golf', servico: 'Para-brisas', cotacao: 245.5,
    eurocode: '#2448AGNMV', wip: '61336', fs: '1234', ne: 'NE 998', ne_verbal: false,
    aberto_em: '2026-11-20', realizado_em: '2026-11-27', agendado_para: null,
    estado: 'realizado', estado_label: 'Realizado', obs: 'Vidro com risco de fábrica',
  });
  const p = shapeClientService({ id: 8, matricula: 'CC-22-DD', status: 'encomendado', created_at: '2026-12-01T23:30:00Z', agendado_para: '2026-12-03' });
  assert.equal(p.estado, 'encomendado');
  assert.equal(p.estado_label, 'Vidro encomendado');
  assert.equal(p.realizado_em, null);
  assert.equal(p.agendado_para, '2026-12-03');
  assert.equal(p.aberto_em, '2026-12-01'); // 23:30 UTC ainda é dia 1 em Lisboa (inverno)
  assert.equal(p.cotacao, null);
  assert.equal(p.obs, null);
});

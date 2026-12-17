const test = require('node:test');
const assert = require('node:assert/strict');
const { ORCAMENTO_ROLE, isOrcamento, todasAsAgendas } = require('../netlify/lib/orcamento');

test('reconhece o perfil Orçamento', () => {
  assert.equal(ORCAMENTO_ROLE, 'orcamento');
  assert.equal(isOrcamento({ role: 'orcamento' }), true);
  assert.equal(isOrcamento({ role: 'coordenador' }), false);
  assert.equal(isOrcamento(null), false);
});

test('o Orçamento recebe todas as agendas, no formato da sessão', async () => {
  const pool = {
    query: async (sql) => {
      assert.match(sql, /FROM portals/);
      assert.doesNotMatch(sql, /WHERE/); // todas, sem filtro
      return { rows: [
        { id: 1, name: 'Braga SM', departure_address: 'Braga', localities: { Braga: '#f00' }, portal_type: 'sm', vehicle_plate: 'AA-00-AA' },
        { id: 2, name: 'Guimarães', departure_address: 'Guimarães', localities: null, portal_type: null, vehicle_plate: null },
      ] };
    },
  };
  const agendas = await todasAsAgendas(pool);
  assert.equal(agendas.length, 2);
  assert.deepEqual(agendas[0], { id: 1, name: 'Braga SM', departureAddress: 'Braga', localities: { Braga: '#f00' }, portalType: 'sm', vehiclePlate: 'AA-00-AA' });
  assert.equal(agendas[1].portalType, 'sm');
  assert.equal(agendas[1].vehiclePlate, null);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planGestoresImport } = require('../netlify/lib/report-recipients');

const lojas = [
  { lojaId: 180011, nome: 'Braga SM', origem: 'loja_principal', gestores: [{ nome: 'Ana', email: 'Ana@EG.pt' }] },
  { lojaId: 60002, nome: 'Barcelos', origem: 'direta', gestores: [{ nome: 'Rui', email: 'rui@eg.pt' }, { nome: 'Ana', email: 'ana@eg.pt' }] },
  { lojaId: 60003, nome: 'Vila Verde', origem: null, gestores: [] },
];

test('os gestores da loja juntam-se aos responsáveis que o portal já tem', () => {
  const [braga, barcelos] = planGestoresImport([
    { id: 3, name: 'Braga SM', powering_loja_id: 180011, report_emails: [] },
    { id: 1, name: 'Barcelos', powering_loja_id: 60002, report_emails: ['chefe@eg.pt', 'rui@eg.pt'] },
  ], lojas);
  assert.deepEqual(braga.propostos, ['ana@eg.pt']);
  assert.equal(braga.alterado, true);
  assert.equal(braga.origem, 'loja_principal');
  assert.deepEqual(barcelos.propostos, ['chefe@eg.pt', 'rui@eg.pt', 'ana@eg.pt']);
});

test('sem nada novo, o portal não é alterado e fica dito porquê', () => {
  const plan = planGestoresImport([
    { id: 1, name: 'Barcelos', powering_loja_id: 60002, report_emails: ['rui@eg.pt', 'ana@eg.pt'] },
    { id: 2, name: 'Vila Verde', powering_loja_id: 60003, report_emails: [] },
    { id: 4, name: 'Recalibra', powering_loja_id: null, report_emails: [] },
    { id: 5, name: 'Antiga', powering_loja_id: 999, report_emails: [] },
  ], lojas);
  assert.equal(plan[0].alterado, false);
  assert.equal(plan[0].motivo, null);
  assert.match(plan[1].motivo, /sem gestor/);
  assert.match(plan[2].motivo, /sem loja PoweringEG/);
  assert.match(plan[3].motivo, /não encontrada/);
  assert.equal(plan.slice(1).every((p) => !p.alterado), true);
});

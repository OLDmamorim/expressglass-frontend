// Perfil "Orçamento": acesso a todas as agendas para marcar serviços. Os
// agendamentos que cria ficam marcados (created_by_role = 'orcamento') para
// as equipas verem no cartão quem os marcou.
//
// A lista de agendas fica na sessão (como nos coordenadores): uma agenda
// criada depois do login só aparece ao voltar a entrar.

const ORCAMENTO_ROLE = 'orcamento';

function isOrcamento(user) {
  return !!user && user.role === ORCAMENTO_ROLE;
}

async function todasAsAgendas(pool) {
  const { rows } = await pool.query(`
    SELECT id, name, departure_address, localities, portal_type, vehicle_plate
      FROM portals
     ORDER BY name`);
  return rows.map(p => ({
    id: p.id,
    name: p.name,
    departureAddress: p.departure_address,
    localities: p.localities,
    portalType: p.portal_type || 'sm',
    vehiclePlate: p.vehicle_plate || null,
  }));
}

module.exports = { ORCAMENTO_ROLE, isOrcamento, todasAsAgendas };

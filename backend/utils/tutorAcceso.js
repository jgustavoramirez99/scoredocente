const db = require('../db');

// Salones (ids) que tiene asignados una cuenta de tutor.
async function salonesDeTutor(usuarioId) {
  const r = await db.query('SELECT salon_id FROM tutor_salones WHERE usuario_id = $1', [usuarioId]);
  return r.rows.map(f => Number(f.salon_id));
}

module.exports = { salonesDeTutor };

const express = require('express');
const router = express.Router();
const db = require('../db');
const { verificarToken } = require('./auth');

// Historial de actividad: sesiones (inicios, cierres, intentos fallidos) + lo que hizo cada persona durante la sesión.
// Solo el Gerente General puede verlo (contiene IP y dispositivos).
function soloDirector(req, res, next) {
  if (req.usuario.rol !== 'director') return res.status(403).json({ error: 'Solo el Gerente General puede ver el historial de actividad' });
  next();
}

const LIMITE = 300;
const ESTADOS = ['en_linea', 'cerrada', 'sin_cierre', 'inactividad', 'fallido'];

// GET /api/actividad?buscar=&desde=&hasta=&rol=&estado=
router.get('/', verificarToken, soloDirector, async (req, res) => {
  try {
    const { buscar, desde, hasta, rol, estado } = req.query;
    const params = [];
    const where = [];
    const FECHA = /^\d{4}-\d{2}-\d{2}$/;
    if (buscar) { params.push('%' + String(buscar).trim().slice(0, 80) + '%'); where.push(`(s.usuario_nombre ILIKE $${params.length} OR s.email ILIKE $${params.length})`); }
    if (desde && FECHA.test(desde)) { params.push(desde); where.push(`s.inicio >= (($${params.length})::date)::timestamp AT TIME ZONE 'America/Lima'`); }
    if (hasta && FECHA.test(hasta)) { params.push(hasta); where.push(`s.inicio < ((($${params.length})::date + 1)::timestamp AT TIME ZONE 'America/Lima')`); }
    if (rol) { params.push(String(rol).slice(0, 40)); where.push(`s.rol = $${params.length}`); }
    if (estado && ESTADOS.includes(estado)) {
      if (estado === 'fallido') where.push(`s.tipo = 'fallido'`);
      else if (estado === 'en_linea') where.push(`s.tipo = 'sesion' AND s.fin IS NULL AND s.ultimo_movimiento > now() - interval '3 minutes'`);
      else if (estado === 'sin_cierre') where.push(`s.tipo = 'sesion' AND s.fin IS NULL AND s.ultimo_movimiento <= now() - interval '3 minutes'`);
      else if (estado === 'inactividad') where.push(`s.motivo_fin = 'inactividad'`);
      else if (estado === 'cerrada') where.push(`s.tipo = 'sesion' AND s.fin IS NOT NULL`);
    }
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    params.push(LIMITE);
    const r = await db.query(
      `SELECT s.id, s.tipo, s.usuario_id, s.usuario_nombre, s.email, s.rol, s.inicio, s.ultimo_movimiento, s.fin, s.motivo_fin,
              s.ip, s.dispositivo, s.sistema, s.navegador,
              COUNT(*) OVER() AS total,
              (SELECT COUNT(*) FROM auditoria a
                WHERE s.tipo = 'sesion' AND a.usuario_id = s.usuario_id AND a.creado_en >= s.inicio
                  AND a.creado_en <= COALESCE(s.fin, s.ultimo_movimiento + interval '2 minutes')) AS n_acciones
       FROM sesiones s ${whereSql}
       ORDER BY s.inicio DESC
       LIMIT $${params.length}`,
      params
    );
    res.json({ total: r.rows.length ? Number(r.rows[0].total) : 0, filas: r.rows });
  } catch (err) {
    console.error('Error al obtener el historial de actividad:', err);
    res.status(500).json({ error: 'No se pudo cargar el historial de actividad' });
  }
});

// GET /api/actividad/:id/acciones — lo que hizo esa persona durante esa sesión (auditoría)
router.get('/:id/acciones', verificarToken, soloDirector, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Sesión no válida' });
  try {
    const s = await db.query('SELECT usuario_id, inicio, ultimo_movimiento, fin, tipo FROM sesiones WHERE id = $1', [id]);
    const ses = s.rows[0];
    if (!ses) return res.status(404).json({ error: 'Sesión no encontrada' });
    if (ses.tipo !== 'sesion' || !ses.usuario_id) return res.json([]);
    const r = await db.query(
      `SELECT a.id, a.tabla, a.accion, a.descripcion, a.creado_en
       FROM auditoria a
       WHERE a.usuario_id = $1 AND a.creado_en >= $2 AND a.creado_en <= COALESCE($3::timestamptz, $4::timestamptz + interval '2 minutes')
       ORDER BY a.creado_en ASC
       LIMIT 200`,
      [ses.usuario_id, ses.inicio, ses.fin, ses.ultimo_movimiento]
    );
    res.json(r.rows);
  } catch (err) {
    console.error('Error al obtener las acciones de la sesión:', err);
    res.status(500).json({ error: 'No se pudieron cargar las acciones' });
  }
});

module.exports = router;

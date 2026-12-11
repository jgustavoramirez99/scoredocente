const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { verificarToken } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');

// Cuentas de TUTORES: digitan las respuestas del examen del IV Bimestre, solo de
// los salones que tienen asignados. Solo el Gerente General las crea.
function soloDirector(req, res, next) {
  if (req.usuario.rol !== 'director') {
    return res.status(403).json({ error: 'Solo el Gerente General puede administrar cuentas de tutores' });
  }
  next();
}

const DOMINIO_DEFECTO = 'cervantesschool.edu.pe';

function sinTildes(t) {
  return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');
}

// "María José" "López Pérez" -> "maria.lopez"
function localDeCorreo(nombre, apellido) {
  const n = sinTildes(String(nombre || '').trim().split(/\s+/)[0]);
  const a = sinTildes(String(apellido || '').trim().split(/\s+/)[0]);
  return [n, a].filter(Boolean).join('.') || 'tutor';
}

// 8 caracteres sin letras/números que se confunden (0 O 1 l I)
function generarClave() {
  const alfabeto = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += alfabeto[crypto.randomInt(alfabeto.length)];
  return s;
}

function dominioValido(d) {
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(d || '');
}

async function asignarSalones(client, usuarioId, salonIds) {
  await client.query('DELETE FROM tutor_salones WHERE usuario_id = $1', [usuarioId]);
  for (const sid of salonIds) {
    await client.query(
      'INSERT INTO tutor_salones (usuario_id, salon_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [usuarioId, sid]
    );
  }
}

function limpiarIds(lista) {
  return [...new Set((Array.isArray(lista) ? lista : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
}

// GET /api/tutores/panel — docentes activos, salones y cuentas de tutor existentes
router.get('/panel', verificarToken, soloDirector, async (req, res) => {
  try {
    const docentes = await db.query(
      `SELECT id, nombre, apellido, curso, nivel, es_tutor
       FROM docentes
       WHERE activo = true AND LOWER(COALESCE(nivel, '')) IN ('primaria', 'secundaria')
       ORDER BY nivel, apellido, nombre`
    );
    const salones = await db.query('SELECT id, nombre, grado, seccion, nivel FROM salones ORDER BY orden');
    const cuentas = await db.query(
      `SELECT u.id AS usuario_id, u.nombre, u.email, u.activo,
              COALESCE(json_agg(json_build_object('id', s.id, 'nombre', s.nombre)) FILTER (WHERE s.id IS NOT NULL), '[]') AS salones
       FROM usuarios u
       LEFT JOIN tutor_salones ts ON ts.usuario_id = u.id
       LEFT JOIN salones s ON s.id = ts.salon_id
       WHERE u.rol = 'tutor'
       GROUP BY u.id
       ORDER BY u.nombre`
    );
    res.json({ docentes: docentes.rows, salones: salones.rows, cuentas: cuentas.rows, dominio: DOMINIO_DEFECTO });
  } catch (err) {
    console.error('Error en /api/tutores/panel:', err);
    res.status(500).json({ error: 'Error al cargar el panel de tutores' });
  }
});

// POST /api/tutores/crear-lote
// body: { dominio?, tutores: [{ docente_id, salon_ids: [] }] }
// Devuelve usuario y contraseña de cada cuenta creada. Las contraseñas SOLO se
// devuelven en esta respuesta (en la base queda únicamente su hash).
router.post('/crear-lote', verificarToken, soloDirector, async (req, res) => {
  const dominio = String(req.body.dominio || DOMINIO_DEFECTO).trim().toLowerCase();
  const tutores = Array.isArray(req.body.tutores) ? req.body.tutores : [];
  if (!dominioValido(dominio)) return res.status(400).json({ error: 'El dominio del correo no es válido' });
  if (!tutores.length) return res.status(400).json({ error: 'Selecciona al menos un tutor' });
  if (tutores.length > 100) return res.status(400).json({ error: 'Demasiados tutores en una sola vez' });

  const client = await db.connect();
  const creadas = [];
  const omitidas = [];
  try {
    await client.query('BEGIN');
    const usados = new Set();
    for (const t of tutores) {
      const docenteId = Number(t.docente_id);
      const salonIds = limpiarIds(t.salon_ids);
      if (!Number.isInteger(docenteId) || !salonIds.length) {
        omitidas.push({ docente_id: t.docente_id, motivo: 'Falta el docente o el salón' });
        continue;
      }
      const d = await client.query('SELECT id, nombre, apellido, activo FROM docentes WHERE id = $1', [docenteId]);
      if (!d.rows.length || !d.rows[0].activo) {
        omitidas.push({ docente_id: docenteId, motivo: 'Docente no encontrado o inactivo' });
        continue;
      }
      const sal = await client.query('SELECT id, nombre FROM salones WHERE id = ANY($1::int[])', [salonIds]);
      if (sal.rows.length !== salonIds.length) {
        omitidas.push({ docente_id: docenteId, motivo: 'Algún salón no existe' });
        continue;
      }
      const nombreCompleto = `${d.rows[0].nombre} ${d.rows[0].apellido}`.trim();
      const base = localDeCorreo(d.rows[0].nombre, d.rows[0].apellido);
      let email = `${base}@${dominio}`;
      let n = 1;
      for (;;) {
        const ex = await client.query('SELECT id FROM usuarios WHERE email = $1', [email]);
        if (!ex.rows.length && !usados.has(email)) break;
        n++;
        email = `${base}${n}@${dominio}`;
      }
      usados.add(email);
      const clave = generarClave();
      const hash = await bcrypt.hash(clave, 10);
      const u = await client.query(
        `INSERT INTO usuarios (nombre, email, password_hash, rol, activo)
         VALUES ($1, $2, $3, 'tutor', true) RETURNING id`,
        [nombreCompleto, email, hash]
      );
      await asignarSalones(client, u.rows[0].id, salonIds);
      creadas.push({
        usuario_id: u.rows[0].id,
        nombre: nombreCompleto,
        email,
        clave,
        salones: sal.rows.map(s => s.nombre)
      });
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error al crear cuentas de tutores:', err);
    return res.status(500).json({
      error: 'No se pudieron crear las cuentas. No se guardó ninguna.',
      detalle: err.message
    });
  } finally {
    client.release();
  }
  registrarAuditoria({
    tabla: 'usuarios',
    registro_id: null,
    accion: 'crear',
    usuario: req.usuario,
    descripcion: `Cuentas de tutor creadas: ${creadas.length}`
  });
  res.json({ creadas, omitidas });
});

// PUT /api/tutores/:usuarioId/salones  body: { salon_ids: [] }
router.put('/:usuarioId/salones', verificarToken, soloDirector, async (req, res) => {
  const usuarioId = Number(req.params.usuarioId);
  const salonIds = limpiarIds(req.body.salon_ids);
  if (!Number.isInteger(usuarioId)) return res.status(400).json({ error: 'Usuario inválido' });
  const client = await db.connect();
  try {
    const u = await client.query("SELECT id FROM usuarios WHERE id = $1 AND rol = 'tutor'", [usuarioId]);
    if (!u.rows.length) return res.status(404).json({ error: 'Cuenta de tutor no encontrada' });
    if (salonIds.length) {
      const sal = await client.query('SELECT id FROM salones WHERE id = ANY($1::int[])', [salonIds]);
      if (sal.rows.length !== salonIds.length) return res.status(400).json({ error: 'Algún salón no existe' });
    }
    await client.query('BEGIN');
    await asignarSalones(client, usuarioId, salonIds);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error al reasignar salones del tutor:', err);
    res.status(500).json({ error: 'No se pudieron guardar los salones' });
  } finally {
    client.release();
  }
});

// POST /api/tutores/:usuarioId/reiniciar-clave — genera una contraseña nueva
router.post('/:usuarioId/reiniciar-clave', verificarToken, soloDirector, async (req, res) => {
  const usuarioId = Number(req.params.usuarioId);
  if (!Number.isInteger(usuarioId)) return res.status(400).json({ error: 'Usuario inválido' });
  try {
    const clave = generarClave();
    const hash = await bcrypt.hash(clave, 10);
    const r = await db.query(
      "UPDATE usuarios SET password_hash = $1 WHERE id = $2 AND rol = 'tutor' RETURNING nombre, email",
      [hash, usuarioId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Cuenta de tutor no encontrada' });
    res.json({ nombre: r.rows[0].nombre, email: r.rows[0].email, clave });
  } catch (err) {
    console.error('Error al reiniciar clave de tutor:', err);
    res.status(500).json({ error: 'No se pudo reiniciar la contraseña' });
  }
});

// PATCH /api/tutores/:usuarioId/activo  body: { activo: true|false }
router.patch('/:usuarioId/activo', verificarToken, soloDirector, async (req, res) => {
  const usuarioId = Number(req.params.usuarioId);
  if (!Number.isInteger(usuarioId)) return res.status(400).json({ error: 'Usuario inválido' });
  try {
    const r = await db.query(
      "UPDATE usuarios SET activo = $1 WHERE id = $2 AND rol = 'tutor' RETURNING id",
      [!!req.body.activo, usuarioId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Cuenta de tutor no encontrada' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al cambiar estado de tutor:', err);
    res.status(500).json({ error: 'No se pudo actualizar la cuenta' });
  }
});

module.exports = router;
module.exports._interno = { localDeCorreo, generarClave };

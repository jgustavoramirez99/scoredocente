const express = require('express');
const router = express.Router();
const db = require('../db');
const { verificarToken, esLaura } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');

// Fichas de psicología.
//  · ESCRIBIR (incidencias, anecdotario, entrevistas, documentos): la psicóloga y Laura.
//  · VER la ficha del alumno: además el Gerente General y la Directora.
//  · Ficha de docentes: SOLO LECTURA y sin datos sensibles (DNI, pensión, cuenta bancaria, cónyuge, hijos):
//    la ficha completa sigue siendo exclusiva del Gerente General.
const ROLES_VER = ['psicologa', 'director', 'directora'];
const ROLES_ESCRIBIR = ['psicologa'];
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const TIPOS = ['incidencia', 'anecdotario', 'entrevista'];
const MIMES = {
  'application/pdf': 'pdf', 'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'image/png': 'png', 'image/jpeg': 'jpg'
};
const MAX_ARCHIVO = 8 * 1024 * 1024;
const texto = (v, max) => String(v === undefined || v === null ? '' : v).trim().slice(0, max);
function nivelDeSalon(s) {
  const t = [s.nivel, s.grado, s.nombre].map(x => String(x || '').toLowerCase()).join(' ');
  if (t.includes('secundaria')) return 'Secundaria';
  if (t.includes('primaria')) return 'Primaria';
  return 'Inicial';
}
const idValido = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

function puedeVer(u) { return ROLES_VER.includes(u.rol) || esLaura(u); }
function puedeEscribir(u) { return ROLES_ESCRIBIR.includes(u.rol) || esLaura(u); }
function ver(req, res, next) { if (!puedeVer(req.usuario)) return res.status(403).json({ error: 'No tienes permiso para ver las fichas de psicología' }); next(); }
function escribir(req, res, next) { if (!puedeEscribir(req.usuario)) return res.status(403).json({ error: 'Solo la psicóloga puede modificar las fichas' }); next(); }
function soloPsico(req, res, next) { if (!(req.usuario.rol === 'psicologa' || esLaura(req.usuario))) return res.status(403).json({ error: 'No tienes permiso para esta acción' }); next(); }

// ───────── Alumnos ─────────
router.get('/salones', verificarToken, ver, async (req, res) => {
  try {
    const r = await db.query('SELECT id, nombre, grado, seccion, nivel FROM salones ORDER BY orden, id');
    res.json(r.rows.map(s => ({ ...s, nivel: nivelDeSalon(s) })));
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudieron cargar los salones' }); }
});

router.get('/alumnos', verificarToken, ver, async (req, res) => {
  try {
    const params = []; const w = [];
    const salon = idValido(req.query.salon_id);
    if (salon) { params.push(salon); w.push('a.salon_id = $' + params.length); }
    const lista = String(req.query.salones || '').split(',').map(idValido).filter(Boolean).slice(0, 200);
    if (lista.length) { params.push(lista); w.push('a.salon_id = ANY($' + params.length + '::int[])'); }
    if (req.query.estado === 'retirados') w.push('a.activo = false');
    else if (req.query.estado !== 'todos') w.push('a.activo = true');
    const q = texto(req.query.buscar, 80);
    if (q) { params.push('%' + q.replace(/[%_\\]/g, ' ') + '%'); w.push('a.apellidos_nombres ILIKE $' + params.length); }
    const r = await db.query(
      `SELECT a.id, a.numero, a.codigo, a.apellidos_nombres, a.activo, s.nombre AS salon,
              (SELECT COUNT(*)::int FROM psico_registros p WHERE p.alumno_id = a.id AND p.activo = true) AS n_registros
       FROM alumnos a JOIN salones s ON s.id = a.salon_id
       ${w.length ? 'WHERE ' + w.join(' AND ') : ''}
       ORDER BY s.orden, a.numero LIMIT 600`, params);
    res.json(r.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudieron cargar los alumnos' }); }
});

router.get('/alumnos/:id', verificarToken, ver, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  try {
    const r = await db.query(
      `SELECT a.id, a.numero, a.apellidos_nombres, a.celular_apoderado, a.edad, a.activo, s.nombre AS salon, s.grado, s.seccion, s.nivel
       FROM alumnos a JOIN salones s ON s.id = a.salon_id WHERE a.id = $1`, [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Alumno no encontrado' });
    const c = await db.query(
      `SELECT tipo, COUNT(*)::int AS n FROM psico_registros WHERE alumno_id = $1 AND activo = true GROUP BY tipo`, [id]);
    const d = await db.query('SELECT COUNT(*)::int AS n FROM psico_documentos WHERE alumno_id = $1 AND activo = true', [id]);
    const conteo = { incidencia: 0, anecdotario: 0, entrevista: 0, documentos: d.rows[0].n };
    c.rows.forEach(x => { conteo[x.tipo] = x.n; });
    res.json({ ...r.rows[0], conteo });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo cargar la ficha' }); }
});

// ───────── Registros (incidencias, anecdotario, entrevistas) ─────────
router.get('/alumnos/:id/registros', verificarToken, ver, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  try {
    const params = [id]; let extra = '';
    if (TIPOS.includes(req.query.tipo)) { params.push(req.query.tipo); extra = ' AND tipo = $2'; }
    const r = await db.query(
      `SELECT id, tipo, to_char(fecha, 'YYYY-MM-DD') AS fecha, titulo, detalle, acciones, subtipo, motivo, autor_nombre, creado_en
       FROM psico_registros WHERE alumno_id = $1 AND activo = true${extra} ORDER BY fecha DESC, id DESC LIMIT 300`, params);
    res.json(r.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudieron cargar los registros' }); }
});

function validarRegistro(b) {
  const tipo = String(b.tipo || '');
  if (!TIPOS.includes(tipo)) return { error: 'Tipo de registro no válido' };
  const fecha = String(b.fecha || '');
  if (!FECHA.test(fecha)) return { error: 'La fecha es obligatoria' };
  const titulo = texto(b.titulo, 150);
  if (!titulo) return { error: 'Escribe el título' };
  const SUBTIPOS = ['Leve', 'Moderada', 'Grave'];
  const subtipo = tipo === 'incidencia' && SUBTIPOS.includes(String(b.subtipo || '')) ? String(b.subtipo) : null;
  return { tipo, fecha, titulo, detalle: texto(b.detalle, 5000) || null, acciones: texto(b.acciones, 3000) || null, subtipo, motivo: texto(b.motivo, 150) || null };
}

router.post('/alumnos/:id/registros', verificarToken, escribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  const v = validarRegistro(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    const a = await db.query('SELECT apellidos_nombres FROM alumnos WHERE id = $1', [id]);
    if (!a.rows.length) return res.status(404).json({ error: 'Alumno no encontrado' });
    const r = await db.query(
      `INSERT INTO psico_registros (alumno_id, tipo, fecha, titulo, detalle, acciones, subtipo, motivo, autor_id, autor_nombre)
       VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [id, v.tipo, v.fecha, v.titulo, v.detalle, v.acciones, v.subtipo, v.motivo, req.usuario.id, req.usuario.nombre || req.usuario.email]);
    registrarAuditoria({ tabla: 'psico_registros', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Registró (' + v.tipo + ') de ' + a.rows[0].apellidos_nombres });
    res.status(201).json({ id: r.rows[0].id });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo guardar el registro' }); }
});

router.put('/registros/:id', verificarToken, escribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Registro no válido' });
  const v = validarRegistro(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    const r = await db.query(
      `UPDATE psico_registros SET fecha=$1::date, titulo=$2, detalle=$3, acciones=$4, subtipo=$7, motivo=$8 WHERE id=$5 AND tipo=$6 AND activo = true RETURNING alumno_id`,
      [v.fecha, v.titulo, v.detalle, v.acciones, id, v.tipo, v.subtipo, v.motivo]);
    if (!r.rows.length) return res.status(404).json({ error: 'Registro no encontrado' });
    registrarAuditoria({ tabla: 'psico_registros', registro_id: id, accion: 'editar', usuario: req.usuario, descripcion: 'Editó un registro (' + v.tipo + ') de la ficha del alumno ' + r.rows[0].alumno_id });
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo guardar el registro' }); }
});

router.delete('/registros/:id', verificarToken, escribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Registro no válido' });
  try {
    const r = await db.query('UPDATE psico_registros SET activo = false WHERE id = $1 AND activo = true RETURNING tipo, alumno_id', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Registro no encontrado' });
    registrarAuditoria({ tabla: 'psico_registros', registro_id: id, accion: 'eliminar', usuario: req.usuario, descripcion: 'Eliminó un registro (' + r.rows[0].tipo + ') de la ficha del alumno ' + r.rows[0].alumno_id });
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo eliminar' }); }
});

// ───────── Documentos de la ficha ─────────
router.get('/alumnos/:id/documentos', verificarToken, ver, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  try {
    const r = await db.query(
      `SELECT id, titulo, nombre_archivo, tamano, autor_nombre, creado_en FROM psico_documentos
       WHERE alumno_id = $1 AND activo = true ORDER BY creado_en DESC, id DESC`, [id]);
    res.json(r.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudieron cargar los documentos' }); }
});

router.post('/alumnos/:id/documentos', verificarToken, escribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  const b = req.body || {};
  const titulo = texto(b.titulo, 150);
  if (!titulo) return res.status(400).json({ error: 'Escribe un título para el documento' });
  const mime = String(b.mime || '');
  if (!MIMES[mime]) return res.status(400).json({ error: 'Tipo de archivo no permitido (PDF, Word, Excel, PNG o JPG)' });
  const base64 = String(b.base64 || '');
  if (!base64 || base64.length > Math.ceil(MAX_ARCHIVO * 4 / 3) + 8) return res.status(400).json({ error: 'El archivo está vacío o supera los 8 MB' });
  const datos = Buffer.from(base64, 'base64');
  if (!datos.length || datos.length > MAX_ARCHIVO) return res.status(400).json({ error: 'El archivo está vacío o supera los 8 MB' });
  if (mime === 'application/pdf' && datos.slice(0, 4).toString() !== '%PDF') return res.status(400).json({ error: 'El PDF no es válido' });
  const base = texto(b.nombre_archivo, 120).replace(/[^\w.\- áéíóúñÁÉÍÓÚÑ()]/g, '_').replace(/\.{2,}/g, '_').replace(/\.[^.]*$/, '') || 'documento';
  try {
    const a = await db.query('SELECT apellidos_nombres FROM alumnos WHERE id = $1', [id]);
    if (!a.rows.length) return res.status(404).json({ error: 'Alumno no encontrado' });
    const r = await db.query(
      `INSERT INTO psico_documentos (alumno_id, titulo, nombre_archivo, mime, tamano, datos, autor_id, autor_nombre)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [id, titulo, base + '.' + MIMES[mime], mime, datos.length, datos, req.usuario.id, req.usuario.nombre || req.usuario.email]);
    registrarAuditoria({ tabla: 'psico_documentos', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Subió un documento a la ficha de ' + a.rows[0].apellidos_nombres });
    res.status(201).json({ id: r.rows[0].id });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo subir el documento' }); }
});

router.get('/documentos/:id/descargar', verificarToken, ver, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Documento no válido' });
  try {
    const r = await db.query('SELECT nombre_archivo, mime, datos FROM psico_documentos WHERE id = $1 AND activo = true', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Documento no encontrado' });
    res.setHeader('Content-Type', r.rows[0].mime);
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(r.rows[0].nombre_archivo));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(r.rows[0].datos);
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo descargar' }); }
});

router.delete('/documentos/:id', verificarToken, escribir, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Documento no válido' });
  try {
    const r = await db.query('UPDATE psico_documentos SET activo = false WHERE id = $1 AND activo = true RETURNING titulo', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Documento no encontrado' });
    registrarAuditoria({ tabla: 'psico_documentos', registro_id: id, accion: 'eliminar', usuario: req.usuario, descripcion: 'Eliminó el documento: ' + r.rows[0].titulo });
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo eliminar' }); }
});

// ───────── Resumen para el inicio de Psicología ─────────
router.get('/resumen', verificarToken, soloPsico, async (req, res) => {
  try {
    const c = await db.query(
      `SELECT tipo, COUNT(*)::int AS n FROM psico_registros
       WHERE activo = true AND fecha >= (now() AT TIME ZONE 'America/Lima')::date - 30 GROUP BY tipo`);
    const mes = { incidencia: 0, anecdotario: 0, entrevista: 0 };
    c.rows.forEach(x => { mes[x.tipo] = x.n; });
    const ult = await db.query(
      `SELECT p.id, p.tipo, p.titulo, to_char(p.fecha, 'YYYY-MM-DD') AS fecha, a.apellidos_nombres AS alumno, s.nombre AS salon
       FROM psico_registros p JOIN alumnos a ON a.id = p.alumno_id JOIN salones s ON s.id = a.salon_id
       WHERE p.activo = true ORDER BY p.fecha DESC, p.id DESC LIMIT 6`);
    res.json({ mes, ultimos: ult.rows });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo cargar el resumen' }); }
});

// ───────── Fichas de docentes (solo lectura, SIN datos sensibles) ─────────
router.get('/docentes', verificarToken, soloPsico, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT id, nombres, apellidos, nivel_educativo, celular, correo, procesado
       FROM fichas_docentes ORDER BY apellidos, nombres LIMIT 500`);
    res.json(r.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudieron cargar las fichas' }); }
});

router.get('/docentes/:id', verificarToken, soloPsico, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Ficha no válida' });
  try {
    const r = await db.query(
      `SELECT id, nombres, apellidos, to_char(fecha_nacimiento, 'YYYY-MM-DD') AS fecha_nacimiento, genero, estado_civil, celular, correo,
              nivel_educativo, ingles, educacion_secundaria, educacion_tecnica, educacion_universitaria, educacion_postgrado
       FROM fichas_docentes WHERE id = $1`, [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Ficha no encontrada' });
    res.json(r.rows[0]);
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo cargar la ficha' }); }
});

module.exports = router;

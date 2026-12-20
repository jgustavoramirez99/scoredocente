const express = require('express');
const router = express.Router();
const db = require('../db');
const { verificarToken } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');

// Intranet: publicaciones, cronograma (calendario), documentos de gestión y cursos del colegio.
// Leer: cualquier cuenta con sesión. Crear / editar / borrar: Gerente General y Directora.
const GESTION = ['director', 'directora'];
function gestion(req, res, next) {
  if (!GESTION.includes(req.usuario.rol)) return res.status(403).json({ error: 'No tienes permiso para modificar la intranet' });
  next();
}
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;
const TIPOS_EVENTO = ['general', 'academico', 'reunion', 'examen', 'feriado'];
const MIMES = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/png': 'png',
  'image/jpeg': 'jpg'
};
const MAX_ARCHIVO = 8 * 1024 * 1024;
const CATEGORIAS = ['Reglamentos', 'Circulares', 'Formatos', 'Actas', 'Otros'];

const texto = (v, max) => String(v === undefined || v === null ? '' : v).trim().slice(0, max);
const idValido = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

// ───────── Publicaciones ─────────
router.get('/publicaciones', verificarToken, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT id, titulo, contenido, autor_nombre, fijada, creado_en
       FROM intranet_publicaciones WHERE activo = true
       ORDER BY fijada DESC, creado_en DESC LIMIT 50`
    );
    res.json(r.rows);
  } catch (err) {
    console.error('Error al listar publicaciones:', err);
    res.status(500).json({ error: 'No se pudieron cargar las publicaciones' });
  }
});

router.post('/publicaciones', verificarToken, gestion, async (req, res) => {
  const titulo = texto(req.body.titulo, 150), contenido = texto(req.body.contenido, 5000);
  if (!titulo || !contenido) return res.status(400).json({ error: 'Escribe el título y el contenido de la publicación.' });
  try {
    const r = await db.query(
      `INSERT INTO intranet_publicaciones (titulo, contenido, fijada, autor_id, autor_nombre)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [titulo, contenido, !!req.body.fijada, req.usuario.id, req.usuario.nombre || req.usuario.email]
    );
    registrarAuditoria({ tabla: 'intranet_publicaciones', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Publicó: ' + titulo });
    res.status(201).json({ id: r.rows[0].id });
  } catch (err) {
    console.error('Error al crear publicación:', err);
    res.status(500).json({ error: 'No se pudo guardar la publicación' });
  }
});

router.put('/publicaciones/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  const titulo = texto(req.body.titulo, 150), contenido = texto(req.body.contenido, 5000);
  if (!id || !titulo || !contenido) return res.status(400).json({ error: 'Datos no válidos' });
  try {
    const r = await db.query(
      `UPDATE intranet_publicaciones SET titulo = $1, contenido = $2, fijada = $3, actualizado_en = now()
       WHERE id = $4 AND activo = true RETURNING id`,
      [titulo, contenido, !!req.body.fijada, id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Publicación no encontrada' });
    registrarAuditoria({ tabla: 'intranet_publicaciones', registro_id: id, accion: 'editar', usuario: req.usuario, descripcion: 'Editó: ' + titulo });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al editar publicación:', err);
    res.status(500).json({ error: 'No se pudo guardar la publicación' });
  }
});

router.delete('/publicaciones/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Publicación no válida' });
  try {
    const r = await db.query('UPDATE intranet_publicaciones SET activo = false WHERE id = $1 AND activo = true RETURNING titulo', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Publicación no encontrada' });
    registrarAuditoria({ tabla: 'intranet_publicaciones', registro_id: id, accion: 'eliminar', usuario: req.usuario, descripcion: 'Eliminó: ' + r.rows[0].titulo });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al eliminar publicación:', err);
    res.status(500).json({ error: 'No se pudo eliminar la publicación' });
  }
});

// ───────── Cronograma (eventos) ─────────
router.get('/eventos', verificarToken, async (req, res) => {
  const hoy = new Date();
  const mes = (d) => d.toISOString().slice(0, 10);
  const desde = FECHA.test(req.query.desde || '') ? req.query.desde : mes(new Date(hoy.getFullYear(), hoy.getMonth() - 1, 1));
  const hasta = FECHA.test(req.query.hasta || '') ? req.query.hasta : mes(new Date(hoy.getFullYear(), hoy.getMonth() + 3, 0));
  try {
    const r = await db.query(
      `SELECT id, titulo, descripcion, to_char(fecha, 'YYYY-MM-DD') AS fecha, to_char(fecha_fin, 'YYYY-MM-DD') AS fecha_fin, hora_inicio, tipo
       FROM intranet_eventos
       WHERE fecha <= $2::date AND COALESCE(fecha_fin, fecha) >= $1::date
       ORDER BY fecha, hora_inicio NULLS FIRST, id
       LIMIT 500`,
      [desde, hasta]
    );
    res.json(r.rows);
  } catch (err) {
    console.error('Error al listar eventos:', err);
    res.status(500).json({ error: 'No se pudo cargar el cronograma' });
  }
});

function leerEvento(body) {
  const titulo = texto(body.titulo, 150);
  const descripcion = texto(body.descripcion, 1000) || null;
  const fecha = texto(body.fecha, 10);
  const fecha_fin = texto(body.fecha_fin, 10) || null;
  const hora = texto(body.hora_inicio, 5) || null;
  const tipo = TIPOS_EVENTO.includes(body.tipo) ? body.tipo : 'general';
  if (!titulo) return { error: 'Escribe el título del evento.' };
  if (!FECHA.test(fecha)) return { error: 'Elige la fecha del evento.' };
  if (fecha_fin && (!FECHA.test(fecha_fin) || fecha_fin < fecha)) return { error: 'La fecha final no puede ser anterior a la inicial.' };
  if (hora && !HORA.test(hora)) return { error: 'La hora no es válida.' };
  return { valores: [titulo, descripcion, fecha, fecha_fin, hora, tipo] };
}

router.post('/eventos', verificarToken, gestion, async (req, res) => {
  const e = leerEvento(req.body || {});
  if (e.error) return res.status(400).json({ error: e.error });
  try {
    const r = await db.query(
      `INSERT INTO intranet_eventos (titulo, descripcion, fecha, fecha_fin, hora_inicio, tipo, creado_por)
       VALUES ($1, $2, $3::date, $4::date, $5, $6, $7) RETURNING id`,
      [...e.valores, req.usuario.id]
    );
    registrarAuditoria({ tabla: 'intranet_eventos', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Agregó al cronograma: ' + e.valores[0] });
    res.status(201).json({ id: r.rows[0].id });
  } catch (err) {
    console.error('Error al crear evento:', err);
    res.status(500).json({ error: 'No se pudo guardar el evento' });
  }
});

router.put('/eventos/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  const e = leerEvento(req.body || {});
  if (!id) return res.status(400).json({ error: 'Evento no válido' });
  if (e.error) return res.status(400).json({ error: e.error });
  try {
    const r = await db.query(
      `UPDATE intranet_eventos SET titulo = $1, descripcion = $2, fecha = $3::date, fecha_fin = $4::date, hora_inicio = $5, tipo = $6
       WHERE id = $7 RETURNING id`,
      [...e.valores, id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Evento no encontrado' });
    registrarAuditoria({ tabla: 'intranet_eventos', registro_id: id, accion: 'editar', usuario: req.usuario, descripcion: 'Editó en el cronograma: ' + e.valores[0] });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al editar evento:', err);
    res.status(500).json({ error: 'No se pudo guardar el evento' });
  }
});

router.delete('/eventos/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Evento no válido' });
  try {
    const r = await db.query('DELETE FROM intranet_eventos WHERE id = $1 RETURNING titulo', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Evento no encontrado' });
    registrarAuditoria({ tabla: 'intranet_eventos', registro_id: id, accion: 'eliminar', usuario: req.usuario, descripcion: 'Quitó del cronograma: ' + r.rows[0].titulo });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al eliminar evento:', err);
    res.status(500).json({ error: 'No se pudo eliminar el evento' });
  }
});

// ───────── Documentos de gestión ─────────
router.get('/documentos', verificarToken, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT id, titulo, categoria, nombre_archivo, mime, tamano, autor_nombre, creado_en
       FROM intranet_documentos ORDER BY creado_en DESC LIMIT 300`
    );
    res.json(r.rows);
  } catch (err) {
    console.error('Error al listar documentos:', err);
    res.status(500).json({ error: 'No se pudieron cargar los documentos' });
  }
});

router.post('/documentos', verificarToken, gestion, async (req, res) => {
  const titulo = texto(req.body.titulo, 150);
  const categoria = CATEGORIAS.includes(req.body.categoria) ? req.body.categoria : 'Otros';
  const mime = texto(req.body.mime, 120);
  const base64 = typeof req.body.base64 === 'string' ? req.body.base64 : '';
  const ext = MIMES[mime];
  if (!titulo) return res.status(400).json({ error: 'Escribe un título para el documento.' });
  if (!ext) return res.status(400).json({ error: 'Tipo de archivo no permitido. Usa PDF, Word, Excel, PowerPoint, PNG o JPG.' });
  if (!base64 || !/^[A-Za-z0-9+/]+=*$/.test(base64)) return res.status(400).json({ error: 'El archivo no es válido.' });
  const datos = Buffer.from(base64, 'base64');
  if (!datos.length) return res.status(400).json({ error: 'El archivo está vacío.' });
  if (datos.length > MAX_ARCHIVO) return res.status(400).json({ error: 'El archivo supera los 8 MB.' });
  const base = texto(req.body.nombre_archivo, 120).replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/\.[A-Za-z0-9]{1,5}$/, '') || 'documento';
  const nombre = base + '.' + ext;
  try {
    const r = await db.query(
      `INSERT INTO intranet_documentos (titulo, categoria, nombre_archivo, mime, tamano, datos, autor_id, autor_nombre)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [titulo, categoria, nombre, mime, datos.length, datos, req.usuario.id, req.usuario.nombre || req.usuario.email]
    );
    registrarAuditoria({ tabla: 'intranet_documentos', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Subió el documento: ' + titulo });
    res.status(201).json({ id: r.rows[0].id });
  } catch (err) {
    console.error('Error al guardar documento:', err);
    res.status(500).json({ error: 'No se pudo guardar el documento' });
  }
});

router.get('/documentos/:id/descargar', verificarToken, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Documento no válido' });
  try {
    const r = await db.query('SELECT nombre_archivo, mime, datos FROM intranet_documentos WHERE id = $1', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Documento no encontrado' });
    const d = r.rows[0];
    res.set({
      'Content-Type': d.mime,
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(d.nombre_archivo),
      'X-Content-Type-Options': 'nosniff'
    });
    res.send(d.datos);
  } catch (err) {
    console.error('Error al descargar documento:', err);
    res.status(500).json({ error: 'No se pudo descargar el documento' });
  }
});

router.delete('/documentos/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Documento no válido' });
  try {
    const r = await db.query('DELETE FROM intranet_documentos WHERE id = $1 RETURNING titulo', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Documento no encontrado' });
    registrarAuditoria({ tabla: 'intranet_documentos', registro_id: id, accion: 'eliminar', usuario: req.usuario, descripcion: 'Eliminó el documento: ' + r.rows[0].titulo });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al eliminar documento:', err);
    res.status(500).json({ error: 'No se pudo eliminar el documento' });
  }
});

// ───────── Cursos del colegio (para el desplegable "Aula virtual / Cursos") ─────────
// Sale de los docentes activos: nivel → curso → docentes que lo dictan.
router.get('/cursos', verificarToken, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT nombre, apellido, curso, nivel FROM docentes
       WHERE activo = true AND COALESCE(TRIM(curso), '') <> ''
       ORDER BY nivel, curso, nombre`
    );
    const niveles = new Map();
    r.rows.forEach(d => {
      const nivel = d.nivel || 'Sin nivel';
      if (!niveles.has(nivel)) niveles.set(nivel, new Map());
      const cursos = niveles.get(nivel);
      const curso = String(d.curso).trim();
      if (!cursos.has(curso)) cursos.set(curso, []);
      cursos.get(curso).push(((d.nombre || '') + ' ' + (d.apellido || '')).trim());
    });
    res.json(Array.from(niveles, ([nivel, cursos]) => ({
      nivel,
      cursos: Array.from(cursos, ([curso, docentes]) => ({ curso, docentes }))
    })));
  } catch (err) {
    console.error('Error al listar cursos:', err);
    res.status(500).json({ error: 'No se pudieron cargar los cursos' });
  }
});

// ───────── Aula virtual: catálogo de cursos, bimestres y aulas (curso × salón) ─────────
const NIVELES = ['Inicial', 'Primaria', 'Secundaria'];
const nivelesDe = (lista) => NIVELES.filter(n => (Array.isArray(lista) ? lista : []).includes(n));
// salones.nivel guarda "Primaria"/"Secundaria"/"Otro"; Inicial se reconoce por el texto (años / inicial).
function nivelDeSalon(s) {
  const t = [s.nivel, s.grado, s.nombre].map(x => String(x || '').toLowerCase()).join(' ');
  if (t.includes('secundaria')) return 'Secundaria';
  if (t.includes('primaria')) return 'Primaria';
  return 'Inicial';
}

router.get('/catalogo-cursos', verificarToken, async (req, res) => {
  try {
    const r = await db.query('SELECT id, nombre, niveles FROM intranet_cursos WHERE activo = true ORDER BY orden, id');
    res.json(r.rows.map(c => ({ id: c.id, nombre: c.nombre, niveles: nivelesDe(String(c.niveles).split(',')) })));
  } catch (err) {
    console.error('Error al listar catálogo de cursos:', err);
    res.status(500).json({ error: 'No se pudo cargar el catálogo de cursos' });
  }
});

function validarCurso(body) {
  const nombre = texto(body.nombre, 80);
  if (!nombre) return { error: 'Escribe el nombre del curso' };
  const niveles = nivelesDe(body.niveles);
  if (!niveles.length) return { error: 'Elige al menos un nivel' };
  return { nombre, niveles: niveles.join(',') };
}

router.post('/catalogo-cursos', verificarToken, gestion, async (req, res) => {
  const v = validarCurso(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    const dup = await db.query('SELECT 1 FROM intranet_cursos WHERE activo = true AND LOWER(nombre) = LOWER($1)', [v.nombre]);
    if (dup.rows.length) return res.status(400).json({ error: 'Ya existe un curso con ese nombre' });
    const r = await db.query(
      `INSERT INTO intranet_cursos (nombre, niveles, orden) VALUES ($1, $2, COALESCE((SELECT MAX(orden) FROM intranet_cursos), 0) + 1) RETURNING id`,
      [v.nombre, v.niveles]
    );
    registrarAuditoria({ tabla: 'intranet_cursos', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Agregó el curso: ' + v.nombre + ' (' + v.niveles + ')' });
    res.status(201).json({ id: r.rows[0].id });
  } catch (err) {
    console.error('Error al crear curso:', err);
    res.status(500).json({ error: 'No se pudo guardar el curso' });
  }
});

router.put('/catalogo-cursos/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Curso no válido' });
  const v = validarCurso(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    const dup = await db.query('SELECT 1 FROM intranet_cursos WHERE activo = true AND LOWER(nombre) = LOWER($1) AND id <> $2', [v.nombre, id]);
    if (dup.rows.length) return res.status(400).json({ error: 'Ya existe un curso con ese nombre' });
    const r = await db.query('UPDATE intranet_cursos SET nombre = $1, niveles = $2 WHERE id = $3 AND activo = true RETURNING id', [v.nombre, v.niveles, id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Curso no encontrado' });
    registrarAuditoria({ tabla: 'intranet_cursos', registro_id: id, accion: 'editar', usuario: req.usuario, descripcion: 'Editó el curso: ' + v.nombre + ' (' + v.niveles + ')' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al editar curso:', err);
    res.status(500).json({ error: 'No se pudo guardar el curso' });
  }
});

router.delete('/catalogo-cursos/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Curso no válido' });
  try {
    const r = await db.query('UPDATE intranet_cursos SET activo = false WHERE id = $1 AND activo = true RETURNING nombre', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Curso no encontrado' });
    registrarAuditoria({ tabla: 'intranet_cursos', registro_id: id, accion: 'eliminar', usuario: req.usuario, descripcion: 'Quitó el curso: ' + r.rows[0].nombre });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al quitar curso:', err);
    res.status(500).json({ error: 'No se pudo quitar el curso' });
  }
});

router.get('/bimestres', verificarToken, async (req, res) => {
  try {
    const anio = idValido(req.query.anio) || new Date().getFullYear();
    const r = await db.query(
      `SELECT numero, nombre, to_char(inicio, 'YYYY-MM-DD') AS inicio, to_char(fin, 'YYYY-MM-DD') AS fin
       FROM intranet_bimestres WHERE anio = $1 ORDER BY numero`, [anio]
    );
    res.json(r.rows);
  } catch (err) {
    console.error('Error al listar bimestres:', err);
    res.status(500).json({ error: 'No se pudieron cargar los bimestres' });
  }
});

// Aulas = cada curso del catálogo en cada salón cuyo nivel lo dicta.
router.get('/aulas', verificarToken, async (req, res) => {
  try {
    const [cs, ss] = await Promise.all([
      db.query('SELECT id, nombre, niveles FROM intranet_cursos WHERE activo = true ORDER BY orden, id'),
      db.query('SELECT id, nombre, grado, seccion, nivel FROM salones ORDER BY orden, id')
    ]);
    const aulas = [];
    ss.rows.forEach(s => {
      const nivel = nivelDeSalon(s);
      cs.rows.forEach(c => {
        if (String(c.niveles).split(',').includes(nivel)) {
          aulas.push({ curso_id: c.id, curso: c.nombre, salon_id: s.id, salon: s.nombre || ((s.grado || '') + ' ' + (s.seccion || '')).trim(), nivel });
        }
      });
    });
    res.json(aulas);
  } catch (err) {
    console.error('Error al listar aulas:', err);
    res.status(500).json({ error: 'No se pudieron cargar las aulas' });
  }
});

module.exports = router;

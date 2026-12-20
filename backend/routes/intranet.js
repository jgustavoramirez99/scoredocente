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

// ───────── Aula virtual (etapa 2): sesiones y contenidos ─────────
const TIPOS_CONTENIDO = ['clase', 'actividad', 'material', 'enlace', 'clase_en_vivo', 'silabus'];
const URL_OK = /^https?:\/\/[^\s]+$/i;
const MAX_TITULO = 150;

async function aulaExiste(curso_id, salon_id) {
  const r = await db.query(
    `SELECT 1 FROM intranet_cursos c, salones s WHERE c.id = $1 AND c.activo = true AND s.id = $2`, [curso_id, salon_id]
  );
  return r.rows.length > 0;
}

// Todo lo de un aula: sílabus, sesiones (por bimestre) y sus contenidos. Nunca devuelve los bytes de los archivos.
router.get('/aula', verificarToken, async (req, res) => {
  const curso_id = idValido(req.query.curso_id), salon_id = idValido(req.query.salon_id);
  if (!curso_id || !salon_id) return res.status(400).json({ error: 'Aula no válida' });
  try {
    const [ses, con] = await Promise.all([
      db.query(
        `SELECT id, bimestre, unidad, titulo, to_char(fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio, to_char(fecha_fin, 'YYYY-MM-DD') AS fecha_fin
         FROM intranet_sesiones WHERE curso_id = $1 AND salon_id = $2 AND activo = true ORDER BY fecha_inicio, id`, [curso_id, salon_id]),
      db.query(
        `SELECT id, sesion_id, tipo, titulo, descripcion, url, to_char(fecha, 'YYYY-MM-DD') AS fecha, hora, nombre_archivo, tamano,
                (nombre_archivo IS NOT NULL) AS tiene_archivo, autor_nombre, creado_en
         FROM intranet_contenidos WHERE curso_id = $1 AND salon_id = $2 AND activo = true ORDER BY creado_en, id`, [curso_id, salon_id])
    ]);
    const silabus = con.rows.filter(c => c.tipo === 'silabus').pop() || null;
    const contenidos = con.rows.filter(c => c.tipo !== 'silabus');
    res.json({
      silabus,
      sesiones: ses.rows.map(x => ({ ...x, contenidos: contenidos.filter(c => c.sesion_id === x.id) }))
    });
  } catch (err) {
    console.error('Error al cargar el aula:', err);
    res.status(500).json({ error: 'No se pudo cargar el aula' });
  }
});

function validarSesion(b) {
  const bimestre = Number(b.bimestre);
  if (![1, 2, 3, 4].includes(bimestre)) return { error: 'Bimestre no válido' };
  const unidad = texto(b.unidad, 30), titulo = texto(b.titulo, MAX_TITULO);
  if (!unidad) return { error: 'Elige la unidad' };
  if (!titulo) return { error: 'Escribe el título de la sesión' };
  if (!FECHA.test(String(b.fecha_inicio || '')) || !FECHA.test(String(b.fecha_fin || ''))) return { error: 'Las fechas de inicio y fin son obligatorias' };
  if (b.fecha_fin < b.fecha_inicio) return { error: 'La fecha de fin no puede ser anterior a la de inicio' };
  return { bimestre, unidad, titulo, fecha_inicio: b.fecha_inicio, fecha_fin: b.fecha_fin };
}

router.post('/sesiones', verificarToken, gestion, async (req, res) => {
  const b = req.body || {};
  const curso_id = idValido(b.curso_id), salon_id = idValido(b.salon_id);
  if (!curso_id || !salon_id) return res.status(400).json({ error: 'Aula no válida' });
  const v = validarSesion(b);
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    if (!(await aulaExiste(curso_id, salon_id))) return res.status(404).json({ error: 'El aula no existe' });
    const r = await db.query(
      `INSERT INTO intranet_sesiones (curso_id, salon_id, bimestre, unidad, titulo, fecha_inicio, fecha_fin, autor_id, autor_nombre)
       VALUES ($1,$2,$3,$4,$5,$6::date,$7::date,$8,$9) RETURNING id`,
      [curso_id, salon_id, v.bimestre, v.unidad, v.titulo, v.fecha_inicio, v.fecha_fin, req.usuario.id, req.usuario.nombre || req.usuario.email]
    );
    registrarAuditoria({ tabla: 'intranet_sesiones', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Creó la sesión: ' + v.titulo });
    res.status(201).json({ id: r.rows[0].id });
  } catch (err) {
    console.error('Error al crear sesión:', err);
    res.status(500).json({ error: 'No se pudo guardar la sesión' });
  }
});

router.put('/sesiones/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Sesión no válida' });
  const v = validarSesion(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    const r = await db.query(
      `UPDATE intranet_sesiones SET bimestre=$1, unidad=$2, titulo=$3, fecha_inicio=$4::date, fecha_fin=$5::date WHERE id=$6 AND activo = true RETURNING id`,
      [v.bimestre, v.unidad, v.titulo, v.fecha_inicio, v.fecha_fin, id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Sesión no encontrada' });
    registrarAuditoria({ tabla: 'intranet_sesiones', registro_id: id, accion: 'editar', usuario: req.usuario, descripcion: 'Editó la sesión: ' + v.titulo });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al editar sesión:', err);
    res.status(500).json({ error: 'No se pudo guardar la sesión' });
  }
});

router.delete('/sesiones/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Sesión no válida' });
  try {
    const r = await db.query('UPDATE intranet_sesiones SET activo = false WHERE id = $1 AND activo = true RETURNING titulo', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Sesión no encontrada' });
    await db.query('UPDATE intranet_contenidos SET activo = false WHERE sesion_id = $1', [id]);
    registrarAuditoria({ tabla: 'intranet_sesiones', registro_id: id, accion: 'eliminar', usuario: req.usuario, descripcion: 'Eliminó la sesión: ' + r.rows[0].titulo });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al eliminar sesión:', err);
    res.status(500).json({ error: 'No se pudo eliminar la sesión' });
  }
});

// Valida el cuerpo de un contenido. Devuelve los valores listos o { error }.
function validarContenido(b, conArchivoNuevo) {
  const tipo = String(b.tipo || '');
  if (!TIPOS_CONTENIDO.includes(tipo)) return { error: 'Tipo de contenido no válido' };
  const titulo = texto(b.titulo, MAX_TITULO);
  if (!titulo) return { error: 'Escribe el título' };
  const descripcion = texto(b.descripcion, 5000) || null;
  const url = texto(b.url, 500) || null;
  if (url && !URL_OK.test(url)) return { error: 'El enlace debe empezar con http:// o https://' };
  if ((tipo === 'enlace' || tipo === 'clase_en_vivo') && !url) return { error: 'Pega el enlace' };
  let fecha = null, hora = null;
  if (b.fecha) { if (!FECHA.test(String(b.fecha))) return { error: 'Fecha no válida' }; fecha = b.fecha; }
  if (b.hora) { if (!HORA.test(String(b.hora))) return { error: 'Hora no válida' }; hora = b.hora; }
  if (tipo === 'clase_en_vivo' && !fecha) return { error: 'Indica la fecha de la clase en vivo' };
  return { tipo, titulo, descripcion, url, fecha, hora };
}

function leerArchivo(b) {
  if (!b.base64) return { vacio: true };
  const mime = String(b.mime || '');
  if (!MIMES[mime]) return { error: 'Tipo de archivo no permitido (PDF, Word, Excel, PowerPoint, PNG o JPG)' };
  const base64 = String(b.base64);
  if (base64.length > Math.ceil(MAX_ARCHIVO * 4 / 3) + 8) return { error: 'El archivo supera los 8 MB' };
  const datos = Buffer.from(base64, 'base64');
  if (!datos.length) return { error: 'El archivo está vacío' };
  if (datos.length > MAX_ARCHIVO) return { error: 'El archivo supera los 8 MB' };
  if (mime === 'application/pdf' && datos.slice(0, 4).toString() !== '%PDF') return { error: 'El PDF no es válido' };
  const base = texto(b.nombre_archivo, 120).replace(/[^\w.\- áéíóúñÁÉÍÓÚÑ()]/g, '_').replace(/\.{2,}/g, '_').replace(/\.[^.]*$/, '') || 'archivo';
  return { datos, mime, tamano: datos.length, nombre_archivo: base + '.' + MIMES[mime] };
}

router.post('/contenidos', verificarToken, gestion, async (req, res) => {
  const b = req.body || {};
  const curso_id = idValido(b.curso_id), salon_id = idValido(b.salon_id);
  if (!curso_id || !salon_id) return res.status(400).json({ error: 'Aula no válida' });
  const v = validarContenido(b);
  if (v.error) return res.status(400).json({ error: v.error });
  const a = leerArchivo(b);
  if (a.error) return res.status(400).json({ error: a.error });
  if (v.tipo === 'silabus' && a.vacio && !v.url) return res.status(400).json({ error: 'Sube el archivo del sílabus' });
  if (v.tipo === 'material' && a.vacio && !v.url) return res.status(400).json({ error: 'Sube un archivo o pega un enlace' });
  try {
    if (!(await aulaExiste(curso_id, salon_id))) return res.status(404).json({ error: 'El aula no existe' });
    let sesion_id = null;
    if (v.tipo !== 'silabus') {
      sesion_id = idValido(b.sesion_id);
      if (!sesion_id) return res.status(400).json({ error: 'Elige la sesión' });
      const s = await db.query('SELECT 1 FROM intranet_sesiones WHERE id = $1 AND curso_id = $2 AND salon_id = $3 AND activo = true', [sesion_id, curso_id, salon_id]);
      if (!s.rows.length) return res.status(404).json({ error: 'La sesión no pertenece a esta aula' });
    } else {
      await db.query(`UPDATE intranet_contenidos SET activo = false WHERE tipo = 'silabus' AND curso_id = $1 AND salon_id = $2`, [curso_id, salon_id]);
    }
    const r = await db.query(
      `INSERT INTO intranet_contenidos (sesion_id, curso_id, salon_id, tipo, titulo, descripcion, url, fecha, hora, nombre_archivo, mime, tamano, datos, autor_id, autor_nombre)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
      [sesion_id, curso_id, salon_id, v.tipo, v.titulo, v.descripcion, v.url, v.fecha, v.hora,
       a.nombre_archivo || null, a.mime || null, a.tamano || null, a.datos || null, req.usuario.id, req.usuario.nombre || req.usuario.email]
    );
    registrarAuditoria({ tabla: 'intranet_contenidos', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Agregó (' + v.tipo + '): ' + v.titulo });
    res.status(201).json({ id: r.rows[0].id });
  } catch (err) {
    console.error('Error al crear contenido:', err);
    res.status(500).json({ error: 'No se pudo guardar el contenido' });
  }
});

router.put('/contenidos/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Contenido no válido' });
  const b = req.body || {};
  const v = validarContenido(b);
  if (v.error) return res.status(400).json({ error: v.error });
  const a = leerArchivo(b);
  if (a.error) return res.status(400).json({ error: a.error });
  try {
    const act = await db.query('SELECT tipo FROM intranet_contenidos WHERE id = $1 AND activo = true', [id]);
    if (!act.rows.length) return res.status(404).json({ error: 'Contenido no encontrado' });
    if (act.rows[0].tipo !== v.tipo) return res.status(400).json({ error: 'No se puede cambiar el tipo de un contenido' });
    if (a.vacio) {
      await db.query(`UPDATE intranet_contenidos SET titulo=$1, descripcion=$2, url=$3, fecha=$4::date, hora=$5 WHERE id=$6`, [v.titulo, v.descripcion, v.url, v.fecha, v.hora, id]);
    } else {
      await db.query(
        `UPDATE intranet_contenidos SET titulo=$1, descripcion=$2, url=$3, fecha=$4::date, hora=$5, nombre_archivo=$6, mime=$7, tamano=$8, datos=$9 WHERE id=$10`,
        [v.titulo, v.descripcion, v.url, v.fecha, v.hora, a.nombre_archivo, a.mime, a.tamano, a.datos, id]
      );
    }
    registrarAuditoria({ tabla: 'intranet_contenidos', registro_id: id, accion: 'editar', usuario: req.usuario, descripcion: 'Editó (' + v.tipo + '): ' + v.titulo });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al editar contenido:', err);
    res.status(500).json({ error: 'No se pudo guardar el contenido' });
  }
});

router.delete('/contenidos/:id', verificarToken, gestion, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Contenido no válido' });
  try {
    const r = await db.query('UPDATE intranet_contenidos SET activo = false WHERE id = $1 AND activo = true RETURNING titulo, tipo', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Contenido no encontrado' });
    registrarAuditoria({ tabla: 'intranet_contenidos', registro_id: id, accion: 'eliminar', usuario: req.usuario, descripcion: 'Eliminó (' + r.rows[0].tipo + '): ' + r.rows[0].titulo });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al eliminar contenido:', err);
    res.status(500).json({ error: 'No se pudo eliminar el contenido' });
  }
});

router.get('/contenidos/:id/archivo', verificarToken, async (req, res) => {
  const id = idValido(req.params.id);
  if (!id) return res.status(400).json({ error: 'Contenido no válido' });
  try {
    const r = await db.query('SELECT nombre_archivo, mime, datos FROM intranet_contenidos WHERE id = $1 AND activo = true AND datos IS NOT NULL', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Archivo no encontrado' });
    const d = r.rows[0];
    res.setHeader('Content-Type', d.mime);
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(d.nombre_archivo));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(d.datos);
  } catch (err) {
    console.error('Error al descargar archivo del aula:', err);
    res.status(500).json({ error: 'No se pudo descargar el archivo' });
  }
});

module.exports = router;

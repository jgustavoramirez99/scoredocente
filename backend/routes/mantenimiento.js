const express = require('express');
const router = express.Router();
const db = require('../db');
const { verificarToken, esLaura } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');

// Mantenimiento (estilo Cubicol): Alumnos y Personal.
//  · ALUMNOS: ver = Gerente, Directora y Laura; escribir = Gerente y Laura. Usa los mismos datos que el resto del sistema.
//  · PERSONAL: solo el Gerente (hay DNI y datos laborales).
const verAlumnos = (req, res, next) => (['director', 'directora'].includes(req.usuario.rol) || esLaura(req.usuario)) ? next() : res.status(403).json({ error: 'Sin permiso' });
const escribirAlumnos = (req, res, next) => (req.usuario.rol === 'director' || esLaura(req.usuario)) ? next() : res.status(403).json({ error: 'Solo el Gerente o Laura pueden modificar alumnos' });
const soloGerente = (req, res, next) => req.usuario.rol === 'director' ? next() : res.status(403).json({ error: 'Solo el Gerente puede ver el personal' });
router.use(verificarToken);

const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const txt = (v, max) => String(v === undefined || v === null ? '' : v).replace(/\u0000/g, '').trim().slice(0, max);
const idv = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const fechaOk = (f) => FECHA.test(f || '') && !isNaN(new Date(f + 'T12:00:00')) && new Date(f + 'T12:00:00') <= new Date();
const edadDe = (f) => { if (!f) return null; const d = new Date(f + 'T00:00:00'); if (isNaN(d)) return null; const h = new Date(); let e = h.getFullYear() - d.getFullYear(); if (h.getMonth() < d.getMonth() || (h.getMonth() === d.getMonth() && h.getDate() < d.getDate())) e--; return e >= 0 && e < 100 ? e : null; };
const DOCS = ['DNI', 'Carné de extranjería', 'Pasaporte', 'Otro'];
const MAYUS = (s) => txt(s, 80).toUpperCase();
const cap = (s) => txt(s, 120);
const nivelLetra = (s) => { const t = [s.nivel, s.grado, s.nombre].map(x => String(x || '').toLowerCase()).join(' '); return t.includes('secundaria') ? 'S' : t.includes('primaria') ? 'P' : 'I'; };
const gradoNum = (s) => { const m = String(s.grado || s.nombre || '').match(/\d+/); return m ? Number(m[0]) : ''; };
// "ABARCA SOLANO Fernanda Stefania" → apellidos en mayúsculas al inicio, el resto son los nombres
function partirNombre(t) {
  const toks = String(t || '').trim().split(/\s+/).filter(Boolean); const ap = [];
  while (toks.length > 1 && ap.length < 2 && toks[0] === toks[0].toUpperCase() && /[A-ZÁÉÍÓÚÑ]/.test(toks[0])) ap.push(toks.shift());
  return { ap_paterno: ap[0] || '', ap_materno: ap[1] || '', nombres: toks.join(' ') };
}
const unir = (p, m, n) => [p, m].filter(Boolean).join(' ') + ' ' + n;

// ───────── ALUMNOS ─────────
router.get('/salones', verAlumnos, async (req, res) => {
  try { res.json((await db.query('SELECT id, nombre, nivel, grado, seccion FROM salones ORDER BY orden, id')).rows.map(s => ({ id: s.id, nombre: s.nombre, n: nivelLetra(s), nivel: { I: 'Inicial', P: 'Primaria', S: 'Secundaria' }[nivelLetra(s)], g: gradoNum(s), s: s.seccion }))); }
  catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar los salones' }); }
});
router.get('/alumnos', verAlumnos, async (req, res) => {
  const estado = ['activos', 'retirados', 'todos'].includes(req.query.estado) ? req.query.estado : 'activos', q = txt(req.query.buscar, 60), salon = idv(req.query.salon_id);
  try {
    const r = await db.query(`SELECT a.id, a.codigo, a.apellidos_nombres, a.activo, s.id AS salon_id, s.nivel, s.grado, s.seccion, s.nombre
        FROM alumnos a LEFT JOIN salones s ON s.id = a.salon_id
        WHERE ($1 = 'todos' OR ($1 = 'activos' AND a.activo = true) OR ($1 = 'retirados' AND a.activo = false)) AND ($2::int IS NULL OR a.salon_id = $2)
          AND ($3 = '' OR a.apellidos_nombres ILIKE '%' || $3 || '%' OR COALESCE(a.codigo,'') ILIKE '%' || $3 || '%')
        ORDER BY a.apellidos_nombres LIMIT 1500`, [estado, salon, q]);
    res.json({ total: r.rows.length, filas: r.rows.map(a => ({ id: a.id, codigo: a.codigo || '', nombre: a.apellidos_nombres, n: a.salon_id ? nivelLetra(a) : '', g: a.salon_id ? gradoNum(a) : '', s: a.seccion || '', activo: a.activo })) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar los alumnos' }); }
});
router.get('/alumnos/:id', verAlumnos, async (req, res) => {
  const id = idv(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  try {
    const r = await db.query(`SELECT a.*, to_char(a.fecha_nac,'YYYY-MM-DD') AS fn, s.nivel, s.grado, s.seccion, s.nombre AS salon FROM alumnos a LEFT JOIN salones s ON s.id = a.salon_id WHERE a.id = $1`, [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Alumno no encontrado' });
    const a = r.rows[0], p = partirNombre(a.apellidos_nombres);
    res.json({ id: a.id, codigo: a.codigo || '', ap_paterno: a.ap_paterno || p.ap_paterno, ap_materno: a.ap_materno != null ? a.ap_materno : p.ap_materno, nombres: a.nombres || p.nombres, sexo: a.sexo || '', fecha_nac: a.fn || '', edad: edadDe(a.fn), doc_tipo: a.doc_tipo || 'DNI', dni: a.dni || '', correo_inst: a.correo_inst || '', foto: a.foto || null,
      activo: a.activo, matriculado: a.activo ? 'Si' : 'No', salon_id: a.salon_id, nivel: a.salon_id ? ({ I: 'Inicial', P: 'Primaria', S: 'Secundaria' }[nivelLetra(a)]) : '', grado: a.salon_id ? gradoNum(a) : '', seccion: a.seccion || '', anio_ingreso: a.anio_ingreso || '', modalidad: a.modalidad || 'Presencial', familia: [a.ap_paterno || p.ap_paterno, a.ap_materno != null ? a.ap_materno : p.ap_materno].filter(Boolean).join(' ') });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar el alumno' }); }
});
function validarAlumno(b) {
  const o = { ap_paterno: MAYUS(b.ap_paterno), ap_materno: MAYUS(b.ap_materno), nombres: cap(b.nombres), sexo: ['Femenino', 'Masculino'].includes(b.sexo) ? b.sexo : null, doc_tipo: DOCS.includes(b.doc_tipo) ? b.doc_tipo : 'DNI', dni: txt(b.dni, 12) || null, correo_inst: txt(b.correo_inst, 120) || null, fecha_nac: b.fecha_nac || null, modalidad: ['Presencial', 'Virtual', 'Semipresencial'].includes(b.modalidad) ? b.modalidad : 'Presencial', anio_ingreso: b.anio_ingreso ? parseInt(b.anio_ingreso, 10) : null, salon_id: idv(b.salon_id) };
  if (!o.ap_paterno) return { error: 'Escribe el apellido paterno' }; if (!o.nombres) return { error: 'Escribe los nombres' };
  if (o.fecha_nac && !fechaOk(o.fecha_nac)) return { error: 'La fecha de nacimiento no es válida' };
  if (o.dni && !/^[A-Za-z0-9]{6,12}$/.test(o.dni)) return { error: 'El número de documento no es válido' };
  if (o.doc_tipo === 'DNI' && o.dni && !/^\d{8}$/.test(o.dni)) return { error: 'El DNI debe tener 8 números' };
  if (o.correo_inst && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.correo_inst)) return { error: 'El correo institucional no es válido' };
  if (o.anio_ingreso && (o.anio_ingreso < 2000 || o.anio_ingreso > 2100)) return { error: 'Año de ingreso no válido' };
  return { o };
}
async function dniRepetido(dni, excluir) { if (!dni) return false; return (await db.query('SELECT 1 FROM alumnos WHERE dni = $1 AND id <> $2 LIMIT 1', [dni, excluir || 0])).rows.length > 0; }
router.post('/alumnos', escribirAlumnos, async (req, res) => {
  const v = validarAlumno(req.body || {}); if (v.error) return res.status(400).json({ error: v.error }); const o = v.o;
  if (!o.salon_id) return res.status(400).json({ error: 'Elige el nivel, grado y sección' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (!(await client.query('SELECT 1 FROM salones WHERE id = $1', [o.salon_id])).rows.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Salón no válido' }); }
    if (await dniRepetido(o.dni)) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Ya existe un alumno con ese documento' }); }
    const anio = o.anio_ingreso || new Date().getFullYear(), pref = 'A' + anio;
    const mx = await client.query("SELECT COALESCE(MAX(CAST(SUBSTRING(codigo FROM 6) AS INTEGER)), 0) AS m FROM alumnos WHERE codigo ~ $1", ['^' + pref + '[0-9]{4}$']);
    const codigo = pref + String(Number(mx.rows[0].m) + 1).padStart(4, '0');
    const num = await client.query('SELECT COALESCE(MAX(numero), 0) + 1 AS n FROM alumnos WHERE salon_id = $1', [o.salon_id]);
    const r = await client.query(`INSERT INTO alumnos (numero, apellidos_nombres, salon_id, activo, codigo, sexo, fecha_nac, dni, doc_tipo, correo_inst, anio_ingreso, modalidad, ap_paterno, ap_materno, nombres, edad)
      VALUES ($1,$2,$3,true,$4,$5,$6::date,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`, [num.rows[0].n, unir(o.ap_paterno, o.ap_materno, o.nombres), o.salon_id, codigo, o.sexo, o.fecha_nac, o.dni, o.doc_tipo, o.correo_inst, anio, o.modalidad, o.ap_paterno, o.ap_materno, o.nombres, edadDe(o.fecha_nac)]);
    await client.query('COMMIT');
    await registrarAuditoria({ tabla: 'alumnos', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Agregó al alumno ' + unir(o.ap_paterno, o.ap_materno, o.nombres) + ' (' + codigo + ')' });
    res.json({ ok: true, id: r.rows[0].id, codigo });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.error(e); res.status(500).json({ error: 'No se pudo agregar el alumno' }); } finally { client.release(); }
});
router.put('/alumnos/:id', escribirAlumnos, async (req, res) => {
  const id = idv(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  const v = validarAlumno(req.body || {}); if (v.error) return res.status(400).json({ error: v.error }); const o = v.o; const activo = req.body.activo === false || req.body.estado === 'Retirado' ? false : true;
  try {
    const ant = await db.query('SELECT salon_id FROM alumnos WHERE id = $1', [id]); if (!ant.rows.length) return res.status(404).json({ error: 'Alumno no encontrado' });
    const salon = o.salon_id || ant.rows[0].salon_id;
    if (o.salon_id && !(await db.query('SELECT 1 FROM salones WHERE id = $1', [o.salon_id])).rows.length) return res.status(400).json({ error: 'Salón no válido' });
    if (await dniRepetido(o.dni, id)) return res.status(400).json({ error: 'Ya existe otro alumno con ese documento' });
    await db.query(`UPDATE alumnos SET apellidos_nombres=$1, ap_paterno=$2, ap_materno=$3, nombres=$4, sexo=$5, fecha_nac=$6::date, dni=$7, doc_tipo=$8, correo_inst=$9, anio_ingreso=$10, modalidad=$11, salon_id=$12, activo=$13, edad=COALESCE($14, edad) WHERE id=$15`,
      [unir(o.ap_paterno, o.ap_materno, o.nombres), o.ap_paterno, o.ap_materno, o.nombres, o.sexo, o.fecha_nac, o.dni, o.doc_tipo, o.correo_inst, o.anio_ingreso, o.modalidad, salon, activo, edadDe(o.fecha_nac), id]);
    await registrarAuditoria({ tabla: 'alumnos', registro_id: id, accion: 'editar', usuario: req.usuario, descripcion: 'Editó datos principales de ' + unir(o.ap_paterno, o.ap_materno, o.nombres) });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo guardar' }); }
});
// "Eliminar" de Cubicol = retirar: el alumno conserva su historial (notas, pagos, fichas)
router.delete('/alumnos/:id', escribirAlumnos, async (req, res) => {
  const id = idv(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  try {
    const r = await db.query('UPDATE alumnos SET activo = false WHERE id = $1 AND activo = true RETURNING apellidos_nombres', [id]);
    if (!r.rows.length) return res.status(400).json({ error: 'El alumno no existe o ya está retirado' });
    await registrarAuditoria({ tabla: 'alumnos', registro_id: id, accion: 'retirar', usuario: req.usuario, descripcion: 'Retiró al alumno ' + r.rows[0].apellidos_nombres });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo retirar' }); }
});

// ───────── PERSONAL ─────────
const OPC = { areas: ['DOCENTES', 'ADMINISTRACIÓN', 'DIRECCIÓN', 'PSICOLOGÍA', 'AUXILIARES', 'MANTENIMIENTO', 'SEGURIDAD'], cargos: ['Docente', 'Auxiliar', 'Coordinador(a)', 'Psicólogo(a)', 'Secretario(a)', 'Director(a)', 'Gerente', 'Administrador(a)', 'Otro'], motivos: ['Renuncia', 'Fin de contrato', 'Despido', 'Otro'], perfiles: ['Profesor(a)', 'Auxiliar', 'Coordinador(a)', 'Psicólogo(a)', 'Administrador del Sistema', 'Sin acceso'], areas_psico: ['Inicial', 'Primaria', 'Secundaria'], documentos: DOCS };
router.get('/personal/opciones', soloGerente, (req, res) => res.json(OPC));
router.get('/personal', soloGerente, async (req, res) => {
  const estado = ['activos', 'inactivos', 'todos'].includes(req.query.estado) ? req.query.estado : 'activos', q = txt(req.query.buscar, 60);
  try {
    const r = await db.query(`SELECT id, codigo, ap_paterno, ap_materno, nombres, estado FROM personal WHERE ($1 = 'todos' OR ($1 = 'activos' AND estado = 'Activo') OR ($1 = 'inactivos' AND estado = 'Inactivo'))
      AND ($2 = '' OR (ap_paterno || ' ' || COALESCE(ap_materno,'') || ' ' || nombres) ILIKE '%' || $2 || '%' OR codigo ILIKE '%' || $2 || '%') ORDER BY ap_paterno, ap_materno, nombres LIMIT 1000`, [estado, q]);
    res.json({ total: r.rows.length, filas: r.rows.map(p => ({ id: p.id, codigo: p.codigo, nombre: unir(p.ap_paterno, p.ap_materno, p.nombres), estado: p.estado })) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar el personal' }); }
});
router.get('/personal/:id', soloGerente, async (req, res) => {
  const id = idv(req.params.id); if (!id) return res.status(400).json({ error: 'Empleado no válido' });
  try {
    const r = await db.query("SELECT *, to_char(fecha_nac,'YYYY-MM-DD') AS fn, to_char(fec_ingreso,'YYYY-MM-DD') AS fi, to_char(fec_salida,'YYYY-MM-DD') AS fs FROM personal WHERE id = $1", [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Empleado no encontrado' });
    const p = r.rows[0]; res.json({ ...p, fecha_nac: p.fn || '', fec_ingreso: p.fi || '', fec_salida: p.fs || '', edad: edadDe(p.fn), fn: undefined, fi: undefined, fs: undefined });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar' }); }
});
function validarPersonal(b) {
  const sel = (v, lista) => lista.includes(v) ? v : null; const bool = (v) => v === true || v === 'true';
  const o = { estado: b.estado === 'Inactivo' ? 'Inactivo' : 'Activo', sexo: ['Femenino', 'Masculino'].includes(b.sexo) ? b.sexo : null, docente: bool(b.docente), coordinador: bool(b.coordinador), ap_paterno: MAYUS(b.ap_paterno), ap_materno: MAYUS(b.ap_materno), nombres: cap(b.nombres), fecha_nac: b.fecha_nac || null, doc_tipo: sel(b.doc_tipo, DOCS), doc_numero: txt(b.doc_numero, 12) || null, ruc: txt(b.ruc, 11) || null, asesor: bool(b.asesor),
    fec_ingreso: b.fec_ingreso || null, fec_salida: b.fec_salida || null, motivo: sel(b.motivo, OPC.motivos), tel_trab: txt(b.tel_trab, 20) || null, cel_pais: txt(b.cel_pais, 6) || '+51', cel_trab: txt(b.cel_trab, 15) || null, email_trab: txt(b.email_trab, 120) || null, area: sel(b.area, OPC.areas), cargo: sel(b.cargo, OPC.cargos), area_psico: sel(b.area_psico, OPC.areas_psico), encargado: bool(b.encargado), asis_libre: bool(b.asis_libre), asis_marca: bool(b.asis_marca), perfil: sel(b.perfil, OPC.perfiles) };
  if (!o.ap_paterno) return { error: 'Escribe el apellido paterno' }; if (!o.nombres) return { error: 'Escribe los nombres' };
  if (o.fecha_nac && !fechaOk(o.fecha_nac)) return { error: 'La fecha de nacimiento no es válida' };
  for (const k of ['fec_ingreso', 'fec_salida']) if (o[k] && (!FECHA.test(o[k]) || isNaN(new Date(o[k] + 'T12:00:00')))) return { error: 'Fecha laboral no válida' };
  if (o.fec_ingreso && o.fec_salida && o.fec_salida < o.fec_ingreso) return { error: 'La fecha de salida no puede ser anterior al ingreso' };
  if (o.doc_numero && o.doc_tipo === 'DNI' && !/^\d{8}$/.test(o.doc_numero)) return { error: 'El DNI debe tener 8 números' };
  if (o.doc_numero && !/^[A-Za-z0-9]{6,12}$/.test(o.doc_numero)) return { error: 'El número de documento no es válido' };
  if (o.ruc && !/^\d{11}$/.test(o.ruc)) return { error: 'El RUC debe tener 11 números' };
  if (o.cel_trab && !/^\d{7,15}$/.test(o.cel_trab)) return { error: 'El celular debe tener solo números' };
  if (o.email_trab && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email_trab)) return { error: 'El correo de trabajo no es válido' };
  if (o.estado === 'Inactivo' && !o.fec_salida) o.fec_salida = new Date().toISOString().slice(0, 10);
  return { o };
}
const COLS = ['estado', 'sexo', 'docente', 'coordinador', 'ap_paterno', 'ap_materno', 'nombres', 'fecha_nac', 'doc_tipo', 'doc_numero', 'ruc', 'asesor', 'fec_ingreso', 'fec_salida', 'motivo', 'tel_trab', 'cel_pais', 'cel_trab', 'email_trab', 'area', 'cargo', 'area_psico', 'encargado', 'asis_libre', 'asis_marca', 'perfil'];
async function dniPersonalRepetido(num, excluir) { if (!num) return false; return (await db.query('SELECT 1 FROM personal WHERE doc_numero = $1 AND id <> $2 LIMIT 1', [num, excluir || 0])).rows.length > 0; }
async function siguienteCodigoE(client) { const m = await client.query("SELECT COALESCE(MAX(CAST(SUBSTRING(codigo FROM 2) AS INTEGER)), 0) AS m FROM personal WHERE codigo ~ '^E[0-9]+$'"); return 'E' + String(Number(m.rows[0].m) + 1).padStart(6, '0'); }
router.post('/personal', soloGerente, async (req, res) => {
  const v = validarPersonal(req.body || {}); if (v.error) return res.status(400).json({ error: v.error }); const o = v.o;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (await dniPersonalRepetido(o.doc_numero)) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Ya existe un empleado con ese documento' }); }
    const codigo = await siguienteCodigoE(client);
    const r = await client.query(`INSERT INTO personal (codigo, ${COLS.join(',')}, creado_por) VALUES ($1, ${COLS.map((c, i) => '$' + (i + 2)).join(',')}, $${COLS.length + 2}) RETURNING id`, [codigo, ...COLS.map(c => o[c]), req.usuario.nombre || req.usuario.email || '']);
    await client.query('COMMIT');
    await registrarAuditoria({ tabla: 'personal', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Agregó al empleado ' + unir(o.ap_paterno, o.ap_materno, o.nombres) + ' (' + codigo + ')' });
    res.json({ ok: true, id: r.rows[0].id, codigo });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.error(e); res.status(500).json({ error: 'No se pudo agregar al empleado' }); } finally { client.release(); }
});
router.put('/personal/:id', soloGerente, async (req, res) => {
  const id = idv(req.params.id); if (!id) return res.status(400).json({ error: 'Empleado no válido' });
  const v = validarPersonal(req.body || {}); if (v.error) return res.status(400).json({ error: v.error }); const o = v.o;
  try {
    if (!(await db.query('SELECT 1 FROM personal WHERE id = $1', [id])).rows.length) return res.status(404).json({ error: 'Empleado no encontrado' });
    if (await dniPersonalRepetido(o.doc_numero, id)) return res.status(400).json({ error: 'Ya existe otro empleado con ese documento' });
    await db.query(`UPDATE personal SET ${COLS.map((c, i) => c + '=$' + (i + 1)).join(',')}, actualizado_en = NOW() WHERE id = $${COLS.length + 1}`, [...COLS.map(c => o[c]), id]);
    await registrarAuditoria({ tabla: 'personal', registro_id: id, accion: 'editar', usuario: req.usuario, descripcion: 'Editó al empleado ' + unir(o.ap_paterno, o.ap_materno, o.nombres) });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo guardar' }); }
});
router.delete('/personal/:id', soloGerente, async (req, res) => {
  const id = idv(req.params.id); if (!id) return res.status(400).json({ error: 'Empleado no válido' });
  try {
    const r = await db.query("UPDATE personal SET estado = 'Inactivo', fec_salida = COALESCE(fec_salida, CURRENT_DATE), actualizado_en = NOW() WHERE id = $1 AND estado = 'Activo' RETURNING ap_paterno, nombres", [id]);
    if (!r.rows.length) return res.status(400).json({ error: 'El empleado no existe o ya está inactivo' });
    await registrarAuditoria({ tabla: 'personal', registro_id: id, accion: 'inactivar', usuario: req.usuario, descripcion: 'Pasó a inactivo a ' + r.rows[0].ap_paterno + ' ' + r.rows[0].nombres });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo inactivar' }); }
});
router.put('/personal/:id/foto', soloGerente, async (req, res) => {
  const id = idv(req.params.id), f = req.body && req.body.foto; if (!id) return res.status(400).json({ error: 'Empleado no válido' });
  if (f !== null && !(typeof f === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(f) && f.length <= 250000)) return res.status(400).json({ error: 'La foto no es válida (JPG, máximo ~180 KB)' });
  try { const r = await db.query('UPDATE personal SET foto = $1 WHERE id = $2 RETURNING id', [f, id]); if (!r.rows.length) return res.status(404).json({ error: 'Empleado no encontrado' }); res.json({ ok: true }); }
  catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo guardar la foto' }); }
});
// Trae a la lista del personal a los docentes que ya llenaron su ficha (por DNI, sin duplicar)
router.post('/personal/importar-fichas', soloGerente, async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const fs = (await client.query('SELECT * FROM fichas_docentes ORDER BY id')).rows; let nuevos = 0, existentes = 0;
    for (const f of fs) {
      const dni = txt(f.dni, 12); if (dni && (await client.query('SELECT 1 FROM personal WHERE doc_numero = $1', [dni])).rows.length) { existentes++; continue; }
      const toks = String(f.apellidos || '').trim().split(/\s+/).filter(Boolean), paterno = MAYUS(toks[0] || ''), materno = MAYUS(toks.slice(1).join(' ')); if (!paterno || !f.nombres) continue;
      const codigo = await siguienteCodigoE(client); const g = String(f.genero || '').toLowerCase();
      await client.query(`INSERT INTO personal (codigo, estado, sexo, docente, ap_paterno, ap_materno, nombres, fecha_nac, doc_tipo, doc_numero, cel_pais, cel_trab, email_trab, area, cargo, perfil, foto, creado_por)
        VALUES ($1,'Activo',$2,true,$3,$4,$5,$6,'DNI',$7,'+51',$8,$9,'DOCENTES','Docente','Profesor(a)',$10,$11)`,
        [codigo, g.startsWith('f') ? 'Femenino' : g.startsWith('m') ? 'Masculino' : null, paterno, materno, cap(f.nombres), f.fecha_nacimiento || null, /^\d{8}$/.test(dni) ? dni : null, String(f.celular || '').replace(/\D/g, '').slice(-9) || null, /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.correo || '') ? f.correo : null, typeof f.foto_base64 === 'string' && /^data:image\/jpeg;base64,/.test(f.foto_base64) && f.foto_base64.length <= 250000 ? f.foto_base64 : null, req.usuario.nombre || req.usuario.email || '']);
      nuevos++;
    }
    await client.query('COMMIT');
    await registrarAuditoria({ tabla: 'personal', registro_id: null, accion: 'importar', usuario: req.usuario, descripcion: 'Importó ' + nuevos + ' docentes desde las fichas' });
    res.json({ ok: true, nuevos, existentes });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.error(e); res.status(500).json({ error: 'No se pudo importar' }); } finally { client.release(); }
});

module.exports = router;

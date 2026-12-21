const express = require('express');
const router = express.Router();
const db = require('../db');
const { verificarToken, esLaura } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');

// Fichas de alumnos (estilo Cubicol): datos principales, foto, parientes, calificaciones
// y módulo médico (ficha médica, asistencia, citas, atenciones).
//  · VER: psicóloga, Gerente, Directora y Laura.
//  · ESCRIBIR: psicóloga, Gerente y Laura (la Directora solo lee).
//  · IMPORTAR desde Excel de Cubicol: solo el Gerente.
const ROLES_VER = ['psicologa', 'director', 'directora'];
const ROLES_ESCRIBIR = ['psicologa', 'director'];
const puedeVer = (u) => ROLES_VER.includes(u.rol) || esLaura(u);
const puedeEscribir = (u) => ROLES_ESCRIBIR.includes(u.rol) || esLaura(u);
const ver = (req, res, next) => puedeVer(req.usuario) ? next() : res.status(403).json({ error: 'No tienes permiso para ver las fichas' });
const escribir = (req, res, next) => puedeEscribir(req.usuario) ? next() : res.status(403).json({ error: 'No tienes permiso para modificar las fichas' });
const soloGerente = (req, res, next) => req.usuario.rol === 'director' ? next() : res.status(403).json({ error: 'Solo el Gerente puede importar' });

const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;
const texto = (v, max) => String(v === undefined || v === null ? '' : v).replace(/\u0000/g, '').trim().slice(0, max);
const idValido = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const nombreUsuario = (u) => (u.nombre || u.email || '').slice(0, 120);

function nivelDeSalon(s) {
  const t = [s.nivel, s.grado, s.nombre].map(x => String(x || '').toLowerCase()).join(' ');
  if (t.includes('secundaria')) return 'Secundaria';
  if (t.includes('primaria')) return 'Primaria';
  return 'Inicial';
}
const normNombre = (n) => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
const edadDe = (f) => {
  if (!f) return null; const d = new Date(f + 'T00:00:00'); if (isNaN(d)) return null;
  const h = new Date(); let e = h.getFullYear() - d.getFullYear();
  if (h.getMonth() < d.getMonth() || (h.getMonth() === d.getMonth() && h.getDate() < d.getDate())) e--;
  return e >= 0 && e < 40 ? e : null;
};
async function alumnoExiste(id) {
  const r = await db.query('SELECT id, apellidos_nombres FROM alumnos WHERE id = $1', [id]);
  return r.rows[0] || null;
}
const auditar = (req, tabla, id, accion, desc) => registrarAuditoria({ tabla, registro_id: id, accion, usuario: req.usuario, descripcion: desc });

// ───────── Datos principales ─────────
router.get('/alumnos/:id/datos', verificarToken, ver, async (req, res) => {
  const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  try {
    const r = await db.query(
      `SELECT a.id, a.numero, a.codigo, a.apellidos_nombres, a.sexo, to_char(a.fecha_nac, 'YYYY-MM-DD') AS fecha_nac, a.dni, a.foto,
              a.celular_apoderado, a.edad, a.activo, s.nombre AS salon, s.grado, s.seccion, s.nivel
       FROM alumnos a JOIN salones s ON s.id = a.salon_id WHERE a.id = $1`, [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Alumno no encontrado' });
    const a = r.rows[0];
    const p = await db.query('SELECT parentesco, nombre, telefono, celular, email FROM alumno_parientes WHERE alumno_id = $1', [id]);
    const par = {}; p.rows.forEach(x => { par[x.parentesco] = x; });
    res.json({ ...a, nivel: nivelDeSalon(a), edad_calculada: edadDe(a.fecha_nac), parientes: ['Papá', 'Mamá'].map(k => par[k] || { parentesco: k, nombre: '', telefono: '', celular: '', email: '' }) });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudieron cargar los datos' }); }
});

router.put('/alumnos/:id/datos', verificarToken, escribir, async (req, res) => {
  const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  const b = req.body || {};
  const sexo = ['Femenino', 'Masculino'].includes(b.sexo) ? b.sexo : null;
  const fecha = b.fecha_nac ? String(b.fecha_nac) : null;
  if (fecha && (!FECHA.test(fecha) || isNaN(new Date(fecha)) || new Date(fecha) > new Date())) return res.status(400).json({ error: 'La fecha de nacimiento no es válida' });
  const dni = texto(b.dni, 12) || null;
  if (dni && !/^\d{8,12}$/.test(dni)) return res.status(400).json({ error: 'El DNI debe tener solo números (8 dígitos)' });
  const codigo = texto(b.codigo, 30) || null;
  try {
    const a = await alumnoExiste(id); if (!a) return res.status(404).json({ error: 'Alumno no encontrado' });
    await db.query('UPDATE alumnos SET codigo=$1, sexo=$2, fecha_nac=$3::date, dni=$4, edad=COALESCE($5, edad) WHERE id=$6', [codigo, sexo, fecha, dni, edadDe(fecha), id]);
    const par = Array.isArray(b.parientes) ? b.parientes.slice(0, 2) : [];
    for (const p of par) {
      const k = p && ['Papá', 'Mamá'].includes(p.parentesco) ? p.parentesco : null; if (!k) continue;
      const email = texto(p.email, 120);
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'El correo de ' + k + ' no es válido' });
      await db.query(
        `INSERT INTO alumno_parientes (alumno_id, parentesco, nombre, telefono, celular, email) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (alumno_id, parentesco) DO UPDATE SET nombre=$3, telefono=$4, celular=$5, email=$6`,
        [id, k, texto(p.nombre, 150) || null, texto(p.telefono, 30) || null, texto(p.celular, 30) || null, email || null]);
    }
    auditar(req, 'alumnos_datos', id, 'editar', 'Datos principales de ' + a.apellidos_nombres);
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudieron guardar los datos' }); }
});

router.put('/alumnos/:id/foto', verificarToken, escribir, async (req, res) => {
  const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  const f = req.body && req.body.foto;
  if (f !== null && !(typeof f === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(f) && f.length <= 250000)) return res.status(400).json({ error: 'La foto no es válida (JPG, máximo ~180 KB)' });
  try {
    const a = await alumnoExiste(id); if (!a) return res.status(404).json({ error: 'Alumno no encontrado' });
    await db.query('UPDATE alumnos SET foto = $1 WHERE id = $2', [f, id]);
    auditar(req, 'alumnos_datos', id, f ? 'editar' : 'eliminar', (f ? 'Foto de ' : 'Quitó la foto de ') + a.apellidos_nombres);
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo guardar la foto' }); }
});

// ───────── Calificaciones ─────────
const LETRAS = ['', 'AD', 'A', 'B', 'C'];
router.get('/alumnos/:id/notas', verificarToken, ver, async (req, res) => {
  const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  try {
    const r = await db.query('SELECT tipo, curso, p1, p2, p3, p4, nf FROM alumno_notas WHERE alumno_id = $1 ORDER BY tipo, orden, id', [id]);
    res.json(r.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudieron cargar las notas' }); }
});
router.put('/alumnos/:id/notas', verificarToken, escribir, async (req, res) => {
  const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  const filas = Array.isArray(req.body && req.body.filas) ? req.body.filas : null;
  if (!filas || filas.length > 60) return res.status(400).json({ error: 'Lista de notas no válida' });
  const limpias = [];
  for (const f of filas) {
    const curso = texto(f && f.curso, 120); if (!curso) return res.status(400).json({ error: 'Hay un curso sin nombre' });
    const tipo = f.tipo === 'conducta' ? 'conducta' : 'curso';
    const n = {}; for (const k of ['p1', 'p2', 'p3', 'p4', 'nf']) { const v = texto(f[k], 2).toUpperCase(); if (!LETRAS.includes(v)) return res.status(400).json({ error: 'Nota no válida (usa AD, A, B o C)' }); n[k] = v || null; }
    limpias.push({ tipo, curso, ...n });
  }
  try {
    const a = await alumnoExiste(id); if (!a) return res.status(404).json({ error: 'Alumno no encontrado' });
    await db.query('DELETE FROM alumno_notas WHERE alumno_id = $1', [id]);
    let i = 0;
    for (const f of limpias) await db.query('INSERT INTO alumno_notas (alumno_id, tipo, curso, p1, p2, p3, p4, nf, orden) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [id, f.tipo, f.curso, f.p1, f.p2, f.p3, f.p4, f.nf, i++]);
    auditar(req, 'alumno_notas', id, 'editar', 'Calificaciones de ' + a.apellidos_nombres + ' (' + limpias.length + ' filas)');
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudieron guardar las notas' }); }
});

// ───────── Importar desde Excel de Cubicol (el archivo se lee en el navegador) ─────────
router.post('/importar', verificarToken, soloGerente, async (req, res) => {
  const filas = Array.isArray(req.body && req.body.filas) ? req.body.filas : null;
  if (!filas || !filas.length || filas.length > 3000) return res.status(400).json({ error: 'El archivo no tiene filas válidas (máx. 3000)' });
  try {
    const al = await db.query('SELECT id, apellidos_nombres FROM alumnos');
    const mapa = new Map();
    al.rows.forEach(a => { const k = normNombre(a.apellidos_nombres); mapa.set(k, mapa.has(k) ? null : a.id); });   // null = nombre repetido
    let actualizados = 0; const sinCoincidencia = [], ambiguos = [];
    for (const f of filas) {
      const nombre = texto(f && f.nombre, 200); if (!nombre) continue;
      const k = normNombre(nombre);
      if (!mapa.has(k)) { sinCoincidencia.push(nombre); continue; }
      if (mapa.get(k) === null) { ambiguos.push(nombre); continue; }
      const id = mapa.get(k);
      const sexo = /^f/i.test(f.sexo || '') ? 'Femenino' : /^m/i.test(f.sexo || '') ? 'Masculino' : null;
      let fecha = f.fecha_nac && FECHA.test(String(f.fecha_nac)) && !isNaN(new Date(f.fecha_nac)) ? String(f.fecha_nac) : null;
      const dni = /^\d{8,12}$/.test(texto(f.dni, 12)) ? texto(f.dni, 12) : null;
      await db.query(`UPDATE alumnos SET codigo = COALESCE($1, codigo), sexo = COALESCE($2, sexo), fecha_nac = COALESCE($3::date, fecha_nac), dni = COALESCE($4, dni), edad = COALESCE($5, edad) WHERE id = $6`,
        [texto(f.codigo, 30) || null, sexo, fecha, dni, edadDe(fecha), id]);
      for (const [k2, p] of [['Papá', f.papa], ['Mamá', f.mama]]) {
        if (!p) continue;
        const nom = texto(p.nombre, 150), tel = texto(p.telefono, 30), cel = texto(p.celular, 30), em = texto(p.email, 120);
        if (!nom && !tel && !cel && !em) continue;
        await db.query(`INSERT INTO alumno_parientes (alumno_id, parentesco, nombre, telefono, celular, email) VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (alumno_id, parentesco) DO UPDATE SET nombre = COALESCE(NULLIF($3,''), alumno_parientes.nombre), telefono = COALESCE(NULLIF($4,''), alumno_parientes.telefono),
            celular = COALESCE(NULLIF($5,''), alumno_parientes.celular), email = COALESCE(NULLIF($6,''), alumno_parientes.email)`,
          [id, k2, nom || null, tel || null, cel || null, /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em) ? em : null]);
      }
      actualizados++;
    }
    auditar(req, 'alumnos_datos', 0, 'importar', 'Importó datos de alumnos desde Excel: ' + actualizados + ' actualizados');
    res.json({ actualizados, sin_coincidencia: sinCoincidencia.slice(0, 100), n_sin: sinCoincidencia.length, ambiguos: ambiguos.slice(0, 50) });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo importar' }); }
});

// ───────── Médico ─────────
const MED_TXT = ['alergia', 'enfermedad', 'discapacidad', 'experiencia_traumatica', 'recomendacion', 'medicamentos', 'vacunas'];
router.get('/alumnos/:id/medica', verificarToken, ver, async (req, res) => {
  const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  try {
    const r = await db.query('SELECT * FROM alumno_ficha_medica WHERE alumno_id = $1', [id]);
    const m = r.rows[0] || {};
    let imc = []; try { imc = JSON.parse(m.imc || '[]'); } catch (e) {}
    while (imc.length < 4) imc.push({ talla: '', peso: '' });
    res.json({ ...MED_TXT.reduce((o, k) => (o[k] = m[k] || '', o), {}), covid_dosis: m.covid_dosis || '', hemoglobina: m.hemoglobina || '', tipo_sangre: m.tipo_sangre || '', tipo_parto: m.tipo_parto || '', imc: imc.slice(0, 4), actualizado_por: m.actualizado_por || '', actualizado_en: m.actualizado_en || null });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo cargar la ficha médica' }); }
});
router.put('/alumnos/:id/medica', verificarToken, escribir, async (req, res) => {
  const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  const b = req.body || {};
  const SANGRE = ['', 'O+', 'O-', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-'], PARTO = ['', 'Normal', 'Cesárea'], DOSIS = ['', 'Ninguna', '1 dosis', '2 dosis', '3 dosis', '4 dosis'];
  if (!SANGRE.includes(b.tipo_sangre || '') || !PARTO.includes(b.tipo_parto || '') || !DOSIS.includes(b.covid_dosis || '')) return res.status(400).json({ error: 'Alguna opción no es válida' });
  const imc = [];
  for (let i = 0; i < 4; i++) {
    const x = (Array.isArray(b.imc) && b.imc[i]) || {};
    const t = x.talla === '' || x.talla == null ? '' : Number(x.talla), p = x.peso === '' || x.peso == null ? '' : Number(x.peso);
    if ((t !== '' && !(t >= 40 && t <= 230)) || (p !== '' && !(p >= 2 && p <= 200))) return res.status(400).json({ error: 'Talla (cm) o peso (kg) fuera de rango en el periodo ' + (i + 1) });
    imc.push({ talla: t, peso: p });
  }
  try {
    const a = await alumnoExiste(id); if (!a) return res.status(404).json({ error: 'Alumno no encontrado' });
    const v = MED_TXT.map(k => texto(b[k], 1000) || null);
    await db.query(
      `INSERT INTO alumno_ficha_medica (alumno_id, alergia, enfermedad, discapacidad, experiencia_traumatica, recomendacion, medicamentos, vacunas, covid_dosis, hemoglobina, tipo_sangre, tipo_parto, imc, actualizado_por, actualizado_en)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
       ON CONFLICT (alumno_id) DO UPDATE SET alergia=$2, enfermedad=$3, discapacidad=$4, experiencia_traumatica=$5, recomendacion=$6, medicamentos=$7, vacunas=$8, covid_dosis=$9, hemoglobina=$10, tipo_sangre=$11, tipo_parto=$12, imc=$13, actualizado_por=$14, actualizado_en=NOW()`,
      [id, ...v, b.covid_dosis || null, texto(b.hemoglobina, 30) || null, b.tipo_sangre || null, b.tipo_parto || null, JSON.stringify(imc), nombreUsuario(req.usuario)]);
    auditar(req, 'alumno_ficha_medica', id, 'editar', 'Ficha médica de ' + a.apellidos_nombres);
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo guardar la ficha médica' }); }
});

function crud(ruta, tabla, etiqueta, validar, columnas, sel) {
  router.get('/alumnos/:id/' + ruta, verificarToken, ver, async (req, res) => {
    const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
    try { res.json((await db.query(`SELECT id, to_char(fecha,'YYYY-MM-DD') AS fecha, ${sel}, autor_nombre FROM ${tabla} WHERE alumno_id = $1 AND activo = true ORDER BY fecha DESC, id DESC LIMIT 300`, [id])).rows); }
    catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo cargar' }); }
  });
  router.post('/alumnos/:id/' + ruta, verificarToken, escribir, async (req, res) => {
    const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
    const v = validar(req.body || {}); if (v.error) return res.status(400).json({ error: v.error });
    try {
      const a = await alumnoExiste(id); if (!a) return res.status(404).json({ error: 'Alumno no encontrado' });
      const cols = ['alumno_id', 'fecha', ...columnas, 'autor_nombre'];
      const vals = [id, v.fecha, ...columnas.map(c => v[c]), nombreUsuario(req.usuario)];
      const r = await db.query(`INSERT INTO ${tabla} (${cols.join(',')}) VALUES (${cols.map((c, i) => '$' + (i + 1) + (c === 'fecha' ? '::date' : '')).join(',')}) RETURNING id`, vals);
      auditar(req, tabla, r.rows[0].id, 'crear', etiqueta + ' de ' + a.apellidos_nombres);
      res.status(201).json({ id: r.rows[0].id });
    } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo guardar' }); }
  });
  router.delete('/' + ruta + '/:id', verificarToken, escribir, async (req, res) => {
    const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'No válido' });
    try {
      const r = await db.query(`UPDATE ${tabla} SET activo = false WHERE id = $1 AND activo = true RETURNING alumno_id`, [id]);
      if (!r.rows.length) return res.status(404).json({ error: 'No encontrado' });
      auditar(req, tabla, id, 'eliminar', 'Quitó ' + etiqueta.toLowerCase());
      res.json({ ok: true });
    } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo eliminar' }); }
  });
}
const fechaHora = (b) => {
  const fecha = String(b.fecha || ''); if (!FECHA.test(fecha) || isNaN(new Date(fecha))) return { error: 'La fecha es obligatoria' };
  const hora = b.hora ? String(b.hora) : ''; if (hora && !HORA.test(hora)) return { error: 'La hora no es válida' };
  return { fecha, hora: hora || null };
};
crud('citas', 'alumno_citas', 'Cita', (b) => {
  const f = fechaHora(b); if (f.error) return f;
  const motivo = texto(b.motivo, 200); if (!motivo) return { error: 'Escribe el motivo' };
  const estado = ['Pendiente', 'Atendida', 'Cancelada'].includes(b.estado) ? b.estado : 'Pendiente';
  return { ...f, motivo, con_quien: texto(b.con_quien, 120) || null, estado };
}, ['hora', 'motivo', 'con_quien', 'estado'], 'hora, motivo, con_quien, estado');
crud('atenciones', 'alumno_atenciones', 'Atención de enfermería', (b) => {
  const f = fechaHora(b); if (f.error) return f;
  const sintomas = texto(b.sintomas, 1000); if (!sintomas) return { error: 'Escribe los síntomas' };
  return { ...f, sintomas, tratamiento: texto(b.tratamiento, 1000) || null };
}, ['hora', 'sintomas', 'tratamiento'], 'hora, sintomas, tratamiento');

// Asistencia del alumno (lee lo que ya registra el auxiliar)
router.get('/alumnos/:id/asistencia', verificarToken, ver, async (req, res) => {
  const id = idValido(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  const desde = String(req.query.desde || ''), hasta = String(req.query.hasta || desde);
  if (!FECHA.test(desde) || !FECHA.test(hasta) || new Date(hasta) < new Date(desde) || (new Date(hasta) - new Date(desde)) / 86400000 > 400) return res.status(400).json({ error: 'Rango de fechas no válido' });
  try {
    const r = await db.query(`SELECT to_char(fecha,'YYYY-MM-DD') AS fecha, estado, observacion FROM asistencias WHERE alumno_id = $1 AND fecha BETWEEN $2::date AND $3::date ORDER BY fecha`, [id, desde, hasta]);
    res.json(r.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo cargar la asistencia' }); }
});

module.exports = router;

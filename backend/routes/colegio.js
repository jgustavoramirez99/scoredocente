const express = require('express');
const router = express.Router();
const db = require('../db');
const { verificarToken } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');

// Colegio → Registro de notas (estilo Cubicol): matriz alumno × columnas (capacidades) con A / B / C / AD.
//  · Ver: Gerente, Directora, Coordinador general y los tutores (solo sus salones).
//  · Escribir: Gerente (todo) y tutores (solo sus salones, mientras el periodo no esté bloqueado).
//  · Bloquear / desbloquear un periodo y configurar las columnas de un curso: solo el Gerente.
router.use(verificarToken);
const VEN = ['A', 'B', 'C', 'AD'];
const ROLES_VER = ['director', 'directora', 'coordinador_general', 'tutor'];
const idv = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const txt = (v, m) => String(v == null ? '' : v).replace(/\u0000/g, '').trim().slice(0, m);
const nivelDe = (s) => { const t = [s.nivel, s.grado, s.nombre].map(x => String(x || '').toLowerCase()).join(' '); return t.includes('secundaria') ? 'Secundaria' : t.includes('primaria') ? 'Primaria' : 'Inicial'; };
const ver = (req, res, next) => ROLES_VER.includes(req.usuario.rol) ? next() : res.status(403).json({ error: 'Sin permiso' });
const soloGerente = (req, res, next) => req.usuario.rol === 'director' ? next() : res.status(403).json({ error: 'Solo el Gerente General puede hacer esto' });

// Estructura por defecto (igual a la de Cubicol para Comunicación); el Gerente la puede cambiar por curso y nivel.
const ESTRUCTURA_BASE = { grupos: [
  { nombre: 'Compt1', cols: ['Cap1', 'Cap2', 'Cap3', 'Cap4', 'Cap5', 'Cap6'] },
  { nombre: 'Compt2', cols: ['Cap1', 'Cap2', 'Cap3', 'EM', 'EB'] },
  { nombre: 'Compt3', cols: ['Cap1', 'Cap2', 'Cap3', 'Cap4'] }], transversales: ['GESTIONA', 'TIC'] };
// Normaliza (y valida) la estructura. Acepta el formato simple (textos) y el completo (objetos con descripción, peso, orden, visible).
//  · grupo = competencia con capacidades (columnas + Prom); transversal = competencia sin capacidades.
//  · "abrev" es la abreviatura y a la vez la clave con que se guardan las notas.
function estructuraValida(e) {
  if (!e || !Array.isArray(e.grupos) || !e.grupos.length || e.grupos.length > 12) return null;
  const lim = (x, m) => txt(x, m).replace(/\|/g, '');
  const peso = (x) => { const n = Number(x); return Number.isFinite(n) && n > 0 && n <= 10 ? Math.round(n * 100) / 100 : 1; };
  const item = (x, i) => { const o = (x && typeof x === 'object') ? x : { abrev: x }; const abrev = lim(o.abrev != null ? o.abrev : o.nombre, 14); if (!abrev) return null;
    return { abrev, nombre: lim(o.nombre != null ? o.nombre : abrev, 40) || abrev, descripcion: txt(o.descripcion, 300), peso: peso(o.peso), orden: Number.isInteger(Number(o.orden)) && Number(o.orden) > 0 ? Number(o.orden) : i + 1, visible: o.visible !== false }; };
  const grupos = [];
  for (let i = 0; i < e.grupos.length; i++) {
    const g = item(e.grupos[i], i); if (!g) return null;
    const cols = (Array.isArray(e.grupos[i].cols) ? e.grupos[i].cols : []).map((c, k) => item(c, k)); if (!cols.length || cols.some(c => !c) || cols.length > 12) return null;
    if (new Set(cols.map(c => c.abrev)).size !== cols.length) return null; g.cols = cols; grupos.push(g);
  }
  if (new Set(grupos.map(g => g.abrev)).size !== grupos.length) return null;
  const trans = (Array.isArray(e.transversales) ? e.transversales : []).map((t, i) => item(t, i)); if (trans.some(t => !t) || trans.length > 8 || new Set(trans.map(t => t.abrev)).size !== trans.length) return null;
  if (trans.some(t => grupos.some(g => g.abrev === t.abrev))) return null;
  return { grupos, transversales: trans };
}
const clavesDe = (est) => { const k = []; est.grupos.forEach(g => g.cols.forEach(c => k.push(g.abrev + '|' + c.abrev))); est.transversales.forEach(t => k.push('T|' + t.abrev)); return new Set(k); };

async function salonesPermitidos(u) {
  if (u.rol === 'tutor') return (await db.query('SELECT s.id, s.nombre, s.nivel, s.grado, s.seccion FROM salones s JOIN tutor_salones t ON t.salon_id = s.id WHERE t.usuario_id = $1 ORDER BY s.orden, s.id', [u.id])).rows;
  return (await db.query('SELECT id, nombre, nivel, grado, seccion FROM salones ORDER BY orden, id')).rows;
}
async function accesoSalon(u, salonId) { const l = await salonesPermitidos(u); return l.find(s => s.id === salonId) || null; }
async function estructuraDe(cursoId, nivel) {
  const r = await db.query('SELECT estructura FROM cn_estructuras WHERE curso_id = $1 AND nivel = $2', [cursoId, nivel]);
  return (r.rows[0] && estructuraValida(r.rows[0].estructura)) || estructuraValida(ESTRUCTURA_BASE);
}

router.get('/config', ver, async (req, res) => {
  try {
    const sal = await salonesPermitidos(req.usuario);
    const cursos = (await db.query('SELECT id, nombre, niveles FROM intranet_cursos WHERE activo = true ORDER BY orden, nombre')).rows;
    const bim = (await db.query('SELECT numero, nombre, inicio::text AS inicio, fin::text AS fin FROM intranet_bimestres WHERE anio = $1 ORDER BY numero', [new Date().getFullYear()])).rows;
    const hoy = new Date().toISOString().slice(0, 10); let actual = 1; bim.forEach(b => { if (b.inicio <= hoy) actual = b.numero; });
    res.json({ puede_escribir: req.usuario.rol === 'director' || req.usuario.rol === 'tutor', es_gerente: req.usuario.rol === 'director', periodo_actual: actual,
      salones: sal.map(s => ({ id: s.id, nombre: s.nombre, nivel: nivelDe(s) })), cursos: cursos.map(c => ({ id: c.id, nombre: c.nombre, niveles: String(c.niveles || '').split(',').map(x => x.trim()) })) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar la configuración' }); }
});

router.get('/registro', ver, async (req, res) => {
  const salonId = idv(req.query.salon_id), cursoId = idv(req.query.curso_id), periodo = parseInt(req.query.periodo, 10), ret = req.query.retirados === '1';
  if (!salonId || !cursoId || !(periodo >= 1 && periodo <= 4)) return res.status(400).json({ error: 'Elige salón, curso y periodo' });
  try {
    const sal = await accesoSalon(req.usuario, salonId); if (!sal) return res.status(403).json({ error: 'Ese salón no es tuyo' });
    const cu = (await db.query('SELECT id, nombre FROM intranet_cursos WHERE id = $1', [cursoId])).rows[0]; if (!cu) return res.status(404).json({ error: 'Curso no encontrado' });
    const nivel = nivelDe(sal), est = await estructuraDe(cursoId, nivel);
    const al = (await db.query(`SELECT id, numero, apellidos_nombres, activo, (foto IS NOT NULL) AS tiene_foto FROM alumnos WHERE salon_id = $1 AND ($2 OR activo = true) ORDER BY apellidos_nombres`, [salonId, ret])).rows;
    const nr = (await db.query('SELECT alumno_id, clave, valor FROM cn_notas WHERE curso_id = $1 AND periodo = $2 AND alumno_id = ANY($3::int[])', [cursoId, periodo, al.map(a => a.id)])).rows;
    const notas = {}; nr.forEach(n => { (notas[n.alumno_id] = notas[n.alumno_id] || {})[n.clave] = n.valor; });
    const bl = (await db.query('SELECT 1 FROM cn_bloqueos WHERE salon_id = $1 AND curso_id = $2 AND periodo = $3', [salonId, cursoId, periodo])).rows.length > 0;
    const tut = (await db.query("SELECT u.nombre FROM tutor_salones t JOIN usuarios u ON u.id = t.usuario_id WHERE t.salon_id = $1 ORDER BY u.nombre", [salonId])).rows.map(r => r.nombre);
    const esG = req.usuario.rol === 'director';
    res.json({ curso: cu.nombre, salon: sal.nombre, nivel, estructura: est, profesor: tut.join(' / '), bloqueado: bl,
      puede_editar: esG || (req.usuario.rol === 'tutor' && !bl),
      alumnos: al.map(a => ({ id: a.id, numero: a.numero, nombre: a.apellidos_nombres, activo: a.activo, tiene_foto: a.tiene_foto })), notas });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar el registro' }); }
});

router.put('/notas', ver, async (req, res) => {
  if (!['director', 'tutor'].includes(req.usuario.rol)) return res.status(403).json({ error: 'Solo el Gerente o el tutor del salón pueden registrar notas' });
  const b = req.body || {}, salonId = idv(b.salon_id), cursoId = idv(b.curso_id), periodo = parseInt(b.periodo, 10), cambios = Array.isArray(b.cambios) ? b.cambios : [];
  if (!salonId || !cursoId || !(periodo >= 1 && periodo <= 4)) return res.status(400).json({ error: 'Datos incompletos' });
  if (!cambios.length || cambios.length > 3000) return res.status(400).json({ error: 'No hay cambios para guardar' });
  const client = await db.connect();
  try {
    const sal = await accesoSalon(req.usuario, salonId); if (!sal) { client.release(); return res.status(403).json({ error: 'Ese salón no es tuyo' }); }
    if (req.usuario.rol !== 'director' && (await db.query('SELECT 1 FROM cn_bloqueos WHERE salon_id = $1 AND curso_id = $2 AND periodo = $3', [salonId, cursoId, periodo])).rows.length) { client.release(); return res.status(423).json({ error: 'Este periodo está bloqueado. Pide al Gerente que lo desbloquee.' }); }
    const claves = clavesDe(await estructuraDe(cursoId, nivelDe(sal)));
    const ids = new Set((await db.query('SELECT id FROM alumnos WHERE salon_id = $1', [salonId])).rows.map(r => r.id));
    for (const c of cambios) {
      const v = String(c && c.valor == null ? '' : c.valor).trim().toUpperCase();
      if (!ids.has(Number(c.alumno_id))) { client.release(); return res.status(400).json({ error: 'Hay un alumno que no es de este salón' }); }
      if (!claves.has(String(c.clave))) { client.release(); return res.status(400).json({ error: 'Hay una columna que no existe en este curso' }); }
      if (v !== '' && !VEN.includes(v)) { client.release(); return res.status(400).json({ error: 'Solo se permite A, B, C o AD' }); }
      c._v = v;
    }
    await client.query('BEGIN');
    for (const c of cambios) {
      if (c._v === '') await client.query('DELETE FROM cn_notas WHERE alumno_id = $1 AND curso_id = $2 AND periodo = $3 AND clave = $4', [c.alumno_id, cursoId, periodo, c.clave]);
      else await client.query(`INSERT INTO cn_notas (alumno_id, curso_id, periodo, clave, valor, usuario_id, actualizado_en) VALUES ($1,$2,$3,$4,$5,$6,NOW())
        ON CONFLICT (alumno_id, curso_id, periodo, clave) DO UPDATE SET valor = EXCLUDED.valor, usuario_id = EXCLUDED.usuario_id, actualizado_en = NOW()`, [c.alumno_id, cursoId, periodo, c.clave, c._v, req.usuario.id]);
    }
    await client.query('COMMIT');
    await registrarAuditoria({ tabla: 'cn_notas', registro_id: cursoId, accion: 'notas', usuario: req.usuario, descripcion: 'Registró ' + cambios.length + ' nota(s) · ' + sal.nombre + ' · curso ' + cursoId + ' · bimestre ' + periodo });
    res.json({ ok: true, guardadas: cambios.length });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.error(e); res.status(500).json({ error: 'No se pudo guardar' }); } finally { client.release(); }
});

router.put('/bloqueo', soloGerente, async (req, res) => {
  const b = req.body || {}, salonId = idv(b.salon_id), cursoId = idv(b.curso_id), periodo = parseInt(b.periodo, 10);
  if (!salonId || !cursoId || !(periodo >= 1 && periodo <= 4)) return res.status(400).json({ error: 'Datos incompletos' });
  try {
    if (b.bloqueado) await db.query('INSERT INTO cn_bloqueos (salon_id, curso_id, periodo) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [salonId, cursoId, periodo]);
    else await db.query('DELETE FROM cn_bloqueos WHERE salon_id = $1 AND curso_id = $2 AND periodo = $3', [salonId, cursoId, periodo]);
    await registrarAuditoria({ tabla: 'cn_bloqueos', registro_id: cursoId, accion: b.bloqueado ? 'bloquear' : 'desbloquear', usuario: req.usuario, descripcion: (b.bloqueado ? 'Bloqueó' : 'Desbloqueó') + ' notas del salón ' + salonId + ', curso ' + cursoId + ', bimestre ' + periodo });
    res.json({ ok: true, bloqueado: !!b.bloqueado });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cambiar el bloqueo' }); }
});

router.put('/estructura', soloGerente, async (req, res) => {
  const b = req.body || {}, cursoId = idv(b.curso_id), nivel = ['Inicial', 'Primaria', 'Secundaria'].includes(b.nivel) ? b.nivel : null, est = estructuraValida(b.estructura);
  if (!cursoId || !nivel) return res.status(400).json({ error: 'Elige curso y nivel' });
  if (!est) return res.status(400).json({ error: 'Estructura no válida: revisa que las abreviaturas no se repitan y que cada competencia tenga sus datos' });
  try {
    if (!(await db.query('SELECT 1 FROM intranet_cursos WHERE id = $1', [cursoId])).rows.length) return res.status(404).json({ error: 'Curso no encontrado' });
    // no se puede quitar una columna que ya tiene notas (se oculta con el ojito)
    const antes = clavesDe(await estructuraDe(cursoId, nivel)), ahora = clavesDe(est), quitadas = Array.from(antes).filter(k => !ahora.has(k));
    if (quitadas.length) {
      const usadas = (await db.query('SELECT DISTINCT n.clave FROM cn_notas n JOIN alumnos a ON a.id = n.alumno_id JOIN salones s ON s.id = a.salon_id WHERE n.curso_id = $1 AND n.clave = ANY($2::text[])', [cursoId, quitadas])).rows.filter(r => true);
      if (usadas.length) return res.status(400).json({ error: 'No se puede quitar ' + usadas.map(u => u.clave.replace('|', ' › ')).join(', ') + ': ya tiene notas. Mejor ocúltala con el ojito.' });
    }
    await db.query(`INSERT INTO cn_estructuras (curso_id, nivel, estructura) VALUES ($1,$2,$3::jsonb) ON CONFLICT (curso_id, nivel) DO UPDATE SET estructura = EXCLUDED.estructura`, [cursoId, nivel, JSON.stringify(est)]);
    await registrarAuditoria({ tabla: 'cn_estructuras', registro_id: cursoId, accion: 'editar', usuario: req.usuario, descripcion: 'Configuró las evaluaciones del curso ' + cursoId + ' (' + nivel + ')' });
    res.json({ ok: true, estructura: est });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo guardar la estructura' }); }
});

router.get('/foto/:id', ver, async (req, res) => {
  const id = idv(req.params.id); if (!id) return res.status(400).json({ error: 'Alumno no válido' });
  try {
    const r = (await db.query('SELECT salon_id, foto FROM alumnos WHERE id = $1', [id])).rows[0]; if (!r) return res.status(404).json({ error: 'No encontrado' });
    if (!(await accesoSalon(req.usuario, r.salon_id))) return res.status(403).json({ error: 'Sin permiso' });
    res.json({ foto: r.foto || null });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar la foto' }); }
});

module.exports = router;

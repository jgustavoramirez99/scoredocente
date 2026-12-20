const express = require('express');
const router = express.Router();
const db = require('../db');
const { verificarToken } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');

// Comunicados: mensajes que el Gerente/Directora envía a grupos.
//  - Cuentas (profesores, personal): llegan a su bandeja de Mensajes (una por cuenta).
//  - Familias: los apoderados no tienen cuenta; se arma la lista con su celular
//    para enviar por WhatsApp (wa.me) y el comunicado queda registrado.
//  - Alumnos: todavía no tienen cuenta ni contacto propio, por eso no se envía.
const GESTION = ['director', 'directora'];
const GRUPOS = {
  profesores: ['instructor', 'docente', 'tutor'],
  personal: ['director', 'directora', 'coordinador_general', 'auxiliar', 'psicologa'],
  direccion: ['director', 'directora', 'coordinador_general']
};
// Qué puede hacer cada rol:
//  cuentas: 'todos' (profesores + personal) | 'direccion' (solo escribir a la dirección)
//  salones: 'todos' | 'propios' (los salones asignados al tutor) | 'ninguno'
const PERMISOS = {
  director: { cuentas: 'todos', salones: 'todos', alumnos: true },
  directora: { cuentas: 'todos', salones: 'todos', alumnos: true },
  coordinador_general: { cuentas: 'todos', salones: 'todos', alumnos: true },
  psicologa: { cuentas: 'direccion', salones: 'todos' },
  auxiliar: { cuentas: 'direccion', salones: 'todos' },
  tutor: { cuentas: 'direccion', salones: 'propios' },
  instructor: { cuentas: 'direccion', salones: 'ninguno' },
  docente: { cuentas: 'direccion', salones: 'ninguno' }
};
const permiso = (req, res, next) => {
  const p = PERMISOS[req.usuario.rol];
  if (!p) return res.status(403).json({ error: 'Sin permiso' });
  req.perm = p; next();
};
const gestion = permiso;
const esGestion = (u) => GESTION.includes(u.rol);
async function salonesPermitidos(req) {
  if (req.perm.salones === 'todos') return null;           // null = cualquiera
  if (req.perm.salones === 'ninguno') return [];
  const r = await db.query('SELECT salon_id FROM tutor_salones WHERE usuario_id = $1', [req.usuario.id]);
  return r.rows.map(x => x.salon_id);
}
const txt = (v, max) => (v == null ? '' : String(v)).replace(/\u0000/g, '').trim().slice(0, max);
const ids = (a) => Array.isArray(a) ? [...new Set(a.map(n => parseInt(n, 10)).filter(n => n > 0))].slice(0, 2000) : [];

function normalizarCel(c) {
  const d = String(c || '').replace(/\D/g, '');
  if (d.length === 9 && d[0] === '9') return '51' + d;
  if (d.length === 11 && d.startsWith('519')) return d;
  return null;
}

async function familiasDeSalones(salonIds) {
  if (!salonIds.length) return [];
  const r = await db.query(
    `SELECT a.id, a.apellidos_nombres, a.celular_apoderado, s.nombre AS salon
     FROM alumnos a JOIN salones s ON s.id = a.salon_id
     WHERE a.activo = true AND a.salon_id = ANY($1::int[])
     ORDER BY s.orden, a.numero`, [salonIds]);
  return r.rows.map(x => ({ alumno_id: x.id, alumno: x.apellidos_nombres, salon: x.salon, celular: normalizarCel(x.celular_apoderado) }));
}

// Opciones para el selector "Para"
router.get('/destinatarios', verificarToken, gestion, async (req, res) => {
  try {
    const u = await db.query(`SELECT id, nombre, rol FROM usuarios WHERE activo = true AND id <> $1 ORDER BY nombre`, [req.usuario.id]);
    const permitidos = await salonesPermitidos(req);
    const s = permitidos && !permitidos.length ? { rows: [] } : await db.query(
      `SELECT s.id, s.nombre, COUNT(a.id)::int AS alumnos,
              COUNT(a.id) FILTER (WHERE a.celular_apoderado ~ '^[[:space:]]*9[0-9]{8}[[:space:]]*$')::int AS con_celular
       FROM salones s LEFT JOIN alumnos a ON a.salon_id = s.id AND a.activo = true
       ${permitidos ? 'WHERE s.id = ANY($1::int[])' : ''}
       GROUP BY s.id, s.nombre, s.orden ORDER BY s.orden`, permitidos ? [permitidos] : []);
    const todos = req.perm.cuentas === 'todos';
    res.json({
      perm: { profesores: todos, personal: true, personal_titulo: todos ? 'PERSONAL DEL COLEGIO' : 'DIRECCIÓN', familias: req.perm.salones !== 'ninguno', alumnos: !!req.perm.alumnos },
      profesores: todos ? u.rows.filter(x => GRUPOS.profesores.includes(x.rol)) : [],
      personal: u.rows.filter(x => (todos ? GRUPOS.personal : GRUPOS.direccion).includes(x.rol)),
      salones: s.rows
    });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudieron cargar los destinatarios' }); }
});

// Enviar
router.post('/', verificarToken, gestion, async (req, res) => {
  const asunto = txt(req.body.asunto, 150);
  const texto = txt(req.body.texto, 2000 - 160);
  if (!asunto) return res.status(400).json({ error: 'Escribe el asunto' });
  if (!texto) return res.status(400).json({ error: 'Escribe el mensaje' });
  const cuentasPedidas = ids(req.body.cuentas_ids);
  const salonIds = ids(req.body.salones_ids);
  if (!cuentasPedidas.length && !salonIds.length) return res.status(400).json({ error: 'Elige al menos un destinatario' });
  try {
    const permitidos = await salonesPermitidos(req);
    if (salonIds.length && permitidos && !salonIds.every(i => permitidos.includes(i))) return res.status(403).json({ error: 'No puedes escribir a las familias de ese salón' });
    let cuentas = [];
    if (cuentasPedidas.length) {
      const roles = req.perm.cuentas === 'todos' ? GRUPOS.profesores.concat(GRUPOS.personal) : GRUPOS.direccion;
      const r = await db.query(`SELECT id, nombre FROM usuarios WHERE activo = true AND id <> $1 AND id = ANY($2::int[]) AND rol = ANY($3::text[])`, [req.usuario.id, cuentasPedidas, roles]);
      if (r.rows.length !== cuentasPedidas.filter(i => i !== req.usuario.id).length) return res.status(403).json({ error: 'No puedes escribir a alguno de esos destinatarios' });
      cuentas = r.rows;
    }
    const familias = await familiasDeSalones(salonIds);
    if (!cuentas.length && !familias.length) return res.status(400).json({ error: 'Los destinatarios elegidos no tienen a quién llegar' });
    const cuerpo = '📢 ' + asunto + '\n\n' + texto;
    for (const c of cuentas) {
      const m = await db.query(`INSERT INTO mensajes (remitente_id, destinatario_id, texto) VALUES ($1, $2, $3) RETURNING id`, [req.usuario.id, c.id, cuerpo]);
      await db.query(`INSERT INTO mensajes_leidos (mensaje_id, usuario_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [m.rows[0].id, req.usuario.id]);
    }
    const resumen = [];
    if (cuentas.length) resumen.push(cuentas.length + (cuentas.length === 1 ? ' cuenta' : ' cuentas'));
    if (salonIds.length) resumen.push('familias de ' + salonIds.length + (salonIds.length === 1 ? ' salón' : ' salones'));
    const ins = await db.query(
      `INSERT INTO intranet_comunicados (asunto, texto, remitente_id, remitente_nombre, n_cuentas, salones_ids, destino)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, creado_en`,
      [asunto, texto, req.usuario.id, req.usuario.nombre || '', cuentas.length, JSON.stringify(salonIds), resumen.join(' + ')]);
    registrarAuditoria({ tabla: 'intranet_comunicados', registro_id: ins.rows[0].id, accion: 'CREAR', usuario: req.usuario,
      descripcion: 'Comunicado «' + asunto + '» a ' + resumen.join(' + ') });
    res.json({ id: ins.rows[0].id, entregados: cuentas.length, familias, con_celular: familias.filter(f => f.celular).length });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo enviar el comunicado' }); }
});

// Historial de enviados
router.get('/', verificarToken, gestion, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT id, asunto, texto, remitente_nombre, destino, n_cuentas, salones_ids, creado_en
       FROM intranet_comunicados WHERE activo = true ${esGestion(req.usuario) ? '' : 'AND remitente_id = $1'}
       ORDER BY creado_en DESC, id DESC LIMIT 100`, esGestion(req.usuario) ? [] : [req.usuario.id]);
    res.json(r.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo cargar el historial' }); }
});

// Lista de familias (con celular) de un comunicado ya enviado, para volver a mandar por WhatsApp
router.get('/:id/familias', verificarToken, gestion, async (req, res) => {
  const id = parseInt(req.params.id, 10); if (!id) return res.status(400).json({ error: 'Inválido' });
  try {
    const r = await db.query(`SELECT salones_ids FROM intranet_comunicados WHERE id = $1 AND activo = true ${esGestion(req.usuario) ? '' : 'AND remitente_id = $2'}`, esGestion(req.usuario) ? [id] : [id, req.usuario.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'No existe' });
    let s = []; try { s = ids(JSON.parse(r.rows[0].salones_ids || '[]')); } catch (e) {}
    res.json(await familiasDeSalones(s));
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo cargar' }); }
});

router.delete('/:id', verificarToken, gestion, async (req, res) => {
  const id = parseInt(req.params.id, 10); if (!id) return res.status(400).json({ error: 'Inválido' });
  try {
    const r = await db.query(`UPDATE intranet_comunicados SET activo = false WHERE id = $1 AND activo = true ${esGestion(req.usuario) ? '' : 'AND remitente_id = $2'} RETURNING asunto`, esGestion(req.usuario) ? [id] : [id, req.usuario.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'No existe' });
    registrarAuditoria({ tabla: 'intranet_comunicados', registro_id: id, accion: 'ELIMINAR', usuario: req.usuario, descripcion: 'Se quitó del historial «' + r.rows[0].asunto + '»' });
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'No se pudo quitar' }); }
});

module.exports = router;

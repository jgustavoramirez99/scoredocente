const express = require('express');
const router = express.Router();
const db = require('../db');
const { esLaura } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');

// Tesorería (parte 2): Egresos, Órdenes de compra, Banco (conciliación) y Notas de crédito/débito.
// Se monta dentro de /api/tesoreria, que ya exige sesión y permiso de ver (Gerente, Directora, Laura).
const puedeEscribir = (u) => u.rol === 'director' || esLaura(u);
const escribir = (req, res, next) => puedeEscribir(req.usuario) ? next() : res.status(403).json({ error: 'Solo el Gerente o Laura pueden registrar movimientos' });
const soloGerente = (req, res, next) => req.usuario.rol === 'director' ? next() : res.status(403).json({ error: 'Solo el Gerente puede hacer esto' });
const num = (v) => { const n = Number(String(v == null ? '' : v).replace(',', '.')); return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN; };
const fechaOk = (f) => /^\d{4}-\d{2}-\d{2}$/.test(f || '') && !isNaN(new Date(f + 'T12:00:00'));
const ids = (a) => Array.isArray(a) ? Array.from(new Set(a.map(Number).filter(n => Number.isInteger(n) && n > 0))).slice(0, 500) : [];
const autor = (u) => u.nombre || u.email || '';
const pend = (p) => Math.round((Number(p.monto) - Number(p.beca) - Number(p.exo_dscto) - Number(p.dscto_anticipado) - Number(p.pagado)) * 100) / 100;
const nro = (serie, n) => serie + '-' + String(n).padStart(8, '0');
const ORIGENES = ['Caja', 'Banco', 'Yape', 'Plin', 'Transferencia'];
const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

// Siguiente número de un talonario (bloquea la fila hasta terminar la transacción)
async function tomarNumero(client, talonarioId, tipo, manual) {
  const t = await client.query('SELECT * FROM tes_talonarios WHERE id = $1 AND activo = true AND tipo = $2 FOR UPDATE', [talonarioId, tipo]);
  if (!t.rows.length) throw { http: 400, msg: 'Talonario no válido' };
  let n = t.rows[0].correlativo + 1;
  if (manual != null) { n = parseInt(manual, 10); if (!(n > 0)) throw { http: 400, msg: 'Número inválido' }; }
  if (n > t.rows[0].correlativo) await client.query('UPDATE tes_talonarios SET correlativo = $1 WHERE id = $2', [n, talonarioId]);
  return { serie: t.rows[0].serie, numero: n };
}
async function enTransaccion(res, fn, errorMsg) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e && e.http) { res.status(e.http).json({ error: e.msg }); return undefined; }
    if (e && e.code === '23505') { res.status(400).json({ error: 'Ya existe un documento con ese número' }); return undefined; }
    console.error(e); res.status(500).json({ error: errorMsg }); return undefined;
  } finally { client.release(); }
}

// ───────────────────────── EGRESOS ─────────────────────────
function validarItemsEgreso(items) {
  if (!Array.isArray(items) || !items.length || items.length > 40) throw { http: 400, msg: 'Agrega al menos un ítem al detalle' };
  let total = 0;
  const out = items.map(it => {
    const concepto = String(it.concepto || '').trim().slice(0, 150), cant = it.cantidad == null || it.cantidad === '' ? 1 : parseInt(it.cantidad, 10);
    const unit = num(it.monto_unit), igv = num(it.igv || 0);
    if (!concepto) throw { http: 400, msg: 'Un ítem no tiene concepto' };
    if (!(unit > 0) || !(cant >= 1) || cant > 1000 || !(igv >= 0)) throw { http: 400, msg: 'Montos inválidos en "' + concepto + '"' };
    const monto = Math.round(unit * cant * 100) / 100, tot = Math.round((monto + igv) * 100) / 100;
    total += tot;
    return { anio: parseInt(it.anio, 10) || null, mes: parseInt(it.mes, 10) || 0, concepto, unit, cant, monto, igv, tot };
  });
  return { items: out, total: Math.round(total * 100) / 100 };
}
router.get('/egresos', async (req, res) => {
  const tipo = ['LIBRE', 'RENDIBLE'].includes(req.query.tipo) ? req.query.tipo : null, q = String(req.query.buscar || '').trim().slice(0, 60);
  try {
    const r = await db.query(`SELECT e.id, e.tipo, e.serie, e.numero, e.nombre, e.dni, e.fec_egr, e.origen, e.total, e.anulado, e.rendido, e.comentario, e.doc_tipo, e.doc_serie, e.doc_numero,
        (e.adjunto_nombre IS NOT NULL) AS tiene_adjunto,
        (SELECT string_agg(i.concepto, ', ' ORDER BY i.id) FROM tes_egreso_items i WHERE i.egreso_id = e.id) AS conceptos
        FROM tes_egresos e WHERE e.activo = true AND ($1::text IS NULL OR e.tipo = $1) AND ($2 = '' OR e.nombre ILIKE '%' || $2 || '%')
        ORDER BY e.fec_egr DESC, e.id DESC LIMIT 300`, [tipo, q]);
    res.json(r.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar los egresos' }); }
});
router.get('/egresos/:id', async (req, res) => {
  try {
    const e = await db.query('SELECT id, talonario_id, serie, numero, tipo, nombre, dni, fec_egr, doc_tipo, doc_serie, doc_numero, origen, comentario, total, rendido, anulado, adjunto_nombre, creado_por FROM tes_egresos WHERE id = $1 AND activo = true', [Number(req.params.id)]);
    if (!e.rows.length) return res.status(404).json({ error: 'Egreso no encontrado' });
    const i = await db.query('SELECT * FROM tes_egreso_items WHERE egreso_id = $1 ORDER BY id', [e.rows[0].id]);
    res.json({ ...e.rows[0], items: i.rows });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar el egreso' }); }
});
router.get('/egresos/:id/adjunto', async (req, res) => {
  try {
    const r = await db.query('SELECT adjunto, adjunto_nombre, adjunto_mime FROM tes_egresos WHERE id = $1 AND activo = true AND adjunto IS NOT NULL', [Number(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Sin adjunto' });
    res.setHeader('Content-Type', r.rows[0].adjunto_mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="' + String(r.rows[0].adjunto_nombre || 'adjunto').replace(/[^A-Za-z0-9._-]/g, '_') + '"');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(r.rows[0].adjunto);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo descargar' }); }
});
router.post('/egresos', escribir, async (req, res) => {
  const b = req.body || {};
  const tipo = b.tipo === 'RENDIBLE' ? 'RENDIBLE' : 'LIBRE', nombre = String(b.nombre || '').trim().slice(0, 150), dni = String(b.dni || '').replace(/\D/g, '').slice(0, 12);
  const origen = ORIGENES.includes(b.origen) ? b.origen : 'Caja', comentario = String(b.comentario || '').trim().slice(0, 500);
  const docTipo = ['', 'Factura', 'Boleta', 'Recibo', 'Ticket', 'Otro'].includes(b.doc_tipo || '') ? (b.doc_tipo || null) : null;
  const docSerie = String(b.doc_serie || '').trim().slice(0, 10), docNumero = String(b.doc_numero || '').trim().slice(0, 20);
  if (!nombre) return res.status(400).json({ error: 'Escribe el nombre del beneficiario' });
  if (dni && (dni.length < 8)) return res.status(400).json({ error: 'El DNI/RUC debe tener al menos 8 dígitos' });
  if (!fechaOk(b.fec_egr)) return res.status(400).json({ error: 'Fecha inválida' });
  const tal = Number(b.talonario_id); if (!Number.isInteger(tal)) return res.status(400).json({ error: 'Elige un talonario' });
  let adj = null;
  if (b.adjunto && b.adjunto.base64) {
    const buf = Buffer.from(String(b.adjunto.base64), 'base64');
    if (!buf.length || buf.length > 3 * 1024 * 1024) return res.status(400).json({ error: 'El comprobante adjunto debe pesar máximo 3 MB' });
    const mime = String(b.adjunto.mime || '');
    if (!['application/pdf', 'image/png', 'image/jpeg'].includes(mime)) return res.status(400).json({ error: 'El comprobante debe ser PDF, PNG o JPG' });
    adj = { buf, mime, nombre: String(b.adjunto.nombre || 'comprobante').slice(0, 150) };
  }
  const out = await enTransaccion(res, async (client) => {
    const v = validarItemsEgreso(b.items);
    const n = await tomarNumero(client, tal, 'egreso', b.editar_numero ? b.numero : null);
    const e = await client.query(`INSERT INTO tes_egresos (talonario_id, serie, numero, tipo, nombre, dni, fec_egr, doc_tipo, doc_serie, doc_numero, origen, comentario, total, adjunto_nombre, adjunto_mime, adjunto, creado_por)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
      [tal, n.serie, n.numero, tipo, nombre, dni || null, b.fec_egr, docTipo, docSerie || null, docNumero || null, origen, comentario, v.total, adj ? adj.nombre : null, adj ? adj.mime : null, adj ? adj.buf : null, autor(req.usuario)]);
    for (const i of v.items) await client.query('INSERT INTO tes_egreso_items (egreso_id, anio, mes, concepto, monto_unit, cantidad, monto, igv, total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [e.rows[0].id, i.anio, i.mes, i.concepto, i.unit, i.cant, i.monto, i.igv, i.tot]);
    return { id: e.rows[0].id, serie: n.serie, numero: n.numero, total: v.total };
  }, 'No se pudo grabar el egreso');
  if (!out) return;
  await registrarAuditoria({ tabla: 'tes_egresos', registro_id: out.id, accion: 'crear', usuario: req.usuario, descripcion: 'Egreso ' + nro(out.serie, out.numero) + ' S/ ' + out.total.toFixed(2) + ' a ' + nombre, datos: { tipo, origen, total: out.total } });
  res.json({ ok: true, ...out });
});
router.put('/egresos/:id/rendir', escribir, async (req, res) => {
  try {
    const r = await db.query("UPDATE tes_egresos SET rendido = true WHERE id = $1 AND activo = true AND tipo = 'RENDIBLE' AND anulado = false RETURNING id", [Number(req.params.id)]);
    if (!r.rows.length) return res.status(400).json({ error: 'Solo los egresos rendibles vigentes se pueden rendir' });
    await registrarAuditoria({ tabla: 'tes_egresos', registro_id: r.rows[0].id, accion: 'rendir', usuario: req.usuario, descripcion: 'Marcó como rendido un egreso', datos: {} });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo marcar' }); }
});
router.post('/egresos/:id/anular', soloGerente, async (req, res) => {
  try {
    const r = await db.query('UPDATE tes_egresos SET anulado = true, anulado_por = $1 WHERE id = $2 AND activo = true AND anulado = false RETURNING id, serie, numero', [autor(req.usuario), Number(req.params.id)]);
    if (!r.rows.length) return res.status(400).json({ error: 'El egreso no existe o ya está anulado' });
    await registrarAuditoria({ tabla: 'tes_egresos', registro_id: r.rows[0].id, accion: 'anular', usuario: req.usuario, descripcion: 'Anuló el egreso ' + nro(r.rows[0].serie, r.rows[0].numero), datos: {} });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo anular' }); }
});
router.delete('/egresos/:id', soloGerente, async (req, res) => {
  try {
    const r = await db.query('UPDATE tes_egresos SET activo = false WHERE id = $1 AND activo = true RETURNING id, serie, numero', [Number(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Egreso no encontrado' });
    await registrarAuditoria({ tabla: 'tes_egresos', registro_id: r.rows[0].id, accion: 'eliminar', usuario: req.usuario, descripcion: 'Eliminó el egreso ' + nro(r.rows[0].serie, r.rows[0].numero), datos: {} });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo eliminar' }); }
});

// ── Órdenes de compra
router.get('/ordenes', async (req, res) => {
  try { res.json((await db.query('SELECT * FROM tes_ordenes ORDER BY fecha DESC, id DESC LIMIT 300')).rows); }
  catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar las órdenes' }); }
});
router.post('/ordenes', escribir, async (req, res) => {
  const proveedor = String(req.body.proveedor || '').trim().slice(0, 150), concepto = String(req.body.concepto || '').trim().slice(0, 200), monto = num(req.body.monto), comentario = String(req.body.comentario || '').trim().slice(0, 500);
  if (!proveedor || !concepto) return res.status(400).json({ error: 'Escribe el proveedor y el concepto' });
  if (!(monto > 0) || monto > 1000000) return res.status(400).json({ error: 'Monto inválido' });
  if (!fechaOk(req.body.fecha)) return res.status(400).json({ error: 'Fecha inválida' });
  try {
    const r = await db.query('INSERT INTO tes_ordenes (proveedor, fecha, concepto, monto, comentario, creado_por) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [proveedor, req.body.fecha, concepto, monto, comentario, autor(req.usuario)]);
    await registrarAuditoria({ tabla: 'tes_ordenes', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Orden de compra a ' + proveedor + ' S/ ' + monto.toFixed(2), datos: { concepto, monto } });
    res.json({ ok: true, id: r.rows[0].id });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo crear la orden' }); }
});
router.put('/ordenes/:id/estado', escribir, async (req, res) => {
  const estado = ['Pendiente', 'Atendida', 'Anulada'].includes(req.body.estado) ? req.body.estado : null;
  if (!estado) return res.status(400).json({ error: 'Estado inválido' });
  try {
    const r = await db.query('UPDATE tes_ordenes SET estado = $1 WHERE id = $2 RETURNING id', [estado, Number(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Orden no encontrada' });
    await registrarAuditoria({ tabla: 'tes_ordenes', registro_id: r.rows[0].id, accion: 'estado', usuario: req.usuario, descripcion: 'Orden de compra → ' + estado, datos: { estado } });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo actualizar' }); }
});

// ───────────────────────── BANCO ─────────────────────────
router.post('/bancos', escribir, async (req, res) => {
  const nombre = String(req.body.nombre || '').trim().slice(0, 80);
  if (!nombre) return res.status(400).json({ error: 'Escribe el nombre del banco' });
  try { const r = await db.query('INSERT INTO tes_bancos (nombre) VALUES ($1) RETURNING id, nombre', [nombre]); res.json(r.rows[0]); }
  catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo crear el banco' }); }
});
// Busca el alumno al que pertenece un depósito: por código, por DNI o por todas las palabras de su nombre
function buscarAlumno(texto, alumnos) {
  const t = norm(texto); if (!t) return null;
  const compacto = t.replace(/ /g, '');
  const hallados = alumnos.filter(a => {
    if (a.codigo && String(a.codigo).length >= 4 && compacto.includes(norm(a.codigo).replace(/ /g, ''))) return true;
    if (a.dni && String(a.dni).length >= 7 && compacto.includes(String(a.dni))) return true;
    const toks = norm(a.apellidos_nombres).split(' ').filter(x => x.length > 1);
    return toks.length >= 2 && toks.every(k => t.includes(k));
  });
  return hallados.length === 1 ? hallados[0] : (hallados.length > 1 ? 'ambiguo' : null);
}
async function validarLinea(q, l, alumnosCache) {
  if (!(Number(l.monto) > 0)) return { estado: 'error', error: 'Monto inválido', alumno_id: l.alumno_id };
  let alumno = l.alumno_id;
  if (!alumno) {
    const al = alumnosCache || (await q('SELECT id, apellidos_nombres, codigo, dni FROM alumnos WHERE activo = true', [])).rows;
    const f = buscarAlumno(l.descripcion, al);
    if (f === 'ambiguo') return { estado: 'error', error: 'Coincide con más de un alumno: asígnalo a mano', alumno_id: null };
    if (!f) return { estado: 'error', error: 'No se encontró el alumno: asígnalo a mano', alumno_id: null };
    alumno = f.id;
  }
  const pr = (await q('SELECT * FROM tes_provision WHERE alumno_id = $1 AND activo = true', [alumno])).rows;
  const total = Math.round(pr.reduce((s, p) => s + Math.max(0, pend(p)), 0) * 100) / 100;
  if (total <= 0) return { estado: 'error', error: 'El alumno no tiene deuda pendiente', alumno_id: alumno };
  if (Number(l.monto) > total + 0.004) return { estado: 'error', error: 'El depósito (S/ ' + Number(l.monto).toFixed(2) + ') supera la deuda pendiente (S/ ' + total.toFixed(2) + ')', alumno_id: alumno };
  return { estado: 'validado', error: null, alumno_id: alumno };
}
router.get('/banco/lineas', async (req, res) => {
  const banco = Number(req.query.banco_id) || null, sin = req.query.sin_errores === '1';
  try {
    const r = await db.query(`SELECT l.id, l.banco_id, l.fecha, l.hora, l.descripcion, l.referencia, l.monto, l.estado, l.error, l.alumno_id, l.pago_id, a.apellidos_nombres AS alumno,
        (SELECT MIN(p.fec_vcto) FROM tes_provision p WHERE p.alumno_id = l.alumno_id AND p.activo = true AND (p.monto - p.beca - p.exo_dscto - p.dscto_anticipado - p.pagado) > 0.004) AS vence
        FROM tes_banco_lineas l LEFT JOIN alumnos a ON a.id = l.alumno_id
        WHERE l.activo = true AND ($1::int IS NULL OR l.banco_id = $1) AND ($2::boolean = false OR l.estado IN ('validado','aplicado'))
        ORDER BY l.fecha DESC, l.hora DESC NULLS LAST, l.id DESC LIMIT 1000`, [banco, sin]);
    res.json(r.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar el detalle' }); }
});
router.post('/banco/importar', escribir, async (req, res) => {
  const banco = Number(req.body.banco_id), filas = req.body.filas;
  if (!Number.isInteger(banco)) return res.status(400).json({ error: 'Elige un banco' });
  if (!Array.isArray(filas) || !filas.length) return res.status(400).json({ error: 'El archivo no tiene movimientos' });
  if (filas.length > 1500) return res.status(400).json({ error: 'Máximo 1500 movimientos por archivo' });
  try {
    const b = await db.query('SELECT 1 FROM tes_bancos WHERE id = $1 AND activo = true', [banco]); if (!b.rows.length) return res.status(400).json({ error: 'Banco no válido' });
    const alumnos = (await db.query('SELECT id, apellidos_nombres, codigo, dni FROM alumnos WHERE activo = true')).rows;
    const q = (sql, p) => db.query(sql, p);
    let nuevas = 0, errores = 0, duplicadas = 0;
    for (const f of filas) {
      const fecha = String(f.fecha || '').slice(0, 10), monto = num(f.monto), ref = String(f.referencia || '').trim().slice(0, 60), desc = String(f.descripcion || '').trim().slice(0, 250), hora = String(f.hora || '').slice(0, 8);
      if (!fechaOk(fecha) || !(monto > 0)) { errores++; continue; }
      if (ref) { const d = await db.query('SELECT 1 FROM tes_banco_lineas WHERE banco_id = $1 AND fecha = $2 AND monto = $3 AND referencia = $4 AND activo = true', [banco, fecha, monto, ref]); if (d.rows.length) { duplicadas++; continue; } }
      const v = await validarLinea(q, { monto, descripcion: desc + ' ' + ref, alumno_id: null }, alumnos);
      await db.query('INSERT INTO tes_banco_lineas (banco_id, fecha, hora, descripcion, referencia, monto, alumno_id, estado, error, creado_por) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [banco, fecha, hora || null, desc, ref || null, monto, v.alumno_id, v.estado, v.error, autor(req.usuario)]);
      nuevas++;
    }
    await registrarAuditoria({ tabla: 'tes_banco_lineas', registro_id: null, accion: 'importar', usuario: req.usuario, descripcion: 'Importó ' + nuevas + ' movimientos del banco (' + duplicadas + ' duplicados, ' + errores + ' filas inválidas)', datos: { banco_id: banco } });
    res.json({ ok: true, nuevas, duplicadas, descartadas: errores });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo importar el archivo' }); }
});
router.post('/banco/validar', escribir, async (req, res) => {
  const lista = ids(req.body.ids);
  try {
    const ls = (await db.query("SELECT * FROM tes_banco_lineas WHERE activo = true AND estado <> 'aplicado' AND ($1::int[] IS NULL OR id = ANY($1::int[]))", [lista.length ? lista : null])).rows;
    const alumnos = (await db.query('SELECT id, apellidos_nombres, codigo, dni FROM alumnos WHERE activo = true')).rows;
    const q = (sql, p) => db.query(sql, p);
    let ok = 0, mal = 0;
    for (const l of ls) {
      const v = await validarLinea(q, { ...l, descripcion: (l.descripcion || '') + ' ' + (l.referencia || '') }, alumnos);
      await db.query('UPDATE tes_banco_lineas SET estado = $1, error = $2, alumno_id = $3 WHERE id = $4', [v.estado, v.error, v.alumno_id, l.id]);
      v.estado === 'validado' ? ok++ : mal++;
    }
    res.json({ ok: true, validadas: ok, con_error: mal });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo validar' }); }
});
router.put('/banco/lineas/:id/alumno', escribir, async (req, res) => {
  const alumno = Number(req.body.alumno_id);
  if (!Number.isInteger(alumno)) return res.status(400).json({ error: 'Elige un alumno' });
  try {
    const l = (await db.query("SELECT * FROM tes_banco_lineas WHERE id = $1 AND activo = true AND estado <> 'aplicado'", [Number(req.params.id)])).rows[0];
    if (!l) return res.status(404).json({ error: 'Movimiento no encontrado o ya aplicado' });
    const a = await db.query('SELECT 1 FROM alumnos WHERE id = $1', [alumno]); if (!a.rows.length) return res.status(400).json({ error: 'Alumno no válido' });
    const v = await validarLinea((sql, p) => db.query(sql, p), { ...l, alumno_id: alumno });
    await db.query('UPDATE tes_banco_lineas SET alumno_id = $1, estado = $2, error = $3 WHERE id = $4', [alumno, v.estado, v.error, l.id]);
    res.json({ ok: true, estado: v.estado, error: v.error });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo asignar' }); }
});
router.delete('/banco/lineas', escribir, async (req, res) => {
  const lista = ids(req.body.ids); if (!lista.length) return res.status(400).json({ error: 'Elige al menos un movimiento' });
  try {
    const r = await db.query("UPDATE tes_banco_lineas SET activo = false WHERE id = ANY($1::int[]) AND estado <> 'aplicado' AND activo = true RETURNING id", [lista]);
    await registrarAuditoria({ tabla: 'tes_banco_lineas', registro_id: null, accion: 'eliminar', usuario: req.usuario, descripcion: 'Eliminó ' + r.rows.length + ' movimientos del banco', datos: { ids: r.rows.map(x => x.id) } });
    res.json({ ok: true, eliminadas: r.rows.length, no_eliminadas: lista.length - r.rows.length });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo eliminar' }); }
});
// Actualizar pagos: convierte cada depósito validado en un pago (origen Banco), aplicado a las deudas más antiguas
router.post('/banco/aplicar', escribir, async (req, res) => {
  const tal = Number(req.body.talonario_id), lista = ids(req.body.ids);
  if (!Number.isInteger(tal)) return res.status(400).json({ error: 'Elige un talonario' });
  try {
    const ls = (await db.query("SELECT * FROM tes_banco_lineas WHERE activo = true AND estado = 'validado' AND ($1::int[] IS NULL OR id = ANY($1::int[])) ORDER BY fecha, id", [lista.length ? lista : null])).rows;
    if (!ls.length) return res.status(400).json({ error: 'No hay movimientos validados para aplicar' });
    let aplicadas = 0, fallidas = 0, total = 0;
    for (const l of ls) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const pr = (await client.query('SELECT * FROM tes_provision WHERE alumno_id = $1 AND activo = true ORDER BY anio, mes, id FOR UPDATE', [l.alumno_id])).rows.filter(p => pend(p) > 0.004);
        let resto = Number(l.monto); const items = [];
        for (const p of pr) { if (resto <= 0.004) break; const toma = Math.round(Math.min(pend(p), resto) * 100) / 100; items.push({ p, toma }); resto = Math.round((resto - toma) * 100) / 100; }
        if (resto > 0.004 || !items.length) throw { http: 400, msg: 'La deuda cambió: el depósito ya no coincide' };
        const n = await tomarNumero(client, tal, 'pago', null);
        const pg = await client.query(`INSERT INTO tes_pagos (talonario_id, serie, numero, alumno_id, pagador, fec_emision, fec_pago, origen, responsable, comentario, total, efectivo, vuelto, creado_por)
          VALUES ($1,$2,$3,$4,'ALUMNO',$5,$5,'Banco',$6,$7,$8,$8,0,$6) RETURNING id`, [tal, n.serie, n.numero, l.alumno_id, l.fecha, autor(req.usuario), 'Depósito bancario ' + (l.referencia || ''), Number(l.monto)]);
        for (const it of items) {
          await client.query('INSERT INTO tes_pago_items (pago_id, provision_id, anio, mes, concepto, monto_unit, cantidad, monto, descuento, mora, total) VALUES ($1,$2,$3,$4,$5,$6,1,$6,0,0,$6)', [pg.rows[0].id, it.p.id, it.p.anio, it.p.mes, it.p.concepto, it.toma]);
          await client.query('UPDATE tes_provision SET pagado = pagado + $1 WHERE id = $2', [it.toma, it.p.id]);
        }
        await client.query("UPDATE tes_banco_lineas SET estado = 'aplicado', pago_id = $1, error = NULL WHERE id = $2", [pg.rows[0].id, l.id]);
        await client.query('COMMIT');
        aplicadas++; total += Number(l.monto);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        fallidas++; await db.query("UPDATE tes_banco_lineas SET estado = 'error', error = $1 WHERE id = $2", [e && e.msg ? e.msg : 'No se pudo aplicar', l.id]).catch(() => {});
        if (!(e && e.http)) console.error(e);
      } finally { client.release(); }
    }
    total = Math.round(total * 100) / 100;
    await registrarAuditoria({ tabla: 'tes_pagos', registro_id: null, accion: 'banco_aplicar', usuario: req.usuario, descripcion: 'Aplicó ' + aplicadas + ' depósitos bancarios por S/ ' + total.toFixed(2), datos: { aplicadas, fallidas, total } });
    res.json({ ok: true, aplicadas, fallidas, total });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo actualizar los pagos' }); }
});

// ───────────────────── NOTAS DE CRÉDITO / DÉBITO ─────────────────────
const ACCIONES_NC = ['Devolución', 'Descuento', 'Anulación'];
const ACCIONES_ND = ['Mora', 'Intereses', 'Otros cargos'];
router.get('/notas', async (req, res) => {
  const tipo = req.query.tipo === 'debito' ? 'debito' : 'credito';
  try {
    const r = await db.query(`SELECT n.id, n.tipo, n.serie, n.numero, n.fecha, n.accion, n.total, n.comentario, a.apellidos_nombres AS nombre, p.serie AS ref_serie, p.numero AS ref_numero,
        (SELECT string_agg(i.concepto, ', ' ORDER BY i.id) FROM tes_nota_items i WHERE i.nota_id = n.id) AS conceptos
        FROM tes_notas n LEFT JOIN alumnos a ON a.id = n.alumno_id LEFT JOIN tes_pagos p ON p.id = n.pago_id
        WHERE n.tipo = $1 ORDER BY n.fecha DESC, n.id DESC LIMIT 300`, [tipo]);
    res.json(r.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar las notas' }); }
});
router.get('/notas/:id', async (req, res) => {
  try {
    const n = await db.query(`SELECT n.*, a.apellidos_nombres AS nombre, p.serie AS ref_serie, p.numero AS ref_numero FROM tes_notas n LEFT JOIN alumnos a ON a.id = n.alumno_id LEFT JOIN tes_pagos p ON p.id = n.pago_id WHERE n.id = $1`, [Number(req.params.id)]);
    if (!n.rows.length) return res.status(404).json({ error: 'Nota no encontrada' });
    const i = await db.query('SELECT * FROM tes_nota_items WHERE nota_id = $1 ORDER BY id', [n.rows[0].id]);
    res.json({ ...n.rows[0], items: i.rows });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar la nota' }); }
});
// Buscar el documento de referencia (pago) por serie y número, con lo que todavía se puede acreditar
router.get('/documento', async (req, res) => {
  const serie = String(req.query.serie || '').trim().slice(0, 10), numero = parseInt(req.query.numero, 10);
  if (!serie || !(numero > 0)) return res.status(400).json({ error: 'Escribe la serie y el número del pago' });
  try {
    const p = await db.query('SELECT p.id, p.serie, p.numero, p.fec_pago, p.total, p.alumno_id, p.anulado, p.solo_emitir, a.apellidos_nombres AS nombre FROM tes_pagos p JOIN alumnos a ON a.id = p.alumno_id WHERE p.serie = $1 AND p.numero = $2 ORDER BY p.anulado ASC, p.id DESC LIMIT 1', [serie, numero]);
    if (!p.rows.length) return res.status(404).json({ error: 'No existe el pago ' + nro(serie, numero) });
    if (p.rows[0].anulado) return res.status(400).json({ error: 'El pago ' + nro(serie, numero) + ' está anulado' });
    const i = await db.query(`SELECT i.*, COALESCE((SELECT SUM(ni.total) FROM tes_nota_items ni JOIN tes_notas n ON n.id = ni.nota_id WHERE ni.pago_item_id = i.id AND n.tipo = 'credito'), 0) AS acreditado FROM tes_pago_items i WHERE i.pago_id = $1 ORDER BY i.id`, [p.rows[0].id]);
    res.json({ ...p.rows[0], items: i.rows.map(x => ({ ...x, disponible: Math.round((Number(x.total) - Number(x.acreditado)) * 100) / 100 })) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo buscar el documento' }); }
});
router.post('/notas', escribir, async (req, res) => {
  const b = req.body || {}, debito = b.tipo === 'debito';
  const tal = Number(b.talonario_id), comentario = String(b.comentario || '').trim().slice(0, 500);
  const acciones = debito ? ACCIONES_ND : ACCIONES_NC;
  if (!Number.isInteger(tal)) return res.status(400).json({ error: 'Elige un talonario' });
  if (!acciones.includes(b.accion)) return res.status(400).json({ error: 'Elige la acción' });
  if (!fechaOk(b.fecha)) return res.status(400).json({ error: 'Fecha inválida' });
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 40) return res.status(400).json({ error: 'Agrega al menos un ítem' });
  const out = await enTransaccion(res, async (client) => {
    let alumno, pagoId = null, total = 0; const items = [];
    if (!debito) {
      const pg = (await client.query('SELECT * FROM tes_pagos WHERE id = $1 FOR UPDATE', [Number(b.pago_id)])).rows[0];
      if (!pg) throw { http: 400, msg: 'Busca primero el documento de referencia' };
      if (pg.anulado) throw { http: 400, msg: 'El pago de referencia está anulado' };
      alumno = pg.alumno_id; pagoId = pg.id;
      const its = (await client.query('SELECT * FROM tes_pago_items WHERE pago_id = $1 FOR UPDATE', [pg.id])).rows;
      const acr = async (id) => Number((await client.query("SELECT COALESCE(SUM(ni.total),0) AS s FROM tes_nota_items ni JOIN tes_notas n ON n.id = ni.nota_id WHERE ni.pago_item_id = $1 AND n.tipo = 'credito'", [id])).rows[0].s);
      for (const x of b.items) {
        const it = its.find(i => i.id === Number(x.pago_item_id)); if (!it) throw { http: 400, msg: 'Un ítem no pertenece al pago' };
        const m = num(x.monto); const disp = Math.round((Number(it.total) - await acr(it.id)) * 100) / 100;
        if (!(m > 0)) continue;
        if (m > disp + 0.004) throw { http: 400, msg: 'No puedes acreditar más de S/ ' + disp.toFixed(2) + ' en "' + it.concepto + '"' };
        items.push({ it, m }); total += m;
      }
      if (!items.length) throw { http: 400, msg: 'Indica el monto a acreditar en al menos un ítem' };
      if (b.accion === 'Anulación') {
        for (const i of its) { const disp = Math.round((Number(i.total) - await acr(i.id)) * 100) / 100; const x = items.find(y => y.it.id === i.id); if (disp > 0.004 && (!x || Math.abs(x.m - disp) > 0.004)) throw { http: 400, msg: 'La anulación debe acreditar el total pendiente de todos los ítems' }; }
      }
    } else {
      alumno = Number(b.alumno_id); if (!Number.isInteger(alumno)) throw { http: 400, msg: 'Elige un alumno' };
      const ok = await client.query('SELECT 1 FROM alumnos WHERE id = $1', [alumno]); if (!ok.rows.length) throw { http: 400, msg: 'Alumno no válido' };
      if (b.pago_id) { const pg = await client.query('SELECT alumno_id FROM tes_pagos WHERE id = $1', [Number(b.pago_id)]); if (pg.rows.length && pg.rows[0].alumno_id === alumno) pagoId = Number(b.pago_id); }
      for (const x of b.items) {
        const concepto = String(x.concepto || '').trim().slice(0, 140), unit = num(x.monto_unit), cant = x.cantidad == null || x.cantidad === '' ? 1 : parseInt(x.cantidad, 10);
        if (!concepto) throw { http: 400, msg: 'Un ítem no tiene concepto' };
        if (!(unit > 0) || !(cant >= 1) || cant > 100) throw { http: 400, msg: 'Montos inválidos en "' + concepto + '"' };
        const m = Math.round(unit * cant * 100) / 100; items.push({ concepto, unit, cant, m, anio: parseInt(x.anio, 10) || new Date().getFullYear(), mes: parseInt(x.mes, 10) || 0 }); total += m;
      }
    }
    total = Math.round(total * 100) / 100;
    const n = await tomarNumero(client, tal, debito ? 'nota_debito' : 'nota_credito', null);
    const nt = await client.query('INSERT INTO tes_notas (tipo, talonario_id, serie, numero, alumno_id, pago_id, fecha, accion, comentario, total, creado_por) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id',
      [debito ? 'debito' : 'credito', tal, n.serie, n.numero, alumno, pagoId, b.fecha, b.accion, comentario, total, autor(req.usuario)]);
    if (!debito) {
      for (const { it, m } of items) {
        await client.query('INSERT INTO tes_nota_items (nota_id, pago_item_id, provision_id, anio, mes, concepto, monto_unit, cantidad, total) VALUES ($1,$2,$3,$4,$5,$6,$7,1,$7)', [nt.rows[0].id, it.id, it.provision_id, it.anio, it.mes, it.concepto, m]);
        if (it.provision_id && !(await client.query('SELECT solo_emitir FROM tes_pagos WHERE id = $1', [pagoId])).rows[0].solo_emitir) {
          if (b.accion === 'Descuento') await client.query('UPDATE tes_provision SET pagado = GREATEST(0, pagado - $1), exo_dscto = exo_dscto + $1 WHERE id = $2', [m, it.provision_id]);
          else await client.query('UPDATE tes_provision SET pagado = GREATEST(0, pagado - $1) WHERE id = $2', [m, it.provision_id]);
        }
      }
      if (b.accion === 'Anulación') await client.query('UPDATE tes_pagos SET anulado = true, anulado_por = $1, anulado_en = NOW() WHERE id = $2', [autor(req.usuario) + ' (NC ' + nro(n.serie, n.numero) + ')', pagoId]);
    } else {
      for (const i of items) {
        const pv = await client.query('INSERT INTO tes_provision (alumno_id, anio, mes, concepto, monto, creado_por) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [alumno, i.anio, i.mes, ('ND: ' + i.concepto).slice(0, 120), i.m, autor(req.usuario)]);
        await client.query('INSERT INTO tes_nota_items (nota_id, provision_id, anio, mes, concepto, monto_unit, cantidad, total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [nt.rows[0].id, pv.rows[0].id, i.anio, i.mes, i.concepto, i.unit, i.cant, i.m]);
      }
    }
    return { id: nt.rows[0].id, serie: n.serie, numero: n.numero, total };
  }, 'No se pudo grabar la nota');
  if (!out) return;
  await registrarAuditoria({ tabla: 'tes_notas', registro_id: out.id, accion: 'crear', usuario: req.usuario, descripcion: 'Nota de ' + (debito ? 'débito ' : 'crédito ') + nro(out.serie, out.numero) + ' S/ ' + out.total.toFixed(2) + ' (' + b.accion + ')', datos: { accion: b.accion, total: out.total } });
  res.json({ ok: true, ...out });
});

module.exports = router;

const express = require('express');
const router = express.Router();
const db = require('../db');
const { verificarToken, esLaura } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');

// Tesorería (Registro de pagos al estilo Cubicol).
//  Ver: Gerente, Directora y Laura.  Escribir: Gerente y Laura.  Anular pagos: solo Gerente.
const puedeVer = (u) => ['director', 'directora'].includes(u.rol) || esLaura(u);
const puedeEscribir = (u) => u.rol === 'director' || esLaura(u);
const ver = (req, res, next) => puedeVer(req.usuario) ? next() : res.status(403).json({ error: 'Sin permiso' });
const escribir = (req, res, next) => puedeEscribir(req.usuario) ? next() : res.status(403).json({ error: 'Solo el Gerente o Laura pueden registrar cobros' });
router.use(verificarToken, ver);

const ORIGENES = ['Caja', 'Banco', 'Yape', 'Plin', 'Transferencia'];
const TIPOS_TAL = { pago: ['Recibos de caja', '001'], egreso: ['Egresos', 'E001'], nota_credito: ['Notas de crédito', 'NC01'], nota_debito: ['Notas de débito', 'ND01'] };
const PAGADORES = ['ALUMNO', 'APODERADO'];
const num = (v) => { const n = Number(String(v == null ? '' : v).replace(',', '.')); return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN; };
const fechaOk = (f) => /^\d{4}-\d{2}-\d{2}$/.test(f || '') && !isNaN(new Date(f + 'T12:00:00'));
const ids = (a) => Array.isArray(a) ? Array.from(new Set(a.map(Number).filter(n => Number.isInteger(n) && n > 0))).slice(0, 200) : [];
const autor = (u) => u.nombre || u.email || '';
const pend = (p) => Math.round((Number(p.monto) - Number(p.beca) - Number(p.exo_dscto) - Number(p.dscto_anticipado) - Number(p.pagado)) * 100) / 100;

// ── Configuración: talonarios, conceptos, origen, responsables
router.get('/config', async (req, res) => {
  try {
    // Siempre debe existir al menos un talonario de cada tipo de documento
    for (const tipo of Object.keys(TIPOS_TAL)) {
      const ya = await db.query('SELECT 1 FROM tes_talonarios WHERE tipo = $1 AND activo = true LIMIT 1', [tipo]);
      if (!ya.rows.length && puedeEscribir(req.usuario)) await db.query('INSERT INTO tes_talonarios (nombre, serie, correlativo, tipo) VALUES ($1,$2,0,$3)', [TIPOS_TAL[tipo][0], TIPOS_TAL[tipo][1], tipo]);
    }
    const [t, c, r, bn] = await Promise.all([
      db.query('SELECT id, nombre, serie, correlativo, tipo FROM tes_talonarios WHERE activo = true ORDER BY nombre'),
      db.query('SELECT id, nombre, monto FROM tes_conceptos WHERE activo = true ORDER BY nombre'),
      db.query("SELECT nombre FROM usuarios WHERE rol IN ('director','directora','auxiliar','coordinador_general') AND COALESCE(activo, true) = true ORDER BY nombre"),
      db.query('SELECT id, nombre FROM tes_bancos WHERE activo = true ORDER BY nombre')
    ]);
    res.json({ talonarios: t.rows, bancos: bn.rows, conceptos: c.rows, responsables: r.rows.map(x => x.nombre), origenes: ORIGENES, pagadores: PAGADORES, puede_escribir: puedeEscribir(req.usuario), puede_anular: req.usuario.rol === 'director' });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar la configuración' }); }
});
router.post('/talonarios', escribir, async (req, res) => {
  const nombre = String(req.body.nombre || '').trim().slice(0, 80), serie = String(req.body.serie || '001').trim().slice(0, 10);
  const inicio = parseInt(req.body.correlativo, 10) || 0;
  const tipo = Object.keys(TIPOS_TAL).includes(req.body.tipo) ? req.body.tipo : 'pago';
  if (!nombre) return res.status(400).json({ error: 'Escribe el nombre del talonario' });
  if (!/^[A-Za-z0-9]{1,10}$/.test(serie)) return res.status(400).json({ error: 'La serie solo lleva letras y números' });
  if (inicio < 0 || inicio > 99999999) return res.status(400).json({ error: 'Correlativo inválido' });
  try {
    const r = await db.query('INSERT INTO tes_talonarios (nombre, serie, correlativo, tipo) VALUES ($1,$2,$3,$4) RETURNING id, nombre, serie, correlativo, tipo', [nombre, serie, inicio, tipo]);
    await registrarAuditoria({ tabla: 'tes_talonarios', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Talonario ' + nombre + ' (' + serie + ')', datos: r.rows[0] });
    res.json(r.rows[0]);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo crear el talonario' }); }
});
router.post('/conceptos', escribir, async (req, res) => {
  const nombre = String(req.body.nombre || '').trim().slice(0, 120), monto = num(req.body.monto);
  if (!nombre) return res.status(400).json({ error: 'Escribe el concepto' });
  if (!(monto >= 0) || monto > 100000) return res.status(400).json({ error: 'Monto inválido' });
  try {
    const r = await db.query('INSERT INTO tes_conceptos (nombre, monto) VALUES ($1,$2) RETURNING id, nombre, monto', [nombre, monto]);
    await registrarAuditoria({ tabla: 'tes_conceptos', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Concepto ' + nombre, datos: r.rows[0] });
    res.json(r.rows[0]);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo crear el concepto' }); }
});
router.delete('/conceptos/:id', escribir, async (req, res) => {
  try { await db.query('UPDATE tes_conceptos SET activo = false WHERE id = $1', [Number(req.params.id)]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: 'No se pudo quitar' }); }
});

// ── Buscar alumno (el combo "Nombre")
router.get('/alumnos', async (req, res) => {
  const q = String(req.query.buscar || '').trim().slice(0, 60);
  try {
    const r = await db.query(
      `SELECT a.id, a.apellidos_nombres, a.codigo, a.activo, a.salon_id, s.nombre AS salon
         FROM alumnos a LEFT JOIN salones s ON s.id = a.salon_id
        WHERE ($1 = '' OR a.apellidos_nombres ILIKE '%' || $1 || '%' OR COALESCE(a.codigo,'') ILIKE '%' || $1 || '%')
        ORDER BY a.activo DESC, a.apellidos_nombres LIMIT 30`, [q]);
    res.json(r.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo buscar' }); }
});

// ── Lista de provisión (deuda) de un alumno
router.get('/provision/:alumnoId', async (req, res) => {
  const estado = ['pendiente', 'pagado', 'todos'].includes(req.query.estado) ? req.query.estado : 'pendiente';
  try {
    const r = await db.query('SELECT * FROM tes_provision WHERE alumno_id = $1 AND activo = true ORDER BY anio, mes, id', [Number(req.params.alumnoId)]);
    let f = r.rows.map(p => ({ ...p, pendiente: pend(p) }));
    if (estado === 'pendiente') f = f.filter(p => p.pendiente > 0.004);
    if (estado === 'pagado') f = f.filter(p => p.pendiente <= 0.004);
    res.json(f);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar la deuda' }); }
});
function validarProv(b) {
  const anio = parseInt(b.anio, 10), mes = parseInt(b.mes, 10), monto = num(b.monto), pr = parseInt(b.prorroga_dias, 10) || 0;
  const concepto = String(b.concepto || '').trim().slice(0, 120);
  if (!concepto) return 'Falta el concepto';
  if (!(anio >= 2020 && anio <= 2100)) return 'Año inválido';
  if (!(mes >= 0 && mes <= 12)) return 'Mes inválido';
  if (!(monto > 0) || monto > 100000) return 'Monto inválido';
  if (b.fec_vcto && !fechaOk(b.fec_vcto)) return 'Fecha de vencimiento inválida';
  if (pr < 0 || pr > 365) return 'Prórroga inválida';
  return { anio, mes, monto, concepto, fec_vcto: b.fec_vcto || null, prorroga_dias: pr };
}
// Agregar una deuda suelta
router.post('/provision', escribir, async (req, res) => {
  const alumno = Number(req.body.alumno_id); const v = validarProv(req.body);
  if (typeof v === 'string') return res.status(400).json({ error: v });
  if (!Number.isInteger(alumno)) return res.status(400).json({ error: 'Elige un alumno' });
  try {
    const r = await db.query('INSERT INTO tes_provision (alumno_id, anio, mes, concepto, fec_vcto, prorroga_dias, monto, creado_por) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id', [alumno, v.anio, v.mes, v.concepto, v.fec_vcto, v.prorroga_dias, v.monto, autor(req.usuario)]);
    await registrarAuditoria({ tabla: 'tes_provision', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Deuda ' + v.concepto + ' S/ ' + v.monto, datos: { alumno_id: alumno, ...v } });
    res.json({ ok: true, id: r.rows[0].id });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo agregar' }); }
});
// Generar deuda: a un alumno o a todo un salón, por varios meses
router.post('/provision/generar', escribir, async (req, res) => {
  const meses = Array.from(new Set((req.body.meses || []).map(Number).filter(m => m >= 0 && m <= 12)));
  const dia = Math.min(28, Math.max(1, parseInt(req.body.dia_vcto, 10) || 28));
  const base = validarProv({ ...req.body, mes: meses[0] == null ? 0 : meses[0] });
  if (typeof base === 'string') return res.status(400).json({ error: base });
  if (!meses.length) return res.status(400).json({ error: 'Elige al menos un mes' });
  const alumno = req.body.alumno_id ? Number(req.body.alumno_id) : null, salon = req.body.salon_id ? Number(req.body.salon_id) : null;
  if (!alumno && !salon) return res.status(400).json({ error: 'Elige un alumno o un salón' });
  try {
    const al = alumno ? [{ id: alumno }] : (await db.query('SELECT id FROM alumnos WHERE salon_id = $1 AND activo = true', [salon])).rows;
    if (!al.length) return res.status(400).json({ error: 'No hay alumnos activos' });
    let nuevos = 0, omitidos = 0;
    for (const a of al) for (const m of meses) {
      const ya = await db.query('SELECT 1 FROM tes_provision WHERE alumno_id=$1 AND anio=$2 AND mes=$3 AND concepto=$4 AND activo=true', [a.id, base.anio, m, base.concepto]);
      if (ya.rows.length) { omitidos++; continue; }
      const venc = m >= 1 ? base.anio + '-' + String(m).padStart(2, '0') + '-' + String(dia).padStart(2, '0') : base.fec_vcto;
      await db.query('INSERT INTO tes_provision (alumno_id, anio, mes, concepto, fec_vcto, prorroga_dias, monto, creado_por) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [a.id, base.anio, m, base.concepto, venc, base.prorroga_dias, base.monto, autor(req.usuario)]);
      nuevos++;
    }
    await registrarAuditoria({ tabla: 'tes_provision', registro_id: null, accion: 'generar', usuario: req.usuario, descripcion: 'Generó deuda "' + base.concepto + '" (' + nuevos + ' nuevas, ' + omitidos + ' ya existían)', datos: { salon_id: salon, alumno_id: alumno, meses, anio: base.anio, monto: base.monto } });
    res.json({ ok: true, nuevos, omitidos });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo generar la deuda' }); }
});
// Becar / descuento: campo beca o exo_dscto, por monto fijo o porcentaje del monto
router.put('/provision/descuento', escribir, async (req, res) => {
  const lista = ids(req.body.ids), campo = req.body.campo === 'beca' ? 'beca' : 'exo_dscto';
  const valor = num(req.body.valor), pct = req.body.tipo === 'porcentaje';
  if (!lista.length) return res.status(400).json({ error: 'Elige al menos una deuda' });
  if (!(valor >= 0) || (pct && valor > 100)) return res.status(400).json({ error: 'Valor inválido' });
  try {
    const r = await db.query('SELECT * FROM tes_provision WHERE id = ANY($1::int[]) AND activo = true', [lista]);
    let n = 0;
    for (const p of r.rows) {
      const otros = Number(p.beca) + Number(p.exo_dscto) - Number(p[campo]);
      const nuevo = Math.min(pct ? Math.round(Number(p.monto) * valor) / 100 : valor, Number(p.monto) - otros - Number(p.pagado));
      const dscto = Math.max(0, Math.round(nuevo * 100) / 100);
      await db.query('UPDATE tes_provision SET ' + campo + ' = $1 WHERE id = $2', [dscto, p.id]); n++;
    }
    await registrarAuditoria({ tabla: 'tes_provision', registro_id: null, accion: 'descuento', usuario: req.usuario, descripcion: (campo === 'beca' ? 'Beca' : 'Descuento') + ' a ' + n + ' deudas', datos: { ids: lista, campo, valor, tipo: pct ? 'porcentaje' : 'monto' } });
    res.json({ ok: true, actualizadas: n });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo aplicar' }); }
});
// Exonerar: deja la deuda pendiente en cero
router.put('/provision/exonerar', escribir, async (req, res) => {
  const lista = ids(req.body.ids);
  if (!lista.length) return res.status(400).json({ error: 'Elige al menos una deuda' });
  try {
    const r = await db.query('SELECT * FROM tes_provision WHERE id = ANY($1::int[]) AND activo = true', [lista]);
    let n = 0;
    for (const p of r.rows) { const falta = pend(p); if (falta <= 0) continue; await db.query('UPDATE tes_provision SET exo_dscto = exo_dscto + $1 WHERE id = $2', [falta, p.id]); n++; }
    await registrarAuditoria({ tabla: 'tes_provision', registro_id: null, accion: 'exonerar', usuario: req.usuario, descripcion: 'Exoneró ' + n + ' deudas', datos: { ids: lista } });
    res.json({ ok: true, exoneradas: n });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo exonerar' }); }
});
// Eliminar deuda (solo si no tiene pagos)
router.delete('/provision', escribir, async (req, res) => {
  const lista = ids(req.body.ids);
  if (!lista.length) return res.status(400).json({ error: 'Elige al menos una deuda' });
  try {
    const r = await db.query('SELECT id, concepto, pagado FROM tes_provision WHERE id = ANY($1::int[]) AND activo = true', [lista]);
    if (r.rows.some(p => Number(p.pagado) > 0)) return res.status(400).json({ error: 'No se puede eliminar una deuda que ya tiene pagos. Anula el pago primero.' });
    await db.query('UPDATE tes_provision SET activo = false WHERE id = ANY($1::int[])', [r.rows.map(p => p.id)]);
    await registrarAuditoria({ tabla: 'tes_provision', registro_id: null, accion: 'eliminar', usuario: req.usuario, descripcion: 'Eliminó ' + r.rows.length + ' deudas', datos: { ids: r.rows.map(p => p.id) } });
    res.json({ ok: true, eliminadas: r.rows.length });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo eliminar' }); }
});

// ── Pagos
router.get('/pagos', async (req, res) => {
  const alumno = Number(req.query.alumno_id);
  if (!Number.isInteger(alumno)) return res.status(400).json({ error: 'Elige un alumno' });
  try {
    const r = await db.query(`SELECT p.id, p.serie, p.numero, p.fec_emision, p.fec_pago, p.origen, p.responsable, p.total, p.anulado, p.solo_emitir, p.transferencia_gratuita,
        (SELECT string_agg(i.concepto, ', ' ORDER BY i.id) FROM tes_pago_items i WHERE i.pago_id = p.id) AS conceptos
        FROM tes_pagos p WHERE p.alumno_id = $1 ORDER BY p.fec_pago DESC, p.id DESC LIMIT 200`, [alumno]);
    res.json(r.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar los pagos' }); }
});
router.get('/pagos/:id', async (req, res) => {
  try {
    const p = await db.query(`SELECT p.*, a.apellidos_nombres, a.codigo FROM tes_pagos p JOIN alumnos a ON a.id = p.alumno_id WHERE p.id = $1`, [Number(req.params.id)]);
    if (!p.rows.length) return res.status(404).json({ error: 'Pago no encontrado' });
    const i = await db.query('SELECT * FROM tes_pago_items WHERE pago_id = $1 ORDER BY id', [p.rows[0].id]);
    res.json({ ...p.rows[0], items: i.rows });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar el pago' }); }
});
router.post('/pagos', escribir, async (req, res) => {
  const b = req.body || {};
  const alumno = Number(b.alumno_id), tal = Number(b.talonario_id);
  const pagador = PAGADORES.includes(b.pagador) ? b.pagador : 'ALUMNO', origen = ORIGENES.includes(b.origen) ? b.origen : 'Caja';
  const soloEmitir = !!b.solo_emitir, gratis = !!b.transferencia_gratuita;
  const responsable = String(b.responsable || '').trim().slice(0, 120), comentario = String(b.comentario || '').trim().slice(0, 500);
  if (!Number.isInteger(alumno)) return res.status(400).json({ error: 'Elige un alumno' });
  if (!Number.isInteger(tal)) return res.status(400).json({ error: 'Elige un talonario' });
  if (!fechaOk(b.fec_emision) || !fechaOk(b.fec_pago)) return res.status(400).json({ error: 'Fechas inválidas' });
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 40) return res.status(400).json({ error: 'Agrega al menos un ítem al detalle' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const items = []; let total = 0;
    for (const it of b.items) {
      const concepto = String(it.concepto || '').trim().slice(0, 120), cant = it.cantidad == null || it.cantidad === '' ? 1 : parseInt(it.cantidad, 10);
      const unit = num(it.monto_unit), desc = num(it.descuento || 0), mora = num(it.mora || 0);
      if (!concepto) throw { http: 400, msg: 'Un ítem no tiene concepto' };
      if (!(unit > 0) || !(cant >= 1) || cant > 100 || !(desc >= 0) || !(mora >= 0)) throw { http: 400, msg: 'Montos inválidos en "' + concepto + '"' };
      const monto = Math.round(unit * cant * 100) / 100;
      if (desc > monto) throw { http: 400, msg: 'El descuento supera el monto en "' + concepto + '"' };
      const tot = Math.round((monto - desc + mora) * 100) / 100;
      let prov = null;
      if (it.provision_id) {
        const pr = await client.query('SELECT * FROM tes_provision WHERE id = $1 AND alumno_id = $2 AND activo = true FOR UPDATE', [Number(it.provision_id), alumno]);
        if (!pr.rows.length) throw { http: 400, msg: 'La deuda "' + concepto + '" ya no existe' };
        if (!soloEmitir && monto > pend(pr.rows[0]) + 0.004) throw { http: 400, msg: 'Estás cobrando más de lo pendiente en "' + concepto + '"' };
        prov = pr.rows[0];
      }
      items.push({ prov, concepto, unit, cant, monto, desc, mora, tot, anio: prov ? prov.anio : (parseInt(it.anio, 10) || null), mes: prov ? prov.mes : (parseInt(it.mes, 10) || null) });
      total += tot;
    }
    total = Math.round(total * 100) / 100;
    const efectivo = num(b.efectivo || 0);
    if (!(efectivo >= 0)) throw { http: 400, msg: 'Pago en efectivo inválido' };
    if (!soloEmitir && !gratis && efectivo + 0.004 < total) throw { http: 400, msg: 'El efectivo (S/ ' + efectivo.toFixed(2) + ') no alcanza para el total (S/ ' + total.toFixed(2) + ')' };
    const vuelto = (!soloEmitir && !gratis) ? Math.round((efectivo - total) * 100) / 100 : 0;
    const t = await client.query("SELECT * FROM tes_talonarios WHERE id = $1 AND activo = true AND tipo = 'pago' FOR UPDATE", [tal]);
    if (!t.rows.length) throw { http: 400, msg: 'Talonario no válido' };
    let numero = t.rows[0].correlativo + 1;
    if (b.editar_numero) { numero = parseInt(b.numero, 10); if (!(numero > 0)) throw { http: 400, msg: 'Número de pago inválido' }; }
    const dup = await client.query('SELECT 1 FROM tes_pagos WHERE serie = $1 AND numero = $2 AND anulado = false', [t.rows[0].serie, numero]);
    if (dup.rows.length) throw { http: 400, msg: 'Ya existe el pago ' + t.rows[0].serie + '-' + String(numero).padStart(8, '0') };
    if (numero > t.rows[0].correlativo) await client.query('UPDATE tes_talonarios SET correlativo = $1 WHERE id = $2', [numero, tal]);
    const p = await client.query(`INSERT INTO tes_pagos (talonario_id, serie, numero, alumno_id, pagador, fec_emision, fec_pago, origen, responsable, solo_emitir, transferencia_gratuita, comentario, total, efectivo, vuelto, creado_por)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [tal, t.rows[0].serie, numero, alumno, pagador, b.fec_emision, b.fec_pago, origen, responsable, soloEmitir, gratis, comentario, total, efectivo, vuelto, autor(req.usuario)]);
    for (const i of items) {
      await client.query('INSERT INTO tes_pago_items (pago_id, provision_id, anio, mes, concepto, monto_unit, cantidad, monto, descuento, mora, total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [p.rows[0].id, i.prov ? i.prov.id : null, i.anio, i.mes, i.concepto, i.unit, i.cant, i.monto, i.desc, i.mora, i.tot]);
      if (i.prov && !soloEmitir) await client.query('UPDATE tes_provision SET pagado = pagado + $1, exo_dscto = exo_dscto + $2, mora = mora + $3 WHERE id = $4', [Math.round((i.monto - i.desc) * 100) / 100, i.desc, i.mora, i.prov.id]);
    }
    await client.query('COMMIT');
    await registrarAuditoria({ tabla: 'tes_pagos', registro_id: p.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Pago ' + t.rows[0].serie + '-' + String(numero).padStart(8, '0') + ' S/ ' + total.toFixed(2), datos: { alumno_id: alumno, total, origen, solo_emitir: soloEmitir, gratis } });
    res.json({ ok: true, id: p.rows[0].id, serie: t.rows[0].serie, numero, total, vuelto });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e && e.http) return res.status(e.http).json({ error: e.msg });
    console.error(e); res.status(500).json({ error: 'No se pudo grabar el pago' });
  } finally { client.release(); }
});
// Anular (solo Gerente): devuelve la deuda a pendiente
router.post('/pagos/:id/anular', async (req, res) => {
  if (req.usuario.rol !== 'director') return res.status(403).json({ error: 'Solo el Gerente puede anular un pago' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const p = await client.query('SELECT * FROM tes_pagos WHERE id = $1 FOR UPDATE', [Number(req.params.id)]);
    if (!p.rows.length) throw { http: 404, msg: 'Pago no encontrado' };
    if (p.rows[0].anulado) throw { http: 400, msg: 'El pago ya estaba anulado' };
    const nc = await client.query("SELECT 1 FROM tes_notas WHERE pago_id = $1 AND tipo = 'credito' LIMIT 1", [p.rows[0].id]);
    if (nc.rows.length) throw { http: 400, msg: 'Este pago tiene notas de crédito; ya no se puede anular directamente.' };
    const items = await client.query('SELECT * FROM tes_pago_items WHERE pago_id = $1', [p.rows[0].id]);
    if (!p.rows[0].solo_emitir) for (const i of items.rows) if (i.provision_id) await client.query('UPDATE tes_provision SET pagado = GREATEST(0, pagado - $1), exo_dscto = GREATEST(0, exo_dscto - $2), mora = GREATEST(0, mora - $3) WHERE id = $4', [Number(i.monto) - Number(i.descuento), Number(i.descuento), Number(i.mora), i.provision_id]);
    await client.query('UPDATE tes_pagos SET anulado = true, anulado_por = $1, anulado_en = NOW() WHERE id = $2', [autor(req.usuario), p.rows[0].id]);
    await client.query('COMMIT');
    await registrarAuditoria({ tabla: 'tes_pagos', registro_id: p.rows[0].id, accion: 'anular', usuario: req.usuario, descripcion: 'Anuló el pago ' + p.rows[0].serie + '-' + String(p.rows[0].numero).padStart(8, '0'), datos: { total: p.rows[0].total } });
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e && e.http) return res.status(e.http).json({ error: e.msg });
    console.error(e); res.status(500).json({ error: 'No se pudo anular' });
  } finally { client.release(); }
});

router.use('/', require('./tesoreria_mov'));
router.use('/', require('./tesoreria_con'));

module.exports = router;

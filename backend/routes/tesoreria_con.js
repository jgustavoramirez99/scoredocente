const express = require('express');
const router = express.Router();
const db = require('../db');
const { esLaura } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');

// Tesorería (parte 3): Consultar comprobantes, Envío de comprobantes y Consulta de adjuntos recibidos.
const escribir = (req, res, next) => (req.usuario.rol === 'director' || esLaura(req.usuario)) ? next() : res.status(403).json({ error: 'Solo el Gerente o Laura pueden hacer esto' });
const fechaOk = (f) => /^\d{4}-\d{2}-\d{2}$/.test(f || '') && !isNaN(new Date(f + 'T12:00:00'));
const autor = (u) => u.nombre || u.email || '';
const TIPOS = { pago: 'Pago', egreso: 'Egreso', nc: 'N. Crédito', nd: 'N. Débito' };

// ── Consultar comprobantes: reúne pagos, egresos y notas en una sola lista
router.get('/comprobantes', async (req, res) => {
  const q = req.query, tipo = TIPOS[q.tipo] ? q.tipo : '', campo = ['emision', 'pago', 'registro'].includes(q.campo) ? q.campo : 'emision';
  const desde = fechaOk(q.desde) ? q.desde : '1900-01-01', hasta = fechaOk(q.hasta) ? q.hasta : '2999-12-31';
  const nombre = String(q.nombre || '').trim().slice(0, 60), codigo = String(q.codigo || '').trim().slice(0, 20), usuario = String(q.usuario || '').trim().slice(0, 120);
  const numero = parseInt(q.numero, 10) || null, tal = Number(q.talonario_id) || null, origen = String(q.origen || '').slice(0, 30), nroOpe = String(q.nro_ope || '').trim().slice(0, 40);
  const estado = ['vigente', 'anulado'].includes(q.estado) ? q.estado : '';
  const filas = [];
  try {
    if (!tipo || tipo === 'pago') {
      const fecha = { emision: 'p.fec_emision', pago: 'p.fec_pago', registro: 'p.creado_en::date' }[campo];
      const r = await db.query(`SELECT p.id, p.serie, p.numero, a.apellidos_nombres AS nombre, p.fec_emision, p.fec_pago, p.origen, p.total, p.anulado, p.creado_por, p.talonario_id,
          (SELECT string_agg(i.concepto, ', ' ORDER BY i.id) FROM tes_pago_items i WHERE i.pago_id = p.id) AS concepto,
          (SELECT COALESCE(SUM(i.mora),0) FROM tes_pago_items i WHERE i.pago_id = p.id) AS mora
          FROM tes_pagos p JOIN alumnos a ON a.id = p.alumno_id
          WHERE ${fecha} BETWEEN $1 AND $2 AND ($3 = '' OR a.apellidos_nombres ILIKE '%' || $3 || '%') AND ($4 = '' OR a.codigo = $4)
            AND ($5::int IS NULL OR p.numero = $5) AND ($6::int IS NULL OR p.talonario_id = $6) AND ($7 = '' OR p.origen = $7)
            AND ($8 = '' OR p.comentario ILIKE '%' || $8 || '%') AND ($9 = '' OR p.creado_por = $9)
          ORDER BY ${fecha} DESC, p.id DESC LIMIT 500`, [desde, hasta, nombre, codigo, numero, tal, origen, nroOpe, usuario]);
      r.rows.forEach(x => filas.push({ tipo: 'pago', tipo_t: 'Pago', id: x.id, serie: x.serie, numero: x.numero, nombre: x.nombre, fec_emision: x.fec_emision, fec_pago: x.fec_pago, concepto: x.concepto, monto: Number(x.total) - Number(x.mora), mora: Number(x.mora), total: Number(x.total), origen: x.origen, anulado: x.anulado, usuario: x.creado_por }));
    }
    if ((!tipo || tipo === 'egreso') && !codigo && !nroOpe) {
      const fecha = { emision: 'e.fec_egr', pago: 'e.fec_egr', registro: 'e.creado_en::date' }[campo];
      const r = await db.query(`SELECT e.id, e.serie, e.numero, e.nombre, e.fec_egr, e.origen, e.total, e.anulado, e.creado_por,
          (SELECT string_agg(i.concepto, ', ' ORDER BY i.id) FROM tes_egreso_items i WHERE i.egreso_id = e.id) AS concepto
          FROM tes_egresos e WHERE e.activo = true AND ${fecha} BETWEEN $1 AND $2 AND ($3 = '' OR e.nombre ILIKE '%' || $3 || '%')
            AND ($4::int IS NULL OR e.numero = $4) AND ($5::int IS NULL OR e.talonario_id = $5) AND ($6 = '' OR e.origen = $6) AND ($7 = '' OR e.creado_por = $7)
          ORDER BY ${fecha} DESC, e.id DESC LIMIT 500`, [desde, hasta, nombre, numero, tal, origen, usuario]);
      r.rows.forEach(x => filas.push({ tipo: 'egreso', tipo_t: 'Egreso', id: x.id, serie: x.serie, numero: x.numero, nombre: x.nombre, fec_emision: x.fec_egr, fec_pago: x.fec_egr, concepto: x.concepto, monto: Number(x.total), mora: 0, total: Number(x.total), origen: x.origen, anulado: x.anulado, usuario: x.creado_por }));
    }
    if ((!tipo || tipo === 'nc' || tipo === 'nd') && !codigo && !nroOpe && origen === '') {
      const t = tipo === 'nc' ? 'credito' : tipo === 'nd' ? 'debito' : '';
      const fecha = { emision: 'n.fecha', pago: 'n.fecha', registro: 'n.creado_en::date' }[campo];
      const r = await db.query(`SELECT n.id, n.tipo, n.serie, n.numero, a.apellidos_nombres AS nombre, n.fecha, n.total, n.creado_por, n.talonario_id,
          (SELECT string_agg(i.concepto, ', ' ORDER BY i.id) FROM tes_nota_items i WHERE i.nota_id = n.id) AS concepto
          FROM tes_notas n JOIN alumnos a ON a.id = n.alumno_id WHERE ($1 = '' OR n.tipo = $1) AND ${fecha} BETWEEN $2 AND $3
            AND ($4 = '' OR a.apellidos_nombres ILIKE '%' || $4 || '%') AND ($5::int IS NULL OR n.numero = $5) AND ($6::int IS NULL OR n.talonario_id = $6) AND ($7 = '' OR n.creado_por = $7)
          ORDER BY ${fecha} DESC, n.id DESC LIMIT 500`, [t, desde, hasta, nombre, numero, tal, usuario]);
      r.rows.forEach(x => filas.push({ tipo: x.tipo === 'credito' ? 'nc' : 'nd', tipo_t: x.tipo === 'credito' ? 'N. Crédito' : 'N. Débito', id: x.id, serie: x.serie, numero: x.numero, nombre: x.nombre, fec_emision: x.fecha, fec_pago: x.fecha, concepto: x.concepto, monto: Number(x.total), mora: 0, total: Number(x.total), origen: '', anulado: false, usuario: x.creado_por }));
    }
    const out = filas.filter(f => !estado || (estado === 'anulado') === !!f.anulado);
    out.sort((a, b) => String(b.fec_emision).localeCompare(String(a.fec_emision)) || b.id - a.id);
    const us = (await db.query(`SELECT DISTINCT u FROM (SELECT creado_por AS u FROM tes_pagos UNION SELECT creado_por FROM tes_egresos UNION SELECT creado_por FROM tes_notas) x WHERE u IS NOT NULL AND u <> '' ORDER BY u`)).rows.map(r => r.u);
    res.json({ filas: out.slice(0, 500), usuarios: us });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo consultar los comprobantes' }); }
});

// ── Envío de comprobantes (el sistema no tiene servidor de correo: prepara el mensaje y deja registro)
router.get('/envios', async (req, res) => {
  try {
    const r = await db.query('SELECT * FROM tes_envios ORDER BY creado_en DESC, id DESC LIMIT 300');
    res.json(r.rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar los envíos' }); }
});
router.post('/envios', escribir, async (req, res) => {
  const b = req.body || {}, tipo = TIPOS[b.tipo] ? b.tipo : null, doc = Number(b.doc_id);
  const dest = String(b.destinatario || '').trim().slice(0, 150), medio = b.medio === 'WhatsApp' ? 'WhatsApp' : 'Correo', asunto = String(b.asunto || '').trim().slice(0, 200);
  if (!tipo || !Number.isInteger(doc)) return res.status(400).json({ error: 'Comprobante no válido' });
  if (medio === 'Correo' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(dest)) return res.status(400).json({ error: 'Escribe un correo válido' });
  if (medio === 'WhatsApp' && String(dest).replace(/\D/g, '').length < 9) return res.status(400).json({ error: 'Escribe un celular válido' });
  const tabla = { pago: 'tes_pagos', egreso: 'tes_egresos', nc: 'tes_notas', nd: 'tes_notas' }[tipo];
  try {
    const ex = await db.query('SELECT id FROM ' + tabla + ' WHERE id = $1', [doc]); if (!ex.rows.length) return res.status(404).json({ error: 'El comprobante no existe' });
    const r = await db.query('INSERT INTO tes_envios (tipo, doc_id, destinatario, medio, asunto, creado_por) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [tipo, doc, dest, medio, asunto, autor(req.usuario)]);
    await registrarAuditoria({ tabla: 'tes_envios', registro_id: r.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Registró el envío de un comprobante por ' + medio, datos: { tipo, doc } });
    res.json({ ok: true, id: r.rows[0].id });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo registrar el envío' }); }
});

// ── Adjuntos recibidos (vouchers que mandan las familias)
const MIMES = ['application/pdf', 'image/png', 'image/jpeg'];
router.get('/adjuntos', async (req, res) => {
  const estado = ['Pendiente', 'Atendido', 'Rechazado'].includes(req.query.estado) ? req.query.estado : '', usuario = String(req.query.usuario || '').slice(0, 120);
  try {
    const r = await db.query(`SELECT d.id, d.alumno_id, d.concepto, d.estado, d.nota, d.creado_por, d.creado_en, a.apellidos_nombres AS nombre,
        (SELECT COUNT(*) FROM tes_adjunto_archivos f WHERE f.adjunto_id = d.id)::int AS archivos
        FROM tes_adjuntos_rec d JOIN alumnos a ON a.id = d.alumno_id WHERE d.activo = true AND ($1 = '' OR d.estado = $1) AND ($2 = '' OR d.creado_por = $2)
        ORDER BY d.creado_en DESC, d.id DESC LIMIT 300`, [estado, usuario]);
    const us = (await db.query('SELECT DISTINCT creado_por FROM tes_adjuntos_rec WHERE creado_por IS NOT NULL ORDER BY 1')).rows.map(x => x.creado_por);
    res.json({ filas: r.rows, usuarios: us });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar los adjuntos' }); }
});
router.get('/adjuntos/:id/archivos', async (req, res) => {
  try { res.json((await db.query('SELECT id, nombre, mime FROM tes_adjunto_archivos WHERE adjunto_id = $1 ORDER BY id', [Number(req.params.id)])).rows); }
  catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo cargar' }); }
});
router.get('/adjuntos/archivo/:id', async (req, res) => {
  try {
    const r = await db.query('SELECT f.* FROM tes_adjunto_archivos f JOIN tes_adjuntos_rec d ON d.id = f.adjunto_id WHERE f.id = $1 AND d.activo = true', [Number(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Archivo no encontrado' });
    res.setHeader('Content-Type', r.rows[0].mime); res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'attachment; filename="' + String(r.rows[0].nombre || 'adjunto').replace(/[^A-Za-z0-9._-]/g, '_') + '"');
    res.send(r.rows[0].datos);
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo descargar' }); }
});
router.post('/adjuntos', escribir, async (req, res) => {
  const b = req.body || {}, alumno = Number(b.alumno_id), prov = b.provision_id ? Number(b.provision_id) : null, archivos = Array.isArray(b.archivos) ? b.archivos : [];
  if (!Number.isInteger(alumno)) return res.status(400).json({ error: 'Elige un alumno' });
  if (!archivos.length || archivos.length > 3) return res.status(400).json({ error: 'Adjunta de 1 a 3 archivos' });
  const bufs = [];
  for (const f of archivos) {
    const buf = Buffer.from(String(f.base64 || ''), 'base64');
    if (!buf.length || buf.length > 3 * 1024 * 1024) return res.status(400).json({ error: 'Cada archivo debe pesar máximo 3 MB' });
    if (!MIMES.includes(f.mime)) return res.status(400).json({ error: 'Solo se aceptan PDF, PNG o JPG' });
    bufs.push({ buf, mime: f.mime, nombre: String(f.nombre || 'adjunto').slice(0, 150) });
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const a = await client.query('SELECT 1 FROM alumnos WHERE id = $1', [alumno]); if (!a.rows.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Alumno no válido' }); }
    let concepto = String(b.concepto || '').trim().slice(0, 150);
    if (prov) { const p = await client.query('SELECT concepto, mes, anio FROM tes_provision WHERE id = $1 AND alumno_id = $2', [prov, alumno]); if (!p.rows.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'La deuda no corresponde al alumno' }); } concepto = concepto || (p.rows[0].concepto + (p.rows[0].mes ? ' ' + p.rows[0].anio : '')); }
    const d = await client.query('INSERT INTO tes_adjuntos_rec (alumno_id, provision_id, concepto, nota, creado_por) VALUES ($1,$2,$3,$4,$5) RETURNING id', [alumno, prov, concepto || 'Pago', String(b.nota || '').slice(0, 300), autor(req.usuario)]);
    for (const f of bufs) await client.query('INSERT INTO tes_adjunto_archivos (adjunto_id, nombre, mime, datos) VALUES ($1,$2,$3,$4)', [d.rows[0].id, f.nombre, f.mime, f.buf]);
    await client.query('COMMIT');
    await registrarAuditoria({ tabla: 'tes_adjuntos_rec', registro_id: d.rows[0].id, accion: 'crear', usuario: req.usuario, descripcion: 'Registró un adjunto recibido (' + bufs.length + ' archivo/s)', datos: { alumno_id: alumno } });
    res.json({ ok: true, id: d.rows[0].id });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.error(e); res.status(500).json({ error: 'No se pudo guardar el adjunto' }); }
  finally { client.release(); }
});
router.put('/adjuntos/:id/estado', escribir, async (req, res) => {
  const estado = ['Pendiente', 'Atendido', 'Rechazado'].includes(req.body.estado) ? req.body.estado : null;
  if (!estado) return res.status(400).json({ error: 'Estado inválido' });
  try {
    const r = await db.query('UPDATE tes_adjuntos_rec SET estado = $1 WHERE id = $2 AND activo = true RETURNING id', [estado, Number(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Adjunto no encontrado' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo actualizar' }); }
});
router.delete('/adjuntos/:id', escribir, async (req, res) => {
  try {
    const r = await db.query('UPDATE tes_adjuntos_rec SET activo = false WHERE id = $1 AND activo = true RETURNING id', [Number(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Adjunto no encontrado' });
    await registrarAuditoria({ tabla: 'tes_adjuntos_rec', registro_id: r.rows[0].id, accion: 'eliminar', usuario: req.usuario, descripcion: 'Eliminó un adjunto recibido', datos: {} });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo eliminar' }); }
});

module.exports = router;

const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const QRCode = require('qrcode');
const totp = require('../utils/totp');
const ses = require('../utils/sesiones');

// ── Sesión y verificación en dos pasos ──
const ROLES_2FA = ['director', 'directora', 'coordinador_general'];
const PRE_2FA_SECRET = () => process.env.JWT_SECRET + ':2fa';

function emitirSesion(usuario, extra = {}, sid = null) {
  const token = jwt.sign(
    { id: usuario.id, email: usuario.email, rol: usuario.rol, nombre: usuario.nombre, sv: Number(usuario.sesion_version) || 0, sid: sid || undefined },
    process.env.JWT_SECRET,
    { expiresIn: '2h' }
  );
  return {
    token,
    usuario: { id: usuario.id, nombre: usuario.nombre, email: usuario.email, rol: usuario.rol },
    ...extra
  };
}

// Límite de intentos del código: 5 fallos seguidos bloquean 10 minutos (en memoria).
const intentos2fa = new Map();
function bloqueado2fa(id) {
  const r = intentos2fa.get(id);
  return !!(r && r.hasta && r.hasta > Date.now());
}
function fallo2fa(id) {
  const r = intentos2fa.get(id) || { n: 0, hasta: 0 };
  r.n += 1;
  if (r.n >= 5) { r.hasta = Date.now() + 10 * 60 * 1000; r.n = 0; }
  intentos2fa.set(id, r);
}
function ok2fa(id) { intentos2fa.delete(id); }

// Revisa un código de 6 dígitos o un código de recuperación. Devuelve
// { ok, usadoRecuperacion, paso, recoveryRestante } sin modificar la base de datos.
async function comprobarSegundoPaso(fila, codigo) {
  const secreto = totp.descifrar(fila.totp_secret);
  const paso = totp.verificarTotp(secreto, codigo, fila.totp_ultimo_paso);
  if (paso !== null) return { ok: true, paso };
  const rec = totp.normalizarCodigoRecuperacion(codigo);
  if (rec && fila.totp_recovery) {
    let lista = [];
    try { lista = JSON.parse(fila.totp_recovery); } catch (e) { lista = []; }
    for (let i = 0; i < lista.length; i++) {
      if (await bcrypt.compare(rec, lista[i])) {
        lista.splice(i, 1);
        return { ok: true, usadoRecuperacion: true, recoveryRestante: lista };
      }
    }
  }
  return { ok: false };
}

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email y contraseña son requeridos' });
  }

  try {
    const result = await db.query(
      'SELECT * FROM usuarios WHERE email = $1 AND activo = true',
      [email.toLowerCase().trim()]
    );

    if (result.rows.length === 0) {
      ses.registrarFallido(req, { email, motivo: 'usuario_desconocido' });
      return res.status(401).json({ error: 'Credenciales incorrectas' });
    }

    const usuario = result.rows[0];
    const passwordValida = await bcrypt.compare(password, usuario.password_hash);

    if (!passwordValida) {
      ses.registrarFallido(req, { usuario_id: usuario.id, nombre: usuario.nombre, email: usuario.email, rol: usuario.rol, motivo: 'clave_incorrecta' });
      return res.status(401).json({ error: 'Credenciales incorrectas' });
    }

    if (usuario.totp_activo) {
      // Segundo paso: la clave fue correcta, falta el código del autenticador.
      // Este "pre-token" se firma con otra clave: no sirve como sesión.
      const preToken = jwt.sign({ id: usuario.id, fase: '2fa' }, PRE_2FA_SECRET(), { expiresIn: '5m' });
      return res.json({ requiere_2fa: true, pre_token: preToken });
    }

    const sid = await ses.crearSesion(req, usuario);
    res.json(emitirSesion(usuario, {}, sid));

  } catch (err) {
    console.error('Error en login:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Middleware para verificar token.
// Además de la firma, comprueba que el usuario siga activo y que su "versión de sesión"
// no haya cambiado (al cambiar la contraseña se cierran las demás sesiones).
// El resultado se guarda 15 s en memoria para no consultar la base en cada petición.
const cacheSesion = new Map();
function invalidarCacheSesion(id) { cacheSesion.delete(Number(id)); }
async function estadoSesion(id) {
  const c = cacheSesion.get(id);
  if (c && Date.now() - c.t < 15000) return c;
  let r;
  try {
    r = await db.query('SELECT activo, sesion_version FROM usuarios WHERE id = $1', [id]);
  } catch (err) {
    // La columna se crea al arrancar el servidor; si todavía no existe, se valida solo "activo".
    if (err && err.code === '42703') r = await db.query('SELECT activo FROM usuarios WHERE id = $1', [id]);
    else throw err;
  }
  const e = r.rows[0]
    ? { activo: !!r.rows[0].activo, sv: Number(r.rows[0].sesion_version) || 0, t: Date.now() }
    : { activo: false, sv: 0, t: Date.now() };
  cacheSesion.set(id, e);
  return e;
}
function verificarToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Token requerido' });
  }

  jwt.verify(token, process.env.JWT_SECRET, async (err, usuario) => {
    if (err) return res.status(403).json({ error: 'Token inválido o expirado' });
    try {
      const est = await estadoSesion(Number(usuario.id));
      if (!est.activo || est.sv !== (Number(usuario.sv) || 0)) {
        return res.status(401).json({ error: 'Tu sesión ya no es válida. Vuelve a iniciar sesión.', sesion_cerrada: true });
      }
    } catch (e) {
      console.error('Error al validar la sesión:', e);
      return res.status(500).json({ error: 'Error interno del servidor' });
    }
    req.usuario = usuario;
    if (usuario.sid) ses.tocarSesion(usuario.sid);
    next();
  });
}
// GET /api/auth/usuarios (solo director)

router.get('/usuarios', verificarToken, async (req, res) => {
  if (req.usuario.rol !== 'director') {
    return res.status(403).json({ error: 'Solo el director puede ver usuarios' });
  }
  try {
    const result = await db.query('SELECT id, nombre, email, rol, activo, totp_activo FROM usuarios');
    res.json(result.rows);
  } catch (err) {
    console.error('Error al obtener usuarios:', err);
    res.status(500).json({ error: 'Error al obtener usuarios' });
  }
});
// POST /api/auth/usuarios — crear usuario (solo director)
router.post('/usuarios', verificarToken, async (req, res) => {
  if (req.usuario.rol !== 'director') {
    return res.status(403).json({ error: 'Solo el director puede crear usuarios' });
  }
  const { nombre, email, password, rol } = req.body;
  if (!nombre || !email || !password || !rol) {
    return res.status(400).json({ error: 'Todos los campos son requeridos' });
  }
  try {
    const existe = await db.query('SELECT id FROM usuarios WHERE email = $1', [email.toLowerCase().trim()]);
    if (existe.rows.length > 0) {
      return res.status(400).json({ error: 'Ya existe un usuario con ese email' });
    }
    const hash = await bcrypt.hash(password, 10);
    const result = await db.query(
      `INSERT INTO usuarios (nombre, email, password_hash, rol, activo)
       VALUES ($1, $2, $3, $4, true) RETURNING id, nombre, email, rol, activo`,
      [nombre.trim(), email.toLowerCase().trim(), hash, rol]
    );
    res.json(result.rows[0]);
  } catch (err) {
    // 👇 Este log es clave: te va a decir en Render EXACTAMENTE por qué falló
    // (ej. "invalid input value for enum ..." si rol es un ENUM que no incluye 'psicologa')
    console.error('Error al crear usuario:', err);
    res.status(500).json({ error: 'Error al crear usuario', detalle: err.message });
  }
});

// PATCH /api/auth/usuarios/:id/desactivar
router.patch('/usuarios/:id/desactivar', verificarToken, async (req, res) => {
  if (req.usuario.rol !== 'director') {
    return res.status(403).json({ error: 'Sin permiso' });
  }
  try {
    await db.query('UPDATE usuarios SET activo = false WHERE id = $1', [req.params.id]);
    invalidarCacheSesion(req.params.id);
    res.json({ mensaje: 'Usuario desactivado' });
  } catch (err) {
    console.error('Error al desactivar usuario:', err);
    res.status(500).json({ error: 'Error al desactivar usuario' });
  }
});
// POST /api/auth/login/2fa  { pre_token, codigo }
router.post('/login/2fa', async (req, res) => {
  const { pre_token, codigo } = req.body || {};
  let datos;
  try {
    datos = jwt.verify(String(pre_token || ''), PRE_2FA_SECRET());
  } catch (e) {
    return res.status(401).json({ error: 'La verificación venció. Vuelve a iniciar sesión.' });
  }
  if (!datos || datos.fase !== '2fa') return res.status(401).json({ error: 'Verificación no válida' });
  if (bloqueado2fa(datos.id)) {
    return res.status(429).json({ error: 'Demasiados intentos. Espera 10 minutos e inténtalo otra vez.' });
  }
  try {
    const r = await db.query('SELECT * FROM usuarios WHERE id = $1 AND activo = true AND totp_activo = true', [datos.id]);
    if (r.rows.length === 0) return res.status(401).json({ error: 'Verificación no válida' });
    const fila = r.rows[0];
    const c = await comprobarSegundoPaso(fila, codigo);
    if (!c.ok) {
      fallo2fa(fila.id);
      ses.registrarFallido(req, { usuario_id: fila.id, nombre: fila.nombre, email: fila.email, rol: fila.rol, motivo: 'codigo_2fa' });
      return res.status(401).json({ error: 'Código incorrecto' });
    }
    ok2fa(fila.id);
    const sid = await ses.crearSesion(req, fila);
    if (c.usadoRecuperacion) {
      await db.query('UPDATE usuarios SET totp_recovery = $1 WHERE id = $2', [JSON.stringify(c.recoveryRestante), fila.id]);
      return res.json(emitirSesion(fila, { recuperacion_usada: true, codigos_restantes: c.recoveryRestante.length }, sid));
    }
    await db.query('UPDATE usuarios SET totp_ultimo_paso = $1 WHERE id = $2', [c.paso, fila.id]);
    res.json(emitirSesion(fila, {}, sid));
  } catch (err) {
    console.error('Error en login 2FA:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ── Activar / desactivar la verificación en dos pasos (solo dirección) ──
function soloDireccion2fa(req, res, next) {
  if (!ROLES_2FA.includes(req.usuario.rol)) {
    return res.status(403).json({ error: 'Esta opción es para las cuentas de dirección' });
  }
  next();
}

// GET /api/auth/2fa/estado
router.get('/2fa/estado', verificarToken, async (req, res) => {
  try {
    const r = await db.query('SELECT totp_activo, totp_recovery FROM usuarios WHERE id = $1', [req.usuario.id]);
    const f = r.rows[0] || {};
    let restantes = 0;
    try { restantes = f.totp_recovery ? JSON.parse(f.totp_recovery).length : 0; } catch (e) { restantes = 0; }
    res.json({ disponible: ROLES_2FA.includes(req.usuario.rol), activo: !!f.totp_activo, codigos_restantes: restantes });
  } catch (err) {
    console.error('Error al leer estado 2FA:', err);
    res.status(500).json({ error: 'No se pudo leer el estado' });
  }
});

// POST /api/auth/2fa/iniciar — genera un secreto nuevo (todavía NO queda activo)
router.post('/2fa/iniciar', verificarToken, soloDireccion2fa, async (req, res) => {
  try {
    const r = await db.query('SELECT totp_activo, email FROM usuarios WHERE id = $1', [req.usuario.id]);
    const f = r.rows[0];
    if (!f) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (f.totp_activo) return res.status(400).json({ error: 'La verificación en dos pasos ya está activa' });
    const secreto = totp.generarSecreto();
    await db.query('UPDATE usuarios SET totp_secret = $1, totp_activo = false, totp_recovery = NULL, totp_ultimo_paso = 0 WHERE id = $2',
      [totp.cifrar(secreto), req.usuario.id]);
    const otpauth = totp.urlOtpauth(secreto, f.email);
    const qr = await QRCode.toDataURL(otpauth, { margin: 1, width: 240 });
    res.json({ secreto, otpauth, qr });
  } catch (err) {
    console.error('Error al iniciar 2FA:', err);
    res.status(500).json({ error: 'No se pudo preparar la verificación' });
  }
});

// POST /api/auth/2fa/activar  { codigo } — confirma con un código y entrega los códigos de recuperación
router.post('/2fa/activar', verificarToken, soloDireccion2fa, async (req, res) => {
  const { codigo } = req.body || {};
  if (bloqueado2fa(req.usuario.id)) return res.status(429).json({ error: 'Demasiados intentos. Espera 10 minutos.' });
  try {
    const r = await db.query('SELECT totp_secret, totp_activo, totp_ultimo_paso FROM usuarios WHERE id = $1', [req.usuario.id]);
    const f = r.rows[0];
    if (!f || !f.totp_secret) return res.status(400).json({ error: 'Primero genera el código QR' });
    if (f.totp_activo) return res.status(400).json({ error: 'Ya está activa' });
    const paso = totp.verificarTotp(totp.descifrar(f.totp_secret), codigo, 0);
    if (paso === null) {
      fallo2fa(req.usuario.id);
      return res.status(400).json({ error: 'Código incorrecto. Revisa que la hora de tu celular sea automática.' });
    }
    ok2fa(req.usuario.id);
    const codigos = totp.generarCodigosRecuperacion(8);
    const hashes = [];
    for (const c of codigos) hashes.push(await bcrypt.hash(c, 8));
    await db.query('UPDATE usuarios SET totp_activo = true, totp_recovery = $1, totp_ultimo_paso = $2 WHERE id = $3',
      [JSON.stringify(hashes), paso, req.usuario.id]);
    res.json({ ok: true, codigos });
  } catch (err) {
    console.error('Error al activar 2FA:', err);
    res.status(500).json({ error: 'No se pudo activar' });
  }
});

// POST /api/auth/2fa/desactivar  { password, codigo }
router.post('/2fa/desactivar', verificarToken, soloDireccion2fa, async (req, res) => {
  const { password, codigo } = req.body || {};
  if (bloqueado2fa(req.usuario.id)) return res.status(429).json({ error: 'Demasiados intentos. Espera 10 minutos.' });
  try {
    const r = await db.query('SELECT * FROM usuarios WHERE id = $1', [req.usuario.id]);
    const f = r.rows[0];
    if (!f || !f.totp_activo) return res.status(400).json({ error: 'La verificación en dos pasos no está activa' });
    const passOk = await bcrypt.compare(String(password || ''), f.password_hash);
    const c = passOk ? await comprobarSegundoPaso(f, codigo) : { ok: false };
    if (!c.ok) {
      fallo2fa(req.usuario.id);
      return res.status(401).json({ error: 'La contraseña o el código no son correctos' });
    }
    ok2fa(req.usuario.id);
    await db.query('UPDATE usuarios SET totp_activo = false, totp_secret = NULL, totp_recovery = NULL, totp_ultimo_paso = 0 WHERE id = $1', [req.usuario.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al desactivar 2FA:', err);
    res.status(500).json({ error: 'No se pudo desactivar' });
  }
});

// POST /api/auth/2fa/reiniciar/:id — SOLO el Gerente General (rol director): quita la
// verificación de otra cuenta, por ejemplo si perdió su celular y sus códigos de recuperación.
router.post('/2fa/reiniciar/:id', verificarToken, async (req, res) => {
  if (req.usuario.rol !== 'director') {
    return res.status(403).json({ error: 'Solo el Gerente General puede reiniciar la verificación de otra cuenta' });
  }
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Cuenta no válida' });
  try {
    const r = await db.query('UPDATE usuarios SET totp_activo = false, totp_secret = NULL, totp_recovery = NULL, totp_ultimo_paso = 0 WHERE id = $1', [id]);
    ok2fa(id);
    console.log('🔐 2FA reiniciada para el usuario', id, 'por', req.usuario.email);
    res.json({ ok: true, cuentas: r.rowCount });
  } catch (err) {
    console.error('Error al reiniciar 2FA:', err);
    res.status(500).json({ error: 'No se pudo reiniciar' });
  }
});

// Foto de perfil: cada persona solo ve y cambia la suya.
const FOTO_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+\/=]+$/;
const FOTO_MAX_CHARS = 400000;

// GET /api/auth/mi-foto
router.get('/mi-foto', verificarToken, async (req, res) => {
  try {
    const r = await db.query('SELECT foto FROM usuarios WHERE id = $1', [req.usuario.id]);
    res.json({ foto: (r.rows[0] && r.rows[0].foto) || null });
  } catch (err) {
    console.error('Error al leer la foto de perfil:', err);
    res.status(500).json({ error: 'No se pudo leer la foto' });
  }
});

// PUT /api/auth/mi-foto  { foto: "data:image/jpeg;base64,..." }  (foto: null la quita)
router.put('/mi-foto', verificarToken, async (req, res) => {
  const { foto } = req.body || {};
  if (foto !== null && (typeof foto !== 'string' || foto.length > FOTO_MAX_CHARS || !FOTO_RE.test(foto))) {
    return res.status(400).json({ error: 'La foto no es valida o es muy pesada' });
  }
  try {
    await db.query('UPDATE usuarios SET foto = $1 WHERE id = $2', [foto, req.usuario.id]);
    res.json({ ok: true, foto });
  } catch (err) {
    console.error('Error al guardar la foto de perfil:', err);
    res.status(500).json({ error: 'No se pudo guardar la foto' });
  }
});

// POST /api/auth/logout  { motivo }  — deja registrado el cierre de la sesión
router.post('/logout', verificarToken, async (req, res) => {
  const motivo = ['manual', 'inactividad', 'expirada'].includes((req.body || {}).motivo) ? req.body.motivo : 'manual';
  await ses.cerrarSesion(req.usuario.sid, motivo);
  res.json({ ok: true });
});

// POST /api/auth/renovar — entrega un token nuevo (2 h) mientras la persona sigue usando el sistema
router.post('/renovar', verificarToken, async (req, res) => {
  try {
    const r = await db.query('SELECT * FROM usuarios WHERE id = $1 AND activo = true', [req.usuario.id]);
    if (!r.rows.length) return res.status(401).json({ error: 'Sesión no válida', sesion_cerrada: true });
    const sid = req.usuario.sid || await ses.crearSesion(req, r.rows[0]);
    res.json(emitirSesion(r.rows[0], {}, sid));
  } catch (err) {
    console.error('Error al renovar la sesión:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// PUT /api/auth/cambiar-password  { actual, nueva }
// Cambia la contraseña propia, cierra todas las demás sesiones y devuelve una sesión nueva para este equipo.
router.put('/cambiar-password', verificarToken, async (req, res) => {
  const { actual, nueva } = req.body || {};
  const clave = 'pw' + req.usuario.id;
  if (bloqueado2fa(clave)) return res.status(429).json({ error: 'Demasiados intentos. Espera 10 minutos e intenta de nuevo.' });
  if (typeof actual !== 'string' || typeof nueva !== 'string' || !actual || !nueva) {
    return res.status(400).json({ error: 'Escribe tu contraseña actual y la nueva.' });
  }
  if (nueva.length < 10) return res.status(400).json({ error: 'La contraseña nueva debe tener al menos 10 caracteres.' });
  if (nueva.length > 72) return res.status(400).json({ error: 'La contraseña nueva es demasiado larga (máximo 72 caracteres).' });
  if (nueva === actual) return res.status(400).json({ error: 'La contraseña nueva debe ser distinta de la actual.' });
  try {
    const r = await db.query('SELECT * FROM usuarios WHERE id = $1 AND activo = true', [req.usuario.id]);
    const f = r.rows[0];
    if (!f) return res.status(401).json({ error: 'Sesión no válida', sesion_cerrada: true });
    if (!(await bcrypt.compare(actual, f.password_hash))) {
      fallo2fa(clave);
      return res.status(401).json({ error: 'La contraseña actual no es correcta.' });
    }
    if ((f.email || '').toLowerCase() === nueva.toLowerCase()) {
      return res.status(400).json({ error: 'La contraseña no puede ser tu correo.' });
    }
    ok2fa(clave);
    const hash = await bcrypt.hash(nueva, 10);
    const u = await db.query(
      'UPDATE usuarios SET password_hash = $1, sesion_version = sesion_version + 1 WHERE id = $2 RETURNING *',
      [hash, f.id]
    );
    invalidarCacheSesion(f.id);
    const sid = req.usuario.sid || await ses.crearSesion(req, u.rows[0]);
    await ses.cerrarOtras(f.id, sid);
    res.json(emitirSesion(u.rows[0], { ok: true }, sid));
  } catch (err) {
    console.error('Error al cambiar la contraseña:', err);
    res.status(500).json({ error: 'No se pudo cambiar la contraseña' });
  }
});

// GET /api/auth/verificar — valida si el token sigue activo
router.get('/verificar', verificarToken, (req, res) => {
  res.json({ valido: true, usuario: req.usuario });
});

// Cuenta de Laura (auxiliar): a pedido de Gustavo, también puede usar TODAS
// las funciones del Panel Psicología (evaluar tutores, historial, resultados,
// reportes de asistencia y la lista de seguimiento), sin cambiarle el rol de
// "auxiliar" en la base de datos. Mismo correo que ya se usa en el frontend
// para su bienvenida personalizada (EMAIL_LAURA_BIENVENIDA en index.html).
const EMAIL_LAURA = 'laurachavez@cervantesschool.edu.pe';
function esLaura(usuario) {
  return !!usuario && (usuario.email || '').toLowerCase().trim() === EMAIL_LAURA;
}

module.exports = { router, verificarToken, esLaura, EMAIL_LAURA, invalidarCacheSesion };
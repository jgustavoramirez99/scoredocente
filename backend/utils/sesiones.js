const db = require('../db');

// Registro de sesiones (inicios, cierres, intentos fallidos) para el "Historial de actividad".
// Igual que la auditoría: si falla el registro, NUNCA debe tumbar el inicio de sesión.

function ipDe(req) {
  const xf = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  const ip = xf || (req.socket && req.socket.remoteAddress) || '';
  return ip.replace(/^::ffff:/, '').slice(0, 64);
}

function analizarUA(uaCrudo) {
  const ua = String(uaCrudo || '');
  let sistema = 'Desconocido';
  if (/Android/i.test(ua)) sistema = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) sistema = 'iOS';
  else if (/Windows/i.test(ua)) sistema = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) sistema = 'macOS';
  else if (/CrOS/i.test(ua)) sistema = 'ChromeOS';
  else if (/Linux/i.test(ua)) sistema = 'Linux';
  let navegador = 'Desconocido';
  if (/Edg\//.test(ua)) navegador = 'Edge';
  else if (/OPR\/|Opera/.test(ua)) navegador = 'Opera';
  else if (/Firefox\//.test(ua)) navegador = 'Firefox';
  else if (/Chrome\/|CriOS\//.test(ua)) navegador = 'Chrome';
  else if (/Safari\//.test(ua)) navegador = 'Safari';
  let dispositivo = 'Escritorio';
  if (/iPad|Tablet/i.test(ua)) dispositivo = 'Tablet';
  else if (/Mobi|iPhone|Android.*Mobile/i.test(ua)) dispositivo = 'Móvil';
  return { sistema, navegador, dispositivo };
}

async function crearSesion(req, usuario) {
  try {
    const ua = analizarUA(req.headers && req.headers['user-agent']);
    const r = await db.query(
      `INSERT INTO sesiones (tipo, usuario_id, usuario_nombre, email, rol, ip, dispositivo, sistema, navegador)
       VALUES ('sesion', $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [usuario.id, usuario.nombre || null, usuario.email || null, usuario.rol || null, ipDe(req), ua.dispositivo, ua.sistema, ua.navegador]
    );
    return r.rows[0].id;
  } catch (err) {
    console.error('⚠️  No se pudo registrar la sesión (no afecta el inicio de sesión):', err.message);
    return null;
  }
}

async function cerrarSesion(sid, motivo) {
  if (!sid) return;
  try {
    await db.query('UPDATE sesiones SET fin = now(), motivo_fin = $2 WHERE id = $1 AND fin IS NULL', [Number(sid), motivo]);
  } catch (err) {
    console.error('⚠️  No se pudo cerrar la sesión registrada:', err.message);
  }
}

async function cerrarOtras(usuarioId, sidActual) {
  try {
    await db.query(
      `UPDATE sesiones SET fin = now(), motivo_fin = 'otra_sesion'
       WHERE usuario_id = $1 AND tipo = 'sesion' AND fin IS NULL AND id <> $2`,
      [usuarioId, Number(sidActual) || 0]
    );
  } catch (err) {
    console.error('⚠️  No se pudieron cerrar las otras sesiones registradas:', err.message);
  }
}

// Si lo escrito en el campo de correo no parece un correo (p. ej. alguien pegó ahí su contraseña), no se guarda.
function emailSeguro(valor) {
  const t = String(valor || '').trim().slice(0, 120);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) ? t : (t ? '(texto no válido)' : null);
}

// motivo: 'clave_incorrecta' | 'usuario_desconocido' | 'codigo_2fa'
async function registrarFallido(req, { usuario_id, nombre, email, rol, motivo }) {
  try {
    const ua = analizarUA(req.headers && req.headers['user-agent']);
    await db.query(
      `INSERT INTO sesiones (tipo, usuario_id, usuario_nombre, email, rol, fin, motivo_fin, ip, dispositivo, sistema, navegador)
       VALUES ('fallido', $1, $2, $3, $4, now(), $5, $6, $7, $8, $9)`,
      [usuario_id || null, nombre || null, emailSeguro(email), rol || null, motivo, ipDe(req), ua.dispositivo, ua.sistema, ua.navegador]
    );
  } catch (err) {
    console.error('⚠️  No se pudo registrar el intento fallido:', err.message);
  }
}

// Marca "último movimiento" (como máximo una vez por minuto por sesión) para calcular la duración.
const ultimoToque = new Map();
function tocarSesion(sid) {
  const id = Number(sid);
  if (!id) return;
  const t = ultimoToque.get(id) || 0;
  if (Date.now() - t < 60000) return;
  ultimoToque.set(id, Date.now());
  if (ultimoToque.size > 5000) ultimoToque.clear();
  db.query('UPDATE sesiones SET ultimo_movimiento = now() WHERE id = $1 AND fin IS NULL', [id])
    .catch(err => console.error('⚠️  No se pudo actualizar el último movimiento:', err.message));
}

module.exports = { ipDe, analizarUA, crearSesion, cerrarSesion, cerrarOtras, registrarFallido, tocarSesion };

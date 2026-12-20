// Verificación en dos pasos (TOTP, RFC 6238) compatible con Google Authenticator.
// Sin dependencias externas: solo el módulo crypto de Node.
const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const limpio = String(str).replace(/=+$/g, '').replace(/\s+/g, '').toUpperCase();
  let bits = 0, value = 0;
  const out = [];
  for (const ch of limpio) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error('Secreto base32 invalido');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generarSecreto() {
  return base32Encode(crypto.randomBytes(20));
}

function hotp(secretoBuf, contador) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(contador));
  const h = crypto.createHmac('sha1', secretoBuf).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const num = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(num % 1000000).padStart(6, '0');
}

function codigoActual(secretoB32, ahora = Date.now()) {
  return hotp(base32Decode(secretoB32), Math.floor(ahora / 30000));
}

// Devuelve el "paso" de 30 s que coincide (para impedir reutilizar el mismo código) o null.
function verificarTotp(secretoB32, codigo, ultimoPaso = 0, ahora = Date.now()) {
  const limpio = String(codigo || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(limpio)) return null;
  const buf = base32Decode(secretoB32);
  const actual = Math.floor(ahora / 30000);
  for (const d of [0, -1, 1]) {
    const paso = actual + d;
    if (paso <= Number(ultimoPaso || 0)) continue;
    const esperado = hotp(buf, paso);
    if (crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(limpio))) return paso;
  }
  return null;
}

function urlOtpauth(secretoB32, email, emisor = 'Cervantes School') {
  const etiqueta = encodeURIComponent(emisor + ':' + email);
  return 'otpauth://totp/' + etiqueta + '?secret=' + secretoB32 +
    '&issuer=' + encodeURIComponent(emisor) + '&algorithm=SHA1&digits=6&period=30';
}

// El secreto se guarda cifrado. Clave: TOTP_ENC_KEY (si existe) o JWT_SECRET.
function claveCifrado() {
  const base = process.env.TOTP_ENC_KEY || process.env.JWT_SECRET || '';
  if (!base) throw new Error('Falta JWT_SECRET o TOTP_ENC_KEY para cifrar el secreto 2FA');
  return crypto.createHash('sha256').update('totp:' + base).digest();
}

function cifrar(texto) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', claveCifrado(), iv);
  const ct = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

function descifrar(guardado) {
  const [v, iv, tag, ct] = String(guardado).split(':');
  if (v !== 'v1') throw new Error('Formato de secreto desconocido');
  const d = crypto.createDecipheriv('aes-256-gcm', claveCifrado(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

// Códigos de recuperación de un solo uso, formato xxxx-xxxx
function generarCodigosRecuperacion(n = 8) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const h = crypto.randomBytes(4).toString('hex');
    out.push(h.slice(0, 4) + '-' + h.slice(4));
  }
  return out;
}

function normalizarCodigoRecuperacion(codigo) {
  const l = String(codigo || '').trim().toLowerCase().replace(/[^a-f0-9]/g, '');
  return l.length === 8 ? l.slice(0, 4) + '-' + l.slice(4) : null;
}

module.exports = {
  generarSecreto, codigoActual, verificarTotp, urlOtpauth,
  cifrar, descifrar, generarCodigosRecuperacion, normalizarCodigoRecuperacion,
  base32Encode, base32Decode, hotp
};

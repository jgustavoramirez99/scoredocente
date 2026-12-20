const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');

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
      return res.status(401).json({ error: 'Credenciales incorrectas' });
    }

    const usuario = result.rows[0];
    const passwordValida = await bcrypt.compare(password, usuario.password_hash);

    if (!passwordValida) {
      return res.status(401).json({ error: 'Credenciales incorrectas' });
    }

    const token = jwt.sign(
      { id: usuario.id, email: usuario.email, rol: usuario.rol, nombre: usuario.nombre },
      process.env.JWT_SECRET,
      { expiresIn: '8h' }
    );

    res.json({
      token,
      usuario: {
        id: usuario.id,
        nombre: usuario.nombre,
        email: usuario.email,
        rol: usuario.rol
      }
    });

  } catch (err) {
    console.error('Error en login:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Middleware para verificar token
function verificarToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Token requerido' });
  }

  jwt.verify(token, process.env.JWT_SECRET, (err, usuario) => {
    if (err) return res.status(403).json({ error: 'Token inválido o expirado' });
    req.usuario = usuario;
    next();
  });
}
// GET /api/auth/usuarios (solo director)

router.get('/usuarios', verificarToken, async (req, res) => {
  if (req.usuario.rol !== 'director') {
    return res.status(403).json({ error: 'Solo el director puede ver usuarios' });
  }
  try {
    const result = await db.query('SELECT id, nombre, email, rol, activo FROM usuarios');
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
    res.json({ mensaje: 'Usuario desactivado' });
  } catch (err) {
    console.error('Error al desactivar usuario:', err);
    res.status(500).json({ error: 'Error al desactivar usuario' });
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

module.exports = { router, verificarToken, esLaura, EMAIL_LAURA };
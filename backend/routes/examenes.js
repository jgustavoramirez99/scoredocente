const express = require('express');
const router = express.Router();
const db = require('../db');
const { verificarToken } = require('./auth');
const { registrarAuditoria } = require('../utils/auditoria');
const { configExamen, CURSO_COMPRENSION_BIMESTRE, cursosEspeciales } = require('../utils/examenesConfig');
const { salonesDeTutor } = require('../utils/tutorAcceso');

// Quién puede digitar las respuestas de los alumnos (la auxiliar, como pidió Gustavo)
const ROLES_RESPUESTAS = ['auxiliar', 'tutor'];
// Quién puede ver la cuadrícula/gráficos (auxiliar + roles de dirección)
const ROLES_LECTURA = ['auxiliar', 'tutor', 'director', 'directora', 'coordinador_general'];
// Quién puede ver/editar la CLAVE de respuestas correctas (nunca la auxiliar,
// para no influenciar cómo digita lo que marcó el alumno)
const ROLES_CLAVE = ['director', 'directora', 'coordinador_general'];
// Quién puede APROBAR una clave ya completa antes de que la auxiliar pueda usarla
// (más estricto que ROLES_CLAVE: solo el Gerente General, como pidió Gustavo)
const ROLES_APROBAR_CLAVE = ['director'];

// Candado de los TUTORES: solo pueden trabajar con el examen del IV Bimestre y
// únicamente con los salones que tienen asignados. Devuelve true si ya respondió el 403.
async function bloquearTutor(req, res, salon_id, curso) {
  if (req.usuario.rol !== 'tutor') return false;
  if (!curso || !cursosEspeciales().includes(curso)) {
    res.status(403).json({ error: 'Tu cuenta solo puede usar el examen del IV Bimestre' });
    return true;
  }
  const ids = await salonesDeTutor(req.usuario.id);
  if (!ids.includes(Number(salon_id))) {
    res.status(403).json({ error: 'Este salón no está asignado a tu cuenta' });
    return true;
  }
  return false;
}

function permitirRoles(...rolesPermitidos) {
  return (req, res, next) => {
    if (!rolesPermitidos.includes(req.usuario.rol)) {
      return res.status(403).json({ error: 'No tienes permiso para esta acción' });
    }
    next();
  };
}

const CURSOS = [
  'Razonamiento Matemático', 'Geometría', 'Álgebra', 'Trigonometría', 'Aritmética',
  // Cursos de letras (mismo formato: 25 preguntas, 10 básico + 10 intermedio + 5 avanzado)
  'Lenguaje', 'Literatura', 'Razonamiento Verbal',
  // Examen del IV Bimestre: 20 preguntas, alternativas A–C, se califica por puntaje
  // (ver utils/examenesConfig.js). El diagnóstico no cambia.
  CURSO_COMPRENSION_BIMESTRE
];
const LETRAS_VALIDAS = ['A', 'B', 'C', 'D', 'E'];

// Preguntas 1-10 = BÁSICO, 11-20 = INTERMEDIO, 21-25 = AVANZADO (fijo para todos los cursos/grados)
function nivelDePregunta(n) {
  if (n >= 1 && n <= 10) return 'BASICO';
  if (n >= 11 && n <= 20) return 'INTERMEDIO';
  if (n >= 21 && n <= 25) return 'AVANZADO';
  return null;
}
// Nivel de una pregunta según el curso: el diagnóstico usa básico/intermedio/avanzado;
// los exámenes por puntaje (IV Bimestre) usan un único nivel 'GENERAL'.
function nivelPreguntaCurso(n, curso, max) {
  const cfg = configExamen(curso);
  if (cfg.modo === 'puntaje') return (n >= 1 && n <= (max || cfg.total)) ? 'GENERAL' : null;
  return nivelDePregunta(n);
}
// % mínimo para aprobar cada nivel (AVANZADO = literal 1 de 5 = 20%)
const UMBRAL_NIVEL = { BASICO: 0.8, INTERMEDIO: 0.5, AVANZADO: 0.2 };
const TOTAL_NIVEL = { BASICO: 10, INTERMEDIO: 10, AVANZADO: 5 };
const NIVELES = ['BASICO', 'INTERMEDIO', 'AVANZADO'];

function nivelVacio() {
  return { correctas: 0, respondidas: 0, total: 0, aprobado: null };
}

// Resuelve si la clave de un salón+curso está completa y, si lo está, si ya fue
// aprobada por el Gerente General. Se usa tanto para mostrar el estado en pantalla
// como para bloquear el guardado de respuestas de alumnos mientras no esté aprobada.
// Configuración efectiva de un examen para un salón concreto.
// - Diagnóstico: siempre 25 preguntas (A–E).
// - Exámenes por puntaje (IV Bimestre): el máximo depende del grado (1.º–3.º de
//   primaria hasta 21 preguntas, resto 25) y el total REAL lo define la clave del
//   salón: preguntas seguidas 1..N con su letra, sin huecos.
// salones.grado no tiene un formato fijo ("1", "1ro", "Primero"...) y el nivel
// puede venir en otra columna o dentro del nombre, así que se interpreta con
// tolerancia: número de grado (1-6) y nivel ('primaria' | 'secundaria').
function interpretarGradoSalon(grado, nivel, nombre) {
  const palabras = { primero: 1, primer: 1, segundo: 2, tercero: 3, tercer: 3, cuarto: 4, quinto: 5, sexto: 6 };
  const g = String(grado || '').toLowerCase();
  const n = String(nombre || '').toLowerCase();
  let numero = null;
  const m = g.match(/\d+/) || n.match(/\d+/);
  if (m) numero = parseInt(m[0], 10);
  else {
    for (const w in palabras) { if (g.includes(w) || n.includes(w)) { numero = palabras[w]; break; } }
  }
  const texto = [nivel, grado, nombre].map(x => String(x || '').toLowerCase()).join(' ');
  const nv = /secundaria/.test(texto) ? 'secundaria' : (/primaria/.test(texto) ? 'primaria' : null);
  return { numero, nivel: nv };
}

async function configSalon(salon_id, curso) {
  const base = configExamen(curso);
  const claveRes = await db.query(
    'SELECT pregunta, respuesta_correcta FROM examenes_clave WHERE salon_id = $1 AND curso = $2',
    [salon_id, curso]
  );
  const conLetra = new Set(claveRes.rows.filter(f => f.respuesta_correcta).map(f => Number(f.pregunta)));
  if (base.modo !== 'puntaje') {
    const completa = claveRes.rows.length === base.total && claveRes.rows.every(f => f.respuesta_correcta);
    return { ...base, max: base.total, completa };
  }
  const salonRes = await db.query('SELECT grado, nivel, nombre FROM salones WHERE id = $1', [salon_id]);
  const fila = salonRes.rows[0] || {};
  const { numero, nivel } = interpretarGradoSalon(fila.grado, fila.nivel, fila.nombre);
  const primariaBaja = nivel === 'primaria' && numero >= 1 && numero <= 3;
  const max = primariaBaja ? 21 : 25;
  const letras = primariaBaja ? ['A', 'B', 'C'] : ['A', 'B', 'C', 'D', 'E'];
  let n = 0;
  while (conLetra.has(n + 1)) n++;
  const completa = n >= 1 && n <= max && conLetra.size === n;
  // El Gerente puede indicar que de ese salón solo se cuenten las primeras N preguntas (p. ej. se digitaron 20 de 25):
  // así los alumnos con esas N respondidas cuentan como completos y el puntaje se calcula sobre N.
  const ovRes = await db.query('SELECT preguntas_validas FROM examenes_clave_estado WHERE salon_id = $1 AND curso = $2', [salon_id, curso]);
  const ov = ovRes.rows[0] && ovRes.rows[0].preguntas_validas;
  const totalEf = ov && ov >= 1 && ov < n ? ov : n;
  return { ...base, letras, max, total: totalEf, total_clave: n, preguntas_validas: ov || null, completa };
}

// Resuelve si la clave de un salón+curso está completa y, si lo está, si ya fue
// aprobada por el Gerente General. Se usa tanto para mostrar el estado en pantalla
// como para bloquear el guardado de respuestas de alumnos mientras no esté aprobada.
async function obtenerEstadoClave(salon_id, curso) {
  const cfg = await configSalon(salon_id, curso);
  const completa = cfg.completa;
  const estadoRes = await db.query(
    'SELECT aprobada, aprobada_por, aprobada_en FROM examenes_clave_estado WHERE salon_id = $1 AND curso = $2',
    [salon_id, curso]
  );
  const estado = estadoRes.rows[0];
  const aprobada = completa && !!(estado && estado.aprobada);
  return {
    completa,
    aprobada,
    total: cfg.total,
    config: cfg,
    aprobada_por: aprobada ? estado.aprobada_por : null,
    aprobada_en: aprobada ? estado.aprobada_en : null
  };
}

// ══════════════════════════════
//  CURSOS DISPONIBLES
// ══════════════════════════════
// GET /api/examenes/cursos
router.get('/cursos', verificarToken, permitirRoles(...ROLES_LECTURA, ...ROLES_CLAVE), (req, res) => {
  if (req.usuario.rol === 'tutor') return res.json(CURSOS.filter(c => cursosEspeciales().includes(c)));
  res.json(CURSOS);
});

// ══════════════════════════════
//  CLAVE DE RESPUESTAS (solo dirección)
// ══════════════════════════════
// GET /api/examenes/clave?salon_id=5&curso=Aritmética
router.get('/clave', verificarToken, permitirRoles(...ROLES_CLAVE), async (req, res) => {
  try {
    const { salon_id, curso } = req.query;
    if (!salon_id || !curso) return res.status(400).json({ error: 'salon_id y curso son requeridos' });
    const result = await db.query(
      'SELECT pregunta, nivel, respuesta_correcta FROM examenes_clave WHERE salon_id = $1 AND curso = $2 ORDER BY pregunta',
      [salon_id, curso]
    );
    const filas = result.rows;
    const estado = await obtenerEstadoClave(salon_id, curso);
    res.json({
      config: estado.config,
      preguntas: filas,
      completa: estado.completa,
      aprobada: estado.aprobada,
      aprobada_por: estado.aprobada_por,
      aprobada_en: estado.aprobada_en
    });
  } catch (err) {
    res.status(500).json({ error: 'Error al obtener la clave de respuestas' });
  }
});

// PUT /api/examenes/clave/lote  { salon_id, curso, respuestas: [{pregunta, respuesta_correcta}, ...] }
// Guarda/actualiza varias preguntas de una sola vez (pensado para el botón "Guardar clave")
router.put('/clave/lote', verificarToken, permitirRoles(...ROLES_CLAVE), async (req, res) => {
  const { salon_id, curso, respuestas } = req.body;
  if (!salon_id || !curso || !Array.isArray(respuestas) || respuestas.length === 0) {
    return res.status(400).json({ error: 'salon_id, curso y respuestas[] son requeridos' });
  }
  let cfg;
  try { cfg = await configSalon(salon_id, curso); } catch (e) { return res.status(500).json({ error: 'Error al leer la configuración del examen' }); }
  for (const r of respuestas) {
    const pregunta = Number(r.pregunta);
    if (!Number.isInteger(pregunta) || pregunta < 1 || pregunta > cfg.max) {
      return res.status(400).json({ error: `Pregunta inválida: ${r.pregunta}` });
    }
    if (r.respuesta_correcta && !cfg.letras.includes(r.respuesta_correcta)) {
      return res.status(400).json({ error: `Respuesta inválida en la pregunta ${pregunta}: ${r.respuesta_correcta}` });
    }
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (const r of respuestas) {
      const pregunta = Number(r.pregunta);
      const nivel = nivelPreguntaCurso(pregunta, curso, cfg.max);
      const letra = r.respuesta_correcta || null;
      await client.query(
        `INSERT INTO examenes_clave (salon_id, curso, pregunta, nivel, respuesta_correcta, actualizado_por)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (salon_id, curso, pregunta)
         DO UPDATE SET respuesta_correcta = $5, nivel = $4, actualizado_por = $6, actualizado_en = now()`,
        [salon_id, curso, pregunta, nivel, letra, req.usuario.id]
      );
    }
    // Cualquier edición de la clave quita la aprobación previa (si la había):
    // el Gerente General debe revisar y aprobar de nuevo antes de que la
    // auxiliar pueda seguir registrando respuestas con esta clave.
    await client.query(
      `INSERT INTO examenes_clave_estado (salon_id, curso, aprobada, aprobada_por, aprobada_en)
       VALUES ($1, $2, false, NULL, NULL)
       ON CONFLICT (salon_id, curso) DO UPDATE SET aprobada = false, aprobada_por = NULL, aprobada_en = NULL`,
      [salon_id, curso]
    );
    await client.query('COMMIT');

    const result = await client.query(
      'SELECT pregunta, nivel, respuesta_correcta FROM examenes_clave WHERE salon_id = $1 AND curso = $2 ORDER BY pregunta',
      [salon_id, curso]
    );
    const filas = result.rows;
    const estadoFinal = await obtenerEstadoClave(salon_id, curso);
    const completa = estadoFinal.completa;

    registrarAuditoria({
      tabla: 'examenes_clave',
      registro_id: `${salon_id}-${curso}`,
      accion: 'editar',
      usuario: req.usuario,
      descripcion: `Clave de respuestas actualizada — salón ${salon_id}, curso ${curso} (${filas.length} preguntas)`,
      datos: { salon_id, curso, total: filas.length }
    });

    res.json({ preguntas: filas, completa, aprobada: false, aprobada_por: null, aprobada_en: null });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Error al guardar la clave de respuestas' });
  } finally {
    client.release();
  }
});

// PUT /api/examenes/preguntas-validas  { salon_id, curso, preguntas }  (preguntas = null → contar todas)
// Solo el Gerente General. Sirve cuando de un salón solo se digitaron las primeras N preguntas.
router.put('/preguntas-validas', verificarToken, permitirRoles('director'), async (req, res) => {
  try {
    const { salon_id, curso } = req.body || {};
    if (!salon_id || !curso) return res.status(400).json({ error: 'salon_id y curso son requeridos' });
    const cfg = await configSalon(salon_id, curso);
    if (cfg.modo !== 'puntaje') return res.status(400).json({ error: 'Esta opción es solo para los exámenes por puntaje (IV Bimestre)' });
    let n = req.body.preguntas;
    if (n === null || n === '' || n === undefined) n = null;
    else { n = Number(n); if (!Number.isInteger(n) || n < 1 || n > cfg.total_clave) return res.status(400).json({ error: 'Escribe un número entre 1 y ' + cfg.total_clave }); if (n === cfg.total_clave) n = null; }
    await db.query(`INSERT INTO examenes_clave_estado (salon_id, curso, preguntas_validas) VALUES ($1, $2, $3)
      ON CONFLICT (salon_id, curso) DO UPDATE SET preguntas_validas = $3`, [salon_id, curso, n]);
    registrarAuditoria({ tabla: 'examenes_clave_estado', registro_id: `${salon_id}-${curso}`, accion: 'preguntas_validas', usuario: req.usuario,
      descripcion: `Examen ${curso}, salón ${salon_id}: ${n ? 'se cuentan solo las primeras ' + n + ' preguntas' : 'se cuentan todas las preguntas'}`, datos: { salon_id, curso, preguntas: n } });
    const c2 = await configSalon(salon_id, curso);
    res.json({ ok: true, total: c2.total, total_clave: c2.total_clave, preguntas_validas: c2.preguntas_validas });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo guardar' });
  }
});

// PUT /api/examenes/clave/aprobar  { salon_id, curso, aprobar }
// Solo el Gerente General (ROLES_APROBAR_CLAVE) puede aprobar — o revocar la
// aprobación de — una clave ya completa. Mientras no esté aprobada, la auxiliar
// no puede registrar respuestas de alumnos con esta clave (ver POST /respuesta
// y /respuesta/lote más abajo).
router.put('/clave/aprobar', verificarToken, permitirRoles(...ROLES_APROBAR_CLAVE), async (req, res) => {
  try {
    const { salon_id, curso } = req.body;
    const aprobar = req.body.aprobar !== false; // default true
    if (!salon_id || !curso) {
      return res.status(400).json({ error: 'salon_id y curso son requeridos' });
    }

    if (aprobar) {
      const estadoPrevio = await obtenerEstadoClave(salon_id, curso);
      if (!estadoPrevio.completa) {
        return res.status(400).json({ error: 'La clave todavía no está completa (preguntas seguidas desde la 1, todas con su letra) — no se puede aprobar' });
      }
      await db.query(
        `INSERT INTO examenes_clave_estado (salon_id, curso, aprobada, aprobada_por, aprobada_en)
         VALUES ($1, $2, true, $3, now())
         ON CONFLICT (salon_id, curso) DO UPDATE SET aprobada = true, aprobada_por = $3, aprobada_en = now()`,
        [salon_id, curso, req.usuario.id]
      );
    } else {
      await db.query(
        `INSERT INTO examenes_clave_estado (salon_id, curso, aprobada, aprobada_por, aprobada_en)
         VALUES ($1, $2, false, NULL, NULL)
         ON CONFLICT (salon_id, curso) DO UPDATE SET aprobada = false, aprobada_por = NULL, aprobada_en = NULL`,
        [salon_id, curso]
      );
    }

    registrarAuditoria({
      tabla: 'examenes_clave_estado',
      registro_id: `${salon_id}-${curso}`,
      accion: aprobar ? 'aprobar_clave' : 'revocar_aprobacion_clave',
      usuario: req.usuario,
      descripcion: `${aprobar ? 'Clave de exámenes aprobada' : 'Aprobación de clave revocada'} — salón ${salon_id}, curso ${curso}`,
      datos: { salon_id, curso }
    });

    const estado = await obtenerEstadoClave(salon_id, curso);
    res.json(estado);
  } catch (err) {
    res.status(500).json({ error: 'Error al actualizar la aprobación de la clave' });
  }
});

// ══════════════════════════════
//  CUADRÍCULA DEL SALÓN (alumnos + respuestas + calificación automática)
// ══════════════════════════════
// GET /api/examenes/grid?salon_id=5&curso=Aritmética
router.get('/grid', verificarToken, permitirRoles(...ROLES_LECTURA), async (req, res) => {
  try {
    const { salon_id, curso } = req.query;
    if (!salon_id || !curso) return res.status(400).json({ error: 'salon_id y curso son requeridos' });
    if (await bloquearTutor(req, res, salon_id, curso)) return;

    const claveRes = await db.query(
      'SELECT pregunta, respuesta_correcta FROM examenes_clave WHERE salon_id = $1 AND curso = $2',
      [salon_id, curso]
    );
    const clave = {}; // { pregunta: 'A' }
    claveRes.rows.forEach(f => { if (f.respuesta_correcta) clave[f.pregunta] = f.respuesta_correcta; });
    const estadoClave = await obtenerEstadoClave(salon_id, curso);
    const cfg = estadoClave.config;
    const claveCompleta = estadoClave.completa;

    const alumnosRes = await db.query(
      'SELECT id, numero, apellidos_nombres FROM alumnos WHERE salon_id = $1 AND activo = true ORDER BY numero',
      [salon_id]
    );
    const alumnos = alumnosRes.rows;
    const alumnoIds = alumnos.map(a => a.id);

    let respuestas = [];
    if (alumnoIds.length) {
      const respRes = await db.query(
        'SELECT alumno_id, pregunta, respuesta_marcada, actualizado_por FROM examenes_respuestas WHERE alumno_id = ANY($1::int[]) AND curso = $2',
        [alumnoIds, curso]
      );
      respuestas = respRes.rows;
    }
    // Quién digitó este examen en el salón: usuarios distintos que guardaron respuestas
    // (y a cuántos alumnos les digitaron). Sirve para mostrarlo en el resumen y el PDF.
    const porUsuario = {}; // { usuario_id: Set(alumno_id) }
    respuestas.forEach(r => {
      if (r.actualizado_por == null || r.respuesta_marcada == null) return;
      if (!porUsuario[r.actualizado_por]) porUsuario[r.actualizado_por] = new Set();
      porUsuario[r.actualizado_por].add(r.alumno_id);
    });
    let digitadores = [];
    const idsUsuarios = Object.keys(porUsuario).map(Number);
    if (idsUsuarios.length) {
      const uRes = await db.query('SELECT id, nombre FROM usuarios WHERE id = ANY($1::int[])', [idsUsuarios]);
      const nombres = {};
      uRes.rows.forEach(u => { nombres[u.id] = u.nombre; });
      digitadores = idsUsuarios
        .map(id => ({ id, nombre: nombres[id] || 'Usuario ' + id, alumnos: porUsuario[id].size }))
        .sort((a, b) => b.alumnos - a.alumnos);
    }
    const respMap = {}; // { alumno_id: { pregunta: 'B' } }
    respuestas.forEach(r => {
      if (!respMap[r.alumno_id]) respMap[r.alumno_id] = {};
      respMap[r.alumno_id][r.pregunta] = r.respuesta_marcada;
    });

    const data = alumnos.map(a => {
      const marcadas = respMap[a.id] || {};
      const niveles = { BASICO: nivelVacio(), INTERMEDIO: nivelVacio(), AVANZADO: nivelVacio() };
      NIVELES.forEach(n => { niveles[n].total = TOTAL_NIVEL[n]; });

      // Totales generales (sirven para los exámenes por puntaje y como resumen en el diagnóstico)
      let correctasTotal = 0, respondidasTotal = 0;

      for (let p = 1; p <= cfg.total; p++) {
        const marcada = marcadas[p];
        if (marcada) {
          respondidasTotal++;
          if (clave[p] && marcada === clave[p]) correctasTotal++;
        }
        if (cfg.modo === 'niveles') {
          const nivel = nivelDePregunta(p);
          if (marcada) {
            niveles[nivel].respondidas++;
            if (clave[p] && marcada === clave[p]) niveles[nivel].correctas++;
          }
        }
      }
      if (cfg.modo === 'niveles') {
        NIVELES.forEach(n => {
          if (niveles[n].respondidas > 0 && claveCompleta) {
            niveles[n].aprobado = (niveles[n].correctas / niveles[n].total) >= UMBRAL_NIVEL[n];
          }
        });
      }

      const resumen = {
        correctas: correctasTotal,
        respondidas: respondidasTotal,
        total: cfg.total,
        porcentaje: (claveCompleta && respondidasTotal > 0)
          ? Math.round((correctasTotal / cfg.total) * 1000) / 10
          : null
      };

      return {
        alumno_id: a.id,
        numero: a.numero,
        apellidos_nombres: a.apellidos_nombres,
        respuestas: marcadas,
        niveles,
        resumen
      };
    });

    res.json({ clave_completa: claveCompleta, clave_aprobada: estadoClave.aprobada, config: cfg, alumnos: data, digitadores });
  } catch (err) {
    res.status(500).json({ error: 'Error al obtener la cuadrícula del examen' });
  }
});

// ══════════════════════════════
//  GUARDAR UNA RESPUESTA DE ALUMNO (una celda A-E)
// ══════════════════════════════
// POST /api/examenes/respuesta  { alumno_id, curso, pregunta, respuesta }
router.post('/respuesta', verificarToken, permitirRoles(...ROLES_RESPUESTAS), async (req, res) => {
  try {
    const { alumno_id, curso, pregunta, respuesta } = req.body;
    const p = Number(pregunta);
    if (!alumno_id || !curso || !Number.isInteger(p) || p < 1) {
      return res.status(400).json({ error: 'alumno_id, curso y pregunta son requeridos' });
    }

    const alumnoRes = await db.query('SELECT salon_id FROM alumnos WHERE id = $1', [alumno_id]);
    if (!alumnoRes.rows.length) {
      return res.status(404).json({ error: 'Alumno no encontrado' });
    }
    if (await bloquearTutor(req, res, alumnoRes.rows[0].salon_id, curso)) return;
    const estado = await obtenerEstadoClave(alumnoRes.rows[0].salon_id, curso);
    const cfg = estado.config;
    if (p > cfg.total && estado.completa) {
      return res.status(400).json({ error: `Este examen tiene ${cfg.total} preguntas` });
    }
    if (respuesta && !cfg.letras.includes(respuesta)) {
      return res.status(400).json({ error: `La respuesta debe ser ${cfg.letras.join(', ')}` });
    }
    if (!estado.aprobada) {
      return res.status(403).json({ error: 'La clave de este curso todavía no fue aprobada por el Gerente General. No se pueden registrar respuestas todavía.' });
    }

    const result = await db.query(
      `INSERT INTO examenes_respuestas (alumno_id, curso, pregunta, respuesta_marcada, actualizado_por)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (alumno_id, curso, pregunta)
       DO UPDATE SET respuesta_marcada = $4, actualizado_por = $5, actualizado_en = now()
       RETURNING *`,
      [alumno_id, curso, p, respuesta || null, req.usuario.id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Error al guardar la respuesta' });
  }
});

// ══════════════════════════════
//  CARGA MASIVA DE RESPUESTAS (para cuando Gustavo envía fotos de exámenes
//  ya resueltos y se transcriben varias respuestas de golpe)
// ══════════════════════════════
// POST /api/examenes/respuesta/lote  { alumno_id, curso, respuestas: [{pregunta, respuesta}, ...] }
router.post('/respuesta/lote', verificarToken, permitirRoles(...ROLES_RESPUESTAS), async (req, res) => {
  const { alumno_id, curso, respuestas } = req.body;
  if (!alumno_id || !curso || !Array.isArray(respuestas) || respuestas.length === 0) {
    return res.status(400).json({ error: 'alumno_id, curso y respuestas[] son requeridos' });
  }
  try {
    const alumnoRes = await db.query('SELECT salon_id FROM alumnos WHERE id = $1', [alumno_id]);
    if (!alumnoRes.rows.length) {
      return res.status(404).json({ error: 'Alumno no encontrado' });
    }
    if (await bloquearTutor(req, res, alumnoRes.rows[0].salon_id, curso)) return;
    const estado = await obtenerEstadoClave(alumnoRes.rows[0].salon_id, curso);
    if (!estado.aprobada) {
      return res.status(403).json({ error: 'La clave de este curso todavía no fue aprobada por el Gerente General. No se pueden registrar respuestas todavía.' });
    }
    const cfgLote = estado.config;
    for (const r of respuestas) {
      const pregunta = Number(r.pregunta);
      if (!Number.isInteger(pregunta) || pregunta < 1 || pregunta > cfgLote.total) {
        return res.status(400).json({ error: `Pregunta inválida: ${r.pregunta}` });
      }
      if (r.respuesta && !cfgLote.letras.includes(r.respuesta)) {
        return res.status(400).json({ error: `Respuesta inválida en la pregunta ${pregunta}: ${r.respuesta}` });
      }
    }
  } catch (err) {
    return res.status(500).json({ error: 'Error al verificar el estado de la clave' });
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (const r of respuestas) {
      const pregunta = Number(r.pregunta);
      await client.query(
        `INSERT INTO examenes_respuestas (alumno_id, curso, pregunta, respuesta_marcada, actualizado_por)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (alumno_id, curso, pregunta)
         DO UPDATE SET respuesta_marcada = $4, actualizado_por = $5, actualizado_en = now()`,
        [alumno_id, curso, pregunta, r.respuesta || null, req.usuario.id]
      );
    }
    await client.query('COMMIT');
    res.json({ ok: true, total: respuestas.length });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Error al guardar las respuestas' });
  } finally {
    client.release();
  }
});

// ══════════════════════════════
//  ANALIZAR FOTO DEL EXAMEN CON IA (Gemini) — sugiere respuestas,
//  la auxiliar las revisa/corrige y recién ahí las aprueba y guarda
//  (el guardado real sigue pasando por POST /respuesta/lote de arriba)
// ══════════════════════════════
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.6-flash';

const PROMPT_ANALISIS_FOTO = `Estás viendo la foto de un examen de opción múltiple ya resuelto por un estudiante de secundaria en Perú. El examen tiene exactamente 25 preguntas numeradas del 1 al 25, organizadas en tres bloques impresos en la hoja: preguntas 1-10 (nivel Básico), 11-20 (nivel Intermedio) y 21-25 (nivel Avanzado). Cada pregunta tiene varias opciones marcadas con letras (A, B, C, D, E — no todas las preguntas tienen 5 opciones).

El estudiante marca la opción que eligió de distintas formas: puede encerrarla en un círculo, subrayarla, marcarla con una X, o tacharla. Tu trabajo es identificar, para cada una de las 25 preguntas, qué letra marcó el estudiante como su respuesta final.

Reglas importantes:
- Si una pregunta quedó sin marcar (en blanco), usa respuesta "" (vacío) y confianza "alta".
- Si el estudiante tachó una opción para descartarla y encerró/marcó claramente otra como su respuesta final, esa marcada es la respuesta — ignora las tachadas.
- Si hay una marca ambigua (dos opciones marcadas, no se distingue bien cuál quedó seleccionada, el estudiante escribió una opción a mano que no corresponde a ninguna letra impresa, o la marca no se lee con claridad), da tu mejor estimación en "respuesta" pero marca "confianza": "dudosa" para que una persona lo revise contra el papel físico. No dejes de dar una estimación — usa tu mejor intento y confianza "dudosa" en vez de omitir la pregunta.
- Usa "confianza": "alta" solo cuando la marca es clara e inequívoca.

Devuelve exactamente 25 entradas, una por cada pregunta del 1 al 25, en orden.`;

const ESQUEMA_ANALISIS_FOTO = {
  type: 'object',
  properties: {
    respuestas: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          pregunta: { type: 'integer' },
          respuesta: { type: 'string', enum: ['A', 'B', 'C', 'D', 'E', ''] },
          confianza: { type: 'string', enum: ['alta', 'dudosa'] }
        },
        required: ['pregunta', 'respuesta', 'confianza']
      }
    }
  },
  required: ['respuestas']
};

// Prompt según el examen: el diagnóstico (25 preguntas en 3 bloques) o los exámenes por
// puntaje como el IV Bimestre (otra cantidad de preguntas y alternativas).
function promptAnalisisFoto(curso, cfgSalon) {
  const cfg = cfgSalon || configExamen(curso);
  if (cfg.modo === 'niveles') return PROMPT_ANALISIS_FOTO;
  return `Estás viendo la foto de un examen de opción múltiple ya resuelto por un estudiante de un colegio en Perú. El examen tiene exactamente ${cfg.total} preguntas numeradas del 1 al ${cfg.total}. Cada pregunta tiene alternativas con las letras ${cfg.letras.join(', ')} (puede que las alternativas sean dibujos o frases con su letra al lado).

El estudiante marca la opción que eligió de distintas formas: puede encerrarla en un círculo, subrayarla, marcarla con una X, pintarla o tacharla. Identifica, para cada pregunta, qué letra marcó el estudiante como su respuesta final.

Reglas importantes:
- Si una pregunta quedó sin marcar (en blanco), usa respuesta "" (vacío) y confianza "alta".
- Si el estudiante tachó una opción y marcó claramente otra como su respuesta final, esa marcada es la respuesta — ignora las tachadas.
- Si la marca es ambigua (dos opciones marcadas o no se lee con claridad), da tu mejor estimación en "respuesta" y marca "confianza": "dudosa" para que una persona lo revise contra el papel físico.
- Usa "confianza": "alta" solo cuando la marca es clara e inequívoca.

Devuelve exactamente ${cfg.total} entradas, una por cada pregunta del 1 al ${cfg.total}, en orden.`;
}

// Busca el texto generado dentro de la respuesta de la Interactions API,
// que puede venir en distintas formas según el tipo de contenido.
function extraerTextoGemini(data) {
  if (!data) return null;
  if (typeof data.output_text === 'string') return data.output_text;
  const steps = Array.isArray(data.steps) ? data.steps : [];
  for (const step of steps) {
    const contenidos = Array.isArray(step.content) ? step.content : [];
    for (const c of contenidos) {
      if (typeof c.text === 'string' && c.text.trim()) return c.text;
      if (c.json) return JSON.stringify(c.json);
    }
  }
  return null;
}

// POST /api/examenes/analizar-foto  { imagen_base64, mime_type, curso }
// Devuelve { respuestas: [{pregunta, respuesta, confianza}, ...] } — NO guarda nada,
// solo sugiere. El guardado real lo hace la auxiliar al aprobar (POST /respuesta/lote).
router.post('/analizar-foto', verificarToken, permitirRoles(...ROLES_RESPUESTAS), async (req, res) => {
  try {
    const { imagen_base64, mime_type, curso, salon_id } = req.body;
    if (!imagen_base64) {
      return res.status(400).json({ error: 'imagen_base64 es requerida' });
    }
    if (req.usuario.rol === 'tutor' && !salon_id) {
      return res.status(400).json({ error: 'salon_id es requerido' });
    }
    if (await bloquearTutor(req, res, salon_id, curso)) return;
    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ error: 'Falta configurar GEMINI_API_KEY en el servidor' });
    }

    let cfgFoto = null;
    if (salon_id && configExamen(curso).modo === 'puntaje') {
      const c = await configSalon(salon_id, curso);
      if (c.total >= 1) cfgFoto = c;
    }

    const body = {
      model: GEMINI_MODEL,
      input: [
        { type: 'text', text: promptAnalisisFoto(curso, cfgFoto) },
        { type: 'image', data: imagen_base64, mime_type: mime_type || 'image/jpeg' }
      ],
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: ESQUEMA_ANALISIS_FOTO
      }
    };

    const respuestaGemini = await fetch(GEMINI_URL, {
      method: 'POST',
      headers: {
        'x-goog-api-key': process.env.GEMINI_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });

    const data = await respuestaGemini.json().catch(() => null);

    if (!respuestaGemini.ok) {
      console.error('Error de Gemini analizando foto:', respuestaGemini.status, JSON.stringify(data));
      return res.status(502).json({ error: 'La IA no pudo procesar la foto. Intenta de nuevo en un momento.' });
    }

    const texto = extraerTextoGemini(data);
    if (!texto) {
      console.error('Respuesta inesperada de Gemini:', JSON.stringify(data));
      return res.status(502).json({ error: 'La IA respondió en un formato inesperado' });
    }

    let resultado;
    try {
      resultado = JSON.parse(texto);
    } catch (e) {
      console.error('No se pudo parsear el JSON de Gemini:', texto);
      return res.status(502).json({ error: 'La IA no devolvió un resultado válido, intenta con otra foto' });
    }

    if (!Array.isArray(resultado.respuestas)) {
      return res.status(502).json({ error: 'La IA no devolvió las respuestas en el formato esperado' });
    }

    registrarAuditoria({
      tabla: 'examenes_respuestas',
      registro_id: 'analisis-foto',
      accion: 'analizar_foto_ia',
      usuario: req.usuario,
      descripcion: `Análisis de foto de examen con IA — curso ${curso || '(sin especificar)'}`,
      datos: { curso: curso || null, total_respuestas: resultado.respuestas.length }
    });

    res.json({ respuestas: resultado.respuestas });
  } catch (err) {
    console.error('Error analizando foto de examen:', err);
    res.status(500).json({ error: 'Error al analizar la foto del examen' });
  }
});

module.exports = router;

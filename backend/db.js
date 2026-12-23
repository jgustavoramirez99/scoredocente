require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

pool.on('connect', () => {
  console.log('✅ Conectado a la base de datos');
});

pool.on('error', (err) => {
  console.error('❌ Error en la base de datos:', err.message);
});

// Migración automática e idempotente: agrega la columna "reforzamiento" a
// asistencias si todavía no existe. Antes, "No asistió a Reforzamiento" y
// "No asistió a Círculo" eran valores del mismo campo "estado" que Presente/
// Falta/Tardanza, así que marcar uno borraba al otro (la auxiliar solo podía
// dejar registrado UN estado por alumno por día). Con esta columna aparte,
// la asistencia normal de la mañana y el Reforzamiento/Círculo de la tarde
// se guardan de forma independiente y ya no se pisan entre sí.
pool.query('ALTER TABLE asistencias ADD COLUMN IF NOT EXISTS reforzamiento VARCHAR(5)')
  .then(() => console.log('✅ Columna "reforzamiento" verificada en asistencias'))
  .catch(err => console.error('⚠️  No se pudo verificar/crear la columna "reforzamiento":', err.message));


// Migración idempotente: crea la tabla "fichas_docentes" si no existe.
// Guarda la ficha de datos personales que cada docente llena una sola vez
// (antes se llenaba en una página aparte -Netlify- y quedaba en un Excel;
// ahora queda centralizada aquí, visible solo para el Gerente General).
pool.query(`CREATE TABLE IF NOT EXISTS fichas_docentes (
  id SERIAL PRIMARY KEY,
  nombres VARCHAR(150) NOT NULL,
  apellidos VARCHAR(150) NOT NULL,
  dni VARCHAR(15) UNIQUE NOT NULL,
  fecha_nacimiento DATE,
  genero VARCHAR(20),
  estado_civil VARCHAR(30),
  celular VARCHAR(20),
  correo VARCHAR(150),
  direccion VARCHAR(255),
  nivel_educativo VARCHAR(50),
  ingles VARCHAR(50),
  educacion_secundaria VARCHAR(255),
  educacion_tecnica VARCHAR(255),
  educacion_universitaria VARCHAR(255),
  educacion_postgrado VARCHAR(255),
  conyuge_nombre VARCHAR(150),
  conyuge_dni VARCHAR(15),
  hijos JSONB DEFAULT '[]',
  sistema_pension VARCHAR(20),
  entidad_pension VARCHAR(50),
  cuspp VARCHAR(30),
  cuenta_bcp VARCHAR(30),
  foto_base64 TEXT,
  procesado BOOLEAN DEFAULT false,
  creado_en TIMESTAMP DEFAULT NOW(),
  actualizado_en TIMESTAMP DEFAULT NOW()
)`)
  .then(() => console.log('✅ Tabla "fichas_docentes" verificada'))
  .catch(err => console.error('⚠️  No se pudo verificar/crear la tabla "fichas_docentes":', err.message));

// Migración idempotente: tablas de la mensajería interna (todas las cuentas
// pueden escribirse entre sí, o mandar un mensaje general a todas a la vez).
// destinatario_id NULL = mensaje general (a todas las cuentas).
pool.query(`CREATE TABLE IF NOT EXISTS mensajes (
  id SERIAL PRIMARY KEY,
  remitente_id INTEGER NOT NULL REFERENCES usuarios(id),
  destinatario_id INTEGER REFERENCES usuarios(id),
  texto TEXT NOT NULL,
  creado_en TIMESTAMP DEFAULT NOW()
)`)
  .then(() => console.log('✅ Tabla "mensajes" verificada'))
  .catch(err => console.error('⚠️  No se pudo verificar/crear la tabla "mensajes":', err.message));

// Registra qué usuario ya leyó qué mensaje — sirve tanto para mensajes
// directos como generales (un mensaje general se marca leído por cada
// cuenta que lo abre, de forma independiente).
pool.query(`CREATE TABLE IF NOT EXISTS mensajes_leidos (
  mensaje_id INTEGER NOT NULL REFERENCES mensajes(id) ON DELETE CASCADE,
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id),
  leido_en TIMESTAMP DEFAULT NOW(),
  PRIMARY KEY (mensaje_id, usuario_id)
)`)
  .then(() => console.log('✅ Tabla "mensajes_leidos" verificada'))
  .catch(err => console.error('⚠️  No se pudo verificar/crear la tabla "mensajes_leidos":', err.message));


// Migración idempotente: crea la tabla "psico_alumnos_seguimiento" (lista de
// alumnos derivados a psicología) y la siembra UNA sola vez con la lista que
// Gustavo subió. Es una lista viva, no un historial por fecha: se edita, se
// agregan o quitan alumnos, y la columna "fecha" es solo para filtrar qué
// alumnos se revisaron en un día puntual (no crea una copia nueva por fecha).
pool.query(`CREATE TABLE IF NOT EXISTS psico_alumnos_seguimiento (
  id SERIAL PRIMARY KEY,
  nombre VARCHAR(200) NOT NULL,
  grado VARCHAR(30),
  competencias VARCHAR(255),
  observacion TEXT,
  responsable VARCHAR(150),
  fecha DATE,
  orden INTEGER DEFAULT 0,
  creado_en TIMESTAMP DEFAULT NOW(),
  actualizado_en TIMESTAMP DEFAULT NOW()
)`)
  .then(async () => {
    console.log('✅ Tabla "psico_alumnos_seguimiento" verificada');
    try {
      const { rows } = await pool.query('SELECT COUNT(*)::int AS total FROM psico_alumnos_seguimiento');
      if (rows[0].total === 0) {
        const SEED_ALUMNOS_PSICO = [
          { nombre: 'FERNANDEZ HURTADO DALIA', grado: 'P 4A', competencias: 'MATEMATICA' },
          { nombre: 'JORGE FLORES IBET CRISEL', grado: 'P 4B', competencias: 'MATEMATICA' },
          { nombre: 'CCANTO PINEDO EMIR EYDAN', grado: 'P 5 A', competencias: '4 CURSOS' },
          { nombre: 'MOLINA TRUJILLO JASMIN ALONDRA', grado: 'p 5 a', competencias: 'varios' },
          { nombre: 'HOYOS HUAMAN PIERO YAIR', grado: 'P 5 A', competencias: '4 CURSOS' },
          { nombre: 'VIERA ZEGARRA CEDRIC ARGEN', grado: 'p 5 a', competencias: '2 cursos' },
          { nombre: 'ALBORNOZ BAILETTY ALEXANDER RANDU', grado: 'p 5 B', competencias: 'varios' },
          { nombre: 'ANGELES RAMIRES ALIS SHAMILA', grado: 'p 6', competencias: '2 cursos' },
          { nombre: 'ANTEZANA HUARANCCA KEREN XIMENA', grado: 'p 6', competencias: '2 cursos' },
          { nombre: 'ANTEZANA HUARANCCA JOSUE', grado: 's 1', competencias: 'varios' },
          { nombre: 'CHIROQUE FLORES MATHIAS SAUL', grado: 's 1', competencias: 'varios' },
          { nombre: 'HERNANDEZ BALCAZAR THIAGO GIANPIER', grado: 's 1', competencias: 'varios' },
          { nombre: 'HUAMAN ESTELA STIVEN ENAU', grado: 's 1', competencias: 'varios' },
          { nombre: 'MACHUCA JAUREGUI ELBER EDUARDO', grado: 's 1', competencias: 'varios' },
          { nombre: 'MEJIA QUIROZ JOSE ALFREDO', grado: 's 1', competencias: 'varios' },
          { nombre: 'PELAEZ SUSANIBAR CIELO ARACELY', grado: 's1', competencias: 'matematicas' },
          { nombre: 'RUIZ MONDRAGON CRISTHIAN OMAR', grado: 's 1', competencias: 'varios' },
          { nombre: 'SILVA GUEVARA MILS JOARI', grado: 's 1', competencias: 'varios' },
          { nombre: 'VASQUEZ ESPINOZA MARIA FERNANDA', grado: 's1', competencias: 'varios' },
          { nombre: 'VASQUEZ SANCHEZ GUIANFRANCO', grado: 's1', competencias: 'varios' },
          { nombre: 'VEGA CAYETANO JOSE MARIO', grado: 's1', competencias: 'varios' },
          { nombre: 'ZAMORA DIAZ MICHAEL JORS', grado: 's 1', competencias: 'varios' },
          { nombre: 'ABARCA SOLANO FERNANDA STEFANIA', grado: 's2', competencias: 'varios' },
          { nombre: 'ROJAS ROJAS KATERINE VIVIANA', grado: 's 2', competencias: 'varios' },
          { nombre: 'SALAZAR GOYA MATIAS ISRAEL', grado: 's 2', competencias: 'varios' },
          { nombre: 'ARMAS LEZAMETA BIANCA FLOR', grado: 's3', competencias: 'varios' },
          { nombre: 'CONTRERAS TARAZONA JADE VIANCA', grado: 's3', competencias: 'varios' },
          { nombre: 'DIAZ LLERENA JOSEPH DAMIAN', grado: 's3', competencias: 'varios' },
          { nombre: 'GUILLENA OEREZ JENNIFER MILAGROS', grado: 's3', competencias: 'varios' },
          { nombre: 'JARA ADRIANZEN ANGEL RAUL', grado: 's3', competencias: 'varios' },
          { nombre: 'NIETO PANDAL KERLY VALENTINA', grado: 's3', competencias: 'varios' },
          { nombre: 'PILCO ZEVALLOS PATRICK ARTURO GUILLERMO', grado: 's3', competencias: 'varios' },
          { nombre: 'QUISPE MAYO NATALY MIA', grado: 's3', competencias: 'varios' },
          { nombre: 'ROMAN SILVA BRANDON PIERO', grado: 's3', competencias: 'varios' },
          { nombre: 'SIFUENTES ESPINOZA RAFAELA DAYANA', grado: 's3', competencias: 'varios' },
          { nombre: 'SILVA SANCHEZ LUCAS ERLIN', grado: 's3', competencias: 'varios' },
          { nombre: 'VEGA CAYETANO DULCE CELENE', grado: 's3', competencias: 'varios' },
          { nombre: 'ANCHIRAICO AVENDAÑO FRANKLIN YERI', grado: 's4', competencias: 'varios' },
          { nombre: 'CAYO NAVIO HECTOR MATIAS', grado: 's4', competencias: 'varios' },
          { nombre: 'CHAVEZ LIVAQUE JESUS RICHARD', grado: 's4', competencias: 'varios' },
          { nombre: 'CONDORI YAURI BRENDA LIZET', grado: 's4', competencias: 'varios' },
          { nombre: 'CUMPA CRUZADO LUIS FABIANO', grado: 's4', competencias: 'varios' },
          { nombre: 'DE LA CRUZ ZEGARRA MASHIEL PERSEVERANDA', grado: 's4', competencias: 'varios' },
          { nombre: 'FALCON PINTADO ARIEL EZEQUIEL', grado: 's4', competencias: 'varios' },
          { nombre: 'FARFAN PANTOJA ZAID HOSUMI', grado: 's4', competencias: 'varios' },
          { nombre: 'HIDALGO RAMOS DALTON JOEL', grado: 's4', competencias: 'varios' },
          { nombre: 'PAREJA LAZO JULIAN FABRIZIO', grado: 's4', competencias: 'varios' },
          { nombre: 'QUEZADA DIEGO MAYCOL ZEILER', grado: 's4', competencias: 'varios' },
          { nombre: 'RAMIREZ CASIMIRO EMILY MILAGROS', grado: 's4', competencias: 'varios' },
          { nombre: 'ROSALES SANCHEZ DAYVE ADRIAN', grado: 's4', competencias: 'varios' },
          { nombre: 'VASQUEZ ESPINOZA CARLOS DANIEL', grado: 's4', competencias: 'varios' },
          { nombre: 'VEGA JARA JULIANCITO RAUL', grado: 's4', competencias: 'varios' },
          { nombre: 'ZEGARRA MORALES YOSHIRA MAYTE', grado: 's4', competencias: '3 cursos' },
          { nombre: 'ABRIGO CUENCA PIERO RONALDO', grado: 's5', competencias: 'varios' },
          { nombre: 'ALEGRE BUSTAMANTE ERICK ANTONY', grado: 's5', competencias: 'varios' },
          { nombre: 'GONZALES DIAZ YEFERSON YAMPIER', grado: 's5', competencias: 'varios' },
          { nombre: 'PEREZ VEGA ANGEL ALBERTO', grado: 's5', competencias: 'varios' },
          { nombre: 'TOLENTINO PILLACA ELIAS AARON', grado: 's5', competencias: '3 cursos' },
          { nombre: 'TREJO SOTO ADRIANO DAVID', grado: 's5', competencias: '3 crursos' },
          { nombre: 'VEGA CAYETANO HANS WAYRA', grado: 's5', competencias: 'varios' },
          { nombre: 'VELASQUEZ LOPES LEXS FRANCO', grado: 's5', competencias: 'varios' }
        ];
        const values = [];
        const params = [];
        SEED_ALUMNOS_PSICO.forEach((a, i) => {
          const base = i * 4;
          values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`);
          params.push(a.nombre, a.grado, a.competencias, i);
        });
        await pool.query(
          `INSERT INTO psico_alumnos_seguimiento (nombre, grado, competencias, orden) VALUES ${values.join(', ')}`,
          params
        );
        console.log(`✅ Sembrados ${SEED_ALUMNOS_PSICO.length} alumnos iniciales en "psico_alumnos_seguimiento"`);
      }
    } catch (e) {
      console.error('⚠️  No se pudo sembrar "psico_alumnos_seguimiento":', e.message);
    }
  })
  .catch(err => console.error('⚠️  No se pudo verificar/crear la tabla "psico_alumnos_seguimiento":', err.message));
// ══════════════════════════════════════════════════════════════════════
// Exámenes diagnósticos (clave de respuestas + respuestas de alumnos)
// ══════════════════════════════════════════════════════════════════════
// Un examen = 25 preguntas fijas por curso, agrupadas en 3 niveles:
//  BÁSICO (1-10, aprueba con ≥80%), INTERMEDIO (11-20, ≥50%),
//  AVANZADO (21-25, literal 1/5 = 20%). Se escala por salón (no por fecha):
//  cada salón tiene su propia clave por curso, y cada alumno sus propias
//  respuestas marcadas. El sistema compara automáticamente contra la clave
//  (la auxiliar nunca ve la clave, solo digita lo que marcó el alumno).
pool.query(`CREATE TABLE IF NOT EXISTS examenes_clave (
  id SERIAL PRIMARY KEY,
  salon_id INTEGER NOT NULL,
  curso VARCHAR(60) NOT NULL,
  pregunta INTEGER NOT NULL CHECK (pregunta BETWEEN 1 AND 25),
  nivel VARCHAR(20) NOT NULL,
  respuesta_correcta CHAR(1),
  actualizado_por INTEGER,
  actualizado_en TIMESTAMP DEFAULT NOW(),
  UNIQUE (salon_id, curso, pregunta)
)`)
  .then(() => console.log('✅ Tabla "examenes_clave" verificada'))
  .catch(err => console.error('⚠️  No se pudo verificar/crear la tabla "examenes_clave":', err.message));

pool.query(`CREATE TABLE IF NOT EXISTS examenes_respuestas (
  id SERIAL PRIMARY KEY,
  alumno_id INTEGER NOT NULL,
  curso VARCHAR(60) NOT NULL,
  pregunta INTEGER NOT NULL CHECK (pregunta BETWEEN 1 AND 25),
  respuesta_marcada CHAR(1),
  actualizado_por INTEGER,
  actualizado_en TIMESTAMP DEFAULT NOW(),
  UNIQUE (alumno_id, curso, pregunta)
)`)
  .then(() => console.log('✅ Tabla "examenes_respuestas" verificada'))
  .catch(err => console.error('⚠️  No se pudo verificar/crear la tabla "examenes_respuestas":', err.message));

// Aprobación de claves por el Gerente General: mientras la clave de un salón+curso
// esté completa pero no aprobada aquí, la auxiliar no puede registrar respuestas de
// alumnos con ella (lo bloquean POST /respuesta y /respuesta/lote en examenes.js).
pool.query(`CREATE TABLE IF NOT EXISTS examenes_clave_estado (
  salon_id INTEGER NOT NULL,
  curso VARCHAR(60) NOT NULL,
  aprobada BOOLEAN NOT NULL DEFAULT false,
  aprobada_por INTEGER,
  aprobada_en TIMESTAMP,
  PRIMARY KEY (salon_id, curso)
)`)
  .then(() => pool.query('ALTER TABLE examenes_clave_estado ADD COLUMN IF NOT EXISTS preguntas_validas INTEGER'))
  .then(() => console.log('✅ Tabla "examenes_clave_estado" verificada'))
  .then(() => pool.query(`
    INSERT INTO examenes_clave_estado (salon_id, curso, aprobada, aprobada_en)
    SELECT salon_id, curso, true, NOW()
    FROM examenes_clave
    WHERE respuesta_correcta IS NOT NULL
    GROUP BY salon_id, curso
    HAVING COUNT(*) = 25
    ON CONFLICT (salon_id, curso) DO NOTHING
  `))
  .then(r => { if (r && r.rowCount) console.log(`✅ ${r.rowCount} clave(s) que ya estaban completas se aprobaron automáticamente (para no romper lo que ya funcionaba)`); })
  .catch(err => console.error('⚠️  No se pudo verificar/crear la tabla "examenes_clave_estado":', err.message));

// Verificación en dos pasos (Google Authenticator): opcional, la activa cada usuario de dirección.
pool.query(`ALTER TABLE usuarios
    ADD COLUMN IF NOT EXISTS totp_secret TEXT,
    ADD COLUMN IF NOT EXISTS totp_activo BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS totp_recovery TEXT,
    ADD COLUMN IF NOT EXISTS totp_ultimo_paso BIGINT NOT NULL DEFAULT 0`)
  .catch(err => console.error('⚠️  No se pudieron agregar las columnas de verificación en dos pasos:', err.message));

// Versión de sesión: al cambiar la contraseña sube y cierra las demás sesiones abiertas.
pool.query(`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS sesion_version INTEGER NOT NULL DEFAULT 0`)
  .catch(err => console.error('⚠️  No se pudo agregar sesion_version:', err.message));

// Historial de actividad: una fila por sesión iniciada (y por intento de ingreso fallido).
pool.query(`CREATE TABLE IF NOT EXISTS sesiones (
    id SERIAL PRIMARY KEY,
    tipo TEXT NOT NULL DEFAULT 'sesion',
    usuario_id INTEGER,
    usuario_nombre TEXT,
    email TEXT,
    rol TEXT,
    inicio TIMESTAMPTZ NOT NULL DEFAULT now(),
    ultimo_movimiento TIMESTAMPTZ NOT NULL DEFAULT now(),
    fin TIMESTAMPTZ,
    motivo_fin TEXT,
    ip TEXT,
    dispositivo TEXT,
    sistema TEXT,
    navegador TEXT
  )`)
  .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_sesiones_inicio ON sesiones (inicio DESC)'))
  .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_sesiones_usuario ON sesiones (usuario_id, inicio)'))
  .then(() => pool.query("DELETE FROM sesiones WHERE inicio < now() - interval '180 days'"))
  .catch(err => console.error('⚠️  No se pudo preparar la tabla de sesiones:', err.message));

// Intranet: publicaciones, cronograma y documentos de gestión.
pool.query(`CREATE TABLE IF NOT EXISTS intranet_publicaciones (
    id SERIAL PRIMARY KEY,
    titulo TEXT NOT NULL,
    contenido TEXT NOT NULL,
    fijada BOOLEAN NOT NULL DEFAULT false,
    activo BOOLEAN NOT NULL DEFAULT true,
    autor_id INTEGER,
    autor_nombre TEXT,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
    actualizado_en TIMESTAMPTZ
  )`)
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS intranet_eventos (
    id SERIAL PRIMARY KEY,
    titulo TEXT NOT NULL,
    descripcion TEXT,
    fecha DATE NOT NULL,
    fecha_fin DATE,
    hora_inicio TEXT,
    tipo TEXT NOT NULL DEFAULT 'general',
    creado_por INTEGER,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
  )`))
  .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_intranet_eventos_fecha ON intranet_eventos (fecha)'))
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS intranet_documentos (
    id SERIAL PRIMARY KEY,
    titulo TEXT NOT NULL,
    categoria TEXT NOT NULL DEFAULT 'Otros',
    nombre_archivo TEXT NOT NULL,
    mime TEXT NOT NULL,
    tamano INTEGER NOT NULL,
    datos BYTEA NOT NULL,
    autor_id INTEGER,
    autor_nombre TEXT,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
  )`))
  .catch(err => console.error('⚠️  No se pudieron preparar las tablas de la intranet:', err.message));

// Foto de perfil de cada cuenta (imagen pequeña en base64, la sube el propio usuario).
pool.query(`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS foto TEXT`)
  .catch(err => console.error('⚠️  No se pudo agregar la columna "usuarios.foto":', err.message));

// Aula virtual: catálogo de cursos (con los niveles donde se dictan) y bimestres del año.
// Cada curso aparece en todos los salones de sus niveles (no depende de qué docente lo dicta).
pool.query(`CREATE TABLE IF NOT EXISTS intranet_cursos (
    id SERIAL PRIMARY KEY,
    nombre TEXT NOT NULL,
    niveles TEXT NOT NULL DEFAULT 'Inicial,Primaria,Secundaria',
    orden INTEGER NOT NULL DEFAULT 0,
    activo BOOLEAN NOT NULL DEFAULT true
  )`)
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS intranet_bimestres (
    anio INTEGER NOT NULL,
    numero INTEGER NOT NULL,
    nombre TEXT NOT NULL,
    inicio DATE NOT NULL,
    fin DATE NOT NULL,
    PRIMARY KEY (anio, numero)
  )`))
  .then(async () => {
    const c = await pool.query('SELECT COUNT(*)::int AS n FROM intranet_cursos');
    if (c.rows[0].n === 0) {
      const base = [
        ['Matemática', 'Inicial,Primaria,Secundaria'], ['Comunicación', 'Inicial,Primaria,Secundaria'],
        ['Personal Social', 'Inicial,Primaria'], ['Ciencia y Tecnología', 'Inicial,Primaria,Secundaria'],
        ['Computación', 'Primaria,Secundaria'], ['Inglés', 'Inicial,Primaria,Secundaria'],
        ['Educación Religiosa', 'Inicial,Primaria,Secundaria'], ['Actividad Física', 'Inicial,Primaria,Secundaria'],
        ['Dibujo y Pintura', 'Primaria,Secundaria']
      ];
      for (let i = 0; i < base.length; i++) {
        await pool.query('INSERT INTO intranet_cursos (nombre, niveles, orden) VALUES ($1, $2, $3)', [base[i][0], base[i][1], i + 1]);
      }
    }
    const b = await pool.query('SELECT COUNT(*)::int AS n FROM intranet_bimestres WHERE anio = 2026');
    if (b.rows[0].n === 0) {
      const f = [['Primer Bimestre', '2026-03-16', '2026-05-08'], ['Segundo Bimestre', '2026-05-18', '2026-07-24'],
                 ['Tercer Bimestre', '2026-08-10', '2026-10-09'], ['Cuarto Bimestre', '2026-10-19', '2026-12-18']];
      for (let i = 0; i < f.length; i++) {
        await pool.query('INSERT INTO intranet_bimestres (anio, numero, nombre, inicio, fin) VALUES (2026, $1, $2, $3, $4)', [i + 1, f[i][0], f[i][1], f[i][2]]);
      }
    }
  })
  .catch(err => console.error('⚠️  No se pudo preparar el aula virtual:', err.message));

// Aula virtual (etapa 2): sesiones por bimestre y sus contenidos (clase, actividad, material, enlace, clase en vivo, sílabus).
pool.query(`CREATE TABLE IF NOT EXISTS intranet_sesiones (
    id SERIAL PRIMARY KEY,
    curso_id INTEGER NOT NULL,
    salon_id INTEGER NOT NULL,
    bimestre INTEGER NOT NULL,
    unidad TEXT NOT NULL,
    titulo TEXT NOT NULL,
    fecha_inicio DATE NOT NULL,
    fecha_fin DATE NOT NULL,
    activo BOOLEAN NOT NULL DEFAULT true,
    autor_id INTEGER,
    autor_nombre TEXT,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
  )`)
  .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_intranet_sesiones_aula ON intranet_sesiones (curso_id, salon_id)'))
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS intranet_contenidos (
    id SERIAL PRIMARY KEY,
    sesion_id INTEGER,
    curso_id INTEGER NOT NULL,
    salon_id INTEGER NOT NULL,
    tipo TEXT NOT NULL,
    titulo TEXT NOT NULL,
    descripcion TEXT,
    url TEXT,
    fecha DATE,
    hora TEXT,
    nombre_archivo TEXT,
    mime TEXT,
    tamano INTEGER,
    datos BYTEA,
    activo BOOLEAN NOT NULL DEFAULT true,
    autor_id INTEGER,
    autor_nombre TEXT,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
  )`))
  .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_intranet_contenidos_aula ON intranet_contenidos (curso_id, salon_id)'))
  .catch(err => console.error('⚠️  No se pudieron preparar las sesiones del aula virtual:', err.message));

// Psicología: ficha del alumno (incidencias, anecdotario, entrevistas y documentos). Solo la psicóloga (y Laura) escriben.
pool.query(`CREATE TABLE IF NOT EXISTS psico_registros (
    id SERIAL PRIMARY KEY,
    alumno_id INTEGER NOT NULL,
    tipo TEXT NOT NULL,
    fecha DATE NOT NULL,
    titulo TEXT NOT NULL,
    detalle TEXT,
    acciones TEXT,
    activo BOOLEAN NOT NULL DEFAULT true,
    autor_id INTEGER,
    autor_nombre TEXT,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
  )`)
  .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_psico_registros_alumno ON psico_registros (alumno_id)'))
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS psico_documentos (
    id SERIAL PRIMARY KEY,
    alumno_id INTEGER NOT NULL,
    titulo TEXT NOT NULL,
    nombre_archivo TEXT NOT NULL,
    mime TEXT NOT NULL,
    tamano INTEGER NOT NULL,
    datos BYTEA NOT NULL,
    activo BOOLEAN NOT NULL DEFAULT true,
    autor_id INTEGER,
    autor_nombre TEXT,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
  )`))
  .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_psico_documentos_alumno ON psico_documentos (alumno_id)'))
  .catch(err => console.error('⚠️  No se pudieron preparar las fichas de psicología:', err.message));

// Fichas de alumnos al estilo Cubicol: datos personales, parientes, notas y ficha médica.
pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS codigo VARCHAR(30)')
  .then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS sexo VARCHAR(12)'))
  .then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS fecha_nac DATE'))
  .then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS dni VARCHAR(12)'))
  .then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS foto TEXT'))
  .then(() => pool.query('ALTER TABLE psico_registros ADD COLUMN IF NOT EXISTS subtipo VARCHAR(20)'))
  .then(() => pool.query('ALTER TABLE psico_registros ADD COLUMN IF NOT EXISTS motivo VARCHAR(150)'))
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS alumno_parientes (
    alumno_id INTEGER NOT NULL REFERENCES alumnos(id) ON DELETE CASCADE,
    parentesco VARCHAR(20) NOT NULL,
    nombre VARCHAR(150), telefono VARCHAR(30), celular VARCHAR(30), email VARCHAR(120),
    PRIMARY KEY (alumno_id, parentesco)
  )`))
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS alumno_notas (
    id SERIAL PRIMARY KEY,
    alumno_id INTEGER NOT NULL REFERENCES alumnos(id) ON DELETE CASCADE,
    tipo VARCHAR(10) NOT NULL DEFAULT 'curso',
    curso VARCHAR(120) NOT NULL,
    p1 VARCHAR(2), p2 VARCHAR(2), p3 VARCHAR(2), p4 VARCHAR(2), nf VARCHAR(2),
    orden INTEGER NOT NULL DEFAULT 0
  )`))
  .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_alumno_notas_alumno ON alumno_notas (alumno_id)'))
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS alumno_ficha_medica (
    alumno_id INTEGER PRIMARY KEY REFERENCES alumnos(id) ON DELETE CASCADE,
    alergia TEXT, enfermedad TEXT, discapacidad TEXT, experiencia_traumatica TEXT, recomendacion TEXT,
    medicamentos TEXT, vacunas TEXT, covid_dosis VARCHAR(20), hemoglobina VARCHAR(30),
    tipo_sangre VARCHAR(10), tipo_parto VARCHAR(20), imc TEXT,
    actualizado_por VARCHAR(120), actualizado_en TIMESTAMP DEFAULT NOW()
  )`))
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS alumno_citas (
    id SERIAL PRIMARY KEY,
    alumno_id INTEGER NOT NULL REFERENCES alumnos(id) ON DELETE CASCADE,
    fecha DATE NOT NULL, hora VARCHAR(8), motivo VARCHAR(200) NOT NULL, con_quien VARCHAR(120), estado VARCHAR(20) DEFAULT 'Pendiente',
    activo BOOLEAN NOT NULL DEFAULT true, autor_nombre VARCHAR(120), creado_en TIMESTAMP DEFAULT NOW()
  )`))
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS alumno_atenciones (
    id SERIAL PRIMARY KEY,
    alumno_id INTEGER NOT NULL REFERENCES alumnos(id) ON DELETE CASCADE,
    fecha DATE NOT NULL, hora VARCHAR(8), sintomas TEXT NOT NULL, tratamiento TEXT,
    activo BOOLEAN NOT NULL DEFAULT true, autor_nombre VARCHAR(120), creado_en TIMESTAMP DEFAULT NOW()
  )`))
  .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_alumno_citas_alumno ON alumno_citas (alumno_id)'))
  .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_alumno_atenciones_alumno ON alumno_atenciones (alumno_id)'))
  .then(() => console.log('✅ Tablas de fichas de alumnos verificadas'))
  .catch(err => console.error('⚠️  Fichas de alumnos:', err.message));

// Tesorería (Registro de pagos al estilo Cubicol): talonarios, conceptos, deuda por alumno
// (provisión), pagos y su detalle. Todo idempotente.
pool.query(`CREATE TABLE IF NOT EXISTS tes_talonarios (
  id SERIAL PRIMARY KEY, nombre VARCHAR(80) NOT NULL, serie VARCHAR(10) NOT NULL DEFAULT '001',
  correlativo INTEGER NOT NULL DEFAULT 0, activo BOOLEAN NOT NULL DEFAULT true,
  creado_en TIMESTAMPTZ DEFAULT NOW())`)
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_conceptos (
  id SERIAL PRIMARY KEY, nombre VARCHAR(120) NOT NULL, monto NUMERIC(10,2) NOT NULL DEFAULT 0,
  activo BOOLEAN NOT NULL DEFAULT true, creado_en TIMESTAMPTZ DEFAULT NOW())`))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_provision (
  id SERIAL PRIMARY KEY, alumno_id INTEGER NOT NULL, anio INTEGER NOT NULL, mes INTEGER NOT NULL DEFAULT 0,
  concepto VARCHAR(120) NOT NULL, fec_vcto DATE, prorroga_dias INTEGER NOT NULL DEFAULT 0,
  monto NUMERIC(10,2) NOT NULL DEFAULT 0, beca NUMERIC(10,2) NOT NULL DEFAULT 0,
  exo_dscto NUMERIC(10,2) NOT NULL DEFAULT 0, dscto_anticipado NUMERIC(10,2) NOT NULL DEFAULT 0,
  mora NUMERIC(10,2) NOT NULL DEFAULT 0, pagado NUMERIC(10,2) NOT NULL DEFAULT 0,
  activo BOOLEAN NOT NULL DEFAULT true, creado_por VARCHAR(120), creado_en TIMESTAMPTZ DEFAULT NOW())`))
.then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_tes_prov_alumno ON tes_provision(alumno_id, anio, mes)'))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_pagos (
  id SERIAL PRIMARY KEY, talonario_id INTEGER, serie VARCHAR(10), numero INTEGER, alumno_id INTEGER NOT NULL,
  pagador VARCHAR(20) DEFAULT 'ALUMNO', fec_emision DATE NOT NULL, fec_pago DATE NOT NULL,
  origen VARCHAR(30) DEFAULT 'Caja', responsable VARCHAR(120), solo_emitir BOOLEAN NOT NULL DEFAULT false,
  transferencia_gratuita BOOLEAN NOT NULL DEFAULT false, comentario TEXT, total NUMERIC(10,2) NOT NULL DEFAULT 0,
  efectivo NUMERIC(10,2) NOT NULL DEFAULT 0, vuelto NUMERIC(10,2) NOT NULL DEFAULT 0,
  anulado BOOLEAN NOT NULL DEFAULT false, anulado_por VARCHAR(120), anulado_en TIMESTAMPTZ,
  creado_por VARCHAR(120), creado_en TIMESTAMPTZ DEFAULT NOW())`))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_pago_items (
  id SERIAL PRIMARY KEY, pago_id INTEGER NOT NULL, provision_id INTEGER, anio INTEGER, mes INTEGER,
  concepto VARCHAR(120) NOT NULL, monto_unit NUMERIC(10,2) NOT NULL DEFAULT 0, cantidad INTEGER NOT NULL DEFAULT 1,
  monto NUMERIC(10,2) NOT NULL DEFAULT 0, descuento NUMERIC(10,2) NOT NULL DEFAULT 0,
  mora NUMERIC(10,2) NOT NULL DEFAULT 0, total NUMERIC(10,2) NOT NULL DEFAULT 0, igv NUMERIC(10,2) NOT NULL DEFAULT 0)`))
.then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_tes_pagos_alumno ON tes_pagos(alumno_id, fec_pago)'))
.then(() => pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_tes_pagos_numero ON tes_pagos(serie, numero) WHERE numero IS NOT NULL AND anulado = false'))
.then(() => console.log('✅ Tablas de Tesorería verificadas'))
.catch(err => console.error('⚠️  No se pudieron verificar las tablas de Tesorería:', err.message));

// Tesorería (parte 2): egresos, órdenes de compra, banco (conciliación) y notas de crédito/débito.
pool.query("ALTER TABLE tes_talonarios ADD COLUMN IF NOT EXISTS tipo VARCHAR(20) NOT NULL DEFAULT 'pago'")
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_bancos (id SERIAL PRIMARY KEY, nombre VARCHAR(80) NOT NULL, activo BOOLEAN NOT NULL DEFAULT true)`))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_egresos (
  id SERIAL PRIMARY KEY, talonario_id INTEGER, serie VARCHAR(10), numero INTEGER, tipo VARCHAR(10) NOT NULL DEFAULT 'LIBRE',
  nombre VARCHAR(150) NOT NULL, dni VARCHAR(12), fec_egr DATE NOT NULL, doc_tipo VARCHAR(20), doc_serie VARCHAR(10), doc_numero VARCHAR(20),
  origen VARCHAR(30) DEFAULT 'Caja', comentario TEXT, total NUMERIC(10,2) NOT NULL DEFAULT 0, rendido BOOLEAN NOT NULL DEFAULT false,
  adjunto_nombre VARCHAR(150), adjunto_mime VARCHAR(80), adjunto BYTEA, anulado BOOLEAN NOT NULL DEFAULT false, anulado_por VARCHAR(120),
  activo BOOLEAN NOT NULL DEFAULT true, creado_por VARCHAR(120), creado_en TIMESTAMPTZ DEFAULT NOW())`))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_egreso_items (
  id SERIAL PRIMARY KEY, egreso_id INTEGER NOT NULL, anio INTEGER, mes INTEGER, concepto VARCHAR(150) NOT NULL,
  monto_unit NUMERIC(10,2) NOT NULL DEFAULT 0, cantidad INTEGER NOT NULL DEFAULT 1, monto NUMERIC(10,2) NOT NULL DEFAULT 0,
  igv NUMERIC(10,2) NOT NULL DEFAULT 0, total NUMERIC(10,2) NOT NULL DEFAULT 0)`))
.then(() => pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_tes_egresos_numero ON tes_egresos(serie, numero) WHERE numero IS NOT NULL AND anulado = false AND activo = true'))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_ordenes (
  id SERIAL PRIMARY KEY, proveedor VARCHAR(150) NOT NULL, fecha DATE NOT NULL, concepto VARCHAR(200) NOT NULL, monto NUMERIC(10,2) NOT NULL DEFAULT 0,
  comentario TEXT, estado VARCHAR(12) NOT NULL DEFAULT 'Pendiente', creado_por VARCHAR(120), creado_en TIMESTAMPTZ DEFAULT NOW())`))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_banco_lineas (
  id SERIAL PRIMARY KEY, banco_id INTEGER NOT NULL, fecha DATE NOT NULL, hora VARCHAR(8), descripcion VARCHAR(250), referencia VARCHAR(60),
  monto NUMERIC(10,2) NOT NULL DEFAULT 0, alumno_id INTEGER, estado VARCHAR(12) NOT NULL DEFAULT 'pendiente', error VARCHAR(250), pago_id INTEGER,
  activo BOOLEAN NOT NULL DEFAULT true, creado_por VARCHAR(120), creado_en TIMESTAMPTZ DEFAULT NOW())`))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_notas (
  id SERIAL PRIMARY KEY, tipo VARCHAR(10) NOT NULL, talonario_id INTEGER, serie VARCHAR(10), numero INTEGER, alumno_id INTEGER NOT NULL,
  pago_id INTEGER, fecha DATE NOT NULL, accion VARCHAR(30) NOT NULL, comentario TEXT, total NUMERIC(10,2) NOT NULL DEFAULT 0,
  creado_por VARCHAR(120), creado_en TIMESTAMPTZ DEFAULT NOW())`))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_nota_items (
  id SERIAL PRIMARY KEY, nota_id INTEGER NOT NULL, pago_item_id INTEGER, provision_id INTEGER, anio INTEGER, mes INTEGER,
  concepto VARCHAR(150) NOT NULL, monto_unit NUMERIC(10,2) NOT NULL DEFAULT 0, cantidad INTEGER NOT NULL DEFAULT 1, total NUMERIC(10,2) NOT NULL DEFAULT 0)`))
.then(() => pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_tes_notas_numero ON tes_notas(tipo, serie, numero) WHERE numero IS NOT NULL'))
.then(() => console.log('✅ Tablas de Tesorería (egresos, banco, notas) verificadas'))
.catch(err => console.error('⚠️  No se pudieron verificar las tablas de Tesorería (parte 2):', err.message));

// Tesorería (parte 3): envíos de comprobantes y adjuntos recibidos (vouchers de las familias).
pool.query(`CREATE TABLE IF NOT EXISTS tes_envios (
  id SERIAL PRIMARY KEY, tipo VARCHAR(10) NOT NULL, doc_id INTEGER NOT NULL, destinatario VARCHAR(150) NOT NULL,
  medio VARCHAR(15) NOT NULL DEFAULT 'Correo', asunto VARCHAR(200), estado VARCHAR(12) NOT NULL DEFAULT 'Enviado',
  creado_por VARCHAR(120), creado_en TIMESTAMPTZ DEFAULT NOW())`)
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_adjuntos_rec (
  id SERIAL PRIMARY KEY, alumno_id INTEGER NOT NULL, provision_id INTEGER, concepto VARCHAR(150),
  estado VARCHAR(12) NOT NULL DEFAULT 'Pendiente', nota VARCHAR(300), activo BOOLEAN NOT NULL DEFAULT true,
  creado_por VARCHAR(120), creado_en TIMESTAMPTZ DEFAULT NOW())`))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS tes_adjunto_archivos (
  id SERIAL PRIMARY KEY, adjunto_id INTEGER NOT NULL, nombre VARCHAR(150), mime VARCHAR(80), datos BYTEA NOT NULL)`))
.catch(err => console.error('⚠️  No se pudieron verificar las tablas de Tesorería (parte 3):', err.message));

// Mantenimiento (Alumnos y Personal estilo Cubicol)
pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS ap_paterno VARCHAR(80)')
.then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS ap_materno VARCHAR(80)'))
.then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS nombres VARCHAR(120)'))
.then(() => pool.query("ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS doc_tipo VARCHAR(30)"))
.then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS correo_inst VARCHAR(120)'))
.then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS anio_ingreso INTEGER'))
.then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS modalidad VARCHAR(20)'))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS personal (
  id SERIAL PRIMARY KEY, codigo VARCHAR(10) UNIQUE, estado VARCHAR(10) NOT NULL DEFAULT 'Activo', sexo VARCHAR(12),
  docente BOOLEAN NOT NULL DEFAULT false, coordinador BOOLEAN NOT NULL DEFAULT false,
  ap_paterno VARCHAR(80) NOT NULL, ap_materno VARCHAR(80), nombres VARCHAR(120) NOT NULL, fecha_nac DATE,
  doc_tipo VARCHAR(30), doc_numero VARCHAR(12), ruc VARCHAR(11), asesor BOOLEAN NOT NULL DEFAULT false,
  fec_ingreso DATE, fec_salida DATE, motivo VARCHAR(30), tel_trab VARCHAR(20), cel_pais VARCHAR(6) DEFAULT '+51', cel_trab VARCHAR(15),
  email_trab VARCHAR(120), area VARCHAR(30), cargo VARCHAR(30), area_psico VARCHAR(20),
  encargado BOOLEAN NOT NULL DEFAULT false, asis_libre BOOLEAN NOT NULL DEFAULT false, asis_marca BOOLEAN NOT NULL DEFAULT false,
  perfil VARCHAR(40), foto TEXT, creado_por VARCHAR(120), creado_en TIMESTAMP DEFAULT NOW(), actualizado_en TIMESTAMP DEFAULT NOW())`))
.catch(err => console.error('⚠️  No se pudieron verificar las tablas de Mantenimiento:', err.message));

// Colegio → Registro de notas (matriz estilo Cubicol)
pool.query(`CREATE TABLE IF NOT EXISTS cn_estructuras (
  curso_id INTEGER NOT NULL REFERENCES intranet_cursos(id) ON DELETE CASCADE, nivel VARCHAR(12) NOT NULL, estructura JSONB NOT NULL, PRIMARY KEY (curso_id, nivel))`)
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS cn_notas (
  alumno_id INTEGER NOT NULL REFERENCES alumnos(id) ON DELETE CASCADE, curso_id INTEGER NOT NULL REFERENCES intranet_cursos(id) ON DELETE CASCADE,
  periodo INTEGER NOT NULL, clave VARCHAR(40) NOT NULL, valor VARCHAR(2) NOT NULL, usuario_id INTEGER, actualizado_en TIMESTAMP DEFAULT NOW(),
  PRIMARY KEY (alumno_id, curso_id, periodo, clave))`))
.then(() => pool.query(`CREATE TABLE IF NOT EXISTS cn_bloqueos (
  salon_id INTEGER NOT NULL REFERENCES salones(id) ON DELETE CASCADE, curso_id INTEGER NOT NULL REFERENCES intranet_cursos(id) ON DELETE CASCADE, periodo INTEGER NOT NULL, PRIMARY KEY (salon_id, curso_id, periodo))`))
.catch(err => console.error('⚠️  No se pudieron verificar las tablas de notas (Colegio):', err.message));

// Comunicados del Gerente/Directora (mensajes a grupos: cuentas y familias).
pool.query(`CREATE TABLE IF NOT EXISTS intranet_comunicados (
  id SERIAL PRIMARY KEY,
  asunto TEXT NOT NULL,
  texto TEXT NOT NULL,
  remitente_id INTEGER,
  remitente_nombre TEXT,
  destino TEXT,
  n_cuentas INTEGER DEFAULT 0,
  salones_ids TEXT DEFAULT '[]',
  activo BOOLEAN DEFAULT true,
  creado_en TIMESTAMP DEFAULT NOW()
)`).catch(err => console.error('⚠️  intranet_comunicados:', err.message));

// Cuentas de TUTOR: qué salones puede digitar cada una (examen IV Bimestre).
// Si usuarios.rol es un tipo ENUM, se agrega el valor 'tutor' (si es texto, no hace nada).
pool.query(`SELECT data_type, udt_name FROM information_schema.columns WHERE table_name = 'usuarios' AND column_name = 'rol'`)
  .then(r => {
    const c = r.rows[0];
    if (c && c.data_type === 'USER-DEFINED' && /^[A-Za-z0-9_]+$/.test(c.udt_name)) {
      return pool.query(`ALTER TYPE "${c.udt_name}" ADD VALUE IF NOT EXISTS 'tutor'`);
    }
  })
  // Si el rol está limitado por un CHECK (ej. usuarios_rol_check), se agrega 'tutor' a la lista permitida
  .then(async () => {
    const r = await pool.query(`SELECT conname, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE conrelid = 'usuarios'::regclass AND contype = 'c' AND conname = 'usuarios_rol_check'`);
    for (const row of r.rows) {
      if (/'tutor'/.test(row.def)) continue;
      const valores = [...row.def.matchAll(/'([A-Za-z0-9_]+)'/g)].map(m => m[1]);
      if (!valores.length || !/^[A-Za-z0-9_]+$/.test(row.conname)) continue;
      valores.push('tutor');
      const lista = [...new Set(valores)].map(v => `'${v}'`).join(', ');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`ALTER TABLE usuarios DROP CONSTRAINT "${row.conname}"`);
        await client.query(`ALTER TABLE usuarios ADD CONSTRAINT "${row.conname}" CHECK (rol IN (${lista}))`);
        await client.query('COMMIT');
        console.log(`✅ Restricción "${row.conname}" actualizada: ahora acepta el rol tutor`);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    }
  })
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS tutor_salones (
    usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    salon_id INTEGER NOT NULL REFERENCES salones(id) ON DELETE CASCADE,
    PRIMARY KEY (usuario_id, salon_id)
  )`))
  .then(() => console.log('✅ Tabla "tutor_salones" verificada'))
  .catch(err => console.error('⚠️  No se pudo preparar el rol/tabla de tutores:', err.message));

// Migración idempotente: crea la tabla "reporte_cubicol_pdfs" si no existe.
// Guarda los PDFs del "Reporte Cubicol" que sube el Gerente General para
// verlos directo en el sistema, sin tener que descargarlos (por ahora solo
// esa cuenta sube y ve estos reportes).
pool.query(`CREATE TABLE IF NOT EXISTS reporte_cubicol_pdfs (
  id SERIAL PRIMARY KEY,
  nombre_archivo VARCHAR(255) NOT NULL,
  archivo_base64 TEXT NOT NULL,
  tamano_bytes INTEGER NOT NULL,
  subido_por_id INTEGER,
  subido_por_nombre VARCHAR(150),
  subido_por_email VARCHAR(150),
  creado_en TIMESTAMP NOT NULL DEFAULT NOW()
)`)
  .then(() => console.log('✅ Tabla "reporte_cubicol_pdfs" verificada'))
  .catch(err => console.error('⚠️  No se pudo verificar/crear la tabla "reporte_cubicol_pdfs":', err.message));

// Migración idempotente: experiencia laboral del docente (arreglo JSON) para
// el Perfil 360°. Los docentes que ya llenaron su ficha quedan con [] y no
// tienen que volver a llenarla: la experiencia se agrega aparte.
pool.query(`ALTER TABLE fichas_docentes ADD COLUMN IF NOT EXISTS experiencia JSONB NOT NULL DEFAULT '[]'`)
  .then(() => console.log('✅ Columna "experiencia" de fichas_docentes verificada'))
  .catch(err => console.error('⚠️  No se pudo agregar "experiencia" a fichas_docentes:', err.message));

// Informes guardados (snapshots) que se muestran como dashboard en la
// sección "Informes". Solo Director/Directora/Gerente General.
pool.query(`CREATE TABLE IF NOT EXISTS informes_guardados (
  id SERIAL PRIMARY KEY,
  titulo VARCHAR(255) NOT NULL,
  tipo VARCHAR(50) NOT NULL DEFAULT 'diagnostico',
  fecha_informe DATE,
  datos JSONB NOT NULL,
  subido_por_id INTEGER,
  subido_por_nombre VARCHAR(150),
  creado_en TIMESTAMP NOT NULL DEFAULT NOW()
)`)
  .then(() => console.log('✅ Tabla "informes_guardados" verificada'))
  .catch(err => console.error('⚠️  No se pudo verificar/crear la tabla "informes_guardados":', err.message));

// Migración idempotente: agrega las columnas "talla", "peso" y "edad" a
// alumnos para el apartado "Talla y Peso del Alumnado" del panel de la
// auxiliar. talla (cm) y peso (kg) admiten un decimal; edad es opcional.
pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS talla NUMERIC(5,1)')
  .then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS peso NUMERIC(5,1)'))
  .then(() => pool.query('ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS edad INTEGER'))
  .then(() => console.log('✅ Columnas "talla", "peso" y "edad" verificadas en alumnos'))
  .catch(err => console.error('⚠️  No se pudo verificar/crear las columnas de talla y peso:', err.message));


// Migración idempotente: agrega el soporte de "periodo" (I Evaluación / II
// Evaluación) a la Evaluación Censal, para poder conservar el historial de
// ambas evaluaciones del año sin que la segunda sobrescriba a la primera.
// Antes no existía esta columna, así que cada salón solo podía tener una
// evaluación censal "viva": cargar los ítems de la "II Evaluación" pisaba
// los de la "I" porque ambos usan el mismo item_numero (1, 2, 3...). Con
// "periodo" cada fila queda etiquetada y las dos evaluaciones conviven.
//
// No se puede inspeccionar la base de datos real desde aquí, así que esto
// busca el nombre real de cada restricción UNIQUE existente (en vez de
// asumir un nombre fijo, que podría no coincidir) y la reemplaza por una que
// incluya "periodo". Si una tabla no tenía restricción única (como podría
// pasar en evaluacion_censal_items, cuyos ítems siempre se insertaron a mano
// directo en la base), simplemente se crea una nueva.
async function migrarPeriodoCensal() {
  const especificaciones = [
    { tabla: 'evaluacion_censal_items',      columnas: ['item_numero', 'salon_id'] },
    { tabla: 'evaluacion_censal_meta',       columnas: ['salon_id'] },
    { tabla: 'evaluacion_censal_respuestas', columnas: ['alumno_id', 'item_numero'] },
    { tabla: 'evaluacion_censal_bloqueos',   columnas: ['salon_id'] },
  ];

  for (const { tabla, columnas } of especificaciones) {
    try {
      await pool.query(`ALTER TABLE ${tabla} ADD COLUMN IF NOT EXISTS periodo VARCHAR(5) NOT NULL DEFAULT 'I'`);

      // Cualquier restricción UNIQUE de esta tabla que NO incluya la columna
      // "periodo" es la restricción vieja (de antes de este cambio) y hay que
      // quitarla, sin importar su nombre exacto ni qué otras columnas tenga
      // (antes se comparaba la lista de columnas exacta contra lo esperado,
      // pero eso resultó frágil: en producción se quedó una restricción vieja
      // sin detectar y bloqueó los primeros INSERT de la "II Evaluación").
      const { rows: viejas } = await pool.query(`
        SELECT con.conname
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        WHERE rel.relname = $1 AND con.contype = 'u'
          AND NOT EXISTS (
            SELECT 1 FROM unnest(con.conkey) k(attnum)
            JOIN pg_attribute attr ON attr.attrelid = con.conrelid AND attr.attnum = k.attnum
            WHERE attr.attname = 'periodo'
          )
      `, [tabla]);
      for (const { conname } of viejas) {
        await pool.query(`ALTER TABLE ${tabla} DROP CONSTRAINT "${conname}"`);
      }

      await pool.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${tabla}_periodo_unq') THEN
            ALTER TABLE ${tabla} ADD CONSTRAINT ${tabla}_periodo_unq UNIQUE (${columnas.join(', ')}, periodo);
          END IF;
        END $$;
      `);

      console.log(`✅ Columna "periodo" y restricción única verificadas en ${tabla}`);
    } catch (err) {
      console.error(`⚠️  No se pudo verificar/crear "periodo" en ${tabla}:`, err.message);
    }
  }
}

migrarPeriodoCensal();

module.exports = pool;

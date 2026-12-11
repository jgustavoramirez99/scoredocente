// utils/examenesConfig.js
// Configuración por examen/curso. Por defecto TODOS los cursos del examen
// diagnóstico usan 25 preguntas (A–E) calificadas por niveles
// (básico/intermedio/avanzado). Los exámenes "especiales" listados aquí
// cambian eso: otra cantidad de preguntas, otras alternativas y se califican
// solo por puntaje (aciertos / total), sin niveles.

// Prueba de comprensión lectora del IV Bimestre (último bimestre del año):
// 20 preguntas, alternativas A–C, 1.º de primaria hasta 3.º de secundaria.
const CURSO_COMPRENSION_BIMESTRE = 'Comprensión Lectora (IV Bimestre)';

const CONFIG_DEFAULT = { total: 25, letras: ['A', 'B', 'C', 'D', 'E'], modo: 'niveles' };

const CONFIG_ESPECIALES = {
  [CURSO_COMPRENSION_BIMESTRE]: { total: 20, letras: ['A', 'B', 'C'], modo: 'puntaje' }
};

function configExamen(curso) {
  return CONFIG_ESPECIALES[curso] || CONFIG_DEFAULT;
}

// Cursos que NO son del examen diagnóstico (para excluirlos de los reportes
// que promedian solo diagnósticos).
function cursosEspeciales() {
  return Object.keys(CONFIG_ESPECIALES);
}

module.exports = { CURSO_COMPRENSION_BIMESTRE, CONFIG_DEFAULT, configExamen, cursosEspeciales };

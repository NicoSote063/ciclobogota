// Festivos de Colombia (Ley 51 de 1983 "Ley Emiliani") y horario de la Ciclovía.

function easter(y) {
  // Algoritmo anónimo gregoriano
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(y, month - 1, day);
}
export const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const nextMonday = (d) => addDays(d, (8 - d.getDay()) % 7);
const key = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

const cache = {};
export function holidays(y) {
  if (cache[y]) return cache[y];
  const out = new Map();
  const add = (d, name) => out.set(key(d), name);
  add(new Date(y, 0, 1), 'Año Nuevo');
  add(new Date(y, 4, 1), 'Día del Trabajo');
  add(new Date(y, 6, 20), 'Día de la Independencia');
  add(new Date(y, 7, 7), 'Batalla de Boyacá');
  add(new Date(y, 11, 8), 'Inmaculada Concepción');
  add(new Date(y, 11, 25), 'Navidad');
  const moved = [[0, 6, 'Reyes Magos'], [2, 19, 'San José'], [5, 29, 'San Pedro y San Pablo'], [7, 15, 'Asunción de la Virgen'],
    [9, 12, 'Día de la Raza'], [10, 1, 'Todos los Santos'], [10, 11, 'Independencia de Cartagena']];
  for (const [m, d, n] of moved) add(nextMonday(new Date(y, m, d)), n);
  const E = easter(y);
  add(addDays(E, -3), 'Jueves Santo');
  add(addDays(E, -2), 'Viernes Santo');
  add(nextMonday(addDays(E, 39)), 'Ascensión del Señor');
  add(nextMonday(addDays(E, 60)), 'Corpus Christi');
  add(nextMonday(addDays(E, 68)), 'Sagrado Corazón');
  return (cache[y] = out);
}

export function holidayName(d) { return holidays(d.getFullYear()).get(key(d)) || null; }

export const CICLOVIA_START = 7 * 60, CICLOVIA_END = 14 * 60; // minutos desde medianoche

/** Estado de la ciclovía para una fecha/hora local. */
export function cicloviaStatus(now = new Date()) {
  const isDay = now.getDay() === 0 || !!holidayName(now);
  const mins = now.getHours() * 60 + now.getMinutes();
  const active = isDay && mins >= CICLOVIA_START && mins < CICLOVIA_END;
  let next = null;
  for (let i = 0; i < 15 && !next; i++) {
    const d = addDays(now, i);
    if (d.getDay() === 0 || holidayName(d)) {
      if (i > 0 || mins < CICLOVIA_START) next = d;
    }
  }
  return { active, today: isDay, holiday: holidayName(now), next, minutesLeft: active ? CICLOVIA_END - mins : 0 };
}

export const isCicloviaDay = (d) => d.getDay() === 0 || !!holidayName(d);

/** Próxima salida en día de Ciclovía a la hora dada ('HH:MM', por defecto 7:00), desde `from`. */
export function nextCicloviaDate(from = new Date(), time = '07:00') {
  const [hh, mm] = time.split(':').map(Number);
  for (let i = 0; i < 15; i++) {
    const d = addDays(from, i);
    d.setHours(hh, mm, 0, 0);
    if (isCicloviaDay(d) && d >= from) return d;
  }
  return null;
}

export const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
export const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
export function describeNext(d) {
  if (!d) return '';
  const today = new Date();
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 864e5);
  const h = holidayName(d);
  const when = diff === 0 ? 'hoy' : diff === 1 ? 'mañana' : `${DIAS[d.getDay()]} ${d.getDate()} ${MESES[d.getMonth()]}`;
  return `${when}${h && d.getDay() !== 0 ? ' (festivo)' : ''}, 7 a. m.–2 p. m.`;
}

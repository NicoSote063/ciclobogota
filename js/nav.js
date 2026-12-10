// CicloBogotá – instrucciones de giro y navegación en vivo con GPS.

import { distM } from './graph.js';

const CAT_LABEL = {
  ciclorruta: 'la ciclorruta', bicicarril: 'el bicicarril', ciclovia: 'la ciclovía',
  tranquila: 'la vía', trafico: 'la vía', avenida: 'la avenida', pie: 'el sendero peatonal', atajo: 'el atajo',
  anden: 'el andén',
};

export function bearing(a, b) {
  const toR = Math.PI / 180;
  const y = Math.sin((b[0] - a[0]) * toR) * Math.cos(b[1] * toR);
  const x = Math.cos(a[1] * toR) * Math.sin(b[1] * toR) - Math.sin(a[1] * toR) * Math.cos(b[1] * toR) * Math.cos((b[0] - a[0]) * toR);
  return (Math.atan2(y, x) / toR + 360) % 360;
}

export function cumulative(coords) {
  const cum = new Float64Array(coords.length);
  for (let i = 1; i < coords.length; i++) cum[i] = cum[i - 1] + distM(coords[i - 1], coords[i]);
  return cum;
}

// Punto a `d` metros antes/después del índice i
function pointAt(coords, cum, s) {
  if (s <= 0) return coords[0];
  const n = coords.length;
  if (s >= cum[n - 1]) return coords[n - 1];
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
  const L = cum[hi] - cum[lo];
  const t = L > 0 ? (s - cum[lo]) / L : 0;
  return [coords[lo][0] + t * (coords[hi][0] - coords[lo][0]), coords[lo][1] + t * (coords[hi][1] - coords[lo][1])];
}

export function buildManeuvers(route, names, cvInfo, stops = []) {
  const coords = route.coords;
  const cum = cumulative(coords);
  const nm = (s) => (s.name && names.n[s.name]) || '';
  const steps = [];
  for (const s of route.segs) {
    const name = nm(s);
    const key = s.cv ? 'cv' + s.cv : (s.cat === 'pie' || s.cat === 'anden' ? s.cat + '|' : '') + (name ? 'n:' + name : 'c:' + s.cat);
    const last = steps[steps.length - 1];
    if (last && last.key === key) { last.i1 = s.i1; continue; }
    let label;
    if (s.cv) {
      const c = cvInfo && cvInfo[s.cv - 1];
      label = (c?.label || 'la Ciclovía') + (c && c.nombre ? ` (${c.nombre})` : '');
    } else if (name && s.cat === 'anden') {
      label = 'el andén de ' + name;
    } else if (name) {
      label = name + (s.cat === 'ciclorruta' && !/cicl/i.test(name) ? ' (ciclorruta)' : s.cat === 'bicicarril' ? ' (bicicarril)'
        : s.cat === 'atajo' ? (/atajo/i.test(name) ? ' (despacio)' : ' (atajo, despacio)') : '');
    } else label = CAT_LABEL[s.cat] || 'la vía';
    steps.push({ key, name, label, cat: s.cat, i0: s.i0, i1: s.i1 });
  }
  // Unir pasos muy cortos (< 25 m) con el anterior para no saturar de instrucciones
  // y volver a unir pasos con la misma vía que quedaron separados por un cruce corto
  const merged = [];
  for (const st of steps) {
    const len = cum[st.i1] - cum[st.i0];
    const prev = merged[merged.length - 1];
    if (prev && (len < 25 || prev.key === st.key)) { prev.i1 = st.i1; continue; }
    merged.push({ ...st });
  }
  const man = [];
  for (let k = 0; k < merged.length; k++) {
    const st = merged[k];
    const at = cum[st.i0];
    if (k === 0) {
      const b = bearing(coords[0], pointAt(coords, cum, Math.min(30, cum[coords.length - 1])));
      const text = st.name || ['ciclorruta', 'bicicarril', 'ciclovia', 'atajo'].includes(st.cat) ? `Sal por ${st.label}` : 'Empieza a pedalear';
      man.push({ type: 'depart', text, along: 0, coord: coords[0], bearing: b, label: st.label });
      continue;
    }
    const bin = bearing(pointAt(coords, cum, at - 20), coords[st.i0]);
    const bout = bearing(coords[st.i0], pointAt(coords, cum, at + 20));
    let a = ((bout - bin + 540) % 360) - 180;
    const side = a > 0 ? 'derecha' : 'izquierda';
    const abs = Math.abs(a);
    let type, verb;
    if (abs < 25) { type = 'straight'; verb = 'Continúa por'; }
    else if (abs < 60) { type = a > 0 ? 'slight-right' : 'slight-left'; verb = `Gira levemente a la ${side} por`; }
    else if (abs < 145) { type = a > 0 ? 'right' : 'left'; verb = `Gira a la ${side} por`; }
    else { type = a > 0 ? 'sharp-right' : 'sharp-left'; verb = `Gira completamente a la ${side} por`; }
    if (st.cat === 'pie') verb = abs < 25 ? 'Bájate y camina con la bici por' : `Gira a la ${side} y camina con la bici por`;
    if (st.cat === 'anden') verb = abs < 25 ? 'Sigue muy despacio por' : `Gira a la ${side} y sigue muy despacio por`;
    man.push({ type, text: `${verb} ${st.label}`, along: at, coord: coords[st.i0], label: st.label });
  }
  // Paradas intermedias (fin de cada tramo del viaje, menos el último)
  const legs = route.legs || [];
  for (let k = 0; k < legs.length - 1; k++) {
    const i = legs[k].endIdx;
    const label = stops[k]?.label || `parada ${k + 1}`;
    man.push({ type: 'waypoint', stop: k, text: `Llegaste a la parada ${k + 1}: ${label}`, along: cum[i], coord: coords[i], label });
  }
  man.sort((a, b) => a.along - b.along);
  man.push({ type: 'arrive', text: 'Llegaste a tu destino', along: cum[coords.length - 1], coord: coords[coords.length - 1], label: '' });
  return { maneuvers: man, cum };
}

export class Navigator {
  constructor(route, names, cvInfo, stops = []) {
    this.route = route;
    this.stops = stops;
    const { maneuvers, cum } = buildManeuvers(route, names, cvInfo, stops);
    this.man = maneuvers;
    this.cum = cum;
    this.total = cum[cum.length - 1];
    this.lastIdx = 0;
    this.offCount = 0;
    this.spoken = new Set();
  }

  // Proyecta la posición sobre la ruta
  snap(ll) {
    const c = this.route.coords, cum = this.cum;
    let best = { d: Infinity, along: 0, i: 0, p: c[0] };
    const KX = Math.cos((4.65 * Math.PI) / 180) * 111320, KY = 110574;
    for (let i = 0; i < c.length - 1; i++) {
      const ax = (c[i][0] - ll[0]) * KX, ay = (c[i][1] - ll[1]) * KY;
      const bx = (c[i + 1][0] - ll[0]) * KX, by = (c[i + 1][1] - ll[1]) * KY;
      const dx = bx - ax, dy = by - ay;
      const L2 = dx * dx + dy * dy;
      let t = L2 > 0 ? -(ax * dx + ay * dy) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const px = ax + t * dx, py = ay + t * dy;
      let d = Math.hypot(px, py);
      // Preferir avanzar: penalizar volver muy atrás en la ruta
      const along = cum[i] + t * Math.sqrt(L2);
      const back = this.lastAlong !== undefined ? Math.max(0, this.lastAlong - along - 30) : 0;
      const score = d + back * 0.5;
      if (score < best.score || best.score === undefined) best = { d, score, along, i, p: [c[i][0] + t * (c[i + 1][0] - c[i][0]), c[i][1] + t * (c[i + 1][1] - c[i][1])] };
    }
    return best;
  }

  update(ll, accuracy = 20) {
    const s = this.snap(ll);
    this.lastAlong = s.along;
    const tol = Math.max(35, Math.min(accuracy, 60) + 15);
    if (s.d > tol) this.offCount++;
    else this.offCount = 0;
    const offRoute = this.offCount >= 3;
    const remaining = Math.max(0, this.total - s.along);
    let next = this.man.find((m) => m.along > s.along + 3) || this.man[this.man.length - 1];
    const distToNext = Math.max(0, next.along - s.along);
    const arrived = remaining < 25 || distM(ll, this.route.coords[this.route.coords.length - 1]) < 20;
    const frac = this.total > 0 ? remaining / this.total : 0;
    // Rumbo de la ruta en el punto actual (para orientar el mapa)
    const ahead = pointAt(this.route.coords, this.cum, Math.min(this.total, s.along + 25));
    const head = bearing(s.p, ahead);
    return { snapped: s.p, dist: s.d, along: s.along, offRoute, remaining, remainingTime: this.route.time * frac, next, distToNext, arrived, heading: head };
  }

  // Paradas que aún no se han alcanzado (índices en this.stops)
  remainingStops() {
    const legs = this.route.legs || [];
    const along = this.lastAlong || 0;
    const out = [];
    for (let k = 0; k < legs.length - 1; k++) if (this.cum[legs[k].endIdx] > along + 30) out.push(k);
    return out;
  }

  // Frases para la voz (una sola vez por maniobra y distancia)
  voiceCue(state) {
    const m = state.next;
    const idx = this.man.indexOf(m);
    const d = state.distToNext;
    if (m.type === 'arrive' && state.arrived && !this.spoken.has('arrive')) { this.spoken.add('arrive'); return 'Llegaste a tu destino'; }
    if (m.type === 'waypoint') {
      if (d < 25 && !this.spoken.has(idx + ':now')) { this.spoken.add(idx + ':now'); this.spoken.add(idx + ':soon'); return m.text; }
      if (d < 180 && d > 100 && !this.spoken.has(idx + ':soon')) { this.spoken.add(idx + ':soon'); return `En ${Math.round(d / 10) * 10} metros llegas a la parada ${m.stop + 1}`; }
      return null;
    }
    if (d < 40 && !this.spoken.has(idx + ':now')) { this.spoken.add(idx + ':now'); this.spoken.add(idx + ':soon'); return m.text; }
    if (d < 180 && d > 100 && !this.spoken.has(idx + ':soon')) { this.spoken.add(idx + ':soon'); return `En ${Math.round(d / 10) * 10} metros, ${lowerFirst(m.text)}`; }
    return null;
  }
}

const lowerFirst = (s) => s.charAt(0).toLowerCase() + s.slice(1);

export function speak(text) {
  try {
    if (!('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'es-CO';
    const v = speechSynthesis.getVoices().find((x) => /^es(-|_)CO/i.test(x.lang)) || speechSynthesis.getVoices().find((x) => /^es/i.test(x.lang));
    if (v) u.voice = v;
    u.rate = 1.0;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch (_) { /* sin voz */ }
}

export function fmtDist(m) {
  if (m < 1000) return `${Math.max(0, Math.round(m / 10) * 10)} m`;
  return `${(m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',')} km`;
}
export function fmtTime(sec) {
  const min = Math.max(1, Math.round(sec / 60));
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

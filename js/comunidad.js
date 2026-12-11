// CicloBogotá – lo que comparten los ciclistas: recorridos, atajos y el perfil de cada uno.
//   - Recorridos: de una ruta guardada se publica solo el tramo del medio, sin nombre, horario ni calles cercanas a la
//     salida, las paradas o la llegada (publicPart). Si a otra persona le queda de paso, la app se la recomienda (suggest).
//   - Atajos: el que los dibujó los publica con su alias. Los demás los ven «sin confirmar», y cuando dos personas más
//     dicen que sirven entran a las rutas de todos.
// Los datos viven en Firestore (js/cloud.js); aquí queda una copia para usarlos sin internet.
import { distM, proj, polyLen } from './graph.js';
import { fmtDist } from './nav.js';

const CONFIRMAN = 2;      // votos a favor (menos los que están en contra) para que un atajo entre a las rutas de todos
const RECHAZAN = 2;       // votos en contra (menos los que están a favor) para que algo deje de mostrarse
const DESTACA = 3;        // con tantos ciclistas, su recorrido sale de primero
const ESPERA = 6000;      // lo que se borra o se vota se envía a los pocos segundos, para poder deshacerlo
// Zona privada alrededor de cada salida, parada y llegada. El círculo no está centrado en el sitio (se corre al azar
// entre DESVIO[0] y DESVIO[1] m) y es siempre el mismo para el mismo sitio: así, ni juntando varias rutas de la misma
// persona se puede calcular dónde vive. El sitio queda siempre a más de 400 m (700 − 200 − 100) de lo que se publica.
const ZONA_M = 700, DESVIO = [80, 200], MISMO_SITIO = 100;
const MIN_RUTA = 1000;    // menos que esto no se comparte
const BOGOTA = [-74.25, 4.45, -73.98, 4.84];

let C = null;             // lo que comparte js/app.js
let atajos = new Map();   // atajos de todos, por id
let rutas = new Map();    // recorridos de todos, por id
let part = null;          // lo que se compartiría de la ruta que se está guardando
let waiting = null;       // qué seguía cuando la persona termine de entrar con Google
let graphKey = '';        // atajos de otros que ya están en el grafo

export function init(ctx) {
  C = ctx;
  const s = saved();
  atajos = new Map(s.atajos.map((x) => [x.id, x]));
  rutas = new Map(s.rutas.map((x) => [x.id, x]));
  graphKey = keyOf(graphShortcuts());
}
const saved = () => ({ ta: 0, tr: 0, atajos: [], rutas: [], ...C.store.get('cb.comNube', {}) });
const keep = (extra = {}) => C.store.set('cb.comNube', { ...saved(), atajos: [...atajos.values()], rutas: [...rutas.values()], ...extra });
const votes = () => C.store.get('cb.misVotos', {});
const uses = () => C.store.get('cb.atajosUso', {});
const queue = () => C.store.get('cb.comCola', []);
const google = () => C.cloud()?.user() || null;

// ------------------------------------------------------------------ Geometría
const num = (v) => { let s = ''; v = v < 0 ? ~(v << 1) : v << 1; while (v >= 32) { s += String.fromCharCode((32 | (v & 31)) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
// Línea como texto corto (formato "encoded polyline", 5 decimales ≈ 1 m)
export function encode(pts) {
  let out = '', px = 0, py = 0;
  for (const [lon, lat] of pts) { const x = Math.round(lon * 1e5), y = Math.round(lat * 1e5); out += num(y - py) + num(x - px); px = x; py = y; }
  return out;
}
// null si el texto está dañado o se sale de Bogotá (lo pudo escribir cualquiera)
export function decode(str) {
  const pts = [];
  let i = 0, x = 0, y = 0;
  const next = () => { let r = 0, s = 0, b; do { b = str.charCodeAt(i++) - 63; if (!(b >= 0 && b < 64) || s > 30) return NaN; r |= (b & 31) << s; s += 5; } while (b >= 32); return r & 1 ? ~(r >> 1) : r >> 1; };
  while (i < str.length) {
    y += next(); x += next();
    const p = [x / 1e5, y / 1e5];
    if (!(p[0] > BOGOTA[0] && p[0] < BOGOTA[2] && p[1] > BOGOTA[1] && p[1] < BOGOTA[3]) || pts.length > 3000) return null;
    pts.push(p);
  }
  return pts.length > 1 ? pts : null;
}
const lines = new Map();
function lineOf(x) {
  if (!lines.has(x.linea)) lines.set(x.linea, decode(x.linea || ''));
  return lines.get(x.linea);
}
function densify(pts, step) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], n = Math.max(1, Math.ceil(distM(a, b) / step));
    for (let k = 1; k <= n; k++) out.push([a[0] + (k / n) * (b[0] - a[0]), a[1] + (k / n) * (b[1] - a[1])]);
  }
  return out;
}
// Quita los puntos que no cambian la forma de la línea más de tol metros (Douglas-Peucker)
function simplify(pts, tol) {
  const xy = pts.map((p) => proj(p[0], p[1])), keepPt = new Uint8Array(pts.length), todo = [[0, pts.length - 1]];
  keepPt[0] = keepPt[pts.length - 1] = 1;
  while (todo.length) {
    const [a, b] = todo.pop(), [ax, ay] = xy[a], dx = xy[b][0] - ax, dy = xy[b][1] - ay, L2 = dx * dx + dy * dy;
    let best = tol, at = -1;
    for (let i = a + 1; i < b; i++) {
      const t = L2 ? Math.max(0, Math.min(1, ((xy[i][0] - ax) * dx + (xy[i][1] - ay) * dy) / L2)) : 0;
      const d = Math.hypot(xy[i][0] - ax - t * dx, xy[i][1] - ay - t * dy);
      if (d > best) { best = d; at = i; }
    }
    if (at > 0) { keepPt[at] = 1; todo.push([a, at], [at, b]); }
  }
  return pts.filter((_, i) => keepPt[i]);
}
// Función que dice a cuántos metros queda un punto de la línea (o Infinity si está a más de unos 80 m)
function nearTo(line) {
  const CELL = 80, g = new Map(), key = (a, b) => a * 100003 + b;
  for (const p of densify(line, 20)) {
    const [x, y] = proj(p[0], p[1]), k = key(Math.floor(x / CELL), Math.floor(y / CELL));
    if (g.has(k)) g.get(k).push(x, y); else g.set(k, [x, y]);
  }
  return (p) => {
    const [x, y] = proj(p[0], p[1]), cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    let d = Infinity;
    for (let a = cx - 1; a <= cx + 1; a++) for (let b = cy - 1; b <= cy + 1; b++) {
      const l = g.get(key(a, b));
      if (l) for (let i = 0; i < l.length; i += 2) d = Math.min(d, Math.hypot(l[i] - x, l[i + 1] - y));
    }
    return d;
  };
}
// Qué parte de la línea a va pegada a la b (0 a 1)
function cover(a, b, tol = 45) {
  const d = nearTo(b), s = densify(a, 40);
  return s.filter((p) => d(p) <= tol).length / s.length;
}

// ------------------------------------------------------------------ Compartir un recorrido sin revelar los sitios
function zoneOf(ll, extra) {
  const z = [...C.S.zonas, ...extra].find((k) => distM([k.lon, k.lat], ll) < MISMO_SITIO);
  if (z) return z;
  const a = Math.random() * 2 * Math.PI, d = DESVIO[0] + Math.random() * (DESVIO[1] - DESVIO[0]);
  const nz = { id: C.uid(), lon: ll[0], lat: ll[1], c: [ll[0] + (d * Math.cos(a)) / 111000, ll[1] + (d * Math.sin(a)) / 110600] };
  extra.push(nz);
  return nz;
}
// Tramo más largo de la ruta que queda fuera de las zonas privadas de todos sus sitios; null si es muy corto
export function publicPart(coords, places) {
  const nuevas = [], zs = places.map((p) => zoneOf(p, nuevas));
  const pts = densify(coords, 20);
  let best = null, a = -1;
  for (let i = 0; i <= pts.length; i++) {
    const ok = i < pts.length && zs.every((z) => distM(z.c, pts[i]) > ZONA_M);
    if (ok && a < 0) a = i;
    if (!ok && a >= 0) {
      const cut = pts.slice(a, i), len = cut.length > 1 ? polyLen(cut) : 0;
      if (!best || len > best.len) best = { cut, len };
      a = -1;
    }
  }
  if (!best || best.len < MIN_RUTA) return null;
  const line = simplify(best.cut, 8);
  return { line, linea: encode(line), largo: Math.round(best.len), nuevas };
}
// Casilla de "Guardar ruta"
export function shareRow() {
  part = null;
  if (!C.cloudOn() || C.S.selected === 'ciclistas') return '';
  return `<div id="cmShare">${shareInner()}</div>`;
}
function shareInner() {
  const { S } = C, sel = S.routes?.[S.selected];
  if (!sel) return '';
  part = publicPart(sel.coords, C.places());
  if (!part) return '<p class="small">👥 Esta ruta es muy corta para compartirla sin mostrar de dónde sales o a dónde llegas.</p>';
  if (!google()) return '<button class="link" data-act="cmlogin" data-id="ruta">👥 Entra con Google para compartir el recorrido con otros ciclistas</button>';
  return `<label class="cm-check"><input type="checkbox" id="cmCheck" data-act="cmcheck" ${C.store.get('cb.compartir', false) ? 'checked' : ''}>
    <span><b>Compartir el recorrido con otros ciclistas</b><small>Solo ${fmtDist(part.largo)} de ${fmtDist(sel.length)}: sin tu nombre ni tu horario, y sin las calles cerca de donde sales${S.stops.length ? ', paras' : ''} y llegas.</small></span></label>`;
}
const checked = () => !!C.$('cmCheck')?.checked;
// Resalta en el mapa lo que se compartiría
export function preview() {
  const on = part && checked();
  C.setGeo('compartir', on ? C.lineFC(part.line) : C.empty);
  if (on) C.fit(part.line);
}
export const sheetChanged = () => { if (!C.$('cmCheck')) C.setGeo('compartir', C.empty); };
// Al guardar una ruta: deja listo el tramo que se puede compartir y lo comparte si la casilla está marcada
export function onSave(trip) {
  if (!part) return false;
  const on = checked();
  if (C.$('cmCheck')) C.store.set('cb.compartir', on);
  if (part.nuevas.length) { C.S.zonas.push(...part.nuevas); C.saveZonas(); }
  trip.comp = { linea: part.linea, largo: part.largo };
  if (on) trip.comp.pend = true;
  part = null;
  return on;
}
// Se borra una ruta o un atajo que estaba publicado: también se quita para los demás (si no se deshace)
export function deleting(x) {
  if (x?.comp?.id) enqueue({ op: 'quitar', col: 'rutas', id: x.comp.id });
  if (x?.nid) enqueue({ op: 'quitar', col: 'atajos', id: x.nid });
}

// ------------------------------------------------------------------ Nube
function enqueue(q) {
  C.store.set('cb.comCola', [...queue().filter((k) => !(k.col === q.col && k.id === q.id)), { ...q, t: Date.now() }]);
  setTimeout(sendQueue, ESPERA + 500);
}
const unqueue = (col, id) => C.store.set('cb.comCola', queue().filter((k) => !(k.col === col && k.id === id)));
const denied = (e) => e?.code === 'permission-denied' || e?.code === 'not-found';
// Uno que la nube no acepta no frena a los demás
const refused = (e) => { if (!denied(e)) throw e; console.warn('comunidad', e); return false; };
let sending = false;
async function sendQueue() {
  const cl = C.cloud(), { S } = C;
  if (!cl || sending) return;
  sending = true;
  let changed = false;
  try {
    for (const q of queue()) {
      if (Date.now() - q.t < ESPERA) continue;
      if (q.op === 'voto' && !google()) continue; // se envía cuando vuelva a entrar
      if (q.op === 'voto') await cl.voteShared(q.col, q.id, q.yes).catch((e) => { if (!denied(e)) throw e; });
      else if (q.op === 'quitar') {
        const undone = S.trips.some((t) => t.comp?.id === q.id) || S.shortcuts.some((s) => s.nid === q.id);
        if (!undone) {
          if (!google()) continue; // solo lo puede quitar quien lo publicó: se espera a que vuelva a entrar
          await cl.removeShared(q.col, q.id).catch((e) => { if (!denied(e)) throw e; });
          (q.col === 'rutas' ? rutas : atajos).delete(q.id);
        }
      }
      unqueue(q.col, q.id);
    }
    if (!google()) return;
    // El id se guarda antes de enviar: si se cae el internet a mitad de camino, al reintentar no queda publicado dos veces
    for (const t of S.trips.filter((k) => k.comp?.pend)) {
      if (!t.comp.id) { t.comp.id = 'v' + C.uid(); t.updated = C.nowIso(); C.saveTrips(); }
      const { id, linea, largo } = t.comp;
      if (!await cl.publishRuta(id, linea, largo).then(() => true, refused)) continue;
      if (t.comp?.id !== id || !t.comp.pend) continue; // dejó de compartirla mientras se enviaba
      t.comp = { linea, largo, id, pub: true };
      t.updated = C.nowIso(); C.saveTrips();
      changed = true;
    }
    for (const s of S.shortcuts.filter((k) => k.pend)) {
      if (!s.nid) { s.nid = 'a' + C.uid(); s.updated = C.nowIso(); C.saveShortcuts(); }
      const id = s.nid, linea = encode(s.coords);
      if (!await cl.publishAtajo(id, { linea, nombre: (s.name || 'Atajo').slice(0, 40), nota: (s.note || '').slice(0, 120), autor: alias() }).then(() => true, refused)) continue;
      if (s.nid !== id || !s.pend) continue;
      Object.assign(s, { pub: true, updated: C.nowIso() }); delete s.pend; C.saveShortcuts();
      changed = true;
      atajos.set(id, { id, linea, nombre: s.name, nota: s.note || '', autor: alias(), si: 0, no: 0 });
      C.toast('Atajo publicado: ya lo ven los demás ciclistas. ¡Gracias!', 4500);
    }
  } catch (e) { console.warn('comunidad', e); } finally { sending = false; keep(); if (changed) C.perfilChanged(); }
}
let syncing = false;
// Envía lo pendiente y trae lo nuevo de los demás
export async function syncCloud() {
  const cl = C.cloud();
  if (!cl || syncing) return;
  syncing = true;
  try {
    await sendQueue();
    const s = saved(), t = { atajos: s.ta, rutas: s.tr };
    for (const [col, m] of [['atajos', atajos], ['rutas', rutas]]) {
      for (const d of await cl.loadShared(col, t[col])) {
        t[col] = Math.max(t[col], d.cambio);
        if (d.borrado) m.delete(d.id); else m.set(d.id, d);
      }
    }
    keep({ ta: t.atajos, tr: t.rutas });
    refresh();
  } catch (e) { console.warn('comunidad', e); } finally { syncing = false; }
}
// La persona acaba de entrar con Google
export function onUser() {
  const f = waiting;
  waiting = null;
  syncCloud();
  f?.();
}
// Voto sobre un atajo o un recorrido. Se cuenta de una vez aquí, y se envía a los pocos segundos
function vote(col, id, yes) {
  if (!google()) return;
  const d = (col === 'rutas' ? rutas : atajos).get(id);
  if (!d || id in votes()) return;
  C.store.set('cb.misVotos', { ...votes(), [id]: yes });
  d[yes ? 'si' : 'no']++;
  enqueue({ op: 'voto', col, id, yes });
  keep();
}
function unvote(col, id) {
  const v = votes(), d = (col === 'rutas' ? rutas : atajos).get(id);
  if (!(id in v) || !queue().some((q) => q.op === 'voto' && q.id === id)) return; // ya se envió
  if (d) d[v[id] ? 'si' : 'no']--;
  delete v[id];
  C.store.set('cb.misVotos', v);
  unqueue(col, id);
  keep();
}

// ------------------------------------------------------------------ Atajos de otros ciclistas
const alias = () => (C.S.perfil.alias || '').slice(0, 24);
const mineSc = (id) => C.S.shortcuts.some((s) => s.nid === id);
const confirmed = (d) => (d.si || 0) - (d.no || 0) >= CONFIRMAN;
const rejected = (d) => (d.no || 0) - (d.si || 0) >= RECHAZAN;
const visible = (d) => !mineSc(d.id) && !rejected(d) && votes()[d.id] !== false && !!lineOf(d);
// Entra a mis rutas si ya está confirmado o si lo escogí yo
const inUse = (d) => uses()[d.id] ?? confirmed(d);
export function graphShortcuts() {
  return [...atajos.values()].filter((d) => visible(d) && inUse(d)).map((d) => ({ id: d.id, name: d.nombre, coords: lineOf(d) }));
}
const keyOf = (list) => list.map((s) => s.id).sort().join();
export function refresh() {
  if (C.busy()) return; // navegando, ajustando o dibujando: se actualiza al terminar
  const list = graphShortcuts(), k = keyOf(list), on = new Set(list.map((s) => s.id));
  C.setGeo('comAtajos', { type: 'FeatureCollection', features: [...atajos.values()].filter(visible).map((d) => ({ type: 'Feature',
    properties: { id: d.id, on: on.has(d.id) ? 1 : 0 }, geometry: { type: 'LineString', coordinates: lineOf(d) } })) });
  if (k !== graphKey) { graphKey = k; C.regraph(); }
}
export function addLayers(before) {
  const { map } = C, W = ['interpolate', ['linear'], ['zoom'], 12, 1.4, 16, 4, 18, 6];
  // Los confirmados ya los dibuja la red (puntos verdes); los demás van en gris, como los talleres sin confirmar
  map.addLayer({ id: 'com-atajo', type: 'line', source: 'comAtajos', minzoom: 12, filter: ['==', ['get', 'on'], 0], layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#78716c', 'line-width': W, 'line-dasharray': [0, 1.8] } }, before);
  map.addLayer({ id: 'com-atajo-hit', type: 'line', source: 'comAtajos', minzoom: 12, paint: { 'line-color': '#000', 'line-opacity': 0, 'line-width': 20 } }, before);
}
export function updateVisibility() {
  for (const id of ['com-atajo', 'com-atajo-hit']) if (C.map.getLayer(id)) C.map.setLayoutProperty(id, 'visibility', C.$('lyrBike').checked ? 'visible' : 'none');
}
export function hit(pt) {
  if (!C.map.getLayer('com-atajo-hit')) return null;
  const f = C.map.queryRenderedFeatures([[pt.x - 8, pt.y - 8], [pt.x + 8, pt.y + 8]], { layers: ['com-atajo-hit'] })[0];
  return f ? atajos.get(f.properties.id) || null : null;
}
const people = (n) => `${n} ciclista${n === 1 ? '' : 's'}`;
export function showAtajo(d) {
  const { esc } = C, line = lineOf(d), id = esc(d.id), v = votes()[d.id];
  if (!line) return;
  const left = CONFIRMAN - ((d.si || 0) - (d.no || 0));
  const rows = [
    confirmed(d) ? `✓ Les sirvió a ${people(d.si)}: ya lo usan las rutas de todos` : `⏳ Sin confirmar: falta${left === 1 ? '' : 'n'} ${left} para que lo usen las rutas de todos`,
    d.no ? `👎 ${people(d.no)} dice${d.no === 1 ? '' : 'n'} que no sirve` : '', d.nota ? `📝 ${esc(d.nota)}` : '', '🐢 Ve despacio: el peatón tiene prioridad'].filter(Boolean);
  const on = inUse(d);
  C.showSheet(`<div class="place sv-place"><div class="sv-kind">✏️ Atajo de ${d.autor ? esc(d.autor) : 'un ciclista'}</div>
    <div><div class="title">${esc(d.nombre || 'Atajo')}</div><div class="sub">${fmtDist(polyLen(line))} · ${esc(C.nearbyLabel(line[0]))}</div></div>
    <ul class="sv-rows">${rows.map((r) => `<li>${r}</li>`).join('')}</ul>
    <div class="row"><button class="${on ? 'btn-secondary' : 'btn-primary'}" data-act="cmuse" data-id="${id}">${on ? 'No usarlo en mis rutas' : 'Usarlo en mis rutas'}</button></div>
    ${v === undefined && !google() ? `<div class="sv-ask-row"><b>¿Este atajo sirve?</b>${C.googleBtn('cmlogin', 'at:' + d.id, 'Entra para responder')}</div>`
      : v === undefined ? `<div class="sv-ask-row"><b>¿Este atajo sirve?</b><button class="btn-secondary" data-act="cmyes" data-id="${id}">👍 Sí</button><button class="btn-secondary" data-act="cmno" data-id="${id}">👎 No</button></div>`
      : '<p class="small sv-src">👍 Ya dijiste que sirve. ¡Gracias!</p>'}</div>`);
}
function answerAtajo(d, yes) {
  vote('atajos', d.id, yes);
  refresh();
  if (C.$('sheet').dataset.view === '' && !C.$('sheet').classList.contains('hidden')) { if (yes) showAtajo(d); else { C.hideSheet(); C.restoreSheet(); } }
  C.toast(yes ? '¡Gracias! Tu voto ayuda a los demás' : 'Gracias por avisar: ya no lo verás en tu mapa', 5000, { label: 'Deshacer', fn: () => { unvote('atajos', d.id); refresh(); C.hideSheet(); C.restoreSheet(); } });
}
// Publicar un atajo propio
export function showPublish(sc) {
  const { esc } = C, id = esc(sc.id), u = google();
  const done = sc.pub || sc.pend;
  C.showSheet(`<div class="place"><div class="title">${done ? 'Compartir atajo' : '¿Lo compartimos con todos?'}</div>
    <div class="sub">${done ? `«${esc(sc.name)}» · ${esc(scState(sc))}.` : `«${esc(sc.name)}» ya funciona en tus rutas. Si lo publicas, los demás lo ven en el mapa como «sin confirmar», y cuando otros ${CONFIRMAN} ciclistas digan que sirve entra a las rutas de todos.`}</div>
    ${!done && u ? `<label class="form-label" for="cmAlias">Tu alias, para que sepan quién lo hizo</label><input id="cmAlias" class="input" maxlength="24" placeholder="p. ej. Capi del pedal" value="${esc(alias())}">` : ''}
    <div class="row">${done ? '' : u ? `<button class="btn-primary" data-act="cmpub" data-id="${id}">Publicar</button>` : C.googleBtn('cmlogin', sc.id, 'Entrar y publicar')}
      <button class="btn-secondary" data-act="sctext" data-id="${id}">Enviar por otra app</button></div>
    <button class="link" data-act="closesheet">${done ? 'Cerrar' : 'Ahora no'}</button></div>`);
}
export function scState(s) {
  if (s.pend) return google() ? 'se publica cuando haya internet' : 'se publica cuando entres con Google';
  if (!s.pub) return '';
  const d = atajos.get(s.nid);
  if (!d) return 'publicado';
  if (rejected(d)) return `retirado: a ${people(d.no)} no le${d.no === 1 ? '' : 's'} sirvió`;
  return confirmed(d) ? `✓ confirmado por ${people(d.si)}` : `publicado · ${Math.max(0, (d.si || 0) - (d.no || 0))} de ${CONFIRMAN} confirmaciones`;
}

// ------------------------------------------------------------------ Recomendar el recorrido de otro ciclista
const mineRoute = (id) => C.S.trips.some((t) => t.comp?.id === id);
// Recorridos de otros que van de cerca de o hacia cerca de d
function matches(o, d) {
  const direct = distM(o, d), out = [];
  if (direct < 1500) return out;
  const reach = Math.max(1000, Math.min(2500, 0.35 * direct)), v = votes();
  for (const q of rutas.values()) {
    if (rejected(q) || v[q.id] === false || mineRoute(q.id)) continue;
    const P = lineOf(q);
    if (!P) continue;
    const pts = densify(P, 40);
    let i = -1, j = -1, di = reach, dj = reach;
    pts.forEach((p, k) => { const a = distM(p, o), b = distM(p, d); if (a < di) { di = a; i = k; } if (b < dj) { dj = b; j = k; } });
    if (i < 0 || j <= i) continue; // no pasa cerca o va en el otro sentido
    const cut = pts.slice(i, j + 1), len = polyLen(cut);
    if (len < Math.max(800, 0.4 * direct) || len > 1.8 * distM(pts[i], pts[j]) + 500) continue;
    out.push({ q, cut, score: len - di - dj + 300 * ((q.si || 0) - (q.no || 0)) });
  }
  return out.sort((a, b) => b.score - a.score);
}
// Ruta que sigue el recorrido cut: agrega puntos de paso donde la ruta se aparta de él
function follow(cut, plan) {
  const at = [];
  let r = null;
  for (let k = 0; k <= 8; k++) {
    r = plan(at.map((i) => cut[i]));
    if (!r) return null;
    const d = nearTo(r.coords);
    let run = null, a = -1;
    for (let i = 0; i <= cut.length; i++) {
      const off = i < cut.length && d(cut[i]) > 60;
      if (off && a < 0) a = i;
      if (!off && a >= 0) { if (!run || i - a > run[1] - run[0]) run = [a, i]; a = -1; }
    }
    if (!run || run[1] - run[0] < 5 || k === 8) break;
    const mid = (run[0] + run[1]) >> 1;
    if (at.includes(mid)) break;
    at.push(mid); at.sort((x, y) => x - y);
  }
  return { r, vias: at.map((i) => cut[i].map((c) => +c.toFixed(6))) };
}
/**
 * Busca un recorrido compartido que sirva para ir de o a d. R = rutas ya calculadas, plan(vias) calcula una ruta por esos
 * puntos. Devuelve { route } (una ruta nueva), { same: clave } (la recomendada ya va por donde otros pasan) o null.
 */
export function suggest(o, d, R, plan) {
  const ms = matches(o, d), base = R.segura;
  if (!ms.length) return null;
  const count = (r) => {
    const q = ms.filter((m) => cover(m.cut, r.coords) >= 0.8).map((m) => m.q);
    return { ids: q.map((k) => k.id), n: q.length, si: q.reduce((s, k) => s + (k.si || 0), 0), no: q.reduce((s, k) => s + (k.no || 0), 0) };
  };
  for (const g of R.groups) { const c = count(R[g.key]); if (c.n) return { same: g.key, com: c }; }
  for (const m of ms.slice(0, 3)) {
    const f = follow(m.cut, plan);
    if (!f || cover(m.cut, f.r.coords) < 0.8) continue;
    if (f.r.time > 1.3 * base.time + 180 || f.r.length > 1.35 * base.length + 300 || C.loopOf(f.r) > C.loopOf(base) + 200) continue;
    const com = count(f.r);
    return { route: Object.assign(f.r, { vias: f.vias, com }), top: com.si - com.no >= DESTACA || com.n >= DESTACA };
  }
  return null;
}
export const comTitle = (r) => ((r.com?.n || 1) > 1 ? `👥 La usan ${r.com.n} ciclistas` : '👥 De otro ciclista');
export const comNote = (r) => `<div class="good com">👥 ${(r.com?.n || 1) > 1 ? 'Otros ciclistas guardaron' : 'Otro ciclista guardó'} este recorrido. Míralo antes de salir y ajústalo si algún tramo no te da confianza. <button class="link" data-act="cmbad">👎 No sirve</button></div>`;
function badRoute() {
  const r = C.S.routes?.ciclistas;
  if (!r) return;
  const ids = (r.com?.ids || []).slice(0, 3);
  ids.forEach((id) => vote('rutas', id, false));
  C.dropCom();
  C.toast('Gracias por avisar: ya no te la recomendamos', 5000, { label: 'Deshacer', fn: () => { ids.forEach((id) => unvote('rutas', id)); C.recompute(); } });
}

// ------------------------------------------------------------------ Al terminar el recorrido: ¿sirvió?
let ride = null, askBox = null, askTimer = null;
export function rideStart(route, key) { ride = { com: key === 'ciclistas' ? route.com : null, passed: new Map() }; hideAsk(); }
export function rideTick(me) {
  if (!ride || !me || me.acc > 40 || !google()) return;
  for (const d of atajos.values()) {
    if (ride.passed.has(d.id) || !visible(d) || d.id in votes()) continue;
    const l = lineOf(d), mid = l[l.length >> 1];
    if (distM(me.ll, mid) < 25) ride.passed.set(d.id, d);
  }
}
// Devuelve true si va a preguntar algo (para no hacer dos preguntas a la vez)
export function rideEnd(ms, most) {
  const r = ride;
  ride = null;
  if (!r || !C.cloudOn() || !google()) return false; // solo se le pregunta a quien entró con Google
  const v = votes(), ids = (r.com?.ids || []).filter((id) => !(id in v)).slice(0, 3);
  const q = ids.length && most ? { ico: '👥', t: '¿Te sirvió el recorrido de otros ciclistas?', s: 'Tu respuesta decide si se lo recomendamos a otros', fn: (yes) => { ids.forEach((id) => vote('rutas', id, yes)); C.toast('¡Gracias!', 2500); } }
    : r.passed.size ? (([d]) => ({ ico: '✏️', t: `¿Sirve el atajo «${d.nombre}»?`, s: d.autor ? `De ${d.autor}` : 'Pasaste por ahí', fn: (yes) => answerAtajo(d, yes) }))([...r.passed.values()]) : null;
  setTimeout(() => { if (!C.busy()) { refresh(); if (q) ask(q); } }, ms);
  return !!q;
}
function hideAsk() { clearTimeout(askTimer); askBox?.classList.add('hidden'); }
function ask(q) {
  const { esc } = C;
  if (!askBox) {
    askBox = document.createElement('div');
    askBox.className = 'sv-ask hidden';
    askBox.setAttribute('role', 'dialog');
    document.body.appendChild(askBox);
  }
  askBox.setAttribute('aria-label', q.t);
  askBox.innerHTML = `<div class="q"><span class="ico">${q.ico}</span><div><b>${esc(q.t)}</b><small>${esc(q.s)}</small></div></div>
    <div class="a"><button class="btn-primary" data-a="si">👍 Sí</button><button class="btn-secondary" data-a="no">👎 No</button><button class="link" data-a="nose">No sé</button></div>`;
  askBox.onclick = (ev) => {
    const a = ev.target.closest('button')?.dataset.a;
    if (!a) return;
    hideAsk();
    if (a !== 'nose') q.fn(a === 'si');
  };
  askBox.classList.remove('hidden');
  clearTimeout(askTimer);
  askTimer = setTimeout(hideAsk, 30000);
}

// ------------------------------------------------------------------ Mi perfil
export function showProfile() {
  const { S, esc } = C, u = google();
  if (!u) {
    C.showSheet(`<div class="place"><div class="title">Mi perfil</div>
      <div class="sub">Con tu cuenta de Google tus lugares y rutas quedan guardados en la nube, publicas atajos con tu alias y compartes recorridos con otros ciclistas.</div>
      <div class="row">${C.googleBtn('cmlogin', 'perfil', 'Entrar con Google')}<button class="btn-secondary" data-act="cmsaved">Ahora no</button></div></div>`);
    return;
  }
  const pubSc = S.shortcuts.filter((s) => s.pub), pubTr = S.trips.filter((t) => t.comp?.pub);
  const thanks = [...pubSc.map((s) => atajos.get(s.nid)), ...pubTr.map((t) => rutas.get(t.comp.id))].reduce((n, d) => n + (d?.si || 0), 0);
  const stat = (n, t) => `<div><b>${n}</b><span>${t}</span></div>`;
  const scs = S.shortcuts.map((s) => `<li><button class="main" data-act="showsc" data-id="${esc(s.id)}"><span class="ico">✏️</span><span class="txt"><div class="t">${esc(s.name)}</div><div class="s">${esc(scState(s) || 'solo en tus rutas')}</div></span></button>
    ${s.pub || s.pend ? `<button class="mini" data-act="cmunpub" data-id="${esc(s.id)}">Quitar</button>` : `<button class="mini" data-act="cmask" data-id="${esc(s.id)}">Publicar</button>`}</li>`).join('');
  const trs = S.trips.filter((t) => t.comp?.linea).map((t) => {
    const si = rutas.get(t.comp.id)?.si || 0;
    const st = t.comp.pend ? 'se comparte cuando haya internet' : t.comp.pub ? `compartida (${fmtDist(t.comp.largo)})${si ? ` · les sirvió a ${people(si)}` : ''}` : 'solo la ves tú';
    return `<li><button class="main" data-act="opentrip" data-id="${esc(t.id)}"><span class="ico">🗺️</span><span class="txt"><div class="t">${esc(t.name)}</div><div class="s">${esc(st)}</div></span></button>
      ${t.comp.pub || t.comp.pend ? `<button class="mini" data-act="cmunshare" data-id="${esc(t.id)}">Quitar</button>` : `<button class="mini" data-act="cmshare" data-id="${esc(t.id)}">Compartir</button>`}</li>`;
  }).join('');
  C.showSheet(`<div class="sheet-head"><h3>Mi perfil</h3><button class="link" data-act="cmsaved">‹ Guardados</button></div>
    <div class="cloud on"><div class="txt"><b>${esc(u.displayName || u.providerData?.[0]?.displayName || 'Tu cuenta')}</b><small>${esc(S.syncState || 'Guardado en tu cuenta')}</small></div><button class="mini" data-act="signout">Salir</button></div>
    <label class="form-label" for="cmAlias">Tu alias</label>
    <div class="cm-alias"><input id="cmAlias" class="input" maxlength="24" placeholder="p. ej. Capi del pedal" value="${esc(alias())}"><button class="btn-secondary" data-act="cmalias">Guardar</button></div>
    <p class="small">Sale en los atajos que publicas. Tu nombre y tu correo no los ve nadie más.</p>
    <div class="cm-stats">${stat(pubSc.length, pubSc.length === 1 ? 'atajo publicado' : 'atajos publicados')}${stat(pubTr.length, pubTr.length === 1 ? 'ruta compartida' : 'rutas compartidas')}${stat(thanks, thanks === 1 ? 'voto a favor' : 'votos a favor')}</div>
    <h4>Mis atajos</h4>${scs ? `<ul class="list">${scs}</ul>` : '<p class="empty">Dibuja un cruce por un parque o andén y publícalo con tu alias.</p>'}
    <h4>Mis rutas</h4>${trs ? `<ul class="list">${trs}</ul>` : '<p class="empty">Al guardar una ruta puedes compartir su recorrido con otros ciclistas.</p>'}
    <p class="small">🔒 De una ruta compartida nadie ve tu alias, tu horario ni las calles a menos de 400 m de donde sales, paras o llegas.</p>${C.reportsHtml()}
    <div class="sheet-actions"><button class="btn-secondary" data-act="draw">✏️ Dibujar un atajo</button><button class="btn-secondary" data-act="closesheet">Cerrar</button></div>`, 'perfil');
}
// Guarda el alias escrito; si cambió, también se corrige en los atajos ya publicados
function saveAlias() {
  const i = C.$('cmAlias');
  if (!i) return;
  const v = i.value.replace(/[<>\n\r]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
  i.value = v;
  if (v === alias()) return;
  C.S.perfil = { alias: v, updated: C.nowIso() };
  C.savePerfil();
  for (const s of C.S.shortcuts) if (s.pub) C.cloud()?.editAtajo(s.nid, { autor: v }).catch((e) => console.warn('alias', e));
}

// ------------------------------------------------------------------ Botones de las hojas (data-act); devuelve true si era suyo
export function act(name, id) {
  const { S } = C, sc = () => S.shortcuts.find((s) => s.id === id), trip = () => S.trips.find((t) => t.id === id), at = () => atajos.get(id);
  const redo = () => { if (C.$('sheet').dataset.view === 'perfil') showProfile(); };
  if (name === 'cmperfil') showProfile();
  else if (name === 'cmsaved') { saveAlias(); C.showSavedSheet(); }
  else if (name === 'cmalias') { saveAlias(); C.toast(alias() ? `Ahora eres «${alias()}»` : 'Tus atajos saldrán sin alias'); }
  else if (name === 'cmlogin') {
    if (!C.cloud()) { C.toast('Sin conexión: intenta de nuevo cuando tengas internet'); return true; }
    waiting = id === 'perfil' ? showProfile : id === 'bad' ? badRoute : id.startsWith('at:') ? () => { const d = atajos.get(id.slice(3)); if (d) showAtajo(d); } : id === 'ruta' ? () => { const b = C.$('cmShare'); if (b) { b.innerHTML = shareInner(); preview(); } } : () => { const s = sc(); if (s) showPublish(s); };
    const f = waiting;
    C.cloud().signIn().then((ok) => { if (!ok && waiting === f) waiting = null; });
  } else if (name === 'cmcheck') preview();
  else if (name === 'cmask') { const s = sc(); if (s) showPublish(s); }
  else if (name === 'cmpub') { const s = sc(); if (s) { saveAlias(); s.pend = true; s.updated = C.nowIso(); C.saveShortcuts(); C.hideSheet(); C.restoreSheet(); sendQueue().then(() => { if (s.pend) C.toast('Se publicará cuando haya internet', 4000); }); } }
  else if (name === 'cmunpub') { const s = sc(); if (s) { if (s.nid) enqueue({ op: 'quitar', col: 'atajos', id: s.nid }); delete s.pub; delete s.pend; delete s.nid; s.updated = C.nowIso(); C.saveShortcuts(); C.toast('El atajo ya no lo verán los demás; sigue en tus rutas', 3500); redo(); } }
  else if (name === 'cmshare') { const t = trip(); if (t?.comp) { t.comp.pend = true; t.updated = C.nowIso(); C.saveTrips(); redo(); sendQueue(); C.toast('Compartida sin tu salida ni tu llegada. ¡Gracias!', 3500); } }
  else if (name === 'cmunshare') { const t = trip(); if (t?.comp) { if (t.comp.id) enqueue({ op: 'quitar', col: 'rutas', id: t.comp.id }); t.comp = { linea: t.comp.linea, largo: t.comp.largo }; t.updated = C.nowIso(); C.saveTrips(); C.toast('Ya no la compartes: solo la ves tú', 3500); redo(); } }
  else if (name === 'cmuse') { const d = at(); if (d) { const on = !inUse(d); C.store.set('cb.atajosUso', { ...uses(), [d.id]: on }); refresh(); showAtajo(d); C.toast(on ? 'Tus rutas lo usarán cuando les quede de paso' : 'Tus rutas ya no lo usan', 3000); } }
  else if (name === 'cmyes') { const d = at(); if (d) answerAtajo(d, true); }
  else if (name === 'cmno') { const d = at(); if (d) answerAtajo(d, false); }
  else if (name === 'cmbad') { if (google()) badRoute(); else act('cmlogin', 'bad'); }
  else return false;
  return true;
}
// Después de guardar una ruta con la casilla marcada
export const flush = () => sendQueue();

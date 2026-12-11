// CicloBogotá – cicloparqueaderos, talleres y mecánicos de la calle.
// Los datos oficiales vienen en data/servicios.json (pipeline/servicios.py). Además, cada ciclista puede reportar
// los mecánicos que se hacen en la calle, talleres y cicloparqueaderos, y confirmar si siguen ahí. Verlos es libre;
// publicar, confirmar o decir que ya no está pide entrar con Google (js/cloud.js). Sin cuenta, lo que se reporta
// queda solo en el celular. Lo que nadie confirma se va borrando solo. Sin Firebase los reportes quedan en el
// celular y se pueden proponer por GitHub o enviar por otra app.
import { distM } from './graph.js';
import { fmtDist } from './nav.js';

export const TIPOS = {
  mecanico: { ico: '🔧', label: 'Mecánico de la calle' },
  taller: { ico: '🏪', label: 'Taller o tienda de bicicletas' },
  aire: { ico: '💨', label: 'Bomba de aire' },
  parq: { ico: '🅿️', label: 'Cicloparqueadero' },
};
const REPORTABLE = { mecanico: 'Mecánico de la calle', taller: 'Taller', aire: 'Bomba de aire', parq: 'Cicloparqueadero' };
const SERV = { pinchazos: 'Pinchazos', aire: 'Aire', frenos: 'Frenos y cambios', repuestos: 'Repuestos' };
const SERV_PARQ = { gratis: 'Gratis', vigilado: 'Vigilado', cubierto: 'Bajo techo' };
const servOf = (x) => list(x.tipo === 'parq' ? SERV_PARQ : SERV, x.serv);
const DIAS = { semana: 'Lunes a viernes', sabado: 'Sábados', domingo: 'Domingos y festivos' };
const DIAS_CORTO = { semana: 'Lun a vie', sabado: 'Sábado', domingo: 'Dom. y festivos' };
const HORAS = { manana: 'Mañana', tarde: 'Tarde', noche: 'Noche' };
const LAYERS = ['sv-parq', 'sv-taller'];
const APP_URL = 'https://nicosote063.github.io/ciclobogota/';
// Días sin que nadie confirme que sigue ahí: primero sale en gris y después deja de mostrarse
const DIA = 864e5;
const PLAZO = { mecanico: { gris: 60, fin: 120 }, fijo: { gris: 180, fin: 365 } };
const NIEGAN = 2; // personas seguidas que dicen "ya no está" para quitarlo
const INICIO = Date.parse('2026-12-12'); // desde cuándo se pueden confirmar: antes de eso no corre el plazo de los del mapa
const REPREGUNTA = 14 * DIA; // no se le vuelve a preguntar a la misma persona por el mismo taller antes de esto

let C = null;            // lo que comparte js/app.js: S, map, $, esc, toast, showSheet…
let official = [];       // datos de servicios.json
let docs = new Map();    // reportes y confirmaciones de todos (Firestore), por id
let items = new Map();   // todo lo visible, por id
let draft = null;        // reporte que se está llenando
let waiting = null;      // qué seguía cuando la persona termine de entrar con Google
let meta = null;
// Lo que la persona quitó de su mapa: id -> cuándo (vuelve a salir si después alguien confirma que sigue ahí)
function hidden() {
  const h = C.store.get('cb.ocultos', {});
  return Array.isArray(h) ? Object.fromEntries(h.map((id) => [id, Date.now()])) : h;
}

export function init(ctx) { C = ctx; }
// Lo que reportan los ciclistas (y no los cicloparqueaderos oficiales) se confirma y vence
const vivo = (x) => x.tipo !== 'parq' || x.src === 'n' || x.src === 'yo';
const signed = () => !!C.cloud()?.user();
export const sources = () => meta;

// ------------------------------------------------------------------ Datos
export async function load() {
  try {
    const d = await fetch('data/servicios.json', { cache: 'no-cache' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); });
    meta = { fuentes: d.fuentes, parq: d.parq.length, talleres: d.talleres.length };
    official = [
      ...d.parq.map(([lon, lat, n, dir, h, cupos, sello, priv, src]) => ({ id: `p${lon},${lat}`, tipo: 'parq', lon, lat, n, d: dir, h, cupos, sello, priv, src })),
      ...d.talleres.filter((t) => TIPOS[t.tipo]).map((t) => ({ ...t, src: t.com ? 'c' : 'o' })),
    ];
  } catch (e) { console.warn('servicios', e); }
  refresh();
}
// Un reporte (mío o de otro ciclista) con la misma forma que los datos oficiales
const fromReport = (r, src) => ({ id: r.id, tipo: r.tipo, lon: r.lon, lat: r.lat, n: r.nombre, serv: r.serv, dias: r.dias, horas: r.horas, src,
  t: src === 'yo' ? Date.parse(r.updated || r.created) || 0 : 0 });
// Qué tan vigente está un taller: última vez que se supo de él, si otros lo confirman y si ya no se debe mostrar
function estado(x) {
  const d = docs.get(x.id), now = Date.now(), p = PLAZO[x.tipo === 'mecanico' ? 'mecanico' : 'fijo'];
  const visto = Math.max(d?.visto || 0, Date.parse(x.f || x.agregado || '') || x.t || 0);
  const e = { visto, si: d?.si || 0, no: d?.no || 0, gris: false, fuera: false };
  if (!C.cloudOn()) return e; // sin Firebase nadie puede confirmar: no se marca ni se borra nada
  e.gris = now - visto > p.gris * DIA;
  const desde = x.src === 'n' ? visto : Math.max(visto, INICIO);
  e.fuera = x.src !== 'yo' && (!!d?.borrado || e.no >= NIEGAN || now - desde > p.fin * DIA);
  return e;
}
export function refresh() {
  items = new Map();
  const off = hidden(), mine = new Set(C.S.reports.map((r) => r.id));
  const add = (x) => {
    if (vivo(x) && (x.est = estado(x)).fuera) return;
    if (off[x.id] && x.src !== 'yo' && !(docs.get(x.id)?.visto > off[x.id])) return;
    items.set(x.id, x);
  };
  official.forEach(add);
  for (const d of docs.values()) if (!d.base && TIPOS[d.tipo] && !mine.has(d.id)) add(fromReport(d, 'n'));
  for (const r of C.S.reports) add(fromReport(r, 'yo'));
  const fc = (list) => ({ type: 'FeatureCollection', features: list.map((x) => ({ type: 'Feature',
    properties: { id: x.id, icon: iconOf(x), k: x.priv ? 2 : x.sello ? 0 : 1 }, geometry: { type: 'Point', coordinates: [x.lon, x.lat] } })) });
  const all = [...items.values()];
  C.setGeo('parq', fc(all.filter((x) => x.tipo === 'parq')));
  C.setGeo('talleres', fc(all.filter((x) => x.tipo !== 'parq')));
}
const iconOf = (x) => (x.tipo === 'parq' ? (x.est?.gris ? 'sv-p-gris' : x.priv ? 'sv-p-priv' : x.sello ? 'sv-p-sello' : 'sv-p') : 'sv-' + x.tipo + (x.est?.gris ? '-gris' : ''));
function near(ll, filter, n, max = Infinity) {
  return [...items.values()].filter(filter).map((x) => ({ x, d: distM(ll, [x.lon, x.lat]) })).filter((o) => o.d <= max).sort((a, b) => a.d - b.d).slice(0, n);
}
const isRepair = (x) => x.tipo !== 'parq' && !x.venta;
const isPublicParq = (x) => x.tipo === 'parq' && !x.priv;

// ------------------------------------------------------------------ Mapa
const WRENCH = 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z';
function iconImage(bg, fg, border, kind) {
  const n = 56, c = document.createElement('canvas');
  c.width = c.height = n;
  const x = c.getContext('2d');
  x.fillStyle = bg; x.strokeStyle = border; x.lineWidth = 4;
  x.beginPath();
  if (kind === 'P') x.roundRect(6, 6, n - 12, n - 12, 10); else x.arc(n / 2, n / 2, n / 2 - 5, 0, 7);
  x.fill(); x.stroke();
  x.fillStyle = x.strokeStyle = fg;
  if (kind === 'llave') {
    x.translate(n / 2, n / 2); x.scale(1.25, 1.25); x.translate(-12, -12);
    x.fill(new Path2D(WRENCH));
  } else {
    x.font = `800 ${kind === 'P' ? 34 : 17}px system-ui, sans-serif`;
    x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText(kind, n / 2, n / 2 + 2);
  }
  return x.getImageData(0, 0, n, n);
}
const ICONS = {
  'sv-p': ['#0369a1', '#fff', '#fff', 'P'], 'sv-p-sello': ['#0369a1', '#fff', '#fbbf24', 'P'], 'sv-p-priv': ['#94a3b8', '#fff', '#fff', 'P'],
  'sv-mecanico': ['#facc15', '#1f2937', '#1f2937', 'llave'], 'sv-taller': ['#c2410c', '#fff', '#fff', 'llave'],
  'sv-aire': ['#0284c7', '#fff', '#fff', 'aire'],
  // Nadie ha confirmado hace rato que sigan ahí
  'sv-p-gris': ['#9ca3af', '#fff', '#fff', 'P'],
  'sv-mecanico-gris': ['#d6d3d1', '#57534e', '#57534e', 'llave'], 'sv-taller-gris': ['#9ca3af', '#fff', '#fff', 'llave'], 'sv-aire-gris': ['#9ca3af', '#fff', '#fff', 'aire'],
};
export function addLayers() {
  const { map } = C;
  for (const [id, a] of Object.entries(ICONS)) if (!map.hasImage(id)) map.addImage(id, iconImage(...a), { pixelRatio: 2 });
  // Los cicloparqueaderos son muchos: aparecen al acercarse, y de lejos los que no caben se ocultan
  map.addLayer({ id: 'sv-parq', type: 'symbol', source: 'parq', minzoom: 13.5,
    layout: { 'icon-image': ['get', 'icon'], 'symbol-sort-key': ['get', 'k'], 'icon-padding': 1,
      'icon-size': ['interpolate', ['linear'], ['zoom'], 13.5, 0.55, 16, 0.8, 18, 1], 'icon-allow-overlap': ['step', ['zoom'], false, 16.5, true] } });
  map.addLayer({ id: 'sv-taller', type: 'symbol', source: 'talleres', minzoom: 11.5,
    layout: { 'icon-image': ['get', 'icon'], 'icon-padding': 1,
      'icon-size': ['interpolate', ['linear'], ['zoom'], 11.5, 0.5, 14, 0.8, 17, 1.1], 'icon-allow-overlap': ['step', ['zoom'], false, 13.5, true] } });
}
export function updateVisibility() {
  const { map, $, S } = C;
  if (!map.getLayer('sv-parq')) return;
  const calm = !S.edit && !S.draw; // al ajustar la ruta o dibujar un atajo no estorban
  map.setLayoutProperty('sv-parq', 'visibility', calm && $('lyrParq').checked ? 'visible' : 'none');
  map.setLayoutProperty('sv-taller', 'visibility', calm && $('lyrTal').checked ? 'visible' : 'none');
}
// Servicio que hay bajo el dedo
export function hit(pt) {
  const layers = LAYERS.filter((id) => C.map.getLayer(id));
  if (!layers.length) return null;
  const f = C.map.queryRenderedFeatures([[pt.x - 8, pt.y - 8], [pt.x + 8, pt.y + 8]], { layers });
  const best = f.find((x) => x.layer.id === 'sv-taller') || f[0];
  return best ? items.get(best.properties.id) || null : null;
}

// ------------------------------------------------------------------ Textos
const list = (o, keys) => (keys || []).filter((k) => o[k]).map((k) => o[k]);
const whenText = (x) => [list(DIAS, x.dias).join(', '), list(HORAS, x.horas).join(', ').toLowerCase()].filter(Boolean).join(' · ');
function titleOf(x) {
  if (x.n) return x.n;
  if (x.tipo === 'parq') return x.src === 'm' && !x.priv ? 'Cicloparqueadero público' : 'Cicloparqueadero';
  return TIPOS[x.tipo].label;
}
const placeOf = (x) => x.d || C.nearbyLabel([x.lon, x.lat]);
function ago(ms) {
  const d = Math.floor((Date.now() - ms) / 864e5);
  return d < 1 ? 'hoy' : d === 1 ? 'ayer' : d < 60 ? `hace ${d} días` : d < 730 ? `hace ${Math.round(d / 30)} meses` : `hace ${Math.round(d / 365)} años`;
}
// "Confirmado hace 3 días", "Sin confirmar"…: [texto corto para las listas, texto para la ficha]
function vigencia(x) {
  const e = x.est;
  if (!e) return ['', ''];
  const no = e.no ? ` · ${e.no === 1 ? 'una persona dice' : e.no + ' personas dicen'} que ya no está` : '';
  if (x.src === 'yo') {
    if (!C.cloudOn()) return ['', ''];
    const r = C.S.reports.find((k) => k.id === x.id);
    const pub = r?.pub ? (e.si ? `✓ Publicado y confirmado por ${e.si} ciclista${e.si === 1 ? '' : 's'}` : '📣 Publicado: lo ven todos los ciclistas') : r?.pend ? (signed() ? '📣 Se publica cuando haya internet' : '📣 Se publica cuando entres con Google') : '📱 Solo se ve en tu celular';
    return ['lo reportaste tú', pub + no];
  }
  if (e.si) return e.gris ? ['sin confirmar hace rato', `⏳ Nadie lo confirma desde ${ago(e.visto).replace('hace', 'hace ya')}${no}`] : ['✓ confirmado ' + ago(e.visto), `✓ Confirmado ${ago(e.visto)}${no}`];
  if (x.src === 'n') return ['sin confirmar', `⏳ Sin confirmar: lo reportó un ciclista ${ago(e.visto)}${no}`];
  const dato = e.visto ? new Date(e.visto).toLocaleDateString('es-CO', { month: 'long', year: 'numeric' }) : '';
  if (!C.cloudOn()) return ['', dato ? `🗓️ Dato de ${dato}` : ''];
  return ['sin confirmar', `⏳ Sin confirmar${dato ? `: el dato es de ${dato}` : ''}${no}`];
}
// Desde dónde se mide "cerca": mi ubicación o, si no se sabe, el centro del mapa
function here() {
  const me = C.S.me?.ll;
  if (me && C.inBogota(me)) return { ll: me, mine: true };
  const c = C.map.getCenter();
  return { ll: [c.lng, c.lat], mine: false };
}

// ------------------------------------------------------------------ Hojas
export function showItem(x) {
  const { S, esc } = C;
  if (!x) return;
  const t = TIPOS[x.tipo], h = here();
  const sub = [placeOf(x), h.mine ? 'a ' + fmtDist(distM(h.ll, [x.lon, x.lat])) : ''].filter(Boolean).join(' · ');
  S.tapped = { lon: x.lon, lat: x.lat, label: titleOf(x), sub: placeOf(x) };
  const rows = [];
  if (x.tipo === 'parq') {
    if (x.sello) rows.push(`🏅 Con sello de calidad ${x.sello === 1 ? 'Oro' : 'Plata'}`);
    if (x.h) rows.push(`🕒 ${esc(x.h)}`);
    if (x.cupos) rows.push(`🚲 ${x.cupos} cupos`);
    if (x.priv) rows.push('🔒 Solo para quienes estudian, trabajan o van a ese lugar');
    const f = servOf(x), w = whenText(x), vig = vigencia(x)[1];
    if (f.length) rows.push(`🅿️ ${esc(f.join(', '))}`);
    if (w) rows.push(`🕒 ${esc(w)}`);
    if (vig) rows.push(esc(vig));
  } else {
    const sv = list(SERV, x.serv);
    if (sv.length) rows.push(`🛠️ ${esc(sv.join(', '))}`);
    const w = whenText(x) || x.h;
    if (w) rows.push(`🕒 ${esc(w)}`);
    if (x.tel) rows.push(`📞 <a href="tel:${esc(x.tel.replace(/[^\d+]/g, ''))}">${esc(x.tel)}</a>`);
    const vig = vigencia(x)[1];
    if (vig) rows.push(esc(vig));
  }
  const src = { m: 'Secretaría de Movilidad', o: 'OpenStreetMap', c: 'Reportado por un ciclista', n: 'Reportado por un ciclista', yo: 'Lo reportaste tú' }[x.src];
  const go = S.nav ? '<button class="btn-primary" data-act="svdetour">Ir allá ahora</button><button class="btn-secondary" data-act="closesheet">Seguir mi ruta</button>'
    : `<button class="btn-primary" data-act="goto">Ir aquí</button>${S.to && S.stops.length < C.MAX_STOPS ? '<button class="btn-secondary" data-act="addstop">+ Parada</button>' : ''}`;
  const id = esc(x.id);
  const links = x.src === 'yo'
    ? `<button class="link" data-act="svedit" data-id="${id}">✎ Editar</button><button class="link" data-act="svshare" data-id="${id}">Compartir</button><button class="link danger" data-act="svdel" data-id="${id}">Eliminar</button>`
    : !vivo(x) || !C.cloudOn() ? `<button class="link" data-act="svgone" data-id="${id}">👎 Ya no está</button>` : '';
  const ask = !vivo(x) || !C.cloudOn() || (x.src === 'yo' && !C.S.reports.find((r) => r.id === x.id)?.pub) ? ''
    : !signed() ? `<div class="sv-ask-row"><b>¿Sigue ahí?</b>${C.googleBtn('svlogin', x.id, 'Entra para responder')}</div>`
    : `<div class="sv-ask-row"><b>¿Sigue ahí?</b><button class="btn-secondary" data-act="svyes" data-id="${id}">👍 Sí</button>${x.src === 'yo' ? '' : `<button class="btn-secondary" data-act="svgone" data-id="${id}">👎 Ya no</button>`}</div>`;
  C.showSheet(`<div class="place sv-place"><div class="sv-kind">${t.ico} ${t.label}</div>
    <div><div class="title">${esc(titleOf(x))}</div><div class="sub">${esc(sub)}</div></div>
    ${rows.length ? `<ul class="sv-rows">${rows.map((r) => `<li>${r}</li>`).join('')}</ul>` : ''}
    <div class="row">${go}</div>${ask}${links ? `<div class="sv-links">${links}</div>` : ''}<p class="small sv-src">${src ? 'Fuente: ' + src : ''}</p></div>`);
}
export function openItem(id) {
  const x = items.get(id);
  if (!x) return;
  C.map.easeTo({ center: [x.lon, x.lat], zoom: Math.max(C.map.getZoom(), 16), padding: { bottom: window.innerWidth < 700 ? 240 : 0 }, duration: 500 });
  showItem(x);
}
const rowHtml = ({ x, d }) => `<li><button class="main" data-act="svopen" data-id="${C.esc(x.id)}"><span class="ico">${TIPOS[x.tipo].ico}</span>
  <span class="txt"><div class="t">${C.esc(titleOf(x))}</div><div class="s"><b>${fmtDist(d)}</b> · ${C.esc([C.cloudOn() ? vigencia(x)[0] : '', x.n && (x.tipo === 'mecanico' || !C.cloudOn()) && x.tipo !== 'parq' ? TIPOS[x.tipo].label : '', placeOf(x)].filter(Boolean).join(' · '))}</div></span></button></li>`;
// Lo más cercano: talleres (¿se pinchó?) y cicloparqueaderos (del destino, si hay ruta)
export function showNear() {
  const { S } = C, h = here();
  const tal = near(h.ll, isRepair, 5, 5000), dest = S.to ? [S.to.lon, S.to.lat] : null;
  const par = near(dest || h.ll, isPublicParq, 3);
  C.showSheet(`<div class="sheet-head"><h3>🔧 ¿Se pinchó?</h3></div>
    <button class="btn-primary sv-report" data-act="report">📣 Reportar un mecánico, taller o parqueadero</button>
    <h4>Talleres ${h.mine ? 'cerca de ti' : 'cerca del centro del mapa'}</h4><ul class="list">${tal.map(rowHtml).join('') || '<p class="empty">No conocemos talleres a menos de 5 km. Si ves uno, repórtalo.</p>'}</ul>
    <h4>Cicloparqueaderos ${dest ? 'cerca de tu destino' : h.mine ? 'cerca de ti' : ''}</h4><ul class="list">${par.map(rowHtml).join('')}</ul>
    <div class="sheet-actions"><button class="btn-secondary" data-act="closesheet">Cerrar</button></div>`);
}
// Para la hoja de la ruta lista: dónde dejar la bici al llegar
export function parkingNote() {
  const { S, esc } = C;
  if (!S.to) return '';
  const o = near([S.to.lon, S.to.lat], isPublicParq, 1, 300)[0];
  return o ? `<button class="sv-note" data-act="svopen" data-id="${esc(o.x.id)}">🅿️ Cicloparqueadero a ${fmtDist(o.d)} de tu destino${o.x.n ? `: ${esc(o.x.n)}` : ''}${o.x.h && o.x.h.length < 45 ? ` <small>(${esc(o.x.h.toLowerCase())})</small>` : ''} ›</button>` : '';
}

// ------------------------------------------------------------------ Reportar
export function startReport(ll = null) {
  const { S } = C;
  draft = { ll, tipo: 'mecanico', serv: ['pinchazos'], dias: [], horas: [], nombre: '' };
  if (!ll && S.me && C.inBogota(S.me.ll)) draft.ll = [...S.me.ll];
  if (draft.ll) showForm(); else pickPlace();
}
function pickPlace() {
  readForm();
  if (C.S.nav) { C.toast('Aún no tenemos tu ubicación'); return; }
  C.hideSheet();
  C.S.pick = 'report';
  C.toast('Toca el mapa en el lugar exacto', 4000);
}
export function picked(ll) {
  if (!draft) startReport(ll);
  else { draft.ll = ll; showForm(); }
}
const seg = (key, opts, on) => `<div class="seg" data-rep="${key}">${Object.entries(opts).map(([k, v]) => `<button data-v="${k}" class="${on.includes(k) ? 'on' : ''}" aria-pressed="${on.includes(k)}">${v}</button>`).join('')}</div>`;
function readForm() { const i = C.$('repName'); if (i && draft) draft.nombre = i.value.trim(); }
function showForm() {
  const { esc, S } = C, d = draft;
  C.tempMarker.setLngLat(d.ll).addTo(C.map);
  const dup = near(d.ll, (x) => (x.tipo === 'parq') === (d.tipo === 'parq') && x.id !== d.id, 1, 30)[0];
  const tipos = Object.fromEntries(Object.entries(REPORTABLE).map(([k, v]) => [k, `${TIPOS[k].ico} ${v}`]));
  C.map.easeTo({ center: d.ll, zoom: Math.max(C.map.getZoom(), 15.5), padding: { bottom: window.innerWidth < 700 ? window.innerHeight * 0.55 : 0 }, duration: 400 });
  C.showSheet(`<div class="place sv-form"><div><div class="title">${d.id ? 'Editar reporte' : 'Reportar un mecánico, taller o parqueadero'}</div>
      <div class="sub">📍 ${esc(C.nearbyLabel(d.ll))} ${S.nav ? '' : '<button class="link inline" data-act="repmove">Cambiar lugar</button>'}</div></div>
    ${dup ? `<div class="sv-dup">Ya hay uno a ${fmtDist(dup.d)}: <b>${esc(titleOf(dup.x))}</b>. <button class="link inline" data-act="svopen" data-id="${esc(dup.x.id)}">¿Es el mismo?</button></div>` : ''}
    ${seg('tipo', tipos, [d.tipo])}
    <input id="repName" class="input" maxlength="60" placeholder="Nombre o seña (p. ej. don Luis, frente al parque)" value="${esc(d.nombre)}">
    <div class="sv-only-rep">${servBlock(d)}</div>
    <div class="form-label">¿Qué días y a qué hora? (si lo sabes)</div>${seg('dias', DIAS_CORTO, d.dias)}${seg('horas', HORAS, d.horas)}
    ${formEnd(d)}</div>`);
  syncForm();
}
const servBlock = (d) => (d.tipo === 'parq' ? `<div class="form-label">¿Cómo es?</div>${seg('serv', SERV_PARQ, d.serv)}` : `<div class="form-label">¿Qué arregla?</div>${seg('serv', SERV, d.serv)}`);
// Publicar pide cuenta: sin ella se ofrece entrar, o dejarlo solo en el celular
function formEnd(d) {
  const old = d.id && C.S.reports.find((r) => r.id === d.id), cancel = '<button class="btn-secondary" data-act="closesheet">Cancelar</button>';
  if (!C.cloudOn()) return `<div class="sheet-actions"><button class="btn-primary" data-act="repsave">Guardar</button>${cancel}</div>`;
  if (signed() || (old && !old.pub && !old.pend)) return `<p class="small sv-src">${old && !old.pub && !old.pend ? 'Está solo en tu celular.' : 'Lo ven todos los ciclistas, sin tu nombre. Otros confirman si sigue ahí.'}</p>
    <div class="sheet-actions"><button class="btn-primary" data-act="repsave">${old && !old.pub && !old.pend ? 'Guardar' : 'Publicar'}</button>${cancel}</div>`;
  if (C.S.nav) return `<p class="small sv-src">Queda en tu celular y se publica cuando entres con Google.</p><div class="sheet-actions"><button class="btn-primary" data-act="repsave">Guardar</button>${cancel}</div>`;
  return `<p class="small sv-src">Para que lo vean los demás, entra con tu cuenta de Google. Sin cuenta queda solo en tu celular.</p>
    <div class="sheet-actions">${C.googleBtn('replogin', '', 'Entrar y publicar')}<button class="btn-secondary" data-act="repsave">Solo en mi celular</button></div>
    <button class="link" data-act="closesheet">Cancelar</button>`;
}
const syncForm = () => C.$('sheetBody').querySelector('.sv-only-rep')?.classList.toggle('hidden', draft.tipo === 'aire');
// Toque en una opción del formulario
export function formTap(btn) {
  const key = btn.parentElement.dataset.rep, v = btn.dataset.v;
  if (!draft || !key) return;
  if (key === 'tipo') {
    const was = draft.tipo === 'parq';
    draft.tipo = v;
    if (was !== (v === 'parq')) { // cambian las opciones: qué arregla / cómo es
      draft.serv = v === 'parq' ? [] : ['pinchazos'];
      const blk = C.$('sheetBody').querySelector('.sv-only-rep');
      if (blk) blk.innerHTML = servBlock(draft);
    }
  }
  else draft[key] = draft[key].includes(v) ? draft[key].filter((k) => k !== v) : [...draft[key], v];
  for (const b of btn.parentElement.children) {
    const on = key === 'tipo' ? b.dataset.v === draft.tipo : draft[key].includes(b.dataset.v);
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', on);
  }
  syncForm();
}
function saveForm(login = false) {
  readForm();
  const { S } = C, d = draft, now = new Date().toISOString();
  const old = d.id && S.reports.find((r) => r.id === d.id);
  const r = old || { id: 'r' + C.uid(), created: now };
  Object.assign(r, { tipo: d.tipo, lon: +d.ll[0].toFixed(5), lat: +d.ll[1].toFixed(5), nombre: d.nombre, serv: d.tipo === 'aire' ? [] : d.serv.filter((k) => (d.tipo === 'parq' ? SERV_PARQ : SERV)[k]), dias: d.dias, horas: d.horas });
  if (old) r.updated = now; else S.reports.push(r);
  // Se publica si es nuevo y la persona tiene cuenta (o la va a usar); el que dejó solo en su celular sigue así al editarlo
  if (C.cloudOn() && (old ? old.pub || old.pend : login || signed() || S.nav)) r.pend = true;
  r.pub = false;
  C.saveReports();
  draft = null;
  C.tempMarker.remove();
  refresh();
  C.hideSheet();
  if (login) signIn();
  else if (r.pend && signed()) publish(r);
  else if (r.pend) C.toast(S.nav ? 'Guardado. Se publica cuando entres con Google' : 'Guardado en tu celular. Se publica cuando entres con Google', 4000);
  else if (S.nav) C.toast('Guardado. ¡Gracias! Sigue pedaleando', 3000);
  else showShare(r);
}
function signIn(after = null) {
  const cl = C.cloud();
  if (!cl) { C.toast('Sin conexión: intenta de nuevo cuando tengas internet', 3500); return; }
  waiting = after;
  cl.signIn().then((ok) => { if (!ok && waiting === after) waiting = null; }); // si no entró, no queda nada pendiente
}
// La persona acaba de entrar con Google: se publica lo pendiente y sigue lo que estaba haciendo
export function onUser() {
  const f = waiting;
  waiting = null;
  syncCloud();
  f?.();
}
// Compartirlo con los demás ciclistas
function showShare(r) {
  const { esc } = C, id = esc(r.id), nube = C.cloudOn();
  C.showSheet(`<div class="place"><div class="title">${r.pub || r.pend ? 'Compartir' : '¿Lo compartimos con todos?'}</div>
    <div class="sub">${r.pub || r.pend ? 'Envíalo por WhatsApp u otra app.' : `Ya quedó en tu mapa. ${nube ? 'Si lo publicas lo verán todos los ciclistas, sin tu nombre.' : 'Si lo propones y se aprueba, lo verán todos los ciclistas.'}`}</div>
    <div class="row">${nube ? (r.pub || r.pend ? '' : signed() ? `<button class="btn-primary" data-act="svpub" data-id="${id}">Publicar para todos</button>` : C.googleBtn('svpub', r.id, 'Entrar y publicar')) : `<button class="btn-primary" data-act="svgithub" data-id="${id}">Proponer en GitHub</button>`}
      <button class="btn-secondary" data-act="svtext" data-id="${id}">Enviar por otra app</button></div>
    <button class="link" data-act="closesheet">Ahora no</button></div>`);
}
const summary = (r) => [r.nombre, servOf(r).join(', '), whenText(r)].filter(Boolean).join(' · ');
function issueText(r) {
  const f = { type: 'Feature', properties: { id: r.id, tipo: r.tipo, nombre: r.nombre, serv: r.serv, dias: r.dias, horas: r.horas }, geometry: { type: 'Point', coordinates: [r.lon, r.lat] } };
  return `${REPORTABLE[r.tipo]} reportado desde la app CicloBogotá.\n\n**Qué es:** ${summary(r) || '—'}\n**Mapa:** https://www.openstreetmap.org/?mlat=${r.lat}&mlon=${r.lon}#map=19/${r.lat}/${r.lon}\n\n`
    + '```geojson\n' + JSON.stringify(f) + '\n```\n\nPara incluirlo para todos, un mantenedor del proyecto agrega la etiqueta `aprobado`.';
}
async function shareText(r) {
  const text = `${TIPOS[r.tipo].ico} ${REPORTABLE[r.tipo]}${summary(r) ? ': ' + summary(r) : ''}\n📍 ${C.nearbyLabel([r.lon, r.lat])}\n${APP_URL}?to=${r.lon},${r.lat}`;
  try {
    if (navigator.share) { await navigator.share({ text }); return; }
    await navigator.clipboard.writeText(text);
    C.toast('Copiado: pégalo en WhatsApp');
  } catch (e) { if (e.name !== 'AbortError') C.toast('No se pudo compartir'); }
}

// ------------------------------------------------------------------ Reportes y confirmaciones de todos
async function publish(r) {
  const cl = C.cloud();
  if (cl && !cl.user()) return; // sin cuenta queda pendiente hasta que entre
  try {
    if (!cl) throw new Error('sin conexión');
    await cl.publishReport(r);
    r.pub = true; delete r.pend; C.saveReports();
    refresh();
    C.toast('Publicado: ya lo ven los demás ciclistas. ¡Gracias!', 4000);
  } catch (e) { console.warn('reporte', e); C.toast('Guardado en tu celular; se publicará cuando haya internet', 4000); }
}
// Trae lo nuevo de los demás y envía lo que quedó pendiente
let syncing = false;
export async function syncCloud() {
  if (syncing) return;
  const cl = C.cloud(), saved = C.store.get('cb.repNube', { t: 0, list: [] });
  docs = new Map(saved.list.map((r) => [r.id, r]));
  refresh();
  if (!cl) return;
  syncing = true;
  try {
    for (const r of C.S.reports.filter((k) => k.pend)) await publish(r);
    await sendAnswers();
    let t = saved.t;
    for (const d of await cl.loadReports(saved.t)) { docs.set(d.id, d); t = Math.max(t, d.cambio); }
    C.store.set('cb.repNube', { t, list: [...docs.values()] });
    refresh();
  } catch (e) { console.warn('reportes', e); } finally { syncing = false; }
}
function hide(x, undo) {
  C.store.set('cb.ocultos', { ...hidden(), [x.id]: Date.now() });
  refresh();
  C.hideSheet();
  C.restoreSheet();
  C.toast(undo ? '¡Gracias por avisar! Lo quitamos de tu mapa' : 'Listo: ya no lo verás en tu mapa', 5000, { label: 'Deshacer', fn: () => {
    const h = hidden();
    delete h[x.id];
    C.store.set('cb.ocultos', h);
    undo?.();
    refresh();
  } });
}
// Respuestas a "¿sigue ahí?": se guardan aquí y se envían a los pocos segundos (así se pueden deshacer) o cuando haya internet
const ESPERA = 6000;
const answers = () => C.store.get('cb.votos', []);
const dropAnswer = (id) => C.store.set('cb.votos', answers().filter((v) => v.id !== id));
const asked = () => C.store.get('cb.preguntados', {});
function markAsked(id) {
  const now = Date.now();
  C.store.set('cb.preguntados', { ...Object.fromEntries(Object.entries(asked()).filter(([, t]) => now - t < REPREGUNTA)), [id]: now });
}
function answer(x, yes) {
  if (!signed()) return;
  const before = docs.get(x.id);
  markAsked(x.id);
  C.store.set('cb.votos', [...answers().filter((v) => v.id !== x.id), { id: x.id, yes, t: Date.now() }]);
  setTimeout(sendAnswers, ESPERA + 500);
  if (!yes) { hide(x, () => dropAnswer(x.id)); return; }
  docs.set(x.id, { ...(before || { base: true }), id: x.id, si: (before?.si || 0) + (x.src === 'yo' ? 0 : 1), no: 0, visto: Date.now() });
  C.store.set('cb.repNube', { ...C.store.get('cb.repNube', { t: 0 }), list: [...docs.values()] });
  refresh();
  C.toast('¡Gracias! Así los demás saben que sigue ahí', 3000);
  if (items.has(x.id) && C.S.tapped && !C.$('sheet').classList.contains('hidden') && C.S.tapped.lon === x.lon && C.S.tapped.lat === x.lat) showItem(items.get(x.id));
}
let sending = false;
async function sendAnswers() {
  const cl = C.cloud();
  if (!cl || sending || !cl.user()) return; // se envían cuando vuelva a entrar
  sending = true;
  try {
    for (const v of answers()) {
      const age = Date.now() - v.t;
      if (age < ESPERA) continue;
      if (v.del) { if (!C.S.reports.some((r) => r.id === v.id)) await cl.removeReport(v.id).catch((e) => { if (e?.code !== 'permission-denied' && e?.code !== 'not-found') throw e; }); } // si se deshizo, no se borra
      else if (age < 2 * DIA) { // si pasó más tiempo sin internet, ya no sirve como "lo vi hoy"
        try { await cl.confirmPlace(v.id, v.yes); } catch (e) { if (e?.code !== 'permission-denied') throw e; console.warn('confirmación', e); }
      }
      dropAnswer(v.id);
    }
  } catch (e) { console.warn('confirmación', e); } finally { sending = false; }
}

// ------------------------------------------------------------------ "¿Sigue ahí?" al pasar cerca
// Durante la navegación se anota por cuáles talleres se pasó; se pregunta cuando la persona está quieta
// (un semáforo, por ejemplo) o al terminar, nunca pedaleando.
const CERCA_M = 40, QUIETO_M = 12, QUIETO_MS = 7000, MAX_PREGUNTAS = 2;
let ride = null, askBox = null, askTimer = null;
export function rideStart() { ride = { passed: new Map(), n: 0, at: null, t: 0, shown: new Set() }; hideAsk(); }
export function rideTick(me) {
  if (!ride || !C.cloudOn() || !me || !signed()) return; // solo se le pregunta a quien entró con Google
  const now = Date.now();
  if (!ride.at || distM(ride.at, me.ll) > QUIETO_M) { ride.at = me.ll; ride.t = now; hideAsk(); }
  if (!(me.acc > 40)) for (const { x, d } of near(me.ll, vivo, 4, CERCA_M)) {
    const p = ride.passed.get(x.id);
    ride.passed.set(x.id, { t: now, d: Math.min(d, p?.d ?? Infinity) }); // lo más cerca que se pasó
  }
  if (now - ride.t > QUIETO_MS && ride.n < MAX_PREGUNTAS && !askOpen() && C.$('sheet').classList.contains('hidden')) showAsk(nextAsk(30 * 60000));
}
export function rideEnd(ms) {
  const r = ride;
  hideAsk();
  r?.shown.clear(); // lo que quedó sin responder por arrancar se puede volver a preguntar
  if (!r || !C.cloudOn() || !signed()) { ride = null; return; }
  setTimeout(() => { if (ride === r) { if (r.n <= MAX_PREGUNTAS && !C.S.nav && !C.S.edit && !C.S.draw) showAsk(nextAsk(Infinity)); ride = null; } }, ms);
}
// Cuál preguntar: de los que se pasó cerca, el que más necesita que lo confirmen
function nextAsk(maxAge) {
  const now = Date.now(), prev = asked();
  const ok = [...ride.passed].map(([id, p]) => ({ x: items.get(id), ...p })).filter(({ x, t }) => x && now - t < maxAge && !ride.shown.has(x.id)
    && !(now - (prev[x.id] || 0) < REPREGUNTA)
    && !(x.src === 'yo' && !C.S.reports.find((r) => r.id === x.id)?.pub)
    && !((x.est.si || x.src === 'yo') && now - x.est.visto < (x.tipo === 'mecanico' ? 7 : 30) * DIA)); // recién confirmado: no hace falta
  const need = ({ x }) => (x.est.no ? 3 : 0) + (x.tipo === 'mecanico' ? 2 : 0) + (x.est.gris ? 1 : 0);
  return ok.sort((a, b) => need(b) - need(a) || a.d - b.d)[0]?.x || null;
}
const askOpen = () => !!askBox && !askBox.classList.contains('hidden');
function hideAsk() { clearTimeout(askTimer); askBox?.classList.add('hidden'); }
function showAsk(x) {
  if (!x) return;
  const { esc } = C, id = x.id;
  ride.n++; ride.shown.add(id);
  if (!askBox) {
    askBox = document.createElement('div');
    askBox.className = 'sv-ask hidden';
    askBox.setAttribute('role', 'dialog');
    document.body.appendChild(askBox);
    askBox.addEventListener('click', (ev) => {
      const b = ev.target.closest('button'), it = items.get(askBox.dataset.id);
      if (!b) return;
      hideAsk();
      if (b.dataset.a === 'nose') markAsked(askBox.dataset.id);
      else if (it) answer(it, b.dataset.a === 'si');
    });
  }
  askBox.dataset.id = id;
  const where = x.n ? placeOf(x) : '';
  askBox.innerHTML = `<div class="q"><span class="ico">${TIPOS[x.tipo].ico}</span><div><b>¿Sigue ahí ${x.n ? esc(x.n) : x.tipo === 'mecanico' ? 'el mecánico de ' + esc(placeOf(x)) : x.tipo === 'aire' ? 'la bomba de aire de ' + esc(placeOf(x)) : x.tipo === 'parq' ? 'el cicloparqueadero de ' + esc(placeOf(x)) : 'el taller de ' + esc(placeOf(x))}?</b>
    <small>${esc([x.n ? TIPOS[x.tipo].label : '', where].filter(Boolean).join(' · ') || 'Pasaste cerca')}</small></div></div>
    <div class="a"><button class="btn-primary" data-a="si">👍 Sí</button><button class="btn-secondary" data-a="no">👎 Ya no</button><button class="link" data-a="nose">No lo vi</button></div>`;
  askBox.setAttribute('aria-label', '¿Sigue ahí?');
  askBox.classList.remove('hidden');
  clearTimeout(askTimer);
  askTimer = setTimeout(hideAsk, 30000);
}
export function reportsHtml() {
  const { S, esc } = C;
  if (!S.reports.length) return '';
  return `<h4>Mis reportes</h4><ul class="list">${S.reports.map((r) => `<li><button class="main" data-act="svopen" data-id="${esc(r.id)}"><span class="ico">${TIPOS[r.tipo]?.ico || '🔧'}</span>
    <span class="txt"><div class="t">${esc(r.nombre || REPORTABLE[r.tipo])}</div><div class="s">${esc([r.pub ? 'publicado' : r.pend ? (signed() ? 'se publicará con internet' : 'se publica cuando entres con Google') : C.cloudOn() ? 'solo en tu celular' : '', C.nearbyLabel([r.lon, r.lat])].filter(Boolean).join(' · '))}</div></span></button>
    <button class="mini danger" data-act="svdel" data-id="${esc(r.id)}" aria-label="Eliminar">🗑</button></li>`).join('')}</ul>`;
}

// ------------------------------------------------------------------ Botones de las hojas (data-act); devuelve true si era suyo
export function act(name, id) {
  const { S } = C;
  const mine = () => S.reports.find((r) => r.id === id);
  if (name === 'near') showNear();
  else if (name === 'report') startReport();
  else if (name === 'reporthere') startReport(S.tapped ? [S.tapped.lon, S.tapped.lat] : null);
  else if (name === 'repmove') pickPlace();
  else if (name === 'repsave') saveForm();
  else if (name === 'replogin') saveForm(true);
  else if (name === 'svlogin') signIn(() => { const x = items.get(id), t = C.S.tapped; if (x && t && t.lon === x.lon && t.lat === x.lat && !C.$('sheet').classList.contains('hidden')) showItem(x); });
  else if (name === 'svopen') { C.tempMarker.remove(); openItem(id); }
  else if (name === 'svdetour') C.detour(S.tapped);
  else if (name === 'svshare') { const r = mine(); if (r) showShare(r); }
  else if (name === 'svgithub') { const r = mine(); if (r) { window.open(`https://github.com/${C.REPO}/issues/new?labels=taller&title=${encodeURIComponent('Taller: ' + (r.nombre || REPORTABLE[r.tipo]))}&body=${encodeURIComponent(issueText(r))}`, '_blank', 'noopener'); C.hideSheet(); C.restoreSheet(); } }
  else if (name === 'svtext') { const r = mine(); if (r) shareText(r); }
  else if (name === 'svedit') { const r = mine(); if (r) { draft = { id: r.id, ll: [r.lon, r.lat], tipo: r.tipo, serv: r.serv || [], dias: r.dias || [], horas: r.horas || [], nombre: r.nombre || '' }; showForm(); } }
  else if (name === 'svdel') {
    const r = mine();
    if (r?.pub) { C.store.set('cb.votos', [...answers().filter((v) => v.id !== id), { id, del: true, t: Date.now() }]); setTimeout(sendAnswers, ESPERA + 500); } // se borra para todos, si no se deshace
    const fromSaved = C.$('sheet').dataset.view === 'saved';
    C.removeWithUndo(S.reports, id, C.saveReports, 'Reporte', () => { refresh(); if (fromSaved) C.showSavedSheet(); else { C.hideSheet(); C.restoreSheet(); } });
  } else if (name === 'svpub') { const r = mine(); if (r) { r.pend = true; C.saveReports(); C.hideSheet(); C.restoreSheet(); if (signed()) publish(r); else signIn(); } }
  else if (name === 'svyes') { const x = items.get(id); if (x) answer(x, true); }
  else if (name === 'svgone') { const x = items.get(id); if (x) { if (vivo(x) && C.cloudOn()) answer(x, false); else hide(x); } }
  else return false;
  return true;
}
// Al cerrar una hoja a medio llenar se quita el marcador
export function cancelForm() { if (draft && C.S.pick !== 'report') { draft = null; C.tempMarker.remove(); } }

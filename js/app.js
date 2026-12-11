// CicloBogotá – aplicación principal
import { loadGraph, CAT, distM, PROFILE_KEYS, CV_PROFILES, polyLen, FL, proj, EVENT_ID } from './graph.js';
import { StreetIndex, searchPlaces, parseAddress, parseStreetName } from './geocode.js';
import { cicloviaStatus, nextCicloviaDate, isCicloviaDay, addDays, DIAS, MESES, CICLOVIA_START, CICLOVIA_END } from './holidays.js';
import { Navigator, speak, fmtDist, fmtTime, cumulative } from './nav.js';
import { FIREBASE_CONFIG } from './firebase-config.js';
import * as SV from './servicios.js';
import * as CM from './comunidad.js';

const REPO = 'NicoSote063/ciclobogota'; // repositorio donde se proponen los atajos
const MAX_STOPS = 5;
const MAX_DRAW_POINTS = 60;

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const SIM = params.has('sim');
const BOGOTA = [-74.25, 4.45, -73.98, 4.84];
const inBogota = (ll) => ll && ll[0] > BOGOTA[0] && ll[0] < BOGOTA[2] && ll[1] > BOGOTA[1] && ll[1] < BOGOTA[3];
const llOf = (p) => [p.lon, p.lat];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sin almacenamiento */ } },
};

// Favoritos: antes solo había Casa y Trabajo (cb.saved); se migran a la lista nueva
function loadFavs() {
  let favs = store.get('cb.favs', null);
  if (!Array.isArray(favs)) {
    const old = store.get('cb.saved', {});
    favs = [];
    if (old.casa) favs.push({ id: uid(), name: 'Casa', icon: '🏠', lon: old.casa.lon, lat: old.casa.lat, addr: old.casa.sub || '' });
    if (old.trabajo) favs.push({ id: uid(), name: 'Trabajo', icon: '💼', lon: old.trabajo.lon, lat: old.trabajo.lat, addr: old.trabajo.sub || '' });
    store.set('cb.favs', favs);
  }
  return favs;
}

const S = {
  graph: null, baseGraph: null, names: null, baseNamesLen: 0, meta: null, index: null, cvGeo: null,
  from: null, stops: [], to: null, me: null,
  routes: null, selected: 'segura', autoSel: true, cvProfile: CV_PROFILES[0],
  cvMode: 'auto', cvWasActive: null, plan: null, event: null,
  nav: null, follow: true, voice: store.get('cb.voice', true),
  pick: null, searchTarget: 'to', geoWatch: null, firstFix: true, wake: null,
  favs: loadFavs(), trips: store.get('cb.trips', []), shortcuts: store.get('cb.atajos', []), reports: store.get('cb.reportes', []),
  recents: store.get('cb.recents', []), draw: null, tapped: null,
  // Ruta modificada por el usuario: S.vias[k] = puntos de paso antes de la parada k (k = nº de paradas: antes del destino)
  vias: [], customBase: null, edit: null, viaHistory: [], legCache: new Map(), noClickUntil: 0, busy: false,
  // Armar la ruta paso a paso: 'base' (elegir la recomendada) → 'edit' (ajustarla) → 'ready' (lista para usar o guardar)
  step: 'base', sheetMin: false, lastSaved: null, returnDraft: null,
  // Cuenta (Firebase): elementos borrados (id -> fecha) para que el borrado llegue a los otros celulares
  deleted: store.get('cb.deleted', {}), syncedAt: null,
  // Perfil (alias) y zonas privadas alrededor de los sitios, que no se comparten (js/comunidad.js)
  perfil: store.get('cb.perfil', {}), zonas: store.get('cb.zonas', []),
};
const TOUCH = matchMedia('(pointer: coarse)').matches;
let cloud = null; // módulo js/cloud.js cuando hay cuenta configurada
const synced = (fn) => () => { fn(); cloud?.schedulePush(); };
const saveFavs = synced(() => store.set('cb.favs', S.favs));
const saveTrips = synced(() => store.set('cb.trips', S.trips));
const saveShortcuts = synced(() => store.set('cb.atajos', S.shortcuts));
const saveReports = synced(() => store.set('cb.reportes', S.reports));
const savePerfil = synced(() => store.set('cb.perfil', S.perfil));
const saveZonas = synced(() => store.set('cb.zonas', S.zonas));
const nowIso = () => new Date().toISOString();

// ------------------------------------------------------------------ Mapa
const STYLE = 'https://tiles.openfreemap.org/styles/positron';
const FALLBACK_STYLE = {
  version: 8,
  sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap' } },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};
const map = new maplibregl.Map({
  container: 'map', style: STYLE, center: [-74.09, 4.65], zoom: 11.2, minZoom: 9, maxZoom: 19,
  maxBounds: [[-74.7, 4.1], [-73.5, 5.2]], attributionControl: false,
});
map.dragRotate.disable();
map.touchZoomRotate.disableRotation();
map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Rutas: IDU · IDRD · Movilidad (CC BY 4.0) · © OpenStreetMap' }), 'bottom-left');
map.addControl(new maplibregl.ScaleControl({ maxWidth: 90 }), 'bottom-left');

let styleLoaded = false, usedFallback = false;
map.on('error', () => {
  if (!styleLoaded && !usedFallback) { usedFallback = true; map.setStyle(FALLBACK_STYLE); }
});
const empty = { type: 'FeatureCollection', features: [] };
const geo = { bikenet: empty, ciclovia: empty, route: empty, routeAlt: empty, signals: empty, draft: empty, vias: empty, event: empty, parq: empty, talleres: empty, comAtajos: empty, compartir: empty };
const lineW = (a, b) => ['interpolate', ['linear'], ['zoom'], 10, a, 16, b];
// Colores de la red existente: verde, el color de la app. La ruta usa otros (azules, CAT en graph.js).
const NET = {
  color: '#0e9f6e', shared: '#5cc49a', atajo: '#65a30d', cv: '#a855f7',
  opacity: ['interpolate', ['linear'], ['zoom'], 10, 0.6, 15, 0.9], dim: 0.45,
};
const EV = { color: '#d90429', dark: '#9b0019' }; // rojo de los eventos (Navidad)
const EV_LAYERS = ['event-casing', 'event', 'event-edge', 'event-maybe'];
const NET_LAYERS = ['net-compartida', 'net-bicicarril', 'net-ciclorruta', 'net-atajo'];
// Flecha para las ciclorrutas y bicicarriles de un solo sentido (dibujada aquí: no depende de las fuentes del mapa)
function arrowImage() {
  const n = 32, c = document.createElement('canvas');
  c.width = c.height = n;
  const x = c.getContext('2d');
  const chevron = (color, w) => { x.strokeStyle = color; x.lineWidth = w; x.lineCap = 'round'; x.lineJoin = 'round'; x.beginPath(); x.moveTo(11, 8); x.lineTo(22, 16); x.lineTo(11, 24); x.stroke(); };
  chevron('#ffffff', 8);
  chevron('#057a55', 4);
  return x.getImageData(0, 0, n, n);
}
// Bastón de dulce: franjas rojas y blancas para los eventos de Navidad
function candyImage() {
  const n = 32, c = document.createElement('canvas');
  c.width = c.height = n;
  const x = c.getContext('2d');
  x.fillStyle = '#ffffff'; x.fillRect(0, 0, n, n);
  x.fillStyle = EV.color;
  for (const o of [-n, 0, n]) { x.beginPath(); x.moveTo(o, 0); x.lineTo(o + 19, 0); x.lineTo(o + 19 + n, n); x.lineTo(o + n, n); x.closePath(); x.fill(); }
  return x.getImageData(0, 0, n, n);
}
// Con una ruta en pantalla la red se atenúa para que la ruta resalte.
// La Ciclovía activa se ve como una franja morada fuerte; si no está activa (y se pidió verla), tenue y punteada.
function updateNetEmphasis() {
  if (!map.getLayer('net-ciclorruta')) return;
  const dim = !!S.routes;
  for (const id of NET_LAYERS) map.setPaintProperty(id, 'line-opacity', dim ? NET.dim : NET.opacity);
  map.setPaintProperty('net-oneway', 'icon-opacity', dim ? 0.55 : 1);
  map.setPaintProperty('ciclovia', 'line-opacity', dim ? 0.4 : 0.5);
  map.setPaintProperty('event', 'line-opacity', dim ? 0.75 : 1);
}

map.on('style.load', () => {
  styleLoaded = true;
  const firstSymbol = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
  for (const id of Object.keys(geo)) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: geo[id] });
  const catColor = ['match', ['get', 'cat'], ...Object.entries(CAT).flatMap(([k, v]) => [k, v.color]), '#888'];
  // Red existente en verde (el color de la app); la ruta va encima en azul. El tipo se distingue
  // por el trazo: continuo = ciclorruta, rayas = bicicarril, delgado = vía compartida, puntos = atajo.
  const bikeW = ['interpolate', ['linear'], ['zoom'], 10, 0.8, 13, 1.6, 16, 3.5, 18, 6];
  const thinW = ['interpolate', ['linear'], ['zoom'], 10, 0.6, 13, 1.2, 16, 2.5, 18, 4];
  // Ciclovía activa: franja morada ancha con bordes, para que se note el corredor cerrado a los carros.
  // Sin Ciclovía (si se pide ver los corredores): franja tenue y punteada.
  const cvW = ['interpolate', ['linear'], ['zoom'], 10, 4, 13, 7, 15, 12, 17, 22];
  map.addLayer({
    id: 'ciclovia-off', type: 'line', source: 'ciclovia', layout: { 'line-join': 'round', visibility: 'none' },
    paint: { 'line-color': NET.cv, 'line-opacity': 0.35, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3, 14, 6, 17, 12], 'line-dasharray': [1.2, 0.8] },
  }, firstSymbol);
  map.addLayer({
    id: 'ciclovia', type: 'line', source: 'ciclovia', layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
    paint: { 'line-color': NET.cv, 'line-opacity': 0.5, 'line-width': cvW },
  }, firstSymbol);
  map.addLayer({
    id: 'ciclovia-edge', type: 'line', source: 'ciclovia', layout: { 'line-join': 'round', visibility: 'none' },
    paint: { 'line-color': '#7e22ce', 'line-opacity': 0.85, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.8, 15, 1.5], 'line-gap-width': cvW },
  }, firstSymbol);
  const net = (id, cat, paint, extra = {}) => map.addLayer({
    id, type: 'line', source: 'bikenet', filter: ['==', ['get', 'cat'], cat], layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': NET.color, 'line-opacity': NET.opacity, ...paint }, ...extra,
  }, firstSymbol);
  net('net-compartida', 'tranquila', { 'line-width': thinW, 'line-color': NET.shared });
  net('net-bicicarril', 'bicicarril', { 'line-width': thinW, 'line-dasharray': [2, 1.6] });
  net('net-ciclorruta', 'ciclorruta', { 'line-width': bikeW });
  net('net-atajo', 'atajo', { 'line-width': bikeW, 'line-color': NET.atajo, 'line-dasharray': [0, 1.8] }, { minzoom: 12 });
  CM.addLayers(firstSymbol); // atajos de otros ciclistas, sin confirmar
  // Un solo sentido: flechas en la dirección permitida (las coordenadas ya vienen en ese sentido)
  if (!map.hasImage('cb-arrow')) map.addImage('cb-arrow', arrowImage(), { pixelRatio: 2 });
  map.addLayer({ id: 'net-oneway', type: 'symbol', source: 'bikenet', minzoom: 14, filter: ['==', ['get', 'ow'], 1],
    layout: { 'symbol-placement': 'line', 'symbol-spacing': 70, 'icon-image': 'cb-arrow', 'icon-rotation-alignment': 'map',
      'icon-size': ['interpolate', ['linear'], ['zoom'], 14, 0.8, 17, 1.3], 'icon-allow-overlap': true, 'icon-ignore-placement': true } }, firstSymbol);
  // Zona invisible para tocar una línea de la red y saber qué es
  map.addLayer({ id: 'net-hit', type: 'line', source: 'bikenet', minzoom: 12, paint: { 'line-color': '#000', 'line-opacity': 0, 'line-width': 14 } }, firstSymbol);
  // Evento de hoy (p. ej. la Ciclovía Nocturna de Navidad): vías cerradas en rojo y blanco; las no confirmadas, punteadas
  if (!map.hasImage('cb-candy')) map.addImage('cb-candy', candyImage());
  const evW = ['interpolate', ['linear'], ['zoom'], 10, 3.5, 13, 7, 15, 12, 17, 22], isSure = ['==', ['get', 'ok'], 1];
  map.addLayer({ id: 'event-maybe', type: 'line', source: 'event', filter: ['==', ['get', 'ok'], 0], layout: { 'line-join': 'round' },
    paint: { 'line-color': EV.color, 'line-opacity': 0.7, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.5, 14, 3, 17, 6], 'line-dasharray': [1.5, 1.5] } }, firstSymbol);
  map.addLayer({ id: 'event-casing', type: 'line', source: 'event', filter: isSure, layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 6.5, 13, 11, 15, 17, 17, 28] } }, firstSymbol);
  map.addLayer({ id: 'event', type: 'line', source: 'event', filter: isSure, layout: { 'line-join': 'round' },
    paint: { 'line-pattern': 'cb-candy', 'line-width': evW } }, firstSymbol);
  map.addLayer({ id: 'event-edge', type: 'line', source: 'event', filter: isSure, layout: { 'line-join': 'round' },
    paint: { 'line-color': EV.color, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.8, 15, 1.6], 'line-gap-width': evW } }, firstSymbol);
  map.addLayer({ id: 'route-alt-casing', type: 'line', source: 'routeAlt', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': lineW(5, 11) } });
  map.addLayer({ id: 'route-alt', type: 'line', source: 'routeAlt', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#9aa4b2', 'line-width': lineW(3, 7) } });
  map.addLayer({ id: 'route-alt-hit', type: 'line', source: 'routeAlt', paint: { 'line-color': '#000', 'line-opacity': 0, 'line-width': 24 } });
  // Lo que se compartiría de la ruta que se está guardando
  map.addLayer({ id: 'compartir', type: 'line', source: 'compartir', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#f59e0b', 'line-opacity': 0.75, 'line-width': lineW(14, 26) } });
  // Sombra suave + borde blanco: la ruta se ve encima de la red, no como parte de ella
  map.addLayer({ id: 'route-shadow', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#111827', 'line-opacity': 0.25, 'line-blur': 2, 'line-width': lineW(10, 18) } });
  map.addLayer({ id: 'route-casing', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': lineW(7, 14) } });
  map.addLayer({ id: 'route', type: 'line', source: 'route', filter: ['!', ['in', ['get', 'cat'], ['literal', ['pie', 'anden']]]], layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': catColor, 'line-width': lineW(4, 9) } });
  map.addLayer({ id: 'route-walk', type: 'line', source: 'route', filter: ['==', ['get', 'cat'], 'pie'], layout: { 'line-join': 'round' },
    paint: { 'line-color': CAT.pie.color, 'line-width': lineW(4, 9), 'line-dasharray': [1, 1.2] } });
  // Andén: café a rayas largas (se va despacio, el peatón tiene prioridad)
  map.addLayer({ id: 'route-anden', type: 'line', source: 'route', filter: ['==', ['get', 'cat'], 'anden'], layout: { 'line-join': 'round' },
    paint: { 'line-color': CAT.anden.color, 'line-width': lineW(4, 9), 'line-dasharray': [2.2, 0.9] } });
  // Zona invisible y ancha sobre la ruta para poder agarrarla con el dedo y arrastrarla
  map.addLayer({ id: 'route-hit', type: 'line', source: 'route', paint: { 'line-color': '#000', 'line-opacity': 0, 'line-width': 26 } });
  // Puntos de paso de "Tu ruta" fuera del modo de ajuste (en ese modo son marcadores que se arrastran)
  map.addLayer({ id: 'vias', type: 'circle', source: 'vias',
    paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 3, 16, 5], 'circle-color': '#ffffff', 'circle-stroke-color': '#1d4ed8', 'circle-stroke-width': 2.5 } });
  // Semáforos de la ruta elegida
  map.addLayer({ id: 'signals', type: 'circle', source: 'signals', minzoom: 12.5,
    paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 4, 17, 7], 'circle-color': '#1f2937', 'circle-stroke-color': '#fbbf24', 'circle-stroke-width': 2 } });
  // Atajo en borrador
  map.addLayer({ id: 'draft-line', type: 'line', source: 'draft', filter: ['==', ['geometry-type'], 'LineString'],
    paint: { 'line-color': NET.atajo, 'line-width': 5, 'line-dasharray': [1.5, 1] } });
  map.addLayer({ id: 'draft-pts', type: 'circle', source: 'draft', filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': ['match', ['get', 'kind'], 'mid', 5, 8], 'circle-color': ['match', ['get', 'kind'], 'ok', '#0e9f6e', 'bad', '#e02424', '#ffffff'],
      'circle-stroke-color': '#365314', 'circle-stroke-width': 2 } });
  SV.addLayers(); // cicloparqueaderos y talleres
  applyLayerVisibility();
  updateNetEmphasis();
});

function setGeo(id, data) {
  geo[id] = data;
  const src = map.getSource(id);
  if (src) src.setData(data);
}
const pointsFC = (pts, props = {}) => ({ type: 'FeatureCollection', features: pts.map((p) => ({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: p } })) });

// ------------------------------------------------------------------ Utilidades UI
let toastTimer;
function toast(msg, ms = 2800, action = null) {
  const t = $('toast');
  t.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.textContent = action.label;
    b.onclick = () => { t.classList.remove('show'); action.fn(); };
    t.appendChild(b);
  }
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clock = (d) => d.toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' });
const pad2 = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const hhmm = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
function dayWord(d) {
  const now = new Date();
  if (sameDay(d, now)) return 'hoy';
  if (sameDay(d, addDays(now, 1))) return 'mañana';
  return `${DIAS[d.getDay()].slice(0, 3)} ${d.getDate()} ${MESES[d.getMonth()]}`;
}
const fmtPlan = (d) => `${dayWord(d)} · ${clock(d)}`;
const timeLabel = (t) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); const d = new Date(); d.setHours(h, m, 0, 0); return clock(d); };

function setSheetHeight() {
  const sh = $('sheet');
  const nb = $('navBottom');
  let h = 0;
  if (!sh.classList.contains('hidden') && window.innerWidth < 700) h = sh.offsetHeight;
  if (!nb.classList.contains('hidden')) h = nb.offsetHeight;
  if (!$('drawActions').classList.contains('hidden')) h = $('drawActions').offsetHeight + 12;
  if (!$('editActions').classList.contains('hidden')) h = $('editActions').offsetHeight + 12;
  document.documentElement.style.setProperty('--sheet-h', h + 'px');
  const tb = $('topbar');
  const topH = tb.classList.contains('hidden') ? 0 : tb.getBoundingClientRect().bottom;
  document.documentElement.style.setProperty('--top-h', topH + 'px');
  // Con la hoja alta en un celular no caben los tres botones flotantes: se deja solo "mi ubicación"
  const fabs = $('fabs');
  fabs.classList.remove('crowded');
  if (window.innerWidth < 700 && window.innerHeight - h - 36 - fabs.offsetHeight < topH + 8) fabs.classList.add('crowded');
}
// view = 'route' para las hojas de la ruta: se pueden minimizar para ver el mapa
function showSheet(html, view = '') {
  const sh = $('sheet');
  $('sheetBody').innerHTML = html;
  sh.dataset.view = view;
  sh.classList.toggle('min', view === 'route' && S.sheetMin);
  sh.classList.remove('hidden');
  sh.scrollTop = 0;
  CM.sheetChanged();
  updateChrome();
  requestAnimationFrame(setSheetHeight);
}
function setSheetMin(min) {
  const sh = $('sheet');
  if (sh.dataset.view !== 'route' || sh.classList.contains('hidden')) return;
  S.sheetMin = min;
  sh.classList.toggle('min', min);
  sh.scrollTop = 0;
  requestAnimationFrame(setSheetHeight);
}
function hideSheet() { $('sheet').classList.add('hidden'); setGeo('compartir', empty); updateChrome(); setSheetHeight(); }
// Después de cerrar una hoja: si hay ruta, vuelve la de la ruta
function restoreSheet() { if (S.routes && !S.nav) renderRouteSheet(); }
function mapPadding() {
  const wide = window.innerWidth >= 700;
  const sh = $('sheet').classList.contains('hidden') ? 0 : $('sheet').offsetHeight;
  const top = ($('topbar').getBoundingClientRect().bottom || 150) + 20;
  return wide ? { top, bottom: 40, left: 480, right: 60 } : { top, bottom: sh + 30, left: 40, right: 40 };
}

// ------------------------------------------------------------------ Marcadores
function el(cls, text) { const d = document.createElement('div'); d.className = cls; if (text) d.textContent = text; return d; }
const meEl = el('me'); meEl.appendChild(el('cone hidden'));
const meMarker = new maplibregl.Marker({ element: meEl, rotationAlignment: 'map' });
const toMarker = new maplibregl.Marker({ element: el('pin'), anchor: 'bottom', offset: [0, -6] });
const fromMarker = new maplibregl.Marker({ element: el('pin from') });
const tempMarker = new maplibregl.Marker({ element: el('pin'), anchor: 'bottom', offset: [0, -6] });
// Dónde la ruta da una vuelta o va mucho por andén: ahí conviene ajustarla o dibujar un atajo
const issueEl = el('issue-pin', '!');
issueEl.setAttribute('role', 'button');
issueEl.setAttribute('aria-label', 'Aquí la ruta se puede mejorar');
const issueMarker = new maplibregl.Marker({ element: issueEl });
let stopMarkers = [];

function updateMarkers() {
  if (S.to) toMarker.setLngLat(llOf(S.to)).addTo(map); else toMarker.remove();
  if (S.from) fromMarker.setLngLat(llOf(S.from)).addTo(map); else fromMarker.remove();
  stopMarkers.forEach((m) => m.remove());
  stopMarkers = S.stops.map((p, i) => new maplibregl.Marker({ element: el('pin stop', String(i + 1)) }).setLngLat(llOf(p)).addTo(map));
  $('fromLabel').textContent = S.from ? S.from.label : 'Mi ubicación';
  $('toLabel').textContent = S.to ? S.to.label : '¿A dónde vas?';
  $('toLabel').classList.toggle('placeholder', !S.to);
  $('stopsList').innerHTML = S.stops.map((p, i) => `<div class="stop-row"><button class="field" data-stop="${i}"><span class="dot dot-stop">${i + 1}</span><span>${esc(p.label)}</span></button>
    <button class="stop-x" data-rmstop="${i}" aria-label="Quitar parada ${i + 1}">×</button></div>`).join('');
  $('addStopBtn').classList.toggle('hidden', !S.to || S.stops.length >= MAX_STOPS);
  updateChrome();
}

// Muestra u oculta los accesos rápidos según lo que esté pasando
function updateChrome() {
  const idle = !S.to && !S.nav && !S.draw && $('sheet').classList.contains('hidden');
  $('favChips').classList.toggle('hidden', !idle);
  if (idle) renderFavChips();
  requestAnimationFrame(setSheetHeight);
}

// ------------------------------------------------------------------ Ciclovía y hora de salida
// S.plan = null (salir ya) | { mode: 'depart' | 'arrive', when: ISO }
const planWhen = () => (S.plan ? new Date(S.plan.when) : new Date());
const arriveMode = () => S.plan?.mode === 'arrive';
// Hora de salida que define si hay Ciclovía. Si se planea la llegada, se usa la salida
// calculada para la ruta elegida (o media hora antes mientras no hay ruta).
function departRef() {
  if (!arriveMode()) return planWhen();
  return S.routes?.[S.selected]?.depart || new Date(planWhen().getTime() - 30 * 60000);
}
// Vías sin carros a esa hora: 0 = ninguna, 1 = Ciclovía, 2 = evento (Ciclovía Nocturna…), 3 = ambas
const cvAt = (d) => (S.cvMode === 'off' ? 0 : (S.cvMode === 'on' || cicloviaStatus(d).active ? 1 : 0) | (eventAt(d) ? 2 : 0));
const cvActive = () => cvAt(departRef());

// ------------------------------------------------------------------ Eventos de hoy (data/eventos.json)
// Ciclovía Nocturna, ciclopaseos y otros: se muestran solos mientras están vigentes y desaparecen al terminar.
const eventAt = (d) => !!S.event && d >= S.event.t0 && d < S.event.t1;
const eventShown = () => !!S.event && Date.now() >= S.event.tv && Date.now() < S.event.t1;
const eventMode = () => eventShown() && $('lyrEv').checked;
const EV_ICON = { alumbrado: '🎄', actividad: '🎁', hidratacion: '💧', salud: '🩺', mascotas: '🐾', musica: '🥁' };
const EV_KIND = { alumbrado: 'Alumbrado navideño', actividad: 'Actividades', hidratacion: 'Hidratación', salud: 'Salud', mascotas: 'Mascotas', musica: 'Música y baile' };
const EV_MAIN = ['alumbrado', 'actividad'];
let eventMarkers = [];
// Corredores con nombre para las instrucciones: los de la Ciclovía (1…) y los del evento (EVENT_ID…)
function cvInfo() {
  const a = [...S.meta.ciclovia];
  (S.event?.sure || []).forEach((t, i) => { a[EVENT_ID + i - 1] = { nombre: t.nombre, label: 'la ' + S.event.corto }; });
  return a;
}
async function loadEvents() {
  try {
    const list = (await fetch('data/eventos.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : { eventos: [] }))).eventos || [];
    const next = list.map((e) => ({ ...e, t0: +new Date(e.inicio), t1: +new Date(e.fin), tv: +new Date(e.mostrarDesde || e.inicio) }))
      .filter((e) => Date.now() >= e.tv && Date.now() < e.t1).sort((a, b) => a.t0 - b.t0)[0];
    if (!next) return;
    next.sure = next.tramos.filter((t) => t.confirmado !== false);
    S.event = next;
    S.graph.setEvent(next.sure.map((t) => t.coords));
    S.legCache = new Map();
    setGeo('event', { type: 'FeatureCollection', features: next.tramos.map((t) => ({ type: 'Feature',
      properties: { n: t.nombre, d: t.detalle, ok: t.confirmado === false ? 0 : 1 }, geometry: { type: 'MultiLineString', coordinates: t.coords } })) });
    eventMarkers = next.puntos.map((p, i) => {
      const d = el('ev-pin ' + p.tipo + (EV_MAIN.includes(p.tipo) ? ' main' : ''), EV_ICON[p.tipo] || '📍');
      d.setAttribute('role', 'button');
      d.setAttribute('aria-label', `${EV_KIND[p.tipo] || 'Evento'}: ${p.nombre}, ${p.lugar}`);
      d.addEventListener('click', (ev) => { if (S.edit || S.draw || S.nav || S.pick) return; ev.stopPropagation(); showEventPoint(i); });
      return new maplibregl.Marker({ element: d }).setLngLat([p.lon, p.lat]);
    });
    $('lyrEvName').textContent = `${next.emoji || '📅'} ${next.corto} (hoy)`;
    renderCvChip();
    if (S.routes && !S.nav) computeRoutes(false);
  } catch (e) { console.warn('eventos', e); }
}
let eventOn = null;
function updateEvent() {
  const on = eventMode();
  for (const id of EV_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  $('lyrEvRow').classList.toggle('hidden', !eventShown());
  if (on === eventOn) return;
  eventOn = on;
  for (const m of eventMarkers) if (on) m.addTo(map); else m.remove();
}
const evFar = () => document.body.classList.toggle('ev-far', map.getZoom() < 12.3);
map.on('zoom', evFar); evFar();
function showEventPoint(i) {
  const p = S.event.puntos[i];
  S.tapped = { lon: p.lon, lat: p.lat, label: p.nombre === EV_KIND[p.tipo] ? `${p.nombre} · ${p.lugar}` : p.nombre, sub: p.lugar };
  const canStop = S.to && S.stops.length < MAX_STOPS;
  map.easeTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 14), padding: { bottom: window.innerWidth < 700 ? 260 : 0 }, duration: 500 });
  showSheet(`<div class="place ev-place"><div class="ev-kind">${EV_ICON[p.tipo] || ''} ${esc(EV_KIND[p.tipo] || '')}</div>
    <div><div class="title">${esc(p.nombre)}</div><div class="sub">${esc(p.lugar)}</div></div>
    <div class="ev-hour">🕕 ${esc(p.hora)}</div><p class="ev-text">${esc(p.detalle)}</p>
    <div class="row"><button class="btn-primary" data-act="goto">Ir aquí</button>${canStop ? '<button class="btn-secondary" data-act="addstop">+ Parada</button>' : ''}<button class="btn-secondary" data-act="event">Ver todo</button></div></div>`);
}
function showEventSheet() {
  const ev = S.event;
  if (!ev) return;
  const maybe = ev.tramos.filter((t) => t.confirmado === false);
  const order = Object.keys(EV_KIND);
  const pts = ev.puntos.map((p, i) => ({ p, i })).sort((a, b) => order.indexOf(a.p.tipo) - order.indexOf(b.p.tipo));
  showSheet(`<div class="place ev-place"><div><div class="title">${ev.emoji || ''} ${esc(ev.nombre)}</div><div class="sub">${esc(ev.horario)}</div></div>
    <p class="ev-text">${esc(ev.resumen)}</p>
    <p class="ev-leg"><span><i class="ln candy"></i>Vía cerrada a los carros</span>${maybe.length ? '<span><i class="ln maybe"></i>Probable, sin confirmar</span>' : ''}</p>
    <p class="ev-text small">${Date.now() < ev.t0 ? 'Cuando empiece, tus rutas la usarán.' : 'Tus rutas ya la usan'}${maybe.length ? `${Date.now() < ev.t0 ? ' Las' : '; las'} vías punteadas no se usan, por seguridad.` : '.'}</p>
    <ul class="list ev-list">${pts.map(({ p, i }) => `<li><button class="main" data-act="evpoint" data-id="${i}"><span class="ico">${EV_ICON[p.tipo] || '📍'}</span>
      <span class="txt"><div class="t">${esc(p.nombre)}</div><div class="s">${esc(p.lugar)} · ${esc(p.hora)}</div></span></button></li>`).join('')}</ul>
    <details class="ev-tramos"><summary>Los ${ev.sure.length} tramos</summary><ul>${ev.sure.map((t) => `<li><b>${esc(t.nombre)}:</b> ${esc(t.detalle)}</li>`).join('')}</ul>
      ${maybe.length ? `<b>Sin confirmar</b><ul>${maybe.map((t) => `<li><b>${esc(t.nombre)}:</b> ${esc(t.detalle)}</li>`).join('')}</ul>` : ''}</details>
    <p class="small ev-src">Fuente: ${ev.fuentes.map((f) => `<a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.nombre)}</a>`).join(' · ')}</p>
    <div class="row"><button class="btn-secondary" data-act="evmap">Ver en el mapa</button><button class="btn-secondary" data-act="evopts">Opciones</button><button class="btn-secondary" data-act="closesheet">Cerrar</button></div></div>`);
}
function fitEvent() {
  const b = new maplibregl.LngLatBounds();
  for (const t of S.event.tramos) for (const l of t.coords) for (const c of l) b.extend(c);
  map.fitBounds(b, { padding: mapPadding(), duration: 700 });
}
const eventClock = (t) => { const d = new Date(t); return d.getHours() === 0 && d.getMinutes() === 0 ? 'medianoche' : clock(d); };
function renderCvChip() {
  // La hora planeada ya pasó: volver a "salir ya"
  if (S.plan && planWhen() < new Date(Date.now() - (arriveMode() ? 0 : 10 * 60000))) S.plan = null;
  const st = cicloviaStatus(departRef());
  let text;
  if (S.cvMode === 'on') text = 'Ciclovía: planeando como activa';
  else if (S.cvMode === 'off') text = 'Ciclovía: no se usa';
  else if (S.plan && eventAt(departRef())) text = 'Con ' + S.event.corto;
  else if (!S.plan && eventShown()) text = eventAt(new Date()) ? `${S.event.corto} · hasta ${eventClock(S.event.t1)}` : `${S.event.corto} · hoy ${eventClock(S.event.t0)}`;
  else if (S.plan) text = st.active ? 'Con Ciclovía' : 'Sin Ciclovía';
  else if (st.active) text = 'Ciclovía activa · hasta las 2 p. m.';
  else text = 'Próxima Ciclovía: ' + (st.next ? dayWord(st.next) : '—');
  const evChip = eventShown() && S.cvMode === 'auto';
  $('cvChip').innerHTML = `${evChip ? `<span class="ev-emoji">${S.event.emoji || '📅'}</span>` : '<span class="pill"></span>'}${esc(text)}`;
  $('cvChip').classList.toggle('ev', evChip);
  $('cvChip').classList.toggle('on', !evChip && !!cvActive());
  $('planLabel').textContent = !S.plan ? 'Salir ya' : (arriveMode() ? 'Llegar ' : 'Salir ') + fmtPlan(planWhen());
  $('planChip').classList.toggle('plan-on', !!S.plan);
  applyLayerVisibility();
  // Sin plan, la Ciclovía empieza o termina con el reloj: recalcular cuando cambie
  const now = cvActive();
  if (!S.plan && S.cvWasActive !== null && now !== S.cvWasActive && S.routes && !S.nav) computeRoutes(false);
  S.cvWasActive = now;
}
function applyLayerVisibility() {
  if (!map.getLayer('net-ciclorruta')) return;
  const bike = $('lyrBike').checked ? 'visible' : 'none';
  for (const id of [...NET_LAYERS, 'net-oneway', 'net-hit']) map.setLayoutProperty(id, 'visibility', bike);
  // En el modo de ajuste la línea de la ruta se agarra más fácil
  map.setPaintProperty('route-hit', 'line-width', S.edit ? 44 : 26);
  // Con Ciclovía activa (o planeada) los corredores se muestran siempre y resaltados
  const on = !!(cvActive() & 1);
  updateEvent();
  document.body.classList.toggle('editing', !!(S.edit || S.draw));
  for (const id of ['ciclovia', 'ciclovia-edge']) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  map.setLayoutProperty('ciclovia-off', 'visibility', !on && $('lyrCv').checked ? 'visible' : 'none');
  // Mientras se modifica la ruta, los semáforos se ocultan para ver bien la línea que se arrastra
  map.setLayoutProperty('signals', 'visibility', $('lyrSig').checked && !S.edit ? 'visible' : 'none');
  SV.updateVisibility();
  CM.updateVisibility();
}
// setPlan(null) = salir ya; setPlan(fecha) = salir a esa hora; setPlan(fecha, true, 'arrive') = llegar a esa hora
function setPlan(d, recompute = true, mode = 'depart') {
  S.plan = d && d > new Date(Date.now() + 60000) ? { mode, when: d.toISOString() } : null;
  S.cvWasActive = null;
  renderCvChip();
  if (recompute && S.routes && !S.nav) computeRoutes(false);
}

// ------------------------------------------------------------------ Puntos
function nearbyLabel(ll) {
  const g = S.graph;
  if (!g) return 'Punto en el mapa';
  const named = (e) => !!S.names.n[g.ename[e]] && !(g.efl[e] & FL.SHORTCUT);
  // Preferir el nombre de una calle; si no hay, el de un sendero o parque
  let s = g.nearestEdge(ll[0], ll[1], 200, (e) => named(e) && g.ert[e] !== 8);
  if (!s || s.dist > 90) s = g.nearestEdge(ll[0], ll[1], 120, named);
  return s && s.dist < 90 ? S.names.n[g.ename[s.e]] : 'Punto en el mapa';
}
function setPoint(target, p) {
  tempMarker.remove();
  clearVias(); // otro destino, partida o paradas: los cambios hechos a mano ya no aplican
  S.step = 'base'; S.lastSaved = null; S.sheetMin = false;
  if (target === 'to') S.to = p;
  else if (target === 'from') S.from = p;
  else if (target === 'stop') { if (p) S.stops.push(p); }
  else if (target.startsWith('stop:')) { const i = +target.slice(5); if (p) S.stops[i] = p; }
  updateMarkers();
  if (target === 'to' && p) addRecent(p);
  maybeRoute();
}
function maybeRoute() {
  if (!S.to) { hideSheet(); clearRoutes(); return; }
  const from = S.from ? llOf(S.from) : S.me?.ll;
  if (!from) {
    showSheet(`<div class="place"><div><div class="title">¿Desde dónde sales?</div>
      <div class="sub">Activa tu ubicación o elige el punto de partida.</div></div>
      <div class="row"><button class="btn-primary" data-act="gps">Usar mi ubicación</button><button class="btn-secondary" data-act="pickfrom">Elegir partida</button></div></div>`);
    S.pendingRoute = true;
    return;
  }
  computeRoutes(true);
}
function addRecent(p) {
  const r = { lon: p.lon, lat: p.lat, label: p.label, sub: p.sub };
  S.recents = [r, ...S.recents.filter((x) => x.label !== p.label)].slice(0, 8);
  store.set('cb.recents', S.recents);
}
function resetTrip() {
  if (S.edit) endEdit(false);
  clearVias();
  S.step = 'base'; S.lastSaved = null; S.returnDraft = null; S.sheetMin = false;
  if (S.selected === 'ciclovia' || S.selected === 'ciclistas') S.selected = 'segura';
  S.autoSel = true;
  S.to = null; S.from = null; S.stops = [];
  updateMarkers(); clearRoutes(); hideSheet();
}

// ------------------------------------------------------------------ Rutas
const PNAME = { segura: 'segura', rapida: 'rápida', fluida: 'fluida', ciclovia: 'Ciclovía', ciclistas: 'usada por ciclistas' };
const PCLASS = { segura: '', rapida: 'fast', fluida: 'flow', custom: 'custom', ciclovia: 'cvr', ciclistas: 'com' };
const cvMeters = (r) => r?.byCat.ciclovia || 0; // metros de la ruta que van por la Ciclovía o por un evento
function clearRoutes() {
  S.routes = null;
  setGeo('route', empty);
  setGeo('routeAlt', empty);
  setGeo('signals', empty);
  setGeo('vias', empty);
  issueMarker.remove();
  updateViaMarkers();
  updateNetEmphasis();
}
function routeFeatures(r) {
  const feats = [];
  let cur = null;
  for (const s of r.segs) {
    if (cur && cur.cat === s.cat) { cur.i1 = s.i1; continue; }
    if (cur) feats.push(cur);
    cur = { cat: s.cat, i0: s.i0, i1: s.i1 };
  }
  if (cur) feats.push(cur);
  return {
    type: 'FeatureCollection',
    features: feats.map((f) => ({ type: 'Feature', properties: { cat: f.cat },
      geometry: { type: 'LineString', coordinates: r.coords.slice(f.i0, f.i1 + 1) } })),
  };
}
function drawRoutes() {
  if (!S.routes) return;
  const sel = S.routes[S.selected];
  setGeo('route', sel ? routeFeatures(sel) : empty);
  const alts = S.nav || S.edit || S.step === 'ready' ? [] : S.routes.groups.filter((g) => g.key !== S.selected)
    .map((g) => ({ type: 'Feature', properties: { profile: g.key }, geometry: { type: 'LineString', coordinates: S.routes[g.key].coords } }));
  setGeo('routeAlt', { type: 'FeatureCollection', features: alts });
  setGeo('signals', sel ? pointsFC(sel.sigPts) : empty);
  setGeo('vias', sel && S.selected === 'custom' && !S.edit && !S.nav ? pointsFC(S.vias.flat()) : empty);
  const iss = sel && !S.nav ? routeIssues(sel)[0] : null;
  if (iss) issueMarker.setLngLat(iss.ll).addTo(map); else issueMarker.remove();
  updateViaMarkers();
  updateNetEmphasis();
}
function fitRoutes() {
  const all = S.routes.groups.flatMap((g) => S.routes[g.key].coords);
  if (!all.length) return;
  const b = new maplibregl.LngLatBounds(all[0], all[0]);
  for (const c of all) b.extend(c);
  map.fitBounds(b, { padding: mapPadding(), maxZoom: 16.5, duration: 700 });
}
const similar = (a, b) => Math.abs(a.length - b.length) / Math.max(a.length, 1) < 0.03 && Math.abs(a.safePct - b.safePct) < 0.05 && Math.abs(a.signals - b.signals) <= 1 && Math.abs(cvMeters(a) - cvMeters(b)) < 0.05 * Math.max(a.length, 1);
function groupRoutes(R) {
  const groups = [];
  for (const k of R.ciclovia ? ['ciclovia', ...PROFILE_KEYS] : PROFILE_KEYS) {
    const g = groups.find((x) => similar(R[x.key], R[k]));
    if (g) g.members.push(k); else groups.push({ key: k, members: [k] });
  }
  return groups;
}
// La ruta con la mayor Ciclovía posible a esa hora (o null si no hay o queda lejos), sin alargar el viaje más de un 80 %
function maxCicloviaRoute(R, inter) {
  const short = Math.min(...PROFILE_KEYS.map((k) => R[k].length));
  let best = null;
  for (const p of CV_PROFILES) {
    S.cvProfile = p;
    const r = planRoute(inter, 'ciclovia');
    if (!r || !r.cv) break;
    if (r.length <= 1.8 * short + 500) { best = r; break; }
  }
  if (!best || cvMeters(best) < 300) return null;
  // Si otra de las rutas ya va casi todo lo mismo por Ciclovía y es más corta, esa es
  return PROFILE_KEYS.map((k) => R[k]).find((r) => cvMeters(r) >= cvMeters(best) - 150 && r.time < best.time) || best;
}
const originLL = () => (S.from ? llOf(S.from) : S.me?.ll);
const routePoints = () => { const o = originLL(); return o && S.to ? [o, ...S.stops.map(llOf), llOf(S.to)] : null; };
const hasVias = (v = S.vias) => v.some((a) => a?.length);
// 'custom' (Tu ruta) se calcula con el perfil de la ruta recomendada que se modificó
const profileOf = (key) => (key === 'custom' ? S.customBase || 'segura' : key === 'ciclistas' ? 'segura' : key);
// Puntos intermedios en orden: los puntos de paso de cada tramo y luego su parada
function wpList(vias = S.vias) {
  const out = [];
  for (let leg = 0; leg <= S.stops.length; leg++) {
    (vias[leg] || []).forEach((ll, j) => out.push({ kind: 'via', leg, j, ll }));
    if (leg < S.stops.length) out.push({ kind: 'stop', stop: leg, ll: llOf(S.stops[leg]) });
  }
  return out;
}
// Ruta pasando por los puntos intermedios [{ll, kind: 'stop'|'via'}]. r.legs queda con un tramo
// por parada (para los avisos de la navegación) y r.wps con la posición de cada punto en la ruta.
function routeThrough(origin, inter, dest, profile, cv) {
  const r = S.graph.routeVia([origin, ...inter.map((w) => w.ll), dest], profile === 'ciclovia' ? S.cvProfile : profile, cv, S.legCache, [false, ...inter.map((w) => w.kind === 'via'), false]);
  if (!r) return null;
  const sub = r.legs, legs = [], wps = [];
  let len = 0, time = 0;
  for (let j = 0; j < sub.length; j++) {
    len += sub[j].length; time += sub[j].time;
    const w = inter[j];
    if (w) wps.push({ ...w, idx: sub[j].endIdx, pt: r.resolved?.[j + 1] || null });
    if (!w || w.kind === 'stop') { legs.push({ endIdx: sub[j].endIdx, length: len, time }); len = 0; time = 0; }
  }
  return { ...r, legs, wps };
}

function computeRoutes(fit) {
  const pts = routePoints();
  if (!pts) return maybeRoute();
  if (!inBogota(pts[0])) { showSheet(`<div class="place"><div class="title">Tu punto de partida está fuera de Bogotá</div><div class="sub">Elige un punto de partida dentro de la ciudad.</div><div class="row"><button class="btn-primary" data-act="pickfrom">Elegir partida</button></div></div>`); return; }
  if (pts.length === 2 && distM(pts[0], pts[1]) < 25) { toast('El destino está justo donde estás'); return; }
  S.pendingRoute = false;
  S.busy = true;
  if (!S.edit && !S.routes) showSheet('<h3>Calculando rutas…</h3>');
  setTimeout(() => {
    S.busy = false;
    const t0 = performance.now();
    const R = {}, wantCom = S.selected === 'ciclistas'; // estaba escogida la de otros ciclistas

    const stopsOnly = wpList([]);
    for (const k of PROFILE_KEYS) R[k] = planRoute(stopsOnly, k);
    const any = R.segura || R.rapida || R.fluida;
    if (!any) {
      showSheet('<div class="place"><div class="title">No encontramos una ruta</div><div class="sub">Prueba con un punto cercano a una vía.</div></div>');
      return;
    }
    for (const k of PROFILE_KEYS) if (!R[k]) R[k] = any;
    const mc = maxCicloviaRoute(R, stopsOnly);
    if (mc) R.ciclovia = mc;
    R.groups = groupRoutes(R);
    // Tu ruta (modificada a mano), junto a la recomendada de la que salió
    if (hasVias()) {
      R.custom = planRoute(wpList(), profileOf('custom'));
      if (!R.custom) {
        toast('No encontramos cómo pasar por ese punto', 3500);
        const prev = S.viaHistory.pop();
        S.vias = prev ? prev.vias : []; S.customBase = prev ? prev.base : null;
        if (prev) S.selected = prev.selected;
        R.custom = hasVias() ? planRoute(wpList(), profileOf('custom')) : null;
      }
    }
    if (R.custom) {
      // Los puntos de paso quedan sobre la vía que se eligió (y el círculo blanco encima de la línea)
      for (const w of R.custom.wps) if (w.kind === 'via' && w.pt && S.vias[w.leg]?.[w.j]) S.vias[w.leg][w.j] = round6(w.pt);
      const bg = R.groups.find((x) => x.members.includes(S.customBase)) || R.groups[0];
      R.groups = [{ key: 'custom', members: ['custom'] }, bg];
    } else if (S.selected === 'custom') S.selected = S.customBase || 'segura';
    console.info(`Rutas en ${Math.round(performance.now() - t0)} ms`);
    S.routes = R;
    // Con Ciclovía se recomienda la que más la aprovecha, salvo que se haya escogido otra
    if (R.ciclovia && !R.custom && S.autoSel) S.selected = 'ciclovia';
    const g = R.groups.find((x) => x.members.includes(S.selected)) || R.groups[0];
    S.selected = g.key;
    drawRoutes();
    if (S.edit) updateEditUI(); else renderRouteSheet();
    renderCvChip();
    if (fit) fitRoutes();
    if (!S.stops.length && !hasVias()) setTimeout(() => suggestCom(R, wantCom), 60);
  }, 30);
}
// Si otro ciclista compartió un recorrido que sirve para este viaje, se agrega a las opciones (js/comunidad.js)
function suggestCom(R, want) {
  const o = originLL();
  if (S.routes !== R || S.nav || (S.edit && !want) || S.draw || drag || !o || !S.to) return;
  const sg = CM.suggest(o, llOf(S.to), R, (vias) => planRoute(vias.map((ll, j) => ({ kind: 'via', leg: 0, j, ll })), 'segura'));
  if (!sg) return;
  if (sg.same) R.com = { key: sg.same, n: sg.com.n }; // la recomendada ya va por ahí
  else {
    R.ciclistas = sg.route;
    R.groups = sg.top ? [{ key: 'ciclistas', members: ['ciclistas'] }, ...R.groups] : [...R.groups, { key: 'ciclistas', members: ['ciclistas'] }];
    if (want || (sg.top && S.autoSel && S.selected !== 'ciclovia')) S.selected = 'ciclistas';
    drawRoutes();
  }
  if (S.edit) updateEditUI();
  else if (!$('sheet').classList.contains('hidden') && $('sheet').dataset.view === 'route') { const y = $('sheet').scrollTop; renderRouteSheet(); $('sheet').scrollTop = y; }
}
function dropCom() {
  const R = S.routes;
  if (!R?.ciclistas) return;
  delete R.ciclistas;
  R.groups = R.groups.filter((g) => g.key !== 'ciclistas');
  if (S.selected === 'ciclistas') S.selected = R.groups[0].key;
  S.step = 'base';
  drawRoutes();
  renderRouteSheet();
}

// Calcula una ruta para la hora planeada y le pone hora de salida y de llegada.
// Si se planea la llegada, la salida depende de cuánto dura la ruta, y si hay Ciclovía
// depende de la salida: se ajusta un par de veces hasta que coincidan.
function planRoute(inter, k) {
  const o = originLL(), d = llOf(S.to);
  if (!arriveMode()) {
    const dep = planWhen();
    const r = routeThrough(o, inter, d, k, cvAt(dep));
    if (r) { r.depart = dep; r.arrive = new Date(dep.getTime() + r.time * 1000); }
    return r;
  }
  const arr = planWhen();
  let dep = new Date(arr.getTime() - 30 * 60000), r = null, cv = null;
  for (let i = 0; i < 3; i++) {
    const c = cvAt(dep);
    if (r && c === cv) break;
    cv = c;
    r = routeThrough(o, inter, d, k, cv);
    if (!r) return null;
    dep = new Date(arr.getTime() - r.time * 1000);
  }
  r.depart = dep; r.arrive = arr;
  return r;
}

function barHtml(r) {
  return '<div class="bar">' + Object.keys(CAT).filter((k) => r.byCat[k])
    .map((k) => `<span style="width:${((r.byCat[k] / r.length) * 100).toFixed(1)}%;background:${CAT[k].color}" title="${CAT[k].label}"></span>`).join('') + '</div>';
}
function cvNames(r) {
  const ids = [...new Set(r.segs.filter((s) => s.cv).map((s) => s.cv))];
  const info = cvInfo();
  return ids.filter((i) => i < EVENT_ID).map((i) => info[i - 1]?.nombre).filter(Boolean);
}
function evNames(r) {
  const ids = [...new Set(r.segs.filter((s) => s.cv >= EVENT_ID).map((s) => s.cv - EVENT_ID))];
  return ids.map((i) => S.event?.sure[i]?.nombre).filter(Boolean);
}
function groupTitle(g, n) {
  if (g.key === 'custom') return '✋ Tu ruta';
  if (g.key === 'ciclistas') return CM.comTitle(S.routes.ciclistas);
  if (S.routes?.custom) return 'Recomendada';
  if (g.key === 'ciclovia') return '🚴 Más Ciclovía';
  if (n === 1) return 'Ruta recomendada · segura, rápida y fluida';
  if (g.members.length === 3) return S.routes?.ciclovia ? 'Más directa' : 'Recomendada';
  if (g.members.length === 2) { const t = `${PNAME[g.members[0]]} y ${PNAME[g.members[1]]}`; return t[0].toUpperCase() + t.slice(1); }
  return 'Más ' + PNAME[g.key];
}
const sigText = (n) => `🚦 ${n}`;
function cardHtml(g, n) {
  const r = S.routes[g.key];
  const pct = Math.round(r.safePct * 100);
  return `<button class="route-card ${PCLASS[g.key]} ${S.selected === g.key ? 'selected' : ''}" data-route="${g.key}" aria-pressed="${S.selected === g.key}">
    <div class="rc-name">${groupTitle(g, n)}</div>
    <div class="rc-time">${fmtTime(r.time)}</div>
    ${arriveMode() ? `<div class="rc-meta rc-dep">Sal ${clock(r.depart)}</div>` : ''}
    <div class="rc-meta">${fmtDist(r.length)}${g.key === 'ciclovia' ? ` · ${fmtDist(cvMeters(r))} por Ciclovía` : ''} · <span title="Semáforos">${sigText(r.signals)}</span></div>
    ${barHtml(r)}
    <div class="rc-badge">${g.key === 'ciclovia' ? 'Recomendada' : `${pct}% protegida`}</div>
    ${S.routes.com?.key === g.key ? '<div class="rc-com">👥 Otros van por aquí</div>' : ''}
  </button>`;
}
function detailsHtml(r) {
  const parts = [];
  if (!S.plan) parts.push(`Sales ya, llegas <b>${clock(r.arrive)}</b>`);
  else if (arriveMode()) parts.push(`Para llegar <b>${fmtPlan(r.arrive)}</b>, sal a las <b>${clock(r.depart)}</b>`);
  else parts.push(`Sales <b>${fmtPlan(r.depart)}</b>, llegas <b>${clock(r.arrive)}</b>`);
  parts.push(`${r.signals} semáforo${r.signals === 1 ? '' : 's'}`);
  if ((r.byCat.pie || 0) > 20) parts.push(`${fmtDist(r.byCat.pie)} a pie`);
  if (S.selected === 'ciclovia') {
    const q = PROFILE_KEYS.map((k) => S.routes[k]).reduce((a, b) => (b.time < a.time ? b : a));
    if (q !== r && r.time - q.time > 60) parts.push(`${diffText(r, q)} frente a la más rápida`);
  }
  if (r === S.routes.ciclistas) parts.push(`${diffText(r, S.routes.segura)} frente a la más segura`);
  if (r === S.routes.custom) parts.push(`${diffText(r, S.routes[S.customBase])} frente a la recomendada`);
  return parts.join(' · ');
}
// "+2 min · +300 m" de una ruta frente a otra
function diffText(a, b) {
  if (!b) return '';
  const dt = Math.round((a.time - b.time) / 60), dd = a.length - b.length;
  const t = dt === 0 ? 'mismo tiempo' : `${dt > 0 ? '+' : '−'}${Math.abs(dt)} min`;
  return `${t} · ${dd >= 0 ? '+' : '−'}${fmtDist(Math.abs(dd))}`;
}
function notesHtml(r) {
  const out = [];
  if (r === S.routes.ciclistas) out.push(CM.comNote(r));
  const cvs = cvNames(r);
  if (cvs.length) out.push(`<div class="good">● Usa la Ciclovía: ${esc(cvs.join(', '))}</div>`);
  const evs = evNames(r);
  if (evs.length) {
    out.push(`<div class="good ev">${S.event.emoji || '●'} Usa la ${esc(S.event.corto)}: ${esc(evs.join(', '))}</div>`);
    if (r.arrive > new Date(S.event.t1)) out.push(`<div class="warn">⚠ La ${esc(S.event.corto)} termina a ${eventClock(S.event.t1)} y llegarías a las ${clock(r.arrive)}</div>`);
  }
  if (cvs.length && S.cvMode === 'auto') {
    const close = new Date(r.depart); close.setHours(0, CICLOVIA_END, 0, 0);
    if (r.arrive > close) out.push(`<div class="warn">⚠ La Ciclovía cierra a las 2 p. m. y llegarías a las ${clock(r.arrive)}</div>`);
  }
  if (!r.cv && S.cvMode === 'auto' && isCicloviaDay(r.depart)) {
    const open = new Date(r.depart); open.setHours(0, CICLOVIA_START, 0, 0);
    if (r.depart < open && r.arrive > open) out.push(`<div class="warn muted">● La Ciclovía abre a las 7 a. m.: si sales después de esa hora la ruta puede usarla</div>`);
  }
  if (arriveMode() && r.depart < new Date()) {
    out.push(`<div class="warn">⚠ Para llegar a tiempo debías salir a las ${clock(r.depart)}; si sales ya llegas a las ${clock(new Date(Date.now() + r.time * 1000))}</div>`);
  }
  const atajos = [...new Set(r.segs.filter((s) => s.cat === 'atajo').map((s) => S.names.n[s.name]).filter(Boolean))];
  if (atajos.length) {
    const names = atajos.map((a) => (/^atajo/i.test(a) ? `el ${a}` : `el atajo ${a}`));
    out.push(`<div class="good atajo">● Usa ${esc(names.join(' y '))}: ve despacio, el peatón tiene prioridad</div>`);
  }
  if ((r.byCat.avenida || 0) > 80) out.push(`<div class="warn">⚠ ${fmtDist(r.byCat.avenida)} por avenida sin cicloinfraestructura</div>`);
  if ((r.byCat.anden || 0) > 40) out.push(`<div class="warn muted anden">▮ ${fmtDist(r.byCat.anden)} por andén: ve despacio, el peatón tiene prioridad</div>`);
  if ((r.byCat.pie || 0) > 60) out.push(`<div class="warn muted">🚶 ${fmtDist(r.byCat.pie)} caminando con la bici</div>`);
  out.push(issueNote(r));
  return out.join('');
}
// Aviso de una vuelta innecesaria (se muestra también en el paso 1, que es corto)
function issueNote(r) {
  const loop = routeIssues(r).find((x) => x.type === 'loop');
  return loop ? `<div class="warn issue">↻ La ruta da una vuelta de unos ${fmtDist(loop.extra)} cerca de ${esc(nearbyLabel(loop.ll))}. <button class="link" data-act="issuefix">Ajustar ahí</button></div>` : '';
}

// Problemas de una ruta: dónde vuelve a pasar cerca de donde ya pasó (vuelta en U o rodeo) y tramos largos
// por andén o a pie. Ahí conviene ajustar la ruta o dibujar un atajo.
const issueCache = new WeakMap();
function routeIssues(r) {
  if (issueCache.has(r)) return issueCache.get(r);
  const out = [];
  const c = r.coords, cum = cumulative(c), total = cum[c.length - 1];
  const stopsAt = (r.legs || []).slice(0, -1).map((l) => cum[l.endIdx]);
  const CELL = 30, grid = new Map();
  let best = null, i = 0;
  for (let sv = 0; sv <= total; sv += 12) {
    while (i < c.length - 2 && cum[i + 1] < sv) i++;
    const L = cum[i + 1] - cum[i], t = L > 0 ? Math.min(1, (sv - cum[i]) / L) : 0;
    const ll = [c[i][0] + t * (c[i + 1][0] - c[i][0]), c[i][1] + t * (c[i + 1][1] - c[i][1])];
    const [x, y] = proj(ll[0], ll[1]);
    const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    for (let a = cx - 1; a <= cx + 1; a++) for (let b = cy - 1; b <= cy + 1; b++) {
      for (const q of grid.get(a * 100003 + b) || []) {
        const gap = sv - q.s;
        if (gap < 250 || Math.hypot(q.x - x, q.y - y) > 30 || stopsAt.some((z) => z > q.s && z < sv)) continue;
        if (!best || gap > best.extra) best = { type: 'loop', extra: gap, ll: q.ll };
      }
    }
    const k = cx * 100003 + cy;
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push({ s: sv, x, y, ll });
  }
  if (best) out.push(best);
  for (const cat of ['anden', 'pie']) {
    let run = null;
    const flush = () => { if (run && run.len >= 150) out.push({ type: cat, extra: run.len, ll: c[Math.floor((run.i0 + run.i1) / 2)] }); run = null; };
    for (const sg of r.segs) {
      if (sg.cat === cat) { if (!run) run = { len: 0, i0: sg.i0 }; run.len += sg.len; run.i1 = sg.i1; } else flush();
    }
    flush();
  }
  issueCache.set(r, out);
  return out;
}
// ¿La ruta se planeó con Ciclovía o solo con ciclorrutas?
const cvTitle = (r) => (r.cv & 2 ? esc(S.event?.corto || 'el evento') : 'Ciclovía');
function cvLine(r) {
  if (r.cv && cvMeters(r) < 50) return `<span class="cv-tag">${cvTitle(r)} activa, pero esta ruta no la usa</span>`;
  if (r.cv) return `<span class="cv-tag ${r.cv & 2 ? 'ev' : 'on'}">${fmtDist(cvMeters(r))} por ${cvTitle(r)}${!(r.cv & 2) && S.cvMode === 'on' ? ' (planeada como activa)' : ''}</span>`;
  if (S.cvMode === 'off') return '<span class="cv-tag">Sin Ciclovía (desactivada)</span>';
  return `<span class="cv-tag">Sin Ciclovía${S.plan ? ' a esa hora' : ' ahora'} · por ciclorrutas</span>`;
}
function isFavPoint(p) { return p && (p.favId || S.favs.some((f) => distM([f.lon, f.lat], llOf(p)) < 15)); }
// Lugar favorito a menos de r m (para nombrar la ruta "Casa → Trabajo" aunque se salga desde el GPS)
const favNear = (ll, r = 150) => { const f = ll && S.favs.find((x) => distM([x.lon, x.lat], ll) < r); return f ? favPoint(f) : null; };
const STEPS = [['base', 'Elige la base'], ['edit', 'Ajusta'], ['ready', 'Lista']];
function stepsHtml(cur) {
  const idx = STEPS.findIndex(([k]) => k === cur);
  return `<nav class="steps" aria-label="Pasos para armar la ruta">${STEPS.map(([k, l], i) =>
    `<button data-step="${k}" class="${i === idx ? 'on' : i < idx ? 'done' : ''}" ${i === idx ? 'aria-current="step"' : ''}><b>${i < idx ? '✓' : i + 1}</b>${l}</button>`).join('')}</nav>`;
}
// Resumen de una línea para la hoja minimizada
function summaryHtml(r) {
  return `<button class="sum" data-act="expand" aria-label="Ver detalles de la ruta"><b>${fmtTime(r.time)}</b><span>${fmtDist(r.length)} · ${Math.round(r.safePct * 100)}% protegida${S.selected === 'custom' ? ' · tu ruta' : ''}</span><i>⌃</i></button>`;
}
function legendHtml(r) {
  return Object.entries(CAT).filter(([k]) => r.byCat[k]).map(([k, v]) => `<span><i class="${k === 'pie' || k === 'anden' ? 'dash' : ''}" style="--c:${v.color}"></i>${v.label}</span>`).join('');
}
function routeHead() {
  const favBtn = isFavPoint(S.to) ? '' : `<button class="link" data-act="favto">☆ Guardar lugar</button>`;
  return `<div class="sheet-head"><h3>Hacia ${esc(S.to.label)}</h3>${favBtn}</div>`;
}
function renderRouteSheet() {
  if (!S.routes) return;
  if (S.step === 'ready') renderReadySheet(); else renderBaseSheet();
}
// Paso 1: elegir la ruta base entre las recomendadas
function renderBaseSheet() {
  S.step = 'base';
  const R = S.routes, sel = R[S.selected], n = R.groups.length;
  const sub = [S.stops.length ? `Con ${S.stops.length} parada${S.stops.length > 1 ? 's' : ''}` : '', cvLine(sel)].filter(Boolean).join(' · ');
  const small = R.groups.filter((g) => g.key !== 'ciclovia' && g.key !== 'ciclistas').length; // la de Ciclovía y la de otros ciclistas ocupan todo el ancho
  const cards = `<div class="cards ${n === 1 ? 'one' : small === 3 ? 'c3' : small === 1 && n > 1 ? 'one' : ''}">${R.groups.map((g) => cardHtml(g, n)).join('')}</div>`;
  showSheet(`${stepsHtml('base')}${routeHead()}${summaryHtml(sel)}
    <div class="more">${sub ? `<div class="sub-head">${sub}</div>` : ''}${cards}<div class="details">${detailsHtml(sel)}</div>${issueNote(sel)}</div>
    <div class="sheet-actions"><button class="btn-secondary" data-act="editroute">✋ Ajustar</button><button class="btn-primary" data-act="toready">Usar esta ›</button><button class="btn-secondary icon" data-act="close" aria-label="Cerrar">✕</button></div>`, 'route');
  if (!store.get('cb.tipSteps', false)) {
    store.set('cb.tipSteps', true);
    setTimeout(() => toast('Arma tu ruta en 3 pasos: elige la base, ajústala a tu gusto y queda lista', 5500), 900);
  }
}
// Paso 3: la ruta lista para salir o guardarla
function renderReadySheet() {
  S.step = 'ready';
  const R = S.routes, sel = R[S.selected];
  const g = R.groups.find((x) => x.key === S.selected) || { key: S.selected, members: [S.selected] };
  const title = S.selected === 'custom' ? '✋ Tu ruta' : S.selected === 'ciclistas' ? CM.comTitle(sel) : S.selected === 'ciclovia' ? '🚴 Más Ciclovía' : g.members.length === 3 || R.groups.length === 1 ? 'Ruta recomendada' : 'Más ' + PNAME[g.key];
  const pct = Math.round(sel.safePct * 100);
  const saved = S.lastSaved ? `<div class="saved-note">✓ Guardada como «${esc(S.lastSaved.name)}»
      <small>¿Vuelves por otras calles? Toca <b>↩ Regreso</b> y arma la ruta de vuelta.</small></div>` : '';
  showSheet(`${stepsHtml('ready')}${routeHead()}${summaryHtml(sel)}
    <div class="more">${saved}
      <div class="ready-card ${PCLASS[S.selected] || ''}"><div class="rc-name">${title}</div>
        <div class="rc-row"><span class="rc-time">${fmtTime(sel.time)}</span><span class="rc-meta">${fmtDist(sel.length)} · ${sigText(sel.signals)} · <b>${pct}% protegida</b></span></div>${barHtml(sel)}${S.routes.com?.key === S.selected ? `<div class="rc-com">👥 Otros ciclistas van por aquí</div>` : ''}</div>
      <div class="details">${cvLine(sel)} · ${detailsHtml(sel)}</div>
      <div class="notes">${notesHtml(sel)}</div>${SV.parkingNote()}
      <details class="legend-box"><summary>¿Qué significan los colores?</summary><div class="legend">${legendHtml(sel)}</div>
        <p class="small">La línea gruesa es tu ruta. Debajo, en verde, la red de ciclorrutas: continua = ciclorruta, a rayas = bicicarril, delgada = vía compartida, puntos = atajo; las flechas marcan un solo sentido. Toca cualquier línea verde para saber qué es.</p></details>
      <button class="link" data-act="editroute">‹ Volver a ajustar la ruta</button>
    </div>
    <div class="sheet-actions"><button class="btn-primary" data-act="start">▶ Iniciar</button>${S.lastSaved ? '<button class="btn-secondary" data-act="returntrip">↩ Regreso</button>' : '<button class="btn-secondary" data-act="savetrip">Guardar</button>'}<button class="btn-secondary icon" data-act="close" aria-label="Cerrar">✕</button></div>`, 'route');
}
const ICO_EDIT = '<svg viewBox="0 0 24 24"><path d="M3 19c3.5 0 4-6 9-7s5.5-7 9-7"/><circle cx="12" cy="12" r="3" fill="#fff"/><path d="M12 15.5V21M9.5 18.5 12 21l2.5-2.5"/></svg>';
function selectRoute(key) {
  if (!S.routes) return;
  const g = S.routes.groups.find((x) => x.members.includes(key));
  if (!g) return;
  S.selected = g.key;
  S.autoSel = g.key === 'ciclovia';
  S.lastSaved = null;
  drawRoutes();
  renderRouteSheet();
  if (arriveMode()) renderCvChip();
}

// ------------------------------------------------------------------ Favoritos
const FAV_ICONS = ['🏠', '💼', '❤️', '🎓', '💪', '🛒', '🌳', '☕', '🏥', '⭐'];
const FAV_QUICK = [['Casa', '🏠'], ['Trabajo', '💼'], ['Novia', '❤️'], ['Universidad', '🎓'], ['Gimnasio', '💪']];
let favDraft = null;
function showFavSheet(p, fav = null) {
  const used = new Set(S.favs.map((f) => f.name.toLowerCase()));
  const suggest = fav ? fav.name : (FAV_QUICK.find(([n]) => !used.has(n.toLowerCase())) || ['', '⭐'])[0];
  favDraft = { p, id: fav?.id || null, icon: fav?.icon || (FAV_QUICK.find(([n]) => n === suggest)?.[1] || '⭐') };
  showSheet(`<div class="place"><div class="title">${fav ? 'Editar lugar' : 'Guardar lugar favorito'}</div>
    <div class="sub">${esc(fav ? fav.addr || fav.name : p.label)}</div>
    <div class="seg" id="favQuick">${FAV_QUICK.map(([n, i]) => `<button data-qname="${n}" data-qicon="${i}">${i} ${n}</button>`).join('')}</div>
    <input id="favName" class="input" maxlength="30" placeholder="Nombre (p. ej. Casa de mi mamá)" value="${esc(suggest)}">
    <div class="emoji-row" id="favIcons">${FAV_ICONS.map((i) => `<button data-icon="${i}" class="${i === favDraft.icon ? 'on' : ''}" aria-label="Ícono ${i}">${i}</button>`).join('')}</div>
    <div class="row"><button class="btn-primary" data-act="favsave">Guardar</button><button class="btn-secondary" data-act="${S.routes ? 'back' : 'closesheet'}">Cancelar</button></div></div>`);
}
function saveFavFromSheet() {
  const name = $('favName').value.trim();
  if (!name) { toast('Escribe un nombre'); return; }
  const { p, id, icon } = favDraft;
  if (id) {
    const f = S.favs.find((x) => x.id === id);
    if (f) { f.name = name; f.icon = icon; f.updated = nowIso(); }
  } else {
    S.favs.push({ id: uid(), name, icon, lon: p.lon, lat: p.lat, addr: p.sub && p.label === name ? p.sub : p.label, created: nowIso() });
  }
  saveFavs();
  toast(`${icon} ${name} guardado`);
  if (S.to && !id && distM(llOf(S.to), llOf(p)) < 1) S.to = { ...S.to, favId: S.favs[S.favs.length - 1].id };
  if (favDraft.fromSaved) showSavedSheet(); else if (S.routes) renderRouteSheet(); else hideSheet();
  favDraft = null;
}
const favPoint = (f) => ({ lon: f.lon, lat: f.lat, label: `${f.icon} ${f.name}`, sub: f.addr, favId: f.id });
function renderFavChips() {
  $('favChips').innerHTML = (S.favs.length
    ? S.favs.map((f) => `<button class="chip" data-fav="${f.id}">${f.icon} ${esc(f.name)}</button>`).join('')
    : '<button class="chip" data-act="savedhelp">☆ Guarda tus lugares favoritos</button>')
    + '<button class="chip chip-taller" data-act="near">🔧 Talleres cerca</button><button class="chip chip-atajo" data-act="drawsc">✏️ Dibujar un atajo</button>';
}
$('favChips').addEventListener('click', (ev) => {
  const b = ev.target.closest('button');
  if (!b) return;
  if (b.dataset.fav) { const f = S.favs.find((x) => x.id === b.dataset.fav); if (f) setPoint('to', favPoint(f)); }
  else if (b.dataset.act === 'drawsc') startDraw();
  else if (b.dataset.act === 'near') SV.showNear();
  else showSavedSheet();
});

// ------------------------------------------------------------------ Rutas guardadas
const DAY_LETTERS = ['D', 'L', 'M', 'M', 'J', 'V', 'S'];
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
function whenLabel(w) {
  const t = w?.time ? ` · ${w.mode === 'arrive' ? 'llegar' : 'salir'} ${timeLabel(w.time)}` : '';
  if (!w || w.type === 'none') return 'Cualquier día' + t;
  if (w.type === 'cv') return 'Domingos y festivos (Ciclovía)' + t;
  if (w.type === 'days') {
    const d = w.days || [];
    const lbl = d.length === 5 && [1, 2, 3, 4, 5].every((x) => d.includes(x)) ? 'Entre semana'
      : WEEK_ORDER.filter((x) => d.includes(x)).map((x) => DIAS[x].slice(0, 3)).join(', ');
    return (lbl || 'Días de la semana') + t;
  }
  if (w.type === 'date') { const [y, m, dd] = w.date.split('-').map(Number); return dayWord(new Date(y, m - 1, dd)) + t; }
  return '';
}
function matchesToday(w) {
  const now = new Date();
  if (!w) return false;
  if (w.type === 'cv') return isCicloviaDay(now) && now.getHours() * 60 + now.getMinutes() < CICLOVIA_END;
  if (w.type === 'days') return (w.days || []).includes(now.getDay());
  if (w.type === 'date') return w.date === isoDate(now);
  return false;
}
// Próxima fecha de una ruta guardada (salida o llegada según w.mode; null = salir ya)
function nextOccurrence(w) {
  const now = new Date();
  const at = (d, t) => { const x = new Date(d); const [h, m] = (t || '07:00').split(':').map(Number); x.setHours(h, m, 0, 0); return x; };
  if (!w || w.type === 'none') { if (w?.time) { const x = at(now, w.time); return x > now ? x : null; } return null; }
  if (w.type === 'cv') {
    if (cicloviaStatus(now).active && (!w.time || at(now, w.time) <= now)) return null;
    return nextCicloviaDate(now, w.time || '07:00');
  }
  if (w.type === 'days') {
    for (let i = 0; i < 8; i++) {
      const d = addDays(now, i);
      if (!(w.days || []).includes(d.getDay())) continue;
      if (i === 0) { if (!w.time || at(now, w.time) <= now) return null; return at(now, w.time); }
      return at(d, w.time);
    }
    return null;
  }
  if (w.type === 'date') { const [y, m, d] = w.date.split('-').map(Number); const x = at(new Date(y, m - 1, d), w.time); return x > now ? x : null; }
  return null;
}
let tripDraft = null;
function showSaveTripSheet() {
  const sel = S.routes[S.selected];
  const pd = planWhen();
  let when = { type: 'none', days: [1, 2, 3, 4, 5], date: isoDate(pd), time: S.plan ? hhmm(pd) : '', mode: S.plan?.mode || 'depart' };
  if (S.plan && isCicloviaDay(pd) && sel.byCat.ciclovia) when.type = 'cv';
  else if (S.plan) when.type = 'date';
  const rd = S.returnDraft;
  if (rd?.when && !S.plan) when = { ...when, ...rd.when, days: rd.when.days ? [...rd.when.days] : when.days, time: '', mode: 'depart' };
  const name = rd?.name || (when.type === 'cv' ? `Ciclovía a ${S.to.label}` : tripName());
  tripDraft = { when };
  showSheet(`<div class="place"><div class="title">Guardar ruta</div>
    <div class="sub">Queda lista en <b>Guardados</b>${S.stops.length === 1 ? ' con su parada' : S.stops.length ? ` con sus ${S.stops.length} paradas` : ''}${S.selected === 'custom' ? ' y con tus cambios' : ''}. Al abrirla se recalcula con los datos más recientes (obras, cierres).</div>
    <input id="tripName" class="input" maxlength="40" value="${esc(name)}">
    <div class="form-label">¿Cuándo la usas?</div>
    <div class="seg" id="tripWhen">
      <button data-when="none">Cualquier día</button><button data-when="cv">Domingos y festivos</button>
      <button data-when="days">Días de la semana</button><button data-when="date">Una fecha</button>
    </div>
    <div class="days hidden" id="tripDays">${WEEK_ORDER.map((d) => `<button data-day="${d}" aria-label="${DIAS[d]}">${DAY_LETTERS[d]}</button>`).join('')}</div>
    <input type="date" id="tripDate" class="input hidden" value="${when.date}">
    <div class="form-label">Hora (opcional)</div>
    <div class="time-row"><div class="seg" id="tripMode"><button data-tmode="depart">Salir a las</button><button data-tmode="arrive">Llegar a las</button></div>
      <input type="time" id="tripTime" step="300" value="${when.time}" aria-label="Hora"></div>
    ${CM.shareRow()}
    <div class="row"><button class="btn-primary" data-act="tripsave">Guardar</button><button class="btn-secondary" data-act="back">Cancelar</button></div></div>`);
  syncTripForm();
  CM.preview();
}
function syncTripForm() {
  const w = tripDraft.when;
  for (const b of $('tripWhen').children) b.classList.toggle('on', b.dataset.when === w.type);
  $('tripDays').classList.toggle('hidden', w.type !== 'days');
  $('tripDate').classList.toggle('hidden', w.type !== 'date');
  for (const b of $('tripDays').children) b.classList.toggle('on', w.days.includes(+b.dataset.day));
  for (const b of $('tripMode').children) b.classList.toggle('on', b.dataset.tmode === w.mode);
}
// "🏠 Casa → 💼 Trabajo" si la partida es un lugar conocido; si no, "Hacia Trabajo"
function tripName() {
  const from = S.from || favNear(originLL());
  return from ? `${from.label} → ${S.to.label}` : `Hacia ${S.to.label}`;
}
function saveTripFromSheet() {
  const w = tripDraft.when;
  const name = $('tripName').value.trim() || tripName();
  const when = { type: w.type, time: $('tripTime').value || '' };
  if (when.time) when.mode = w.mode;
  if (w.type === 'days') { if (!w.days.length) { toast('Elige al menos un día'); return; } when.days = [...w.days]; }
  if (w.type === 'date') when.date = $('tripDate').value || isoDate(new Date());
  const strip = (p) => p && { lon: p.lon, lat: p.lat, label: p.label, sub: p.sub, favId: p.favId };
  const trip = { id: uid(), name, from: strip(S.from), stops: S.stops.map(strip), to: strip(S.to), profile: profileOf(S.selected), cvMode: S.cvMode, when, created: nowIso() };
  if (S.selected === 'custom' && hasVias()) trip.vias = cloneVias(S.vias); // con los cambios hechos a mano
  if (S.selected === 'ciclistas') trip.vias = cloneVias([S.routes.ciclistas.vias]);
  const shared = CM.onSave(trip); // deja listo lo que se puede compartir
  // Sin partida elegida se sale desde el GPS; para el regreso se guarda de dónde se salió
  trip.originLL = originLL() ? round6(originLL()) : null;
  S.trips.unshift(trip);
  saveTrips();
  S.lastSaved = trip;
  S.returnDraft = null;
  toast(shared ? 'Ruta guardada y compartida, sin tu salida ni tu llegada' : 'Ruta guardada en Guardados', shared ? 4000 : undefined);
  if (shared) CM.flush();
  S.step = 'ready';
  renderRouteSheet();
}
// Ida y vuelta: arma la ruta de regreso (otra ruta guardada, puede ir por calles distintas)
function planReturn() {
  const t = S.lastSaved;
  if (!t || !S.to) return;
  const o = S.from ? llOf(S.from) : t.originLL || originLL();
  const back = S.from ? { ...S.from } : (o && (favNear(o) || { lon: o[0], lat: o[1], label: nearbyLabel(o) }));
  if (!back) { toast('No sabemos desde dónde saliste: elige el destino del regreso'); return; }
  const from = { ...S.to };
  S.returnDraft = { name: `${from.label} → ${back.label}`, when: t.when && t.when.type !== 'date' ? { type: t.when.type, days: t.when.days } : null };
  if (S.edit) endEdit(false);
  clearVias();
  S.from = from; S.to = back; S.stops = [...S.stops].reverse();
  S.step = 'base'; S.lastSaved = null; S.sheetMin = false;
  setPlan(null, false);
  updateMarkers();
  maybeRoute();
  toast('Ahora arma el regreso: elige la base y ajústala si vuelves por otras calles', 5000);
}
function openTrip(t) {
  if (S.edit) endEdit(false);
  S.from = t.from; S.stops = (t.stops || []).map((p) => ({ ...p })); S.to = { ...t.to };
  S.viaHistory = [];
  S.vias = t.vias ? cloneVias(t.vias) : [];
  S.customBase = hasVias() ? t.profile || 'segura' : null;
  S.selected = hasVias() ? 'custom' : t.profile || 'segura';
  S.autoSel = false;
  S.step = 'ready'; S.lastSaved = null; S.returnDraft = null; S.sheetMin = false;
  S.cvMode = t.cvMode === 'on' ? 'on' : t.cvMode === 'off' ? 'off' : 'auto';
  for (const r of document.querySelectorAll('input[name=cvmode]')) r.checked = r.value === S.cvMode;
  setPlan(nextOccurrence(t.when), false, t.when?.mode === 'arrive' ? 'arrive' : 'depart');
  updateMarkers();
  maybeRoute();
}

// ------------------------------------------------------------------ Guardados (lugares, rutas, atajos)
function showSavedSheet() {
  const favs = S.favs.length ? `<ul class="list">${S.favs.map((f) => `<li><button class="main" data-act="gofav" data-id="${f.id}"><span class="ico">${f.icon}</span>
      <span class="txt"><div class="t">${esc(f.name)}</div><div class="s">${esc(f.addr || '')}</div></span></button>
      <button class="mini" data-act="editfav" data-id="${f.id}" aria-label="Editar">✎</button><button class="mini danger" data-act="delfav" data-id="${f.id}" aria-label="Eliminar">🗑</button></li>`).join('')}</ul>`
    : '<p class="empty">Toca un punto del mapa o busca una dirección y elige <b>☆ Guardar lugar</b> (Casa, Trabajo, la novia…).</p>';
  const trips = S.trips.length ? `<ul class="list">${S.trips.map((t) => `<li><button class="main" data-act="opentrip" data-id="${t.id}"><span class="ico">${t.when?.type === 'cv' ? '🟣' : '🗺️'}</span>
      <span class="txt"><div class="t">${esc(t.name)}</div><div class="s">${esc(whenLabel(t.when))}${t.stops?.length ? ` · ${t.stops.length} parada${t.stops.length > 1 ? 's' : ''}` : ''}${t.vias && hasVias(t.vias) ? ' · modificada' : ''}${t.comp?.pub || t.comp?.pend ? ' · 👥 compartida' : ''}</div></span></button>
      <button class="mini danger" data-act="deltrip" data-id="${t.id}" aria-label="Eliminar">🗑</button></li>`).join('')}</ul>`
    : '<p class="empty">Planea una ruta (por ejemplo la del domingo con Ciclovía) y toca <b>Guardar ruta</b>.</p>';
  const failed = new Set(S.scFailed || []);
  const scs = S.shortcuts.length ? `<ul class="list">${S.shortcuts.map((s) => `<li><button class="main" data-act="showsc" data-id="${s.id}"><span class="ico">✏️</span>
      <span class="txt"><div class="t">${esc(s.name)}</div><div class="s">${fmtDist(polyLen(s.coords))}${failed.has(s.id) ? ' · ⚠ no se pudo unir a una vía' : CM.scState(s) ? ' · ' + esc(CM.scState(s)) : s.shared ? ' · propuesto' : ''}</div></span></button>
      <button class="mini" data-act="sharesc" data-id="${s.id}">${CM.scState(s) ? 'Compartir' : 'Publicar'}</button><button class="mini danger" data-act="delsc" data-id="${s.id}" aria-label="Eliminar">🗑</button></li>`).join('')}</ul>`
    : '<p class="empty">¿Conoces un cruce por un parque o andén que conecta dos ciclorrutas? Dibújalo y tus rutas lo usarán.</p>';
  showSheet(`<div class="sheet-head"><h3>Guardados</h3></div>${cloudHtml()}
    <h4>Lugares favoritos</h4>${favs}
    <h4>Rutas guardadas</h4>${trips}
    <h4>Mis atajos</h4>${scs}${SV.reportsHtml()}
    <div class="sheet-actions"><button class="btn-secondary" data-act="draw">✏️ Dibujar un atajo</button><button class="btn-secondary" data-act="closesheet">Cerrar</button></div>`, 'saved');
}
// Cuenta con Google: los lugares, rutas y atajos quedan en la nube y llegan a los otros celulares
const G_ICON = '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
const googleBtn = (act, id, label) => `<button class="btn-secondary google" data-act="${act}" data-id="${esc(id)}">${G_ICON}${label}</button>`;
function cloudHtml() {
  if (!FIREBASE_CONFIG) return '';
  const u = cloud?.user();
  if (!cloud) return `<div class="cloud"><div class="txt"><b>Tu cuenta</b><small>${esc(S.syncState || 'Conectando…')}</small></div></div>`;
  if (!u) return `<div class="cloud"><div class="txt"><b>Tus rutas en todos tus celulares</b><small>Entra con Google para guardar tus lugares y rutas, y para publicar o confirmar atajos, talleres y recorridos.</small></div>
    <button class="btn-secondary google" data-act="signin">${G_ICON}Entrar con Google</button></div>`;
  return `<div class="cloud on"><div class="txt"><b>${esc(u.displayName || u.providerData?.[0]?.displayName || 'Tu cuenta')}</b><small>${esc(S.syncState || 'Guardado en tu cuenta')}</small></div>
    <button class="mini" data-act="cmperfil">Mi perfil</button></div>`;
}
const savedOpen = () => !$('sheet').classList.contains('hidden') && $('sheet').dataset.view === 'saved';
function cloudLocal() { return { favs: S.favs, trips: S.trips, atajos: S.shortcuts, reportes: S.reports, perfil: S.perfil, zonas: S.zonas, deleted: S.deleted }; }
// Llegó lo de la cuenta (ya mezclado con lo de este celular): se guarda aquí sin volver a subirlo
function cloudApply(d) {
  const scChanged = JSON.stringify(S.shortcuts) !== JSON.stringify(d.atajos);
  S.favs = d.favs; S.trips = d.trips; S.shortcuts = d.atajos; S.reports = d.reportes; S.deleted = d.deleted; S.perfil = d.perfil; S.zonas = d.zonas;
  store.set('cb.perfil', S.perfil); store.set('cb.zonas', S.zonas);
  store.set('cb.favs', S.favs); store.set('cb.trips', S.trips); store.set('cb.atajos', S.shortcuts); store.set('cb.reportes', S.reports); store.set('cb.deleted', S.deleted);
  SV.refresh();
  if (scChanged && S.baseGraph) { applyShortcuts(); if (S.routes && !S.nav && !S.edit && !S.draw) computeRoutes(false); }
  updateChrome();
  if (savedOpen()) showSavedSheet();
}
function cloudState(st) {
  S.syncState = st;
  if (savedOpen() || ($('sheet').dataset.view === 'perfil' && !$('sheet').classList.contains('hidden') && !cloud?.user())) showSavedSheet();
}
async function initCloud() {
  if (!FIREBASE_CONFIG) return;
  try {
    const m = await import('./cloud.js');
    cloud = m;
    await m.initCloud(FIREBASE_CONFIG, { getLocal: cloudLocal, apply: cloudApply, onState: cloudState, onUser: () => { SV.onUser(); CM.onUser(); }, toast });
    SV.syncCloud(); CM.syncCloud();
  } catch (e) {
    console.warn('Cuenta no disponible', e);
    cloud = null;
    cloudState('No se pudo conectar con la cuenta (¿sin internet?)');
  }
}
// Al volver el internet o la app: se conecta si no se pudo antes, y llegan los reportes nuevos
let lastCloud = 0;
function cloudAgain() {
  if (!FIREBASE_CONFIG || !S.graph || Date.now() - lastCloud < 60000) return;
  lastCloud = Date.now();
  if (cloud) { SV.syncCloud(); CM.syncCloud(); } else initCloud();
}
window.addEventListener('online', cloudAgain);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') cloudAgain(); });
function removeWithUndo(list, id, save, label, rerender) {
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [item] = list.splice(i, 1);
  S.deleted[id] = nowIso(); store.set('cb.deleted', S.deleted);
  save(); rerender();
  toast(`${label} eliminado`, 5000, { label: 'Deshacer', fn: () => {
    delete S.deleted[id]; store.set('cb.deleted', S.deleted);
    item.updated = nowIso(); list.splice(i, 0, item); save(); rerender();
  } });
}

// ------------------------------------------------------------------ Atajos: los propios y los de otros que ya están confirmados
function applyShortcuts() {
  S.names.n.length = S.baseNamesLen;
  S.legCache = new Map(); // el grafo cambia: las rutas guardadas en caché ya no sirven
  const res = S.baseGraph.withShortcuts([...S.shortcuts.map((s) => ({ id: s.id, name: s.name, coords: s.coords })), ...CM.graphShortcuts()], S.names);
  S.graph = res.graph;
  if (S.event) S.graph.setEvent(S.event.sure.map((t) => t.coords));
  S.scFailed = res.failed;
  setGeo('bikenet', S.graph.bikeNetworkGeoJSON());
}
const snapsToNetwork = (ll) => !!S.baseGraph.snapShortcut(ll);
function startDraw(opt = {}) {
  if (S.nav) return;
  if (S.edit) endEdit(false);
  S.draw = { pts: [], resume: !!opt.resume && !!S.routes };
  tempMarker.remove();
  hideSheet();
  for (const id of ['topbar', 'fabs', 'layersMenu', 'cvMenu', 'planMenu']) $(id).classList.add('hidden');
  $('drawBar').classList.remove('hidden');
  $('drawActions').classList.remove('hidden');
  map.getCanvas().style.cursor = 'crosshair';
  if (opt.center) map.easeTo({ center: opt.center, zoom: Math.max(map.getZoom(), 17), duration: 600 });
  else if (map.getZoom() < 16) map.easeTo({ zoom: 16.5, duration: 500 });
  updateDraft();
}
function endDraw() {
  S.draw = null;
  setGeo('draft', empty);
  $('drawBar').classList.add('hidden');
  $('drawActions').classList.add('hidden');
  $('topbar').classList.remove('hidden');
  $('fabs').classList.remove('hidden');
  map.getCanvas().style.cursor = '';
  updateChrome();
}
function updateDraft() {
  const pts = S.draw.pts;
  const feats = [];
  if (pts.length >= 2) feats.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: pts } });
  pts.forEach((p, i) => {
    const end = i === 0 || i === pts.length - 1;
    feats.push({ type: 'Feature', properties: { kind: end ? (snapsToNetwork(p) ? 'ok' : 'bad') : 'mid' }, geometry: { type: 'Point', coordinates: p } });
  });
  setGeo('draft', { type: 'FeatureCollection', features: feats });
  let hint;
  if (!pts.length) hint = 'Toca el mapa punto por punto, por donde pasas con la bici. Puedes mover y acercar el mapa.';
  else if (pts.length === 1) hint = snapsToNetwork(pts[0]) ? 'Bien. Sigue tocando por donde pasas con la bici.' : 'El inicio está muy lejos de cualquier vía: empieza más cerca de una calle, sendero o ciclorruta.';
  else hint = `${fmtDist(polyLen(pts))} · sigue tocando hasta donde termina y luego toca Listo.`;
  $('drawHint').textContent = hint;
  $('drawUndo').disabled = !pts.length;
}
$('drawUndo').onclick = () => { if (S.draw) { S.draw.pts.pop(); updateDraft(); } };
$('drawCancel').onclick = () => {
  const resume = S.draw?.resume;
  endDraw();
  if (resume && S.routes) startEdit({ keep: true, fit: false });
  else if (S.routes) renderRouteSheet();
};
$('drawDone').onclick = () => {
  const pts = S.draw?.pts || [];
  if (pts.length < 2) { toast('Toca al menos dos puntos'); return; }
  if (!snapsToNetwork(pts[0]) || !snapsToNetwork(pts[pts.length - 1])) { toast('El punto rojo está muy lejos de cualquier vía: acércalo a una calle, sendero o ciclorruta', 4500); return; }
  if (polyLen(pts) > 5000) { toast('Un atajo debe tener menos de 5 km'); return; }
  $('drawActions').classList.add('hidden');
  showSheet(`<div class="place"><div class="title">Guardar atajo</div>
    <div class="sub">${fmtDist(polyLen(pts))}. Tus rutas lo usarán desde ya; ve despacio y dale prioridad al peatón.</div>
    <input id="scName" class="input" maxlength="40" placeholder="Nombre (p. ej. Parque El Virrey)">
    <input id="scNote" class="input" maxlength="120" placeholder="Nota opcional (p. ej. hay un escalón, de noche es oscuro)">
    <div class="row"><button class="btn-primary" data-act="scsave">Guardar</button><button class="btn-secondary" data-act="scback">Seguir dibujando</button></div></div>`);
  setTimeout(() => $('scName')?.focus(), 50);
};
function saveShortcutFromSheet() {
  const name = $('scName').value.trim() || 'Mi atajo';
  const note = $('scNote').value.trim();
  const coords = S.draw.pts.map((p) => [+p[0].toFixed(6), +p[1].toFixed(6)]);
  const sc = { id: uid(), name, note, coords, created: nowIso() };
  const resume = S.draw.resume;
  S.shortcuts.push(sc);
  saveShortcuts();
  endDraw();
  applyShortcuts();
  if (S.scFailed.includes(sc.id)) toast('No pudimos unir el atajo a una vía; revisa sus extremos', 4000);
  else if (!resume) toast('Atajo guardado: tus rutas lo usan cuando les queda de paso');
  if (S.routes) {
    if (resume) startEdit({ keep: true, fit: false });
    if (!resume || S.scFailed.includes(sc.id) || !routeByShortcut(sc)) computeRoutes(false);
  } else showShareSheet(sc);
}
// Un atajo dibujado al ajustar la ruta es para esta ruta: si no lo toma sola, se la obliga a pasar por él
// (con un punto de paso que se puede deshacer), salvo que quede en otro lado de la ciudad.
function routeByShortcut(sc) {
  const uses = (r) => r.segs.some((s) => s.cat === 'atajo' && S.names.n[s.name] === sc.name);
  const prof = profileOf(S.selected), vias = viewedVias();
  const r0 = planRoute(wpList(vias), prof);
  if (!r0) return false;
  if (uses(r0)) { toast('Listo: tu ruta ya pasa por el atajo', 4000); return false; }
  let left = polyLen(sc.coords) / 2, mid = sc.coords[0];
  for (let i = 1; i < sc.coords.length; i++) {
    const a = sc.coords[i - 1], b = sc.coords[i], L = distM(a, b);
    if (left <= L) { const t = L ? left / L : 0; mid = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]; break; }
    left -= L;
  }
  const v = viasWithInsert(vias, insertPos(mid), mid);
  const r1 = viaCount(v) <= MAX_VIAS ? planRoute(wpList(v), prof) : null;
  if (!r1 || !uses(r1) || r1.length > 1.6 * r0.length + 1500) {
    toast('Atajo guardado. En esta ruta no te queda de paso; otras rutas lo usarán cuando les sirva', 5000);
    return false;
  }
  commitVias(v);
  toast('Listo: tu ruta pasa por el atajo', 5000, { label: 'Deshacer', fn: undoVias });
  return true;
}
function shortcutFeature(sc) {
  return { type: 'Feature', properties: { nombre: sc.name, nota: sc.note || '', agregado: isoDate(new Date()) },
    geometry: { type: 'LineString', coordinates: sc.coords } };
}
function shortcutText(sc) {
  return `Atajo propuesto desde la app CicloBogotá.\n\n**Nombre:** ${sc.name}\n**Nota:** ${sc.note || '—'}\n` +
    `**Mapa:** https://www.openstreetmap.org/?mlat=${sc.coords[0][1]}&mlon=${sc.coords[0][0]}#map=18/${sc.coords[0][1]}/${sc.coords[0][0]}\n\n` +
    '```geojson\n' + JSON.stringify(shortcutFeature(sc)) + '\n```\n\nPara incluirlo para todos, un mantenedor del proyecto agrega la etiqueta `aprobado`.';
}
function showShareSheet(sc) {
  if (FIREBASE_CONFIG || cloud) return CM.showPublish(sc);
  showSheet(`<div class="place"><div class="title">¿Lo compartimos con todos?</div>
    <div class="sub">«${esc(sc.name)}» ya funciona en tu celular. Si lo propones y se aprueba, quedará para todos los ciclistas en la siguiente actualización del mapa.</div>
    <div class="row"><button class="btn-primary" data-act="scgithub" data-id="${sc.id}">Proponer en GitHub</button><button class="btn-secondary" data-act="sctext" data-id="${sc.id}">Enviar por otra app</button></div>
    <button class="link" data-act="closesheet">Ahora no</button></div>`);
}
function proposeOnGitHub(sc) {
  const url = `https://github.com/${REPO}/issues/new?labels=atajo&title=${encodeURIComponent('Atajo: ' + sc.name)}&body=${encodeURIComponent(shortcutText(sc))}`;
  window.open(url, '_blank', 'noopener');
  sc.shared = true; sc.updated = nowIso(); saveShortcuts();
}
async function shareShortcutText(sc) {
  const text = shortcutText(sc);
  try {
    if (navigator.share) { await navigator.share({ title: 'Atajo: ' + sc.name, text }); sc.shared = true; sc.updated = nowIso(); saveShortcuts(); return; }
    await navigator.clipboard.writeText(text);
    toast('Copiado: pégalo en WhatsApp o en un correo');
  } catch (e) { if (e.name !== 'AbortError') toast('No se pudo compartir'); }
}

// ------------------------------------------------------------------ Ajustar la ruta (paso 2, arrastrándola)
// En el modo de ajuste se agarra la línea de la ruta con el dedo y se lleva hacia la calle por donde se
// quiere ir: queda un punto de paso (círculo blanco) sobre la mejor vía de ahí (la ciclorruta si la hay,
// en el sentido en que va la ruta), que se puede mover o quitar. Fuera del modo: mantener presionada la
// línea (o arrastrarla con el mouse) entra al modo. "Tu ruta" se compara con la recomendada.
const MAX_VIAS = 10, HIT_PX = 16;
const hitPx = () => (S.edit ? 24 : HIT_PX);
let drag = null, longPress = null, viaMarkers = [];
const cloneVias = (v) => v.map((a) => (a ? a.map((p) => [...p]) : []));
const viaCount = (v) => v.reduce((n, a) => n + (a?.length || 0), 0);
const round6 = (ll) => [+ll[0].toFixed(6), +ll[1].toFixed(6)];
const canEditRoute = () => !!(S.routes && S.routes[S.selected] && !S.nav && !S.draw && !S.pick && !S.busy && $('search').classList.contains('hidden'));
// Puntos de paso de la ruta que se está viendo (si es una recomendada, se modifica desde cero)
const viewedVias = () => (S.selected === 'custom' ? S.vias : S.selected === 'ciclistas' ? [S.routes?.ciclistas?.vias || []] : []);

function clearVias() {
  if (S.selected === 'custom') S.selected = S.customBase || 'segura';
  S.vias = []; S.customBase = null; S.viaHistory = [];
}
function pushHistory() {
  S.viaHistory.push({ vias: cloneVias(S.vias), selected: S.selected, base: S.customBase });
  if (S.viaHistory.length > 30) S.viaHistory.shift();
}
// Dónde va un punto nuevo entre los puntos intermedios: según el lugar de la ruta más cercano
function insertPos(ll) {
  const r = S.routes[S.selected];
  let best = 0, bd = Infinity;
  for (let i = 0; i < r.coords.length; i++) { const d = distM(r.coords[i], ll); if (d < bd) { bd = d; best = i; } }
  return (r.wps || []).filter((w) => w.idx <= best).length;
}
function viasWithInsert(vias, pos, ll) {
  const v = cloneVias(vias);
  const list = wpList(v);
  let leg, j;
  if (pos >= list.length) { leg = S.stops.length; j = (v[leg] || []).length; } else if (list[pos].kind === 'via') ({ leg, j } = list[pos]);
  else { leg = list[pos].stop; j = (v[leg] || []).length; }
  while (v.length <= leg) v.push([]);
  v[leg].splice(j, 0, ll);
  return v;
}
function viasWithMove(leg, j, ll) { const v = cloneVias(S.vias); v[leg][j] = ll; return v; }
function commitVias(vias, msg) {
  if (viaCount(vias) > MAX_VIAS) { toast(`Máximo ${MAX_VIAS} puntos de paso`); drawRoutes(); return; }
  pushHistory();
  if (S.selected !== 'custom') S.customBase = profileOf(S.selected);
  S.vias = vias.map((a) => a.map(round6));
  if (hasVias()) S.selected = 'custom';
  else { S.selected = S.customBase || 'segura'; S.customBase = null; }
  computeRoutes(false);
  if (msg && !S.edit) toast(msg, 5000, { label: 'Deshacer', fn: undoVias });
}
function undoVias() {
  const s = S.viaHistory.pop();
  if (!s) return;
  S.vias = s.vias; S.selected = s.selected; S.customBase = s.base;
  computeRoutes(false);
}
function resetVias() {
  if (!hasVias()) return;
  pushHistory();
  S.selected = S.customBase || 'segura'; S.vias = []; S.customBase = null;
  computeRoutes(false);
  if (!S.edit) toast('Volviste a la ruta recomendada', 4000, { label: 'Deshacer', fn: undoVias });
}

// Puntos de paso: se arrastran para moverlos y se tocan para quitarlos
function updateViaMarkers() {
  viaMarkers.forEach((m) => m.remove());
  viaMarkers = [];
  if (!S.routes || S.selected !== 'custom' || S.nav || !S.edit || (drag && drag.kind === 'move')) return;
  S.vias.forEach((arr, leg) => (arr || []).forEach((ll, j) => {
    const e = el('via-handle');
    e.title = 'Arrástralo para moverlo · tócalo para quitarlo';
    e.setAttribute('aria-label', 'Punto de paso');
    const m = new maplibregl.Marker({ element: e, draggable: true }).setLngLat(ll).addTo(map);
    m.on('dragstart', () => beginDrag({ kind: 'move', leg, j, start: ll, ll, marker: m }));
    m.on('drag', () => { const p = m.getLngLat(); moveDrag([p.lng, p.lat]); });
    m.on('dragend', endDrag);
    e.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (Date.now() < S.noClickUntil) return;
      const v = cloneVias(S.vias);
      v[leg].splice(j, 1);
      commitVias(v, 'Punto de paso quitado');
    });
    viaMarkers.push(m);
  }));
}

const pxDist = (a, b) => { const p = map.project(a), q = map.project(b); return Math.hypot(p.x - q.x, p.y - q.y); };
function onRouteLine(pt) {
  if (!map.getLayer('route-hit')) return false;
  const h = hitPx();
  return map.queryRenderedFeatures([[pt.x - h, pt.y - h], [pt.x + h, pt.y + h]], { layers: ['route-hit'] }).length > 0;
}
const onMarker = (ev) => !!ev.originalEvent?.target?.closest?.('.maplibregl-marker');
const dragVias = (d) => (d.kind === 'new' ? viasWithInsert(viewedVias(), d.pos, d.ll) : viasWithMove(d.leg, d.j, d.ll));

function beginDrag(d) {
  drag = { ...d, moved: d.kind === 'move', raf: 0 };
  map.dragPan.disable();
  map.getCanvas().style.cursor = 'grabbing';
  if (!drag.marker) drag.marker = new maplibregl.Marker({ element: el('via-handle dragging') }).setLngLat(d.start).addTo(map);
  setGeo('routeAlt', empty);
}
function moveDrag(ll) {
  if (!drag) return;
  drag.ll = ll;
  if (drag.kind === 'new') drag.marker.setLngLat(ll);
  if (!drag.moved && pxDist(drag.start, ll) > 8) {
    drag.moved = true;
    if (!S.edit) startEdit({ keep: true, fit: false }); // arrastrar la ruta lleva al paso 2
  }
  if (!drag.moved || drag.raf) return;
  // Vista previa en vivo: solo se recalculan los dos tramos que tocan el punto (los demás están en caché)
  drag.raf = requestAnimationFrame(() => {
    if (!drag) return;
    drag.raf = 0;
    const o = originLL();
    if (!o || !S.to) return;
    const r = routeThrough(o, wpList(dragVias(drag)), llOf(S.to), profileOf(S.selected), cvAt(departRef()));
    if (r) setGeo('route', routeFeatures(r));
  });
}
function endDrag() {
  if (!drag) return;
  const d = drag;
  drag = null;
  cancelAnimationFrame(d.raf);
  map.dragPan.enable();
  map.getCanvas().style.cursor = '';
  if (d.kind === 'new') d.marker.remove();
  if (!d.moved) { drawRoutes(); return; } // fue un toque: se deja pasar como clic normal
  S.noClickUntil = Date.now() + 450;
  commitVias(dragVias(d), 'Ruta modificada');
}

// Mouse: arrastrar la línea directamente
map.on('mousedown', (e) => {
  if (e.originalEvent.button !== 0 || onMarker(e) || !canEditRoute() || !onRouteLine(e.point)) return;
  e.preventDefault();
  const ll = [e.lngLat.lng, e.lngLat.lat];
  beginDrag({ kind: 'new', start: ll, ll, pos: insertPos(ll) });
});
map.on('mousemove', (e) => {
  if (drag) { if (drag.kind === 'new') moveDrag([e.lngLat.lng, e.lngLat.lat]); return; }
  if (!S.draw && !TOUCH) map.getCanvas().style.cursor = canEditRoute() && onRouteLine(e.point) ? 'grab' : '';
});
window.addEventListener('mouseup', () => { if (drag && drag.kind === 'new') endDrag(); });
// Dedo: en "Modificar la ruta" se arrastra de una; fuera de ese modo hay que mantener presionada
// la línea un momento (así mover el mapa no cambia la ruta por accidente)
function cancelLongPress() { if (longPress) { clearTimeout(longPress.timer); longPress = null; } }
map.on('touchstart', (e) => {
  cancelLongPress();
  if (e.points.length !== 1 || onMarker(e) || !canEditRoute() || !onRouteLine(e.point)) return;
  const ll = [e.lngLat.lng, e.lngLat.lat];
  const go = () => beginDrag({ kind: 'new', start: ll, ll, pos: insertPos(ll) });
  if (S.edit) { e.preventDefault(); go(); return; }
  longPress = { point: e.point, timer: setTimeout(() => {
    longPress = null;
    try { navigator.vibrate?.(15); } catch { /* */ }
    startEdit({ keep: true, fit: false });
    go();
    toast('Ahora arrastra la ruta hacia donde quieres ir', 2500);
  }, 420) };
});
map.on('touchmove', (e) => {
  if (longPress && Math.hypot(e.point.x - longPress.point.x, e.point.y - longPress.point.y) > 10) cancelLongPress();
  if (drag && drag.kind === 'new') { e.preventDefault(); moveDrag([e.lngLat.lng, e.lngLat.lat]); }
});
for (const t of ['touchend', 'touchcancel']) map.on(t, () => { cancelLongPress(); if (drag && drag.kind === 'new') endDrag(); });

// Paso 2, "Ajusta": barra arriba con los pasos e instrucciones, botones abajo y el mapa libre en el medio
function startEdit(opt = {}) {
  if (!S.routes || S.nav) return;
  if (S.draw) endDraw();
  if (S.routes.custom && !opt.keep) S.selected = 'custom';
  S.edit = { issue: null };
  S.step = 'edit';
  tempMarker.remove();
  hideSheet();
  for (const id of ['topbar', 'fabs', 'layersMenu', 'cvMenu', 'planMenu']) $(id).classList.add('hidden');
  $('editSteps').innerHTML = stepsHtml('edit');
  $('editBar').classList.remove('hidden');
  $('editActions').classList.remove('hidden');
  drawRoutes();
  applyLayerVisibility();
  updateEditUI();
  if (!store.get('cb.tipEdit', false)) {
    store.set('cb.tipEdit', true);
    toast('Arrastra la línea azul con el dedo hasta la calle o ciclorruta que prefieras', 5000);
  }
  requestAnimationFrame(() => {
    setSheetHeight();
    if (opt.fit === false) return;
    // Encuadrar la ruta entre la barra de arriba y los botones de abajo, para arrastrarla con precisión
    const c = S.routes[S.selected].coords;
    const b = new maplibregl.LngLatBounds(c[0], c[0]);
    for (const p of c) b.extend(p);
    map.fitBounds(b, { padding: editPadding(), maxZoom: 16.5, duration: 600 });
  });
}
function editPadding() {
  const top = $('editBar').getBoundingClientRect().bottom + 40, bottom = window.innerHeight - $('editActions').getBoundingClientRect().top + 24;
  return { top, bottom, left: 36, right: 36 };
}
function endEdit(show = true) {
  S.edit = null;
  applyLayerVisibility();
  $('editBar').classList.add('hidden');
  $('editActions').classList.add('hidden');
  $('topbar').classList.remove('hidden');
  $('fabs').classList.remove('hidden');
  if (show) { S.step = 'ready'; S.sheetMin = false; }
  if (S.routes) drawRoutes();
  if (show && S.routes) { renderRouteSheet(); requestAnimationFrame(fitRoutes); }
  setSheetHeight();
}
function issueText(x) {
  const where = esc(nearbyLabel(x.ll));
  if (x.type === 'loop') return `↻ Aquí la ruta da una vuelta de ${fmtDist(x.extra)} (cerca de ${where}).`;
  if (x.type === 'anden') return `▮ ${fmtDist(x.extra)} seguidos por andén cerca de ${where}.`;
  return `🚶 ${fmtDist(x.extra)} a pie cerca de ${where}.`;
}
function updateEditUI() {
  const R = S.routes;
  if (!R || !S.edit) return;
  const c = R.custom && S.selected === 'custom' ? R.custom : null;
  $('editHint').innerHTML = c
    ? `<b>Tu ruta: ${fmtTime(c.time)} · ${fmtDist(c.length)}</b> (${diffText(c, R[S.customBase])}). Sigue arrastrando, o toca un círculo blanco para quitarlo.`
    : 'Arrastra la línea azul con el dedo hasta la calle o ciclorruta que prefieras.';
  $('editUndo').disabled = !S.viaHistory.length;
  $('editReset').disabled = !hasVias();
  const x = routeIssues(R[S.selected])[0] || null;
  S.edit.issue = x;
  const box = $('editIssue');
  box.classList.toggle('hidden', !x);
  if (x) box.innerHTML = `<span>${issueText(x)} ¿Sabes un paso mejor?</span>
    <span class="ei-btns"><button data-iss="see">Ver dónde</button><button data-iss="draw">✏️ Dibujar atajo ahí</button></span>`;
}
function showIssue(x) {
  if (!x) return;
  map.easeTo({ center: x.ll, zoom: Math.max(map.getZoom(), 16.8), padding: S.edit ? editPadding() : mapPadding(), duration: 600 });
}
$('editUndo').onclick = undoVias;
$('editReset').onclick = resetVias;
$('editDone').onclick = () => endEdit();
$('editDrawSc').onclick = () => startDraw({ resume: true });
$('editBar').addEventListener('click', (ev) => {
  const st = ev.target.closest('[data-step]');
  if (st) return goStep(st.dataset.step);
  const ib = ev.target.closest('[data-iss]');
  const x = S.edit?.issue;
  if (!ib || !x) return;
  if (ib.dataset.iss === 'see') showIssue(x);
  else startDraw({ resume: true, center: x.ll });
});
issueEl.addEventListener('click', (ev) => {
  ev.stopPropagation();
  if (!S.routes || S.nav || S.draw) return;
  const x = routeIssues(S.routes[S.selected])[0];
  if (!S.edit) startEdit({ fit: false });
  showIssue(x);
});
// Ir a un paso de "armar la ruta": 1 elegir la base, 2 ajustarla, 3 lista
function goStep(step) {
  if (!S.routes) return;
  if (step === 'edit') { if (!S.edit) startEdit(); return; }
  if (S.edit) endEdit(false);
  S.step = step; S.sheetMin = false;
  drawRoutes();
  renderRouteSheet();
  requestAnimationFrame(fitRoutes);
}

// Minimizar la hoja de la ruta para ver el mapa: tocando la manija o el resumen, deslizándola, o al mover el mapa
(() => {
  const grab = $('sheet').querySelector('.grab');
  let y0 = null;
  grab.addEventListener('click', () => setSheetMin(!S.sheetMin));
  $('sheet').addEventListener('touchstart', (e) => { y0 = $('sheet').scrollTop <= 0 ? e.touches[0].clientY : null; }, { passive: true });
  $('sheet').addEventListener('touchend', (e) => {
    if (y0 === null) return;
    const dy = e.changedTouches[0].clientY - y0;
    y0 = null;
    if (dy > 45 && !S.sheetMin) setSheetMin(true);
    else if (dy < -45 && S.sheetMin) setSheetMin(false);
  }, { passive: true });
})();

// ------------------------------------------------------------------ Hoja: acciones
const byId = (list, id) => list.find((x) => x.id === id);
$('sheet').addEventListener('click', (ev) => {
  const rep = ev.target.closest('[data-rep] button');
  if (rep) return SV.formTap(rep);
  const st = ev.target.closest('[data-step]');
  if (st) return goStep(st.dataset.step);
  const card = ev.target.closest('[data-route]');
  if (card) return selectRoute(card.dataset.route);
  const q = ev.target.closest('[data-qname]');
  if (q) { $('favName').value = q.dataset.qname; favDraft.icon = q.dataset.qicon; for (const b of $('favIcons').children) b.classList.toggle('on', b.dataset.icon === favDraft.icon); return; }
  const ic = ev.target.closest('[data-icon]');
  if (ic) { favDraft.icon = ic.dataset.icon; for (const b of $('favIcons').children) b.classList.toggle('on', b === ic); return; }
  const tm = ev.target.closest('[data-tmode]');
  if (tm) { tripDraft.when.mode = tm.dataset.tmode; syncTripForm(); return; }
  const wb = ev.target.closest('[data-when]');
  if (wb) { tripDraft.when.type = wb.dataset.when; syncTripForm(); return; }
  const db = ev.target.closest('[data-day]');
  if (db) { const d = +db.dataset.day, w = tripDraft.when; w.days = w.days.includes(d) ? w.days.filter((x) => x !== d) : [...w.days, d]; syncTripForm(); return; }
  const b = ev.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act, id = b.dataset.id;
  if (SV.act(act, id) || CM.act(act, id)) return;
  if (act === 'start') startNav();
  else if (act === 'close') resetTrip();
  else if (act === 'event') showEventSheet();
  else if (act === 'evpoint') showEventPoint(+id);
  else if (act === 'evmap') { hideSheet(); fitEvent(); if (S.routes) renderRouteSheet(); }
  else if (act === 'evopts') { ev.stopPropagation(); hideSheet(); if (S.routes) renderRouteSheet(); togglePopover('cvMenu', $('cvChip')); }
  else if (act === 'closesheet') { SV.cancelForm(); hideSheet(); restoreSheet(); }
  else if (act === 'gps') { startGeo(true); toast('Buscando tu ubicación…'); }
  else if (act === 'pickfrom') { hideSheet(); S.pick = 'from'; toast('Toca el mapa para elegir desde dónde sales', 4000); }
  else if (act === 'goto') { const p = S.tapped; hideSheet(); setPoint('to', p); }
  else if (act === 'addstop') { const p = S.tapped; hideSheet(); setPoint('stop', p); }
  else if (act === 'fromhere') { const p = S.tapped; hideSheet(); setPoint('from', p); if (!S.to) { toast('Ahora elige a dónde vas'); openSearch('to'); } }
  else if (act === 'favtap') showFavSheet(S.tapped);
  else if (act === 'favto') showFavSheet(S.to);
  else if (act === 'favsave') saveFavFromSheet();
  else if (act === 'back') { if (S.routes) renderRouteSheet(); else hideSheet(); }
  else if (act === 'savetrip') showSaveTripSheet();
  else if (act === 'tripsave') saveTripFromSheet();
  else if (act === 'gofav') { const f = byId(S.favs, id); if (f) { hideSheet(); setPoint('to', favPoint(f)); } }
  else if (act === 'editfav') { const f = byId(S.favs, id); if (f) { showFavSheet(favPoint(f), f); favDraft.fromSaved = true; } }
  else if (act === 'delfav') removeWithUndo(S.favs, id, saveFavs, 'Lugar', showSavedSheet);
  else if (act === 'opentrip') { const t = byId(S.trips, id); if (t) openTrip(t); }
  else if (act === 'deltrip') { CM.deleting(byId(S.trips, id)); removeWithUndo(S.trips, id, saveTrips, 'Ruta', showSavedSheet); }
  else if (act === 'draw') startDraw();
  else if (act === 'drawfrom') { const p = S.tapped; startDraw(); if (p && S.draw) { S.draw.pts.push([p.lon, p.lat]); updateDraft(); } }
  else if (act === 'viahere') { const p = S.tapped; tempMarker.remove(); if (p && S.routes) commitVias(viasWithInsert(viewedVias(), insertPos(llOf(p)), llOf(p)), 'La ruta ahora pasa por ese punto'); }
  else if (act === 'editroute') startEdit();
  else if (act === 'toready') goStep('ready');
  else if (act === 'expand') setSheetMin(false);
  else if (act === 'returntrip') planReturn();
  else if (act === 'issuefix') { const x = S.routes && routeIssues(S.routes[S.selected])[0]; startEdit({ fit: false }); showIssue(x); }
  else if (act === 'signin') cloud?.signIn();
  else if (act === 'signout') cloud?.signOutCloud();
  else if (act === 'resetvias') resetVias();
  else if (act === 'showsc') { const s = byId(S.shortcuts, id); if (s) { hideSheet(); const bb = new maplibregl.LngLatBounds(s.coords[0], s.coords[0]); s.coords.forEach((c) => bb.extend(c)); map.fitBounds(bb, { padding: 80, maxZoom: 17.5 }); } }
  else if (act === 'sharesc') { const s = byId(S.shortcuts, id); if (s) showShareSheet(s); }
  else if (act === 'delsc') { CM.deleting(byId(S.shortcuts, id)); removeWithUndo(S.shortcuts, id, saveShortcuts, 'Atajo', () => { applyShortcuts(); showSavedSheet(); }); }
  else if (act === 'scsave') saveShortcutFromSheet();
  else if (act === 'scback') { hideSheet(); $('drawActions').classList.remove('hidden'); setSheetHeight(); }
  else if (act === 'scgithub') { const s = byId(S.shortcuts, id); if (s) { proposeOnGitHub(s); hideSheet(); } }
  else if (act === 'sctext') { const s = byId(S.shortcuts, id); if (s) shareShortcutText(s); }
});

// ------------------------------------------------------------------ Mapa: toques
// Qué es cada línea verde (para que se entienda todo lo que muestra el mapa)
const NET_INFO = {
  ciclorruta: ['Ciclorruta', 'Carril solo para bicis, separado de los carros (sobre el andén, en el separador o con bordillo).'],
  bicicarril: ['Bicicarril', 'Carril para bicis pintado en la calzada, junto a los carros. Atento a puertas que se abren y a carros que giran.'],
  tranquila: ['Vía compartida', 'Calle señalizada para compartir el carril con los carros, a baja velocidad. Ve por el centro del carril, que te vean.'],
  atajo: ['Atajo', 'Paso corto por un parque, una plazoleta o un andén que une la red. Ve despacio: el peatón tiene prioridad.'],
};
function netInfoHtml(pt) {
  const box = [[pt.x - 10, pt.y - 10], [pt.x + 10, pt.y + 10]];
  const out = [];
  if (map.getLayer('net-hit') && $('lyrBike').checked) {
    const f = map.queryRenderedFeatures(box, { layers: ['net-hit'] })[0];
    const info = f && NET_INFO[f.properties.cat];
    if (info) {
      const name = S.names.n[f.properties.n];
      const one = f.properties.ow === 1 || f.properties.ow === '1';
      out.push(`<div class="net-info"><b><i class="ln ${f.properties.cat}"></i>${info[0]}${name ? ' · ' + esc(name) : ''}</b><span>${info[1]}</span>
        ${one ? '<span class="ow">➜ Un solo sentido: sigue las flechas. En contravía no está permitido; si vas al revés, bájate y camina.</span>' : '<span class="ow two">⇄ Doble sentido.</span>'}</div>`);
    }
  }
  if (eventMode() && map.getLayer('event')) {
    const f = map.queryRenderedFeatures(box, { layers: ['event-casing', 'event-maybe'] })[0];
    if (f) out.push(`<div class="net-info ev"><b><i class="ln ${f.properties.ok ? 'candy' : 'maybe'}"></i>${esc(S.event.corto)} · ${esc(f.properties.n)}</b><span>${esc(f.properties.d)}. ${f.properties.ok ? esc(S.event.horario) + ', sin carros.' : ''}</span></div>`);
  }
  if (map.getLayer('ciclovia') && map.getLayoutProperty('ciclovia', 'visibility') === 'visible') {
    const f = map.queryRenderedFeatures(box, { layers: ['ciclovia'] })[0];
    if (f) out.push(`<div class="net-info cv"><b><i class="ln band"></i>Ciclovía · ${esc(f.properties.nombre || '')}</b><span>${esc(f.properties.direccion || '')}. Domingos y festivos de 7 a. m. a 2 p. m. la vía se cierra a los carros.</span></div>`);
  }
  return out.join('');
}
map.on('click', (ev) => {
  const ll = [ev.lngLat.lng, ev.lngLat.lat];
  if (Date.now() < S.noClickUntil) return; // el toque fue el final de un arrastre
  if (S.edit) {
    // Tocar el mapa agrega un punto de paso ahí (tocar la propia línea no hace nada)
    if (!S.routes || S.busy || !inBogota(ll) || onRouteLine(ev.point)) return;
    commitVias(viasWithInsert(viewedVias(), insertPos(ll), ll));
    return;
  }
  if (S.draw) {
    if (!$('sheet').classList.contains('hidden')) return;
    if (S.draw.pts.length >= MAX_DRAW_POINTS) { toast('Máximo ' + MAX_DRAW_POINTS + ' puntos'); return; }
    S.draw.pts.push(ll);
    updateDraft();
    return;
  }
  if (S.nav || !S.graph) return;
  if (map.getLayer('route-alt-hit')) {
    const f = map.queryRenderedFeatures(ev.point, { layers: ['route-alt-hit'] });
    if (f.length) return selectRoute(f[0].properties.profile);
  }
  // Un punto de paso de "Tu ruta": se ajusta en el paso 2
  if (S.routes && map.getLayer('vias') && map.queryRenderedFeatures([[ev.point.x - 12, ev.point.y - 12], [ev.point.x + 12, ev.point.y + 12]], { layers: ['vias'] }).length) {
    startEdit({ fit: false });
    return;
  }
  if (!inBogota(ll)) { toast('Por ahora la app funciona solo en Bogotá'); return; }
  const p = { lon: ll[0], lat: ll[1], label: nearbyLabel(ll) };
  if (S.pick) { const t = S.pick; S.pick = null; if (t === 'report') SV.picked(ll); else setPoint(t, p); return; }
  const sv = SV.hit(ev.point);
  if (sv) { tempMarker.remove(); SV.showItem(sv); return; }
  const sca = CM.hit(ev.point);
  if (sca) { tempMarker.remove(); CM.showAtajo(sca); return; }
  S.tapped = p;
  tempMarker.setLngLat(ll).addTo(map);
  const canStop = S.to && S.stops.length < MAX_STOPS;
  const canVia = S.routes && S.routes[S.selected];
  showSheet(`<div class="place">${netInfoHtml(ev.point)}<div><div class="title">${esc(p.label)}</div><div class="sub">¿Qué quieres hacer con este punto?</div></div>
    <div class="row"><button class="btn-primary" data-act="goto">Ir aquí</button>${canStop ? '<button class="btn-secondary" data-act="addstop">+ Parada</button>' : ''}<button class="btn-secondary" data-act="fromhere">Salir de aquí</button></div>
    ${canVia ? '<button class="link" data-act="viahere">↪ Pasar por aquí (sin parar)</button>' : ''}
    <button class="link" data-act="favtap">☆ Guardar como lugar favorito</button>
    <button class="link" data-act="drawfrom">✏️ Dibujar un atajo desde aquí (parque, andén…)</button>
    <button class="link" data-act="reporthere">🔧 Reportar un mecánico, taller o parqueadero aquí</button></div>`);
});

// ------------------------------------------------------------------ Búsqueda
let searchSeq = 0, searchAbort = null, searchTimer = null;
function openSearch(target) {
  if (!S.graph) return;
  S.searchTarget = target;
  $('search').classList.remove('hidden');
  $('searchInput').value = '';
  $('searchInput').placeholder = target === 'to' ? '¿A dónde vas? Dirección o lugar' : target === 'from' ? '¿Desde dónde sales?' : 'Parada: dirección o lugar';
  $('useGps').classList.toggle('hidden', target !== 'from');
  renderResults([], []);
  setTimeout(() => $('searchInput').focus(), 50);
}
function closeSearch() { $('search').classList.add('hidden'); $('searchInput').blur(); }

function resultItem(r, i, icon) {
  return `<li><button data-i="${i}"><span class="ico ${r.kind === 'address' ? 'addr' : ''}">${icon}</span>
    <span><div class="t">${esc(r.label)}</div>${r.sub ? `<div class="s">${esc(r.sub)}</div>` : ''}</span></button></li>`;
}
const ICO = {
  addr: '<svg viewBox="0 0 24 24"><path d="M3 10 12 3l9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1Z"/></svg>',
  place: '<svg viewBox="0 0 24 24"><path d="M12 21s-7-6.2-7-11a7 7 0 1 1 14 0c0 4.8-7 11-7 11Z"/><circle cx="12" cy="10" r="2.5"/></svg>',
  recent: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
};
let currentResults = [];
function renderResults(addr, places, note) {
  const q = $('searchInput').value.trim();
  const items = [];
  let html = '';
  if (!q) {
    if (S.favs.length) {
      html += '<li class="section">Favoritos</li>';
      for (const f of S.favs) { const p = favPoint(f); html += resultItem({ ...p, label: f.name }, items.length, `<span style="font-size:18px">${f.icon}</span>`); items.push(p); }
    }
    if (S.recents.length) { html += '<li class="section">Recientes</li>'; for (const r of S.recents) { html += resultItem(r, items.length, ICO.recent); items.push(r); } }
  } else {
    if (addr.length) { html += '<li class="section">Direcciones</li>'; for (const r of addr) { html += resultItem(r, items.length, ICO.addr); items.push(r); } }
    if (note) html += `<li class="hint">${note}</li>`;
    if (places.length) { html += '<li class="section">Lugares</li>'; for (const r of places) { html += resultItem(r, items.length, ICO.place); items.push(r); } }
    if (!addr.length && !places.length && !note) html += '<li class="hint">Buscando…</li>';
  }
  currentResults = items;
  $('results').innerHTML = html;
  $('searchHint').classList.toggle('hidden', !!q);
}
$('searchInput').addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = $('searchInput').value.trim();
  const seq = ++searchSeq;
  if (q.length < 2) { renderResults([], []); return; }
  const near = S.me?.ll || [map.getCenter().lng, map.getCenter().lat];
  let addr = [];
  let note = '';
  try { addr = S.index.geocode(q); } catch (e) { console.warn(e); }
  addr.sort((a, b) => distM(near, [a.lon, a.lat]) - distM(near, [b.lon, b.lat]));
  if (addr.length > 1) addr.forEach((a) => { a.sub = `${a.sub} · a ${fmtDist(distM(near, [a.lon, a.lat]))}`; });
  if (!addr.length && parseAddress(q)) note = 'No encontramos esa dirección exacta. Prueba con el cruce, por ejemplo: <b>Calle 72 con Carrera 10</b>.';
  renderResults(addr, [], note);
  searchTimer = setTimeout(async () => {
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    let places = [];
    try { places = await searchPlaces(q, near, searchAbort.signal); } catch (e) { if (e.name !== 'AbortError') note = note || 'Sin conexión para buscar lugares.'; }
    if (seq !== searchSeq) return;
    // Si ya encontramos la dirección, ocultar las calles sueltas que sugiere Photon
    if (addr.length) places = places.filter((p) => !parseStreetName(p.label)).slice(0, 5);
    renderResults(addr, places, note || (!addr.length && !places.length ? 'Sin resultados. Prueba con una dirección como <b>Calle 72 # 10-34</b>.' : ''));
  }, 350);
});
$('searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && currentResults[0]) chooseResult(currentResults[0]);
});
$('results').addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-i]');
  if (b) chooseResult(currentResults[+b.dataset.i]);
});
function chooseResult(r) {
  closeSearch();
  const p = { lon: r.lon, lat: r.lat, label: r.label, sub: r.sub, favId: r.favId };
  map.easeTo({ center: llOf(p), zoom: Math.max(map.getZoom(), 14), duration: 500 });
  setPoint(S.searchTarget, p);
}
$('searchBack').onclick = closeSearch;
$('fromBtn').onclick = () => openSearch('from');
$('toBtn').onclick = () => openSearch('to');
$('addStopBtn').onclick = () => openSearch('stop');
$('stopsList').addEventListener('click', (ev) => {
  const rm = ev.target.closest('[data-rmstop]');
  if (rm) { S.stops.splice(+rm.dataset.rmstop, 1); updateMarkers(); maybeRoute(); return; }
  const st = ev.target.closest('[data-stop]');
  if (st) openSearch('stop:' + st.dataset.stop);
});
$('useGps').onclick = () => { closeSearch(); setPoint('from', null); if (!S.me) startGeo(true); };
$('pickOnMap').onclick = () => { closeSearch(); S.pick = S.searchTarget; toast('Toca el mapa para elegir el punto', 4000); };
$('swapBtn').onclick = () => {
  if (!S.to) return;
  const me = S.me ? { lon: S.me.ll[0], lat: S.me.ll[1], label: 'Mi ubicación (punto actual)' } : null;
  const oldFrom = S.from || me;
  if (!oldFrom) return toast('Primero activa tu ubicación o elige un punto de partida');
  S.from = S.to; S.to = oldFrom;
  S.stops.reverse();
  updateMarkers();
  maybeRoute();
};

// ------------------------------------------------------------------ Menús (capas, Ciclovía, hora de salida)
const POPS = ['layersMenu', 'cvMenu', 'planMenu'];
function togglePopover(id, anchor) {
  for (const p of POPS) if (p !== id) $(p).classList.add('hidden');
  const m = $(id);
  m.classList.toggle('hidden');
  if (anchor && !m.classList.contains('hidden')) {
    const r = anchor.getBoundingClientRect();
    m.style.top = r.bottom + 8 + 'px';
    m.style.left = Math.max(12, Math.min(r.left, window.innerWidth - m.offsetWidth - 12)) + 'px';
  }
}
$('layersBtn').onclick = (e) => { e.stopPropagation(); togglePopover('layersMenu'); };
$('cvChip').onclick = (e) => { e.stopPropagation(); if ($('cvChip').classList.contains('ev') && !S.nav) showEventSheet(); else togglePopover('cvMenu', $('cvChip')); };
$('planChip').onclick = (e) => {
  e.stopPropagation();
  const next = nextCicloviaDate(new Date(), '07:00');
  $('planCvOpt').textContent = next ? `Próxima Ciclovía · ${fmtPlan(next)}` : 'Próxima Ciclovía';
  $('planCvOpt').dataset.when = next ? next.toISOString() : '';
  const d = S.plan ? planWhen() : new Date(Math.ceil(Date.now() / 9e5) * 9e5 + 9e5);
  $('planDate').value = isoDate(d);
  $('planTime').value = hhmm(d);
  setPlanMenuMode(S.plan?.mode || 'depart');
  for (const o of $('planMenu').querySelectorAll('.opt')) o.classList.toggle('on', o.dataset.plan === 'now' ? !S.plan : false);
  togglePopover('planMenu', $('planChip'));
};
let planMenuMode = 'depart';
function setPlanMenuMode(mode) {
  planMenuMode = mode;
  for (const b of $('planMode').children) { b.classList.toggle('on', b.dataset.mode === mode); b.setAttribute('aria-checked', b.dataset.mode === mode); }
  $('planOk').textContent = mode === 'arrive' ? 'Planear llegada' : 'Planear salida';
}
const planToast = () => toast(!S.plan ? 'Sales ya' : `${arriveMode() ? 'Llegada' : 'Salida'}: ${fmtPlan(planWhen())} · ${cvActive() & 2 ? 'con ' + S.event.corto : cvActive() ? 'con Ciclovía' : 'sin Ciclovía'}`, 3500);
$('planMenu').addEventListener('click', (e) => {
  const mb = e.target.closest('[data-mode]');
  if (mb) { setPlanMenuMode(mb.dataset.mode); return; }
  const o = e.target.closest('.opt');
  if (o) {
    setPlan(o.dataset.plan === 'cv' && o.dataset.when ? new Date(o.dataset.when) : null);
    $('planMenu').classList.add('hidden');
    if (!S.routes) planToast();
  }
});
$('planOk').onclick = () => {
  const [y, m, d] = ($('planDate').value || isoDate(new Date())).split('-').map(Number);
  const [hh, mm] = ($('planTime').value || '07:00').split(':').map(Number);
  const when = new Date(y, m - 1, d, hh, mm);
  if (when < new Date(Date.now() + 60000)) { toast(planMenuMode === 'arrive' ? 'Elige una hora de llegada más adelante' : 'Esa hora ya pasó'); return; }
  setPlan(when, true, planMenuMode);
  $('planMenu').classList.add('hidden');
  if (!S.routes) planToast();
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('.popover')) for (const p of POPS) $(p).classList.add('hidden');
});
$('lyrBike').onchange = applyLayerVisibility;
$('lyrEv').onchange = applyLayerVisibility;
$('lyrCv').onchange = applyLayerVisibility;
$('lyrSig').checked = store.get('cb.lyrSig', true);
$('lyrSig').onchange = () => { store.set('cb.lyrSig', $('lyrSig').checked); applyLayerVisibility(); };
for (const id of ['lyrTal', 'lyrParq']) {
  $(id).checked = store.get('cb.' + id, true);
  $(id).onchange = () => { store.set('cb.' + id, $(id).checked); applyLayerVisibility(); };
}
$('drawBtn').onclick = () => { $('layersMenu').classList.add('hidden'); startDraw(); };
for (const id of ['servBtn', 'navServBtn']) $(id).onclick = () => SV.showNear();
$('savedBtn').onclick = () => { if (!S.nav) showSavedSheet(); };
for (const r of document.querySelectorAll('input[name=cvmode]')) {
  r.onchange = () => {
    S.cvMode = r.value;
    renderCvChip();
    $('cvMenu').classList.add('hidden');
    if (S.routes && !S.nav) computeRoutes(false);
  };
}
$('aboutBtn').onclick = () => { $('layersMenu').classList.add('hidden'); renderAbout(); $('about').showModal(); };
function renderAbout() {
  const m = S.meta;
  if (!m) return;
  const f = m.fuentes, e = m.estadisticas;
  const d = (s) => (s ? new Date(s).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' }) : '—');
  $('aboutData').innerHTML = `<ul>
    <li><b>Red de ciclorrutas:</b> ${esc(f.idu.organizacion || 'IDU')}, actualizada el ${d(f.idu.actualizado)} (${esc(f.idu.licencia || 'CC BY 4.0')}).</li>
    <li><b>Ciclovía:</b> ${esc(f.idrd.organizacion || 'IDRD')}, actualizada el ${d(f.idrd.actualizado)}.</li>
    <li><b>Calles y semáforos:</b> © colaboradores de OpenStreetMap (ODbL), ${d(f.osm.fecha)}.</li>
    <li><b>Atajos:</b> ${e.atajos ?? 0} propuestos por la comunidad${S.shortcuts.length ? ` y ${S.shortcuts.length} tuyos` : ''}.</li>
    ${SV.sources() ? `<li><b>Cicloparqueaderos:</b> ${esc(SV.sources().fuentes.parqueaderos.organizacion || 'Secretaría de Movilidad')}, actualizados el ${d(SV.sources().fuentes.parqueaderos.actualizado + 'T12:00')} (CC BY 4.0), más los de OpenStreetMap.</li>
    <li><b>Talleres:</b> los de OpenStreetMap actualizados desde 2023 y los que reportan los ciclistas.</li>` : ''}
    <li><b>Mapa base:</b> OpenFreeMap · OpenMapTiles.</li>
    <li><b>Búsqueda de lugares:</b> Photon (komoot), datos de OpenStreetMap.</li></ul>
    <p class="small">Red en la app: ${e.km_segregada} km de ciclorruta, ${e.km_bicicarril} km de bicicarril y ${e.km_compartida} km de vía compartida
    (${e.km_idu_agregados} km provienen solo de los datos del IDU)${e.semaforos ? `; ${e.semaforos} semáforos` : ''}.
    ${e.km_andenes ? `Cuando no hay otra opción la ruta puede ir por un andén, despacio (${e.km_andenes} km de andenes mapeados, más los de ${e.km_calles_con_anden} km de calles).` : ''} Mapa generado el ${d(m.generado)}.</p>`;
}

// ------------------------------------------------------------------ Ubicación
function startGeo(userAsked) {
  if (SIM) return;
  if (!('geolocation' in navigator)) { if (userAsked) toast('Tu navegador no permite usar la ubicación'); return; }
  if (S.geoWatch !== null) { if (userAsked && S.me) flyToMe(); return; }
  S.geoWatch = navigator.geolocation.watchPosition(onPos, (err) => {
    S.geoWatch = null;
    if (userAsked || S.pendingRoute) toast(err.code === 1 ? 'Permiso de ubicación denegado. Puedes elegir la partida en el mapa.' : 'No pudimos obtener tu ubicación');
  }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 25000 });
}
function onPos(p) {
  const ll = [p.coords.longitude, p.coords.latitude];
  S.me = { ll, acc: p.coords.accuracy, heading: p.coords.heading, speed: p.coords.speed };
  meMarker.setLngLat(ll).addTo(map);
  if (S.firstFix) {
    S.firstFix = false;
    if (inBogota(ll) && !S.to) map.flyTo({ center: ll, zoom: 14.5, duration: 900 });
  }
  if (S.nav) navTick();
  else if (S.pendingRoute && S.to && !S.from) computeRoutes(true);
}
function flyToMe() {
  if (!S.me) return;
  if (!inBogota(S.me.ll)) toast('Estás fuera de Bogotá');
  map.flyTo({ center: S.me.ll, zoom: Math.max(map.getZoom(), 15), duration: 700 });
}
$('locateBtn').onclick = () => { if (S.me) flyToMe(); else { startGeo(true); toast('Buscando tu ubicación…'); } };

// ------------------------------------------------------------------ Navegación
const MAN_ICON = {
  depart: '<svg viewBox="0 0 24 24"><path d="M12 20V5M6 11l6-6 6 6"/></svg>',
  straight: '<svg viewBox="0 0 24 24"><path d="M12 20V5M6 11l6-6 6 6"/></svg>',
  right: '<svg viewBox="0 0 24 24"><path d="M7 21v-8a4 4 0 0 1 4-4h8M15 5l4 4-4 4"/></svg>',
  left: '<svg viewBox="0 0 24 24"><path d="M17 21v-8a4 4 0 0 0-4-4H5M9 5 5 9l4 4"/></svg>',
  'slight-right': '<svg viewBox="0 0 24 24"><path d="M9 21v-7l8-8M11 6h6v6"/></svg>',
  'slight-left': '<svg viewBox="0 0 24 24"><path d="M15 21v-7L7 6M13 6H7v6"/></svg>',
  'sharp-right': '<svg viewBox="0 0 24 24"><path d="M8 21V9a4 4 0 0 1 8 0v8M12 13l4 4 4-4"/></svg>',
  'sharp-left': '<svg viewBox="0 0 24 24"><path d="M16 21V9a4 4 0 0 0-8 0v8M4 13l4 4 4-4"/></svg>',
  waypoint: '<svg viewBox="0 0 24 24"><circle cx="12" cy="10" r="6"/><path d="M12 16v6"/></svg>',
  arrive: '<svg viewBox="0 0 24 24"><path d="M5 21V4M5 4h12l-2.5 4L17 12H5"/></svg>',
  off: '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-3-6.7M21 4v5h-5"/></svg>',
};
const VOICE_ICON = (on) => on
  ? '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9Z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/></svg>'
  : '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9Z"/><path d="m17 9 5 6M22 9l-5 6"/></svg>';

let lastReroute = 0, simTimer = null;
async function requestWakeLock() { try { if (navigator.wakeLock) S.wake = await navigator.wakeLock.request('screen'); } catch { /* no disponible */ } }
document.addEventListener('visibilitychange', () => { if (S.nav && document.visibilityState === 'visible') requestWakeLock(); });

function startNav() {
  const r = S.routes?.[S.selected];
  if (!r) return;
  if (S.edit) endEdit(false);
  if (!S.from && !S.me && !SIM) { toast('Activa tu ubicación para navegar'); startGeo(true); return; }
  if (S.from && S.me && distM(llOf(S.from), S.me.ll) > 300 && !SIM) {
    toast('La navegación sigue tu GPS; empezará cuando llegues a la ruta', 4000);
  }
  S.nav = new Navigator(r, S.names, cvInfo(), [...S.stops]);
  S.follow = true;
  document.body.classList.add('navigating');
  hideSheet();
  $('topbar').classList.add('hidden');
  $('fabs').classList.add('hidden');
  $('navTop').classList.remove('hidden');
  $('navBottom').classList.remove('hidden');
  $('voiceBtn').innerHTML = VOICE_ICON(S.voice);
  meEl.classList.add('nav');
  meEl.firstChild.classList.remove('hidden');
  drawRoutes();
  setSheetHeight();
  requestWakeLock();
  if (S.voice) speak(S.nav.man[0].text);
  SV.rideStart();
  CM.rideStart(r, S.selected);
  if (SIM) startSim(r);
  else startGeo(false);
  navTick();
}
function endNav(arrived) {
  const total = S.nav?.cum?.[S.nav.cum.length - 1] || 0;
  const most = arrived || (total > 0 && (S.nav.lastAlong || 0) > 0.6 * total); // se recorrió casi toda
  S.nav = null;
  document.body.classList.remove('navigating');
  hideSheet();
  clearInterval(simTimer);
  try { S.wake?.release(); } catch { /* */ }
  S.wake = null;
  $('navTop').classList.add('hidden');
  $('navBottom').classList.add('hidden');
  $('navTop').classList.remove('off');
  $('topbar').classList.remove('hidden');
  $('fabs').classList.remove('hidden');
  $('recenterBtn').classList.add('hidden');
  meEl.classList.remove('nav');
  meEl.firstChild.classList.add('hidden');
  map.easeTo({ bearing: 0, pitch: 0, duration: 500 });
  setSheetHeight();
  if (arrived) { resetTrip(); setPlan(null, false); toast('¡Llegaste! Buen pedaleo 🚲', 4000); }
  else if (S.routes) { if (S.rerouted) computeRoutes(false); else { drawRoutes(); renderRouteSheet(); } }
  S.rerouted = false;
  const ms = arrived ? 4500 : 1200;
  if (!CM.rideEnd(ms, most)) SV.rideEnd(ms);
}
function navTick() {
  if (!S.nav) return;
  if (!S.me) { $('navDist').textContent = 'Esperando GPS…'; $('navInstr').textContent = 'Sal a un lugar despejado'; $('navIcon').innerHTML = MAN_ICON.depart; return; }
  SV.rideTick(S.me);
  CM.rideTick(S.me);
  const st = S.nav.update(S.me.ll, S.me.acc);
  if (st.arrived) {
    $('navIcon').innerHTML = MAN_ICON.arrive;
    $('navDist').textContent = '¡Llegaste!';
    $('navInstr').textContent = S.to?.label || '';
    if (S.voice) speak('Llegaste a tu destino');
    setTimeout(() => endNav(true), 2500);
    S.nav.update = () => st; // congelar
    return;
  }
  if (st.offRoute) {
    $('navTop').classList.add('off');
    $('navIcon').innerHTML = MAN_ICON.off;
    $('navDist').textContent = 'Fuera de la ruta';
    $('navInstr').textContent = 'Recalculando…';
    if (Date.now() - lastReroute > 8000) {
      lastReroute = Date.now();
      // Recalcular desde donde estás pasando por las paradas (y puntos de paso) que faltan
      const along = S.nav.lastAlong || 0;
      const rest = (S.nav.route.wps || []).filter((w) => S.nav.cum[w.idx] > along + 30);
      const r = routeThrough(S.me.ll, rest, llOf(S.to), profileOf(S.selected), S.nav.route.cv);
      if (r) {
        S.routes[S.selected] = r;
        S.routes.groups = [{ key: S.selected, members: [S.selected] }];
        S.rerouted = true;
        S.nav = new Navigator(r, S.names, cvInfo(), rest.filter((w) => w.kind === 'stop').map((w) => S.stops[w.stop]));
        drawRoutes();
        if (S.voice) speak('Ruta recalculada. ' + S.nav.man[0].text);
      }
    }
  } else {
    $('navTop').classList.remove('off');
    $('navIcon').innerHTML = MAN_ICON[st.next.type] || MAN_ICON.straight;
    $('navDist').textContent = fmtDist(st.distToNext);
    $('navInstr').textContent = st.next.type === 'waypoint' ? `Parada ${st.next.stop + 1}: ${st.next.label}` : st.next.text;
    if (S.voice) { const cue = S.nav.voiceCue(st); if (cue) speak(cue); }
  }
  $('navRemTime').textContent = fmtTime(st.remainingTime);
  $('navRemDist').textContent = fmtDist(st.remaining);
  $('navEta').textContent = clock(new Date(Date.now() + st.remainingTime * 1000));
  const head = S.me.speed > 1.5 && Number.isFinite(S.me.heading) ? S.me.heading : st.heading;
  meMarker.setRotation(head);
  if (S.follow) {
    const pad = window.innerWidth >= 700 ? { top: 120, bottom: 120, left: 0, right: 0 } : { top: 200, bottom: 150, left: 0, right: 0 };
    map.easeTo({ center: st.dist < 30 ? st.snapped : S.me.ll, bearing: head, zoom: 17, padding: pad, duration: 900 });
  }
}
map.on('dragstart', () => {
  if (S.nav) { S.follow = false; $('recenterBtn').classList.remove('hidden'); return; }
  if (!S.edit && !S.draw && !drag) setSheetMin(true);
});
$('recenterBtn').onclick = () => { S.follow = true; $('recenterBtn').classList.add('hidden'); navTick(); };
$('endNavBtn').onclick = () => endNav(false);
$('voiceBtn').onclick = () => {
  S.voice = !S.voice; store.set('cb.voice', S.voice);
  $('voiceBtn').innerHTML = VOICE_ICON(S.voice);
  toast(S.voice ? 'Voz activada' : 'Voz desactivada');
  if (S.voice) speak('Voz activada');
};

// Simulación para pruebas (?sim)
// Desvío en plena navegación (p. ej. a un taller porque se pinchó): queda como la siguiente parada
function navDetour(p) {
  const nav = S.nav;
  if (!nav || !p) return;
  if (!S.me) { toast('Aún no tenemos tu ubicación'); return; }
  const along = nav.lastAlong || 0;
  const rest = (nav.route.wps || []).filter((w) => nav.cum[w.idx] > along + 30);
  const stops = [p, ...rest.filter((w) => w.kind === 'stop').map((w) => S.stops[w.stop])];
  const vias = stops.map(() => []).concat([[]]);
  let k = 1; // parada que sigue (la 0 es el desvío)
  const inter = [{ kind: 'stop', stop: 0, ll: llOf(p) }, ...rest.map((w) => {
    if (w.kind === 'stop') return { ...w, stop: k++ };
    vias[k].push(w.ll);
    return { ...w, leg: k };
  })];
  const r = routeThrough(S.me.ll, inter, llOf(S.to), profileOf(S.selected), nav.route.cv);
  if (!r) { toast('No encontramos cómo llegar allá'); return; }
  S.stops = stops;
  if (S.selected === 'custom') S.vias = vias;
  S.routes[S.selected] = r;
  S.routes.groups = [{ key: S.selected, members: [S.selected] }];
  S.rerouted = true;
  S.nav = new Navigator(r, S.names, cvInfo(), [...S.stops]);
  S.follow = true;
  hideSheet();
  updateMarkers();
  drawRoutes();
  if (S.voice) speak(`Vamos a ${p.label}. ${S.nav.man[0].text}`);
  if (SIM) startSim(r);
  navTick();
}
function startSim(r) {
  let s = 0;
  const cum = S.nav.cum, c = r.coords;
  clearInterval(simTimer);
  simTimer = setInterval(() => {
    s += 6;
    let i = 0;
    while (i < cum.length - 1 && cum[i + 1] < s) i++;
    const t = cum[i + 1] > cum[i] ? Math.min(1, (s - cum[i]) / (cum[i + 1] - cum[i])) : 0;
    const p = i >= c.length - 1 ? c[c.length - 1] : [c[i][0] + t * (c[i + 1][0] - c[i][0]), c[i][1] + t * (c[i + 1][1] - c[i][1])];
    S.me = { ll: p, acc: 8, heading: null, speed: 6 };
    meMarker.setLngLat(p).addTo(map);
    navTick();
  }, 1000);
}

// ------------------------------------------------------------------ Arranque
function progress(got, total) {
  const pct = total ? Math.min(100, (got / total) * 100) : 50;
  $('loadingBar').style.width = pct.toFixed(0) + '%';
  $('loadingText').textContent = `Descargando el mapa de ciclorrutas… ${(got / 1e6).toFixed(1)} MB`;
}
// Rutas guardadas para hoy (p. ej. la del domingo con Ciclovía)
function showTodayTrips() {
  const today = S.trips.filter((t) => matchesToday(t.when));
  if (!today.length || S.to || S.nav) return;
  showSheet(`<div class="place"><div class="title">Para hoy</div>
    <ul class="list">${today.map((t) => `<li><button class="main" data-act="opentrip" data-id="${t.id}"><span class="ico">${t.when.type === 'cv' ? '🟣' : '🗺️'}</span>
      <span class="txt"><div class="t">${esc(t.name)}</div><div class="s">${esc(whenLabel(t.when))}</div></span></button>
      <button class="mini" data-act="opentrip" data-id="${t.id}">Abrir</button></li>`).join('')}</ul>
    <button class="link" data-act="closesheet">Ahora no</button></div>`);
}
const parseLL = (s) => { const [a, b] = s.split(',').map(Number); return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null; };
async function boot() {
  try {
    const meta = await fetch('data/meta.json', { cache: 'no-cache' }).then((r) => { if (!r.ok) throw new Error('meta'); return r.json(); });
    S.meta = meta;
    const v = meta.version;
    const [graph, names, cv] = await Promise.all([
      loadGraph(`data/graph.bin.gz?v=${v}`, (g, t) => progress(g, t || meta.bytes?.graph)),
      fetch(`data/names.json?v=${v}`).then((r) => r.json()),
      fetch(`data/ciclovia.geojson?v=${v}`).then((r) => r.json()),
    ]);
    $('loadingText').textContent = 'Preparando rutas…';
    await new Promise((r) => setTimeout(r, 20));
    S.baseGraph = S.graph = graph; S.names = names; S.baseNamesLen = names.n.length; S.cvGeo = cv;
    S.index = new StreetIndex(graph, names);
    applyShortcuts(); // también dibuja la red
    CM.refresh();
    setGeo('ciclovia', cv);
    // El logo de Sotelo Industries se ve al menos 1,5 s, aunque el mapa ya esté guardado en el celular
    await new Promise((r) => setTimeout(r, Math.max(0, 1500 - performance.now())));
    $('loading').classList.add('hidden');
    document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
    renderCvChip();
    setInterval(renderCvChip, 60000);
    loadEvents();
    SV.load();
    startGeo(false);
    if (SIM) {
      S.me = { ll: [-74.0645, 4.6486], acc: 10, speed: 0 };
      meMarker.setLngLat(S.me.ll).addTo(map);
    }
    // Para pruebas: ?from=lon,lat&to=lon,lat&via=lon,lat;lon,lat&plan=2026-12-06T07:00 (o &llegar=…)
    const pf = params.get('from') && parseLL(params.get('from')), pt = params.get('to') && parseLL(params.get('to'));
    if (pf) { S.from = { lon: pf[0], lat: pf[1], label: nearbyLabel(pf) }; if (SIM) S.me = { ll: pf, acc: 10, speed: 0 }; }
    if (pt) { S.to = { lon: pt[0], lat: pt[1], label: nearbyLabel(pt) }; }
    if (params.get('via')) S.stops = params.get('via').split(';').map(parseLL).filter(Boolean).slice(0, MAX_STOPS).map((p) => ({ lon: p[0], lat: p[1], label: nearbyLabel(p) }));
    // &pasar=lon,lat;… : puntos de paso (ruta modificada) antes del destino
    if (params.get('pasar')) {
      const pv = params.get('pasar').split(';').map(parseLL).filter(Boolean).slice(0, MAX_VIAS);
      if (pv.length) { S.vias = []; S.vias[S.stops.length] = pv; for (let k = 0; k < S.stops.length; k++) S.vias[k] = []; S.customBase = 'segura'; S.selected = 'custom'; }
    }
    // &plan=fecha (salida) o &llegar=fecha (llegada)
    for (const [k, mode] of [['plan', 'depart'], ['llegar', 'arrive']]) {
      if (params.get(k)) { const d = new Date(params.get(k)); if (!Number.isNaN(+d)) setPlan(d, false, mode); }
    }
    updateMarkers();
    if (pt) maybeRoute();
    else showTodayTrips();
    cleanOldData(v);
    initCloud();
    if (!store.get('cb.tipNet', false) && !pt) setTimeout(() => {
      if (S.to || S.nav || S.draw) return;
      store.set('cb.tipNet', true);
      toast('Toca cualquier línea verde del mapa para saber qué es', 5000);
    }, 2500);
  } catch (e) {
    console.error(e);
    $('loadingText').innerHTML = 'No se pudo cargar el mapa. Revisa tu conexión.<br><br><button class="btn-primary" onclick="location.reload()">Reintentar</button>';
  }
}
async function cleanOldData(v) {
  try {
    if (!('caches' in window)) return;
    const c = await caches.open('cb-data');
    for (const req of await c.keys()) if (!req.url.includes('v=' + v)) await c.delete(req);
  } catch { /* */ }
}
window.addEventListener('resize', setSheetHeight);
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
SV.init({ S, map, $, esc, toast, store, uid, showSheet, hideSheet, restoreSheet, setGeo, nearbyLabel, inBogota, tempMarker, removeWithUndo,
  saveReports, showSavedSheet, googleBtn, detour: navDetour, cloud: () => cloud, cloudOn: () => !!(FIREBASE_CONFIG || cloud), MAX_STOPS, REPO });
CM.init({ S, map, $, esc, toast, store, uid, nowIso, showSheet, hideSheet, restoreSheet, setGeo, empty, nearbyLabel, saveTrips, saveShortcuts, savePerfil, saveZonas, showSavedSheet, googleBtn,
  cloud: () => cloud, cloudOn: () => !!(FIREBASE_CONFIG || cloud), reportsHtml: SV.reportsHtml, dropCom,
  busy: () => !!(S.nav || S.edit || S.draw), recompute: () => { if (S.routes) computeRoutes(false); },
  regraph: () => { if (!S.baseGraph) return; applyShortcuts(); if (S.routes) computeRoutes(false); },
  loopOf: (r) => routeIssues(r).find((x) => x.type === 'loop')?.extra || 0,
  places: () => routePoints() || [], // salida, paradas y llegada
  // Encuadra una línea, si la hoja deja espacio para verla
  fit: (pts) => { const p = mapPadding(); if (window.innerHeight - p.top - p.bottom < 140) return; const b = new maplibregl.LngLatBounds(pts[0], pts[0]); pts.forEach((q) => b.extend(q)); map.fitBounds(b, { padding: p, duration: 600 }); },
  lineFC: (pts) => ({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: pts } }] }),
  perfilChanged: () => { if ($('sheet').dataset.view === 'perfil' && !$('sheet').classList.contains('hidden') && document.activeElement?.id !== 'cmAlias') CM.showProfile(); } });
updateMarkers();
boot();

// Para depurar desde la consola
window.CB = S;
window.CBmap = map;
window.CBdebug = { CM, computeRoutes, setCloud: (m) => { cloud = m; return Promise.all([SV.syncCloud(), CM.syncCloud()]); }, navTick: () => navTick(), stopSim: () => clearInterval(simTimer), applyShortcuts, startDraw, startEdit, commitVias, viasWithInsert, insertPos, routeIssues, goStep, planReturn };

/* ShadeClock · Project Lumin
 * Real-time building shadow map with a per-spot shade timeline.
 * Data: OpenFreeMap (OSM buildings + heights), Open-Meteo (live UV/weather),
 * Nominatim (search), Overpass (nearby courts/playgrounds/patios).
 */
'use strict';

/* ======================================================================
 * Config
 * ==================================================================== */
const CFG = {
  style: 'https://tiles.openfreemap.org/styles/positron',
  satellite: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  start: { lng: -73.98366, lat: 40.75365, zoom: 16.6, name: 'Bryant Park', sub: 'New York, NY' },
  defaultHeight: 9,          // m, when OSM has no height
  maxShadow: 1600,           // m, cap shadow length at very low sun
  minAlt: 1.5 * Math.PI / 180,
  stepMin: 5,                // profile resolution (minutes)
  candRadius: 1500,          // m, buildings considered for a spot
  storeKey: 'shadeclock.v1',
};
const COLORS = { navy: '#16326d', gold: '#f4a730', shade: '#7fa2f2', shadowFill: '#0d2252' };
const TYPE = {
  tennis: { label: 'Tennis court', color: '#f4a730', letter: 'T' },
  court: { label: 'Court / field', color: '#7fa2f2', letter: 'C' },
  playground: { label: 'Playground', color: '#f07fa0', letter: 'P' },
  patio: { label: 'Patio seating', color: '#a98af0', letter: 'O' },
};
const USES_F = /^en-(US|LR|MM)|^en$/i.test(navigator.language || '');
const H12 = (() => { try { return new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12 !== false; } catch { return true; } })();

/* ======================================================================
 * Sun position (after SunCalc, V. Agafonkin, BSD-2)
 * azimuth returned clockwise from north, radians; altitude radians.
 * ==================================================================== */
const Sun = (() => {
  const PI = Math.PI, rad = PI / 180, dayMs = 864e5, J1970 = 2440588, J2000 = 2451545, e = rad * 23.4397;
  const toDays = (ms) => ms / dayMs - 0.5 + J1970 - J2000;
  const ra = (l, b) => Math.atan2(Math.sin(l) * Math.cos(e) - Math.tan(b) * Math.sin(e), Math.cos(l));
  const dec = (l, b) => Math.asin(Math.sin(b) * Math.cos(e) + Math.cos(b) * Math.sin(e) * Math.sin(l));
  return {
    position(ms, lat, lng) {
      const lw = rad * -lng, phi = rad * lat, d = toDays(ms);
      const M = rad * (357.5291 + 0.98560028 * d);
      const C = rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
      const L = M + C + rad * 102.9372 + PI;
      const de = dec(L, 0), H = rad * (280.16 + 360.9856235 * d) - lw - ra(L, 0);
      const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(de) * Math.cos(phi));
      const alt = Math.asin(Math.sin(phi) * Math.sin(de) + Math.cos(phi) * Math.cos(de) * Math.cos(H));
      return { az: az + PI, alt };
    },
  };
})();

/* ======================================================================
 * Geo helpers (Web Mercator, world = 1×1)
 * ==================================================================== */
const mercX = (lng) => (lng + 180) / 360;
const mercY = (lat) => { const s = Math.sin(lat * Math.PI / 180); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
const unmerc = (x, y) => [x * 360 - 180, 360 / Math.PI * Math.atan(Math.exp((1 - 2 * y) * Math.PI)) - 90];
const mPerUnit = (lat) => 40075016.686 * Math.cos(lat * Math.PI / 180); // meters per mercator unit
const haversine = (a, b) => {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b[1] - a[1]) * r, dLng = (b[0] - a[0]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const compassDir = (rad) => COMPASS[Math.round(((rad * 180 / Math.PI) % 360 + 360) % 360 / 45) % 8];

/* ======================================================================
 * State
 * ==================================================================== */
const state = {
  date: { y: 2026, m: 0, d: 1 },
  minutes: 720,
  tzOffset: -new Date().getTimezoneOffset() * 60,
  followNow: true,
  playing: false,
  speedIdx: 0,
  spot: null,             // { lng, lat, name, sub }
  profile: null,          // Uint8Array per step: 0 night, 1 sun, 2 shade
  dayAlt: null,           // Float32Array sun altitude per step
  weather: null,
  weatherAt: null,
  buildings: [],
  maxH: 0,
  buildingsDirty: true,
  obstacles: [],
  nearby: [],
  nearbyFilter: 'all',
  mode: null,             // 'building' | 'tree'
  draft: [],
  basemap: 'map',
  is3D: false,
  shadowOpacity: 0.4,
  vsrc: null,
};
const SPEEDS = [{ label: '1×', mps: 40 }, { label: '2×', mps: 90 }, { label: '4×', mps: 200 }]; // minutes per second

const $ = (id) => document.getElementById(id);
const store = {
  load() { try { return JSON.parse(localStorage.getItem(CFG.storeKey) || '{}'); } catch { return {}; } },
  save(patch) { try { localStorage.setItem(CFG.storeKey, JSON.stringify({ ...store.load(), ...patch })); } catch { /* private mode */ } },
};

/* ======================================================================
 * Time helpers
 * ==================================================================== */
const dayStartMs = () => Date.UTC(state.date.y, state.date.m, state.date.d) - state.tzOffset * 1000;
const timeMs = (min = state.minutes) => dayStartMs() + min * 60000;
function setNow() {
  const t = new Date(Date.now() + state.tzOffset * 1000);
  state.date = { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate() };
  state.minutes = t.getUTCHours() * 60 + t.getUTCMinutes() + t.getUTCSeconds() / 60;
}
function nowLocalMinutes() {
  const t = new Date(Date.now() + state.tzOffset * 1000);
  const sameDay = t.getUTCFullYear() === state.date.y && t.getUTCMonth() === state.date.m && t.getUTCDate() === state.date.d;
  return sameDay ? t.getUTCHours() * 60 + t.getUTCMinutes() : null;
}
function fmtTime(min, short = false) {
  min = ((Math.floor(min) % 1440) + 1440) % 1440;
  const h = Math.floor(min / 60), m = min % 60;
  if (!H12) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const hh = h % 12 || 12, ap = h < 12 ? 'AM' : 'PM';
  if (short) return m === 0 ? `${hh}${ap[0].toLowerCase()}` : `${hh}:${String(m).padStart(2, '0')}`;
  return `${hh}:${String(m).padStart(2, '0')} ${ap}`;
}
function fmtDur(min) {
  min = Math.round(min);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60), m = min % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}
function fmtDate() {
  const { y, m, d } = state.date;
  const t = new Date(Date.now() + state.tzOffset * 1000);
  const diff = Math.round((Date.UTC(y, m, d) - Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())) / 864e5);
  const base = new Date(Date.UTC(y, m, d)).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  if (diff === 0) return `Today · ${base.replace(/^\w+,?\s*/, '')}`;
  if (diff === 1) return `Tomorrow · ${base.replace(/^\w+,?\s*/, '')}`;
  if (diff === -1) return `Yesterday · ${base.replace(/^\w+,?\s*/, '')}`;
  return base;
}
const isoDate = () => `${state.date.y}-${String(state.date.m + 1).padStart(2, '0')}-${String(state.date.d).padStart(2, '0')}`;
function shiftDay(n) {
  const t = new Date(Date.UTC(state.date.y, state.date.m, state.date.d + n));
  state.date = { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate() };
  state.followNow = false;
  onDayChanged();
}
const sunNow = () => {
  const p = refPoint();
  return Sun.position(timeMs(), p.lat, p.lng);
};
const refPoint = () => state.spot || (map ? map.getCenter() : CFG.start);

/* ======================================================================
 * Map
 * ==================================================================== */
const startSpot = parseHash() || { ...CFG.start };
const map = new maplibregl.Map({
  container: 'map',
  style: CFG.style,
  center: [startSpot.lng, startSpot.lat],
  zoom: startSpot.zoom || CFG.start.zoom,
  maxPitch: 60,
  attributionControl: { compact: true },
  hash: false,
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new maplibregl.ScaleControl({ unit: USES_F ? 'imperial' : 'metric' }), 'bottom-right');

let shadowCanvas, sctx;
map.on('load', () => {
  // Find the OpenMapTiles vector source
  const style = map.getStyle();
  state.vsrc = Object.keys(style.sources).find((k) => style.sources[k].type === 'vector') || 'openmaptiles';
  const firstSymbol = (style.layers.find((l) => l.type === 'symbol') || {}).id;

  map.addSource('sc-sat', { type: 'raster', tiles: [CFG.satellite], tileSize: 256, maxzoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics' });
  map.addLayer({ id: 'sc-sat', type: 'raster', source: 'sc-sat', layout: { visibility: 'none' } }, firstSymbol);

  map.addLayer({
    id: 'sc-buildings', type: 'fill', source: state.vsrc, 'source-layer': 'building', minzoom: 13,
    paint: { 'fill-color': '#e3e7ef', 'fill-outline-color': '#c3cad8', 'fill-opacity': 1 },
  }, firstSymbol);
  map.addLayer({
    id: 'sc-3d', type: 'fill-extrusion', source: state.vsrc, 'source-layer': 'building', minzoom: 13,
    filter: ['!=', ['get', 'hide_3d'], true],
    layout: { visibility: 'none' },
    paint: {
      'fill-extrusion-color': '#dfe4ee',
      'fill-extrusion-height': ['coalesce', ['get', 'render_height'], CFG.defaultHeight],
      'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
      'fill-extrusion-opacity': 0.92,
    },
  });

  map.addSource('sc-obstacles', { type: 'geojson', data: emptyFC() });
  map.addLayer({ id: 'sc-ob-fill', type: 'fill', source: 'sc-obstacles', paint: { 'fill-color': ['match', ['get', 'kind'], 'tree', '#5fae6e', '#f4a730'], 'fill-opacity': 0.75 } });
  map.addLayer({ id: 'sc-ob-line', type: 'line', source: 'sc-obstacles', paint: { 'line-color': ['match', ['get', 'kind'], 'tree', '#2f7a45', '#16326d'], 'line-width': 1.6 } });

  map.addSource('sc-draft', { type: 'geojson', data: emptyFC() });
  map.addLayer({ id: 'sc-draft-fill', type: 'fill', source: 'sc-draft', filter: ['==', '$type', 'Polygon'], paint: { 'fill-color': '#f4a730', 'fill-opacity': 0.3 } });
  map.addLayer({ id: 'sc-draft-line', type: 'line', source: 'sc-draft', paint: { 'line-color': '#16326d', 'line-width': 2, 'line-dasharray': [2, 1.5] } });
  map.addLayer({ id: 'sc-draft-pt', type: 'circle', source: 'sc-draft', filter: ['==', '$type', 'Point'], paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#16326d', 'circle-stroke-width': 2 } });

  map.addSource('sc-nearby', { type: 'geojson', data: emptyFC() });
  map.addLayer({
    id: 'sc-nearby', type: 'circle', source: 'sc-nearby',
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 4, 17, 8],
      'circle-color': ['match', ['get', 'type'], 'tennis', TYPE.tennis.color, 'court', TYPE.court.color, 'playground', TYPE.playground.color, TYPE.patio.color],
      'circle-stroke-color': '#16326d', 'circle-stroke-width': 2,
    },
  });

  // Shadow canvas sits right above the map canvas, below markers
  shadowCanvas = document.createElement('canvas');
  shadowCanvas.className = 'shadow-canvas';
  const container = map.getCanvasContainer();
  container.insertBefore(shadowCanvas, map.getCanvas().nextSibling);
  sctx = shadowCanvas.getContext('2d');
  resizeShadowCanvas();

  map.on('move', scheduleDraw);
  map.on('resize', () => { resizeShadowCanvas(); scheduleDraw(); });
  map.on('sourcedata', (e) => { if (e.sourceId === state.vsrc && e.tile) state.buildingsDirty = true; });
  map.on('idle', () => { if (state.buildingsDirty) refreshBuildings(); });

  // Interactions
  map.on('click', onMapClick);
  map.on('dblclick', (e) => { if (state.mode === 'building') { e.preventDefault(); finishDraw(); } });
  map.on('mouseenter', 'sc-nearby', () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'sc-nearby', () => { map.getCanvas().style.cursor = ''; });
  map.on('mouseenter', 'sc-ob-fill', () => { if (!state.mode) map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'sc-ob-fill', () => { map.getCanvas().style.cursor = ''; });

  syncObstacleSource();
  if (startSpot) setSpot(startSpot, { fly: false, keepName: true });
  updateTime();
});

const emptyFC = () => ({ type: 'FeatureCollection', features: [] });

function resizeShadowCanvas() {
  if (!shadowCanvas) return;
  const c = map.getCanvas(), dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  shadowCanvas.width = Math.round(w * dpr); shadowCanvas.height = Math.round(h * dpr);
  shadowCanvas.style.width = w + 'px'; shadowCanvas.style.height = h + 'px';
  sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

/* ======================================================================
 * Buildings → shadow casters (mercator rings, normalized orientation)
 * ==================================================================== */
function ringToCaster(coords, h, minH, custom) {
  let n = coords.length;
  if (n > 1 && coords[0][0] === coords[n - 1][0] && coords[0][1] === coords[n - 1][1]) n--;
  if (n < 3) return null;
  const r = new Float64Array(n * 2);
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity, area = 0;
  for (let i = 0; i < n; i++) {
    const x = mercX(coords[i][0]), y = mercY(coords[i][1]);
    r[i * 2] = x; r[i * 2 + 1] = y;
    if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area += r[i * 2] * r[j * 2 + 1] - r[j * 2] * r[i * 2 + 1];
  }
  if (area < 0) { // normalize to positive orientation so nonzero fill unions everything
    for (let i = 0, k = n - 1; i < k; i++, k--) {
      const ax = r[i * 2], ay = r[i * 2 + 1];
      r[i * 2] = r[k * 2]; r[i * 2 + 1] = r[k * 2 + 1]; r[k * 2] = ax; r[k * 2 + 1] = ay;
    }
  }
  return { r, n, bbox: [minx, miny, maxx, maxy], h, minH: Math.min(minH, h), custom };
}

function refreshBuildings() {
  state.buildingsDirty = false;
  if (!state.vsrc) return;
  let feats = [];
  try { feats = map.querySourceFeatures(state.vsrc, { sourceLayer: 'building' }); } catch { feats = []; }
  const out = [];
  let maxH = 0;
  for (const f of feats) {
    const p = f.properties || {};
    if (p.hide_3d === true || p.hide_3d === 'true') continue;
    const h = +p.render_height || CFG.defaultHeight;
    const minH = +p.render_min_height || 0;
    const g = f.geometry;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    for (const poly of polys) {
      const c = ringToCaster(poly[0], h, minH, false);
      if (c) { out.push(c); if (h > maxH) maxH = h; }
    }
  }
  for (const o of state.obstacles) {
    const c = ringToCaster(obstacleRing(o), o.h, o.kind === 'tree' ? o.h * 0.3 : 0, true);
    if (c) { out.push(c); if (o.h > maxH) maxH = o.h; }
  }
  state.buildings = out;
  state.maxH = maxH;
  computeProfile();
  renderSpotInfo();
  scoreNearby();
  scheduleDraw();
  zoomHint();
}

let hinted = false;
function zoomHint() {
  if (map.getZoom() < 14.5 && !hinted) { hinted = true; toast('Zoom in closer to see building shadows'); }
  if (map.getZoom() >= 14.5) hinted = false;
}

/* ======================================================================
 * Shadow rendering
 * ==================================================================== */
let drawQueued = false;
function scheduleDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; drawShadows(); });
}

function makeProjector() {
  if (map.getPitch() < 0.5) {
    // At zero pitch, mercator → screen is affine: derive it from three points.
    const c = map.getCenter(), cx = mercX(c.lng), cy = mercY(c.lat);
    const e = 64 / (512 * Math.pow(2, map.getZoom()));
    const p0 = map.project([c.lng, c.lat]), p1 = map.project(unmerc(cx + e, cy)), p2 = map.project(unmerc(cx, cy + e));
    const a = (p1.x - p0.x) / e, b = (p2.x - p0.x) / e, c2 = (p1.y - p0.y) / e, d = (p2.y - p0.y) / e;
    return (x, y) => [p0.x + a * (x - cx) + b * (y - cy), p0.y + c2 * (x - cx) + d * (y - cy)];
  }
  return (x, y) => { const p = map.project(unmerc(x, y)); return [p.x, p.y]; };
}

function shadowVector(sun, lat) {
  if (sun.alt <= 0) return null;
  const L = 1 / Math.tan(Math.max(sun.alt, CFG.minAlt)); // m of shadow per m of height
  const k = 1 / mPerUnit(lat); // mercator units per meter
  return { x: -Math.sin(sun.az) * L * k, y: Math.cos(sun.az) * L * k, L, k };
}

function drawShadows() {
  if (!sctx) return;
  const w = shadowCanvas.clientWidth, h = shadowCanvas.clientHeight;
  sctx.globalCompositeOperation = 'source-over';
  sctx.clearRect(0, 0, w, h);
  const ref = refPoint();
  const sun = Sun.position(timeMs(), ref.lat, ref.lng);
  shadowCanvas.style.opacity = state.shadowOpacity;

  if (sun.alt <= 0) {
    // Night (and civil twilight fades in)
    sctx.fillStyle = COLORS.shadowFill;
    sctx.globalAlpha = Math.min(1, 0.55 + Math.min(1, -sun.alt / 0.1) * 0.45);
    sctx.fillRect(0, 0, w, h);
    sctx.globalAlpha = 1;
    return;
  }
  if (map.getZoom() < 13) return;

  const sv = shadowVector(sun, ref.lat);
  const P = makeProjector();
  const b = map.getBounds();
  const reach = Math.min(state.maxH * sv.L, CFG.maxShadow) * sv.k;
  const vx0 = mercX(b.getWest()) - reach, vx1 = mercX(b.getEast()) + reach;
  const vy0 = mercY(b.getNorth()) - reach, vy1 = mercY(b.getSouth()) + reach;
  const maxEff = CFG.maxShadow / sv.L;

  sctx.fillStyle = COLORS.shadowFill;
  sctx.beginPath();
  const roofs = [];
  for (const B of state.buildings) {
    const bb = B.bbox;
    if (bb[2] < vx0 || bb[0] > vx1 || bb[3] < vy0 || bb[1] > vy1) continue;
    const top = Math.min(B.h, maxEff), bot = Math.min(B.minH, top);
    if (top <= bot) continue;
    const r = B.r, n = B.n;
    const tx = sv.x * top, ty = sv.y * top, bx = sv.x * bot, by = sv.y * bot;
    // screen coords for base (at minH) and top rings
    const base = new Array(n), tp = new Array(n);
    for (let i = 0; i < n; i++) {
      const x = r[i * 2], y = r[i * 2 + 1];
      base[i] = P(x + bx, y + by);
      tp[i] = P(x + tx, y + ty);
    }
    addRing(base); addRing(tp);
    // side walls
    const dx = tx - bx, dy = ty - by;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ex = r[j * 2] - r[i * 2], ey = r[j * 2 + 1] - r[i * 2 + 1];
      const cross = ex * dy - ey * dx;
      if (cross === 0) continue;
      if (cross > 0) { sctx.moveTo(base[i][0], base[i][1]); sctx.lineTo(base[j][0], base[j][1]); sctx.lineTo(tp[j][0], tp[j][1]); sctx.lineTo(tp[i][0], tp[i][1]); }
      else { sctx.moveTo(tp[i][0], tp[i][1]); sctx.lineTo(tp[j][0], tp[j][1]); sctx.lineTo(base[j][0], base[j][1]); sctx.lineTo(base[i][0], base[i][1]); }
      sctx.closePath();
    }
    if (B.minH === 0 && !state.is3D) roofs.push(bot === 0 ? base : null, B);
  }
  sctx.fill('nonzero');

  // Rooftops are in the sun: punch footprints back out of the shadow layer
  if (!state.is3D && roofs.length) {
    sctx.globalCompositeOperation = 'destination-out';
    sctx.beginPath();
    for (let i = 0; i < roofs.length; i += 2) {
      let ring = roofs[i];
      if (!ring) { const B = roofs[i + 1]; ring = []; for (let k = 0; k < B.n; k++) ring.push(P(B.r[k * 2], B.r[k * 2 + 1])); }
      addRing(ring);
    }
    sctx.fill('nonzero');
    sctx.globalCompositeOperation = 'source-over';
  }

  function addRing(pts) {
    sctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) sctx.lineTo(pts[i][0], pts[i][1]);
    sctx.closePath();
  }
}

/* ======================================================================
 * Point-in-shadow (exact ray test against building prisms)
 * ==================================================================== */
function pointInRing(px, py, r, n) {
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = r[i * 2], yi = r[i * 2 + 1], xj = r[j * 2], yj = r[j * 2 + 1];
    if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Does the ray from P toward the sun pass through building B between its base and top heights?
function rayBlocked(px, py, ux, uy, B, tLo, tHi) {
  const r = B.r, n = B.n, ts = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = r[i * 2], ay = r[i * 2 + 1];
    const ex = r[j * 2] - ax, ey = r[j * 2 + 1] - ay;
    const den = ux * ey - uy * ex;
    if (Math.abs(den) < 1e-30) continue;
    const wx = ax - px, wy = ay - py;
    const t = (wx * ey - wy * ex) / den;
    const s = (wx * uy - wy * ux) / den;
    if (s >= 0 && s < 1 && t > 0) ts.push(t);
  }
  let inside = pointInRing(px, py, r, n);
  if (!ts.length && !inside) return false;
  ts.sort((a, b) => a - b);
  let start = 0;
  for (const t of ts) {
    if (inside) { if (start <= tHi && t >= tLo) return true; inside = false; }
    else { start = t; inside = true; }
  }
  return inside && start <= tHi;
}

function candidatesFor(lng, lat, radiusM = CFG.candRadius) {
  const px = mercX(lng), py = mercY(lat), rad = radiusM / mPerUnit(lat);
  return state.buildings.filter((B) => B.bbox[2] > px - rad && B.bbox[0] < px + rad && B.bbox[3] > py - rad && B.bbox[1] < py + rad);
}

function shadedAt(lng, lat, sun, cands) {
  if (sun.alt <= 0) return null;
  const px = mercX(lng), py = mercY(lat);
  const k = 1 / mPerUnit(lat), cot = 1 / Math.tan(Math.max(sun.alt, CFG.minAlt));
  const ux = Math.sin(sun.az), uy = -Math.cos(sun.az); // toward the sun (mercator y points south)
  for (const B of cands) {
    const tHi = Math.min(B.h * cot, CFG.maxShadow) * k;
    const tLo = B.minH * cot * k;
    // quick reject by bbox distance
    const dx = Math.max(B.bbox[0] - px, 0, px - B.bbox[2]), dy = Math.max(B.bbox[1] - py, 0, py - B.bbox[3]);
    if (dx * dx + dy * dy > tHi * tHi) continue;
    if (rayBlocked(px, py, ux, uy, B, tLo, tHi)) return true;
  }
  return false;
}

/* ======================================================================
 * Day profile for the selected spot
 * ==================================================================== */
function computeProfile() {
  const steps = 1440 / CFG.stepMin;
  const ref = refPoint();
  const alt = new Float32Array(steps);
  const t0 = dayStartMs();
  for (let i = 0; i < steps; i++) alt[i] = Sun.position(t0 + i * CFG.stepMin * 60000, ref.lat, ref.lng).alt;
  state.dayAlt = alt;
  if (!state.spot) { state.profile = null; drawProfile(); return; }
  state.profile = profileFor(state.spot.lng, state.spot.lat, CFG.stepMin);
  drawProfile();
}

function profileFor(lng, lat, stepMin) {
  const steps = Math.round(1440 / stepMin), out = new Uint8Array(steps);
  const cands = candidatesFor(lng, lat);
  const t0 = dayStartMs();
  for (let i = 0; i < steps; i++) {
    const sun = Sun.position(t0 + (i + 0.5) * stepMin * 60000, lat, lng);
    if (sun.alt <= 0) { out[i] = 0; continue; }
    out[i] = shadedAt(lng, lat, sun, cands) ? 2 : 1;
  }
  return out;
}

function profileStats(p, stepMin) {
  let shade = 0, sun = 0;
  for (const v of p) { if (v === 2) shade += stepMin; else if (v === 1) sun += stepMin; }
  const raw = [];
  let s = -1;
  for (let i = 0; i <= p.length; i++) {
    const v = i < p.length ? p[i] : 0;
    if (v === 2 && s < 0) s = i;
    if (v !== 2 && s >= 0) { raw.push({ from: s * stepMin, to: i * stepMin }); s = -1; }
  }
  // Merge windows split by brief (≤10 min) slivers of sun between buildings
  const windows = [];
  for (const w of raw) {
    const last = windows[windows.length - 1];
    if (last && w.from - last.to <= 10) { last.to = w.to; last.gaps = true; } else windows.push({ ...w });
  }
  return { shade, sun, pct: shade + sun ? shade / (shade + sun) : 0, windows };
}

function sunTimes() {
  const a = state.dayAlt; if (!a) return {};
  let rise = null, set = null;
  for (let i = 1; i < a.length; i++) {
    if (a[i - 1] <= 0 && a[i] > 0 && rise == null) rise = (i - 1 + a[i - 1] / (a[i - 1] - a[i])) * CFG.stepMin;
    if (a[i - 1] > 0 && a[i] <= 0) set = (i - 1 + a[i - 1] / (a[i - 1] - a[i])) * CFG.stepMin;
  }
  if (rise == null && a[0] > 0) rise = 0;
  if (set == null && a[a.length - 1] > 0) set = 1440;
  return { rise, set };
}

/* ======================================================================
 * Timeline (profile canvas + scrubber)
 * ==================================================================== */
const profileCanvas = $('profile');
const pctx = profileCanvas.getContext('2d');
const scrubber = $('scrubber');

function sizeProfile() {
  const dpr = window.devicePixelRatio || 1, w = scrubber.clientWidth, h = scrubber.clientHeight;
  profileCanvas.width = Math.round(w * dpr); profileCanvas.height = Math.round(h * dpr);
  pctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // hour ticks
  const ticks = $('ticks'); ticks.innerHTML = '';
  const every = w < 420 ? 6 : 3;
  for (let hr = 0; hr <= 24; hr += every) {
    const s = document.createElement('span');
    s.style.left = `${(hr / 24) * 100}%`;
    if (hr === 0) s.style.transform = 'none';
    if (hr === 24) s.style.transform = 'translateX(-100%)';
    s.textContent = fmtTime(hr * 60 % 1440, true) + (H12 ? '' : '');
    if (hr === 24) s.textContent = H12 ? '12a' : '24:00';
    ticks.appendChild(s);
  }
  drawProfile();
}

function uvColor(uv) {
  if (uv == null) return 'rgba(255,255,255,.12)';
  if (uv < 3) return '#5cc387';
  if (uv < 6) return '#f2d04a';
  if (uv < 8) return '#f4a730';
  if (uv < 11) return '#ef5a4c';
  return '#a06cf0';
}
function uvLabel(uv) {
  if (uv == null) return '–';
  if (uv < 3) return 'Low'; if (uv < 6) return 'Moderate'; if (uv < 8) return 'High'; if (uv < 11) return 'Very high'; return 'Extreme';
}

function drawProfile() {
  const w = scrubber.clientWidth, h = scrubber.clientHeight;
  if (!w) return;
  pctx.clearRect(0, 0, w, h);
  const a = state.dayAlt, steps = a ? a.length : 288, sw = w / steps;

  // Sky band (background): night → day gradient by sun altitude
  const skyH = h;
  if (a) {
    for (let i = 0; i < steps; i++) {
      const alt = a[i] * 180 / Math.PI;
      let c;
      if (alt <= -6) c = 'rgba(12,24,58,1)';
      else if (alt <= 0) c = `rgba(${Math.round(30 + (alt + 6) * 8)},${Math.round(44 + (alt + 6) * 6)},${Math.round(92 + (alt + 6) * 4)},1)`;
      else { const f = Math.min(1, alt / 50); c = `rgba(${Math.round(78 + f * 20)},${Math.round(98 + f * 40)},${Math.round(150 + f * 40)},1)`; }
      pctx.fillStyle = c;
      pctx.fillRect(Math.floor(i * sw), 0, Math.ceil(sw) + 1, skyH);
    }
  }

  // UV heat strip (top row): one cell per hour
  const pad = 4, rowGap = 4;
  const uvY = pad, uvH = Math.round((h - pad * 2 - rowGap) * 0.42);
  const stripY = uvY + uvH + rowGap, stripH = h - pad - stripY;
  const hourly = weatherHourlyForDay();
  const cw = w / 24;
  pctx.font = '700 9.5px Inter, system-ui, sans-serif';
  pctx.textAlign = 'center';
  pctx.textBaseline = 'middle';
  if (hourly) {
    for (let hr = 0; hr < 24; hr++) {
      const uv = hourly[hr]?.uv;
      if (uv == null || uv < 0.5) continue;
      pctx.fillStyle = uvColor(uv);
      roundRect(pctx, hr * cw + 1, uvY, cw - 2, uvH, 3); pctx.fill();
      if (cw >= 16) {
        pctx.fillStyle = uv >= 3 && uv < 8 ? 'rgba(11,26,61,.85)' : 'rgba(255,255,255,.95)';
        pctx.fillText(String(Math.round(uv)), hr * cw + cw / 2, uvY + uvH / 2 + 0.5);
      }
    }
  }

  // Spot shade strip (bottom row): contiguous runs of sun / shade
  const runs = (arr, stepW, colorOf) => {
    let s = 0;
    for (let i = 1; i <= arr.length; i++) {
      if (i < arr.length && colorOf(arr[i]) === colorOf(arr[s])) continue;
      const c = colorOf(arr[s]);
      if (c) { pctx.fillStyle = c; pctx.fillRect(s * stepW, stripY, (i - s) * stepW, stripH); }
      s = i;
    }
  };
  if (state.profile) {
    runs(state.profile, w / state.profile.length, (v) => (v === 2 ? COLORS.shade : v === 1 ? COLORS.gold : null));
  } else if (a) {
    runs(a, sw, (v) => (v > 0 ? 'rgba(244,167,48,.5)' : null));
  }

  // Row labels
  pctx.textAlign = 'left';
  pctx.font = '700 9px Inter, system-ui, sans-serif';
  const tag = (txt, y, hh) => {
    const tw = pctx.measureText(txt).width + 8;
    pctx.fillStyle = 'rgba(11,26,61,.7)';
    roundRect(pctx, 4, y + hh / 2 - 7, tw, 14, 4); pctx.fill();
    pctx.fillStyle = '#fff';
    pctx.fillText(txt, 8, y + hh / 2 + 0.5);
  };
  if (hourly) tag('UV', uvY, uvH);
  tag(state.profile ? 'SPOT' : 'DAYLIGHT', stripY, stripH);

  // Sunrise / sunset marks
  const st = sunTimes();
  pctx.strokeStyle = 'rgba(255,255,255,.35)';
  pctx.setLineDash([2, 3]);
  for (const m of [st.rise, st.set]) {
    if (m == null || m <= 0 || m >= 1440) continue;
    const x = (m / 1440) * w;
    pctx.beginPath(); pctx.moveTo(x, 0); pctx.lineTo(x, h); pctx.stroke();
  }
  pctx.setLineDash([]);
  updateThumb();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

function updateThumb() {
  const w = scrubber.clientWidth;
  $('thumb').style.left = `${(state.minutes / 1440) * w}px`;
  scrubber.setAttribute('aria-valuenow', Math.floor(state.minutes));
  scrubber.setAttribute('aria-valuetext', fmtTime(state.minutes));
  const nm = nowLocalMinutes();
  $('nowMark').hidden = nm == null;
  if (nm != null) $('nowMark').style.left = `${(nm / 1440) * w}px`;
}

// Scrubbing
let dragging = false;
function scrubTo(clientX) {
  const r = scrubber.getBoundingClientRect();
  const f = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  state.minutes = Math.min(1439, f * 1440);
  state.followNow = false;
  updateTime();
}
scrubber.addEventListener('pointerdown', (e) => { dragging = true; scrubber.setPointerCapture(e.pointerId); setPlaying(false); scrubTo(e.clientX); });
scrubber.addEventListener('pointermove', (e) => { if (dragging) scrubTo(e.clientX); });
scrubber.addEventListener('pointerup', () => { dragging = false; });
scrubber.addEventListener('pointercancel', () => { dragging = false; });
scrubber.addEventListener('keydown', (e) => {
  const step = e.shiftKey ? 60 : 5;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') state.minutes = Math.max(0, state.minutes - step);
  else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') state.minutes = Math.min(1439, state.minutes + step);
  else if (e.key === 'Home') state.minutes = 0;
  else if (e.key === 'End') state.minutes = 1439;
  else return;
  e.preventDefault(); state.followNow = false; updateTime();
});

/* ======================================================================
 * Time updates
 * ==================================================================== */
function updateTime() {
  $('clockTime').textContent = fmtTime(state.minutes);
  $('clockDate').textContent = fmtDate();
  $('dateInput').value = isoDate();
  $('nowBtn').classList.toggle('is-now', state.followNow);
  updateThumb();
  updateCompass();
  renderStatus();
  renderWeatherAtTime();
  scheduleDraw();
}

function onDayChanged() {
  computeProfile();
  renderSpotInfo();
  scoreNearby();
  updateTime();
}

function updateCompass() {
  const sun = sunNow();
  const bearing = map ? map.getBearing() : 0;
  $('compassRot').setAttribute('transform', `rotate(${-bearing})`);
  const deg = sun.az * 180 / Math.PI;
  const up = sun.alt > 0;
  const rr = 20;
  const sx = Math.sin(sun.az) * rr, sy = -Math.cos(sun.az) * rr;
  const cs = $('cSun');
  cs.setAttribute('cx', sx.toFixed(2)); cs.setAttribute('cy', sy.toFixed(2));
  cs.style.opacity = up ? 1 : 0.25;
  const len = up ? Math.min(22, 5 + 4 / Math.tan(Math.max(sun.alt, 0.05))) : 0;
  const ln = $('cShadow');
  ln.setAttribute('x2', (-Math.sin(sun.az) * len).toFixed(2));
  ln.setAttribute('y2', (Math.cos(sun.az) * len).toFixed(2));
  $('compassTxt').textContent = up ? `${Math.round(sun.alt * 180 / Math.PI)}° · ${compassDir(sun.az)}` : 'Sun down';
  void deg;
}

// Playback
let lastFrame = 0;
function setPlaying(on) {
  state.playing = on;
  $('playBtn').innerHTML = `<svg><use href="#i-${on ? 'pause' : 'play'}"/></svg>`;
  $('playBtn').setAttribute('aria-label', on ? 'Pause' : 'Play shadow animation');
  if (on) {
    state.followNow = false;
    const st = sunTimes();
    if (st.rise != null && (state.minutes < st.rise - 30 || state.minutes > st.set)) state.minutes = Math.max(0, st.rise - 20);
    lastFrame = performance.now();
    requestAnimationFrame(tick);
  }
}
function tick(now) {
  if (!state.playing) return;
  const dt = Math.min(0.1, (now - lastFrame) / 1000); lastFrame = now;
  state.minutes += dt * SPEEDS[state.speedIdx].mps;
  const st = sunTimes();
  const end = st.set != null ? Math.min(1439, st.set + 30) : 1439;
  if (state.minutes > end) state.minutes = st.rise != null ? Math.max(0, st.rise - 20) : 0;
  updateTime();
  requestAnimationFrame(tick);
}

/* ======================================================================
 * Spot
 * ==================================================================== */
let spotMarker = null, spotSeq = 0;
function spotMarkerEl() {
  const el = document.createElement('div');
  el.className = 'spot-marker';
  el.innerHTML = `<svg viewBox="0 0 44 52"><path d="M22 50s17-14.6 17-28.5A17 17 0 0 0 5 21.5C5 35.4 22 50 22 50z" fill="#16326d" stroke="#fff9f3" stroke-width="2.5"/>
    <path d="M10.5 22a11.5 11.5 0 0 1 23 0c-1.7-1.5-3.6-1.5-5.6 0-1.8-1.5-4-1.5-5.8 0-1.8-1.5-4-1.5-5.8 0-1.9-1.5-3.9-1.5-5.8 0z" fill="#f4a730"/>
    <path d="M22 22v6.5a2.2 2.2 0 0 1-4.4 0" fill="none" stroke="#fff9f3" stroke-width="2" stroke-linecap="round"/></svg>`;
  return el;
}

function setSpot(spot, { fly = true, keepName = false } = {}) {
  const seq = ++spotSeq;
  state.spot = { lng: spot.lng, lat: spot.lat, name: spot.name || 'Dropped pin', sub: spot.sub || '' };
  if (!spotMarker) {
    spotMarker = new maplibregl.Marker({ element: spotMarkerEl(), anchor: 'bottom', draggable: true })
      .setLngLat([spot.lng, spot.lat]).addTo(map);
    spotMarker.on('dragend', () => {
      const ll = spotMarker.getLngLat();
      setSpot({ lng: ll.lng, lat: ll.lat, name: 'Dropped pin' }, { fly: false });
    });
  } else spotMarker.setLngLat([spot.lng, spot.lat]);
  if (fly) map.easeTo({ center: [spot.lng, spot.lat], zoom: Math.max(map.getZoom(), 16.5), duration: 900 });

  writeHash();
  computeProfile();
  renderSpotInfo();
  updateTime();
  maybeLoadWeather();
  if (!keepName && !spot.name) reverseGeocode(spot.lng, spot.lat, seq);
  if (window.innerWidth <= 820) $('panel').classList.remove('open');
}

function renderSpotInfo() {
  const s = state.spot;
  $('spotName').textContent = s ? s.name : 'Pick a spot on the map';
  $('spotSub').textContent = s ? (s.sub || `${s.lat.toFixed(5)}, ${s.lng.toFixed(5)}`) : 'Tap any court, playground or patio';
  const ul = $('windows');
  if (!state.profile) {
    ['statShade', 'statSun', 'statPct'].forEach((id) => { $(id).textContent = '—'; });
    ul.innerHTML = '<li class="empty">Pick a spot to see when it\'s shaded.</li>';
    renderStatus();
    return;
  }
  const st = profileStats(state.profile, CFG.stepMin);
  $('statShade').textContent = fmtDur(st.shade);
  $('statSun').textContent = fmtDur(st.sun);
  $('statPct').textContent = `${Math.round(st.pct * 100)}%`;
  const wins = st.windows.filter((w) => w.to - w.from >= 15);
  if (!wins.length) {
    ul.innerHTML = st.sun ? '<li class="empty">No real shade here today. Bring your own: umbrella, hat and SPF 30+.</li>' : '<li class="empty">No direct sun reaches this spot today.</li>';
  } else {
    const longest = wins.reduce((a, b) => (b.to - b.from > a.to - a.from ? b : a));
    ul.innerHTML = '';
    for (const w of wins.slice(0, 6)) {
      const li = document.createElement('li');
      if (w === longest && wins.length > 1) li.className = 'best';
      li.innerHTML = `<span class="w-bar"></span><span class="w-time">${fmtTime(w.from)} – ${fmtTime(w.to)}</span><span class="w-len">${fmtDur(w.to - w.from)}</span>`;
      if (w.gaps) li.title = 'Includes a few minutes of sun peeking between buildings';
      li.addEventListener('click', () => { setPlaying(false); state.followNow = false; state.minutes = Math.min(1439, w.from + 5); updateTime(); });
      ul.appendChild(li);
    }
  }
  renderStatus();
}

function renderStatus() {
  const el = $('status');
  const s = state.spot;
  if (!s) {
    el.dataset.state = 'none';
    $('statusTitle').textContent = 'No spot selected';
    $('statusDetail').textContent = 'Tap the map to drop a pin';
    return;
  }
  const sun = Sun.position(timeMs(), s.lat, s.lng);
  const at = state.followNow ? 'Right now' : `At ${fmtTime(state.minutes)}`;
  if (sun.alt <= 0) {
    el.dataset.state = 'night';
    el.querySelector('use').setAttribute('href', '#i-moon');
    $('statusTitle').textContent = 'Sun is down';
    const st = sunTimes();
    $('statusDetail').textContent = st.rise != null && state.minutes < st.rise ? `${at} · sunrise ${fmtTime(st.rise)}` : `${at} · no UV from direct sun`;
    return;
  }
  const shaded = shadedAt(s.lng, s.lat, sun, candidatesFor(s.lng, s.lat));
  el.dataset.state = shaded ? 'shade' : 'sun';
  el.querySelector('use').setAttribute('href', shaded ? '#i-umbrella' : '#i-sun');
  $('statusTitle').textContent = shaded ? 'In the shade' : 'In direct sun';
  // next change
  let detail = at;
  const p = state.profile;
  if (p) {
    const i0 = Math.floor(state.minutes / CFG.stepMin), cur = shaded ? 2 : 1;
    let j = i0 + 1;
    while (j < p.length && p[j] === cur) j++;
    if (j < p.length) {
      const m = j * CFG.stepMin, nxt = p[j];
      detail += nxt === 0 ? ` · until sunset ${fmtTime(m)}` : nxt === 2 ? ` · shade arrives ${fmtTime(m)}` : ` · sun returns ${fmtTime(m)}`;
    }
  }
  $('statusDetail').textContent = detail;
}

/* ======================================================================
 * Weather (Open-Meteo, live)
 * ==================================================================== */
let wxTimer = null;
function maybeLoadWeather() {
  const p = refPoint();
  if (state.weatherAt && haversine([p.lng, p.lat], state.weatherAt) < 3000) { renderWeatherAtTime(); return; }
  clearTimeout(wxTimer);
  wxTimer = setTimeout(() => loadWeather(p.lng, p.lat), 250);
}

async function loadWeather(lng, lat) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lng.toFixed(4)}` +
    '&current=temperature_2m,uv_index,cloud_cover,weather_code,is_day' +
    '&hourly=uv_index,cloud_cover,temperature_2m,weather_code' +
    '&daily=sunrise,sunset,uv_index_max&timezone=auto&forecast_days=7&past_days=1' +
    (USES_F ? '&temperature_unit=fahrenheit' : '');
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(res.status);
    const d = await res.json();
    const hourly = {};
    d.hourly.time.forEach((t, i) => {
      hourly[t] = { uv: d.hourly.uv_index[i], cloud: d.hourly.cloud_cover[i], temp: d.hourly.temperature_2m[i], code: d.hourly.weather_code[i] };
    });
    state.weather = { hourly, current: d.current, tz: d.timezone, abbr: d.timezone_abbreviation };
    state.weatherAt = [lng, lat];
    const tzChanged = d.utc_offset_seconds !== state.tzOffset;
    state.tzOffset = d.utc_offset_seconds;
    if (tzChanged) { if (state.followNow) setNow(); computeProfile(); renderSpotInfo(); }
    drawProfile();
    updateTime();
  } catch (err) {
    $('tip').querySelector('span').textContent = 'Live UV is unavailable right now. Shade forecasts still work. On sunny days, assume UV is high around midday.';
  }
}

function weatherHourlyForDay() {
  if (!state.weather) return null;
  const day = isoDate(), out = [];
  let any = false;
  for (let h = 0; h < 24; h++) {
    const v = state.weather.hourly[`${day}T${String(h).padStart(2, '0')}:00`];
    out.push(v || null); if (v) any = true;
  }
  return any ? out : null;
}

const WX = { 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Fog', 51: 'Drizzle', 53: 'Drizzle', 55: 'Drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Showers', 81: 'Showers', 82: 'Heavy showers', 85: 'Snow showers', 86: 'Snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm', 99: 'Thunderstorm' };

function renderWeatherAtTime() {
  const st = sunTimes();
  $('wxRise').textContent = st.rise != null && st.rise > 0 ? fmtTime(st.rise) : '–';
  $('wxSet').textContent = st.set != null && st.set < 1440 ? fmtTime(st.set) : '–';
  const hourly = weatherHourlyForDay();
  const hr = Math.floor(state.minutes / 60);
  let v = hourly ? hourly[hr] : null;
  if (state.followNow && state.weather?.current) {
    const c = state.weather.current;
    v = { uv: c.uv_index ?? v?.uv, temp: c.temperature_2m, cloud: c.cloud_cover, code: c.weather_code };
  }
  const uvBox = $('wxUv');
  if (!v) {
    uvBox.querySelector('.wx-uv-v').textContent = '–';
    uvBox.querySelector('.wx-uv-k').textContent = state.weather ? 'No forecast' : 'UV';
    uvBox.style.background = '#2c406f';
    ['wxTemp', 'wxSky'].forEach((id) => { $(id).textContent = '–'; });
    if (state.weather) $('tip').querySelector('span').textContent = 'Forecast UV is only available for the next 7 days. Shade timing still works for any date.';
    return;
  }
  const uv = v.uv == null ? null : Math.round(v.uv * 10) / 10;
  uvBox.querySelector('.wx-uv-v').textContent = uv == null ? '–' : Math.round(uv);
  uvBox.querySelector('.wx-uv-k').textContent = `UV · ${uvLabel(uv).toUpperCase()}`;
  uvBox.style.background = uv == null ? '#2c406f' : uvColor(uv);
  uvBox.style.color = uv != null && uv >= 3 && uv < 8 ? '#0b1a3d' : '#fff';
  $('wxTemp').textContent = v.temp == null ? '–' : `${Math.round(v.temp)}°${USES_F ? 'F' : 'C'}`;
  $('wxSky').textContent = `${WX[v.code] || '–'}${v.cloud != null ? ` · ${v.cloud}%` : ''}`;
  $('tip').querySelector('span').textContent = uvTip(uv);
}

function uvTip(uv) {
  const shadeNote = state.profile && profileStats(state.profile, CFG.stepMin).windows.some((w) => w.to - w.from >= 30) ? ' Use the shade windows above.' : '';
  if (uv == null) return 'Shade, a hat and SPF 30+ make a strong team.';
  if (uv < 3) return 'Low UV. Safe for most kids. Sunglasses help on bright days.';
  if (uv < 6) return `Moderate UV. Seek shade near midday and wear a hat and SPF 30+.${shadeNote}`;
  if (uv < 8) return `High UV. Plan breaks in the shade and reapply SPF 30+ every 2 hours.${shadeNote}`;
  if (uv < 11) return `Very high UV. Skin can burn fast. Stick to shade, cover up and reapply often.${shadeNote}`;
  return `Extreme UV. Avoid direct midday sun. Use shade, a hat, clothing and SPF 50.${shadeNote}`;
}

/* ======================================================================
 * Search (Nominatim) & reverse geocoding
 * ==================================================================== */
let searchAbort = null, searchItems = [], searchIdx = -1;
$('searchForm').addEventListener('submit', (e) => { e.preventDefault(); if (searchIdx >= 0 && searchItems[searchIdx]) pickSearch(searchItems[searchIdx]); else runSearch(); });
$('searchInput').addEventListener('input', debounce(() => { if ($('searchInput').value.trim().length >= 3) runSearch(); else hideResults(); }, 450));
$('searchInput').addEventListener('keydown', (e) => {
  if ($('searchResults').hidden) return;
  if (e.key === 'ArrowDown') { searchIdx = Math.min(searchItems.length - 1, searchIdx + 1); paintResults(); e.preventDefault(); }
  if (e.key === 'ArrowUp') { searchIdx = Math.max(0, searchIdx - 1); paintResults(); e.preventDefault(); }
  if (e.key === 'Escape') hideResults();
});
document.addEventListener('click', (e) => { if (!$('searchForm').contains(e.target)) hideResults(); });

async function runSearch() {
  const q = $('searchInput').value.trim();
  if (!q) return;
  searchAbort?.abort();
  searchAbort = new AbortController();
  const c = map.getCenter();
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=7&addressdetails=0&q=${encodeURIComponent(q)}` +
    `&viewbox=${c.lng - 0.5},${c.lat + 0.5},${c.lng + 0.5},${c.lat - 0.5}`;
  try {
    const res = await fetch(url, { signal: searchAbort.signal, headers: { 'Accept-Language': navigator.language || 'en' } });
    const data = await res.json();
    searchItems = data.map((d) => {
      const parts = d.display_name.split(', ');
      return { lng: +d.lon, lat: +d.lat, name: d.name || parts[0], sub: parts.slice(d.name ? 1 : 1, 4).join(', '), bbox: d.boundingbox, type: d.type };
    });
    searchIdx = -1;
    paintResults();
  } catch (err) { if (err.name !== 'AbortError') { searchItems = []; paintResults('Search is unavailable right now'); } }
}
function paintResults(msg) {
  const ul = $('searchResults');
  ul.innerHTML = '';
  if (!searchItems.length) { ul.innerHTML = `<li class="empty">${msg || 'No places found'}</li>`; ul.hidden = false; return; }
  searchItems.forEach((it, i) => {
    const li = document.createElement('li');
    if (i === searchIdx) li.className = 'active';
    li.innerHTML = `<b></b><span></span>`;
    li.querySelector('b').textContent = it.name;
    li.querySelector('span').textContent = it.sub;
    li.addEventListener('click', () => pickSearch(it));
    ul.appendChild(li);
  });
  ul.hidden = false;
}
function hideResults() { $('searchResults').hidden = true; }
function pickSearch(it) {
  hideResults();
  $('searchInput').value = it.name;
  $('searchInput').blur();
  const big = it.bbox && (Math.abs(it.bbox[1] - it.bbox[0]) > 0.02);
  if (big) {
    map.fitBounds([[+it.bbox[2], +it.bbox[0]], [+it.bbox[3], +it.bbox[1]]], { padding: 60, maxZoom: 15.5 });
    toast('Zoom in and tap a spot to see its shade');
  } else {
    setSpot({ lng: it.lng, lat: it.lat, name: it.name, sub: it.sub }, { keepName: true });
  }
}

async function reverseGeocode(lng, lat, seq) {
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${lat}&lon=${lng}`, { headers: { 'Accept-Language': navigator.language || 'en' } });
    const d = await res.json();
    if (seq !== spotSeq || !state.spot) return;
    const a = d.address || {};
    const name = d.name || a.leisure || a.park || a.amenity || [a.house_number, a.road].filter(Boolean).join(' ') || 'Dropped pin';
    const sub = [a.neighbourhood || a.suburb, a.city || a.town || a.village, a.state].filter(Boolean).slice(0, 2).join(', ');
    state.spot.name = name; state.spot.sub = sub;
    renderSpotInfo();
  } catch { /* keep "Dropped pin" */ }
}

/* ======================================================================
 * Nearby courts / playgrounds / patios (Overpass)
 * ==================================================================== */
$('nearbyBtn').addEventListener('click', loadNearby);
$('nearbyChips').addEventListener('click', (e) => {
  const b = e.target.closest('.chip'); if (!b) return;
  state.nearbyFilter = b.dataset.f;
  document.querySelectorAll('#nearbyChips .chip').forEach((c) => c.classList.toggle('on', c === b));
  renderNearby();
});

async function loadNearby() {
  const btn = $('nearbyBtn');
  const c = map.getCenter();
  const r = Math.min(1500, Math.max(400, haversine([c.lng, c.lat], [map.getBounds().getEast(), c.lat])));
  btn.disabled = true; btn.textContent = 'Searching…';
  const q = `[out:json][timeout:20];(
    nwr["leisure"="pitch"](around:${r},${c.lat},${c.lng});
    nwr["leisure"="playground"](around:${r},${c.lat},${c.lng});
    nwr["outdoor_seating"="yes"](around:${Math.min(r, 700)},${c.lat},${c.lng});
  );out center tags 200;`;
  try {
    const d = await overpass(q);
    const items = [];
    for (const el of d.elements) {
      const lat = el.lat ?? el.center?.lat, lng = el.lon ?? el.center?.lon;
      if (lat == null) continue;
      const t = el.tags || {};
      let type, label;
      if (t.leisure === 'playground') { type = 'playground'; label = 'Playground'; }
      else if (t.leisure === 'pitch') {
        const sport = (t.sport || '').split(';')[0];
        type = sport === 'tennis' || sport === 'pickleball' || sport === 'padel' ? 'tennis' : 'court';
        label = sport ? `${cap(sport.replace(/_/g, ' '))} ${/soccer|football|baseball|softball|rugby|cricket|field_hockey/.test(sport) ? 'field' : 'court'}` : 'Sports pitch';
      } else if (t.outdoor_seating === 'yes') { type = 'patio'; label = t.amenity ? `${cap(t.amenity.replace(/_/g, ' '))} patio` : 'Patio seating'; }
      else continue;
      // merge adjacent identical courts into one entry
      const near = items.find((o) => o.type === type && o.label === label && !t.name && haversine([o.lng, o.lat], [lng, lat]) < 60);
      if (near) { near.count++; continue; }
      items.push({ lng, lat, type, label, name: t.name || '', count: 1, dist: haversine([c.lng, c.lat], [lng, lat]) });
    }
    items.sort((a, b) => a.dist - b.dist);
    state.nearby = items.slice(0, 40);
    scoreNearby();
    map.getSource('sc-nearby')?.setData({ type: 'FeatureCollection', features: state.nearby.map((o, i) => ({ type: 'Feature', properties: { i, type: o.type }, geometry: { type: 'Point', coordinates: [o.lng, o.lat] } })) });
    if (!items.length) toast('No courts, playgrounds or patios mapped in this area');
  } catch {
    toast('Nearby search is busy. Try again in a moment.');
  } finally {
    btn.disabled = false; btn.textContent = 'Search this area';
  }
}

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
async function overpass(q) {
  let lastErr;
  for (const url of OVERPASS) {
    try {
      const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(12000), body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (res.ok) return await res.json();
      lastErr = new Error(res.status);
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

function scoreNearby() {
  if (!state.nearby.length) return;
  for (const o of state.nearby) {
    const p = profileFor(o.lng, o.lat, 15);
    const st = profileStats(p, 15);
    o.pct = st.pct;
    const sun = Sun.position(timeMs(), o.lat, o.lng);
    o.now = sun.alt <= 0 ? 'night' : shadedAt(o.lng, o.lat, sun, candidatesFor(o.lng, o.lat)) ? 'shade' : 'sun';
  }
  renderNearby();
}

function renderNearby() {
  const ul = $('nearbyList');
  const list = state.nearby.filter((o) => state.nearbyFilter === 'all' || o.type === state.nearbyFilter);
  if (!state.nearby.length) return;
  if (!list.length) { ul.innerHTML = '<li class="empty">None of this type nearby.</li>'; return; }
  ul.innerHTML = '';
  for (const o of list.slice(0, 25)) {
    const T = TYPE[o.type];
    const li = document.createElement('li');
    const dist = USES_F ? (o.dist < 300 ? `${Math.round(o.dist * 3.281 / 10) * 10} ft` : `${(o.dist / 1609).toFixed(1)} mi`) : (o.dist < 1000 ? `${Math.round(o.dist / 10) * 10} m` : `${(o.dist / 1000).toFixed(1)} km`);
    const pct = Math.round((o.pct || 0) * 100);
    li.innerHTML = `<span class="nb-ic" style="background:${T.color}">${T.letter}</span>
      <div style="min-width:0"><div class="nb-name"></div><div class="nb-meta"></div></div>
      <div class="nb-score"><b>${pct}%</b><span>shaded today</span><div class="meter"><i style="width:${pct}%"></i></div></div>`;
    li.querySelector('.nb-name').textContent = o.name || o.label + (o.count > 1 ? `s ×${o.count}` : '');
    li.querySelector('.nb-meta').textContent = `${o.name ? o.label + ' · ' : ''}${dist}${o.now === 'shade' ? ' · shaded now' : o.now === 'sun' ? ' · sunny now' : ''}`;
    li.addEventListener('click', () => setSpot({ lng: o.lng, lat: o.lat, name: o.name || o.label + (o.count > 1 ? 's' : ''), sub: o.name ? o.label : '' }, { keepName: true }));
    ul.appendChild(li);
  }
}

/* ======================================================================
 * Custom obstacles (buildings / trees the map is missing)
 * ==================================================================== */
function obstacleRing(o) {
  if (o.kind === 'building') return o.coords;
  const pts = [], n = 18, kLat = 1 / 111320, kLng = kLat / Math.cos(o.center[1] * Math.PI / 180);
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push([o.center[0] + Math.cos(a) * o.r * kLng, o.center[1] + Math.sin(a) * o.r * kLat]);
  }
  return pts;
}
function syncObstacleSource() {
  map.getSource('sc-obstacles')?.setData({
    type: 'FeatureCollection',
    features: state.obstacles.map((o) => ({ type: 'Feature', properties: { id: o.id, kind: o.kind }, geometry: { type: 'Polygon', coordinates: [[...obstacleRing(o), obstacleRing(o)[0]]] } })),
  });
  const ul = $('obstacleList'); ul.innerHTML = '';
  state.obstacles.forEach((o, i) => {
    const li = document.createElement('li');
    li.innerHTML = `<svg><use href="#i-${o.kind}"/></svg><span>${o.kind === 'tree' ? 'Tree' : 'Building'} ${i + 1}</span><span class="ob-h">${o.h} m</span><button aria-label="Remove"><svg><use href="#i-trash"/></svg></button>`;
    li.querySelector('button').addEventListener('click', () => removeObstacle(o.id));
    ul.appendChild(li);
  });
  store.save({ obstacles: state.obstacles });
}
function obstaclesChanged() { syncObstacleSource(); refreshBuildings(); }
function removeObstacle(id) { state.obstacles = state.obstacles.filter((o) => o.id !== id); obstaclesChanged(); }

function setMode(mode) {
  if (state.mode === mode) mode = null;
  state.mode = mode; state.draft = [];
  document.body.classList.toggle('drawing', !!mode);
  document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  const banner = $('banner');
  banner.hidden = !mode;
  if (mode) {
    map.doubleClickZoom.disable();
    $('bannerRadiusWrap').hidden = mode !== 'tree';
    $('bannerDone').hidden = mode !== 'building';
    $('bannerHeight').value = mode === 'tree' ? 10 : 12;
    $('bannerTxt').textContent = mode === 'tree' ? 'Click to place a tree' : 'Click to add corners, then double-click to finish';
    if (window.innerWidth <= 820) $('panel').classList.remove('open');
  } else {
    map.doubleClickZoom.enable();
  }
  updateDraft();
}
document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
$('bannerCancel').addEventListener('click', () => setMode(null));
$('bannerDone').addEventListener('click', finishDraw);

function updateDraft() {
  const f = [];
  const d = state.draft;
  d.forEach((p) => f.push({ type: 'Feature', geometry: { type: 'Point', coordinates: p } }));
  if (d.length >= 2) f.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: d.length >= 3 ? [...d, d[0]] : d } });
  if (d.length >= 3) f.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [[...d, d[0]]] } });
  map.getSource('sc-draft')?.setData({ type: 'FeatureCollection', features: f });
}
function finishDraw() {
  if (state.mode !== 'building') return;
  // a dblclick also fires two clicks at the same location: drop duplicates
  const pts = state.draft.filter((p, i, a) => i === 0 || haversine(p, a[i - 1]) > 0.5);
  if (pts.length < 3) { toast('Add at least 3 corners'); return; }
  const h = clampNum($('bannerHeight').value, 1, 400, 12);
  state.obstacles.push({ id: Date.now().toString(36), kind: 'building', coords: pts, h });
  setMode(null);
  obstaclesChanged();
  toast(`Added a ${h} m building`);
}
const clampNum = (v, lo, hi, def) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n * 10) / 10)) : def; };

function onMapClick(e) {
  if (state.mode === 'building') { state.draft.push([e.lngLat.lng, e.lngLat.lat]); updateDraft(); return; }
  if (state.mode === 'tree') {
    const h = clampNum($('bannerHeight').value, 1, 80, 10), r = clampNum($('bannerRadius').value, 0.5, 30, 5);
    state.obstacles.push({ id: Date.now().toString(36), kind: 'tree', center: [e.lngLat.lng, e.lngLat.lat], r, h });
    obstaclesChanged();
    toast(`Tree added (${h} m tall). Click to add another, or Cancel.`);
    return;
  }
  const nb = map.queryRenderedFeatures(e.point, { layers: ['sc-nearby'] })[0];
  if (nb) {
    const o = state.nearby[nb.properties.i];
    if (o) { setSpot({ lng: o.lng, lat: o.lat, name: o.name || o.label, sub: o.name ? o.label : '' }, { keepName: true }); return; }
  }
  const ob = map.queryRenderedFeatures(e.point, { layers: ['sc-ob-fill'] })[0];
  if (ob) { obstaclePopup(ob.properties.id, e.lngLat); return; }
  setSpot({ lng: e.lngLat.lng, lat: e.lngLat.lat }, { fly: false });
}

function obstaclePopup(id, lngLat) {
  const o = state.obstacles.find((x) => x.id === id); if (!o) return;
  const el = document.createElement('div');
  el.className = 'ob-pop';
  el.innerHTML = `<b>${o.kind === 'tree' ? 'Tree' : 'Building'}</b>
    <label>Height <input type="number" min="1" max="400" value="${o.h}"> m</label>
    <div class="row"><button class="btn-gold">Save</button><button class="btn-ghost">Delete</button></div>`;
  const pop = new maplibregl.Popup({ closeButton: true, offset: 8 }).setLngLat(lngLat).setDOMContent(el).addTo(map);
  el.querySelector('.btn-gold').addEventListener('click', () => { o.h = clampNum(el.querySelector('input').value, 1, 400, o.h); pop.remove(); obstaclesChanged(); });
  el.querySelector('.btn-ghost').addEventListener('click', () => { pop.remove(); removeObstacle(id); });
}

/* ======================================================================
 * Controls
 * ==================================================================== */
$('playBtn').addEventListener('click', () => setPlaying(!state.playing));
$('nowBtn').addEventListener('click', () => { setPlaying(false); state.followNow = true; const before = isoDate(); setNow(); if (isoDate() !== before) onDayChanged(); else updateTime(); });
$('speedBtn').addEventListener('click', () => { state.speedIdx = (state.speedIdx + 1) % SPEEDS.length; $('speedBtn').textContent = SPEEDS[state.speedIdx].label; });
$('prevDay').addEventListener('click', () => shiftDay(-1));
$('nextDay').addEventListener('click', () => shiftDay(1));
$('dateInput').addEventListener('change', (e) => {
  const [y, m, d] = (e.target.value || '').split('-').map(Number);
  if (!y) return;
  state.date = { y, m: m - 1, d }; state.followNow = false; onDayChanged();
});
document.querySelector('.date-lbl').addEventListener('click', (e) => { try { e.currentTarget.querySelector('input').showPicker(); } catch { /* not supported */ } });

$('layersBtn').addEventListener('click', (e) => { e.stopPropagation(); $('layersPop').hidden = !$('layersPop').hidden; });
document.addEventListener('click', (e) => { if (!$('layersPop').hidden && !e.target.closest('.rail')) $('layersPop').hidden = true; });
$('basemapSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  setBasemap(b.dataset.b);
});
function setBasemap(kind) {
  state.basemap = kind;
  document.querySelectorAll('#basemapSeg button').forEach((x) => x.classList.toggle('on', x.dataset.b === kind));
  if (!map.getLayer('sc-sat')) return;
  map.setLayoutProperty('sc-sat', 'visibility', kind === 'satellite' ? 'visible' : 'none');
  // keep the building layer rendered (so tiles load) but near-invisible over imagery
  map.setPaintProperty('sc-buildings', 'fill-opacity', kind === 'satellite' ? 0.01 : 1);
  store.save({ basemap: kind });
}
$('opacityRange').addEventListener('input', (e) => { state.shadowOpacity = e.target.value / 100; scheduleDraw(); store.save({ opacity: state.shadowOpacity }); });
$('btn3d').addEventListener('click', () => {
  state.is3D = !state.is3D;
  $('btn3d').classList.toggle('on', state.is3D);
  map.setLayoutProperty('sc-3d', 'visibility', state.is3D ? 'visible' : 'none');
  map.easeTo({ pitch: state.is3D ? 55 : 0, duration: 800 });
});
$('locateBtn').addEventListener('click', () => {
  if (!navigator.geolocation) { toast('Location is not available in this browser'); return; }
  toast('Finding your location…');
  navigator.geolocation.getCurrentPosition(
    (p) => setSpot({ lng: p.coords.longitude, lat: p.coords.latitude, name: 'Your location' }, { keepName: true }),
    () => toast('Could not get your location'),
    { enableHighAccuracy: true, timeout: 10000 },
  );
});
$('helpBtn').addEventListener('click', () => { $('helpModal').hidden = false; });
$('helpClose').addEventListener('click', closeHelp);
$('helpGo').addEventListener('click', closeHelp);
$('helpModal').addEventListener('click', (e) => { if (e.target === $('helpModal')) closeHelp(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { if (!$('helpModal').hidden) closeHelp(); else if (state.mode) setMode(null); }
  if (e.key === ' ' && document.activeElement === document.body) { e.preventDefault(); setPlaying(!state.playing); }
});
function closeHelp() { $('helpModal').hidden = true; store.save({ seenHelp: true }); }
$('panelGrip').addEventListener('click', () => $('panel').classList.toggle('open'));

map.on('rotate', updateCompass);
map.on('moveend', () => { if (!state.spot) maybeLoadWeather(); zoomHint(); });

/* ======================================================================
 * URL hash (shareable spot links)
 * ==================================================================== */
function parseHash() {
  const m = location.hash.match(/spot=(-?[\d.]+),(-?[\d.]+)(?:&z=([\d.]+))?/);
  if (!m) return null;
  const name = decodeURIComponent((location.hash.match(/name=([^&]+)/) || [])[1] || '') || null;
  return { lat: +m[1], lng: +m[2], zoom: m[3] ? +m[3] : 17, name: name || 'Shared spot', sub: '' };
}
function writeHash() {
  if (!state.spot) return;
  const s = state.spot;
  const h = `#spot=${s.lat.toFixed(6)},${s.lng.toFixed(6)}&z=${map.getZoom().toFixed(1)}&name=${encodeURIComponent(s.name)}`;
  try { history.replaceState(null, '', h); } catch { /* file:// in some browsers */ }
}

/* ======================================================================
 * Misc
 * ==================================================================== */
let toastTimer;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/* ======================================================================
 * Boot
 * ==================================================================== */
(function boot() {
  const saved = store.load();
  state.obstacles = Array.isArray(saved.obstacles) ? saved.obstacles : [];
  if (saved.opacity) { state.shadowOpacity = saved.opacity; $('opacityRange').value = Math.round(saved.opacity * 100); }
  if (!saved.seenHelp && !/[?&]nohelp/.test(location.search)) $('helpModal').hidden = false;
  setNow();
  sizeProfile();
  computeProfile();
  updateTime();
  maybeLoadWeather();
  map.once('load', () => { if (saved.basemap) setBasemap(saved.basemap); });
  new ResizeObserver(() => sizeProfile()).observe(scrubber);

  // Keep "Now" live
  setInterval(() => {
    if (state.followNow && !state.playing) {
      const before = isoDate(); setNow();
      if (isoDate() !== before) onDayChanged(); else updateTime();
    } else updateThumb();
    // refresh live weather every 15 minutes
    if (state.weatherAt && Date.now() - (state.weatherLoaded || 0) > 15 * 60000) {
      state.weatherLoaded = Date.now();
      const p = refPoint(); loadWeather(p.lng, p.lat);
    }
  }, 30000);
  state.weatherLoaded = Date.now();
})();

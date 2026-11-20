/* ShadeClock · Project Lumin
 * Real-time shade map with a per-spot shade timeline.
 * Shade sources:
 *   - buildings and wooded areas: OpenStreetMap via OpenFreeMap vector tiles
 *   - individual tree canopy (Frisco, TX): Meta & WRI 1 m canopy-height map, pre-tiled in assets/canopy
 *   - live clouds: Open-Meteo
 * Search: Nominatim. Nearby places: Overpass. Sun position is computed locally.
 * All times are the viewer's own device clock.
 */
'use strict';

/* ======================================================================
 * Config
 * ==================================================================== */
const CFG = {
  style: 'https://tiles.openfreemap.org/styles/positron',
  satellite: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  fallback: { lng: -96.81413, lat: 33.15583, zoom: 16.5, name: 'Frisco Commons', sub: 'Frisco, TX' },
  defaultHeight: 9,          // m, buildings with no height in OSM
  woodHeight: 12,            // m, canopy top for wooded areas
  woodBase: 3,               // m, canopy bottom (you can stand under it)
  canopyBase: 0.35,          // tree canopy starts at this fraction of tree height
  maxShadow: 1600,           // m, cap shadow length at very low sun
  minAlt: 1.5 * Math.PI / 180,
  stepMin: 5,                // profile resolution (minutes)
  candRadius: 1000,          // m, casters considered for a spot
  simpleRadius: 300,         // m, shadows drawn around the spot in Simple mode
  cloudShade: 0.35,          // sunshine fraction below this = shaded by clouds
  cloudPartly: 0.75,         // below this = sun through clouds
  storeKey: 'shadeclock.v1',
};
const QUALITY = {
  simple: { mapRatio: 1, dprRest: 0.75, dprMoving: 0.4, pad: 0.15, overlays: false, allow3D: false },
  advanced: { mapRatio: Math.min(window.devicePixelRatio || 1, 2), dprRest: Math.min(window.devicePixelRatio || 1, 1.25), dprMoving: 0.5, pad: 0.2, overlays: true, allow3D: true },
};
const COLORS = { navy: '#16326d', gold: '#f4a730', goldSoft: '#f6cf8a', shade: '#7fa2f2', cloud: '#aeb9d2', shadowFill: '#0d2252' };
const NIGHT = 0, SUN = 1, SHADE = 2, CLOUD = 3, PARTLY = 4;   // profile values
const isShadeV = (v) => v === SHADE || v === CLOUD;
const TYPE = {
  tennis: { label: 'Tennis court', color: '#f4a730', letter: 'T' },
  court: { label: 'Court / field', color: '#7fa2f2', letter: 'C' },
  playground: { label: 'Playground', color: '#f07fa0', letter: 'P' },
  patio: { label: 'Patio seating', color: '#a98af0', letter: 'O' },
};
const USES_F = /^en-(US|LR|MM)|^en$/i.test(navigator.language || '');
const H12 = (() => { try { return new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12 !== false; } catch { return true; } })();
const DEG = Math.PI / 180;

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
const mercY = (lat) => { const s = Math.sin(lat * DEG); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
const unmerc = (x, y) => [x * 360 - 180, 360 / Math.PI * Math.atan(Math.exp((1 - 2 * y) * Math.PI)) - 90];
const mPerUnit = (lat) => 40075016.686 * Math.cos(lat * DEG); // meters per mercator unit
const haversine = (a, b) => {
  const R = 6371000;
  const dLat = (b[1] - a[1]) * DEG, dLng = (b[0] - a[0]) * DEG;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * DEG) * Math.cos(b[1] * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const compassDir = (rad) => COMPASS[Math.round(((rad / DEG) % 360 + 360) % 360 / 45) % 8];

/* ======================================================================
 * State
 * ==================================================================== */
const state = {
  date: { y: 2026, m: 0, d: 1 },   // local calendar day shown on the timeline
  minutes: 720,                    // minutes since local midnight
  live: true,                      // following the real clock
  playing: false,
  speedIdx: 0,
  spot: null,                      // { lng, lat, name, sub }
  spotCands: [],                   // polygon casters near the spot (ray tests)
  nearDraw: [],                    // casters drawn in Simple mode
  indoor: false,
  profile: null,                   // Uint8Array per step (NIGHT/SUN/SHADE/CLOUD/PARTLY)
  dayAlt: null,                    // Float32Array sun altitude per step
  dayClear: null, dayCover: null,  // hourly clouds for the timeline
  casters: [],                     // OSM buildings + woods
  castersVersion: 0,
  maxH: 40,
  castersDirty: true,
  layers: { buildings: true, trees: true, clouds: true },
  quality: 'simple',
  nearby: [],
  nearbyFilter: 'all',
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
const Q = () => QUALITY[state.quality];

/* ======================================================================
 * Time helpers: everything is the device's local clock
 * ==================================================================== */
const timeMs = (min = state.minutes) => new Date(state.date.y, state.date.m, state.date.d).getTime() + min * 60000;
const dayStartMs = () => timeMs(0);
function setNow() {
  const t = new Date();
  state.date = { y: t.getFullYear(), m: t.getMonth(), d: t.getDate() };
  state.minutes = t.getHours() * 60 + t.getMinutes() + t.getSeconds() / 60;
}
function isToday() {
  const t = new Date();
  return t.getFullYear() === state.date.y && t.getMonth() === state.date.m && t.getDate() === state.date.d;
}
function nowLocalMinutes() { if (!isToday()) return null; const t = new Date(); return t.getHours() * 60 + t.getMinutes(); }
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
  const t = new Date();
  const diff = Math.round((Date.UTC(y, m, d) - Date.UTC(t.getFullYear(), t.getMonth(), t.getDate())) / 864e5);
  const short = new Date(y, m, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  if (diff === 0) return `Today · ${short}`;
  if (diff === 1) return `Tomorrow · ${short}`;
  if (diff === -1) return `Yesterday · ${short}`;
  return new Date(y, m, d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
const isoDate = () => `${state.date.y}-${String(state.date.m + 1).padStart(2, '0')}-${String(state.date.d).padStart(2, '0')}`;
function shiftDay(n) {
  const t = new Date(state.date.y, state.date.m, state.date.d + n);
  state.date = { y: t.getFullYear(), m: t.getMonth(), d: t.getDate() };
  state.live = false;
  onDayChanged();
}
function goLive() {
  setPlaying(false);
  const before = isoDate();
  state.live = true;
  setNow();
  if (isoDate() !== before) onDayChanged(); else updateTime();
}
const refPoint = () => state.spot || (map ? map.getCenter() : CFG.fallback);
const sunNow = () => { const p = refPoint(); return Sun.position(timeMs(), p.lat, p.lng); };

/* ======================================================================
 * Map
 * ==================================================================== */
const saved = store.load();
if (saved.layers) Object.assign(state.layers, saved.layers);
if (saved.quality === 'advanced') state.quality = 'advanced';
const hashSpot = parseHash();
const startView = hashSpot || saved.last || CFG.fallback;
const map = new maplibregl.Map({
  container: 'map',
  style: CFG.style,
  center: [startView.lng, startView.lat],
  zoom: startView.zoom || 16.5,
  maxPitch: 60,
  attributionControl: { compact: true },
  fadeDuration: 0,
  pixelRatio: Q().mapRatio,
  refreshExpiredTiles: false,
  renderWorldCopies: false,
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new maplibregl.ScaleControl({ unit: USES_F ? 'imperial' : 'metric' }), 'bottom-right');

let shadowCanvas, sctx, nightSky, cloudSky, buildingLayerId = null, firstSymbolId, mapReady = false;
map.on('load', () => {
  const style = map.getStyle();
  state.vsrc = Object.keys(style.sources).find((k) => style.sources[k].type === 'vector') || 'openmaptiles';
  firstSymbolId = (style.layers.find((l) => l.type === 'symbol') || {}).id;

  map.addSource('sc-sat', { type: 'raster', tiles: [CFG.satellite], tileSize: 256, maxzoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics' });
  map.addLayer({ id: 'sc-sat', type: 'raster', source: 'sc-sat', layout: { visibility: 'none' } }, firstSymbolId);

  // reuse the style's own building layer when it has one (one less layer to draw)
  const own = style.layers.find((l) => l['source-layer'] === 'building' && l.type === 'fill');
  if (own) {
    buildingLayerId = own.id;
    map.setPaintProperty(own.id, 'fill-color', '#e3e7ef');
    map.setPaintProperty(own.id, 'fill-outline-color', '#c3cad8');
  } else {
    buildingLayerId = 'sc-buildings';
    map.addLayer({ id: 'sc-buildings', type: 'fill', source: state.vsrc, 'source-layer': 'building', minzoom: 13, paint: { 'fill-color': '#e3e7ef', 'fill-outline-color': '#c3cad8' } }, firstSymbolId);
  }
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

  map.addSource('sc-nearby', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({
    id: 'sc-nearby', type: 'circle', source: 'sc-nearby',
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 4, 17, 8],
      'circle-color': ['match', ['get', 'type'], 'tennis', TYPE.tennis.color, 'court', TYPE.court.color, 'playground', TYPE.playground.color, TYPE.patio.color],
      'circle-stroke-color': '#16326d', 'circle-stroke-width': 2,
    },
  });

  // Overlays above the map canvas, below markers: shadows, clouds, night
  const container = map.getCanvasContainer();
  shadowCanvas = document.createElement('canvas');
  shadowCanvas.className = 'shadow-canvas';
  container.insertBefore(shadowCanvas, map.getCanvas().nextSibling);
  cloudSky = document.createElement('div');
  cloudSky.className = 'cloud-sky';
  container.insertBefore(cloudSky, shadowCanvas.nextSibling);
  nightSky = document.createElement('div');
  nightSky.className = 'night-sky';
  container.insertBefore(nightSky, cloudSky.nextSibling);
  // CPU-rasterized canvas: our shapes are simple and redrawn rarely; GPU canvas pays a big per-fill cost
  sctx = shadowCanvas.getContext('2d', { willReadFrequently: true });
  resizeShadowCanvas();

  map.on('move', onMapMove);
  map.on('moveend', () => { scheduleRender(); zoomHint(); if (state.quality === 'advanced') Canopy.ensureView(); });
  map.on('resize', () => { resizeShadowCanvas(); scheduleRender(); });
  map.on('sourcedata', (e) => { if (e.sourceId === state.vsrc && e.tile) state.castersDirty = true; });
  map.on('idle', () => { if (state.castersDirty) whenIdle(refreshCasters); });

  map.on('click', onMapClick);
  map.on('mouseenter', 'sc-nearby', () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'sc-nearby', () => { map.getCanvas().style.cursor = ''; });

  mapReady = true;
  Canopy.addMapLayer();
  if (saved.basemap) setBasemap(saved.basemap);
  applyQuality();
  updateTime();
});

const whenIdle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 600 }) : setTimeout(fn, 60));

/* ======================================================================
 * Tree canopy (Frisco): Meta & WRI canopy height, pre-tiled as z15 PNGs
 * alpha channel = tree height × 6 (metres). ~4 m cells.
 * ==================================================================== */
const Canopy = {
  Z: 15,
  manifest: null,
  have: new Set(),
  tiles: new Map(),          // "x/y" → { h: Uint8Array(65536), casters } | Promise
  casters: [],               // shadow casters from all loaded tiles
  version: 0,
  async init() {
    try {
      const r = await fetch('assets/canopy/manifest.json');
      if (!r.ok) throw new Error(r.status);
      this.manifest = await r.json();
      this.have = new Set(this.manifest.tiles);
    } catch { this.manifest = null; }
  },
  addMapLayer() {
    if (!this.manifest || !mapReady || map.getSource('sc-canopy')) return;
    const m = this.manifest, s = 2 ** m.z;
    const [w, n] = unmerc(m.x0 / s, m.y0 / s), [e, so] = unmerc((m.x1 + 1) / s, (m.y1 + 1) / s);
    map.addSource('sc-canopy', { type: 'raster', tiles: [location.href.split(/[?#]/)[0].replace(/[^/]*$/, '') + 'assets/canopy/{z}/{x}/{y}.png'], tileSize: 256, minzoom: m.z, maxzoom: m.z, bounds: [w, so, e, n], attribution: m.attribution });
    map.addLayer({ id: 'sc-canopy', type: 'raster', source: 'sc-canopy', minzoom: 14, paint: { 'raster-opacity': 0.55, 'raster-resampling': 'nearest', 'raster-fade-duration': 0 }, layout: { visibility: state.layers.trees ? 'visible' : 'none' } }, firstSymbolId);
  },
  // height (m) of canopy at a mercator point; 0 if none / not loaded
  heightAt(mx, my) {
    const s = 2 ** this.Z, fx = mx * s, fy = my * s, tx = Math.floor(fx), ty = Math.floor(fy);
    const t = this.tiles.get(`${tx}/${ty}`);
    if (!t || !t.h) return 0;
    return t.h[Math.floor((fy - ty) * 256) * 256 + Math.floor((fx - tx) * 256)] / 6;
  },
  load(key) {
    if (this.tiles.has(key)) return this.tiles.get(key);
    const p = (async () => {
      let t = { h: null, casters: [] };
      try {
        const res = await fetch(`assets/canopy/${this.Z}/${key}.png`);
        if (!res.ok) throw new Error(res.status);
        const bmp = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
        const c = document.createElement('canvas'); c.width = 256; c.height = 256;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0, 0, 256, 256).data;
        const h = new Uint8Array(65536);
        for (let i = 0; i < 65536; i++) h[i] = d[i * 4 + 3];
        const [tx, ty] = key.split('/').map(Number);
        t = { h, casters: this.toCasters(h, tx, ty) };
      } catch { /* tile missing or unreadable (e.g. opened from file://) */ }
      this.tiles.set(key, t);
      return t;
    })();
    this.tiles.set(key, p);
    return p;
  },
  // 8 m blocks → merged row runs → rectangle casters for drawing shadows
  toCasters(h, tx, ty) {
    const out = [], cell = 1 / (2 ** this.Z * 256);
    const bh = new Float32Array(128 * 128);
    for (let by = 0; by < 128; by++) for (let bx = 0; bx < 128; bx++) {
      let cnt = 0, mx = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const v = h[(by * 2 + dy) * 256 + bx * 2 + dx] / 6;
        if (v > 0) { cnt++; if (v > mx) mx = v; }
      }
      bh[by * 128 + bx] = cnt >= 2 ? mx : 0;
    }
    const x0 = tx / 2 ** this.Z, y0 = ty / 2 ** this.Z;
    let prev = new Map();                                  // runs in the previous row, to merge downwards
    for (let by = 0; by < 128; by++) {
      const cur = new Map();
      let bx = 0;
      while (bx < 128) {
        const v = bh[by * 128 + bx];
        if (!v) { bx++; continue; }
        const bucket = Math.round(v / 4);
        let ex = bx + 1, top = v;
        while (ex < 128 && bh[by * 128 + ex] && Math.round(bh[by * 128 + ex] / 4) === bucket) { top = Math.max(top, bh[by * 128 + ex]); ex++; }
        const key = `${bx},${ex},${bucket}`;
        const above = prev.get(key);
        const yb = y0 + (by + 1) * 2 * cell;
        if (above) {
          // same run directly above: stretch that rectangle down instead of adding a new one
          above.r[5] = yb; above.r[7] = yb; above.bbox[3] = yb;
          if (top > above.h) { above.h = top; above.minH = top * CFG.canopyBase; }
          cur.set(key, above);
        } else {
          const c = rectCaster(x0 + bx * 2 * cell, y0 + by * 2 * cell, x0 + ex * 2 * cell, yb, top, top * CFG.canopyBase);
          out.push(c);
          cur.set(key, c);
        }
        bx = ex;
      }
      prev = cur;
    }
    return out;
  },
  tilesAround(lng, lat, radiusM) {
    const m = this.manifest; if (!m) return [];
    const s = 2 ** m.z, r = radiusM / mPerUnit(lat);
    const x0 = Math.max(m.x0, Math.floor((mercX(lng) - r) * s)), x1 = Math.min(m.x1, Math.floor((mercX(lng) + r) * s));
    const y0 = Math.max(m.y0, Math.floor((mercY(lat) - r) * s)), y1 = Math.min(m.y1, Math.floor((mercY(lat) + r) * s));
    const keys = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) if (this.have.has(`${x}/${y}`)) keys.push(`${x}/${y}`);
    return keys;
  },
  async ensure(keys) {
    const missing = keys.filter((k) => !this.tiles.has(k));
    if (!missing.length) return false;
    await Promise.all(missing.map((k) => this.load(k)));
    const all = [];
    for (const t of this.tiles.values()) if (t && t.casters) for (const c of t.casters) all.push(c);
    this.casters = all;
    this.version++;
    return true;
  },
  async ensureSpot() {
    if (!state.spot || !this.manifest) return;
    if (await this.ensure(this.tilesAround(state.spot.lng, state.spot.lat, 900))) afterCastersChanged();
  },
  async ensureView() {
    if (!this.manifest || map.getZoom() < 14.5) return;
    const c = map.getCenter(), b = map.getBounds();
    const r = haversine([c.lng, c.lat], [b.getEast(), b.getNorth()]);
    if (await this.ensure(this.tilesAround(c.lng, c.lat, Math.min(r, 2500)))) afterCastersChanged();
  },
};

// OSM "wood" polygons are redundant (and slow to draw) where the measured canopy grid exists
function woodCovered(B) {
  if (B.kind !== 'wood') return false;
  if (B.covered === undefined) {
    if (!Canopy.manifest) return false;
    const m = Canopy.manifest, s = 2 ** m.z;
    const cx = Math.floor((B.bbox[0] + B.bbox[2]) / 2 * s), cy = Math.floor((B.bbox[1] + B.bbox[3]) / 2 * s);
    B.covered = cx >= m.x0 && cx <= m.x1 && cy >= m.y0 && cy <= m.y1;
  }
  return B.covered;
}

// does tree canopy block the sun for a point? (ray march through the height grid)
function canopyBlocks(mx, my, lat, sun) {
  if (!Canopy.manifest || !state.layers.trees) return false;
  if (Canopy.heightAt(mx, my) > 0) return true;                 // standing under a tree
  const tanA = Math.tan(Math.max(sun.alt, CFG.minAlt)), k = 1 / mPerUnit(lat);
  const ux = Math.sin(sun.az) * k, uy = -Math.cos(sun.az) * k;
  const maxD = Math.min(45 / tanA, 600);
  for (let d = 2; d <= maxD; d += 2) {
    const H = Canopy.heightAt(mx + ux * d, my + uy * d);
    if (!H) continue;
    const z = d * tanA;
    if (z <= H && z >= H * CFG.canopyBase) return true;
  }
  return false;
}

/* ======================================================================
 * Shade casters from map tiles: buildings + woods
 * ==================================================================== */
const RECT_HULL = [0, 1, 2, 3];
const groupOf = (kind) => (kind === 'building' ? 'buildings' : 'trees');
function rectCaster(x0, y0, x1, y1, h, minH) {
  return { r: new Float64Array([x0, y0, x1, y0, x1, y1, x0, y1]), n: 4, bbox: [x0, y0, x1, y1], h, minH, kind: 'canopy', group: 'trees', convex: true, hull: RECT_HULL };
}
function ringToCaster(coords, h, minH, kind) {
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
  return { r, n, area: Math.abs(area) / 2, bbox: [minx, miny, maxx, maxy], h, minH: Math.min(minH, h), kind, group: groupOf(kind), convex: undefined };
}

// Andrew's monotone chain over a flat [x0,y0,x1,y1,...] array → hull vertex indices
function convexHull(pts, count) {
  const idx = Array.from({ length: count }, (_, i) => i);
  idx.sort((a, b) => pts[a * 2] - pts[b * 2] || pts[a * 2 + 1] - pts[b * 2 + 1]);
  const cross = (o, a, b) => (pts[a * 2] - pts[o * 2]) * (pts[b * 2 + 1] - pts[o * 2 + 1]) - (pts[a * 2 + 1] - pts[o * 2 + 1]) * (pts[b * 2] - pts[o * 2]);
  const lower = [], upper = [];
  for (const i of idx) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], i) <= 0) lower.pop(); lower.push(i); }
  for (let k = idx.length - 1; k >= 0; k--) { const i = idx[k]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], i) <= 0) upper.pop(); upper.push(i); }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}
// nearly-convex footprints draw their whole shadow as one hull polygon (computed lazily, once)
function isConvexish(B) {
  if (B.convex !== undefined) return B.convex;
  if (B.n > 64) return (B.convex = false);
  const order = convexHull(B.r, B.n);
  let a = 0;
  for (let i = 0; i < order.length; i++) { const p = order[i], q = order[(i + 1) % order.length]; a += B.r[p * 2] * B.r[q * 2 + 1] - B.r[q * 2] * B.r[p * 2 + 1]; }
  B.hull = order;                                    // positively oriented hull, computed once
  return (B.convex = order.length >= 3 && a > 0 && B.area / (a / 2) > 0.88);
}

const casterCache = new Map();
function refreshCasters() {
  state.castersDirty = false;
  if (!state.vsrc) return;
  const out = [];
  const seen = new Set();
  const add = (ring, h, minH, kind) => {
    // tiles overlap in their buffers: skip exact duplicates; reuse casters already built
    const key = `${kind[0]}${ring.length}|${Math.round(ring[0][0] * 1e6)}|${Math.round(ring[0][1] * 1e6)}|${h}`;
    if (seen.has(key)) return;
    seen.add(key);
    let c = casterCache.get(key);
    if (!c) { c = ringToCaster(ring, h, minH, kind); if (!c) return; casterCache.set(key, c); }
    out.push(c);
  };
  const polysOf = (g) => (g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : []);

  let feats = [];
  try { feats = map.querySourceFeatures(state.vsrc, { sourceLayer: 'building' }); } catch { feats = []; }
  for (const f of feats) {
    const p = f.properties || {};
    if (p.hide_3d === true || p.hide_3d === 'true') continue;
    const h = +p.render_height || CFG.defaultHeight;
    for (const poly of polysOf(f.geometry)) add(poly[0], h, +p.render_min_height || 0, 'building');
  }
  let woods = [];
  try { woods = map.querySourceFeatures(state.vsrc, { sourceLayer: 'landcover', filter: ['==', ['get', 'class'], 'wood'] }); } catch { woods = []; }
  for (const f of woods) for (const poly of polysOf(f.geometry)) add(poly[0], CFG.woodHeight, CFG.woodBase, 'wood');
  if (casterCache.size > 60000) casterCache.clear();

  state.casters = out;
  let maxH = 40;
  for (const c of out) if (c.h > maxH) maxH = c.h;
  state.maxH = maxH;
  afterCastersChanged();
}
function afterCastersChanged() {
  state.castersVersion++;
  computeProfile();
  renderSpotInfo();
  scoreNearby();
  scheduleRender();
}

let hinted = false;
function zoomHint() {
  if (map.getZoom() < 14.5 && !hinted) { hinted = true; toast('Zoom in closer to see shadows'); }
  if (map.getZoom() >= 14.5) hinted = false;
}

/* ======================================================================
 * Shadow rendering
 * Shadows are drawn ONCE into an oversized canvas. While the map pans,
 * zooms or rotates we only move that bitmap with a CSS transform (GPU,
 * no redraw). A redraw happens when the time changes, new map data
 * arrives, or the map stops moving.
 * Simple mode only draws shadows within ~300 m of the selected spot.
 * ==================================================================== */
const SH = { key: '', paths: [], roof: null, region: null, ox: 0, oy: 0, S: 1 };
const RENDERED = { valid: false, ox: 0, oy: 0, A: null };
let renderQueued = false, lastRender = 0, renderTimer = null, shadowDpr = 1, shadowPad = 0.2;
function scheduleRender() {
  if (renderQueued) return;
  if (state.playing && performance.now() - lastRender < (state.quality === 'simple' ? 50 : 33)) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderShadows(); });
}

function resizeShadowCanvas() {
  if (!shadowCanvas) return;
  const c = map.getCanvas();
  const w = c.clientWidth, h = c.clientHeight;
  const cw = Math.round(w * (1 + 2 * shadowPad)), ch = Math.round(h * (1 + 2 * shadowPad));
  shadowCanvas.width = Math.round(cw * shadowDpr); shadowCanvas.height = Math.round(ch * shadowDpr);
  Object.assign(shadowCanvas.style, { width: cw + 'px', height: ch + 'px', left: -Math.round(w * shadowPad) + 'px', top: -Math.round(h * shadowPad) + 'px' });
  SH.key = '';
}

function shadowVector(sun, lat) {
  const L = 1 / Math.tan(Math.max(sun.alt, CFG.minAlt)); // m of shadow per m of height
  const k = 1 / mPerUnit(lat);                           // mercator units per meter
  return { x: -Math.sin(sun.az) * L * k, y: Math.cos(sun.az) * L * k, L, k };
}

function viewMercBounds() {
  const b = map.getBounds();
  return [mercX(b.getWest()), mercY(b.getNorth()), mercX(b.getEast()), mercY(b.getSouth())];
}

// mercator → screen affine (valid at zero pitch), expressed around origin (ox, oy)
function viewAffine(ox, oy) {
  const c = map.getCenter(), cx = mercX(c.lng), cy = mercY(c.lat);
  const e = 64 / (512 * Math.pow(2, map.getZoom()));
  const p0 = map.project([c.lng, c.lat]), p1 = map.project(unmerc(cx + e, cy)), p2 = map.project(unmerc(cx, cy + e));
  const a = (p1.x - p0.x) / e, b = (p2.x - p0.x) / e, c2 = (p1.y - p0.y) / e, d = (p2.y - p0.y) / e;
  return { a, b, c: c2, d, tx: p0.x + a * (ox - cx) + b * (oy - cy), ty: p0.y + c2 * (ox - cx) + d * (oy - cy) };
}

// Shadows are one solid color (see-through comes from the canvas element's opacity), so overlaps
// don't need merging. Small batches keep every fill cheap; one giant overlapping path is very slow.
const BATCH = 80;
let scratchT = new Float64Array(1024), scratchB = new Float64Array(1024);
function buildPaths(list, sun, lat, region, local, project, withBase) {
  const sv = shadowVector(sun, lat);
  const reach = Math.min(state.maxH * sv.L, CFG.maxShadow) * sv.k;
  const rx0 = region[0] - reach, ry0 = region[1] - reach, rx1 = region[2] + reach, ry1 = region[3] + reach;
  const maxEff = CFG.maxShadow / sv.L;
  const paths = [];
  let path = new Path2D(), inBatch = 0;
  const roof = new Path2D();
  const ox = local ? local.ox : 0, oy = local ? local.oy : 0, S = local ? local.S : 1;
  for (const B of list) {
    if (!state.layers[B.group]) continue;
    const bb = B.bbox;
    if (bb[2] < rx0 || bb[0] > rx1 || bb[3] < ry0 || bb[1] > ry1) continue;
    const top = Math.min(B.h, maxEff), bot = Math.min(B.minH, top);
    if (top <= bot) continue;
    const r = B.r, n = B.n;
    const tx = sv.x * top, ty = sv.y * top, bx = sv.x * bot, by = sv.y * bot;
    if (Math.max(bb[2], bb[2] + tx) < region[0] || Math.min(bb[0], bb[0] + tx) > region[2] ||
        Math.max(bb[3], bb[3] + ty) < region[1] || Math.min(bb[1], bb[1] + ty) > region[3]) continue;
    if (scratchT.length < n * 2) { scratchT = new Float64Array(n * 4); scratchB = new Float64Array(n * 4); }
    const T0 = scratchT, B0 = scratchB;
    for (let i = 0, k = 0; i < n; i++, k += 2) {
      const x = r[k], y = r[k + 1];
      if (local) {
        T0[k] = (x + tx - ox) * S; T0[k + 1] = (y + ty - oy) * S;
        B0[k] = (x + bx - ox) * S; B0[k + 1] = (y + by - oy) * S;
      } else {
        project(x + tx, y + ty, T0, k);
        project(x + bx, y + by, B0, k);
      }
    }
    if (local && isConvexish(B)) {
      // whole shadow = footprint hull swept along the shadow vector: one simple polygon.
      // Walk the hull once; edges facing along the shadow come from the top copy, the rest from the base.
      const H = B.hull, m = H.length, sdx = tx - bx, sdy = ty - by;
      let first = true;
      const pt = (idx, top) => {
        const X = top ? T0[idx * 2] : B0[idx * 2], Y = top ? T0[idx * 2 + 1] : B0[idx * 2 + 1];
        if (first) { path.moveTo(X, Y); first = false; } else path.lineTo(X, Y);
      };
      for (let i = 0; i < m; i++) {
        const p = H[(i + m - 1) % m], c = H[i], nx = H[(i + 1) % m];
        const prevTop = (r[c * 2] - r[p * 2]) * sdy - (r[c * 2 + 1] - r[p * 2 + 1]) * sdx < 0;
        const nextTop = (r[nx * 2] - r[c * 2]) * sdy - (r[nx * 2 + 1] - r[c * 2 + 1]) * sdx < 0;
        if (prevTop === nextTop) pt(c, prevTop);
        else { pt(c, prevTop); pt(c, nextTop); }
      }
      path.closePath();
    } else {
      path.moveTo(T0[0], T0[1]);
      for (let k = 2; k < n * 2; k += 2) path.lineTo(T0[k], T0[k + 1]);
      path.closePath();
      if (bot > 0 || withBase) {
        path.moveTo(B0[0], B0[1]);
        for (let k = 2; k < n * 2; k += 2) path.lineTo(B0[k], B0[k + 1]);
        path.closePath();
      }
      // sweeping only the walls facing away from the sun covers the whole shadow
      const dx = tx - bx, dy = ty - by;
      for (let i = 0; i < n; i++) {
        const j = i + 1 === n ? 0 : i + 1, a = i * 2, b = j * 2;
        if ((r[b] - r[a]) * dy - (r[b + 1] - r[a + 1]) * dx >= 0) continue;
        path.moveTo(T0[a], T0[a + 1]); path.lineTo(T0[b], T0[b + 1]);
        path.lineTo(B0[b], B0[b + 1]); path.lineTo(B0[a], B0[a + 1]);
        path.closePath();
      }
    }
    if (++inBatch >= BATCH) { paths.push(path); path = new Path2D(); inBatch = 0; }
    // building rooftops are in the sun (tree canopy is not punched out)
    if (B.minH === 0 && B.kind === 'building' && local) {
      roof.moveTo(B0[0], B0[1]);
      for (let k = 2; k < n * 2; k += 2) roof.lineTo(B0[k], B0[k + 1]);
      roof.closePath();
    }
  }
  if (inBatch) paths.push(path);
  return { paths, roof };
}

function drawList() {
  if (state.quality === 'simple') return state.nearDraw;
  const base = state.casters.filter((B) => !woodCovered(B));
  return state.layers.trees && Canopy.casters.length ? base.concat(Canopy.casters) : base;
}

function renderShadows() {
  if (!sctx) return;
  lastRender = performance.now();
  const q = Q();
  const wantDpr = state.playing || dragging ? q.dprMoving : q.dprRest;
  if (wantDpr !== shadowDpr || q.pad !== shadowPad) { shadowDpr = wantDpr; shadowPad = q.pad; resizeShadowCanvas(); }
  const ref = refPoint();
  const sun = Sun.position(timeMs(), ref.lat, ref.lng);
  const padX = Math.round(map.getCanvas().clientWidth * shadowPad), padY = Math.round(map.getCanvas().clientHeight * shadowPad);
  sctx.setTransform(1, 0, 0, 1, 0, 0);
  sctx.globalCompositeOperation = 'source-over';
  sctx.clearRect(0, 0, shadowCanvas.width, shadowCanvas.height);
  shadowCanvas.style.transform = '';
  shadowCanvas.style.visibility = '';
  RENDERED.valid = false;
  const list = drawList();
  if (sun.alt <= 0 || map.getZoom() < 13 || !list.length || (!state.layers.buildings && !state.layers.trees)) return;
  if (state.quality === 'simple' && !state.spot) return;
  sctx.fillStyle = COLORS.shadowFill;
  const D = shadowDpr;

  if (map.getPitch() >= 0.5) {
    // tilted 3D view (Advanced only): project every vertex, redrawn when the map stops
    sctx.setTransform(D, 0, 0, D, D * padX, D * padY);
    const P = (x, y, out, k) => { const p = map.project(unmerc(x, y)); out[k] = p.x; out[k + 1] = p.y; };
    for (const p of buildPaths(list, sun, ref.lat, viewMercBounds(), null, P, true).paths) sctx.fill(p);
    SH.key = '';
    return;
  }

  const v = viewMercBounds();
  const key = `${Math.round(timeMs() / 15000)}|${state.castersVersion}|${Canopy.version}|${state.quality}|${state.layers.buildings}${state.layers.trees}|${ref.lat.toFixed(5)}${ref.lng.toFixed(5)}`;
  const inside = SH.region && v[0] >= SH.region[0] && v[1] >= SH.region[1] && v[2] <= SH.region[2] && v[3] <= SH.region[3];
  const tooBig = SH.region && (SH.region[2] - SH.region[0]) > (v[2] - v[0]) * 5;
  if (key !== SH.key || !inside || tooBig) {
    const pad = state.playing || dragging ? shadowPad + 0.02 : shadowPad + 0.3;
    const w = v[2] - v[0], h = v[3] - v[1];
    const region = [v[0] - w * pad, v[1] - h * pad, v[2] + w * pad, v[3] + h * pad];
    const c = map.getCenter();
    const ox = mercX(c.lng), oy = mercY(c.lat), S = mPerUnit(c.lat);
    const { paths, roof } = buildPaths(list, sun, ref.lat, region, { ox, oy, S }, null, false);
    Object.assign(SH, { key, paths, roof, region, ox, oy, S });
  }
  const A = viewAffine(SH.ox, SH.oy), S = SH.S;
  let ring = null;
  if (state.quality === 'simple') {
    // Simple mode: clip the shadows to the circle around the spot (a clip is nearly free)
    const sp = map.project([state.spot.lng, state.spot.lat]);
    ring = { x: sp.x, y: sp.y, r: CFG.simpleRadius * Math.hypot(A.a, A.c) / S };
    sctx.save();
    sctx.setTransform(D, 0, 0, D, D * padX, D * padY);
    sctx.beginPath();
    sctx.arc(ring.x, ring.y, ring.r, 0, Math.PI * 2);
    sctx.clip();
  }
  sctx.setTransform(D * A.a / S, D * A.c / S, D * A.b / S, D * A.d / S, D * (A.tx + padX), D * (A.ty + padY));
  for (const p of SH.paths) sctx.fill(p);
  sctx.globalCompositeOperation = 'destination-out';
  sctx.fill(SH.roof);
  sctx.globalCompositeOperation = 'source-over';
  if (ring) {
    sctx.restore();
    // thin dashed ring marks the area being analysed
    sctx.setTransform(D, 0, 0, D, D * padX, D * padY);
    sctx.strokeStyle = COLORS.shadowFill;
    sctx.lineWidth = 1.5;
    sctx.setLineDash([6, 6]);
    sctx.beginPath();
    sctx.arc(ring.x, ring.y, ring.r, 0, Math.PI * 2);
    sctx.stroke();
    sctx.setLineDash([]);
  }
  Object.assign(RENDERED, { valid: true, ox: SH.ox, oy: SH.oy, A, padX, padY });
}

// While the map moves: slide/scale/rotate the existing bitmap instead of redrawing
function onMapMove() {
  if (!shadowCanvas) return;
  if (map.getPitch() >= 0.5) { shadowCanvas.style.visibility = 'hidden'; return; }
  if (!RENDERED.valid) return;
  const A = RENDERED.A, N = viewAffine(RENDERED.ox, RENDERED.oy);
  const det = A.a * A.d - A.b * A.c;
  const i0 = A.d / det, i1 = -A.b / det, i2 = -A.c / det, i3 = A.a / det;
  const k11 = N.a * i0 + N.b * i2, k12 = N.a * i1 + N.b * i3, k21 = N.c * i0 + N.d * i2, k22 = N.c * i1 + N.d * i3;
  const qx = RENDERED.padX + A.tx, qy = RENDERED.padY + A.ty;
  const e = N.tx + RENDERED.padX - (k11 * qx + k12 * qy), f = N.ty + RENDERED.padY - (k21 * qx + k22 * qy);
  shadowCanvas.style.transform = `matrix(${k11},${k21},${k12},${k22},${e},${f})`;
  // panned past the pre-rendered margin or zoomed a lot: refresh (throttled), Advanced only
  if (state.quality === 'advanced') {
    const scale = Math.hypot(k11, k21);
    if (Math.abs(e) > RENDERED.padX * 0.8 || Math.abs(f) > RENDERED.padY * 0.8 || scale > 1.8 || scale < 0.55) {
      if (!renderTimer && performance.now() - lastRender > 250) renderTimer = setTimeout(() => { renderTimer = null; renderShadows(); }, 0);
    }
  }
  if (map.isRotating()) updateCompass();
}

/* ======================================================================
 * Quality modes
 * ==================================================================== */
function setQuality(q) {
  if (q === state.quality) return;
  state.quality = q;
  store.save({ quality: q });
  applyQuality();
  toast(q === 'simple' ? 'Simple mode: shadows around your spot only. Fastest.' : 'Advanced mode: shadows across the whole map.');
}
function applyQuality() {
  const q = Q();
  document.body.classList.toggle('mode-simple', state.quality === 'simple');
  document.querySelectorAll('[data-q]').forEach((b) => b.classList.toggle('on', b.dataset.q === state.quality));
  try { map.setPixelRatio(q.mapRatio); } catch { /* older MapLibre */ }
  if (!q.allow3D && state.is3D) toggle3D();
  $('btn3d').hidden = !q.allow3D;
  lastSky = '';
  SH.key = '';
  updateNearDraw();
  if (state.quality === 'advanced') Canopy.ensureView();
  updateSky();
  scheduleRender();
}
// casters drawn in Simple mode: everything within the radius of the spot
function updateNearDraw() {
  if (!state.spot) { state.nearDraw = []; return; }
  const px = mercX(state.spot.lng), py = mercY(state.spot.lat), r = (CFG.simpleRadius + 20) / mPerUnit(state.spot.lat);
  const inR = (B) => B.bbox[2] > px - r && B.bbox[0] < px + r && B.bbox[3] > py - r && B.bbox[1] < py + r;
  state.nearDraw = state.casters.filter((B) => inR(B) && !woodCovered(B)).concat(Canopy.casters.filter(inR));
}

/* ======================================================================
 * Clouds (live, Open-Meteo): hourly cloud cover + sunshine duration
 * ==================================================================== */
const WX = { data: null, at: null, fetched: 0, loading: false, failed: false };
async function loadClouds(force = false) {
  const p = refPoint();
  if (!force && WX.at && haversine([p.lng, p.lat], WX.at) < 5000 && Date.now() - WX.fetched < 30 * 60000) return;
  if (WX.loading) return;
  WX.loading = true;
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${p.lat.toFixed(3)}&longitude=${p.lng.toFixed(3)}` +
    '&hourly=cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,sunshine_duration' +
    '&timeformat=unixtime&timezone=GMT&past_days=2&forecast_days=10';
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw new Error(res.status);
    const d = await res.json();
    WX.data = d.hourly;
    WX.at = [p.lng, p.lat];
    WX.failed = false;
  } catch {
    WX.failed = true;
  } finally {
    WX.loading = false;
    WX.fetched = Date.now();
  }
  computeProfile();
  renderSpotInfo();
  scoreNearby();
  updateTime();
}
// cloud info for the hour containing `ms`: { cover %, clear 0..1 }
function cloudAt(ms) {
  const h = WX.data;
  if (!h || !h.time.length) return null;
  const i = Math.floor((ms / 1000 - h.time[0]) / 3600);
  if (i < 0 || i >= h.time.length) return null;
  const cover = h.cloud_cover[i];
  if (cover == null) return null;
  // sunshine_duration is summed over the preceding hour → the next entry covers [i, i+1)
  const sun = h.sunshine_duration[i + 1];
  const ref = refPoint();
  const alt = Sun.position(h.time[i] * 1000 + 1800000, ref.lat, ref.lng).alt / DEG;
  let clear;
  if (sun != null && alt >= 12) clear = Math.min(1, sun / 3600);
  else clear = 1 - Math.min(100, (h.cloud_cover_low[i] || 0) + 0.6 * (h.cloud_cover_mid[i] || 0) + 0.15 * (h.cloud_cover_high[i] || 0)) / 100;
  return { cover: Math.round(cover), clear };
}
const skyLabel = (c) => (!c ? '–' : c.clear >= CFG.cloudPartly ? (c.cover < 25 ? 'Clear' : 'Mostly sunny') : c.clear >= CFG.cloudShade ? 'Partly sunny' : c.cover >= 90 ? 'Overcast' : 'Mostly cloudy');

/* ======================================================================
 * Point-in-shadow (exact ray test against caster prisms)
 * ==================================================================== */
function pointInRing(px, py, r, n) {
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = r[i * 2], yi = r[i * 2 + 1], xj = r[j * 2], yj = r[j * 2 + 1];
    if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Does the ray from P toward the sun pass through caster B between its base and top heights?
function rayBlocked(px, py, ux, uy, B, tLo, tHi) {
  const r = B.r, n = B.n, ts = [];
  for (let i = 0; i < n; i++) {
    const j = i + 1 === n ? 0 : i + 1;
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
  return state.casters.filter((B) => B.bbox[2] > px - rad && B.bbox[0] < px + rad && B.bbox[3] > py - rad && B.bbox[1] < py + rad && !woodCovered(B));
}

// returns what shades the point ({kind}) or null
function casterShading(lng, lat, sun, cands) {
  const px = mercX(lng), py = mercY(lat);
  const k = 1 / mPerUnit(lat), cot = 1 / Math.tan(Math.max(sun.alt, CFG.minAlt));
  const ux = Math.sin(sun.az), uy = -Math.cos(sun.az); // toward the sun (mercator y points south)
  for (const B of cands) {
    if (!state.layers[B.group]) continue;
    const tHi = Math.min(B.h * cot, CFG.maxShadow) * k;
    const dx = Math.max(B.bbox[0] - px, 0, px - B.bbox[2]), dy = Math.max(B.bbox[1] - py, 0, py - B.bbox[3]);
    if (dx * dx + dy * dy > tHi * tHi) continue;
    if (rayBlocked(px, py, ux, uy, B, B.minH * cot * k, tHi)) return B;
  }
  if (canopyBlocks(px, py, lat, sun)) return { kind: 'canopy' };
  return null;
}

// full classification of one moment at one point
function shadeState(lng, lat, ms, cands) {
  const sun = Sun.position(ms, lat, lng);
  if (sun.alt <= 0) return { v: NIGHT, sun };
  const by = casterShading(lng, lat, sun, cands);
  if (by) return { v: SHADE, by, sun };
  const c = state.layers.clouds ? cloudAt(ms) : null;
  if (c && c.clear < CFG.cloudShade) return { v: CLOUD, cloud: c, sun };
  if (c && c.clear < CFG.cloudPartly) return { v: PARTLY, cloud: c, sun };
  return { v: SUN, cloud: c, sun };
}

// A pin dropped on a building's footprint is indoors, not "shaded all day"
function isIndoor(lng, lat, cands) {
  const px = mercX(lng), py = mercY(lat);
  return cands.some((B) => B.kind === 'building' && B.minH === 0 && px >= B.bbox[0] && px <= B.bbox[2] && py >= B.bbox[1] && py <= B.bbox[3] && pointInRing(px, py, B.r, B.n));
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
  let any = false;
  const clear = new Float32Array(24).fill(-1), cover = new Float32Array(24).fill(-1);
  for (let hr = 0; hr < 24; hr++) {
    const c = cloudAt(t0 + hr * 3600000 + 1800000);
    if (c) { clear[hr] = c.clear; cover[hr] = c.cover; any = true; }
  }
  state.dayClear = any ? clear : null;
  state.dayCover = any ? cover : null;
  updateNearDraw();
  if (!state.spot) { state.profile = null; state.spotCands = []; drawProfile(); return; }
  state.spotCands = candidatesFor(state.spot.lng, state.spot.lat);
  const wasIndoor = state.indoor;
  state.indoor = isIndoor(state.spot.lng, state.spot.lat, state.spotCands);
  state.profile = profileFor(state.spot.lng, state.spot.lat, CFG.stepMin, state.spotCands);
  if (state.indoor && !wasIndoor && state.spot.name === 'Your location') toast("You're inside a building. Tap your yard, a court, or a patio to check its shade.");
  drawProfile();
}

function profileFor(lng, lat, stepMin, cands = candidatesFor(lng, lat)) {
  const steps = Math.round(1440 / stepMin), out = new Uint8Array(steps);
  const t0 = dayStartMs();
  for (let i = 0; i < steps; i++) out[i] = shadeState(lng, lat, t0 + (i + 0.5) * stepMin * 60000, cands).v;
  return out;
}

function profileStats(p, stepMin) {
  let shade = 0, sun = 0;
  for (const v of p) { if (isShadeV(v)) shade += stepMin; else if (v !== NIGHT) sun += stepMin; }
  const raw = [];
  let s = -1, cloudy = 0;
  for (let i = 0; i <= p.length; i++) {
    const v = i < p.length ? p[i] : NIGHT;
    if (isShadeV(v)) { if (s < 0) { s = i; cloudy = 0; } if (v === CLOUD) cloudy++; }
    else if (s >= 0) { raw.push({ from: s * stepMin, to: i * stepMin, cloudy }); s = -1; }
  }
  // merge windows split by brief (≤10 min) slivers of sun
  const windows = [];
  for (const w of raw) {
    const last = windows[windows.length - 1];
    if (last && w.from - last.to <= 10) { last.to = w.to; last.gaps = true; last.cloudy += w.cloudy; } else windows.push({ ...w });
  }
  for (const w of windows) w.byClouds = (w.cloudy * stepMin) / (w.to - w.from) > 0.5;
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
let scrubW = 0;

function sizeProfile() {
  const dpr = window.devicePixelRatio || 1, w = scrubber.clientWidth, h = scrubber.clientHeight;
  scrubW = w;
  profileCanvas.width = Math.round(w * dpr); profileCanvas.height = Math.round(h * dpr);
  pctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const ticks = $('ticks'); ticks.innerHTML = '';
  const every = w < 420 ? 6 : 3;
  for (let hr = 0; hr <= 24; hr += every) {
    const s = document.createElement('span');
    s.style.left = `${(hr / 24) * 100}%`;
    if (hr === 0) s.style.transform = 'none';
    if (hr === 24) s.style.transform = 'translateX(-100%)';
    s.textContent = hr === 24 ? (H12 ? '12a' : '24:00') : fmtTime(hr * 60, true);
    ticks.appendChild(s);
  }
  drawProfile();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

const PROFILE_COLOR = { [SUN]: COLORS.gold, [PARTLY]: COLORS.goldSoft, [SHADE]: COLORS.shade, [CLOUD]: COLORS.cloud };
function drawProfile() {
  const w = scrubW || scrubber.clientWidth, h = scrubber.clientHeight;
  if (!w) return;
  pctx.clearRect(0, 0, w, h);
  const a = state.dayAlt, steps = a ? a.length : 288, sw = w / steps;

  if (a) {
    for (let i = 0; i < steps; i++) {
      const alt = a[i] / DEG;
      let c;
      if (alt <= -6) c = '#0a1636';
      else if (alt <= 0) { const f = (alt + 6) / 6; c = `rgb(${Math.round(10 + f * 40)},${Math.round(22 + f * 30)},${Math.round(54 + f * 50)})`; }
      else { const f = Math.min(1, alt / 50); c = `rgb(${Math.round(70 + f * 30)},${Math.round(92 + f * 44)},${Math.round(146 + f * 44)})`; }
      pctx.fillStyle = c;
      pctx.fillRect(Math.floor(i * sw), 0, Math.ceil(sw) + 1, h);
    }
  }

  const cloudY = 3, cloudH = Math.round(h * 0.22);
  const stripY = cloudY + cloudH + 3, stripH = Math.round(h * 0.5);

  if (state.dayClear && state.layers.clouds) {
    const cw = w / 24;
    for (let hr = 0; hr < 24; hr++) {
      const cov = state.dayCover[hr];
      if (cov < 8) continue;
      pctx.fillStyle = `rgba(225,232,248,${(0.18 + 0.72 * cov / 100).toFixed(2)})`;
      roundRect(pctx, hr * cw + 1, cloudY, cw - 2, cloudH, 3); pctx.fill();
    }
  }

  const runs = (arr, stepW, colorOf) => {
    let s = 0;
    for (let i = 1; i <= arr.length; i++) {
      if (i < arr.length && colorOf(arr[i]) === colorOf(arr[s])) continue;
      const c = colorOf(arr[s]);
      if (c) { pctx.fillStyle = c; pctx.fillRect(s * stepW, stripY, (i - s) * stepW, stripH); }
      s = i;
    }
  };
  if (state.profile && state.indoor) runs(state.profile, w / state.profile.length, (v) => (v ? 'rgba(255,255,255,.22)' : null));
  else if (state.profile) runs(state.profile, w / state.profile.length, (v) => PROFILE_COLOR[v] || null);
  else if (a) runs(a, sw, (v) => (v > 0 ? 'rgba(244,167,48,.5)' : null));

  if (a) {
    pctx.fillStyle = 'rgba(255,255,255,.55)';
    for (let i = 0; i < steps; i += 6) {
      if (a[i] / DEG > -4) continue;
      const x = i * sw + ((i * 37) % 11), y = 3 + ((i * 53) % Math.max(1, stripY - 5));
      pctx.fillRect(x, y, 1.4, 1.4);
      const y2 = stripY + stripH + 2 + ((i * 29) % Math.max(1, h - stripY - stripH - 4));
      pctx.fillRect(x + 5, y2, 1.2, 1.2);
    }
  }

  pctx.font = '700 9px Inter, system-ui, sans-serif';
  pctx.textBaseline = 'middle';
  const tag = (txt, y, hh) => {
    const tw = pctx.measureText(txt).width + 8;
    pctx.fillStyle = 'rgba(11,26,61,.75)';
    roundRect(pctx, 4, y + hh / 2 - 6.5, tw, 13, 4); pctx.fill();
    pctx.fillStyle = '#fff';
    pctx.fillText(txt, 8, y + hh / 2 + 0.5);
  };
  tag(state.indoor ? 'INDOORS' : state.profile ? 'SPOT' : 'DAYLIGHT', stripY, stripH);
  if (state.dayClear && state.layers.clouds) tag('CLOUDS', cloudY, cloudH);

  const st = sunTimes();
  pctx.strokeStyle = 'rgba(255,255,255,.4)';
  pctx.setLineDash([2, 3]);
  for (const m of [st.rise, st.set]) {
    if (m == null || m <= 0 || m >= 1440) continue;
    const x = (m / 1440) * w;
    pctx.beginPath(); pctx.moveTo(x, 0); pctx.lineTo(x, h); pctx.stroke();
  }
  pctx.setLineDash([]);
  updateThumb();
}

function updateThumb() {
  const w = scrubW || scrubber.clientWidth;
  $('thumb').style.transform = `translateX(${(state.minutes / 1440) * w}px)`;
  scrubber.setAttribute('aria-valuenow', Math.floor(state.minutes));
  scrubber.setAttribute('aria-valuetext', fmtTime(state.minutes));
  const nm = nowLocalMinutes();
  $('nowMark').hidden = nm == null;
  if (nm != null) $('nowMark').style.transform = `translateX(${(nm / 1440) * w - 5}px)`;
}

let dragging = false;
function scrubTo(clientX) {
  const r = scrubber.getBoundingClientRect();
  const f = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  state.minutes = Math.min(1439, f * 1440);
  state.live = false;
  updateTime();
}
scrubber.addEventListener('pointerdown', (e) => { dragging = true; scrubber.setPointerCapture(e.pointerId); setPlaying(false); scrubTo(e.clientX); });
scrubber.addEventListener('pointermove', (e) => { if (dragging) scrubTo(e.clientX); });
scrubber.addEventListener('pointerup', () => { dragging = false; scheduleRender(); });
scrubber.addEventListener('pointercancel', () => { dragging = false; });
scrubber.addEventListener('keydown', (e) => {
  const step = e.shiftKey ? 60 : 5;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') state.minutes = Math.max(0, state.minutes - step);
  else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') state.minutes = Math.min(1439, state.minutes + step);
  else if (e.key === 'Home') state.minutes = 0;
  else if (e.key === 'End') state.minutes = 1439;
  else return;
  e.preventDefault(); state.live = false; updateTime();
});

/* ======================================================================
 * Time updates
 * ==================================================================== */
function updateTime() {
  $('clockTime').textContent = fmtTime(state.minutes);
  $('clockDate').textContent = fmtDate();
  $('dateInput').value = isoDate();
  $('dock').classList.toggle('is-live', state.live);
  $('liveChip').lastChild.textContent = state.live ? 'LIVE' : 'PREVIEW';
  $('clockLabel').textContent = state.live ? 'Right now' : 'Previewing';
  $('nowBtn').textContent = state.live ? 'Live' : 'Back to live';
  updateThumb();
  updateCompass();
  renderStatus();
  renderSunInfo();
  updateSky();
  scheduleRender();
}

function onDayChanged() {
  computeProfile();
  renderSpotInfo();
  scoreNearby();
  updateTime();
}

function updateCompass() {
  const sun = sunNow();
  $('compassRot').setAttribute('transform', `rotate(${-map.getBearing()})`);
  const up = sun.alt > 0, rr = 20;
  const cs = $('cSun');
  cs.setAttribute('cx', (Math.sin(sun.az) * rr).toFixed(2)); cs.setAttribute('cy', (-Math.cos(sun.az) * rr).toFixed(2));
  cs.style.opacity = up ? 1 : 0.25;
  const len = up ? Math.min(22, 5 + 4 / Math.tan(Math.max(sun.alt, 0.05))) : 0;
  const ln = $('cShadow');
  ln.setAttribute('x2', (-Math.sin(sun.az) * len).toFixed(2));
  ln.setAttribute('y2', (Math.cos(sun.az) * len).toFixed(2));
  $('compassTxt').textContent = up ? `${Math.round(sun.alt / DEG)}° · ${compassDir(sun.az)}` : 'Sun down';
}

/* ======================================================================
 * Sky overlays: night + clouds (updated with the clock, never per frame)
 * ==================================================================== */
let lastNight = null, lastSky = '';
function updateSky() {
  const sun = sunNow();
  const night = sun.alt <= 0;
  const nightF = night ? Math.min(1, 0.45 + (-sun.alt / (6 * DEG)) * 0.55) : 0;
  const c = state.layers.clouds && !night ? cloudAt(timeMs()) : null;
  const cloudF = c && Q().overlays ? Math.max(0, Math.min(1, (1 - c.clear) * 0.9 + (c.cover / 100) * 0.1)) : 0;
  const shadowOp = state.shadowOpacity * (c ? 0.3 + 0.7 * c.clear : 1);
  const sky = `${nightF.toFixed(2)}|${cloudF.toFixed(2)}|${shadowOp.toFixed(2)}`;
  if (sky !== lastSky && nightSky) {
    lastSky = sky;
    nightSky.style.opacity = nightF.toFixed(2);
    nightSky.style.display = nightF > 0 ? '' : 'none';
    cloudSky.style.opacity = (cloudF * 0.75).toFixed(2);
    cloudSky.style.display = cloudF > 0.05 ? '' : 'none';
    shadowCanvas.style.opacity = shadowOp.toFixed(2);
  }
  if (night) {
    const st = sunTimes();
    const beforeRise = st.rise != null && state.minutes < st.rise;
    const when = state.live ? "It's nighttime" : `Night at ${fmtTime(state.minutes)}`;
    $('nightTxt').textContent = beforeRise ? `${when} · sunrise ${fmtTime(st.rise)}` : `${when} · the sun set at ${st.set != null && st.set < 1440 ? fmtTime(st.set) : '—'}`;
    $('toSunrise').textContent = beforeRise ? 'Jump to sunrise' : "See tomorrow's shade";
    $('toSunrise').dataset.next = beforeRise ? '0' : '1';
  }
  if (night !== lastNight) {
    document.body.classList.toggle('is-night', night);
    lastNight = night;
  }
  $('nightPill').hidden = !night;
}
$('toSunrise').addEventListener('click', () => {
  setPlaying(false);
  if ($('toSunrise').dataset.next === '1') {
    const t = new Date(state.date.y, state.date.m, state.date.d + 1);
    state.date = { y: t.getFullYear(), m: t.getMonth(), d: t.getDate() };
    computeProfile(); renderSpotInfo(); scoreNearby();
  }
  const st = sunTimes();
  state.live = false;
  state.minutes = st.rise != null ? Math.min(1439, st.rise + 45) : 600;
  updateTime();
});

// Playback
let lastFrame = 0;
function setPlaying(on) {
  state.playing = on;
  $('playBtn').innerHTML = `<svg><use href="#i-${on ? 'pause' : 'play'}"/></svg>`;
  $('playBtn').setAttribute('aria-label', on ? 'Pause' : 'Play shadow animation');
  if (on) {
    state.live = false;
    const st = sunTimes();
    if (st.rise != null && (state.minutes < st.rise - 30 || state.minutes > st.set)) state.minutes = Math.max(0, st.rise - 20);
    lastFrame = performance.now();
    requestAnimationFrame(tick);
  } else scheduleRender();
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

function setSpot(spot, { fly = true, jump = false, geocode } = {}) {
  const seq = ++spotSeq;
  state.spot = { lng: spot.lng, lat: spot.lat, name: spot.name || 'Dropped pin', sub: spot.sub || '' };
  if (!spotMarker) {
    spotMarker = new maplibregl.Marker({ element: spotMarkerEl(), anchor: 'bottom', draggable: true })
      .setLngLat([spot.lng, spot.lat]).addTo(map);
    spotMarker.on('dragend', () => {
      const ll = spotMarker.getLngLat();
      setSpot({ lng: ll.lng, lat: ll.lat }, { fly: false });
    });
  } else spotMarker.setLngLat([spot.lng, spot.lat]);
  if (jump) map.jumpTo({ center: [spot.lng, spot.lat], zoom: Math.max(map.getZoom(), 16.5) });
  else if (fly) map.easeTo({ center: [spot.lng, spot.lat], zoom: Math.max(map.getZoom(), 16.5), duration: 700 });

  writeHash();
  store.save({ last: { lng: spot.lng, lat: spot.lat, name: state.spot.name, sub: state.spot.sub } });
  computeProfile();
  renderSpotInfo();
  updateTime();
  loadClouds();
  Canopy.ensureSpot();
  const doGeo = geocode ?? !spot.name;
  if (doGeo) reverseGeocode(spot.lng, spot.lat, seq, !!spot.name);
  if (window.innerWidth <= 820) $('panel').classList.remove('open');
}

function renderSpotInfo() {
  const s = state.spot;
  $('spotName').textContent = s ? s.name : 'Pick a spot on the map';
  $('spotSub').textContent = s ? (s.sub || `${s.lat.toFixed(5)}, ${s.lng.toFixed(5)}`) : 'Tap any court, playground or patio';
  const ul = $('windows');
  const blank = () => ['statShade', 'statSun', 'statPct'].forEach((id) => { $(id).textContent = '—'; });
  if (!state.profile) {
    blank();
    ul.innerHTML = '<li class="empty">Pick a spot to see when it\'s shaded.</li>';
    renderStatus();
    return;
  }
  if (state.indoor) {
    blank();
    ul.innerHTML = '<li class="empty">This pin is inside a building. Drag it outdoors, onto a yard, court, or patio, to see its shade.</li>';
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
    const longest = wins.reduce((x, y) => (y.to - y.from > x.to - x.from ? y : x));
    ul.innerHTML = '';
    for (const w of wins.slice(0, 6)) {
      const li = document.createElement('li');
      if (w === longest && wins.length > 1) li.className = 'best';
      if (w.byClouds) li.classList.add('cloudy');
      li.innerHTML = `<span class="w-bar"></span><span class="w-time">${fmtTime(w.from)} – ${fmtTime(w.to)}</span>${w.byClouds ? '<span class="w-tag">clouds</span>' : ''}<span class="w-len">${fmtDur(w.to - w.from)}</span>`;
      if (w.gaps) li.title = 'Includes a few minutes of sun peeking through';
      li.addEventListener('click', () => { setPlaying(false); state.live = false; state.minutes = Math.min(1439, w.from + 5); updateTime(); });
      ul.appendChild(li);
    }
  }
  renderStatus();
}

const CASTER_LABEL = { building: 'from a building', wood: 'under tree cover', canopy: 'under the trees' };
function renderStatus() {
  const el = $('status');
  const s = state.spot;
  const use = el.querySelector('use');
  if (!s) {
    el.dataset.state = 'none';
    use.setAttribute('href', '#i-pin');
    $('statusTitle').textContent = 'No spot selected';
    $('statusDetail').textContent = 'Tap the map to drop a pin';
    return;
  }
  const at = state.live ? `Right now · ${fmtTime(state.minutes)}` : `At ${fmtTime(state.minutes)}`;
  const r = shadeState(s.lng, s.lat, timeMs(), state.spotCands);
  if (r.v === NIGHT) {
    el.dataset.state = 'night';
    use.setAttribute('href', '#i-moon');
    $('statusTitle').textContent = "It's nighttime";
    const st = sunTimes();
    $('statusDetail').textContent = st.rise != null && state.minutes < st.rise ? `${at} · sunrise ${fmtTime(st.rise)}` : `${at} · no direct sun until morning`;
    return;
  }
  if (state.indoor) {
    el.dataset.state = 'indoor';
    use.setAttribute('href', '#i-building');
    $('statusTitle').textContent = 'Inside a building';
    $('statusDetail').textContent = 'Drag the pin outside to check the shade';
    return;
  }
  let title, why = '', icon, cls;
  if (r.v === SHADE) { cls = 'shade'; icon = r.by.kind === 'building' ? '#i-umbrella' : '#i-tree'; title = 'In the shade'; why = CASTER_LABEL[r.by.kind]; }
  else if (r.v === CLOUD) { cls = 'cloud'; icon = '#i-cloud'; title = 'Shaded by clouds'; why = `${r.cloud.cover}% cloud cover`; }
  else if (r.v === PARTLY) { cls = 'partly'; icon = '#i-cloud-sun'; title = 'Sun through clouds'; why = `${r.cloud.cover}% clouds`; }
  else { cls = 'sun'; icon = '#i-sun'; title = 'In direct sun'; }
  el.dataset.state = cls;
  use.setAttribute('href', icon);
  $('statusTitle').textContent = title;
  let detail = why ? `${at} · ${why}` : at;
  const p = state.profile;
  if (p) {
    const shadeNow = isShadeV(r.v);
    let j = Math.floor(state.minutes / CFG.stepMin) + 1;
    while (j < p.length && p[j] !== NIGHT && isShadeV(p[j]) === shadeNow) j++;
    if (j < p.length) {
      const m = j * CFG.stepMin;
      detail += p[j] === NIGHT ? ` · until sunset ${fmtTime(m)}` : shadeNow ? ` · sun at ${fmtTime(m)}` : ` · shade at ${fmtTime(m)}`;
    }
  }
  $('statusDetail').textContent = detail;
}

function renderSunInfo() {
  const st = sunTimes();
  $('sunRise').textContent = st.rise != null && st.rise > 0 ? fmtTime(st.rise) : '–';
  $('sunSet').textContent = st.set != null && st.set < 1440 ? fmtTime(st.set) : '–';
  $('sunLen').textContent = st.rise != null && st.set != null ? fmtDur(st.set - st.rise) : '–';
  const sun = sunNow();
  $('sunPos').textContent = sun.alt > 0 ? `${Math.round(sun.alt / DEG)}° · ${compassDir(sun.az)}` : 'Below horizon';
  const c = cloudAt(timeMs());
  $('sunCloud').textContent = c ? `${c.cover}%` : WX.failed ? 'Unavailable' : WX.loading ? 'Loading…' : 'No forecast';
  $('sunSky').textContent = c ? (sun.alt > 0 ? skyLabel(c) : c.cover < 25 ? 'Clear night' : 'Cloudy night') : '–';
}

/* ======================================================================
 * Location (asks the browser, centers the map on the viewer)
 * ==================================================================== */
function locate({ quiet = false } = {}) {
  if (!navigator.geolocation) { if (!quiet) toast('Location is not available in this browser'); fallbackSpot(); return; }
  toast('Finding your location…');
  navigator.geolocation.getCurrentPosition(
    (p) => {
      setSpot({ lng: p.coords.longitude, lat: p.coords.latitude, name: 'Your location' }, { fly: false, jump: true, geocode: true });
      map.jumpTo({ center: [p.coords.longitude, p.coords.latitude], zoom: 16.5 });
      toast('Centered on your location. Tap any court or playground nearby.');
    },
    () => {
      toast(state.spot ? 'Location is off. Search your city or tap the map.' : 'Location is off. Showing Frisco, TX.');
      fallbackSpot();
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
  );
}
function fallbackSpot() {
  if (state.spot) return;
  setSpot(saved.last || CFG.fallback, { fly: false, jump: true, geocode: false });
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
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=7&q=${encodeURIComponent(q)}` +
    `&viewbox=${c.lng - 0.5},${c.lat + 0.5},${c.lng + 0.5},${c.lat - 0.5}`;
  try {
    const res = await fetch(url, { signal: searchAbort.signal, headers: { 'Accept-Language': navigator.language || 'en' } });
    const data = await res.json();
    searchItems = data.map((d) => {
      const parts = d.display_name.split(', ');
      return { lng: +d.lon, lat: +d.lat, name: d.name || parts[0], sub: parts.slice(1, 4).join(', '), bbox: d.boundingbox };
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
    li.innerHTML = '<b></b><span></span>';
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
  const big = it.bbox && Math.abs(it.bbox[1] - it.bbox[0]) > 0.02;
  if (big) {
    map.fitBounds([[+it.bbox[2], +it.bbox[0]], [+it.bbox[3], +it.bbox[1]]], { padding: 60, maxZoom: 15.5 });
    toast('Zoom in and tap a spot to see its shade');
  } else {
    setSpot({ lng: it.lng, lat: it.lat, name: it.name, sub: it.sub }, { geocode: false });
  }
}

async function reverseGeocode(lng, lat, seq, subOnly) {
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${lat}&lon=${lng}`, { headers: { 'Accept-Language': navigator.language || 'en' } });
    const d = await res.json();
    if (seq !== spotSeq || !state.spot) return;
    const a = d.address || {};
    const sub = [a.neighbourhood || a.suburb, a.city || a.town || a.village, a.state].filter(Boolean).slice(0, 2).join(', ');
    if (!subOnly) state.spot.name = d.name || a.leisure || a.park || a.amenity || [a.house_number, a.road].filter(Boolean).join(' ') || 'Dropped pin';
    state.spot.sub = sub;
    store.save({ last: { lng, lat, name: state.spot.name, sub } });
    renderSpotInfo();
  } catch { /* keep current name */ }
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

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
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

async function loadNearby() {
  const btn = $('nearbyBtn');
  const c = map.getCenter();
  const r = Math.round(Math.min(1500, Math.max(400, haversine([c.lng, c.lat], [map.getBounds().getEast(), c.lat]))));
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
      const near = items.find((o) => o.type === type && o.label === label && !t.name && haversine([o.lng, o.lat], [lng, lat]) < 60);
      if (near) { near.count++; continue; }
      items.push({ lng, lat, type, label, name: t.name || '', count: 1, dist: haversine([c.lng, c.lat], [lng, lat]) });
    }
    items.sort((x, y) => x.dist - y.dist);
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

function scoreNearby() {
  if (!state.nearby.length) return;
  for (const o of state.nearby) {
    const cands = candidatesFor(o.lng, o.lat, 600);
    o.pct = profileStats(profileFor(o.lng, o.lat, 15, cands), 15).pct;
    const v = shadeState(o.lng, o.lat, timeMs(), cands).v;
    o.now = v === NIGHT ? 'night' : isShadeV(v) ? 'shade' : 'sun';
  }
  renderNearby();
}

function renderNearby() {
  const ul = $('nearbyList');
  if (!state.nearby.length) return;
  const list = state.nearby.filter((o) => state.nearbyFilter === 'all' || o.type === state.nearbyFilter);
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
    li.addEventListener('click', () => setSpot({ lng: o.lng, lat: o.lat, name: o.name || o.label + (o.count > 1 ? 's' : ''), sub: o.name ? o.label : '' }, { geocode: false }));
    ul.appendChild(li);
  }
}

function onMapClick(e) {
  const nb = map.queryRenderedFeatures(e.point, { layers: ['sc-nearby'] })[0];
  if (nb) {
    const o = state.nearby[nb.properties.i];
    if (o) { setSpot({ lng: o.lng, lat: o.lat, name: o.name || o.label, sub: o.name ? o.label : '' }, { geocode: false }); return; }
  }
  setSpot({ lng: e.lngLat.lng, lat: e.lngLat.lat }, { fly: false });
}

/* ======================================================================
 * Controls
 * ==================================================================== */
$('playBtn').addEventListener('click', () => setPlaying(!state.playing));
$('nowBtn').addEventListener('click', goLive);
$('speedBtn').addEventListener('click', () => { state.speedIdx = (state.speedIdx + 1) % SPEEDS.length; $('speedBtn').textContent = SPEEDS[state.speedIdx].label; });
$('prevDay').addEventListener('click', () => shiftDay(-1));
$('nextDay').addEventListener('click', () => shiftDay(1));
$('dateInput').addEventListener('change', (e) => {
  const [y, m, d] = (e.target.value || '').split('-').map(Number);
  if (!y) return;
  state.date = { y, m: m - 1, d }; state.live = false; onDayChanged();
});
document.querySelector('.date-lbl').addEventListener('click', (e) => { try { e.currentTarget.querySelector('input').showPicker(); } catch { /* not supported */ } });

document.querySelectorAll('[data-q]').forEach((b) => b.addEventListener('click', () => setQuality(b.dataset.q)));
$('layersBtn').addEventListener('click', (e) => { e.stopPropagation(); $('layersPop').hidden = !$('layersPop').hidden; });
document.addEventListener('click', (e) => { if (!$('layersPop').hidden && !e.target.closest('.rail')) $('layersPop').hidden = true; });
$('basemapSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setBasemap(b.dataset.b); });
function setBasemap(kind) {
  state.basemap = kind;
  document.querySelectorAll('#basemapSeg button').forEach((x) => x.classList.toggle('on', x.dataset.b === kind));
  if (!map.getLayer('sc-sat')) return;
  map.setLayoutProperty('sc-sat', 'visibility', kind === 'satellite' ? 'visible' : 'none');
  if (buildingLayerId && map.getLayer(buildingLayerId)) map.setLayoutProperty(buildingLayerId, 'visibility', kind === 'satellite' ? 'none' : 'visible');
  store.save({ basemap: kind });
}
document.querySelectorAll('[data-layer]').forEach((cb) => {
  cb.checked = state.layers[cb.dataset.layer];
  cb.addEventListener('change', () => {
    state.layers[cb.dataset.layer] = cb.checked;
    store.save({ layers: state.layers });
    if (cb.dataset.layer === 'trees' && map.getLayer('sc-canopy')) map.setLayoutProperty('sc-canopy', 'visibility', cb.checked ? 'visible' : 'none');
    SH.key = ''; lastSky = '';
    computeProfile(); renderSpotInfo(); scoreNearby(); updateTime();
  });
});
$('opacityRange').addEventListener('input', (e) => { state.shadowOpacity = e.target.value / 100; lastSky = ''; updateSky(); store.save({ opacity: state.shadowOpacity }); });
function toggle3D() {
  state.is3D = !state.is3D;
  $('btn3d').classList.toggle('on', state.is3D);
  map.setLayoutProperty('sc-3d', 'visibility', state.is3D ? 'visible' : 'none');
  map.easeTo({ pitch: state.is3D ? 55 : 0, duration: 800 });
}
$('btn3d').addEventListener('click', toggle3D);
$('locateBtn').addEventListener('click', () => locate());
$('helpBtn').addEventListener('click', () => { $('helpModal').hidden = false; });
$('helpClose').addEventListener('click', closeHelp);
$('helpGo').addEventListener('click', closeHelp);
$('helpModal').addEventListener('click', (e) => { if (e.target === $('helpModal')) closeHelp(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('helpModal').hidden) closeHelp();
  if (e.key === ' ' && document.activeElement === document.body) { e.preventDefault(); setPlaying(!state.playing); }
});
let firstVisitLocate = false;
function closeHelp() {
  $('helpModal').hidden = true;
  store.save({ seenHelp: true });
  if (firstVisitLocate) { firstVisitLocate = false; locate(); }
}
$('panelGrip').addEventListener('click', () => $('panel').classList.toggle('open'));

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
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3400);
}
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/* ======================================================================
 * Boot
 * ==================================================================== */
(async function boot() {
  if (saved.opacity) { state.shadowOpacity = saved.opacity; $('opacityRange').value = Math.round(saved.opacity * 100); }
  document.body.classList.toggle('mode-simple', state.quality === 'simple');
  document.querySelectorAll('[data-q]').forEach((b) => b.classList.toggle('on', b.dataset.q === state.quality));
  setNow();
  sizeProfile();
  computeProfile();
  updateTime();
  new ResizeObserver(() => sizeProfile()).observe(scrubber);
  const canopyReady = Canopy.init();

  const skipHelp = saved.seenHelp || /[?&]nohelp/.test(location.search);
  if (hashSpot) {
    setSpot(hashSpot, { fly: false, geocode: false });          // shared link: show that spot
  } else if (!skipHelp) {
    $('helpModal').hidden = false;                               // first visit: ask after the intro
    firstVisitLocate = true;
    fallbackSpot();
  } else {
    if (saved.last) setSpot(saved.last, { fly: false, geocode: false });
    locate({ quiet: true });                                     // returning: center on the viewer
  }

  await canopyReady;
  Canopy.addMapLayer();   // no-op until the map is ready; the map's load handler adds it otherwise
  Canopy.ensureSpot();

  // Live clock: check every second, update the UI only when the minute rolls over
  let lastMinute = -1;
  setInterval(() => {
    if (state.live && !state.playing) {
      const before = isoDate();
      setNow();
      const minute = Math.floor(state.minutes);
      if (isoDate() !== before) onDayChanged();
      else if (minute !== lastMinute) updateTime();
      lastMinute = minute;
    }
    if (Date.now() - WX.fetched > 30 * 60000 && !WX.loading && state.spot) loadClouds(true);
  }, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && state.live) goLive(); });
})();

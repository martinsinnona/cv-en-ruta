/* CV en Ruta — navegación a pie y en Ecobici para entregar CV. Sin servidor propio ni claves. */
'use strict';

const VALHALLA = 'https://valhalla1.openstreetmap.de/route';
const OSRM = { walk: 'https://routing.openstreetmap.de/routed-foot/route/v1/foot/', bike: 'https://routing.openstreetmap.de/routed-bike/route/v1/bike/' };
const GBFS = 'https://buenosaires.publicbikesystem.net/customer/gbfs/v2/es/';
const KEY = 'cvenruta.v1';
const OFF_ROUTE_M = 40, REROUTE_MIN_MS = 20000, ARRIVE_M = 35;

/* ---------- estado guardado en el dispositivo ---------- */
const state = load();
function load() {
  const base = { v: 2, stage: 0, bike: {}, status: {}, contact: {}, note: {}, minutes: 5, full: false, alt: {}, gpsRoute: true };
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { }
  if (saved.stage !== undefined && !saved.v) { // versión con una sola Ecobici: reubicar la etapa
    saved.stage = [0, 1, 2, 4, 5, 6, 7][saved.stage] ?? 0;
    saved.bike = saved.bikeStep ? { 5: saved.bikeStep } : {};
    saved.alt = {}; delete saved.bikeStep; saved.v = 2;
  }
  return Object.assign(base, saved);
}
function save() { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* modo privado: sigue sin guardar */ } }

const STAGES = DATA.stages;
const ALL_COMPANIES = STAGES.flatMap(s => s.stops.flatMap(st => st.companies.map(c => ({ name: c, stop: st }))));
const STATUS = { entregado: 'CV entregado', cerrado: 'Oficina cerrada', no_recibe: 'No reciben CV presencial', saltado: 'Saltada' };

/* ---------- utilidades ---------- */
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ll = p => [p.lat, p.lon];
function dist(a, b) {
  const R = 6371000, r = Math.PI / 180, dLa = (b[0] - a[0]) * r, dLo = (b[1] - a[1]) * r;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const fmtDist = m => m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`;
const fmtMin = s => { const m = Math.max(1, Math.round(s / 60)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const ago = t => { const s = Math.round(Date.now() / 1000 - t); return s < 90 ? 'hace instantes' : `hace ${Math.round(s / 60)} min`; };
const stopDone = st => st.companies.every(c => state.status[c]);

/* ---------- mapa ---------- */
const map = L.map('map', { zoomControl: false, attributionControl: true }).setView(ll(DATA.start), 15);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19, className: 'tiles',
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · Rutas: Valhalla/FOSSGIS · Ecobici: GBFS',
}).addTo(map);
const layers = { route: L.layerGroup().addTo(map), stage: L.layerGroup().addTo(map), pins: L.layerGroup().addTo(map), eco: L.layerGroup().addTo(map), full: L.layerGroup().addTo(map) };
const pin = (html, cls) => L.divIcon({ className: '', html: `<div class="pin ${cls || ''}">${html}</div>`, iconSize: [28, 28], iconAnchor: [14, 14] });

/* ---------- ruteo real (Valhalla, con OSRM como respaldo) ---------- */
const routeCache = new Map();
function decode6(str) {
  let i = 0, lat = 0, lon = 0; const out = [];
  while (i < str.length) {
    for (const k of [0, 1]) {
      let b, shift = 0, res = 0;
      do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = res & 1 ? ~(res >> 1) : res >> 1;
      if (k === 0) lat += d; else lon += d;
    }
    out.push([lat / 1e6, lon / 1e6]);
  }
  return out;
}
async function fetchJSON(url, opts, ms = 15000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}
async function valhalla(points, mode) {
  const body = {
    locations: points.map(p => ({ lat: p[0], lon: p[1] })),
    costing: mode === 'bike' ? 'bicycle' : 'pedestrian',
    costing_options: mode === 'bike' ? { bicycle: { bicycle_type: 'City', use_roads: 0.2 } } : { pedestrian: { walking_speed: 4.8 } },
    units: 'kilometers', language: 'es-ES', directions_type: 'none',
  };
  const j = await fetchJSON(VALHALLA, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const coords = j.trip.legs.flatMap(l => decode6(l.shape));
  return { coords, m: j.trip.summary.length * 1000, s: j.trip.summary.time, src: 'Valhalla' };
}
async function osrm(points, mode) {
  const path = points.map(p => `${p[1]},${p[0]}`).join(';');
  const j = await fetchJSON(`${OSRM[mode]}${path}?overview=full&geometries=geojson`);
  const r = j.routes[0];
  return { coords: r.geometry.coordinates.map(c => [c[1], c[0]]), m: r.distance, s: r.duration, src: 'OSRM' };
}
async function route(points, mode) {
  const key = mode + points.map(p => p.map(x => x.toFixed(5)).join(',')).join(';');
  if (routeCache.has(key)) return routeCache.get(key);
  let r, err;
  for (const f of [valhalla, osrm]) {
    try { r = await f(points, mode); break; } catch (e) { err = e; }
  }
  if (!r) throw err || new Error('sin ruta');
  if (routeCache.size > 60) routeCache.clear();
  routeCache.set(key, r);
  return r;
}

/* ---------- etapas y destino actual ---------- */
function stageStart(i) { // punto desde el que empieza la etapa i (si no hay GPS)
  for (let k = i - 1; k >= 0; k--) {
    const s = STAGES[k];
    if (s.mode === 'bike') return bikeStation('dropoff', k);
    if (s.stops.length) return s.stops[s.stops.length - 1];
  }
  return DATA.start;
}
function bikeStation(kind, i = state.stage) { // estación elegida (la planificada o una alternativa que eligió el usuario)
  return state.alt[`${i}:${kind}`] || STAGES[i].bike[kind];
}
function target() {
  const s = STAGES[state.stage];
  if (s.mode === 'bike') {
    const step = state.bike[state.stage] || 0;
    if (step === 0) return { kind: 'pickup', mode: 'walk', p: bikeStation('pickup') };
    if (step === 1) return { kind: 'dropoff', mode: 'bike', p: bikeStation('dropoff') };
    return { kind: 'stageDone' };
  }
  if (!s.stops.length) return { kind: 'end', mode: 'walk', p: DATA.end };
  const idx = s.stops.findIndex(st => !stopDone(st));
  if (idx < 0) return { kind: 'stageDone' };
  return { kind: 'stop', mode: 'walk', p: s.stops[idx], idx };
}
function previousPoint(t) {
  const s = STAGES[state.stage];
  if (t.kind === 'dropoff') return bikeStation('pickup');
  if (t.kind === 'stop' && t.idx > 0) {
    for (let k = t.idx - 1; k >= 0; k--) if (stopDone(s.stops[k])) return s.stops[k];
    return s.stops[t.idx - 1];
  }
  return stageStart(state.stage);
}

/* ---------- GPS ---------- */
const gps = { pos: null, acc: null, watch: null, error: null, centerOnce: false, marker: null, circle: null };
function startGPS(fromUser) {
  if (!('geolocation' in navigator)) { gps.error = 'Este navegador no tiene geolocalización. Podés usar la app manualmente.'; render(); return; }
  if (!window.isSecureContext) { gps.error = 'El GPS necesita HTTPS. Abrí la app desde su dirección https://'; render(); return; }
  if (gps.watch !== null) { if (fromUser && gps.pos) map.setView(gps.pos, Math.max(map.getZoom(), 17)); return; }
  gps.error = null;
  gps.watch = navigator.geolocation.watchPosition(onPos, onPosErr, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
  render();
}
function onPos(p) {
  const first = !gps.pos;
  gps.pos = [p.coords.latitude, p.coords.longitude]; gps.acc = p.coords.accuracy; gps.error = null; gps.t = p.timestamp;
  try { localStorage.setItem('cvenruta.gps', '1'); } catch { }
  if (!gps.marker) {
    gps.circle = L.circle(gps.pos, { radius: gps.acc, color: '#1a73e8', weight: 1, fillOpacity: .12, interactive: false }).addTo(map);
    gps.marker = L.marker(gps.pos, { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }), zIndexOffset: 1000, interactive: false }).addTo(map);
  } else { gps.marker.setLatLng(gps.pos); gps.circle.setLatLng(gps.pos).setRadius(gps.acc); }
  // El mapa no sigue al GPS: solo se centra una vez cuando tocás el botón de ubicación.
  if (gps.centerOnce) { gps.centerOnce = false; map.setView(gps.pos, Math.max(map.getZoom(), 17)); }
  nav.onPosition(first);
  $('locBtn').className = 'fab on';
}
function onPosErr(e) {
  const msg = {
    1: 'Permiso de ubicación denegado. Seguís en modo manual; para usar el GPS habilitá la ubicación para este sitio en el navegador.',
    2: 'Sin señal de GPS por ahora. La app sigue funcionando en modo manual.',
    3: 'El GPS tarda en responder. Seguimos intentando…',
  }[e.code] || 'Error de ubicación.';
  gps.error = msg;
  if (e.code === 1) { navigator.geolocation.clearWatch(gps.watch); gps.watch = null; try { localStorage.removeItem('cvenruta.gps'); } catch { } }
  $('locBtn').className = 'fab err';
  render();
}

/* ---------- navegación: ruta activa, distancia restante, recálculo ---------- */
const nav = {
  r: null, line: null, err: null, loading: false, lastRoute: 0, reqId: 0, from: null,
  async build(force) {
    const t = target();
    layers.route.clearLayers(); this.r = null; this.err = null;
    if (!t.p) { render(); return; }
    const useGps = state.gpsRoute && gps.pos && dist(gps.pos, ll(t.p)) < 15000;
    const from = useGps ? gps.pos : ll(previousPoint(t));
    this.from = useGps ? 'gps' : 'manual';
    const pp = useGps ? null : previousPoint(t);
    this.fromName = pp ? (pp.addr || pp.name || '').replace(/ \(línea B\)/, '') : '';
    if (dist(from, ll(t.p)) < 15) { this.r = { coords: [ll(t.p)], m: 0, s: 0, cum: [0] }; render(); return; }
    const id = ++this.reqId; this.loading = true; this.lastRoute = Date.now(); render();
    try {
      const r = await route([from, ll(t.p)], t.mode);
      if (id !== this.reqId) return;
      r.cum = [0]; for (let i = 1; i < r.coords.length; i++) r.cum.push(r.cum[i - 1] + dist(r.coords[i - 1], r.coords[i]));
      this.r = r;
      const color = t.mode === 'bike' ? getCss('--bike') : getCss('--walk');
      L.polyline(r.coords, { color: '#fff', weight: 9, opacity: .9 }).addTo(layers.route);
      L.polyline(r.coords, { color, weight: 6, opacity: 1, dashArray: t.mode === 'walk' ? '1 10' : null, lineCap: 'round' }).addTo(layers.route);
      if (force) map.fitBounds(L.latLngBounds(r.coords).pad(.25), { paddingTopLeft: [0, 70], paddingBottomRight: [0, sheetH()], maxZoom: 17 });
    } catch (e) {
      if (id !== this.reqId) return;
      this.err = navigator.onLine === false ? 'Sin conexión: no se puede calcular la ruta.' : 'El servicio de ruteo no respondió. No se muestra una línea recta en su lugar.';
    } finally { if (id === this.reqId) { this.loading = false; render(); } }
  },
  remaining() { // [metros, segundos] desde la posición proyectada sobre la ruta
    const r = this.r; if (!r || !r.coords.length) return null;
    if (!gps.pos || this.from !== 'gps') return [r.m, r.s];
    let best = { d: Infinity, along: 0 };
    for (let i = 1; i < r.coords.length; i++) {
      const pr = project(gps.pos, r.coords[i - 1], r.coords[i]);
      if (pr.d < best.d) best = { d: pr.d, along: r.cum[i - 1] + pr.t * dist(r.coords[i - 1], r.coords[i]) };
    }
    const total = r.cum[r.cum.length - 1] || 1;
    const left = Math.max(0, total - best.along);
    return [left * (r.m / total), r.s * (left / total), best.d];
  },
  onPosition(first) {
    if (!state.gpsRoute) { renderMeta(); return; } // ruta fija: el GPS solo mueve tu punto azul
    if (first) { this.build(); return; }
    const rem = this.remaining();
    if (this.from !== 'gps' && gps.pos) { this.build(); return; }
    if (rem && rem[2] > OFF_ROUTE_M && (gps.acc || 99) < 60 && Date.now() - this.lastRoute > REROUTE_MIN_MS && !this.loading) { this.build(); return; }
    renderMeta();
  },
};
function project(p, a, b) { // proyección aproximada (plano local)
  const k = Math.cos(p[0] * Math.PI / 180);
  const ax = a[1] * k, ay = a[0], bx = b[1] * k, by = b[0], px = p[1] * k, py = p[0];
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2)) : 0;
  return { t, d: dist(p, [ay + t * dy, (ax + t * dx) / k]) };
}
const getCss = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const sheetH = () => $('sheet').offsetHeight + 20;

/* ---------- Ecobici en tiempo real (GBFS oficial) ---------- */
const eco = { info: null, status: null, updated: null, err: null, timer: null };
async function loadEco() {
  try {
    if (!eco.info) eco.info = (await fetchJSON(GBFS + 'station_information')).data.stations;
    const st = await fetchJSON(GBFS + 'station_status');
    eco.status = Object.fromEntries(st.data.stations.map(s => [s.station_id, s]));
    eco.updated = st.last_updated; eco.err = null;
  } catch (e) { eco.err = 'No se pudo consultar Ecobici en tiempo real. Revisá la app oficial de Ecobici.'; }
  render();
}
function ecoTick(on) {
  clearInterval(eco.timer); eco.timer = null;
  if (on) { loadEco(); eco.timer = setInterval(loadEco, 60000); }
}
function ecoState(id) {
  const s = eco.status && eco.status[id]; if (!s) return null;
  const ok = s.status === 'IN_SERVICE' && s.is_installed;
  return { bikes: s.num_bikes_available, docks: s.num_docks_available, renting: ok && s.is_renting, returning: ok && s.is_returning, t: s.last_reported };
}
function alternatives(kind, from) { // estaciones cercanas con bicis (retiro) o lugar (devolución)
  if (!eco.info || !eco.status) return [];
  return eco.info.map(i => ({ i, s: ecoState(i.station_id) })).filter(x => x.s && (kind === 'pickup' ? x.s.renting && x.s.bikes >= 2 : x.s.returning && x.s.docks >= 2))
    .map(x => ({ id: x.i.station_id, name: x.i.name.replace(/^0*(\d+) - /, '$1 - '), lat: x.i.lat, lon: x.i.lon, d: dist(ll(from), [x.i.lat, x.i.lon]), s: x.s }))
    .sort((a, b) => a.d - b.d).slice(0, 3);
}

/* ---------- pintar ---------- */
function render() {
  const s = STAGES[state.stage], t = target();
  document.documentElement.style.setProperty('--sheet-h', $('sheet').offsetHeight + 'px');
  $('pillText').textContent = `Etapa ${state.stage + 1} de ${STAGES.length} · ${s.title}`;
  $('prevBtn').disabled = state.stage === 0;
  $('nextBtn').disabled = state.stage === STAGES.length - 1;
  const chip = $('modeChip');
  const mode = t.mode || s.mode;
  chip.className = 'chip' + (t.kind === 'stageDone' ? ' done' : mode === 'bike' ? ' bike' : '');
  chip.textContent = t.kind === 'stageDone' ? '✓ Etapa lista' : mode === 'bike' ? '🚲 Ecobici' : '🚶 A pie';
  $('stageLabel').textContent = s.mode === 'bike' ? 'Retirá, pedaleá y devolvé' : s.stops.length ? `${s.stops.filter(stopDone).length}/${s.stops.length} paradas` : 'Final';
  const main = $('mainBtn'), extra = $('tExtra');
  main.className = 'primary' + (mode === 'bike' ? ' bike' : '');
  extra.innerHTML = '';
  $('moreBtn').hidden = t.kind !== 'stop';
  if (t.kind === 'stop') {
    $('tName').textContent = t.p.companies.join(' + ');
    $('tAddr').textContent = t.p.addr + ' · ' + t.p.area;
    main.textContent = t.p.companies.length > 1 ? '✓ Entregué en todas' : '✓ CV entregado';
    if (t.p.companies.length > 1) extra.innerHTML = `Mismo edificio: ${t.p.companies.length} empresas. Usá <b>Más</b> para marcarlas por separado.`;
  } else if (t.kind === 'pickup' || t.kind === 'dropoff') {
    const p = t.p, st = ecoState(p.id);
    $('tName').textContent = (t.kind === 'pickup' ? 'Retirá una bici en ' : 'Devolvé la bici en ') + 'Ecobici ' + p.name.replace(/^0*/, '');
    $('tAddr').textContent = t.kind === 'pickup' ? `Después pedaleás ~${s.bike.ride_min} min hasta ${s.bike.to}` : 'Anclá la bici y seguí a pie';
    main.textContent = t.kind === 'pickup' ? '✓ Ya retiré la bici' : '✓ Ya devolví la bici';
    extra.innerHTML = ecoHtml(t.kind, p, st);
  } else if (t.kind === 'end') {
    $('tName').textContent = DATA.end.name;
    $('tAddr').textContent = 'Av. Corrientes y Florida · volvé en la línea B';
    main.textContent = '✓ Llegué';
  } else {
    const last = state.stage === STAGES.length - 1;
    $('tName').textContent = last ? '¡Recorrido terminado!' : `Etapa «${s.title}» completa`;
    $('tAddr').textContent = last ? 'Revisá las pendientes en el menú de arriba.' : `Sigue: ${STAGES[state.stage + 1].title}`;
    main.textContent = last ? 'Ver resumen' : 'Siguiente etapa →';
    main.className = 'primary';
  }
  const gm = $('gmapsBtn');
  if (t.p) { gm.hidden = false; gm.href = `https://www.google.com/maps/dir/?api=1&destination=${t.p.lat},${t.p.lon}&travelmode=${t.mode === 'bike' ? 'bicycling' : 'walking'}`; } else gm.hidden = true;
  renderMeta(); renderBanner(); renderPins();
  document.documentElement.style.setProperty('--sheet-h', $('sheet').offsetHeight + 'px');
}
function ecoHtml(kind, p, st) {
  if (eco.err) return `<span class="bad">${esc(eco.err)}</span>`;
  if (!st) return 'Consultando Ecobici en tiempo real…';
  const n = kind === 'pickup' ? st.bikes : st.docks;
  const ok = kind === 'pickup' ? st.renting && n > 0 : st.returning && n > 0;
  let h = kind === 'pickup' ? `<b>${n}</b> bicis disponibles` : `<b>${n}</b> anclajes libres`;
  if (!ok) h = `<span class="bad">${kind === 'pickup' ? (st.renting ? 'Sin bicis' : 'Estación fuera de servicio') : (st.returning ? 'Sin anclajes libres' : 'No recibe bicis')}</span>`;
  h += ` · datos de Ecobici ${ago(st.t)}`;
  if (!ok || n < 2) {
    const alts = alternatives(kind, p).filter(a => a.id !== p.id);
    if (alts.length) {
      const a = alts[0];
      h += `<br>Alternativa: <b>${esc(a.name)}</b> a ${fmtDist(a.d)} (${kind === 'pickup' ? a.s.bikes + ' bicis' : a.s.docks + ' anclajes'}) <button data-alt="${kind}" data-id="${a.id}">Usar esta</button>`;
    }
  }
  if (state.alt[`${state.stage}:${kind}`]) h += `<br><button data-reset-alt="${kind}">Volver a la estación planificada</button>`;
  return h;
}
function renderMeta() {
  const m = $('tMeta'), t = target();
  m.className = 'meta';
  if (!t.p) { m.textContent = ''; return; }
  if (nav.err) { m.className = 'meta err'; m.innerHTML = `${esc(nav.err)} <button class="linkBtn" id="retryRoute" style="display:inline;padding:0 0 0 6px">Reintentar</button>`; return; }
  if (nav.loading && !nav.r) { m.innerHTML = '<span class="muted">Calculando ruta…</span>'; return; }
  const rem = nav.remaining(); if (!rem) { m.textContent = ''; return; }
  const here = gps.pos && dist(gps.pos, ll(t.p)) < ARRIVE_M;
  if (here) { m.innerHTML = '<span class="eta">Llegaste</span>'; return; }
  const from = nav.from === 'gps' ? 'desde tu ubicación' : `desde ${esc(nav.fromName.replace(/^0*\d+ - /, 'Ecobici '))}`;
  m.innerHTML = `<span class="eta ${t.mode === 'bike' ? 'bike' : ''}">${fmtMin(rem[1])}</span> · ${fmtDist(rem[0])} <span class="muted small">${from}</span>`;
}
function renderBanner() {
  const b = $('banner'); const msgs = [];
  if (navigator.onLine === false) msgs.push('Sin conexión a internet. El mapa y las rutas pueden no cargar; tu progreso queda guardado.');
  if (gps.error) msgs.push(esc(gps.error));
  if (!gps.pos && !gps.error && gps.watch === null && !localStorage.getItem('cvenruta.gpsAsked')) msgs.push('Activá el GPS para ver tu ubicación y la distancia real. <br><button id="gpsOn">Activar GPS</button><button id="gpsNo">Ahora no</button>');
  b.hidden = !msgs.length; b.innerHTML = msgs.join('<br>');
}
function renderPins() {
  layers.pins.clearLayers(); layers.stage.clearLayers(); layers.eco.clearLayers();
  const s = STAGES[state.stage], t = target();
  if (s.mode === 'bike') {
    for (const kind of ['pickup', 'dropoff']) {
      const p = bikeStation(kind), st = ecoState(p.id);
      const n = st ? (kind === 'pickup' ? st.bikes : st.docks) : '…';
      const cls = st && n === 0 ? 'low' : '';
      L.marker(ll(p), { icon: L.divIcon({ className: '', html: `<div class="eco ${cls}">${kind === 'pickup' ? '🚲 ' + n : 'P ' + n}</div>`, iconSize: null, iconAnchor: [18, 12] }) }).addTo(layers.eco);
    }
  } else if (!s.stops.length) {
    L.marker(ll(DATA.end), { icon: pin('B', 'sub next') }).addTo(layers.pins);
  } else {
    s.stops.forEach((st, i) => {
      const done = stopDone(st), next = t.kind === 'stop' && t.idx === i;
      L.marker(ll(st), { icon: pin(done ? '✓' : i + 1, (done ? 'done' : '') + (next ? ' next' : '')), zIndexOffset: next ? 500 : 0 })
        .on('click', () => openMore(st)).addTo(layers.pins);
    });
  }
  if (state.stage === 0) L.marker(ll(DATA.start), { icon: pin('B', 'sub') }).addTo(layers.pins);
  drawStagePath();
}
let drawId = 0;
async function drawStagePath() { // recorrido completo de la etapa (tenue) y, opcional, del día entero
  const id = ++drawId;
  layers.full.clearLayers();
  const seqs = state.full ? STAGES.map((_, i) => i) : [state.stage];
  for (const i of seqs) {
    const pts = stagePoints(i); if (pts.length < 2) continue;
    const mode = STAGES[i].mode;
    try {
      const r = await route(pts, mode);
      if (id !== drawId) return;
      L.polyline(r.coords, { color: mode === 'bike' ? getCss('--bike') : getCss('--walk'), weight: 4, opacity: i === state.stage ? .35 : .6, dashArray: mode === 'walk' ? '1 8' : null, interactive: false }).addTo(layers.full);
      if (state.full && i !== state.stage) STAGES[i].stops.forEach(st => L.marker(ll(st), { icon: L.divIcon({ className: '', html: `<div class="pin mini ${stopDone(st) ? 'done' : ''}"></div>`, iconSize: [14, 14], iconAnchor: [7, 7] }), interactive: false }).addTo(layers.full));
    } catch { /* la ruta principal ya informa el error */ }
  }
}
function stagePoints(i) {
  const s = STAGES[i];
  if (s.mode === 'bike') return [ll(bikeStation('pickup', i)), ll(bikeStation('dropoff', i))];
  const start = ll(stageStart(i));
  if (!s.stops.length) return [start, ll(DATA.end)];
  return [start, ...s.stops.map(ll)];
}

/* ---------- acciones ---------- */
function setStage(i) {
  state.stage = Math.max(0, Math.min(STAGES.length - 1, i)); save();
  ecoTick(STAGES[state.stage].mode === 'bike');
  nav.build(true);
}
function mainAction() {
  const t = target();
  if (t.kind === 'stop') { t.p.companies.forEach(c => { state.status[c] = 'entregado'; }); save(); afterChange(); }
  else if (t.kind === 'pickup') { state.bike[state.stage] = 1; save(); afterChange(); }
  else if (t.kind === 'dropoff') { state.bike[state.stage] = 2; save(); setStage(state.stage + 1); }
  else if (t.kind === 'end') { state.done = true; save(); openStages(); }
  else if (state.stage < STAGES.length - 1) setStage(state.stage + 1);
  else openStages();
}
function afterChange() { nav.build(true); render(); }

function openMore(st) {
  const dlg = $('moreDlg');
  $('moreTitle').textContent = st.addr;
  const body = st.companies.map((c, k) => `
    <section>
      <h3>${esc(c)}</h3>
      <div class="statusGrid">
        ${Object.entries(STATUS).map(([v, label]) => `<button data-co="${esc(c)}" data-st="${v}" class="${state.status[c] === v ? 'sel' : ''}">${label}</button>`).join('')}
      </div>
      ${state.status[c] ? `<button class="linkBtn" data-co="${esc(c)}" data-st="">Volver a pendiente</button>` : ''}
      <label class="field">Correo o contacto<input type="text" inputmode="email" autocomplete="off" data-contact="${esc(c)}" value="${esc(state.contact[c] || '')}" placeholder="rrhh@empresa.com"></label>
      <label class="field">Observación<textarea data-note="${esc(c)}" maxlength="300" placeholder="Ej.: dejar CV en recepción, volver el lunes">${esc(state.note[c] || '')}</textarea></label>
    </section>`).join('') + `<section class="pad"><p class="note">Dirección tomada de tu lista y ubicada con OpenStreetMap. Confirmá en el lugar que la empresa siga ahí.</p></section>`;
  $('moreBody').innerHTML = body;
  dlg.showModal();
}
$('moreBody').addEventListener('click', e => {
  const b = e.target.closest('button[data-co]'); if (!b) return;
  const c = b.dataset.co;
  if (b.dataset.st) state.status[c] = b.dataset.st; else delete state.status[c];
  save();
  const st = ALL_COMPANIES.find(x => x.name === c).stop;
  openMore(st); afterChange();
});
$('moreBody').addEventListener('input', e => {
  const el = e.target;
  if (el.dataset.contact) state.contact[el.dataset.contact] = el.value.trim();
  if (el.dataset.note) state.note[el.dataset.note] = el.value;
  save();
});

function openStages() {
  const per = state.minutes, plan = DATA.plan;
  const pending = ALL_COMPANIES.filter(c => !state.status[c.name]);
  const cvMin = pending.length * per;
  const total = plan.walk_min + plan.bike_min + plan.dock_min + ALL_COMPANIES.length * per;
  const stagesHtml = STAGES.map((s, i) => {
    const done = s.mode === 'bike' ? (state.bike[i] || 0) >= 2 : s.stops.length ? s.stops.every(stopDone) : !!state.done;
    const cos = s.stops.flatMap(st => st.companies.map(c => `<div class="co"><span>${esc(c)}</span><span class="muted">${esc(st.addr)}</span>${state.status[c] ? `<span class="tag ${state.status[c]}">${STATUS[state.status[c]]}</span>` : ''}</div>`)).join('');
    const sub = s.mode === 'bike' ? `Ecobici ${esc(s.bike.pickup.name)} → ${esc(s.bike.dropoff.name)} · ~${s.bike.ride_min} min` : s.stops.length ? '' : esc(DATA.end.name);
    return `<button class="stageItem ${i === state.stage ? 'cur' : ''} ${s.mode === 'bike' ? 'bike' : ''} ${done ? 'done' : ''}" data-stage="${i}">
      <span class="num">${done ? '✓' : i + 1}</span><span><span class="t">${s.mode === 'bike' ? '🚲 ' : '🚶 '}${esc(s.title)}</span><div class="s">${sub}</div>${cos}</span></button>`;
  }).join('');
  const pend = ALL_COMPANIES.filter(c => !state.status[c.name] || ['cerrado', 'saltado'].includes(state.status[c.name]));
  $('stagesBody').innerHTML = `
    <section>${stagesHtml}</section>
    <section>
      <h3>Jornada estimada</h3>
      <div class="totals">
        <span>Caminando</span><b>${plan.walk_min} min</b>
        <span>En Ecobici</span><b>${plan.bike_min} min</b>
        <span>Retirar y devolver las 2 bicis</span><b>${plan.dock_min} min</b>
        <span>Entregas (${ALL_COMPANIES.length} × ${per} min)</span><b>${ALL_COMPANIES.length * per} min</b>
        <span>Total aproximado</span><b>${fmtMin(total * 60)}</b>
        <span>Te queda por entregar</span><b>${pending.length} empresas · ${cvMin} min</b>
      </div>
      <h3>Minutos por oficina</h3>
      <div class="stepper"><button data-min="-1" aria-label="Menos">−</button><b>${per} min</b><button data-min="1" aria-label="Más">+</button></div>
      <p class="note">Tiempos de caminata y bici calculados con rutas reales (OpenStreetMap). Horario sugerido: de 10 a 16 h; los horarios de cada oficina no están verificados.</p>
    </section>
    <section>
      <label class="switch"><input type="checkbox" id="fullToggle" ${state.full ? 'checked' : ''}> Ver el recorrido completo en el mapa</label>
    </section>
    <section>
      <h3>Pendientes (${pend.length})</h3>
      ${pend.length ? pend.map(c => `<div class="co"><span>${esc(c.name)}</span><span class="muted">${esc(c.stop.addr)}</span>${state.status[c.name] ? `<span class="tag ${state.status[c.name]}">${STATUS[state.status[c.name]]}</span>` : ''}</div>`).join('') : '<p class="muted">No quedan empresas pendientes.</p>'}
      <button class="linkBtn" id="resumeBtn">Retomar otro día: volver a habilitar las cerradas y saltadas</button>
      <button class="linkBtn warn" id="resetBtn">Borrar todo el progreso</button>
    </section>
    <section class="pad"><p class="note">Tu progreso se guarda solo en este teléfono. Sin cuentas ni registro.</p></section>`;
  if (!$('stagesDlg').open) $('stagesDlg').showModal();
}
$('stagesBody').addEventListener('click', e => {
  const st = e.target.closest('[data-stage]');
  if (st) { $('stagesDlg').close(); setStage(+st.dataset.stage); return; }
  const m = e.target.closest('[data-min]');
  if (m) { state.minutes = Math.max(1, Math.min(30, state.minutes + +m.dataset.min)); save(); openStages(); return; }
  if (e.target.id === 'resumeBtn') {
    for (const [c, v] of Object.entries(state.status)) if (v === 'cerrado' || v === 'saltado') delete state.status[c];
    state.done = false;
    const first = STAGES.findIndex(s => s.stops.some(x => !stopDone(x)));
    if (first >= 0) state.stage = first;
    save(); openStages(); setStage(state.stage); return;
  }
  if (e.target.id === 'resetBtn' && confirm('¿Borrar todo el progreso, contactos y notas de este teléfono?')) {
    Object.assign(state, { stage: 0, bike: {}, status: {}, contact: {}, note: {}, alt: {}, done: false }); save();
    $('stagesDlg').close(); setStage(0);
  }
});
$('stagesBody').addEventListener('change', e => {
  if (e.target.id === 'fullToggle') { state.full = e.target.checked; save(); drawStagePath(); if (state.full) map.fitBounds(L.latLngBounds(STAGES.flatMap((_, i) => stagePoints(i))).pad(.1), { paddingBottomRight: [0, sheetH()] }); }
});

document.addEventListener('click', e => {
  if (e.target.matches('[data-close]')) e.target.closest('dialog').close();
  if (e.target.id === 'gpsOn') { try { localStorage.setItem('cvenruta.gpsAsked', '1'); } catch { } startGPS(true); }
  if (e.target.id === 'gpsNo') { try { localStorage.setItem('cvenruta.gpsAsked', '1'); } catch { } render(); }
  if (e.target.id === 'retryRoute') { routeCache.clear(); nav.build(true); }
  const alt = e.target.closest('[data-alt]');
  if (alt) {
    const i = eco.info.find(x => x.station_id === alt.dataset.id);
    state.alt[`${state.stage}:${alt.dataset.alt}`] = { id: i.station_id, name: i.name, lat: i.lat, lon: i.lon }; save(); nav.build(true); render();
  }
  const ra = e.target.closest('[data-reset-alt]');
  if (ra) { delete state.alt[`${state.stage}:${ra.dataset.resetAlt}`]; save(); nav.build(true); render(); }
});
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target === d) d.close(); });

$('mainBtn').onclick = mainAction;
$('moreBtn').onclick = () => { const t = target(); if (t.kind === 'stop') openMore(t.p); };
$('prevBtn').onclick = () => setStage(state.stage - 1);
$('nextBtn').onclick = () => setStage(state.stage + 1);
$('stagePill').onclick = openStages;
function setGpsRoute(on) {
  state.gpsRoute = on; save(); routeBtnState();
  toast(on ? 'Ruta desde tu ubicación: activada' : 'Ruta fija desde la parada anterior');
  nav.build(true);
}
function routeBtnState() {
  const b = $('routeBtn');
  b.classList.toggle('on', state.gpsRoute);
  b.setAttribute('aria-pressed', String(state.gpsRoute));
  b.setAttribute('aria-label', state.gpsRoute ? 'Desactivar ruta desde mi ubicación' : 'Activar ruta desde mi ubicación');
}
let toastTimer;
function toast(msg) {
  const el = $('toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
}
if (!$('routeBtn')) { // HTML viejo en caché con app.js nuevo: crear el botón igual
  const b = document.createElement('button'); b.id = 'routeBtn'; b.className = 'fab small';
  b.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 2.5l7.5 18-7.5-4-7.5 4z" fill="currentColor"/></svg>';
  const t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; t.hidden = true;
  document.body.append(b, t);
}
$('routeBtn').onclick = () => setGpsRoute(!state.gpsRoute);
routeBtnState();
$('locBtn').onclick = () => {
  if (gps.pos) map.setView(gps.pos, Math.max(map.getZoom(), 17));
  else { try { localStorage.setItem('cvenruta.gpsAsked', '1'); } catch { } gps.centerOnce = true; startGPS(true); }
};
$('moreDlg').addEventListener('close', render);
window.addEventListener('online', () => { render(); if (nav.err) nav.build(); });
window.addEventListener('offline', render);
window.addEventListener('resize', () => document.documentElement.style.setProperty('--sheet-h', $('sheet').offsetHeight + 'px'));

/* ---------- inicio ---------- */
render();
ecoTick(STAGES[state.stage].mode === 'bike');
nav.build(true);
let gpsGranted = false;
try { gpsGranted = localStorage.getItem('cvenruta.gps') === '1'; } catch { }
if (navigator.permissions && navigator.permissions.query) {
  navigator.permissions.query({ name: 'geolocation' }).then(p => { if (p.state === 'granted') startGPS(false); }).catch(() => { if (gpsGranted) startGPS(false); });
} else if (gpsGranted) startGPS(false);
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });

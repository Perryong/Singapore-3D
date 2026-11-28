import { FEEDS, MINUTE, RAIN_COLOURS, SLOTS, STOPS, atOrBefore, blend, colourRamp, history, latest, slotTimes, timeText, windAt, windPoints } from './map-data.mjs';

const $ = selector => document.querySelector(selector);
const { L } = window;
const ISLAND = [[1.2, 103.6], [1.47, 104.03]], FIELD_BOX = [[0.95, 103.3], [1.75, 104.4]];
const LABELS = { wind: 'Wind', rain: 'Rain radar', temp: 'Temperature', hum: 'Humidity' };
const state = { wind: true, rain: true, field: null };
const live = {}, latestWind = {}, failed = new Set(), due = {}, pending = new Set();
let slots = [], view = null, play = 0, loadingHistory = false, location = null;
const timeLabel = ms => `${timeText(ms)} SGT`;
const shown = () => view?.data ?? live;
const currentField = () => state.field || (state.wind ? 'wind' : null);
const fieldCache = new WeakMap();

if (!L) {
  $('#status').textContent = 'Map unavailable';
  throw new Error('Leaflet did not load');
}
const map = L.map('map', { zoomSnap: 0.25, minZoom: 10.5, maxBounds: FIELD_BOX, maxBoundsViscosity: 0.8 });
map.attributionControl.setPrefix('Leaflet');
map.zoomControl.setPosition('bottomright');
map.fitBounds(ISLAND);
L.tileLayer('https://www.onemap.gov.sg/maps/tiles/Grey/{z}/{x}/{y}.png', {
  minZoom: 10.5, minNativeZoom: 11, maxNativeZoom: 19, maxZoom: 19, bounds: FIELD_BOX,
  attribution: 'Map: OneMap © SLA · Weather: NEA via data.gov.sg (Open Data Licence)',
}).addTo(map);
map.createPane('wxField').style.zIndex = 300;
map.createPane('wxRain').style.zIndex = 350;
const fieldLayer = L.imageOverlay('', FIELD_BOX, { pane: 'wxField', interactive: false });
const radarLayer = L.imageOverlay('', ISLAND, { pane: 'wxRain', opacity: 0.85, interactive: false });
const dots = L.layerGroup().addTo(map), gauges = L.layerGroup().addTo(map);
let haveRadar = null, haveField = null, wind = [];
let windSpeed, windDirection;

function fieldUrl(kind, points) {
  if (fieldCache.has(points)) return fieldCache.get(points);
  const canvas = document.createElement('canvas');
  canvas.width = 260;
  canvas.height = 190;
  const ctx = canvas.getContext('2d');
  const pixels = ctx.createImageData(canvas.width, canvas.height);
  const [[south, west], [north, east]] = FIELD_BOX;
  const colour = colourRamp(STOPS[kind].stops);
  const value = kind === 'wind'
    ? (lat, lon) => Math.hypot(...windAt(points, lat, lon))
    : (lat, lon) => blend(points, p => p.v, lat, lon);
  for (let y = 0; y < canvas.height; y++) {
    const lat = north + (south - north) * y / canvas.height;
    for (let x = 0; x < canvas.width; x++) {
      const lon = west + (east - west) * x / canvas.width;
      pixels.data.set([...colour(value(lat, lon)), 150], (y * canvas.width + x) * 4);
    }
  }
  ctx.putImageData(pixels, 0, 0);
  const url = canvas.toDataURL();
  fieldCache.set(points, url);
  return url;
}

function marker(layer, point, label, at, options) {
  const details = document.createElement('span');
  details.textContent = `${point.name || point.id}: ${label} · ${timeLabel(at)}`;
  const dot = L.circleMarker([point.lat, point.lon], { stroke: false, fill: true, bubblingMouseEvents: false, ...options })
    .bindTooltip(details).addTo(layer);
  const element = dot.getElement();
  element.setAttribute('tabindex', '0');
  element.setAttribute('role', 'button');
  element.setAttribute('aria-label', details.textContent);
  const pick = () => selectLocation({ ...point, element });
  dot.on('click', pick);
  element.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    pick();
  });
}

function renderField(kind, data) {
  const points = kind === 'wind' ? wind : data[kind]?.points;
  if (points === haveField) return;
  haveField = points;
  dots.clearLayers();
  if (!points?.length) {
    fieldLayer.remove();
    return;
  }
  fieldLayer.setUrl(fieldUrl(kind, points)).addTo(map);
  const at = kind === 'wind' ? Math.min(data.speed.at, data.dir.at) : data[kind].at;
  for (const p of points) {
    const text = kind === 'wind' ? `${p.ms.toFixed(1)} m/s from ${p.bearing}°` : `${p.v}${kind === 'temp' ? ' °C' : '%'}`;
    marker(dots, p, text, at, { radius: 2.5, fillColor: '#fff', fillOpacity: 0.9 });
  }
}

function renderRain(data) {
  const frame = state.rain && data.radar;
  if (frame) {
    if (frame !== haveRadar) {
      haveRadar = frame;
      radarLayer.setUrl(frame.url).setBounds(frame.bounds);
    }
    radarLayer.addTo(map);
  } else {
    haveRadar = null;
    radarLayer.remove();
  }
  gauges.clearLayers();
  if (!state.rain || frame || !data.rain) return;
  for (const p of data.rain.points) {
    if (p.v <= 0) continue;
    marker(gauges, p, `${p.v} mm in 5 min`, data.rain.at, {
      radius: 4 + Math.min(10, p.v * 12 / 5), fillColor: '#00BABF', fillOpacity: 0.85,
    });
  }
}

radarLayer.on('error', () => {
  if (shown().radar !== haveRadar) return;
  if (view) {
    URL.revokeObjectURL(haveRadar.url);
    delete view.data.radar;
    view.readyAt = Date.now() + MINUTE;
  } else {
    delete live.radar;
    failed.add('radar');
    due.radar = Date.now() + MINUTE;
  }
  render();
});

const buttons = [...document.querySelectorAll('#rail button')];
const timestamps = data => ({
  wind: wind.length ? Math.min(data.speed.at, data.dir.at) : undefined,
  rain: data.radar?.at,
  temp: data.temp?.at,
  hum: data.hum?.at,
});
const dependency = { wind: ['speed', 'dir'], rain: ['radar'], temp: ['temp'], hum: ['hum'] };

function renderStatus(data) {
  const times = timestamps(data);
  for (const button of buttons) {
    const key = button.dataset.layer;
    const at = times[key];
    const keys = dependency[key];
    const observed = key === 'wind' ? latestWind : live;
    const loading = view ? loadingHistory : keys.some(k => !failed.has(k) && !observed[k]);
    const splitWind = key === 'wind' && Math.abs(latestWind.speed?.at - latestWind.dir?.at) > FEEDS.speed.tolerance;
    const delayed = !view && (splitWind || keys.some(k => failed.has(k)) || Date.now() - at > 15 * MINUTE);
    const problem = at == null
      ? loading ? '' : key === 'rain' && data.rain ? 'gauges' : 'unavailable'
      : delayed ? 'delayed' : '';
    button.dataset.state = problem;
    button.textContent = problem === 'gauges' ? 'Rain (gauges)' : [LABELS[key], problem].filter(Boolean).join(' ');
    const sourceTime = at ?? (key === 'rain' && problem === 'gauges' ? data.rain.at : undefined);
    button.title = sourceTime == null ? button.textContent : `${button.textContent} · observed ${timeLabel(sourceTime)}`;
  }

  const now = Date.now();
  const values = Object.values(times).filter(Number.isFinite);
  const at = values.find(value => now - value <= 15 * MINUTE) ?? Math.max(...values);
  const missing = Object.values(times).some(value => value == null);
  let label;
  if (view) label = `Replay · ${timeLabel(view.ms)}${loadingHistory ? ' · loading' : missing ? ' · gaps' : ''}`;
  else if (!values.length) label = Object.keys(FEEDS).every(k => failed.has(k) || live[k] || latestWind[k]) ? 'Live data unavailable' : 'Loading live data…';
  else if (now - at > 15 * MINUTE) label = `Delayed · ${timeLabel(at)}`;
  else label = `Live · ${timeLabel(at)}`;

  const status = $('#status');
  if (status.textContent !== label) status.textContent = label;
  status.classList.toggle('live', label.startsWith('Live ·'));
}

function renderLegend(kind, data) {
  const ramp = kind && STOPS[kind];
  const field = ramp
    ? `<div><b>${ramp.unit}</b>${[...ramp.stops].reverse().map(([v, c]) => `<i style="background:${c}">${v}</i>`).join('')}</div>`
    : '';
  const rain = !state.rain ? ''
    : !data.radar && data.rain ? '<div><b>Rain</b><i class="flat" style="background:#00BABF"></i><small>Gauge</small></div>'
    : `<div><b>Rain</b><small>Heavy</small>${[...RAIN_COLOURS].reverse().map(c => `<i class="flat" style="background:${c}"></i>`).join('')}<small>Light</small></div>`;
  $('#legend').innerHTML = rain + field;
}

function selectLocation(place) {
  const trigger = location?.element;
  location = place;
  renderCard(shown());
  if (place) $('#card button').focus();
  else if (trigger?.isConnected) trigger.focus();
  else map.getContainer().focus();
}

function renderCard(data) {
  $('#card').hidden = !location;
  if (!location) return;
  const { lat, lon, id, name } = location;
  $('#place').textContent = name || 'Weather here';
  $('#place-time').textContent = view ? `Replay · ${timeLabel(view.ms)}` : 'Latest observations';
  const output = (key, result) => { $(`[data-reading=${key}]`).textContent = result; };
  const note = exact => exact ? '' : ' (estimate)';

  const station = wind.find(p => p.id === id);
  if (wind.length) {
    const [u, v] = station ? [station.u, station.v] : windAt(wind, lat, lon);
    const speed = Math.hypot(u, v);
    const bearing = (Math.round(Math.atan2(-u, -v) * 180 / Math.PI) + 360) % 360;
    output('wind', `${speed.toFixed(1)} m/s${speed >= 0.1 ? ` from ${bearing}°` : ''}${note(station)}`);
  } else output('wind', 'Unavailable');

  const gauges = data.rain?.points ?? [];
  const distance = p => (p.lat - lat) ** 2 + (p.lon - lon) ** 2;
  const rain = gauges.find(p => p.id === id) ?? gauges.reduce((closest, p) =>
    !closest || distance(p) < distance(closest) ? p : closest, null);
  const radar = data.radar;
  output('rain', rain ? `${rain.v} mm in 5 min · ${rain.name}` : radar ? `Radar at ${timeLabel(radar.at)}` : 'Unavailable');

  for (const [key, unit, digits] of [['temp', ' °C', 1], ['hum', '%', 0]]) {
    const points = data[key]?.points;
    const measured = points?.find(p => p.id === id);
    const value = measured?.v ?? (points?.length ? blend(points, p => p.v, lat, lon) : undefined);
    output(key, value == null ? 'Unavailable' : `${value.toFixed(digits)}${unit}${note(measured)}`);
  }
}

function renderTime() {
  const label = view ? timeLabel(view.ms) : 'Now';
  $('#scrub').value = view ? slots.indexOf(view) : SLOTS;
  $('#scrub').setAttribute('aria-valuetext', view ? `${label}, replay` : 'Now, live');
  $('#stamp').textContent = label;
  $('#toNow').hidden = !view;
  $('#play').textContent = play ? '❚❚' : '▶';
  $('#play').setAttribute('aria-label', play ? 'Pause' : 'Play');
}

function render() {
  const data = shown(), kind = currentField();
  if (data.speed !== windSpeed || data.dir !== windDirection) {
    windSpeed = data.speed;
    windDirection = data.dir;
    wind = windPoints(windSpeed, windDirection);
    clearWind();
  }
  renderField(kind, data);
  renderRain(data);
  for (const button of buttons) {
    const key = button.dataset.layer;
    button.setAttribute('aria-pressed', key === 'wind' || key === 'rain' ? state[key] : state.field === key);
  }
  renderLegend(kind, data);
  renderStatus(data);
  renderTime();
  renderCard(data);
  drawArrows();
  animate();
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const canvas = $('#trails'), cx = canvas.getContext('2d');
const LIFE = 90, PX_PER_MS = 0.62;
const spawn = () => ({ x: Math.random() * innerWidth, y: Math.random() * innerHeight, age: Math.random() * LIFE });
const parts = Array.from({ length: innerWidth < 700 ? 650 : 1700 }, spawn);
let raf = 0, moving = false;

function clearWind() {
  cx.clearRect(0, 0, innerWidth, innerHeight);
}
function drawArrows() {
  if (!reducedMotion.matches) return;
  clearWind();
  if (!state.wind) return;
  cx.strokeStyle = cx.fillStyle = '#fff';
  cx.lineWidth = 1.6;
  for (const p of wind) {
    const a = map.latLngToContainerPoint([p.lat, p.lon]);
    const k = (6 + p.ms * 4) / Math.max(p.ms, 0.01);
    const x = a.x + p.u * k, y = a.y - p.v * k;
    cx.beginPath();
    cx.moveTo(a.x, a.y);
    cx.lineTo(x, y);
    cx.stroke();
    cx.beginPath();
    cx.arc(x, y, 2.2, 0, Math.PI * 2);
    cx.fill();
  }
}
function sizeCanvas() {
  const scale = Math.min(devicePixelRatio || 1, 2);
  canvas.width = innerWidth * scale;
  canvas.height = innerHeight * scale;
  cx.setTransform(scale, 0, 0, scale, 0, 0);
  drawArrows();
}
function stepWind() {
  cx.globalCompositeOperation = 'destination-in';
  cx.fillStyle = 'rgba(0,0,0,.93)';
  cx.fillRect(0, 0, innerWidth, innerHeight);
  cx.globalCompositeOperation = 'source-over';
  cx.strokeStyle = 'rgba(255,255,255,.72)';
  cx.lineWidth = 1.05;
  cx.beginPath();
  for (const p of parts) {
    const point = map.containerPointToLatLng([p.x, p.y]);
    const [u, v] = windAt(wind, point.lat, point.lng);
    const x = p.x + u * PX_PER_MS, y = p.y - v * PX_PER_MS;
    cx.moveTo(p.x, p.y);
    cx.lineTo(x, y);
    p.x = x;
    p.y = y;
    if (++p.age > LIFE || x < 0 || y < 0 || x > innerWidth || y > innerHeight) Object.assign(p, spawn(), { age: 0 });
  }
  cx.stroke();
}
function animate() {
  if (raf) return;
  if (!state.wind || !wind.length || reducedMotion.matches || document.hidden) {
    if (!reducedMotion.matches) clearWind();
    return;
  }
  raf = requestAnimationFrame(() => {
    raf = 0;
    if (state.wind && wind.length && !moving && !reducedMotion.matches && !document.hidden) stepWind();
    animate();
  });
}

map.on('click', event => selectLocation({ lat: event.latlng.lat, lon: event.latlng.lng }));
$('#card button').addEventListener('click', () => selectLocation(null));
addEventListener('keydown', event => {
  if (event.key === 'Escape' && location) selectLocation(null);
});
map.on('movestart zoomstart', () => { moving = true; clearWind(); });
map.on('moveend zoomend', () => { moving = false; drawArrows(); });
addEventListener('resize', sizeCanvas);
reducedMotion.addEventListener('change', () => { clearWind(); drawArrows(); animate(); });

async function load(key) {
  pending.add(key);
  try {
    const sample = await latest(key);
    if (!sample) throw new Error('No observation');
    if (key === 'speed' || key === 'dir') {
      if (!latestWind[key] || sample.at > latestWind[key].at) latestWind[key] = sample;
      const { speed, dir } = latestWind;
      if (windPoints(speed, dir).length) Object.assign(live, { speed, dir });
    } else {
      const old = live[key];
      const renewedRadar = key === 'radar' && sample.at === old?.at && sample.url !== old.url;
      if (!old || sample.at > old.at || renewedRadar) live[key] = sample;
    }
    failed.delete(key);
    due[key] = Date.now() + FEEDS[key].every;
  } catch {
    failed.add(key);
    due[key] = Date.now() + MINUTE;
  } finally {
    pending.delete(key);
    if (!view) render();
  }
}
function tick() {
  if (document.hidden) return;
  for (const key of Object.keys(FEEDS)) {
    if (!pending.has(key) && Date.now() >= (due[key] ?? 0)) void load(key);
  }
  syncSlots();
  if (!view) renderStatus(live);
}

function syncSlots() {
  if (view || loadingHistory) return;
  const times = slotTimes(Date.now());
  if (slots.at(-1)?.ms === times.at(-1)) return;
  const old = slots;
  slots = times.map(ms => old.find(slot => slot.ms === ms) ?? { ms, data: {}, readyAt: 0 });
  for (const slot of old) {
    if (!slots.includes(slot) && slot.data.radar) URL.revokeObjectURL(slot.data.radar.url);
  }
}

async function cacheRadar(slot, frame) {
  try {
    const res = await fetch(frame.url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return false;
    slot.data.radar = { ...frame, url: URL.createObjectURL(await res.blob()) };
    return true;
  } catch {
    return false;
  }
}

async function loadHistory() {
  const gaps = slots.filter(slot => Date.now() >= slot.readyAt);
  if (loadingHistory || !gaps.length) return;
  loadingHistory = true;
  const times = slots.map(slot => slot.ms);
  const retry = new Set();
  await Promise.all(Object.keys(FEEDS).map(async key => {
    const missing = gaps.filter(slot => !slot.data[key]);
    if (!missing.length) return;
    const { series, incomplete } = await history(key, times);
    await Promise.all(missing.map(async slot => {
      const sample = atOrBefore(series, slot.ms, FEEDS[key].tolerance);
      if (!sample) {
        if (incomplete || Date.now() - slot.ms < 15 * MINUTE) retry.add(slot);
      } else if (key === 'radar') {
        if (!await cacheRadar(slot, sample)) retry.add(slot);
      } else {
        slot.data[key] = sample;
      }
    }));
    if (view) render();
  }));
  for (const slot of gaps) slot.readyAt = retry.has(slot) ? Date.now() + MINUTE : Infinity;
  loadingHistory = false;
  if (view) render();
}

function show(index) {
  const wasLive = !view;
  view = index >= SLOTS ? null : slots[index];
  if (!view) syncSlots();
  else if (wasLive) void loadHistory();
  render();
}
function stopPlay() {
  clearInterval(play);
  play = 0;
  renderTime();
}

$('#scrub').addEventListener('input', event => {
  const index = Number(event.target.value);
  stopPlay();
  show(index);
});
$('#play').addEventListener('click', () => {
  if (play) { stopPlay(); return; }
  if (!view) show(0);
  play = setInterval(() => {
    if (document.hidden || loadingHistory) return;
    const index = slots.indexOf(view) + 1;
    if (index >= SLOTS) stopPlay();
    show(index);
  }, 1000);
  renderTime();
});
$('#toNow').addEventListener('click', () => {
  stopPlay();
  show(SLOTS);
  $('#play').focus();
});

$('#rail').addEventListener('click', event => {
  const key = event.target.closest('[data-layer]')?.dataset.layer;
  if (!key) return;
  if (key === 'wind' || key === 'rain') state[key] = !state[key];
  else state.field = state.field === key ? null : key;
  render();
});

sizeCanvas();
syncSlots();
render();
tick();
setInterval(tick, 5000);
document.addEventListener('visibilitychange', () => { tick(); animate(); });

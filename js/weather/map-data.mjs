export const MINUTE = 60_000;
export const SLOTS = 12;
const SLOT_MS = 15 * MINUTE;
const API = 'https://api-open.data.gov.sg/v2/real-time/api/';
const ARCHIVE = 'https://api.data.gov.sg/v1/environment/';
const RADAR = 'weather-radar-images/70km';

export const FEEDS = {
  radar: { path: RADAR, every: 5 * MINUTE, tolerance: 5 * MINUTE },
  speed: { path: 'wind-speed', every: MINUTE, tolerance: 2 * MINUTE },
  dir: { path: 'wind-direction', every: MINUTE, tolerance: 2 * MINUTE },
  temp: { path: 'air-temperature', every: 5 * MINUTE, tolerance: 2 * MINUTE },
  hum: { path: 'relative-humidity', every: 5 * MINUTE, tolerance: 2 * MINUTE },
  rain: { path: 'rainfall', every: 5 * MINUTE, tolerance: 5 * MINUTE },
};

export const STOPS = {
  wind: { unit: 'm/s', stops: [[0, '#2B3F8F'], [1, '#2F7FB8'], [2, '#17A398'], [3.5, '#3FB65B'], [5, '#B9C93A'], [7, '#E8A317'], [10, '#D9472B'], [15, '#8E1F4A']] },
  temp: { unit: '°C', stops: [[23, '#2F7FB8'], [25, '#17A398'], [27, '#7DBE4B'], [29, '#E8C72E'], [31, '#E8831C'], [33, '#D9472B'], [35, '#8E1F4A']] },
  hum: { unit: '%', stops: [[50, '#C9A24A'], [60, '#8FB76A'], [70, '#3FB38C'], [80, '#2F8DB8'], [90, '#2B5FA8'], [100, '#2B3F8F']] },
};
export const RAIN_COLOURS = ['#00837D', '#00BABF', '#00FFFF', '#008045', '#00CA11', '#00FF00', '#FFFF00', '#FFC600', '#FF8A00', '#FF1F00', '#C10000'];

const sgt = new Intl.DateTimeFormat('en-SG', { timeZone: 'Asia/Singapore', hour: 'numeric', minute: '2-digit' });
export const timeText = ms => sgt.format(ms);
const singaporeDate = ms => new Date(ms + 8 * 60 * MINUTE).toISOString().slice(0, 10);

export function slotTimes(now) {
  const last = Math.floor(now / SLOT_MS) * SLOT_MS;
  return Array.from({ length: SLOTS }, (_, i) => last - (SLOTS - 1 - i) * SLOT_MS);
}

export function atOrBefore(series, moment, tolerance) {
  return series.find(sample => sample.at <= moment && moment - sample.at <= tolerance);
}

function reading(stations, at, values) {
  if (!stations?.length || !values?.size || !Number.isFinite(at)) return null;
  const points = [];
  for (const { id, name, location } of stations) {
    const v = values.get(id), lat = location?.latitude, lon = location?.longitude;
    if ([v, lat, lon].every(Number.isFinite)) points.push({ id, name, lat, lon, v });
  }
  return points.length ? { at, points } : null;
}

export function archiveStations(data, times) {
  const first = times[0] - FEEDS.rain.tolerance, last = times.at(-1);
  return (data.items ?? []).flatMap(item => {
    const at = Date.parse(item.timestamp);
    if (at < first || at > last) return [];
    const sample = reading(data.metadata?.stations, at, new Map((item.readings ?? []).map(q => [q.station_id, q.value])));
    return sample ? [sample] : [];
  }).sort((a, b) => b.at - a.at);
}

export function radarFrames(data) {
  const { upperLeft, lowerRight } = data?.boundaryBox ?? {};
  const bounds = [[lowerRight?.latitude, upperLeft?.longitude], [upperLeft?.latitude, lowerRight?.longitude]];
  if (!bounds.flat().every(Number.isFinite) || bounds[0][0] >= bounds[1][0] || bounds[0][1] >= bounds[1][1]) return [];
  return (data.records ?? []).flatMap(record => {
    const at = Date.parse(record.timestamp), url = record.image?.url;
    return Number.isFinite(at) && url?.startsWith('https://') ? [{ at, url, bounds }] : [];
  }).sort((a, b) => b.at - a.at);
}

export function windPoints(speed, direction) {
  if (!speed || !direction || Math.abs(speed.at - direction.at) > 2 * MINUTE) return [];
  const from = new Map(direction.points.map(p => [p.id, p.v]));
  return speed.points.filter(p => from.has(p.id)).map(p => {
    const ms = p.v * 0.5144, bearing = from.get(p.id), radians = bearing * Math.PI / 180;
    return { ...p, ms, bearing, u: -ms * Math.sin(radians), v: -ms * Math.cos(radians) };
  });
}

export function blend(points, value, lat, lon) {
  let total = 0, weight = 0;
  for (const point of points) {
    const w = 1 / (((point.lat - lat) * 111.3) ** 2 + ((point.lon - lon) * 111.3) ** 2 + 0.25);
    total += w * value(point);
    weight += w;
  }
  return total / weight;
}
export const windAt = (points, lat, lon) => [blend(points, p => p.u, lat, lon), blend(points, p => p.v, lat, lon)];

export function colourRamp(stops) {
  const rgb = stops.map(([value, hex]) => [value, [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))]);
  return v => {
    if (v <= rgb[0][0]) return rgb[0][1];
    for (let i = 1; i < rgb.length; i++) {
      if (v > rgb[i][0]) continue;
      const [low, a] = rgb[i - 1], [high, b] = rgb[i];
      return a.map((c, k) => c + (b[k] - c) * (v - low) / (high - low));
    }
    return rgb.at(-1)[1];
  };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let tail = Promise.resolve(), next = 0;
async function request(url) {
  const task = tail.then(async () => {
    await wait(Math.max(0, next - Date.now()));
    next = Date.now() + 1700; // The v2 real-time API allows six unauthenticated calls per 10 seconds.
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
    const body = await res.json().catch(() => null);
    if (res.status === 429 || body?.code === 24) next = Math.max(next, Date.now() + 10_000);
    if (!res.ok || !body || (body.code != null && body.code !== 0)) throw new Error(`Weather feed ${res.status}`);
    return body;
  });
  tail = task.catch(() => {});
  return task;
}

export async function latest(key) {
  const { data } = await request(API + FEEDS[key].path);
  if (key === 'radar') return radarFrames(data)[0];
  const sample = data?.readings?.[0];
  return sample && reading(data.stations, Date.parse(sample.timestamp), new Map((sample.data ?? []).map(q => [q.stationId, q.value])));
}

export async function history(key, times) {
  const first = times[0] - FEEDS[key].tolerance;
  const days = [...new Set([singaporeDate(times.at(-1)), singaporeDate(first)])];
  const series = [];
  let incomplete = false;
  for (const day of days) {
    try {
      if (key !== 'radar') {
        series.push(...archiveStations(await request(`${ARCHIVE}${FEEDS[key].path}?date=${day}`), times));
        continue;
      }
      let token = '';
      do {
        const query = new URLSearchParams({ date: day });
        if (token) query.set('paginationToken', token);
        const { data } = await request(`${API}${RADAR}?${query}`);
        const page = radarFrames(data);
        series.push(...page);
        const more = data?.paginationToken;
        token = page.length && page.at(-1).at > first && more !== token ? more : '';
      } while (token);
    } catch {
      incomplete = true;
    }
  }
  return { series: series.sort((a, b) => b.at - a.at), incomplete };
}

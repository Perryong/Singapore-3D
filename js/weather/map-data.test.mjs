import assert from 'node:assert/strict';
import { archiveStations, atOrBefore, radarFrames, slotTimes, windPoints } from './map-data.mjs';

const time = s => Date.parse(`2026-11-28T${s}+08:00`);
const moment = time('19:00:00');
const station = { id: 'S1', name: 'Test station', location: { latitude: 1.35, longitude: 103.8 } };
const sample = (timestamp, value) => ({ timestamp: new Date(timestamp).toISOString(), readings: [{ station_id: 'S1', value }] });

const times = slotTimes(time('19:07:00'));
assert.equal(times.length, 12);
assert.equal(times[0], time('16:15:00'));
assert.equal(times.at(-1), moment);

const history = archiveStations({
  metadata: { stations: [station] },
  items: [sample(time('18:32:00'), 99), sample(time('18:59:00'), 10), sample(time('19:01:00'), 20)],
}, times);
const speed = atOrBefore(history, moment, 60_000);
assert.equal(speed.at, time('18:59:00'));
assert.equal(speed.points[0].v, 10);
assert.equal(atOrBefore(history, time('18:45:00'), 60_000), undefined);

const dir = { at: speed.at, points: [{ id: 'S1', v: 90 }] };
const wind = windPoints(speed, dir);
assert.equal(wind.length, 1);
assert.ok(Math.abs(wind[0].u + 5.144) < 1e-6, 'easterly wind blows west');
assert.deepEqual(windPoints(speed, { ...dir, at: time('19:03:00') }), []);

const box = { upperLeft: { latitude: 1.98, longitude: 103.34 }, lowerRight: { latitude: 0.72, longitude: 104.60 } };
const frame = (at, url) => ({ timestamp: new Date(at).toISOString(), image: { url } });
const radar = radarFrames({ boundaryBox: box, records: [frame(moment, 'https://example.org/now.png'), frame(time('18:50:00'), 'https://example.org/old.png')] });
assert.deepEqual(atOrBefore(radar, moment, 5 * 60_000).bounds, [[0.72, 103.34], [1.98, 104.60]]);
assert.equal(atOrBefore(radar, time('18:57:00'), 5 * 60_000), undefined);
assert.deepEqual(radarFrames({ boundaryBox: {}, records: [frame(moment, 'https://example.org/now.png')] }), []);
console.log('Weather data checks passed');

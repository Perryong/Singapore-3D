import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const project = fileURLToPath(new URL('../../', import.meta.url));
const server = spawn('python3', ['-u', '-m', 'http.server', '0', '--bind', '127.0.0.1'], {
  cwd: project, stdio: ['ignore', 'pipe', 'inherit'],
});
const [address] = await once(server.stdout, 'data');
const port = /port (\d+)/.exec(String(address))?.[1];
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a38sAAAAASUVORK5CYII=', 'base64');
const leaflet = createRequire(import.meta.url).resolve('leaflet/package.json').replace(/package\.json$/, 'dist/');
const validAt = '2026-11-28T19:06:00+08:00', nextAt = '2026-11-28T19:10:00+08:00';
const pastAt = '2026-11-28T16:30:00+08:00';
const stations = [
  { id: 'S1', name: 'West station', location: { latitude: 1.35, longitude: 103.8 } },
  { id: 'S2', name: 'East station', location: { latitude: 1.39, longitude: 104.0 } },
];
const values = { 'wind-speed': [4, 8], 'wind-direction': [45, 270], 'air-temperature': [29, 31], 'relative-humidity': [70, 85], rainfall: [0, 2] };
const radar = (timestamp, tag) => ({ timestamp, image: { url: `https://radar.example/${tag}.png` } });
const boundaryBox = { upperLeft: { latitude: 1.97854, longitude: 103.342685 }, lowerRight: { latitude: 0.719515, longitude: 104.602315 } };

let browser;
try {
  assert.ok(port, 'Weather test server did not start');
  browser = await chromium.launch(process.env.WEATHER_TEST_BROWSER === 'chrome' ? { channel: 'chrome' } : {});
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let windUpdate, archiveAvailable = false;

  await page.route('https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/**', route => {
    const file = new URL(route.request().url()).pathname.split('/').at(-1).replace('.min.', '.');
    return route.fulfill({ path: leaflet + file });
  });
  await page.route(/https:\/\/(www\.onemap\.gov\.sg|radar\.example)\//, route =>
    route.fulfill({ contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' }, body: png }));
  await page.route(/https:\/\/api(?:-open)?\.data\.gov\.sg\//, route => {
    const url = new URL(route.request().url());
    const key = url.pathname.split('/').at(-1);
    const send = (json, status = 200) => route.fulfill({ status, json, headers: { 'Access-Control-Allow-Origin': '*' } });
    if (key === '70km') {
      const records = url.searchParams.has('date') ? [radar(pastAt, 'past')] : [radar(validAt, 'live')];
      return send({ code: 0, data: { boundaryBox, records } });
    }
    const sample = values[key];
    if (!sample) return send({ code: 404 }, 404);
    if (url.hostname === 'api.data.gov.sg') {
      if (key === 'relative-humidity' && !archiveAvailable) return send({ message: 'Temporary outage' }, 500);
      const times = key === 'air-temperature' ? [pastAt] : ['2026-11-28T16:15:00+08:00', pastAt];
      const items = times.map(timestamp => ({
        timestamp, readings: stations.map(({ id }, i) => ({ station_id: id, value: sample[i] })),
      }));
      return send({ metadata: { stations }, items });
    }
    if (key === 'relative-humidity') return send({ code: 500 }, 500);
    const timestamp = (windUpdate && key === 'wind-speed') || (windUpdate === 'both' && key === 'wind-direction') ? nextAt : validAt;
    return send({ code: 0, data: { stations, readings: [{
      timestamp, data: stations.map(({ id }, i) => ({ stationId: id, value: sample[i] })),
    }] } });
  });

  await page.clock.install({ time: new Date('2026-11-28T19:07:00+08:00') });
  await page.goto(`http://127.0.0.1:${port}/weather.html`);
  const button = key => page.locator(`[data-layer=${key}]`);
  const status = page.locator('#status');
  const legend = page.locator('#legend');
  const field = page.locator('.leaflet-wxField-pane img');
  const radarImage = page.locator('.leaflet-wxRain-pane img');
  const windCanvas = page.locator('#trails');
  const scrub = page.getByRole('slider', { name: 'Moment to show' });

  await page.getByRole('button', { name: 'Humidity unavailable' }).waitFor();
  assert.match(await status.textContent(), /Live.*7:06 pm SGT/);
  assert.match(await radarImage.getAttribute('src'), /live\.png$/);
  assert.equal(await button('wind').getAttribute('aria-pressed'), 'true');
  const firstTrail = await windCanvas.evaluate(canvas => canvas.toDataURL());
  await page.waitForFunction(first => document.querySelector('#trails').toDataURL() !== first, firstTrail);
  assert.equal(await page.locator('#rail').evaluate(el => getComputedStyle(el).flexDirection), 'row');
  assert.equal(await page.locator('#rail').evaluate(el => getComputedStyle(el).overflowX), 'auto');

  await button('temp').click();
  assert.match(await legend.textContent(), /°C/);
  assert.equal(await field.isVisible(), true);
  assert.equal(await button('wind').getAttribute('aria-pressed'), 'true');
  await button('hum').click();
  assert.match(await legend.textContent(), /%/);
  assert.equal(await field.isVisible(), false);
  await button('temp').click();

  await page.locator('#map').click({ position: { x: 155, y: 420 } });
  assert.match(await page.getByRole('complementary').textContent(), /Weather here/);
  assert.match(await page.locator('[data-reading=temp]').textContent(), /°C.*estimate/);
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('complementary').isVisible(), false);
  await page.getByRole('button', { name: /West station: 29 °C/ }).press('Enter');
  assert.equal(await page.locator('[data-reading=temp]').textContent(), '29.0 °C');
  await page.getByRole('button', { name: 'Close weather details' }).click();

  await scrub.focus();
  await page.keyboard.press('Home');
  await page.waitForFunction(() => /Replay.*4:15 pm SGT.*gaps/.test(document.querySelector('#status').textContent));
  assert.equal(await field.isVisible(), false);
  assert.equal(await radarImage.isVisible(), false);
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => /Replay.*4:30 pm SGT/.test(document.querySelector('#status').textContent));
  assert.equal(await field.isVisible(), true);
  assert.match(await button('temp').getAttribute('title'), /observed 4:30 pm SGT/);
  assert.match(await radarImage.getAttribute('src'), /^blob:/);
  await button('hum').click();
  assert.equal(await field.isVisible(), false);
  assert.match(await button('hum').textContent(), /unavailable/);
  await page.getByRole('button', { name: 'Back to now' }).click();
  assert.equal(await scrub.getAttribute('aria-valuetext'), 'Now, live');

  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#scrub').value === '1');
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  assert.match(await status.textContent(), /^Replay/);
  await page.getByRole('button', { name: 'Back to now' }).click();

  windUpdate = 'speed';
  archiveAvailable = true;
  await page.clock.fastForward(305_000);
  await page.getByRole('button', { name: 'Wind delayed' }).waitFor();
  assert.match(await button('wind').getAttribute('title'), /observed 7:06 pm SGT/);
  windUpdate = 'both';
  await page.clock.fastForward(65_000);
  await page.waitForFunction(() => /Live.*7:10 pm SGT/.test(document.querySelector('#status').textContent));
  assert.match(await button('wind').getAttribute('title'), /observed 7:10 pm SGT/);
  assert.match(await button('hum').textContent(), /unavailable/);
  assert.equal(await radarImage.isVisible(), true);
  await scrub.focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => /observed 4:30 pm SGT/.test(document.querySelector('[data-layer=hum]').title));
  assert.equal(await field.isVisible(), true);
  assert.deepEqual(errors, []);
  console.log('Weather browser checks passed');
} finally {
  await browser?.close();
  server.kill();
}

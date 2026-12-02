'use strict';
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs/promises');
const http = require('node:http');
let piFixture;
const base = 'http://127.0.0.1:4318';
const server = spawn(process.execPath, ['server.cjs'], { cwd: __dirname, env: { ...process.env, PORT: '4318' }, stdio: 'pipe' });
let browser;
async function waitForServer() {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base)).ok) return; } catch {} await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error('Test server did not start');
}
(async () => {
  await waitForServer();
  const options = { headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] };
  if (process.env.BROWSER_PATH) options.executablePath = process.env.BROWSER_PATH;
  browser = await chromium.launch(options);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1150 }, permissions: ['camera'] });
  const page = await context.newPage(); const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let bridge;
  await page.routeWebSocket(/.*/, ws => { bridge = ws; });
  const tab = async view => { await page.locator(`.rail-link[data-view="${view}"]`).click(); await page.waitForFunction(v => !document.getElementById('view-' + v).hidden, view); };
  await page.goto(base);
  assert.equal(await page.locator('#maxRange-boom').getAttribute('max'), '15');
  assert.equal(await page.locator('#obstacle').getAttribute('max'), '15');
  // The dashboard holds only cameras, map, warning light, and activity; settings and demo controls live on their own tabs.
  for (const id of ['#cameraGrid', '#proximityMap', '#lightCard', '#buzzCard', '#log']) assert.equal(await page.locator(id).isVisible(), true, id);
  for (const id of ['#fullTone-all', '#volume', '#lightSensor', '#applyLight', '#connectBuzz', '#obstacle', '#demoSensor']) assert.equal(await page.locator(id).isVisible(), false, id);
  assert.equal(await page.locator('.rail-link[data-view="dashboard"]').getAttribute('aria-current'), 'page');
  await tab('settings');
  assert.equal(page.url(), base + '/#settings');
  for (const id of ['#fullTone-all', '#volume', '#lightSensor', '#applyLight', '#connectBuzz', '#testBuzz', '#settingsMap svg']) assert.equal(await page.locator(id).isVisible(), true, id);
  assert.equal(await page.locator('#cameraGrid').isVisible(), false);
  await tab('demo');
  for (const id of ['#obstacle', '#demoSensor', '#resetDemo', '#demoView', '#demoMap svg']) assert.equal(await page.locator(id).isVisible(), true, id);
  await page.evaluate(() => localStorage.setItem('surround-settings-v2', JSON.stringify({ boom: { maxRange: 10, fullTone: 1 } })));
  await page.evaluate(() => { location.hash = 'settings'; });
  await page.reload();
  assert.equal(await page.locator('#view-settings').isVisible(), true);
  assert.equal(await page.locator('#maxRange-boom').inputValue(), '15');
  assert.equal(await page.evaluate(() => sensors.boom.maxRange), 4.572);
  assert.equal(await page.locator('#maxRange-boom').isVisible(), false);
  assert.equal(await page.locator('#lightManualControls').isVisible(), false);
  await page.locator('#fullTone-all').fill('3');
  assert.equal(await page.evaluate(() => ids.every(id => Math.abs(sensors[id].fullTone - .9144) < 1e-9)), true);
  assert.match(await page.locator('#lightLinkedSummary').textContent(), /3.0 ft/);
  // Range strips redraw from the same settings: 3 ft of the 15 ft scale is 20%.
  await page.waitForFunction(() => Math.abs(parseFloat(document.getElementById('zoneTone-boom').style.width) - 20) < 1e-6);
  assert.equal(await page.locator('#lightTick-boom').isVisible(), true);
  assert.equal(await page.locator('#lightTick-rear').isVisible(), false);
  assert.match(await page.locator('#lightSummary').textContent(), /Boom arm sensor · flashes within 3.0 ft/);
  await page.locator('#lightManual').check();
  await page.locator('#lightDistance').fill('5');
  await page.locator('#fullTone-all').fill('4');
  assert.equal(await page.locator('#lightDistance').inputValue(), '5');
  await page.locator('#lightManual').uncheck();
  assert.match(await page.locator('#lightLinkedSummary').textContent(), /4.0 ft/);
  await page.locator('#maxRange-all').fill('10');
  await page.locator('#fullTone-all').fill('2');
  await page.locator('#sharedRanges').uncheck();
  await page.locator('#maxRange-boom').fill('10'); await page.locator('#fullTone-boom').fill('2');
  assert.equal(await page.title(), 'Awarely.ai · Telehandler');
  assert.equal(await page.locator('#camera-front').count(), 0);
  assert.equal(await page.locator('#sensorList input[type=range]').count(), 8);
  // Settings preview: moving the test obstacle updates the Demo controls, the strip marker, and the preview map.
  await page.locator('#previewSensor').selectOption('left');
  await page.locator('#previewObstacle').fill('6');
  assert.equal(await page.locator('#demoSensor').inputValue(), 'left');
  assert.equal(await page.locator('#obstacleValue').textContent(), '6.00 ft');
  await page.waitForFunction(() => Math.abs(parseFloat(document.getElementById('marker-left').style.left) - 40) < 1e-6);
  assert.equal(await page.locator('#settingsMap circle[fill^="hsl"]').count(), await page.locator('#mapPoints circle').count());
  // Dashboard popups summarize a panel and jump to its Settings section.
  await tab('dashboard');
  await page.locator('#camera-rear canvas').click();
  assert.equal(await page.locator('#quick').isVisible(), true);
  assert.equal(await page.locator('#quickTitle').textContent(), 'Rear');
  assert.match(await page.locator('#quickDetails').innerText(), /Max range\s+10.0 ft/);
  await page.locator('#quickGo').click();
  assert.equal(await page.locator('#quick').isVisible(), false);
  assert.equal(await page.locator('#view-settings').isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'sensor-rear');
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#sensor-rear').evaluate(row => row.classList.contains('flash')), true);
  await tab('dashboard');
  await page.locator('#lightAdjust').click();
  assert.equal(await page.locator('#quickTitle').textContent(), 'Warning light');
  await page.locator('#quickGo').click();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'settings-light');
  await tab('dashboard');
  await page.locator('#buzzAdjust').click();
  assert.equal(await page.locator('#quickTitle').textContent(), 'Driver buzz');
  await page.locator('#quickGo').click();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'settings-buzz');
  await tab('dashboard');
  await page.locator('#proximityMap').click();
  assert.equal(await page.locator('#quickTitle').textContent(), 'Alert distances');
  await page.getByRole('button', { name: 'Close settings summary' }).click();
  await page.locator('#map-left').click();
  assert.equal(await page.locator('#quickTitle').textContent(), 'Left');
  await page.locator('#quickExtra').click();
  assert.equal(await page.locator('#devices').isVisible(), true);
  assert.equal(await page.locator('#quick').isVisible(), false);
  await page.getByRole('button', { name: 'Close device setup' }).click();
  await page.locator('#single').click(); assert.equal(await page.locator('.camera:visible').count(), 1); assert.equal(await page.locator('#camera-boom').isVisible(), true);
  await page.locator('#multi').click(); assert.equal(await page.locator('.camera:visible').count(), 4);
  // Dashboard cards without a camera show a plain "Connect a camera" placeholder, never a simulated obstacle.
  for (const id of ['boom', 'rear', 'left', 'right']) assert.equal(await page.locator('#camera-' + id + ' canvas').getAttribute('aria-label'), (id === 'boom' ? 'Boom arm' : id[0].toUpperCase() + id.slice(1)) + ' camera not connected');
  assert.doesNotMatch(await page.locator('#view-dashboard').innerText(), /demo|simulat|illustrat/i);
  assert.doesNotMatch(await page.locator('#view-settings').innerText(), /demo|simulat|illustrat/i);
  // Verify the Demo tab's rendered camera size, displayed distance, and metric map agree on every side.
  await tab('demo');
  for (const id of ['boom', 'rear', 'left', 'right']) {
    await page.locator('#demoSensor').selectOption(id);
    await page.locator('#obstacle').fill('15');
    const renderedWidth = () => page.evaluate(() => {
      const canvas = document.getElementById('demoView');
      const pixels = canvas.getContext('2d').getImageData(0, 185, canvas.width, 1).data;
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i] === 127 && pixels[i + 1] === 140 && pixels[i + 2] === 109) count++;
      return count;
    });
    const farWidth = await renderedWidth();
    await page.locator('#obstacle').fill('2');
    assert.ok(await renderedWidth() > farWidth * 4);
    assert.ok((await page.locator('#demoView').getAttribute('aria-label')).includes('2.00 feet'));
    assert.equal(await page.locator('#map-' + id + ' strong').innerText(), '2.00 ft');
    const nearestMapReturn = await page.evaluate(sensor => {
      const pose = L.DEMO_POSES[sensor];
      return Math.min(...[...document.querySelectorAll('#mapPoints circle')].filter(p => p.dataset.sources.split(',').includes(sensor)).map(p => Math.hypot(Number(p.getAttribute('cx')) - pose.x_m, -Number(p.getAttribute('cy')) - pose.y_m)));
    }, id);
    assert.ok(Math.abs(nearestMapReturn - 0.6096) < 0.001);
  }
  for (const id of ['boom', 'rear', 'left', 'right']) { await page.locator('#demoSensor').selectOption(id); await page.locator('#obstacle').fill('9'); }
  await page.locator('#demoSensor').selectOption('rear');
  await page.locator('#obstacle').fill('2.5');
  const far = await page.evaluate(() => L.alertProfile(sensors.rear.distance, sensors.rear));
  await page.locator('#audio').click();
  assert.equal(await page.locator('#soundStatus').innerText(), 'ENABLED');
  await page.locator('#obstacle').fill('1.5');
  const near = await page.evaluate(() => audio.profile);
  assert.ok(near.frequencyHz > far.frequencyHz); assert.ok(near.periodSeconds < far.periodSeconds);
  await page.locator('#obstacle').fill('0.1');
  assert.equal(await page.evaluate(() => audio.profile.continuous), true);
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => audio.context.state), 'running');
  await page.locator('#audio').click(); await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => audio.profile), null);
  const renderedAudio = await page.evaluate(async () => {
    async function render(mute) {
      const offline = new OfflineAudioContext(1, 48000 / 2, 48000);
      const engine = new ProximityAudio();
      // The real Windows test environment has no output device; render its actual envelope offline.
      engine.context = { currentTime: 0, state: 'running' };
      engine.oscillator = offline.createOscillator(); engine.gain = offline.createGain(); engine.gain.gain.value = 0;
      engine.oscillator.connect(engine.gain); engine.gain.connect(offline.destination); engine.oscillator.start();
      engine.setProfile(L.alertProfile(0.1, { maxRange: 3, fullTone: 0.5 })); engine.tick();
      if (mute) engine.stop();
      const rendered = await offline.startRendering(), values = rendered.getChannelData(0).slice(12000);
      return Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length);
    }
    return { active: await render(false), muted: await render(true) };
  });
  assert.ok(renderedAudio.active > 0.01); assert.ok(renderedAudio.muted < 0.00001);
  await tab('settings');
  await page.locator('#maxRange-rear').fill('4'); await page.locator('#fullTone-rear').fill('1');
  await page.reload(); assert.equal(await page.locator('#maxRange-rear').inputValue(), '4'); assert.equal(await page.locator('#fullTone-rear').inputValue(), '1');
  await page.locator('#maxRange-rear').fill('1'); assert.ok(Number(await page.locator('#fullTone-rear').inputValue()) < 1);
  await page.locator('#fullTone-rear').fill('2'); assert.ok(Number(await page.locator('#maxRange-rear').inputValue()) > 2);
  await page.locator('#settingsButton').click();
  await page.locator('#connect-boom').click(); await page.waitForFunction(() => document.getElementById('cameraCount').textContent === '1 connected');
  await page.locator('#remove-boom').click(); assert.equal(await page.locator('#cameraCount').innerText(), '0 connected');
  await page.locator('#sensorUrl').fill('ws://localhost:8765'); await page.locator('#connectSensors').click();
  await page.waitForFunction(() => document.getElementById('connectionStatus').textContent.includes('Waiting'));
  assert.equal(await page.locator('#mapPoints circle').count(), 0);
  const send = message => bridge.send(JSON.stringify(message));
  send({ type: 'frame', measurements: [
    { sensor: 'boom', points: [{ distance_m: 1, bearing_deg: 0 }], pose: { x_m: 0.03, y_m: 0, yaw_deg: 0 } },
    { sensor: 'right', points: [{ distance_m: 1, bearing_deg: 0 }], pose: { x_m: 0.06, y_m: 0, yaw_deg: 0 } },
    { sensor: 'left', distance_m: 1.7 },
    { sensor: 'rear', distance_m: 2, pose: { x_m: 0, y_m: -2.2, yaw_deg: 180 } }
  ] });
  await page.waitForFunction(() => document.querySelector('[data-sources="boom,right"]'));
  assert.equal(await page.locator('#mapPoints circle').count(), 2);
  assert.equal(await page.locator('#map-boom strong').innerText(), '3.28 ft');
  assert.ok((await page.locator('#mapSummary').innerText()).includes('Unplaced: Left'));
  assert.equal(await page.locator('#obstacle').isDisabled(), true);
  send({ sensor: 'boom', distance_m: 1, pose: { x_m: 0.03, y_m: 4, yaw_deg: 0 } });
  await page.waitForFunction(() => document.querySelector('[data-sources="boom"]')?.getAttribute('cy') === '-5');
  send({ sensor: 'rear', distance_m: 'bad' });
  await page.waitForFunction(() => document.getElementById('connectionStatus').textContent.includes('Ignored'));
  await page.waitForFunction(() => document.getElementById('sensor-boom').classList.contains('stale'), {}, { timeout: 5000 });
  assert.equal(await page.locator('#mapPoints circle').count(), 0);
  send({ sensor: 'boom', distance_m: 0.2 });
  await page.waitForFunction(() => document.getElementById('sensor-boom').classList.contains('close'));
  bridge.close(); await page.waitForFunction(() => document.getElementById('sensor-boom').classList.contains('stale'));
  // Exercise the authenticated Pi connector over real local HTTP, with simulated hardware samples.
  const fixtureKey = 'fixture-key-for-browser-tests-only';
  let piSequence = 0, piFrozen = false, piRange = 'valid', piFusion = null;
  piFixture = http.createServer((request, response) => {
    const origin = request.headers.origin;
    const headers = { 'Cache-Control': 'no-store' };
    if (origin === base) headers['Access-Control-Allow-Origin'] = origin;
    if (request.method === 'OPTIONS') { response.writeHead(204, { ...headers, 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization' }); response.end(); return; }
    const url = new URL(request.url, 'http://localhost');
    if (request.headers.authorization !== 'Bearer ' + fixtureKey && url.searchParams.get('key') !== fixtureKey) { response.writeHead(401, { ...headers, 'Content-Type': 'application/json' }); response.end('{}'); return; }
    if (url.pathname === '/video.mjpg') {
      response.writeHead(200, { ...headers, 'Content-Type': 'image/png' });
      response.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jlp0AAAAASUVORK5CYII=', 'base64')); return;
    }
    if (!piFrozen) piSequence++;
    response.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ready: true, sequence: piSequence, age_ms: 0, sensor: 'boom', distance_m: piRange === 'valid' ? 1.25 : null, range_status: piRange, sensor_max_m: 4, pose: { x_m: .45, y_m: 3.1, yaw_deg: 0 }, detections: { people: [[0,0,20,40], [20,0,20,40]], new_object: true }, camera: { width: 640, height: 480 }, ...(piFusion || {}) }));
  });
  await new Promise(resolve => piFixture.listen(0, '127.0.0.1', resolve));
  const piBase = 'http://127.0.0.1:' + piFixture.address().port;
  await page.locator('#piUrl').fill(piBase); await page.locator('#piKey').fill('incorrect-fixture-key-for-test'); await page.locator('#connectPi').click();
  await page.waitForFunction(() => document.getElementById('piStatus').textContent.includes('key rejected'));
  await page.locator('#piKey').fill(fixtureKey); await page.locator('#connectPi').click();
  await page.waitForFunction(() => document.getElementById('map-boom').querySelector('strong').textContent === '4.10 ft');
  await page.waitForFunction(() => document.getElementById('cameraCount').textContent === '1 connected');
  assert.ok((await page.locator('#hardware-boom').innerText()).includes('2 people detected'));
  assert.ok((await page.locator('#hardware-boom').innerText()).includes('NEW OBJECT'));
  assert.ok((await page.locator('#hardware-boom').innerText()).includes('13.12 ft'));
  assert.equal(await page.evaluate(key => JSON.stringify(localStorage).includes(key), fixtureKey), false);
  await page.getByRole('button', { name: 'Close device setup' }).click();
  await page.locator('#audio').click();
  assert.equal(await page.evaluate(() => audio.profile.sensor), 'boom');
  piRange = 'at_limit';
  await page.waitForFunction(() => document.getElementById('status-boom').textContent.includes('AT SENSOR LIMIT'));
  assert.equal(await page.evaluate(() => audio.profile), null);
  assert.equal(await page.locator('#mapPoints circle').count(), 0);
  piRange = 'valid'; await page.waitForFunction(() => document.getElementById('map-boom').querySelector('strong').textContent === '4.10 ft');
  piFrozen = true;
  await page.waitForFunction(() => document.getElementById('sensor-boom').classList.contains('stale'), {}, { timeout: 5000 });
  await page.waitForFunction(() => document.getElementById('camera-boom').classList.contains('stale-video'), {}, { timeout: 5000 });
  assert.equal(await page.evaluate(() => audio.profile), null);
  piFrozen = false;
  await page.waitForFunction(() => document.getElementById('map-boom').querySelector('strong').textContent === '4.10 ft');
  // Ultrasonic + laser: the average is shown, hovering shows each sensor, and a disagreement warns.
  const both = (ultrasonic, tof, extra) => ({ source: 'ultrasonic+tof', mismatch_threshold_m: 0.3048, ...extra,
    sources: { ultrasonic: { distance_m: ultrasonic, range_status: 'valid', max_m: 4 }, tof: { distance_m: tof, range_status: 'valid', max_m: 4 } } });
  piFusion = both(1.25, 1.21, { distance_m: 1.23, average_m: 1.23, difference_m: 0.04, mismatch: false });
  await tab('dashboard');
  await page.waitForFunction(() => document.getElementById('map-boom').querySelector('strong').textContent === '4.04 ft');
  assert.equal(await page.locator('#mapTip-boom').isVisible(), false);
  await page.locator('#map-boom').hover();
  assert.equal(await page.locator('#mapTip-boom').isVisible(), true);
  const agreeTip = await page.locator('#mapTip-boom').innerText();
  assert.match(agreeTip, /Ultrasonic: 4\.10 ft/); assert.match(agreeTip, /Laser \(ToF\): 3\.97 ft/); assert.match(agreeTip, /average of both/);
  assert.equal(await page.locator('#mapWarn-boom').isVisible(), false);
  piFusion = both(2.0, 0.6, { distance_m: 0.6, average_m: 1.3, difference_m: 1.4, mismatch: true });
  await page.waitForFunction(() => !document.getElementById('mapWarn-boom').hidden);
  assert.equal(await page.locator('#map-boom strong').innerText(), '4.27 ft');
  assert.match(await page.locator('#mapTip-boom').innerText(), /disagree by more than 1\.0 ft/);
  assert.ok(Math.abs(await page.evaluate(() => sensors.boom.distance) - 0.6) < 1e-9); // alerts use the closer reading
  assert.match(await page.locator('#status-boom').textContent(), /SENSORS DISAGREE/);
  assert.match(await page.locator('#log').innerText(), /Boom arm: sensors disagree \(ultrasonic 6\.56 ft, laser 1\.97 ft\)/);
  // Touch screens have no hover: tapping the reading opens a popup with both sensors.
  await page.locator('#map-boom').click();
  assert.match(await page.locator('#quickDetails').innerText(), /Laser \(ToF\)\s+1\.97 ft/);
  assert.match(await page.locator('#quickNote').innerText(), /disagree/);
  await page.getByRole('button', { name: 'Close settings summary' }).click();
  piFusion = null;
  await page.waitForFunction(() => document.getElementById('map-boom').querySelector('strong').textContent === '4.10 ft');
  await page.waitForFunction(() => document.getElementById('mapWarn-boom').hidden);
  await tab('settings');
  await page.locator('#audio').click(); await page.locator('#settingsButton').click(); await page.locator('#disconnectPi').click();
  assert.equal(await page.locator('#cameraCount').innerText(), '0 connected');
  assert.equal(await page.locator('#mapPoints circle').count(), 0);
  await page.locator('#disconnectSensors').click(); await page.getByRole('button', { name: 'Close device setup' }).click();
  await page.locator('#maxRange-rear').fill('10'); await page.locator('#fullTone-rear').fill('2');
  const results = path.join(__dirname, 'test-results'); await fs.mkdir(results, { recursive: true });
  for (const view of ['dashboard', 'settings', 'demo']) { await tab(view); await page.screenshot({ path: path.join(results, view + '-desktop.png'), fullPage: true }); }
  await page.setViewportSize({ width: 390, height: 844 });
  // On phones the tab rail becomes a bottom bar; no tab may scroll sideways.
  for (const view of ['dashboard', 'settings', 'demo']) {
    await tab(view);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, view);
    await page.screenshot({ path: path.join(results, view + '-mobile.png'), fullPage: true });
  }
  assert.deepEqual(errors, []);
  console.log('Browser checks passed: dashboard/settings/demo tabs; popups to settings; range strips and preview maps; telehandler/boom layout; continuous pitch/rate and sustained audio; mute; two sliders and persistence; USB; multi-sensor fusion; moving boom; missing poses; stale/invalid readings; disconnect; demo recovery; authenticated Pi data/video; cm-to-ft display; detections; limit/no-data handling; frozen sequence expiry; mobile width.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { await browser?.close(); server.kill(); if (piFixture) await new Promise(resolve => piFixture.close(resolve)); });

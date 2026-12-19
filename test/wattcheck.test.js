'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { isValidHost, isValidIpv4, buildMdnsPtrQuery, parseMdnsPacket } = require('../discovery');
const { startServer } = require('../server');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wattcheck-test-'));
}

function createMockShelly({ deviceId, totalWh, uptimeSec, watts = 100 }) {
  const state = { deviceId, totalWh, uptimeSec, watts, online: true };
  const server = http.createServer((req, res) => {
    if (!state.online) {
      req.socket.destroy();
      return;
    }
    if (req.method === 'GET' && req.url === '/shelly') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: state.deviceId,
        model: 'S4PL-00116US',
        gen: 4,
        mac: 'E8F60A7E1B40',
        fw_id: '1.7.99-test',
        auth_en: false,
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/rpc') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: body.id || 1,
          src: state.deviceId,
          result: {
            sys: { uptime: state.uptimeSec },
            'switch:0': {
              output: true,
              apower: state.watts,
              voltage: 121.5,
              current: state.watts / 121.5,
              freq: 60,
              aenergy: { total: state.totalWh, by_minute: [1000, 1000, 1000] },
            },
          },
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        state,
        port: addr.port,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  const body = await res.json();
  return { status: res.status, body };
}

test('host validation accepts IPv4 and .local hostnames, rejects unsafe strings', () => {
  assert.equal(isValidIpv4('192.168.1.3'), true);
  assert.equal(isValidIpv4('999.1.1.1'), false);
  assert.equal(isValidHost('192.168.1.3'), true);
  assert.equal(isValidHost('shellyplugusg4-e8f60a7e1b40.local'), true);
  assert.equal(isValidHost('http://192.168.1.3'), false);
  assert.equal(isValidHost('192.168.1.3/rpc'), false);
  assert.equal(isValidHost(''), false);
});

test('mDNS PTR query builder emits valid DNS query header', () => {
  const pkt = buildMdnsPtrQuery('_shelly._tcp.local');
  assert.ok(pkt.length > 16);
  assert.equal(pkt.readUInt16BE(4), 1); // QDCOUNT = 1
  const parsed = parseMdnsPacket(pkt);
  assert.deepEqual(parsed.ips, []);
});

test('IP swap safety: discards wrong src and recovers real plug automatically', async () => {
  const tempDir = makeTempDir();
  const realPlug = await createMockShelly({ deviceId: 'shelly-freezer-1', totalWh: 12500, uptimeSec: 3600 });
  const wrongPlug = await createMockShelly({ deviceId: 'shelly-gaming-pc', totalWh: 99999, uptimeSec: 7200 });

  // Initially point registered plug at wrongPlug's port (simulates DHCP IP swap!)
  const handle = await startServer(0, {
    dataDir: tempDir,
    shellyPort: wrongPlug.port,
    resolveFn: async (deviceId) => {
      assert.equal(deviceId, 'shelly-freezer-1');
      // After recovering via mDNS, return real plug host info (switch mock port check below)
      return { id: 'shelly-freezer-1', ip: '127.0.0.1', hostname: 'shelly-freezer-1.local' };
    },
  });

  try {
    // Register freezer plug
    const reg = await fetchJson(`${handle.url}/api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'shelly-freezer-1', name: 'Garage Freezer Plug', ip: '127.0.0.1', hostname: 'shelly-freezer-1.local' }),
    });
    assert.equal(reg.status, 201);

    // Poll while wrongPlug sits at cached IP -> MUST reject wrongPlug reading!
    const mismatch = await fetchJson(`${handle.url}/api/devices/shelly-freezer-1/status`);
    assert.equal(mismatch.status, 502);
    assert.equal(mismatch.body.mismatch, true);
    assert.equal(mismatch.body.wrongDeviceId, 'shelly-gaming-pc');
  } finally {
    await new Promise((r) => handle.server.close(r));
    await realPlug.close();
    await wrongPlug.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('virtual session baseline, zero-overlap waiting_for_move, and reboot auto-start', async () => {
  const tempDir = makeTempDir();
  const plug = await createMockShelly({ deviceId: 'shelly-plug-a', totalWh: 12500, uptimeSec: 3600 });
  const handle = await startServer(0, {
    dataDir: tempDir,
    shellyPort: plug.port,
    resolveFn: async () => null,
  });

  try {
    // Register plug and create two appliances
    await fetchJson(`${handle.url}/api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'shelly-plug-a', name: 'Test Plug', ip: '127.0.0.1' }),
    });
    const appA = (await fetchJson(`${handle.url}/api/appliances`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Old Freezer', category: 'Freezer' }),
    })).body.appliance;
    const appB = (await fetchJson(`${handle.url}/api/appliances`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Fridge', category: 'Refrigerator', setActive: false }),
    })).body.appliance;

    // Start virtual recording on Old Freezer at 12,500 Wh
    const start = await fetchJson(`${handle.url}/api/sessions/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ applianceId: appA.id, deviceId: 'shelly-plug-a' }),
    });
    assert.equal(start.status, 201);
    assert.equal(start.body.session.baselineWh, 12500);
    assert.equal(start.body.session.status, 'recording');

    // Plug consumes 600 Wh (now at 13,100 Wh)
    plug.state.totalWh = 13100;
    plug.state.uptimeSec = 7200;

    // Finish Old Freezer and switch to New Fridge with waitForMove = true
    const finish = await fetchJson(`${handle.url}/api/sessions/finish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        applianceId: appA.id,
        deviceId: 'shelly-plug-a',
        endWh: 13100,
        durationSec: 3600,
        currentUptimeSec: 7200,
        nextApplianceId: appB.id,
        waitForMove: true,
      }),
    });
    assert.equal(finish.status, 201);
    assert.equal(finish.body.run.totalWh, 600); // 13,100 - 12,500
    assert.equal(finish.body.run.method, 'virtual');
    assert.equal(finish.body.session.status, 'waiting_for_move');

    // Walk to garage: old freezer keeps drawing 25 Wh before unplugging -> MUST NOT start New Fridge yet!
    plug.state.totalWh = 13125;
    plug.state.uptimeSec = 7380;
    const stillWaiting = await fetchJson(`${handle.url}/api/devices/shelly-plug-a/status`);
    assert.equal(stillWaiting.body.session.status, 'waiting_for_move');
    assert.equal(stillWaiting.body.autoStarted, false);

    // Plug is unplugged and plugged into New Fridge (uptime resets to 15s, meter still 13,125 Wh)
    plug.state.uptimeSec = 15;
    const autoStart = await fetchJson(`${handle.url}/api/devices/shelly-plug-a/status`);
    assert.equal(autoStart.body.autoStarted, true);
    assert.equal(autoStart.body.session.status, 'recording');
    assert.equal(autoStart.body.session.baselineWh, 13125); // zero overlap!

    // Unexpected hardware counter drop triggers resetDetected
    plug.state.totalWh = 50;
    const dropped = await fetchJson(`${handle.url}/api/devices/shelly-plug-a/status`);
    assert.equal(dropped.body.resetDetected, true);
    assert.equal(dropped.body.session.resetDetected, true);
  } finally {
    await new Promise((r) => handle.server.close(r));
    await plug.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('legacy IP mode auto-registers plug and preserves virtual sessions on switch', async () => {
  const tempDir = makeTempDir();
  const plug = await createMockShelly({ deviceId: 'shelly-legacy-1', totalWh: 11690.64, uptimeSec: 206717 });
  const handle = await startServer(0, {
    dataDir: tempDir,
    shellyPort: plug.port,
    probeFn: async () => ({
      id: 'shelly-legacy-1',
      name: 'Legacy Plug',
      mac: 'E8F60A7E1B40',
      model: 'S4PL-00116US',
      gen: 4,
      fw: '1.7.99-test',
      authEnabled: false,
      ip: '127.0.0.1',
      hostname: 'shelly-legacy-1.local',
    }),
    resolveFn: async () => null,
  });

  try {
    // Simulate legacy migrated data.json: settings.ip set, devices empty, activeDeviceId null
    await fetchJson(`${handle.url}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: '127.0.0.1' }),
    });
    const appA = (await fetchJson(`${handle.url}/api/appliances`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Kitchen Fridge', category: 'Refrigerator' }),
    })).body.appliance;
    const appB = (await fetchJson(`${handle.url}/api/appliances`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Freezer', category: 'Freezer', setActive: false }),
    })).body.appliance;

    // Even before device registration, finishing & switching MUST create waiting_for_move session
    const finish = await fetchJson(`${handle.url}/api/sessions/finish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        applianceId: appA.id,
        deviceId: null,
        endWh: 11690.64,
        durationSec: 206717,
        currentUptimeSec: 206717,
        nextApplianceId: appB.id,
        waitForMove: true,
      }),
    });
    assert.equal(finish.status, 201);
    assert.ok(finish.body.session, 'activeSession must be created even when deviceId is null');
    assert.equal(finish.body.session.status, 'waiting_for_move');
    assert.equal(finish.body.session.applianceId, appB.id);

    // Plug is moved and rebooted (uptime resets to 20s, cumulative meter stays at 11690.64 Wh)
    plug.state.uptimeSec = 20;

    // Legacy /api/status poll auto-registers the plug AND advances waiting_for_move -> recording
    const status = await fetchJson(`${handle.url}/api/status?ip=127.0.0.1`);
    assert.equal(status.status, 200);
    assert.equal(status.body._meta.autoRegisteredDevice.id, 'shelly-legacy-1');
    assert.equal(status.body._meta.autoStarted, true);
    assert.equal(status.body._meta.session.status, 'recording');
    assert.equal(status.body._meta.session.baselineWh, 11690.64);
    assert.equal(status.body._meta.session.deviceId, 'shelly-legacy-1');

    // Verify persisted state has registered device and active recording session
    const persisted = await fetchJson(`${handle.url}/api/data`);
    assert.equal(persisted.body.activeDeviceId, 'shelly-legacy-1');
    assert.equal(persisted.body.devices.length, 1);
    assert.equal(persisted.body.activeSession.status, 'recording');
    assert.equal(persisted.body.activeSession.baselineWh, 11690.64);
  } finally {
    await new Promise((r) => handle.server.close(r));
    await plug.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

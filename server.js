/**
 * Local zero-dependency proxy server for WattCheck.
 * Serves index.html, discovers Shelly Gen2+ plugs via mDNS / .local,
 * verifies every reading by Shelly device ID (src), manages zero-overlap
 * virtual recording sessions, and persists data locally in data.json.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const {
  isValidHost,
  isValidIpv4,
  probeDevice,
  discoverPlugs,
  resolveByDeviceId,
} = require('./discovery');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 3456;
const SHELLY_TIMEOUT_MS = 5000;
const INDEX_PATH = path.join(__dirname, 'index.html');

const DEFAULT_DATA = {
  activeApplianceId: null,
  activeDeviceId: null,
  activeSession: null,
  settings: {
    ip: '',
    ratePerKwh: 0.15,
    demandRatePerKw: 0,
    generatorWatts: 4000,
    batteryWh: 4096,
  },
  devices: [],
  appliances: [],
};

let rpcCounter = 1;

/** Creates a short unique ID with an optional prefix. */
function makeId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Normalizes remoteAddress (e.g. ::ffff:192.168.1.3) to plain IPv4 if possible. */
function normalizeRemoteIp(addr, fallbackHost) {
  if (typeof addr === 'string') {
    const cleaned = addr.replace(/^::ffff:/i, '');
    if (isValidIpv4(cleaned)) return cleaned;
  }
  if (isValidIpv4(fallbackHost)) return fallbackHost;
  return '';
}

/** Sends a JSON response with appropriate headers. */
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** Parses a JSON request body up to 1 MB. */
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Creates a request handler bound to a specific data directory and optional
 * dependency overrides (for automated testing).
 */
function createAppServer(options = {}) {
  const dataDir = options.dataDir || process.env.WATTCHECK_DATA_DIR || __dirname;
  const dataPath = path.join(dataDir, 'data.json');
  const shellyPort = Number(options.shellyPort || 80);
  const shellyTimeoutMs = Number(options.shellyTimeoutMs || SHELLY_TIMEOUT_MS);
  const discoverFn = options.discoverFn || discoverPlugs;
  const probeFn = options.probeFn || probeDevice;
  const resolveFn = options.resolveFn || resolveByDeviceId;

  function ensureDataDir() {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
  }

  /** Reads persisted app state from disk, normalizing missing fields safely. */
  function readData() {
    try {
      if (!fs.existsSync(dataPath)) {
        return structuredClone(DEFAULT_DATA);
      }
      const raw = fs.readFileSync(dataPath, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        activeApplianceId: parsed.activeApplianceId ?? null,
        activeDeviceId: parsed.activeDeviceId ?? null,
        activeSession: parsed.activeSession && typeof parsed.activeSession === 'object'
          ? parsed.activeSession
          : null,
        settings: {
          ip: typeof parsed.settings?.ip === 'string' ? parsed.settings.ip.trim() : '',
          ratePerKwh: Number.isFinite(Number(parsed.settings?.ratePerKwh))
            ? Number(parsed.settings.ratePerKwh)
            : 0.15,
          demandRatePerKw: Number.isFinite(Number(parsed.settings?.demandRatePerKw))
            ? Number(parsed.settings.demandRatePerKw)
            : 0,
          generatorWatts: Number.isFinite(Number(parsed.settings?.generatorWatts)) && Number(parsed.settings.generatorWatts) > 0
            ? Number(parsed.settings.generatorWatts)
            : 4000,
          batteryWh: Number.isFinite(Number(parsed.settings?.batteryWh)) && Number(parsed.settings.batteryWh) > 0
            ? Number(parsed.settings.batteryWh)
            : 4096,
        },
        devices: Array.isArray(parsed.devices) ? parsed.devices : [],
        appliances: Array.isArray(parsed.appliances) ? parsed.appliances : [],
      };
    } catch (err) {
      console.error('Failed to read data.json:', err.message);
      return structuredClone(DEFAULT_DATA);
    }
  }

  /** Persists app state atomically-enough to disk. */
  function writeData(data) {
    ensureDataDir();
    fs.writeFileSync(dataPath, JSON.stringify(data, null, 2), 'utf8');
  }

  /** Performs a timeout-bounded HTTP request to a local Shelly plug. */
  function shellyRequest(host, method, targetPath, payload) {
    return new Promise((resolve, reject) => {
      const body = payload ? JSON.stringify(payload) : null;
      const req = http.request(
        {
          hostname: host,
          port: shellyPort,
          path: targetPath,
          method,
          timeout: shellyTimeoutMs,
          headers: body
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
              }
            : {},
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            try {
              resolve({
                status: res.statusCode || 200,
                data: JSON.parse(text),
                remoteAddress: normalizeRemoteIp(res.socket?.remoteAddress, host),
              });
            } catch {
              reject(new Error(`Unexpected non-JSON response from Shelly (${res.statusCode})`));
            }
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Connection to http://${host} timed out`));
      });
      req.on('error', reject);

      if (body) req.write(body);
      req.end();
    });
  }

  /** Calls POST /rpc Shelly.GetStatus so src (device ID) and result arrive together. */
  async function fetchRpcStatus(host) {
    const reqId = rpcCounter++;
    const rpcRes = await shellyRequest(host, 'POST', '/rpc', {
      id: reqId,
      method: 'Shelly.GetStatus',
    });

    if (rpcRes.status === 200 && rpcRes.data && rpcRes.data.result) {
      return {
        ok: true,
        src: rpcRes.data.src ? String(rpcRes.data.src) : '',
        status: rpcRes.data.result,
        remoteAddress: rpcRes.remoteAddress,
      };
    }

    // Fallback for older firmware / mock servers that only expose GET /rpc/Shelly.GetStatus
    const errMsg = rpcRes.data?.error?.message || `Unexpected RPC status (${rpcRes.status})`;
    throw new Error(errMsg);
  }

  /** Updates activeSession state based on a newly verified plug status reading. */
  function advanceActiveSession(data, deviceId, rpcStatus) {
    const session = data.activeSession;
    if (!session) return { sessionChanged: false, autoStarted: false, resetDetected: false };
    if (session.deviceId && deviceId && session.deviceId !== deviceId) {
      return { sessionChanged: false, autoStarted: false, resetDetected: false };
    }
    if (!session.deviceId && deviceId) {
      session.deviceId = deviceId;
    }

    const sw = rpcStatus['switch:0'] || {};
    const sys = rpcStatus.sys || {};
    const currentWh = Number(sw.aenergy?.total);
    const currentUptime = Number(sys.uptime || 0);
    const nowIso = new Date().toISOString();
    if (!Number.isFinite(currentWh)) {
      return { sessionChanged: false, autoStarted: false, resetDetected: false };
    }

    let sessionChanged = false;
    let autoStarted = false;
    let resetDetected = false;

    if (session.status === 'waiting_for_move') {
      const prevUptime = Number(session.lastUptimeSec);
      const wentOffline = Boolean(session.wentOfflineAt);
      const rebooted = Number.isFinite(prevUptime) && prevUptime > 0 && currentUptime < prevUptime;

      if (wentOffline || rebooted) {
        session.status = 'recording';
        session.startedAt = nowIso;
        session.baselineWh = currentWh;
        session.baselineUptimeSec = currentUptime;
        session.lastWh = currentWh;
        session.lastUptimeSec = currentUptime;
        session.lastSeenAt = nowIso;
        session.resetDetected = false;
        session.autoStartedReason = wentOffline ? 'reconnected' : 'rebooted';
        delete session.wentOfflineAt;
        sessionChanged = true;
        autoStarted = true;
      } else if (session.lastUptimeSec !== currentUptime) {
        session.lastUptimeSec = currentUptime;
        session.lastSeenAt = nowIso;
        sessionChanged = true;
      }
      return { sessionChanged, autoStarted, resetDetected };
    }

    // Active recording: detect unexpected counter drop (hardware reset / factory reset)
    if (Number.isFinite(session.lastWh) && currentWh < session.lastWh) {
      session.resetDetected = true;
      resetDetected = true;
      sessionChanged = true;
    } else if (Number.isFinite(session.baselineWh) && currentWh < session.baselineWh) {
      session.resetDetected = true;
      resetDetected = true;
      sessionChanged = true;
    }

    if (session.lastWh !== currentWh || session.lastUptimeSec !== currentUptime) {
      session.lastWh = currentWh;
      session.lastUptimeSec = currentUptime;
      session.lastSeenAt = nowIso;
      if (session.wentOfflineAt) delete session.wentOfflineAt;
      sessionChanged = true;
    }

    return { sessionChanged, autoStarted, resetDetected };
  }

  /**
   * Reads status from a registered device with strict device ID verification.
   * On mismatch or unreachable host, tries .local hostname and mDNS recovery.
   */
  async function fetchVerifiedDeviceStatus(deviceId) {
    const data = readData();
    const device = data.devices.find((d) => d.id === deviceId);
    if (!device) {
      return { httpStatus: 404, body: { error: 'Registered plug not found.' } };
    }

    const previousHost = device.lastIp || device.hostname || `${device.id}.local`;
    let mismatchHost = null;
    let mismatchSrc = null;

    // 1. Try cached IP / hostname first
    if (previousHost && isValidHost(previousHost)) {
      try {
        const res = await fetchRpcStatus(previousHost);
        if (!res.src || res.src === device.id) {
          const currentIp = res.remoteAddress || device.lastIp || '';
          const ipChanged = Boolean(currentIp && device.lastIp && currentIp !== device.lastIp);
          if (currentIp) device.lastIp = currentIp;
          device.lastSeen = new Date().toISOString();
          if (data.activeDeviceId === device.id && currentIp) {
            data.settings.ip = currentIp;
          }
          const sessionInfo = advanceActiveSession(data, device.id, res.status);
          writeData(data);

          return {
            httpStatus: 200,
            body: {
              verified: Boolean(res.src === device.id),
              recovered: false,
              ipChanged,
              previousIp: ipChanged ? previousHost : null,
              currentIp: device.lastIp || previousHost,
              deviceId: device.id,
              status: res.status,
              session: data.activeSession,
              autoStarted: sessionInfo.autoStarted,
              resetDetected: sessionInfo.resetDetected,
              offline: false,
            },
          };
        }
        // Wrong plug answered on this address! Discard reading and recover.
        mismatchHost = previousHost;
        mismatchSrc = res.src;
      } catch {
        // Unreachable — proceed to recovery
      }
    }

    // 2. Recover via .local hostname -> mDNS browse
    let recoveredInfo = null;
    try {
      recoveredInfo = await resolveFn(device.id, device.hostname);
    } catch {
      recoveredInfo = null;
    }

    if (recoveredInfo && recoveredInfo.id === device.id) {
      const targetHost = recoveredInfo.ip || recoveredInfo.hostname;
      if (targetHost && isValidHost(targetHost)) {
        try {
          const retry = await fetchRpcStatus(targetHost);
          if (retry.src === device.id || !retry.src) {
            const oldIp = device.lastIp || previousHost;
            const newIp = retry.remoteAddress || recoveredInfo.ip || targetHost;
            if (newIp) device.lastIp = newIp;
            if (recoveredInfo.hostname) device.hostname = recoveredInfo.hostname;
            if (recoveredInfo.fw) device.fw = recoveredInfo.fw;
            if (recoveredInfo.mac) device.mac = recoveredInfo.mac;
            device.lastSeen = new Date().toISOString();
            if (data.activeDeviceId === device.id && newIp) {
              data.settings.ip = newIp;
            }
            const sessionInfo = advanceActiveSession(data, device.id, retry.status);
            writeData(data);

            return {
              httpStatus: 200,
              body: {
                verified: true,
                recovered: true,
                ipChanged: Boolean(oldIp && newIp && oldIp !== newIp),
                previousIp: oldIp || null,
                currentIp: newIp,
                discardedMismatch: mismatchSrc
                  ? { host: mismatchHost, wrongDeviceId: mismatchSrc }
                  : null,
                deviceId: device.id,
                status: retry.status,
                session: data.activeSession,
                autoStarted: sessionInfo.autoStarted,
                resetDetected: sessionInfo.resetDetected,
                offline: false,
              },
            };
          }
        } catch {
          // Recovered host still failed RPC — fall through to offline
        }
      }
    }

    // 3. Mark waiting_for_move session as having gone offline so reconnect auto-starts baseline
    if (
      data.activeSession &&
      data.activeSession.deviceId === device.id &&
      data.activeSession.status === 'waiting_for_move' &&
      !data.activeSession.wentOfflineAt
    ) {
      data.activeSession.wentOfflineAt = new Date().toISOString();
      writeData(data);
    }

    const errorMessage = mismatchSrc
      ? `Address ${mismatchHost} now belongs to a different Shelly plug (${mismatchSrc}). Reading discarded to protect your history.`
      : `Could not reach "${device.name || device.id}". If it is unplugged or being moved, WattCheck will reconnect automatically.`;

    return {
      httpStatus: 502,
      body: {
        error: errorMessage,
        offline: true,
        mismatch: Boolean(mismatchSrc),
        wrongDeviceId: mismatchSrc,
        deviceId: device.id,
        session: data.activeSession,
      },
    };
  }

  /** Extracts and validates a host (IPv4 or hostname) from query string. */
  function getValidatedHost(urlObj) {
    const host = (urlObj.searchParams.get('ip') || urlObj.searchParams.get('host') || '').trim();
    return isValidHost(host) ? host : null;
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${HOST}:${DEFAULT_PORT}`);
    const pathname = urlObj.pathname;

    try {
      if (req.method === 'GET' && pathname === '/') {
        const html = fs.readFileSync(INDEX_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/discover') {
        const data = readData();
        const extraHosts = [];
        for (const d of data.devices) {
          if (d.lastIp) extraHosts.push(d.lastIp);
          if (d.hostname) extraHosts.push(d.hostname);
        }
        if (data.settings.ip) extraHosts.push(data.settings.ip);

        const found = await discoverFn({ timeoutMs: 2500, extraHosts });
        const registeredIds = new Set(data.devices.map((d) => d.id));
        const devices = found.map((d) => ({
          ...d,
          registered: registeredIds.has(d.id),
        }));
        sendJson(res, 200, { devices });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/devices') {
        const data = readData();
        sendJson(res, 200, {
          devices: data.devices,
          activeDeviceId: data.activeDeviceId,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/devices') {
        const body = await readRequestBody(req);
        const host = String(body.ip || body.host || '').trim();
        let info = null;

        if (body.id) {
          info = {
            id: String(body.id).trim(),
            name: body.name ? String(body.name).trim() : '',
            mac: body.mac ? String(body.mac).trim() : '',
            model: body.model ? String(body.model).trim() : '',
            gen: Number(body.gen || 0),
            fw: body.fw ? String(body.fw).trim() : '',
            authEnabled: Boolean(body.authEnabled),
            ip: isValidHost(host) ? host : '',
            hostname: body.hostname ? String(body.hostname).trim() : `${String(body.id).trim()}.local`,
          };
        } else {
          if (!isValidHost(host)) {
            sendJson(res, 400, { error: 'Enter a valid IP address or .local hostname.' });
            return;
          }
          try {
            info = await probeFn(host, 3000);
          } catch (err) {
            sendJson(res, 502, {
              error: `Could not reach a Shelly plug at ${host}. Check that it is plugged in and on the same Wi-Fi.`,
              details: err.message,
            });
            return;
          }
        }

        const data = readData();
        const existing = data.devices.find((d) => d.id === info.id);
        const nowIso = new Date().toISOString();

        let savedDevice;
        if (existing) {
          if (body.name && String(body.name).trim()) existing.name = String(body.name).trim();
          if (info.ip) existing.lastIp = info.ip;
          if (info.hostname) existing.hostname = info.hostname;
          if (info.mac) existing.mac = info.mac;
          if (info.model) existing.model = info.model;
          if (info.fw) existing.fw = info.fw;
          existing.authEnabled = Boolean(info.authEnabled);
          existing.lastSeen = nowIso;
          savedDevice = existing;
        } else {
          savedDevice = {
            id: info.id,
            name: (body.name && String(body.name).trim()) || info.name || info.id,
            mac: info.mac || '',
            model: info.model || '',
            gen: info.gen || 0,
            fw: info.fw || '',
            hostname: info.hostname || `${info.id}.local`,
            lastIp: info.ip || '',
            authEnabled: Boolean(info.authEnabled),
            lastSeen: nowIso,
            capabilities: { hasMeter: true },
          };
          data.devices.push(savedDevice);
        }

        if (body.setActive !== false) {
          data.activeDeviceId = savedDevice.id;
          if (savedDevice.lastIp) {
            data.settings.ip = savedDevice.lastIp;
          }
        }
        writeData(data);
        sendJson(res, existing ? 200 : 201, { device: savedDevice, data });
        return;
      }

      const deviceStatusMatch = /^\/api\/devices\/([^/]+)\/status$/.exec(pathname);
      if (req.method === 'GET' && deviceStatusMatch) {
        const deviceId = decodeURIComponent(deviceStatusMatch[1]);
        const result = await fetchVerifiedDeviceStatus(deviceId);
        sendJson(res, result.httpStatus, result.body);
        return;
      }

      const deviceDeleteMatch = /^\/api\/devices\/([^/]+)$/.exec(pathname);
      if (req.method === 'DELETE' && deviceDeleteMatch) {
        const deviceId = decodeURIComponent(deviceDeleteMatch[1]);
        const data = readData();
        const prevLen = data.devices.length;
        data.devices = data.devices.filter((d) => d.id !== deviceId);
        if (data.devices.length === prevLen) {
          sendJson(res, 404, { error: 'Plug not found.' });
          return;
        }
        if (data.activeDeviceId === deviceId) {
          data.activeDeviceId = data.devices[0]?.id || null;
        }
        if (data.activeSession && data.activeSession.deviceId === deviceId) {
          data.activeSession = null;
        }
        writeData(data);
        sendJson(res, 200, { data });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const host = getValidatedHost(urlObj);
        if (!host) {
          sendJson(res, 400, { error: 'No plug selected. Click "Find Plugs" or enter an IP / .local hostname.' });
          return;
        }
        try {
          const rpc = await fetchRpcStatus(host);
          const data = readData();
          let autoRegisteredDevice = null;
          let shouldWrite = false;

          // Seamlessly migrate legacy settings.ip users to a registered device by Shelly ID (src)
          if (!data.activeDeviceId && data.devices.length === 0 && rpc.src) {
            let probed = null;
            try {
              probed = await probeFn(host, 2000);
            } catch {
              probed = null;
            }
            const deviceId = String(probed?.id || rpc.src).trim();
            const currentIp = rpc.remoteAddress || probed?.ip || (isValidIpv4(host) ? host : '');
            autoRegisteredDevice = {
              id: deviceId,
              name: probed?.name || deviceId,
              mac: probed?.mac || rpc.status?.sys?.mac || '',
              model: probed?.model || '',
              gen: probed?.gen || 0,
              fw: probed?.fw || '',
              hostname: probed?.hostname || `${deviceId}.local`,
              lastIp: currentIp,
              authEnabled: Boolean(probed?.authEnabled),
              lastSeen: new Date().toISOString(),
              capabilities: { hasMeter: true },
            };
            data.devices.push(autoRegisteredDevice);
            data.activeDeviceId = deviceId;
            if (currentIp) data.settings.ip = currentIp;
            shouldWrite = true;
          }

          const effectiveDeviceId = autoRegisteredDevice?.id || rpc.src || data.activeDeviceId || null;
          const sessionInfo = advanceActiveSession(data, effectiveDeviceId, rpc.status);
          if (shouldWrite || sessionInfo.sessionChanged) {
            writeData(data);
          }

          sendJson(res, 200, {
            ...rpc.status,
            _meta: {
              src: rpc.src,
              remoteAddress: rpc.remoteAddress || host,
              verified: Boolean(rpc.src),
              autoRegisteredDevice,
              session: data.activeSession,
              autoStarted: sessionInfo.autoStarted,
              resetDetected: sessionInfo.resetDetected,
            },
          });
        } catch (err) {
          const data = readData();
          if (
            data.activeSession &&
            !data.activeSession.deviceId &&
            data.activeSession.status === 'waiting_for_move' &&
            !data.activeSession.wentOfflineAt
          ) {
            data.activeSession.wentOfflineAt = new Date().toISOString();
            writeData(data);
          }
          sendJson(res, 502, {
            error: `Could not reach Shelly plug at http://${host}. Make sure it is plugged in and on the same Wi-Fi.`,
            details: err.message,
          });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sessions/start') {
        const body = await readRequestBody(req);
        const data = readData();
        const applianceId = body.applianceId || data.activeApplianceId;
        let deviceId = body.deviceId || data.activeDeviceId || null;

        if (!applianceId || !data.appliances.some((a) => a.id === applianceId)) {
          sendJson(res, 400, { error: 'Select or add an appliance first.' });
          return;
        }

        const hasRegisteredDevice = Boolean(deviceId && data.devices.some((d) => d.id === deviceId));
        const fallbackHost = isValidHost(data.settings?.ip) ? data.settings.ip : '';
        if (!hasRegisteredDevice && !fallbackHost && !Number.isFinite(Number(body.baselineWh))) {
          sendJson(res, 400, { error: 'Select or register a Shelly plug first.' });
          return;
        }

        let device = hasRegisteredDevice ? data.devices.find((d) => d.id === deviceId) : null;
        let baselineWh = Number(body.baselineWh);
        let baselineUptimeSec = Number(body.baselineUptimeSec);

        if (!Number.isFinite(baselineWh)) {
          if (device) {
            const statusResult = await fetchVerifiedDeviceStatus(device.id);
            if (statusResult.httpStatus !== 200) {
              sendJson(res, 502, { error: statusResult.body.error || 'Could not reach plug to start recording.' });
              return;
            }
            const sw = statusResult.body.status['switch:0'] || {};
            const sys = statusResult.body.status.sys || {};
            baselineWh = Number(sw.aenergy?.total || 0);
            baselineUptimeSec = Number(sys.uptime || 0);
          } else {
            try {
              const rpc = await fetchRpcStatus(fallbackHost);
              const sw = rpc.status['switch:0'] || {};
              const sys = rpc.status.sys || {};
              baselineWh = Number(sw.aenergy?.total || 0);
              baselineUptimeSec = Number(sys.uptime || 0);
              if (rpc.src && !data.devices.some((d) => d.id === rpc.src)) {
                const currentIp = rpc.remoteAddress || (isValidIpv4(fallbackHost) ? fallbackHost : '');
                device = {
                  id: rpc.src,
                  name: rpc.src,
                  mac: sys.mac || '',
                  model: '',
                  gen: 0,
                  fw: '',
                  hostname: `${rpc.src}.local`,
                  lastIp: currentIp,
                  authEnabled: false,
                  lastSeen: new Date().toISOString(),
                  capabilities: { hasMeter: true },
                };
                data.devices.push(device);
                deviceId = device.id;
              }
            } catch (err) {
              sendJson(res, 502, { error: err.message || 'Could not reach plug to start recording.' });
              return;
            }
          }
        }

        const nowIso = new Date().toISOString();
        data.activeApplianceId = applianceId;
        if (device) {
          data.activeDeviceId = device.id;
          deviceId = device.id;
        }
        data.activeSession = {
          id: makeId('ses'),
          status: 'recording',
          deviceId: deviceId || null,
          deviceName: device?.name || deviceId || fallbackHost || 'Shelly plug',
          applianceId,
          startedAt: nowIso,
          baselineWh,
          baselineUptimeSec: Number.isFinite(baselineUptimeSec) ? baselineUptimeSec : 0,
          lastWh: baselineWh,
          lastUptimeSec: Number.isFinite(baselineUptimeSec) ? baselineUptimeSec : 0,
          lastSeenAt: nowIso,
          resetDetected: false,
        };
        writeData(data);
        sendJson(res, 201, { session: data.activeSession, data });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sessions/finish') {
        const body = await readRequestBody(req);
        const data = readData();
        const applianceId = body.applianceId || data.activeApplianceId;
        const appliance = data.appliances.find((a) => a.id === applianceId);
        if (!appliance) {
          sendJson(res, 404, { error: 'Appliance not found.' });
          return;
        }

        const session = data.activeSession;
        const endWh = Number(body.endWh ?? body.totalWh ?? 0);
        const uptimeSec = Number(body.durationSec ?? body.uptimeSec ?? 0);
        const baselineWh = session && session.applianceId === appliance.id && Number.isFinite(session.baselineWh)
          ? session.baselineWh
          : 0;
        const hasValidSession = Boolean(
          session &&
          session.applianceId === appliance.id &&
          session.status === 'recording' &&
          endWh >= baselineWh &&
          !session.resetDetected
        );
        const measuredWh = hasValidSession ? endWh - baselineWh : Math.max(0, endWh);
        const lastUptime = Number(body.currentUptimeSec ?? session?.lastUptimeSec ?? 0);

        const run = {
          id: makeId('run'),
          capturedAt: body.capturedAt || new Date().toISOString(),
          startedAt: hasValidSession ? session.startedAt : null,
          deviceId: body.deviceId || session?.deviceId || data.activeDeviceId || null,
          uptimeSec: Math.max(0, uptimeSec),
          totalWh: Number(measuredWh.toFixed(3)),
          baselineWh: hasValidSession ? baselineWh : null,
          endWh,
          liveWatts: Number(body.liveWatts) || 0,
          peakWatts: Number(body.peakWatts) || 0,
          ratePerKwh: Number.isFinite(Number(body.ratePerKwh)) ? Number(body.ratePerKwh) : data.settings.ratePerKwh,
          resetDetected: Boolean(session?.resetDetected),
          method: hasValidSession ? 'virtual' : 'counter',
          notes: String(body.notes || '').trim(),
        };
        appliance.runs.push(run);

        // Prepare next appliance in zero-overlap waiting_for_move state
        const nextApplianceId = body.nextApplianceId || null;
        const waitForMove = body.waitForMove !== false;
        const deviceId = body.deviceId || session?.deviceId || data.activeDeviceId || null;
        const device = deviceId ? data.devices.find((d) => d.id === deviceId) : null;

        if (nextApplianceId && data.appliances.some((a) => a.id === nextApplianceId)) {
          data.activeApplianceId = nextApplianceId;
          const sessionDeviceName = device?.name || deviceId || data.settings?.ip || 'Shelly plug';
          data.activeSession = waitForMove
            ? {
                id: makeId('ses'),
                status: 'waiting_for_move',
                deviceId: deviceId || null,
                deviceName: sessionDeviceName,
                applianceId: nextApplianceId,
                finishedAt: new Date().toISOString(),
                lastUptimeSec: Number.isFinite(lastUptime) ? lastUptime : 0,
                baselineWh: null,
                baselineUptimeSec: null,
                lastWh: null,
                resetDetected: false,
              }
            : {
                id: makeId('ses'),
                status: 'recording',
                deviceId: deviceId || null,
                deviceName: sessionDeviceName,
                applianceId: nextApplianceId,
                startedAt: new Date().toISOString(),
                baselineWh: endWh,
                baselineUptimeSec: lastUptime,
                lastWh: endWh,
                lastUptimeSec: lastUptime,
                lastSeenAt: new Date().toISOString(),
                resetDetected: false,
              };
        } else {
          data.activeApplianceId = null;
          data.activeSession = null;
        }

        writeData(data);
        sendJson(res, 201, { run, session: data.activeSession, data });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/data') {
        sendJson(res, 200, readData());
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/settings') {
        const body = await readRequestBody(req);
        const data = readData();
        if (typeof body.ip === 'string') {
          const clean = body.ip.trim();
          if (clean === '' || isValidHost(clean)) {
            data.settings.ip = clean;
          }
        }
        if (body.ratePerKwh !== undefined && Number.isFinite(Number(body.ratePerKwh)) && Number(body.ratePerKwh) >= 0) {
          data.settings.ratePerKwh = Number(body.ratePerKwh);
        }
        if (body.demandRatePerKw !== undefined && Number.isFinite(Number(body.demandRatePerKw)) && Number(body.demandRatePerKw) >= 0) {
          data.settings.demandRatePerKw = Number(body.demandRatePerKw);
        }
        if (body.generatorWatts !== undefined && Number.isFinite(Number(body.generatorWatts)) && Number(body.generatorWatts) > 0) {
          data.settings.generatorWatts = Number(body.generatorWatts);
        }
        if (body.batteryWh !== undefined && Number.isFinite(Number(body.batteryWh)) && Number(body.batteryWh) > 0) {
          data.settings.batteryWh = Number(body.batteryWh);
        }
        writeData(data);
        sendJson(res, 200, data.settings);
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/active') {
        const body = await readRequestBody(req);
        const data = readData();
        const targetId = body.applianceId || null;
        if (targetId !== null && !data.appliances.some((a) => a.id === targetId)) {
          sendJson(res, 404, { error: 'Appliance not found.' });
          return;
        }
        data.activeApplianceId = targetId;
        if (body.deviceId !== undefined) {
          if (body.deviceId !== null && !data.devices.some((d) => d.id === body.deviceId)) {
            sendJson(res, 404, { error: 'Plug not found.' });
            return;
          }
          data.activeDeviceId = body.deviceId;
        }
        writeData(data);
        sendJson(res, 200, { activeApplianceId: data.activeApplianceId, activeDeviceId: data.activeDeviceId, data });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/appliances') {
        const body = await readRequestBody(req);
        const name = String(body.name || '').trim();
        if (!name) {
          sendJson(res, 400, { error: 'Appliance name is required.' });
          return;
        }
        const data = readData();
        const duplicate = data.appliances.some((a) => a.name.toLowerCase() === name.toLowerCase());
        if (duplicate) {
          sendJson(res, 409, { error: `An appliance named "${name}" already exists. Pick it from the dropdown instead.` });
          return;
        }
        const appliance = {
          id: makeId('app'),
          name,
          category: String(body.category || 'Other'),
          notes: String(body.notes || '').trim(),
          createdAt: new Date().toISOString(),
          runs: [],
        };
        data.appliances.push(appliance);
        if (body.setActive !== false) {
          data.activeApplianceId = appliance.id;
        }
        writeData(data);
        sendJson(res, 201, { appliance, data });
        return;
      }

      const runCreateMatch = /^\/api\/appliances\/([^/]+)\/runs$/.exec(pathname);
      if (req.method === 'POST' && runCreateMatch) {
        const applianceId = decodeURIComponent(runCreateMatch[1]);
        const body = await readRequestBody(req);
        const data = readData();
        const appliance = data.appliances.find((a) => a.id === applianceId);
        if (!appliance) {
          sendJson(res, 404, { error: 'Appliance not found.' });
          return;
        }
        const run = {
          id: makeId('run'),
          capturedAt: body.capturedAt || new Date().toISOString(),
          startedAt: body.startedAt || null,
          deviceId: body.deviceId || data.activeDeviceId || null,
          uptimeSec: Number(body.uptimeSec) || 0,
          totalWh: Number(body.totalWh) || 0,
          baselineWh: Number.isFinite(Number(body.baselineWh)) ? Number(body.baselineWh) : null,
          endWh: Number.isFinite(Number(body.endWh)) ? Number(body.endWh) : null,
          liveWatts: Number(body.liveWatts) || 0,
          peakWatts: Number(body.peakWatts) || 0,
          ratePerKwh: Number.isFinite(Number(body.ratePerKwh)) ? Number(body.ratePerKwh) : data.settings.ratePerKwh,
          resetDetected: Boolean(body.resetDetected),
          method: body.method || 'virtual',
          notes: String(body.notes || '').trim(),
        };
        appliance.runs.push(run);
        writeData(data);
        sendJson(res, 201, { run, data });
        return;
      }

      const runDeleteMatch = /^\/api\/appliances\/([^/]+)\/runs\/([^/]+)$/.exec(pathname);
      if (req.method === 'DELETE' && runDeleteMatch) {
        const applianceId = decodeURIComponent(runDeleteMatch[1]);
        const runId = decodeURIComponent(runDeleteMatch[2]);
        const data = readData();
        const appliance = data.appliances.find((a) => a.id === applianceId);
        if (!appliance) {
          sendJson(res, 404, { error: 'Appliance not found.' });
          return;
        }
        const prevLen = appliance.runs.length;
        appliance.runs = appliance.runs.filter((r) => r.id !== runId);
        if (appliance.runs.length === prevLen) {
          sendJson(res, 404, { error: 'Run not found.' });
          return;
        }
        writeData(data);
        sendJson(res, 200, { data });
        return;
      }

      const applianceDeleteMatch = /^\/api\/appliances\/([^/]+)$/.exec(pathname);
      if (req.method === 'DELETE' && applianceDeleteMatch) {
        const applianceId = decodeURIComponent(applianceDeleteMatch[1]);
        const data = readData();
        const prevLen = data.appliances.length;
        data.appliances = data.appliances.filter((a) => a.id !== applianceId);
        if (data.appliances.length === prevLen) {
          sendJson(res, 404, { error: 'Appliance not found.' });
          return;
        }
        if (data.activeApplianceId === applianceId) {
          data.activeApplianceId = null;
        }
        if (data.activeSession && data.activeSession.applianceId === applianceId) {
          data.activeSession = null;
        }
        writeData(data);
        sendJson(res, 200, { data });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error('Server error:', err);
      sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
  });

  return server;
}

/** Starts the local HTTP proxy server and resolves with its bound port and URL. */
function startServer(port = DEFAULT_PORT, options = {}) {
  const server = createAppServer(options);
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, HOST, () => {
      server.removeListener('error', onError);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        server,
        port: actualPort,
        url: `http://${HOST}:${actualPort}`,
      });
    });
  });
}

if (require.main === module) {
  startServer(DEFAULT_PORT)
    .then(({ url }) => {
      console.log(`WattCheck running at ${url}`);
      console.log('Press Ctrl+C to stop.');
    })
    .catch((err) => {
      console.error('Failed to start WattCheck:', err);
      process.exit(1);
    });
}

module.exports = { startServer, createAppServer };

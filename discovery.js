/**
 * Zero-dependency Shelly Gen2+ local discovery and identity probing.
 * Uses Node built-ins (dgram, http, dns) to browse _shelly._tcp.local via mDNS,
 * resolve .local hostnames, and verify device identity via GET /shelly.
 */
'use strict';

const dgram = require('dgram');
const http = require('http');

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const SHELLY_SERVICE = '_shelly._tcp.local';
const IPV4_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOSTNAME_REGEX = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

/** Validates that a string is a properly bounded IPv4 address. */
function isValidIpv4(ip) {
  const match = IPV4_REGEX.exec(String(ip || '').trim());
  if (!match) return false;
  return match.slice(1).every((octet) => {
    const n = Number(octet);
    return n >= 0 && n <= 255;
  });
}

/** Validates an IPv4 address or safe DNS / .local hostname (no scheme or path). */
function isValidHost(host) {
  const clean = String(host || '').trim();
  if (!clean || clean.length > 253) return false;
  if (isValidIpv4(clean)) return true;
  if (/^\d+(\.\d+)*$/.test(clean)) return false;
  return HOSTNAME_REGEX.test(clean);
}

/** Encodes a DNS domain name into wire-format labels. */
function encodeDnsName(name) {
  const labels = name.split('.').filter(Boolean);
  const parts = [];
  for (const label of labels) {
    const buf = Buffer.from(label, 'utf8');
    parts.push(Buffer.from([buf.length]), buf);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/** Builds a minimal mDNS PTR query packet for the given service name. */
function buildMdnsPtrQuery(serviceName) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // Transaction ID
  header.writeUInt16BE(0, 2); // Flags: standard query
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  const qname = encodeDnsName(serviceName);
  const footer = Buffer.alloc(4);
  footer.writeUInt16BE(12, 0); // QTYPE = PTR
  footer.writeUInt16BE(0x8001, 2); // QCLASS = IN with QU bit (unicast-response preferred)
  return Buffer.concat([header, qname, footer]);
}

/** Reads a DNS name from a packet buffer, handling RFC 1035 compression pointers. */
function readDnsName(buf, startOffset) {
  const labels = [];
  let offset = startOffset;
  let nextOffset = null;
  let jumped = false;
  let guard = 0;

  while (offset < buf.length && guard++ < 64) {
    const len = buf[offset];
    if (len === 0) {
      if (!jumped) nextOffset = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (!jumped) nextOffset = offset + 2;
      offset = ptr;
      jumped = true;
      continue;
    }
    offset += 1;
    if (offset + len > buf.length) return null;
    labels.push(buf.slice(offset, offset + len).toString('utf8'));
    offset += len;
  }

  return { name: labels.join('.'), nextOffset: nextOffset ?? offset };
}

/** Parses A, PTR, and SRV records from an mDNS response packet. */
function parseMdnsPacket(buf) {
  if (!buf || buf.length < 12) return { hosts: [], ips: [] };
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);

  let offset = 12;
  for (let i = 0; i < qdCount; i++) {
    const qname = readDnsName(buf, offset);
    if (!qname) return { hosts: [], ips: [] };
    offset = qname.nextOffset + 4;
    if (offset > buf.length) return { hosts: [], ips: [] };
  }

  const hosts = [];
  const ips = [];
  const totalRecords = anCount + nsCount + arCount;

  for (let i = 0; i < totalRecords; i++) {
    if (offset >= buf.length) break;
    const rrName = readDnsName(buf, offset);
    if (!rrName) break;
    offset = rrName.nextOffset;
    if (offset + 10 > buf.length) break;

    const type = buf.readUInt16BE(offset);
    const rdLength = buf.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdLength > buf.length) break;

    if (type === 1 && rdLength === 4) {
      // A record (IPv4)
      const ip = `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
      if (isValidIpv4(ip)) {
        ips.push({ name: rrName.name, ip });
      }
    } else if (type === 12) {
      // PTR record
      const target = readDnsName(buf, offset);
      if (target && target.name) {
        hosts.push({ record: rrName.name, target: target.name });
      }
    } else if (type === 33 && rdLength >= 7) {
      // SRV record: priority(2), weight(2), port(2), target
      const target = readDnsName(buf, offset + 6);
      if (target && target.name) {
        hosts.push({ record: rrName.name, target: target.name, port: buf.readUInt16BE(offset + 4) });
      }
    }

    offset += rdLength;
  }

  return { hosts, ips };
}

/** Performs a timeout-bounded HTTP request to a local Shelly host. */
function httpGetJson(host, targetPath, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: host,
        port: 80,
        path: targetPath,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({
              status: res.statusCode || 200,
              data: JSON.parse(text),
              remoteAddress: res.socket?.remoteAddress || null,
            });
          } catch {
            reject(new Error(`Non-JSON response from ${host} (${res.statusCode})`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Timed out reaching http://${host}${targetPath}`));
    });
    req.on('error', reject);
    req.end();
  });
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

/**
 * Probes a host via GET /shelly and returns normalized Shelly device metadata.
 * Throws if unreachable or not a Shelly Gen2+ device with an ID.
 */
async function probeDevice(host, timeoutMs = 3000) {
  const cleanHost = String(host || '').trim();
  if (!isValidHost(cleanHost)) {
    throw new Error(`Invalid host: ${cleanHost}`);
  }
  const res = await httpGetJson(cleanHost, '/shelly', timeoutMs);
  const info = res.data || {};
  if (res.status !== 200 || !info.id) {
    throw new Error(`Host ${cleanHost} did not return Shelly device info`);
  }
  const ip = normalizeRemoteIp(res.remoteAddress, cleanHost);
  const hostname = cleanHost.toLowerCase().endsWith('.local')
    ? cleanHost
    : `${info.id}.local`;

  return {
    id: String(info.id),
    name: info.name ? String(info.name).trim() : '',
    mac: info.mac ? String(info.mac) : '',
    model: info.model ? String(info.model) : '',
    gen: Number(info.gen || 0),
    fw: info.fw_id ? String(info.fw_id) : (info.ver ? String(info.ver) : ''),
    authEnabled: Boolean(info.auth_en),
    ip,
    hostname,
    app: info.app ? String(info.app) : '',
  };
}

/**
 * Sends an mDNS PTR query for _shelly._tcp.local and probes each unique candidate.
 * Gracefully returns an empty array if multicast is unavailable or blocked.
 */
async function discoverPlugs({ timeoutMs = 2500, extraHosts = [] } = {}) {
  const candidates = new Set();
  for (const h of extraHosts) {
    if (h && isValidHost(h)) candidates.add(String(h).trim());
  }

  await new Promise((resolve) => {
    let socket;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        if (socket) socket.close();
      } catch {
        // ignore close errors
      }
      resolve();
    };

    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      finish();
      return;
    }

    const timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    socket.on('error', () => {
      clearTimeout(timer);
      finish();
    });

    socket.on('message', (msg, rinfo) => {
      if (rinfo?.address && isValidIpv4(rinfo.address)) {
        // Only track hosts that reference _shelly._tcp or look like shelly*.local
        const parsed = parseMdnsPacket(msg);
        let sawShelly = false;
        for (const h of parsed.hosts) {
          if (/shelly/i.test(h.record) || /shelly/i.test(h.target)) {
            sawShelly = true;
            if (h.target.toLowerCase().endsWith('.local') && !h.target.includes('._tcp.')) {
              candidates.add(h.target);
            }
          }
        }
        for (const rec of parsed.ips) {
          if (/shelly/i.test(rec.name)) {
            sawShelly = true;
            candidates.add(rec.ip);
          }
        }
        if (sawShelly) {
          candidates.add(rinfo.address);
        }
      }
    });

    socket.bind(0, () => {
      try {
        socket.setMulticastTTL(255);
        const query = buildMdnsPtrQuery(SHELLY_SERVICE);
        socket.send(query, 0, query.length, MDNS_PORT, MDNS_ADDR, () => {
          // Send a second query shortly after to improve UDP reliability
          const retry = setTimeout(() => {
            if (settled) return;
            try {
              socket.send(query, 0, query.length, MDNS_PORT, MDNS_ADDR);
            } catch {
              // ignore retry errors
            }
          }, 500);
          if (typeof retry.unref === 'function') retry.unref();
        });
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  });

  // Deduplicate candidates by probing each and keeping unique Shelly device IDs
  const byId = new Map();
  const hostList = Array.from(candidates);
  await Promise.all(
    hostList.map(async (host) => {
      try {
        const device = await probeDevice(host, 2000);
        const existing = byId.get(device.id);
        if (!existing || (!existing.ip && device.ip)) {
          byId.set(device.id, device);
        }
      } catch {
        // Ignore unreachable or non-Shelly hosts
      }
    })
  );

  return Array.from(byId.values()).sort((a, b) => {
    const labelA = (a.name || a.id).toLowerCase();
    const labelB = (b.name || b.id).toLowerCase();
    return labelA.localeCompare(labelB);
  });
}

/**
 * Attempts to relocate a registered Shelly plug by its device ID.
 * Tries its .local hostname first (fast path), then falls back to mDNS browsing.
 */
async function resolveByDeviceId(deviceId, hostname, { timeoutMs = 2500, discoverFn = discoverPlugs, probeFn = probeDevice } = {}) {
  const targetId = String(deviceId || '').trim();
  if (!targetId) return null;

  const candidates = [];
  if (hostname && isValidHost(hostname)) candidates.push(hostname);
  const defaultLocal = `${targetId}.local`;
  if (!candidates.includes(defaultLocal)) candidates.push(defaultLocal);

  for (const host of candidates) {
    try {
      const info = await probeFn(host, 2000);
      if (info && info.id === targetId) {
        return info;
      }
    } catch {
      // Fall through to next candidate / mDNS
    }
  }

  const found = await discoverFn({ timeoutMs });
  return found.find((d) => d.id === targetId) || null;
}

module.exports = {
  isValidIpv4,
  isValidHost,
  buildMdnsPtrQuery,
  parseMdnsPacket,
  probeDevice,
  discoverPlugs,
  resolveByDeviceId,
  SHELLY_SERVICE,
};

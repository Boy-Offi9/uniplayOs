import { pipeline } from 'stream';
import dns from 'dns';
import net from 'net';
import http from 'http';
import https from 'https';
import zlib from 'zlib';
import { clientIp, createRateLimiter, intFromEnv } from './rate-limit.js';

const TIMEOUT_MS = 15000;
const CF_WORKER_URL = process.env.CF_WORKER_URL || null;
const MANIFEST_CACHE_TTL_MS = 4000;
const MANIFEST_CACHE_MAX_ENTRIES = 200;
const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
const MAX_URL_LENGTH = 8192;
const MAX_TOKEN_LENGTH = 4096;
const MAX_REDIRECTS = 5;
const SEGMENT_RETRY_COUNT = 1;
const SEGMENT_RETRY_DELAY_MS = 300;

const proxyLimiter = createRateLimiter({
  max: intFromEnv('PROXY_RATE_LIMIT_MAX', 300),
  windowMs: intFromEnv('PROXY_RATE_LIMIT_WINDOW_MS', 60000),
});

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const PASSTHROUGH_HEADERS = ['content-type', 'content-length', 'content-range', 'content-encoding'];

const ALLOWED_HOSTS = (process.env.PROXY_ALLOWED_HOSTS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const manifestCache = new Map();

const blockedRanges = new net.BlockList();

[
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
].forEach(([address, prefix]) => blockedRanges.addSubnet(address, prefix, 'ipv4'));

[
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
].forEach(([address, prefix]) => blockedRanges.addSubnet(address, prefix, 'ipv6'));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function normalizeHostname(hostname) {
  let host = hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

function isHostAllowlisted(hostname) {
  if (ALLOWED_HOSTS.length === 0) return true;
  return ALLOWED_HOSTS.some((pattern) => {
    if (pattern.startsWith('.')) return hostname === pattern.slice(1) || hostname.endsWith(pattern);
    return hostname === pattern;
  });
}

function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (family === 0) return true;
  return blockedRanges.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

function safeLookup(hostname, options, callback) {
  const lookupOptions = typeof options === 'number' ? { family: options } : { ...options };
  dns.lookup(hostname, { ...lookupOptions, all: true, verbatim: true }, (err, addresses) => {
    if (err) return callback(err);
    if (addresses.some((entry) => isBlockedAddress(entry.address))) {
      return callback(httpError(403, 'target host not allowed'));
    }
    if (lookupOptions.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

async function assertSafeUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw httpError(400, 'invalid url');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw httpError(400, 'unsupported protocol');
  }

  if (parsed.username || parsed.password) {
    throw httpError(400, 'credentials in url not allowed');
  }

  const hostname = normalizeHostname(parsed.hostname);

  if (!hostname) {
    throw httpError(400, 'invalid url');
  }

  if (!isHostAllowlisted(hostname)) {
    throw httpError(403, 'host not allowed');
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw httpError(403, 'target host not allowed');
  }

  if (net.isIP(hostname)) {
    if (isBlockedAddress(hostname)) throw httpError(403, 'target host not allowed');
    return { parsed, address: hostname, family: net.isIP(hostname) };
  }

  let addresses;
  try {
    addresses = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw httpError(400, 'could not resolve host');
  }

  // The connection must use one of the addresses validated here. Resolving
  // again at connect time would let a rebinding DNS server answer the guard
  // with a public address and hand the socket a private one.
  const allowed = pickAllowedAddress(addresses);
  if (!allowed) {
    throw httpError(403, 'target host not allowed');
  }

  return { parsed, address: allowed.address, family: allowed.family };
}

// First allowed address, IPv4 preferred: dual answers come back verbatim
// (usually IPv6 first) and IPv6 egress is far less reliable on hosts.
export function pickAllowedAddress(entries) {
  let firstAllowedV6 = null;
  for (const entry of entries) {
    if (isBlockedAddress(entry.address)) continue;
    if (entry.family === 4) return entry;
    if (!firstAllowedV6) firstAllowedV6 = entry;
  }
  return firstAllowedV6;
}

export function requestOnce(target, headers, signal, pinned) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(target);
    const transport = parsed.protocol === 'https:' ? https : http;
    const options = { method: 'GET', headers, signal };
    // With a validated address there is no second lookup at all; without one
    // (the CF worker path, where the worker owns the connection) fall back to
    // the guarded lookup.
    if (!CF_WORKER_URL) {
      // The pinned lookup answers in whichever shape net asked for: when it
      // probes with {all:true} (autoSelectFamily) it wants an array, the
      // classic path wants (address, family). Either way the answer is the
      // address the guard validated, never a fresh DNS lookup.
      options.lookup = pinned
        ? (host, opts, cb) => {
            if (opts && opts.all) return cb(null, [{ address: pinned.address, family: pinned.family }]);
            return cb(null, pinned.address, pinned.family);
          }
        : safeLookup;
    }
    const request = transport.request(parsed, options, resolve);
    request.on('error', reject);
    request.end();
  });
}

function isAbortError(error) {
  return error.name === 'AbortError' || error.code === 'ABORT_ERR';
}

async function requestWithRetry(target, headers, signal, pinned) {
  let lastError;

  for (let attempt = 0; attempt <= SEGMENT_RETRY_COUNT; attempt++) {
    try {
      const response = await requestOnce(target, headers, signal, pinned);
      if (response.statusCode >= 500 && attempt < SEGMENT_RETRY_COUNT) {
        response.resume();
        await sleep(SEGMENT_RETRY_DELAY_MS);
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (isAbortError(error) || error.statusCode || attempt === SEGMENT_RETRY_COUNT) throw error;
      await sleep(SEGMENT_RETRY_DELAY_MS);
    }
  }

  throw lastError;
}

async function fetchUpstream(startUrl, headers, signal) {
  let current = startUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // Target is re-validated on every hop, including redirect hops: scheme
    // allowlist, private-address DNS resolution and blocked-host checks.
    // The validated address is pinned for the socket so a rebinding DNS
    // server cannot hand the guard a public answer and the connection a
    // private one. codeql[js/request-forgery]
    const validated = await assertSafeUrl(current);
    const pinned = validated ? { address: validated.address, family: validated.family } : null;

    const target = CF_WORKER_URL
      ? `${CF_WORKER_URL}?url=${encodeURIComponent(current)}`
      : current;

    const response = await requestWithRetry(target, headers, signal, pinned);
    const location = response.headers.location;

    if (response.statusCode >= 300 && response.statusCode < 400 && location) {
      response.resume();
      try {
        current = new URL(location, current).href;
      } catch {
        throw httpError(502, 'invalid redirect');
      }
      continue;
    }

    return { response, finalUrl: current };
  }

  throw httpError(502, 'too many redirects');
}

function readBody(response, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    response.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(httpError(502, 'manifest too large'));
        response.destroy();
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => resolve(Buffer.concat(chunks)));
    response.on('error', reject);
    response.on('close', () => {
      if (!response.complete) reject(httpError(502, 'upstream closed early'));
    });
  });
}

export function decodeBody(buffer, encoding) {
  const options = { maxOutputLength: MAX_MANIFEST_BYTES };
  // zlib throws a bare RangeError when the decompressed body busts the output
  // cap (a decompression bomb); turn it into a proper status-carrying error so
  // the client sees 502 "manifest too large", not a generic upstream failure.
  try {
    switch ((encoding || '').toLowerCase()) {
      case 'gzip':
      case 'x-gzip':
        return zlib.gunzipSync(buffer, options);
      case 'deflate':
        return zlib.inflateSync(buffer, options);
      case 'br':
        return zlib.brotliDecompressSync(buffer, options);
      default:
        return buffer;
    }
  } catch (err) {
    if (err instanceof RangeError || /allocation|output length/i.test(err.message)) {
      throw httpError(502, 'manifest too large');
    }
    throw err;
  }
}

function manifestType(url, contentType) {
  const path = url.toLowerCase().split('?')[0];
  const type = contentType.toLowerCase();
  if (path.endsWith('.m3u8') ||
    type.includes('application/vnd.apple.mpegurl') ||
    type.includes('application/x-mpegurl') ||
    type.includes('audio/mpegurl')) {
    return 'hls';
  }
  if (path.endsWith('.mpd') || type.includes('application/dash+xml')) {
    return 'dash';
  }
  return null;
}

function makeProxifier(baseUrl, proxyBase) {
  return (raw) => {
    try {
      const absolute = new URL(raw, baseUrl);
      if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') return raw;
      return `${proxyBase}?url=${encodeURIComponent(absolute.href)}`;
    } catch {
      return raw;
    }
  };
}

function rewriteHlsManifest(manifest, manifestUrl, proxyBase) {
  const toProxied = makeProxifier(manifestUrl, proxyBase);

  return manifest
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();

      if (!trimmed) return line;

      if (trimmed.startsWith('#')) {
        return line.replace(/([:,])URI="([^"]*)"/g, (match, separator, uri) => {
          if (!uri) return match;
          return `${separator}URI="${toProxied(uri)}"`;
        });
      }

      return toProxied(trimmed);
    })
    .join('\n');
}

const DASH_URL_ATTRIBUTES = {
  SegmentTemplate: ['media', 'initialization', 'index', 'bitstreamSwitching'],
  SegmentURL: ['media', 'index'],
  Initialization: ['sourceURL'],
  RepresentationIndex: ['sourceURL'],
  BitstreamSwitching: ['sourceURL'],
};

function xmlUnescape(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function xmlEscape(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function dashReferenceUrl(value, base, proxyBase) {
  let absolute;
  try {
    absolute = new URL(value, base).href;
  } catch {
    return null;
  }

  if (!/^https?:/i.test(absolute)) return null;

  const dollar = absolute.indexOf('$');
  if (dollar === -1) return `${proxyBase}?url=${encodeURIComponent(absolute)}`;

  const query = absolute.indexOf('?');
  const searchEnd = query === -1 ? dollar : Math.min(dollar, query);
  const slash = absolute.lastIndexOf('/', searchEnd - 1);
  const prefix = absolute.slice(0, slash + 1);
  const rest = absolute.slice(slash + 1);
  const token = Buffer.from(prefix, 'utf8').toString('base64url');

  return `${proxyBase}/t/${token}/${rest}`;
}

function rewriteDashManifest(manifest, manifestUrl, proxyBase) {
  const tokenizer = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w:.-]*)([^<>]*?)(\/?)>/g;
  const stack = [{ base: manifestUrl, baseSet: false }];
  const edits = [];
  let match;

  while ((match = tokenizer.exec(manifest)) !== null) {
    const [, closing, rawName, attributes, selfClosing] = match;
    if (rawName === undefined) continue;

    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }

    const name = rawName.split(':').pop();
    const parent = stack[stack.length - 1];

    if (name === 'BaseURL' || name === 'Location') {
      if (!selfClosing) {
        const textStart = tokenizer.lastIndex;
        const textEnd = manifest.indexOf('<', textStart);
        const text = textEnd === -1 ? '' : xmlUnescape(manifest.slice(textStart, textEnd).trim());
        let resolved = null;
        if (text) {
          try {
            resolved = new URL(text, parent.base).href;
          } catch {
            resolved = null;
          }
        }
        if (resolved && /^https?:/i.test(resolved)) {
          if (name === 'BaseURL' && !parent.baseSet) {
            parent.base = resolved;
            parent.baseSet = true;
          }
          edits.push({
            start: textStart,
            end: textEnd,
            text: xmlEscape(`${proxyBase}?url=${encodeURIComponent(resolved)}`),
          });
        }
        stack.push({ base: parent.base, baseSet: true });
      }
      continue;
    }

    const allowed = DASH_URL_ATTRIBUTES[name];
    if (allowed && attributes) {
      const rewritten = attributes.replace(
        /(?<=\s)([A-Za-z_][\w:.-]*)=(?:"([^"]*)"|'([^']*)')/g,
        (whole, attribute, doubleQuoted, singleQuoted) => {
          if (!allowed.includes(attribute)) return whole;
          const value = xmlUnescape(doubleQuoted !== undefined ? doubleQuoted : singleQuoted);
          if (!value) return whole;
          const proxied = dashReferenceUrl(value, parent.base, proxyBase);
          return proxied === null ? whole : `${attribute}="${xmlEscape(proxied)}"`;
        }
      );
      if (rewritten !== attributes) {
        const start = match.index + 1 + closing.length + rawName.length;
        edits.push({ start, end: start + attributes.length, text: rewritten });
      }
    }

    if (!selfClosing) stack.push({ base: parent.base, baseSet: false });
  }

  let output = manifest;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
  }
  return output;
}

function getCachedManifest(key) {
  const entry = manifestCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    manifestCache.delete(key);
    return null;
  }
  // Touch on access so the eviction in setCachedManifest drops the
  // least-recently used entry, not whichever was stored first.
  manifestCache.delete(key);
  manifestCache.set(key, entry);
  return entry;
}

function setCachedManifest(key, body, contentType) {
  if (manifestCache.size >= MANIFEST_CACHE_MAX_ENTRIES) {
    const oldestKey = manifestCache.keys().next().value;
    manifestCache.delete(oldestKey);
  }
  manifestCache.set(key, {
    body,
    contentType,
    expiresAt: Date.now() + MANIFEST_CACHE_TTL_MS,
  });
}

// The proxy relays third-party bytes from our own origin. Without these headers a
// crafted /proxy?url=... link to an SVG/XHTML/XML file would run script here.
// `sandbox` gives any navigated-to document an opaque origin and no scripts, and
// does not affect <video>/<audio>/fetch() consumers of the same response.
function applySafetyHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}

function applyHeaders(res, upstreamHeaders) {
  applySafetyHeaders(res);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

  for (const name of PASSTHROUGH_HEADERS) {
    const value = upstreamHeaders[name];
    if (value) res.setHeader(name, value);
  }

  res.setHeader('Accept-Ranges', upstreamHeaders['accept-ranges'] || 'bytes');
}

function originOf(url) {
  try {
    return `${new URL(url).origin}/`;
  } catch {
    return '';
  }
}

async function handleProxy(req, res, url) {
  if (typeof url !== 'string' || !url) {
    return res.status(400).json({ error: 'missing url' });
  }

  if (url.length > MAX_URL_LENGTH) {
    return res.status(414).json({ error: 'url too long' });
  }

  const rateLimit = proxyLimiter.check(clientIp(req));
  proxyLimiter.setHeaders(res, rateLimit);

  if (!rateLimit.allowed) {
    return res.status(429).json({ error: 'rate limit exceeded' });
  }

  try {
    await assertSafeUrl(url);
  } catch (error) {
    return res.status(error.statusCode || 400).json({ error: error.message });
  }

  const proxyBase = `${req.protocol}://${req.get('host')}/proxy`;

  // Players routinely probe media with HEAD before a GET. Running the full
  // upstream fetch just to throw the body away wastes bandwidth on both sides;
  // after URL validation and rate limiting, answer HEAD directly.
  if (req.method === 'HEAD') {
    applySafetyHeaders(res);
    res.setHeader('Access-Control-Allow-Origin', '*');
    return res.status(200).end();
  }

  const cacheKey = `${proxyBase}|${url}`;

  const cached = getCachedManifest(cacheKey);
  if (cached) {
    applySafetyHeaders(res);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('X-Proxy-Cache', 'HIT');
    return res.status(200).send(cached.body);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let clientClosed = false;

  res.on('close', () => {
    clearTimeout(timeout);
    if (!res.writableFinished) {
      clientClosed = true;
      controller.abort();
    }
  });

  try {
    const headers = {
      'User-Agent': USER_AGENT,
      'Accept': '*/*',
      'Accept-Encoding': 'identity',
      'Referer': originOf(url),
    };

    if (req.headers.range) headers.Range = req.headers.range;

    const { response, finalUrl } = await fetchUpstream(url, headers, controller.signal);
    const contentType = response.headers['content-type'] || '';

    if (contentType.includes('text/html')) {
      response.resume();
      clearTimeout(timeout);
      return res.status(422).json({ error: 'url returned html, not a media file' });
    }

    const type = response.statusCode === 200
      ? (manifestType(url, contentType) || manifestType(finalUrl, contentType))
      : null;

    if (type) {
      const raw = await readBody(response, MAX_MANIFEST_BYTES);
      clearTimeout(timeout);

      const manifest = decodeBody(raw, response.headers['content-encoding']).toString('utf8');
      const rewritten = type === 'hls'
        ? rewriteHlsManifest(manifest, finalUrl, proxyBase)
        : rewriteDashManifest(manifest, finalUrl, proxyBase);
      const outContentType = type === 'hls'
        ? 'application/vnd.apple.mpegurl'
        : 'application/dash+xml';

      setCachedManifest(cacheKey, rewritten, outContentType);

      applySafetyHeaders(res);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', outContentType);
      res.setHeader('X-Proxy-Cache', 'MISS');
      return res.status(200).send(rewritten);
    }

    clearTimeout(timeout);
    applyHeaders(res, response.headers);
    res.status(response.statusCode);

    pipeline(response, res, (err) => {
      if (!clientClosed && err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE' && !isAbortError(err)) {
        console.error('stream error', err.message);
      }
    });
  } catch (error) {
    clearTimeout(timeout);

    if (res.headersSent) {
      res.destroy();
      return;
    }

    if (error.statusCode) {
      return res.status(error.statusCode).json({ error: error.message });
    }

    if (isAbortError(error)) {
      return res.status(504).json({ error: 'upstream timeout' });
    }

    console.error('proxy error', error.message);
    return res.status(502).json({ error: 'upstream request failed' });
  }
}

export const proxyMedia = (req, res) => handleProxy(req, res, req.query.url);

export const proxyTemplatedMedia = (req, res) => {
  const marker = '/proxy/t/';
  const raw = req.originalUrl || req.url || '';
  const markerIndex = raw.indexOf(marker);
  const afterMarker = markerIndex === -1 ? '' : raw.slice(markerIndex + marker.length);
  const slash = afterMarker.indexOf('/');
  const token = slash === -1 ? afterMarker : afterMarker.slice(0, slash);
  const rest = slash === -1 ? '' : afterMarker.slice(slash + 1);

  if (!token || token.length > MAX_TOKEN_LENGTH || !/^[A-Za-z0-9_-]+$/.test(token)) {
    return res.status(400).json({ error: 'invalid template token' });
  }

  const prefix = Buffer.from(token, 'base64url').toString('utf8');

  if (!/^https?:\/\/[^\s]+\/$/.test(prefix)) {
    return res.status(400).json({ error: 'invalid template token' });
  }

  return handleProxy(req, res, prefix + rest);
};

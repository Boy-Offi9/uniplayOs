// Bug-hunt round regression tests: unrewritten-manifest downloads (proxy
// wrapping at fetch time), the memory cap, and the URL helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { Downloader } from '../public/js/utils/download.js';
import { Utils } from '../public/js/utils/utils.js';
import { decodeBody } from '../proxy.js';

// stream-download.js is a classic script in the browser and inherits
// Downloader through the window global; emulate that for node.
globalThis.Downloader = Downloader;
globalThis.Utils = Utils;
const { StreamDownloader } = await import('../public/js/utils/stream-download.js');

const LOADED_URL = 'https://cdn.example.com/live/master.m3u8';
const sd = new StreamDownloader({});

// Downloader._needsProxy mirrors Resolver: same-origin and blob/data stay direct.
test('proxied url: wraps cross-origin urls with the proxy', () => {
  const dl = new Downloader({ proxyBase: 'https://app.example.com/proxy' });
  const wrapped = dl._needsProxy(LOADED_URL)
    ? `${dl.proxyBase}?url=${encodeURIComponent(LOADED_URL)}`
    : LOADED_URL;
  assert.ok(wrapped.startsWith('https://app.example.com/proxy?url='));
  assert.equal(new URL(wrapped).searchParams.get('url'), LOADED_URL);
});

test('proxied url: never double-wraps an already-proxied url', () => {
  // Same-origin detection needs a location object; emulate the page origin.
  globalThis.location = { origin: 'https://app.example.com' };
  try {
    const dl = new Downloader({ proxyBase: 'https://app.example.com/proxy' });
    const already = `${dl.proxyBase}?url=${encodeURIComponent(LOADED_URL)}`;
    assert.equal(dl._needsProxy(already), false, 'same-origin proxy url must not be wrapped again');
    assert.equal(sd._proxiedUrl(already), already, 'proxiedUrl must pass it through unchanged');
  } finally {
    delete globalThis.location;
  }
});

test('proxied url: blob and data urls stay direct', () => {
  const dl = new Downloader({});
  assert.equal(dl._needsProxy('blob:https://app.example.com/uuid'), false);
  assert.equal(dl._needsProxy('data:video/mp4;base64,AAAA'), false);
});

test('relative segment lines of an unrewritten playlist resolve against the real origin', () => {
  const raw = '#EXTM3U\n#EXT-X-ENDLIST\nseg001.ts\nseg002.ts\n';
  const parsed = StreamDownloader.parseHlsMedia(raw, LOADED_URL);
  assert.equal(parsed.segments[0].url, 'https://cdn.example.com/live/seg001.ts');
  assert.equal(parsed.segments[1].url, 'https://cdn.example.com/live/seg002.ts');
  // And each of those fetches gets proxied:
  assert.ok(sd._proxiedUrl(parsed.segments[0].url).includes(encodeURIComponent(parsed.segments[0].url)));
});

test('ivFor: explicit iv wins, implicit uses the media sequence', () => {
  assert.deepEqual(
    [...StreamDownloader.ivFor('0x000102030405060708090a0b0c0d0e0f', 999)],
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  );
  const iv = StreamDownloader.ivFor(null, 1);
  assert.equal(iv[15], 1);
  assert.equal(iv[0], 0);
});

test('decodeBody: a decompression bomb comes back as manifest too large', () => {
  // 8 MB of zeros compresses tiny but blows the 5 MB output cap.
  const bomb = zlib.gzipSync(Buffer.alloc(8 * 1024 * 1024));
  assert.throws(() => decodeBody(bomb, 'gzip'), (err) => err.statusCode === 502 && err.message === 'manifest too large');
});

test('decodeBody: normal bodies still pass through', () => {
  const body = zlib.gzipSync(Buffer.from('#EXTM3U\n'));
  assert.equal(decodeBody(body, 'gzip').toString('utf8'), '#EXTM3U\n');
  assert.equal(decodeBody(Buffer.from('plain'), '').toString('utf8'), 'plain');
});

test('getReferer keeps the port for nonstandard origins', () => {
  // Resolver lives behind window.Utils-style globals; import it directly.
  return import('../public/js/utils/resolver.js').then(({ Resolver }) => {
    const r = new Resolver();
    assert.equal(r.getReferer('https://media.example.com:8443/v.m3u8'), 'https://media.example.com:8443');
    assert.equal(r.getReferer('https://media.example.com/v.m3u8'), 'https://media.example.com');
  });
});

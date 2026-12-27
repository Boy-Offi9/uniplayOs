// Tests for the SSRF guard's address pinning: the validated DNS answer is the
// address the socket connects to, and a rebinding answer between validation
// and connect cannot redirect the request to a private address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { pickAllowedAddress, requestOnce } from '../proxy.js';

test('pickAllowedAddress: prefers the first allowed IPv4 answer', () => {
  const picked = pickAllowedAddress([
    { address: '1.1.1.1', family: 4 },
    { address: '2001:db8::1', family: 6 },
  ]);
  assert.equal(picked.address, '1.1.1.1');
  assert.equal(picked.family, 4);
});

test('pickAllowedAddress: skips private/blocked answers entirely', () => {
  const picked = pickAllowedAddress([
    { address: '10.1.2.3', family: 4 },
    { address: '169.254.169.254', family: 4 },
    { address: '8.8.8.8', family: 4 },
  ]);
  assert.equal(picked.address, '8.8.8.8');
});

test('pickAllowedAddress: falls back to an allowed IPv6 answer', () => {
  const picked = pickAllowedAddress([
    { address: '2606:4700:4700::1111', family: 6 },
    { address: 'fe80::1', family: 6 },
  ]);
  assert.equal(picked.address, '2606:4700:4700::1111');
});

test('pickAllowedAddress: returns null when nothing is allowed', () => {
  assert.equal(pickAllowedAddress([{ address: '127.0.0.1', family: 4 }]), null);
  assert.equal(pickAllowedAddress([]), null);
});

test('requestOnce: connects to the pinned address, not a fresh DNS answer', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.socket.remoteAddress);
    res.end('pinned');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // The URL names a host that cannot resolve; only the pinned address
    // makes the connection possible. This is exactly the rebinding scenario:
    // the guard validated 127.0.0.1 and the socket must go there.
    const response = await requestOnce(
      `http://rebind.example.invalid:${port}/`,
      {},
      undefined,
      { address: '127.0.0.1', family: 4 },
    );
    assert.equal(response.statusCode, 200);
    response.resume();
    await new Promise((resolve) => response.on('end', resolve));
    assert.deepEqual(seen, ['127.0.0.1'], 'socket must use the validated address');
  } finally {
    server.close();
  }
});

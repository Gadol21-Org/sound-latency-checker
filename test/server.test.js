import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { WebSocket } from 'ws';
import { createServer } from '../server.js';

function startTestServer() {
  const server = createServer({ heartbeatMs: 60000 });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      });
    });
  });
}

function stopTestServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function rawHttpGetStatus(port, rawPath) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
    });
    sock.on('end', () => {
      const match = data.match(/^HTTP\/1\.1 (\d+)/);
      resolve(match ? Number(match[1]) : 0);
    });
    sock.on('error', reject);
  });
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    const waiters = [];

    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8'));
      if (waiters.length > 0) {
        waiters.shift()(parsed);
      } else {
        messages.push(parsed);
      }
    });

    ws.nextMessage = (timeoutMs = 2000) => {
      if (messages.length > 0) return Promise.resolve(messages.shift());
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
        waiters.push((msg) => {
          clearTimeout(timer);
          res(msg);
        });
      });
    };

    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

test('HTTP server serves SPA routes, static MIME types, health, and blocks traversal', async () => {
  const { server, port, baseUrl } = await startTestServer();
  try {
    for (const route of ['/', '/user1', '/user1/', '/user2', '/user2/']) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /text\/html/);
      const html = await res.text();
      assert.ok(html.includes('Sound Latency Checker'));
    }

    const cssRes = await fetch(`${baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type'), /text\/css/);

    const jsRes = await fetch(`${baseUrl}/js/dsp.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type'), /javascript/);

    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    // Path traversal blocked (403 on encoded .. and 404 on outside-public filename)
    assert.equal(await rawHttpGetStatus(port, '/%2e%2e/server.js'), 403);
    assert.equal(await rawHttpGetStatus(port, '/server.js'), 404);
  } finally {
    await stopTestServer(server);
  }
});

test('WebSocket endpoint pairs rooms, caches calibration, relays messages, and cleans up', async () => {
  const { server, wsUrl } = await startTestServer();
  try {
    // Invalid role rejected with 4000
    const badWs = new WebSocket(`${wsUrl}?room=r1&role=3`);
    const badCloseCode = await new Promise((resolve) => {
      badWs.once('close', (code) => resolve(code));
    });
    assert.equal(badCloseCode, 4000);

    // User 1 connects and sends calibration_update before User 2 joins
    const ws1 = await connectWs(`${wsUrl}?room=lab1&role=1`);
    const status1 = await ws1.nextMessage();
    assert.equal(status1.type, 'peer_status');
    assert.equal(status1.user1Connected, true);
    assert.equal(status1.user2Connected, false);

    ws1.send(JSON.stringify({ type: 'calibration_update', medianMs: 64.2, spreadMs: 0.3 }));

    // User 2 joins and immediately receives cached User 1 calibration in peer_status
    const ws2 = await connectWs(`${wsUrl}?room=lab1&role=2`);
    const status2 = await ws2.nextMessage();
    assert.equal(status2.user1Connected, true);
    assert.equal(status2.user2Connected, true);
    assert.equal(status2.user1Calibration.medianMs, 64.2);

    const status1After = await ws1.nextMessage();
    assert.equal(status1After.user2Connected, true);

    // Relay check: User 2 sends chirp_reply_meta -> User 1 receives with fromRole: 2
    ws2.send(JSON.stringify({ type: 'chirp_reply_meta', trialId: 1, d2_ms: 500.4 }));
    const relayed = await ws1.nextMessage();
    assert.equal(relayed.type, 'chirp_reply_meta');
    assert.equal(relayed.fromRole, 2);
    assert.equal(relayed.d2_ms, 500.4);

    // Duplicate role 2 connection replaces older socket with code 4001
    const oldClosedPromise = new Promise((resolve) => ws2.once('close', (code) => resolve(code)));
    const ws2Replacement = await connectWs(`${wsUrl}?room=lab1&role=2`);
    assert.equal(await oldClosedPromise, 4001);
    await ws2Replacement.nextMessage(); // peer_status
    await ws1.nextMessage(); // peer_status from replacement

    // Cleanup on disconnect removes room from Map
    ws1.close();
    ws2Replacement.close();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(server.rooms.size, 0);
  } finally {
    await stopTestServer(server);
  }
});

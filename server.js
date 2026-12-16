import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

const RELAY_TYPES = new Set([
  'clock_ping',
  'clock_pong',
  'calibration_update',
  'start_run',
  'stop_run',
  'trial_armed',
  'chirp_reply_meta',
  'trial_result',
  'run_complete',
  'test_chirp_notice',
]);

const SPA_ROUTES = new Set(['/', '/user1', '/user1/', '/user2', '/user2/']);

export function sanitizeRoomId(rawRoom) {
  if (typeof rawRoom !== 'string') return 'default';
  const trimmed = rawRoom.trim();
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(trimmed)) return trimmed;
  const cleaned = trimmed.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return cleaned || 'default';
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendSocketJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function createServer(options = {}) {
  const publicDir = path.resolve(options.publicDir || DEFAULT_PUBLIC_DIR);
  const rooms = new Map();
  const heartbeatMs = options.heartbeatMs ?? 25000;

  function getOrCreateRoom(roomId) {
    let state = rooms.get(roomId);
    if (!state) {
      state = {
        1: null,
        2: null,
        calibration: { 1: null, 2: null },
      };
      rooms.set(roomId, state);
    }
    return state;
  }

  function broadcastPeerStatus(roomId) {
    const state = rooms.get(roomId);
    if (!state) return;
    const msg = {
      type: 'peer_status',
      room: roomId,
      user1Connected: Boolean(state[1] && state[1].readyState === WebSocket.OPEN),
      user2Connected: Boolean(state[2] && state[2].readyState === WebSocket.OPEN),
      user1Calibration: state.calibration[1],
      user2Calibration: state.calibration[2],
    };
    sendSocketJson(state[1], msg);
    sendSocketJson(state[2], msg);
  }

  async function handleRequest(req, res) {
    try {
      const method = req.method || 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      const rawUrlPath = (req.url || '/').split('?')[0];
      let rawDecodedPath;
      try {
        rawDecodedPath = decodeURIComponent(rawUrlPath);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }

      if (
        rawDecodedPath.includes('\0') ||
        rawDecodedPath.includes('\\') ||
        rawDecodedPath.split('/').some((seg) => seg === '..')
      ) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      const url = new URL(req.url || '/', 'http://localhost');
      const rawPathname = url.pathname;

      if (rawPathname === '/health') {
        sendJson(res, 200, { ok: true, rooms: rooms.size });
        return;
      }

      let decodedPathname;
      try {
        decodedPathname = decodeURIComponent(rawPathname);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }

      if (decodedPathname.includes('\0') || decodedPathname.includes('\\')) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      const targetPath = SPA_ROUTES.has(decodedPathname)
        ? path.join(publicDir, 'index.html')
        : path.resolve(publicDir, `.${decodedPathname}`);

      if (targetPath !== publicDir && !targetPath.startsWith(publicDir + path.sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      if (decodedPathname.split('/').some((seg) => seg === '..')) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      let stat;
      try {
        stat = await fsp.stat(targetPath);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      if (!stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(targetPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const headers = {
        'Content-Type': contentType,
        'Content-Length': stat.size,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      };

      res.writeHead(200, headers);
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const data = await fsp.readFile(targetPath);
      res.end(data);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('Internal Server Error');
    }
  }

  const tlsCert = options.tlsCert ?? process.env.TLS_CERT;
  const tlsKey = options.tlsKey ?? process.env.TLS_KEY;

  const server =
    tlsCert && tlsKey
      ? https.createServer(
          {
            cert: fs.readFileSync(tlsCert),
            key: fs.readFileSync(tlsKey),
          },
          handleRequest
        )
      : http.createServer(handleRequest);

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const role = url.searchParams.get('role');
    if (role !== '1' && role !== '2') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.close(4000, 'Invalid role; expected role=1 or role=2');
      });
      return;
    }

    const roomId = sanitizeRoomId(url.searchParams.get('room'));
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.roomId = roomId;
      ws.role = role;
      ws.isAlive = true;

      const state = getOrCreateRoom(roomId);
      const existing = state[role];
      if (existing && existing !== ws) {
        try {
          existing.close(4001, 'Replaced by newer connection');
        } catch {
          existing.terminate();
        }
      }
      state[role] = ws;
      broadcastPeerStatus(roomId);

      ws.on('pong', () => {
        ws.isAlive = true;
      });

      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object' || !RELAY_TYPES.has(msg.type)) {
          return;
        }

        const currentState = rooms.get(roomId);
        if (!currentState || currentState[role] !== ws) return;

        const outbound = { ...msg, fromRole: Number(role) };
        if (msg.type === 'calibration_update') {
          currentState.calibration[role] = outbound;
        }

        const peerRole = role === '1' ? '2' : '1';
        sendSocketJson(currentState[peerRole], outbound);
      });

      ws.on('close', () => {
        const currentState = rooms.get(roomId);
        if (!currentState || currentState[role] !== ws) return;

        currentState[role] = null;
        currentState.calibration[role] = null;

        if (!currentState[1] && !currentState[2]) {
          rooms.delete(roomId);
        } else {
          broadcastPeerStatus(roomId);
        }
      });
    });
  });

  const heartbeatInterval = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch {
        client.terminate();
      }
    }
  }, heartbeatMs);
  heartbeatInterval.unref?.();

  const originalClose = server.close.bind(server);
  server.close = (cb) => {
    clearInterval(heartbeatInterval);
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    return originalClose(cb);
  };

  server.wss = wss;
  server.rooms = rooms;
  return server;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const server = createServer();
  server.listen(port, host, () => {
    const proto = process.env.TLS_CERT && process.env.TLS_KEY ? 'https' : 'http';
    console.log(`Sound Latency Checker listening on ${proto}://${host}:${port}`);
    console.log(`  User 1: ${proto}://localhost:${port}/user1`);
    console.log(`  User 2: ${proto}://localhost:${port}/user2`);
  });
}

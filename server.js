'use strict';

// Salinha — sinalização WebRTC + chat em tempo real.
// O áudio, vídeo e compartilhamento de tela continuam trafegando via WebRTC P2P.

const http = require('http');
const { randomUUID } = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const MAX_PEOPLE = 8;
const HEARTBEAT_MS = 25_000;
const MAX_MESSAGE_BYTES = 64 * 1024;

const DEFAULT_ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

function loadIceServers() {
  if (!process.env.ICE_SERVERS) return DEFAULT_ICE;
  try {
    const value = JSON.parse(process.env.ICE_SERVERS);
    if (!Array.isArray(value) || value.length === 0) throw new Error('ICE_SERVERS precisa ser uma lista JSON não vazia.');
    return value;
  } catch (error) {
    console.error('ICE_SERVERS inválido; usando STUN padrão:', error.message);
    return DEFAULT_ICE;
  }
}

const ICE_SERVERS = loadIceServers();
const allowedOrigins = (process.env.ALLOWED_ORIGIN || '*')
  .split(',').map(value => value.trim()).filter(Boolean);

function originAllowed(origin) {
  return !origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin);
}

function setCommonHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
}

const server = http.createServer((req, res) => {
  setCommonHeaders(res);
  const origin = req.headers.origin;

  if (!originAllowed(origin)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, error: 'origin_not_allowed' }));
  }

  if (origin && !allowedOrigins.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else if (allowedOrigins.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  if (req.method !== 'GET') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
  }

  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      ok: true,
      service: 'salinha',
      uptimeSeconds: Math.floor(process.uptime()),
      rooms: rooms.size,
      connections: wss.clients.size,
    }));
  }
  if (pathname === '/ice') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(ICE_SERVERS));
  }

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Salinha signaling server is running.');
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_MESSAGE_BYTES,
  perMessageDeflate: false,
  clientTracking: true,
});

const rooms = new Map(); // roomCode -> Map(participantId -> participant)
let shuttingDown = false;

function send(ws, message) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch (error) {
    console.warn('Falha ao enviar mensagem WebSocket:', error.message);
    return false;
  }
}

function broadcast(room, message, except) {
  for (const participant of room.values()) {
    if (participant.ws !== except) send(participant.ws, message);
  }
}

function publicParticipant(participant) {
  return {
    id: participant.id,
    name: participant.name,
    mainId: participant.mainId,
    cam: participant.cam,
    mic: participant.mic,
    screenId: participant.screenId,
  };
}

function cleanRoomCode(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
}

function cleanName(value) {
  const name = String(value || 'Convidado').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
  return name || 'Convidado';
}

function removeParticipant(ws, participant) {
  if (!participant || !participant.room) return;
  const room = participant.room;
  // Uma conexão antiga pode fechar depois de uma reconexão. Só removemos
  // o participante se esta ainda for a conexão registrada para ele.
  if (room.get(participant.id)?.ws !== ws) return;
  room.delete(participant.id);
  broadcast(room, { type: 'leave', id: participant.id });
  if (room.size === 0) rooms.delete(participant.code);
}

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname !== '/' || !originAllowed(req.headers.origin) || shuttingDown) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', ws => {
  let participant = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', raw => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      send(ws, { type: 'error', code: 'invalid_json', message: 'Mensagem inválida.' });
      return;
    }
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'join' && !participant) {
      const code = cleanRoomCode(message.room);
      if (!code) return send(ws, { type: 'error', code: 'invalid_room', message: 'Código de sala inválido.' });

      let room = rooms.get(code);
      if (!room) {
        room = new Map();
        rooms.set(code, room);
      }
      if (room.size >= MAX_PEOPLE) {
        send(ws, { type: 'full', limit: MAX_PEOPLE });
        ws.close(4000, 'room_full');
        return;
      }

      participant = {
        id: `p${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        ws,
        room,
        code,
        name: cleanName(message.name),
        mainId: String(message.mainId || '').slice(0, 64),
        cam: false,
        mic: false,
        screenId: null,
      };

      const existing = [...room.values()].map(publicParticipant);
      room.set(participant.id, participant);
      send(ws, { type: 'welcome', id: participant.id, peers: existing });
      broadcast(room, { type: 'join', peer: publicParticipant(participant) }, ws);
      return;
    }

    if (!participant) return;
    const room = participant.room;

    if (message.type === 'signal') {
      const targetId = String(message.to || '').slice(0, 64);
      const target = room.get(targetId);
      if (target && message.data && typeof message.data === 'object') {
        send(target.ws, { type: 'signal', from: participant.id, data: message.data });
      }
      return;
    }

    if (message.type === 'chat') {
      const text = String(message.text || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, 500);
      if (text) broadcast(room, { type: 'chat', from: participant.id, name: participant.name, text });
      return;
    }

    if (message.type === 'state') {
      participant.cam = Boolean(message.cam);
      participant.mic = Boolean(message.mic);
      participant.screenId = message.screenId ? String(message.screenId).slice(0, 64) : null;
      broadcast(room, { type: 'state', peer: publicParticipant(participant) }, ws);
    }
  });

  ws.on('close', () => removeParticipant(ws, participant));
  ws.on('error', error => console.warn('WebSocket client error:', error.message));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch { ws.terminate(); }
  }
}, HEARTBEAT_MS);
heartbeat.unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Salinha signaling server ouvindo na porta ${PORT}`);
});

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: encerrando servidor Salinha...`);
  clearInterval(heartbeat);
  for (const ws of wss.clients) ws.close(1001, 'server_shutdown');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

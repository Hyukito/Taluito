'use strict';

// Salinha — autenticação Turso/libSQL + sinalização WebRTC + chat em tempo real.
// Áudio, vídeo e compartilhamento continuam trafegando via WebRTC P2P.

const http = require('http');
const path = require('path');
const fs = require('fs');
const {
  randomUUID, randomBytes, createHash, scryptSync, timingSafeEqual,
} = require('crypto');
const { pathToFileURL } = require('url');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const MAX_PEOPLE = 8;
const HEARTBEAT_MS = 25_000;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_HTTP_BODY_BYTES = 8 * 1024;
const SESSION_DAYS = 30;
const SCRYPT_OPTIONS = { N: 1 << 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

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
// Quando as duas variáveis do Turso estão presentes, o banco remoto é usado.
// Sem elas, o projeto funciona localmente com um arquivo libSQL/SQLite.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
let db = null;
let databaseDescription = '';
let heartbeat = null;

async function initializeDatabase() {
  const databaseUrl = String(process.env.TURSO_DATABASE_URL || '').trim();
  const authToken = String(process.env.TURSO_AUTH_TOKEN || '').trim();
  if (Boolean(databaseUrl) !== Boolean(authToken)) {
    throw new Error('Configure TURSO_DATABASE_URL e TURSO_AUTH_TOKEN juntos, ou deixe ambos vazios para usar o banco local.');
  }

  const { createClient } = await import('@libsql/client');
  let url = databaseUrl;
  const config = {};

  if (databaseUrl) {
    config.url = databaseUrl;
    config.authToken = authToken;
    databaseDescription = 'Turso Cloud (banco remoto)';
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    url = pathToFileURL(path.join(DATA_DIR, 'salinha.sqlite')).href;
    config.url = url;
    databaseDescription = `banco local: ${path.join(DATA_DIR, 'salinha.sqlite')}`;
  }

  db = createClient(config);
  await db.batch([
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      nickname TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id)',
    'CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions(expires_at)',
  ], 'write');
  await db.execute({ sql: 'DELETE FROM sessions WHERE expires_at <= ?', args: [Date.now()] });
}

async function execute(sql, args = []) {
  if (!db) throw new Error('Banco de dados ainda não foi inicializado.');
  return db.execute({ sql, args });
}

async function queryOne(sql, args = []) {
  const result = await execute(sql, args);
  return result.rows[0] || null;
}

const queries = {
  userByUsername: username => queryOne(
    'SELECT id, username, nickname, password_salt, password_hash FROM users WHERE username = ?', [username]),
  insertUser: (id, username, nickname, salt, hash, createdAt) => execute(
    'INSERT INTO users (id, username, nickname, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, username, nickname, salt, hash, createdAt]),
  insertSession: (tokenHash, userId, expiresAt, createdAt) => execute(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [tokenHash, userId, expiresAt, createdAt]),
  sessionUser: (tokenHash, now) => queryOne(`SELECT u.id, u.username, u.nickname FROM sessions s
    JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`, [tokenHash, now]),
  deleteSession: tokenHash => execute('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]),
  cleanupSessions: now => execute('DELETE FROM sessions WHERE expires_at <= ?', [now]),
  accountCount: async () => {
    const row = await queryOne('SELECT COUNT(*) AS total FROM users');
    return Number(row?.total || 0);
  },
};

function originAllowed(origin) {
  return !origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin);
}

function setCommonHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_HTTP_BODY_BYTES) {
      reject(Object.assign(new Error('Corpo da requisição muito grande.'), { status: 413 }));
      req.resume();
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_HTTP_BODY_BYTES) {
        reject(Object.assign(new Error('Corpo da requisição muito grande.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Envie um JSON válido.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function cleanUsername(value) {
  return String(value || '').trim().toLowerCase();
}

function cleanNickname(value, fallback) {
  const nickname = String(value || fallback || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
  return nickname || String(fallback || 'Convidado').slice(0, 24);
}

function passwordHash(password, saltHex) {
  return scryptSync(password, Buffer.from(saltHex, 'hex'), 64, SCRYPT_OPTIONS).toString('hex');
}

function tokenDigest(token) {
  return createHash('sha256').update(token).digest('hex');
}

function bearerToken(req) {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+([A-Za-z0-9_-]{40,100})$/i);
  return match ? match[1] : '';
}

async function sessionUser(token) {
  if (!token) return null;
  try {
    return await queries.sessionUser(tokenDigest(token), Date.now());
  } catch (error) {
    console.error('Falha ao validar sessão:', error.message);
    return null;
  }
}

async function createSession(userId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  const expiresAt = now + SESSION_DAYS * 24 * 60 * 60 * 1000;
  await queries.insertSession(tokenDigest(token), userId, expiresAt, now);
  return { token, expiresAt };
}

// Limite simples por IP para dificultar tentativas automatizadas de senha.
const authAttempts = new Map();
function allowAuthAttempt(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  let entry = authAttempts.get(ip);
  if (!entry || now - entry.startedAt > windowMs) entry = { startedAt: now, count: 0 };
  entry.count += 1;
  authAttempts.set(ip, entry);
  if (authAttempts.size > 5000) {
    for (const [key, value] of authAttempts) if (now - value.startedAt > windowMs) authAttempts.delete(key);
  }
  return entry.count <= 12;
}

const rooms = new Map(); // roomCode -> Map(participantId -> participant)
let shuttingDown = false;

const server = http.createServer(async (req, res) => {
  setCommonHeaders(res);
  const origin = req.headers.origin;

  if (!originAllowed(origin)) return json(res, 403, { ok: false, error: 'origin_not_allowed' });
  if (origin && !allowedOrigins.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else if (allowedOrigins.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const pathname = new URL(req.url, 'http://localhost').pathname;

  try {
    if (pathname === '/api/register' && req.method === 'POST') {
      if (!allowAuthAttempt(req)) return json(res, 429, { ok: false, error: 'Muitas tentativas. Aguarde 15 minutos e tente novamente.' });
      const body = await readJsonBody(req);
      const username = cleanUsername(body.username);
      const password = String(body.password || '');
      if (!/^[a-z0-9_.-]{3,24}$/.test(username)) {
        return json(res, 400, { ok: false, error: 'O login deve ter de 3 a 24 caracteres: letras, números, ponto, hífen ou sublinhado.' });
      }
      if (password.length < 8 || password.length > 128) {
        return json(res, 400, { ok: false, error: 'A senha precisa ter entre 8 e 128 caracteres.' });
      }
      if (await queries.userByUsername(username)) return json(res, 409, { ok: false, error: 'Esse login já está em uso.' });

      const id = randomUUID();
      const salt = randomBytes(16).toString('hex');
      const hash = passwordHash(password, salt);
      const nickname = cleanNickname(body.nickname, username);
      await queries.insertUser(id, username, nickname, salt, hash, Date.now());
      const session = await createSession(id);
      const user = { id, username, nickname };
      return json(res, 201, { ok: true, token: session.token, expiresAt: session.expiresAt, user });
    }

    if (pathname === '/api/login' && req.method === 'POST') {
      if (!allowAuthAttempt(req)) return json(res, 429, { ok: false, error: 'Muitas tentativas. Aguarde 15 minutos e tente novamente.' });
      const body = await readJsonBody(req);
      const username = cleanUsername(body.username);
      const password = String(body.password || '');
      if (!/^[a-z0-9_.-]{3,24}$/.test(username) || password.length > 128 || !password) {
        return json(res, 400, { ok: false, error: 'Informe um login e uma senha válidos.' });
      }
      const stored = await queries.userByUsername(username);
      // Executa scrypt mesmo quando o usuário não existe para reduzir diferença de tempo.
      const salt = stored?.password_salt || '00112233445566778899aabbccddeeff';
      const computed = Buffer.from(passwordHash(password, salt), 'hex');
      const expected = Buffer.from(stored?.password_hash || '00'.repeat(64), 'hex');
      const valid = stored && computed.length === expected.length && timingSafeEqual(computed, expected);
      if (!valid) return json(res, 401, { ok: false, error: 'Login ou senha incorretos.' });

      const session = await createSession(stored.id);
      return json(res, 200, {
        ok: true,
        token: session.token,
        expiresAt: session.expiresAt,
        user: { id: stored.id, username: stored.username, nickname: stored.nickname },
      });
    }

    if (pathname === '/api/me' && req.method === 'GET') {
      const user = await sessionUser(bearerToken(req));
      if (!user) return json(res, 401, { ok: false, error: 'Sessão expirada. Entre novamente.' });
      return json(res, 200, { ok: true, user });
    }

    if (pathname === '/api/logout' && req.method === 'POST') {
      const token = bearerToken(req);
      if (token) await queries.deleteSession(tokenDigest(token));
      return json(res, 200, { ok: true });
    }

    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method_not_allowed' });

    if (pathname === '/health') {
      return json(res, 200, {
        ok: true,
        service: 'salinha',
        uptimeSeconds: Math.floor(process.uptime()),
        rooms: rooms.size,
        connections: wss.clients.size,
        accounts: await queries.accountCount(),
      });
    }
    if (pathname === '/ice') return json(res, 200, ICE_SERVERS);

    return json(res, 404, { ok: false, error: 'not_found' });
  } catch (error) {
    console.error('Erro na requisição HTTP:', error.message);
    if (!res.headersSent) json(res, error.status || 500, { ok: false, error: error.status ? error.message : 'Erro interno do servidor.' });
    else res.end();
  }
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_MESSAGE_BYTES,
  perMessageDeflate: false,
  clientTracking: true,
});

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
  let joinPending = false;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', async raw => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      send(ws, { type: 'error', code: 'invalid_json', message: 'Mensagem inválida.' });
      return;
    }
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'join' && !participant) {
      if (joinPending) return;
      joinPending = true;
      const account = await sessionUser(String(message.token || ''));
      joinPending = false;
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!account) {
        send(ws, { type: 'error', code: 'auth_required', message: 'Sua sessão expirou. Entre novamente na sua conta.' });
        ws.close(4001, 'authentication_required');
        return;
      }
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
        userId: account.id,
        name: cleanNickname(account.nickname, account.username),
        mainId: String(message.mainId || '').slice(0, 64),
        cam: false,
        mic: false,
        screenId: null,
      };

      const existing = [...room.values()].map(publicParticipant);
      room.set(participant.id, participant);
      send(ws, { type: 'welcome', id: participant.id, name: participant.name, peers: existing });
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

function startHeartbeat() {
  heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { ws.terminate(); }
    }
    queries.cleanupSessions(Date.now()).catch(error => {
      console.warn('Falha ao limpar sessões expiradas:', error.message);
    });
  }, HEARTBEAT_MS);
  heartbeat.unref();
}

async function startServer() {
  await initializeDatabase();
  startHeartbeat();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Salinha signaling server ouvindo na porta ${PORT}`);
    console.log(`Banco de dados: ${databaseDescription}`);
  });
}

startServer().catch(error => {
  console.error('Não foi possível iniciar o Salinha:', error.message);
  process.exit(1);
});

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: encerrando servidor Salinha...`);
  if (heartbeat) clearInterval(heartbeat);
  for (const ws of wss.clients) ws.close(1001, 'server_shutdown');
  server.close(() => {
    try { db?.close(); } catch {}
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

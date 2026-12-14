// Salinha — servidor de sinalização (WebRTC) + chat. Só depende de "ws".
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PEOPLE = 8; // malha P2P: acima disso a banda de upload não aguenta
const ICE = process.env.ICE_SERVERS // opcional: JSON com servidores STUN/TURN
  ? JSON.parse(process.env.ICE_SERVERS)
  : [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];

const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  if (req.url.startsWith('/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, service: 'salinha' }));
  }
  if (req.url.startsWith('/ice')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(ICE));
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const rooms = new Map(); // código -> Map(id -> pessoa)
const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
const bcast = (room, m, except) => room.forEach(p => p.ws !== except && send(p.ws, m));
const pub = p => ({ id: p.id, name: p.name, mainId: p.mainId, cam: p.cam, mic: p.mic, screenId: p.screenId });
let counter = 0;

wss.on('connection', ws => {
  let code, room, me;
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.type === 'join' && !me) {
      code = String(m.room || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
      if (!code) return;
      room = rooms.get(code) || rooms.set(code, new Map()).get(code);
      if (room.size >= MAX_PEOPLE) { send(ws, { type: 'full' }); return ws.close(); }
      me = {
        id: 'p' + ++counter, ws, cam: false, mic: false, screenId: null,
        name: String(m.name || 'Convidado').slice(0, 24),
        mainId: String(m.mainId || '').slice(0, 64),
      };
      send(ws, { type: 'welcome', id: me.id, peers: [...room.values()].map(pub) });
      room.set(me.id, me);
      bcast(room, { type: 'join', peer: pub(me) }, ws);
      return;
    }
    if (!me) return;

    if (m.type === 'signal') {            // repassa oferta/resposta/ICE para uma pessoa
      const to = room.get(m.to);
      if (to) send(to.ws, { type: 'signal', from: me.id, data: m.data });
    } else if (m.type === 'chat') {       // chat para todos, inclusive quem enviou
      const text = String(m.text || '').trim().slice(0, 500);
      if (text) bcast(room, { type: 'chat', from: me.id, name: me.name, text });
    } else if (m.type === 'state') {      // câmera / microfone / id da transmissão de tela
      me.cam = !!m.cam; me.mic = !!m.mic;
      me.screenId = m.screenId ? String(m.screenId).slice(0, 64) : null;
      bcast(room, { type: 'state', peer: pub(me) }, ws);
    }
  });

  ws.on('close', () => {
    if (!me) return;
    room.delete(me.id);
    bcast(room, { type: 'leave', id: me.id });
    if (!room.size) rooms.delete(code);
  });
});

// mantém conexões vivas atrás de proxies e derruba as mortas
setInterval(() => wss.clients.forEach(ws => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false; ws.ping();
}), 30000);

server.listen(PORT, () => console.log(`Salinha rodando em http://localhost:${PORT}`));

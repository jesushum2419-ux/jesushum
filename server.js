// PasaFull — servidor de señalización + archivos estáticos.
// Los archivos NUNCA pasan por aquí: van directo entre dispositivos (WebRTC).
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MAX_POR_SALA = 10;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json; charset=utf-8',
};

function ipsLan() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

// --- Respaldo TURN de Cloudflare (1.000 GB/mes gratis) ---
// Si las redes no permiten conexión directa (datos móviles, WiFi de empresa/hotel),
// el tráfico pasa cifrado por Cloudflare. Credenciales temporales, renovadas solas.
let cfCache = { servers: null, vence: 0 };
async function iceCloudflare() {
  const id = process.env.CF_TURN_KEY_ID, token = process.env.CF_TURN_API_TOKEN;
  if (!id || !token) return null;
  if (cfCache.servers && Date.now() < cfCache.vence) return cfCache.servers;
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${id}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 86400 }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const servers = Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers];
    cfCache = { servers, vence: Date.now() + 12 * 3600 * 1000 }; // se renueva cada 12 h
    return servers;
  } catch (e) {
    console.error('No se pudieron obtener credenciales TURN de Cloudflare:', e.message);
    return cfCache.servers; // si falla, usa las anteriores (si existen)
  }
}

async function iceServers() {
  const cf = await iceCloudflare();
  if (cf) return cf;
  const list = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  // TURN propio opcional (coturn u otro proveedor)
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL.split(',').map(s => s.trim()),
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || '',
    });
  }
  return list;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/config') {
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      iceServers: await iceServers(),
      lanUrls: ipsLan().map(ip => `http://${ip}:${PORT}`),
    }));
  }

  if (url.pathname === '/compartir') { res.writeHead(303, { Location: '/' }); return res.end(); }

  if (url.pathname === '/qr') {
    const d = (url.searchParams.get('d') || '').slice(0, 500);
    try {
      const svg = await QRCode.toString(d || ' ', { type: 'svg', margin: 1, width: 220 });
      res.writeHead(200, { 'Content-Type': MIME['.svg'], 'Cache-Control': 'no-store' });
      return res.end(svg);
    } catch { res.writeHead(400); return res.end(); }
  }

  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('No encontrado'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// ---------- Señalización por salas ----------
const salas = new Map(); // codigo -> Map(id -> { ws, name })
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

const enviar = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
const difundir = (sala, exceptoId, m) => { for (const [id, p] of sala) if (id !== exceptoId) enviar(p.ws, m); };

function nuevoCodigo() {
  let c;
  do { c = String(crypto.randomInt(0, 1e6)).padStart(6, '0'); } while (salas.has(c));
  return c;
}

function unir(ws, codigo, id, name) {
  const sala = salas.get(codigo);
  id = String(id || '').replace(/[^\w-]/g, '').slice(0, 40) || crypto.randomBytes(8).toString('hex');
  name = String(name || 'Dispositivo').slice(0, 40);
  const previo = sala.get(id);
  if (!previo && sala.size >= MAX_POR_SALA) return enviar(ws, { type: 'error', msg: 'La sala está llena' });
  if (previo && previo.ws !== ws) { previo.ws.reemplazado = true; previo.ws.close(4000, 'reemplazado'); }
  if (ws.room && ws.room !== codigo) salir(ws);

  ws.room = codigo; ws.id = id;
  sala.set(id, { ws, name });
  const otros = [...sala].filter(([k]) => k !== id).map(([k, v]) => ({ id: k, name: v.name }));
  enviar(ws, { type: 'joined', room: codigo, id, peers: otros });
  if (!previo) difundir(sala, id, { type: 'peer-joined', id, name });
}

function salir(ws) {
  if (ws.reemplazado || !ws.room) return;
  const codigo = ws.room;
  const sala = salas.get(codigo);
  ws.room = null;
  if (!sala || sala.get(ws.id)?.ws !== ws) return;
  sala.delete(ws.id);
  difundir(sala, null, { type: 'peer-left', id: ws.id });
  if (sala.size === 0) {
    // Se guarda 10 min por si alguien se reconecta
    setTimeout(() => { if (salas.get(codigo)?.size === 0) salas.delete(codigo); }, 10 * 60 * 1000);
  }
}

wss.on('connection', ws => {
  ws.vivo = true;
  ws.on('pong', () => { ws.vivo = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    switch (m.type) {
      case 'create': {
        const c = nuevoCodigo();
        salas.set(c, new Map());
        unir(ws, c, m.id, m.name);
        break;
      }
      case 'join': {
        const c = String(m.room || '');
        if (!salas.has(c)) return enviar(ws, { type: 'error', msg: 'Esa sala no existe o ya expiró' });
        unir(ws, c, m.id, m.name);
        break;
      }
      case 'signal': {
        const destino = salas.get(ws.room)?.get(String(m.to));
        if (destino) enviar(destino.ws, { type: 'signal', from: ws.id, data: m.data });
        break;
      }
      case 'leave': salir(ws); break;
      case 'ping': enviar(ws, { type: 'pong' }); break;
    }
  });
  ws.on('close', () => salir(ws));
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.vivo) { ws.terminate(); continue; }
    ws.vivo = false; ws.ping();
  }
}, 25000);

server.listen(PORT, async () => {
  console.log(`\n  PasaFull listo en http://localhost:${PORT}`);
  const ips = ipsLan();
  for (const ip of ips) console.log(`  En tu red WiFi:  http://${ip}:${PORT}`);
  if (ips[0]) {
    try {
      console.log('\n  Escanea con el celular (misma WiFi):\n');
      console.log(await QRCode.toString(`http://${ips[0]}:${PORT}`, { type: 'terminal', small: true }));
    } catch {}
  }
});

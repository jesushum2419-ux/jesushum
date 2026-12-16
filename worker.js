// PasaFull en Cloudflare Workers (gratis, sin tarjeta).
// Hace lo mismo que server.js: salas de señalización, QR y credenciales TURN.
// Los archivos NUNCA pasan por aquí: van directo entre dispositivos (o por el relevo TURN).
import { DurableObject } from 'cloudflare:workers';
import QRCodeCore from 'qrcode/lib/core/qrcode.js';
import SvgTag from 'qrcode/lib/renderer/svg-tag.js';

const MAX_POR_SALA = 10;
const SALA_VACIA_MS = 10 * 60 * 1000;

// ---------- credenciales TURN de Cloudflare ----------
let cfCache = { servers: null, vence: 0 };
async function iceServers(env) {
  if (env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) {
    if (cfCache.servers && Date.now() < cfCache.vence) return cfCache.servers;
    try {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.CF_TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const servers = Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers];
      cfCache = { servers, vence: Date.now() + 12 * 3600 * 1000 };
      return servers;
    } catch (e) {
      console.error('TURN Cloudflare:', e.message);
      if (cfCache.servers) return cfCache.servers;
    }
  }
  const list = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  if (env.TURN_URL) list.push({ urls: env.TURN_URL.split(',').map(s => s.trim()), username: env.TURN_USER || '', credential: env.TURN_PASS || '' });
  return list;
}

const json = (obj) => new Response(JSON.stringify(obj), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/relevo') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Se esperaba WebSocket', { status: 426 });
      const sala = (url.searchParams.get('sala') || '').replace(/\D/g, '').slice(0, 6);
      const yo = (url.searchParams.get('yo') || '').replace(/[^\w-]/g, '').slice(0, 40);
      const otro = (url.searchParams.get('otro') || '').replace(/[^\w-]/g, '').slice(0, 40);
      if (!sala || !yo || !otro || yo === otro) return new Response('Datos inválidos', { status: 400 });
      const clave = sala + ':' + [yo, otro].sort().join(':');
      return env.RELEVO.get(env.RELEVO.idFromName(clave)).fetch(request);
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Se esperaba WebSocket', { status: 426 });
      return env.SALAS.get(env.SALAS.idFromName('global')).fetch(request);
    }

    // Si "Compartir -> PasaFull" llega antes de que el service worker esté listo
    if (url.pathname === '/compartir') return Response.redirect(new URL('/', url).toString(), 303);

    if (url.pathname === '/config') return json({ iceServers: await iceServers(env), lanUrls: [] });

    if (url.pathname === '/qr') {
      const d = (url.searchParams.get('d') || ' ').slice(0, 500);
      try {
        const svg = SvgTag.render(QRCodeCore.create(d, {}), { margin: 1, width: 220 });
        return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' } });
      } catch { return new Response('', { status: 400 }); }
    }

    return env.ASSETS.fetch(request);
  },
};

// ---------- Salas (Durable Object con WebSockets que hibernan) ----------
export class Salas extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Responde los "ping" del cliente sin despertar al objeto (no gasta cuota)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  async fetch() {
    const { 0: cliente, 1: servidor } = new WebSocketPair();
    this.ctx.acceptWebSocket(servidor);
    servidor.serializeAttachment({});
    return new Response(null, { status: 101, webSocket: cliente });
  }

  info(ws) { return ws.deserializeAttachment() || {}; }
  enviar(ws, m) { try { ws.send(JSON.stringify(m)); } catch {} }
  miembros(sala) {
    return this.ctx.getWebSockets().filter(ws => { const a = this.info(ws); return a.room === sala && !a.reemplazado; });
  }

  async nuevoCodigo() {
    for (;;) {
      const c = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, '0');
      if (!(await this.ctx.storage.get('sala:' + c)) && !this.miembros(c).length) return c;
    }
  }

  async existe(sala) {
    if (this.miembros(sala).length) return true;
    const s = await this.ctx.storage.get('sala:' + sala);
    if (!s) return false;
    if (s.vacia && Date.now() - s.vacia > SALA_VACIA_MS) { await this.ctx.storage.delete('sala:' + sala); return false; }
    return true;
  }

  async unir(ws, sala, id, name) {
    id = String(id || '').replace(/[^\w-]/g, '').slice(0, 40) || crypto.randomUUID().slice(0, 16);
    name = String(name || 'Dispositivo').slice(0, 40);
    const actual = this.info(ws);
    if (actual.room && actual.room !== sala) await this.salir(ws);

    const otrosWs = this.miembros(sala).filter(w => w !== ws);
    const previo = otrosWs.find(w => this.info(w).id === id);
    if (!previo && otrosWs.length >= MAX_POR_SALA) return this.enviar(ws, { type: 'error', msg: 'La sala está llena' });
    if (previo) { previo.serializeAttachment({ ...this.info(previo), reemplazado: true }); try { previo.close(1000, 'reemplazado'); } catch {} }

    ws.serializeAttachment({ room: sala, id, name });
    await this.ctx.storage.put('sala:' + sala, { vacia: 0 });
    const peers = otrosWs.filter(w => w !== previo).map(w => ({ id: this.info(w).id, name: this.info(w).name }));
    this.enviar(ws, { type: 'joined', room: sala, id, peers });
    if (!previo) for (const w of otrosWs) this.enviar(w, { type: 'peer-joined', id, name });
  }

  async salir(ws) {
    const a = this.info(ws);
    if (!a.room || a.reemplazado) return;
    ws.serializeAttachment({});
    const resto = this.miembros(a.room).filter(w => w !== ws);
    for (const w of resto) this.enviar(w, { type: 'peer-left', id: a.id });
    if (!resto.length) await this.ctx.storage.put('sala:' + a.room, { vacia: Date.now() });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 256 * 1024) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    switch (m.type) {
      case 'create': return this.unir(ws, await this.nuevoCodigo(), m.id, m.name);
      case 'join': {
        const sala = String(m.room || '');
        if (!(await this.existe(sala))) return this.enviar(ws, { type: 'error', msg: 'Esa sala no existe o ya expiró' });
        return this.unir(ws, sala, m.id, m.name);
      }
      case 'signal': {
        const a = this.info(ws);
        if (!a.room) return;
        const destino = this.miembros(a.room).find(w => this.info(w).id === String(m.to));
        if (destino) this.enviar(destino, { type: 'signal', from: a.id, data: m.data });
        return;
      }
      case 'leave': return this.salir(ws);
      case 'ping': return this.enviar(ws, { type: 'pong' });
    }
  }

  async webSocketClose(ws) { await this.salir(ws); }
  async webSocketError(ws) { await this.salir(ws); }
}

// ---------- Relevo: pasa los datos entre dos dispositivos cuando no pueden conectarse directo ----------
export class Relevo extends DurableObject {
  async fetch(request) {
    const yo = new URL(request.url).searchParams.get('yo').replace(/[^\w-]/g, '').slice(0, 40);
    for (const viejo of this.ctx.getWebSockets(yo)) { try { viejo.close(1000, 'reemplazado'); } catch {} }
    const { 0: cliente, 1: servidor } = new WebSocketPair();
    this.ctx.acceptWebSocket(servidor, [yo]);
    const todos = this.ctx.getWebSockets();
    const tags = new Set(todos.map(w => this.ctx.getTags(w)[0]));
    if (tags.size >= 2) for (const w of todos) { try { w.send('{"__relevo":"listo"}'); } catch {} }
    return new Response(null, { status: 101, webSocket: cliente });
  }
  otro(ws) {
    const mio = this.ctx.getTags(ws)[0];
    return this.ctx.getWebSockets().find(w => this.ctx.getTags(w)[0] !== mio);
  }
  async webSocketMessage(ws, msg) {
    const o = this.otro(ws);
    if (o) { try { o.send(msg); } catch {} }
  }
  async webSocketClose(ws) {
    const o = this.otro(ws);
    if (o) { try { o.send('{"__relevo":"cerrado"}'); o.close(1000, 'fin'); } catch {} }
  }
  async webSocketError(ws) { return this.webSocketClose(ws); }
}

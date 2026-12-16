// PasaFull — cliente. Transferencia P2P por WebRTC DataChannel, byte por byte, sin recomprimir.
'use strict';

const $ = s => document.querySelector(s);
const CHUNK = 64 * 1024;          // tamaño de cada mensaje
const LECTURA = 4 * 1024 * 1024;  // se lee el archivo en bloques de 4 MB
const BUF_ALTO = 8 * 1024 * 1024; // pausa si hay más de 8 MB en cola
const BUF_BAJO = 1 * 1024 * 1024; // reanuda al bajar de 1 MB
const AGRUPAR = 32 * 1024 * 1024; // el receptor agrupa trozos en Blobs de 32 MB (menos RAM)

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

let ws = null, sala = null, saliendo = false;
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }], lanUrls = [];
// Un id por pestaña (sessionStorage): sobrevive a recargas, pero dos pestañas no se pisan
const miId = (() => {
  try { let v = sessionStorage.getItem('pf-id'); if (!v) { v = rid(); sessionStorage.setItem('pf-id', v); } return v; }
  catch { return rid(); }
})();
const peers = new Map();   // id -> { id, name, pc, dc, cola, enviando, rx, pendientes }
const envios = new Map();  // id de envío -> item
const recibidos = [];      // { nombre, url, blob }

// ---------- utilidades ----------
function dispositivo() {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android' : 'Tablet Android';
  if (/Windows/.test(ua)) return 'PC Windows';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Dispositivo';
}
const esIOS = () => /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
function tam(b) {
  if (b < 1024) return b + ' B';
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
  return b.toFixed(b < 10 ? 2 : 1) + ' ' + u[i];
}
const vel = (bytes, ms) => ms > 0 ? tam(bytes / (ms / 1000)) + '/s' : '';
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function setEstado(t, ok = false) { const e = $('#estado'); e.textContent = t; e.classList.toggle('ok', ok); }
function mostrarError(t) { $('#error').textContent = t || ''; }
function nombreLocal() { return ($('#nombre').value.trim() || dispositivo()).slice(0, 40); }

// ---------- señalización ----------
function conectar() {
  return new Promise((resolve, reject) => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const s = new WebSocket(`${proto}://${location.host}/ws`);
    s.onopen = () => { ws = s; setEstado('Conectado', true); resolve(); };
    s.onerror = () => reject(new Error('No se pudo conectar al servidor'));
    s.onmessage = e => { try { alMensaje(JSON.parse(e.data)); } catch (err) { console.error(err); } };
    s.onclose = (ev) => {
      if (ws === s) ws = null;
      if (ev && ev.reason === 'reemplazado') { setEstado('Abierta en otra pestaña'); return; }
      if (sala && !saliendo) {
        setEstado('Reconectando…');
        setTimeout(() => conectar().then(() => enviarWS({ type: 'join', room: sala, id: miId, name: nombreLocal() })).catch(() => {}), 2000);
      } else setEstado('Desconectado');
    };
  });
}
const enviarWS = m => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

async function cargarConfig() {
  try {
    const cfg = await (await fetch('/config', { cache: 'no-store' })).json();
    if (cfg.iceServers && cfg.iceServers.length) iceServers = cfg.iceServers;
    lanUrls = cfg.lanUrls || [];
  } catch {}
}
async function asegurarWS() {
  setEstado('Conectando…');
  await cargarConfig();
  if (!ws || ws.readyState !== 1) await conectar();
}
// Señal cada 50 s para que el servidor no se duerma mientras estás en una sala
setInterval(() => { if (sala) enviarWS({ type: 'ping' }); }, 50000);

async function crearSala() {
  mostrarError('');
  try { await asegurarWS(); enviarWS({ type: 'create', id: miId, name: nombreLocal() }); }
  catch (e) { mostrarError(e.message); }
}
async function unirse(codigo) {
  codigo = String(codigo || '').replace(/\D/g, '');
  if (codigo.length !== 6) return mostrarError('El código tiene 6 dígitos');
  mostrarError('');
  try { await asegurarWS(); enviarWS({ type: 'join', room: codigo, id: miId, name: nombreLocal() }); }
  catch (e) { mostrarError(e.message); }
}

function alMensaje(m) {
  switch (m.type) {
    case 'joined':
      sala = m.room; mostrarSala();
      for (const p of m.peers) {
        if (peers.has(p.id)) { peers.get(p.id).name = p.name; continue; }
        crearPeer(p.id, p.name, true); // el que llega inicia la conexión
      }
      pintarPeers();
      break;
    case 'peer-joined':
      if (peers.has(m.id)) peers.get(m.id).name = m.name;
      else crearPeer(m.id, m.name, false);
      pintarPeers();
      break;
    case 'peer-left': {
      const p = peers.get(m.id);
      // Si ya hay conexión directa, se mantiene aunque el servidor lo pierda de vista
      if (p && !(p.dc && p.dc.readyState === 'open')) quitarPeer(m.id);
      break;
    }
    case 'signal': alSignal(m.from, m.data).catch(console.error); break;
    case 'error':
      mostrarError(m.msg);
      if (!sala) setEstado('Conectado', true);
      break;
  }
}

// ---------- WebRTC ----------
function crearPeer(id, name, iniciador) {
  const pc = new RTCPeerConnection({ iceServers });
  const p = { id, name, pc, dc: null, cola: [], enviando: false, rx: null, pendientes: [], tipo: '', lento: false };
  peers.set(id, p);
  // Si en 12 s no hay conexión directa, se usa el relevo por el servidor
  setTimeout(() => { if (peers.get(id) === p && !(p.dc && p.dc.readyState === 'open')) activarRelevo(p, true); }, 12000);

  pc.onicecandidate = e => { if (e.candidate) enviarWS({ type: 'signal', to: id, data: { candidate: e.candidate } }); };
  pc.onconnectionstatechange = () => {
    pintarPeers();
    if (pc.connectionState === 'failed') {
      if (!(p.dc && p.dc.readyState === 'open')) activarRelevo(p, true);
    }
  };

  if (iniciador) {
    configurarCanal(p, pc.createDataChannel('archivos', { ordered: true }));
    pc.createOffer()
      .then(o => pc.setLocalDescription(o))
      .then(() => enviarWS({ type: 'signal', to: id, data: { sdp: pc.localDescription } }))
      .catch(console.error);
  } else {
    pc.ondatachannel = e => configurarCanal(p, e.channel);
  }
  return p;
}

async function alSignal(from, data) {
  let p = peers.get(from);
  if (!p) p = crearPeer(from, 'Dispositivo', false);
  if (data.relevo) { activarRelevo(p, false); return; }
  const pc = p.pc;
  if (data.sdp) {
    await pc.setRemoteDescription(data.sdp);
    if (data.sdp.type === 'offer') {
      await pc.setLocalDescription(await pc.createAnswer());
      enviarWS({ type: 'signal', to: from, data: { sdp: pc.localDescription } });
    }
    for (const c of p.pendientes.splice(0)) await pc.addIceCandidate(c).catch(() => {});
  } else if (data.candidate) {
    if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
    else p.pendientes.push(data.candidate);
  }
}

function configurarCanal(p, dc) {
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = BUF_BAJO;
  dc.onopen = () => { p.dc = dc; pintarPeers(); procesarCola(p); detectarTipo(p); enviarCompartidos(); };
  dc.onclose = () => { if (peers.get(p.id) === p) quitarPeer(p.id); };
  dc.onmessage = e => recibir(p, e.data);
}

async function detectarTipo(p) {
  try {
    const stats = await p.pc.getStats();
    let par = null;
    stats.forEach(r => {
      if (r.type === 'transport' && r.selectedCandidatePairId) par = stats.get(r.selectedCandidatePairId);
    });
    if (!par) stats.forEach(r => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) par = par || r; });
    if (!par) return;
    const loc = stats.get(par.localCandidateId), rem = stats.get(par.remoteCandidateId);
    const tipos = [loc && loc.candidateType, rem && rem.candidateType];
    p.tipo = tipos.includes('relay') ? 'relevo' : (tipos.every(t => t === 'host') ? 'misma red' : 'internet');
    pintarPeers();
  } catch {}
}

function marcarPeerFallido(p, motivo) {
  for (const item of p.cola.splice(0)) falloEnvio(item, motivo);
  pintarPeers();
}

function quitarPeer(id) {
  const p = peers.get(id); if (!p) return;
  peers.delete(id);
  for (const item of p.cola.splice(0)) falloEnvio(item, 'El dispositivo se desconectó');
  if (p.envioActual) falloEnvio(p.envioActual, 'El dispositivo se desconectó');
  if (p.rx) falloRecibo(p.rx, 'Se cortó la conexión');
  try { p.pc.close(); } catch {}
  if (p.relevo) { try { p.relevo.close(); } catch {} }
  pintarPeers();
}

// ---------- relevo por el servidor (cuando la red bloquea la conexión directa) ----------
// Imita la interfaz del RTCDataChannel para que el resto del código no cambie.
class CanalRelevo extends EventTarget {
  constructor(url) {
    super();
    this.readyState = 'connecting'; this.bufferedAmountLowThreshold = BUF_BAJO;
    this.onopen = this.onclose = this.onmessage = null;
    this.ws = new WebSocket(url); this.ws.binaryType = 'arraybuffer';
    this.ws.onmessage = e => {
      if (typeof e.data === 'string' && e.data.startsWith('{"__relevo"')) {
        const m = JSON.parse(e.data).__relevo;
        if (m === 'listo' && this.readyState !== 'open') { this.readyState = 'open'; this.onopen && this.onopen(); }
        if (m === 'cerrado') this.close();
        return;
      }
      this.onmessage && this.onmessage({ data: e.data });
    };
    this.ws.onclose = () => this.close();
    this.timer = setInterval(() => {
      if (this.readyState === 'open' && this.ws.bufferedAmount <= this.bufferedAmountLowThreshold) this.dispatchEvent(new Event('bufferedamountlow'));
    }, 40);
  }
  get bufferedAmount() { return this.ws.bufferedAmount; }
  send(d) { this.ws.send(d); }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed'; clearInterval(this.timer);
    try { this.ws.close(); } catch {}
    this.dispatchEvent(new Event('close')); this.onclose && this.onclose();
  }
}

function activarRelevo(p, avisar) {
  if (p.relevo || peers.get(p.id) !== p || (p.dc && p.dc.readyState === 'open')) return;
  if (avisar) enviarWS({ type: 'signal', to: p.id, data: { relevo: true } });
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const q = new URLSearchParams({ sala, yo: miId, otro: p.id });
  const canal = new CanalRelevo(`${proto}://${location.host}/relevo?${q}`);
  p.relevo = canal; p.tipo = 'relevo';
  canal.onopen = () => {
    if (p.dc && p.dc.readyState === 'open') return;
    p.dc = canal; pintarPeers(); procesarCola(p); enviarCompartidos();
  };
  canal.onclose = () => { if (peers.get(p.id) === p && p.dc === canal) quitarPeer(p.id); };
  canal.onmessage = e => recibir(p, e.data);
  pintarPeers();
}

function tamChunk(p) {
  if (p.dc instanceof CanalRelevo) return 256 * 1024; // menos mensajes por el relevo
  const max = p.pc.sctp && p.pc.sctp.maxMessageSize;
  return max && isFinite(max) ? Math.min(CHUNK, max) : CHUNK;
}

// ---------- envío ----------
function encolar(files) {
  const destino = $('#destino').value;
  const lista = [...peers.values()].filter(p => p.dc && p.dc.readyState === 'open' && (destino === '*' || p.id === destino));
  if (!lista.length) { alert('Todavía no hay ningún dispositivo conectado en la sala.'); return; }
  for (const f of files) for (const p of lista) {
    const item = { id: rid(), file: f, peer: p, el: filaEnvio(f, p), cancelado: false };
    item.el.querySelector('.cancelar').onclick = () => cancelarEnvio(item);
    envios.set(item.id, item);
    p.cola.push(item);
  }
  lista.forEach(procesarCola);
}

async function procesarCola(p) {
  if (p.enviando || !p.dc || p.dc.readyState !== 'open') return;
  const item = p.cola.shift(); if (!item) return;
  p.enviando = true; p.envioActual = item;
  try { await enviarArchivo(p, item); }
  catch (err) { falloEnvio(item, err.message || 'Error al enviar'); }
  p.enviando = false; p.envioActual = null;
  if (peers.get(p.id) === p) procesarCola(p);
}

function esperarBuffer(dc) {
  return new Promise(res => {
    const listo = () => { dc.removeEventListener('bufferedamountlow', listo); dc.removeEventListener('close', listo); res(); };
    dc.addEventListener('bufferedamountlow', listo);
    dc.addEventListener('close', listo);
  });
}

async function enviarArchivo(p, item) {
  const { file } = item, dc = p.dc, size = tamChunk(p);
  dc.send(JSON.stringify({ t: 'inicio', id: item.id, nombre: file.name, tam: file.size, tipo: file.type, mod: file.lastModified }));
  const t0 = performance.now(); let off = 0, ultimo = 0;
  item.el.querySelector('.estado-txt').textContent = 'Enviando…';
  while (off < file.size) {
    const bloque = await file.slice(off, off + LECTURA).arrayBuffer();
    for (let i = 0; i < bloque.byteLength; i += size) {
      if (item.cancelado) { try { dc.send(JSON.stringify({ t: 'cancelar', id: item.id })); } catch {} throw new Error('Cancelado'); }
      if (dc.readyState !== 'open') throw new Error('Se cortó la conexión');
      if (dc.bufferedAmount > BUF_ALTO) await esperarBuffer(dc);
      if (dc.readyState !== 'open') throw new Error('Se cortó la conexión');
      if (item.cancelado) continue;
      dc.send(bloque.slice(i, i + size));
    }
    off += bloque.byteLength;
    const ahora = performance.now();
    if (ahora - ultimo > 120 || off >= file.size) { ultimo = ahora; progreso(item.el, off, file.size, ahora - t0); }
  }
  if (item.cancelado) { try { dc.send(JSON.stringify({ t: 'cancelar', id: item.id })); } catch {} throw new Error('Cancelado'); }
  dc.send(JSON.stringify({ t: 'fin', id: item.id }));
  item.el.querySelector('.estado-txt').textContent = 'Esperando confirmación…';
  ocultarCancelar(item.el);
}

// Cancela un envío: si está en cola lo quita; si se está enviando, lo corta y avisa al otro lado
function cancelarEnvio(item, motivo = 'Cancelado') {
  if (item.cancelado || !envios.has(item.id)) return;
  item.cancelado = true;
  const p = item.peer, i = p.cola.indexOf(item);
  if (i >= 0) { p.cola.splice(i, 1); falloEnvio(item, motivo); }
  else if (p.envioActual !== item) falloEnvio(item, motivo);
  // si es el envío en curso, enviarArchivo lo detiene en el próximo trozo
}
// Al terminar (bien, mal o cancelado) la ✕ pasa a borrar la fila de la lista
function ocultarCancelar(li) {
  const b = li.querySelector('.cancelar'); if (!b || b.dataset.borrar) return;
  b.dataset.borrar = '1'; b.title = 'Quitar de la lista'; b.setAttribute('aria-label', 'Quitar de la lista');
  b.onclick = () => {
    const ul = li.parentElement;
    const r = recibidos.findIndex(x => x.li === li);
    if (r >= 0) { try { URL.revokeObjectURL(recibidos[r].url); } catch {} recibidos.splice(r, 1); $('#btnGuardarTodo').hidden = recibidos.length < 2; }
    li.remove();
    if (ul && !ul.children.length) ul.innerHTML = '<li class="muted vacio">Nada todavía</li>';
  };
}

function confirmado(id, bytes) {
  const item = envios.get(id); if (!item) return;
  const ok = bytes === item.file.size;
  ocultarCancelar(item.el);
  item.el.classList.add(ok ? 'listo' : 'fallo');
  item.el.querySelector('.estado-txt').textContent = ok ? '✓ Recibido idéntico' : `⚠ Llegó con ${tam(bytes)}`;
  envios.delete(id);
}
function falloEnvio(item, motivo) {
  if (!item.el.isConnected) return;
  ocultarCancelar(item.el);
  item.el.classList.add(motivo === 'Cancelado' || motivo === 'Cancelado por el otro dispositivo' ? 'cancelado' : 'fallo');
  item.el.querySelector('.estado-txt').textContent = '✕ ' + motivo;
  envios.delete(item.id);
}

// ---------- recepción ----------
function recibir(p, data) {
  if (typeof data === 'string') {
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m.t === 'inicio') {
      if (p.rx && !p.rx.ignorar) falloRecibo(p.rx, 'Interrumpido');
      const rx = { ...m, partes: [], blobs: [], acumulado: 0, rec: 0, t0: performance.now(), ultimo: 0, el: filaRecibo(m, p) };
      rx.el.querySelector('.cancelar').onclick = () => cancelarRecibo(p, rx);
      p.rx = rx;
    } else if (m.t === 'cancelar') {
      // el que envía lo canceló (o confirma que paró tras cancelarlo yo)
      const rx = p.rx;
      if (rx && rx.id === m.id) { if (!rx.ignorar) falloRecibo(rx, 'Cancelado por el otro dispositivo'); p.rx = null; }
    } else if (m.t === 'cancelar-rx') {
      // el que recibe pidió cancelar
      const item = envios.get(m.id);
      if (item) cancelarEnvio(item, 'Cancelado por el otro dispositivo');
    } else if (m.t === 'fin') {
      const rx = p.rx; if (!rx || rx.id !== m.id) return;
      if (rx.ignorar) { p.rx = null; return; }
      p.rx = null;
      if (rx.partes.length) rx.blobs.push(new Blob(rx.partes));
      const blob = new Blob(rx.blobs, { type: rx.tipo || mimeDe(rx.nombre) });
      rx.partes = rx.blobs = null;
      try { p.dc.send(JSON.stringify({ t: 'ok', id: rx.id, tam: blob.size })); } catch {}
      terminarRecibo(rx, blob);
    } else if (m.t === 'ok') {
      confirmado(m.id, m.tam);
    }
    return;
  }
  const rx = p.rx; if (!rx || rx.ignorar) return;
  rx.partes.push(data);
  rx.rec += data.byteLength; rx.acumulado += data.byteLength;
  if (rx.acumulado >= AGRUPAR) { rx.blobs.push(new Blob(rx.partes)); rx.partes = []; rx.acumulado = 0; }
  const ahora = performance.now();
  if (ahora - rx.ultimo > 120) { rx.ultimo = ahora; progreso(rx.el, rx.rec, rx.tam, ahora - rx.t0); }
}

function terminarRecibo(rx, blob) {
  const ok = blob.size === rx.tam;
  progreso(rx.el, blob.size, rx.tam, performance.now() - rx.t0);
  rx.el.classList.add(ok ? 'listo' : 'fallo');
  rx.el.querySelector('.estado-txt').textContent = ok ? '✓ Completo, calidad original' : '⚠ Incompleto';
  ocultarCancelar(rx.el);

  const url = URL.createObjectURL(blob);
  recibidos.push({ nombre: rx.nombre, url, blob, li: rx.el });
  $('#btnGuardarTodo').hidden = recibidos.length < 2;

  if (!rx.tipo) rx.tipo = mimeDe(rx.nombre);
  if (rx.tipo.startsWith('image/')) {
    const img = document.createElement('img'); img.className = 'preview'; img.src = url; img.alt = rx.nombre;
    rx.el.appendChild(img);
  } else if (rx.tipo.startsWith('video/')) {
    const v = document.createElement('video'); v.className = 'preview'; v.src = url; v.controls = true; v.preload = 'metadata'; v.playsInline = true;
    rx.el.appendChild(v);
  }

  const acc = document.createElement('div'); acc.className = 'acciones';
  const a = document.createElement('a'); a.href = url; a.download = rx.nombre; a.textContent = 'Guardar';
  acc.appendChild(a);

  // En celular: "Compartir" permite guardar en Fotos/Galería con el archivo original
  try {
    const archivo = new File([blob], rx.nombre, { type: blob.type, lastModified: rx.mod || Date.now() });
    if (navigator.canShare && navigator.canShare({ files: [archivo] })) {
      const b = document.createElement('button'); b.className = 'sec'; b.textContent = esIOS() ? 'Guardar en Fotos / Compartir' : 'Compartir';
      b.onclick = () => navigator.share({ files: [archivo] }).catch(() => {});
      acc.appendChild(b);
    }
  } catch {}
  rx.el.appendChild(acc);
}
function cancelarRecibo(p, rx) {
  if (rx.ignorar || p.rx !== rx) return;
  try { p.dc.send(JSON.stringify({ t: 'cancelar-rx', id: rx.id })); } catch {}
  falloRecibo(rx, 'Cancelado');
  // se descartan los trozos que ya venían en camino, hasta que el otro confirme
  rx.ignorar = true; rx.partes = rx.blobs = null;
}
function falloRecibo(rx, motivo) {
  ocultarCancelar(rx.el);
  rx.el.classList.add(/^Cancelado/.test(motivo) ? 'cancelado' : 'fallo');
  rx.el.querySelector('.estado-txt').textContent = '✕ ' + motivo;
}

function mimeDe(nombre) {
  const ext = (nombre.split('.').pop() || '').toLowerCase();
  return ({ mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', gif: 'image/gif', webp: 'image/webp',
    pdf: 'application/pdf', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', zip: 'application/zip' })[ext] || 'application/octet-stream';
}

// ---------- interfaz ----------
function vaciar(ul) { const v = ul.querySelector('.vacio'); if (v) v.remove(); }
function fila(ul, nombre, tamano, quien) {
  vaciar(ul);
  const li = document.createElement('li');
  li.innerHTML = `<div class="item-top"><span class="nombre-archivo">${esc(nombre)}</span><span class="meta">${tam(tamano)}</span></div>
    <div class="barra"><div></div></div>
    <div class="fila-meta"><div class="meta"><span class="estado-txt">En cola</span> · ${esc(quien)} <span class="vel"></span></div>
    <button class="cancelar" title="Cancelar" aria-label="Cancelar">✕</button></div>`;
  ul.prepend(li);
  return li;
}
const filaEnvio = (f, p) => fila($('#enviados'), f.name, f.size, 'para ' + p.name);
const filaRecibo = (m, p) => { const li = fila($('#recibidos'), m.nombre, m.tam, 'de ' + p.name); li.querySelector('.estado-txt').textContent = 'Recibiendo…'; return li; };
function progreso(li, hecho, total, ms) {
  li.querySelector('.barra div').style.width = (total ? Math.min(100, hecho / total * 100) : 100) + '%';
  li.querySelector('.vel').textContent = `· ${tam(hecho)} · ${vel(hecho, ms)}`;
}

function pintarPeers() {
  const ul = $('#peers'); ul.innerHTML = '';
  const sel = $('#destino'); const prev = sel.value; sel.innerHTML = '';
  const lista = [...peers.values()];
  if (!lista.length) ul.innerHTML = '<li class="muted">Esperando a otro dispositivo…</li>';
  let conectados = 0;
  for (const p of lista) {
    const abierto = p.dc && p.dc.readyState === 'open';
    const st = p.pc.connectionState;
    if (abierto) conectados++;
    const txt = abierto
      ? (p.dc instanceof CanalRelevo ? 'Conectado por relevo' : p.tipo === 'misma red' ? 'Conectado directo · misma red' : 'Conectado directo')
      : p.relevo ? 'Conectando por relevo…' : 'Conectando…';
    const li = document.createElement('li');
    li.innerHTML = `<span>${esc(p.name)}</span><span class="estado-peer ${abierto ? 'ok' : ''}">${txt}</span>`;
    ul.appendChild(li);
  }
  const todos = new Option(conectados > 1 ? `Todos (${conectados})` : 'Todos los conectados', '*');
  sel.appendChild(todos);
  for (const p of lista) if (p.dc && p.dc.readyState === 'open') sel.appendChild(new Option(p.name, p.id));
  if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
  if (sala) setEstado(conectados ? `${conectados} conectado${conectados > 1 ? 's' : ''}` : 'En sala', conectados > 0);
}

function urlSala() {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const base = local && lanUrls[0] ? lanUrls[0] : location.origin;
  return `${base}/?sala=${sala}`;
}

function mostrarSala() {
  $('#inicio').classList.add('hidden');
  $('#sala').classList.remove('hidden');
  $('#codigoSala').textContent = sala;
  $('#qr').src = '/qr?d=' + encodeURIComponent(urlSala());
  $('#tipIos').hidden = !esIOS();
  history.replaceState(null, '', '/?sala=' + sala);
}

function salirSala() {
  saliendo = true;
  enviarWS({ type: 'leave' });
  for (const id of [...peers.keys()]) quitarPeer(id);
  sala = null;
  try { ws && ws.close(); } catch {}
  ws = null; saliendo = false;
  history.replaceState(null, '', '/');
  $('#sala').classList.add('hidden');
  $('#inicio').classList.remove('hidden');
  setEstado('Desconectado');
}

async function guardarTodo() {
  for (const r of recibidos) {
    const a = document.createElement('a'); a.href = r.url; a.download = r.nombre;
    document.body.appendChild(a); a.click(); a.remove();
    await new Promise(res => setTimeout(res, 400));
  }
}

// ---------- instalar como app ----------
let promptInstalar = null;
const esStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); promptInstalar = e; $('#btnInstalar').hidden = false;
});
window.addEventListener('appinstalled', () => { $('#btnInstalar').hidden = true; promptInstalar = null; });
function configurarInstalar() {
  $('#btnInstalar').onclick = async () => {
    if (!promptInstalar) return;
    promptInstalar.prompt();
    try { await promptInstalar.userChoice; } catch {}
    promptInstalar = null; $('#btnInstalar').hidden = true;
  };
  if (esIOS() && !esStandalone() && !store.get('pf-ios-ok')) $('#avisoIos').hidden = false;
  $('#cerrarIos').onclick = () => { $('#avisoIos').hidden = true; store.set('pf-ios-ok', '1'); };
}

// ---------- "Compartir -> PasaFull" (Android) ----------
let compartidos = [];
async function cargarCompartidos() {
  const n = Number(new URLSearchParams(location.search).get('compartido') || 0);
  if (!n || !('caches' in window)) return;
  try {
    const cache = await caches.open('pasafull-compartidos');
    for (const req of await cache.keys()) {
      const r = await cache.match(req);
      const blob = await r.blob();
      const nombre = decodeURIComponent(r.headers.get('X-Nombre') || 'archivo');
      compartidos.push(new File([blob], nombre, { type: blob.type, lastModified: Number(r.headers.get('X-Mod')) || Date.now() }));
      await cache.delete(req);
    }
  } catch (e) { console.error(e); }
  history.replaceState(null, '', '/');
  mostrarBannerCompartidos();
}
function mostrarBannerCompartidos() {
  const b = $('#bannerCompartidos');
  if (!compartidos.length) { b.hidden = true; return; }
  const total = compartidos.reduce((a, f) => a + f.size, 0);
  const n = compartidos.length, pl = n > 1 ? 's' : '';
  b.innerHTML = `<b>${n} archivo${pl} listo${pl} para enviar</b> (${tam(total)}). Crea una sala o únete a una: se enviarán solos en cuanto se conecte el otro dispositivo.`;
  b.hidden = false;
}
function enviarCompartidos() {
  if (!compartidos.length) return;
  const lista = compartidos; compartidos = [];
  encolar(lista);
  mostrarBannerCompartidos();
}

// ---------- arranque ----------
async function iniciar() {
  $('#nombre').value = store.get('pf-nombre') || dispositivo();
  $('#nombre').addEventListener('change', () => store.set('pf-nombre', $('#nombre').value.trim()));
  $('#btnCrear').onclick = crearSala;
  $('#btnUnir').onclick = () => unirse($('#codigo').value);
  $('#codigo').addEventListener('keydown', e => { if (e.key === 'Enter') unirse($('#codigo').value); });
  $('#btnSalir').onclick = salirSala;
  $('#btnGuardarTodo').onclick = guardarTodo;
  $('#btnCopiar').onclick = async () => {
    try { await navigator.clipboard.writeText(urlSala()); $('#btnCopiar').textContent = '¡Copiado!'; }
    catch { prompt('Copia este enlace:', urlSala()); }
  };
  $('#archivos').addEventListener('change', e => { encolar([...e.target.files]); e.target.value = ''; });

  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('activa'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('activa'); }));
  dz.addEventListener('drop', e => { if (e.dataTransfer.files.length) encolar([...e.dataTransfer.files]); });

  window.addEventListener('beforeunload', e => {
    if (envios.size || [...peers.values()].some(p => p.rx)) { e.preventDefault(); e.returnValue = ''; }
  });

  configurarInstalar();
  await cargarConfig();
  await cargarCompartidos();
  if (new URLSearchParams(location.search).get('accion') === 'crear') { history.replaceState(null, '', '/'); crearSala(); }

  if (!window.RTCPeerConnection) {
    mostrarError('Este navegador no soporta conexiones directas (WebRTC). Usa Chrome, Safari, Edge o Firefox actualizados.');
    return;
  }

  const codigo = new URLSearchParams(location.search).get('sala');
  if (codigo) unirse(codigo);

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}
iniciar();

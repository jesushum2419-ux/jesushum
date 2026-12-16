# PasaFull

Pasa fotos, videos y cualquier archivo entre celulares, tablets, laptops y PC **en calidad original**: llegan byte por byte idénticos, sin recomprimir.

## Cómo funciona

- Cada dispositivo abre la app en el navegador (Chrome, Safari, Edge o Firefox). No hace falta instalar nada, aunque se puede instalar como app (PWA).
- Uno crea una **sala** y los demás entran con el **código de 6 dígitos** o escaneando el **QR**.
- Los archivos viajan **directo entre dispositivos** por WebRTC (cifrado DTLS). El servidor solo ayuda a que se encuentren y **nunca ve los archivos**.
- Al terminar, el receptor confirma cuántos bytes llegaron y el emisor muestra **"✓ Recibido idéntico"**.
- Puede haber hasta 10 dispositivos en una sala, y puedes enviar a todos a la vez o elegir uno.

## Probarlo en tu red WiFi (5 minutos)

Necesitas Node.js 18 o superior.

```bash
npm install
npm start
```

En la consola aparecerá algo como `http://192.168.1.50:3000` junto con un QR. Ábrelo en la PC, y en el celular escanea el QR (deben estar en la misma WiFi).

> En la red local corre por `http`, y así el envío funciona perfecto. Para instalarla como app y usar el botón "Guardar en Fotos / Compartir", el navegador exige `https`, así que hay que publicarla (ver abajo).

## Usarla entre WiFi distintas y con datos móviles

Así se conectan los dispositivos:

1. **Directo** por internet: funciona entre la mayoría de las WiFi de casa u oficina.
2. **Por relevo TURN de Cloudflare**, cuando la red bloquea la conexión directa. Pasa mucho con datos móviles (CGNAT), WiFi de hoteles o empresas. Va cifrado de punta a punta y Cloudflare solo reenvía los bytes.

Cada dispositivo muestra si está *"Conectado directo"* o *"Conectado (por relevo seguro)"*.

### Paso 1: publicarla en Cloudflare Workers (gratis, sin tarjeta)

El repo trae `worker.js` + `wrangler.jsonc`, la versión para Cloudflare. Hace lo mismo que `server.js`, pero las salas viven en un Durable Object.

1. En dash.cloudflare.com: **Workers & Pages → Create → Import a repository**, y elige este repo de GitHub.
2. Deploy command: `npx wrangler deploy`, que es el valor por defecto. Guarda y despliega.
3. Te da una URL `https://pasafull.TU-SUBDOMINIO.workers.dev`. Es la que abres en todos tus dispositivos. Cada vez que hagas push a `main`, se vuelve a desplegar solo.

Todo entra en el plan gratis de Workers: no se duerme y no pide tarjeta.

> `server.js` sigue sirviendo para correrla en tu PC (`npm start`) o en un VPS.

### Paso 2: activar el relevo de Cloudflare (gratis hasta 1.000 GB/mes)

1. En dash.cloudflare.com → **Realtime → TURN Server**, crea una **TURN key**.
2. Copia el **Key ID** y el **API Token**.
3. En **Workers & Pages → pasafull → Settings → Variables and Secrets**, agrega dos de tipo *Secret*:
   - `CF_TURN_KEY_ID` = el Key ID
   - `CF_TURN_API_TOKEN` = el API Token
4. Guarda (Deploy).

El Worker pide credenciales temporales y las renueva cada 12 horas. Las claves nunca llegan al navegador.

### Alternativa: TURN propio

Si prefieres tu propio servidor (coturn en un VPS):

```
TURN_URL=turn:tu-servidor:3478
TURN_USER=usuario
TURN_PASS=clave
```

## Consejos

- **iPhone/iPad, al enviar:** si eliges el video desde *Fotos*, iOS puede convertirlo. Para garantizar el original, guárdalo en *Archivos* ("Guardar en Archivos") y elígelo desde *Explorar*, o toca *Opciones* en el selector y elige el formato/tamaño original.
- **iPhone, al recibir:** usa "Guardar en Fotos / Compartir", disponible con https.
- **Verificar:** el tamaño exacto aparece en ambos lados, y el emisor marca "Recibido idéntico" solo si coinciden los bytes.
- **Archivos enormes (varios GB) en celular:** el archivo se arma en el navegador antes de guardarse, así que necesita espacio libre. En PC no hay problema.

## Estructura

```
server.js          Servidor Node (para PC o VPS)
worker.js          Versión para Cloudflare Workers (la publicada)
wrangler.jsonc     Configuración de Cloudflare
public/index.html  Interfaz
public/app.js      WebRTC: salas, envío por trozos con control de flujo y recepción
public/style.css   Estilos (responsive)
public/sw.js       Service worker (PWA)
public/manifest.json, icon-*.png
```

## Ideas para la versión 2

- **"Compartir → PasaFull"** desde la galería de Android (Web Share Target).
- En PC, guardar directo a disco mientras llega (File System Access API) para archivos de decenas de GB.
- Reanudar transferencias cortadas.
- Empaquetarla como app nativa (Capacitor para Android/iOS, Tauri/Electron para escritorio).
- Emparejar dispositivos de forma permanente, para no tener que escribir el código cada vez.

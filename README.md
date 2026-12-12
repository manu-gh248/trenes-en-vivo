# 🚆 Trenes en vivo

App para el iPhone (y el Apple Watch) que vigila **tu** tren de Renfe y te avisa:

1. **X minutos antes** de que el tren llegue a tu **estación de salida**.
2. Cuando **sale** de tu estación.
3. **Cada 15 minutos** durante el viaje: retraso o adelanto y hora estimada de llegada.
4. **X minutos antes** de llegar a tu **estación de destino**.

Los avisos 1 y 4 (los que fijas tú) salen con **3 minutos de margen**: si pides 45, te avisa a unos 48. Así, aunque el retraso estimado baje de golpe, el aviso no llega tarde.

Si la app está **abierta en pantalla** cuando llega un aviso importante, la propia app enseña una **alerta grande con pitidos** (con la app delante, iOS puede no hacer sonar el aviso). Para que pueda pitar, toca la pantalla una vez después de abrirla. El iPhone no deja vibrar a las apps web.

No puedes vigilar dos veces el mismo tren en el mismo trayecto y día: así no te llegan avisos repetidos.

Además, un **mapa** 🗺️ enseña el trayecto del tren: las paradas unidas con líneas (continua = ya recorrido, discontinua = por recorrer) y un punto donde está el tren ahora (rojo = GPS de Renfe; naranja = estimado con el horario y el retraso).

Cubre AVE, Avant, Avlo, Alvia, Intercity, Media Distancia y Regionales de Renfe. Cercanías no está incluido.

## Cómo funciona (en una imagen)

```
 Renfe (datos en vivo) ──▶ Vigilante en Cloudflare ──push──▶ 📱 iPhone ──▶ ⌚ Apple Watch
                            (se despierta cada minuto,
                             mira tu tren solo cuando toca)
```

- **El vigilante** es un pequeño programa en Cloudflare (gratis). Es como un revisor que no duerme.
  - Si tu tren sale dentro de muchas horas, duerme hasta **1 hora antes**.
  - Luego mira cada **5 minutos**.
  - Cuando falta poco para un aviso, mira **cada minuto**, para que el aviso llegue a su hora.
- **La app** es una web que se instala en el iPhone desde Safari. Apple solo deja recibir avisos a las webs instaladas así.
- **El Apple Watch** recibe solo los avisos del iPhone (cuando el iPhone está bloqueado).

## Fuentes de datos

| Qué | Dirección | Para qué |
|---|---|---|
| Horario oficial (GTFS) | `https://ssl.renfe.com/gtransit/Fichero_AV_LD/google_transit.zip` | Trenes, paradas y horas. Se descarga cada madrugada |
| Retrasos en vivo (GTFS-RT) | `https://gtfsrt.renfe.com/trip_updates_LD.json` | Retraso y última estación por la que ha pasado; cancelaciones |
| Visor de flota de Renfe | `https://tiempo-real.largorecorrido.renfe.com/renfe-visor/flotaLD.json` | Posición GPS, estación anterior y siguiente, retraso |

| Mapa base | `https://tile.openstreetmap.org` (OpenStreetMap) | Fondo del mapa. Se dibuja con Leaflet, guardado en `public/vendor/leaflet/` |

Son las mismas fuentes que usa radartrenes.com. El visor de flota no está documentado oficialmente: Renfe podría cambiarlo sin avisar. Si falla, el vigilante sigue funcionando con la otra fuente. Si fallan las dos, usa el horario oficial.

La hora estimada se calcula así: **hora oficial + retraso actual**.

## Puesta en marcha (una sola vez)

Necesitas una cuenta gratuita de Cloudflare.

1. **Claves de los avisos** (identifican a tu servidor ante Apple):
   ```bash
   npm install
   npm run vapid
   ```
   - Copia `VAPID_PUBLIC_KEY` en `wrangler.toml`.
   - Guarda la privada como secreto:
     ```bash
     npx wrangler secret put VAPID_PRIVATE_KEY
     ```
2. **Base de datos**:
   ```bash
   npx wrangler d1 create trenes-en-vivo
   ```
   Copia el `database_id` que te da en `wrangler.toml`.
3. **Publicación automática**: en GitHub → Settings → Secrets and variables → Actions, crea
   `CLOUDFLARE_API_TOKEN` (token de Cloudflare con permisos de *Workers* y *D1 Editar*).
   El `account_id` ya está en `wrangler.toml`.

   Cada vez que se actualiza `main`, y cada madrugada, GitHub regenera el horario y publica la app.

## En el iPhone

1. Abre la dirección de tu app en **Safari** (algo como `https://trenes-en-vivo.TU-USUARIO.workers.dev`).
2. **Compartir → Añadir a pantalla de inicio**.
3. Abre la app desde el icono 🚆 → **Activar avisos** → **Enviar aviso de prueba**.
4. Elige fecha, estaciones y tren, fija los minutos de antelación y pulsa **Vigilar este tren**.

## Desarrollo

```bash
npm test             # pruebas (simulación de viajes, cifrado, horas)
npm run typecheck
npm run build:data   # descarga y trocea el horario de Renfe en public/data/
npm run dev          # servidor local
```

Prueba de extremo a extremo con datos reales de Renfe (necesita internet):

```bash
LIVE=1 npx vitest run test/live.e2e.test.ts
```

### Estructura

- `src/monitor.ts`: el cerebro. Decide qué aviso toca y cuándo volver a mirar.
- `src/renfe.ts`: lee y combina los datos en vivo de Renfe.
- `src/push.ts`: cifra y envía los avisos (Web Push + VAPID).
- `src/index.ts`: API y vigilante (cron cada minuto).
- `src/schedule.ts`, `scripts/build-data.mjs`: horario oficial.
- `public/`: la app (HTML, JS, service worker, iconos).
- `public/map.js`: el mapa del trayecto y el cálculo de por dónde va el tren.

Información no oficial: no sustituye a la de Renfe ni a la de Adif.

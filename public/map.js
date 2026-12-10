// Mapa del trayecto de un tren.
//  - Une con líneas rectas las paradas del tren.
//  - Línea continua: tramo ya recorrido. Discontinua: tramo por recorrer.
//  - Punto rojo: posición GPS que da Renfe. Punto naranja: posición estimada
//    (horario oficial + retraso actual), si Renfe no da GPS.
//
// Leaflet se carga solo la primera vez que se abre el mapa.

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 30_000;

const hhmm = (epoch) =>
  new Date(epoch * 1000).toLocaleTimeString("es-ES", { timeZone: "Europe/Madrid", hour: "2-digit", minute: "2-digit" });

let leafletPromise = null;
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (!leafletPromise) {
    leafletPromise = new Promise((resolve, reject) => {
      const css = document.createElement("link");
      css.rel = "stylesheet";
      css.href = "/vendor/leaflet/leaflet.css";
      document.head.append(css);
      const js = document.createElement("script");
      js.src = "/vendor/leaflet/leaflet.js";
      js.onload = () => resolve(window.L);
      js.onerror = () => { leafletPromise = null; reject(new Error("No se ha podido cargar el mapa.")); };
      document.head.append(js);
    });
  }
  return leafletPromise;
}

/**
 * ¿Por dónde va el tren? Función pura (sin mapa ni red).
 *  stops: [{ id, name, arr, dep }] con horas en segundos UTC.
 *  coords: Map id → [lat, lon].
 *  live: lo que devuelve /api/live/{num} (o null).
 * Devuelve:
 *  reached: índice de la última parada alcanzada (−1 = aún no ha salido).
 *  pos: [lat, lon] del tren o null.  gps: true si la posición es la GPS de Renfe.
 */
export function trainProgress(stops, coords, live, now) {
  const n = stops.length;
  const first = stops[0];
  const last = stops[n - 1];
  // Solo nos fiamos de los datos en vivo dentro de la ventana de este viaje
  // (el mismo número de tren circula otros días).
  const inWindow = now > first.dep - 3 * 3600 && now < last.arr + 8 * 3600;
  const l = inWindow && live?.source ? live : null;
  const canceled = inWindow && !!live?.canceled;
  const delay = l?.delaySec ?? 0;
  const idx = (id) => (id ? stops.findIndex((s) => s.id === id) : -1);
  const lastIdx = idx(l?.lastStopId);
  const nextIdx = idx(l?.nextStopId);

  let reached = -1;
  if (nextIdx >= 0) reached = nextIdx - 1;
  else if (lastIdx >= 0) reached = lastIdx;
  else {
    // Sin posición en vivo: nos guiamos por el reloj (horario + retraso).
    for (let i = 0; i < n; i++) if (now >= (i === 0 ? stops[0].dep : stops[i].arr) + delay) reached = i;
  }

  let pos = null;
  let gps = false;
  const running = !canceled && reached >= 0 && reached < n - 1;
  if (running) {
    if (l?.lat && l?.lon) {
      pos = [l.lat, l.lon];
      gps = true;
    } else {
      const a = stops[reached];
      const b = stops[reached + 1];
      const ca = coords.get(a.id);
      const cb = coords.get(b.id);
      if (ca && cb) {
        const t0 = a.dep + delay;
        const t1 = b.arr + delay;
        const f = t1 > t0 ? Math.min(1, Math.max(0, (now - t0) / (t1 - t0))) : 0;
        pos = [ca[0] + (cb[0] - ca[0]) * f, ca[1] + (cb[1] - ca[1]) * f];
      }
    }
  }
  return {
    reached, pos, gps, running, canceled, inWindow,
    hasLive: !!l, delaySec: l ? l.delaySec : null,
    nextIdx: running ? reached + 1 : -1,
    nextEta: running && nextIdx === reached + 1 && l?.nextEta ? l.nextEta : null,
    finished: !canceled && reached >= n - 1,
  };
}

// --- Vista ---------------------------------------------------------------------------

let map = null;
let layer = null;
let trainLayer = null;
let timer = null;
let current = null; // { opts, live, prog }

function colors() {
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  return {
    dark,
    mine: dark ? "#6b9cff" : "#1d5fd1",
    other: dark ? "#7d8696" : "#8b93a3",
    stationFill: dark ? "#1a1d24" : "#ffffff",
  };
}

function ensureMap(L) {
  if (map) return;
  map = L.map("map", { zoomControl: false, attributionControl: true, preferCanvas: false });
  L.control.zoom({ position: "bottomright" }).addTo(map);
  // Fondo: OpenStreetMap (gratis y sin clave). En modo oscuro lo oscurecemos con un filtro.
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  map.getContainer().classList.toggle("dark-tiles", colors().dark);
  layer = L.layerGroup().addTo(map);
  trainLayer = L.layerGroup().addTo(map);
}

function delayText(sec) {
  if (sec === null || sec === undefined) return "";
  const m = Math.round(sec / 60);
  if (m === 0) return "va en hora";
  return m > 0 ? `+${m} min de retraso` : `${-m} min de adelanto`;
}

function draw(L, fit) {
  const { opts, prog } = current;
  const { stops, coords, originIdx, destIdx } = opts;
  const c = colors();
  layer.clearLayers();
  trainLayer.clearLayers();

  const pt = (i) => coords.get(stops[i].id);
  const delay = prog.delaySec ?? 0;
  const segStyle = (i, solid) => {
    const mine = i >= originIdx && i + 1 <= destIdx;
    return {
      color: mine ? c.mine : c.other,
      weight: mine ? 5 : 3,
      opacity: solid ? 0.95 : 0.75,
      dashArray: solid ? null : mine ? "8 10" : "5 8",
      lineCap: "round",
      interactive: false,
    };
  };

  // Tramos entre paradas consecutivas.
  for (let i = 0; i < stops.length - 1; i++) {
    const a = pt(i);
    const b = pt(i + 1);
    if (!a || !b) continue;
    if (prog.canceled || i + 1 <= prog.reached) {
      L.polyline([a, b], segStyle(i, !prog.canceled)).addTo(layer);
    } else if (i === prog.reached && prog.pos) {
      // Tramo en el que está el tren: continuo hasta el tren, discontinuo después.
      L.polyline([a, prog.pos], segStyle(i, true)).addTo(layer);
      L.polyline([prog.pos, b], segStyle(i, false)).addTo(layer);
    } else {
      L.polyline([a, b], segStyle(i, false)).addTo(layer);
    }
  }

  // Paradas.
  const bounds = [];
  stops.forEach((s, i) => {
    const p = pt(i);
    if (!p) return;
    bounds.push(p);
    const mine = i === originIdx || i === destIdx;
    const inSeg = i >= originIdx && i <= destIdx;
    const passed = i <= prog.reached;
    const color = inSeg ? c.mine : c.other;
    const m = L.circleMarker(p, {
      radius: mine ? 9 : inSeg ? 5 : 4,
      color,
      weight: mine ? 4 : 2,
      fillColor: passed && !mine ? color : c.stationFill,
      fillOpacity: 1,
    }).addTo(layer);

    const time = i === 0 ? s.dep : s.arr;
    const est = time + delay;
    const lines = [`<b>${escapeHtml(s.name)}</b>`];
    if (i === originIdx) lines.push("Tu estación de salida");
    if (i === destIdx) lines.push("Tu estación de llegada");
    lines.push(`${i === 0 ? "Salida" : "Llegada"} prevista: ${hhmm(time)}`);
    if (prog.hasLive && delay && !passed) lines.push(`Estimada: <b>${hhmm(est)}</b>`);
    if (passed) lines.push("✓ El tren ya ha pasado");
    m.bindPopup(lines.join("<br>"));
    if (mine) {
      m.bindTooltip(`${escapeHtml(s.name)} · ${hhmm(i === originIdx ? s.dep : s.arr)}`, {
        // "auto": la etiqueta va a la izquierda o a la derecha, hacia donde haya sitio.
        permanent: true, direction: "auto", offset: [10, 0], className: "st-label",
      });
    }
  });

  // El tren.
  if (prog.pos) {
    const icon = L.divIcon({
      className: `train-dot${prog.gps ? "" : " estimated"}`,
      html: "<span></span>",
      iconSize: [20, 20],
    });
    L.marker(prog.pos, { icon, zIndexOffset: 1000, keyboard: false })
      .bindPopup(prog.gps ? "<b>El tren está aquí</b><br>Posición GPS de Renfe" : "<b>El tren está más o menos aquí</b><br>Posición estimada con el horario y el retraso")
      .addTo(trainLayer);
  }

  if (fit && bounds.length) map.fitBounds(bounds, { paddingTopLeft: [40, 40], paddingBottomRight: [64, 56], maxZoom: 11 });
  $("map-focus").hidden = !prog.pos;
  $("map-status").replaceChildren(...statusNodes());
}

function statusNodes() {
  const { opts, prog, live } = current;
  const { stops } = opts;
  const n = stops.length;
  const now = Date.now() / 1000;
  const out = [];
  const add = (text, cls) => {
    const s = document.createElement(cls ? "span" : "span");
    if (cls) s.className = cls;
    s.textContent = text;
    out.push(s);
  };
  if (prog.canceled) {
    add("❌ Renfe indica que este tren está cancelado.", "late");
  } else if (!prog.inWindow && now < stops[0].dep) {
    const d = new Date(stops[0].dep * 1000).toLocaleDateString("es-ES", { timeZone: "Europe/Madrid", weekday: "long", day: "numeric", month: "long" });
    add(`📅 Viaje del ${d}. Sale de ${stops[0].name} a las ${hhmm(stops[0].dep)}. La posición aparecerá ese día.`);
  } else if (prog.finished) {
    add(`🏁 El tren ya ha llegado a ${stops[n - 1].name}.`);
  } else if (prog.reached < 0) {
    add(`🕓 Aún no ha salido de ${stops[0].name} (sale a las ${hhmm(stops[0].dep + (prog.delaySec ?? 0))}).`);
    if (prog.delaySec) add(` ${delayText(prog.delaySec)}.`, prog.delaySec > 0 ? "late" : "ontime");
  } else {
    const next = stops[prog.nextIdx];
    const eta = prog.nextEta ?? next.arr + (prog.delaySec ?? 0);
    const b = document.createElement("b");
    b.textContent = prog.gps ? "📍 Posición GPS de Renfe" : "📍 Posición estimada";
    out.push(b);
    if (prog.hasLive) {
      const m = Math.round((prog.delaySec ?? 0) / 60);
      out.push(" · ");
      add(delayText(prog.delaySec ?? 0), m > 0 ? "late" : "ontime");
    } else {
      add(" · sin datos en vivo: uso el horario oficial");
    }
    add(` · próxima parada: ${next.name} (${hhmm(eta)})`);
  }
  if (live?.at) add(` Actualizado a las ${hhmm(live.at)}.`, "hint");
  return out;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

async function refresh(L, fit) {
  const { opts } = current;
  const now = Date.now() / 1000;
  const { stops } = opts;
  const inWindow = now > stops[0].dep - 3 * 3600 && now < stops[stops.length - 1].arr + 8 * 3600;
  let ok = true;
  if (inWindow) {
    try {
      const live = await opts.getLive();
      if (current?.opts !== opts) return; // ya se cerró o se abrió otro tren
      current.live = live ? { ...live, at: Math.floor(Date.now() / 1000) } : null;
    } catch {
      // Sin datos en vivo: seguimos con el horario.
      ok = false;
    }
  }
  current.prog = trainProgress(stops, opts.coords, current.live, Date.now() / 1000);
  draw(L, fit);
  return ok;
}

/**
 * Abre el mapa a pantalla completa.
 * opts: { title, sub, stops, originIdx, destIdx, coords, getLive }
 */
export async function openMap(opts) {
  const view = $("map-view");
  $("map-title").textContent = opts.title;
  $("map-sub").textContent = opts.sub || "";
  $("map-status").textContent = "Cargando mapa…";
  view.hidden = false;
  document.body.style.overflow = "hidden";
  let L;
  try {
    L = await loadLeaflet();
  } catch (e) {
    $("map-status").textContent = e.message;
    return;
  }
  ensureMap(L);
  map.invalidateSize();
  clearInterval(timer);
  current = { opts, live: null, prog: trainProgress(opts.stops, opts.coords, null, Date.now() / 1000) };
  draw(L, true);
  await refresh(L, false);
  timer = setInterval(() => current && refresh(L, false), REFRESH_MS);
}

export function closeMap() {
  clearInterval(timer);
  timer = null;
  current = null;
  $("map-view").hidden = true;
  document.body.style.overflow = "";
}

$("map-close").onclick = closeMap;
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("map-view").hidden) closeMap(); });
// Botón "Actualizar": vuelve a preguntar a Renfe sin esperar a los 30 s.
$("map-refresh").onclick = async () => {
  const btn = $("map-refresh");
  if (!current || !window.L || btn.classList.contains("spinning")) return;
  btn.classList.add("spinning");
  const opts = current.opts;
  try {
    const ok = await refresh(window.L, false);
    if (current?.opts === opts && !ok) $("map-status").prepend("⚠️ No he podido conectar con Renfe. ");
  } finally {
    btn.classList.remove("spinning");
  }
  // Reiniciamos la cuenta de 30 s desde ahora.
  clearInterval(timer);
  if (current) timer = setInterval(() => current && refresh(window.L, false), REFRESH_MS);
};
$("map-focus").onclick = () => {
  if (map && current?.prog?.pos) map.setView(current.prog.pos, Math.max(map.getZoom(), 10), { animate: true });
};

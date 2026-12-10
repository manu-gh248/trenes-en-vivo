// App web (se instala en el iPhone desde Safari).
// Elige tren y estaciones, activa los avisos y muestra tus seguimientos.

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  for (const c of children) e.append(c);
  return e;
};

// --- Identificador de este iPhone (sin cuentas ni contraseñas) -------------------
let deviceId = localStorage.getItem("deviceId");
if (!deviceId) {
  deviceId = crypto.randomUUID();
  localStorage.setItem("deviceId", deviceId);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

// --- Fechas y horas ---------------------------------------------------------------
const todayMadrid = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Madrid" }).format(new Date()); // AAAA-MM-DD
const ymd = (iso) => iso.replaceAll("-", "");
const hhmm = (epoch) =>
  new Date(epoch * 1000).toLocaleTimeString("es-ES", { timeZone: "Europe/Madrid", hour: "2-digit", minute: "2-digit" });
const normalize = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const shortTime = (t) => {
  const [h, m] = t.split(":").map(Number);
  return `${String(h % 24).padStart(2, "0")}:${String(m).padStart(2, "0")}${h >= 24 ? " (+1)" : ""}`;
};

function runsOn(daysHex, base, date) {
  const toUtc = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  const i = Math.round((toUtc(date) - toUtc(base)) / 86400000);
  if (i < 0 || i >= daysHex.length * 4) return false;
  return ((parseInt(daysHex[Math.floor(i / 4)], 16) >> (3 - (i % 4))) & 1) === 1;
}

// --- Horario (ficheros estáticos generados a diario) -----------------------------
let meta = null;
let stations = [];
const stationName = new Map();
const cache = new Map();
const getData = async (path) => {
  if (!cache.has(path)) cache.set(path, fetch(path).then((r) => (r.ok ? r.json() : null)));
  return cache.get(path);
};

async function loadData() {
  [meta, stations] = await Promise.all([getData("/data/meta.json"), getData("/data/stations.json")]);
  for (const [id, name] of stations || []) stationName.set(id, name);
  if (meta) $("data-date").textContent = `Horario actualizado: ${new Date(meta.generatedAt).toLocaleDateString("es-ES")}.`;
}

// --- Avisos (Web Push) ----------------------------------------------------------------
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
const isStandalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

function urlBase64ToUint8Array(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function refreshNotifState() {
  const status = $("notif-status");
  $("install").hidden = !(isIOS && !isStandalone);
  if (!pushSupported) {
    status.textContent = isIOS && !isStandalone
      ? "Instala la app (arriba) para poder activar los avisos."
      : "Este navegador no admite avisos.";
    return false;
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (Notification.permission === "denied") {
    status.textContent = "Has bloqueado los avisos. Actívalos en Ajustes → Notificaciones → Trenes.";
    $("btn-enable").hidden = true;
    $("btn-test").hidden = true;
    return false;
  }
  if (sub && Notification.permission === "granted") {
    // Por si Apple renovó la suscripción: la reenviamos siempre.
    await api("/api/devices", { method: "POST", body: JSON.stringify({ deviceId, subscription: sub.toJSON() }) }).catch(() => {});
    status.textContent = "✅ Avisos activados en este iPhone. También saltarán en tu Apple Watch.";
    $("btn-enable").hidden = true;
    $("btn-test").hidden = false;
    return true;
  }
  status.textContent = "Los avisos están desactivados.";
  $("btn-enable").hidden = false;
  $("btn-test").hidden = true;
  return false;
}

$("btn-enable").onclick = async () => {
  try {
    const perm = await Notification.requestPermission();
    if (perm !== "granted") throw new Error("No has dado permiso para los avisos.");
    const { vapidPublicKey } = await api("/api/config");
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
    await api("/api/devices", { method: "POST", body: JSON.stringify({ deviceId, subscription: sub.toJSON() }) });
  } catch (e) {
    alert(e.message);
  }
  refreshNotifState();
};

$("btn-test").onclick = async () => {
  try {
    await api("/api/devices/test", { method: "POST", body: JSON.stringify({ deviceId }) });
  } catch (e) {
    alert(e.message);
  }
};

// --- Elegir tren ----------------------------------------------------------------------
$("date").value = todayMadrid();
let fromId = null;
let toId = null;
let chosen = null; // { num, product, originId, destId, depTime, arrTime }

function setupStationInput(inputId, listId, onPick) {
  const input = $(inputId);
  const list = $(listId);
  input.addEventListener("input", () => {
    onPick(null);
    list.replaceChildren();
    const q = normalize(input.value.trim());
    if (q.length < 2) return;
    const words = q.split(/\s+/);
    const hits = stations.filter(([, name]) => words.every((w) => normalize(name).includes(w))).slice(0, 8);
    for (const [id, name] of hits) {
      list.append(el("li", {
        textContent: name,
        onclick: () => { input.value = name; list.replaceChildren(); onPick(id); },
      }));
    }
  });
}
setupStationInput("from", "from-list", (id) => (fromId = id));
setupStationInput("to", "to-list", (id) => (toId = id));

function selectTab(route) {
  $("tab-route").classList.toggle("active", route);
  $("tab-num").classList.toggle("active", !route);
  $("tab-route").setAttribute("aria-selected", route);
  $("tab-num").setAttribute("aria-selected", !route);
  $("pane-route").hidden = !route;
  $("pane-num").hidden = route;
  $("results").replaceChildren();
  $("search-msg").textContent = "";
}
$("tab-route").onclick = () => selectTab(true);
$("tab-num").onclick = () => selectTab(false);

function choose(c) {
  chosen = c;
  $("confirm-summary").textContent =
    `${c.product} ${c.num} · ${stationName.get(c.originId)} ${shortTime(c.depTime)} → ${stationName.get(c.destId)} ${shortTime(c.arrTime)}`;
  $("confirm").hidden = false;
  $("confirm").scrollIntoView({ behavior: "smooth" });
  showLiveForChoice(c);
}

// Estado en vivo del tren elegido, preguntado a Renfe en el momento.
async function showLiveForChoice(c) {
  const box = $("confirm-live");
  box.replaceChildren();
  if ($("date").value !== todayMadrid()) {
    box.textContent = "📅 Los datos en vivo aparecerán el día del viaje, cuando el tren empiece a circular.";
    return;
  }
  box.textContent = "Consultando a Renfe…";
  try {
    const l = await api(`/api/live/${c.num}`);
    if (chosen !== c) return; // el usuario ya eligió otro tren
    if (l.canceled) { box.textContent = "❌ Renfe indica que este tren está cancelado."; return; }
    if (!l.source) {
      box.textContent = "🕓 Ahora mismo Renfe no da datos de este tren. Suele empezar a darlos cuando el tren arranca desde su primera estación.";
      return;
    }
    const parts = [el("b", { textContent: "Ahora: " }), delayNode(l.delaySec)];
    const next = l.nextStopId && stationName.get(l.nextStopId);
    const last = l.lastStopId && stationName.get(l.lastStopId);
    if (next) parts.push(` · próxima parada: ${next}${l.nextEta ? ` (${hhmm(l.nextEta)})` : ""}`);
    else if (last) parts.push(` · última estación: ${last}`);
    box.replaceChildren(...parts);
  } catch {
    box.textContent = "No he podido consultar a Renfe ahora mismo.";
  }
}

$("btn-search").onclick = async () => {
  const msg = $("search-msg");
  const results = $("results");
  results.replaceChildren();
  if (!fromId || !toId) { msg.textContent = "Elige las dos estaciones de la lista de sugerencias."; return; }
  if (fromId === toId) { msg.textContent = "La salida y la llegada son la misma estación."; return; }
  msg.textContent = "Buscando…";
  const date = ymd($("date").value);
  const [a, b] = await Promise.all([getData(`/data/stations/${fromId}.json`), getData(`/data/stations/${toId}.json`)]);
  const arrivals = new Map((b || []).map((e) => [`${e[0]}|${e[1]}`, e]));
  const found = [];
  for (const e of a || []) {
    const [num, v, seq, , dep, days, canBoard] = e;
    const o = arrivals.get(`${num}|${v}`);
    if (!o || o[2] <= seq || !canBoard || !o[7] || !runsOn(days, meta.base, date)) continue;
    found.push({ num, v, dep, arr: o[3] });
  }
  // Un mismo tren puede venir en varios tramos con las mismas horas: dejamos uno.
  const seen = new Set();
  const nowHM = new Date().toLocaleTimeString("es-ES", { timeZone: "Europe/Madrid", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const isToday = $("date").value === todayMadrid();
  for (let i = found.length - 1; i >= 0; i--) {
    const f = found[i];
    const key = `${f.num}|${f.dep}|${f.arr}`;
    // Si el viaje es hoy, quitamos los que ya han llegado a destino.
    if (seen.has(key) || (isToday && f.arr.padStart(5, "0") < nowHM)) found.splice(i, 1);
    else seen.add(key);
  }
  found.sort((x, y) => (x.dep < y.dep ? -1 : 1));
  msg.textContent = found.length ? `${found.length} trenes. Toca el tuyo:` : "No hay trenes directos ese día entre esas estaciones.";
  for (const f of found) {
    const train = await getData(`/data/trains/${f.num}.json`);
    const product = train?.product || "Tren";
    results.append(el("li", {
      onclick: () => choose({ num: f.num, product, originId: fromId, destId: toId, depTime: f.dep, arrTime: f.arr }),
    },
    el("span", { className: "times", textContent: `${shortTime(f.dep)} → ${shortTime(f.arr)}` }),
    el("span", { className: "train", textContent: `${product} ${f.num}` })));
  }
};

let numTrain = null;
let numVariant = null;
$("btn-num").onclick = async () => {
  const msg = $("search-msg");
  $("num-stops").hidden = true;
  const num = $("num").value.replace(/\D/g, "").padStart(5, "0").slice(-5);
  const date = ymd($("date").value);
  numTrain = await getData(`/data/trains/${num}.json`);
  numVariant = numTrain?.variants.find((v) => runsOn(v.days, meta.base, date));
  if (!numTrain) { msg.textContent = "No encuentro ese número de tren en el horario de Renfe."; return; }
  if (!numVariant) { msg.textContent = `El ${numTrain.product} ${num} no circula ese día.`; return; }
  msg.textContent = `${numTrain.product} ${num}: elige tu tramo.`;
  const opts = numVariant.stops.map(([id, arr, dep], i) =>
    el("option", { value: String(i), textContent: `${shortTime(i === 0 ? dep : arr)} · ${stationName.get(id) || id}` }));
  $("sel-from").replaceChildren(...opts.map((o) => o.cloneNode(true)));
  $("sel-to").replaceChildren(...opts.map((o) => o.cloneNode(true)));
  $("sel-from").value = "0";
  $("sel-to").value = String(opts.length - 1);
  $("num-stops").hidden = false;
};

$("btn-num-ok").onclick = () => {
  const i = +$("sel-from").value;
  const j = +$("sel-to").value;
  if (j <= i) { $("search-msg").textContent = "La llegada tiene que ser después de la salida."; return; }
  const s = numVariant.stops;
  choose({ num: numTrain.num, product: numTrain.product, originId: s[i][0], destId: s[j][0], depTime: s[i][2], arrTime: s[j][1] });
};

$("btn-cancel").onclick = () => { $("confirm").hidden = true; chosen = null; };

$("btn-save").onclick = async () => {
  if (!chosen) return;
  const btn = $("btn-save");
  btn.disabled = true;
  try {
    if (!(await refreshNotifState())) throw new Error("Activa primero los avisos (paso 1).");
    await api("/api/watches", {
      method: "POST",
      body: JSON.stringify({
        deviceId,
        trainNum: chosen.num,
        date: ymd($("date").value),
        originId: chosen.originId,
        destId: chosen.destId,
        leadOrigin: +$("lead-origin").value,
        leadDest: +$("lead-dest").value,
      }),
    });
    $("confirm").hidden = true;
    $("results").replaceChildren();
    $("search-msg").textContent = "✅ Seguimiento creado.";
    loadWatches();
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
  }
};

// --- Mis trenes ---------------------------------------------------------------------
const STATE = { waiting: "Esperando", enroute: "En camino", done: "Terminado" };

function delayNode(sec) {
  if (sec === null || sec === undefined) return el("span", { className: "hint", textContent: "sin datos en vivo" });
  const m = Math.round(sec / 60);
  if (m <= 0) return el("span", { className: "ontime", textContent: m < 0 ? `${-m} min de adelanto` : "en hora" });
  return el("span", { className: "late", textContent: `+${m} min de retraso` });
}

// Bloque "Ahora" de cada seguimiento, con los datos frescos que manda el servidor.
function liveNode(w) {
  const l = w.live;
  const o = w.stops[w.originIdx];
  const d = w.stops[w.destIdx];
  if (w.state === "done") return el("div", { className: "hint", textContent: "Seguimiento terminado." });
  if (!l) return el("div", {}, "Último dato: ", delayNode(w.lastDelaySec));
  if (l.canceled) return el("div", { className: "live late", textContent: "❌ Tren cancelado" });
  const box = el("div", { className: "live" });
  if (l.notStarted || !l.hasLive) {
    box.append(l.notStarted
      ? "🕓 Aún no circula. Los datos en vivo llegan cuando arranca desde su primera estación."
      : "Sin datos en vivo ahora mismo: uso el horario oficial.");
  } else {
    box.append(el("b", { textContent: "Ahora: " }), delayNode(l.delaySec));
    if (l.nextStop) box.append(` · próxima parada: ${l.nextStop}`);
    else if (l.lastStop) box.append(` · última estación: ${l.lastStop}`);
  }
  const lines = [];
  if (!l.originPassed) lines.push(`Llegada estimada a ${o.name}: ${hhmm(l.estOrigin)}`);
  lines.push(`Llegada estimada a ${d.name}: ${hhmm(l.estDest)}`);
  for (const t of lines) box.append(el("div", { textContent: t }));
  box.append(el("div", { className: "hint", textContent: `Actualizado a las ${hhmm(l.at)}` }));
  return box;
}

async function loadWatches() {
  const list = $("watches");
  let watches;
  try {
    watches = await api(`/api/watches?deviceId=${encodeURIComponent(deviceId)}`);
  } catch {
    return;
  }
  if (!watches.length) {
    list.replaceChildren(el("li", { className: "hint", textContent: "Todavía no vigilas ningún tren." }));
    return;
  }
  list.replaceChildren(...watches.map((w) => {
    const o = w.stops[w.originIdx];
    const d = w.stops[w.destIdx];
    const last = w.history[w.history.length - 1];
    const date = `${w.date.slice(6, 8)}/${w.date.slice(4, 6)}`;
    const del = el("button", {
      textContent: w.state === "done" ? "Borrar" : "Dejar de vigilar",
      onclick: async () => {
        await api(`/api/watches/${w.id}?deviceId=${encodeURIComponent(deviceId)}`, { method: "DELETE" });
        loadWatches();
      },
    });
    return el("li", {},
      el("div", { className: "head" },
        el("span", { className: "title", textContent: `${w.product} ${w.trainNum} · ${date}` }),
        el("span", { className: `badge ${w.state}`, textContent: STATE[w.state] })),
      el("div", { textContent: `${o.name} ${hhmm(o.dep)} → ${d.name} ${hhmm(d.arr)}` }),
      liveNode(w),
      el("div", { className: "hint", textContent: `Avisos: ${w.leadOrigin} min antes en salida · ${w.leadDest} min antes en destino` }),
      last ? el("div", { className: "last", textContent: `${hhmm(last.at)} · ${last.title} — ${last.body}` }) : "",
      del);
  }));
}

// --- Arranque ---------------------------------------------------------------------------
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
await loadData();
refreshNotifState();
loadWatches();
setInterval(loadWatches, 60_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) loadWatches(); });

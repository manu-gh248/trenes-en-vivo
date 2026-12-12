// App web (se instala en el iPhone desde Safari).
// Elige tren y estaciones, activa los avisos y muestra tus seguimientos.

import { openMap } from "./map.js";

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c !== null && c !== undefined && c !== false) e.append(c);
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

// --- Mensajes flotantes (en lugar de alert) --------------------------------------
let toastTimer = null;
function toast(text, error = false) {
  const t = $("toast");
  t.textContent = text;
  t.className = `toast${error ? " error" : ""}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), error ? 5000 : 3000);
}

/** Pone un botón en "ocupado" mientras dura una tarea. */
async function busy(btn, label, task) {
  const old = btn.textContent;
  btn.classList.add("busy");
  btn.textContent = label;
  try {
    return await task();
  } finally {
    btn.classList.remove("busy");
    btn.textContent = old;
  }
}

// --- Fechas y horas ---------------------------------------------------------------
const TZ = "Europe/Madrid";
const dayMadrid = (offsetDays = 0) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(new Date(Date.now() + offsetDays * 86400000)); // AAAA-MM-DD
const todayMadrid = () => dayMadrid(0);
const ymd = (iso) => iso.replaceAll("-", "");
const hhmm = (epoch) =>
  new Date(epoch * 1000).toLocaleTimeString("es-ES", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
const normalize = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const shortTime = (t) => {
  const [h, m] = t.split(":").map(Number);
  return `${String(h % 24).padStart(2, "0")}:${String(m).padStart(2, "0")}${h >= 24 ? " (+1)" : ""}`;
};
const toMin = (t) => {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
};
const durText = (min) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`);

// Hora de Madrid ("AAAAMMDD" + "HH:MM", que puede pasar de 24) → segundos UTC.
const tzFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
function madridOffset(epoch) {
  const p = {};
  for (const part of tzFmt.formatToParts(new Date(epoch * 1000))) if (part.type !== "literal") p[part.type] = +part.value;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - epoch;
}
function madridToEpoch(date, t) {
  const [h, mi] = t.split(":").map(Number);
  const guess = Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8), h, mi) / 1000;
  return guess - madridOffset(guess - madridOffset(guess));
}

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
const stationCoords = new Map();
const cache = new Map();
const getData = async (path) => {
  if (!cache.has(path)) cache.set(path, fetch(path).then((r) => (r.ok ? r.json() : null)).catch(() => null));
  return cache.get(path);
};

async function loadData() {
  [meta, stations] = await Promise.all([getData("/data/meta.json"), getData("/data/stations.json")]);
  stations ||= [];
  for (const [id, name, lat, lon] of stations) {
    stationName.set(id, name);
    if (lat && lon) stationCoords.set(id, [lat, lon]);
  }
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

function setNotifUi(on, text, icon) {
  $("notif-status").textContent = text;
  $("notif-icon").textContent = icon;
  $("notif").classList.toggle("compact", on);
  $("notif-pill").hidden = !on;
  $("btn-enable").hidden = on || !pushSupported || Notification.permission === "denied";
  $("btn-test").hidden = !on;
  $("notif-actions").hidden = $("btn-enable").hidden && $("btn-test").hidden;
}

async function refreshNotifState() {
  $("install").hidden = !(isIOS && !isStandalone);
  if (!pushSupported) {
    setNotifUi(false, isIOS && !isStandalone
      ? "Instala la app (arriba) para poder activar los avisos."
      : "Este navegador no admite avisos.", "🔕");
    return false;
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (Notification.permission === "denied") {
    setNotifUi(false, "Has bloqueado los avisos. Actívalos en Ajustes → Notificaciones → Trenes.", "🔕");
    return false;
  }
  if (sub && Notification.permission === "granted") {
    // Por si Apple renovó la suscripción: la reenviamos siempre.
    await api("/api/devices", { method: "POST", body: JSON.stringify({ deviceId, subscription: sub.toJSON() }) }).catch(() => {});
    setNotifUi(true, "Avisos activos aquí y en tu Apple Watch.", "🔔");
    return true;
  }
  setNotifUi(false, "Activa los avisos para que te llegue la información de tu tren.", "🔕");
  return false;
}

$("btn-enable").onclick = () => busy($("btn-enable"), "Activando…", async () => {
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
    toast("✅ Avisos activados");
  } catch (e) {
    toast(e.message, true);
  }
  refreshNotifState();
});

$("btn-test").onclick = () => busy($("btn-test"), "Enviando…", async () => {
  try {
    await api("/api/devices/test", { method: "POST", body: JSON.stringify({ deviceId }) });
    toast("Aviso de prueba enviado. Debería llegarte en unos segundos.");
  } catch (e) {
    toast(e.message, true);
  }
});

// --- Alerta con sonido cuando la app está abierta ----------------------------------
// Con la app delante, iOS puede no hacer sonar el aviso del sistema.
// Por eso, si llega un aviso importante, la app enseña una alerta grande y pita.
const IMPORTANT = new Set(["origin", "dest", "canceled"]);
let audioCtx = null;

// iOS solo deja sonar audio si has tocado la pantalla al menos una vez.
function unlockAudio() {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state !== "running") audioCtx.resume();
  } catch { /* sin sonido: queda la alerta en pantalla */ }
}
for (const ev of ["pointerdown", "touchend", "keydown"]) document.addEventListener(ev, unlockAudio, { passive: true });

/** Tres tandas de pitidos (unos 3 segundos). */
function beep() {
  if (!audioCtx) return;
  try {
    // iOS 17+: que suene aunque el iPhone esté en modo silencio.
    if (navigator.audioSession) navigator.audioSession.type = "playback";
    audioCtx.resume();
    const t0 = audioCtx.currentTime + 0.05;
    for (let r = 0; r < 3; r++) {
      for (let i = 0; i < 3; i++) {
        const start = t0 + r * 1.1 + i * 0.22;
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.frequency.value = i === 2 ? 1320 : 880;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.6, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.18);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(start);
        osc.stop(start + 0.2);
      }
    }
  } catch { /* sin sonido: queda la alerta en pantalla */ }
}

// Avisos ya enseñados, para no repetirlos (se guardan en el iPhone).
const seenAlerts = new Set(JSON.parse(localStorage.getItem("alertsSeen") || "[]"));
function markSeen(key) {
  seenAlerts.add(key);
  localStorage.setItem("alertsSeen", JSON.stringify([...seenAlerts].slice(-50)));
}

let alarmTimer = null;
function stopAlarm() {
  clearInterval(alarmTimer);
  alarmTimer = null;
  if (navigator.audioSession) navigator.audioSession.type = "auto";
}
function ring() {
  beep();
  navigator.vibrate?.([400, 200, 400, 200, 400]); // el iPhone no deja vibrar a las apps web; Android sí
}
function showAlarm(key, title, body) {
  if (!key || seenAlerts.has(key)) return;
  markSeen(key);
  $("alarm-title").textContent = title;
  $("alarm-body").textContent = body;
  $("alarm").hidden = false;
  ring();
  // Repite cada 5 s hasta que toques "Entendido" (como mucho, 1 minuto).
  clearInterval(alarmTimer);
  let n = 0;
  alarmTimer = setInterval(() => {
    if (++n >= 12 || $("alarm").hidden) stopAlarm();
    else ring();
  }, 5000);
}
$("alarm-ok").onclick = () => {
  $("alarm").hidden = true;
  stopAlarm();
  loadWatches();
};

// El "cartero" (sw.js) nos cuenta cada aviso que llega mientras la app está abierta.
navigator.serviceWorker?.addEventListener("message", (e) => {
  const m = e.data;
  if (m?.type !== "push") return;
  if (m.important && !document.hidden) showAlarm(m.tag, m.title, m.body);
  loadWatches();
});

/** Plan B: si un aviso importante es reciente y aún no lo has visto, lo enseñamos. */
function checkMissedAlerts(watches) {
  const now = Date.now() / 1000;
  for (const w of watches) {
    for (const h of w.history || []) {
      if (IMPORTANT.has(h.kind) && now - h.at < 10 * 60) showAlarm(`w-${w.id}-${h.kind}`, h.title, h.body);
    }
  }
}

// --- Fecha --------------------------------------------------------------------------
function syncDateChips() {
  for (const chip of document.querySelectorAll(".chip[data-day]")) {
    chip.classList.toggle("on", $("date").value === dayMadrid(+chip.dataset.day));
  }
}
$("date").value = todayMadrid();
$("date").min = todayMadrid();
for (const chip of document.querySelectorAll(".chip[data-day]")) {
  chip.onclick = () => { $("date").value = dayMadrid(+chip.dataset.day); onDateChange(); };
}
function onDateChange() {
  syncDateChips();
  $("results").replaceChildren();
  setMsg("");
  $("num-stops").hidden = true;
}
$("date").addEventListener("change", onDateChange);
syncDateChips();

// --- Elegir estaciones --------------------------------------------------------------
const msgEl = $("search-msg");
const setMsg = (text, error = false) => { msgEl.textContent = text; msgEl.classList.toggle("error", error); };

const saved = JSON.parse(localStorage.getItem("lastRoute") || "null");
let fromId = null;
let toId = null;
let chosen = null; // { num, product, date, stops: [{id,name,arr,dep}], originIdx, destIdx }

function highlight(name, words) {
  // Marca en negrita la primera palabra buscada dentro del nombre.
  const n = normalize(name);
  const w = words.find((x) => n.includes(x));
  if (!w) return document.createTextNode(name);
  const i = n.indexOf(w);
  return el("span", {}, name.slice(0, i), el("mark", { textContent: name.slice(i, i + w.length) }), name.slice(i + w.length));
}

function setupStationInput(inputId, listId, onPick, nextFocus) {
  const input = $(inputId);
  const list = $(listId);
  let hl = -1;
  const items = () => [...list.children];
  const pick = (id, name) => {
    input.value = name;
    list.replaceChildren();
    onPick(id);
    nextFocus?.();
  };
  const setHl = (i) => {
    hl = i;
    items().forEach((li, j) => li.classList.toggle("hl", j === i));
  };
  input.addEventListener("input", () => {
    onPick(null);
    list.replaceChildren();
    hl = -1;
    const q = normalize(input.value.trim());
    if (q.length < 2) return;
    const words = q.split(/\s+/);
    const hits = stations
      .filter(([, name]) => words.every((w) => normalize(name).includes(w)))
      // Primero las que empiezan por lo escrito.
      .sort((a, b) =>
        normalize(b[1]).startsWith(words[0]) - normalize(a[1]).startsWith(words[0]) || a[1].length - b[1].length)
      .slice(0, 8);
    if (!hits.length) {
      list.append(el("li", { className: "hint", textContent: "No encuentro esa estación" }));
      return;
    }
    for (const [id, name] of hits) {
      list.append(el("li", {
        role: "option",
        onmousedown: (e) => e.preventDefault(), // que el campo no pierda el foco antes del clic
        onclick: () => pick(id, name),
      }, highlight(name, words)));
      list.lastChild.dataset.id = id;
      list.lastChild.dataset.name = name;
    }
  });
  input.addEventListener("keydown", (e) => {
    const li = items().filter((x) => x.dataset.id);
    if (e.key === "ArrowDown") { e.preventDefault(); setHl(Math.min(li.length - 1, hl + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setHl(Math.max(0, hl - 1)); }
    else if (e.key === "Enter") {
      const target = li[hl >= 0 ? hl : 0];
      if (target) { e.preventDefault(); pick(target.dataset.id, target.dataset.name); }
      else if (inputId === "to") $("btn-search").click();
    } else if (e.key === "Escape") list.replaceChildren();
  });
  input.addEventListener("blur", () => setTimeout(() => list.replaceChildren(), 150));
  input.addEventListener("focus", () => input.select());
}
setupStationInput("from", "from-list", (id) => (fromId = id), () => { if (!toId) $("to").focus(); else $("from").blur(); });
setupStationInput("to", "to-list", (id) => (toId = id), () => $("to").blur());

// Última búsqueda, para no tener que escribirla otra vez.
function restoreRoute() {
  if (!saved) return;
  if (stationName.has(saved.fromId)) { fromId = saved.fromId; $("from").value = stationName.get(fromId); }
  if (stationName.has(saved.toId)) { toId = saved.toId; $("to").value = stationName.get(toId); }
}

$("btn-swap").onclick = () => {
  [fromId, toId] = [toId, fromId];
  [$("from").value, $("to").value] = [$("to").value, $("from").value];
  $("results").replaceChildren();
  setMsg("");
};

function selectTab(route) {
  $("tab-route").classList.toggle("active", route);
  $("tab-num").classList.toggle("active", !route);
  $("tab-route").setAttribute("aria-selected", route);
  $("tab-num").setAttribute("aria-selected", !route);
  $("pane-route").hidden = !route;
  $("pane-num").hidden = route;
  $("results").replaceChildren();
  setMsg("");
}
$("tab-route").onclick = () => selectTab(true);
$("tab-num").onclick = () => selectTab(false);

// --- Resumen de un viaje (salida → llegada) ----------------------------------------
function tripNode({ product, num, from, depText, to, arrText, mins }) {
  const stop = (t, name) => el("div", { className: "stop" }, el("span", { className: "t", textContent: t }), el("span", { className: "s", textContent: name }));
  return el("div", { className: "trip" },
    el("div", { className: "train" }, el("span", { className: "tag", textContent: product || "Tren" }), `Tren ${num}`),
    stop(depText, from),
    el("div", { className: "rail", textContent: mins !== undefined ? durText(mins) : "" }),
    stop(arrText, to));
}

// --- Hoja "Vigilar este tren" --------------------------------------------------------
const LEADS = JSON.parse(localStorage.getItem("leads") || "null") || { "lead-origin": 10, "lead-dest": 10 };
for (const [id, v] of Object.entries(LEADS)) $(id).textContent = String(v);
for (const st of document.querySelectorAll(".stepper")) {
  const out = $(st.dataset.for);
  for (const b of st.querySelectorAll("button")) {
    b.onclick = () => {
      const v = Math.max(0, Math.min(180, +out.textContent + +b.dataset.step));
      out.textContent = String(v);
      LEADS[st.dataset.for] = v;
      localStorage.setItem("leads", JSON.stringify(LEADS));
    };
  }
}

function openSheet() {
  $("confirm").hidden = false;
  document.body.style.overflow = "hidden";
}
function closeSheet() {
  $("confirm").hidden = true;
  document.body.style.overflow = "";
  chosen = null;
}
$("btn-cancel").onclick = closeSheet;
$("confirm").querySelector("[data-close]").onclick = closeSheet;
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("confirm").hidden && $("map-view").hidden) closeSheet();
});

/** variantStops: [[id, "HH:MM" llegada, "HH:MM" salida], ...] del horario. */
function choose({ num, product, variantStops, originIdx, destIdx }) {
  const date = ymd($("date").value);
  const stops = variantStops.map(([id, arr, dep]) => ({
    id, name: stationName.get(id) || id, arr: madridToEpoch(date, arr), dep: madridToEpoch(date, dep),
  }));
  const c = { num, product, date, stops, originIdx, destIdx };
  chosen = c;
  const o = variantStops[originIdx];
  const d = variantStops[destIdx];
  $("confirm-trip").replaceChildren(tripNode({
    product, num,
    from: stops[originIdx].name, depText: shortTime(o[2]),
    to: stops[destIdx].name, arrText: shortTime(d[1]),
    mins: toMin(d[1]) - toMin(o[2]),
  }));
  openSheet();
  showLiveForChoice(c);
}

$("btn-map-choice").onclick = () => {
  if (!chosen) return;
  const c = chosen;
  showMap({ product: c.product, trainNum: c.num, date: c.date, stops: c.stops, originIdx: c.originIdx, destIdx: c.destIdx });
};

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

// --- Buscar por estaciones -------------------------------------------------------------
$("btn-search").onclick = () => busy($("btn-search"), "Buscando…", searchRoute);

async function searchRoute() {
  const results = $("results");
  results.replaceChildren();
  if (!fromId || !toId) { setMsg("Elige las dos estaciones de la lista de sugerencias.", true); return; }
  if (fromId === toId) { setMsg("La salida y la llegada son la misma estación.", true); return; }
  if (!meta) { setMsg("No he podido cargar el horario de Renfe. Prueba de nuevo en un rato.", true); return; }
  localStorage.setItem("lastRoute", JSON.stringify({ fromId, toId }));
  setMsg("Buscando…");
  const date = ymd($("date").value);
  const [a, b] = await Promise.all([getData(`/data/stations/${fromId}.json`), getData(`/data/stations/${toId}.json`)]);
  const arrivals = new Map((b || []).map((e) => [`${e[0]}|${e[1]}`, e]));
  const found = [];
  for (const e of a || []) {
    const [num, v, seq, , dep, days, canBoard] = e;
    const o = arrivals.get(`${num}|${v}`);
    if (!o || o[2] <= seq || !canBoard || !o[7] || !runsOn(days, meta.base, date)) continue;
    found.push({ num, v, seq, destSeq: o[2], dep, arr: o[3] });
  }
  // Un mismo tren puede venir en varios tramos con las mismas horas: dejamos uno.
  const seen = new Set();
  const nowMin = toMin(new Date().toLocaleTimeString("es-ES", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
  const isToday = $("date").value === todayMadrid();
  for (let i = found.length - 1; i >= 0; i--) {
    const f = found[i];
    const key = `${f.num}|${f.dep}|${f.arr}`;
    // Si el viaje es hoy, quitamos los que ya han llegado a destino.
    if (seen.has(key) || (isToday && toMin(f.arr) < nowMin)) found.splice(i, 1);
    else seen.add(key);
  }
  found.sort((x, y) => toMin(x.dep) - toMin(y.dep));
  if (!found.length) { setMsg("No hay trenes directos ese día entre esas estaciones."); return; }
  setMsg(`${found.length} ${found.length === 1 ? "tren" : "trenes"}. Toca el tuyo:`);
  const trains = await Promise.all(found.map((f) => getData(`/data/trains/${f.num}.json`)));
  results.replaceChildren(...found.map((f, i) => {
    const train = trains[i];
    const product = train?.product || "Tren";
    const variant = train?.variants[f.v];
    const mins = toMin(f.arr) - toMin(f.dep);
    const wait = toMin(f.dep) - nowMin;
    let when = null;
    if (isToday && wait < 0) when = el("span", { className: "soon", textContent: " · ya ha salido" });
    else if (isToday && wait <= 90) when = el("span", { className: "soon", textContent: ` · sale en ${durText(wait)}` });
    return el("li", {
      role: "button",
      tabIndex: 0,
      onclick: () => variant && choose({ num: f.num, product, variantStops: variant.stops, originIdx: f.seq, destIdx: f.destSeq }),
      onkeydown: (e) => { if (e.key === "Enter") e.currentTarget.click(); },
    },
    el("span", { className: "times", textContent: `${shortTime(f.dep)} → ${shortTime(f.arr)}` }),
    el("span", { className: "go", textContent: "›" }),
    el("span", { className: "dur" }, el("span", { className: "tag", textContent: product }), `${f.num} · ${durText(mins)}`, when));
  }));
}

// --- Buscar por número de tren ---------------------------------------------------------
let numTrain = null;
let numVariant = null;
$("num").addEventListener("keydown", (e) => { if (e.key === "Enter") $("btn-num").click(); });
$("btn-num").onclick = async () => {
  $("num-stops").hidden = true;
  const raw = $("num").value.replace(/\D/g, "");
  if (!raw) { setMsg("Escribe el número de tren. Lo tienes en tu billete.", true); return; }
  const num = raw.padStart(5, "0").slice(-5);
  const date = ymd($("date").value);
  numTrain = await getData(`/data/trains/${num}.json`);
  numVariant = numTrain?.variants.find((v) => runsOn(v.days, meta.base, date));
  if (!numTrain) { setMsg("No encuentro ese número de tren en el horario de Renfe.", true); return; }
  if (!numVariant) { setMsg(`El ${numTrain.product} ${num} no circula ese día.`, true); return; }
  setMsg(`${numTrain.product} ${num}: ¿dónde subes y dónde bajas?`);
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
  if (j <= i) { setMsg("La llegada tiene que ser después de la salida.", true); return; }
  choose({ num: numTrain.num, product: numTrain.product, variantStops: numVariant.stops, originIdx: i, destIdx: j });
};

$("btn-save").onclick = () => busy($("btn-save"), "Guardando…", async () => {
  if (!chosen) return;
  try {
    if (!(await refreshNotifState())) throw new Error("Activa primero los avisos (arriba del todo).");
    await api("/api/watches", {
      method: "POST",
      body: JSON.stringify({
        deviceId,
        trainNum: chosen.num,
        date: chosen.date,
        originId: chosen.stops[chosen.originIdx].id,
        destId: chosen.stops[chosen.destIdx].id,
        leadOrigin: +$("lead-origin").textContent,
        leadDest: +$("lead-dest").textContent,
      }),
    });
    closeSheet();
    $("results").replaceChildren();
    setMsg("");
    toast("✅ Seguimiento creado. Te avisaré a tiempo.");
    await loadWatches();
    $("mine").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    toast(e.message, true);
  }
});

// --- Mapa ------------------------------------------------------------------------------
function showMap({ product, trainNum, date, stops, originIdx, destIdx }) {
  const d = `${date.slice(6, 8)}/${date.slice(4, 6)}`;
  openMap({
    title: `${product} ${trainNum}`,
    sub: `${stops[originIdx].name} → ${stops[destIdx].name} · ${d}`,
    stops, originIdx, destIdx,
    coords: stationCoords,
    getLive: () => api(`/api/live/${trainNum}`),
  });
}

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
  if (w.state === "done") return null;
  if (!l) return el("div", { className: "live" }, "Último dato: ", delayNode(w.lastDelaySec));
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

/** Cuánto llevas de tu tramo (0–1), según horario + retraso. */
function tripFraction(w) {
  const o = w.stops[w.originIdx];
  const d = w.stops[w.destIdx];
  if (w.state === "done") return 1;
  const delay = w.live?.delaySec ?? w.lastDelaySec ?? 0;
  const t0 = o.dep + delay;
  const t1 = (w.live?.estDest ?? d.arr + delay);
  const now = Date.now() / 1000;
  return Math.min(1, Math.max(0, (now - t0) / (t1 - t0)));
}

function watchNode(w) {
  const o = w.stops[w.originIdx];
  const d = w.stops[w.destIdx];
  const last = w.history[w.history.length - 1];
  const date = `${w.date.slice(6, 8)}/${w.date.slice(4, 6)}`;
  const canceled = !!w.live?.canceled;
  const del = el("button", {
    className: "danger small",
    textContent: w.state === "done" ? "Borrar" : "Dejar de vigilar",
    onclick: async (e) => {
      if (w.state !== "done" && !confirm(`¿Dejar de vigilar el ${w.product} ${w.trainNum}? Ya no recibirás sus avisos.`)) return;
      await busy(e.currentTarget, "…", () => api(`/api/watches/${w.id}?deviceId=${encodeURIComponent(deviceId)}`, { method: "DELETE" }));
      loadWatches();
    },
  });
  const mapBtn = el("button", {
    className: "ghost small",
    textContent: "🗺️ Mapa",
    onclick: () => showMap({ product: w.product, trainNum: w.trainNum, date: w.date, stops: w.stops, originIdx: w.originIdx, destIdx: w.destIdx }),
  });
  const frac = tripFraction(w);
  return el("li", { className: w.state === "done" ? "done-li" : "" },
    el("div", { className: "head" },
      el("span", { className: "title", textContent: `Viaje del ${date}` }),
      el("span", { className: `badge ${canceled ? "canceled" : w.state}`, textContent: canceled ? "Cancelado" : STATE[w.state] })),
    tripNode({
      product: w.product, num: w.trainNum,
      from: o.name, depText: hhmm(o.dep), to: d.name, arrText: hhmm(d.arr),
      mins: Math.round((d.arr - o.dep) / 60),
    }),
    w.state === "enroute" ? el("div", { className: "progress", title: "Cuánto llevas de viaje" }, el("span", { style: `width:${Math.round(frac * 100)}%` })) : null,
    liveNode(w),
    last ? el("div", { className: "last", textContent: `Último aviso (${hhmm(last.at)}): ${last.title} — ${last.body}` }) : null,
    el("div", { className: "hint small", textContent: `Te aviso ${w.leadOrigin} min antes en la salida y ${w.leadDest} min antes de llegar.` }),
    el("div", { className: "actions" }, mapBtn, del));
}

async function loadWatches() {
  let watches;
  try {
    watches = await api(`/api/watches?deviceId=${encodeURIComponent(deviceId)}`);
  } catch {
    return false;
  }
  $("mine").hidden = !watches.length;
  $("mine-updated").textContent = `Datos de Renfe de las ${hhmm(Date.now() / 1000)}`;
  const active = watches.filter((w) => w.state !== "done").length;
  $("mine-count").textContent = active ? String(active) : "";
  $("mine-count").hidden = !active;
  // Primero los activos; los terminados, al final.
  watches.sort((a, b) => (a.state === "done") - (b.state === "done"));
  $("watches").replaceChildren(...watches.map(watchNode));
  if (!document.hidden) checkMissedAlerts(watches);
  return true;
}

// Botón "Actualizar": pide a Renfe los datos en vivo en este momento.
$("btn-refresh").onclick = async () => {
  const btn = $("btn-refresh");
  if (btn.classList.contains("spinning")) return;
  btn.classList.add("spinning");
  btn.disabled = true;
  try {
    const ok = await loadWatches();
    toast(ok ? "Datos actualizados" : "No he podido conectar. Prueba otra vez en un momento.", !ok);
  } finally {
    btn.classList.remove("spinning");
    btn.disabled = false;
  }
};

// --- Arranque ---------------------------------------------------------------------------
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
await loadData();
restoreRoute();
refreshNotifState();
loadWatches();
setInterval(loadWatches, 60_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) loadWatches(); });

// Descarga el horario oficial de Renfe (GTFS de Alta Velocidad, Larga y Media
// Distancia) y lo trocea en ficheros JSON pequeños dentro de public/data/.
//
//   public/data/meta.json            → fecha de generación y rango de días
//   public/data/stations.json        → [[id, nombre, lat, lon], ...]
//   public/data/trains/{num}.json    → paradas y días de circulación de un tren
//   public/data/stations/{id}.json   → qué trenes paran en una estación
//
// Uso: node scripts/build-data.mjs [ruta-a-google_transit.zip]

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { unzipSync, strFromU8 } from "fflate";

const GTFS_URL = "https://ssl.renfe.com/gtransit/Fichero_AV_LD/google_transit.zip";
const OUT = new URL("../public/data/", import.meta.url);
const MAX_DAYS = 62;

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field.trim()); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field.trim()); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field.trim()); rows.push(row); }
  const header = rows.shift().map((h) => h.replace(/^﻿/, ""));
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

const ymd = (d) => d.toISOString().slice(0, 10).replaceAll("-", "");
const fromYmd = (s) => new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
const hm = (t) => {
  const [h, m] = t.split(":");
  return `${h.padStart(2, "0")}:${m}`;
};

async function loadZip() {
  const local = process.argv[2];
  if (local) return new Uint8Array(await readFile(local));
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(GTFS_URL, { headers: { "User-Agent": "Mozilla/5.0 trenes-en-vivo" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      console.warn(`Descarga fallida (intento ${attempt}): ${e.message}`);
      await new Promise((r) => setTimeout(r, attempt * 5000));
    }
  }
  throw new Error("No se pudo descargar el GTFS de Renfe");
}

const files = unzipSync(await loadZip());
const read = (name) => parseCsv(strFromU8(files[name]));

const stops = read("stops.txt");
const routes = read("routes.txt");
const trips = read("trips.txt");
const stopTimes = read("stop_times.txt");
const calendar = read("calendar.txt");
const calendarDates = files["calendar_dates.txt"] ? read("calendar_dates.txt") : [];

// --- Días de circulación de cada servicio --------------------------------
const today = new Date();
const base = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 1));
let lastDay = base;
for (const c of calendar) {
  const end = fromYmd(c.end_date);
  if (end > lastDay) lastDay = end;
}
const nDays = Math.min(MAX_DAYS, Math.round((lastDay - base) / 86400000) + 1);
const dayList = Array.from({ length: nDays }, (_, i) => ymd(new Date(base.getTime() + i * 86400000)));
const weekdayKeys = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const serviceDays = new Map(); // service_id → Set(AAAAMMDD)
for (const c of calendar) {
  const set = new Set();
  const start = c.start_date;
  const end = c.end_date;
  for (const d of dayList) {
    if (d < start || d > end) continue;
    if (c[weekdayKeys[fromYmd(d).getUTCDay()]] === "1") set.add(d);
  }
  serviceDays.set(c.service_id, set);
}
for (const cd of calendarDates) {
  let set = serviceDays.get(cd.service_id);
  if (!set) serviceDays.set(cd.service_id, (set = new Set()));
  if (cd.exception_type === "1") set.add(cd.date);
  else if (cd.exception_type === "2") set.delete(cd.date);
}

// Días como texto hexadecimal: bit i = circula el día dayList[i].
function daysToHex(set) {
  let bits = "";
  for (const d of dayList) bits += set.has(d) ? "1" : "0";
  bits = bits.padEnd(Math.ceil(bits.length / 4) * 4, "0");
  let hex = "";
  for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

// --- Trenes -------------------------------------------------------------------
const productByRoute = new Map(routes.map((r) => [r.route_id, r.route_short_name || r.route_long_name]));
const stopTimesByTrip = new Map();
for (const st of stopTimes) {
  let list = stopTimesByTrip.get(st.trip_id);
  if (!list) stopTimesByTrip.set(st.trip_id, (list = []));
  list.push(st);
}

const trains = new Map(); // num → { num, product, variants: [] }
const stationIndex = new Map(); // stopId → [[num, v, seq, arr, dep, daysHex, puedeSubir, puedeBajar]]
const usedStops = new Set();

for (const t of trips) {
  const num = t.trip_short_name || t.trip_id.slice(0, 5);
  const days = serviceDays.get(t.service_id) ?? new Set();
  if (days.size === 0) continue;
  const sts = (stopTimesByTrip.get(t.trip_id) ?? []).sort((a, b) => +a.stop_sequence - +b.stop_sequence);
  if (sts.length < 2) continue;

  let train = trains.get(num);
  if (!train) trains.set(num, (train = { num, product: productByRoute.get(t.route_id) ?? "", variants: [] }));
  const v = train.variants.length;
  const daysHex = daysToHex(days);
  train.variants.push({
    tripId: t.trip_id,
    days: daysHex,
    stops: sts.map((s) => [s.stop_id, hm(s.arrival_time), hm(s.departure_time)]),
  });
  sts.forEach((s, seq) => {
    usedStops.add(s.stop_id);
    let list = stationIndex.get(s.stop_id);
    if (!list) stationIndex.set(s.stop_id, (list = []));
    list.push([
      num, v, seq, hm(s.arrival_time), hm(s.departure_time), daysHex,
      s.pickup_type === "1" ? 0 : 1,
      s.drop_off_type === "1" ? 0 : 1,
    ]);
  });
}

// --- Escritura ------------------------------------------------------------------
await rm(OUT, { recursive: true, force: true });
await mkdir(new URL("trains/", OUT), { recursive: true });
await mkdir(new URL("stations/", OUT), { recursive: true });

const stations = stops
  .filter((s) => usedStops.has(s.stop_id))
  .map((s) => [s.stop_id, s.stop_name, +(+s.stop_lat).toFixed(5), +(+s.stop_lon).toFixed(5)])
  .sort((a, b) => a[1].localeCompare(b[1], "es"));

await writeFile(new URL("meta.json", OUT), JSON.stringify({
  generatedAt: new Date().toISOString(),
  base: dayList[0],
  days: dayList.length,
  source: GTFS_URL,
}));
await writeFile(new URL("stations.json", OUT), JSON.stringify(stations));
for (const [num, train] of trains) {
  await writeFile(new URL(`trains/${num}.json`, OUT), JSON.stringify(train));
}
for (const [id, list] of stationIndex) {
  list.sort((a, b) => (a[4] < b[4] ? -1 : a[4] > b[4] ? 1 : 0));
  await writeFile(new URL(`stations/${id}.json`, OUT), JSON.stringify(list));
}

console.log(
  `OK: ${trains.size} trenes, ${stations.length} estaciones, días ${dayList[0]}–${dayList.at(-1)} (${dayList.length})`,
);

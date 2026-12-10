// Lectura de los datos en vivo de Renfe (Alta Velocidad, Larga y Media Distancia).
//
// Dos fuentes, que se complementan:
//  1) Visor de flota: posición GPS, estación anterior/siguiente y retraso (minutos).
//     Solo incluye trenes que emiten posición en ese momento.
//  2) GTFS-Realtime (datos abiertos oficiales): retraso (segundos) medido en la
//     última estación por la que pasó el tren, y si está cancelado.

import { madridIsoToEpoch } from "./time";

export const FLOTA_URL = "https://tiempo-real.largorecorrido.renfe.com/renfe-visor/flotaLD.json";
export const GTFSRT_URL = "https://gtfsrt.renfe.com/trip_updates_LD.json";

const HEADERS = { "User-Agent": "Mozilla/5.0 (trenes-en-vivo)", Accept: "application/json" };

export interface FlotaTrain {
  codComercial: string;
  codEstAnt?: string;
  codEstSig?: string;
  horaLlegadaSigEst?: string;
  ultRetraso?: string;
  latitud?: number;
  longitud?: number;
}

export interface GtfsRtEntity {
  id: string;
  tripUpdate?: {
    trip: { tripId: string; scheduleRelationship?: string };
    stopTimeUpdate?: { stopId?: string; arrival?: { delay?: number }; departure?: { delay?: number } }[];
    delay?: number;
  };
}

export interface Feeds {
  flota: Map<string, FlotaTrain>;
  rt: Map<string, GtfsRtEntity>;
  fetchedAt: number;
  /** false si no se pudo descargar ninguna de las dos fuentes. */
  ok: boolean;
}

/** Lo que sabemos ahora mismo de un tren concreto. */
export interface LiveInfo {
  /** Retraso en segundos (negativo = adelanto). null = sin dato. */
  delaySec: number | null;
  /** Última estación por la que ha pasado (código Adif). */
  lastStopId: string | null;
  /** Próxima estación (código Adif). */
  nextStopId: string | null;
  /** Hora estimada de llegada a la próxima estación (segundos UTC). */
  nextEta: number | null;
  canceled: boolean;
  lat: number | null;
  lon: number | null;
  source: "flota" | "gtfsrt" | "flota+gtfsrt" | null;
}

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { headers: HEADERS, cf: { cacheTtl: 20 } } as RequestInit);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export const pad5 = (n: string) => n.replace(/\D/g, "").padStart(5, "0").slice(-5);

export function indexFeeds(
  flotaJson: { trenes?: FlotaTrain[] } | null,
  rtJson: { entity?: GtfsRtEntity[] } | null,
  fetchedAt: number,
): Feeds {
  const flota = new Map<string, FlotaTrain>();
  for (const t of flotaJson?.trenes ?? []) flota.set(pad5(String(t.codComercial)), t);
  const rt = new Map<string, GtfsRtEntity>();
  for (const e of rtJson?.entity ?? []) {
    const tripId = e.tripUpdate?.trip?.tripId;
    // tripId = número de tren (5 cifras) + nº de tramo + fecha. Ej.: "0414012026-12-10".
    if (tripId) rt.set(tripId.slice(0, 5), e);
  }
  return { flota, rt, fetchedAt, ok: flotaJson !== null || rtJson !== null };
}

export async function fetchFeeds(now: number): Promise<Feeds> {
  const [flotaJson, rtJson] = await Promise.all([
    getJson<{ trenes?: FlotaTrain[] }>(FLOTA_URL),
    getJson<{ entity?: GtfsRtEntity[] }>(GTFSRT_URL),
  ]);
  return indexFeeds(flotaJson, rtJson, now);
}

// Valores absurdos (por ejemplo −157 min) aparecen a veces: los ignoramos.
const plausible = (sec: number) => sec > -30 * 60 && sec < 12 * 3600;

export function liveFor(feeds: Feeds, trainNum: string): LiveInfo {
  const num = pad5(trainNum);
  const f = feeds.flota.get(num);
  const r = feeds.rt.get(num)?.tripUpdate;

  const info: LiveInfo = {
    delaySec: null,
    lastStopId: null,
    nextStopId: null,
    nextEta: null,
    canceled: r?.trip?.scheduleRelationship === "CANCELED",
    lat: null,
    lon: null,
    source: null,
  };

  if (r && !info.canceled) {
    const stu = r.stopTimeUpdate?.[0];
    const d = r.delay ?? stu?.arrival?.delay ?? stu?.departure?.delay;
    if (typeof d === "number" && plausible(d)) info.delaySec = d;
    if (stu?.stopId) info.lastStopId = pad5(stu.stopId);
    info.source = "gtfsrt";
  }

  if (f) {
    const min = Number(f.ultRetraso);
    if (Number.isFinite(min) && plausible(min * 60)) info.delaySec = min * 60;
    if (f.codEstAnt) info.lastStopId = pad5(f.codEstAnt);
    if (f.codEstSig) info.nextStopId = pad5(f.codEstSig);
    if (f.horaLlegadaSigEst) info.nextEta = madridIsoToEpoch(f.horaLlegadaSigEst);
    info.lat = f.latitud ?? null;
    info.lon = f.longitud ?? null;
    info.source = info.source ? "flota+gtfsrt" : "flota";
  }

  return info;
}

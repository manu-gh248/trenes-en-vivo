// Lee el horario oficial ya troceado (public/data/...) y prepara las paradas
// de un tren concreto en un día concreto.

import type { Stop } from "./monitor";
import { madridToEpoch } from "./time";

export interface TrainFile {
  num: string;
  product: string;
  variants: { tripId: string; days: string; stops: [string, string, string][] }[];
}

export interface Meta {
  base: string;
  days: number;
  generatedAt: string;
}

/** ¿El hexadecimal de días tiene activo el día "date"? */
export function runsOn(daysHex: string, base: string, date: string): boolean {
  const toUtc = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  const i = Math.round((toUtc(date) - toUtc(base)) / 86400000);
  if (i < 0 || i >= daysHex.length * 4) return false;
  const nibble = parseInt(daysHex[Math.floor(i / 4)], 16);
  return ((nibble >> (3 - (i % 4))) & 1) === 1;
}

export interface TripPlan {
  product: string;
  stops: Stop[];
  originIdx: number;
  destIdx: number;
}

export function planTrip(
  train: TrainFile,
  meta: Meta,
  date: string,
  originId: string,
  destId: string,
  names: Map<string, string>,
): TripPlan | string {
  for (const v of train.variants) {
    if (!runsOn(v.days, meta.base, date)) continue;
    const originIdx = v.stops.findIndex((s) => s[0] === originId);
    const destIdx = v.stops.findIndex((s) => s[0] === destId);
    if (originIdx < 0 || destIdx < 0 || destIdx <= originIdx) continue;
    const stops: Stop[] = v.stops.map(([id, arr, dep]) => ({
      id,
      name: names.get(id) ?? id,
      arr: madridToEpoch(date, arr),
      dep: madridToEpoch(date, dep),
    }));
    return { product: train.product, stops, originIdx, destIdx };
  }
  return "Ese tren no circula ese día entre esas dos estaciones.";
}

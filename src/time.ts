// Utilidades de hora. Todo el horario de Renfe está en hora de Madrid,
// pero el servidor trabaja en UTC. Aquí convertimos entre ambos.

export const TZ = "Europe/Madrid";

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** Diferencia (en segundos) entre la hora de Madrid y UTC en un instante dado. */
function madridOffsetSec(epochSec: number): number {
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(epochSec * 1000))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000;
  return asUtc - epochSec;
}

/**
 * Fecha "AAAAMMDD" + hora "HH:MM" (las horas pueden pasar de 24, como en GTFS:
 * "25:10" es la 01:10 del día siguiente) → segundos desde 1970 (UTC).
 */
export function madridToEpoch(date: string, hhmm: string): number {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(4, 6));
  const d = Number(date.slice(6, 8));
  const [h, mi] = hhmm.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi) / 1000;
  let epoch = guess - madridOffsetSec(guess);
  // Segundo ajuste por si el primer cálculo cayó al otro lado de un cambio de hora.
  epoch = guess - madridOffsetSec(epoch);
  return epoch;
}

/** "2026-12-10T19:24:00" (hora local de Madrid, sin zona) → segundos UTC. */
export function madridIsoToEpoch(iso: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!m) return null;
  return madridToEpoch(`${m[1]}${m[2]}${m[3]}`, `${m[4]}:${m[5]}`);
}

/** Segundos UTC → "HH:MM" en hora de Madrid. */
export function hhmm(epochSec: number): string {
  return new Date(epochSec * 1000).toLocaleTimeString("es-ES", {
    timeZone: TZ,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

/** Hoy en Madrid como "AAAAMMDD". */
export function madridToday(epochSec: number): string {
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(epochSec * 1000))) p[part.type] = part.value;
  return `${p.year}${p.month}${p.day}`;
}

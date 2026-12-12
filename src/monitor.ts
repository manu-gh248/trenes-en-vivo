// El "cerebro" del vigilante. Función pura: recibe un seguimiento, lo que se
// sabe del tren ahora mismo y la hora actual, y devuelve qué avisos mandar y
// cuándo volver a mirar. No toca la red ni la base de datos: así se puede probar.

import type { LiveInfo } from "./renfe";
import { hhmm } from "./time";

export interface Stop {
  id: string;
  name: string;
  /** Llegada y salida programadas (segundos UTC). */
  arr: number;
  dep: number;
}

export type WatchState = "waiting" | "enroute" | "done";

export interface Watch {
  id: string;
  deviceId: string;
  trainNum: string;
  product: string;
  date: string;
  stops: Stop[];
  originIdx: number;
  destIdx: number;
  /** Minutos de antelación de cada aviso. */
  leadOrigin: number;
  leadDest: number;
  state: WatchState;
  sentOrigin: boolean;
  sentDest: boolean;
  lastProgressAt: number | null;
  lastDelaySec: number | null;
  nextCheckAt: number;
}

/** Tipo de aviso. "origin", "dest" y "canceled" son los importantes. */
export type MessageKind = "origin" | "departed" | "progress" | "dest" | "canceled";

export interface Message {
  title: string;
  body: string;
  /** Etiqueta propia de cada tipo: así un aviso nunca tapa a otro distinto. */
  tag: string;
  kind: MessageKind;
  /** Avisos que has pedido tú (o una cancelación): deben sonar sí o sí. */
  important: boolean;
}

export const IMPORTANT_KINDS: readonly MessageKind[] = ["origin", "dest", "canceled"];

/** Crea un aviso con su etiqueta propia (w-<id>-<tipo>). */
const msg = (w: Watch, kind: MessageKind, title: string, body: string): Message => ({
  title, body, kind, tag: `w-${w.id}-${kind}`, important: IMPORTANT_KINDS.includes(kind),
});

export interface Evaluation {
  messages: Message[];
  update: Partial<Watch>;
}

const MIN = 60;
export const PROGRESS_EVERY = 15 * MIN;
const NORMAL_POLL = 5 * MIN;
const FAST_POLL = 1 * MIN;
/** Si falta menos que esto para un aviso, miramos cada minuto. */
const FAST_WINDOW = 10 * MIN;
/** Si lo próximo está muy lejos, dormimos hasta 1 h antes. */
const WAKE_BEFORE = 60 * MIN;
/**
 * Margen extra de los avisos que pides. El retraso estimado puede bajar de golpe
 * (el 10-dic bajó 3 min en un momento) y entonces el aviso llegaría tarde.
 * Con este margen, si pides 45 min, te avisa a unos 48.
 */
export const ALERT_MARGIN = 3 * MIN;

export function delayText(delaySec: number | null, hasLive: boolean): string {
  if (delaySec === null) return hasLive ? "Retraso desconocido" : "Sin datos en vivo (horario oficial)";
  const m = Math.round(delaySec / 60);
  if (m === 0) return "Va en hora";
  if (m > 0) return `Retraso: +${m} min`;
  return `Adelanto: ${-m} min`;
}

const minutesUntil = (t: number, now: number) => Math.max(0, Math.round((t - now) / 60));

export function evaluate(w: Watch, live: LiveInfo | null, now: number): Evaluation {
  const messages: Message[] = [];
  const update: Partial<Watch> = {};
  if (w.state === "done") return { messages, update };

  const origin = w.stops[w.originIdx];
  const dest = w.stops[w.destIdx];
  const first = w.stops[0];
  const last = w.stops[w.stops.length - 1];
  const label = `${w.product} ${w.trainNum}`.trim();

  // Solo nos fiamos de los datos en vivo dentro de la ventana de este viaje
  // (evita confundirlo con el mismo tren de otro día).
  const inWindow = now > first.dep - 3 * 3600 && now < last.arr + 8 * 3600;
  const l = inWindow ? live : null;

  if (l?.canceled) {
    messages.push(msg(w, "canceled", `❌ ${label} cancelado`, `Renfe indica que el tren está cancelado.`));
    return { messages, update: { state: "done" } };
  }

  const hasLive = !!l?.source;
  let delay = l?.delaySec ?? null;
  if (delay === null && hasLive) delay = w.lastDelaySec; // dato momentáneamente ausente
  if (delay !== null) update.lastDelaySec = delay;
  const d = delay ?? 0;

  const idx = (id: string | null) => (id ? w.stops.findIndex((s) => s.id === id) : -1);
  const lastIdx = idx(l?.lastStopId ?? null);
  const nextIdx = idx(l?.nextStopId ?? null);
  const hasPosition = lastIdx >= 0 || nextIdx >= 0;
  const fromFleet = l?.source?.includes("flota") ?? false;

  const estArr = (i: number) => (nextIdx === i && l?.nextEta ? l.nextEta : w.stops[i].arr + d);
  const estDep = (i: number) => Math.max(w.stops[i].dep, w.stops[i].dep + d);

  /** ¿Ha salido ya el tren de la parada i? */
  const departed = (i: number): boolean => {
    if (nextIdx >= 0 && nextIdx > i) return true;
    if (lastIdx > i) return true;
    if (lastIdx === i) return fromFleet || now >= estDep(i);
    if (hasPosition) return false; // sabemos dónde está y aún no ha llegado
    return now > estDep(i) + 2 * MIN; // sin posición: nos guiamos por el reloj
  };

  // Momento de cada aviso que has pedido (con el margen extra).
  const originAlertAt = () => estArr(w.originIdx) - w.leadOrigin * MIN - ALERT_MARGIN;
  const destAlertAt = () => estArr(w.destIdx) - w.leadDest * MIN - ALERT_MARGIN;

  const destText = () => `Llegada estimada a ${dest.name}: ${hhmm(estArr(w.destIdx))}`;
  const nextStopName = () => {
    const i = nextIdx >= 0 ? nextIdx : lastIdx >= 0 ? lastIdx + 1 : -1;
    return i >= 0 && i < w.destIdx ? w.stops[i].name : null;
  };

  let state: WatchState = w.state;
  let sentOrigin = w.sentOrigin;
  let sentDest = w.sentDest;
  let lastProgressAt = w.lastProgressAt;

  // --- Fase 1: esperando al tren en la estación de salida ---------------------
  if (state === "waiting") {
    if (departed(w.originIdx)) {
      state = "enroute";
      lastProgressAt = now;
      messages.push(msg(w, "departed",
        `🚄 ${label} ha salido de ${origin.name}`,
        `${delayText(delay, hasLive)}. ${destText()}.`));
    } else if (!sentOrigin && now >= originAlertAt()) {
      sentOrigin = true;
      const t = estArr(w.originIdx);
      messages.push(msg(w, "origin",
        `🚆 ${label} · ${origin.name}`,
        `Llega en ${minutesUntil(t, now)} min (${hhmm(t)}). ${delayText(delay, hasLive)}.`));
    }
  }

  // --- Fase 2: en camino hacia la estación de llegada -------------------------
  if (state === "enroute") {
    const eta = estArr(w.destIdx);
    const arrived = lastIdx >= w.destIdx || (nextIdx > w.destIdx) ||
      (!hasPosition && now > eta + 20 * MIN) || now > eta + 90 * MIN;

    if (arrived) {
      state = "done";
    } else if (!sentDest && now >= destAlertAt()) {
      sentDest = true;
      messages.push(msg(w, "dest",
        `📍 ${dest.name} en ${minutesUntil(eta, now)} min`,
        `Llegada estimada ${hhmm(eta)}. ${delayText(delay, hasLive)}.`));
    } else if (
      !sentDest && lastProgressAt !== null && now - lastProgressAt >= PROGRESS_EVERY - 30 &&
      destAlertAt() - now > 5 * MIN // si el aviso de llegada es inminente, sobra el parte
    ) {
      lastProgressAt = now;
      const next = nextStopName();
      messages.push(msg(w, "progress",
        `🕒 ${label} → ${dest.name}`,
        `${delayText(delay, hasLive)}. ${destText()}.${next ? ` Próxima parada: ${next}.` : ""}`));
    }
  }

  // --- ¿Cuándo volver a mirar? -------------------------------------------------
  // "alerts": momentos en que puede tocar un aviso → cerca de ellos, cada minuto.
  // "progressDue": el siguiente parte de cada 15 min → despertamos justo entonces.
  const alerts: number[] = [];
  let progressDue = Infinity;
  if (state === "waiting") {
    if (!sentOrigin) alerts.push(originAlertAt());
    alerts.push(estDep(w.originIdx));
  } else if (state === "enroute" && !sentDest) {
    alerts.push(destAlertAt());
    if (lastProgressAt !== null) progressDue = lastProgressAt + PROGRESS_EVERY;
  }

  let nextCheckAt = now + NORMAL_POLL;
  if (alerts.length) {
    const soonest = Math.min(...alerts);
    if (soonest - now > WAKE_BEFORE + 10 * MIN) nextCheckAt = soonest - WAKE_BEFORE;
    else if (alerts.some((t) => Math.abs(t - now) <= FAST_WINDOW)) nextCheckAt = now + FAST_POLL;
  }
  nextCheckAt = Math.max(now + FAST_POLL, Math.min(nextCheckAt, progressDue));

  Object.assign(update, { state, sentOrigin, sentDest, lastProgressAt, nextCheckAt });
  return { messages, update };
}

/** Foto del momento para enseñar en la app (no manda avisos ni cambia nada). */
export interface Snapshot {
  hasLive: boolean;
  notStarted: boolean;
  canceled: boolean;
  delaySec: number | null;
  lastStop: string | null;
  nextStop: string | null;
  /** Horas estimadas (segundos UTC) en tu salida y tu destino. */
  estOrigin: number;
  estDest: number;
  originPassed: boolean;
  at: number;
}

export function snapshot(w: Watch, live: LiveInfo | null, now: number): Snapshot {
  const first = w.stops[0];
  const last = w.stops[w.stops.length - 1];
  const inWindow = now > first.dep - 3 * 3600 && now < last.arr + 8 * 3600;
  const l = inWindow ? live : null;
  const hasLive = !!l?.source;
  const delay = l?.delaySec ?? (hasLive ? w.lastDelaySec : null);
  const d = delay ?? 0;
  const idx = (id: string | null) => (id ? w.stops.findIndex((s) => s.id === id) : -1);
  const lastIdx = idx(l?.lastStopId ?? null);
  const nextIdx = idx(l?.nextStopId ?? null);
  const estArr = (i: number) => (nextIdx === i && l?.nextEta ? l.nextEta : w.stops[i].arr + d);
  return {
    hasLive,
    notStarted: !hasLive && now < first.dep,
    canceled: !!l?.canceled,
    delaySec: delay,
    lastStop: lastIdx >= 0 ? w.stops[lastIdx].name : null,
    nextStop: nextIdx >= 0 ? w.stops[nextIdx].name : null,
    estOrigin: estArr(w.originIdx),
    estDest: estArr(w.destIdx),
    originPassed: w.state !== "waiting" || lastIdx > w.originIdx || nextIdx > w.originIdx,
    at: now,
  };
}

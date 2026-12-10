import { describe, expect, it } from "vitest";
import { evaluate, snapshot, type Watch } from "../src/monitor";
import type { LiveInfo } from "../src/renfe";
import { hhmm, madridToEpoch } from "../src/time";

const D = "20261210";
const t = (s: string) => madridToEpoch(D, s);

// Paradas reales del Intercity 04140 (horario oficial del 10-dic-2026), recortadas.
const stops = [
  ["15100", "Palencia", "17:07", "17:09"],
  ["14100", "Venta de Baños", "17:55", "17:57"],
  ["10600", "Valladolid-Campo Grande", "18:21", "18:23"],
  ["17000", "Madrid-Chamartín-Clara Campoamor", "19:24", "20:00"],
  ["03208", "Albacete", "21:10", "21:12"],
].map(([id, name, a, d]) => ({ id, name, arr: t(a), dep: t(d) }));

function makeWatch(over: Partial<Watch> = {}): Watch {
  return {
    id: "w1", deviceId: "d1", trainNum: "04140", product: "Intercity", date: D, stops,
    originIdx: 2, destIdx: 3, leadOrigin: 10, leadDest: 15,
    state: "waiting", sentOrigin: false, sentDest: false, lastProgressAt: null, lastDelaySec: null,
    nextCheckAt: t("12:00"), ...over,
  };
}

/** Un tren de mentira que va con "delayMin" minutos de retraso. */
function fakeLive(delayMin: number) {
  return (now: number): LiveInfo | null => {
    const d = delayMin * 60;
    if (now < stops[0].dep - 600) return null; // aún no ha empezado
    let last = -1;
    stops.forEach((s, i) => { if (now >= s.dep + d) last = i; });
    const next = last + 1 < stops.length ? last + 1 : null;
    return {
      delaySec: d, lastStopId: last >= 0 ? stops[last].id : null,
      nextStopId: next !== null ? stops[next].id : null,
      nextEta: next !== null ? stops[next].arr + d : null,
      canceled: false, lat: null, lon: null, source: "flota+gtfsrt",
    };
  };
}

/** Simula el cron: cada minuto, pero solo evalúa cuando toca. */
function simulate(w: Watch, live: (now: number) => LiveInfo | null, from: string, to: string) {
  const log: { at: string; title: string; body: string }[] = [];
  let checks = 0;
  for (let now = t(from); now <= t(to); now += 60) {
    if (w.state === "done" || now < w.nextCheckAt) continue;
    checks++;
    const ev = evaluate(w, live(now), now);
    Object.assign(w, ev.update);
    for (const m of ev.messages) log.push({ at: hhmm(now), title: m.title, body: m.body });
  }
  return { log, checks };
}

describe("vigilante", () => {
  it("viaje completo con 8 min de retraso", () => {
    const w = makeWatch();
    const { log, checks } = simulate(w, fakeLive(8), "12:00", "23:00");
    console.table(log);

    // 1) Aviso en la estación de salida: 10 min antes de 18:29 (18:21 + 8).
    expect(log[0]).toMatchObject({ at: "18:19", title: "🚆 Intercity 04140 · Valladolid-Campo Grande" });
    expect(log[0].body).toBe("Llega en 10 min (18:29). Retraso: +8 min.");
    // 2) Sale de Valladolid (18:23 + 8 = 18:31).
    expect(log[1]).toMatchObject({ at: "18:31", title: "🚄 Intercity 04140 ha salido de Valladolid-Campo Grande" });
    expect(log[1].body).toContain("Llegada estimada a Madrid-Chamartín-Clara Campoamor: 19:32");
    // 3) Partes cada 15 min.
    expect(log[2]).toMatchObject({ at: "18:46", title: "🕒 Intercity 04140 → Madrid-Chamartín-Clara Campoamor" });
    expect(log[3].at).toBe("19:01");
    // 4) Aviso de llegada 15 min antes de 19:32.
    expect(log[4]).toMatchObject({ at: "19:17", title: "📍 Madrid-Chamartín-Clara Campoamor en 15 min" });
    expect(log).toHaveLength(5);
    expect(w.state).toBe("done");
    // Dormido hasta 1 h antes: pocas consultas a Renfe en todo el día.
    expect(checks).toBeLessThan(60);
  });

  it("si el retraso crece de golpe, el aviso se retrasa con él", () => {
    const w = makeWatch();
    const live = (now: number) => fakeLive(now < t("17:30") ? 0 : 25)(now);
    const { log } = simulate(w, live, "12:00", "23:00");
    expect(log[0]).toMatchObject({ at: "18:36" }); // 18:21 + 25 − 10
    expect(log[0].body).toContain("Retraso: +25 min");
  });

  it("sin datos en vivo usa el horario oficial", () => {
    const w = makeWatch();
    const { log } = simulate(w, () => null, "12:00", "23:00");
    expect(log[0]).toMatchObject({ at: "18:11" });
    expect(log[0].body).toContain("Sin datos en vivo");
    expect(log[1].at).toBe("18:26"); // 2 min de margen tras la salida programada
  });

  it("tren cancelado: avisa y deja de vigilar", () => {
    const w = makeWatch();
    const live: LiveInfo = { delaySec: null, lastStopId: null, nextStopId: null, nextEta: null, canceled: true, lat: null, lon: null, source: "gtfsrt" };
    const ev = evaluate(w, live, t("17:00"));
    expect(ev.messages[0].title).toContain("cancelado");
    expect(ev.update.state).toBe("done");
  });

  it("frecuencia: cada 5 min normalmente, cada minuto cerca del aviso", () => {
    const w = makeWatch();
    const live = fakeLive(0);
    let ev = evaluate(w, live(t("12:00")), t("12:00"));
    expect(hhmm(ev.update.nextCheckAt!)).toBe("17:11"); // aviso a las 18:11 → despierta 1 h antes
    ev = evaluate(w, live(t("17:30")), t("17:30"));
    expect(ev.update.nextCheckAt! - t("17:30")).toBe(300);
    ev = evaluate(w, live(t("18:05")), t("18:05"));
    expect(ev.update.nextCheckAt! - t("18:05")).toBe(60);
  });

  it("foto en vivo para la app: retraso, próxima parada y horas estimadas", () => {
    const w = makeWatch();
    const now = t("18:10"); // ya pasó Venta de Baños (17:57 + 8)
    const snap = snapshot(w, fakeLive(8)(now), now);
    expect(snap.hasLive).toBe(true);
    expect(snap.delaySec).toBe(480);
    expect(snap.nextStop).toBe("Valladolid-Campo Grande");
    expect(hhmm(snap.estOrigin)).toBe("18:29");
    expect(hhmm(snap.estDest)).toBe("19:32");
    expect(snapshot(w, null, t("12:00")).notStarted).toBe(true);
  });
});

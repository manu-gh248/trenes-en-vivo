// Servidor (Cloudflare Worker).
//  - Sirve la app web (carpeta public/) y una pequeña API en /api/...
//  - Cada minuto (cron) revisa los seguimientos que toca y manda los avisos.

import { evaluate, snapshot, type Message, type MessageKind, type Watch } from "./monitor";
import { sendPush, type PushSubscriptionJSON, type VapidKeys } from "./push";
import { fetchFeeds, liveFor, pad5, type Feeds } from "./renfe";
import { planTrip, type Meta, type TrainFile } from "./schedule";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  VAPID_SUBJECT: string;
}

interface HistoryItem { at: number; title: string; body: string; kind?: MessageKind }
type StoredWatch = Watch & { createdAt: number; history: HistoryItem[] };

const MAX_ACTIVE_WATCHES = 10;
const nowSec = () => Math.floor(Date.now() / 1000);

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
const fail = (message: string, status = 400) => json({ error: message }, status);

const validId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9-]{16,64}$/.test(s);
const validDate = (s: unknown): s is string => typeof s === "string" && /^\d{8}$/.test(s);
const validStation = (s: unknown): s is string => typeof s === "string" && /^\d{4,5}$/.test(s);

function vapid(env: Env): VapidKeys {
  return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT };
}

async function asset<T>(env: Env, path: string): Promise<T | null> {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  return res.ok ? ((await res.json()) as T) : null;
}

async function getSubscription(env: Env, deviceId: string): Promise<PushSubscriptionJSON | null> {
  const row = await env.DB.prepare("SELECT subscription FROM devices WHERE id = ?").bind(deviceId).first<{ subscription: string }>();
  return row ? (JSON.parse(row.subscription) as PushSubscriptionJSON) : null;
}

async function forgetDevice(env: Env, deviceId: string) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(deviceId),
    env.DB.prepare("DELETE FROM watches WHERE device_id = ?").bind(deviceId),
  ]);
}

/**
 * "Topic" de Web Push: si el iPhone está sin cobertura, Apple guarda solo el
 * último mensaje de cada topic. Uno distinto por seguimiento y tipo de aviso,
 * para que un parte nunca sustituya al aviso de llegada. Máximo 32 caracteres.
 */
export const pushTopic = (watchId: string, kind: MessageKind) =>
  `${kind.slice(0, 4)}-${watchId.replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}`;

/** Manda un aviso. Devuelve false si el dispositivo ya no existe. */
async function notify(env: Env, deviceId: string, watchId: string, sub: PushSubscriptionJSON, msg: Message): Promise<boolean> {
  try {
    const r = await sendPush(sub, msg, vapid(env), { topic: pushTopic(watchId, msg.kind), ttl: 1800 });
    if (r.gone) {
      await forgetDevice(env, deviceId);
      return false;
    }
    if (!r.ok) console.warn(`Push ${r.status} para ${deviceId}`);
  } catch (e) {
    console.warn("Error enviando push", e);
  }
  return true;
}

async function saveWatch(env: Env, w: StoredWatch) {
  await env.DB.prepare("UPDATE watches SET state = ?, next_check_at = ?, data = ? WHERE id = ?")
    .bind(w.state, w.nextCheckAt, JSON.stringify(w), w.id)
    .run();
}

// --- API ----------------------------------------------------------------------

async function handleApi(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;

  if (path === "/api/config" && req.method === "GET") {
    return json({ vapidPublicKey: env.VAPID_PUBLIC_KEY });
  }

  if (path === "/api/devices" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { deviceId?: unknown; subscription?: PushSubscriptionJSON } | null;
    const sub = body?.subscription;
    if (!validId(body?.deviceId)) return fail("Identificador de dispositivo no válido");
    if (!sub?.endpoint?.startsWith("https://") || !sub.keys?.p256dh || !sub.keys?.auth) return fail("Suscripción no válida");
    const clean: PushSubscriptionJSON = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
    const now = nowSec();
    await env.DB.prepare(
      `INSERT INTO devices (id, subscription, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET subscription = excluded.subscription, updated_at = excluded.updated_at`,
    ).bind(body!.deviceId, JSON.stringify(clean), now, now).run();
    return json({ ok: true });
  }

  if (path === "/api/devices/test" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { deviceId?: unknown } | null;
    if (!validId(body?.deviceId)) return fail("Identificador de dispositivo no válido");
    const sub = await getSubscription(env, body!.deviceId as string);
    if (!sub) return fail("Este dispositivo no tiene los avisos activados", 404);
    const r = await sendPush(sub, { title: "✅ Avisos funcionando", body: "Así te llegarán los avisos de tu tren.", tag: `test-${Date.now()}`, important: true }, vapid(env));
    if (r.gone) await forgetDevice(env, body!.deviceId as string);
    return json({ ok: r.ok, status: r.status });
  }

  if (path === "/api/watches" && req.method === "GET") {
    const deviceId = url.searchParams.get("deviceId");
    if (!validId(deviceId)) return fail("Identificador de dispositivo no válido");
    const { results } = await env.DB.prepare("SELECT data FROM watches WHERE device_id = ? ORDER BY created_at DESC LIMIT 30")
      .bind(deviceId).all<{ data: string }>();
    const watches = results.map((r) => JSON.parse(r.data) as StoredWatch);
    // Datos frescos de Renfe en el momento de abrir la app.
    const now = nowSec();
    const feeds = watches.some((w) => w.state !== "done") ? await fetchFeeds(now) : null;
    return json(watches.map((w) => ({
      ...w,
      live: feeds?.ok && w.state !== "done" ? snapshot(w, liveFor(feeds, w.trainNum), now) : null,
    })));
  }

  if (path === "/api/watches" && req.method === "POST") {
    const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!b || !validId(b.deviceId)) return fail("Identificador de dispositivo no válido");
    if (typeof b.trainNum !== "string" || !/^\d{1,5}$/.test(b.trainNum)) return fail("Número de tren no válido");
    if (!validDate(b.date)) return fail("Fecha no válida");
    if (!validStation(b.originId) || !validStation(b.destId)) return fail("Estación no válida");
    const leadOrigin = Math.round(Number(b.leadOrigin));
    const leadDest = Math.round(Number(b.leadDest));
    if (!(leadOrigin >= 0 && leadOrigin <= 180 && leadDest >= 0 && leadDest <= 180)) {
      return fail("Los minutos de antelación deben estar entre 0 y 180");
    }

    const deviceId = b.deviceId as string;
    if (!(await getSubscription(env, deviceId))) return fail("Activa primero los avisos en este iPhone", 409);
    const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM watches WHERE device_id = ? AND state != 'done'")
      .bind(deviceId).first<{ n: number }>();
    if ((active?.n ?? 0) >= MAX_ACTIVE_WATCHES) return fail(`Máximo ${MAX_ACTIVE_WATCHES} seguimientos activos`);

    const num = pad5(b.trainNum);
    // ¿Ya vigilas este mismo tren, día y trayecto? Así no te llegan avisos repetidos.
    const { results: mine } = await env.DB.prepare("SELECT data FROM watches WHERE device_id = ? AND state != 'done'")
      .bind(deviceId).all<{ data: string }>();
    const dup = mine.map((r) => JSON.parse(r.data) as StoredWatch).find((x) =>
      x.trainNum === num && x.date === b.date &&
      x.stops[x.originIdx]?.id === b.originId && x.stops[x.destIdx]?.id === b.destId);
    if (dup) {
      return fail("Ya estás vigilando este tren en este trayecto. Si quieres cambiar los minutos, deja de vigilarlo y créalo otra vez.", 409);
    }
    const [train, meta, stations] = await Promise.all([
      asset<TrainFile>(env, `/data/trains/${num}.json`),
      asset<Meta>(env, "/data/meta.json"),
      asset<[string, string][]>(env, "/data/stations.json"),
    ]);
    if (!train || !meta || !stations) return fail("No encuentro ese tren en el horario de Renfe", 404);
    const names = new Map(stations.map(([id, name]) => [id, name] as [string, string]));
    const plan = planTrip(train, meta, b.date as string, b.originId as string, b.destId as string, names);
    if (typeof plan === "string") return fail(plan, 404);

    const now = nowSec();
    if (now > plan.stops[plan.destIdx].arr + 3 * 3600) return fail("Ese viaje ya ha terminado");

    const w: StoredWatch = {
      id: crypto.randomUUID(),
      deviceId,
      trainNum: num,
      product: plan.product,
      date: b.date as string,
      stops: plan.stops,
      originIdx: plan.originIdx,
      destIdx: plan.destIdx,
      leadOrigin,
      leadDest,
      state: "waiting",
      sentOrigin: false,
      sentDest: false,
      lastProgressAt: null,
      lastDelaySec: null,
      nextCheckAt: now, // el vigilante lo revisa en el próximo minuto
      createdAt: now,
      history: [],
    };
    await env.DB.prepare("INSERT INTO watches (id, device_id, state, next_check_at, created_at, data) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(w.id, deviceId, w.state, w.nextCheckAt, now, JSON.stringify(w)).run();
    // Primera revisión al instante, con datos frescos de Renfe.
    const feeds = await fetchFeeds(now);
    if (feeds.ok) await processWatch(env, w, feeds, now, new Map());
    return json({ ...w, live: feeds.ok ? snapshot(w, liveFor(feeds, w.trainNum), now) : null }, 201);
  }

  const del = /^\/api\/watches\/([A-Za-z0-9-]{16,64})$/.exec(path);
  if (del && req.method === "DELETE") {
    const deviceId = url.searchParams.get("deviceId");
    if (!validId(deviceId)) return fail("Identificador de dispositivo no válido");
    await env.DB.prepare("DELETE FROM watches WHERE id = ? AND device_id = ?").bind(del[1], deviceId).run();
    return json({ ok: true });
  }

  const live = /^\/api\/live\/(\d{1,5})$/.exec(path);
  if (live && req.method === "GET") {
    const feeds = await fetchFeeds(nowSec());
    if (!feeds.ok) return fail("Renfe no responde ahora mismo", 502);
    return json(liveFor(feeds, live[1]));
  }

  return fail("No encontrado", 404);
}

/** Revisa un seguimiento: decide, manda los avisos que toquen y lo guarda. */
async function processWatch(
  env: Env, w: StoredWatch, feeds: Feeds, now: number, subs: Map<string, PushSubscriptionJSON | null>,
): Promise<void> {
  const { messages, update } = evaluate(w, liveFor(feeds, w.trainNum), now);
  Object.assign(w, update);
  if (messages.length) {
    if (!subs.has(w.deviceId)) subs.set(w.deviceId, await getSubscription(env, w.deviceId));
    const sub = subs.get(w.deviceId);
    if (!sub) {
      w.state = "done";
    } else {
      let alive = true;
      for (const m of messages) {
        w.history = [...w.history, { at: now, title: m.title, body: m.body, kind: m.kind }].slice(-20);
        if (alive) alive = await notify(env, w.deviceId, w.id, sub, m);
      }
      if (!alive) return; // dispositivo y seguimientos ya borrados
    }
  }
  if (w.state === "done") w.nextCheckAt = now;
  await saveWatch(env, w);
}

// --- Vigilante (cada minuto) -----------------------------------------------------

export async function runMonitor(env: Env, now = nowSec()): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT data FROM watches WHERE state != 'done' AND next_check_at <= ? ORDER BY next_check_at LIMIT 100",
  ).bind(now).all<{ data: string }>();

  if (now % 3600 < 60) {
    // Limpieza una vez por hora: seguimientos terminados hace más de 3 días.
    await env.DB.prepare("DELETE FROM watches WHERE state = 'done' AND next_check_at < ?").bind(now - 3 * 86400).run();
  }
  if (!results.length) return 0;

  const feeds = await fetchFeeds(now);
  const subs = new Map<string, PushSubscriptionJSON | null>();

  for (const row of results) {
    const w = JSON.parse(row.data) as StoredWatch;
    if (!feeds.ok) {
      // Renfe no responde: lo intentamos de nuevo dentro de un minuto.
      w.nextCheckAt = now + 60;
      await saveWatch(env, w);
      continue;
    }
    await processWatch(env, w, feeds, now, subs);
  }
  return results.length;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(req, env, url);
      } catch (e) {
        console.error(e);
        return fail("Error interno", 500);
      }
    }
    return env.ASSETS.fetch(req);
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runMonitor(env));
  },
} satisfies ExportedHandler<Env>;

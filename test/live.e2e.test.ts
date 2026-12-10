// Prueba de extremo a extremo con DATOS REALES de Renfe.
// Solo se ejecuta si se pide expresamente (necesita internet):
//   LIVE=1 NODE_USE_ENV_PROXY=1 npx vitest run test/live.e2e.test.ts
//
// Usa el mismo código del servidor, con una base de datos SQLite en memoria
// y un "iPhone falso" (servidor local) que recibe y descifra los avisos.

import { createECDH } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error: http_ece no trae tipos
import ece from "http_ece";
import worker, { runMonitor, type Env } from "../src/index";
import { b64urlEncode } from "../src/push";
import { FLOTA_URL } from "../src/renfe";
import { madridToday } from "../src/time";

/** Adaptador mínimo que imita la base de datos D1 de Cloudflare. */
function fakeD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async () => (db.prepare(sql).get(...(args as never[])) ?? null),
    all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
    run: async () => { db.prepare(sql).run(...(args as never[])); return { success: true }; },
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: { run: () => Promise<unknown> }[]) => Promise.all(list.map((s) => s.run())),
    exec: async (sql: string) => db.exec(sql),
  } as unknown as D1Database;
}

const fakeAssets = {
  fetch: async (req: Request) => {
    const path = new URL(req.url).pathname;
    try {
      return new Response(await readFile(new URL(`../public${path}`, import.meta.url)));
    } catch {
      return new Response("not found", { status: 404 });
    }
  },
} as unknown as Fetcher;

describe.runIf(process.env.LIVE)("con datos reales de Renfe", () => {
  it("vigila un tren que circula ahora y manda el aviso cifrado", async () => {
    // 1) "iPhone falso": recibe el push y lo descifra con su clave privada.
    const phone = createECDH("prime256v1");
    phone.generateKeys();
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const received: { title: string; body: string }[] = [];
    const headersSeen: Record<string, string | string[] | undefined>[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        headersSeen.push(req.headers);
        const plain = ece.decrypt(Buffer.concat(chunks), {
          version: "aes128gcm", privateKey: phone, authSecret: Buffer.from(auth).toString("base64url"),
        });
        received.push(JSON.parse(plain.toString("utf8")));
        res.writeHead(201).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    // 2) Servidor con base de datos vacía.
    const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"])) as CryptoKeyPair;
    const env: Env = {
      DB: fakeD1(),
      ASSETS: fakeAssets,
      VAPID_PUBLIC_KEY: b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))),
      VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey("jwk", kp.privateKey)).d!,
      VAPID_SUBJECT: "https://example.org",
    };
    await (env.DB as unknown as { exec: (s: string) => Promise<void> }).exec(await readFile("schema.sql", "utf8"));
    const deviceId = crypto.randomUUID();
    const sub = { endpoint: `http://127.0.0.1:${port}/push`, keys: { p256dh: b64urlEncode(phone.getPublicKey()), auth: b64urlEncode(auth) } };
    await env.DB.prepare("INSERT INTO devices VALUES (?, ?, 0, 0)").bind(deviceId, JSON.stringify(sub)).run();

    // 3) Elegimos un tren que circula AHORA: salida = su próxima estación.
    const flota = (await (await fetch(FLOTA_URL, { headers: { "User-Agent": "Mozilla/5.0" } })).json()) as {
      trenes: { codComercial: string; codEstSig: string; ultRetraso: string }[];
    };
    const today = madridToday(Math.floor(Date.now() / 1000));
    let created: { id: string; trainNum: string; stops: { name: string }[]; originIdx: number; destIdx: number; live: { hasLive: boolean; delaySec: number | null; estOrigin: number } | null } | null = null;
    for (const t of flota.trenes) {
      const file = await fakeAssets.fetch(new Request(`https://x/data/trains/${t.codComercial}.json`));
      if (!file.ok) continue;
      const train = (await file.json()) as { variants: { stops: [string][] }[] };
      const stops = train.variants[0].stops.map((s) => s[0]);
      const i = stops.indexOf(t.codEstSig);
      if (i < 0 || i >= stops.length - 1) continue;
      const res = await worker.fetch(new Request("https://app/api/watches", {
        method: "POST",
        body: JSON.stringify({
          deviceId, trainNum: t.codComercial, date: today, originId: stops[i], destId: stops[stops.length - 1],
          leadOrigin: 180, leadDest: 10,
        }),
      }), env);
      if (res.status === 201) { created = await res.json(); break; }
    }
    expect(created, "ningún tren en circulación encaja con el horario de hoy").toBeTruthy();
    console.log(`Tren elegido: ${created!.trainNum}, de ${created!.stops[created!.originIdx].name} a ${created!.stops[created!.destIdx].name}`);

    // 4) Al crear el seguimiento ya hay datos en vivo y el primer aviso sale al instante.
    console.log("Estado en vivo al crearlo:", created!.live);
    expect(created!.live?.hasLive).toBe(true);
    const n = await runMonitor(env); // el vigilante no tiene nada pendiente justo ahora
    server.close();
    expect(n).toBe(0);
    console.log("Avisos recibidos y descifrados por el iPhone falso:", received);
    expect(received.length).toBeGreaterThanOrEqual(1);
    expect(received[0].title).toMatch(/🚆|🚄/);
    expect(String(headersSeen[0].authorization)).toMatch(/^vapid t=.+, k=/);
    expect(headersSeen[0]["content-encoding"]).toBe("aes128gcm");

    const list = (await (await worker.fetch(new Request(`https://app/api/watches?deviceId=${deviceId}`), env)).json()) as {
      history: unknown[]; nextCheckAt: number; lastDelaySec: number | null; live: { hasLive: boolean } | null;
    }[];
    expect(list[0].live?.hasLive).toBe(true);
    expect(list[0].history.length).toBe(received.length);
    expect(list[0].nextCheckAt).toBeGreaterThan(Date.now() / 1000);
    console.log("Retraso guardado (s):", list[0].lastDelaySec, "· próxima revisión en", Math.round(list[0].nextCheckAt - Date.now() / 1000), "s");
  }, 60_000);
});

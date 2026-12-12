import { createECDH, createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
// @ts-expect-error: http_ece no trae tipos
import ece from "http_ece";
import { pushTopic } from "../src/index";
import { b64urlDecode, b64urlEncode, encryptPayload, vapidAuthorization } from "../src/push";

describe("Web Push", () => {
  it("cifra el mensaje de forma que el navegador pueda descifrarlo (RFC 8291)", async () => {
    // Simulamos el iPhone: sus claves de suscripción.
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const sub = {
      endpoint: "https://web.push.apple.com/abc",
      keys: { p256dh: b64urlEncode(ua.getPublicKey()), auth: b64urlEncode(auth) },
    };
    const msg = JSON.stringify({ title: "🚆 Intercity 04140", body: "Llega en 10 min (18:31). Retraso: +8 min." });
    const body = await encryptPayload(sub, new TextEncoder().encode(msg));

    // Descifra una librería independiente (la que usa el paquete web-push de Node).
    const plain = ece.decrypt(Buffer.from(body), {
      version: "aes128gcm",
      privateKey: ua,
      authSecret: Buffer.from(auth).toString("base64url"),
    });
    expect(plain.toString("utf8")).toBe(msg);
  });

  it("firma VAPID válida (ES256) con la audiencia del servicio de push", async () => {
    const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"])) as CryptoKeyPair;
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    const keys = { publicKey: b64urlEncode(pub), privateKey: jwk.d!, subject: "https://example.org" };

    const header = await vapidAuthorization("https://web.push.apple.com/QAbc123", keys, 1_800_000_000);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
    expect(m).toBeTruthy();
    expect(m[4]).toBe(keys.publicKey);
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(m[2])));
    expect(claims).toEqual({ aud: "https://web.push.apple.com", exp: 1_800_000_000 + 12 * 3600, sub: "https://example.org" });

    const nodeKey = createPublicKey({ key: { ...jwk, d: undefined, key_ops: undefined } as JsonWebKey, format: "jwk" });
    const ok = verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: nodeKey, dsaEncoding: "ieee-p1363" }, b64urlDecode(m[3]));
    expect(ok).toBe(true);
  });

  it("cada tipo de aviso tiene su propio Topic (máx. 32 caracteres válidos)", () => {
    const id = "4f1c2a9e-7b3d-4e8a-9c21-0d5e6f7a8b9c";
    const kinds = ["origin", "departed", "progress", "dest", "canceled"] as const;
    const topics = kinds.map((k) => pushTopic(id, k));
    expect(new Set(topics).size).toBe(kinds.length);
    for (const tp of topics) expect(tp).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
  });
});

// Genera el par de claves VAPID (identifican a tu servidor ante Apple).
// Uso: node scripts/gen-vapid.mjs
const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
const b64url = (b) => Buffer.from(b).toString("base64url");
console.log("VAPID_PUBLIC_KEY  =", b64url(pub));
console.log("VAPID_PRIVATE_KEY =", jwk.d);
console.log("\nLa pública va en wrangler.toml. La privada, como secreto:");
console.log("  npx wrangler secret put VAPID_PRIVATE_KEY");

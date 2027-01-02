/** Clave pública VAPID: limpieza, formato y punto de la curva. */

import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { test } from "node:test";
import { decodificarClaveVapid, exigirPuntoP256 } from "../app/lib/notifications/clave-vapid";

const ecdh = createECDH("prime256v1");
ecdh.generateKeys();
const bytes = ecdh.getPublicKey();
const clave = bytes.toString("base64url");

test("acepta la clave válida, también con comillas, saltos, relleno o Base64 estándar", async () => {
  for (const v of [clave, `"${clave}"`, `'${clave}'`, ` ${clave}\n`, `"${clave}\\n"`, `${clave}=`, bytes.toString("base64")]) {
    const r = decodificarClaveVapid(v);
    assert.deepEqual([...r], [...bytes], v);
    await exigirPuntoP256(r);
  }
});

test("rechaza clave ausente, privada, truncada o sin 0x04", () => {
  assert.throws(() => decodificarClaveVapid(undefined), /configuradas/);
  assert.throws(() => decodificarClaveVapid('""'), /configuradas/);
  const comprimida = Buffer.from(bytes);
  comprimida[0] = 0x02;
  for (const v of [ecdh.getPrivateKey("base64url"), clave.slice(1), `${clave}A`, comprimida.toString("base64url")]) {
    assert.throws(() => decodificarClaveVapid(v), /no es válida/, v);
  }
});

test("rechaza 65 bytes con 0x04 que no están en la curva", async () => {
  const mala = Buffer.from(bytes);
  mala[64] ^= 1;
  await assert.rejects(exigirPuntoP256(decodificarClaveVapid(mala.toString("base64url"))), /no es válida/);
});

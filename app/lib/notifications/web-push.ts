/**
 * Canal Web Push — SOLO servidor (usa la clave VAPID privada).
 */

import { createECDH } from "node:crypto";
import { WebPushError, sendNotification } from "web-push";
import { normalizarClaveVapid } from "./clave-vapid";
import type { Enviar, Franja } from "./server";

/**
 * Servicios de push de los navegadores. El endpoint lo envía el cliente y el
 * servidor le hace un POST: sin esta lista, alguien podría registrar una URL
 * interna o ajena y usar Aether para atacarla (SSRF).
 */
const SERVICIOS = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge en Android, Samsung Internet
  /^jmt17\.google\.com$/, // Chrome (servicio alterno)
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, // Firefox
  /^([a-z0-9-]+\.)*push\.apple\.com$/, // Safari y iPhone
  /^([a-z0-9-]+\.)*notify\.windows\.com$/, // Edge en Windows
];

export function esEndpointValido(endpoint: string): boolean {
  if (endpoint.length > 2048) return false;
  try {
    const u = new URL(endpoint);
    return (
      u.protocol === "https:" &&
      u.port === "" &&
      u.username === "" &&
      u.password === "" &&
      SERVICIOS.some((s) => s.test(u.hostname))
    );
  } catch {
    return false;
  }
}

/** Si el celular está apagado más tiempo, el aviso ya no sirve y se descarta. */
const VIGENCIA_S: Record<Franja, number> = { morning: 4 * 3600, critical: 6 * 3600, closing: 3 * 3600 };

/** ¿La clave pública sale de esa privada? Si no, todos los envíos rebotarían. */
function esParVapid(publicKey: string, privateKey: string): boolean {
  try {
    const par = createECDH("prime256v1");
    par.setPrivateKey(Buffer.from(privateKey, "base64url"));
    return par.getPublicKey().equals(Buffer.from(publicKey, "base64url"));
  } catch {
    return false;
  }
}

export function crearEnviador(): Enviar {
  const publicKey = normalizarClaveVapid(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY);
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT;
  if (!publicKey || !privateKey || !subject) {
    throw new Error("Faltan NEXT_PUBLIC_VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY o VAPID_SUBJECT.");
  }
  if (!esParVapid(publicKey, privateKey)) {
    throw new Error("NEXT_PUBLIC_VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY no son del mismo par.");
  }

  return async (s, mensaje, franja) => {
    if (!esEndpointValido(s.endpoint)) return "muerta";
    try {
      await sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify(mensaje),
        {
          vapidDetails: { subject, publicKey, privateKey },
          TTL: VIGENCIA_S[franja],
          urgency: franja === "critical" ? "high" : "normal",
          timeout: 10_000,
        },
      );
      return "ok";
    } catch (e) {
      const status = e instanceof WebPushError ? e.statusCode : null;
      if (status === 404 || status === 410) return "muerta";
      console.error("[notificaciones] envío push fallido:", status ?? (e instanceof Error ? e.message : "error"));
      return "error";
    }
  };
}

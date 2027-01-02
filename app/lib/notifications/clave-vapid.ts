/**
 * Clave pública VAPID: limpieza y validación. Sin dependencias: la usan el
 * navegador (al suscribir) y el servidor (al enviar), para que ambos lean lo mismo.
 */

/** Quita lo que suele colarse al pegarla en un panel: espacios, `\n`, comillas y relleno `=`. */
export function normalizarClaveVapid(valor: string | undefined): string {
  return (valor ?? "")
    .replace(/\\[nr]|\s/g, "")
    .replace(/^["']+|["']+$/g, "")
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/** Decodifica la clave y exige el formato P-256 sin comprimir: 65 bytes que empiezan por 0x04. */
export function decodificarClaveVapid(valor: string | undefined): Uint8Array<ArrayBuffer> {
  const clave = normalizarClaveVapid(valor);
  if (!clave) throw new Error("Las alertas aún no están configuradas en el servidor.");
  // 65 bytes son exactamente 87 caracteres Base64URL.
  if (!/^[\w-]{87}$/.test(clave)) throw claveInvalida();
  const bin = atob(clave.replace(/-/g, "+").replace(/_/g, "/") + "=");
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  if (bytes.length !== 65 || bytes[0] !== 0x04) throw claveInvalida();
  return bytes;
}

/**
 * Comprueba que el punto esté en la curva. Una sola letra mal copiada conserva
 * los 65 bytes y el 0x04, pero el navegador la rechaza al suscribir.
 */
export async function exigirPuntoP256(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  try {
    await crypto.subtle.importKey("raw", bytes, { name: "ECDH", namedCurve: "P-256" }, false, []);
  } catch {
    throw claveInvalida();
  }
}

const claveInvalida = () =>
  new Error("La clave de alertas del servidor no es válida. Avisa a soporte de Aether.");

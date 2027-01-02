/**
 * Alertas push en este dispositivo: estado y alta (solo navegador).
 * La baja vive aparte, en `baja-dispositivo.ts`.
 */

import { supabase } from "../auth";

export type EstadoDispositivo =
  | "activo"
  | "inactivo"
  /** iPhone/iPad sin instalar: Apple solo permite push desde la pantalla de inicio. */
  | "ios-sin-instalar"
  /** El usuario negó el permiso; solo se cambia desde los ajustes del navegador. */
  | "bloqueado"
  | "no-soportado";

const ESPERA_SW_MS = 10_000;

function esIosSinInstalar(): boolean {
  const ios =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    // iPadOS se presenta como Mac; la pantalla táctil lo delata.
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const instalada =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios && !instalada;
}

export async function estadoDispositivo(): Promise<EstadoDispositivo> {
  if (esIosSinInstalar()) return "ios-sin-instalar";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return "no-soportado";
  }
  if (Notification.permission === "denied") return "bloqueado";

  const registro = await navigator.serviceWorker.getRegistration();
  const sub = await registro?.pushManager.getSubscription();
  if (!sub) return "inactivo";

  // El navegador puede estar suscrito con OTRA cuenta: RLS solo devuelve la fila
  // si es de quien tiene la sesión. Sin fila activa, para esta persona está apagado.
  const [fila, pref] = await Promise.all([
    supabase.from("push_subscriptions").select("id").eq("endpoint", sub.endpoint).eq("active", true).maybeSingle(),
    supabase.from("notification_preferences").select("push_enabled").maybeSingle(),
  ]);
  if (fila.error || pref.error) throw new Error("No se pudo consultar el estado de las alertas.");
  return fila.data && pref.data?.push_enabled !== false ? "activo" : "inactivo";
}

function claveServidor(): Uint8Array<ArrayBuffer> {
  const clave = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  if (!clave) throw new Error("Las alertas aún no están configuradas en el servidor.");
  const base64 = clave.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(clave.length / 4) * 4, "=");
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

const mismaClave = (a: ArrayBuffer | null, b: Uint8Array): boolean => {
  const x = a ? new Uint8Array(a) : null;
  return x !== null && x.length === b.length && x.every((v, i) => v === b[i]);
};

/** `ready` no se resuelve nunca si no hay Service Worker (p. ej. en desarrollo). */
function registroListo(): Promise<ServiceWorkerRegistration> {
  return new Promise((resolver, rechazar) => {
    const t = setTimeout(
      () => rechazar(new Error("La app todavía se está preparando. Recarga e intenta de nuevo.")),
      ESPERA_SW_MS,
    );
    void navigator.serviceWorker.ready.then((r) => {
      clearTimeout(t);
      resolver(r);
    });
  });
}

/**
 * Pide permiso, suscribe el navegador y lo guarda. Debe llamarse directamente
 * desde un toque: iPhone y Firefox rechazan el permiso si no hay gesto.
 */
export async function activarDispositivo(): Promise<EstadoDispositivo> {
  const clave = claveServidor();
  const permiso = await Notification.requestPermission();
  if (permiso !== "granted") return permiso === "denied" ? "bloqueado" : "inactivo";

  const registro = await registroListo();
  let sub = await registro.pushManager.getSubscription();
  // Si se rotaron las claves VAPID, la suscripción vieja ya no sirve.
  if (sub && !mismaClave(sub.options.applicationServerKey, clave)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await registro.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: clave });

  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Tu sesión expiró. Vuelve a iniciar sesión.");
  const { endpoint, keys } = sub.toJSON();
  const res = await fetch("/api/notificaciones/suscripcion", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ endpoint, keys }),
  });
  if (!res.ok) {
    const cuerpo = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(cuerpo?.error ?? "No se pudieron activar las alertas.");
  }
  return "activo";
}

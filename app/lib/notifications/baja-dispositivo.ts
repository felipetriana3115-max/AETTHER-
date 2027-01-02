/**
 * Baja de las alertas push en ESTE navegador.
 *
 * Módulo sin dependencias: lo importa `lib/auth.ts`, que también carga el proxy.
 *
 * Son dos cortes independientes: avisar al servidor (deja de enviar ya) y anular
 * la suscripción en el navegador. Si el primero falla por falta de red, el segundo
 * hace que el siguiente envío rebote y el servidor la desactive solo.
 */
export async function darDeBajaDispositivo(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const registro = await navigator.serviceWorker.getRegistration();
  const sub = await registro?.pushManager?.getSubscription();
  if (!sub) return;

  const aviso = fetch("/api/notificaciones/suscripcion", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: sub.endpoint }),
    keepalive: true, // termina aunque se cierre la pestaña
  }).then((r) => r.ok);

  const [servidor, navegador] = await Promise.allSettled([aviso, sub.unsubscribe()]);
  const cortado = [servidor, navegador].some((r) => r.status === "fulfilled" && r.value);
  if (!cortado) throw new Error("No se pudieron desactivar las alertas. Intenta de nuevo.");
}

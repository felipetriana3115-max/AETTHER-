/**
 * Tarea programada de notificaciones (Vercel Schedules, ver vercel.json).
 *
 * PRIVADA: el trigger `schedule/v1beta` de vercel.json le quita la URL pública,
 * así que solo la invoca el programador de Vercel. Si algún día se elimina ese
 * trigger, esta ruta quedaría abierta: habría que protegerla con un secreto.
 *
 * Es seguro que se ejecute dos veces: la base deduplica alertas y envíos.
 */
import { handleSchedule } from "@vercel/schedules";
import { getSupabaseAdmin } from "@/app/lib/supabase-admin";
import { ejecutarPasada } from "@/app/lib/notifications/server";
import { crearEnviador } from "@/app/lib/notifications/web-push";

export const maxDuration = 300;

export const POST = handleSchedule(async () => {
  const r = await ejecutarPasada(getSupabaseAdmin(), crearEnviador());
  console.info("[notificaciones] pasada:", JSON.stringify(r));
  // Deja la ejecución en rojo en el historial de Vercel; lo demás ya se procesó.
  if (r.fallidas > 0 || r.pendientes > 0) {
    throw new Error(`Pasada incompleta: ${r.fallidas} fallidas, ${r.pendientes} sin procesar.`);
  }
});

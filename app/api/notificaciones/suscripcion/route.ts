/**
 * Alta y baja de un dispositivo para Web Push.
 *
 *   POST   → guarda la suscripción del navegador. Empresa y usuario salen SIEMPRE
 *            del JWT revalidado, nunca del cuerpo. Solo `empresa_admin`.
 *   DELETE → la desactiva. No exige sesión a propósito: al cerrar sesión el token
 *            se revoca a la vez y la baja podría perderse. Basta conocer el
 *            endpoint, una URL secreta e imposible de adivinar que solo tienen ese
 *            navegador y el servidor, y lo único que permite es dejar de avisar.
 */
import { getSupabaseAdmin } from "@/app/lib/supabase-admin";
import { HttpError, fail, requireUser } from "@/app/lib/authz-server";
import { esEndpointValido } from "@/app/lib/notifications/web-push";

async function leerCuerpo(request: Request): Promise<Record<string, unknown>> {
  const cuerpo: unknown = await request.json().catch(() => null);
  if (typeof cuerpo !== "object" || cuerpo === null) throw new HttpError(400, "Cuerpo inválido.");
  return cuerpo as Record<string, unknown>;
}

function leerEndpoint(v: unknown): string {
  if (typeof v !== "string" || !esEndpointValido(v)) throw new HttpError(400, "Suscripción inválida.");
  return v;
}

/** Clave base64url de un tamaño exacto en bytes (RFC 8291). */
function leerClave(v: unknown, bytes: number): string {
  if (typeof v !== "string" || !/^[\w-]+={0,2}$/.test(v) || Buffer.from(v, "base64url").length !== bytes) {
    throw new HttpError(400, "Suscripción inválida.");
  }
  return v;
}

export async function POST(request: Request) {
  try {
    const caller = await requireUser(request);
    if (caller.rol !== "empresa_admin" || !caller.empresaId) {
      throw new HttpError(403, "Solo el administrador de la empresa puede activar alertas.");
    }
    const cuerpo = await leerCuerpo(request);
    const keys = (cuerpo.keys ?? {}) as Record<string, unknown>;
    const db = getSupabaseAdmin();

    const { error } = await db.from("push_subscriptions").upsert(
      {
        empresa_id: caller.empresaId,
        user_id: caller.id,
        endpoint: leerEndpoint(cuerpo.endpoint),
        p256dh: leerClave(keys.p256dh, 65),
        auth: leerClave(keys.auth, 16),
        user_agent: request.headers.get("user-agent")?.slice(0, 400) ?? null,
        active: true,
      },
      // Un navegador es de una sola cuenta: si lo activa otra, se reasigna.
      { onConflict: "endpoint" },
    );
    if (error) throw new HttpError(500, "No se pudo guardar el dispositivo.");

    // Activar a mano también levanta la pausa general.
    const { error: errPref } = await db
      .from("notification_preferences")
      .upsert(
        { empresa_id: caller.empresaId, user_id: caller.id, push_enabled: true },
        { onConflict: "empresa_id,user_id" },
      );
    if (errPref) throw new HttpError(500, "No se pudieron guardar las preferencias.");

    return Response.json({ ok: true });
  } catch (e) {
    return fail(e);
  }
}

export async function DELETE(request: Request) {
  try {
    const endpoint = leerEndpoint((await leerCuerpo(request)).endpoint);
    const { error } = await getSupabaseAdmin()
      .from("push_subscriptions")
      .update({ active: false })
      .eq("endpoint", endpoint);
    if (error) throw new HttpError(500, "No se pudo desactivar el dispositivo.");
    // Misma respuesta exista o no: no confirma si un endpoint está registrado.
    return Response.json({ ok: true });
  } catch (e) {
    return fail(e);
  }
}

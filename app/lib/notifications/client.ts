/**
 * Notificaciones — lectura y preferencias desde el navegador.
 *
 * Fuente de verdad: `supabase/2027-01-notificaciones.sql`. RLS limita cada fila a
 * su dueño y a `empresa_admin`; el filtro explícito por `empresa_id` es defensa
 * en profundidad, como en el resto de `lib/`. El navegador solo puede marcar
 * leídas y cambiar preferencias: las alertas las escribe el servidor.
 */

import { supabase, getEmpresaIdActivaConReintentos } from "../auth";
import { DIAS_VISIBLES } from "./badge";
import {
  PREFERENCIAS_POR_DEFECTO,
  compararSeveridad,
  type AccionPayload,
  type Categoria,
  type CategoriaSilenciable,
  type Preferencias,
  type ProductoSugerido,
  type Severidad,
  type TipoAccion,
} from "./engine";

export interface Notificacion {
  id: string;
  title: string;
  message: string;
  severity: Severidad;
  category: Categoria;
  actionType: TipoAccion;
  actionPayload: AccionPayload;
  createdAt: string;
  leida: boolean;
}

/** Categorías más la pausa general de push en todos los dispositivos. */
export type PreferenciasUsuario = Preferencias & { push: boolean };

/** Lo que cabe en el panel; las alertas más viejas dejan de ser útiles. */
export const MAX_VISIBLES = 50;

type Fila = {
  id: string;
  title: string;
  message: string;
  severity: Severidad;
  category: Categoria;
  action_type: TipoAccion;
  action_payload: unknown;
  created_at: string;
  read_at: string | null;
};

async function exigirEmpresa(): Promise<string> {
  const empresaId = await getEmpresaIdActivaConReintentos();
  if (!empresaId) throw new Error("No hay una empresa activa en la sesión.");
  return empresaId;
}

function lanzar(error: { code?: string; message: string }, contexto: string): never {
  if (error.code === "42P01" || error.code === "PGRST205") {
    throw new Error("Falta aplicar 2027-01-notificaciones.sql en Supabase.");
  }
  if (!error.code && /fetch|network/i.test(error.message)) {
    throw new Error("Sin conexión. Revisa tu internet e intenta de nuevo.");
  }
  throw new Error(`${contexto}: ${error.message}`);
}

/** jsonb → payload tipado; lo que no tenga la forma esperada se descarta. */
function leerPayload(v: unknown): AccionPayload {
  if (typeof v !== "object" || v === null) return {};
  const { productos, total } = v as { productos?: unknown; total?: unknown };
  return {
    productos: Array.isArray(productos)
      ? productos.filter(
          (p): p is ProductoSugerido =>
            typeof p?.id === "string" && typeof p?.nombre === "string" && typeof p?.detalle === "string",
        )
      : undefined,
    total: typeof total === "number" ? total : undefined,
  };
}

const desdeVisible = () => new Date(Date.now() - DIAS_VISIBLES * 86_400_000).toISOString();

/** Pendientes primero y por gravedad; las leídas al final, por fecha. */
export function ordenarNotificaciones(lista: readonly Notificacion[]): Notificacion[] {
  return [...lista].sort(
    (a, b) =>
      Number(a.leida) - Number(b.leida) ||
      (a.leida ? 0 : compararSeveridad(a.severity, b.severity)) ||
      b.createdAt.localeCompare(a.createdAt),
  );
}

export async function listarNotificaciones(): Promise<Notificacion[]> {
  const empresaId = await exigirEmpresa();
  const { data, error } = await supabase
    .from("notifications")
    .select("id, title, message, severity, category, action_type, action_payload, created_at, read_at")
    .eq("empresa_id", empresaId)
    .gte("created_at", desdeVisible())
    .order("created_at", { ascending: false })
    .limit(MAX_VISIBLES);
  if (error) lanzar(error, "No se pudieron cargar las notificaciones");

  return ordenarNotificaciones(
    ((data ?? []) as Fila[]).map((f) => ({
      id: f.id,
      title: f.title,
      message: f.message,
      severity: f.severity,
      category: f.category,
      actionType: f.action_type,
      actionPayload: leerPayload(f.action_payload),
      createdAt: f.created_at,
      leida: f.read_at !== null,
    })),
  );
}

/**
 * Cantidad sin leer para el badge. Devuelve null si no se pudo consultar (sin
 * red, migración pendiente): la campana conserva lo que mostraba y nunca
 * interrumpe la caja por esto.
 */
export async function contarNoLeidas(): Promise<number | null> {
  try {
    const empresaId = await getEmpresaIdActivaConReintentos();
    if (!empresaId) return null;
    const { count, error } = await supabase
      .from("notifications")
      .select("id", { count: "exact", head: true })
      .eq("empresa_id", empresaId)
      .gte("created_at", desdeVisible())
      .is("read_at", null);
    return error ? null : count ?? 0;
  } catch {
    return null;
  }
}

/** Marca como leídas las indicadas (las ya leídas conservan su fecha). */
export async function marcarLeidas(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const empresaId = await exigirEmpresa();
  const { error } = await supabase
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("empresa_id", empresaId)
    .in("id", [...ids])
    .is("read_at", null);
  if (error) lanzar(error, "No se pudo marcar como leída");
}

export async function leerPreferencias(): Promise<PreferenciasUsuario> {
  const empresaId = await exigirEmpresa();
  const { data, error } = await supabase
    .from("notification_preferences")
    .select("push_enabled, cat_compras, cat_billetera, cat_costos, cat_equilibrio")
    .eq("empresa_id", empresaId)
    .maybeSingle();
  if (error) lanzar(error, "No se pudieron cargar las preferencias");
  if (!data) return { ...PREFERENCIAS_POR_DEFECTO, push: true };
  return {
    push: data.push_enabled,
    compras: data.cat_compras,
    billetera: data.cat_billetera,
    costos: data.cat_costos,
    equilibrio: data.cat_equilibrio,
  };
}

/**
 * Cambia UNA preferencia. El upsert envía solo esa columna: empresa y usuario los
 * pone el servidor por DEFAULT, y las demás preferencias no se pisan.
 */
export async function guardarPreferencia(clave: CategoriaSilenciable | "push", activa: boolean): Promise<void> {
  const { error } = await supabase
    .from("notification_preferences")
    .upsert<Record<string, boolean>>({ [clave === "push" ? "push_enabled" : `cat_${clave}`]: activa }, { onConflict: "empresa_id,user_id" });
  if (error) lanzar(error, "No se pudo guardar la preferencia");
}

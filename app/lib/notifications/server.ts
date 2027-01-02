/**
 * Generación y envío de notificaciones — SOLO servidor (usa service_role).
 *
 * AISLAMIENTO: service_role salta RLS, así que aquí TODA consulta se acota a mano
 * por `empresa_id`, y cada empresa se procesa por separado con sus propios datos.
 * Además, un trigger rechaza en la base cualquier alerta cuyo destinatario no sea
 * administrador de esa empresa.
 *
 * ANTI-SPAM: el servidor propone y `notif_reservar_push` decide (preferencias,
 * tope por franja y cooldown, de forma atómica). Nada se envía sin reserva previa.
 *
 * Ninguna función de aquí registra montos, mensajes ni endpoints en los logs.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { desplazarDia, diaNegocioDeVenta } from "../analitica-ventas";
import type { FinancialReportSummary, ISODate } from "../finanzas";
import { MESES_CONSTRUCCION_RESERVA } from "../simulador";
import { DIAS_VISIBLES } from "./badge";
import {
  ACCIONES,
  PREFERENCIAS_POR_DEFECTO,
  agregarSinExistencias,
  generarInsights,
  generarResumenCierre,
  generarResumenManana,
  type AgentInsight,
  type DatosRotacion,
  type EntradaMotor,
  type Preferencias,
  type Severidad,
  type TipoAccion,
} from "./engine";
import { momentoBogota, seleccionar, type Momento, type Previa } from "./planificador";

export type Suscripcion = { id: string; endpoint: string; p256dh: string; auth: string };
/** `badgeCount`: no leídas del destinatario; se omite si no se pudo contar. */
export type MensajePush = { title: string; body: string; url: string; tag: string; badgeCount?: number };
export type Franja = "morning" | "critical" | "closing";
/** "muerta" = el navegador ya no acepta esa suscripción (404/410). */
export type ResultadoEnvio = "ok" | "muerta" | "error";
export type Enviar = (s: Suscripcion, m: MensajePush, f: Franja) => Promise<ResultadoEnvio>;

export type ResumenPasada = {
  empresas: number;
  alertas: number;
  enviadas: number;
  fallidas: number;
  pendientes: number;
};

const PAGINA = 1000;
const EN_PARALELO = 5;
/** La función muere a los 300 s: se deja margen para terminar lo empezado. */
const PRESUPUESTO_MS = 240_000;

// ── Acceso a datos ───────────────────────────────────────────────────────────

type Respuesta = { data: unknown; error: { message: string } | null };

function exigir<T>({ data, error }: Respuesta, que: string): T {
  if (error) throw new Error(`${que}: ${error.message}`);
  return data as T;
}

/** PostgREST trunca a 1000 filas sin avisar: se pagina siempre. */
async function todas<T>(
  que: string,
  consulta: (desde: number, hasta: number) => PromiseLike<Respuesta>,
): Promise<T[]> {
  const filas: T[] = [];
  for (let desde = 0; ; desde += PAGINA) {
    const pagina = exigir<T[] | null>(await consulta(desde, desde + PAGINA - 1), que) ?? [];
    filas.push(...pagina);
    if (pagina.length < PAGINA) return filas;
  }
}

type FilaNotificacion = {
  id: string;
  user_id: string;
  dedupe_key: string;
  business_date: ISODate;
  severity_score: number | string;
  action_payload: { huella?: unknown } | null;
  pushed_at: string | null;
};

async function leerDatos(
  db: SupabaseClient,
  empresaId: string,
  adminId: string,
  hoy: ISODate,
  ahora: Date,
  completa: boolean,
): Promise<EntradaMotor> {
  const reporte = async (desde: ISODate, hasta: ISODate) =>
    exigir<FinancialReportSummary>(
      await db.rpc("notif_reporte_financiero", { p_user_id: adminId, p_start_date: desde, p_end_date: hasta }),
      "reporte",
    );
  const gastos = todas<{ id: string; amount: number | string; expense_date: ISODate; description: string | null }>(
    "gastos",
    (a, b) =>
      db
        .from("cash_expenses")
        .select("id, amount, expense_date, description")
        .eq("empresa_id", empresaId)
        .in("category", ["store_expense", "other"])
        .gte("expense_date", desplazarDia(hoy, -60))
        .order("id", { ascending: true })
        .range(a, b),
  );
  const ordenes = completa
    ? todas<{ id: string; folio: number | string | null; proveedor: string; eta: string | null; created_at: string }>(
        "órdenes",
        (a, b) =>
          db
            .from("compras")
            .select("id, folio, proveedor, eta, created_at")
            .eq("empresa_id", empresaId)
            .eq("estado", "Pendiente")
            .order("id", { ascending: true })
            .range(a, b),
      )
    : Promise.resolve([]);
  // Lo que la caja muestra en negativo (o agotado bajo su mínimo) aunque no rote.
  const sinExistencias = completa
    ? todas<{ id: string; descripcion: string; stock_actual: number | string; stock_minimo: number | string | null }>(
        "sin existencias",
        (a, b) =>
          db
            .from("productos")
            .select("id, descripcion, stock_actual, stock_minimo")
            .eq("empresa_id", empresaId)
            .is("deleted_at", null)
            .or("stock_actual.lt.0,and(stock_actual.eq.0,stock_minimo.gt.0)")
            .order("id", { ascending: true })
            .range(a, b),
      )
    : Promise.resolve([]);
  const rotacion = completa
    ? (async () =>
        exigir<DatosRotacion>(
          await db.rpc("notif_rotacion_productos", { p_empresa_id: empresaId }),
          "rotación",
        ))()
    : Promise.resolve(null);

  // Mismos periodos que Reportes: 30 días móviles y los 30 previos.
  const [actual, anterior, mes, rot, ords, gs, sinStock] = await Promise.all([
    reporte(desplazarDia(hoy, -29), hoy),
    completa ? reporte(desplazarDia(hoy, -59), desplazarDia(hoy, -30)) : null,
    completa ? reporte(`${hoy.slice(0, 7)}-01`, hoy) : null,
    rotacion,
    ordenes,
    gastos,
    sinExistencias,
  ]);

  return {
    ahora: ahora.toISOString(),
    hoy,
    reporte: actual,
    anterior,
    mes,
    rotacion:
      rot &&
      agregarSinExistencias(
        rot,
        sinStock.map((p) => ({
          id: p.id,
          nombre: p.descripcion,
          stock: Number(p.stock_actual),
          minimo: Number(p.stock_minimo ?? 0),
        })),
      ),
    mesesReserva: MESES_CONSTRUCCION_RESERVA,
    gastos: gs.map((g) => ({
      id: g.id,
      monto: Number(g.amount),
      fecha: g.expense_date,
      descripcion: g.description,
    })),
    ordenes: ords.map((o) => ({
      folio: o.folio ? `OC-${String(o.folio).padStart(4, "0")}` : `OC-${o.id.slice(0, 6).toUpperCase()}`,
      proveedor: o.proveedor,
      creada: diaNegocioDeVenta(o.created_at) ?? hoy,
      // "Por definir" y similares no son fechas → null.
      entrega: o.eta ? diaNegocioDeVenta(o.eta) : null,
    })),
  };
}

// ── Una empresa ──────────────────────────────────────────────────────────────

type Destinatario = { id: string; subs: Suscripcion[] };
type Contexto = { db: SupabaseClient; enviar: Enviar; ahora: Date; momento: Momento };

const CLAVE_MANANA = "resumen:manana";
const CLAVE_CIERRE = "resumen:cierre";

async function procesarEmpresa(ctx: Contexto, empresaId: string, admins: Destinatario[]) {
  const { db, momento: m } = ctx;
  const { hoy } = m;

  const historial = await todas<FilaNotificacion>("historial", (a, b) =>
    db
      .from("notifications")
      .select("id, user_id, dedupe_key, business_date, severity_score, action_payload, pushed_at")
      .eq("empresa_id", empresaId)
      .gte("business_date", desplazarDia(hoy, -62))
      .order("id", { ascending: true })
      .range(a, b),
  );
  const falta = (clave: string) =>
    admins.some((u) => !historial.some((h) => h.user_id === u.id && h.dedupe_key === clave && h.business_date === hoy));
  const completa = m.esManana && falta(CLAVE_MANANA);
  const cierre = m.esCierre && falta(CLAVE_CIERRE);

  // Entre franjas solo se vigilan críticas, y solo si hay a quién avisarle: el
  // resto de empresas no gasta consultas.
  if (!completa && !cierre && admins.every((u) => u.subs.length === 0)) return { alertas: 0, enviadas: 0 };

  const entrada = await leerDatos(db, empresaId, admins[0].id, hoy, ctx.ahora, completa);
  const prefs = exigir<Array<Record<string, unknown>>>(
    await db
      .from("notification_preferences")
      .select("user_id, cat_compras, cat_billetera, cat_costos, cat_equilibrio")
      .eq("empresa_id", empresaId),
    "preferencias",
  );

  let alertas = 0;
  let enviadas = 0;
  for (const admin of admins) {
    const f = prefs.find((p) => p.user_id === admin.id);
    const pref: Preferencias = f
      ? {
          compras: f.cat_compras !== false,
          billetera: f.cat_billetera !== false,
          costos: f.cat_costos !== false,
          equilibrio: f.cat_equilibrio !== false,
        }
      : { ...PREFERENCIAS_POR_DEFECTO };

    const insights = generarInsights(entrada, pref);
    const resumen = completa
      ? generarResumenManana(entrada, pref)
      : cierre
        ? generarResumenCierre(entrada, pref)
        : null;
    const previas: Previa[] = historial
      .filter((h) => h.user_id === admin.id)
      .map((h) => ({
        dedupeKey: h.dedupe_key,
        fecha: h.business_date,
        score: Number(h.severity_score),
        huella: typeof h.action_payload?.huella === "string" ? h.action_payload.huella : null,
      }));

    const nuevas = seleccionar(insights, resumen, previas, { hoy, completa });
    await guardar(db, empresaId, admin.id, hoy, nuevas);
    alertas += nuevas.length;

    if (admin.subs.length > 0) {
      const criticas = insights.filter((i) => i.severity === "critical").map((i) => i.dedupeKey);
      if (await intentarPush(ctx, empresaId, admin, criticas)) enviadas += 1;
    }
  }
  return { alertas, enviadas };
}

async function guardar(
  db: SupabaseClient,
  empresaId: string,
  userId: string,
  hoy: ISODate,
  insights: readonly AgentInsight[],
) {
  if (insights.length === 0) return;
  const { error } = await db.from("notifications").upsert(
    insights.map((i) => ({
      empresa_id: empresaId,
      user_id: userId,
      dedupe_key: i.dedupeKey,
      category: i.category,
      severity: i.severity,
      severity_score: i.severityScore,
      title: i.title,
      message: i.message,
      action_type: i.actionType,
      action_payload: i.actionPayload,
      business_date: hoy,
    })),
    // Dos pasadas a la vez no duplican: gana la primera.
    { onConflict: "empresa_id,user_id,dedupe_key,business_date", ignoreDuplicates: true },
  );
  if (error) throw new Error(`guardar: ${error.message}`);
}

/**
 * Como mucho UNA push por persona y pasada, primero lo crítico: si el negocio
 * está en rojo, el resumen espera media hora en vez de sonar dos veces seguidas.
 */
async function intentarPush(
  ctx: Contexto,
  empresaId: string,
  admin: Destinatario,
  criticasVigentes: readonly string[],
): Promise<boolean> {
  const { db, momento: m } = ctx;
  const filas = exigir<
    Array<{ id: string; dedupe_key: string; title: string; message: string; severity: Severidad; action_type: TipoAccion }>
  >(
    await db
      .from("notifications")
      .select("id, dedupe_key, title, message, severity, action_type")
      .eq("empresa_id", empresaId)
      .eq("user_id", admin.id)
      .eq("business_date", m.hoy)
      .is("pushed_at", null),
    "pendientes",
  );

  const resumen = m.esManana ? CLAVE_MANANA : m.esCierre ? CLAVE_CIERRE : null;
  const candidatas: Array<{ fila: (typeof filas)[number]; franja: Franja }> = [
    // Solo críticas que SIGUEN siendo ciertas en esta pasada.
    ...criticasVigentes.flatMap((clave) =>
      filas.filter((f) => f.dedupe_key === clave).map((fila) => ({ fila, franja: "critical" as const })),
    ),
    ...filas
      .filter((f) => f.dedupe_key === resumen)
      .map((fila) => ({ fila, franja: m.esManana ? ("morning" as const) : ("closing" as const) })),
  ];

  for (const { fila, franja } of candidatas) {
    const reserva = exigir<{ ok: boolean }>(
      await db.rpc("notif_reservar_push", {
        p_notification_id: fila.id,
        p_slot: franja,
        p_cooldown_horas: 72,
      }),
      "reserva",
    );
    if (!reserva.ok) continue;
    if (await entregar(ctx, empresaId, admin, fila, franja)) return true;
  }
  return false;
}

/** Mismo conteo que la campana. Si falla, la push sale sin número. */
async function contarSinLeer(ctx: Contexto, empresaId: string, userId: string): Promise<number | undefined> {
  const { count, error } = await ctx.db
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .eq("empresa_id", empresaId)
    .eq("user_id", userId)
    .gte("created_at", new Date(ctx.ahora.getTime() - DIAS_VISIBLES * 86_400_000).toISOString())
    .is("read_at", null);
  return error ? undefined : (count ?? undefined);
}

async function entregar(
  ctx: Contexto,
  empresaId: string,
  admin: Destinatario,
  fila: { id: string; title: string; message: string; action_type: TipoAccion },
  franja: Franja,
): Promise<boolean> {
  const { db } = ctx;
  const mensaje: MensajePush = {
    title: fila.title,
    body: fila.message,
    url: fila.action_type === "none" ? "/" : ACCIONES[fila.action_type].ruta,
    tag: `aether-${franja}`,
    badgeCount: await contarSinLeer(ctx, empresaId, admin.id),
  };
  const resultados = await Promise.all(
    admin.subs.map(async (s) => ({ s, r: await ctx.enviar(s, mensaje, franja).catch(() => "error" as const) })),
  );

  const de = (r: ResultadoEnvio) => resultados.filter((x) => x.r === r).map((x) => x.s.id);
  const [ok, muertas] = [de("ok"), de("muerta")];
  const ahora = ctx.ahora.toISOString();
  const propias = () => db.from("push_subscriptions");
  // La contabilidad no debe tumbar un envío que ya salió: se registra y se sigue.
  const anotar = async (q: PromiseLike<{ error: { message: string } | null }>) => {
    const { error } = await q;
    if (error) console.error("[notificaciones] no se pudo actualizar el envío:", error.message);
  };
  if (ok.length > 0) {
    await anotar(propias().update({ last_success_at: ahora }).eq("empresa_id", empresaId).in("id", ok));
  }
  if (muertas.length > 0) {
    await anotar(propias().update({ active: false }).eq("empresa_id", empresaId).in("id", muertas));
    admin.subs = admin.subs.filter((s) => !muertas.includes(s.id));
  }
  if (ok.length > 0) return true;

  // No llegó a ningún dispositivo: se libera la franja para reintentar luego.
  await anotar(
    db
      .from("notifications")
      .update({ pushed_at: null, push_date: null, push_slot: null })
      .eq("empresa_id", empresaId)
      .eq("id", fila.id),
  );
  return false;
}

// ── Pasada completa ──────────────────────────────────────────────────────────

export async function ejecutarPasada(
  db: SupabaseClient,
  enviar: Enviar,
  ahora: Date = new Date(),
): Promise<ResumenPasada> {
  const inicio = Date.now();
  const [empresas, usuarios, subs] = await Promise.all([
    todas<{ id: string }>("empresas", (a, b) =>
      db.from("empresas").select("id").eq("estado", "ACTIVO").order("id", { ascending: true }).range(a, b),
    ),
    todas<{ id: string; empresa_id: string | null }>("usuarios", (a, b) =>
      db
        .from("usuarios")
        .select("id, empresa_id")
        .eq("rol", "empresa_admin")
        .order("id", { ascending: true })
        .range(a, b),
    ),
    todas<Suscripcion & { empresa_id: string; user_id: string }>("suscripciones", (a, b) =>
      db
        .from("push_subscriptions")
        .select("id, empresa_id, user_id, endpoint, p256dh, auth")
        .eq("active", true)
        .order("id", { ascending: true })
        .range(a, b),
    ),
  ]);

  const activas = new Set(empresas.map((e) => e.id));
  const porEmpresa = new Map<string, Destinatario[]>();
  for (const u of usuarios) {
    if (!u.empresa_id || !activas.has(u.empresa_id)) continue;
    const lista = porEmpresa.get(u.empresa_id) ?? [];
    lista.push({
      id: u.id,
      // Si alguien cambió de empresa, su suscripción vieja no coincide y no cuenta.
      subs: subs
        .filter((s) => s.user_id === u.id && s.empresa_id === u.empresa_id)
        .map(({ id, endpoint, p256dh, auth }) => ({ id, endpoint, p256dh, auth })),
    });
    porEmpresa.set(u.empresa_id, lista);
  }

  const ctx: Contexto = { db, enviar, ahora, momento: momentoBogota(ahora) };
  const total: ResumenPasada = { empresas: 0, alertas: 0, enviadas: 0, fallidas: 0, pendientes: 0 };
  const cola = [...porEmpresa];
  await Promise.all(
    Array.from({ length: EN_PARALELO }, async () => {
      for (let item = cola.shift(); item; item = cola.shift()) {
        if (Date.now() - inicio > PRESUPUESTO_MS) {
          total.pendientes += 1;
          continue;
        }
        const [empresaId, admins] = item;
        try {
          const r = await procesarEmpresa(ctx, empresaId, admins);
          total.empresas += 1;
          total.alertas += r.alertas;
          total.enviadas += r.enviadas;
        } catch (e) {
          // Una empresa con problemas no deja sin avisos a las demás.
          total.fallidas += 1;
          console.error(`[notificaciones] empresa ${empresaId}:`, e instanceof Error ? e.message : e);
        }
      }
    }),
  );
  return total;
}

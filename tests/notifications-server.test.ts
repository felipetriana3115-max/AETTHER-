import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ejecutarPasada, type MensajePush } from "../app/lib/notifications/server";

const AHORA = new Date("2027-01-15T14:00:00Z"); // 9:00 a. m. en Bogotá
const REPORTE = {
  meta: { days: 30, settings: { reserve_fund_months: 2, default_gross_margin_pct: 25 } },
  daily_series: [], top_products: [], operational: { sales_count: 0 },
  cogs_coverage: { exact_pct: null, estimated_pct: null },
  layer1_store_health: { net_revenue: 0, gross_profit: 0, operating_expenses: 0 },
  layer2_owner_wallet: {
    available_profit: 0, total_withdrawals: 0, surplus_after_withdrawals: 0, traffic_light: "red", reserve_fund: { target: 0 },
  },
};

type Fila = Record<string, unknown>;
type Consulta = { tabla: string; filtros: string[]; conteo: boolean };

/** Supabase mínimo en memoria: guarda las notificaciones y registra los filtros. */
function base(conteoFalla = false) {
  const consultas: Consulta[] = [];
  const guardadas: Fila[] = [];
  const tablas: Record<string, Fila[]> = {
    empresas: [{ id: "e1" }],
    usuarios: [{ id: "u1", empresa_id: "e1" }],
    push_subscriptions: [{ id: "s1", empresa_id: "e1", user_id: "u1", endpoint: "x", p256dh: "x", auth: "x" }],
    productos: [{ id: "aceite", descripcion: "Aceite", stock_actual: "-1", stock_minimo: null }],
  };
  const from = (tabla: string) => {
    const c: Consulta = { tabla, filtros: [], conteo: false };
    consultas.push(c);
    const q: Record<string, unknown> = {
      select: (_: string, o?: { count?: string }) => ((c.conteo = Boolean(o?.count)), q),
      upsert: (filas: Fila[]) => (guardadas.push(...filas.map((f, i) => ({ id: `n${i}`, ...f }))), q),
      then: (ok: (r: unknown) => unknown) =>
        Promise.resolve(
          c.conteo
            ? conteoFalla
              ? { count: null, error: { message: "x" } }
              : { count: guardadas.length + 4, error: null }
            : { data: tabla === "notifications" ? guardadas : (tablas[tabla] ?? []), error: null },
        ).then(ok),
    };
    for (const m of ["eq", "gte", "is", "in", "or", "order", "range", "update"]) {
      q[m] = (...a: unknown[]) => (c.filtros.push(`${m}:${a.map(String).join("=")}`), q);
    }
    return q;
  };
  const rpc = async (nombre: string) => ({
    data:
      nombre === "notif_reporte_financiero" ? REPORTE
      : nombre === "notif_rotacion_productos" ? { days: 30, history_days: 120, products: [] }
      : { ok: true },
    error: null,
  });
  return { db: { from, rpc } as unknown as SupabaseClient, consultas, guardadas };
}

test("un producto en negativo que no rota llega a una sola tarjeta y la push lleva badgeCount", async () => {
  const { db, consultas, guardadas } = base();
  const enviados: MensajePush[] = [];
  const r = await ejecutarPasada(db, async (_, m) => (enviados.push(m), "ok"), AHORA);

  assert.deepEqual([r.fallidas, r.alertas, r.enviadas], [0, 1, 1]);
  assert.equal(guardadas.length, 1);
  assert.equal(guardadas[0].dedupe_key, "resumen:manana");
  assert.match(String(guardadas[0].message), /stock negativo \(Aceite, -1\)/);
  assert.equal(enviados[0].badgeCount, 5);

  const conteo = consultas.find((c) => c.conteo)!;
  for (const f of ["eq:empresa_id=e1", "eq:user_id=u1", "is:read_at=null"]) assert.ok(conteo.filtros.includes(f), f);
  assert.ok(consultas.find((c) => c.tabla === "productos")!.filtros.includes("eq:empresa_id=e1"));
});

test("si no se puede contar, la push sale igual y sin número", async () => {
  const enviados: MensajePush[] = [];
  const r = await ejecutarPasada(base(true).db, async (_, m) => (enviados.push(m), "ok"), AHORA);
  assert.equal(r.enviadas, 1);
  assert.equal("badgeCount" in JSON.parse(JSON.stringify(enviados[0])), false);
});

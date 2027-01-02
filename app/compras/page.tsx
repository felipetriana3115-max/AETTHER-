"use client";

import { useCallback, useMemo, useState } from "react";
import PageShell from "../components/PageShell";
import MetricCard from "../components/MetricCard";
import EmptyState from "../components/EmptyState";
import AccionDesdeUrl from "../components/notificaciones/AccionDesdeUrl";
import NewOrderForm from "../components/NewOrderForm";
import CompraComunForm, { COMPRA_COMUN, type CompraComunInput } from "./CompraComunForm";
import { useDashboard, type NewPurchase } from "../components/DashboardProvider";
import { formatCOP, type PurchaseOrder, type PurchaseStatus } from "../lib/data-model";
import { insertarCompra, marcarCompraRecibida } from "../lib/resumen";
import { diaNegocioDeVenta, hoyNegocioISO } from "../lib/analitica-ventas";

const statusStyles: Record<PurchaseStatus, string> = {
  Recibido: "bg-emerald-500/10 text-emerald-400 ring-emerald-500/20",
  Pendiente: "bg-amber-500/10 text-amber-400 ring-amber-500/20",
  Cancelado: "bg-red-500/10 text-red-400 ring-red-500/20",
};

const statusDot: Record<PurchaseStatus, string> = {
  Recibido: "bg-emerald-400",
  Pendiente: "bg-amber-400",
  Cancelado: "bg-red-400",
};

const BTN_PRIMARY =
  "inline-flex items-center gap-2 rounded-lg border border-violet-500/30 bg-violet-600/15 px-3 py-2 text-xs font-medium text-violet-200 shadow-[0_0_20px_-8px_rgba(139,92,246,0.7)] transition-colors hover:bg-violet-600/25";
const BTN_SECONDARY =
  "inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 transition-colors hover:bg-zinc-800";
const DATE_INPUT =
  "rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-100 outline-none focus:border-violet-500/60 [color-scheme:dark]";

type Preset = "todas" | "hoy" | "mes" | "custom";
/** "compra" = fecha de entrega si existe, si no la de registro; "registro" = created_at. */
type ModoFecha = "compra" | "registro";

function PlusIcon() {
  return (
    <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  );
}

const esCompraComun = (o: PurchaseOrder) => o.eta === COMPRA_COMUN;

/** Día de registro (Bogotá) o null. */
function diaRegistro(o: PurchaseOrder): string | null {
  return o.createdAt ? diaNegocioDeVenta(o.createdAt) : null;
}

/** Día de entrega si `eta` es una fecha real, o null ("Por definir", "Compra común"…). */
function diaEntrega(o: PurchaseOrder): string | null {
  return o.eta && !esCompraComun(o) ? diaNegocioDeVenta(o.eta) : null;
}

/** "2026-12-25" → "25 dic 2026" sin desplazamientos de zona horaria. */
function formatDia(dia: string): string {
  const [y, m, d] = dia.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("es-CO", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export default function ComprasPage() {
  const { purchases: orders, reloadPurchases, showToast, businessName } = useDashboard();

  const [formOpen, setFormOpen] = useState(false);
  const [comunOpen, setComunOpen] = useState(false);
  // uuid de la orden que se está recibiendo (deshabilita su botón).
  const [recibiendo, setRecibiendo] = useState<string | null>(null);

  // Filtro por fecha.
  const [preset, setPreset] = useState<Preset>("todas");
  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const [modoFecha, setModoFecha] = useState<ModoFecha>("compra");

  // Proveedores existentes para el <select> del formulario (únicos, sin "—").
  const suppliers = useMemo(
    () =>
      Array.from(
        new Set(orders.map((o) => o.supplier).filter((s) => s && s !== "—")),
      ).sort((a, b) => a.localeCompare(b, "es")),
    [orders],
  );

  const aplicarPreset = useCallback((p: Preset) => {
    setPreset(p);
    const hoy = hoyNegocioISO();
    if (p === "hoy") {
      setDesde(hoy);
      setHasta(hoy);
    } else if (p === "mes") {
      setDesde(`${hoy.slice(0, 7)}-01`);
      setHasta(hoy);
    } else if (p === "todas") {
      setDesde("");
      setHasta("");
    }
  }, []);

  const filtered = useMemo(() => {
    if (!desde && !hasta) return orders;
    return orders.filter((o) => {
      const dia = modoFecha === "registro" ? diaRegistro(o) : diaEntrega(o) ?? diaRegistro(o);
      if (!dia) return false;
      if (desde && dia < desde) return false;
      if (hasta && dia > hasta) return false;
      return true;
    });
  }, [orders, desde, hasta, modoFecha]);

  const activeOrders = filtered.filter((o) => o.status !== "Cancelado");
  const totalCost = activeOrders.reduce((s, o) => s + o.cost, 0);
  const pending = filtered.filter((o) => o.status === "Pendiente").length;
  const received = filtered.filter((o) => o.status === "Recibido").length;
  const activeSuppliers = new Set(
    activeOrders.map((o) => o.supplier).filter((s) => s && s !== "—"),
  ).size;

  // Crea la orden en `public.compras`. Si nace "Recibido", se inserta como
  // Pendiente y se recibe con el MISMO flujo que el botón "Marcar recibida"
  // (UPDATE condicional + RPC `recibir_compra` + costo del producto): si el
  // impacto en stock falla, la orden queda pendiente en vez de "recibida" sin stock.
  const handleCreateOrder = async (order: NewPurchase) => {
    const recibir = order.status === "Recibido";
    const uuid = await insertarCompra(recibir ? { ...order, status: "Pendiente" } : order);

    if (!uuid) {
      showToast(
        "No se pudo guardar",
        `La orden para ${order.supplier} no se persistió. Revisa tu conexión o tus permisos de compras.`,
      );
      return;
    }

    if (!recibir) {
      await reloadPurchases();
      showToast("Orden creada", `Nueva orden para ${order.supplier} registrada.`);
      return;
    }

    const res = await marcarCompraRecibida({
      uuid,
      productoId: order.productoId ?? null,
      descripcion: order.items,
      codigoBarras: order.codigoBarras ?? null,
      unidades: order.units,
      costo: order.cost,
    });
    await reloadPurchases();

    showToast(
      res.ok ? "Orden recibida" : "Orden creada como pendiente",
      res.ok
        ? `+${order.units} uds. de ${order.items} sumadas al inventario.`
        : `${res.error} Puedes marcarla como recibida desde la tabla.`,
    );
  };

  const handleRecibir = async (o: PurchaseOrder) => {
    if (!o.uuid || recibiendo) return;
    if (!window.confirm(`¿Marcar ${o.id} como recibida? Se sumarán ${o.units} uds. de "${o.items}" al inventario.`)) {
      return;
    }
    setRecibiendo(o.uuid);
    try {
      const res = await marcarCompraRecibida({
        uuid: o.uuid,
        productoId: o.productoId ?? null,
        descripcion: o.items,
        codigoBarras: o.codigoBarras ?? null,
        unidades: o.units,
        costo: o.cost,
      });
      await reloadPurchases();
      showToast(
        res.ok ? "Orden recibida" : "No se pudo recibir",
        res.ok ? `+${o.units} uds. de ${o.items} sumadas al inventario.` : res.error,
      );
    } finally {
      setRecibiendo(null);
    }
  };

  // Compra común: queda como "Recibido" (cuenta en costos) sin vínculo al
  // catálogo y sin llamar a `recibir_compra` → no toca el inventario.
  const handleCompraComun = async (c: CompraComunInput) => {
    const uuid = await insertarCompra({
      supplier: c.proveedor ?? "—",
      items: c.descripcion,
      units: c.unidades,
      cost: c.costo,
      eta: COMPRA_COMUN,
      status: "Recibido",
      productoId: null,
      codigoBarras: null,
    });
    if (!uuid) {
      showToast("No se pudo guardar", "La compra no se registró. Revisa tu conexión o tus permisos de compras.");
      return;
    }
    await reloadPurchases();
    showToast("Compra registrada", `${c.descripcion} · ${formatCOP(c.costo)}`);
  };

  const filtroActivo = Boolean(desde || hasta);
  const presetBtn = (p: Preset, label: string) => (
    <button
      key={p}
      type="button"
      onClick={() => aplicarPreset(p)}
      className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
        preset === p
          ? "bg-violet-600/25 text-violet-100 ring-1 ring-inset ring-violet-500/40"
          : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
      }`}
    >
      {label}
    </button>
  );

  return (
    <PageShell title="Compras" subtitle={`${businessName} · Abastecimiento y proveedores`}>
      <AccionDesdeUrl
        onAccion={(a) => {
          if (a === "nueva-orden") setFormOpen(true);
          else if (a === "compra-comun") setComunOpen(true);
        }}
      />
      <NewOrderForm
        open={formOpen}
        suppliers={suppliers}
        onClose={() => setFormOpen(false)}
        onSubmit={handleCreateOrder}
      />
      <CompraComunForm
        open={comunOpen}
        suppliers={suppliers}
        onClose={() => setComunOpen(false)}
        onSubmit={handleCompraComun}
      />

      <div className="space-y-6">
        {orders.length === 0 ? (
          <EmptyState message="Aún no hay compras. Crea una orden a un proveedor con “+ Nueva orden” o registra un gasto rápido con “+ Compra común”.">
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button type="button" onClick={() => setFormOpen(true)} className={BTN_PRIMARY}>
                <PlusIcon />
                Nueva orden
              </button>
              <button type="button" onClick={() => setComunOpen(true)} className={BTN_SECONDARY}>
                <PlusIcon />
                Compra común
              </button>
            </div>
          </EmptyState>
        ) : (
      <>
        {/* Métricas (respetan el filtro de fecha) */}
        <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard
            label="Costo de Adquisición"
            value={formatCOP(totalCost)}
            delta="+6.2%"
            deltaGood={false}
            deltaCaption={filtroActivo ? "en el periodo" : "vs. mes anterior"}
            tone="violet"
            icon={
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <rect x="2" y="7" width="20" height="14" rx="2" />
                <path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16" />
              </svg>
            }
          />
          <MetricCard
            label="Órdenes Pendientes"
            value={String(pending)}
            delta="+1"
            deltaGood={false}
            deltaCaption="por recibir"
            tone="amber"
            icon={
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <path d="M12 6v6l4 2" />
              </svg>
            }
          />
          <MetricCard
            label="Órdenes Recibidas"
            value={String(received)}
            delta="+3"
            deltaGood
            deltaCaption={filtroActivo ? "en el periodo" : "este mes"}
            tone="emerald"
            icon={
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                <path d="m9 11 3 3L22 4" />
              </svg>
            }
          />
          <MetricCard
            label="Proveedores Activos"
            value={String(activeSuppliers)}
            delta="+1"
            deltaGood
            deltaCaption="nuevo este trimestre"
            tone="fuchsia"
            icon={
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 21h18" />
                <path d="M5 21V7l8-4v18" />
                <path d="M19 21V11l-6-4" />
              </svg>
            }
          />
        </section>

        {/* Registro de órdenes */}
        <section className="rounded-xl border border-violet-500/15 bg-zinc-900/50">
          <div className="space-y-4 border-b border-zinc-800 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-zinc-100">Órdenes de compra</h3>
                <p className="mt-0.5 text-xs text-zinc-500">Registro de pedidos a proveedores y compras del día</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => setComunOpen(true)} className={BTN_SECONDARY}>
                  <PlusIcon />
                  Compra común
                </button>
                <button type="button" onClick={() => setFormOpen(true)} className={BTN_PRIMARY}>
                  <PlusIcon />
                  Nueva orden
                </button>
              </div>
            </div>

            {/* Filtro por fecha */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <div className="flex flex-wrap items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/40 p-1">
                {presetBtn("hoy", "Hoy")}
                {presetBtn("mes", "Este mes")}
                {presetBtn("todas", "Todas")}
              </div>
              <label className="flex items-center gap-1.5 text-xs text-zinc-500">
                Desde
                <input
                  type="date"
                  value={desde}
                  max={hasta || undefined}
                  onChange={(e) => {
                    setDesde(e.target.value);
                    setPreset("custom");
                  }}
                  className={DATE_INPUT}
                />
              </label>
              <label className="flex items-center gap-1.5 text-xs text-zinc-500">
                Hasta
                <input
                  type="date"
                  value={hasta}
                  min={desde || undefined}
                  onChange={(e) => {
                    setHasta(e.target.value);
                    setPreset("custom");
                  }}
                  className={DATE_INPUT}
                />
              </label>
              <label className="flex items-center gap-1.5 text-xs text-zinc-500">
                Por
                <select
                  value={modoFecha}
                  onChange={(e) => setModoFecha(e.target.value as ModoFecha)}
                  className={DATE_INPUT}
                >
                  <option value="compra">Fecha de compra/entrega</option>
                  <option value="registro">Fecha de registro</option>
                </select>
              </label>
              {filtroActivo && (
                <span className="text-xs text-zinc-500">
                  {filtered.length} de {orders.length}
                </span>
              )}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px] text-sm">
              <thead>
                <tr className="border-b border-zinc-800 text-left text-xs uppercase tracking-wide text-zinc-500">
                  <th className="px-5 py-3 font-medium">Orden</th>
                  <th className="px-5 py-3 font-medium">Proveedor</th>
                  <th className="px-5 py-3 font-medium">Insumos</th>
                  <th className="px-5 py-3 text-right font-medium">Unidades</th>
                  <th className="px-5 py-3 text-right font-medium">Costo</th>
                  <th className="px-5 py-3 font-medium">Fecha</th>
                  <th className="px-5 py-3 text-right font-medium">Estado</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/70">
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-5 py-10 text-center text-sm text-zinc-500">
                      No hay compras en el rango seleccionado.
                    </td>
                  </tr>
                )}
                {filtered.map((o) => {
                  const entrega = diaEntrega(o);
                  const registro = diaRegistro(o);
                  const dia = entrega ?? registro;
                  const comun = esCompraComun(o);
                  return (
                    <tr key={o.uuid ?? o.id} className="transition-colors hover:bg-zinc-800/40">
                      <td className="px-5 py-3.5 font-mono text-xs text-violet-300">{o.id}</td>
                      <td className="px-5 py-3.5 font-medium text-zinc-100">{o.supplier}</td>
                      <td className="px-5 py-3.5 text-zinc-400">
                        {o.items}
                        {comun && (
                          <span className="ml-2 inline-block rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-zinc-400">
                            Compra común
                          </span>
                        )}
                      </td>
                      <td className="px-5 py-3.5 text-right tabular-nums text-zinc-300">{o.units}</td>
                      <td
                        className={`px-5 py-3.5 text-right font-semibold tabular-nums ${
                          o.status === "Cancelado" ? "text-zinc-500 line-through" : "text-zinc-100"
                        }`}
                      >
                        {formatCOP(o.cost)}
                      </td>
                      <td className="whitespace-nowrap px-5 py-3.5 text-zinc-400">
                        {dia ? formatDia(dia) : o.eta || "—"}
                        <span className="block text-[11px] text-zinc-600">
                          {entrega ? "entrega" : registro ? "registro" : ""}
                        </span>
                      </td>
                      <td className="px-5 py-3.5 text-right">
                        <div className="flex items-center justify-end gap-2">
                          {o.status === "Pendiente" && o.uuid && (
                            <button
                              type="button"
                              onClick={() => handleRecibir(o)}
                              disabled={recibiendo !== null}
                              className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-300 transition-colors hover:bg-emerald-500/20 disabled:opacity-50"
                            >
                              {recibiendo === o.uuid ? "Recibiendo…" : "Marcar recibida"}
                            </button>
                          )}
                          <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${statusStyles[o.status]}`}>
                            <span className={`h-1.5 w-1.5 rounded-full ${statusDot[o.status]}`} />
                            {o.status}
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      </>
        )}
      </div>
    </PageShell>
  );
}

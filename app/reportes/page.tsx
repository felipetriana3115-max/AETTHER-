"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Coffee, Crown, FileDown, Loader2, Plus, RefreshCw, Trophy } from "lucide-react";
import PageShell from "../components/PageShell";
import { useDashboard } from "../components/DashboardProvider";
import { formatCOP } from "../lib/data-model";
import { desplazarDia, hoyNegocioISO } from "../lib/analitica-ventas";
import { useRolSesion } from "../lib/useRol";
import {
  FinanzasError,
  getFinancialReportSummary,
  listCashExpenses,
  type CashExpense,
  type FinancialReportSummary,
  type FinancialSettings,
} from "../lib/finanzas";
import {
  diasTranscurridosDelMes,
  fetchVentasMesPorDia,
  hoyISO,
  rangoMesActual,
  type VentasDiaPorMetodo,
  type VentasHoyPorMetodo,
} from "../lib/corte";
import RegistrarSalidaModal from "../components/finanzas/RegistrarSalidaModal";
import AutoconsumoModal from "../components/finanzas/AutoconsumoModal";
import CompletarCostosModal from "../components/finanzas/CompletarCostosModal";
import VentasDiariasChart from "../components/finanzas/VentasDiariasChart";
import PanelesDesglose from "../components/finanzas/PanelesDesglose";
import { CapaBilletera, CapaSalud } from "../components/finanzas/CapasFinancieras";
import AccionDesdeUrl from "../components/notificaciones/AccionDesdeUrl";
import SimuladorFinanciero from "../components/finanzas/SimuladorFinanciero";
import { cop, mensajeError, safe } from "../components/finanzas/ui";
import {
  baseDesdeReporte,
  calcularSimulacion,
  mismasEntradas,
  normalizarSim,
  type SimInputs,
} from "../lib/simulador";
import { construirReportePdf, descargarArchivoPdf, nombreArchivoReporte } from "../lib/reporte-pdf";

/** Día sin una sola venta: la fila del histórico existe igual, en cero. */
const DIA_VACIO: VentasHoyPorMetodo = {
  total_general: 0,
  total_efectivo: 0,
  total_nequi: 0,
  total_bold: 0,
  num_ventas: 0,
};

/** Días del periodo financiero (mismo ciclo que la serie diaria del RPC). */
const DIAS_PERIODO = 30;

type ModalAbierto = "salida" | "autoconsumo" | "costos" | null;
type ErrorFinanzas = { kind: FinanzasError["kind"]; mensaje: string };


// Formatea una fecha `YYYY-MM-DD` a un texto legible en español (sin desfase de
// zona: se construye la fecha en local a partir de sus componentes).
function fechaLegible(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Date(y, m - 1, d).toLocaleDateString("es-CO", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

/** Variante corta ("lun, 2 nov") para las filas del histórico del mes. */
function fechaCorta(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Date(y, m - 1, d).toLocaleDateString("es-CO", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}

/** Nombre del mes de un `YYYY-MM` ("noviembre de 2026"). */
function mesLegible(mes: string): string {
  const [y, m] = mes.split("-").map(Number);
  if (!y || !m) return mes;
  return new Date(y, m - 1, 1).toLocaleDateString("es-CO", { month: "long", year: "numeric" });
}

export default function ReportesPage() {
  const { businessName } = useDashboard();
  const { permisos, esAdministrador } = useRolSesion();
  // Gateo de UI (el servidor revalida con RLS / tengo_permiso).
  const puedeInventario = esAdministrador || permisos.includes("inventario");

  // Histórico diario del MES EN CURSO leído directamente de `ventas` (no de
  // `cortes_caja`): así el desglose por método sale aunque el corte de un día no
  // se haya materializado, y es la misma fuente que ya usa el POS para "hoy".
  const [ventasMes, setVentasMes] = useState<VentasDiaPorMetodo[]>([]);
  const [cortesCargando, setCortesCargando] = useState(true);
  useEffect(() => {
    let activo = true;
    (async () => {
      const dias = await fetchVentasMesPorDia();
      if (!activo) return;
      setVentasMes(dias);
      setCortesCargando(false);
    })();
    return () => {
      activo = false;
    };
  }, []);

  // Esqueleto del mes: TODOS los días transcurridos, del más reciente al más
  // antiguo, rellenando con ceros los que no tuvieron movimiento. El rango lo
  // calcula `lib/corte` a partir del día de negocio de Bogotá, así que el ciclo
  // se reinicia solo al cambiar de mes.
  const filasMes = useMemo(() => {
    const porFecha = new Map(ventasMes.map((d) => [d.fecha, d]));
    return diasTranscurridosDelMes().map((fecha) => {
      const dia = porFecha.get(fecha) ?? { ...DIA_VACIO, fecha };
      // Lo que no cae en ningún bucket de caja (fiado, métodos importados sin
      // clasificar). Se muestra para que las columnas cuadren con el total.
      const otros = dia.total_general - dia.total_efectivo - dia.total_nequi - dia.total_bold;
      return { ...dia, otros };
    });
  }, [ventasMes]);

  // Acumulado del mes: pie de la tabla (suma de las filas que ya se pintan).
  const totalesMes = useMemo(
    () =>
      filasMes.reduce(
        (acc, d) => ({
          total_efectivo: acc.total_efectivo + d.total_efectivo,
          total_nequi: acc.total_nequi + d.total_nequi,
          total_bold: acc.total_bold + d.total_bold,
          otros: acc.otros + d.otros,
          num_ventas: acc.num_ventas + d.num_ventas,
          total_general: acc.total_general + d.total_general,
        }),
        { ...DIA_VACIO, otros: 0 },
      ),
    [filasMes],
  );

  // Resumen del día: la fila de hoy del mismo agregado (una sola consulta).
  const hoy = hoyISO();
  const mesActual = rangoMesActual().mes; // YYYY-MM del ciclo vigente
  const ventasHoy = useMemo(
    () => ventasMes.find((d) => d.fecha === hoy) ?? { ...DIA_VACIO, fecha: hoy },
    [ventasMes, hoy],
  );

  // ── Reporte financiero (RPC get_financial_report_summary) ─────────────────
  // Periodo actual = últimos 30 días de negocio (Bogotá); el anterior es la
  // ventana de igual largo inmediatamente previa (para las variaciones).
  const [reporte, setReporte] = useState<FinancialReportSummary | null>(null);
  const [anterior, setAnterior] = useState<FinancialReportSummary | null>(null);
  const [cargandoFin, setCargandoFin] = useState(true);
  const [errorFin, setErrorFin] = useState<ErrorFinanzas | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [modal, setModal] = useState<ModalAbierto>(null);

  // Cada ejecución del efecto tiene su propio flag `vigente`: si llegan dos
  // refrescos seguidos (p. ej. dos guardados), el cleanup del anterior lo
  // apaga y solo se aplica la respuesta del ÚLTIMO.
  useEffect(() => {
    let vigente = true;
    const fin = hoyNegocioISO();
    const ini = desplazarDia(fin, -(DIAS_PERIODO - 1));
    const finPrev = desplazarDia(ini, -1);
    const iniPrev = desplazarDia(ini, -DIAS_PERIODO);
    void Promise.allSettled([
      getFinancialReportSummary(ini, fin),
      getFinancialReportSummary(iniPrev, finPrev),
    ]).then(([act, prev]) => {
      if (!vigente) return;
      if (act.status === "fulfilled") {
        setReporte(act.value);
        setErrorFin(null);
      } else {
        // Se conserva el último reporte bueno (si lo hay) y se avisa del fallo.
        const e: unknown = act.reason;
        setErrorFin({
          kind: e instanceof FinanzasError ? e.kind : "unknown",
          mensaje: mensajeError(e),
        });
      }
      setAnterior(prev.status === "fulfilled" ? prev.value : null);
      setCargandoFin(false);
    });

    return () => {
      // Desmontaje o nuevo refresco: invalida la respuesta en vuelo.
      vigente = false;
    };
  }, [refreshToken]);

  // onSaved de los modales: marca "cargando" y dispara un nuevo RPC.
  const refrescar = () => {
    setCargandoFin(true);
    setRefreshToken((t) => t + 1);
  };
  const cerrarModal = () => setModal(null);

  const settingsActuales = useMemo<FinancialSettings | null>(
    () =>
      reporte
        ? {
            ownerSalaryTarget: safe(reporte.meta.settings.owner_salary_target),
            reserveFundMonths: safe(reporte.meta.settings.reserve_fund_months),
            defaultGrossMarginPct: safe(reporte.meta.settings.default_gross_margin_pct),
          }
        : null,
    [reporte],
  );

  // ── Simulador "¿Qué pasa si...?" ──────────────────────────────────────────
  // `simEditado` = null → el simulador sigue los datos reales (y se actualiza
  // solo al refrescar el reporte). Al tocar un valor se fija el escenario.
  const simBase = useMemo(() => baseDesdeReporte(reporte), [reporte]);
  const [simEditado, setSimEditado] = useState<SimInputs | null>(null);
  const simValores = simEditado ?? simBase.inputs;
  const simResultado = useMemo(
    () => calcularSimulacion(simValores, simBase.mesesReserva),
    [simValores, simBase.mesesReserva],
  );
  const simActivo = simEditado !== null && !mismasEntradas(simEditado, simBase.inputs);

  // ── Descarga del informe PDF ──────────────────────────────────────────────
  const [generandoPdf, setGenerandoPdf] = useState(false);
  const [errorPdf, setErrorPdf] = useState<string | null>(null);
  const generandoPdfRef = useRef(false);

  async function descargarPdf() {
    // Ref (no solo estado) para cortar dobles toques antes del re-render.
    if (!reporte || generandoPdfRef.current) return;
    generandoPdfRef.current = true;
    setGenerandoPdf(true);
    setErrorPdf(null);
    try {
      // El detalle de salidas es complementario: si falla, el PDF sale igual
      // con un aviso en esa sección.
      let salidas: CashExpense[] | null = null;
      let salidasError: string | null = null;
      try {
        salidas = await listCashExpenses(reporte.meta.start_date, reporte.meta.end_date);
      } catch (e) {
        salidasError = mensajeError(e);
      }
      const pdf = construirReportePdf({
        negocio: businessName,
        reporte,
        salidas,
        salidasError,
        simulador: simActivo ? { inputs: simValores, resultado: simResultado } : null,
        generadoEn: new Date(),
      });
      descargarArchivoPdf(pdf, nombreArchivoReporte(businessName, reporte.meta.tenant_id, reporte.meta.end_date));
    } catch (e) {
      setErrorPdf(mensajeError(e));
    } finally {
      generandoPdfRef.current = false;
      setGenerandoPdf(false);
    }
  }

  const top = reporte?.top_products ?? [];
  const masVendido = top.length > 0 ? top[0] : null;

  const acciones = (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={() => void descargarPdf()}
        disabled={!reporte || generandoPdf}
        aria-label="Descargar PDF"
        title={reporte ? "Descargar informe en PDF" : "Espera a que cargue el reporte"}
        className="inline-flex h-9 touch-manipulation items-center gap-1.5 rounded-lg border border-zinc-700 px-3 text-sm font-medium text-zinc-200 transition hover:bg-zinc-800 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {generandoPdf ? (
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        ) : (
          <FileDown className="h-4 w-4" aria-hidden="true" />
        )}
        <span className="hidden sm:inline">Descargar PDF</span>
      </button>
      <button
        type="button"
        onClick={() => setModal("salida")}
        aria-label="Registrar salida"
        className="inline-flex h-9 touch-manipulation items-center gap-1.5 rounded-lg bg-violet-600 px-3 text-sm font-semibold text-white transition hover:bg-violet-500 active:scale-95"
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        <span className="hidden sm:inline">Registrar Salida</span>
      </button>
      <button
        type="button"
        onClick={() => setModal("autoconsumo")}
        disabled={!puedeInventario}
        aria-label="Registrar autoconsumo"
        title={puedeInventario ? "Autoconsumo a costo" : "Necesitas el permiso de inventario"}
        className="inline-flex h-9 touch-manipulation items-center gap-1.5 rounded-lg border border-zinc-700 px-3 text-sm font-medium text-zinc-200 transition hover:bg-zinc-800 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Coffee className="h-4 w-4" aria-hidden="true" />
        <span className="hidden sm:inline">Autoconsumo</span>
      </button>
    </div>
  );

  return (
    <PageShell
      title="Reportes"
      subtitle={`${businessName} · Salud del negocio y billetera del dueño`}
      action={acciones}
    >
      {/* ── Cierre de turno (corte de caja del POS) ── */}
      <section className="mb-6 rounded-xl border border-violet-500/15 bg-zinc-900/50 p-6">
        <div className="mb-5 flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Cierre de turno</h2>
            <p className="mt-0.5 text-xs text-zinc-500 first-letter:uppercase">{fechaLegible(hoyISO())}</p>
          </div>
          <span className="text-xs text-zinc-500">Corte de caja · registrado desde el POS</span>
        </div>

        {cortesCargando ? (
          <p className="py-8 text-center text-sm text-zinc-500">Cargando corte de caja…</p>
        ) : (
          <>
            {/* Resumen del día de hoy */}
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <div className="rounded-lg border border-emerald-500/25 bg-gradient-to-br from-emerald-500/10 to-transparent p-4">
                <p className="text-[11px] font-medium uppercase tracking-wide text-emerald-400/80">Total vendido hoy</p>
                <p className="mt-1 text-2xl font-bold tracking-tight text-emerald-300 tabular-nums">
                  {formatCOP(ventasHoy.total_general)}
                </p>
                <p className="mt-0.5 text-xs text-zinc-500">
                  {ventasHoy.num_ventas} venta{ventasHoy.num_ventas === 1 ? "" : "s"}
                </p>
              </div>
              <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-4">
                <p className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Efectivo</p>
                <p className="mt-1 text-xl font-semibold tracking-tight text-zinc-100 tabular-nums">
                  {formatCOP(ventasHoy.total_efectivo)}
                </p>
              </div>
              <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-4">
                <p className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Nequi / Daviplata</p>
                <p className="mt-1 text-xl font-semibold tracking-tight text-zinc-100 tabular-nums">
                  {formatCOP(ventasHoy.total_nequi)}
                </p>
              </div>
              <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-4">
                <p className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Bold (tarjeta)</p>
                <p className="mt-1 text-xl font-semibold tracking-tight text-zinc-100 tabular-nums">
                  {formatCOP(ventasHoy.total_bold)}
                </p>
              </div>
            </div>

            {/* ── Histórico DIARIO del mes en curso, por método de pago ──
                Una fila por día transcurrido (los días sin movimiento salen en
                cero, no desaparecen). El ciclo lo define el día de negocio de
                Bogotá, así que el 1 de cada mes la tabla arranca de nuevo. */}
            <div className="mt-6 mb-3 flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold text-zinc-100">
                Historial diario · <span className="capitalize">{mesLegible(mesActual)}</span>
              </h3>
              <p className="text-xs text-zinc-500">
                {filasMes.length} día{filasMes.length === 1 ? "" : "s"} transcurrido
                {filasMes.length === 1 ? "" : "s"} · se reinicia cada mes
              </p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-sm">
                <thead>
                  <tr className="border-b border-zinc-800 text-left text-xs text-zinc-500">
                    <th className="pb-2 pr-3 font-medium">Fecha</th>
                    <th className="pb-2 px-3 text-right font-medium">Efectivo</th>
                    <th className="pb-2 px-3 text-right font-medium">Nequi/Davi</th>
                    <th className="pb-2 px-3 text-right font-medium">Bold</th>
                    <th className="pb-2 px-3 text-right font-medium">Otros</th>
                    <th className="pb-2 px-3 text-right font-medium">Ventas</th>
                    <th className="pb-2 pl-3 text-right font-medium">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/70">
                  {filasMes.map((d) => {
                    const esHoy = d.fecha === hoy;
                    const sinMovimiento = d.num_ventas === 0;
                    return (
                      <tr
                        key={d.fecha}
                        className={
                          esHoy
                            ? "bg-emerald-500/5"
                            : sinMovimiento
                              ? "text-zinc-600"
                              : "hover:bg-zinc-800/30"
                        }
                      >
                        <td className="py-2.5 pr-3 text-zinc-300">
                          <span className="capitalize">{fechaCorta(d.fecha)}</span>
                          {esHoy && (
                            <span className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                              HOY
                            </span>
                          )}
                        </td>
                        {sinMovimiento ? (
                          <td colSpan={6} className="px-3 text-right text-xs text-zinc-600">
                            Sin ventas
                          </td>
                        ) : (
                          <>
                            <td className="px-3 text-right tabular-nums text-zinc-400">{formatCOP(d.total_efectivo)}</td>
                            <td className="px-3 text-right tabular-nums text-zinc-400">{formatCOP(d.total_nequi)}</td>
                            <td className="px-3 text-right tabular-nums text-zinc-400">{formatCOP(d.total_bold)}</td>
                            <td className="px-3 text-right tabular-nums text-zinc-500">
                              {d.otros === 0 ? "—" : formatCOP(d.otros)}
                            </td>
                            <td className="px-3 text-right tabular-nums text-zinc-400">{d.num_ventas}</td>
                            <td className="pl-3 text-right font-semibold tabular-nums text-zinc-100">
                              {formatCOP(d.total_general)}
                            </td>
                          </>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t border-zinc-700 text-xs">
                    <th className="pt-2.5 pr-3 text-left font-semibold text-zinc-300">Total del mes</th>
                    <td className="px-3 pt-2.5 text-right font-semibold tabular-nums text-zinc-200">
                      {formatCOP(totalesMes.total_efectivo)}
                    </td>
                    <td className="px-3 pt-2.5 text-right font-semibold tabular-nums text-zinc-200">
                      {formatCOP(totalesMes.total_nequi)}
                    </td>
                    <td className="px-3 pt-2.5 text-right font-semibold tabular-nums text-zinc-200">
                      {formatCOP(totalesMes.total_bold)}
                    </td>
                    <td className="px-3 pt-2.5 text-right font-semibold tabular-nums text-zinc-400">
                      {totalesMes.otros === 0 ? "—" : formatCOP(totalesMes.otros)}
                    </td>
                    <td className="px-3 pt-2.5 text-right font-semibold tabular-nums text-zinc-200">
                      {totalesMes.num_ventas}
                    </td>
                    <td className="pl-3 pt-2.5 text-right text-sm font-bold tabular-nums text-emerald-300">
                      {formatCOP(totalesMes.total_general)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </>
        )}
      </section>


      {/* ── Reporte financiero en dos capas ── */}
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-zinc-500">
            {reporte ? (
              <>
                Periodo: <span className="tabular-nums">{reporte.meta.start_date}</span> a{" "}
                <span className="tabular-nums">{reporte.meta.end_date}</span> · {safe(reporte.meta.days)} días ·
                variaciones frente a los {DIAS_PERIODO} días previos
              </>
            ) : (
              `Últimos ${DIAS_PERIODO} días`
            )}
          </p>
          <button
            type="button"
            onClick={refrescar}
            disabled={cargandoFin}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 px-2.5 py-1 text-xs text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
          >
            {cargandoFin ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            Actualizar
          </button>
        </div>

        {errorPdf && (
          <div role="alert" className="flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">No se pudo generar el PDF.</p>
              <p className="mt-0.5 text-xs opacity-80">{errorPdf}</p>
            </div>
            <button
              type="button"
              onClick={() => setErrorPdf(null)}
              className="shrink-0 rounded-md px-2 py-1 text-xs font-medium hover:bg-red-500/10"
            >
              Cerrar
            </button>
          </div>
        )}

        {errorFin && (
          <div
            role="alert"
            className={`flex items-start gap-3 rounded-xl border p-4 text-sm ${
              errorFin.kind === "migration_missing"
                ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                : "border-red-500/30 bg-red-500/10 text-red-200"
            }`}
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-medium">
                {errorFin.kind === "migration_missing"
                  ? "Falta activar el módulo financiero en la base de datos."
                  : reporte
                    ? "No se pudo actualizar el reporte; se muestran los últimos datos cargados."
                    : "No se pudo cargar el reporte financiero."}
              </p>
              <p className="mt-0.5 text-xs opacity-80">{errorFin.mensaje}</p>
            </div>
          </div>
        )}

        {!reporte ? (
          cargandoFin ? (
            <p className="flex items-center justify-center gap-2 rounded-xl border border-violet-500/15 bg-zinc-900/50 py-16 text-sm text-zinc-500">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Calculando el reporte financiero…
            </p>
          ) : null
        ) : (
          <>
            <CapaSalud reporte={reporte} onCompletarCostos={() => setModal("costos")} />
            <CapaBilletera reporte={reporte} puedeAjustes={esAdministrador} onSaved={refrescar} />

            {/* Simulador financiero (cálculo local, sin red) */}
            <SimuladorFinanciero
              base={simBase}
              valores={simValores}
              resultado={simResultado}
              activo={simActivo}
              onChange={(v) => setSimEditado(normalizarSim(v))}
              onReset={() => setSimEditado(null)}
            />

            {/* Ventas diarias interactivas (30 días) */}
            <section className="rounded-xl border border-violet-500/15 bg-zinc-900/50 p-5 sm:p-6">
              <h2 className="mb-1 text-sm font-semibold text-zinc-100">Ventas diarias · últimos 30 días</h2>
              <VentasDiariasChart serie={reporte.daily_series} ventasMes={ventasMes} hoy={hoy} />
            </section>

            {/* Ingresos / Costos / Egresos desplegables */}
            <section>
              <h2 className="mb-3 text-sm font-semibold text-zinc-100">Desglose del periodo</h2>
              <PanelesDesglose
                actual={reporte}
                anterior={anterior}
                refreshToken={refreshToken}
                onCompletarCostos={() => setModal("costos")}
              />
            </section>

            {/* Métricas operativas: producto más vendido + top */}
            <section className="grid grid-cols-1 gap-6 lg:grid-cols-5">
              <div className="min-w-0 rounded-xl border border-violet-500/15 bg-zinc-900/50 p-6 lg:col-span-2">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                  <Crown className="h-4 w-4 text-violet-400" aria-hidden="true" />
                  Producto más vendido
                </h3>
                {masVendido ? (
                  <div className="mt-4">
                    <p className="truncate text-lg font-semibold text-zinc-50">{masVendido.name}</p>
                    <dl className="mt-3 grid grid-cols-3 gap-3 text-sm">
                      <div>
                        <dt className="text-[11px] text-zinc-500">Unidades</dt>
                        <dd className="tabular-nums text-zinc-100">{safe(masVendido.units).toLocaleString("es-CO")}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-zinc-500">Ingresos</dt>
                        <dd className="tabular-nums text-zinc-100">{cop(masVendido.revenue)}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-zinc-500">Utilidad bruta</dt>
                        <dd className="tabular-nums text-zinc-100">{cop(masVendido.gross_profit)}</dd>
                      </div>
                    </dl>
                  </div>
                ) : (
                  <p className="mt-4 text-sm text-zinc-500">Aún no hay ventas con detalle en el periodo.</p>
                )}
              </div>

              <div className="min-w-0 rounded-xl border border-violet-500/15 bg-zinc-900/50 p-6 lg:col-span-3">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                  <Trophy className="h-4 w-4 text-violet-400" aria-hidden="true" />
                  Top productos
                </h3>
                <p className="mt-0.5 text-xs text-zinc-500">Por unidades vendidas en el periodo (netas de devoluciones)</p>
                {top.length === 0 ? (
                  <p className="mt-4 text-sm text-zinc-500">Sin ventas con detalle en el periodo.</p>
                ) : (
                  <ul className="mt-4 space-y-1">
                    {top.map((p, i) => (
                      <li
                        key={`${p.product_id ?? "comun"}-${p.name}`}
                        className="flex items-center justify-between gap-3 rounded-lg px-3 py-2.5 transition-colors hover:bg-zinc-800/40"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-violet-500/10 text-xs font-semibold text-violet-300 ring-1 ring-violet-500/20">
                            {i + 1}
                          </span>
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-zinc-100">{p.name}</p>
                            <p className="text-xs text-zinc-500">
                              {safe(p.units).toLocaleString("es-CO")} unidades · utilidad {cop(p.gross_profit)}
                            </p>
                          </div>
                        </div>
                        <span className="shrink-0 text-sm font-semibold tabular-nums text-zinc-100">{cop(p.revenue)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          </>
        )}
      </div>

      <AccionDesdeUrl onAccion={(a) => a === "costos" && setModal("costos")} />
      {modal === "salida" && <RegistrarSalidaModal onClose={cerrarModal} onSaved={refrescar} />}
      {modal === "autoconsumo" && <AutoconsumoModal onClose={cerrarModal} onSaved={refrescar} />}
      {modal === "costos" && settingsActuales && (
        <CompletarCostosModal
          settings={settingsActuales}
          puedeMargen={esAdministrador}
          puedeCostos={puedeInventario}
          onClose={cerrarModal}
          onSaved={refrescar}
        />
      )}
    </PageShell>
  );
}

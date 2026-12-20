"use client";

import { Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import PageShell from "../components/PageShell";
import ProductForm, { type Producto } from "../components/ProductForm";
import { supabase, getEmpresaIdActiva } from "../lib/auth";
import { soportaCamara } from "../lib/barcode-camera";
import { olvidarProductoLocal } from "../lib/offline/catalog";
import { normalizarCodigoBarras } from "../lib/productos";
import { formatCOP } from "../lib/data-model";
import { useRolSesion } from "../lib/useRol";
import {
  guardarPermitirStockNegativo,
  sincronizarPermitirStockNegativo,
  usePermitirStockNegativo,
} from "../lib/stock-negativo";

/**
 * Gestión de inventario y catálogo (inspirado en Eleventa).
 *
 * Fuente de verdad: tabla `public.productos` (aislada por RLS = mi_empresa()).
 * - Tabla con búsqueda en tiempo real por `codigo_barras` o `descripcion`.
 * - Alta/edición vía <ProductForm> en un modal (mismo patrón que el POS).
 * - "Stock bajo" se calcula con la columna real `stock_minimo`.
 */

/**
 * Visor de cámara para buscar por código de barras, el MISMO que usan el POS y
 * el alta de productos. Se carga con `ssr: false` porque toca
 * `navigator.mediaDevices` nada más montar, y de forma diferida para que el
 * decodificador no entre en el bundle inicial de esta página.
 */
const CameraScanner = dynamic(() => import("../components/CameraScanner"), { ssr: false });

/** `useSyncExternalStore` sin suscripción: la capacidad no cambia en caliente. */
const SIN_SUSCRIPCION = () => () => {};

/** Fila de la tabla: producto + nombre del departamento embebido por PostgREST. */
type ProductoRow = Producto & { departamentos: { nombre: string } | null };

const SELECT =
  "id, codigo_barras, descripcion, tipo, precio_costo, margen_ganancia, precio_venta, precio_mayoreo, departamento_id, stock_actual, stock_minimo, stock_maximo, departamentos(nombre)";

/**
 * Filas por petición al traer el catálogo.
 *
 * La búsqueda de esta vista filtra en MEMORIA, así que solo encuentra lo que se
 * haya descargado: si la consulta se queda en la primera página, un producto
 * ACTIVO que esté más allá "no existe" para el buscador aunque la validación del
 * alta —que pregunta al servidor— sí lo vea. Esa era la discrepancia. PostgREST
 * limita cada respuesta (1000 filas por defecto), de modo que el catálogo se pide
 * por páginas hasta agotarlo.
 */
const PAGINA = 1000;

export default function InventarioPage() {
  const [productos, setProductos] = useState<ProductoRow[]>([]);
  const [busqueda, setBusqueda] = useState("");
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Modal: null = cerrado; "nuevo" = alta; objeto = edición de esa fila.
  const [modal, setModal] = useState<"nuevo" | ProductoRow | null>(null);
  // Visor de cámara del buscador (escaneo desde móvil/tablet, sin lector físico).
  const [camaraAbierta, setCamaraAbierta] = useState(false);

  /**
   * ¿Pintamos el botón de cámara junto al buscador? Es una capacidad del
   * NAVEGADOR (HTTPS + `getUserMedia`), que el servidor no puede conocer.
   * `useSyncExternalStore` la lee sin romper la hidratación: el servidor
   * renderiza `false` (sin botón) y el cliente lo recalcula al montar.
   */
  const camaraDisponible = useSyncExternalStore(SIN_SUSCRIPCION, soportaCamara, () => false);

  /**
   * "Permitir venta sin stock (negativo)": ajuste de la EMPRESA
   * (`empresas.permitir_stock_negativo`). Solo el administrador lo cambia (lo
   * impone la RPC); el resto lo ve en solo lectura.
   */
  const permitirNegativo = usePermitirStockNegativo();
  const { esAdministrador } = useRolSesion();
  const [guardandoAjuste, setGuardandoAjuste] = useState(false);

  useEffect(() => {
    void sincronizarPermitirStockNegativo();
  }, []);

  const alternarNegativo = useCallback(async () => {
    setGuardandoAjuste(true);
    try {
      await guardarPermitirStockNegativo(!permitirNegativo);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo guardar el ajuste.");
    } finally {
      setGuardandoAjuste(false);
    }
  }, [permitirNegativo]);

  // Carga (o recarga) el catálogo completo. RLS ya lo aísla por empresa.
  const cargar = useCallback(async () => {
    setCargando(true);
    // Defensa en profundidad: además de RLS, filtramos explícitamente por la
    // empresa de la sesión viva. Sin empresa resuelta no se consulta y la tabla
    // queda vacía (nunca se muestran productos de otra empresa).
    const empresaId = await getEmpresaIdActiva();
    if (!empresaId) {
      setProductos([]);
      setError(null);
      setCargando(false);
      return;
    }
    // Catálogo COMPLETO, por páginas: el buscador filtra en memoria, así que
    // cualquier fila que no se descargue aquí es invisible para él.
    const filas: ProductoRow[] = [];
    for (let desde = 0; ; desde += PAGINA) {
      const { data, error } = await supabase
        .from("productos")
        .select("*")
        .eq("empresa_id", empresaId)
        // Solo el catálogo VIVO: las filas archivadas (`deleted_at` con valor) no
        // se listan ni cuentan en las métricas. Mismo predicado que el índice
        // único parcial, así que lo que se ve aquí es lo que ocupa un código.
        .is("deleted_at", null)
        // `id` como desempate: sin él, dos productos con la misma descripción
        // pueden colarse o repetirse en el corte entre páginas.
        .order("descripcion", { ascending: true })
        .order("id", { ascending: true })
        .range(desde, desde + PAGINA - 1);

      if (error) {
        console.error("[Inventario] No se pudo cargar el catálogo:", error);
        setError("No se pudieron cargar los productos.");
        setCargando(false);
        return;
      }

      const lote = (data ?? []) as unknown as ProductoRow[];
      filas.push(...lote);
      if (lote.length < PAGINA) break; // última página
    }

    setError(null);
    setProductos(filas);
    setCargando(false);
  }, []);

  useEffect(() => {
    cargar();
  }, [cargar]);

  /**
   * Saca un producto del catálogo mediante BORRADO LÓGICO (`deleted_at`), no con
   * DELETE: la fila la siguen referenciando las ventas y compras ya registradas,
   * así que borrarla de verdad rompería el histórico (o chocaría contra la FK).
   *
   * Archivarla la retira de todas las lecturas de la app y libera su
   * (empresa_id, codigo_barras) para un alta nueva, porque la unicidad es un
   * índice PARCIAL sobre las filas vivas (`2026-11-soft-delete-productos.sql`).
   *
   * RLS acota el UPDATE a la empresa del usuario; `deleted_at is null` lo hace
   * idempotente (no re-archiva ni pisa la fecha de un archivado previo).
   */
  const borrar = useCallback(
    async (p: ProductoRow) => {
      if (
        !confirm(
          `¿Quitar "${p.descripcion}" del catálogo?\n\n` +
            "Se archiva: deja de aparecer en el inventario y en el POS, pero las " +
            "ventas ya registradas conservan su historial y su código de barras " +
            "queda libre para otro producto.",
        )
      )
        return;

      const { data, error } = await supabase
        .from("productos")
        .update({ deleted_at: new Date().toISOString() })
        .eq("id", p.id)
        .is("deleted_at", null)
        .select("id")
        .maybeSingle();

      if (error) {
        console.error("[Inventario] No se pudo archivar el producto:", error);
        setError(`No se pudo eliminar: ${error.message}`);
        return;
      }
      // Sin error y sin fila = el UPDATE no alcanzó nada: ya estaba archivado o
      // RLS lo dejó fuera. Recargamos para que la tabla refleje la realidad.
      if (!data) {
        console.warn("[Inventario] El producto ya estaba archivado o no es de esta empresa:", p.id);
      }
      // El espejo de Dexie no guarda `deleted_at`: si no lo borramos aquí, la
      // copia local sobrevive al archivado y el POS —o la validación del alta
      // cuando cae al fallback— lo sigue dando por existente.
      void olvidarProductoLocal({ id: p.id, codigo: p.codigo_barras }).catch(() => {});
      setError(null);
      cargar();
    },
    [cargar],
  );

  /**
   * Búsqueda en tiempo real por código de barras o descripción.
   *
   * Los DOS lados van normalizados: el término tecleado y el código guardado. Un
   * producto cuya fila tenga " 7702412100110" (pegado desde Excel, lector mal
   * configurado) se encuentra igual tecleando "7702412100110", que es lo que
   * manda el lector. Mientras esté ACTIVO —y todas las páginas del catálogo vivo
   * están cargadas— aparece sin excepción.
   */
  const filtrados = useMemo(() => {
    const q = (normalizarCodigoBarras(busqueda) ?? "").toLowerCase();
    if (!q) return productos;
    return productos.filter(
      (p) =>
        p.descripcion.toLowerCase().includes(q) ||
        (normalizarCodigoBarras(p.codigo_barras) ?? "").toLowerCase().includes(q),
    );
  }, [productos, busqueda]);

  // Métricas rápidas del catálogo (calculadas sobre las filas reales).
  const totalUnidades = productos.reduce((s, p) => s + p.stock_actual, 0);
  const stockBajo = productos.filter(
    (p) => p.stock_actual < 0 || p.stock_actual <= p.stock_minimo,
  ).length;
  const valorInventario = productos.reduce((s, p) => s + p.stock_actual * p.precio_venta, 0);

  // Tras guardar en el modal, recargamos el catálogo y lo cerramos.
  const onSaved = useCallback(() => {
    setModal(null);
    cargar();
  }, [cargar]);

  /**
   * Código leído por la cámara: va al MISMO buscador que se teclea, así que la
   * tabla se filtra sola y deja a la vista la referencia exacta. No consulta
   * nada: el catálogo ya está en memoria y acotado a la empresa por RLS.
   */
  const onCodigoCamara = useCallback((codigo: string) => {
    setCamaraAbierta(false);
    setBusqueda(normalizarCodigoBarras(codigo) ?? "");
  }, []);

  /**
   * Abre un producto CONCRETO en el modal de edición. Lo dispara el aviso de
   * código duplicado del formulario ("Ver/Editar …") para ir directo al producto
   * que ocupa el código y poder cambiárselo o archivarlo.
   *
   * Si la fila no está en memoria (el aviso lo resolvió el servidor), se pide por
   * id acotando por empresa, igual que el resto de lecturas de la vista.
   */
  const abrirProducto = useCallback(
    async (id: string | number) => {
      const enMemoria = productos.find((p) => String(p.id) === String(id));
      if (enMemoria) {
        setModal(enMemoria);
        return;
      }
      const empresaId = await getEmpresaIdActiva();
      if (!empresaId) return;
      const { data, error } = await supabase
        .from("productos")
        .select("*")
        .eq("id", id)
        .eq("empresa_id", empresaId)
        .maybeSingle();
      if (error || !data) {
        console.warn("[Inventario] No se pudo abrir el producto en conflicto:", error?.message);
        setError("No se pudo abrir ese producto. Búscalo en la lista para editarlo.");
        return;
      }
      setModal(data as unknown as ProductoRow);
    },
    [productos],
  );

  return (
    <PageShell
      title="Inventario"
      subtitle="Catálogo de productos · precios y existencias"
      action={
        <button
          type="button"
          onClick={() => setModal("nuevo")}
          className="flex h-9 items-center gap-1.5 rounded-lg bg-gradient-to-r from-violet-500 to-fuchsia-600 px-3.5 text-sm font-semibold text-white shadow-lg shadow-violet-500/30 transition-all active:scale-[0.98]"
        >
          <span className="text-base">＋</span> Agregar producto
        </button>
      }
    >
      {error && (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300"
        >
          {error}
        </div>
      )}

      {/* Resumen rápido */}
      <section className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {[
          { label: "Referencias", value: String(productos.length) },
          { label: "Unidades en stock", value: totalUnidades.toLocaleString("es-CO") },
          { label: "Alertas de stock bajo", value: String(stockBajo) },
          { label: "Valor del inventario", value: formatCOP(valorInventario) },
        ].map((c) => (
          <div
            key={c.label}
            className="relative overflow-hidden rounded-xl border border-violet-500/15 bg-zinc-900/50 p-5"
          >
            <div className="glow-orb pointer-events-none absolute -right-14 -top-14 h-36 w-36 [--glow:rgba(124,58,237,0.1)]" />
            <p className="relative text-xs font-medium text-zinc-400">{c.label}</p>
            <p className="relative mt-2 text-2xl font-semibold tracking-tight text-zinc-50">{c.value}</p>
          </div>
        ))}
      </section>

      {/* Buscador en tiempo real. Dos vías al mismo filtro: tecleado (o lector
          USB, que teclea) y cámara (botón 📷, solo si el navegador puede abrirla). */}
      <div className="mb-4 flex gap-2">
        <div className="relative min-w-0 flex-1">
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500">
            <Search className="h-5 w-5" aria-hidden />
          </span>
          <input
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            placeholder="Buscar por código de barras o descripción…"
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 py-3 pl-11 pr-10 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
          />
          {busqueda && (
            <button
              type="button"
              onClick={() => setBusqueda("")}
              aria-label="Limpiar la búsqueda"
              className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          )}
        </div>
        {camaraDisponible && (
          <button
            type="button"
            onClick={() => setCamaraAbierta(true)}
            title="Escanear con la cámara del dispositivo"
            aria-label="Buscar escaneando el código de barras con la cámara"
            className="flex w-14 shrink-0 items-center justify-center rounded-lg border border-violet-500/40 bg-violet-500/10 text-violet-300 transition-colors hover:bg-violet-500/20 active:scale-[0.97]"
          >
            <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
              <circle cx="12" cy="13" r="4" />
            </svg>
          </button>
        )}
      </div>

      {/* Ajuste de la empresa: venta sin stock */}
      <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-950 px-4 py-3">
        <div className="min-w-0">
          <p id="inv-stock-negativo" className="text-sm font-medium text-zinc-100">
            Permitir venta sin stock (negativo)
          </p>
          <p className="text-xs text-zinc-500">
            {esAdministrador
              ? "El POS podrá facturar productos en 0 o negativo; el stock queda en negativo hasta reponer."
              : "Solo el administrador puede cambiar este ajuste."}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={permitirNegativo}
          aria-labelledby="inv-stock-negativo"
          onClick={alternarNegativo}
          disabled={!esAdministrador || guardandoAjuste}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            permitirNegativo ? "bg-violet-500" : "bg-zinc-700"
          }`}
        >
          <span
            className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
              permitirNegativo ? "translate-x-5" : "translate-x-0.5"
            }`}
          />
        </button>
      </div>

      {/* Tabla de productos */}
      <div className="overflow-x-auto rounded-xl border border-violet-500/15 bg-zinc-900/50">
        <table className="w-full min-w-[720px] text-left text-sm">
          <thead className="border-b border-zinc-800 text-xs uppercase tracking-wide text-zinc-500">
            <tr>
              <th className="px-4 py-3 font-medium">Descripción</th>
              <th className="px-4 py-3 font-medium">Código</th>
              <th className="px-4 py-3 font-medium">Departamento</th>
              <th className="px-4 py-3 text-right font-medium">Precio venta</th>
              <th className="px-4 py-3 text-right font-medium">Stock</th>
              <th className="px-4 py-3 text-right font-medium">Acciones</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800/70">
            {cargando ? (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-zinc-500">
                  Cargando catálogo…
                </td>
              </tr>
            ) : filtrados.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-zinc-500">
                  {busqueda
                    ? `Sin resultados para "${busqueda}".`
                    : "No hay productos. Agrega el primero con el botón de arriba."}
                </td>
              </tr>
            ) : (
              filtrados.map((p) => {
                const negativo = p.stock_actual < 0;
                const bajo = negativo || p.stock_actual <= p.stock_minimo;
                return (
                  <tr key={p.id} className="transition-colors hover:bg-zinc-800/30">
                    <td className="px-4 py-3 font-medium text-zinc-100">{p.descripcion}</td>
                    <td className="px-4 py-3 font-mono text-xs text-violet-300">
                      {p.codigo_barras ?? "—"}
                    </td>
                    <td className="px-4 py-3 text-zinc-400">{p.departamentos?.nombre ?? "—"}</td>
                    <td className="px-4 py-3 text-right font-semibold text-violet-300 tabular-nums">
                      {formatCOP(p.precio_venta)}
                    </td>
                    <td
                      className={`px-4 py-3 text-right tabular-nums ${
                        bajo ? "font-semibold text-red-400" : "text-zinc-300"
                      }`}
                    >
                      {p.stock_actual}
                      {negativo ? (
                        <span className="ml-1 text-[10px]">und</span>
                      ) : (
                        bajo && <span className="ml-1 text-[10px] uppercase">bajo</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setModal(p)}
                          className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-300 transition-colors hover:border-violet-500/50 hover:bg-violet-500/10 hover:text-violet-200"
                        >
                          Editar
                        </button>
                        <button
                          type="button"
                          onClick={() => borrar(p)}
                          className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:border-red-500/50 hover:bg-red-500/10 hover:text-red-300"
                        >
                          Eliminar
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Visor de cámara a pantalla completa. Se monta solo al pulsar el botón
          (ahí se descarga el decodificador) y se cierra tras la primera lectura,
          dejando el código en el buscador. */}
      {camaraAbierta && (
        <CameraScanner
          titulo="Buscar por código de barras"
          onDetectado={onCodigoCamara}
          onCerrar={() => setCamaraAbierta(false)}
        />
      )}

      {/* Modal de alta/edición */}
      {modal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="inv-modal-titulo"
          onClick={() => setModal(null)}
        >
          <div
            className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-violet-500/25 bg-zinc-900 p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="inv-modal-titulo" className="mb-4 text-base font-semibold text-zinc-100">
              {modal === "nuevo" ? "Nuevo producto" : "Editar producto"}
            </h3>
            <ProductForm
              producto={modal === "nuevo" ? undefined : modal}
              onSaved={onSaved}
              onCancel={() => setModal(null)}
              onEditarProducto={abrirProducto}
            />
          </div>
        </div>
      )}
    </PageShell>
  );
}
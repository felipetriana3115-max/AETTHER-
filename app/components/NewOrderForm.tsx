"use client";

import { Camera } from "lucide-react";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { NewPurchase } from "./DashboardProvider";
import type { PurchaseStatus } from "../lib/data-model";
import { fetchCatalogoProductos, type ProductoCatalogo } from "../lib/resumen";
import { normalizarCodigoBarras } from "../lib/codigo-barras";
import { soportaCamara } from "../lib/barcode-camera";

// Mismo lector por cámara que usan el POS y el Inventario (solo en el navegador).
const CameraScanner = dynamic(() => import("./CameraScanner"), { ssr: false });

const NEW_SUPPLIER = "__new__";
/** Valor de `productChoice` que activa el alta de un insumo fuera del catálogo. */
const NEW_PRODUCT = "__new_product__";
/** Máximo de coincidencias visibles en el buscador. */
const MAX_RESULTADOS = 8;

const STATUS_OPTIONS: PurchaseStatus[] = ["Pendiente", "Recibido", "Cancelado"];

const SIN_SUSCRIPCION = () => () => {};

const INPUT =
  "w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 outline-none transition-colors focus:border-violet-500/60 focus:ring-1 focus:ring-violet-500/40";

/** Minúsculas y sin tildes, para buscar "cafe" y encontrar "Café". */
function normalizarTexto(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
}

type Props = {
  open: boolean;
  /** Proveedores existentes para poblar el <select> (se deriva de las órdenes). */
  suppliers: string[];
  onClose: () => void;
  /** Persiste la nueva orden (y, si nace "Recibido", impacta el inventario). */
  onSubmit: (order: NewPurchase) => void | Promise<void>;
};

/**
 * Modal para crear una orden de compra. Mantiene su propio estado de formulario
 * (proveedor, producto, unidades, costo) y delega la persistencia en `onSubmit`.
 *
 * El producto se busca EN VIVO en el catálogo (`productos`, aislado por RLS) por
 * nombre o código, tecleando, con un lector USB (Enter) o con la cámara. Si no
 * existe, "+ Nuevo producto…" permite darlo de alta al recibir la orden. El
 * vínculo (`productoId`/`codigoBarras`) viaja en la orden para que el stock
 * impacte al producto correcto.
 */
export default function NewOrderForm({ open, suppliers, onClose, onSubmit }: Props) {
  // Si aún no hay proveedores, arranca en modo "nuevo proveedor".
  const [supplierChoice, setSupplierChoice] = useState(NEW_SUPPLIER);
  const [newSupplier, setNewSupplier] = useState("");
  // Producto: id de un producto del catálogo, NEW_PRODUCT para alta, "" = sin elegir.
  const [productChoice, setProductChoice] = useState("");
  const [newProduct, setNewProduct] = useState("");
  const [barcode, setBarcode] = useState("");
  const [catalog, setCatalog] = useState<ProductoCatalogo[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [resultsOpen, setResultsOpen] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [units, setUnits] = useState("");
  const [cost, setCost] = useState("");
  const [status, setStatus] = useState<PurchaseStatus>("Pendiente");
  const [eta, setEta] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const firstFieldRef = useRef<HTMLSelectElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const camaraDisponible = useSyncExternalStore(SIN_SUSCRIPCION, soportaCamara, () => false);

  // Reinicia el formulario y enfoca el primer campo cada vez que se abre.
  useEffect(() => {
    if (!open) return;
    setSupplierChoice(suppliers.length ? suppliers[0] : NEW_SUPPLIER);
    setNewSupplier("");
    setProductChoice("");
    setNewProduct("");
    setBarcode("");
    setQuery("");
    setResultsOpen(false);
    setScannerOpen(false);
    setUnits("");
    setCost("");
    setStatus("Pendiente");
    setEta("");
    setError(null);
    setSaving(false);
    firstFieldRef.current?.focus();
  }, [open, suppliers]);

  // Carga el catálogo (aislado por RLS) al abrir.
  useEffect(() => {
    if (!open) return;
    let activo = true;
    setCatalogLoading(true);
    (async () => {
      const items = await fetchCatalogoProductos();
      if (!activo) return;
      setCatalog(items);
      setCatalogLoading(false);
    })();
    return () => {
      activo = false;
    };
  }, [open]);

  // Cierre con la tecla Escape (si el escáner está abierto, él gestiona su cierre).
  useEffect(() => {
    if (!open || scannerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, scannerOpen]);

  const usingNewSupplier = supplierChoice === NEW_SUPPLIER;
  const usingNewProduct = productChoice === NEW_PRODUCT;

  const selectedProduct = useMemo(
    () =>
      !productChoice || usingNewProduct
        ? null
        : catalog.find((p) => String(p.id) === productChoice) ?? null,
    [usingNewProduct, catalog, productChoice],
  );

  // Índice normalizado del catálogo (se recalcula solo cuando cambia el catálogo).
  const indice = useMemo(
    () =>
      catalog.map((p) => ({
        p,
        nombre: normalizarTexto(p.descripcion),
        codigo: normalizarTexto(p.codigo_barras ?? ""),
      })),
    [catalog],
  );

  const results = useMemo(() => {
    const q = normalizarTexto(query);
    if (!q) return [];
    const exactos: ProductoCatalogo[] = [];
    const resto: ProductoCatalogo[] = [];
    for (const { p, nombre, codigo } of indice) {
      if (codigo && codigo === q) exactos.push(p);
      else if (nombre.includes(q) || (codigo && codigo.includes(q))) resto.push(p);
      if (exactos.length + resto.length >= MAX_RESULTADOS * 4) break;
    }
    return exactos.concat(resto).slice(0, MAX_RESULTADOS);
  }, [query, indice]);

  // Al elegir un producto del catálogo, prellenamos el costo con su costo
  // unitario conocido × unidades (si aún no se ha escrito uno).
  const selectProduct = useCallback(
    (prod: ProductoCatalogo) => {
      setProductChoice(String(prod.id));
      setQuery("");
      setResultsOpen(false);
      setError(null);
      if (prod.precio_costo > 0) {
        setCost((c) => {
          if (c.trim()) return c;
          const u = Number.parseInt(units, 10);
          return String(Number.isFinite(u) && u > 0 ? prod.precio_costo * u : prod.precio_costo);
        });
      }
    },
    [units],
  );

  const startNewProduct = useCallback((nombre: string, codigo: string) => {
    setProductChoice(NEW_PRODUCT);
    setNewProduct(nombre);
    setBarcode(codigo);
    setQuery("");
    setResultsOpen(false);
  }, []);

  const clearProduct = useCallback(() => {
    setProductChoice("");
    setNewProduct("");
    setBarcode("");
    setQuery("");
    // Devuelve el foco al buscador tras re-renderizar.
    setTimeout(() => searchRef.current?.focus(), 0);
  }, []);

  /** Busca un código exacto (escáner USB/cámara); si no existe, propone el alta. */
  const resolverCodigo = useCallback(
    (raw: string) => {
      const codigo = normalizarCodigoBarras(raw);
      if (!codigo) return;
      const q = normalizarTexto(codigo);
      const hit = catalog.find((p) => normalizarTexto(p.codigo_barras ?? "") === q);
      if (hit) {
        selectProduct(hit);
      } else {
        startNewProduct("", codigo);
        setError(`El código ${codigo} no está en el catálogo: escribe el nombre para darlo de alta.`);
      }
    },
    [catalog, selectProduct, startNewProduct],
  );

  const onSearchKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key !== "Enter") return;
      // Enter nunca envía el formulario desde el buscador (los lectores USB lo mandan).
      e.preventDefault();
      const q = query.trim();
      if (!q) return;
      const exacto = catalog.find(
        (p) => normalizarTexto(p.codigo_barras ?? "") === normalizarTexto(q),
      );
      if (exacto) selectProduct(exacto);
      else if (results.length === 1) selectProduct(results[0]);
      else if (results.length === 0 && /^\d{4,}$/.test(q)) resolverCodigo(q);
    },
    [query, catalog, results, selectProduct, resolverCodigo],
  );

  const onCodigoCamara = useCallback(
    (codigo: string) => {
      setScannerOpen(false);
      resolverCodigo(codigo);
    },
    [resolverCodigo],
  );

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (saving) return;

      const supplier = (usingNewSupplier ? newSupplier : supplierChoice).trim();
      // La descripción sale del producto elegido o del alta manual.
      const descripcion = (usingNewProduct ? newProduct : selectedProduct?.descripcion ?? "").trim();

      if (!supplier) {
        setError("Indica el proveedor.");
        return;
      }
      if (!descripcion) {
        setError("Busca un producto del catálogo o elige “+ Nuevo producto…” y escribe su nombre.");
        return;
      }

      const unitsNum = Number.parseInt(units, 10);
      const costNum = Number.parseFloat(cost);

      if (!Number.isFinite(unitsNum) || unitsNum <= 0) {
        setError("Las unidades deben ser un número mayor que 0.");
        return;
      }
      if (!Number.isFinite(costNum) || costNum < 0) {
        setError("El costo debe ser un número válido.");
        return;
      }

      // Mapeo del vínculo con el catálogo: id + código de barras (real) si es un
      // producto existente; para uno nuevo, el código de barras es el que se teclee.
      const productoId = usingNewProduct ? null : selectedProduct?.id ?? null;
      const codigoBarras = usingNewProduct
        ? normalizarCodigoBarras(barcode)
        : selectedProduct?.codigo_barras ?? null;

      setSaving(true);
      try {
        await onSubmit({
          supplier,
          items: descripcion,
          units: unitsNum,
          cost: costNum,
          eta: eta.trim() || "Por definir",
          status,
          productoId,
          codigoBarras,
        });
      } finally {
        setSaving(false);
      }
      onClose();
    },
    [
      saving,
      usingNewSupplier,
      newSupplier,
      supplierChoice,
      usingNewProduct,
      newProduct,
      selectedProduct,
      barcode,
      units,
      cost,
      eta,
      status,
      onSubmit,
      onClose,
    ],
  );

  if (!open) return null;

  const showSearch = !selectedProduct && !usingNewProduct;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-order-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Panel */}
      <div className="relative flex max-h-full w-full max-w-md flex-col overflow-hidden rounded-xl border border-violet-500/30 bg-zinc-950 shadow-2xl shadow-violet-950/50 ring-1 ring-violet-500/10">
        <div className="glow-orb pointer-events-none absolute -right-24 -top-24 h-64 w-64 [--glow:rgba(192,38,211,0.1)]" />

        <div className="relative flex items-center justify-between border-b border-zinc-800 p-5">
          <div>
            <h3 id="new-order-title" className="text-sm font-semibold text-zinc-100">
              Nueva orden de compra
            </h3>
            <p className="mt-0.5 text-xs text-zinc-500">Registra un pedido a un proveedor</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="rounded-md p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="relative space-y-4 overflow-y-auto p-5">
          {/* Proveedor */}
          <div className="space-y-1.5">
            <label htmlFor="no-supplier" className="block text-xs font-medium text-zinc-400">
              Proveedor
            </label>
            <select
              id="no-supplier"
              ref={firstFieldRef}
              value={supplierChoice}
              onChange={(e) => setSupplierChoice(e.target.value)}
              className={INPUT}
            >
              {suppliers.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
              <option value={NEW_SUPPLIER}>+ Nuevo proveedor…</option>
            </select>
            {usingNewSupplier && (
              <input
                type="text"
                value={newSupplier}
                onChange={(e) => setNewSupplier(e.target.value)}
                placeholder="Nombre del proveedor"
                autoFocus={suppliers.length > 0}
                className={`mt-1.5 ${INPUT}`}
              />
            )}
          </div>

          {/* Producto (buscador en vivo sobre el catálogo de inventario) */}
          <div className="space-y-1.5">
            <label htmlFor="no-product-search" className="block text-xs font-medium text-zinc-400">
              Producto
            </label>

            {showSearch && (
              <>
                <div className="flex gap-2">
                  <div className="relative min-w-0 flex-1">
                    <svg className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <circle cx="11" cy="11" r="8" />
                      <path d="m21 21-4.3-4.3" />
                    </svg>
                    <input
                      id="no-product-search"
                      ref={searchRef}
                      type="search"
                      autoComplete="off"
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setResultsOpen(true);
                      }}
                      onFocus={() => setResultsOpen(true)}
                      onBlur={() => setTimeout(() => setResultsOpen(false), 150)}
                      onKeyDown={onSearchKeyDown}
                      placeholder={catalogLoading ? "Cargando catálogo…" : "Buscar por nombre o código…"}
                      className={`${INPUT} pl-9`}
                    />
                  </div>
                  {camaraDisponible && (
                    <button
                      type="button"
                      onClick={() => setScannerOpen(true)}
                      title="Escanear con la cámara"
                      aria-label="Escanear el código de barras con la cámara"
                      className="flex w-11 shrink-0 items-center justify-center rounded-lg border border-violet-500/40 bg-violet-500/10 text-violet-300 transition-colors hover:bg-violet-500/20 active:scale-[0.97]"
                    >
                      <Camera className="h-5 w-5" aria-hidden />
                    </button>
                  )}
                </div>

                {resultsOpen && query.trim() && (
                  <ul
                    role="listbox"
                    className="max-h-56 overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 py-1 text-sm shadow-xl"
                  >
                    {results.map((p) => (
                      <li key={p.id}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={false}
                          // onMouseDown para que el blur del input no cierre la lista antes del clic.
                          onMouseDown={(e) => {
                            e.preventDefault();
                            selectProduct(p);
                          }}
                          className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors hover:bg-violet-500/10"
                        >
                          <span className="min-w-0 truncate text-zinc-100">{p.descripcion}</span>
                          <span className="shrink-0 font-mono text-xs text-zinc-500">
                            {p.codigo_barras ?? "sin código"}
                          </span>
                        </button>
                      </li>
                    ))}
                    {results.length === 0 && !catalogLoading && (
                      <li className="px-3 py-2 text-xs text-zinc-500">Sin coincidencias en el catálogo.</li>
                    )}
                    <li className="border-t border-zinc-800">
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          const q = query.trim();
                          if (/^\d{4,}$/.test(q)) startNewProduct("", q);
                          else startNewProduct(q, "");
                        }}
                        className="w-full px-3 py-2 text-left text-xs font-medium text-violet-300 transition-colors hover:bg-violet-500/10"
                      >
                        + Nuevo producto “{query.trim()}”
                      </button>
                    </li>
                  </ul>
                )}

                <button
                  type="button"
                  onClick={() => startNewProduct("", "")}
                  className="text-xs font-medium text-violet-300 hover:text-violet-200"
                >
                  + Nuevo producto…
                </button>
              </>
            )}

            {selectedProduct && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-violet-500/30 bg-violet-500/10 px-3 py-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-zinc-100">{selectedProduct.descripcion}</p>
                  <p className="mt-0.5 text-xs text-zinc-500">
                    Ref.:{" "}
                    <span className="font-mono text-violet-300">
                      {selectedProduct.codigo_barras ?? "sin código"}
                    </span>{" "}
                    · el stock se sumará a este producto al recibir.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={clearProduct}
                  className="shrink-0 rounded-md px-2 py-1 text-xs text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                >
                  Cambiar
                </button>
              </div>
            )}

            {usingNewProduct && (
              <div className="space-y-1.5">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    type="text"
                    value={newProduct}
                    onChange={(e) => setNewProduct(e.target.value)}
                    placeholder="Nombre del producto"
                    autoFocus
                    className={INPUT}
                  />
                  <input
                    type="text"
                    inputMode="numeric"
                    value={barcode}
                    onChange={(e) => setBarcode(e.target.value)}
                    placeholder="Código de barras (opcional)"
                    className={INPUT}
                  />
                </div>
                <button
                  type="button"
                  onClick={clearProduct}
                  className="text-xs text-zinc-400 hover:text-zinc-200"
                >
                  ← Buscar en el catálogo
                </button>
              </div>
            )}
          </div>

          {/* Unidades + Costo */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="no-units" className="block text-xs font-medium text-zinc-400">
                Unidades
              </label>
              <input
                id="no-units"
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={units}
                onChange={(e) => setUnits(e.target.value)}
                placeholder="0"
                className={`${INPUT} tabular-nums`}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="no-cost" className="block text-xs font-medium text-zinc-400">
                Costo total (COP)
              </label>
              <input
                id="no-cost"
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                value={cost}
                onChange={(e) => setCost(e.target.value)}
                placeholder="0"
                className={`${INPUT} tabular-nums`}
              />
            </div>
          </div>

          {/* Entrega + Estado */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="no-eta" className="block text-xs font-medium text-zinc-400">
                Entrega <span className="text-zinc-600">(opcional)</span>
              </label>
              <input
                id="no-eta"
                type="date"
                value={eta}
                onChange={(e) => setEta(e.target.value)}
                className={`${INPUT} [color-scheme:dark]`}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="no-status" className="block text-xs font-medium text-zinc-400">
                Estado
              </label>
              <select
                id="no-status"
                value={status}
                onChange={(e) => setStatus(e.target.value as PurchaseStatus)}
                className={INPUT}
              >
                {STATUS_OPTIONS.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {status === "Recibido" && (
            <p className="rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
              Al guardar, las unidades se suman al inventario y se actualiza el costo del producto.
            </p>
          )}

          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <path d="M12 8v4" />
                <path d="M12 16h.01" />
              </svg>
              <span>{error}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 rounded-lg border border-violet-500/30 bg-violet-600/20 px-3 py-2 text-xs font-medium text-violet-100 shadow-[0_0_20px_-8px_rgba(139,92,246,0.7)] transition-colors hover:bg-violet-600/30 disabled:opacity-60"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 5v14" />
                <path d="M5 12h14" />
              </svg>
              {saving ? "Guardando…" : "Guardar orden"}
            </button>
          </div>
        </form>
      </div>

      {scannerOpen && (
        <CameraScanner
          titulo="Buscar producto por código"
          onDetectado={onCodigoCamara}
          onCerrar={() => setScannerOpen(false)}
        />
      )}
    </div>
  );
}

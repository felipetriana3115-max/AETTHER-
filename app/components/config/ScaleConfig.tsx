"use client";

import { useState } from "react";
import { useDashboard } from "../DashboardProvider";
import {
  isWebSerialSupported,
  SCALE_BAUD_RATES,
  type ScaleConnection,
  type ScaleSettings,
  type WeightUnit,
} from "../../lib/devices";
import { pairScale, readScaleOnce, type ScaleReading } from "../../lib/scale";
import { PrimaryButton, SecondaryButton, SelectField, TextField, ToggleRow } from "./primitives";

type Props = {
  settings: ScaleSettings;
  onPatch: (changes: Partial<ScaleSettings>) => void;
  /** Guarda en el acto; `false` si el navegador no pudo persistirlo. */
  onSave: (changes: Partial<ScaleSettings>) => boolean;
};

/** Factor tecleado (admite coma decimal), o null si no es un número positivo. */
function parseFactor(text: string): number | null {
  const n = Number(text.trim().replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export default function ScaleConfig({ settings, onPatch, onSave }: Props) {
  const { showToast } = useDashboard();
  const serialSupported = isWebSerialSupported();
  const isSerial = settings.connection === "serial";

  // Borrador de texto: "0." o "0.00" son pasos intermedios para llegar a 0.001.
  const [factorText, setFactorText] = useState(String(settings.factor));
  const factor = parseFactor(factorText);

  const [reading, setReading] = useState<ScaleReading | null>(null);
  const [testing, setTesting] = useState(false);

  const handleSave = () => {
    // En manual el factor no se usa: un borrador inválido no impide guardar.
    const factorFinal = factor ?? (isSerial ? null : settings.factor);
    if (factorFinal === null) {
      showToast("Factor inválido", "Escribe un número mayor que cero, por ejemplo 0.001.");
      return;
    }
    if (onSave({ enabled: true, factor: factorFinal })) {
      showToast("Báscula guardada", "Quedó activa en este equipo.");
    } else {
      showToast("No se pudo guardar", "El navegador bloqueó el almacenamiento local de este equipo.");
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setReading(null);
    try {
      setReading(await readScaleOnce(settings));
    } catch (err) {
      showToast("Sin lectura", err instanceof Error ? err.message : "No se pudo leer la báscula.");
    } finally {
      setTesting(false);
    }
  };

  const handleConnectSerial = async () => {
    try {
      await pairScale();
      showToast("Báscula emparejada", "El puerto serial quedó autorizado para este navegador.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "No se pudo abrir el puerto serial.";
      if (!/cancel|no port selected|user gesture/i.test(msg)) showToast("Sin conexión", msg);
    }
  };

  return (
    <div className="space-y-6">
      <ToggleRow
        label="Báscula activa"
        description="Para productos vendidos por peso. Puede leerse por puerto serial o ingresarse a mano."
        checked={settings.enabled}
        onChange={(v) => onPatch({ enabled: v })}
      />

      <div className="grid gap-4 sm:grid-cols-2">
        <SelectField<ScaleConnection>
          id="scale-connection"
          label="Conexión"
          value={settings.connection}
          onChange={(v) => onPatch({ connection: v })}
          options={[
            { value: "manual", label: "Manual (ingresar peso)" },
            { value: "serial", label: "Serial / Web Serial" },
          ]}
        />
        <SelectField<WeightUnit>
          id="scale-unit"
          label="Unidad"
          value={settings.unit}
          onChange={(v) => onPatch({ unit: v })}
          options={[
            { value: "kg", label: "Kilogramos (kg)" },
            { value: "g", label: "Gramos (g)" },
            { value: "lb", label: "Libras (lb)" },
          ]}
        />
        <SelectField<number>
          id="scale-baud"
          label="Velocidad (baudios)"
          value={settings.baudRate}
          onChange={(v) => onPatch({ baudRate: v })}
          options={SCALE_BAUD_RATES.map((v) => ({ value: v, label: String(v) }))}
          disabled={!isSerial}
        />
        <TextField
          id="scale-factor"
          label="Factor de conversión"
          value={factorText}
          onChange={(v) => {
            setFactorText(v);
            const n = parseFactor(v);
            if (n !== null) onPatch({ factor: n });
          }}
          inputMode="decimal"
          disabled={!isSerial}
          hint={
            factor === null
              ? "Escribe un número mayor que cero, por ejemplo 0.001."
              : "Multiplicador aplicado a la lectura cruda (1 si la báscula ya entrega la unidad; 0.001 para pasar de g a kg)."
          }
        />
      </div>

      <div className="border-t border-zinc-800 pt-5">
        <ToggleRow
          label="Solo lecturas estables"
          description="Ignora el peso hasta que la báscula lo marque como estable."
          checked={settings.stableOnly}
          onChange={(v) => onPatch({ stableOnly: v })}
          disabled={!isSerial}
        />
      </div>

      {isSerial && (
        <div className="rounded-lg border border-zinc-800 bg-black/30 p-4">
          {serialSupported ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-zinc-400">Autoriza el puerto serial de la báscula para este navegador.</p>
              <div className="flex flex-wrap gap-2">
                <SecondaryButton onClick={handleConnectSerial} disabled={testing}>
                  Emparejar puerto serial
                </SecondaryButton>
                <SecondaryButton onClick={handleTest} disabled={testing || factor === null}>
                  {testing ? "Leyendo…" : "Probar lectura"}
                </SecondaryButton>
              </div>
              {reading && (
                <p role="status" className="w-full text-sm text-emerald-300">
                  {reading.weight} {reading.unit}
                  <span className="ml-2 font-mono text-[11px] text-zinc-500">Trama: {reading.raw}</span>
                </p>
              )}
            </div>
          ) : (
            <p className="text-xs text-amber-300/80">
              Este navegador no soporta Web Serial. Usa el modo “Manual” para ingresar el peso a mano.
            </p>
          )}
        </div>
      )}

      <div className="flex justify-end">
        <PrimaryButton onClick={handleSave}>
          {settings.enabled ? "Guardar" : "Guardar y activar"}
        </PrimaryButton>
      </div>
    </div>
  );
}

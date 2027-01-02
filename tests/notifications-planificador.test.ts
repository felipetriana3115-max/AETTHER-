import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { test } from "node:test";
import type { AgentInsight } from "../app/lib/notifications/engine";
import { debeMostrarse, momentoBogota, seleccionar, type Previa } from "../app/lib/notifications/planificador";
import { crearEnviador, esEndpointValido } from "../app/lib/notifications/web-push";

const HOY = "2027-01-15";

const insight = (o: Partial<AgentInsight> = {}): AgentInsight => ({
  id: "x", title: "t", message: "m", severity: "warning", category: "costos", actionType: "none",
  actionPayload: {}, createdAt: "", dedupeKey: "costos:estimados", severityScore: 40, repetirTrasDias: 7, ...o,
});
const previa = (fecha: string, o: Partial<Previa> = {}): Previa => ({
  dedupeKey: "costos:estimados", fecha, score: 40, huella: null, ...o,
});

test("las franjas usan la hora de Bogotá, no la UTC", () => {
  const m = (iso: string) => momentoBogota(new Date(iso));
  assert.deepEqual(m("2027-01-15T12:59:00Z"), { hoy: HOY, esManana: false, esCierre: false });
  assert.deepEqual(m("2027-01-15T13:00:00Z"), { hoy: HOY, esManana: true, esCierre: false });
  assert.deepEqual(m("2027-01-15T17:00:00Z"), { hoy: HOY, esManana: false, esCierre: false });
  // 8:30 p. m. del 15 en Bogotá ya es 16 en UTC.
  assert.deepEqual(m("2027-01-16T01:29:00Z"), { hoy: HOY, esManana: false, esCierre: false });
  assert.deepEqual(m("2027-01-16T01:30:00Z"), { hoy: HOY, esManana: false, esCierre: true });
  assert.equal(m("2027-01-16T05:00:00Z").hoy, "2027-01-16");
});

test("una alerta espera su plazo, salvo que empeore 50 %", () => {
  assert.equal(debeMostrarse(insight(), [], HOY), true);
  assert.equal(debeMostrarse(insight(), [previa("2027-01-09")], HOY), false);
  assert.equal(debeMostrarse(insight(), [previa("2027-01-08")], HOY), true);
  assert.equal(debeMostrarse(insight({ severityScore: 60 }), [previa("2027-01-14")], HOY), true);
  assert.equal(debeMostrarse(insight({ severityScore: 59 }), [previa("2027-01-14")], HOY), false);
  assert.equal(debeMostrarse(insight({ severityScore: 999 }), [previa(HOY)], HOY), false);
  // Manda la aparición más reciente, venga en el orden que venga.
  assert.equal(debeMostrarse(insight(), [previa("2027-01-14"), previa("2026-12-01")], HOY), false);
});

test("la misma lista de compras no se repite a diario", () => {
  const r = insight({ dedupeKey: "resumen:manana", repetirTrasDias: 1, actionPayload: { huella: "aa" } });
  const p = (fecha: string, huella: string) => previa(fecha, { dedupeKey: "resumen:manana", huella });
  assert.equal(debeMostrarse(r, [p("2027-01-14", "aa")], HOY), false);
  assert.equal(debeMostrarse(r, [p("2027-01-14", "bb")], HOY), true);
  assert.equal(debeMostrarse(r, [p("2027-01-12", "aa")], HOY), true);
});

test("fuera de la mañana solo entran críticas, y reponer no se duplica", () => {
  const critica = insight({ dedupeKey: "billetera:rojo", severity: "critical" });
  const reponer = insight({ dedupeKey: "compras:reponer" });
  const claves = (completa: boolean) =>
    seleccionar([critica, reponer, insight()], null, [], { hoy: HOY, completa }).map((i) => i.dedupeKey);
  assert.deepEqual(claves(true), ["billetera:rojo", "costos:estimados"]);
  assert.deepEqual(claves(false), ["billetera:rojo"]);
});

test("solo se aceptan endpoints de servicios push reales", () => {
  for (const ok of [
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/abc",
    "https://wns2-bl2p.notify.windows.com/w/?token=abc",
  ]) assert.equal(esEndpointValido(ok), true, ok);
  for (const mal of [
    "http://fcm.googleapis.com/x", "https://localhost/x", "https://169.254.169.254/latest",
    "https://fcm.googleapis.com.malo.com/x", "https://malo.com/?u=fcm.googleapis.com",
    "https://fcm.googleapis.com:8443/x", "https://u:p@fcm.googleapis.com/x", "https://xpush.apple.com/x", "no-url",
  ]) assert.equal(esEndpointValido(mal), false, mal);
});

test("claves VAPID de pares distintos se rechazan antes de enviar", () => {
  const par = () => {
    const e = createECDH("prime256v1");
    e.generateKeys();
    return { publica: e.getPublicKey("base64url"), privada: e.getPrivateKey("base64url") };
  };
  const [a, b] = [par(), par()];
  process.env.VAPID_SUBJECT = "mailto:prueba@example.com";
  process.env.VAPID_PRIVATE_KEY = a.privada;
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = a.publica;
  assert.equal(typeof crearEnviador(), "function");
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = b.publica;
  assert.throws(crearEnviador, /mismo par/);
});

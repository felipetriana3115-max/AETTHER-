"use client";

import { useDashboard } from "./DashboardProvider";
import MonthlyRevenueChart from "./MonthlyRevenueChart";

/**
 * Tendencia de ingresos del dashboard.
 *
 * El gráfico vive en <MonthlyRevenueChart> (compartido con el módulo de
 * Ventas); aquí solo se conecta al estado global, que reacciona a la carga
 * masiva de Excel y a las devoluciones.
 *
 * Se le pasan las VENTAS, no los totales ya agregados: el gráfico necesita el
 * detalle para poder responder al cursor con el nº de ventas, el ticket
 * promedio y el desglose por método de pago de cada mes. La agregación sigue
 * siendo la misma (ingreso neto por mes), así que la cifra del encabezado no
 * cambia.
 */
export default function SalesChart() {
  const { sales } = useDashboard();

  return <MonthlyRevenueChart sales={sales} />;
}

-- ============================================================================
-- ROLLBACK de 2027-01-notificaciones.sql
-- ----------------------------------------------------------------------------
-- Elimina SOLO los objetos que creó esa migración. No toca ventas, productos,
-- compras, finanzas ni ninguna política previa.
--
-- ⚠️  Borra el historial de alertas, las preferencias y las suscripciones: cada
-- persona tendrá que volver a activar las alertas en su celular.
-- ============================================================================

begin;

drop function if exists public.notif_reservar_push(uuid, text, integer);
drop function if exists public.notif_rotacion_productos(uuid, integer, integer);
drop function if exists public.notif_reporte_financiero(uuid, date, date);

drop table if exists public.notifications;
drop table if exists public.push_subscriptions;
drop table if exists public.notification_preferences;

drop function if exists public.notif_validar_destinatario();
drop function if exists public.notif_touch_updated_at();

commit;

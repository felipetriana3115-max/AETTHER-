-- ============================================================================
-- ROLLBACK de 2027-01-finanzas-salidas-autoconsumo.sql
-- ----------------------------------------------------------------------------
-- Elimina SOLO los objetos que creó esa migración. No toca ventas, productos,
-- caja ni ninguna política previa.
--
-- ⚠️  Borra los registros de cash_expenses y financial_settings. El stock ya
-- descontado por autoconsumo NO se repone automáticamente; si necesitas
-- reponerlo, ejecuta ANTES el bloque opcional de abajo.
-- ============================================================================

-- (Opcional) Reponer el stock descontado por autoconsumo antes de borrar:
-- update public.productos p
--    set stock_actual = p.stock_actual + x.qty
--   from (select empresa_id, product_id, sum(quantity) as qty
--           from public.cash_expenses
--          where category = 'self_consumption' and product_id is not null
--          group by empresa_id, product_id) x
--  where p.id = x.product_id and p.empresa_id = x.empresa_id;

begin;

drop function if exists public.get_financial_report_summary(uuid, date, date);
drop function if exists public.record_self_consumption(uuid, integer, text, date, text, uuid);

drop table if exists public.cash_expenses;
drop table if exists public.financial_settings;

drop function if exists public.cash_expenses_before_update();
drop function if exists public.fin_touch_updated_at();

commit;

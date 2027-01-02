-- ============================================================================
-- Aether ERP — Venta a granel, bloque 1: columnas
-- ----------------------------------------------------------------------------
-- Qué hace:
--   1) productos.es_a_granel boolean NOT NULL DEFAULT false.
--   2) numeric(10,3) SOLO en las columnas de cantidad confirmadas:
--        productos.stock_actual · productos.stock_minimo · productos.stock_maximo
--        compras.unidades · devoluciones.unidades_repuestas
--   3) GRANT por columna de es_a_granel a `authenticated`. Nada para `anon`.
--
-- Qué NO toca: RLS, policies, triggers ni funciones.
--   · Las cantidades de ventas viven en jsonb (ventas.items[].qty,
--     ventas.devuelto_items, devoluciones.items[].qty): no hay columna que migrar.
--   · devoluciones.sin_producto cuenta LÍNEAS, no cantidad: sigue integer.
--   · cash_expenses.quantity (autoconsumo) sigue integer, igual que su RPC.
--
-- ⚠️  Las RPC siguen usando `integer`: NO vendas fracciones hasta migrarlas.
--     registrar_devolucion, resolver_devolucion e importar_productos_masivo
--     REDONDEAN en silencio; las demás rechazan el decimal con error.
--
-- ⚠️  Cambiar el tipo reescribe cada tabla con bloqueo exclusivo: aplícalo con
--     las cajas cerradas. Si no obtiene el bloqueo en 5 s, aborta sin cambios.
--
-- Es idempotente. Si una vista o un trigger desconocido depende de alguna de
-- estas columnas, Postgres lanza un error y se revierte TODO.
-- ============================================================================

begin;

set local lock_timeout = '5s';

-- ── 1) Marca de producto a granel ───────────────────────────────────────────
alter table public.productos
  add column if not exists es_a_granel boolean not null default false;

comment on column public.productos.es_a_granel is
  'true = se vende por peso y admite cantidades con hasta 3 decimales.';

-- ── 2) Cantidades a numeric(10,3) ───────────────────────────────────────────
do $$
declare
  r         record;
  v_tipo    text;
  v_malas   bigint;
begin
  for r in
    select * from (values
      ('productos',    'stock_actual'),
      ('productos',    'stock_minimo'),
      ('productos',    'stock_maximo'),
      ('compras',      'unidades'),
      ('devoluciones', 'unidades_repuestas')
    ) as t(tabla, columna)
  loop
    select format_type(a.atttypid, a.atttypmod) into v_tipo
      from pg_attribute a
     where a.attrelid = to_regclass('public.' || r.tabla)
       and a.attname = r.columna
       and not a.attisdropped;

    if v_tipo is null then
      raise exception 'No existe public.%.%: aplica antes las migraciones previas.',
        r.tabla, r.columna;
    end if;

    if v_tipo = 'numeric(10,3)' then
      continue;
    end if;

    if v_tipo not in ('smallint', 'integer', 'bigint') and v_tipo not like 'numeric%' then
      raise exception 'public.%.% es %, no un tipo de cantidad esperado.',
        r.tabla, r.columna, v_tipo;
    end if;

    -- Bloqueo previo: nadie escribe entre la comprobación y el cambio de tipo.
    execute format('lock table public.%I in access exclusive mode', r.tabla);

    -- Ni desbordar 7 enteros ni redondear datos existentes.
    execute format(
      'select count(*) from public.%I
        where abs(%2$I::numeric) >= 10000000
           or %2$I::numeric <> round(%2$I::numeric, 3)',
      r.tabla, r.columna) into v_malas;

    if v_malas > 0 then
      raise exception 'public.%.% tiene % fila(s) que no caben en numeric(10,3).',
        r.tabla, r.columna, v_malas;
    end if;

    execute format('alter table public.%I alter column %I type numeric(10,3)',
                   r.tabla, r.columna);
  end loop;
end $$;

-- ── 3) Privilegio mínimo ────────────────────────────────────────────────────
-- Solo la columna nueva. Qué FILAS puede tocar cada usuario lo decide la RLS.
grant select (es_a_granel), insert (es_a_granel), update (es_a_granel)
  on public.productos to authenticated;

-- PostgREST debe conocer la columna nueva sin esperar a su recarga.
notify pgrst, 'reload schema';

commit;

-- ============================================================================
-- VERIFICACIÓN — solo lectura.
-- ============================================================================
-- a) Tipos finales.
-- b) Triggers REALES de las tablas de stock/ventas/compras/devoluciones. El repo
--    solo documenta `productos_normalizar_codigo_trg`; revisa cualquier otro.
-- c) Funciones que aún mencionan integer/int junto a cantidades.
select 'columna' as que,
       c.table_name || '.' || c.column_name as objeto,
       c.data_type || coalesce('(' || c.numeric_precision || ',' || c.numeric_scale || ')', '') as detalle
  from information_schema.columns c
 where c.table_schema = 'public'
   and (c.table_name, c.column_name) in (
     ('productos', 'es_a_granel'), ('productos', 'stock_actual'),
     ('productos', 'stock_minimo'), ('productos', 'stock_maximo'),
     ('compras', 'unidades'), ('devoluciones', 'unidades_repuestas'))
union all
select 'trigger', t.tgrelid::regclass::text || ' → ' || t.tgname, pg_get_triggerdef(t.oid)
  from pg_trigger t
 where not t.tgisinternal
   and t.tgrelid in ('public.productos'::regclass, 'public.ventas'::regclass,
                     'public.compras'::regclass, 'public.devoluciones'::regclass)
union all
select 'rpc con integer', p.oid::regprocedure::text, 'revisar antes de vender fracciones'
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.prokind = 'f'
   and p.prosrc ~* 'stock_actual|unidades'
   and (p.prosrc ~* '::\s*int(eger)?\M|\mv_qty\s+integer|\mv_unidades\s+integer'
        or pg_get_function_arguments(p.oid) ~* '(p_unidades|p_quantity) integer')
 order by 1, 2;

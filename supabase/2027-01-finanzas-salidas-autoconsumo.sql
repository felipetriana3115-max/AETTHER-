-- ============================================================================
-- Aether ERP — BLOQUE 1 FINANZAS: salidas de caja, autoconsumo a costo y
--              reporte financiero en dos capas
-- ----------------------------------------------------------------------------
-- Ejecutar en Supabase → SQL Editor. Idempotente (if not exists / create or
-- replace / drop policy if exists) y transaccional. 100 % ADITIVO:
--   • Crea 2 tablas nuevas (cash_expenses, financial_settings) y 3 funciones
--     nuevas (+2 de trigger). NO altera, renombra ni borra NADA existente.
--   • NO toca registrar_venta*, cortes_caja, movimientos_caja, cerrar_caja,
--     devoluciones, impresión ni cajón: el POS sigue idéntico.
-- Reversión: supabase/2027-01-finanzas-salidas-autoconsumo-ROLLBACK.sql
--
-- REQUISITOS (se verifican abajo y aborta con mensaje claro si faltan):
--   2026-07-roles-y-rls.sql, 2026-08-rbac-permisos.sql (tengo_permiso/es_admin),
--   2026-08-arqueo-diario.sql (hoy_negocio), 2026-10-devoluciones-parciales.sql
--   (ventas.devuelto_items/devuelto_total), 2026-11-soft-delete-productos.sql
--   (productos.deleted_at), 2026-12-permitir-stock-negativo.sql.
--
-- ADAPTACIÓN AL ESQUEMA REAL (regla 1):
--   El "tenant_id" del enunciado ES `empresa_id` en todo el sistema (FK a
--   public.empresas, DEFAULT public.mi_empresa()). Las tablas nuevas usan
--   `empresa_id` para que (a) las mismas políticas/helpers apliquen y (b)
--   `eliminar_empresa()` —que recorre las tablas con columna empresa_id— las
--   limpie al borrar una empresa. El RPC conserva el parámetro `p_tenant_id`.
--
-- DECISIONES CONTABLES:
--   • COGS sale SOLO de las ventas (costo de lo vendido). `cash_expenses` con
--     category = 'inventory' es FLUJO DE CAJA (compra pagada) y se reporta
--     aparte: jamás se suma al COGS ni a los gastos operativos.
--   • Prelación de costo por línea vendida:
--       exact              → productos.precio_costo > 0 (costo vigente del catálogo)
--       category_estimated → ingreso_línea × Σcosto/Σprecio de su departamento
--       tenant_estimated   → ingreso_línea × (1 − default_gross_margin_pct/100)
--     Las ventas importadas sin desglose (items = '[]') se estiman completas
--     con la tasa del tenant y se cuentan aparte en la cobertura.
--   • Autoconsumo (self_consumption) se valora A COSTO y es retiro del dueño en
--     especie: va en la Capa 2 (billetera), no en COGS ni en gastos del local.
--   • cash_expenses NO entra al arqueo ciego (cerrar_caja sigue leyendo solo
--     movimientos_caja). Integrarlo es una decisión de un bloque posterior.
-- ============================================================================

begin;

-- ── 0) Verificación de prerrequisitos (no inventar columnas) ────────────────
do $$
declare
  v_falta text[] := '{}';
  r record;
begin
  for r in
    select * from (values
      ('productos', 'id'), ('productos', 'empresa_id'), ('productos', 'descripcion'),
      ('productos', 'precio_costo'), ('productos', 'precio_venta'),
      ('productos', 'departamento_id'), ('productos', 'stock_actual'),
      ('productos', 'stock_minimo'), ('productos', 'deleted_at'),
      ('ventas', 'empresa_id'), ('ventas', 'items'), ('ventas', 'total'),
      ('ventas', 'estado'), ('ventas', 'metodo_pago'), ('ventas', 'created_at'),
      ('ventas', 'devuelto_items'), ('ventas', 'devuelto_total'),
      ('empresas', 'permitir_stock_negativo'),
      ('usuarios', 'id'), ('usuarios', 'empresa_id')
    ) as t(tabla, columna)
  loop
    if not exists (
      select 1 from information_schema.columns c
       where c.table_schema = 'public' and c.table_name = r.tabla and c.column_name = r.columna
    ) then
      v_falta := v_falta || (r.tabla || '.' || r.columna);
    end if;
  end loop;

  for r in
    select unnest(array['mi_empresa', 'mi_rol', 'es_admin', 'tengo_permiso', 'hoy_negocio']) as fn
  loop
    if not exists (
      select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = r.fn
    ) then
      v_falta := v_falta || ('función ' || r.fn || '()');
    end if;
  end loop;

  if array_length(v_falta, 1) is not null then
    raise exception 'Faltan prerrequisitos (aplica antes las migraciones previas): %',
      array_to_string(v_falta, ', ');
  end if;

  if (select data_type from information_schema.columns
       where table_schema = 'public' and table_name = 'productos' and column_name = 'id') <> 'uuid' then
    raise exception 'productos.id no es uuid; esta migración asume uuid.';
  end if;
end $$;

-- ── 1) Trigger genérico de inmutabilidad + updated_at ───────────────────────
create or replace function public.fin_touch_updated_at()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ── 2) Tabla cash_expenses (salidas de caja) ────────────────────────────────
create table if not exists public.cash_expenses (
  id            uuid primary key default gen_random_uuid(),
  empresa_id    uuid not null default public.mi_empresa()
                  references public.empresas (id) on delete cascade,
  category      text not null
                  check (category in ('inventory', 'store_expense', 'owner_draw',
                                      'self_consumption', 'other')),
  amount        numeric(14, 2) not null check (amount > 0),
  source        text not null default 'manual' check (source in ('manual', 'voice')),
  expense_date  date not null default public.hoy_negocio()
                  check (expense_date >= date '2000-01-01'),
  description   text check (description is null or char_length(description) <= 500),
  -- Solo autoconsumo: qué producto, cuántas unidades y a qué costo.
  product_id    uuid references public.productos (id) on delete set null,
  product_name  text,
  quantity      integer check (quantity is null or quantity > 0),
  unit_cost     numeric(14, 2) check (unit_cost is null or unit_cost > 0),
  cost_basis    text check (cost_basis is null
                            or cost_basis in ('exact', 'category_estimated', 'tenant_estimated')),
  -- Idempotencia de reintentos (voz / red inestable).
  client_uuid   uuid,
  created_by    uuid default auth.uid(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  -- Coherencia: los campos de autoconsumo existen SI Y SOLO SI es autoconsumo.
  constraint cash_expenses_self_consumption_fields check (
    case when category = 'self_consumption'
         then quantity is not null and unit_cost is not null and cost_basis is not null
         else quantity is null and unit_cost is null and cost_basis is null
              and product_id is null
    end
  )
);

comment on table public.cash_expenses is
  'Salidas de dinero/mercancía del negocio. inventory = flujo de caja (NO COGS); self_consumption solo vía record_self_consumption().';

create index if not exists cash_expenses_empresa_fecha_idx
  on public.cash_expenses (empresa_id, expense_date desc);
create index if not exists cash_expenses_empresa_cat_fecha_idx
  on public.cash_expenses (empresa_id, category, expense_date);
create unique index if not exists cash_expenses_empresa_client_uuid_key
  on public.cash_expenses (empresa_id, client_uuid)
  where client_uuid is not null;

-- created_by / created_at / client_uuid / empresa_id son inmutables tras crear.
create or replace function public.cash_expenses_before_update()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.empresa_id  := old.empresa_id;
  new.created_by  := old.created_by;
  new.created_at  := old.created_at;
  new.client_uuid := old.client_uuid;
  new.updated_at  := now();
  return new;
end;
$$;

drop trigger if exists cash_expenses_before_update on public.cash_expenses;
create trigger cash_expenses_before_update
  before update on public.cash_expenses
  for each row execute function public.cash_expenses_before_update();

-- RLS estricta
alter table public.cash_expenses enable row level security;
alter table public.cash_expenses force row level security;

-- Lectura: miembros del tenant con 'reportes' (admin siempre) o quien la registró.
drop policy if exists cash_expenses_select on public.cash_expenses;
create policy cash_expenses_select on public.cash_expenses
  for select to authenticated
  using (
    empresa_id = public.mi_empresa()
    and (public.tengo_permiso('reportes') or created_by = auth.uid())
  );

-- Alta directa: propio tenant, autor = uno mismo, con permiso de caja o reportes.
-- El autoconsumo NO se puede insertar directo (descuadraría el inventario).
drop policy if exists cash_expenses_insert on public.cash_expenses;
create policy cash_expenses_insert on public.cash_expenses
  for insert to authenticated
  with check (
    empresa_id = public.mi_empresa()
    and created_by = auth.uid()
    and category <> 'self_consumption'
    and (public.tengo_permiso('pos') or public.tengo_permiso('reportes'))
  );

-- Edición / borrado: solo el admin del tenant y nunca filas de autoconsumo.
drop policy if exists cash_expenses_update on public.cash_expenses;
create policy cash_expenses_update on public.cash_expenses
  for update to authenticated
  using (
    empresa_id = public.mi_empresa() and public.es_admin()
    and category <> 'self_consumption'
  )
  with check (
    empresa_id = public.mi_empresa() and public.es_admin()
    and category <> 'self_consumption'
  );

drop policy if exists cash_expenses_delete on public.cash_expenses;
create policy cash_expenses_delete on public.cash_expenses
  for delete to authenticated
  using (
    empresa_id = public.mi_empresa() and public.es_admin()
    and category <> 'self_consumption'
  );

revoke all on table public.cash_expenses from anon;
grant select, insert, update, delete on table public.cash_expenses to authenticated;

-- ── 3) Configuración financiera del tenant (tabla nueva; empresas intacta) ──
create table if not exists public.financial_settings (
  empresa_id               uuid primary key default public.mi_empresa()
                             references public.empresas (id) on delete cascade,
  owner_salary_target      numeric(14, 2) not null default 0 check (owner_salary_target >= 0),
  reserve_fund_months      integer not null default 2
                             check (reserve_fund_months between 0 and 24),
  default_gross_margin_pct numeric(5, 2) not null default 25
                             check (default_gross_margin_pct >= 0 and default_gross_margin_pct < 100),
  updated_by               uuid default auth.uid(),
  updated_at               timestamptz not null default now()
);

comment on table public.financial_settings is
  'Ajustes financieros por empresa. Sin fila = valores por defecto (0 / 2 / 25).';

drop trigger if exists financial_settings_touch on public.financial_settings;
create trigger financial_settings_touch
  before update on public.financial_settings
  for each row execute function public.fin_touch_updated_at();

alter table public.financial_settings enable row level security;
alter table public.financial_settings force row level security;

drop policy if exists financial_settings_select on public.financial_settings;
create policy financial_settings_select on public.financial_settings
  for select to authenticated
  using (empresa_id = public.mi_empresa() and public.tengo_permiso('reportes'));

drop policy if exists financial_settings_insert on public.financial_settings;
create policy financial_settings_insert on public.financial_settings
  for insert to authenticated
  with check (empresa_id = public.mi_empresa() and public.es_admin());

drop policy if exists financial_settings_update on public.financial_settings;
create policy financial_settings_update on public.financial_settings
  for update to authenticated
  using (empresa_id = public.mi_empresa() and public.es_admin())
  with check (empresa_id = public.mi_empresa() and public.es_admin());

drop policy if exists financial_settings_delete on public.financial_settings;
create policy financial_settings_delete on public.financial_settings
  for delete to authenticated
  using (empresa_id = public.mi_empresa() and public.es_admin());

revoke all on table public.financial_settings from anon;
grant select, insert, update, delete on table public.financial_settings to authenticated;

-- ── 4) RPC record_self_consumption (transaccional) ──────────────────────────
-- Una sola transacción: valida → bloquea el producto → registra la salida a
-- costo → descuenta stock. Cualquier excepción revierte TODO.
create or replace function public.record_self_consumption(
  p_product_id   uuid,
  p_quantity     integer,
  p_description  text    default null,
  p_expense_date date    default null,
  p_source       text    default 'manual',
  p_client_uuid  uuid    default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid        uuid := auth.uid();
  v_empresa    uuid := public.mi_empresa();
  v_hoy        date := public.hoy_negocio();
  v_fecha      date;
  v_source     text := coalesce(nullif(btrim(p_source), ''), 'manual');
  v_permitir   boolean := false;
  v_margin     numeric;
  v_ratio_dep  numeric;
  v_prod       record;
  v_unit       numeric(14, 2);
  v_basis      text;
  v_amount     numeric(14, 2);
  v_id         uuid;
  v_stock      numeric;
begin
  if v_uid is null then
    raise exception 'No autenticado.' using errcode = '42501';
  end if;
  if v_empresa is null then
    raise exception 'El usuario no tiene una empresa asociada (empresa_id nulo).'
      using errcode = '42501';
  end if;
  if not public.tengo_permiso('inventario') then
    raise exception 'Necesitas el permiso de inventario para registrar autoconsumo.'
      using errcode = '42501';
  end if;
  if p_product_id is null then
    raise exception 'Falta el producto.' using errcode = '22023';
  end if;
  if p_quantity is null or p_quantity <= 0 or p_quantity > 100000 then
    raise exception 'Cantidad inválida (%). Debe estar entre 1 y 100000.', p_quantity
      using errcode = '22023';
  end if;
  if v_source not in ('manual', 'voice') then
    raise exception 'Origen inválido: %', v_source using errcode = '22023';
  end if;
  if p_description is not null and char_length(p_description) > 500 then
    raise exception 'La descripción supera 500 caracteres.' using errcode = '22023';
  end if;

  v_fecha := coalesce(p_expense_date, v_hoy);
  if v_fecha > v_hoy then
    raise exception 'La fecha del autoconsumo (%) no puede ser futura.', v_fecha
      using errcode = '22023';
  end if;

  -- Reintento idempotente: mismo client_uuid → misma fila, sin tocar stock.
  if p_client_uuid is not null then
    select id into v_id from public.cash_expenses
     where empresa_id = v_empresa and client_uuid = p_client_uuid;
    if v_id is not null then
      return jsonb_build_object('expense_id', v_id, 'duplicated', true);
    end if;
  end if;

  select coalesce(e.permitir_stock_negativo, false) into v_permitir
    from public.empresas e where e.id = v_empresa;
  v_permitir := coalesce(v_permitir, false);

  -- Bloqueo de la fila: serializa contra ventas concurrentes del mismo producto.
  select p.id, p.descripcion, p.stock_actual, p.precio_costo, p.precio_venta, p.departamento_id
    into v_prod
    from public.productos p
   where p.id = p_product_id
     and p.empresa_id = v_empresa
     and p.deleted_at is null
   for update;

  if not found then
    raise exception 'Producto no encontrado en tu empresa (id=%).', p_product_id
      using errcode = 'P0002';
  end if;

  if not v_permitir and coalesce(v_prod.stock_actual, 0) < p_quantity then
    raise exception 'Stock insuficiente para autoconsumo (disponible=%, requerido=%).',
      coalesce(v_prod.stock_actual, 0), p_quantity
      using errcode = 'P0001';
  end if;

  -- Costo unitario con la misma prelación que el reporte.
  if coalesce(v_prod.precio_costo, 0) > 0 then
    v_unit  := round(v_prod.precio_costo, 2);
    v_basis := 'exact';
  else
    if v_prod.departamento_id is not null then
      select sum(p.precio_costo) / nullif(sum(p.precio_venta), 0) into v_ratio_dep
        from public.productos p
       where p.empresa_id = v_empresa
         and p.deleted_at is null
         and p.departamento_id = v_prod.departamento_id
         and coalesce(p.precio_costo, 0) > 0
         and coalesce(p.precio_venta, 0) > 0;
    end if;

    if v_ratio_dep is not null and coalesce(v_prod.precio_venta, 0) > 0 then
      v_unit  := round(v_prod.precio_venta * v_ratio_dep, 2);
      v_basis := 'category_estimated';
    else
      select fs.default_gross_margin_pct into v_margin
        from public.financial_settings fs where fs.empresa_id = v_empresa;
      v_margin := coalesce(v_margin, 25);
      v_unit  := round(coalesce(v_prod.precio_venta, 0) * (1 - v_margin / 100), 2);
      v_basis := 'tenant_estimated';
    end if;
  end if;

  if v_unit is null or v_unit <= 0 then
    raise exception 'El producto no tiene costo ni precio de venta para valorar el autoconsumo. Registra su costo primero.'
      using errcode = '22023';
  end if;

  v_amount := round(v_unit * p_quantity, 2);

  insert into public.cash_expenses (
    empresa_id, category, amount, source, expense_date, description,
    product_id, product_name, quantity, unit_cost, cost_basis, client_uuid, created_by
  )
  values (
    v_empresa, 'self_consumption', v_amount, v_source, v_fecha,
    nullif(btrim(coalesce(p_description, '')), ''),
    v_prod.id, v_prod.descripcion, p_quantity, v_unit, v_basis, p_client_uuid, v_uid
  )
  on conflict (empresa_id, client_uuid) where client_uuid is not null do nothing
  returning id into v_id;

  if v_id is null then
    -- Carrera con un reintento simultáneo que ganó: no se descuenta dos veces.
    select id into v_id from public.cash_expenses
     where empresa_id = v_empresa and client_uuid = p_client_uuid;
    return jsonb_build_object('expense_id', v_id, 'duplicated', true);
  end if;

  update public.productos
     set stock_actual = stock_actual - p_quantity
   where id = v_prod.id
     and empresa_id = v_empresa
  returning stock_actual into v_stock;

  if not found then
    raise exception 'No se pudo descontar el inventario (id=%).', v_prod.id
      using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'expense_id',      v_id,
    'duplicated',      false,
    'product_id',      v_prod.id,
    'product_name',    v_prod.descripcion,
    'quantity',        p_quantity,
    'unit_cost',       v_unit,
    'amount',          v_amount,
    'cost_basis',      v_basis,
    'expense_date',    v_fecha,
    'stock_remaining', v_stock
  );
end;
$$;

revoke all on function public.record_self_consumption(uuid, integer, text, date, text, uuid) from public, anon;
grant execute on function public.record_self_consumption(uuid, integer, text, date, text, uuid) to authenticated;

-- ── 5) RPC get_financial_report_summary ─────────────────────────────────────
create or replace function public.get_financial_report_summary(
  p_tenant_id  uuid,
  p_start_date date,
  p_end_date   date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid         uuid := auth.uid();
  v_hoy         date := public.hoy_negocio();
  v_start       date;
  v_end         date;
  v_invertido   boolean := false;
  v_dias        integer;
  v_serie_ini   date;
  v_q_ini_ts    timestamptz;
  v_fin_ts      timestamptz;
  v_salary      numeric := 0;
  v_reserve_m   integer := 2;
  v_margin_pct  numeric := 25;
  v_ratio_t     numeric;
  v_result      jsonb;
begin
  -- Autenticación y pertenencia al tenant (siempre).
  if v_uid is null then
    raise exception 'No autenticado.' using errcode = '42501';
  end if;
  if p_tenant_id is null then
    raise exception 'Falta p_tenant_id.' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.usuarios u where u.id = v_uid and u.empresa_id = p_tenant_id
  ) then
    raise exception 'No perteneces a esta empresa.' using errcode = '42501';
  end if;
  if not public.tengo_permiso('reportes') then
    raise exception 'Necesitas el permiso de reportes.' using errcode = '42501';
  end if;

  -- Rango: NULL → últimos 30 días; invertido → se ordena; máx. 366 días.
  v_end   := coalesce(p_end_date, v_hoy);
  v_start := coalesce(p_start_date, v_end - 29);
  if v_start > v_end then
    v_invertido := true;
    select least(v_start, v_end), greatest(v_start, v_end) into v_start, v_end;
  end if;
  v_dias := (v_end - v_start) + 1;
  if v_dias > 366 then
    raise exception 'El rango máximo es de 366 días (pediste %).', v_dias using errcode = '22023';
  end if;

  v_serie_ini := v_end - 29;
  v_q_ini_ts  := (least(v_start, v_serie_ini)::timestamp at time zone 'America/Bogota');
  v_fin_ts    := ((v_end + 1)::timestamp at time zone 'America/Bogota');

  select fs.owner_salary_target, fs.reserve_fund_months, fs.default_gross_margin_pct
    into v_salary, v_reserve_m, v_margin_pct
    from public.financial_settings fs where fs.empresa_id = p_tenant_id;
  v_salary     := coalesce(v_salary, 0);
  v_reserve_m  := coalesce(v_reserve_m, 2);
  v_margin_pct := coalesce(v_margin_pct, 25);
  v_ratio_t    := 1 - v_margin_pct / 100;

  with
  ventas_base as (
    select
      v.id,
      (v.created_at at time zone 'America/Bogota')::date            as dia,
      case when jsonb_typeof(v.items) = 'array' then v.items else '[]'::jsonb end as items,
      case when jsonb_typeof(v.devuelto_items) = 'object'
           then v.devuelto_items else '{}'::jsonb end                as dev_items,
      greatest(coalesce(v.total, 0) - coalesce(v.devuelto_total, 0), 0) as neto,
      coalesce(v.devuelto_total, 0)                                  as devuelto,
      coalesce(v.metodo_pago, 'Desconocido')                         as metodo
    from public.ventas v
    where v.empresa_id = p_tenant_id
      and v.created_at >= v_q_ini_ts
      and v.created_at <  v_fin_ts
      and coalesce(v.estado, 'Pagado') <> 'Reembolsado'
  ),
  lineas_raw as (
    select
      vb.id as venta_id,
      vb.dia,
      e.item->>'id'                                              as raw_id,
      coalesce(nullif(btrim(e.item->>'nombre'), ''), 'Artículo') as nombre,
      lower(coalesce(e.item->>'esComun', 'false')) = 'true'      as es_comun,
      case when (e.item->>'qty') ~ '^-?[0-9]+(\.[0-9]+)?$'
           then (e.item->>'qty')::numeric else 0 end             as qty,
      case when (e.item->>'precio') ~ '^-?[0-9]+(\.[0-9]+)?$'
           then (e.item->>'precio')::numeric else 0 end          as precio,
      case when (vb.dev_items->>((e.ord - 1)::text)) ~ '^[0-9]+(\.[0-9]+)?$'
           then (vb.dev_items->>((e.ord - 1)::text))::numeric else 0 end as devuelto_qty
    from ventas_base vb
    cross join lateral jsonb_array_elements(vb.items) with ordinality as e(item, ord)
    where jsonb_typeof(e.item) = 'object'
  ),
  dep_ratio as (
    select p.departamento_id,
           sum(p.precio_costo) / nullif(sum(p.precio_venta), 0) as ratio
      from public.productos p
     where p.empresa_id = p_tenant_id
       and p.deleted_at is null
       and p.departamento_id is not null
       and coalesce(p.precio_costo, 0) > 0
       and coalesce(p.precio_venta, 0) > 0
     group by p.departamento_id
  ),
  lineas as (
    select
      l.dia,
      l.raw_id,
      l.es_comun,
      coalesce(p.descripcion, l.nombre)            as nombre,
      p.id                                         as product_id,
      greatest(l.qty - l.devuelto_qty, 0)          as qty_neta,
      greatest(l.qty - l.devuelto_qty, 0) * greatest(l.precio, 0) as ingreso,
      case
        when p.id is not null and coalesce(p.precio_costo, 0) > 0 then 'exact'
        when dr.ratio is not null                                  then 'category_estimated'
        else 'tenant_estimated'
      end                                          as base,
      case
        when p.id is not null and coalesce(p.precio_costo, 0) > 0
          then greatest(l.qty - l.devuelto_qty, 0) * p.precio_costo
        when dr.ratio is not null
          then greatest(l.qty - l.devuelto_qty, 0) * greatest(l.precio, 0) * dr.ratio
        else greatest(l.qty - l.devuelto_qty, 0) * greatest(l.precio, 0) * v_ratio_t
      end                                          as costo
    from lineas_raw l
    left join public.productos p
      on not l.es_comun
     and p.empresa_id = p_tenant_id
     -- Cast seguro: solo ids con forma de uuid (los comunes llevan ids negativos).
     and p.id = case
                  when l.raw_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  then l.raw_id::uuid
                end
    left join dep_ratio dr on dr.departamento_id = p.departamento_id
  ),
  -- Ventas sin desglose (importadas): COGS estimado sobre el neto completo.
  sin_desglose as (
    select vb.dia, vb.neto, vb.neto * v_ratio_t as costo
      from ventas_base vb
     where jsonb_array_length(vb.items) = 0
  ),
  -- COGS diario unificado (líneas + ventas sin desglose).
  cogs_dia as (
    select dia, base, sum(costo) as costo, sum(ingreso) as ingreso, count(*) as n
      from lineas group by dia, base
    union all
    select dia, 'tenant_estimated', sum(costo), sum(neto), 0
      from sin_desglose group by dia
  ),
  gastos as (
    select ce.expense_date as dia, ce.category, sum(ce.amount) as monto
      from public.cash_expenses ce
     where ce.empresa_id = p_tenant_id
       and ce.expense_date between least(v_start, v_serie_ini) and v_end
     group by ce.expense_date, ce.category
  ),
  -- ── Agregados del periodo solicitado ──
  ing as (
    select coalesce(sum(neto), 0)     as ingresos,
           count(*)                   as n_ventas,
           coalesce(sum(devuelto), 0) as devuelto
      from ventas_base where dia between v_start and v_end
  ),
  cg as (
    select
      coalesce(sum(costo), 0)                                              as total,
      coalesce(sum(costo)   filter (where base = 'exact'), 0)              as exact,
      coalesce(sum(costo)   filter (where base = 'category_estimated'), 0) as cat,
      coalesce(sum(costo)   filter (where base = 'tenant_estimated'), 0)   as ten,
      coalesce(sum(ingreso) filter (where base = 'exact'), 0)              as ing_exact,
      coalesce(sum(n)       filter (where base = 'exact'), 0)              as n_exact,
      coalesce(sum(n)       filter (where base = 'category_estimated'), 0) as n_cat,
      coalesce(sum(n)       filter (where base = 'tenant_estimated'), 0)   as n_ten
    from cogs_dia where dia between v_start and v_end
  ),
  sd as (
    select count(*) as n, coalesce(sum(neto), 0) as monto
      from sin_desglose where dia between v_start and v_end
  ),
  gx as (
    select
      coalesce(sum(monto) filter (where category = 'inventory'), 0)        as inventory,
      coalesce(sum(monto) filter (where category = 'store_expense'), 0)    as store,
      coalesce(sum(monto) filter (where category = 'owner_draw'), 0)       as owner_draw,
      coalesce(sum(monto) filter (where category = 'self_consumption'), 0) as self_cons,
      coalesce(sum(monto) filter (where category = 'other'), 0)            as other
    from gastos where dia between v_start and v_end
  ),
  uni as (
    select coalesce(sum(qty_neta), 0) as unidades from lineas where dia between v_start and v_end
  ),
  metodos as (
    select coalesce(jsonb_object_agg(metodo, round(monto, 2)), '{}'::jsonb) as por_metodo
      from (select metodo, sum(neto) as monto from ventas_base
             where dia between v_start and v_end group by metodo) m
  ),
  inv as (
    select
      coalesce(sum(greatest(coalesce(p.stock_actual, 0), 0) * coalesce(p.precio_costo, 0)), 0) as valor_costo,
      count(*) filter (where coalesce(p.stock_minimo, 0) > 0
                         and coalesce(p.stock_actual, 0) <= p.stock_minimo)               as bajo_minimo
    from public.productos p
    where p.empresa_id = p_tenant_id and p.deleted_at is null
  ),
  top_prod as (
    select coalesce(jsonb_agg(t order by t.units desc, t.revenue desc), '[]'::jsonb) as lista
    from (
      select
        max(product_id::text)                    as product_id,
        max(nombre)                              as name,
        bool_or(es_comun)                        as is_common,
        round(sum(qty_neta), 2)                  as units,
        round(sum(ingreso), 2)                   as revenue,
        round(sum(costo), 2)                     as cogs,
        round(sum(ingreso) - sum(costo), 2)      as gross_profit
      from lineas
      where dia between v_start and v_end and qty_neta > 0
      group by coalesce(product_id::text, 'comun:' || lower(nombre))
      order by sum(qty_neta) desc, sum(ingreso) desc
      limit 10
    ) t
  ),
  serie as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'date',               d.dia,
      'revenue',            round(coalesce(vi.ing, 0), 2),
      'cogs',               round(coalesce(cd.costo, 0), 2),
      'gross_profit',       round(coalesce(vi.ing, 0) - coalesce(cd.costo, 0), 2),
      'operating_expenses', round(coalesce(gd.opex, 0), 2),
      'owner_withdrawals',  round(coalesce(gd.retiros, 0), 2),
      'inventory_purchases',round(coalesce(gd.inventory, 0), 2),
      'sales_count',        coalesce(vi.n, 0)
    ) order by d.dia), '[]'::jsonb) as lista
    from generate_series(v_serie_ini, v_end, interval '1 day') as gs(x)
    cross join lateral (select gs.x::date as dia) d
    left join (select dia, sum(neto) as ing, count(*) as n from ventas_base group by dia) vi
      on vi.dia = d.dia
    left join (select dia, sum(costo) as costo from cogs_dia group by dia) cd
      on cd.dia = d.dia
    left join (
      select dia,
             sum(monto) filter (where category in ('store_expense', 'other'))          as opex,
             sum(monto) filter (where category in ('owner_draw', 'self_consumption')) as retiros,
             sum(monto) filter (where category = 'inventory')                         as inventory
        from gastos group by dia
    ) gd on gd.dia = d.dia
  ),
  calc as (
    select
      ing.ingresos, ing.n_ventas, ing.devuelto,
      cg.total as cogs, cg.exact, cg.cat, cg.ten, cg.ing_exact, cg.n_exact, cg.n_cat, cg.n_ten,
      sd.n as sd_n, sd.monto as sd_monto,
      gx.inventory, gx.store, gx.owner_draw, gx.self_cons, gx.other,
      uni.unidades, metodos.por_metodo, inv.valor_costo, inv.bajo_minimo,
      ing.ingresos - cg.total                                  as utilidad_bruta,
      ing.ingresos - cg.total - gx.store - gx.other            as utilidad_operativa,
      gx.owner_draw + gx.self_cons                             as retiros,
      round(v_salary * v_dias / 30.0, 2)                       as sueldo_periodo,
      round((gx.store + gx.other) * 30.0 / v_dias, 2)          as opex_mensual
    from ing, cg, sd, gx, uni, metodos, inv
  )
  select jsonb_build_object(
    'version', 1,
    'meta', jsonb_build_object(
      'tenant_id',       p_tenant_id,
      'start_date',      v_start,
      'end_date',        v_end,
      'days',            v_dias,
      'range_inverted',  v_invertido,
      'series_start',    v_serie_ini,
      'generated_at',    now(),
      'settings', jsonb_build_object(
        'owner_salary_target',      v_salary,
        'reserve_fund_months',      v_reserve_m,
        'default_gross_margin_pct', v_margin_pct
      )
    ),
    'daily_series', serie.lista,
    'cogs_coverage', jsonb_build_object(
      'cogs_total',             round(c.cogs, 2),
      'exact',                  round(c.exact, 2),
      'category_estimated',     round(c.cat, 2),
      'tenant_estimated',       round(c.ten, 2),
      'exact_pct',              round(c.exact * 100 / nullif(c.cogs, 0), 2),
      'estimated_pct',          round((c.cat + c.ten) * 100 / nullif(c.cogs, 0), 2),
      'revenue_exact_pct',      round(c.ing_exact * 100 / nullif(c.ingresos, 0), 2),
      'lines_exact',            c.n_exact,
      'lines_category_estimated', c.n_cat,
      'lines_tenant_estimated', c.n_ten,
      'sales_without_lines',        c.sd_n,
      'sales_without_lines_amount', round(c.sd_monto, 2)
    ),
    'layer1_store_health', jsonb_build_object(
      'net_revenue',           round(c.ingresos, 2),
      'cogs',                  round(c.cogs, 2),
      'gross_profit',          round(c.utilidad_bruta, 2),
      'gross_margin_pct',      round(c.utilidad_bruta * 100 / nullif(c.ingresos, 0), 2),
      'store_expenses',        round(c.store, 2),
      'other_expenses',        round(c.other, 2),
      'operating_expenses',    round(c.store + c.other, 2),
      'operating_profit',      round(c.utilidad_operativa, 2),
      'operating_margin_pct',  round(c.utilidad_operativa * 100 / nullif(c.ingresos, 0), 2),
      'inventory_purchases_cash', round(c.inventory, 2)
    ),
    'layer2_owner_wallet', jsonb_build_object(
      'cash_draws',              round(c.owner_draw, 2),
      'self_consumption_at_cost',round(c.self_cons, 2),
      'total_withdrawals',       round(c.retiros, 2),
      'available_profit',        round(c.utilidad_operativa, 2),
      'surplus_after_withdrawals', round(c.utilidad_operativa - c.retiros, 2),
      'salary_target_monthly',   round(v_salary, 2),
      'salary_target_period',    c.sueldo_periodo,
      'salary_coverage_pct',     round(c.utilidad_operativa * 100 / nullif(c.sueldo_periodo, 0), 2),
      'traffic_light', case when c.utilidad_operativa > 0 and c.retiros <= c.utilidad_operativa
                            then 'green' else 'red' end,
      'traffic_light_reason', case
                            when c.utilidad_operativa <= 0 then 'no_profit'
                            when c.retiros > c.utilidad_operativa then 'withdrawals_exceed_profit'
                            else 'ok' end,
      'reserve_fund', jsonb_build_object(
        'months',                     v_reserve_m,
        'avg_monthly_operating_expenses', c.opex_mensual,
        'target',                     round(c.opex_mensual * v_reserve_m, 2),
        'suggested_contribution',     round(greatest(c.utilidad_operativa - c.retiros, 0), 2)
      )
    ),
    'top_products', top_prod.lista,
    'operational', jsonb_build_object(
      'sales_count',            c.n_ventas,
      'avg_ticket',             round(c.ingresos / nullif(c.n_ventas, 0), 2),
      'units_sold',             round(c.unidades, 2),
      'refunded_amount',        round(c.devuelto, 2),
      'revenue_by_payment_method', c.por_metodo,
      'inventory_value_at_cost', round(c.valor_costo, 2),
      'inventory_turnover',     round(c.cogs / nullif(c.valor_costo, 0), 2),
      'products_below_minimum', c.bajo_minimo
    )
  )
  into v_result
  from calc c, serie, top_prod;

  return v_result;
end;
$$;

revoke all on function public.get_financial_report_summary(uuid, date, date) from public, anon;
grant execute on function public.get_financial_report_summary(uuid, date, date) to authenticated;

commit;

-- ============================================================================
-- VERIFICACIÓN RÁPIDA (a mano, con sesión de un admin):
--   select public.get_financial_report_summary(public.mi_empresa(), null, null);
--   select tablename, policyname, cmd from pg_policies
--    where tablename in ('cash_expenses','financial_settings') order by 1, 3;
-- Pruebas completas: supabase/tests/2027-01-finanzas-rls-test.sql
-- ============================================================================

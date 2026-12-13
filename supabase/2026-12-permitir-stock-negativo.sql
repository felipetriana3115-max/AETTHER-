-- ============================================================================
-- Aether ERP — "Permitir venta sin stock (negativo)" por empresa
-- ----------------------------------------------------------------------------
-- Ejecutar en Supabase → SQL Editor. Idempotente y transaccional.
--
-- QUÉ HACE
-- --------
--   1) `empresas.permitir_stock_negativo boolean not null default false`.
--   2) RPC `actualizar_permitir_stock_negativo(p_valor)`: el administrador del
--      tenant cambia el ajuste de SU empresa. Hace falta porque la policy UPDATE
--      de `empresas` (empresas_update_admin) solo deja escribir al super_admin;
--      se sigue el mismo patrón que `actualizar_nombre_empresa`, sin tocar RLS.
--   3) Redefine las 4 RPC de venta (registrar_venta, registrar_venta_offline,
--      registrar_venta_fiado, registrar_venta_mixta). Cada cuerpo es COPIA
--      LITERAL de su versión vigente en el repo:
--        · registrar_venta         ← 2026-07-registrar-venta.sql
--        · registrar_venta_offline ← 2026-08-arqueo-diario.sql (§6)
--        · registrar_venta_fiado   ← 2026-08-fiado-desde-pos.sql
--        · registrar_venta_mixta   ← 2026-11-pagos-mixtos.sql (§3)
--      con UN solo cambio: el guard anti-sobreventa pasa de
--          and stock_actual >= v_qty
--      a
--          and (v_permitir_negativo or stock_actual >= v_qty)
--      donde `v_permitir_negativo` se lee de la fila de `v_empresa`.
--
-- GARANTÍAS
-- ---------
--   · Con el ajuste en false (valor por defecto) el comportamiento es IDÉNTICO
--     al actual: misma sentencia, mismo P0001 "Stock insuficiente…".
--   · Con true, `stock_actual - v_qty` se guarda tal cual (puede quedar en -3);
--     no hay greatest(0, …).
--   · El aislamiento no cambia: el UPDATE sigue filtrando `empresa_id =
--     v_empresa` (= mi_empresa()), así que un id ajeno sigue sin encontrar fila
--     y sigue abortando con P0001. El ajuste se lee SOLO de la empresa del
--     llamador; nadie puede activarlo para otra empresa.
--   · No se tocan políticas RLS, triggers ni otras tablas. Los GRANT se repiten
--     (idénticos) por si `create or replace` se ejecuta sobre una función nueva.
-- ============================================================================

begin;

-- ── 1) Columna del ajuste ──────────────────────────────────────────────────
alter table public.empresas
  add column if not exists permitir_stock_negativo boolean not null default false;

comment on column public.empresas.permitir_stock_negativo is
  'Si es true, las RPC de venta permiten que productos.stock_actual quede negativo.';

-- ── 2) RPC para que el admin del tenant cambie el ajuste ────────────────────
create or replace function public.actualizar_permitir_stock_negativo(p_valor boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_empresa uuid := public.mi_empresa();
  v_rol     text := public.mi_rol()::text;
  v_valor   boolean;
begin
  if v_empresa is null then
    raise exception 'El usuario no tiene una empresa asociada (empresa_id nulo).'
      using errcode = '42501';
  end if;

  if v_rol is null or v_rol not in ('empresa_admin', 'super_admin') then
    raise exception 'Solo el administrador puede cambiar la venta sin stock.'
      using errcode = '42501';
  end if;

  if p_valor is null then
    raise exception 'El valor del ajuste no puede ser nulo.' using errcode = '22023';
  end if;

  update public.empresas
     set permitir_stock_negativo = p_valor
   where id = v_empresa
  returning permitir_stock_negativo into v_valor;

  if not found then
    raise exception 'No se encontró la empresa del usuario.' using errcode = 'P0001';
  end if;

  return v_valor;
end;
$$;

revoke all on function public.actualizar_permitir_stock_negativo(boolean) from public, anon;
grant execute on function public.actualizar_permitir_stock_negativo(boolean) to authenticated;

-- ── 3a) registrar_venta ─────────────────────────────────────────────────────
create or replace function public.registrar_venta(
  p_metodo text,
  p_total  numeric,
  p_items  jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_empresa  uuid := public.mi_empresa();
  v_item     jsonb;
  v_id       uuid;
  v_qty      integer;
  v_es_comun boolean;
  v_venta_id uuid;
  v_corte    public.cortes_caja;
  v_permitir_negativo boolean := false;
begin
  -- 0) Guardas de contexto y de entrada -------------------------------------
  if v_empresa is null then
    raise exception 'El usuario no tiene una empresa asociada (empresa_id nulo).'
      using errcode = '42501';
  end if;

  if p_metodo not in ('Efectivo', 'Nequi/Daviplata', 'Bold') then
    raise exception 'Método de pago inválido: %', p_metodo using errcode = '22023';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'El parámetro items debe ser un arreglo JSON.' using errcode = '22023';
  end if;

  -- Ajuste "venta sin stock" de ESTA empresa (nunca de otra).
  select coalesce(e.permitir_stock_negativo, false) into v_permitir_negativo
    from public.empresas e
   where e.id = v_empresa;
  v_permitir_negativo := coalesce(v_permitir_negativo, false);

  -- 1) Descuento de inventario por línea (solo productos reales) -------------
  for v_item in select value from jsonb_array_elements(p_items) as t(value)
  loop
    v_es_comun := coalesce((v_item->>'esComun')::boolean, false);

    if v_es_comun then
      continue;
    end if;

    v_id  := (v_item->>'id')::uuid;
    v_qty := coalesce((v_item->>'qty')::integer, 0);

    if v_id is null then
      continue;
    end if;

    if v_qty <= 0 then
      raise exception 'Cantidad inválida (%) para el producto %.', v_qty, v_id
        using errcode = '22023';
    end if;

    -- Guard anti-sobreventa (salvo venta sin stock) + aislamiento por empresa.
    update public.productos
       set stock_actual = stock_actual - v_qty
     where id = v_id
       and empresa_id = v_empresa
       and (v_permitir_negativo or stock_actual >= v_qty);

    if not found then
      raise exception
        'Stock insuficiente o producto no disponible (id=%, requerido=%).',
        v_id, v_qty
        using errcode = 'P0001';
    end if;
  end loop;

  -- 2) Registro de la venta (empresa_id fijado por el servidor) --------------
  insert into public.ventas (empresa_id, total, items, metodo_pago)
  values (v_empresa, p_total, coalesce(p_items, '[]'::jsonb), p_metodo)
  returning id into v_venta_id;

  -- 3) Acumular al corte de caja del día, en la MISMA transacción ------------
  select * into v_corte from public.sumar_corte_caja(p_total, p_metodo);

  return jsonb_build_object(
    'venta_id', v_venta_id,
    'corte',    to_jsonb(v_corte)
  );
end;
$$;

grant execute on function public.registrar_venta(text, numeric, jsonb) to authenticated;

-- ── 3b) registrar_venta_offline ─────────────────────────────────────────────
create or replace function public.registrar_venta_offline(
  p_client_uuid uuid,
  p_metodo      text,
  p_total       numeric,
  p_items       jsonb,
  p_created_at  timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_empresa  uuid := public.mi_empresa();
  v_item     jsonb;
  v_id       uuid;
  v_qty      integer;
  v_es_comun boolean;
  v_venta_id uuid;
  v_corte    public.cortes_caja;
  v_permitir_negativo boolean := false;
begin
  if v_empresa is null then
    raise exception 'El usuario no tiene una empresa asociada (empresa_id nulo).'
      using errcode = '42501';
  end if;

  if p_client_uuid is null then
    raise exception 'Falta client_uuid (clave de idempotencia).' using errcode = '22023';
  end if;

  if p_metodo not in ('Efectivo', 'Nequi/Daviplata', 'Bold') then
    raise exception 'Método de pago inválido: %', p_metodo using errcode = '22023';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'El parámetro items debe ser un arreglo JSON.' using errcode = '22023';
  end if;

  select id into v_venta_id
    from public.ventas
   where empresa_id = v_empresa
     and client_uuid = p_client_uuid
   limit 1;

  if v_venta_id is not null then
    select * into v_corte
      from public.cortes_caja
     where empresa_id = v_empresa and fecha = public.hoy_negocio();
    return jsonb_build_object(
      'venta_id',  v_venta_id,
      'duplicada', true,
      'corte',     to_jsonb(v_corte)
    );
  end if;

  select coalesce(e.permitir_stock_negativo, false) into v_permitir_negativo
    from public.empresas e
   where e.id = v_empresa;
  v_permitir_negativo := coalesce(v_permitir_negativo, false);

  for v_item in select value from jsonb_array_elements(p_items) as t(value)
  loop
    v_es_comun := coalesce((v_item->>'esComun')::boolean, false);
    if v_es_comun then
      continue;
    end if;

    v_id  := (v_item->>'id')::uuid;
    v_qty := coalesce((v_item->>'qty')::integer, 0);

    if v_id is null then
      continue;
    end if;

    if v_qty <= 0 then
      raise exception 'Cantidad inválida (%) para el producto %.', v_qty, v_id
        using errcode = '22023';
    end if;

    update public.productos
       set stock_actual = stock_actual - v_qty
     where id = v_id
       and empresa_id = v_empresa
       and (v_permitir_negativo or stock_actual >= v_qty);

    if not found then
      raise exception
        'Stock insuficiente o producto no disponible (id=%, requerido=%).',
        v_id, v_qty
        using errcode = 'P0001';
    end if;
  end loop;

  insert into public.ventas (empresa_id, total, items, metodo_pago, client_uuid, created_at)
  values (v_empresa, p_total, coalesce(p_items, '[]'::jsonb), p_metodo, p_client_uuid,
          coalesce(p_created_at, now()))
  returning id into v_venta_id;

  select * into v_corte from public.sumar_corte_caja(p_total, p_metodo);

  return jsonb_build_object(
    'venta_id',  v_venta_id,
    'duplicada', false,
    'corte',     to_jsonb(v_corte)
  );
end;
$$;

grant execute on function public.registrar_venta_offline(uuid, text, numeric, jsonb, timestamptz)
  to authenticated;

-- ── 3c) registrar_venta_fiado ───────────────────────────────────────────────
create or replace function public.registrar_venta_fiado(
  p_client_uuid uuid,
  p_cliente_id  uuid,
  p_total       numeric,
  p_items       jsonb,
  p_descripcion text default null,
  p_created_at  timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_empresa   uuid := public.mi_empresa();
  v_item      jsonb;
  v_id        uuid;
  v_qty       integer;
  v_es_comun  boolean;
  v_venta_id  uuid;
  v_fiado     jsonb;
  v_saldo     numeric;
  v_permitir_negativo boolean := false;
begin
  if v_empresa is null then
    raise exception 'El usuario no tiene una empresa asociada (empresa_id nulo).'
      using errcode = '42501';
  end if;

  if p_client_uuid is null then
    raise exception 'Falta client_uuid (clave de idempotencia).' using errcode = '22023';
  end if;

  if p_cliente_id is null then
    raise exception 'Una venta fiada requiere un cliente (cliente_id nulo).'
      using errcode = '22023';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'El parámetro items debe ser un arreglo JSON.' using errcode = '22023';
  end if;

  if p_total is null or p_total <= 0 then
    raise exception 'El total de la venta fiada debe ser mayor que cero.'
      using errcode = '22023';
  end if;

  select id into v_venta_id
    from public.ventas
   where empresa_id = v_empresa
     and client_uuid = p_client_uuid
   limit 1;

  if v_venta_id is not null then
    select saldo_pendiente into v_saldo
      from public.clientes
     where id = p_cliente_id and empresa_id = v_empresa;
    return jsonb_build_object(
      'venta_id',        v_venta_id,
      'duplicada',       true,
      'cliente_id',      p_cliente_id,
      'saldo_pendiente', coalesce(v_saldo, 0)
    );
  end if;

  select coalesce(e.permitir_stock_negativo, false) into v_permitir_negativo
    from public.empresas e
   where e.id = v_empresa;
  v_permitir_negativo := coalesce(v_permitir_negativo, false);

  for v_item in select value from jsonb_array_elements(p_items) as t(value)
  loop
    v_es_comun := coalesce((v_item->>'esComun')::boolean, false);
    if v_es_comun then
      continue;
    end if;

    v_id  := (v_item->>'id')::uuid;
    v_qty := coalesce((v_item->>'qty')::integer, 0);

    if v_id is null then
      continue;
    end if;

    if v_qty <= 0 then
      raise exception 'Cantidad inválida (%) para el producto %.', v_qty, v_id
        using errcode = '22023';
    end if;

    update public.productos
       set stock_actual = stock_actual - v_qty
     where id = v_id
       and empresa_id = v_empresa
       and (v_permitir_negativo or stock_actual >= v_qty);

    if not found then
      raise exception
        'Stock insuficiente o producto no disponible (id=%, requerido=%).',
        v_id, v_qty
        using errcode = 'P0001';
    end if;
  end loop;

  insert into public.ventas (empresa_id, total, items, metodo_pago, client_uuid, created_at)
  values (v_empresa, p_total, coalesce(p_items, '[]'::jsonb), 'Fiado', p_client_uuid,
          coalesce(p_created_at, now()))
  returning id into v_venta_id;

  v_fiado := public.registrar_fiado(
    p_cliente_id,
    'cargo',
    p_total,
    coalesce(nullif(btrim(coalesce(p_descripcion, '')), ''), 'Venta a crédito (POS)'),
    v_venta_id
  );
  v_saldo := (v_fiado->>'saldo_pendiente')::numeric;

  -- El fiado NO suma al corte de caja (no es efectivo recibido).
  return jsonb_build_object(
    'venta_id',        v_venta_id,
    'duplicada',       false,
    'cliente_id',      p_cliente_id,
    'saldo_pendiente', coalesce(v_saldo, 0)
  );
end;
$$;

grant execute on function public.registrar_venta_fiado(uuid, uuid, numeric, jsonb, text, timestamptz)
  to authenticated;

-- ── 3d) registrar_venta_mixta ───────────────────────────────────────────────
create or replace function public.registrar_venta_mixta(
  p_client_uuid uuid,
  p_pagos       jsonb,
  p_total       numeric,
  p_items       jsonb,
  p_created_at  timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_empresa    uuid := public.mi_empresa();
  v_item       jsonb;
  v_id         uuid;
  v_qty        integer;
  v_es_comun   boolean;
  v_venta_id   uuid;
  v_corte      public.cortes_caja;
  v_n          integer;
  v_distintos  integer;
  v_suma       numeric(14, 2);
  v_metodo     text;
  v_permitir_negativo boolean := false;
begin
  if v_empresa is null then
    raise exception 'El usuario no tiene una empresa asociada (empresa_id nulo).'
      using errcode = '42501';
  end if;

  if p_client_uuid is null then
    raise exception 'Falta client_uuid (clave de idempotencia).' using errcode = '22023';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'El parámetro items debe ser un arreglo JSON.' using errcode = '22023';
  end if;

  if p_pagos is null
     or jsonb_typeof(p_pagos) <> 'array'
     or jsonb_array_length(p_pagos) = 0 then
    raise exception 'El desglose de pagos debe ser un arreglo JSON con al menos un medio de pago.'
      using errcode = '22023';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_pagos) as t(p)
    where jsonb_typeof(t.p) <> 'object'
       or coalesce(t.p->>'metodo', '') not in ('Efectivo', 'Nequi/Daviplata', 'Bold')
       or jsonb_typeof(t.p->'monto') <> 'number'
       or case
            when jsonb_typeof(t.p->'monto') = 'number'
              then round((t.p->>'monto')::numeric, 2) <= 0
            else false
          end
  ) then
    raise exception
      'Desglose de pagos inválido: cada entrada necesita un medio de caja (Efectivo, Nequi/Daviplata o Bold) y un monto mayor que cero.'
      using errcode = '22023';
  end if;

  select
    count(*),
    count(distinct t.p->>'metodo'),
    coalesce(sum(round((t.p->>'monto')::numeric, 2)), 0)
  into v_n, v_distintos, v_suma
  from jsonb_array_elements(p_pagos) as t(p);

  if v_n <> v_distintos then
    raise exception 'El desglose repite un mismo medio de pago; agrupa su importe en una sola entrada.'
      using errcode = '22023';
  end if;

  if v_suma <> round(coalesce(p_total, 0), 2) then
    raise exception
      'El desglose de pagos suma % pero la venta es de %. Deben coincidir exactamente.',
      v_suma, round(coalesce(p_total, 0), 2)
      using errcode = '22023';
  end if;

  select id into v_venta_id
    from public.ventas
   where empresa_id = v_empresa
     and client_uuid = p_client_uuid
   limit 1;

  if v_venta_id is not null then
    select * into v_corte
      from public.cortes_caja
     where empresa_id = v_empresa and fecha = public.hoy_negocio();
    return jsonb_build_object(
      'venta_id',  v_venta_id,
      'duplicada', true,
      'corte',     to_jsonb(v_corte)
    );
  end if;

  select coalesce(e.permitir_stock_negativo, false) into v_permitir_negativo
    from public.empresas e
   where e.id = v_empresa;
  v_permitir_negativo := coalesce(v_permitir_negativo, false);

  for v_item in select value from jsonb_array_elements(p_items) as t(value)
  loop
    v_es_comun := coalesce((v_item->>'esComun')::boolean, false);
    if v_es_comun then
      continue;
    end if;

    v_id  := (v_item->>'id')::uuid;
    v_qty := coalesce((v_item->>'qty')::integer, 0);

    if v_id is null then
      continue;
    end if;

    if v_qty <= 0 then
      raise exception 'Cantidad inválida (%) para el producto %.', v_qty, v_id
        using errcode = '22023';
    end if;

    update public.productos
       set stock_actual = stock_actual - v_qty
     where id = v_id
       and empresa_id = v_empresa
       and (v_permitir_negativo or stock_actual >= v_qty);

    if not found then
      raise exception
        'Stock insuficiente o producto no disponible (id=%, requerido=%).',
        v_id, v_qty
        using errcode = 'P0001';
    end if;
  end loop;

  v_metodo := case when v_n = 1 then p_pagos->0->>'metodo' else 'Mixto' end;

  insert into public.ventas (
    empresa_id, total, items, metodo_pago, pagos, client_uuid, created_at
  )
  values (
    v_empresa, p_total, coalesce(p_items, '[]'::jsonb), v_metodo, p_pagos,
    p_client_uuid, coalesce(p_created_at, now())
  )
  returning id into v_venta_id;

  select * into v_corte from public.sumar_corte_mixto(p_pagos);

  return jsonb_build_object(
    'venta_id',  v_venta_id,
    'duplicada', false,
    'metodo',    v_metodo,
    'corte',     to_jsonb(v_corte)
  );
end;
$$;

grant execute on function public.registrar_venta_mixta(uuid, jsonb, numeric, jsonb, timestamptz)
  to authenticated;

commit;

-- Verificación rápida:
--   select id, permitir_stock_negativo from public.empresas where id = public.mi_empresa();
--   select public.actualizar_permitir_stock_negativo(true);
--   -- Vender más unidades de las que hay y comprobar el negativo real:
--   select id, descripcion, stock_actual from public.productos
--    where empresa_id = public.mi_empresa() and stock_actual < 0;

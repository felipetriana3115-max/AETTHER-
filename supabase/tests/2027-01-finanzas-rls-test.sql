-- ============================================================================
-- PRUEBAS — Bloque 1 Finanzas (RLS entre 2 tenants + mes vacío + autoconsumo)
-- ----------------------------------------------------------------------------
-- Pegar COMPLETO en Supabase → SQL Editor y ejecutar. Todo corre dentro de una
-- transacción que termina en ROLLBACK: no deja datos ni cambia stock.
--
-- ANTES: reemplaza los dos UUID de abajo por usuarios reales (auth.users.id)
-- que sean empresa_admin de DOS empresas DISTINTAS:
--   select id, email, rol, empresa_id from public.usuarios where rol = 'empresa_admin';
--
-- Resultado esperado: una lista de NOTICE "OK ..." y al final "TODAS LAS
-- PRUEBAS PASARON". Cualquier fallo aborta con "FALLO: ...".
-- ============================================================================

begin;

select set_config('test.user_a', '00000000-0000-0000-0000-00000000000A', true),   -- ← CAMBIAR
       set_config('test.user_b', '00000000-0000-0000-0000-00000000000B', true);   -- ← CAMBIAR

-- Empresas de cada usuario (como postgres, antes de cambiar de rol).
select set_config('test.tenant_a',
         coalesce((select empresa_id::text from public.usuarios
                    where id = current_setting('test.user_a')::uuid), ''), true),
       set_config('test.tenant_b',
         coalesce((select empresa_id::text from public.usuarios
                    where id = current_setting('test.user_b')::uuid), ''), true);

do $$
begin
  if current_setting('test.tenant_a') = '' or current_setting('test.tenant_b') = '' then
    raise exception 'FALLO: alguno de los usuarios no existe o no tiene empresa_id.';
  end if;
  if current_setting('test.tenant_a') = current_setting('test.tenant_b') then
    raise exception 'FALLO: los dos usuarios pertenecen a la MISMA empresa.';
  end if;
  raise notice 'OK setup: tenant A=% / tenant B=%',
    current_setting('test.tenant_a'), current_setting('test.tenant_b');
end $$;

-- Producto de A con stock para probar autoconsumo (si no hay, se omite).
select set_config('test.prod_a', coalesce((
  select p.id::text from public.productos p
   where p.empresa_id = current_setting('test.tenant_a')::uuid
     and p.deleted_at is null
     and coalesce(p.stock_actual, 0) >= 1
     and (coalesce(p.precio_costo, 0) > 0 or coalesce(p.precio_venta, 0) > 0)
   order by p.stock_actual desc
   limit 1), ''), true);

-- ════════════════════════ COMO USUARIO A ════════════════════════
select set_config('request.jwt.claims',
  json_build_object('sub', current_setting('test.user_a'), 'role', 'authenticated')::text, true);
set local role authenticated;

do $$
declare
  v_a   uuid := current_setting('test.tenant_a')::uuid;
  v_rep jsonb;
begin
  -- 1) Alta directa permitida
  insert into public.cash_expenses (category, amount, description)
  values ('store_expense', 1000, 'TEST arriendo'), ('owner_draw', 500, 'TEST retiro'),
         ('inventory', 7000, 'TEST pago proveedor');
  raise notice 'OK A puede registrar gastos propios';

  -- 2) Autoconsumo directo (saltándose el RPC) debe rechazarse por RLS
  begin
    insert into public.cash_expenses (category, amount, quantity, unit_cost, cost_basis)
    values ('self_consumption', 100, 1, 100, 'exact');
    raise exception 'FALLO: insert directo de self_consumption fue aceptado';
  exception when insufficient_privilege then
    raise notice 'OK self_consumption directo rechazado (RLS)';
  end;

  -- 3) Monto <= 0 rechazado
  begin
    insert into public.cash_expenses (category, amount) values ('other', 0);
    raise exception 'FALLO: amount = 0 fue aceptado';
  exception when check_violation then
    raise notice 'OK amount > 0 obligatorio';
  end;

  -- 4) El reporte ve los gastos y NO mezcla inventory con COGS/gastos
  v_rep := public.get_financial_report_summary(v_a, public.hoy_negocio(), public.hoy_negocio());
  if (v_rep->'layer1_store_health'->>'store_expenses')::numeric < 1000 then
    raise exception 'FALLO: store_expenses no incluye el gasto de prueba: %', v_rep->'layer1_store_health';
  end if;
  if (v_rep->'layer1_store_health'->>'inventory_purchases_cash')::numeric < 7000 then
    raise exception 'FALLO: inventory_purchases_cash no refleja el pago';
  end if;
  if (v_rep->'layer1_store_health'->>'operating_expenses')::numeric
     <> (v_rep->'layer1_store_health'->>'store_expenses')::numeric
      + (v_rep->'layer1_store_health'->>'other_expenses')::numeric then
    raise exception 'FALLO: operating_expenses incluye categorías ajenas (¿inventory?)';
  end if;
  if (v_rep->'layer2_owner_wallet'->>'cash_draws')::numeric < 500 then
    raise exception 'FALLO: cash_draws no refleja el retiro';
  end if;
  if jsonb_array_length(v_rep->'daily_series') <> 30 then
    raise exception 'FALLO: la serie diaria no tiene 30 puntos';
  end if;
  raise notice 'OK reporte A: %', v_rep->'layer1_store_health';
end $$;

-- 5) Autoconsumo transaccional + idempotencia + stock insuficiente
do $$
declare
  v_prod  uuid;
  v_s0    numeric;
  v_s1    numeric;
  v_r     jsonb;
  v_neg   boolean;
  v_uuid  uuid := gen_random_uuid();
begin
  if current_setting('test.prod_a') = '' then
    raise notice 'SKIP autoconsumo: A no tiene productos con stock >= 1 y precio';
    return;
  end if;
  v_prod := current_setting('test.prod_a')::uuid;
  select stock_actual into v_s0 from public.productos where id = v_prod;

  v_r := public.record_self_consumption(v_prod, 1, 'TEST autoconsumo', null, 'manual', v_uuid);
  select stock_actual into v_s1 from public.productos where id = v_prod;
  if v_s1 <> v_s0 - 1 or (v_r->>'duplicated')::boolean then
    raise exception 'FALLO: autoconsumo no descontó 1 unidad (antes=%, después=%, r=%)', v_s0, v_s1, v_r;
  end if;
  if (v_r->>'amount')::numeric <= 0 then
    raise exception 'FALLO: autoconsumo sin monto a costo';
  end if;
  raise notice 'OK autoconsumo: %', v_r;

  v_r := public.record_self_consumption(v_prod, 1, 'TEST autoconsumo', null, 'manual', v_uuid);
  select stock_actual into v_s0 from public.productos where id = v_prod;
  if not (v_r->>'duplicated')::boolean or v_s0 <> v_s1 then
    raise exception 'FALLO: el reintento con el mismo client_uuid volvió a descontar';
  end if;
  raise notice 'OK reintento idempotente no duplica';

  -- El autoconsumo no se puede editar ni borrar (descuadraría inventario)
  update public.cash_expenses set amount = 1 where id = (v_r->>'expense_id')::uuid;
  if found then raise exception 'FALLO: se pudo editar un autoconsumo'; end if;
  raise notice 'OK autoconsumo inmutable vía API';

  select coalesce(permitir_stock_negativo, false) into v_neg
    from public.empresas where id = current_setting('test.tenant_a')::uuid;
  if not v_neg then
    begin
      perform public.record_self_consumption(v_prod, (v_s0 + 1000)::integer);
      raise exception 'FALLO: autoconsumo sin stock suficiente fue aceptado';
    exception when raise_exception then
      if sqlerrm like 'FALLO%' then raise; end if;
      raise notice 'OK stock insuficiente rechazado (P0001): %', sqlerrm;
    end;
    select stock_actual into v_s1 from public.productos where id = v_prod;
    if v_s1 <> v_s0 then raise exception 'FALLO: el rollback no restauró el stock'; end if;
    raise notice 'OK el fallo no tocó el stock';
  end if;
end $$;

-- ════════════════════════ COMO USUARIO B ════════════════════════
reset role;
select set_config('request.jwt.claims',
  json_build_object('sub', current_setting('test.user_b'), 'role', 'authenticated')::text, true);
set local role authenticated;

do $$
declare
  v_a   uuid := current_setting('test.tenant_a')::uuid;
  v_b   uuid := current_setting('test.tenant_b')::uuid;
  v_n   bigint;
  v_rep jsonb;
begin
  -- 6) B no ve nada de A
  select count(*) into v_n from public.cash_expenses where empresa_id = v_a;
  if v_n <> 0 then raise exception 'FALLO: B ve % salidas de A', v_n; end if;
  select count(*) into v_n from public.financial_settings where empresa_id = v_a;
  if v_n <> 0 then raise exception 'FALLO: B ve la configuración de A'; end if;
  raise notice 'OK SELECT aislado';

  -- 7) B no puede insertar en A
  begin
    insert into public.cash_expenses (empresa_id, category, amount) values (v_a, 'other', 1);
    raise exception 'FALLO: B insertó en A';
  exception when insufficient_privilege then
    raise notice 'OK INSERT cruzado rechazado';
  end;

  -- 8) B no puede modificar ni borrar filas de A
  update public.cash_expenses set amount = 1 where empresa_id = v_a;
  get diagnostics v_n = row_count;
  if v_n <> 0 then raise exception 'FALLO: B actualizó % filas de A', v_n; end if;
  delete from public.cash_expenses where empresa_id = v_a;
  get diagnostics v_n = row_count;
  if v_n <> 0 then raise exception 'FALLO: B borró % filas de A', v_n; end if;
  raise notice 'OK UPDATE/DELETE cruzado = 0 filas';

  -- 9) B no puede pedir el reporte de A
  begin
    perform public.get_financial_report_summary(v_a, null, null);
    raise exception 'FALLO: B obtuvo el reporte de A';
  exception when insufficient_privilege then
    raise notice 'OK reporte cruzado rechazado';
  end;

  -- 10) B no puede consumir inventario de A
  if current_setting('test.prod_a') <> '' then
    begin
      perform public.record_self_consumption(current_setting('test.prod_a')::uuid, 1);
      raise exception 'FALLO: B descontó inventario de A';
    exception when no_data_found then
      raise notice 'OK autoconsumo cruzado rechazado (P0002)';
    end;
  end if;

  -- 11) MES VACÍO: sin errores, ceros y porcentajes nulos (no división por cero)
  v_rep := public.get_financial_report_summary(v_b, date '2000-01-01', date '2000-01-31');
  if (v_rep->'layer1_store_health'->>'net_revenue')::numeric <> 0
     or (v_rep->'layer1_store_health'->>'cogs')::numeric <> 0
     or (v_rep->'layer1_store_health'->'gross_margin_pct') <> 'null'::jsonb
     or (v_rep->'cogs_coverage'->'exact_pct') <> 'null'::jsonb
     or (v_rep->'operational'->'avg_ticket') <> 'null'::jsonb
     or (v_rep->'layer2_owner_wallet'->>'traffic_light') <> 'red'
     or (v_rep->'layer2_owner_wallet'->>'traffic_light_reason') <> 'no_profit'
     or jsonb_array_length(v_rep->'daily_series') <> 30
     or jsonb_array_length(v_rep->'top_products') <> 0 then
    raise exception 'FALLO: mes vacío inesperado: %', v_rep;
  end if;
  raise notice 'OK mes vacío: %', v_rep->'layer2_owner_wallet';

  -- 12) Rango invertido se normaliza
  v_rep := public.get_financial_report_summary(v_b, date '2000-01-31', date '2000-01-01');
  if not (v_rep->'meta'->>'range_inverted')::boolean
     or v_rep->'meta'->>'start_date' <> '2000-01-01' then
    raise exception 'FALLO: rango invertido mal normalizado: %', v_rep->'meta';
  end if;
  raise notice 'OK rango invertido normalizado';

  -- 13) Rango > 366 días rechazado
  begin
    perform public.get_financial_report_summary(v_b, date '2000-01-01', date '2002-01-01');
    raise exception 'FALLO: rango de 2 años aceptado';
  exception when invalid_parameter_value then
    raise notice 'OK rango máximo validado';
  end;
end $$;

-- ════════════════════════ COMO ANÓNIMO ════════════════════════
reset role;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

do $$
begin
  begin
    perform public.get_financial_report_summary(current_setting('test.tenant_a')::uuid, null, null);
    raise exception 'FALLO: anon ejecutó el reporte';
  exception when insufficient_privilege then
    raise notice 'OK anon sin acceso al RPC';
  end;
  begin
    perform 1 from public.cash_expenses limit 1;
    raise exception 'FALLO: anon leyó cash_expenses';
  exception when insufficient_privilege then
    raise notice 'OK anon sin acceso a la tabla';
  end;
  raise notice '══ TODAS LAS PRUEBAS PASARON ══';
end $$;

rollback;

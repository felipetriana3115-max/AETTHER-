-- ============================================================================
-- PRUEBAS — Notificaciones (RLS entre 2 empresas, rol, tope y cooldown)
-- ----------------------------------------------------------------------------
-- Pegar COMPLETO en Supabase → SQL Editor y ejecutar. No hay que editar nada:
-- elige solo dos empresa_admin de dos empresas ACTIVAS distintas.
--
-- Todo corre en una transacción que termina en ROLLBACK: no deja datos. Durante
-- la prueba cambia el rol de un usuario y crea filas TEST, y todo se revierte.
--
-- RESULTADO: si termina sin error, TODAS las pruebas pasaron. Cualquier fallo
-- aborta con "FALLO: ..." (el editor puede no mostrar los NOTICE "OK ...").
-- ============================================================================

begin;

select set_config('test.user_a', '', true), set_config('test.user_b', '', true);

with admins as (
  select distinct on (u.empresa_id) u.id, u.empresa_id
    from public.usuarios u join public.empresas e on e.id = u.empresa_id
   where u.rol = 'empresa_admin' and e.estado = 'ACTIVO'
   order by u.empresa_id, u.id
), dos as (
  select *, row_number() over (order by empresa_id) as n from admins limit 2
)
select set_config('test.user_'   || case n when 1 then 'a' else 'b' end, id::text, true),
       set_config('test.tenant_' || case n when 1 then 'a' else 'b' end, empresa_id::text, true)
  from dos;

do $$
begin
  if current_setting('test.user_a') = '' or current_setting('test.user_b') = '' then
    raise exception 'FALLO: se necesitan dos empresas ACTIVAS con empresa_admin para probar.';
  end if;
end $$;

-- Punto de partida limpio para A y B (se revierte con el ROLLBACK final).
delete from public.notifications            where user_id in (current_setting('test.user_a')::uuid, current_setting('test.user_b')::uuid);
delete from public.push_subscriptions       where user_id in (current_setting('test.user_a')::uuid, current_setting('test.user_b')::uuid);
delete from public.notification_preferences where user_id in (current_setting('test.user_a')::uuid, current_setting('test.user_b')::uuid);

-- Producto, ventas y orden de prueba en A (para la rotación).
do $$
declare
  v_a uuid := current_setting('test.tenant_a')::uuid;
  v_p uuid;
begin
  insert into public.productos (empresa_id, descripcion, codigo_barras, tipo, precio_costo,
                                margen_ganancia, precio_venta, stock_actual, stock_minimo)
  values (v_a, 'TEST notificaciones', 'TEST-NOTIF-' || gen_random_uuid(), 'unidad', 1000, 0, 2000, 7, 0)
  returning id into v_p;
  perform set_config('test.prod', v_p::text, true);

  insert into public.ventas (empresa_id, items, total, metodo_pago, estado, devuelto_items, devuelto_total)
  values
    (v_a, jsonb_build_array(jsonb_build_object('id', v_p, 'nombre', 'TEST', 'qty', 5, 'precio', 2000)),
     10000, 'Efectivo', 'Pagado', '{"0": 2}', 4000),
    (v_a, jsonb_build_array(jsonb_build_object('id', v_p, 'nombre', 'TEST', 'qty', 9, 'precio', 2000)),
     18000, 'Efectivo', 'Reembolsado', '{}', 0);
  -- `items` es JSON en la base real (text en 2026-08-crear-compras.sql): un string
  -- JSON entre comillas vale para ambos tipos.
  insert into public.compras (empresa_id, proveedor, items, unidades, costo, estado, producto_id)
  values (v_a, 'TEST', '"TEST notificaciones"', 12, 12000, 'Pendiente', v_p);
end $$;

-- ════════════════════════ COMO SERVIDOR (service_role) ════════════════════════
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

do $$
declare
  v_ua uuid := current_setting('test.user_a')::uuid;
  v_ub uuid := current_setting('test.user_b')::uuid;
  v_ta uuid := current_setting('test.tenant_a')::uuid;
  v_tb uuid := current_setting('test.tenant_b')::uuid;
  v_id uuid;
  v_id2 uuid;
  v_r  jsonb;
  v_x  jsonb;
begin
  -- 1) Alertas legítimas para A y B
  insert into public.notifications (empresa_id, user_id, dedupe_key, category, severity, severity_score, title, message)
  values (v_ta, v_ua, 'test:rojo', 'billetera', 'critical', 100, 'TEST A', 'mensaje A')
  returning id into v_id;
  insert into public.notifications (empresa_id, user_id, dedupe_key, category, severity, title, message)
  values (v_tb, v_ub, 'test:rojo', 'billetera', 'critical', 'TEST B', 'mensaje B');
  perform set_config('test.notif_a', v_id::text, true);

  -- 2) Ni service_role puede cruzar usuario y empresa
  begin
    insert into public.notifications (empresa_id, user_id, dedupe_key, category, severity, title, message)
    values (v_ta, v_ub, 'test:cruce', 'compras', 'warning', 'x', 'x');
    raise exception 'FALLO: se aceptó una alerta de A para un usuario de B';
  exception when insufficient_privilege then raise notice 'OK cruce usuario/empresa rechazado'; end;
  begin
    insert into public.push_subscriptions (empresa_id, user_id, endpoint, p256dh, auth)
    values (v_tb, v_ua, 'https://push.test/cruce', 'k', 'a');
    raise exception 'FALLO: se aceptó una suscripción cruzada';
  exception when insufficient_privilege then raise notice 'OK suscripción cruzada rechazada'; end;

  -- 3) Misma alerta, mismo día → una sola fila
  begin
    insert into public.notifications (empresa_id, user_id, dedupe_key, category, severity, title, message)
    values (v_ta, v_ua, 'test:rojo', 'billetera', 'critical', 'dup', 'dup');
    raise exception 'FALLO: se duplicó la alerta del día';
  exception when unique_violation then raise notice 'OK deduplicación diaria'; end;

  -- 4) Sin dispositivo no hay push
  v_r := public.notif_reservar_push(v_id, 'critical', 24);
  if v_r->>'motivo' <> 'sin_dispositivo' then raise exception 'FALLO: esperaba sin_dispositivo: %', v_r; end if;

  insert into public.push_subscriptions (empresa_id, user_id, endpoint, p256dh, auth)
  values (v_ta, v_ua, 'https://push.test/a-' || gen_random_uuid(), 'clave', 'auth'),
         (v_tb, v_ub, 'https://push.test/b-' || gen_random_uuid(), 'clave', 'auth');

  -- 5) Preferencias: general y por categoría
  insert into public.notification_preferences (empresa_id, user_id, push_enabled) values (v_ta, v_ua, false);
  v_r := public.notif_reservar_push(v_id, 'critical', 24);
  if v_r->>'motivo' <> 'push_desactivado' then raise exception 'FALLO: ignoró el interruptor general: %', v_r; end if;
  update public.notification_preferences set push_enabled = true, cat_billetera = false where user_id = v_ua;
  v_r := public.notif_reservar_push(v_id, 'critical', 24);
  if v_r->>'motivo' <> 'categoria_silenciada' then raise exception 'FALLO: ignoró la categoría: %', v_r; end if;
  delete from public.notification_preferences where user_id = v_ua;
  raise notice 'OK preferencias respetadas';

  -- 6) Reserva única
  v_r := public.notif_reservar_push(v_id, 'critical', 24);
  if not (v_r->>'ok')::boolean then raise exception 'FALLO: no reservó: %', v_r; end if;
  v_r := public.notif_reservar_push(v_id, 'critical', 24);
  if v_r->>'motivo' <> 'ya_enviada' then raise exception 'FALLO: reservó dos veces: %', v_r; end if;

  -- 7) Franja ocupada → tope diario
  insert into public.notifications (empresa_id, user_id, dedupe_key, category, severity, title, message)
  values (v_ta, v_ua, 'test:otra', 'costos', 'warning', 'otra', 'otra') returning id into v_id2;
  v_r := public.notif_reservar_push(v_id2, 'critical', 24);
  if v_r->>'motivo' <> 'franja_ocupada' then raise exception 'FALLO: superó el tope: %', v_r; end if;
  raise notice 'OK tope por franja';

  -- 8) Cooldown: la de ayer bloquea salvo que empeore 50 % o más
  update public.notifications
     set business_date = business_date - 1, push_date = push_date - 1, pushed_at = pushed_at - interval '20 hours'
   where id = v_id;
  insert into public.notifications (empresa_id, user_id, dedupe_key, category, severity, severity_score, title, message)
  values (v_ta, v_ua, 'test:rojo', 'billetera', 'critical', 149, 'hoy', 'hoy') returning id into v_id2;
  v_r := public.notif_reservar_push(v_id2, 'critical', 24);
  if v_r->>'motivo' <> 'cooldown' then raise exception 'FALLO: no respetó el cooldown: %', v_r; end if;
  update public.notifications set severity_score = 150 where id = v_id2;
  v_r := public.notif_reservar_push(v_id2, 'critical', 24);
  if not (v_r->>'ok')::boolean then raise exception 'FALLO: bloqueó un empeoramiento fuerte: %', v_r; end if;
  raise notice 'OK cooldown y escalamiento';

  -- 9) Una alerta de un día anterior no sale como push
  insert into public.notifications (empresa_id, user_id, dedupe_key, category, severity, title, message, business_date)
  values (v_ta, v_ua, 'test:vieja', 'costos', 'warning', 'v', 'v', public.hoy_negocio() - 1) returning id into v_id2;
  v_r := public.notif_reservar_push(v_id2, 'morning', 24);
  if v_r->>'motivo' <> 'vencida' then raise exception 'FALLO: envió una alerta vencida: %', v_r; end if;

  -- 10) Reporte por destinatario: empresa correcta y claims restaurados
  v_r := public.notif_reporte_financiero(v_ua);
  if v_r->'meta'->>'tenant_id' <> v_ta::text then raise exception 'FALLO: reporte de otra empresa'; end if;
  v_r := public.notif_reporte_financiero(v_ub);
  if v_r->'meta'->>'tenant_id' <> v_tb::text then raise exception 'FALLO: reporte de otra empresa'; end if;
  if auth.uid() is not null then raise exception 'FALLO: la identidad quedó activa tras el reporte'; end if;
  raise notice 'OK reporte por destinatario, sin identidad residual';

  -- 11) Rotación: netas = 5 − 2 devueltas; la reembolsada no cuenta; 12 pendientes
  v_r := public.notif_rotacion_productos(v_ta);
  select x into v_x from jsonb_array_elements(v_r->'products') x
   where x->>'product_id' = current_setting('test.prod');
  if v_x is null or (v_x->>'units_sold')::numeric <> 3 or (v_x->>'pending_units')::numeric <> 12
     or (v_x->>'days_with_sales')::int <> 1 or (v_x->>'stock')::numeric <> 7
     or (v_x->>'last_sale')::date <> public.hoy_negocio() then
    raise exception 'FALLO: rotación inesperada: %', v_x;
  end if;
  v_r := public.notif_rotacion_productos(v_tb);
  if exists (select 1 from jsonb_array_elements(v_r->'products') x
              where x->>'product_id' = current_setting('test.prod')) then
    raise exception 'FALLO: la rotación de B incluye un producto de A';
  end if;
  raise notice 'OK rotación aislada y neta de devoluciones';
end $$;

-- ════════════════════════ COMO ADMIN A ════════════════════════
reset role;
select set_config('request.jwt.claims',
  json_build_object('sub', current_setting('test.user_a'), 'role', 'authenticated')::text, true);
set local role authenticated;

do $$
declare
  v_ua uuid := current_setting('test.user_a')::uuid;
  v_ta uuid := current_setting('test.tenant_a')::uuid;
  v_tb uuid := current_setting('test.tenant_b')::uuid;
  v_ub uuid := current_setting('test.user_b')::uuid;
  v_n  bigint;
begin
  -- 12) Lectura: lo suyo sí, lo ajeno no
  select count(*) into v_n from public.notifications;
  if v_n = 0 then raise exception 'FALLO: A no ve sus alertas'; end if;
  select count(*) into v_n from public.notifications where empresa_id <> v_ta or user_id <> v_ua;
  if v_n <> 0 then raise exception 'FALLO: A ve % alertas ajenas', v_n; end if;
  select count(id) into v_n from public.push_subscriptions;
  if v_n <> 1 then raise exception 'FALLO: A debería ver 1 dispositivo y ve %', v_n; end if;
  raise notice 'OK lectura aislada';

  -- 13) Puede marcar leída; no puede tocar nada más
  update public.notifications set read_at = now() where id = current_setting('test.notif_a')::uuid;
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'FALLO: A no pudo marcar leída su alerta'; end if;
  update public.notifications set read_at = now() where empresa_id = v_tb;
  get diagnostics v_n = row_count;
  if v_n <> 0 then raise exception 'FALLO: A marcó alertas de B'; end if;
  begin
    update public.notifications set message = 'hack';
    raise exception 'FALLO: A editó el contenido de una alerta';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.notifications (empresa_id, user_id, dedupe_key, category, severity, title, message)
    values (v_ta, v_ua, 'hack', 'compras', 'warning', 'x', 'x');
    raise exception 'FALLO: A creó una alerta a mano';
  exception when insufficient_privilege then null; end;
  begin
    delete from public.notifications;
    raise exception 'FALLO: A pudo borrar alertas';
  exception when insufficient_privilege then null; end;
  raise notice 'OK solo puede marcar leídas';

  -- 14) Suscripciones: ni claves ni escritura directa
  begin
    perform p256dh from public.push_subscriptions;
    raise exception 'FALLO: claves de cifrado expuestas';
  exception when insufficient_privilege then null; end;
  begin
    update public.push_subscriptions set active = false;
    raise exception 'FALLO: A escribió directo en push_subscriptions';
  exception when insufficient_privilege then null; end;
  raise notice 'OK suscripciones protegidas';

  -- 15) Preferencias: propias sí (con upsert), ajenas no
  insert into public.notification_preferences (cat_costos) values (false)
  on conflict (empresa_id, user_id) do update set cat_costos = excluded.cat_costos;
  insert into public.notification_preferences (cat_costos) values (true)
  on conflict (empresa_id, user_id) do update set cat_costos = excluded.cat_costos;
  select count(*) into v_n from public.notification_preferences
   where empresa_id = v_ta and user_id = v_ua and cat_costos;
  if v_n <> 1 then raise exception 'FALLO: A no pudo guardar sus preferencias'; end if;
  begin
    insert into public.notification_preferences (empresa_id, user_id) values (v_tb, v_ub);
    raise exception 'FALLO: A creó preferencias de B';
  exception when insufficient_privilege then null; end;
  raise notice 'OK preferencias propias';

  -- 16) Las RPC de servidor no son invocables por usuarios
  begin
    perform public.notif_reporte_financiero(v_ub);
    raise exception 'FALLO: A pidió el reporte de B';
  exception when insufficient_privilege then null; end;
  begin
    perform public.notif_rotacion_productos(v_tb);
    raise exception 'FALLO: A pidió la rotación de B';
  exception when insufficient_privilege then null; end;
  begin
    perform public.notif_reservar_push(current_setting('test.notif_a')::uuid, 'morning');
    raise exception 'FALLO: A reservó una push';
  exception when insufficient_privilege then null; end;
  raise notice 'OK RPC reservadas al servidor';
end $$;

-- ════════════ A DEJA DE SER ADMIN (empleado con permiso de reportes) ════════════
reset role;
update public.usuarios set rol = 'empresa_empleado', permissions = '{reportes}'
 where id = current_setting('test.user_a')::uuid;
set local role authenticated;

do $$
declare v_n bigint;
begin
  select (select count(*) from public.notifications)
       + (select count(id) from public.push_subscriptions)
       + (select count(*) from public.notification_preferences) into v_n;
  if v_n <> 0 then raise exception 'FALLO: un empleado ve % filas', v_n; end if;
  update public.notification_preferences set push_enabled = true;
  get diagnostics v_n = row_count;
  if v_n <> 0 then raise exception 'FALLO: un empleado cambió preferencias'; end if;
  begin
    insert into public.notification_preferences (push_enabled) values (true);
    raise exception 'FALLO: un empleado creó preferencias';
  exception when insufficient_privilege then null; end;
  raise notice 'OK empleado sin acceso, aunque tenga reportes';
end $$;

reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
do $$
declare
  v_id uuid;
  v_r  jsonb;
begin
  select id into v_id from public.notifications
   where user_id = current_setting('test.user_a')::uuid and dedupe_key = 'test:otra';
  v_r := public.notif_reservar_push(v_id, 'morning', 24);
  if v_r->>'motivo' <> 'destinatario_no_valido' then
    raise exception 'FALLO: reservó push para quien ya no es admin: %', v_r;
  end if;
  begin
    perform public.notif_reporte_financiero(current_setting('test.user_a')::uuid);
    raise exception 'FALLO: generó el reporte para un empleado';
  exception when insufficient_privilege then null; end;
  raise notice 'OK el servidor no envía a exadministradores';
end $$;

-- ════════════ SUPER_ADMIN: tampoco ve las alertas del negocio ════════════
reset role;
update public.usuarios set rol = 'super_admin' where id = current_setting('test.user_a')::uuid;
select set_config('request.jwt.claims',
  json_build_object('sub', current_setting('test.user_a'), 'role', 'authenticated')::text, true);
set local role authenticated;
do $$
declare v_n bigint;
begin
  select count(*) into v_n from public.notifications;
  if v_n <> 0 then raise exception 'FALLO: super_admin ve % alertas', v_n; end if;
  raise notice 'OK super_admin sin acceso';
end $$;

-- ════════════════════════ COMO ANÓNIMO ════════════════════════
reset role;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;
do $$
declare t text;
begin
  foreach t in array array['notifications', 'push_subscriptions', 'notification_preferences'] loop
    begin
      execute format('select 1 from public.%I limit 1', t);
      raise exception 'FALLO: anon leyó %', t;
    exception when insufficient_privilege then null; end;
  end loop;
  raise notice 'OK anon sin acceso';
  raise notice '══ TODAS LAS PRUEBAS PASARON ══';
end $$;

reset role;
rollback;

-- ============================================================================
-- Aether ERP — NOTIFICACIONES PROACTIVAS: campana, Web Push y preferencias
-- ----------------------------------------------------------------------------
-- Ejecutar en Supabase → SQL Editor. Idempotente, transaccional y ADITIVO:
--   • Crea 3 tablas (notifications, push_subscriptions, notification_preferences)
--     y 5 funciones (2 de trigger, 3 RPC de servidor).
--   • NO altera tablas, políticas RLS ni funciones existentes.
-- Reversión: supabase/2027-01-notificaciones-ROLLBACK.sql
-- Pruebas:   supabase/tests/2027-01-notificaciones-rls-test.sql
--
-- REQUISITOS: 2027-01-finanzas-salidas-autoconsumo.sql y sus previas.
--
-- QUIÉN ACCEDE: solo `empresa_admin`, y solo a SUS filas de SU empresa. Ni
-- empleados (aunque tengan 'reportes') ni super_admin. Por eso las políticas
-- comparan mi_rol() y no usan es_admin(), que también incluye a super_admin.
--
-- QUIÉN ESCRIBE: las alertas y las suscripciones las escribe el servidor con
-- service_role. El usuario solo puede marcar leídas y cambiar sus preferencias.
-- ============================================================================

begin;

-- ── 0) Verificación de prerrequisitos ───────────────────────────────────────
do $$
declare
  v_falta text[] := '{}';
  r record;
begin
  for r in
    select * from (values
      ('usuarios', 'id'), ('usuarios', 'empresa_id'), ('usuarios', 'rol'),
      ('empresas', 'id'), ('empresas', 'estado'),
      ('productos', 'id'), ('productos', 'empresa_id'), ('productos', 'descripcion'),
      ('productos', 'codigo_barras'), ('productos', 'stock_actual'),
      ('productos', 'stock_minimo'), ('productos', 'precio_costo'),
      ('productos', 'deleted_at'),
      ('ventas', 'empresa_id'), ('ventas', 'items'), ('ventas', 'estado'),
      ('ventas', 'devuelto_items'), ('ventas', 'created_at'),
      ('compras', 'empresa_id'), ('compras', 'producto_id'), ('compras', 'codigo_barras'),
      ('compras', 'unidades'), ('compras', 'estado'), ('compras', 'created_at')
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
    select unnest(array['mi_empresa', 'mi_rol', 'hoy_negocio', 'get_financial_report_summary']) as fn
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
end $$;

-- ── 1) Funciones de trigger ─────────────────────────────────────────────────
create or replace function public.notif_touch_updated_at()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- Defensa en profundidad: service_role salta RLS, así que un error del servidor
-- podría mezclar el usuario de una empresa con los datos de otra. Este trigger lo
-- impide para CUALQUIER rol. SECURITY DEFINER porque `usuarios` tiene RLS.
create or replace function public.notif_validar_destinatario()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not exists (
    select 1 from public.usuarios u
     where u.id = new.user_id
       and u.empresa_id = new.empresa_id
       and u.rol = 'empresa_admin'
  ) then
    raise exception 'El destinatario no es administrador de esa empresa.'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.notif_touch_updated_at()     from public, anon, authenticated;
revoke all on function public.notif_validar_destinatario() from public, anon, authenticated;

-- ── 2) notifications (campana) ──────────────────────────────────────────────
create table if not exists public.notifications (
  id              uuid primary key default gen_random_uuid(),
  empresa_id      uuid not null references public.empresas (id) on delete cascade,
  user_id         uuid not null references public.usuarios (id) on delete cascade,
  -- Identidad estable de la alerta, p. ej. 'billetera:rojo' o 'digest:manana'.
  dedupe_key      text not null check (char_length(dedupe_key) between 1 and 200),
  category        text not null
                    check (category in ('compras', 'billetera', 'costos', 'equilibrio', 'resumen')),
  severity        text not null check (severity in ('critical', 'warning', 'positive')),
  -- Magnitud comparable entre envíos de la misma alerta (p. ej. el déficit).
  severity_score  numeric not null default 0 check (severity_score >= 0),
  title           text not null check (char_length(title) between 1 and 120),
  message         text not null check (char_length(message) between 1 and 600),
  action_type     text not null default 'none'
                    check (action_type in ('none', 'open_reports', 'open_complete_costs',
                                           'open_purchases', 'open_new_order',
                                           'open_common_purchase')),
  action_payload  jsonb not null default '{}'::jsonb
                    check (jsonb_typeof(action_payload) = 'object'),
  business_date   date not null default public.hoy_negocio(),
  -- Solo los rellena notif_reservar_push().
  push_slot       text check (push_slot in ('morning', 'critical', 'closing')),
  push_date       date,
  pushed_at       timestamptz,
  read_at         timestamptz,
  created_at      timestamptz not null default now(),
  constraint notifications_push_coherente check (
    (pushed_at is null and push_slot is null and push_date is null)
    or (pushed_at is not null and push_slot is not null and push_date is not null)
  )
);

comment on table public.notifications is
  'Alertas de la campana, una fila por destinatario. Solo escribe service_role; el usuario marca read_at.';

-- La misma alerta aparece como máximo una vez al día en la campana.
create unique index if not exists notifications_dedupe_dia_key
  on public.notifications (empresa_id, user_id, dedupe_key, business_date);
-- Tope duro: una push por franja y día → máximo 3 al día, garantizado por índice.
create unique index if not exists notifications_push_franja_key
  on public.notifications (empresa_id, user_id, push_date, push_slot)
  where pushed_at is not null;
create index if not exists notifications_usuario_fecha_idx
  on public.notifications (empresa_id, user_id, created_at desc);
create index if not exists notifications_no_leidas_idx
  on public.notifications (empresa_id, user_id)
  where read_at is null;

drop trigger if exists notifications_validar on public.notifications;
create trigger notifications_validar
  before insert or update of empresa_id, user_id on public.notifications
  for each row execute function public.notif_validar_destinatario();

alter table public.notifications enable row level security;
alter table public.notifications force row level security;

drop policy if exists notifications_select on public.notifications;
create policy notifications_select on public.notifications
  for select to authenticated
  using (
    empresa_id = public.mi_empresa()
    and user_id = auth.uid()
    and public.mi_rol() = 'empresa_admin'
  );

drop policy if exists notifications_update on public.notifications;
create policy notifications_update on public.notifications
  for update to authenticated
  using (
    empresa_id = public.mi_empresa()
    and user_id = auth.uid()
    and public.mi_rol() = 'empresa_admin'
  )
  with check (
    empresa_id = public.mi_empresa()
    and user_id = auth.uid()
    and public.mi_rol() = 'empresa_admin'
  );

-- Supabase concede todo por defecto a `authenticated`: se revoca y se concede
-- lo justo. El GRANT por columna hace que solo `read_at` sea editable.
revoke all on table public.notifications from public, anon, authenticated;
grant select on table public.notifications to authenticated;
grant update (read_at) on table public.notifications to authenticated;
grant select, insert, update, delete on table public.notifications to service_role;

-- ── 3) push_subscriptions (dispositivos) ────────────────────────────────────
create table if not exists public.push_subscriptions (
  id               uuid primary key default gen_random_uuid(),
  empresa_id       uuid not null references public.empresas (id) on delete cascade,
  user_id          uuid not null references public.usuarios (id) on delete cascade,
  -- Único GLOBAL: un navegador pertenece a una sola cuenta a la vez. Si otra
  -- persona inicia sesión y activa alertas, el endpoint se reasigna.
  endpoint         text not null unique
                     check (endpoint like 'https://%' and char_length(endpoint) <= 2048),
  p256dh           text not null check (char_length(p256dh) between 1 and 256),
  auth             text not null check (char_length(auth) between 1 and 128),
  user_agent       text check (user_agent is null or char_length(user_agent) <= 400),
  active           boolean not null default true,
  last_success_at  timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

comment on table public.push_subscriptions is
  'Suscripciones Web Push por dispositivo. Solo escribe service_role (API con JWT validado).';

create index if not exists push_subscriptions_activas_idx
  on public.push_subscriptions (empresa_id, user_id)
  where active;

drop trigger if exists push_subscriptions_validar on public.push_subscriptions;
create trigger push_subscriptions_validar
  before insert or update of empresa_id, user_id on public.push_subscriptions
  for each row execute function public.notif_validar_destinatario();

drop trigger if exists push_subscriptions_touch on public.push_subscriptions;
create trigger push_subscriptions_touch
  before update on public.push_subscriptions
  for each row execute function public.notif_touch_updated_at();

alter table public.push_subscriptions enable row level security;
alter table public.push_subscriptions force row level security;

drop policy if exists push_subscriptions_select on public.push_subscriptions;
create policy push_subscriptions_select on public.push_subscriptions
  for select to authenticated
  using (
    empresa_id = public.mi_empresa()
    and user_id = auth.uid()
    and public.mi_rol() = 'empresa_admin'
  );

-- Las claves de cifrado (p256dh, auth) no se exponen ni a su propio dueño.
revoke all on table public.push_subscriptions from public, anon, authenticated;
grant select (id, empresa_id, user_id, endpoint, user_agent, active, last_success_at,
              created_at, updated_at)
  on table public.push_subscriptions to authenticated;
grant select, insert, update, delete on table public.push_subscriptions to service_role;

-- ── 4) notification_preferences ─────────────────────────────────────────────
create table if not exists public.notification_preferences (
  empresa_id       uuid not null default public.mi_empresa()
                     references public.empresas (id) on delete cascade,
  user_id          uuid not null default auth.uid()
                     references public.usuarios (id) on delete cascade,
  push_enabled     boolean not null default true,
  cat_compras      boolean not null default true,
  cat_billetera    boolean not null default true,
  cat_costos       boolean not null default true,
  cat_equilibrio   boolean not null default true,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  primary key (empresa_id, user_id)
);

comment on table public.notification_preferences is
  'Preferencias por usuario y empresa. Sin fila = todo activado.';

drop trigger if exists notification_preferences_validar on public.notification_preferences;
create trigger notification_preferences_validar
  before insert or update of empresa_id, user_id on public.notification_preferences
  for each row execute function public.notif_validar_destinatario();

drop trigger if exists notification_preferences_touch on public.notification_preferences;
create trigger notification_preferences_touch
  before update on public.notification_preferences
  for each row execute function public.notif_touch_updated_at();

alter table public.notification_preferences enable row level security;
alter table public.notification_preferences force row level security;

drop policy if exists notification_preferences_select on public.notification_preferences;
create policy notification_preferences_select on public.notification_preferences
  for select to authenticated
  using (
    empresa_id = public.mi_empresa()
    and user_id = auth.uid()
    and public.mi_rol() = 'empresa_admin'
  );

drop policy if exists notification_preferences_insert on public.notification_preferences;
create policy notification_preferences_insert on public.notification_preferences
  for insert to authenticated
  with check (
    empresa_id = public.mi_empresa()
    and user_id = auth.uid()
    and public.mi_rol() = 'empresa_admin'
  );

drop policy if exists notification_preferences_update on public.notification_preferences;
create policy notification_preferences_update on public.notification_preferences
  for update to authenticated
  using (
    empresa_id = public.mi_empresa()
    and user_id = auth.uid()
    and public.mi_rol() = 'empresa_admin'
  )
  with check (
    empresa_id = public.mi_empresa()
    and user_id = auth.uid()
    and public.mi_rol() = 'empresa_admin'
  );

revoke all on table public.notification_preferences from public, anon, authenticated;
grant select, insert on table public.notification_preferences to authenticated;
grant update (push_enabled, cat_compras, cat_billetera, cat_costos, cat_equilibrio)
  on table public.notification_preferences to authenticated;
grant select, insert, update, delete on table public.notification_preferences to service_role;

-- ── 5) RPC notif_reporte_financiero (solo servidor) ─────────────────────────
-- get_financial_report_summary() exige auth.uid(), que en una tarea programada no
-- existe. En vez de duplicar o relajar ese RPC, se fija la identidad del
-- destinatario SOLO durante la llamada: así el reporte original ejecuta sus
-- mismas validaciones (pertenencia y permiso) y las mismas fórmulas.
--   • Ejecutable únicamente por service_role.
--   • Solo acepta un empresa_admin de una empresa ACTIVA; la empresa sale de
--     `usuarios`, nunca de un parámetro.
--   • Los claims previos se restauran al terminar. Si hay un error, Postgres los
--     revierte, porque set_config(..., true) es local a la transacción.
create or replace function public.notif_reporte_financiero(
  p_user_id     uuid,
  p_start_date  date default null,
  p_end_date    date default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_empresa      uuid;
  v_sub_previo   text := coalesce(current_setting('request.jwt.claim.sub', true), '');
  v_jwt_previo   text := coalesce(current_setting('request.jwt.claims', true), '');
  v_reporte      jsonb;
begin
  select u.empresa_id into v_empresa
    from public.usuarios u
    join public.empresas e on e.id = u.empresa_id
   where u.id = p_user_id
     and u.rol = 'empresa_admin'
     and e.estado = 'ACTIVO';

  if v_empresa is null then
    raise exception 'El destinatario no es administrador de una empresa activa.'
      using errcode = '42501';
  end if;

  perform set_config('request.jwt.claim.sub', p_user_id::text, true);
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user_id, 'role', 'authenticated')::text, true);

  v_reporte := public.get_financial_report_summary(v_empresa, p_start_date, p_end_date);

  perform set_config('request.jwt.claim.sub', v_sub_previo, true);
  perform set_config('request.jwt.claims', v_jwt_previo, true);

  return v_reporte;
end;
$$;

revoke all on function public.notif_reporte_financiero(uuid, date, date)
  from public, anon, authenticated;
grant execute on function public.notif_reporte_financiero(uuid, date, date) to service_role;

-- ── 6) RPC notif_rotacion_productos (solo servidor) ─────────────────────────
-- Datos CRUDOS de rotación; la clasificación (sí/no comprar) vive en el motor.
--   • Unidades netas de devoluciones, con el mismo criterio que el reporte.
--   • Los artículos comunes ("Varios") no cuentan: no tienen inventario.
--   • `created_at` se lee vía to_jsonb porque `productos` no está versionada: si
--     la columna no existe, llega null en vez de romper la función.
create or replace function public.notif_rotacion_productos(
  p_empresa_id  uuid,
  p_dias        integer default 30,
  p_historial   integer default 120
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_hoy        date := public.hoy_negocio();
  v_ini        date;
  v_hist_ts    timestamptz;
  v_productos  jsonb;
begin
  if p_empresa_id is null then
    raise exception 'Falta p_empresa_id.' using errcode = '22023';
  end if;
  if p_dias is null or p_dias < 1 or p_historial is null
     or p_historial < p_dias or p_historial > 366 then
    raise exception 'Rango inválido (dias=%, historial=%).', p_dias, p_historial
      using errcode = '22023';
  end if;

  v_ini     := v_hoy - (p_dias - 1);
  v_hist_ts := ((v_hoy - (p_historial - 1))::timestamp at time zone 'America/Bogota');

  with
  lineas as (
    select
      (v.created_at at time zone 'America/Bogota')::date as dia,
      case when e.item->>'id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           then (e.item->>'id')::uuid end as producto_id,
      greatest(
        case when (e.item->>'qty') ~ '^[0-9]+(\.[0-9]+)?$'
             then (e.item->>'qty')::numeric else 0 end
        - case when (v.devuelto_items->>((e.ord - 1)::text)) ~ '^[0-9]+(\.[0-9]+)?$'
               then (v.devuelto_items->>((e.ord - 1)::text))::numeric else 0 end,
        0) as qty
    from public.ventas v
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(v.items) = 'array' then v.items else '[]'::jsonb end
    ) with ordinality as e(item, ord)
    where v.empresa_id = p_empresa_id
      and v.created_at >= v_hist_ts
      and coalesce(v.estado, 'Pagado') <> 'Reembolsado'
      and jsonb_typeof(e.item) = 'object'
      and lower(coalesce(e.item->>'esComun', 'false')) <> 'true'
  ),
  ventas_prod as (
    select
      producto_id,
      coalesce(sum(qty) filter (where dia >= v_ini), 0)  as unidades,
      count(distinct dia) filter (where dia >= v_ini)    as dias_con_venta,
      max(dia)                                           as ultima_venta
    from lineas
    where producto_id is not null and qty > 0
    group by producto_id
  ),
  compras_vinculadas as (
    select
      coalesce(c.producto_id, p.id) as producto_id,
      c.estado, c.unidades,
      (c.created_at at time zone 'America/Bogota')::date as dia
    from public.compras c
    left join public.productos p
      on c.producto_id is null
     and nullif(btrim(c.codigo_barras), '') is not null
     and p.empresa_id = p_empresa_id
     and p.codigo_barras = c.codigo_barras
     and p.deleted_at is null
    where c.empresa_id = p_empresa_id
  ),
  compras_prod as (
    select
      producto_id,
      coalesce(sum(unidades) filter (where estado = 'Pendiente'), 0)               as pendientes,
      count(*) filter (where estado = 'Recibido' and dia > v_hoy - 60)             as compras_60d,
      max(dia) filter (where estado = 'Recibido')                                  as ultima_compra
    from compras_vinculadas
    where producto_id is not null
    group by producto_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'product_id',      p.id,
      'name',            p.descripcion,
      'stock',           coalesce(p.stock_actual, 0),
      'min_stock',       coalesce(p.stock_minimo, 0),
      'unit_cost',       coalesce(p.precio_costo, 0),
      'units_sold',      round(coalesce(vp.unidades, 0), 2),
      'days_with_sales', coalesce(vp.dias_con_venta, 0),
      'last_sale',       vp.ultima_venta,
      'pending_units',   coalesce(cp.pendientes, 0),
      'purchases_60d',   coalesce(cp.compras_60d, 0),
      'last_purchase',   cp.ultima_compra,
      'created_at',      to_jsonb(p)->>'created_at'
    ) order by coalesce(vp.unidades, 0) desc, p.id), '[]'::jsonb)
    into v_productos
    from public.productos p
    left join ventas_prod  vp on vp.producto_id = p.id
    left join compras_prod cp on cp.producto_id = p.id
   where p.empresa_id = p_empresa_id
     and p.deleted_at is null
     and (coalesce(p.stock_actual, 0) > 0
          or coalesce(vp.unidades, 0) > 0
          or coalesce(cp.pendientes, 0) > 0);

  return jsonb_build_object(
    'empresa_id', p_empresa_id,
    'as_of',      v_hoy,
    'days',       p_dias,
    'history_days', p_historial,
    'products',   v_productos
  );
end;
$$;

revoke all on function public.notif_rotacion_productos(uuid, integer, integer)
  from public, anon, authenticated;
grant execute on function public.notif_rotacion_productos(uuid, integer, integer) to service_role;

-- ── 7) RPC notif_reservar_push (solo servidor) ──────────────────────────────
-- Decide y RESERVA de forma atómica si una alerta puede salir como push. Se llama
-- ANTES de enviar: dos ejecuciones simultáneas nunca mandan la misma alerta.
-- Devuelve { ok, motivo }. Orden de las comprobaciones:
--   destinatario vigente → preferencias → dispositivo activo → franja/tope → cooldown.
-- El cooldown (24–72 h) solo se salta si la gravedad subió 50 % o más.
create or replace function public.notif_reservar_push(
  p_notification_id  uuid,
  p_slot             text,
  p_cooldown_horas   integer default 72
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_n         public.notifications;
  v_hoy       date := public.hoy_negocio();
  v_cooldown  interval := make_interval(hours => least(greatest(coalesce(p_cooldown_horas, 72), 24), 72));
  v_pref      public.notification_preferences;
  v_previa    numeric;
begin
  if p_slot is null or p_slot not in ('morning', 'critical', 'closing') then
    raise exception 'Franja inválida: %', p_slot using errcode = '22023';
  end if;

  select * into v_n from public.notifications where id = p_notification_id;
  if not found then
    raise exception 'La notificación no existe.' using errcode = 'P0002';
  end if;

  -- Serializa por usuario y relee ya con el candado tomado.
  perform pg_advisory_xact_lock(hashtextextended('notif_push:' || v_n.user_id::text, 0));
  select * into v_n from public.notifications where id = p_notification_id;
  if not found then
    raise exception 'La notificación no existe.' using errcode = 'P0002';
  end if;

  if v_n.pushed_at is not null then
    return jsonb_build_object('ok', false, 'motivo', 'ya_enviada');
  end if;
  -- Una alerta de ayer ya no es noticia: se queda solo en la campana.
  if v_n.business_date <> v_hoy then
    return jsonb_build_object('ok', false, 'motivo', 'vencida');
  end if;

  if not exists (
    select 1 from public.usuarios u
      join public.empresas e on e.id = u.empresa_id
     where u.id = v_n.user_id
       and u.empresa_id = v_n.empresa_id
       and u.rol = 'empresa_admin'
       and e.estado = 'ACTIVO'
  ) then
    return jsonb_build_object('ok', false, 'motivo', 'destinatario_no_valido');
  end if;

  -- Sin fila de preferencias = todo activado.
  select * into v_pref from public.notification_preferences
   where empresa_id = v_n.empresa_id and user_id = v_n.user_id;
  if found then
    if not v_pref.push_enabled then
      return jsonb_build_object('ok', false, 'motivo', 'push_desactivado');
    end if;
    if (v_n.category = 'compras'    and not v_pref.cat_compras)
       or (v_n.category = 'billetera'  and not v_pref.cat_billetera)
       or (v_n.category = 'costos'     and not v_pref.cat_costos)
       or (v_n.category = 'equilibrio' and not v_pref.cat_equilibrio) then
      return jsonb_build_object('ok', false, 'motivo', 'categoria_silenciada');
    end if;
  end if;

  if not exists (
    select 1 from public.push_subscriptions s
     where s.empresa_id = v_n.empresa_id and s.user_id = v_n.user_id and s.active
  ) then
    return jsonb_build_object('ok', false, 'motivo', 'sin_dispositivo');
  end if;

  if exists (
    select 1 from public.notifications x
     where x.empresa_id = v_n.empresa_id and x.user_id = v_n.user_id
       and x.push_date = v_hoy and x.push_slot = p_slot and x.pushed_at is not null
  ) then
    return jsonb_build_object('ok', false, 'motivo', 'franja_ocupada');
  end if;

  -- Los resúmenes diarios (categoría 'resumen') son contenido nuevo cada día:
  -- los limita la franja, no el cooldown.
  if v_n.category <> 'resumen' then
    select max(x.severity_score) into v_previa
      from public.notifications x
     where x.empresa_id = v_n.empresa_id and x.user_id = v_n.user_id
       and x.dedupe_key = v_n.dedupe_key
       and x.pushed_at > now() - v_cooldown;
    if v_previa is not null
       and not (v_n.severity_score > 0 and v_n.severity_score >= v_previa * 1.5) then
      return jsonb_build_object('ok', false, 'motivo', 'cooldown');
    end if;
  end if;

  update public.notifications
     set pushed_at = now(), push_date = v_hoy, push_slot = p_slot
   where id = v_n.id;

  return jsonb_build_object('ok', true, 'motivo', 'reservada');
end;
$$;

revoke all on function public.notif_reservar_push(uuid, text, integer)
  from public, anon, authenticated;
grant execute on function public.notif_reservar_push(uuid, text, integer) to service_role;

commit;

-- ============================================================================
-- VERIFICACIÓN RÁPIDA (a mano):
--   select tablename, policyname, cmd, roles from pg_policies
--    where tablename in ('notifications','push_subscriptions','notification_preferences')
--    order by 1, 3;   -- deben salir 6 políticas, todas {authenticated}
-- Pruebas completas: supabase/tests/2027-01-notificaciones-rls-test.sql
-- ============================================================================

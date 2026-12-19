-- =============================================================================
-- 2026-12  Eliminar empresa (panel de superadministrador)
-- =============================================================================
-- Borra una empresa SUSPENDIDA y TODOS sus datos en una sola transacción.
--
-- • NO toca RLS ni políticas: es una función nueva, SECURITY DEFINER, ejecutable
--   ÚNICAMENTE por service_role (la usa /api/admin/empresas DELETE, que antes
--   revalida el JWT y exige rol super_admin).
-- • No depende de que cada FK tenga ON DELETE CASCADE (productos/usuarios no
--   están versionados): recorre todas las tablas de `public` con columna
--   `empresa_id` y borra sus filas, reintentando en varias pasadas cuando una FK
--   entre tablas hijas exige otro orden. Al final borra la fila de `empresas`.
-- • Las cuentas de Supabase Auth (auth.users) las elimina el endpoint después,
--   con auth.admin.deleteUser.
-- =============================================================================

create or replace function public.eliminar_empresa(p_empresa_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_estado    text;
  v_tablas    text[];
  v_pend      text[];
  v_tabla     text;
  v_pasada    int := 0;
  v_ultimo    text;
begin
  select estado into v_estado from public.empresas where id = p_empresa_id for update;
  if not found then
    raise exception 'La empresa no existe.' using errcode = 'P0002';
  end if;
  if coalesce(v_estado, 'ACTIVO') <> 'SUSPENDIDO' then
    raise exception 'Solo se pueden eliminar empresas SUSPENDIDAS.' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from public.usuarios
    where empresa_id = p_empresa_id and rol = 'super_admin'
  ) then
    raise exception 'La empresa tiene un super_admin asociado; no se elimina.' using errcode = 'P0001';
  end if;

  -- Tablas base de public con columna empresa_id (usuarios incluida).
  select array_agg(c.table_name::text order by c.table_name)
    into v_tablas
    from information_schema.columns c
    join information_schema.tables t
      on t.table_schema = c.table_schema and t.table_name = c.table_name
   where c.table_schema = 'public'
     and c.column_name = 'empresa_id'
     and t.table_type = 'BASE TABLE'
     and c.table_name <> 'empresas';

  v_pend := coalesce(v_tablas, '{}');

  -- Varias pasadas: si una tabla falla por FK (otra hija aún la referencia),
  -- se reintenta en la siguiente pasada tras borrar las demás.
  while array_length(v_pend, 1) is not null loop
    v_pasada := v_pasada + 1;
    if v_pasada > 10 then
      raise exception 'No se pudo eliminar la empresa: dependencia en %. (%)',
        array_to_string(v_pend, ', '), v_ultimo;
    end if;

    v_tablas := v_pend;
    v_pend := '{}';
    foreach v_tabla in array v_tablas loop
      begin
        execute format('delete from public.%I where empresa_id = $1', v_tabla)
          using p_empresa_id;
      exception when foreign_key_violation then
        v_pend := v_pend || v_tabla;
        v_ultimo := sqlerrm;
      end;
    end loop;
  end loop;

  delete from public.empresas where id = p_empresa_id;
end;
$$;

revoke all on function public.eliminar_empresa(uuid) from public;
revoke all on function public.eliminar_empresa(uuid) from anon, authenticated;
grant execute on function public.eliminar_empresa(uuid) to service_role;

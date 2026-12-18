-- Догоняющая миграция для БД, где compat успел создать 006/007 сам.
-- Идемпотентна и на чистой установке после create_all проходит no-op.

-- Действие dispatch — общее для отдела: его нельзя иметь с охватом own.
-- Убираем только dispatch, порядок и остальные действия сохраняем.
update role_permissions
set actions = actions - 'dispatch',
    updated_at = now()
where scope = 'own'
  and actions ? 'dispatch';


do $migration$
declare
    item record;
    existing_name text;
begin
    -- FK, потерянные при создании month_transfer_links шаблоном compat.
    -- Если эквивалентный FK уже есть под автоматическим именем, переименовываем.
    select con.conname into existing_name
    from pg_constraint con
    where con.conrelid = 'month_transfer_links'::regclass
      and con.contype = 'f'
      and pg_get_constraintdef(con.oid, true) =
          'FOREIGN KEY (month_result_id) REFERENCES month_results(id) ON DELETE CASCADE'
    order by (con.conname = 'fk_month_transfer_links_month_result_id_month_results') desc,
             con.conname
    limit 1;
    if existing_name is null then
        alter table month_transfer_links
            add constraint fk_month_transfer_links_month_result_id_month_results
            foreign key (month_result_id) references month_results (id) on delete cascade;
    elsif existing_name <> 'fk_month_transfer_links_month_result_id_month_results' then
        execute 'alter table month_transfer_links rename constraint '
                || quote_ident(existing_name) || ' to '
                || quote_ident('fk_month_transfer_links_month_result_id_month_results');
    end if;

    existing_name := null;
    select con.conname into existing_name
    from pg_constraint con
    where con.conrelid = 'month_transfer_links'::regclass
      and con.contype = 'f'
      and pg_get_constraintdef(con.oid, true) =
          'FOREIGN KEY (manager_id) REFERENCES users(id) ON DELETE RESTRICT'
    order by (con.conname = 'fk_month_transfer_links_manager_id_users') desc,
             con.conname
    limit 1;
    if existing_name is null then
        alter table month_transfer_links
            add constraint fk_month_transfer_links_manager_id_users
            foreign key (manager_id) references users (id) on delete restrict;
    elsif existing_name <> 'fk_month_transfer_links_manager_id_users' then
        execute 'alter table month_transfer_links rename constraint '
                || quote_ident(existing_name) || ' to '
                || quote_ident('fk_month_transfer_links_manager_id_users');
    end if;

    existing_name := null;
    select con.conname into existing_name
    from pg_constraint con
    where con.conrelid = 'month_transfer_links'::regclass
      and con.contype = 'f'
      and pg_get_constraintdef(con.oid, true) =
          'FOREIGN KEY (correction_id) REFERENCES sales_plan_corrections(id) ON DELETE CASCADE'
    order by (con.conname = 'fk_month_transfer_links_correction_id_sales_plan_corrections') desc,
             con.conname
    limit 1;
    if existing_name is null then
        alter table month_transfer_links
            add constraint fk_month_transfer_links_correction_id_sales_plan_corrections
            foreign key (correction_id) references sales_plan_corrections (id) on delete cascade;
    elsif existing_name <> 'fk_month_transfer_links_correction_id_sales_plan_corrections' then
        execute 'alter table month_transfer_links rename constraint '
                || quote_ident(existing_name) || ' to '
                || quote_ident('fk_month_transfer_links_correction_id_sales_plan_corrections');
    end if;

    -- Уникальность должна носить имя и порядок колонок из модели.
    -- Старое имя создавалось compat как UNIQUE(manager_id, month_result_id, snapshot_version).
    alter table month_transfer_links
        drop constraint if exists uq_month_transfer_links_manager_id;
    drop index if exists uq_month_transfer_links_manager_id;

    if not exists (
        select 1 from pg_constraint con
        where con.conrelid = 'month_transfer_links'::regclass
          and con.contype = 'u'
          and con.conname = 'month_transfer_link_snapshot_manager'
    ) then
        select con.conname into existing_name
        from pg_constraint con
        where con.conrelid = 'month_transfer_links'::regclass
          and con.contype = 'u'
          and (
              select array_agg(a.attname::text order by k.ord)
              from unnest(con.conkey) with ordinality as k(attnum, ord)
              join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
          ) = array['month_result_id', 'snapshot_version', 'manager_id']
        order by con.conname
        limit 1;
        if existing_name is not null then
            execute 'alter table month_transfer_links rename constraint '
                    || quote_ident(existing_name) || ' to '
                    || quote_ident('month_transfer_link_snapshot_manager');
        else
            alter table month_transfer_links
                add constraint month_transfer_link_snapshot_manager
                unique (month_result_id, snapshot_version, manager_id);
        end if;
    end if;

    -- CHECK, который был в 006, но потерялся вместе с compat-таблицей.
    if not exists (
        select 1 from pg_constraint con
        where con.conrelid = 'auth_login_limits'::regclass
          and con.contype = 'c'
          and con.conname = 'ck_auth_login_limits_auth_login_limit_failures_nonnegative'
    ) then
        alter table auth_login_limits
            add constraint ck_auth_login_limits_auth_login_limit_failures_nonnegative
            check (failures >= 0) not valid;
    end if;

    -- VALIDATE сам сканирует таблицы и падает на первом нарушении. Миграция
    -- транзакционная: при нарушении откатываются и добавленные ограничения.
    for item in
        select n.nspname, c.relname, con.conname
        from pg_constraint con
        join pg_class c on c.oid = con.conrelid
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = current_schema()
          and con.contype = 'c'
          and not con.convalidated
        order by c.relname, con.conname
    loop
        execute 'alter table ' || quote_ident(item.nspname) || '.' || quote_ident(item.relname)
                || ' validate constraint ' || quote_ident(item.conname);
    end loop;
end
$migration$;

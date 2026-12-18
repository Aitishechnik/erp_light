-- Идемпотентность переноса недобора: помним, какая версия снимка уже
-- превращена в корректировку для каждого менеджера.
create table if not exists month_transfer_links (
    id uuid primary key,
    month_result_id uuid not null references month_results (id) on delete cascade,
    snapshot_version integer not null,
    manager_id uuid not null references users (id) on delete restrict,
    target_year integer not null,
    target_month integer not null,
    correction_id uuid not null references sales_plan_corrections (id) on delete cascade,
    created_at timestamptz not null default now(),
    constraint month_transfer_link_snapshot_manager
        unique (month_result_id, snapshot_version, manager_id)
);

create index if not exists ix_month_transfer_links_month_result_id
    on month_transfer_links (month_result_id);
create index if not exists ix_month_transfer_links_manager_id
    on month_transfer_links (manager_id);
create index if not exists ix_month_transfer_links_correction_id
    on month_transfer_links (correction_id);

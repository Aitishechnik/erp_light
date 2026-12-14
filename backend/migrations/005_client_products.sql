-- Номенклатура клиента: менеджер вручную закрепляет позиции за клиентом.
-- В планировании после выбора клиента предлагаются только его позиции.
create table if not exists counterparty_products (
    id uuid primary key,
    counterparty_id uuid not null references counterparties (id) on delete cascade,
    product_id uuid not null references products (id) on delete cascade,
    created_at timestamptz not null default now(),
    constraint counterparty_product_unique unique (counterparty_id, product_id)
);

create index if not exists ix_counterparty_products_counterparty_id
    on counterparty_products (counterparty_id);
create index if not exists ix_counterparty_products_product_id
    on counterparty_products (product_id);

-- Первый запуск: чтобы у клиентов не оказался пустой список, переносим туда
-- пары «клиент — позиция», которые уже есть в годовых, помесячных планах и
-- корректировках. Дальше список ведётся только вручную.
insert into counterparty_products (id, counterparty_id, product_id)
select gen_random_uuid(), pairs.counterparty_id, pairs.product_id
from (
    select client_id as counterparty_id, product_id from sales_plan_items
    union
    select client_id as counterparty_id, product_id from sales_plan_correction_items
    union
    select client_id as counterparty_id, product_id from monthly_sales_plan_items
) as pairs
on conflict (counterparty_id, product_id) do nothing;

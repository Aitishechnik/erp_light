-- Шаблоны разложения позиций плана продаж на сырьё.
-- Один шаблон на позицию продаж; состав хранится неизменяемыми версиями.
create table if not exists purchase_plan_templates (
    id uuid primary key,
    sales_product_id uuid not null references products (id) on delete restrict,
    active_version integer not null default 1,
    created_by_id uuid not null references users (id) on delete restrict,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint purchase_plan_template_sales_product unique (sales_product_id),
    constraint ck_purchase_plan_templates_active_version_positive check (active_version > 0)
);

create index if not exists ix_purchase_plan_templates_created_by_id
    on purchase_plan_templates (created_by_id);

create table if not exists purchase_plan_template_versions (
    id uuid primary key,
    template_id uuid not null references purchase_plan_templates (id) on delete cascade,
    version integer not null,
    created_by_id uuid not null references users (id) on delete restrict,
    created_at timestamptz not null default now(),
    source_plan_id uuid references purchase_plans (id) on delete set null,
    source_plan_year integer not null,
    constraint purchase_plan_template_version_number unique (template_id, version),
    constraint ck_purchase_plan_template_versions_version_positive check (version > 0)
);

create index if not exists ix_purchase_plan_template_versions_template_id
    on purchase_plan_template_versions (template_id);
create index if not exists ix_purchase_plan_template_versions_created_by_id
    on purchase_plan_template_versions (created_by_id);
create index if not exists ix_purchase_plan_template_versions_source_plan_id
    on purchase_plan_template_versions (source_plan_id);

create table if not exists purchase_plan_template_items (
    id uuid primary key,
    version_id uuid not null references purchase_plan_template_versions (id) on delete cascade,
    alternative_of_id uuid references purchase_plan_template_items (id) on delete cascade,
    product_id uuid not null references products (id) on delete restrict,
    country_id uuid not null references countries (id) on delete restrict,
    norm numeric(15, 4) not null,
    sort_order integer not null default 0,
    constraint ck_purchase_plan_template_items_norm_positive check (norm > 0)
);

create index if not exists ix_purchase_plan_template_items_version_id
    on purchase_plan_template_items (version_id);
create index if not exists ix_purchase_plan_template_items_alternative_of_id
    on purchase_plan_template_items (alternative_of_id);
create index if not exists ix_purchase_plan_template_items_product_id
    on purchase_plan_template_items (product_id);
create index if not exists ix_purchase_plan_template_items_country_id
    on purchase_plan_template_items (country_id);

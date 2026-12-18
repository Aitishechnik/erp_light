-- Серверный лимит входов: прокси-лимит обходится query-строкой.
create table if not exists auth_login_limits (
    key varchar(64) primary key,
    failures integer not null default 0,
    first_failed_at timestamptz not null,
    last_failed_at timestamptz not null,
    locked_until timestamptz null,
    constraint ck_auth_login_limits_auth_login_limit_failures_nonnegative check (failures >= 0)
);

"""Регрессии миграций и compatibility-гейта.

Каждый тест создаёт отдельную временную схему в TEST_DATABASE_URL и удаляет
её. Production/public-схема не затрагивается. Тесты можно запускать без
conftest: ``pytest --noconftest tests/test_migrations.py``.
"""

from __future__ import annotations

import importlib.util
import sys
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date, timedelta
from pathlib import Path
from types import ModuleType
from typing import Any

import psycopg
import pytest
from psycopg.rows import dict_row
from sqlalchemy import create_engine, text
from sqlalchemy.engine import URL, Engine, make_url
from sqlalchemy.exc import IntegrityError

import app.models  # noqa: F401 — регистрирует все таблицы
from app.config import get_settings
from app.db import Base
from app.migrate import MIGRATIONS_DIR, apply_pending

WORKSPACE = Path(__file__).resolve().parents[4]
UPDATE_SCRIPTS = WORKSPACE / "scripts" / "update"


def _test_url() -> URL:
    url = make_url(get_settings().test_database_url)
    assert url.database == "erp_lite_dev_test", "миграционные тесты — только dev-test БД"
    return url


def _raw_dsn(url: URL) -> str:
    return url.set(drivername="postgresql").render_as_string(hide_password=False)


@contextmanager
def _scratch_schema() -> Iterator[tuple[str, URL, psycopg.Connection[dict[str, Any]]]]:
    url = _test_url()
    schema = "task3_test_" + uuid.uuid4().hex[:12]
    admin = psycopg.connect(_raw_dsn(url), autocommit=True, row_factory=dict_row)
    admin.execute(f'CREATE SCHEMA "{schema}"')
    conn = psycopg.connect(
        _raw_dsn(url),
        autocommit=True,
        row_factory=dict_row,
        options=f"-csearch_path={schema}",
    )
    try:
        yield schema, url, conn
    finally:
        conn.close()
        admin.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        admin.close()


def _engine(url: URL, schema: str) -> Engine:
    return create_engine(url, connect_args={"options": f"-csearch_path={schema}"})


def _load_update_module(name: str) -> ModuleType:
    if not UPDATE_SCRIPTS.is_dir():
        pytest.skip("workspace scripts/update недоступны")
    if str(UPDATE_SCRIPTS) not in sys.path:
        sys.path.insert(0, str(UPDATE_SCRIPTS))
    module_name = f"audit_update_{name}"
    if module_name in sys.modules:
        return sys.modules[module_name]
    spec = importlib.util.spec_from_file_location(module_name, UPDATE_SCRIPTS / f"{name}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


def test_clean_create_all_then_all_migrations_is_idempotent() -> None:
    """Чистая установка: create_all уже создал CHECK, 009 не падает, 010 — no-op."""
    with _scratch_schema() as (schema, url, _conn):
        engine = _engine(url, schema)
        try:
            Base.metadata.create_all(engine)
            with engine.begin() as conn:
                done = apply_pending(conn)
            assert done == sorted(path.name for path in MIGRATIONS_DIR.glob("*.sql"))
            assert done[-6:] == [
                "009_data_checks.sql",
                "010_fix_audit_followup.sql",
                "011_purchase_plan_templates.sql",
                "012_task_priorities.sql",
                "013_notification_model.sql",
                "014_archive_legacy_role_messages.sql",
            ]
            with engine.begin() as conn:
                assert apply_pending(conn) == []
                # 009 можно выполнить повторно и поверх уже созданных CHECK.
                conn.exec_driver_sql(
                    (MIGRATIONS_DIR / "009_data_checks.sql").read_text(encoding="utf-8")
                )
                check_count, valid_count = conn.execute(
                    text(
                        """
                        SELECT count(*), count(*) FILTER (WHERE convalidated)
                        FROM pg_constraint
                        WHERE connamespace = current_schema()::regnamespace AND contype = 'c'
                        """
                    )
                ).one()
            assert (check_count, valid_count) == (57, 57)
        finally:
            engine.dispose()


def test_012_converts_old_task_priorities_and_is_idempotent() -> None:
    """Старые green/yellow становятся normal, red — high; CHECK больше не пускает цвета."""
    with _scratch_schema() as (schema, url, _conn):
        engine = _engine(url, schema)
        try:
            Base.metadata.create_all(engine)
            with engine.begin() as conn:
                assert apply_pending(conn)
            user_id = uuid.uuid4()
            start = date.today()
            with engine.begin() as conn:
                conn.execute(
                    text("delete from schema_migrations " "where name = '012_task_priorities.sql'")
                )
                conn.execute(text("alter table tasks drop constraint ck_tasks_task_priority"))
                conn.execute(
                    text(
                        "alter table tasks add constraint ck_tasks_task_priority "
                        "check (priority in ('green', 'yellow', 'red'))"
                    )
                )
                conn.execute(
                    text(
                        "insert into users "
                        "(id, login, full_name, role, password_hash, is_active) "
                        "values (:id, 'migration_user', 'Миграция', "
                        "'sales_manager', 'not-a-password', true)"
                    ),
                    {"id": user_id},
                )
                for title, priority in (
                    ("Бывшая зелёная", "green"),
                    ("Бывшая жёлтая", "yellow"),
                    ("Бывшая красная", "red"),
                ):
                    conn.execute(
                        text(
                            "insert into tasks "
                            "(id, title, priority, status, progress, start_date, due_date, "
                            "assignee_id, created_by_id) "
                            "values (:id, :title, :priority, 'in_progress', 0, :start, :due, "
                            ":user_id, :user_id)"
                        ),
                        {
                            "id": uuid.uuid4(),
                            "title": title,
                            "priority": priority,
                            "start": start,
                            "due": start + timedelta(days=2),
                            "user_id": user_id,
                        },
                    )
            with engine.begin() as conn:
                assert apply_pending(conn) == ["012_task_priorities.sql"]
                rows = {
                    str(title): str(priority)
                    for title, priority in conn.execute(
                        text("select title, priority from tasks")
                    ).all()
                }
            assert rows == {
                "Бывшая зелёная": "normal",
                "Бывшая жёлтая": "normal",
                "Бывшая красная": "high",
            }
            with engine.begin() as conn:
                assert apply_pending(conn) == []
            with (
                pytest.raises(IntegrityError, match="task_priority"),
                engine.begin() as conn,
            ):
                conn.execute(
                    text(
                        "insert into tasks "
                        "(id, title, priority, status, progress, start_date, due_date, "
                        "assignee_id, created_by_id) "
                        "values (:id, 'Цветной приоритет', 'green', 'in_progress', 0, "
                        ":start, :due, :user_id, :user_id)"
                    ),
                    {
                        "id": uuid.uuid4(),
                        "start": start,
                        "due": start + timedelta(days=2),
                        "user_id": user_id,
                    },
                )
        finally:
            engine.dispose()


def test_compat_new_schema_gets_fk_checks_and_zero_residual() -> None:
    """compat сам создаёт новые таблицы целиком: PK, UNIQUE, CHECK, индексы и FK."""
    compat = _load_update_module("compat")
    schema_dump = _load_update_module("schema_dump")
    with _scratch_schema() as (schema, _url, conn):
        expected = schema_dump.dump()
        actual = compat.introspect(conn, schema)
        plan, _warnings = compat.build_plan(expected, actual, conn, schema)
        new_table_changes = [item for item in plan if item["table"] == "month_transfer_links"]
        assert len([item for item in new_table_changes if item["kind"] == "add_fk"]) == 3
        assert any(item["kind"] == "add_check" for item in new_table_changes)
        assert any(
            item["kind"] == "add_check" and item["table"] == "auth_login_limits" for item in plan
        )
        assert any(
            item["kind"] == "add_unique" and item.get("table") == "month_transfer_links"
            for item in plan
        )

        applied, failed = compat.apply_to(conn, plan, atomic=True)
        assert not failed, failed
        assert len(applied) == len(plan)
        after = compat.introspect(conn, schema)
        residual, _warnings = compat.build_plan(expected, after, conn, schema)
        assert residual == []
        assert len(after["month_transfer_links"]["fks"]) == 3
        assert after["auth_login_limits"]["checks"][0]["validated"] is True


def test_010_repairs_legacy_partial_schema_validates_and_is_idempotent() -> None:
    """Имитирует прод после compat: нет FK/auth CHECK, старый unique, NOT VALID."""
    compat = _load_update_module("compat")
    schema_dump = _load_update_module("schema_dump")
    with _scratch_schema() as (schema, url, raw_conn):
        engine = _engine(url, schema)
        try:
            Base.metadata.create_all(engine)
            with engine.begin() as conn:
                for name in (
                    "fk_month_transfer_links_month_result_id_month_results",
                    "fk_month_transfer_links_manager_id_users",
                    "fk_month_transfer_links_correction_id_sales_plan_corrections",
                ):
                    conn.execute(text(f"ALTER TABLE month_transfer_links DROP CONSTRAINT {name}"))
                conn.execute(
                    text(
                        "ALTER TABLE auth_login_limits DROP CONSTRAINT "
                        "ck_auth_login_limits_auth_login_limit_failures_nonnegative"
                    )
                )
                conn.execute(
                    text(
                        "ALTER TABLE month_transfer_links "
                        "DROP CONSTRAINT month_transfer_link_snapshot_manager"
                    )
                )
                conn.execute(
                    text(
                        "ALTER TABLE month_transfer_links ADD CONSTRAINT "
                        "uq_month_transfer_links_manager_id UNIQUE "
                        "(manager_id, month_result_id, snapshot_version)"
                    )
                )
                checks = conn.execute(
                    text(
                        """
                        SELECT c.relname, con.conname
                        FROM pg_constraint con
                        JOIN pg_class c ON c.oid = con.conrelid
                        JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE n.nspname = current_schema() AND con.contype = 'c'
                          AND c.relname NOT IN (
                            'purchase_plan_templates',
                            'purchase_plan_template_versions',
                            'purchase_plan_template_items'
                          )
                          AND con.conname <> 'ck_audit_events_notification_kind_valid'
                        """
                    )
                ).all()
                for table_name, constraint_name in checks:
                    conn.execute(
                        text(f'ALTER TABLE "{table_name}" DROP CONSTRAINT "{constraint_name}"')
                    )

                migration_009 = (MIGRATIONS_DIR / "009_data_checks.sql").read_text(encoding="utf-8")
                conn.exec_driver_sql(migration_009)
                conn.exec_driver_sql(migration_009)
                before = conn.execute(
                    text(
                        """
                        SELECT count(*), count(*) FILTER (WHERE convalidated)
                        FROM pg_constraint
                        WHERE connamespace = current_schema()::regnamespace AND contype = 'c'
                        """
                    )
                ).one()
                # Три CHECK новых таблиц шаблонов и CHECK уведомлений остались
                # валидными: 009 их не пересоздаёт.
                assert tuple(before) == (56, 4)
                # create_all дал этим четырём CHECK hash-суффикс SQLAlchemy;
                # 009 приводит их к каноническому имени PG (как в живой БД).
                canonical_checks = [
                    (
                        "monthly_sales_plan_items",
                        "ck_monthly_sales_plan_items_monthly_plan_item_annual_quantity_n",
                    ),
                    (
                        "monthly_sales_plan_items",
                        "ck_monthly_sales_plan_items_monthly_plan_item_quantity_nonnegat",
                    ),
                    (
                        "purchase_plan_items",
                        "ck_purchase_plan_items_purchase_plan_item_delivery_days_positiv",
                    ),
                    (
                        "sales_plan_correction_items",
                        "ck_sales_plan_correction_items_sales_plan_correction_item_quant",
                    ),
                ]
                for table_name, canonical_name in canonical_checks:
                    exists = conn.execute(
                        text(
                            "SELECT EXISTS (SELECT 1 FROM pg_constraint "
                            "WHERE conrelid = CAST(:table_name AS regclass) "
                            "AND conname = :constraint_name)"
                        ),
                        {"table_name": table_name, "constraint_name": canonical_name},
                    ).scalar_one()
                    assert exists
                conn.execute(
                    text(
                        """
                        INSERT INTO role_permissions (role, block, actions, scope)
                        VALUES
                          ('sales_manager', 'sales_plans',
                           '["delete","dispatch","edit","submit","view"]'::jsonb, 'own'),
                          ('sales_assistant', 'sales_plans',
                           '["dispatch","view"]'::jsonb, 'own'),
                          ('sales_assistant', 'journal',
                           '["dispatch","view"]'::jsonb, 'all')
                        """
                    )
                )

            expected = schema_dump.dump()
            actual = compat.introspect(raw_conn, schema)
            plan, _warnings = compat.build_plan(expected, actual, raw_conn, schema)
            kinds = [item["kind"] for item in plan]
            assert kinds.count("add_fk") == 3
            assert kinds.count("add_check") == 1  # только потерянный auth CHECK
            assert kinds.count("validate_check") == 52
            assert len(plan) == 56

            migration_010 = (MIGRATIONS_DIR / "010_fix_audit_followup.sql").read_text(
                encoding="utf-8"
            )
            for _ in range(2):
                with engine.begin() as conn:
                    conn.exec_driver_sql(migration_010)

            with engine.begin() as conn:
                total, valid = conn.execute(
                    text(
                        """
                        SELECT count(*), count(*) FILTER (WHERE convalidated)
                        FROM pg_constraint
                        WHERE connamespace = current_schema()::regnamespace AND contype = 'c'
                        """
                    )
                ).one()
                assert (total, valid) == (57, 57)
                for table_name, canonical_name in canonical_checks:
                    names = set(
                        conn.execute(
                            text(
                                "SELECT conname FROM pg_constraint "
                                "WHERE conrelid = CAST(:table_name AS regclass) AND contype = 'c'"
                            ),
                            {"table_name": table_name},
                        ).scalars()
                    )
                    assert canonical_name in names
                auth_check = conn.execute(
                    text(
                        """
                        SELECT convalidated FROM pg_constraint
                        WHERE conrelid = 'auth_login_limits'::regclass
                          AND conname = 'ck_auth_login_limits_auth_login_limit_failures_nonnegative'
                        """
                    )
                ).scalar_one()
                assert auth_check is True
                fk_rows = conn.execute(
                    text(
                        """
                        SELECT conname, pg_get_constraintdef(oid, true)
                        FROM pg_constraint
                        WHERE conrelid = 'month_transfer_links'::regclass AND contype = 'f'
                        ORDER BY conname
                        """
                    )
                ).all()
                assert [row[0] for row in fk_rows] == [
                    "fk_month_transfer_links_correction_id_sales_plan_corrections",
                    "fk_month_transfer_links_manager_id_users",
                    "fk_month_transfer_links_month_result_id_month_results",
                ]
                assert [
                    "ON DELETE " + ("CASCADE" if "CASCADE" in row[1] else "RESTRICT")
                    for row in fk_rows
                ] == ["ON DELETE CASCADE", "ON DELETE RESTRICT", "ON DELETE CASCADE"]
                unique_rows = conn.execute(
                    text(
                        """
                        SELECT con.conname,
                               array_agg(a.attname::text ORDER BY k.ord)
                        FROM pg_constraint con
                        JOIN unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                          ON true
                        JOIN pg_attribute a
                          ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                        WHERE con.conrelid = 'month_transfer_links'::regclass
                          AND con.contype = 'u'
                        GROUP BY con.conname
                        """
                    )
                ).all()
                assert [(row[0], list(row[1])) for row in unique_rows] == [
                    (
                        "month_transfer_link_snapshot_manager",
                        ["month_result_id", "snapshot_version", "manager_id"],
                    )
                ]
                roles = conn.execute(
                    text(
                        """
                        SELECT role, block, scope, actions
                        FROM role_permissions ORDER BY role, block
                        """
                    )
                ).all()
                assert [(row.role, row.block, row.scope, list(row.actions)) for row in roles] == [
                    ("sales_assistant", "journal", "all", ["dispatch", "view"]),
                    ("sales_assistant", "sales_plans", "own", ["view"]),
                    (
                        "sales_manager",
                        "sales_plans",
                        "own",
                        ["delete", "edit", "submit", "view"],
                    ),
                ]
            residual, _warnings = compat.build_plan(
                expected, compat.introspect(raw_conn, schema), raw_conn, schema
            )
            assert residual == []
        finally:
            engine.dispose()


def test_compat_atomic_rolls_back_ddl_if_migration_fails(tmp_path: Path) -> None:
    compat = _load_update_module("compat")
    with _scratch_schema() as (schema, _url, conn):
        expected = _load_update_module("schema_dump").dump()
        plan, _warnings = compat.build_plan(expected, compat.introspect(conn, schema), conn, schema)
        broken = tmp_path / "001_broken.sql"
        broken.write_text("SELECT 1 / 0;", encoding="utf-8")
        applied, failed, migrated = compat.apply_atomic_with_migrations(
            conn, expected, plan, schema, migrations_dir=tmp_path
        )
        assert applied == []
        assert migrated == []
        assert failed and failed[0]["kind"] == "atomic_rollback"
        audit_table = conn.execute("SELECT to_regclass('audit_events') AS t").fetchone()
        migrations_table = conn.execute("SELECT to_regclass('schema_migrations') AS t").fetchone()
        assert audit_table is not None
        assert migrations_table is not None
        assert audit_table["t"] is None
        assert migrations_table["t"] is None


def test_compat_residual_changes_is_blocker() -> None:
    compat = _load_update_module("compat")
    with _scratch_schema() as (schema, _url, conn):
        expected = _load_update_module("schema_dump").dump()
        # Намеренно пустой план: DDL «успешен», но схема не соответствует модели.
        applied, failed, migrated = compat.apply_atomic_with_migrations(conn, expected, [], schema)
        assert applied == []
        assert migrated == []
        assert failed and failed[0]["kind"] == "residual_changes"
        assert len(failed[0]["changes"]) > 0
        audit_table = conn.execute("SELECT to_regclass('audit_events') AS t").fetchone()
        assert audit_table is not None
        assert audit_table["t"] is None

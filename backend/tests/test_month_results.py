"""Итоги месяца: загрузка продаж из 1С, сопоставление и сравнение с планом."""

from decimal import Decimal
from io import BytesIO
from typing import Any

import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.auth import User
from app.models.counterparties import Counterparty
from app.models.domain import Product
from app.models.monthly_plans import MonthlySalesPlan, MonthlySalesPlanItem
from app.models.planning import PurchasePlan, PurchasePlanItem, SalesPlan, SalesPlanItem
from app.models.sales import SalesFact
from app.services import purchase_signal_service
from app.services.plan_freeze import editable_months
from tests.helpers import fill_month_reasons

XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

HEADER = (
    "",
    "Контрагент",
    "Сумма продажи в руб.",
    "Сумма продажи без скидок в руб.",
    "Количество (в базовых единицах)",
    "Сумма скидки в руб.",
    "% скидки",
    "Цена",
)


def sales_xlsx(
    groups: list[tuple[str, list[tuple[str, str, str]]]], *, period: str = "Октябрь 2026"
) -> bytes:
    """Отчёт 1С «Продажи»: шапка, жирные строки контрагентов, позиции с отступом."""
    workbook = Workbook()
    sheet = workbook.active
    sheet.append(["", "Продажи"])
    sheet.append(["", f"Период: {period} г."])
    sheet.append(["", "Показатели: Сумма продажи в руб.; Количество (в базовых единицах)"])
    sheet.append(["", "Группировки строк: Контрагент (Элементы); Номенклатура (Элементы);"])
    sheet.append(["", "Дополнительные поля: Базовая единица измерения"])
    sheet.append(["", "Сортировка: Контрагент.Наименование (По возрастанию)"])
    sheet.append([])
    sheet.append(list(HEADER))
    sheet.append(["", "Номенклатура, Базовая единица измерения"])

    total = Decimal("0")
    for client, items in groups:
        client_row = sheet.max_row + 1
        sheet.append(["", client, "", "", "", "", "", ""])
        sheet.cell(row=client_row, column=2).font = Font(bold=True)
        for name, quantity, amount in items:
            row = sheet.max_row + 1
            sheet.append(["", name, amount, amount, quantity, "", "", ""])
            sheet.cell(row=row, column=2).alignment = Alignment(indent=1)
            total += Decimal(amount)
    sheet.append(["", "Итог", str(total)])

    buffer = BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


def upload_sales(client: TestClient, content: bytes):
    return client.post(
        "/api/v1/imports/sales", files={"file": ("Продажи_Окт.xlsx", content, XLSX_TYPE)}
    )


def month(client: TestClient, year: int = 2026, month_number: int = 10):
    response = client.get(f"/api/v1/month-results?year={year}&month={month_number}")
    assert response.status_code == 200, response.text
    return response.json()


def _user(db: Session, login: str) -> User:
    return db.execute(select(User).where(User.login == login)).scalars().one()


def _plan(
    db: Session,
    manager: User,
    items: list[tuple[Counterparty, Product, str]],
    *,
    year: int = 2026,
    month_number: int = 10,
) -> SalesPlan:
    plan = SalesPlan(
        year=year,
        manager_id=manager.id,
        created_by_id=manager.id,
        status="approved",
    )
    plan.items = [
        SalesPlanItem(
            client_id=client.id,
            product_id=product.id,
            month=month_number,
            quantity=Decimal(quantity),
        )
        for client, product, quantity in items
    ]
    db.add(plan)
    db.commit()
    return plan


def test_sales_file_replaces_month(client: TestClient, login, catalog: dict[str, Any]) -> None:
    login("commercial")
    first = upload_sales(
        client,
        sales_xlsx(
            [
                (
                    "ООО Ромашка",
                    [
                        ("Смесь ореховая", "10", "1000"),
                        ("Финики", "5", "500"),
                    ],
                )
            ]
        ),
    )
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["rows_total"] == 2
    assert body["rows_created"] == 2
    assert body["status"] == "ok"

    rows = month(client)["rows"]
    assert len(rows) == 2
    assert {row["group"] for row in rows} == {"extra"}
    assert sum(Decimal(row["fact_amount"]) for row in rows) == Decimal("1500")

    # Повторная загрузка месяца заменяет его целиком, а не суммирует.
    second = upload_sales(client, sales_xlsx([("ООО Ромашка", [("Смесь ореховая", "7", "700")])]))
    assert second.status_code == 200, second.text
    assert second.json()["rows_created"] == 1
    rows = month(client)["rows"]
    assert len(rows) == 1
    assert rows[0]["fact_quantity"] == "7.000"


def test_returns_are_negative(client: TestClient, login, catalog: dict[str, Any]) -> None:
    login("commercial")
    response = upload_sales(
        client,
        sales_xlsx([("ООО Ромашка", [("Смесь ореховая", "-3", "-300"), ("Финики", "4", "400")])]),
    )
    assert response.status_code == 200, response.text
    rows = {row["product_name"]: row for row in month(client)["rows"]}
    assert rows["Смесь ореховая"]["fact_quantity"] == "-3.000"
    assert rows["Смесь ореховая"]["fact_amount"] == "-300.00"


def test_unknown_client_rejects_file(client: TestClient, login, catalog: dict[str, Any]) -> None:
    login("commercial")
    response = upload_sales(
        client, sales_xlsx([("Новый магазин", [("Смесь ореховая", "1", "10")])])
    )
    assert response.status_code == 400
    assert "Новый магазин" in response.json()["detail"]
    assert month(client)["rows"] == []


def test_unmatched_product_goes_to_queue_and_alias(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    login("commercial")
    response = upload_sales(
        client,
        sales_xlsx(
            [("ООО Ромашка", [("Смесь ореховая", "1", "10"), ("Загадочный товар", "2", "20")])]
        ),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["rows_failed"] == 1
    assert body["status"] == "partial"

    summary = month(client)
    assert len(summary["rows"]) == 1
    assert len(summary["unmatched"]) == 1
    unmatched = summary["unmatched"][0]
    assert unmatched["source_name"] == "Загадочный товар"
    assert unmatched["client_name"] == "ООО Ромашка"

    matched = client.post(
        "/api/v1/month-results/2026/10/match",
        json={"unmatched_id": unmatched["id"], "product_id": str(catalog["fin2"].id)},
    )
    assert matched.status_code == 200, matched.text
    assert matched.json() == {"matched": 1, "remaining": 0}

    summary = month(client)
    assert summary["unmatched"] == []
    assert {row["product_name"] for row in summary["rows"]} == {"Смесь ореховая", "Финики"}

    # Алиас запомнен: та же строка в следующем файле сопоставляется сама.
    again = upload_sales(
        client,
        sales_xlsx(
            [("ООО Ромашка", [("Смесь ореховая", "1", "10"), ("Загадочный товар", "2", "20")])]
        ),
    )
    assert again.status_code == 200, again.text
    assert again.json()["rows_failed"] == 0
    assert month(client)["unmatched"] == []


def test_future_placeholder_does_not_steal_sale_from_real_product(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    db_session.add(
        Product(
            code="FUT-AUDIT",
            name=catalog["fin"].name,
            kind="finished",
            unit="шт",
            is_future=True,
        )
    )
    db_session.commit()
    login("commercial")
    response = upload_sales(
        client,
        sales_xlsx([("ООО Ромашка", [(catalog["fin"].name, "1", "10")])]),
    )
    assert response.status_code == 200, response.text
    summary = month(client)
    assert summary["unmatched"] == []
    assert summary["rows"][0]["product_id"] == str(catalog["fin"].id)


def test_ambiguous_name_is_not_guessed(client: TestClient, login, db_session: Session) -> None:
    first = Product(code="DUP-1", name="Финики сушеные, вес", kind="finished", unit="кг")
    second = Product(code="DUP-2", name="Финики сушеные, вес, кг", kind="finished", unit="кг")
    customer = Counterparty(name="ООО Ромашка", name_key="ооо ромашка", is_customer=True)
    db_session.add_all([first, second, customer])
    db_session.commit()

    login("commercial")
    upload_sales(client, sales_xlsx([("ООО Ромашка", [("Финики сушеные, вес", "1", "10")])]))
    summary = month(client)
    assert summary["rows"] == []
    assert len(summary["unmatched"]) == 1


def test_plan_against_fact(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    manager = _user(db_session, "sales")
    customer = catalog["customer"]
    customer.manager_id = manager.id
    db_session.commit()
    _plan(
        db_session,
        manager,
        [
            (customer, catalog["fin"], "100"),
            (customer, catalog["fin2"], "5"),
        ],
    )

    login("commercial")
    upload_sales(
        client,
        sales_xlsx([("ООО Ромашка", [("Смесь ореховая", "80", "8000"), ("Арахис", "20", "2000")])]),
    )
    summary = month(client)
    rows = {row["product_name"]: row for row in summary["rows"]}

    planned = rows["Смесь ореховая"]
    assert planned["group"] == "plan"
    assert planned["plan_quantity"] == "100.000"
    assert planned["fact_quantity"] == "80.000"
    assert planned["deviation"] == "-20.000"
    assert planned["manager_name"] == "Менеджер по продажам (демо)"
    assert planned["manager_mismatch"] is False

    short = rows["Финики"]
    assert short["group"] == "short"
    assert short["fact_quantity"] == "0.000"

    extra = rows["Арахис"]
    assert extra["group"] == "extra"
    assert extra["plan_quantity"] == "0.000"
    assert extra["manager_name"] == "Менеджер по продажам (демо)"

    assert summary["deviation_lines"] == 3
    assert summary["extra_lines"] == 1
    assert summary["short_lines"] == 1
    assert summary["plan_approved"] is True


def test_manager_mismatch_is_visible(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    planner = _user(db_session, "sales")
    keeper = _user(db_session, "sales2")
    customer = catalog["customer"]
    customer.manager_id = keeper.id
    db_session.commit()
    _plan(db_session, planner, [(customer, catalog["fin"], "10")])

    login("commercial")
    upload_sales(client, sales_xlsx([("ООО Ромашка", [("Смесь ореховая", "10", "1000")])]))
    row = month(client)["rows"][0]
    # Плановая строка принадлежит тому, кто планировал, но видно расхождение.
    assert row["manager_name"] == "Менеджер по продажам (демо)"
    assert row["manager_mismatch"] is True


def test_sales_manager_sees_only_own_rows(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    first = _user(db_session, "sales")
    second = _user(db_session, "sales2")
    other = Counterparty(name="ООО Вектор", name_key="ооо вектор", is_customer=True)
    db_session.add(other)
    db_session.commit()
    catalog["customer"].manager_id = first.id
    other.manager_id = second.id
    db_session.commit()

    login("commercial")
    upload_sales(
        client,
        sales_xlsx(
            [
                ("ООО Ромашка", [("Смесь ореховая", "1", "10")]),
                ("ООО Вектор", [("Смесь ореховая", "2", "20")]),
            ]
        ),
    )
    assert {row["client_name"] for row in month(client)["rows"]} == {"ООО Ромашка", "ООО Вектор"}

    login("sales2")
    rows = month(client)["rows"]
    assert [row["client_name"] for row in rows] == ["ООО Вектор"]


def test_unmatched_queue_is_hidden_from_non_matchers(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    manager = _user(db_session, "sales")
    catalog["customer"].manager_id = manager.id
    db_session.commit()

    login("commercial")
    response = upload_sales(
        client,
        sales_xlsx(
            [
                (
                    "ООО Ромашка",
                    [("Смесь ореховая", "1", "10"), ("Неведомый товар", "2", "20")],
                )
            ]
        ),
    )
    assert response.status_code == 200, response.text
    assert response.json()["rows_failed"] == 1
    assert len(month(client)["unmatched"]) == 1

    login("sales")
    assert month(client)["unmatched"] == []

    login("purchase")
    assert month(client)["unmatched"] == []

    # Очередь всё ещё блокирует закрытие: её видит и проверяет закрывающий.
    login("commercial")
    blocked = client.post("/api/v1/month-results/2026/10/close")
    assert blocked.status_code == 409
    assert "сопоставления" in blocked.json()["detail"]

    login("executive")
    assert len(month(client)["unmatched"]) == 1


def test_roles_of_month_results(client: TestClient, login, catalog: dict[str, Any]) -> None:
    login("import")
    assert client.get("/api/v1/month-results?year=2026&month=10").status_code == 403
    denied = upload_sales(client, sales_xlsx([("ООО Ромашка", [("Смесь ореховая", "1", "10")])]))
    assert denied.status_code == 403

    login("purchase")
    assert client.get("/api/v1/month-results?year=2026&month=10").status_code == 200

    login("executive")
    assert client.get("/api/v1/month-results?year=2026&month=10").status_code == 200


def test_counterparty_manager_is_assigned(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    manager = _user(db_session, "sales")
    importer = _user(db_session, "import")
    login("commercial")
    bad = client.patch(
        f"/api/v1/counterparties/{catalog['customer'].id}",
        json={"manager_id": str(importer.id)},
    )
    assert bad.status_code == 400

    ok = client.patch(
        f"/api/v1/counterparties/{catalog['customer'].id}",
        json={"manager_id": str(manager.id)},
    )
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert body["manager_id"] == str(manager.id)
    assert body["manager_name"] == "Менеджер по продажам (демо)"

    cleared = client.patch(
        f"/api/v1/counterparties/{catalog['customer'].id}", json={"manager_id": None}
    )
    assert cleared.status_code == 200
    assert cleared.json()["manager_id"] is None

    # Смена ответственного — персональное уведомление менеджеру, а не
    # безмолвная правка справочника. Коммерческий директор — инициатор.
    login("sales")
    rows = client.get("/api/v1/messages").json()["rows"]
    changed = [row for row in rows if row["action"] == "counterparty.manager_changed"]
    assert len(changed) == 2
    assert all(row["notification_kind"] == "change" for row in changed)
    assert all(row["actor_name"] == "Коммерческий директор (демо)" for row in changed)
    assert any("Менеджер по продажам (демо)" in row["summary"] for row in changed)
    assert any("не закреплён" in row["summary"] for row in changed)


def test_managers_list_for_any_role(client: TestClient, login) -> None:
    login("sales")
    response = client.get("/api/v1/users/managers")
    assert response.status_code == 200, response.text
    logins = [row["login"] for row in response.json()]
    assert logins == ["sales", "sales2", "sales3"]


def _deviation_month(client: TestClient, db_session: Session, catalog: dict[str, Any]) -> None:
    """Месяц с отклонением: план 100, факт 80 по одной строке."""
    manager = _user(db_session, "sales")
    catalog["customer"].manager_id = manager.id
    db_session.commit()
    _plan(db_session, manager, [(catalog["customer"], catalog["fin"], "100")])
    first = upload_sales(client, sales_xlsx([("ООО Ромашка", [("Смесь ореховая", "80", "8000")])]))
    assert first.status_code == 200, first.text


def test_reason_is_set_changed_and_cleared(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _deviation_month(client, db_session, catalog)
    summary = month(client)
    assert summary["without_reason"] == 1
    assert summary["rows"][0]["reason"] is None
    assert len(summary["reason_options"]) == 8
    row = summary["rows"][0]

    created = client.put(
        "/api/v1/month-results/2026/10/reasons",
        json={
            "client_id": row["client_id"],
            "product_id": row["product_id"],
            "reason": "quality",
            "comment": "партия пришла с горчинкой",
        },
    )
    assert created.status_code == 200, created.text
    body = created.json()
    assert body["code"] == "quality"
    assert body["title"] == "Качество продукции"
    assert body["comment"] == "партия пришла с горчинкой"
    assert body["author_name"] == "Коммерческий директор (демо)"

    summary = month(client)
    assert summary["without_reason"] == 0
    assert summary["rows"][0]["reason"]["code"] == "quality"

    # Вторая правка перезаписывает причину, а не плодит дубль.
    changed = client.put(
        "/api/v1/month-results/2026/10/reasons",
        json={
            "client_id": row["client_id"],
            "product_id": row["product_id"],
            "reason": "return",
            "comment": None,
        },
    )
    assert changed.status_code == 200, changed.text
    assert changed.json()["code"] == "return"
    assert month(client)["rows"][0]["reason"]["code"] == "return"

    cleared = client.delete(
        f"/api/v1/month-results/2026/10/reasons?client_id={row['client_id']}"
        f"&product_id={row['product_id']}"
    )
    assert cleared.status_code == 204, cleared.text
    summary = month(client)
    assert summary["rows"][0]["reason"] is None
    assert summary["without_reason"] == 1


def test_reason_rules(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _deviation_month(client, db_session, catalog)
    row = month(client)["rows"][0]
    key = {"client_id": row["client_id"], "product_id": row["product_id"]}

    other_without_comment = client.put(
        "/api/v1/month-results/2026/10/reasons", json={**key, "reason": "other", "comment": "  "}
    )
    assert other_without_comment.status_code == 400
    assert "комментарий" in other_without_comment.json()["detail"].lower()

    unknown = client.put(
        "/api/v1/month-results/2026/10/reasons", json={**key, "reason": "moon_phase"}
    )
    assert unknown.status_code == 400

    outside = client.put("/api/v1/month-results/2025/01/reasons", json={**key, "reason": "quality"})
    assert outside.status_code == 404


def test_reason_needs_a_deviation(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    manager = _user(db_session, "sales")
    catalog["customer"].manager_id = manager.id
    db_session.commit()
    _plan(db_session, manager, [(catalog["customer"], catalog["fin"], "80")])
    login("commercial")
    upload_sales(client, sales_xlsx([("ООО Ромашка", [("Смесь ореховая", "80", "8000")])]))
    row = month(client)["rows"][0]
    assert row["deviation"] == "0.000"

    response = client.put(
        "/api/v1/month-results/2026/10/reasons",
        json={
            "client_id": row["client_id"],
            "product_id": row["product_id"],
            "reason": "quality",
        },
    )
    assert response.status_code == 400
    assert "нет отклонения" in response.json()["detail"]


def test_reason_permissions(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    first = _user(db_session, "sales")
    second = _user(db_session, "sales2")
    other_client = Counterparty(name="ООО Вектор", name_key="ооо вектор", is_customer=True)
    db_session.add(other_client)
    db_session.commit()
    catalog["customer"].manager_id = first.id
    other_client.manager_id = second.id
    db_session.commit()
    _plan(db_session, first, [(catalog["customer"], catalog["fin"], "100")])
    _plan(db_session, second, [(other_client, catalog["fin"], "100")])
    login("commercial")
    upload_sales(
        client,
        sales_xlsx(
            [
                ("ООО Ромашка", [("Смесь ореховая", "80", "8000")]),
                ("ООО Вектор", [("Смесь ореховая", "70", "7000")]),
            ]
        ),
    )
    rows = {row["client_name"]: row for row in month(client)["rows"]}

    login("sales")
    own = client.put(
        "/api/v1/month-results/2026/10/reasons",
        json={
            "client_id": rows["ООО Ромашка"]["client_id"],
            "product_id": rows["ООО Ромашка"]["product_id"],
            "reason": "price",
        },
    )
    assert own.status_code == 200, own.text
    assert own.json()["author_name"] == "Менеджер по продажам (демо)"

    foreign = client.put(
        "/api/v1/month-results/2026/10/reasons",
        json={
            "client_id": rows["ООО Вектор"]["client_id"],
            "product_id": rows["ООО Вектор"]["product_id"],
            "reason": "price",
        },
    )
    assert foreign.status_code == 404

    login("executive")
    allowed = client.put(
        "/api/v1/month-results/2026/10/reasons",
        json={
            "client_id": rows["ООО Ромашка"]["client_id"],
            "product_id": rows["ООО Ромашка"]["product_id"],
            "reason": "price",
        },
    )
    assert allowed.status_code == 200, allowed.text
    assert allowed.json()["author_name"] == "Исполнительный директор (демо)"


def _closed_month(client: TestClient, db_session: Session, catalog: dict[str, Any]) -> None:
    """Месяц с фактом, отклонением и причиной — готов к закрытию."""
    login_commercial = client.post  # noqa: F841 — читаемость: дальше действия от КД
    _deviation_month(client, db_session, catalog)
    row = month(client)["rows"][0]
    client.put(
        "/api/v1/month-results/2026/10/reasons",
        json={
            "client_id": row["client_id"],
            "product_id": row["product_id"],
            "reason": "quality",
            "comment": "горчит",
        },
    )
    response = client.post("/api/v1/month-results/2026/10/close")
    assert response.status_code == 200, response.text


def test_close_fixes_snapshot_and_blocks_edits(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _closed_month(client, db_session, catalog)

    body = month(client)
    assert body["status"] == "closed"
    assert body["closed_by_name"] == "Коммерческий директор (демо)"
    assert body["closed_at"] is not None

    again = client.post("/api/v1/month-results/2026/10/close")
    assert again.status_code == 409

    row = body["rows"][0]
    blocked_reason = client.put(
        "/api/v1/month-results/2026/10/reasons",
        json={
            "client_id": row["client_id"],
            "product_id": row["product_id"],
            "reason": "price",
        },
    )
    assert blocked_reason.status_code == 409
    blocked_clear = client.delete(
        f"/api/v1/month-results/2026/10/reasons?client_id={row['client_id']}"
        f"&product_id={row['product_id']}"
    )
    assert blocked_clear.status_code == 409

    blocked_import = upload_sales(
        client, sales_xlsx([("ООО Ромашка", [("Смесь ореховая", "90", "9000")])])
    )
    assert blocked_import.status_code == 409

    from app.models.sales import MonthResult, MonthResultSnapshot

    result = db_session.execute(select(MonthResult)).scalars().one()
    assert result.version == 1
    assert result.snapshot is not None
    assert result.snapshot["totals"]["without_reason"] == 0
    assert result.snapshot["rows"][0]["reason"]["code"] == "quality"
    assert result.snapshot["decision"] is None
    snapshots = db_session.execute(select(MonthResultSnapshot)).scalars().all()
    assert len(snapshots) == 1
    assert snapshots[0].version == 1


def test_close_blocked_until_all_reasons(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    """Закрыть месяц с расхождениями без причины нельзя."""
    login("commercial")
    _deviation_month(client, db_session, catalog)

    blocked = client.post("/api/v1/month-results/2026/10/close")
    assert blocked.status_code == 409
    assert "без причины" in blocked.json()["detail"]

    fill_month_reasons(client, 2026, 10)
    closed = client.post("/api/v1/month-results/2026/10/close")
    assert closed.status_code == 200, closed.text
    assert closed.json()["status"] == "closed"


def test_close_needs_fact_and_empty_queue(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    empty = client.post("/api/v1/month-results/2026/10/close")
    assert empty.status_code == 409
    assert "факта" in empty.json()["detail"]

    _deviation_month(client, db_session, catalog)
    queued = upload_sales(
        client,
        sales_xlsx(
            [
                ("ООО Ромашка", [("Смесь ореховая", "80", "8000"), ("Неведомый товар", "1", "10")]),
            ]
        ),
    )
    assert queued.status_code == 200, queued.text
    blocked = client.post("/api/v1/month-results/2026/10/close")
    assert blocked.status_code == 409
    assert "сопоставления" in blocked.json()["detail"]


def test_reopen_with_reason_keeps_history(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _closed_month(client, db_session, catalog)

    no_reason = client.post("/api/v1/month-results/2026/10/reopen", json={"reason": "  "})
    assert no_reason.status_code == 400
    assert "причину" in no_reason.json()["detail"]

    opened = client.post(
        "/api/v1/month-results/2026/10/reopen",
        json={"reason": "нашли ошибку в выгрузке"},
    )
    assert opened.status_code == 200, opened.text
    assert opened.json()["status"] == "open"
    assert opened.json()["reopen_reason"] == "нашли ошибку в выгрузке"

    closed_again = client.post("/api/v1/month-results/2026/10/close")
    assert closed_again.status_code == 200, closed_again.text

    from app.models.sales import MonthResult, MonthResultSnapshot

    result = db_session.execute(select(MonthResult)).scalars().one()
    assert result.version == 2
    versions = db_session.execute(select(MonthResultSnapshot.version)).scalars().all()
    assert sorted(versions) == [1, 2]

    open_again = client.post("/api/v1/month-results/2026/10/reopen", json={"reason": "ещё раз"})
    assert open_again.status_code == 200


def test_history_lists_closed_versions(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _closed_month(client, db_session, catalog)
    client.post("/api/v1/month-results/2026/10/reopen", json={"reason": "перезалили факт"})
    client.post("/api/v1/month-results/2026/10/close")

    response = client.get("/api/v1/month-results/2026/10/history")
    assert response.status_code == 200, response.text
    versions = response.json()
    assert [row["version"] for row in versions] == [1, 2]
    assert versions[0]["closed_by_name"] == "Коммерческий директор (демо)"
    assert versions[0]["totals"]["lines"] == 1
    assert versions[0]["totals"]["deviation_lines"] == 1
    assert versions[0]["totals"]["fact_amount"] == "8000.00"
    assert versions[1]["totals"]["lines"] == 1

    login("purchase")
    assert client.get("/api/v1/month-results/2026/10/history").status_code == 200

    login("sales")
    assert client.get("/api/v1/month-results/2026/10/history").status_code == 403

    login("import")
    assert client.get("/api/v1/month-results/2026/10/history").status_code == 403


def test_history_is_empty_before_close(client: TestClient, login) -> None:
    login("commercial")
    response = client.get("/api/v1/month-results/2026/10/history")
    assert response.status_code == 200
    assert response.json() == []


def test_reopen_when_open_is_rejected(client: TestClient, login, catalog: dict[str, Any]) -> None:
    login("commercial")
    response = client.post("/api/v1/month-results/2026/10/reopen", json={"reason": "просто так"})
    assert response.status_code == 409


def test_decision_flow(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _deviation_month(client, db_session, catalog)
    fill_month_reasons(client, 2026, 10)

    no_target = client.put(
        "/api/v1/month-results/2026/10/decision",
        json={"decision": "transfer_sales", "comment": "перенести на ноябрь"},
    )
    assert no_target.status_code == 400

    unknown = client.put("/api/v1/month-results/2026/10/decision", json={"decision": "moon_phase"})
    assert unknown.status_code == 400

    transfer = client.put(
        "/api/v1/month-results/2026/10/decision",
        json={
            "decision": "transfer_sales",
            "target_year": 2026,
            "target_month": 11,
            "comment": "перенести на ноябрь",
        },
    )
    assert transfer.status_code == 200, transfer.text
    decision = transfer.json()["decision"]
    assert decision["code"] == "transfer_sales"
    assert decision["title"] == "Перенести в план продаж"
    assert decision["target_month"] == 11
    assert decision["author_name"] == "Коммерческий директор (демо)"

    accepted = client.put(
        "/api/v1/month-results/2026/10/decision",
        json={"decision": "accept", "comment": "решили принять"},
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["decision"]["target_month"] is None

    closed = client.post("/api/v1/month-results/2026/10/close")
    assert closed.status_code == 200, closed.text
    assert closed.json()["decision"]["code"] == "accept"

    from app.models.sales import MonthResult

    result = db_session.execute(select(MonthResult)).scalars().one()
    assert result.snapshot is not None
    assert result.snapshot["decision"]["code"] == "accept"

    frozen = client.put("/api/v1/month-results/2026/10/decision", json={"decision": "accept"})
    assert frozen.status_code == 409


def test_close_and_decision_permissions(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _deviation_month(client, db_session, catalog)
    fill_month_reasons(client, 2026, 10)

    login("sales")
    assert client.post("/api/v1/month-results/2026/10/close").status_code == 403
    assert (
        client.put(
            "/api/v1/month-results/2026/10/decision", json={"decision": "accept"}
        ).status_code
        == 403
    )

    login("purchase")
    assert client.post("/api/v1/month-results/2026/10/close").status_code == 403

    login("executive")
    assert client.post("/api/v1/month-results/2026/10/close").status_code == 200


def _manager_plan(db: Session, login_name: str = "sales", year: int = 2026) -> SalesPlan:
    manager = _user(db, login_name)
    return (
        db.execute(
            select(SalesPlan).where(SalesPlan.year == year, SalesPlan.manager_id == manager.id)
        )
        .scalars()
        .one()
    )


def _transfer_month() -> int:
    """Месяц 2026 года, в который сейчас можно переносить: первый незамороженный.

    Раньше здесь стоял ноябрь, и тесты начинали падать 1 декабря: прошедшие
    месяцы плана заморожены.
    """
    months = editable_months(2026)
    assert months, "в 2026 не осталось месяцев для переноса"
    return months[0]


def _ready_to_transfer(
    client: TestClient,
    db_session: Session,
    catalog: dict[str, Any],
    *,
    target_month: int | None = None,
    decision: str = "transfer_sales",
) -> dict[str, Any]:
    """Месяц с недобором, решением и закрытием — можно просить черновики."""
    if target_month is None:
        target_month = _transfer_month()
    _deviation_month(client, db_session, catalog)
    fill_month_reasons(client, 2026, 10)
    client.put(
        "/api/v1/month-results/2026/10/decision",
        json={
            "decision": decision,
            "target_year": 2026,
            "target_month": target_month,
            "comment": "перенос недобора",
        },
    )
    closed = client.post("/api/v1/month-results/2026/10/close")
    assert closed.status_code == 200, closed.text
    draft = client.post("/api/v1/month-results/2026/10/transfer-draft")
    assert draft.status_code == 200, draft.text
    body: dict[str, Any] = draft.json()
    return body


def test_transfer_draft_creates_correction(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    target_month = _transfer_month()
    body = _ready_to_transfer(client, db_session, catalog, target_month=target_month)
    assert body["skipped"] == []
    assert len(body["created"]) == 1
    created = body["created"][0]
    assert created["manager_name"] == "Менеджер по продажам (демо)"
    assert created["lines"] == 1
    assert created["quantity"] == "20.000"

    from app.models.planning import SalesPlanCorrection, SalesPlanCorrectionItem

    correction = (
        db_session.execute(
            select(SalesPlanCorrection).where(SalesPlanCorrection.id == created["correction_id"])
        )
        .scalars()
        .one()
    )
    assert correction.status == "draft"
    assert "Перенос недобора" in (correction.reason or "")
    items = (
        db_session.execute(
            select(SalesPlanCorrectionItem).where(
                SalesPlanCorrectionItem.correction_id == correction.id
            )
        )
        .scalars()
        .all()
    )
    assert [(item.month, str(item.quantity)) for item in items] == [(target_month, "20.000")]

    # Утверждает человек: отправляем и утверждаем как КД.
    sent = client.post(f"/api/v1/sales-plan-corrections/{correction.id}/submit")
    assert sent.status_code == 200, sent.text
    approved = client.post(f"/api/v1/sales-plan-corrections/{correction.id}/approve")
    assert approved.status_code == 200, approved.text

    plan = _manager_plan(db_session)
    target_items = [item for item in plan.items if item.month == target_month]
    assert [(str(item.quantity), item.notes) for item in target_items] == [
        ("20.000", "перенос недобора из итогов месяца")
    ]


def test_transfer_draft_is_idempotent_after_correction_approval(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    body = _ready_to_transfer(client, db_session, catalog)
    correction_id = body["created"][0]["correction_id"]
    assert client.post(f"/api/v1/sales-plan-corrections/{correction_id}/submit").status_code == 200
    assert client.post(f"/api/v1/sales-plan-corrections/{correction_id}/approve").status_code == 200

    repeated = client.post("/api/v1/month-results/2026/10/transfer-draft")
    assert repeated.status_code == 200, repeated.text
    again = repeated.json()
    assert again["created"] == []
    assert again["skipped"][0]["reason"] == "перенос по этому снимку уже создан"


def test_transfer_draft_does_not_work_for_reopened_month(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _ready_to_transfer(client, db_session, catalog)
    reopened = client.post(
        "/api/v1/month-results/2026/10/reopen",
        json={"reason": "нужно уточнить факт"},
    )
    assert reopened.status_code == 200, reopened.text
    draft = client.post("/api/v1/month-results/2026/10/transfer-draft")
    assert draft.status_code == 409
    assert "открыт заново" in draft.json()["detail"]


def test_transfer_draft_needs_decision_and_closed_month(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _deviation_month(client, db_session, catalog)
    fill_month_reasons(client, 2026, 10)
    client.put(
        "/api/v1/month-results/2026/10/decision",
        json={"decision": "accept", "comment": "оставляем"},
    )
    closed = client.post("/api/v1/month-results/2026/10/close")
    assert closed.status_code == 200, closed.text
    wrong = client.post("/api/v1/month-results/2026/10/transfer-draft")
    assert wrong.status_code == 400
    assert "не «Перенести в план продаж»" in wrong.json()["detail"]

    open_month = client.post("/api/v1/month-results/2026/11/transfer-draft")
    assert open_month.status_code == 400
    assert "закройте месяц" in open_month.json()["detail"]


def test_transfer_draft_skips_manager_with_open_correction(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _deviation_month(client, db_session, catalog)
    fill_month_reasons(client, 2026, 10)
    plan = _manager_plan(db_session)
    existing = client.post(
        "/api/v1/sales-plan-corrections", json={"plan_id": str(plan.id), "reason": "ручная"}
    )
    assert existing.status_code == 201, existing.text

    client.put(
        "/api/v1/month-results/2026/10/decision",
        json={
            "decision": "transfer_sales",
            "target_year": 2026,
            "target_month": _transfer_month(),
        },
    )
    client.post("/api/v1/month-results/2026/10/close")
    draft = client.post("/api/v1/month-results/2026/10/transfer-draft")
    assert draft.status_code == 200, draft.text
    body = draft.json()
    assert body["created"] == []
    assert body["skipped"][0]["reason"] == "уже есть открытая корректировка"


def test_transfer_draft_skips_frozen_target(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    body = _ready_to_transfer(client, db_session, catalog, target_month=9)
    assert body["created"] == []
    assert "заморожен" in body["skipped"][0]["reason"]


def test_executive_approves_correction(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    body = _ready_to_transfer(client, db_session, catalog)
    correction_id = body["created"][0]["correction_id"]
    assert client.post(f"/api/v1/sales-plan-corrections/{correction_id}/submit").status_code == 200

    login("executive")
    approved = client.post(f"/api/v1/sales-plan-corrections/{correction_id}/approve")
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "approved"


def test_close_blocks_unmatched_queue_even_without_match_permission(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    login("admin")
    saved = client.put(
        "/api/v1/access/commercial_director",
        json={"rights": {"month_results": {"actions": ["view", "close"], "scope": "all"}}},
    )
    assert saved.status_code == 200, saved.text

    login("commercial")
    uploaded = upload_sales(
        client,
        sales_xlsx(
            [
                (
                    "ООО Ромашка",
                    [("Смесь ореховая", "1", "10"), ("Загадочный товар", "1", "10")],
                )
            ]
        ),
    )
    assert uploaded.status_code == 200, uploaded.text
    closed = client.post("/api/v1/month-results/2026/10/close")
    assert closed.status_code == 409
    assert "очереди сопоставления" in closed.json()["detail"]


def test_overdue_monthly_draft_is_used_by_purchase_signals(
    db_session: Session, catalog: dict[str, Any], users
) -> None:
    manager = _user(db_session, "sales")
    annual = _plan(
        db_session,
        manager,
        [(catalog["customer"], catalog["fin"], "100.000")],
        year=2025,
        month_number=1,
    )
    monthly = MonthlySalesPlan(
        year=2025,
        month=1,
        manager_id=manager.id,
        status="draft",
    )
    monthly.items = [
        MonthlySalesPlanItem(
            client_id=catalog["customer"].id,
            product_id=catalog["fin"].id,
            annual_quantity=Decimal("100.000"),
            quantity=Decimal("150.000"),
            reason="план месяца выше годового",
        )
    ]
    fact = SalesFact(
        year=2025,
        month=1,
        client_id=catalog["customer"].id,
        product_id=catalog["fin"].id,
        quantity=Decimal("120.000"),
        amount_rub=Decimal("1200.00"),
    )
    purchase = PurchasePlan(
        year=2025,
        status="approved",
        created_by_id=manager.id,
    )
    purchase.items = [
        PurchasePlanItem(
            sales_product_id=catalog["fin"].id,
            product_id=catalog["raw"].id,
            country_id=catalog["thailand"].id,
            quantity=Decimal("100.000"),
            norm=Decimal("1.0000"),
            price_rub=Decimal("10.00"),
            delivery_days=90,
        )
    ]
    db_session.add_all([annual, monthly, fact, purchase])
    db_session.commit()

    signalled = purchase_signal_service.notify_overperformance(
        db_session, actor=manager, year=2025, month=1
    )
    assert signalled == 0
    db_session.refresh(purchase)
    assert purchase.revision_requested_at is None


def test_closed_month_rejects_new_sales_upload(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("commercial")
    _deviation_month(client, db_session, catalog)
    fill_month_reasons(client, 2026, 10)
    assert client.post("/api/v1/month-results/2026/10/close").status_code == 200
    blocked = upload_sales(
        client,
        sales_xlsx([("ООО Ромашка", [("Смесь ореховая", "1", "10")])]),
    )
    assert blocked.status_code == 409
    assert "Месяц закрыт" in blocked.json()["detail"]


def test_plan_fact_counts_overdue_draft_monthly_plan(
    db_session: Session, catalog: dict[str, Any], users
) -> None:
    """После закрытия окна черновик помесячного плана — уже план месяца."""
    from app.services import plan_fact_service

    manager = _user(db_session, "sales")
    annual = _plan(
        db_session,
        manager,
        [(catalog["customer"], catalog["fin"], "100.000")],
        year=2025,
        month_number=1,
    )
    monthly = MonthlySalesPlan(
        year=2025,
        month=1,
        manager_id=manager.id,
        status="draft",
    )
    monthly.items = [
        MonthlySalesPlanItem(
            client_id=catalog["customer"].id,
            product_id=catalog["fin"].id,
            annual_quantity=Decimal("100.000"),
            quantity=Decimal("150.000"),
            reason="план месяца выше годового",
        )
    ]
    db_session.add_all([annual, monthly])
    db_session.commit()

    body = plan_fact_service.summary(db_session, manager, 2025)
    january = body.months[0]
    assert january.annual_quantity == Decimal("100.000")
    assert january.monthly_quantity == Decimal("150.000")
    assert january.monthly_state == "approved"
    assert january.revised is True
    detail = plan_fact_service.detail(db_session, manager, 2025, 1)
    assert detail.monthly_quantity == Decimal("150.000")


def test_month_lock_keys_are_distinct_for_all_months() -> None:
    from app.services.month_lock import _key

    keys = [_key(2026, month) for month in range(1, 13)]
    assert len(set(keys)) == 12


def test_transfer_keeps_created_when_next_manager_fails(
    monkeypatch, db_session: Session, catalog: dict[str, Any], users
) -> None:
    """Сбой следующего менеджера откатывает только его SAVEPOINT, не весь перенос."""
    from datetime import date

    from app.models.planning import SalesPlanCorrection
    from app.models.sales import MonthResult, MonthTransferLink
    from app.services import month_transfer_service
    from app.services import sales_plan_correction_service as correction_service

    manager1 = _user(db_session, "sales")
    manager2 = _user(db_session, "sales2")
    actor = _user(db_session, "commercial")
    target_year = date.today().year + 1
    plan1 = _plan(
        db_session,
        manager1,
        [(catalog["customer"], catalog["fin"], "100.000")],
        year=target_year,
        month_number=2,
    )
    plan2 = _plan(
        db_session,
        manager2,
        [(catalog["customer"], catalog["fin"], "100.000")],
        year=target_year,
        month_number=2,
    )
    state = MonthResult(
        year=2025,
        month=1,
        status="closed",
        version=1,
        decision="transfer_sales",
        target_year=target_year,
        target_month=2,
        snapshot={
            "rows": [
                {
                    "manager_id": str(manager1.id),
                    "manager": manager1.full_name,
                    "client_id": str(catalog["customer"].id),
                    "product_id": str(catalog["fin"].id),
                    "plan": "20.000",
                    "fact": "0.000",
                },
                {
                    "manager_id": str(manager2.id),
                    "manager": manager2.full_name,
                    "client_id": str(catalog["customer"].id),
                    "product_id": str(catalog["fin"].id),
                    "plan": "30.000",
                    "fact": "0.000",
                },
            ]
        },
    )
    db_session.add(state)
    db_session.commit()

    original = correction_service.create

    def flaky_create(db, user, payload, **kwargs):
        if payload.plan_id == plan2.id:
            raise correction_service.CorrectionError("ошибка второго менеджера", status_code=409)
        return original(db, user, payload, **kwargs)

    monkeypatch.setattr(correction_service, "create", flaky_create)
    result = month_transfer_service.transfer_drafts(db_session, actor, 2025, 1)

    assert [row.manager_name for row in result.created] == [manager1.full_name]
    assert result.skipped[-1].reason == "ошибка второго менеджера"
    db_session.expire_all()
    first = (
        db_session.execute(
            select(SalesPlanCorrection).where(SalesPlanCorrection.plan_id == plan1.id)
        )
        .scalars()
        .all()
    )
    assert len(first) == 1 and first[0].status == "draft"
    link = (
        db_session.execute(
            select(MonthTransferLink).where(MonthTransferLink.month_result_id == state.id)
        )
        .scalars()
        .one()
    )
    assert link.correction_id == first[0].id
    assert link.manager_id == manager1.id
    assert (
        db_session.execute(
            select(SalesPlanCorrection).where(SalesPlanCorrection.plan_id == plan2.id)
        )
        .scalars()
        .first()
        is None
    )


def test_correction_item_quantity_has_database_scale() -> None:
    from uuid import uuid4

    from pydantic import ValidationError

    from app.schemas.planning import SalesPlanCorrectionItemIn

    with pytest.raises(ValidationError):
        SalesPlanCorrectionItemIn(
            client_id=uuid4(),
            product_id=uuid4(),
            month=1,
            quantity=Decimal("1.2345"),
        )

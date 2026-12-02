"""Контрагенты будущих периодов: заведение по названию и привязка к 1С."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from io import BytesIO
from typing import Any
from uuid import UUID

from fastapi.testclient import TestClient
from openpyxl import Workbook
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.auth import User
from app.models.counterparties import Counterparty
from app.models.domain import Batch
from app.models.monthly_plans import MonthlySalesPlan, MonthlySalesPlanItem
from app.models.planning import SalesPlanCorrection, SalesPlanCorrectionItem
from app.models.sales import DeviationReason, SalesFact

TODAY = date.today()
XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def xlsx(*rows: tuple[object, ...]) -> bytes:
    workbook = Workbook()
    sheet = workbook.active
    for values in rows:
        sheet.append(list(values))
    buffer = BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


def upload(client: TestClient, kind: str, name: str, content: bytes):
    return client.post(f"/api/v1/imports/{kind}", files={"file": (name, content, XLSX_TYPE)})


def _future(client: TestClient, name: str = "ТС Новая сеть", **roles: bool) -> dict[str, Any]:
    payload: dict[str, Any] = {"name": name, "is_customer": True, **roles}
    response = client.post("/api/v1/future-counterparties", json=payload)
    assert response.status_code == 201, response.text
    body: dict[str, Any] = response.json()
    return body


def _plan(client: TestClient, year: int) -> dict[str, Any]:
    response = client.post("/api/v1/sales-plans", json={"year": year})
    assert response.status_code == 201, response.text
    body: dict[str, Any] = response.json()
    return body


def _save(
    client: TestClient,
    plan_id: str,
    *,
    items: list[dict[str, Any]],
    clients: list[str],
    rows: list[tuple[str, str]],
) -> Any:
    return client.put(
        f"/api/v1/sales-plans/{plan_id}/items",
        json={
            "items": items,
            "clients": [{"client_id": client_id} for client_id in clients],
            "rows": [
                {"client_id": client_id, "product_id": product_id} for client_id, product_id in rows
            ],
        },
    )


def test_future_counterparty_lives_in_separate_list(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    """Заглушка не попадает в обычный справочник и убирается, пока не использована."""
    login("sales")
    created = _future(client, "ТС Новая сеть")
    assert created["is_future"] is True
    assert created["source"] == "manual"
    assert created["is_customer"] is True

    listed = client.get("/api/v1/future-counterparties").json()
    assert [row["name"] for row in listed] == ["ТС Новая сеть"]
    assert listed[0]["plans_count"] == 0
    assert listed[0]["other_documents"] == 0
    assert listed[0]["delete_allowed"] is True

    regular = client.get("/api/v1/counterparties").json()
    assert all(row["id"] != created["id"] for row in regular)
    planning = client.get(
        "/api/v1/counterparties", params={"include_future": "true", "role": "customer"}
    ).json()
    assert any(row["id"] == created["id"] for row in planning)

    assert client.delete(f"/api/v1/future-counterparties/{created['id']}").status_code == 204
    assert client.get("/api/v1/future-counterparties").json() == []


def test_roles_are_required_and_names_do_not_duplicate(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    login("sales")
    no_roles = client.post("/api/v1/future-counterparties", json={"name": "Без роли"})
    assert no_roles.status_code == 400, no_roles.text
    assert "роль" in no_roles.json()["detail"]

    duplicate = client.post(
        "/api/v1/future-counterparties",
        json={"name": "ооо ромашка", "is_customer": True},
    )
    assert duplicate.status_code == 409, duplicate.text

    future = _future(client, "Новая сеть")
    real_duplicate = client.post(
        "/api/v1/counterparties", json={"name": "новая сеть", "is_customer": True}
    )
    assert real_duplicate.status_code == 409, real_duplicate.text

    # Обычная правка справочника заглушку не трогает: у неё свой раздел.
    via_directory = client.patch(
        f"/api/v1/counterparties/{future['id']}", json={"is_customer": False}
    )
    assert via_directory.status_code == 409, via_directory.text

    blank_roles = client.patch(
        f"/api/v1/future-counterparties/{future['id']}", json={"is_customer": False}
    )
    assert blank_roles.status_code == 400, blank_roles.text

    login("assistant")
    denied = client.post(
        "/api/v1/future-counterparties",
        json={"name": "Нельзя", "is_customer": True},
    )
    assert denied.status_code == 403, denied.text


def test_draft_only_mention_is_removed_with_the_future_counterparty(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    """Клиент в черновике без количеств — не движение: удаляется вместе с заглушкой."""
    login("sales")
    future = _future(client)
    plan = _plan(client, TODAY.year + 1)
    saved = _save(
        client,
        plan["id"],
        items=[],
        clients=[future["id"]],
        rows=[(future["id"], str(catalog["fin"].id))],
    )
    assert saved.status_code == 200, saved.text

    listed = client.get("/api/v1/future-counterparties").json()
    assert listed[0]["plans_count"] == 1
    assert listed[0]["rows_count"] == 1
    assert listed[0]["delete_allowed"] is True

    assert client.delete(f"/api/v1/future-counterparties/{future['id']}").status_code == 204
    reloaded = client.get(f"/api/v1/sales-plans/{plan['id']}").json()
    assert reloaded["draft_rows"] == []
    assert reloaded["draft_clients"] == []


def test_used_future_cannot_be_deleted_and_binding_replaces_all_mentions(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    """Привязка меняет клиента во всех строках, совпадения складываются."""
    login("sales")
    future = _future(client)
    target = catalog["customer"]
    plan = _plan(client, TODAY.year + 1)
    items = [
        {
            "client_id": future["id"],
            "product_id": str(catalog["fin"].id),
            "month": 3,
            "quantity": "10",
        },
        {
            "client_id": str(target.id),
            "product_id": str(catalog["fin"].id),
            "month": 3,
            "quantity": "4",
        },
    ]
    saved = _save(
        client,
        plan["id"],
        items=items,
        clients=[future["id"], str(target.id)],
        rows=[(future["id"], str(catalog["fin"].id)), (str(target.id), str(catalog["fin"].id))],
    )
    assert saved.status_code == 200, saved.text

    blocked = client.delete(f"/api/v1/future-counterparties/{future['id']}")
    assert blocked.status_code == 409, blocked.text
    assert "Привяжите" in blocked.json()["detail"]

    denied = client.post(
        f"/api/v1/future-counterparties/{future['id']}/bind",
        json={"counterparty_id": str(target.id)},
    )
    assert denied.status_code == 403, denied.text

    login("commercial")
    bound = client.post(
        f"/api/v1/future-counterparties/{future['id']}/bind",
        json={"counterparty_id": str(target.id)},
    )
    assert bound.status_code == 200, bound.text
    body = bound.json()
    assert body["counterparty_id"] == str(target.id)
    assert body["counterparty_name"] == target.name
    assert body["plan_rows"] == 1
    assert body["plans"] == 1
    assert body["years"] == [TODAY.year + 1]

    reloaded = client.get(f"/api/v1/sales-plans/{plan['id']}").json()
    assert len(reloaded["items"]) == 1
    item = reloaded["items"][0]
    assert item["client_id"] == str(target.id)
    assert item["quantity"] == "14.000"
    assert {row["client_id"] for row in reloaded["draft_rows"]} == {str(target.id)}
    assert client.get("/api/v1/future-counterparties").json() == []


def test_binding_merges_facts_reasons_monthly_plan_and_batches(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    """Кроме планов, переезжают итоги месяца, помесячный план и поступления."""
    login("sales")
    future = _future(client, "ООО Новая сеть", is_import_supplier=True)
    target = catalog["customer"]
    product = catalog["fin"]
    manager = db_session.execute(select(User).where(User.login == "sales")).scalar_one()

    source_fact = SalesFact(
        year=2026,
        month=5,
        client_id=UUID(future["id"]),
        product_id=product.id,
        quantity=Decimal("10"),
        amount_rub=Decimal("1000"),
    )
    target_fact = SalesFact(
        year=2026,
        month=5,
        client_id=target.id,
        product_id=product.id,
        quantity=Decimal("5"),
        amount_rub=Decimal("500"),
    )
    source_reason = DeviationReason(
        year=2026,
        month=5,
        client_id=UUID(future["id"]),
        product_id=product.id,
        reason="other",
    )
    target_reason = DeviationReason(
        year=2026,
        month=5,
        client_id=target.id,
        product_id=product.id,
        reason="price",
    )
    batch = Batch(
        batch_number="P-777",
        batch_type="purchase",
        batch_date=date(2026, 5, 1),
        currency="RUB",
        supplier_id=UUID(future["id"]),
        supplier="ООО Новая сеть",
        source="1c",
    )
    monthly = MonthlySalesPlan(year=2026, month=12, manager_id=manager.id)
    db_session.add_all([source_fact, target_fact, source_reason, target_reason, batch, monthly])
    db_session.flush()
    db_session.add_all(
        [
            MonthlySalesPlanItem(
                plan_id=monthly.id,
                client_id=UUID(future["id"]),
                product_id=product.id,
                annual_quantity=Decimal("3"),
                quantity=Decimal("3"),
            ),
            MonthlySalesPlanItem(
                plan_id=monthly.id,
                client_id=target.id,
                product_id=product.id,
                annual_quantity=Decimal("2"),
                quantity=Decimal("2"),
            ),
        ]
    )
    db_session.commit()

    login("commercial")
    bound = client.post(
        f"/api/v1/future-counterparties/{future['id']}/bind",
        json={"counterparty_id": str(target.id)},
    )
    assert bound.status_code == 200, bound.text
    body = bound.json()
    # У цели не было роли импортного поставщика — она добавилась.
    assert body["roles_added"] == ["import_supplier"]
    assert body["other_rows"] == 4  # 1 продажа + 1 причина + помесячная строка + поступление

    db_session.expire_all()
    facts = (
        db_session.execute(select(SalesFact).where(SalesFact.client_id == target.id))
        .scalars()
        .all()
    )
    assert len(facts) == 1
    assert facts[0].quantity == Decimal("15.000")
    assert facts[0].amount_rub == Decimal("1500.00")

    reasons = (
        db_session.execute(select(DeviationReason).where(DeviationReason.client_id == target.id))
        .scalars()
        .all()
    )
    assert len(reasons) == 1
    assert reasons[0].reason == "price"

    items = (
        db_session.execute(
            select(MonthlySalesPlanItem).where(MonthlySalesPlanItem.client_id == target.id)
        )
        .scalars()
        .all()
    )
    assert len(items) == 1
    assert items[0].quantity == Decimal("5.000")
    assert items[0].annual_quantity == Decimal("5.000")

    db_session.refresh(batch)
    assert batch.supplier_id == target.id
    assert batch.supplier == target.name

    target_row = db_session.get(Counterparty, target.id)
    assert target_row is not None
    assert target_row.is_import_supplier is True
    assert db_session.get(Counterparty, UUID(future["id"])) is None


def test_binding_is_blocked_while_correction_is_open(
    client: TestClient, login, catalog: dict[str, Any], db_session: Session
) -> None:
    login("sales")
    future = _future(client)
    target = catalog["customer"]
    plan = _plan(client, TODAY.year + 1)
    manager = db_session.execute(select(User).where(User.login == "sales")).scalar_one()
    correction = SalesPlanCorrection(
        plan_id=UUID(plan["id"]), created_by_id=manager.id, status="draft"
    )
    db_session.add(correction)
    db_session.flush()
    db_session.add(
        SalesPlanCorrectionItem(
            correction_id=correction.id,
            client_id=UUID(future["id"]),
            product_id=catalog["fin"].id,
            month=3,
            quantity=Decimal("12"),
            current_quantity=Decimal("0"),
        )
    )
    db_session.commit()

    login("commercial")
    blocked = client.post(
        f"/api/v1/future-counterparties/{future['id']}/bind",
        json={"counterparty_id": str(target.id)},
    )
    assert blocked.status_code == 409, blocked.text
    assert "корректировк" in blocked.json()["detail"]


def test_customer_import_recognizes_future_counterparty(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    """Точное название в выгрузке 1С снимает признак «будущий» без ручной привязки."""
    login("sales")
    future = _future(client, "Азбука Вкуса")
    plan = _plan(client, TODAY.year + 1)
    saved = _save(
        client,
        plan["id"],
        items=[
            {
                "client_id": future["id"],
                "product_id": str(catalog["fin"].id),
                "month": 3,
                "quantity": "8",
            }
        ],
        clients=[future["id"]],
        rows=[(future["id"], str(catalog["fin"].id))],
    )
    assert saved.status_code == 200, saved.text

    response = upload(
        client,
        "customers",
        "Покупатели.xlsx",
        xlsx(("Наименование",), ("Азбука Вкуса",)),
    )
    assert response.status_code == 200, response.text
    assert "стали реальными: 1" in (response.json()["message"] or "")

    assert client.get("/api/v1/future-counterparties").json() == []
    regular = client.get("/api/v1/counterparties", params={"role": "customer"}).json()
    row = next(candidate for candidate in regular if candidate["id"] == future["id"])
    assert row["is_future"] is False
    assert row["source"] == "1c"

    # Строка плана осталась на месте: заглушка просто стала реальной карточкой.
    reloaded = client.get(f"/api/v1/sales-plans/{plan['id']}").json()
    assert reloaded["items"][0]["client_id"] == future["id"]


def test_receipt_import_recognizes_future_supplier(client: TestClient, login) -> None:
    """Поступление из 1С подтверждает будущего поставщика и оставляет ссылку в партии."""
    login("import")
    future = _future(client, "ООО Фирма Новая", is_customer=False, is_import_supplier=True)
    content = xlsx(
        ("УУ", "Дата", "Номер", "Вид операции", "Сумма", "Валюта", "Контрагент", "Комментарий"),
        (
            "Да",
            "13.10.2026 0:00:00",
            "P-900",
            "покупка, комиссия",
            "1000",
            "USD",
            "ООО Фирма Новая",
            "",
        ),
    )
    response = upload(client, "import_receipts", "ИмпортныеПоступления.xlsx", content)
    assert response.status_code == 200, response.text

    assert client.get("/api/v1/future-counterparties").json() == []
    suppliers = client.get(
        "/api/v1/counterparties", params={"role": "import_supplier", "include_future": "true"}
    ).json()
    row = next(candidate for candidate in suppliers if candidate["id"] == future["id"])
    assert row["is_future"] is False

    batches = client.get("/api/v1/batches").json()
    batch = next(candidate for candidate in batches if candidate["batch_number"] == "P-900")
    assert batch["supplier_id"] == future["id"]

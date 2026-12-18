"""Скачивание «Итога по позициям» годового плана в .xlsx."""

from datetime import date
from io import BytesIO
from typing import Any
from urllib.parse import unquote

from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy.orm import Session

from app.models.counterparties import Counterparty
from app.models.domain import Product

TODAY = date.today()
YEAR = TODAY.year


def _approved_plan(
    client: TestClient,
    login,
    manager: str,
    items: list[dict[str, Any]],
) -> None:
    login(manager)
    created = client.post("/api/v1/sales-plans", json={"year": YEAR})
    assert created.status_code == 201, created.text
    plan_id = str(created.json()["id"])
    saved = client.put(f"/api/v1/sales-plans/{plan_id}/items", json={"items": items})
    assert saved.status_code == 200, saved.text
    assert client.post(f"/api/v1/sales-plans/{plan_id}/submit").status_code == 200
    login("commercial")
    approved = client.post(f"/api/v1/sales-plans/{plan_id}/approve")
    assert approved.status_code == 200, approved.text


def _item(product: Product, client_row: Counterparty, quantity: str) -> dict[str, Any]:
    return {
        "client_id": str(client_row.id),
        "product_id": str(product.id),
        "month": TODAY.month,
        "quantity": quantity,
    }


def test_positions_xlsx_aggregates_products_and_checks_access(
    client: TestClient,
    login,
    db_session: Session,
) -> None:
    products = [
        Product(code="SKU-A", name="Товар A", kind="finished", unit="шт"),
        Product(code="SKU-B", name="Товар B", kind="finished", unit="кг"),
    ]
    client_row = Counterparty(name="ООО Ромашка", name_key="ооо ромашка", is_customer=True)
    db_session.add_all([*products, client_row])
    db_session.commit()

    _approved_plan(
        client,
        login,
        "sales",
        [_item(products[0], client_row, "10.000"), _item(products[1], client_row, "2.500")],
    )
    _approved_plan(client, login, "sales2", [_item(products[0], client_row, "20.500")])

    login("commercial")
    response = client.get(f"/api/v1/annual-sales-plans/{YEAR}/positions.xlsx")
    assert response.status_code == 200, response.text
    assert (
        response.headers["content-type"]
        == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    disposition = response.headers["content-disposition"]
    assert f"Годовой план {YEAR} — итог по позициям.xlsx" in unquote(disposition)

    sheet = load_workbook(BytesIO(response.content)).active
    assert sheet.title == "Итог по позициям"
    rows = list(sheet.iter_rows(values_only=True))
    assert rows[0] == ("Код", "Позиция", "Единица", "Итого за год")
    assert rows[1] == ("SKU-A", "Товар A", "шт", 30.5)
    assert rows[2] == ("SKU-B", "Товар B", "кг", 2.5)
    assert sheet["D2"].number_format == "#,##0.###"

    login("import")
    assert client.get(f"/api/v1/annual-sales-plans/{YEAR}/positions.xlsx").status_code == 403


def test_positions_xlsx_neutralizes_formula_like_product_text(
    client: TestClient,
    login,
    db_session: Session,
) -> None:
    product = Product(
        code="=1+1",
        name='=WEBSERVICE("https://example.invalid")',
        kind="finished",
        unit="шт",
    )
    client_row = Counterparty(name="ООО Ромашка", name_key="ооо ромашка", is_customer=True)
    db_session.add_all([product, client_row])
    db_session.commit()
    _approved_plan(client, login, "sales", [_item(product, client_row, "1.000")])

    login("commercial")
    response = client.get(f"/api/v1/annual-sales-plans/{YEAR}/positions.xlsx")
    assert response.status_code == 200, response.text
    sheet = load_workbook(BytesIO(response.content)).active
    assert sheet["A2"].value == "'=1+1"
    assert sheet["B2"].value == '\'=WEBSERVICE("https://example.invalid")'
    assert sheet["A2"].data_type == "s"
    assert sheet["B2"].data_type == "s"

"""Скачивание «Итога по позициям» годового плана в .xlsx."""

from datetime import date
from decimal import Decimal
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
NEXT_YEAR = YEAR + 1


def _approved_plan(
    client: TestClient,
    login,
    manager: str,
    items: list[dict[str, Any]],
    *,
    year: int = YEAR,
) -> None:
    login(manager)
    created = client.post("/api/v1/sales-plans", json={"year": year})
    assert created.status_code == 201, created.text
    plan_id = str(created.json()["id"])
    saved = client.put(f"/api/v1/sales-plans/{plan_id}/items", json={"items": items})
    assert saved.status_code == 200, saved.text
    assert client.post(f"/api/v1/sales-plans/{plan_id}/submit").status_code == 200
    login("commercial")
    approved = client.post(f"/api/v1/sales-plans/{plan_id}/approve")
    assert approved.status_code == 200, approved.text


def _item(
    product: Product,
    client_row: Counterparty,
    quantity: str,
    *,
    month: int | None = None,
) -> dict[str, Any]:
    return {
        "client_id": str(client_row.id),
        "product_id": str(product.id),
        "month": TODAY.month if month is None else month,
        "quantity": quantity,
    }


def _monthly(**quantities: str) -> list[Decimal]:
    """Ожидаемые 12 количеств: _monthly(m1="10", m3="5.5")."""
    values = [Decimal("0")] * 12
    for month, quantity in quantities.items():
        values[int(month.removeprefix("m")) - 1] = Decimal(quantity)
    return values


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


def test_comparison_xlsx_aggregates_by_manager_client_product_and_months(
    client: TestClient,
    login,
    db_session: Session,
) -> None:
    products = [
        Product(code="SKU-A", name="Товар A", kind="finished", unit="шт"),
        Product(code="SKU-B", name="Товар B", kind="finished", unit="кг"),
    ]
    clients = [
        Counterparty(name="ООО Ромашка", name_key="ооо ромашка", is_customer=True),
        Counterparty(name="ООО Василёк", name_key="ооо василёк", is_customer=True),
    ]
    db_session.add_all([*products, *clients])
    db_session.commit()
    first, second = clients

    _approved_plan(
        client,
        login,
        "sales",
        [
            _item(products[0], first, "10.000", month=1),
            _item(products[0], first, "5.500", month=3),
            _item(products[0], second, "7.000", month=2),
            _item(products[1], first, "2.250", month=12),
        ],
        year=NEXT_YEAR,
    )
    _approved_plan(
        client,
        login,
        "sales2",
        [
            _item(products[0], first, "20.250", month=1),
            _item(products[0], first, "1.000", month=3),
            _item(products[1], first, "1.000", month=12),
            _item(products[1], second, "3.333", month=7),
        ],
        year=NEXT_YEAR,
    )

    login("commercial")
    response = client.get(f"/api/v1/annual-sales-plans/{NEXT_YEAR}/comparison.xlsx")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    assert f"Годовой план {NEXT_YEAR} — для сравнения.xlsx" in unquote(
        response.headers["content-disposition"]
    )

    sheet = load_workbook(BytesIO(response.content)).active
    assert sheet.title == f"{NEXT_YEAR} г"
    assert [cell.value for cell in sheet[1]] == [
        "Ключ",
        "Менеджер",
        "Клиент",
        "Код товара",
        "Наименование товара",
        "План Январь",
        "План Февраль",
        "План Март",
        "План Апрель",
        "План Май",
        "План Июнь",
        "План Июль",
        "План Август",
        "План Сентябрь",
        "План Октябрь",
        "План Ноябрь",
        "План Декабрь",
    ]
    rows = list(sheet.iter_rows(min_row=2, values_only=True))
    assert len(rows) == 6
    by_key = {row[0]: row for row in rows}
    assert len(by_key) == len(rows)
    first_name = "Менеджер по продажам (демо)"
    second_name = "Менеджер по продажам 2 (демо)"

    def check(
        key: str, manager: str, client_name: str, code: str, name: str, months: list[Decimal]
    ):
        row = by_key[key]
        assert row[:5] == (key, manager, client_name, code, name)
        assert all(isinstance(value, int | float) for value in row[5:])
        assert [Decimal(str(value)) for value in row[5:]] == months

    check(
        f"{first_name}|ООО Ромашка|SKU-A",
        first_name,
        "ООО Ромашка",
        "SKU-A",
        "Товар A",
        _monthly(m1="10", m3="5.5"),
    )
    check(
        f"{first_name}|ООО Василёк|SKU-A",
        first_name,
        "ООО Василёк",
        "SKU-A",
        "Товар A",
        _monthly(m2="7"),
    )
    check(
        f"{first_name}|ООО Ромашка|SKU-B",
        first_name,
        "ООО Ромашка",
        "SKU-B",
        "Товар B",
        _monthly(m12="2.25"),
    )
    check(
        f"{second_name}|ООО Ромашка|SKU-A",
        second_name,
        "ООО Ромашка",
        "SKU-A",
        "Товар A",
        _monthly(m1="20.25", m3="1"),
    )
    check(
        f"{second_name}|ООО Ромашка|SKU-B",
        second_name,
        "ООО Ромашка",
        "SKU-B",
        "Товар B",
        _monthly(m12="1"),
    )
    check(
        f"{second_name}|ООО Василёк|SKU-B",
        second_name,
        "ООО Василёк",
        "SKU-B",
        "Товар B",
        _monthly(m7="3.333"),
    )
    assert sheet.freeze_panes == "F2"
    assert sheet.auto_filter.ref == "A1:Q7"
    assert sheet.cell(2, 6).number_format == "#,##0.###"

    login("import")
    assert client.get(f"/api/v1/annual-sales-plans/{NEXT_YEAR}/comparison.xlsx").status_code == 403


def test_comparison_xlsx_matches_future_position_by_name(
    client: TestClient,
    login,
    db_session: Session,
) -> None:
    regular = Product(code="REAL-1", name="Финики сушёные, 250 г", kind="finished", unit="шт")
    matched_future = Product(
        code="БУД-AAAAAA",
        name="Финики сушеные, 250 г, шт",
        kind="finished",
        unit="шт",
        is_future=True,
    )
    new_future = Product(
        code="БУД-BBBBBB",
        name="Новая будущая позиция 100 г",
        kind="finished",
        unit="шт",
        is_future=True,
    )
    client_row = Counterparty(name="ООО Ромашка", name_key="ооо ромашка", is_customer=True)
    db_session.add_all([regular, matched_future, new_future, client_row])
    db_session.commit()

    _approved_plan(
        client,
        login,
        "sales",
        [
            _item(regular, client_row, "10.000", month=1),
            _item(matched_future, client_row, "5.000", month=1),
            _item(matched_future, client_row, "4.000", month=2),
            _item(new_future, client_row, "9.000", month=5),
        ],
        year=NEXT_YEAR,
    )

    login("commercial")
    annual = client.get(f"/api/v1/annual-sales-plans?year={NEXT_YEAR}").json()
    assert sum(1 for item in annual["items"] if item["product_is_future"]) == 3
    response = client.get(f"/api/v1/annual-sales-plans/{NEXT_YEAR}/comparison.xlsx")
    assert response.status_code == 200, response.text
    sheet = load_workbook(BytesIO(response.content)).active
    rows = list(sheet.iter_rows(min_row=2, values_only=True))
    by_code = {row[3]: row for row in rows}
    assert len(rows) == 2
    assert set(by_code) == {"REAL-1", "БУД-BBBBBB"}

    manager = "Менеджер по продажам (демо)"
    merged = by_code["REAL-1"]
    assert merged[0] == f"{manager}|ООО Ромашка|REAL-1"
    assert merged[1:5] == (manager, "ООО Ромашка", "REAL-1", regular.name)
    assert [Decimal(str(value)) for value in merged[5:]] == _monthly(m1="15", m2="4")

    unmatched = by_code["БУД-BBBBBB"]
    assert unmatched[0] == f"{manager}|ООО Ромашка|БУД-BBBBBB"
    assert unmatched[1:5] == (manager, "ООО Ромашка", "БУД-BBBBBB", new_future.name)
    assert [Decimal(str(value)) for value in unmatched[5:]] == _monthly(m5="9")


def test_comparison_xlsx_does_not_guess_ambiguous_future_name(
    client: TestClient,
    login,
    db_session: Session,
) -> None:
    regular_a = Product(code="REAL-1", name="Чернослив, вес", kind="finished", unit="кг")
    regular_b = Product(code="REAL-2", name="Чернослив вес, кг", kind="finished", unit="кг")
    future = Product(
        code="БУД-CCCCCC",
        name="Чернослив вес",
        kind="finished",
        unit="кг",
        is_future=True,
    )
    client_row = Counterparty(name="ООО Ромашка", name_key="ооо ромашка", is_customer=True)
    db_session.add_all([regular_a, regular_b, future, client_row])
    db_session.commit()

    _approved_plan(
        client,
        login,
        "sales",
        [
            _item(regular_a, client_row, "1.000", month=1),
            _item(regular_b, client_row, "2.000", month=2),
            _item(future, client_row, "3.000", month=3),
        ],
        year=NEXT_YEAR,
    )

    login("commercial")
    response = client.get(f"/api/v1/annual-sales-plans/{NEXT_YEAR}/comparison.xlsx")
    assert response.status_code == 200, response.text
    sheet = load_workbook(BytesIO(response.content)).active
    rows = list(sheet.iter_rows(min_row=2, values_only=True))
    assert {row[3] for row in rows} == {"REAL-1", "REAL-2", "БУД-CCCCCC"}


def test_comparison_xlsx_neutralizes_formula_like_text(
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
    client_row = Counterparty(
        name='=HYPERLINK("https://example.invalid")',
        name_key="formula-client",
        is_customer=True,
    )
    db_session.add_all([product, client_row])
    db_session.commit()
    _approved_plan(
        client,
        login,
        "sales",
        [_item(product, client_row, "1.000", month=1)],
        year=NEXT_YEAR,
    )

    login("commercial")
    response = client.get(f"/api/v1/annual-sales-plans/{NEXT_YEAR}/comparison.xlsx")
    assert response.status_code == 200, response.text
    sheet = load_workbook(BytesIO(response.content)).active
    assert sheet["C2"].value == '\'=HYPERLINK("https://example.invalid")'
    assert sheet["D2"].value == "'=1+1"
    assert sheet["E2"].value == '\'=WEBSERVICE("https://example.invalid")'
    assert sheet["C2"].data_type == "s"
    assert sheet["D2"].data_type == "s"
    assert sheet["E2"].data_type == "s"

"""API-сквозной сценарий: партия → себестоимость → остатки.

Поступления создаются выгрузкой 1С; фикстура ``make_batch`` повторяет этот путь.
"""

from decimal import Decimal

from fastapi.testclient import TestClient

BATCH_PAYLOAD = {
    "batch_number": "P-001",
    "batch_date": "2026-10-01",
    "currency": "RUB",
    "supplier": "ООО Ромашка",
    "current_exchange_rate": "1",
    "items": [
        {
            "product_code": "SKU-1",
            "product_name": "Товар 1",
            "product_kind": "finished",
            "quantity": "10",
            "unit_price_currency": "60.00",
            "duty_percent": "0",
            "vat_percent": "0",
        },
        {
            "product_code": "SKU-2",
            "product_name": "Материал 2",
            "product_kind": "material",
            "quantity": "5",
            "unit_price_currency": "80.00",
            "duty_percent": "0",
            "vat_percent": "0",
        },
    ],
    "expenses": [{"amount_currency": "500.00", "currency": "RUB", "description": "Доставка"}],
}


def test_health(client: TestClient) -> None:
    assert client.get("/api/v1/health").json() == {"status": "ok"}
    assert client.get("/api/v1/health/db").json() == {"status": "ok"}


def test_batch_computes_cost_and_stock(client: TestClient, make_batch) -> None:
    body = make_batch(BATCH_PAYLOAD)

    assert Decimal(body["finance"]["invoice_total_currency"]) == Decimal("1000.00")
    assert Decimal(body["finance"]["expenses_rub"]) == Decimal("500.00")
    assert Decimal(body["finance"]["final_cost_rub"]) == Decimal("1500.00")

    by_code = {item["product_code"]: item for item in body["items"]}
    assert Decimal(by_code["SKU-1"]["unit_cost"]) == Decimal("90.00")
    assert Decimal(by_code["SKU-2"]["unit_cost"]) == Decimal("120.00")

    stock = client.get("/api/v1/stock")
    assert stock.status_code == 200
    rows = {row["product_code"]: row for row in stock.json()}
    assert Decimal(rows["SKU-1"]["quantity_on_hand"]) == Decimal("10.000")
    assert Decimal(rows["SKU-1"]["value_rub"]) == Decimal("900.00")
    assert Decimal(rows["SKU-2"]["value_rub"]) == Decimal("600.00")

    listed = client.get("/api/v1/batches")
    assert listed.status_code == 200
    assert [batch["batch_number"] for batch in listed.json()] == ["P-001"]


def test_stock_value_keeps_the_exact_cent_of_expenses(client: TestClient, make_batch) -> None:
    payload = dict(BATCH_PAYLOAD)
    payload["batch_number"] = "P-CENTS"
    payload["items"] = [
        {
            "product_code": f"SKU-{index}",
            "product_name": f"Товар {index}",
            "product_kind": "finished",
            "quantity": "1",
            "unit_price_currency": "1.00",
            "duty_percent": "0",
            "vat_percent": "0",
        }
        for index in range(1, 4)
    ]
    payload["expenses"] = [
        {"amount_currency": "100.00", "currency": "RUB", "description": "Сервис"}
    ]
    body = make_batch(payload)
    assert Decimal(body["finance"]["final_cost_rub"]) == Decimal("103.00")

    rows = client.get("/api/v1/stock").json()
    values = sorted(Decimal(row["value_rub"]) for row in rows)
    assert values == [Decimal("34.33"), Decimal("34.33"), Decimal("34.34")]
    assert sum(values, Decimal("0")) == Decimal("103.00")


def test_zero_priced_stock_is_visible_with_a_warning(client: TestClient, make_batch) -> None:
    payload = dict(BATCH_PAYLOAD)
    payload["batch_number"] = "P-NO-PRICE"
    payload["items"] = [
        {
            "product_code": "SKU-ZERO",
            "product_name": "Товар без цены",
            "product_kind": "raw",
            "quantity": "10",
            "unit_price_currency": "0",
            "duty_percent": "0",
            "vat_percent": "0",
        }
    ]
    payload["expenses"] = []
    body = make_batch(payload)
    assert Decimal(body["finance"]["final_cost_rub"]) == Decimal("0.00")

    rows = client.get("/api/v1/stock").json()
    row = next(row for row in rows if row["product_code"] == "SKU-ZERO")
    assert Decimal(row["quantity_on_hand"]) == Decimal("10.000")
    assert Decimal(row["value_rub"]) == Decimal("0.00")
    assert row["price_missing"] is True


def test_manual_creation_endpoint_is_gone(client: TestClient) -> None:
    """Ручного создания поступлений больше нет: только выгрузка 1С."""
    response = client.post("/api/v1/batches", json=BATCH_PAYLOAD)
    assert response.status_code == 405


def test_products_are_created_from_batch(client: TestClient, make_batch) -> None:
    make_batch(BATCH_PAYLOAD)
    goods = client.get("/api/v1/products", params={"kind": "finished"}).json()
    assert [product["code"] for product in goods] == ["SKU-1"]
    materials = client.get("/api/v1/products", params={"kind": "material"}).json()
    assert [product["code"] for product in materials] == ["SKU-2"]


def test_duplicate_batch_number_is_rejected(client: TestClient, make_batch) -> None:
    make_batch(BATCH_PAYLOAD)
    second = make_batch({**BATCH_PAYLOAD, "batch_number": "P-002"})
    # Меняем номер второго на занятый — сервер отвечает 409, как и при выгрузке.
    response = client.put(
        f"/api/v1/batches/{second['id']}", json={**BATCH_PAYLOAD, "batch_number": "P-001"}
    )
    assert response.status_code == 409
    assert "уже существует" in response.json()["detail"]


def test_unknown_batch_returns_404(client: TestClient) -> None:
    response = client.get("/api/v1/batches/00000000-0000-0000-0000-000000000000")
    assert response.status_code == 404


def test_invoice_total_is_sum_of_item_prices(client: TestClient, make_batch) -> None:
    """Инвойс партии не хранится: он всегда равен сумме «цена × количество»."""
    created = make_batch(BATCH_PAYLOAD)
    assert Decimal(created["finance"]["invoice_total_currency"]) == Decimal("1000.00")
    assert Decimal(created["finance"]["risk_total_currency"]) == Decimal("0.00")

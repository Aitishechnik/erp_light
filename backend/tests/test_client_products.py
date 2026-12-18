"""Номенклатура клиента: ручной список и его перенос при привязках к 1С."""

from __future__ import annotations

from typing import Any
from uuid import uuid4

from fastapi.testclient import TestClient


def _url(client_id: object) -> str:
    return f"/api/v1/counterparties/{client_id}/products"


def _assign(
    client: TestClient,
    client_id: object,
    product_ids: list[str],
    *,
    expected: list[str] | None = None,
):
    payload: dict[str, object] = {"product_ids": product_ids}
    if expected is not None:
        payload["expected_product_ids"] = expected
    return client.put(_url(client_id), json=payload)


def test_client_products_are_replaced_and_sorted(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    """Список клиента сохраняется целиком: повторы схлопываются, старые позиции уходят."""
    login("sales")
    customer = catalog["customer"]
    fin = catalog["fin"]
    fin2 = catalog["fin2"]
    raw = catalog["raw"]

    assert client.get(_url(customer.id)).json() == []

    saved = _assign(client, customer.id, [str(fin2.id), str(fin.id), str(fin2.id)])
    assert saved.status_code == 200, saved.text
    assert [row["code"] for row in saved.json()] == ["FIN-1", "FIN-2"]

    replaced = _assign(client, customer.id, [str(raw.id)])
    assert replaced.status_code == 200, replaced.text
    assert [row["code"] for row in replaced.json()] == ["RAW-1"]
    assert [row["code"] for row in client.get(_url(customer.id)).json()] == ["RAW-1"]

    cleared = _assign(client, customer.id, [])
    assert cleared.status_code == 200
    assert cleared.json() == []


def test_client_products_reject_stale_list(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    """Второе окно не должно затереть список, который уже изменили."""
    login("sales")
    customer = catalog["customer"]
    fin = str(catalog["fin"].id)
    raw = str(catalog["raw"].id)
    assert _assign(client, customer.id, [fin]).status_code == 200
    # Другое окно уже заменило список.
    assert _assign(client, customer.id, [raw]).status_code == 200

    stale = _assign(client, customer.id, [str(catalog["fin2"].id)], expected=[fin])
    assert stale.status_code == 409
    assert "уже изменили" in stale.json()["detail"]
    assert [row["id"] for row in client.get(_url(customer.id)).json()] == [raw]


def test_client_products_permissions(client: TestClient, login, catalog: dict[str, Any]) -> None:
    """Читать список может любой, кто видит справочники; менять — кто правит справочники."""
    login("sales")
    customer = catalog["customer"]
    assert _assign(client, customer.id, [str(catalog["fin"].id)]).status_code == 200

    login("import")
    assert client.get(_url(customer.id)).status_code == 200
    assert _assign(client, customer.id, []).status_code == 403


def test_client_products_need_customer_and_existing_products(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    login("sales")
    supplier = catalog["supplier"]
    denied = _assign(client, supplier.id, [str(catalog["fin"].id)])
    assert denied.status_code == 400, denied.text
    assert "покупателем" in denied.json()["detail"]

    missing = _assign(client, catalog["customer"].id, [str(uuid4())])
    assert missing.status_code == 400, missing.text
    assert "не найдена" in missing.json()["detail"]

    missing_client = _assign(client, uuid4(), [str(catalog["fin"].id)])
    assert missing_client.status_code == 404


def test_client_products_change_is_journaled(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    login("sales")
    customer = catalog["customer"]
    assert _assign(client, customer.id, [str(catalog["fin"].id)]).status_code == 200
    events = client.get("/api/v1/audit").json()
    assert any(row["action"] == "counterparty.products_updated" for row in events)


def test_future_product_binding_moves_client_products(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    """После замены будущей позиции реальной список клиента указывает на реальную."""
    login("sales")
    future = client.post(
        "/api/v1/future-products", json={"name": "Сок яблочный", "unit": "кг"}
    ).json()
    customer = catalog["customer"]
    assert _assign(client, customer.id, [future["id"]]).status_code == 200

    target = catalog["fin"]
    login("commercial")
    bound = client.post(
        f"/api/v1/future-products/{future['id']}/bind",
        json={"product_id": str(target.id)},
    )
    assert bound.status_code == 200, bound.text
    assigned = client.get(_url(customer.id)).json()
    assert [row["id"] for row in assigned] == [str(target.id)]


def test_future_counterparty_binding_moves_client_products(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    """После замены будущего клиента реальным его список позиций переезжает."""
    login("sales")
    future = client.post(
        "/api/v1/future-counterparties",
        json={"name": "ТС Новая сеть", "is_customer": True},
    ).json()
    product = catalog["fin"]
    assert _assign(client, future["id"], [str(product.id)]).status_code == 200

    target = client.post(
        "/api/v1/counterparties",
        json={"name": "ООО Реальный клиент", "is_customer": True},
    ).json()
    login("commercial")
    bound = client.post(
        f"/api/v1/future-counterparties/{future['id']}/bind",
        json={"counterparty_id": target["id"]},
    )
    assert bound.status_code == 200, bound.text
    assigned = client.get(_url(target["id"])).json()
    assert [row["id"] for row in assigned] == [str(product.id)]

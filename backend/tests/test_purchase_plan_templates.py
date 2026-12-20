"""Шаблоны разложения плана закупок сырья."""

from typing import Any

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.models.domain import Product
from tests.test_purchase_plans import (
    _create_plan,
    _item,
    _make_annual,
    _save,
)


def _template_url(product_id: Any) -> str:
    return f"/api/v1/purchase-plan-templates/{product_id}"


def _position(plan: dict[str, Any], code: str = "FIN-1") -> dict[str, Any]:
    return next(row for row in plan["positions"] if row["code"] == code)


def test_template_created_on_first_full_save_and_updated_only_explicitly(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    _make_annual(client, login, catalog)
    plan = _create_plan(client, login)
    fin = catalog["fin"]
    raw = catalog["raw"]

    saved = _save(client, plan["id"], [_item(catalog, norm="0.5", price=None)])
    assert saved.status_code == 200, saved.text
    summary = _position(saved.json())["template"]
    assert summary == {
        "version": 1,
        "created_at": summary["created_at"],
        "created_by_name": "Директор по закупкам (демо)",
        "row_count": 1,
        "alternative_count": 0,
    }
    # Позиция без сохранённого состава шаблона не получает.
    assert _position(saved.json(), "FIN-2")["template"] is None

    detail = client.get(_template_url(fin.id))
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["active_version"]["version"] == 1
    assert len(body["history"]) == 1
    row = body["active_version"]["items"][0]
    assert row["product_id"] == str(raw.id)
    assert row["country_id"] == str(catalog["thailand"].id)
    assert row["norm"] == "0.5000"
    assert row["product_name"] == "Арахис"
    assert "price_rub" not in row

    # Обычное сохранение с новым коэффициентом не переписывает активную версию.
    changed = _save(client, plan["id"], [_item(catalog, norm="0.75", price="777.00")])
    assert changed.status_code == 200, changed.text
    assert _position(changed.json())["template"]["version"] == 1
    after_regular_save = client.get(_template_url(fin.id)).json()
    assert after_regular_save["active_version"]["items"][0]["norm"] == "0.5000"
    assert len(after_regular_save["history"]) == 1

    # Обновление — только явным действием; создаётся неизменяемая версия 2.
    updated = client.post(f"/api/v1/purchase-plans/{plan['id']}/positions/{fin.id}/template")
    assert updated.status_code == 200, updated.text
    assert _position(updated.json())["template"]["version"] == 2
    detail2 = client.get(_template_url(fin.id)).json()
    assert [version["version"] for version in detail2["history"]] == [2, 1]
    assert detail2["active_version"]["items"][0]["norm"] == "0.7500"
    assert detail2["history"][1]["items"][0]["norm"] == "0.5000"
    # Исходный план не изменился от обновления шаблона.
    assert updated.json()["items"][0]["norm"] == "0.7500"

    # Тот же состав повторно новую версию не создаёт.
    again = client.post(f"/api/v1/purchase-plans/{plan['id']}/positions/{fin.id}/template")
    assert again.status_code == 200, again.text
    assert _position(again.json())["template"]["version"] == 2
    assert len(client.get(_template_url(fin.id)).json()["history"]) == 2


def test_template_applies_only_to_empty_position_and_recalculates_quantity(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    _make_annual(client, login, catalog)
    plan = _create_plan(client, login)
    fin = catalog["fin"]
    saved = _save(client, plan["id"], [_item(catalog, norm="0.75", price="123.45")])
    assert saved.status_code == 200, saved.text
    assert client.delete(f"/api/v1/purchase-plans/{plan['id']}").status_code == 204

    next_plan = _create_plan(client, login)
    assert next_plan["items"] == []
    assert _position(next_plan)["template"]["version"] == 1
    applied = client.post(
        f"/api/v1/purchase-plans/{next_plan['id']}/positions/{fin.id}/apply-template"
    )
    assert applied.status_code == 200, applied.text
    body = applied.json()
    assert len(body["items"]) == 1
    row = body["items"][0]
    assert row["product_id"] == str(catalog["raw"].id)
    assert row["country_id"] == str(catalog["thailand"].id)
    assert row["norm"] == "0.7500"
    assert row["quantity"] == "225.000"
    assert row["price_rub"] is None
    assert row["notes"] is None
    assert row["alternative_of_id"] is None
    assert _position(body)["decomposed"] is True
    assert _position(body)["template"]["version"] == 1

    # Повторное применение и ручная строка: шаблон не перезаписывает позицию.
    repeated = client.post(
        f"/api/v1/purchase-plans/{next_plan['id']}/positions/{fin.id}/apply-template"
    )
    assert repeated.status_code == 409
    assert "без строк сырья" in repeated.json()["detail"]
    assert len(client.get(f"/api/v1/purchase-plans/{next_plan['id']}").json()["items"]) == 1

    no_template = client.post(
        f"/api/v1/purchase-plans/{next_plan['id']}/positions/"
        f"{catalog['fin2'].id}/apply-template"
    )
    assert no_template.status_code == 404

    # Шаблон пережил удаление исходного плана; ссылка на источник обнулилась.
    detail = client.get(_template_url(fin.id)).json()
    assert detail["active_version"]["source_plan_id"] is None
    assert detail["active_version"]["source_plan_year"] == next_plan["year"]


def test_incomplete_save_does_not_create_template_and_alternative_is_preserved(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    _make_annual(client, login, catalog)
    plan = _create_plan(client, login)
    fin = catalog["fin"]
    incomplete = _save(
        client,
        plan["id"],
        [
            _item(catalog, raw="raw", norm="0.5"),
            _item(catalog, raw="raw2", norm=None),
        ],
    )
    assert incomplete.status_code == 200, incomplete.text
    assert _position(incomplete.json())["template"] is None
    assert client.get(_template_url(fin.id)).status_code == 404

    # Первая полная версия: основное сырьё и альтернатива.
    main = _item(catalog, raw="raw", norm="0.5")
    main["id"] = incomplete.json()["items"][0]["id"]
    alternative = _item(
        catalog,
        raw="raw2",
        country="china",
        norm="0.25",
        alternative_of=main["id"],
    )
    full = _save(client, plan["id"], [main, alternative])
    assert full.status_code == 200, full.text
    assert _position(full.json())["template"]["version"] == 1
    detail = client.get(_template_url(fin.id)).json()
    assert _position(full.json())["template"]["row_count"] == 2
    assert _position(full.json())["template"]["alternative_count"] == 1
    rows = detail["active_version"]["items"]
    mains = [row for row in rows if row["alternative_of_id"] is None]
    alts = [row for row in rows if row["alternative_of_id"] is not None]
    assert len(mains) == 1 and len(alts) == 1
    assert alts[0]["alternative_of_id"] == mains[0]["id"]
    assert alts[0]["product_id"] == str(catalog["raw2"].id)
    assert alts[0]["country_id"] == str(catalog["china"].id)
    assert alts[0]["norm"] == "0.2500"

    # В новый план переносятся обе строки и настоящая связь между новыми id.
    assert client.delete(f"/api/v1/purchase-plans/{plan['id']}").status_code == 204
    next_plan = _create_plan(client, login)
    applied = client.post(
        f"/api/v1/purchase-plans/{next_plan['id']}/positions/{fin.id}/apply-template"
    )
    assert applied.status_code == 200, applied.text
    items = applied.json()["items"]
    assert len(items) == 2
    new_main = next(row for row in items if row["alternative_of_id"] is None)
    new_alt = next(row for row in items if row["alternative_of_id"] is not None)
    assert new_alt["alternative_of_id"] == new_main["id"]
    assert new_main["quantity"] == "150.000"
    assert new_alt["quantity"] == "75.000"


def test_duplicate_price_rows_collapse_to_summed_coefficient(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    _make_annual(client, login, catalog)
    plan = _create_plan(client, login)
    fin = catalog["fin"]
    saved = _save(
        client,
        plan["id"],
        [
            _item(catalog, norm="0.5", price="100.00"),
            _item(catalog, norm="0.25", price="200.00"),
        ],
    )
    assert saved.status_code == 200, saved.text
    assert len(saved.json()["items"]) == 2
    assert _position(saved.json())["template"]["row_count"] == 1
    detail = client.get(_template_url(fin.id)).json()
    assert len(detail["active_version"]["items"]) == 1
    assert detail["active_version"]["items"][0]["norm"] == "0.7500"

    assert client.delete(f"/api/v1/purchase-plans/{plan['id']}").status_code == 204
    next_plan = _create_plan(client, login)
    applied = client.post(
        f"/api/v1/purchase-plans/{next_plan['id']}/positions/{fin.id}/apply-template"
    )
    assert applied.status_code == 200, applied.text
    items = applied.json()["items"]
    assert len(items) == 1
    assert items[0]["norm"] == "0.7500"
    assert items[0]["quantity"] == "225.000"
    assert items[0]["price_rub"] is None


def test_apply_refuses_inactive_raw_and_does_not_add_rows(
    client: TestClient,
    login,
    catalog: dict[str, Any],
    db_session: Session,
) -> None:
    _make_annual(client, login, catalog)
    plan = _create_plan(client, login)
    fin = catalog["fin"]
    assert _save(client, plan["id"], [_item(catalog, norm="0.5")]).status_code == 200
    assert client.delete(f"/api/v1/purchase-plans/{plan['id']}").status_code == 204
    next_plan = _create_plan(client, login)

    raw = db_session.get(Product, catalog["raw"].id)
    assert raw is not None
    raw.is_active = False
    db_session.commit()
    blocked = client.post(
        f"/api/v1/purchase-plans/{next_plan['id']}/positions/{fin.id}/apply-template"
    )
    assert blocked.status_code == 409
    assert "отключено" in blocked.json()["detail"]
    assert client.get(f"/api/v1/purchase-plans/{next_plan['id']}").json()["items"] == []


def test_template_endpoints_respect_purchase_plan_access(
    client: TestClient, login, catalog: dict[str, Any]
) -> None:
    _make_annual(client, login, catalog)
    plan = _create_plan(client, login)
    fin = catalog["fin"]
    assert _save(client, plan["id"], [_item(catalog, norm="0.5")]).status_code == 200

    login("sales")
    assert client.get(_template_url(fin.id)).status_code == 403
    assert (
        client.post(f"/api/v1/purchase-plans/{plan['id']}/positions/{fin.id}/template").status_code
        == 403
    )
    assert (
        client.post(
            f"/api/v1/purchase-plans/{plan['id']}/positions/{fin.id}/apply-template"
        ).status_code
        == 403
    )

    # Другой сотрудник закупок видит общий шаблон и может применять его.
    login("purchase")
    detail = client.get(_template_url(fin.id))
    assert detail.status_code == 200
    assert detail.json()["active_version"]["version"] == 1

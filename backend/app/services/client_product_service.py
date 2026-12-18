"""Номенклатура клиента: ручной список позиций для планирования продаж.

Список принадлежит клиенту (покупателю) и не зависит от менеджера плана. При
выборе клиента в планировании предлагаются только позиции из этого списка.
Строки уже составленных планов и корректировок от списка не зависят: убрать
позицию из списка — не значит стереть её из плана.

При замене будущей позиции или клиента на реальные привязки переезжают вместе
со ссылками (``move_product_bindings`` / ``move_counterparty_bindings``).
"""

from __future__ import annotations

import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.counterparties import Counterparty, CounterpartyProduct
from app.models.domain import Product
from app.services.directory_service import DirectoryError, get_counterparty


def list_client_products(db: Session, counterparty_id: uuid.UUID) -> list[Product]:
    """Закреплённые за клиентом позиции — по коду; отключённые тоже видны."""
    get_counterparty(db, counterparty_id)
    rows = (
        db.execute(
            select(Product)
            .join(CounterpartyProduct, CounterpartyProduct.product_id == Product.id)
            .where(CounterpartyProduct.counterparty_id == counterparty_id)
            .order_by(Product.code)
        )
        .scalars()
        .all()
    )
    return list(rows)


def set_client_products(
    db: Session,
    counterparty_id: uuid.UUID,
    product_ids: list[uuid.UUID],
    *,
    expected_product_ids: list[uuid.UUID] | None = None,
) -> list[Product]:
    """Заменить список клиента целиком: повторы и лишние пробелы не важны."""
    counterparty = get_counterparty(db, counterparty_id)
    if not counterparty.is_customer:
        raise DirectoryError("Номенклатуру можно закрепить только за покупателем")
    # Список общий: два открытых окна не должны затирать правки друг друга.
    db.execute(select(Counterparty.id).where(Counterparty.id == counterparty_id).with_for_update())
    if expected_product_ids is not None:
        current_ids = set(
            db.execute(
                select(CounterpartyProduct.product_id).where(
                    CounterpartyProduct.counterparty_id == counterparty_id
                )
            )
            .scalars()
            .all()
        )
        if current_ids != set(expected_product_ids):
            raise DirectoryError(
                "Список номенклатуры клиента уже изменили в другом окне — обновите страницу",
                status_code=409,
            )

    unique_ids = list(dict.fromkeys(product_ids))
    if unique_ids:
        found = set(
            db.execute(select(Product.id).where(Product.id.in_(unique_ids))).scalars().all()
        )
        missing = [product_id for product_id in unique_ids if product_id not in found]
        if missing:
            raise DirectoryError("Часть позиций не найдена в номенклатуре")

    existing = (
        db.execute(
            select(CounterpartyProduct).where(
                CounterpartyProduct.counterparty_id == counterparty_id
            )
        )
        .scalars()
        .all()
    )
    selected = set(unique_ids)
    for row in existing:
        if row.product_id not in selected:
            db.delete(row)
    existing_ids = {row.product_id for row in existing}
    for product_id in unique_ids:
        if product_id not in existing_ids:
            db.add(CounterpartyProduct(counterparty_id=counterparty_id, product_id=product_id))
    db.commit()
    return list_client_products(db, counterparty_id)


def move_product_bindings(
    db: Session, source_product_id: uuid.UUID, target_product_id: uuid.UUID
) -> None:
    """Перенести привязки с будущей позиции на реальную, совпадения схлопнуть."""
    rows = (
        db.execute(
            select(CounterpartyProduct).where(CounterpartyProduct.product_id == source_product_id)
        )
        .scalars()
        .all()
    )
    targets = set(
        db.execute(
            select(CounterpartyProduct.counterparty_id).where(
                CounterpartyProduct.product_id == target_product_id
            )
        )
        .scalars()
        .all()
    )
    for row in rows:
        if row.counterparty_id in targets:
            db.delete(row)
        else:
            row.product_id = target_product_id
            targets.add(row.counterparty_id)
    db.flush()


def move_counterparty_bindings(
    db: Session, source_counterparty_id: uuid.UUID, target_counterparty_id: uuid.UUID
) -> None:
    """Перенести список с будущего клиента на реального, совпадения схлопнуть."""
    rows = (
        db.execute(
            select(CounterpartyProduct).where(
                CounterpartyProduct.counterparty_id == source_counterparty_id
            )
        )
        .scalars()
        .all()
    )
    targets = set(
        db.execute(
            select(CounterpartyProduct.product_id).where(
                CounterpartyProduct.counterparty_id == target_counterparty_id
            )
        )
        .scalars()
        .all()
    )
    for row in rows:
        if row.product_id in targets:
            db.delete(row)
        else:
            row.counterparty_id = target_counterparty_id
            targets.add(row.product_id)
    db.flush()

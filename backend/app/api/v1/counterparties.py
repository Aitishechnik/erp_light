"""Справочник контрагентов: список, заведение, правка, отключение."""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.api.deps import DbSession, require_perm
from app.models.auth import User
from app.models.counterparties import Counterparty
from app.models.domain import Product
from app.schemas.counterparties import (
    CounterpartyIn,
    CounterpartyOut,
    CounterpartyProductsIn,
    CounterpartyUpdate,
)
from app.schemas.domain import ProductOut
from app.services import audit_service
from app.services import client_product_service as client_products
from app.services import directory_service as service
from app.services.directory_service import DirectoryError

router = APIRouter(tags=["counterparties"])

Writer = Annotated[User, Depends(require_perm("directories", "edit"))]
Viewer = Annotated[User, Depends(require_perm("directories", "view"))]

# Фильтр «роль контрагента» → колонка-признак.
# Что именно поменяли — по-русски, а не именами полей.
FIELD_TITLES = {
    "name": "название",
    "inn": "ИНН",
    "note": "заметка",
    "manager_id": "менеджер клиента",
    "is_customer": "признак покупателя",
    "is_local_supplier": "признак местного поставщика",
    "is_import_supplier": "признак импортного поставщика",
    "is_active": "активность",
}

ROLE_FIELDS = {
    "customer": "is_customer",
    "local_supplier": "is_local_supplier",
    "import_supplier": "is_import_supplier",
}


def _fail(exc: DirectoryError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=exc.message)


def _out(row: Counterparty) -> CounterpartyOut:
    """Ответ с именем закреплённого менеджера: фронту не нужен второй запрос."""
    result = CounterpartyOut.model_validate(row)
    if row.manager is not None:
        result.manager_name = row.manager.full_name
    return result


@router.get("/counterparties", response_model=list[CounterpartyOut])
def list_counterparties(
    user: Viewer,
    db: DbSession,
    role: str | None = Query(
        default=None, description="customer | local_supplier | import_supplier"
    ),
    include_inactive: bool = Query(default=False, description="Показать и отключённых"),
    include_future: bool = Query(
        default=False, description="Показать и контрагентов будущих периодов"
    ),
) -> list[CounterpartyOut]:
    """Контрагенты: покупатели, локальные и импортные поставщики.

    Список отдаётся целиком: фильтры и сортировка — на стороне таблицы.
    Заглушки будущих периодов по умолчанию скрыты: у них свой раздел, а
    планирование запрашивает их явно (``include_future``).
    """
    if role is not None and role not in ROLE_FIELDS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Роль контрагента: customer, local_supplier или import_supplier",
        )
    rows = service.list_counterparties(
        db,
        role_field=ROLE_FIELDS.get(role) if role else None,
        include_inactive=include_inactive,
        include_future=include_future,
    )
    return [_out(row) for row in rows]


@router.get("/counterparties/{counterparty_id}", response_model=CounterpartyOut)
def get_counterparty(counterparty_id: uuid.UUID, user: Viewer, db: DbSession) -> CounterpartyOut:
    """Один контрагент: по нему таблица показывает объект из сообщения."""
    try:
        return _out(service.get_counterparty(db, counterparty_id))
    except DirectoryError as exc:
        raise _fail(exc) from exc


@router.post("/counterparties", response_model=CounterpartyOut, status_code=status.HTTP_201_CREATED)
def create_counterparty(payload: CounterpartyIn, user: Writer, db: DbSession) -> CounterpartyOut:
    try:
        row = service.create_counterparty(db, payload)
    except DirectoryError as exc:
        raise _fail(exc) from exc
    audit_service.record(
        db,
        actor=user,
        action="counterparty.created",
        summary=f"Заведён контрагент {row.name}",
        entity_id=row.id,
        entity_label=row.name,
    )
    db.commit()
    return _out(row)


@router.patch("/counterparties/{counterparty_id}", response_model=CounterpartyOut)
def update_counterparty(
    counterparty_id: uuid.UUID, payload: CounterpartyUpdate, user: Writer, db: DbSession
) -> CounterpartyOut:
    before = service.get_counterparty(db, counterparty_id)
    before_manager_id = before.manager_id
    try:
        row = service.update_counterparty(db, counterparty_id, payload)
    except DirectoryError as exc:
        raise _fail(exc) from exc
    changed = sorted(payload.model_dump(exclude_unset=True))
    titles = ", ".join(FIELD_TITLES.get(field, field) for field in changed) or "поля"
    audit_service.record(
        db,
        actor=user,
        action="counterparty.updated",
        summary=f"Изменён контрагент {row.name}: {titles}",
        entity_id=row.id,
        entity_label=row.name,
        payload={"fields": changed},
    )
    if "manager_id" in payload.model_fields_set and row.manager_id != before_manager_id:
        old_manager = db.get(User, before_manager_id) if before_manager_id else None
        new_manager = db.get(User, row.manager_id) if row.manager_id else None
        old_name = old_manager.full_name if old_manager else "не закреплён"
        new_name = new_manager.full_name if new_manager else "не закреплён"
        audience: list[str] = []
        if before_manager_id is not None:
            audience.append(audit_service.user_marker(before_manager_id))
        if row.manager_id is not None:
            audience.append(audit_service.user_marker(row.manager_id))
        audit_service.record(
            db,
            actor=user,
            action="counterparty.manager_changed",
            summary=f"Клиент «{row.name}»: менеджер {old_name} → {new_name}",
            entity_id=row.id,
            entity_label=row.name,
            payload={
                "old_manager_id": str(before_manager_id) if before_manager_id else None,
                "new_manager_id": str(row.manager_id) if row.manager_id else None,
            },
            audience=audience,
        )
    db.commit()
    return _out(row)


@router.get("/counterparties/{counterparty_id}/products", response_model=list[ProductOut])
def list_counterparty_products(
    counterparty_id: uuid.UUID, user: Viewer, db: DbSession
) -> list[Product]:
    """Номенклатура, закреплённая за клиентом."""
    try:
        return client_products.list_client_products(db, counterparty_id)
    except DirectoryError as exc:
        raise _fail(exc) from exc


@router.put("/counterparties/{counterparty_id}/products", response_model=list[ProductOut])
def set_counterparty_products(
    counterparty_id: uuid.UUID,
    payload: CounterpartyProductsIn,
    user: Writer,
    db: DbSession,
) -> list[Product]:
    """Заменить список номенклатуры клиента целиком."""
    try:
        before = {row.id for row in client_products.list_client_products(db, counterparty_id)}
        rows = client_products.set_client_products(
            db,
            counterparty_id,
            payload.product_ids,
            expected_product_ids=payload.expected_product_ids,
        )
        counterparty = service.get_counterparty(db, counterparty_id)
    except DirectoryError as exc:
        raise _fail(exc) from exc
    after = {row.id for row in rows}
    added = len(after - before)
    removed = len(before - after)
    audit_service.record(
        db,
        actor=user,
        action="counterparty.products_updated",
        summary=(
            f"Список номенклатуры клиента {counterparty.name}: "
            f"позиций {len(rows)}, добавлено {added}, убрано {removed}"
        ),
        entity_id=counterparty.id,
        entity_label=counterparty.name,
        payload={
            "product_ids": [str(row.id) for row in rows],
            "added": added,
            "removed": removed,
        },
    )
    db.commit()
    return rows

"""API контрагентов будущих периодов: список, заведение, привязка к 1С."""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Response, status

from app.api.deps import CurrentUser, DbSession, require_perm
from app.models.auth import User
from app.models.counterparties import Counterparty
from app.permissions import can, manages_all
from app.schemas.counterparties import (
    CounterpartyOut,
    FutureCounterpartyBindIn,
    FutureCounterpartyBindOut,
    FutureCounterpartyIn,
    FutureCounterpartyOut,
    FutureCounterpartyUpdate,
)
from app.services import audit_service
from app.services import future_counterparty_service as service
from app.services.directory_service import DirectoryError

router = APIRouter(tags=["future-counterparties"])

Viewer = Annotated[User, Depends(require_perm("directories", "view"))]

ROLE_TITLES = {
    "customer": "покупатель",
    "local_supplier": "местный поставщик",
    "import_supplier": "импортный поставщик",
}


def _future_editor(user: CurrentUser) -> User:
    """Заводить заглушки может справочник или тот, кто ведёт планы целиком.

    У закупок справочник бывает только на чтение (так настроен стенд), но новый
    поставщик нужен уже сегодня — как коммерческому директору новый клиент.
    """
    if (
        not can(user, "directories", "edit")
        and not manages_all(user, "sales_plans", "edit")
        and not manages_all(user, "purchase_plan", "edit")
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Заводить будущих контрагентов может тот, кто ведёт планирование",
        )
    return user


Editor = Annotated[User, Depends(_future_editor)]


def _may_bind(user: User) -> bool:
    return manages_all(user, "sales_plans", "edit") or manages_all(user, "purchase_plan", "edit")


def _fail(exc: DirectoryError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=exc.message)


def _roles(row: Counterparty) -> list[str]:
    return [key for field, key in service.ROLE_FIELDS if getattr(row, field)]


@router.get("/future-counterparties", response_model=list[FutureCounterpartyOut])
def list_future_counterparties(user: Viewer, db: DbSession) -> list[FutureCounterpartyOut]:
    """Отдельный список: название, роли и где контрагент уже используется."""
    return service.list_future_counterparties(db)


@router.post(
    "/future-counterparties", response_model=CounterpartyOut, status_code=status.HTTP_201_CREATED
)
def create_future_counterparty(
    payload: FutureCounterpartyIn, user: Editor, db: DbSession
) -> Counterparty:
    try:
        row = service.create_future_counterparty(db, payload)
    except DirectoryError as exc:
        raise _fail(exc) from exc
    audit_service.record(
        db,
        actor=user,
        action="future_counterparty.created",
        summary=f"Заведён будущий контрагент «{row.name}»",
        entity_id=row.id,
        entity_label=row.name,
        payload={"роли": _roles(row)},
    )
    db.commit()
    return row


@router.patch("/future-counterparties/{counterparty_id}", response_model=CounterpartyOut)
def update_future_counterparty(
    counterparty_id: uuid.UUID, payload: FutureCounterpartyUpdate, user: Editor, db: DbSession
) -> Counterparty:
    try:
        row = service.update_future_counterparty(db, counterparty_id, payload)
    except DirectoryError as exc:
        raise _fail(exc) from exc
    audit_service.record(
        db,
        actor=user,
        action="future_counterparty.updated",
        summary=f"Изменён будущий контрагент «{row.name}»",
        entity_id=row.id,
        entity_label=row.name,
        payload={
            "поля": sorted(payload.model_dump(exclude_unset=True)),
            "роли": _roles(row),
        },
    )
    db.commit()
    return row


@router.delete(
    "/future-counterparties/{counterparty_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
)
def delete_future_counterparty(counterparty_id: uuid.UUID, user: Editor, db: DbSession) -> Response:
    row = db.get(Counterparty, counterparty_id)
    name = row.name if row is not None else "контрагент"
    try:
        service.delete_future_counterparty(db, counterparty_id)
    except DirectoryError as exc:
        raise _fail(exc) from exc
    audit_service.record(
        db,
        actor=user,
        action="future_counterparty.deleted",
        summary=f"Удалён неиспользованный будущий контрагент «{name}»",
        entity_id=counterparty_id,
        entity_label=name,
    )
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/future-counterparties/{counterparty_id}/bind", response_model=FutureCounterpartyBindOut
)
def bind_future_counterparty(
    counterparty_id: uuid.UUID, payload: FutureCounterpartyBindIn, user: Editor, db: DbSession
) -> FutureCounterpartyBindOut:
    """Привязка меняет чужие планы и документы, поэтому доступна только охвату «все»."""
    if not _may_bind(user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=(
                "Привязку делает коммерческий директор, закупки, "
                "исполнительный директор или админ"
            ),
        )
    row = db.get(Counterparty, counterparty_id)
    source_name = row.name if row is not None else "контрагент"
    try:
        result = service.bind_future_counterparty(db, counterparty_id, payload.counterparty_id)
    except DirectoryError as exc:
        raise _fail(exc) from exc
    roles = ", ".join(ROLE_TITLES.get(key, key) for key in result.roles_added) or "без изменений"
    audit_service.record(
        db,
        actor=user,
        action="future_counterparty.bound",
        summary=f"Будущий контрагент «{source_name}» привязан к «{result.counterparty_name}»",
        entity_id=result.counterparty_id,
        entity_label=result.counterparty_name,
        payload={
            "было": source_name,
            "стало": result.counterparty_name,
            "добавлены_роли": roles,
            "планов": result.plans,
            "строк_плана": result.plan_rows,
            "прочих_строк": result.other_rows,
            "годы": result.years,
        },
    )
    db.commit()
    return result

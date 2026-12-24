"""Служебные сообщения исполнительному директору и журнал действий."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query

from app.api.deps import AdminUser, CurrentUser, DbSession
from app.schemas.audit import (
    AuditEventOut,
    CleanupIn,
    CleanupOut,
    CleanupSuggestionOut,
    MarkReadIn,
    MessagesOut,
    UnreadOut,
)
from app.services import audit_service

router = APIRouter(tags=["audit"])

MessageKind = Literal["action", "change", "info", "updates", "all"]
JournalLevel = Literal["info", "critical"]


def _unread_out(db: DbSession, user: CurrentUser) -> UnreadOut:
    return UnreadOut(
        unread=audit_service.unread_count(db, user),
        action_unread=audit_service.unread_count(db, user, kind="action"),
    )


@router.get("/audit/cleanup", response_model=CleanupSuggestionOut | None)
def cleanup_suggestion(user: CurrentUser, db: DbSession) -> CleanupSuggestionOut | None:
    """Что можно почистить: прошлый год, начиная с марта."""
    suggestion = audit_service.cleanup_suggestion(db, user)
    return CleanupSuggestionOut(**suggestion) if suggestion else None


@router.post("/audit/cleanup", response_model=CleanupOut)
def cleanup(payload: CleanupIn, user: CurrentUser, db: DbSession) -> CleanupOut:
    """Удалить записи журнала за календарный год: только исполнительный директор."""
    try:
        deleted = audit_service.cleanup_journal(db, user, payload.year)
    except audit_service.AuditError as exc:
        raise HTTPException(exc.status_code, exc.message) from exc
    return CleanupOut(deleted=deleted)


@router.get("/messages", response_model=MessagesOut)
def list_messages(
    user: CurrentUser,
    db: DbSession,
    unread: bool = Query(default=False, description="Только непрочитанные"),
    limit: int = Query(default=20, ge=1, le=100),
    before: Annotated[datetime | None, Query(description="Курсор: старше этой даты")] = None,
    before_seq: Annotated[int | None, Query(description="Курсор: порядковый номер")] = None,
    kind: Annotated[MessageKind | None, Query(description="Тип уведомления")] = None,
) -> MessagesOut:
    """Уведомления текущего пользователя, свежие сверху."""
    audit_service.maybe_offer_cleanup(db, user)
    return audit_service.messages(
        db,
        user,
        unread_only=unread,
        limit=limit,
        before=before,
        before_seq=before_seq,
        kind=kind,
    )


@router.get("/messages/count", response_model=UnreadOut)
def unread_messages(user: CurrentUser, db: DbSession) -> UnreadOut:
    """Сколько сообщений не прочитано — для счётчика на колокольчике."""
    audit_service.maybe_offer_cleanup(db, user)
    return _unread_out(db, user)


@router.post("/messages/read", response_model=UnreadOut)
def read_messages(payload: MarkReadIn, user: CurrentUser, db: DbSession) -> UnreadOut:
    """Отметить выбранные сообщения прочитанными."""
    audit_service.mark_read(db, user, payload.ids)
    return _unread_out(db, user)


@router.post("/messages/read-all", response_model=UnreadOut)
def read_all_messages(user: CurrentUser, db: DbSession) -> UnreadOut:
    """Отметить все сообщения прочитанными."""
    audit_service.mark_all_read(db, user)
    return _unread_out(db, user)


@router.get("/audit", response_model=list[AuditEventOut])
def journal(
    user: CurrentUser,
    db: DbSession,
    action: Annotated[str | None, Query(description="Код события")] = None,
    entity_kind: Annotated[str | None, Query(description="Тип объекта")] = None,
    entity_id: Annotated[uuid.UUID | None, Query(description="Объект")] = None,
    q: Annotated[str | None, Query(description="Поиск по событию, объекту, сотруднику")] = None,
    level: Annotated[JournalLevel | None, Query(description="Уровень события")] = None,
    limit: int = Query(default=50, ge=1, le=100),
    before: Annotated[datetime | None, Query(description="Курсор: старше этой даты")] = None,
    before_seq: Annotated[int | None, Query(description="Курсор: порядковый номер")] = None,
) -> list[AuditEventOut]:
    """Журнал действий: директор видит всё, остальные — свои действия."""
    try:
        return audit_service.journal(
            db,
            user,
            action=action,
            entity_kind=entity_kind,
            entity_id=entity_id,
            q=q,
            level=level,
            limit=limit,
            before=before,
            before_seq=before_seq,
        )
    except audit_service.AuditError as exc:  # pragma: no cover - защита на будущее
        raise HTTPException(exc.status_code, exc.message) from exc


@router.get("/admin/audit", response_model=list[AuditEventOut])
def admin_journal(
    user: AdminUser,
    db: DbSession,
    action: Annotated[str | None, Query(description="Код события")] = None,
    limit: int = Query(default=50, ge=1, le=100),
    before: Annotated[datetime | None, Query(description="Курсор: старше этой даты")] = None,
) -> list[AuditEventOut]:
    """Отдельный журнал администратора: только его действия, и только для него."""
    try:
        return audit_service.admin_journal(db, user, action=action, limit=limit, before=before)
    except audit_service.AuditError as exc:
        raise HTTPException(exc.status_code, exc.message) from exc

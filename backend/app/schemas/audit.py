"""Схемы журнала действий и служебных сообщений."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

NotificationKind = Literal["action", "change", "info"]


class NotificationCountsOut(BaseModel):
    """Сколько сообщений каждого типа у пользователя."""

    action: int = 0
    change: int = 0
    info: int = 0


class AuditEventOut(BaseModel):
    """Строка журнала или карточка служебного сообщения."""

    id: uuid.UUID
    seq: int = Field(default=0, description="Порядковый номер события для курсорной загрузки")
    created_at: datetime
    action: str
    action_title: str
    level: str
    entity_kind: str | None = None
    entity_id: uuid.UUID | None = None
    entity_label: str | None = None
    summary: str
    actor_name: str | None = None
    actor_role_title: str | None = None
    year: int | None = None
    month: int | None = None
    read: bool = Field(default=False, description="Прочитано текущим пользователем")
    link: str | None = Field(default=None, description="Куда ведёт событие: адрес объекта")
    notification_kind: NotificationKind | None = Field(
        default=None, description="action — ждёт решения, change — изменение, info — для сведения"
    )


class MessagesOut(BaseModel):
    """Сообщения, сколько их всего и счётчик непрочитанных."""

    rows: list[AuditEventOut]
    unread: int
    total: int = Field(default=0, description="Сколько сообщений у пользователя всего")
    action_unread: int = Field(default=0, description="Сколько непрочитанных ждут действия")
    counts: NotificationCountsOut = Field(default_factory=NotificationCountsOut)
    unread_counts: NotificationCountsOut = Field(default_factory=NotificationCountsOut)


class UnreadOut(BaseModel):
    """Только счётчик непрочитанных."""

    unread: int
    action_unread: int = Field(default=0, description="Сколько из них ждут действия")


class CleanupSuggestionOut(BaseModel):
    """Предложение очистки журнала за прошлый год."""

    year: int
    events: int


class CleanupIn(BaseModel):
    """За какой календарный год удалить записи журнала."""

    year: int


class CleanupOut(BaseModel):
    """Сколько записей удалено."""

    deleted: int


class MarkReadIn(BaseModel):
    """Какие сообщения отметить прочитанными."""

    ids: list[uuid.UUID] = Field(default_factory=list)

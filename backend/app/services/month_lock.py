"""Единая блокировка месяца для импорта, сопоставления и закрытия.

Блокировка не зависит от наличия строки month_results: до первого закрытия
её ещё нет. Транзакционный advisory-lock PostgreSQL сериализует все операции
одного года-месяца, а после получения блокировки сервис перечитывает статус.
"""

from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.orm import Session


def _key(year: int, month: int) -> int:
    # Отдельное пространство ключей проекта; год и месяц входят в ключ.
    return ((year * 100 + month) << 20) | 0x45_52_50


def lock_month(db: Session, year: int, month: int) -> None:
    """Держать блокировку месяца до конца текущей транзакции."""
    db.execute(select(func.pg_advisory_xact_lock(_key(year, month))))

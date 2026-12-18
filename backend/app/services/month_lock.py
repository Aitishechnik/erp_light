"""Единая блокировка месяца для импорта, сопоставления и закрытия.

Блокировка не зависит от наличия строки month_results: до первого закрытия
её ещё нет. Транзакционный advisory-lock PostgreSQL сериализует все операции
одного года-месяца, а после получения блокировки сервис перечитывает статус.
"""

from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.orm import Session

#: Пространство ключей проекта в первом аргументе advisory-lock.
LOCK_NAMESPACE = 0x45_52_50


def _key(year: int, month: int) -> tuple[int, int]:
    """Два int4 для двухаргументного `pg_advisory_xact_lock`, без склейки битов."""
    return LOCK_NAMESPACE, year * 100 + month


def lock_month(db: Session, year: int, month: int) -> None:
    """Держать блокировку месяца до конца текущей транзакции."""
    namespace, key = _key(year, month)
    db.execute(select(func.pg_advisory_xact_lock(namespace, key)))


def lock_months(db: Session, periods: set[tuple[int, int]] | list[tuple[int, int]]) -> None:
    """Заблокировать несколько месяцев в стабильном порядке — без взаимных блокировок."""
    for year, month in sorted(set(periods)):
        if 1 <= month <= 12:
            lock_month(db, year, month)

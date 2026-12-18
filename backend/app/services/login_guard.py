"""Серверное ограничение частых неудачных входов.

Прокси-лимит можно обойти строкой запроса, поэтому основной счётчик живёт в
БД и не зависит от того, как устроен edge. Ключ — адрес клиента и логин:
успешный вход сбрасывает счётчик, после серии ошибок включается backoff.
"""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from app.models.auth import LoginThrottle

FAILURE_WINDOW = timedelta(minutes=15)
MAX_FAILURES = 5
BASE_LOCK_SECONDS = 300
MAX_LOCK_SECONDS = 3600


def _now() -> datetime:
    return datetime.now(UTC)


def _key(client_ip: str, login: str) -> str:
    raw = f"{client_ip.strip()}|{login.strip().casefold()}".encode()
    return hashlib.sha256(raw).hexdigest()


def reserve_attempt(db: Session, client_ip: str, login: str, *, now: datetime | None = None) -> int:
    """Атомарно зарезервировать попытку входа и при необходимости включить backoff.

    Возвращает 0, если попытку можно проверять паролем, иначе число секунд
    ожидания. Счётчик увеличивается до проверки пароля и фиксируется отдельным
    коммитом под блокировкой строки. Поэтому параллельные запросы не могут все
    пройти проверку до записи первого отказа. Успешный вход обязан вызвать
    :func:`reset`, чтобы вернуть пару «адрес + логин» в исходное состояние.
    """
    current = now or _now()
    key = _key(client_ip, login)
    # Строка могла ещё не существовать. INSERT ... ON CONFLICT исключает гонку
    # двух первых попыток, а SELECT ... FOR UPDATE сериализует изменение счётчика.
    db.execute(
        pg_insert(LoginThrottle)
        .values(
            key=key,
            failures=0,
            first_failed_at=current,
            last_failed_at=current,
            locked_until=None,
        )
        .on_conflict_do_nothing(index_elements=[LoginThrottle.key])
    )
    row = db.scalars(select(LoginThrottle).where(LoginThrottle.key == key).with_for_update()).one()

    if row.locked_until is not None and row.locked_until > current:
        wait = max(1, int((row.locked_until - current).total_seconds()))
        db.commit()
        return wait

    if row.last_failed_at < current - FAILURE_WINDOW:
        row.failures = 0
        row.first_failed_at = current
    row.locked_until = None

    # Пятая попытка ещё проверяется; установленная ею блокировка действует
    # начиная со следующей. Успешный вход удалит строку в reset().
    row.failures += 1
    row.last_failed_at = current
    if row.failures >= MAX_FAILURES:
        # Ограничиваем показатель: после достижения MAX_LOCK_SECONDS степень
        # больше не влияет на результат, зато огромное целое не считается впустую.
        extra = min(row.failures - MAX_FAILURES, 16)
        seconds = min(BASE_LOCK_SECONDS * (2**extra), MAX_LOCK_SECONDS)
        row.locked_until = current + timedelta(seconds=seconds)
    db.commit()
    return 0


def reset(db: Session, client_ip: str, login: str) -> None:
    """Успешный вход снимает накопленные ошибки этой пары."""
    db.execute(delete(LoginThrottle).where(LoginThrottle.key == _key(client_ip, login)))
    db.commit()

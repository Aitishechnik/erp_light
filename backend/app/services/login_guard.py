"""Серверное ограничение частых неудачных входов.

Прокси-лимит можно обойти строкой запроса, поэтому основной счётчик живёт в
БД и не зависит от того, как устроен edge. Ключ — адрес клиента и логин:
успешный вход сбрасывает счётчик, после серии ошибок включается backoff.
"""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta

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


def retry_after(db: Session, client_ip: str, login: str, *, now: datetime | None = None) -> int:
    """Сколько секунд ждать до следующей попытки; 0 — попытка разрешена."""
    row = db.get(LoginThrottle, _key(client_ip, login))
    if row is None or row.locked_until is None:
        return 0
    current = now or _now()
    if row.locked_until <= current:
        return 0
    return max(1, int((row.locked_until - current).total_seconds()))


def record_failure(db: Session, client_ip: str, login: str, *, now: datetime | None = None) -> None:
    """Учесть неудачную попытку и при необходимости включить backoff."""
    current = now or _now()
    key = _key(client_ip, login)
    row = db.get(LoginThrottle, key)
    if row is None:
        row = LoginThrottle(
            key=key,
            failures=0,
            first_failed_at=current,
            last_failed_at=current,
        )
        db.add(row)
    elif row.last_failed_at < current - FAILURE_WINDOW:
        row.failures = 0
        row.first_failed_at = current
        row.locked_until = None

    row.failures += 1
    row.last_failed_at = current
    if row.failures >= MAX_FAILURES:
        extra = row.failures - MAX_FAILURES
        seconds = min(BASE_LOCK_SECONDS * (2**extra), MAX_LOCK_SECONDS)
        row.locked_until = current + timedelta(seconds=seconds)
    db.commit()


def reset(db: Session, client_ip: str, login: str) -> None:
    """Успешный вход снимает накопленные ошибки этой пары."""
    row = db.get(LoginThrottle, _key(client_ip, login))
    if row is not None:
        db.delete(row)
        db.commit()

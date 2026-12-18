"""Атомарный учёт попыток входа: лимит, сброс и параллельные запросы."""

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from threading import Barrier

from sqlalchemy import Engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.models.auth import LoginThrottle
from app.services import login_guard

NOW = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)
CLIENT = "192.0.2.10"
LOGIN = "sales"


def test_attempts_lock_and_successful_login_resets(db_session: Session) -> None:
    for _ in range(login_guard.MAX_FAILURES - 1):
        assert login_guard.reserve_attempt(db_session, CLIENT, LOGIN, now=NOW) == 0

    # Пятая (здесь — успешная) попытка ещё проверяется; установленная ею
    # блокировка не мешает reset() успешного входа.
    assert login_guard.reserve_attempt(db_session, CLIENT, LOGIN, now=NOW) == 0
    login_guard.reset(db_session, CLIENT, LOGIN)
    key = login_guard._key(CLIENT, LOGIN)
    assert db_session.scalar(select(LoginThrottle).where(LoginThrottle.key == key)) is None

    assert login_guard.reserve_attempt(db_session, CLIENT, LOGIN, now=NOW) == 0
    row = db_session.scalar(select(LoginThrottle).where(LoginThrottle.key == key))
    assert row is not None
    assert row.failures == 1
    assert row.locked_until is None


def test_fifth_failure_locks_next_attempt_with_backoff(db_session: Session) -> None:
    for _ in range(login_guard.MAX_FAILURES):
        assert login_guard.reserve_attempt(db_session, CLIENT, LOGIN, now=NOW) == 0

    wait = login_guard.reserve_attempt(db_session, CLIENT, LOGIN, now=NOW)
    assert wait == login_guard.BASE_LOCK_SECONDS

    # После истечения первого лока следующая неуспешная попытка запрещена не
    # сразу, а увеличивает срок блокировки — прежний backoff сохраняется.
    after_first_lock = NOW + timedelta(seconds=login_guard.BASE_LOCK_SECONDS)
    assert login_guard.reserve_attempt(db_session, CLIENT, LOGIN, now=after_first_lock) == 0
    escalated = login_guard.reserve_attempt(db_session, CLIENT, LOGIN, now=after_first_lock)
    assert escalated == login_guard.BASE_LOCK_SECONDS * 2

    # Длительная пауза сбрасывает окно неудач, как и до перехода на reserve.
    after_window = after_first_lock + login_guard.FAILURE_WINDOW + timedelta(seconds=1)
    assert login_guard.reserve_attempt(db_session, CLIENT, LOGIN, now=after_window) == 0
    row = db_session.scalar(
        select(LoginThrottle).where(LoginThrottle.key == login_guard._key(CLIENT, LOGIN))
    )
    assert row is not None
    assert row.failures == 1
    assert row.locked_until is None


def test_parallel_attempts_cannot_exceed_limit(engine: Engine) -> None:
    attempts = 20
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    barrier = Barrier(attempts)

    def try_reserve(_index: int) -> int:
        with factory() as session:
            barrier.wait(timeout=10)
            return login_guard.reserve_attempt(session, CLIENT, LOGIN, now=NOW)

    with ThreadPoolExecutor(max_workers=attempts) as pool:
        waits = list(pool.map(try_reserve, range(attempts)))

    assert waits.count(0) == login_guard.MAX_FAILURES
    assert sum(1 for wait in waits if wait > 0) == attempts - login_guard.MAX_FAILURES

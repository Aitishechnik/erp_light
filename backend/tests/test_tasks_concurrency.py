"""PostgreSQL-гонки задач: отдельные соединения, транзакции и общий барьер.

Это не моки: каждый поток открывает собственную сессию SQLAlchemy к тестовой
базе, а операции проходят через сервис и настоящие блокировки PostgreSQL.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from functools import partial
from threading import Barrier, Event
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, func, select
from sqlalchemy.orm import Session

from app.models.auth import User
from app.models.tasks import Task, TaskDependency, TaskReport, TaskStep
from app.schemas.tasks import (
    TaskDependencyIn,
    TaskReportIn,
    TaskRescheduleIn,
    TaskStatusIn,
    TaskStepIn,
)
from app.services import access_service, task_service
from app.services.task_service import TaskError
from tests.test_tasks import Link, _link, day, new_task

RaceAction = Callable[[Session, User], Any]
RaceOutcome = tuple[Any, ...]


def _race(engine: Engine, actions: list[tuple[str, RaceAction]]) -> list[RaceOutcome]:
    """Запустить действия одновременно на независимых сессиях и соединениях."""
    barrier = Barrier(len(actions))

    def run(entry: tuple[str, RaceAction]) -> RaceOutcome:
        login, action = entry
        with Session(engine, autoflush=False, expire_on_commit=False) as db:
            user = db.execute(select(User).where(User.login == login)).scalar_one()
            access_service.attach(db, user)
            barrier.wait(timeout=20)
            try:
                return ("ok", action(db, user))
            except TaskError as exc:
                return ("error", exc.status_code, exc.message)
            except Exception as exc:  # noqa: BLE001 — гонка не должна давать 500/исключение
                return ("exception", type(exc).__name__, str(exc))

    with ThreadPoolExecutor(max_workers=len(actions)) as pool:
        return list(pool.map(run, actions))


def _finish_master(db: Session, user: User, task_id: str) -> Any:
    return task_service.add_report(
        db,
        user,
        uuid.UUID(task_id),
        TaskReportIn(kind="final", text="Мастер завершён", progress=100),
    )


def _move_dependent(db: Session, user: User, task_id: str) -> Any:
    return task_service.reschedule_task(
        db,
        user,
        uuid.UUID(task_id),
        TaskRescheduleIn(
            start_date=date.fromisoformat(day(10)),
            due_date=date.fromisoformat(day(20)),
        ),
    )


def _add_task_dependency(db: Session, user: User, dependent_id: str, master_id: str) -> Any:
    return task_service.add_dependency(
        db,
        user,
        uuid.UUID(dependent_id),
        TaskDependencyIn(depends_on_task_id=uuid.UUID(master_id)),
    )


def test_concurrent_final_report_and_cancel_are_serialized(
    client: TestClient, login: Link, engine: Engine
) -> None:
    for _ in range(12):
        task = new_task(client, login)
        task_id = task["id"]
        outcomes = _race(
            engine,
            [
                (
                    "sales",
                    partial(
                        task_service.add_report,
                        task_id=uuid.UUID(task_id),
                        payload=TaskReportIn(kind="final", text="Работа завершена", progress=100),
                    ),
                ),
                (
                    "commercial",
                    partial(
                        task_service.change_status,
                        task_id=uuid.UUID(task_id),
                        payload=TaskStatusIn(action="cancel"),
                    ),
                ),
            ],
        )
        report_result, cancel_result = outcomes
        assert report_result[0] == "ok" or cancel_result[0] == "ok", outcomes
        assert report_result[0] != "exception", outcomes
        assert cancel_result[0] != "exception", outcomes
        assert {report_result[0], cancel_result[0]} <= {"ok", "error"}

        with Session(engine) as db:
            stored = db.get(Task, uuid.UUID(task_id))
            assert stored is not None
            reports = db.scalar(
                select(func.count()).select_from(TaskReport).where(TaskReport.task_id == stored.id)
            )
        if stored.status == "done":
            assert report_result[0] == "ok" and cancel_result[0] == "error"
            assert reports == 1
        else:
            assert stored.status == "cancelled"
            assert cancel_result[0] == "ok" and report_result[0] == "error"
            assert reports == 0


def test_concurrent_final_reports_leave_one_history_entry(
    client: TestClient, login: Link, engine: Engine
) -> None:
    task = new_task(client, login)
    task_id = task["id"]
    actions: list[tuple[str, RaceAction]] = [
        (
            "sales",
            partial(
                task_service.add_report,
                task_id=uuid.UUID(task_id),
                payload=TaskReportIn(kind="final", text=f"Финальный {index}", progress=100),
            ),
        )
        for index in range(12)
    ]
    outcomes = _race(engine, actions)

    assert sum(outcome[0] == "ok" for outcome in outcomes) == 1, outcomes
    assert all(outcome[0] in ("ok", "error") for outcome in outcomes), outcomes
    assert all(
        outcome[0] == "ok" or outcome[1] == 409 for outcome in outcomes if outcome[0] != "ok"
    )
    with Session(engine) as db:
        stored = db.get(Task, uuid.UUID(task_id))
        assert stored is not None and stored.status == "done"
        reports = db.scalar(
            select(func.count()).select_from(TaskReport).where(TaskReport.task_id == stored.id)
        )
    assert reports == 1


def test_concurrent_overlapping_steps_do_not_break_calendar(
    client: TestClient, login: Link, engine: Engine
) -> None:
    task = new_task(client, login, start_date=day(0), due_date=day(5))
    task_id = task["id"]
    payload = {
        "start_date": day(1),
        "due_date": day(4),
    }
    actions: list[tuple[str, RaceAction]] = [
        (
            "commercial",
            partial(
                task_service.add_step,
                task_id=uuid.UUID(task_id),
                payload=TaskStepIn(title=f"Параллельный этап {index}", **payload),
            ),
        )
        for index in range(12)
    ]
    outcomes = _race(engine, actions)

    assert sum(outcome[0] == "ok" for outcome in outcomes) == 1, outcomes
    assert all(outcome[0] != "exception" for outcome in outcomes), outcomes
    with Session(engine) as db:
        steps = db.scalars(select(TaskStep).where(TaskStep.task_id == uuid.UUID(task_id))).all()
    assert len(steps) == 1


def test_concurrent_master_finish_and_dependent_reschedule(
    client: TestClient, login: Link, engine: Engine
) -> None:
    """Финал мастера и перенос зависимой не теряют даты друг друга."""
    allowed = {(day(10), day(20)), (day(0), day(10))}
    for _ in range(25):
        master = new_task(
            client,
            login,
            title="Мастер",
            assignee="Менеджер по продажам (демо)",
            start_date=day(1),
            due_date=day(5),
        )
        dependent = new_task(
            client,
            login,
            title="Зависимая",
            assignee="Менеджер по продажам 2 (демо)",
            start_date=day(2),
            due_date=day(4),
        )
        _link(client, login, dependent["id"], master["id"])
        outcomes = _race(
            engine,
            [
                (
                    "sales",
                    partial(_finish_master, task_id=master["id"]),
                ),
                (
                    "commercial",
                    partial(_move_dependent, task_id=dependent["id"]),
                ),
            ],
        )
        assert all(outcome[0] == "ok" for outcome in outcomes), outcomes
        with Session(engine) as db:
            stored = db.get(Task, uuid.UUID(dependent["id"]))
            assert stored is not None
            actual = (stored.start_date.isoformat(), stored.due_date.isoformat())
        assert actual in allowed, (actual, allowed, outcomes)


def test_master_finish_does_not_overwrite_concurrent_reschedule(
    client: TestClient,
    login: Link,
    engine: Engine,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Детерминированная пауза перед фиксацией даты: старую версию она ломает."""
    master = new_task(
        client,
        login,
        title="Мастер",
        start_date=day(1),
        due_date=day(5),
    )
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        start_date=day(2),
        due_date=day(4),
    )
    _link(client, login, dependent["id"], master["id"])

    started = Event()
    release = Event()
    original_freeze = task_service._freeze_start

    def gated_freeze(
        db: Session,
        user: User,
        dependent_task: Task,
        *,
        target: date | None = None,
    ) -> None:
        started.set()
        assert release.wait(timeout=20)
        original_freeze(db, user, dependent_task, target=target)

    monkeypatch.setattr(task_service, "_freeze_start", gated_freeze)

    def finish_in_new_session() -> RaceOutcome:
        with Session(engine, autoflush=False, expire_on_commit=False) as db:
            user = db.execute(select(User).where(User.login == "sales")).scalar_one()
            access_service.attach(db, user)
            try:
                _finish_master(db, user, master["id"])
                return ("ok",)
            except TaskError as exc:
                return ("error", exc.status_code, exc.message)
            except Exception as exc:  # noqa: BLE001
                return ("exception", type(exc).__name__, str(exc))

    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(finish_in_new_session)
        try:
            assert started.wait(timeout=20)
            with Session(engine, autoflush=False, expire_on_commit=False) as db:
                user = db.execute(select(User).where(User.login == "commercial")).scalar_one()
                access_service.attach(db, user)
                task_service.reschedule_task(
                    db,
                    user,
                    uuid.UUID(dependent["id"]),
                    TaskRescheduleIn(
                        start_date=date.fromisoformat(day(10)),
                        due_date=date.fromisoformat(day(20)),
                    ),
                )
        finally:
            release.set()
        result = future.result(timeout=20)

    assert result[0] == "ok", result
    with Session(engine) as db:
        stored = db.get(Task, uuid.UUID(dependent["id"]))
        assert stored is not None
        actual = (stored.start_date.isoformat(), stored.due_date.isoformat())
    assert actual == (day(0), day(10)), actual


def test_two_masters_finishing_concurrently_freeze_dependent_once(
    client: TestClient, login: Link, engine: Engine
) -> None:
    """Два мастера закрываются одновременно: второй обязан увидеть закрытие первого."""
    for _ in range(25):
        first = new_task(client, login, title="Первый мастер")
        second = new_task(client, login, title="Второй мастер")
        dependent = new_task(
            client,
            login,
            title="Общая зависимая",
            start_date=day(2),
            due_date=day(4),
        )
        _link(client, login, dependent["id"], first["id"])
        _link(client, login, dependent["id"], second["id"])
        outcomes = _race(
            engine,
            [
                (
                    "sales",
                    partial(_finish_master, task_id=first["id"]),
                ),
                (
                    "sales",
                    partial(_finish_master, task_id=second["id"]),
                ),
            ],
        )
        assert all(outcome[0] == "ok" for outcome in outcomes), outcomes
        with Session(engine) as db:
            stored = db.get(Task, uuid.UUID(dependent["id"]))
            assert stored is not None
            actual = (stored.start_date.isoformat(), stored.due_date.isoformat())
        assert actual == (day(0), day(2)), (actual, outcomes)


def test_opposite_dependencies_cannot_create_cycle_under_load(
    client: TestClient, login: Link, engine: Engine
) -> None:
    for _ in range(20):
        first = new_task(client, login, title="A")
        second = new_task(client, login, title="B")
        outcomes = _race(
            engine,
            [
                (
                    "commercial",
                    partial(
                        _add_task_dependency,
                        dependent_id=first["id"],
                        master_id=second["id"],
                    ),
                ),
                (
                    "commercial",
                    partial(
                        _add_task_dependency,
                        dependent_id=second["id"],
                        master_id=first["id"],
                    ),
                ),
            ],
        )
        assert sum(outcome[0] == "ok" for outcome in outcomes) == 1, outcomes
        assert all(outcome[0] != "exception" for outcome in outcomes), outcomes
        failed = next(outcome for outcome in outcomes if outcome[0] != "ok")
        assert failed[:2] == ("error", 422), failed
        with Session(engine) as db:
            edges = db.scalar(
                select(func.count())
                .select_from(TaskDependency)
                .where(
                    TaskDependency.task_id.in_((uuid.UUID(first["id"]), uuid.UUID(second["id"])))
                )
            )
        assert edges == 1


def test_concurrent_add_dependency_and_delete_master(
    client: TestClient, login: Link, engine: Engine
) -> None:
    for _ in range(25):
        master = new_task(client, login, title="Удаляемый мастер")
        dependent = new_task(client, login, title="Зависимая")
        outcomes = _race(
            engine,
            [
                (
                    "commercial",
                    partial(task_service.delete_task, task_id=uuid.UUID(master["id"])),
                ),
                (
                    "commercial",
                    partial(
                        _add_task_dependency,
                        dependent_id=dependent["id"],
                        master_id=master["id"],
                    ),
                ),
            ],
        )
        assert outcomes[0][0] == "ok", outcomes
        assert outcomes[1][0] != "exception", outcomes
        if outcomes[1][0] == "error":
            assert outcomes[1][1] in (404, 409), outcomes
        with Session(engine) as db:
            assert db.get(Task, uuid.UUID(master["id"])) is None
            assert db.get(Task, uuid.UUID(dependent["id"])) is not None
            dependencies = db.scalar(
                select(func.count())
                .select_from(TaskDependency)
                .where(TaskDependency.task_id == uuid.UUID(dependent["id"]))
            )
        assert dependencies == 0


def test_concurrent_add_step_dependency_and_delete_step(
    client: TestClient, login: Link, engine: Engine
) -> None:
    for _ in range(25):
        master = new_task(
            client,
            login,
            title="Мастер с этапом",
            start_date=day(0),
            due_date=day(5),
            steps=[{"title": "Этап", "start_date": day(1), "due_date": day(4)}],
        )
        dependent = new_task(client, login, title="Зависимая")
        step_id = master["steps"][0]["id"]
        outcomes = _race(
            engine,
            [
                (
                    "commercial",
                    partial(
                        task_service.delete_step,
                        task_id=uuid.UUID(master["id"]),
                        step_id=uuid.UUID(step_id),
                    ),
                ),
                (
                    "commercial",
                    partial(
                        task_service.add_dependency,
                        task_id=uuid.UUID(dependent["id"]),
                        payload=TaskDependencyIn(
                            depends_on_task_id=uuid.UUID(master["id"]),
                            depends_on_step_id=uuid.UUID(step_id),
                        ),
                    ),
                ),
            ],
        )
        assert outcomes[0][0] == "ok", outcomes
        assert outcomes[1][0] != "exception", outcomes
        if outcomes[1][0] == "error":
            assert outcomes[1][1] in (404, 409), outcomes
        with Session(engine) as db:
            assert db.get(TaskStep, uuid.UUID(step_id)) is None
            dependencies = db.scalar(
                select(func.count())
                .select_from(TaskDependency)
                .where(TaskDependency.task_id == uuid.UUID(dependent["id"]))
            )
        assert dependencies == 0

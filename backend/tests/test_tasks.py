"""Таск-трекер коммерческого отдела: права, этапы, отчёты, файлы и сообщения."""

import uuid
from collections.abc import Callable
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import unquote

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.access import RolePermission
from app.models.audit import AuditEvent
from app.services import task_service

Link = Callable[[str], None]

SALES = "Менеджер по продажам (демо)"
SALES2 = "Менеджер по продажам 2 (демо)"
ASSISTANT = "Ассистент отдела продаж (демо)"
COMMERCIAL = "Коммерческий директор (демо)"


@pytest.fixture(autouse=True)
def attachments(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Файлы отчётов пишем во временный каталог, а не в data/ проекта."""
    folder = tmp_path / "attachments"
    monkeypatch.setattr(task_service, "ATTACHMENTS_DIR", folder)
    return folder


def day(offset: int = 0) -> str:
    return (date.today() + timedelta(days=offset)).isoformat()


def assignee_id(client: TestClient, full_name: str) -> str:
    response = client.get("/api/v1/tasks/assignees")
    assert response.status_code == 200, response.text
    person = next(row for row in response.json() if row["full_name"] == full_name)
    return str(person["id"])


def new_task(
    client: TestClient,
    login: Link,
    *,
    creator: str = "commercial",
    assignee: str = SALES,
    **extra: Any,
) -> dict[str, Any]:
    login(creator)
    payload: dict[str, Any] = {
        "title": "Согласовать цены с клиентом",
        "description": "Свести цены и отправить клиенту",
        "priority": "normal",
        "start_date": day(-2),
        "due_date": day(5),
        "assignee_id": assignee_id(client, assignee),
    }
    payload.update(extra)
    response = client.post("/api/v1/tasks", json=payload)
    assert response.status_code == 201, response.text
    created: dict[str, Any] = response.json()
    return created


def test_commercial_department_only(client: TestClient, login: Link) -> None:
    """Задачу ставит только коммерческий или исполнительный директор."""
    task = new_task(client, login)
    assert task["status"] == "in_progress"
    assert task["assignee_name"] == SALES

    # Менеджеры и ассистент задачу поставить не могут.
    login("commercial")
    sales_id = assignee_id(client, SALES)
    for login_name in ("sales", "sales2", "assistant"):
        login(login_name)
        denied = client.post(
            "/api/v1/tasks",
            json={
                "title": "Своя задача",
                "start_date": day(0),
                "due_date": day(3),
                "assignee_id": sales_id,
            },
        )
        assert denied.status_code == 403, (login_name, denied.text)

    # Закупки трекер не видят вовсе.
    login("purchase")
    assert client.get("/api/v1/tasks").status_code == 403
    assert client.get(f"/api/v1/tasks/{task['id']}").status_code == 403


def test_visible_to_overseers_and_assignee(client: TestClient, login: Link) -> None:
    task = new_task(client, login)
    login("sales")
    assert [row["id"] for row in client.get("/api/v1/tasks").json()] == [task["id"]]
    login("sales2")
    assert client.get("/api/v1/tasks").json() == []
    login("commercial")
    assert [row["id"] for row in client.get("/api/v1/tasks").json()] == [task["id"]]
    login("executive")
    assert [row["id"] for row in client.get("/api/v1/tasks").json()] == [task["id"]]


def test_executive_can_assign_commercial(client: TestClient, login: Link) -> None:
    """ГД ставит задачу коммерческому директору."""
    task = new_task(client, login, creator="executive", assignee=COMMERCIAL)
    assert task["created_by_name"].startswith("Исполнительный")
    assert task["assignee_name"].startswith("Коммерческий")

    login("executive")
    assert assignee_id(client, COMMERCIAL)


def test_wrong_assignee_rejected(client: TestClient, login: Link) -> None:
    """Коммерческий директор не ставит задачи закупкам и самому ГД."""
    login("commercial")
    purchase = client.get("/api/v1/tasks/assignees").json()
    assert {row["role_title"] for row in purchase} == {
        "Менеджер по продажам",
        "Ассистент отдела продаж",
    }
    login("executive")
    allowed = {row["role_title"] for row in client.get("/api/v1/tasks/assignees").json()}
    assert allowed == {
        "Менеджер по продажам",
        "Ассистент отдела продаж",
        "Коммерческий директор",
    }


def test_manager_cannot_get_assignees(client: TestClient, login: Link) -> None:
    login("sales")
    assert client.get("/api/v1/tasks/assignees").status_code == 403


def test_steps_run_in_order(client: TestClient, login: Link) -> None:
    """Этапы не пересекаются и укладываются в сроки задачи."""
    login("commercial")
    task = new_task(
        client,
        login,
        start_date=day(0),
        due_date=day(29),
        steps=[
            {"title": "Первый", "start_date": day(0), "due_date": day(14)},
            {"title": "Второй", "start_date": day(15), "due_date": day(29)},
        ],
    )
    assert [row["title"] for row in task["steps"]] == ["Первый", "Второй"]

    overlap = client.post(
        f"/api/v1/tasks/{task['id']}/steps",
        json={"title": "Третий", "start_date": day(20), "due_date": day(29)},
    )
    assert overlap.status_code == 422
    assert "пересекается с этапом" in overlap.json()["detail"]

    outside = client.post(
        f"/api/v1/tasks/{task['id']}/steps",
        json={"title": "Поздний", "start_date": day(30), "due_date": day(32)},
    )
    assert outside.status_code == 422


def test_step_closes_only_by_report(client: TestClient, login: Link) -> None:
    """Этап закрывается промежуточным отчётом исполнителя, а не галочкой."""
    task = new_task(
        client,
        login,
        start_date=day(-2),
        due_date=day(9),
        steps=[{"title": "Собрать цены", "start_date": day(-2), "due_date": day(2)}],
    )
    step = task["steps"][0]

    login("commercial")
    denied = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "interim", "text": "Отчёт директора", "progress": 30},
    )
    assert denied.status_code == 403

    login("sales")
    report = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={
            "kind": "interim",
            "text": "Цены собраны по всем клиентам",
            "progress": 50,
            "step_id": step["id"],
        },
    )
    assert report.status_code == 200, report.text
    body = report.json()
    closed = next(row for row in body["steps"] if row["id"] == step["id"])
    assert closed["is_done"] is True
    assert closed["has_report"] is True
    assert body["reports"][-1]["step_title"] == "Собрать цены"

    again = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "interim", "text": "Ещё раз", "progress": 60, "step_id": step["id"]},
    )
    assert again.status_code == 409


def test_step_needs_report_when_overdue(client: TestClient, login: Link) -> None:
    task = new_task(
        client,
        login,
        start_date=day(-10),
        due_date=day(3),
        steps=[{"title": "Просроченный этап", "start_date": day(-10), "due_date": day(-1)}],
    )
    assert task["steps"][0]["needs_report"] is True
    assert task["steps"][0]["has_report"] is False


def test_final_report_closes_task_and_notifies_creator(
    client: TestClient, login: Link, db_session: Session
) -> None:
    task = new_task(client, login)
    login("sales")
    final = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "final", "text": "Готово, цены согласованы", "progress": 100},
    )
    assert final.status_code == 200, final.text
    body = final.json()
    assert body["status"] == "done"
    assert body["progress"] == 100

    # Постановщик получил служебное сообщение о финальном отчёте.
    login("commercial")
    messages = client.get("/api/v1/messages").json()
    assert any("выполнена" in row["summary"] for row in messages["rows"])

    events = db_session.execute(
        select(AuditEvent).where(AuditEvent.entity_kind == "task")
    ).scalars()
    assert {"task.created", "task.done"} <= {event.action for event in events}


def test_assignee_gets_message_on_creation_and_cancel(client: TestClient, login: Link) -> None:
    task = new_task(client, login)
    login("sales")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any("Поставлена задача" in row["summary"] for row in rows)

    login("commercial")
    cancelled = client.post(f"/api/v1/tasks/{task['id']}/status", json={"action": "cancel"})
    assert cancelled.status_code == 200, cancelled.text
    login("sales")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any("отозвана" in row["summary"] for row in rows)
    assert client.get(f"/api/v1/tasks/{task['id']}").json()["actions"]["can_report"] is False


def test_interim_report_without_step_is_journal_only(client: TestClient, login: Link) -> None:
    task = new_task(client, login)
    login("sales")
    client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "interim", "text": "Сделал половину", "progress": 50},
    )
    login("commercial")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert all("Отчёт по задаче" not in row["summary"] for row in rows)
    journal = client.get("/api/v1/audit", params={"limit": 100}).json()
    assert any(
        row["action"] == "task.report_added" and row["entity_id"] == task["id"] for row in journal
    )


def test_priority_change_notifies_assignee(client: TestClient, login: Link) -> None:
    task = new_task(client, login)
    login("commercial")
    changed = client.patch(f"/api/v1/tasks/{task['id']}", json={"priority": "high"})
    assert changed.status_code == 200, changed.text
    login("sales")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any("изменена" in row["summary"].lower() for row in rows)


def test_only_creator_or_exec_changes_task(client: TestClient, login: Link) -> None:
    task = new_task(client, login)
    login("sales")
    assert client.patch(f"/api/v1/tasks/{task['id']}", json={"priority": "high"}).status_code == 403
    login("executive")
    assert client.patch(f"/api/v1/tasks/{task['id']}", json={"priority": "high"}).status_code == 200


def test_closed_task_reopened_by_creator(client: TestClient, login: Link) -> None:
    task = new_task(client, login)
    login("sales")
    client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "final", "text": "Готово", "progress": 100},
    )
    assert (
        client.post(f"/api/v1/tasks/{task['id']}/status", json={"action": "reopen"}).status_code
        == 403
    )
    login("commercial")
    reopened = client.post(f"/api/v1/tasks/{task['id']}/status", json={"action": "reopen"})
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["status"] == "in_progress"


def test_delete_rules(client: TestClient, login: Link) -> None:
    task = new_task(client, login)
    login("sales")
    client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "interim", "text": "Промежуточный", "progress": 20},
    )
    login("commercial")
    assert client.delete(f"/api/v1/tasks/{task['id']}").status_code == 409

    other = new_task(client, login, title="Задача без отчётов")
    assert client.delete(f"/api/v1/tasks/{other['id']}").status_code == 204
    assert client.get(f"/api/v1/tasks/{other['id']}").status_code == 404


def test_overdue_flag(client: TestClient, login: Link) -> None:
    task = new_task(client, login, start_date=day(-10), due_date=day(-2))
    assert task["is_overdue"] is True
    assert task["days_overdue"] == 2


def test_report_file_upload_and_download(
    client: TestClient, login: Link, attachments: Path
) -> None:
    task = new_task(client, login)
    login("sales")
    report = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "interim", "text": "Прикладываю смету", "progress": 30},
    ).json()
    report_id = report["reports"][-1]["id"]
    url = f"/api/v1/tasks/{task['id']}/reports/{report_id}/files"
    uploaded = client.post(url, files={"file": ("смета.pdf", b"%PDF-1.4 test", "application/pdf")})
    assert uploaded.status_code == 200, uploaded.text
    file_id = uploaded.json()["id"]
    assert list((attachments / task["id"]).iterdir())

    downloaded = client.get(f"{url}/{file_id}")
    assert downloaded.status_code == 200
    assert downloaded.content == b"%PDF-1.4 test"
    disposition = unquote(downloaded.headers["content-disposition"])
    assert "смета.pdf" in disposition

    login("sales2")
    assert client.get(f"{url}/{file_id}").status_code == 403


def test_report_file_limits(
    client: TestClient, login: Link, monkeypatch: pytest.MonkeyPatch
) -> None:
    task = new_task(client, login)
    login("sales")
    report = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "interim", "text": "Проверка лимитов", "progress": 10},
    ).json()
    url = f"/api/v1/tasks/{task['id']}/reports/{report['reports'][-1]['id']}/files"
    assert (
        client.post(
            url, files={"file": ("вирус.exe", b"MZ", "application/octet-stream")}
        ).status_code
        == 415
    )

    monkeypatch.setattr(task_service, "FILE_MAX_BYTES", 16)
    assert (
        client.post(url, files={"file": ("смета.pdf", b"x" * 17, "application/pdf")}).status_code
        == 413
    )


def test_progress_comes_from_reports_and_steps(
    client: TestClient, login: Link, db_session: Session
) -> None:
    """Процент на шкале выводится, а не берётся из поля в базе."""
    from app.models.tasks import Task

    task = new_task(client, login)
    # Даже если в базе остался чужой процент, без отчётов задача показывает 0.
    stored = db_session.get(Task, task["id"])
    assert stored is not None
    stored.progress = 30
    db_session.commit()
    login("commercial")
    row = next(item for item in client.get("/api/v1/tasks").json() if item["id"] == task["id"])
    assert row["progress"] == 0

    # Промежуточный отчёт по задаче задаёт процент.
    login("sales")
    client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "interim", "text": "Половина пути", "progress": 40},
    )
    login("commercial")
    row = next(item for item in client.get("/api/v1/tasks").json() if item["id"] == task["id"])
    assert row["progress"] == 40


def test_progress_counts_closed_steps(client: TestClient, login: Link) -> None:
    task = new_task(
        client,
        login,
        start_date=day(0),
        due_date=day(20),
        steps=[
            {"title": "Первый", "start_date": day(0), "due_date": day(9)},
            {"title": "Второй", "start_date": day(10), "due_date": day(20)},
        ],
    )
    login("sales")
    closed = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={
            "kind": "interim",
            "text": "Первый этап готов",
            "progress": 100,
            "step_id": task["steps"][0]["id"],
        },
    )
    assert closed.status_code == 200, closed.text
    assert closed.json()["progress"] == 50
    login("commercial")
    row = next(item for item in client.get("/api/v1/tasks").json() if item["id"] == task["id"])
    assert row["progress"] == 50


def test_reschedule_moves_steps_and_notifies(client: TestClient, login: Link) -> None:
    """Перенос задачи сдвигает этапы на тот же срок и сообщает исполнителю."""
    task = new_task(
        client,
        login,
        start_date=day(0),
        due_date=day(9),
        steps=[{"title": "Этап", "start_date": day(0), "due_date": day(4)}],
    )
    moved = client.post(
        f"/api/v1/tasks/{task['id']}/reschedule",
        json={"start_date": day(3), "due_date": day(12), "move_steps": True},
    )
    assert moved.status_code == 200, moved.text
    body = moved.json()
    assert body["start_date"] == day(3)
    assert body["due_date"] == day(12)
    assert body["steps"][0]["start_date"] == day(3)
    assert body["steps"][0]["due_date"] == day(7)

    login("sales")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any("перенесена" in row["summary"] for row in rows)


def test_reschedule_without_steps_refuses_to_break_them(client: TestClient, login: Link) -> None:
    task = new_task(
        client,
        login,
        start_date=day(0),
        due_date=day(9),
        steps=[{"title": "Этап", "start_date": day(0), "due_date": day(4)}],
    )
    denied = client.post(
        f"/api/v1/tasks/{task['id']}/reschedule",
        json={"start_date": day(3), "due_date": day(12), "move_steps": False},
    )
    assert denied.status_code == 422
    assert "не вмещают этапы" in denied.json()["detail"]


def test_reschedule_closed_task_forbidden(client: TestClient, login: Link) -> None:
    task = new_task(client, login)
    login("sales")
    client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "final", "text": "Готово", "progress": 100},
    )
    login("commercial")
    denied = client.post(
        f"/api/v1/tasks/{task['id']}/reschedule",
        json={"start_date": day(1), "due_date": day(10), "move_steps": True},
    )
    assert denied.status_code == 409


def test_step_can_be_added_before_existing(client: TestClient, login: Link) -> None:
    """Свободные даты в начале срока — тоже место для этапа."""
    task = new_task(
        client,
        login,
        start_date=day(0),
        due_date=day(19),
        steps=[{"title": "Второй", "start_date": day(10), "due_date": day(19)}],
    )
    added = client.post(
        f"/api/v1/tasks/{task['id']}/steps",
        json={"title": "Первый", "start_date": day(0), "due_date": day(9)},
    )
    assert added.status_code == 200, added.text
    titles = [row["title"] for row in added.json()["steps"]]
    assert titles == ["Первый", "Второй"]


def test_reschedule_keeps_closed_steps_in_history(client: TestClient, login: Link) -> None:
    """Закрытый этап не переезжает вместе с задачей — это история."""
    task = new_task(
        client,
        login,
        start_date=day(0),
        due_date=day(14),
        steps=[
            {"title": "Закрытый", "start_date": day(0), "due_date": day(4)},
            {"title": "Открытый", "start_date": day(5), "due_date": day(9)},
        ],
    )
    login("sales")
    client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={
            "kind": "interim",
            "text": "Первый этап закрыт",
            "progress": 50,
            "step_id": task["steps"][0]["id"],
        },
    )
    login("commercial")
    moved = client.post(
        f"/api/v1/tasks/{task['id']}/reschedule",
        json={"start_date": day(5), "due_date": day(20), "move_steps": True},
    )
    assert moved.status_code == 200, moved.text
    steps = {row["title"]: row for row in moved.json()["steps"]}
    assert steps["Закрытый"]["start_date"] == day(0)
    assert steps["Закрытый"]["due_date"] == day(4)
    assert steps["Открытый"]["start_date"] == day(10)
    assert steps["Открытый"]["due_date"] == day(14)

    # После переноса начало срока свободно — новый этап можно поставить туда.
    added = client.post(
        f"/api/v1/tasks/{task['id']}/steps",
        json={"title": "Новый", "start_date": day(5), "due_date": day(9)},
    )
    assert added.status_code == 200, added.text


def add_dependency(client: TestClient, task_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    response = client.post(f"/api/v1/tasks/{task_id}/dependencies", json=payload)
    assert response.status_code == 200, response.text
    result: dict[str, Any] = response.json()
    return result


def test_dependency_blocks_until_task_done(client: TestClient, login: Link) -> None:
    """Пока задача-предшественник не закрыта, зависимая не принимает отчёт."""
    prerequisite = new_task(client, login, title="Собрать данные", assignee=SALES)
    dependent = new_task(client, login, title="Свести отчёт", assignee=SALES2)
    login("commercial")
    blocked = add_dependency(client, dependent["id"], {"depends_on_task_id": prerequisite["id"]})
    assert blocked["is_blocked"] is True
    assert blocked["dependencies"][0]["satisfied"] is False
    assert "Собрать данные" in blocked["blocked_by"][0]

    login("sales2")
    denied = client.post(
        f"/api/v1/tasks/{dependent['id']}/reports",
        json={"kind": "interim", "text": "Начал сводить", "progress": 20},
    )
    assert denied.status_code == 409
    assert "ждёт завершения" in denied.json()["detail"]

    # Закрываем предшественника — зависимая разблокирована.
    login("sales")
    client.post(
        f"/api/v1/tasks/{prerequisite['id']}/reports",
        json={"kind": "final", "text": "Данные собраны", "progress": 100},
    )
    login("sales2")
    allowed = client.post(
        f"/api/v1/tasks/{dependent['id']}/reports",
        json={"kind": "interim", "text": "Начал сводить", "progress": 20},
    )
    assert allowed.status_code == 200, allowed.text


def test_dependency_on_step(client: TestClient, login: Link) -> None:
    prerequisite = new_task(
        client,
        login,
        title="Собрать цены",
        assignee=SALES,
        steps=[{"title": "Обзвон", "start_date": day(0), "due_date": day(3)}],
        start_date=day(0),
        due_date=day(10),
    )
    step_id = prerequisite["steps"][0]["id"]
    dependent = new_task(client, login, title="Свести матрицу", assignee=SALES2)
    login("commercial")
    blocked = add_dependency(
        client,
        dependent["id"],
        {"depends_on_task_id": prerequisite["id"], "depends_on_step_id": step_id},
    )
    assert blocked["dependencies"][0]["step_title"] == "Обзвон"

    login("sales")
    denied = client.post(
        f"/api/v1/tasks/{dependent['id']}/reports",
        json={"kind": "interim", "text": "Пробую", "progress": 10},
    )
    assert denied.status_code == 403  # отчёт не его

    client.post(
        f"/api/v1/tasks/{prerequisite['id']}/reports",
        json={
            "kind": "interim",
            "text": "Обзвон закончен",
            "progress": 100,
            "step_id": step_id,
        },
    )
    login("sales2")
    allowed = client.post(
        f"/api/v1/tasks/{dependent['id']}/reports",
        json={"kind": "interim", "text": "Матрицу начал", "progress": 10},
    )
    assert allowed.status_code == 200, allowed.text


def test_dependency_rejects_cycles_and_self(client: TestClient, login: Link) -> None:
    first = new_task(client, login, title="Первая", assignee=SALES)
    second = new_task(client, login, title="Вторая", assignee=SALES)
    login("commercial")
    add_dependency(client, first["id"], {"depends_on_task_id": second["id"]})

    self_dep = client.post(
        f"/api/v1/tasks/{first['id']}/dependencies",
        json={"depends_on_task_id": first["id"]},
    )
    assert self_dep.status_code == 422

    cycle = client.post(
        f"/api/v1/tasks/{second['id']}/dependencies",
        json={"depends_on_task_id": first["id"]},
    )
    assert cycle.status_code == 422
    assert "круг" in cycle.json()["detail"]

    duplicate = client.post(
        f"/api/v1/tasks/{first['id']}/dependencies",
        json={"depends_on_task_id": second["id"]},
    )
    assert duplicate.status_code == 409


def test_dependency_can_be_removed(client: TestClient, login: Link) -> None:
    prerequisite = new_task(client, login, title="Ждём", assignee=SALES)
    dependent = new_task(client, login, title="Зависимая", assignee=SALES2)
    login("commercial")
    blocked = add_dependency(client, dependent["id"], {"depends_on_task_id": prerequisite["id"]})
    dependency_id = blocked["dependencies"][0]["id"]

    removed = client.delete(f"/api/v1/tasks/{dependent['id']}/dependencies/{dependency_id}")
    assert removed.status_code == 200, removed.text
    assert removed.json()["is_blocked"] is False
    assert removed.json()["dependencies"] == []


def test_only_creator_sets_dependency(client: TestClient, login: Link) -> None:
    prerequisite = new_task(client, login, title="Ждём", assignee=SALES)
    dependent = new_task(client, login, title="Зависимая", assignee=SALES)
    login("sales")
    denied = client.post(
        f"/api/v1/tasks/{dependent['id']}/dependencies",
        json={"depends_on_task_id": prerequisite["id"]},
    )
    assert denied.status_code == 403


def _at(offset: int):
    """Подменить «сегодня» в сервисе, чтобы проверить сдвиг по дням."""
    return lambda: date.today() + timedelta(days=offset)


def _link(client: TestClient, login: Link, task_id: str, master_id: str) -> None:
    login("commercial")
    add_dependency(client, task_id, {"depends_on_task_id": master_id})


def _row(client: TestClient, login: Link, task_id: str) -> dict[str, Any]:
    login("commercial")
    row: dict[str, Any] = client.get(f"/api/v1/tasks/{task_id}").json()
    return row


def test_dependent_waits_on_master_window(
    client: TestClient, login: Link, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Пример из жизни: мастер 15–20, задача 2–9 переезжает на 15 и едет за сегодня."""
    master = new_task(
        client,
        login,
        title="Заключить договор",
        assignee=SALES,
        start_date=day(13),
        due_date=day(18),
    )
    dependent = new_task(
        client,
        login,
        title="Сделать отгрузку",
        assignee=SALES2,
        start_date=day(0),
        due_date=day(7),
    )
    _link(client, login, dependent["id"], master["id"])

    shown = _row(client, login, dependent["id"])
    assert (shown["start_date"], shown["due_date"]) == (day(13), day(20))

    # Завтра (3 ноября) мастер ещё не начался — задача стоит на 15-м.
    monkeypatch.setattr(task_service, "_today", _at(1))
    shown = _row(client, login, dependent["id"])
    assert (shown["start_date"], shown["due_date"]) == (day(13), day(20))

    # 16 ноября — задача поехала вместе с сегодняшним днём.
    monkeypatch.setattr(task_service, "_today", _at(14))
    shown = _row(client, login, dependent["id"])
    assert (shown["start_date"], shown["due_date"]) == (day(14), day(21))

    monkeypatch.setattr(task_service, "_today", _at(16))
    shown = _row(client, login, dependent["id"])
    assert (shown["start_date"], shown["due_date"]) == (day(16), day(23))

    # Мастер закрыт 18 ноября — старт фиксируется на дне завершения.
    monkeypatch.setattr(task_service, "_today", _at(16))
    login("sales")
    client.post(
        f"/api/v1/tasks/{master['id']}/reports",
        json={"kind": "final", "text": "Договор подписан", "progress": 100},
    )
    frozen = _row(client, login, dependent["id"])
    assert (frozen["start_date"], frozen["due_date"]) == (day(16), day(23))
    assert frozen["is_blocked"] is False
    assert frozen["dynamic_start"] is False


def test_dependent_stops_at_master_due(
    client: TestClient, login: Link, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Мастер просрочен — задача ждёт на его последнем дне."""
    master = new_task(
        client,
        login,
        title="Мастер",
        assignee=SALES,
        start_date=day(13),
        due_date=day(18),
    )
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        assignee=SALES2,
        start_date=day(0),
        due_date=day(7),
    )
    _link(client, login, dependent["id"], master["id"])
    monkeypatch.setattr(task_service, "_today", _at(25))

    shown = _row(client, login, dependent["id"])
    assert (shown["start_date"], shown["due_date"]) == (day(18), day(25))

    # Сняли зависимость — задача остаётся на той дате, где остановилась.
    dependency_id = shown["dependencies"][0]["id"]
    login("commercial")
    removed = client.delete(f"/api/v1/tasks/{dependent['id']}/dependencies/{dependency_id}")
    assert removed.status_code == 200, removed.text
    body = removed.json()
    assert (body["start_date"], body["due_date"]) == (day(18), day(25))


def test_dependent_already_finished_when_master_ends(
    client: TestClient, login: Link, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Если план уже позже окна мастера, задача не прыгает назад."""
    master = new_task(
        client,
        login,
        title="Мастер",
        assignee=SALES,
        start_date=day(1),
        due_date=day(5),
    )
    dependent = new_task(
        client,
        login,
        title="Позже",
        assignee=SALES2,
        start_date=day(10),
        due_date=day(17),
    )
    _link(client, login, dependent["id"], master["id"])
    monkeypatch.setattr(task_service, "_today", _at(3))
    shown = _row(client, login, dependent["id"])
    # Мастер идёт, «сегодня» — начало зависимой, окончание сохраняет длину.
    assert (shown["start_date"], shown["due_date"]) == (day(3), day(10))


def test_empty_titles_rejected(client: TestClient, login: Link) -> None:
    """Название из пробелов не создаёт задачу-призрак и пустой этап."""
    login("commercial")
    payload = {
        "title": "   ",
        "start_date": day(0),
        "due_date": day(3),
        "assignee_id": assignee_id(client, SALES),
    }
    assert client.post("/api/v1/tasks", json=payload).status_code == 422

    nested = client.post(
        "/api/v1/tasks",
        json={
            **payload,
            "title": "Задача с пустым этапом",
            "steps": [{"title": "   ", "start_date": day(0), "due_date": day(1)}],
        },
    )
    assert nested.status_code == 422

    task = new_task(client, login)
    login("commercial")
    step = client.post(
        f"/api/v1/tasks/{task['id']}/steps",
        json={"title": "  ", "start_date": day(0), "due_date": day(1)},
    )
    assert step.status_code == 422


def test_transfer_notifies_new_assignee(client: TestClient, login: Link) -> None:
    """Сообщение о передаче получает новый исполнитель, прежний — «сняты»."""
    task = new_task(client, login, assignee=SALES)
    login("commercial")
    new_assignee = assignee_id(client, ASSISTANT)
    moved = client.patch(f"/api/v1/tasks/{task['id']}", json={"assignee_id": new_assignee})
    assert moved.status_code == 200, moved.text

    login("assistant")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any(row["entity_id"] == task["id"] and row["link"] for row in rows)

    login("sales")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any("сняты с задачи" in row["summary"] for row in rows)
    assert all(row["link"] is None for row in rows if "сняты с задачи" in row["summary"])


def test_removing_satisfied_dependency_keeps_dates(client: TestClient, login: Link) -> None:
    """Снятие уже выполненной зависимости не отбрасывает срок на сегодня."""
    master = new_task(client, login, title="Мастер", assignee=SALES)
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        assignee=SALES2,
        start_date=day(20),
        due_date=day(27),
    )
    login("sales")
    client.post(
        f"/api/v1/tasks/{master['id']}/reports",
        json={"kind": "final", "text": "Мастер готов", "progress": 100},
    )
    _link(client, login, dependent["id"], master["id"])
    before = _row(client, login, dependent["id"])
    assert (before["start_date"], before["due_date"]) == (day(20), day(27))

    login("commercial")
    dependency_id = before["dependencies"][0]["id"]
    removed = client.delete(f"/api/v1/tasks/{dependent['id']}/dependencies/{dependency_id}")
    assert removed.status_code == 200, removed.text
    assert (removed.json()["start_date"], removed.json()["due_date"]) == (day(20), day(27))


def test_deleting_master_freezes_dependent(client: TestClient, login: Link) -> None:
    """Удаление мастера фиксирует дату зависимой и объясняет это сообщением."""
    master = new_task(client, login, title="Мастер", assignee=SALES)
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        assignee=SALES2,
        start_date=day(20),
        due_date=day(27),
    )
    _link(client, login, dependent["id"], master["id"])
    shown = _row(client, login, dependent["id"])
    assert shown["is_blocked"] is True

    login("commercial")
    assert client.delete(f"/api/v1/tasks/{master['id']}").status_code == 204
    after = _row(client, login, dependent["id"])
    assert after["is_blocked"] is False
    assert (after["start_date"], after["due_date"]) == (shown["start_date"], shown["due_date"])

    login("sales2")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any("удалена" in row["summary"] and row["entity_id"] == dependent["id"] for row in rows)


def test_deleting_master_step_freezes_dependent(client: TestClient, login: Link) -> None:
    """Удаление этапа-мастера тоже не оставляет зависимую без объяснения."""
    master = new_task(
        client,
        login,
        title="Мастер с этапом",
        assignee=SALES,
        start_date=day(0),
        due_date=day(10),
        steps=[{"title": "Обзвон", "start_date": day(0), "due_date": day(3)}],
    )
    dependent = new_task(
        client,
        login,
        title="Зависимая от этапа",
        assignee=SALES2,
        start_date=day(20),
        due_date=day(24),
    )
    login("commercial")
    add_dependency(
        client,
        dependent["id"],
        {"depends_on_task_id": master["id"], "depends_on_step_id": master["steps"][0]["id"]},
    )
    shown = _row(client, login, dependent["id"])
    login("commercial")
    assert (
        client.delete(f"/api/v1/tasks/{master['id']}/steps/{master['steps'][0]['id']}").status_code
        == 200
    )
    after = _row(client, login, dependent["id"])
    assert (after["start_date"], after["due_date"]) == (shown["start_date"], shown["due_date"])
    login("sales2")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any("Этап" in row["summary"] and "удалён" in row["summary"] for row in rows)


def test_reopening_master_keeps_dependent_dates(client: TestClient, login: Link) -> None:
    """Возврат мастера в работу не откатывает уже стартовавшую зависимую."""
    master = new_task(
        client,
        login,
        title="Мастер",
        assignee=SALES,
        start_date=day(1),
        due_date=day(5),
    )
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        assignee=SALES2,
        start_date=day(10),
        due_date=day(14),
    )
    _link(client, login, dependent["id"], master["id"])

    login("sales")
    client.post(
        f"/api/v1/tasks/{master['id']}/reports",
        json={"kind": "final", "text": "Мастер готов", "progress": 100},
    )
    frozen = _row(client, login, dependent["id"])
    assert (frozen["start_date"], frozen["due_date"]) == (day(0), day(4))

    login("commercial")
    reopened = client.post(f"/api/v1/tasks/{master['id']}/status", json={"action": "reopen"})
    assert reopened.status_code == 200, reopened.text
    after = _row(client, login, dependent["id"])
    assert after["is_blocked"] is False
    assert (after["start_date"], after["due_date"]) == (day(0), day(4))

    login("sales2")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any("снова в работе" in row["summary"] for row in rows)


def test_cancelling_master_notifies_dependent(client: TestClient, login: Link) -> None:
    """Отзыв мастера не снимает зависимость, но зависимый узнаёт причину."""
    master = new_task(
        client,
        login,
        title="Мастер",
        assignee=SALES,
        start_date=day(1),
        due_date=day(5),
    )
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        assignee=SALES2,
        start_date=day(10),
        due_date=day(14),
    )
    _link(client, login, dependent["id"], master["id"])

    login("commercial")
    cancelled = client.post(f"/api/v1/tasks/{master['id']}/status", json={"action": "cancel"})
    assert cancelled.status_code == 200, cancelled.text
    assert cancelled.json()["status"] == "cancelled"
    assert _row(client, login, dependent["id"])["is_blocked"] is True

    login("sales2")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any("отозвана" in row["summary"] for row in rows)


def test_final_report_requires_closed_steps(client: TestClient, login: Link) -> None:
    """Финальный отчёт при открытых этапах не принимается."""
    task = new_task(
        client,
        login,
        start_date=day(0),
        due_date=day(10),
        steps=[{"title": "Первый", "start_date": day(0), "due_date": day(4)}],
    )
    login("sales")
    denied = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "final", "text": "Закрываю задачу", "progress": 100},
    )
    assert denied.status_code == 409
    assert "закройте этапы" in denied.json()["detail"].lower()

    closed = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={
            "kind": "interim",
            "text": "Этап готов",
            "progress": 100,
            "step_id": task["steps"][0]["id"],
        },
    )
    assert closed.status_code == 200, closed.text
    final = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "final", "text": "Задача готова", "progress": 100},
    )
    assert final.status_code == 200, final.text
    assert final.json()["status"] == "done"


def test_reopened_task_keeps_its_derived_progress(client: TestClient, login: Link) -> None:
    """Возврат в работу не подменяет расчёт готовности числом 90."""
    task = new_task(client, login)
    login("sales")
    client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "final", "text": "Готово", "progress": 100},
    )
    login("commercial")
    reopened = client.post(f"/api/v1/tasks/{task['id']}/status", json={"action": "reopen"})
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["progress"] == 100


def test_description_change_is_silent(client: TestClient, login: Link) -> None:
    """Правка только описания не дёргает исполнителя сообщением."""
    task = new_task(client, login, assignee=SALES)
    login("commercial")
    client.patch(f"/api/v1/tasks/{task['id']}", json={"description": "Уточнил детали"})
    login("sales")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert not any(row["entity_id"] == task["id"] and "описание" in row["summary"] for row in rows)


def test_step_dates_in_floating_task(client: TestClient, login: Link) -> None:
    """Этап в задаче с плавающим стартом ставится по датам с экрана."""
    master = new_task(
        client,
        login,
        title="Мастер",
        assignee=SALES,
        start_date=day(1),
        due_date=day(5),
    )
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        assignee=SALES2,
        start_date=day(10),
        due_date=day(14),
    )
    _link(client, login, dependent["id"], master["id"])
    shown = _row(client, login, dependent["id"])
    assert (shown["start_date"], shown["due_date"]) == (day(1), day(5))

    login("commercial")
    added = client.post(
        f"/api/v1/tasks/{dependent['id']}/steps",
        json={"title": "Первый шаг", "start_date": day(2), "due_date": day(3)},
    )
    assert added.status_code == 200, added.text
    step = added.json()["steps"][0]
    assert (step["start_date"], step["due_date"]) == (day(2), day(3))


def test_blocked_task_is_not_overdue_even_when_master_is_late(
    client: TestClient, login: Link
) -> None:
    master = new_task(
        client,
        login,
        title="Мастер",
        assignee=SALES,
        start_date=day(-20),
        due_date=day(-3),
    )
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        assignee=SALES2,
        start_date=day(-10),
        due_date=day(-5),
    )
    _link(client, login, dependent["id"], master["id"])
    shown = _row(client, login, dependent["id"])
    assert shown["is_blocked"] is True
    assert shown["is_overdue"] is False


def test_step_report_is_not_required_before_shifted_due_date(
    client: TestClient, login: Link
) -> None:
    master = new_task(
        client,
        login,
        title="Мастер",
        assignee=SALES,
        start_date=day(5),
        due_date=day(10),
    )
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        assignee=SALES2,
        start_date=day(-10),
        due_date=day(3),
        steps=[{"title": "Этап", "start_date": day(-10), "due_date": day(-1)}],
    )
    _link(client, login, dependent["id"], master["id"])
    shown = _row(client, login, dependent["id"])
    assert shown["is_blocked"] is True
    assert shown["steps"][0]["due_date"] == day(14)
    assert shown["steps"][0]["needs_report"] is False


def test_final_report_with_files_is_atomic_and_upload_to_closed_is_forbidden(
    client: TestClient, login: Link, attachments: Path
) -> None:
    """Финальный отчёт с файлами сохраняется одним запросом; задача закрывается после файлов."""
    task = new_task(client, login)
    login("sales")
    contents = {
        "смета.pdf": b"%PDF-1.4 final report",
        "фото.jpg": b"\xff\xd8\xff\xe0 final photo",
    }
    report_url = f"/api/v1/tasks/{task['id']}/reports/with-files"
    response = client.post(
        report_url,
        data={"kind": "final", "text": "Итог с вложениями", "progress": "100"},
        files=[
            ("files", ("смета.pdf", contents["смета.pdf"], "application/pdf")),
            ("files", ("фото.jpg", contents["фото.jpg"], "image/jpeg")),
        ],
    )
    assert response.status_code == 200, response.text
    detail = response.json()
    assert detail["status"] == "done"
    final_report = detail["reports"][-1]
    assert final_report["kind"] == "final"
    assert final_report["text"] == "Итог с вложениями"
    files = {row["original_name"]: row for row in final_report["files"]}
    assert set(files) == set(contents)
    assert len(list((attachments / task["id"]).iterdir())) == 2

    for name, content in contents.items():
        file_id = files[name]["id"]
        downloaded = client.get(
            f"/api/v1/tasks/{task['id']}/reports/{final_report['id']}/files/{file_id}"
        )
        assert downloaded.status_code == 200
        assert downloaded.content == content

    # Старый endpoint загрузки в закрытую задачу остаётся запрещённым: ни записи, ни файла.
    files_url = f"/api/v1/tasks/{task['id']}/reports/{final_report['id']}/files"
    denied = client.post(
        files_url,
        files={"file": ("ещё.pdf", b"%PDF-1.4 extra", "application/pdf")},
    )
    assert denied.status_code == 409
    assert len(client.get(f"/api/v1/tasks/{task['id']}").json()["reports"][-1]["files"]) == 2
    assert len(list((attachments / task["id"]).iterdir())) == 2


def test_report_with_files_is_atomic_when_any_file_is_invalid(
    client: TestClient, login: Link, attachments: Path
) -> None:
    """Плохой файл отклоняет весь отчёт: задача открыта, отчёт и файлы не созданы."""
    task = new_task(client, login)
    login("sales")
    response = client.post(
        f"/api/v1/tasks/{task['id']}/reports/with-files",
        data={"kind": "final", "text": "Итог с плохим файлом", "progress": "100"},
        files=[
            ("files", ("смета.pdf", b"%PDF-1.4 valid", "application/pdf")),
            ("files", ("вирус.exe", b"MZ", "application/octet-stream")),
        ],
    )
    assert response.status_code == 415, response.text
    detail = client.get(f"/api/v1/tasks/{task['id']}").json()
    assert detail["status"] == "in_progress"
    assert detail["reports"] == []
    assert not (attachments / task["id"]).exists()


def test_report_with_files_endpoint_is_covered_by_upload_limit() -> None:
    from app.upload_limits import UPLOAD_PATHS

    assert UPLOAD_PATHS.match(
        "/api/v1/tasks/00000000-0000-0000-0000-000000000000/reports/with-files"
    )
    assert UPLOAD_PATHS.match("/api/v1/tasks/00000000-0000-0000-0000-000000000000/reports/r1/files")


def test_task_priorities_are_semantic(client: TestClient, login: Link) -> None:
    """В API только обычный и высокий приоритеты; старые цвета отклоняются."""
    login("commercial")
    payload = {
        "title": "Проверить приоритет",
        "start_date": day(0),
        "due_date": day(2),
        "assignee_id": assignee_id(client, SALES),
    }
    for old in ("green", "yellow", "red"):
        assert client.post("/api/v1/tasks", json={**payload, "priority": old}).status_code == 422

    normal = client.post("/api/v1/tasks", json={**payload, "priority": "normal"})
    high = client.post("/api/v1/tasks", json={**payload, "priority": "high"})
    assert normal.status_code == high.status_code == 201
    assert normal.json()["priority_title"] == "Обычный"
    assert high.json()["priority_title"] == "Высокий"
    hidden = client.get("/api/v1/tasks", params={"priority": "green"})
    assert hidden.status_code == 422


def test_reopened_staged_task_is_not_marked_done(client: TestClient, login: Link) -> None:
    task = new_task(
        client,
        login,
        start_date=day(0),
        due_date=day(5),
        steps=[{"title": "Этап", "start_date": day(0), "due_date": day(5)}],
    )
    login("sales")
    step_report = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={
            "kind": "interim",
            "text": "Этап закрыт",
            "step_id": task["steps"][0]["id"],
        },
    )
    assert step_report.status_code == 200, step_report.text
    final = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "final", "text": "Задача закрыта", "progress": 100},
    )
    assert final.status_code == 200, final.text
    login("commercial")
    reopened = client.post(f"/api/v1/tasks/{task['id']}/status", json={"action": "reopen"})
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["status"] == "in_progress"
    assert reopened.json()["progress"] == 100

    login("sales")
    again = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "final", "text": "Задача закрыта повторно", "progress": 100},
    )
    assert again.status_code == 200, again.text
    assert again.json()["status"] == "done"


def test_step_report_message_uses_computed_progress(
    client: TestClient, login: Link, db_session: Session
) -> None:
    task = new_task(
        client,
        login,
        start_date=day(0),
        due_date=day(5),
        steps=[{"title": "Этап", "start_date": day(0), "due_date": day(5)}],
    )
    login("sales")
    response = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={
            "kind": "interim",
            "text": "Этап закрыт",
            "progress": 0,
            "step_id": task["steps"][0]["id"],
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["progress"] == 100
    event = (
        db_session.execute(
            select(AuditEvent)
            .where(
                AuditEvent.entity_id == uuid.UUID(task["id"]),
                AuditEvent.action == "task.report_added",
            )
            .order_by(AuditEvent.created_at)
        )
        .scalars()
        .one()
    )
    assert "готовность 100 %" in event.summary
    assert event.payload is not None
    assert event.payload["progress"] == 100


def test_unblocking_without_date_shift_notifies_assignee(client: TestClient, login: Link) -> None:
    master = new_task(
        client,
        login,
        title="Мастер",
        assignee=SALES,
        start_date=day(0),
        due_date=day(5),
    )
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        assignee=SALES2,
        start_date=day(0),
        due_date=day(5),
    )
    _link(client, login, dependent["id"], master["id"])
    shown = _row(client, login, dependent["id"])
    assert shown["is_blocked"] is True
    assert shown["dynamic_start"] is False

    login("sales")
    completed = client.post(
        f"/api/v1/tasks/{master['id']}/reports",
        json={"kind": "final", "text": "Мастер готов", "progress": 100},
    )
    assert completed.status_code == 200, completed.text
    login("sales2")
    rows = client.get("/api/v1/messages").json()["rows"]
    assert any(
        row["entity_id"] == dependent["id"] and "разблокирована" in row["summary"] for row in rows
    )


def test_configured_create_right_gets_assignees(
    client: TestClient, login, db_session: Session
) -> None:
    """Конструктор прав выдал менеджеру create — назначение должно работать."""
    db_session.add(
        RolePermission(role="sales_manager", block="tasks", actions=["view", "create"], scope="all")
    )
    db_session.commit()
    login("sales")
    candidates = client.get("/api/v1/tasks/assignees")
    assert candidates.status_code == 200, candidates.text
    assignee = next(row for row in candidates.json() if row["full_name"] == SALES2)
    created = client.post(
        "/api/v1/tasks",
        json={
            "title": "Задача от менеджера с правом создания",
            "priority": "normal",
            "start_date": day(0),
            "due_date": day(3),
            "assignee_id": assignee["id"],
        },
    )
    assert created.status_code == 201, created.text


def test_manage_without_create_can_list_assignees(
    client: TestClient, login, db_session: Session
) -> None:
    db_session.add(
        RolePermission(role="sales_manager", block="tasks", actions=["view", "manage"], scope="all")
    )
    db_session.commit()
    login("sales")
    assert client.get("/api/v1/tasks/assignees").status_code == 200
    denied = client.post(
        "/api/v1/tasks",
        json={
            "title": "Нельзя создавать",
            "start_date": day(0),
            "due_date": day(3),
            "assignee_id": assignee_id(client, SALES2),
        },
    )
    assert denied.status_code == 403


def test_update_can_clear_description(client: TestClient, login: Link) -> None:
    task = new_task(client, login)
    login("commercial")
    cleared = client.patch(f"/api/v1/tasks/{task['id']}", json={"description": None})
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["description"] is None


def test_report_file_routes_reject_another_report(
    client: TestClient, login: Link, attachments: Path
) -> None:
    task = new_task(client, login)
    login("sales")
    report = client.post(
        f"/api/v1/tasks/{task['id']}/reports",
        json={"kind": "interim", "text": "Отчёт с файлом", "progress": 50},
    ).json()["reports"][-1]
    uploaded = client.post(
        f"/api/v1/tasks/{task['id']}/reports/{report['id']}/files",
        files={"file": ("отчёт.pdf", b"%PDF-1.4 file", "application/pdf")},
    )
    assert uploaded.status_code == 200, uploaded.text
    file_id = uploaded.json()["id"]
    wrong_report = "00000000-0000-0000-0000-000000000000"
    assert (
        client.get(f"/api/v1/tasks/{task['id']}/reports/{wrong_report}/files/{file_id}").status_code
        == 404
    )
    assert (
        client.delete(
            f"/api/v1/tasks/{task['id']}/reports/{wrong_report}/files/{file_id}"
        ).status_code
        == 404
    )


def test_repeated_final_report_does_not_move_released_dependent(
    client: TestClient, login: Link, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Повторное закрытие после возврата не сдвигает уже разблокированную задачу."""
    monkeypatch.setattr(task_service, "_today", _at(0))
    master = new_task(
        client,
        login,
        title="Мастер",
        assignee=SALES,
        start_date=day(0),
        due_date=day(5),
    )
    dependent = new_task(
        client,
        login,
        title="Зависимая",
        assignee=SALES2,
        start_date=day(2),
        due_date=day(4),
    )
    _link(client, login, dependent["id"], master["id"])

    login("sales")
    first = client.post(
        f"/api/v1/tasks/{master['id']}/reports",
        json={"kind": "final", "text": "Мастер закрыт впервые", "progress": 100},
    )
    assert first.status_code == 200, first.text
    shown = _row(client, login, dependent["id"])
    assert (shown["start_date"], shown["due_date"]) == (day(0), day(2))

    login("commercial")
    reopened = client.post(f"/api/v1/tasks/{master['id']}/status", json={"action": "reopen"})
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["status"] == "in_progress"
    monkeypatch.setattr(task_service, "_today", _at(2))
    login("sales")
    second = client.post(
        f"/api/v1/tasks/{master['id']}/reports",
        json={"kind": "final", "text": "Мастер закрыт повторно", "progress": 100},
    )
    assert second.status_code == 200, second.text
    shown = _row(client, login, dependent["id"])
    assert (shown["start_date"], shown["due_date"]) == (day(0), day(2))

"""Таск-трекер коммерческого отдела: задачи, этапы, отчёты и файлы.

Правила — в ``docs/data-contract-tasks.md``:

* ставит задачи коммерческий и исполнительный директора, исполняют менеджеры
  по продажам, ассистент отдела продаж и коммерческий директор (если поставил ГД);
* задача принимается автоматически: исполнитель не подтверждает её, а сразу
  получает служебное сообщение;
* этапы идут по порядку и не пересекаются, этап закрывается только промежуточным
  отчётом исполнителя;
* финальный отчёт закрывает задачу, постановщик получает сообщение об отчётах;
* файлы живут на диске, в базе — только описание; просрочка не хранится.
"""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import UploadFile
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload

from app.config import ROOT_DIR
from app.models.auth import (
    ROLE_ADMIN,
    ROLE_COMMERCIAL_DIRECTOR,
    ROLE_EXECUTIVE_DIRECTOR,
    ROLE_SALES_ASSISTANT,
    ROLE_SALES_MANAGER,
    ROLE_TITLES,
    User,
)
from app.models.tasks import (
    CLOSED_TASK_STATUSES,
    FILE_EXTENSIONS,
    FILE_MAX_BYTES,
    FILES_PER_REPORT,
    REPORT_KIND_TITLES,
    REPORT_KINDS,
    TASK_PRIORITIES,
    TASK_PRIORITY_TITLES,
    TASK_STATUS_TITLES,
    Task,
    TaskDependency,
    TaskReport,
    TaskReportFile,
    TaskStep,
)
from app.permissions import can, scope_of
from app.schemas.tasks import (
    TaskActionsOut,
    TaskAssigneeOut,
    TaskCreate,
    TaskDependencyIn,
    TaskDependencyOut,
    TaskDetailOut,
    TaskLastReportOut,
    TaskOut,
    TaskReportFileOut,
    TaskReportIn,
    TaskReportOut,
    TaskRescheduleIn,
    TaskStatusIn,
    TaskStepIn,
    TaskStepOut,
    TaskStepUpdate,
    TaskUpdate,
)
from app.services import access_service, audit_service
from app.services.month_lock import LOCK_NAMESPACE

# Кому можно ставить задачу — зависит от того, кто ставит.
ASSIGNABLE_BY: dict[str, tuple[str, ...]] = {
    ROLE_COMMERCIAL_DIRECTOR: (ROLE_SALES_MANAGER, ROLE_SALES_ASSISTANT),
    ROLE_EXECUTIVE_DIRECTOR: (
        ROLE_SALES_MANAGER,
        ROLE_SALES_ASSISTANT,
        ROLE_COMMERCIAL_DIRECTOR,
    ),
}

# Куда складываем файлы отчётов. Каталог вне git (data/ в .gitignore).
ATTACHMENTS_DIR = ROOT_DIR / "data" / "attachments"

# Граф зависимостей меняют сразу несколько строк задач. Один транзакционный
# advisory-lock сериализует эти операции между соединениями и не даёт взаимных
# блокировок: порядок строк в графе заранее не определён.
DEPENDENCY_GRAPH_LOCK_KEY = 1


class TaskError(Exception):
    """Нарушение бизнес-правила задачи; переносится в HTTP-ответ."""

    def __init__(self, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def _today() -> date:
    return date.today()


def _now() -> datetime:
    return datetime.now(UTC)


def _lock_dependency_graph(db: Session) -> None:
    """Сериализовать операции, меняющие рёбра зависимостей или сдвигающие зависимые."""
    db.execute(select(func.pg_advisory_xact_lock(LOCK_NAMESPACE, DEPENDENCY_GRAPH_LOCK_KEY)))


def _is_overseer(user: User) -> bool:
    """Видит все задачи: право «смотреть» с охватом «все»."""
    return can(user, "tasks", "view") and scope_of(user, "tasks") == "all"


def _is_participant(user: User, task: Task) -> bool:
    return user.id in (task.assignee_id, task.created_by_id)


def _can_view(user: User, task: Task) -> bool:
    return _is_overseer(user) or (can(user, "tasks", "view") and _is_participant(user, task))


def _require_view(user: User, task: Task) -> None:
    if not _can_view(user, task):
        raise TaskError("Задача вам недоступна", status_code=403)


def _require_manage(user: User, task: Task) -> None:
    """Менять задачу может постановщик или тот, кому разрешено управление."""
    if user.id != task.created_by_id and not can(user, "tasks", "manage"):
        raise TaskError("Менять задачу может постановщик или директор", status_code=403)


def _require_creator(user: User) -> None:
    if not can(user, "tasks", "create"):
        raise TaskError("Ставить задачи вам недоступно", status_code=403)


def _check_dates(start: date, due: date, *, what: str = "Сроки задачи") -> None:
    if due < start:
        raise TaskError(f"{what}: дата окончания раньше даты начала", status_code=422)


def _check_priority(priority: str) -> None:
    if priority not in TASK_PRIORITIES:
        raise TaskError("Приоритет: обычный или высокий", status_code=422)


def _clean_title(value: str, what: str) -> str:
    """Название без пробелов по краям; пустое — ошибка, а не строка-призрак."""
    title = value.strip()
    if not title:
        raise TaskError(f"{what}: название не может быть пустым", status_code=422)
    return title


def _display_shift(task: Task) -> int:
    """Сдвиг, который видит пользователь у задачи с плавающим стартом."""
    if not _blocked_by(task):
        return 0
    return _effective_dates(task, True)[2]


def _check_step_in_task(task: Task, start: date, due: date) -> None:
    _check_dates(start, due, what="Сроки этапа")
    if start < task.start_date or due > task.due_date:
        raise TaskError(
            "Этап выходит за сроки задачи: расширьте сроки задачи или сузьте этап",
            status_code=422,
        )


def _step_order(task: Task, skip_id: uuid.UUID | None = None) -> list[TaskStep]:
    """Этапы по датам: порядок задаёт календарь, а не порядок добавления."""
    return sorted(
        (step for step in task.steps if step.id != skip_id),
        key=lambda row: (row.start_date, row.position, str(row.id)),
    )


def _check_step_overlap(
    task: Task, start: date, due: date, *, skip_id: uuid.UUID | None = None
) -> None:
    """Этапы не пересекаются, но могут стоять в любом свободном месте срока."""
    for step in _step_order(task, skip_id):
        if start <= step.due_date and due >= step.start_date:
            raise TaskError(
                f"Этап пересекается с этапом «{step.title}» "
                f"({step.start_date:%d.%m.%Y} — {step.due_date:%d.%m.%Y}): "
                "выберите другие даты",
                status_code=422,
            )


def _renumber(task: Task) -> None:
    """Порядковый номер этапа — его место на календаре."""
    ordered = sorted(task.steps, key=lambda row: (row.start_date, row.position, str(row.id)))
    for index, step in enumerate(ordered):
        step.position = index


def _load(db: Session, task_id: uuid.UUID, *, lock: bool = False) -> Task:
    statement = (
        select(Task)
        .where(Task.id == task_id)
        .options(selectinload(Task.steps))
        .options(selectinload(Task.reports).selectinload(TaskReport.files))
        .options(selectinload(Task.dependencies).joinedload(TaskDependency.depends_on))
        .options(selectinload(Task.dependencies).joinedload(TaskDependency.step))
        .execution_options(populate_existing=True)
    )
    if lock:
        statement = statement.with_for_update(of=Task)
    task = db.execute(statement).scalar_one_or_none()
    if task is None:
        raise TaskError("Задача не найдена", status_code=404)
    return task


def _has_task_view(db: Session, person: User, cache: dict[str, bool] | None = None) -> bool:
    """Видит ли сотрудник «Задачи»: исполнитель без доступа не увидит назначение."""
    if person.role == ROLE_ADMIN:
        return True
    if cache is not None and person.role in cache:
        return cache[person.role]
    rights = access_service.level_rights(db, person.role).get("tasks")
    visible = bool(rights and "view" in rights.actions)
    if cache is not None:
        cache[person.role] = visible
    return visible


def _assignee_candidates(db: Session, author: User) -> list[User]:
    """Кого можно назначить с учётом и прав постановщика, и доступа исполнителя."""
    allowed_roles = ASSIGNABLE_BY.get(author.role)
    statement = select(User).where(User.is_active.is_(True))
    if allowed_roles is not None:
        statement = statement.where(User.role.in_(allowed_roles))
    people = db.execute(statement.order_by(User.full_name)).scalars().all()
    cache: dict[str, bool] = {}
    return [person for person in people if _has_task_view(db, person, cache)]


def _assignee(db: Session, assignee_id: uuid.UUID | None, author: User) -> User:
    if assignee_id is None:
        raise TaskError("Выберите исполнителя задачи", status_code=422)
    person = db.get(User, assignee_id)
    if person is None or not person.is_active:
        raise TaskError("Исполнитель не найден или отключён", status_code=422)
    allowed = ASSIGNABLE_BY.get(author.role)
    if allowed is not None and person.role not in allowed:
        titles = ", ".join(ROLE_TITLES.get(role, role) for role in allowed)
        raise TaskError(f"Эту задачу может исполнять: {titles}", status_code=422)
    if not _has_task_view(db, person):
        raise TaskError("Исполнитель не имеет доступа к разделу «Задачи»", status_code=422)
    return person


def _reports(task: Task) -> list[TaskReport]:
    return sorted(task.reports, key=lambda row: (row.created_at, str(row.id)))


def _last_report(task: Task) -> TaskLastReportOut | None:
    reports = _reports(task)
    if not reports:
        return None
    last = reports[-1]
    return TaskLastReportOut(
        created_at=last.created_at,
        kind=last.kind,
        kind_title=REPORT_KIND_TITLES.get(last.kind, last.kind),
        author_name=last.author.full_name if last.author else "",
        text=last.text,
    )


def _overdue(task: Task, due: date, *, blocked: bool = False) -> tuple[bool, int]:
    if blocked:
        # Контракт: задача, ждущая мастер, не просрочена — её срок ещё не наступил.
        return False, 0
    if task.status in CLOSED_TASK_STATUSES:
        return False, 0
    today = _today()
    if due >= today:
        return False, 0
    return True, (today - due).days


def _effective_dates(task: Task, blocked: bool) -> tuple[date, date, int]:
    """Пока задача ждёт мастера, её старт привязан к окну мастера.

    Начало = сегодня, но не раньше старта мастера и не позже его окончания:
    мастер ещё не начался — задача стоит на дне его старта; мастер в работе —
    задача едет вместе с сегодняшним днём; мастер просрочен — задача ждёт на
    последнем дне мастера. Окончание сдвигается на ту же величину.
    Возвращает начало, окончание и сдвиг в днях относительно плана.
    """
    start, due = task.start_date, task.due_date
    if not blocked:
        return start, due, 0
    masters = [
        dep.depends_on
        for dep in task.dependencies
        if not _dep_satisfied(dep) and dep.depends_on is not None
    ]
    if not masters:
        target = _today()
    else:
        # Ориентир — мастер с самым поздним окончанием: начало не раньше его
        # старта, но и не позже его окончания (дальше задача ждёт на месте).
        anchor = max(masters, key=lambda master: master.due_date)
        target = min(max(_today(), anchor.start_date), anchor.due_date)
    shift = (target - start).days
    return target, due + timedelta(days=shift), shift


def _dep_satisfied(dep: TaskDependency) -> bool:
    """Задача-предшественник закрыта, её этап закрыт или зависимость уже снята."""
    if dep.released_at is not None:
        return True
    if dep.depends_on_step_id is not None:
        return bool(dep.step is not None and dep.step.is_done)
    return dep.depends_on is not None and dep.depends_on.status == "done"


def _dep_label(dep: TaskDependency) -> str:
    title = dep.depends_on.title if dep.depends_on else "задача"
    if dep.step is not None:
        return f"этап «{dep.step.title}» задачи «{title}»"
    return f"задача «{title}»"


def _dependency_out(dep: TaskDependency) -> TaskDependencyOut:
    return TaskDependencyOut(
        id=dep.id,
        task_id=dep.depends_on_task_id,
        task_title=dep.depends_on.title if dep.depends_on else "",
        step_id=dep.depends_on_step_id,
        step_title=dep.step.title if dep.step is not None else None,
        satisfied=_dep_satisfied(dep),
        label=_dep_label(dep),
    )


def _blocked_by(task: Task) -> list[str]:
    return [_dep_label(dep) for dep in task.dependencies if not _dep_satisfied(dep)]


def _freeze_start(
    db: Session,
    user: User,
    dependent: Task,
    *,
    target: date | None = None,
    record_event: bool = True,
) -> None:
    """Разблокировали задачу — фиксируем её старт в плане.

    Без ``target`` берём сегодняшний день (мастер закрыт). При снятии
    зависимости передаём дату, на которой задача остановилась.
    """
    # Перечитываем под блокировкой: пока мастер завершался, зависимую могли
    # перенести или изменить в другой транзакции. Иначе её даты затираются.
    dependent = _load(db, dependent.id, lock=True)
    if dependent.status in CLOSED_TASK_STATUSES or _blocked_by(dependent):
        return
    if target is None:
        target = _today()
    released_at = _now()
    for dep in dependent.dependencies:
        if dep.released_at is None:
            dep.released_at = released_at
    shift = (target - dependent.start_date).days
    if shift != 0:
        dependent.start_date = dependent.start_date + timedelta(days=shift)
        dependent.due_date = dependent.due_date + timedelta(days=shift)
        for step in dependent.steps:
            if step.is_done:
                continue
            step.start_date = step.start_date + timedelta(days=shift)
            step.due_date = step.due_date + timedelta(days=shift)
        _renumber(dependent)
    dependent.updated_at = _now()
    if not record_event:
        return
    _record(
        db,
        user,
        "task.updated",
        dependent,
        f"Задача «{dependent.title}» разблокирована: старт "
        f"{dependent.start_date:%d.%m.%Y} — {dependent.due_date:%d.%m.%Y}",
        audience=_audience(dependent.assignee, dependent.created_by),
    )


def _unfreeze_dependents(db: Session, user: User, master: Task) -> None:
    """Мастер завершён: зависимые задачи фиксируют сегодняшний старт."""
    ids = db.execute(
        select(TaskDependency.task_id).where(TaskDependency.depends_on_task_id == master.id)
    ).scalars()
    for dependent_id in sorted(set(ids), key=str):
        dependent = _load(db, dependent_id)
        waiting = [
            dep
            for dep in dependent.dependencies
            if dep.depends_on_task_id == master.id
            and dep.released_at is None
            and _dep_satisfied(dep)
        ]
        if waiting:
            _freeze_start(db, user, dependent)


def _dependent_tasks(db: Session, master: Task) -> list[Task]:
    ids = db.execute(
        select(TaskDependency.task_id).where(TaskDependency.depends_on_task_id == master.id)
    ).scalars()
    return [_load(db, task_id) for task_id in sorted(set(ids), key=str)]


def _notify_dependency_cancelled(db: Session, user: User, master: Task) -> None:
    """Мастер отозван: зависимые должны узнать, что ждать больше нечего."""
    for dependent in _dependent_tasks(db, master):
        waiting = [
            dep
            for dep in dependent.dependencies
            if dep.depends_on_task_id == master.id and not _dep_satisfied(dep)
        ]
        if not waiting:
            continue
        _record(
            db,
            user,
            "task.dependency_cancelled",
            dependent,
            f"Задача «{master.title}» отозвана — задача «{dependent.title}» "
            "её больше не дождётся",
            audience=_audience(dependent.assignee, dependent.created_by),
        )


def _notify_dependency_reopened(db: Session, user: User, master: Task) -> None:
    """Мастер вернули в работу: уже стартовавшие зависимые не откатываются."""
    for dependent in _dependent_tasks(db, master):
        released = [
            dep
            for dep in dependent.dependencies
            if dep.depends_on_task_id == master.id and dep.released_at is not None
        ]
        if not released:
            continue
        _record(
            db,
            user,
            "task.dependency_reopened",
            dependent,
            f"Задача «{master.title}» снова в работе — задача «{dependent.title}» "
            "остаётся в работе, срок не меняется",
            audience=_audience(dependent.assignee, dependent.created_by),
        )


def _freeze_detached_dependent(
    db: Session,
    user: User,
    dependent: Task,
    *,
    source: str,
    target_date: date,
) -> None:
    """Зависимость исчезла вместе с мастером: фиксируем дату и объясняем почему."""
    _freeze_start(db, user, dependent, target=target_date, record_event=False)
    _record(
        db,
        user,
        "task.dependency_removed",
        dependent,
        f"{source} — задача «{dependent.title}» больше её не ждёт, "
        f"срок зафиксирован на {target_date:%d.%m.%Y}",
        audience=_audience(dependent.assignee, dependent.created_by),
    )


def _detach_task_dependents(db: Session, user: User, master: Task) -> None:
    """Перед удалением мастера: снять зависимость и не дать датам прыгнуть."""
    ids = db.execute(
        select(TaskDependency.task_id).where(TaskDependency.depends_on_task_id == master.id)
    ).scalars()
    for dependent_id in sorted(set(ids), key=str):
        dependent = _load(db, dependent_id)
        was_blocked = bool(_blocked_by(dependent))
        target = _effective_dates(dependent, was_blocked)[0]
        for dep in list(dependent.dependencies):
            if dep.depends_on_task_id == master.id:
                dependent.dependencies.remove(dep)
        db.flush()
        if was_blocked:
            _freeze_detached_dependent(
                db,
                user,
                dependent,
                source=f"Задача «{master.title}» удалена",
                target_date=target,
            )


def _detach_step_dependents(db: Session, user: User, master: Task, step: TaskStep) -> None:
    """Перед удалением этапа: то же самое для зависимостей от этапа."""
    ids = db.execute(
        select(TaskDependency.task_id).where(TaskDependency.depends_on_step_id == step.id)
    ).scalars()
    for dependent_id in sorted(set(ids), key=str):
        dependent = _load(db, dependent_id)
        was_blocked = bool(_blocked_by(dependent))
        target = _effective_dates(dependent, was_blocked)[0]
        for dep in list(dependent.dependencies):
            if dep.depends_on_step_id == step.id:
                dependent.dependencies.remove(dep)
        db.flush()
        if was_blocked:
            _freeze_detached_dependent(
                db,
                user,
                dependent,
                source=f"Этап «{step.title}» задачи «{master.title}» удалён",
                target_date=target,
            )


def _step_reported(task: Task, step: TaskStep) -> bool:
    return any(report.step_id == step.id for report in task.reports)


def _progress(task: Task) -> int:
    """Шкала выполнения: доля закрытых этапов, иначе — процент последнего отчёта.

    Значение всегда выводится из отчётов и этапов, а не берётся из поля в базе:
    иначе задача без единого отчёта могла бы показывать чужой процент.
    """
    if task.status == "done":
        return 100
    if task.steps:
        closed = sum(1 for step in task.steps if step.is_done)
        return round(closed / len(task.steps) * 100)
    reports = _reports(task)
    return reports[-1].progress if reports else 0


def _base(task: Task) -> dict[str, Any]:
    blocked_by = _blocked_by(task)
    start_date, due_date, shift = _effective_dates(task, bool(blocked_by))
    is_overdue, days = _overdue(task, due_date, blocked=bool(blocked_by))
    reports = _reports(task)
    today = _today()
    closed = task.status in CLOSED_TASK_STATUSES
    steps: list[TaskStepOut] = []
    for step in sorted(task.steps, key=lambda row: (row.start_date, row.position)):
        has_report = _step_reported(task, step)
        steps.append(
            TaskStepOut(
                id=step.id,
                title=step.title,
                start_date=step.start_date + timedelta(days=shift),
                due_date=step.due_date + timedelta(days=shift),
                is_done=step.is_done,
                position=step.position,
                has_report=has_report,
                needs_report=not has_report
                and not step.is_done
                and step.due_date + timedelta(days=shift) < today
                and not closed,
            )
        )
    return {
        "id": task.id,
        "title": task.title,
        "description": task.description,
        "priority": task.priority,
        "priority_title": TASK_PRIORITY_TITLES.get(task.priority, task.priority),
        "status": task.status,
        "status_title": TASK_STATUS_TITLES.get(task.status, task.status),
        "progress": _progress(task),
        "start_date": start_date,
        "due_date": due_date,
        "assignee_id": task.assignee_id,
        "assignee_name": task.assignee.full_name if task.assignee else "",
        "created_by_id": task.created_by_id,
        "created_by_name": task.created_by.full_name if task.created_by else "",
        "closed_at": task.closed_at,
        "created_at": task.created_at,
        "updated_at": task.updated_at,
        "is_overdue": is_overdue,
        "days_overdue": days,
        "steps": steps,
        "is_blocked": bool(blocked_by),
        "dynamic_start": bool(blocked_by) and shift != 0,
        "blocked_by": blocked_by,
        "reports_count": len(reports),
        "files_count": sum(len(report.files) for report in reports),
        "last_report": _last_report(task),
    }


def _to_out(task: Task) -> TaskOut:
    return TaskOut(**_base(task))


def _actions(user: User, task: Task) -> TaskActionsOut:
    """Что можно делать с задачей — по этому экран рисует кнопки."""
    manage = user.id == task.created_by_id or can(user, "tasks", "manage")
    closed = task.status in CLOSED_TASK_STATUSES
    return TaskActionsOut(
        can_edit=manage and not closed,
        can_change_status=(manage or user.id == task.assignee_id) and not closed,
        can_report=user.id == task.assignee_id and not closed,
        can_delete=manage and not task.reports,
        can_reopen=manage and closed,
    )


def _to_detail(task: Task, user: User) -> TaskDetailOut:
    step_titles = {step.id: step.title for step in task.steps}
    reports = [
        TaskReportOut(
            id=report.id,
            kind=report.kind,
            kind_title=REPORT_KIND_TITLES.get(report.kind, report.kind),
            step_id=report.step_id,
            step_title=step_titles.get(report.step_id) if report.step_id else None,
            progress=report.progress,
            text=report.text,
            author_id=report.author_id,
            author_name=report.author.full_name if report.author else "",
            created_at=report.created_at,
            files=[
                TaskReportFileOut(
                    id=file.id,
                    original_name=file.original_name,
                    size_bytes=file.size_bytes,
                    content_type=file.content_type,
                    uploaded_by_name=file.uploaded_by.full_name if file.uploaded_by else "",
                    created_at=file.created_at,
                )
                for file in sorted(report.files, key=lambda row: (row.created_at, str(row.id)))
            ],
        )
        for report in _reports(task)
    ]
    return TaskDetailOut(
        **_base(task),
        reports=reports,
        dependencies=[_dependency_out(dep) for dep in task.dependencies],
        actions=_actions(user, task),
    )


def _record(
    db: Session,
    user: User,
    action: str,
    task: Task,
    summary: str,
    *,
    audience: list[str],
    payload: dict[str, Any] | None = None,
    task_link: bool = True,
) -> None:
    """Событие журнала; ``audience`` делает его ещё и служебным сообщением."""
    audit_service.record(
        db,
        actor=user,
        action=action,
        summary=summary,
        entity_id=task.id if task_link else None,
        entity_label=task.title,
        payload=payload,
        audience=audience,
    )


def _audience(*users: User | None, roles: tuple[str, ...] = ()) -> list[str]:
    """Адресаты сообщения: сотрудники без повторов плюс роли."""
    markers: list[str] = []
    for person in users:
        if person is None:
            continue
        marker = audit_service.user_marker(person)
        if marker not in markers:
            markers.append(marker)
    markers.extend(role for role in roles if role not in markers)
    return markers


def list_tasks(
    db: Session,
    user: User,
    *,
    mine: bool = False,
    status: str | None = None,
    priority: str | None = None,
    overdue: bool = False,
    assignee_id: uuid.UUID | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> list[TaskOut]:
    """Директора видят все задачи отдела, остальные — только свои."""
    if not can(user, "tasks", "view"):
        raise TaskError("Задачи вам недоступны", status_code=403)
    statement = (
        select(Task)
        .options(selectinload(Task.steps))
        .options(selectinload(Task.reports).selectinload(TaskReport.files))
        .options(selectinload(Task.dependencies).joinedload(TaskDependency.depends_on))
        .options(selectinload(Task.dependencies).joinedload(TaskDependency.step))
    )
    if mine or not _is_overseer(user):
        statement = statement.where((Task.assignee_id == user.id) | (Task.created_by_id == user.id))
    if status:
        statement = statement.where(Task.status == status)
    if priority:
        if priority not in TASK_PRIORITIES:
            raise TaskError("Приоритет: зелёный, жёлтый или красный", status_code=422)
        statement = statement.where(Task.priority == priority)
    if assignee_id:
        statement = statement.where(Task.assignee_id == assignee_id)
    if date_from:
        statement = statement.where(Task.due_date >= date_from)
    if date_to:
        statement = statement.where(Task.start_date <= date_to)
    tasks = db.execute(statement).scalars().all()
    result = [_to_out(task) for task in tasks]
    if overdue:
        result = [row for row in result if row.is_overdue]
    result.sort(key=lambda row: (row.start_date, row.due_date, row.title))
    return result


def get_task(db: Session, user: User, task_id: uuid.UUID) -> TaskDetailOut:
    task = _load(db, task_id)
    _require_view(user, task)
    return _to_detail(task, user)


def list_assignees(db: Session, user: User) -> list[TaskAssigneeOut]:
    """Кого можно назначить: список зависит от роли постановщика."""
    if not (can(user, "tasks", "create") or can(user, "tasks", "manage")):
        raise TaskError("Назначать исполнителей вам недоступно", status_code=403)
    return [
        TaskAssigneeOut(
            id=person.id,
            full_name=person.full_name,
            role_title=ROLE_TITLES.get(person.role, person.role),
        )
        for person in _assignee_candidates(db, user)
    ]


def create_task(db: Session, user: User, payload: TaskCreate) -> TaskDetailOut:
    """Поставить задачу: она сразу в работе, исполнитель не подтверждает её."""
    _require_creator(user)
    _check_dates(payload.start_date, payload.due_date)
    _check_priority(payload.priority)
    assignee = _assignee(db, payload.assignee_id, user)
    task = Task(
        title=_clean_title(payload.title, "Задача"),
        description=(payload.description or "").strip() or None,
        priority=payload.priority,
        status="in_progress",
        start_date=payload.start_date,
        due_date=payload.due_date,
        assignee_id=assignee.id,
        created_by_id=user.id,
    )
    for position, step in enumerate(payload.steps):
        _check_step_in_task(task, step.start_date, step.due_date)
        _check_step_overlap(task, step.start_date, step.due_date)
        task.steps.append(
            TaskStep(
                title=_clean_title(step.title, "Этап"),
                start_date=step.start_date,
                due_date=step.due_date,
                is_done=False,
                position=position,
            )
        )
    _renumber(task)
    db.add(task)
    db.flush()
    _record(
        db,
        user,
        "task.created",
        task,
        f"Поставлена задача «{task.title}» — срок до {task.due_date:%d.%m.%Y}",
        audience=_audience(assignee),
    )
    db.commit()
    return _to_detail(_load(db, task.id), user)


def update_task(db: Session, user: User, task_id: uuid.UUID, payload: TaskUpdate) -> TaskDetailOut:
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    _require_manage(user, task)
    if task.status in CLOSED_TASK_STATUSES:
        raise TaskError("Задача закрыта — сначала верните её в работу", status_code=409)
    changes: list[str] = []
    previous_assignee = task.assignee
    new_assignee: User | None = None
    if payload.title is not None:
        title = _clean_title(payload.title, "Задача")
        if title != task.title:
            task.title = title
            changes.append("название")
    if "description" in payload.model_fields_set:
        description = (payload.description or "").strip() or None
        if description != task.description:
            task.description = description
            changes.append("описание")
    if payload.priority is not None:
        _check_priority(payload.priority)
        if payload.priority != task.priority:
            task.priority = payload.priority
            changes.append("приоритет")
    if payload.assignee_id is not None and payload.assignee_id != task.assignee_id:
        person = _assignee(db, payload.assignee_id, user)
        task.assignee_id = person.id
        new_assignee = person
        changes.append("исполнитель")
    start = payload.start_date or task.start_date
    due = payload.due_date or task.due_date
    if start != task.start_date or due != task.due_date:
        _check_dates(start, due)
        if any(step.start_date < start or step.due_date > due for step in task.steps):
            raise TaskError(
                "Новые сроки задачи не вмещают этапы: сначала поправьте этапы",
                status_code=422,
            )
        task.start_date = start
        task.due_date = due
        changes.append("сроки")
    if not changes:
        return _to_detail(task, user)
    task.updated_at = _now()
    if changes == ["описание"]:
        # Правка описания — не повод дёргать исполнителя сообщением.
        db.commit()
        return _to_detail(_load(db, task_id), user)
    changed_important = {"исполнитель", "приоритет", "сроки"} & set(changes)
    _record(
        db,
        user,
        "task.updated",
        task,
        f"Изменена задача «{task.title}»: {', '.join(changes)}",
        audience=_audience(new_assignee or task.assignee) if changed_important else [],
    )
    if new_assignee is not None:
        _record(
            db,
            user,
            "task.assignee_changed",
            task,
            f"Вы сняты с задачи «{task.title}» — её передали другому исполнителю",
            audience=_audience(previous_assignee),
            task_link=False,
        )
    db.commit()
    return _to_detail(_load(db, task_id), user)


_STATUS_FLOW: dict[str, tuple[str, ...]] = {
    "start": ("new",),
    "resume": ("postponed",),
    "postpone": ("new", "in_progress"),
    "cancel": ("new", "in_progress", "postponed"),
    "reopen": ("done", "cancelled"),
}

_STATUS_ACTION_TITLES = {
    "start": "взята в работу",
    "resume": "возобновлена",
    "postpone": "отложена",
    "cancel": "отозвана",
    "reopen": "возвращена в работу",
}


def change_status(
    db: Session, user: User, task_id: uuid.UUID, payload: TaskStatusIn
) -> TaskDetailOut:
    """Смена статуса: закрывает только финальный отчёт, а не эта ручка."""
    if payload.action in ("cancel", "reopen"):
        _lock_dependency_graph(db)
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    action = payload.action
    if action not in _STATUS_FLOW:
        raise TaskError("Неизвестное действие со статусом", status_code=422)
    if action in ("reopen", "cancel"):
        _require_manage(user, task)
    elif user.id not in (task.assignee_id, task.created_by_id) and not can(user, "tasks", "manage"):
        raise TaskError("Действие доступно участникам задачи", status_code=403)
    allowed_from = _STATUS_FLOW[action]
    if task.status not in allowed_from:
        raise TaskError(
            f"В статусе «{TASK_STATUS_TITLES.get(task.status, task.status)}» действие недоступно",
            status_code=409,
        )
    if action == "cancel":
        task.status = "cancelled"
        task.closed_at = _now()
    elif action == "postpone":
        task.status = "postponed"
    elif action == "reopen":
        task.status = "in_progress"
        task.closed_at = None
    else:
        task.status = "in_progress"
    # Уведомления читают зависимые через populate_existing: без flush они
    # перечитали бы старый статус мастера и могли отменить его в памяти до commit.
    db.flush()
    if action == "cancel":
        _notify_dependency_cancelled(db, user, task)
    elif action == "reopen":
        _notify_dependency_reopened(db, user, task)
    task.updated_at = _now()
    summary = f"Задача «{task.title}» {_STATUS_ACTION_TITLES[action]}"
    if action == "reopen":
        _record(
            db,
            user,
            "task.reopened",
            task,
            summary,
            audience=_audience(task.assignee),
        )
    else:
        _record(
            db,
            user,
            "task.status_changed",
            task,
            summary,
            audience=_audience(task.assignee),
            payload={"status": task.status},
        )
    db.commit()
    return _to_detail(_load(db, task_id), user)


def reschedule_task(
    db: Session, user: User, task_id: uuid.UUID, payload: TaskRescheduleIn
) -> TaskDetailOut:
    """Перенести задачу: новые сроки; этапы при желании сдвигаются вместе с ней."""
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    _require_manage(user, task)
    if task.status in CLOSED_TASK_STATUSES:
        raise TaskError("Задача закрыта — сначала верните её в работу", status_code=409)
    shift = _display_shift(task)
    start = payload.start_date - timedelta(days=shift)
    due = payload.due_date - timedelta(days=shift)
    _check_dates(start, due)
    delta = (start - task.start_date).days
    if payload.move_steps and delta:
        # Закрытые этапы — история: их даты не переписываем при переносе.
        for step in task.steps:
            if step.is_done:
                continue
            step.start_date = step.start_date + timedelta(days=delta)
            step.due_date = step.due_date + timedelta(days=delta)
    outside = [
        step
        for step in task.steps
        if not step.is_done and (step.start_date < start or step.due_date > due)
    ]
    if outside:
        first = outside[0]
        raise TaskError(
            "Новые сроки не вмещают этапы: "
            f"«{first.title}» идёт {first.start_date:%d.%m.%Y} — {first.due_date:%d.%m.%Y}. "
            "Включите перенос этапов или поправьте их даты",
            status_code=422,
        )
    task.start_date = start
    task.due_date = due
    _renumber(task)
    task.updated_at = _now()
    _record(
        db,
        user,
        "task.updated",
        task,
        f"Задача «{task.title}» перенесена: {task.start_date:%d.%m.%Y} — "
        f"{task.due_date:%d.%m.%Y}",
        audience=_audience(task.assignee),
    )
    db.commit()
    return _to_detail(_load(db, task_id), user)


def add_step(db: Session, user: User, task_id: uuid.UUID, payload: TaskStepIn) -> TaskDetailOut:
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    _require_manage(user, task)
    if task.status in CLOSED_TASK_STATUSES:
        raise TaskError("Задача закрыта — сначала верните её в работу", status_code=409)
    position = max((step.position for step in task.steps), default=-1) + 1
    shift = _display_shift(task)
    start = payload.start_date - timedelta(days=shift)
    due = payload.due_date - timedelta(days=shift)
    _check_step_in_task(task, start, due)
    _check_step_overlap(task, start, due)
    title = _clean_title(payload.title, "Этап")
    task.steps.append(
        TaskStep(
            title=title,
            start_date=start,
            due_date=due,
            is_done=False,
            position=position,
        )
    )
    _renumber(task)
    task.updated_at = _now()
    summary = f"В задаче «{task.title}» новый этап «{title}»"
    _record(
        db,
        user,
        "task.updated",
        task,
        summary,
        audience=_audience(task.assignee),
    )
    db.commit()
    return _to_detail(_load(db, task_id), user)


def _find_step(task: Task, step_id: uuid.UUID) -> TaskStep:
    for step in task.steps:
        if step.id == step_id:
            return step
    raise TaskError("Этап не найден", status_code=404)


def update_step(
    db: Session,
    user: User,
    task_id: uuid.UUID,
    step_id: uuid.UUID,
    payload: TaskStepUpdate,
) -> TaskDetailOut:
    """Этап правит постановщик; закрывается этап только отчётом исполнителя."""
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    _require_manage(user, task)
    if task.status in CLOSED_TASK_STATUSES:
        raise TaskError("Задача закрыта — сначала верните её в работу", status_code=409)
    step = _find_step(task, step_id)
    shift = _display_shift(task)
    shown_start = payload.start_date or step.start_date + timedelta(days=shift)
    shown_due = payload.due_date or step.due_date + timedelta(days=shift)
    start = shown_start - timedelta(days=shift)
    due = shown_due - timedelta(days=shift)
    if payload.title is not None:
        step.title = _clean_title(payload.title, "Этап")
    if payload.start_date is not None or payload.due_date is not None:
        _check_step_in_task(task, start, due)
        _check_step_overlap(task, start, due, skip_id=step.id)
        step.start_date = start
        step.due_date = due
        _renumber(task)
    task.updated_at = _now()
    summary = f"Изменён этап «{step.title}» задачи «{task.title}»"
    _record(db, user, "task.updated", task, summary, audience=_audience(task.assignee))
    db.commit()
    return _to_detail(_load(db, task_id), user)


def delete_step(db: Session, user: User, task_id: uuid.UUID, step_id: uuid.UUID) -> TaskDetailOut:
    _lock_dependency_graph(db)
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    _require_manage(user, task)
    if task.status in CLOSED_TASK_STATUSES:
        raise TaskError("Задача закрыта — сначала верните её в работу", status_code=409)
    step = _find_step(task, step_id)
    if _step_reported(task, step):
        raise TaskError(
            "По этапу уже есть отчёт — этап не удаляем, чтобы не терять историю",
            status_code=409,
        )
    _detach_step_dependents(db, user, task, step)
    task.steps.remove(step)
    _renumber(task)
    task.updated_at = _now()
    summary = f"Удалён этап «{step.title}» задачи «{task.title}»"
    _record(db, user, "task.updated", task, summary, audience=_audience(task.assignee))
    db.commit()
    return _to_detail(_load(db, task_id), user)


def _depends_on(db: Session, start_id: uuid.UUID, target_id: uuid.UUID) -> bool:
    """Есть ли путь по зависимостям от start_id к target_id (для проверки циклов)."""
    seen: set[uuid.UUID] = set()
    stack = [start_id]
    while stack:
        current = stack.pop()
        if current == target_id:
            return True
        if current in seen:
            continue
        seen.add(current)
        rows = db.execute(
            select(TaskDependency.depends_on_task_id).where(TaskDependency.task_id == current)
        ).scalars()
        stack.extend(rows)
    return False


def add_dependency(
    db: Session, user: User, task_id: uuid.UUID, payload: TaskDependencyIn
) -> TaskDetailOut:
    """Поставить зависимость: задача ждёт завершения другой задачи или её этапа."""
    _lock_dependency_graph(db)
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    _require_manage(user, task)
    if task.status in CLOSED_TASK_STATUSES:
        raise TaskError("Задача закрыта — сначала верните её в работу", status_code=409)
    if payload.depends_on_task_id == task.id:
        raise TaskError("Задача не может зависеть от себя", status_code=422)
    prerequisite = _load(db, payload.depends_on_task_id, lock=True)
    _require_view(user, prerequisite)
    step: TaskStep | None = None
    if payload.depends_on_step_id is not None:
        step = _find_step(prerequisite, payload.depends_on_step_id)
    if _depends_on(db, prerequisite.id, task.id):
        raise TaskError(
            "Так получится замкнутый круг зависимостей: выберите другую задачу",
            status_code=422,
        )
    conditions = [
        TaskDependency.task_id == task.id,
        TaskDependency.depends_on_task_id == prerequisite.id,
    ]
    if step is not None:
        conditions.append(TaskDependency.depends_on_step_id == step.id)
    else:
        conditions.append(TaskDependency.depends_on_step_id.is_(None))
    if db.execute(select(TaskDependency.id).where(*conditions)).first():
        raise TaskError("Такая зависимость уже есть", status_code=409)
    db.add(
        TaskDependency(
            task_id=task.id,
            depends_on_task_id=prerequisite.id,
            depends_on_step_id=step.id if step else None,
            created_by_id=user.id,
        )
    )
    task.updated_at = _now()
    _record(
        db,
        user,
        "task.updated",
        task,
        f"Задача «{task.title}» теперь ждёт "
        + (
            f"этап «{step.title}» задачи «{prerequisite.title}»"
            if step
            else f"задачу «{prerequisite.title}»"
        ),
        audience=_audience(task.assignee),
    )
    db.commit()
    db.expire_all()
    return _to_detail(_load(db, task_id), user)


def delete_dependency(
    db: Session, user: User, task_id: uuid.UUID, dependency_id: uuid.UUID
) -> TaskDetailOut:
    _lock_dependency_graph(db)
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    _require_manage(user, task)
    dependency = next((row for row in task.dependencies if row.id == dependency_id), None)
    if dependency is None:
        raise TaskError("Зависимость не найдена", status_code=404)
    label = _dep_label(dependency)
    # Фиксируем дату остановки только если задача действительно ждала.
    was_blocked = bool(_blocked_by(task))
    frozen_start = _effective_dates(task, was_blocked)[0]
    task.dependencies.remove(dependency)
    db.flush()
    if was_blocked:
        _freeze_start(db, user, task, target=frozen_start)
    task.updated_at = _now()
    _record(
        db,
        user,
        "task.updated",
        task,
        f"Задача «{task.title}» больше не ждёт {label}",
        audience=_audience(task.assignee),
    )
    db.commit()
    db.expire_all()
    return _to_detail(_load(db, task_id), user)


def add_report(
    db: Session,
    user: User,
    task_id: uuid.UUID,
    payload: TaskReportIn,
    *,
    uploads: list[UploadFile] | None = None,
) -> TaskDetailOut:
    """Отчёт присылает исполнитель: промежуточный закрывает этап, финальный — задачу.

    Вложения можно передать сразу с отчётом атомарно: отчёт и файлы создаются
    одной транзакцией, поэтому финальный отчёт успевает сохранить файлы до
    закрытия задачи. Обычная загрузка файла в отчёт уже закрытой задачи
    по-прежнему запрещена (см. ``upload_report_file``).
    """
    # Закрытие задачи или этапа может освободить зависимые задачи; этот путь
    # сериализован с изменением графа и не даёт гонкам дат/уведомлений.
    affects_dependencies = payload.kind == "final" or payload.step_id is not None
    if affects_dependencies:
        _lock_dependency_graph(db)
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    if user.id != task.assignee_id:
        raise TaskError("Отчёт по задаче присылает исполнитель", status_code=403)
    blocked = _blocked_by(task)
    if blocked:
        raise TaskError("Задача ждёт завершения: " + "; ".join(blocked), status_code=409)
    if payload.kind not in REPORT_KINDS:
        raise TaskError("Отчёт: промежуточный или финальный", status_code=422)
    if task.status in CLOSED_TASK_STATUSES:
        raise TaskError("Задача закрыта — сначала верните её в работу", status_code=409)
    text = payload.text.strip()
    if len(text) < 3:
        raise TaskError("Опишите, что сделано: не короче 3 символов", status_code=422)
    step: TaskStep | None = None
    if payload.step_id is not None:
        if payload.kind != "interim":
            raise TaskError("Финальный отчёт — по задаче целиком, без этапа", status_code=422)
        step = _find_step(task, payload.step_id)
        db.execute(select(TaskStep.id).where(TaskStep.id == step.id).with_for_update())
        db.refresh(step)
        if step.is_done or _step_reported(task, step):
            raise TaskError("Этап уже закрыт отчётом", status_code=409)

    prepared_uploads: list[tuple[str, str, bytes, str]] = []
    if uploads:
        if len(uploads) > FILES_PER_REPORT:
            raise TaskError(f"К отчёту можно приложить не больше {FILES_PER_REPORT} файлов")
        prepared_uploads = [_validated_report_upload(upload) for upload in uploads]

    if payload.kind == "final":
        open_steps = [row for row in task.steps if not row.is_done]
        if open_steps:
            names = ", ".join(f"«{row.title}»" for row in open_steps)
            raise TaskError(f"Сначала закройте этапы отчётами: {names}", status_code=409)
        report = TaskReport(author_id=user.id, kind="final", progress=100, text=text)
        task.status = "done"
        task.closed_at = _now()
    else:
        report = TaskReport(
            author_id=user.id,
            kind="interim",
            step_id=step.id if step else None,
            progress=payload.progress,
            text=text,
        )
        if step is not None:
            step.is_done = True
            # Готовность задачи по этапам — доля закрытых, а не процент из отчёта.
            total = len(task.steps) or 1
            closed = sum(1 for row in task.steps if row.is_done)
            report.progress = round(closed / total * 100)
        if task.status in ("new", "postponed"):
            task.status = "in_progress"

    written_paths: list[Path] = []
    try:
        for name, extension, content, content_type in prepared_uploads:
            stored_name, path = _write_report_file(task.id, extension, content)
            written_paths.append(path)
            report.files.append(
                TaskReportFile(
                    task_id=task.id,
                    original_name=name[:255],
                    stored_name=stored_name,
                    size_bytes=len(content),
                    content_type=content_type,
                    uploaded_by_id=user.id,
                )
            )
        task.updated_at = _now()
        task.reports.append(report)
        try:
            db.flush()
        except IntegrityError as exc:
            raise TaskError("Этап уже закрыт отчётом", status_code=409) from exc
        if affects_dependencies:
            _unfreeze_dependents(db, user, task)

        creator = task.created_by
        if payload.kind == "final":
            summary = f"Задача «{task.title}» выполнена — финальный отчёт"
            _record(
                db,
                user,
                "task.done",
                task,
                summary,
                audience=_audience(creator),
            )
        else:
            if step is not None:
                summary = (
                    f"Этап «{step.title}» задачи «{task.title}» закрыт — "
                    f"промежуточный отчёт, готовность {report.progress} %"
                )
            else:
                summary = f"Отчёт по задаче «{task.title}»: готовность {report.progress} %"
            _record(
                db,
                user,
                "task.report_added",
                task,
                summary,
                # Промежуточный отчёт без закрытия этапа остаётся в карточке
                # задачи и не создаёт уведомление.
                audience=_audience(creator) if step is not None else [],
                payload={"progress": report.progress, "step_id": str(step.id) if step else None},
            )
        db.commit()
    except Exception:
        db.rollback()
        for path in written_paths:
            path.unlink(missing_ok=True)
        raise
    return _to_detail(_load(db, task_id), user)


def _report_of(task: Task, report_id: uuid.UUID) -> TaskReport:
    for report in task.reports:
        if report.id == report_id:
            return report
    raise TaskError("Отчёт не найден", status_code=404)


def _validated_report_upload(upload: UploadFile) -> tuple[str, str, bytes, str]:
    """Проверить файл отчёта и вернуть имя, расширение, содержимое и content-type."""
    name = Path(upload.filename or "файл").name
    extension = Path(name).suffix.lower()
    if extension not in FILE_EXTENSIONS:
        raise TaskError(
            "Такой файл приложить нельзя: pdf, xlsx, docx, картинки или zip",
            status_code=415,
        )
    content = upload.file.read(FILE_MAX_BYTES + 1)
    if len(content) > FILE_MAX_BYTES:
        raise TaskError("Файл больше 10 МБ", status_code=413)
    if not content:
        raise TaskError("Файл пустой", status_code=422)
    return name, extension, content, upload.content_type or "application/octet-stream"


def _write_report_file(task_id: uuid.UUID, extension: str, content: bytes) -> tuple[str, Path]:
    """Записать файл отчёта на диск и вернуть сохранённое имя и путь."""
    folder = ATTACHMENTS_DIR / str(task_id)
    folder.mkdir(parents=True, exist_ok=True)
    stored_name = f"{uuid.uuid4().hex}{extension}"
    path = folder / stored_name
    try:
        path.write_bytes(content)
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return stored_name, path


def upload_report_file(
    db: Session,
    user: User,
    task_id: uuid.UUID,
    report_id: uuid.UUID,
    upload: UploadFile,
) -> TaskReportFileOut:
    """Прикрепить файл к отчёту: проверяем права, размер, тип и количество."""
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    if user.id not in (task.assignee_id, task.created_by_id) and not can(user, "tasks", "manage"):
        raise TaskError("Приложить файл может исполнитель или постановщик", status_code=403)
    if task.status in CLOSED_TASK_STATUSES:
        raise TaskError("Задача закрыта — сначала верните её в работу", status_code=409)
    locked_id = db.execute(
        select(TaskReport.id).where(TaskReport.id == report_id).with_for_update()
    ).scalar_one_or_none()
    report = db.get(TaskReport, report_id) if locked_id is not None else None
    if report is None or report.task_id != task.id:
        raise TaskError("Отчёт не найден", status_code=404)
    files_count = db.execute(
        select(func.count())
        .select_from(TaskReportFile)
        .where(TaskReportFile.report_id == report.id)
    ).scalar_one()
    if files_count >= FILES_PER_REPORT:
        raise TaskError(f"К отчёту можно приложить не больше {FILES_PER_REPORT} файлов")
    name, extension, content, content_type = _validated_report_upload(upload)
    stored_name, path = _write_report_file(task.id, extension, content)
    record = TaskReportFile(
        task_id=task.id,
        original_name=name[:255],
        stored_name=stored_name,
        size_bytes=len(content),
        content_type=content_type,
        uploaded_by_id=user.id,
    )
    report.files.append(record)
    try:
        db.flush()
        db.commit()
    except Exception:
        db.rollback()
        path.unlink(missing_ok=True)
        raise
    db.refresh(record)
    return TaskReportFileOut(
        id=record.id,
        original_name=record.original_name,
        size_bytes=record.size_bytes,
        content_type=record.content_type,
        uploaded_by_name=user.full_name,
        created_at=record.created_at,
    )


def report_file_path(
    db: Session,
    user: User,
    task_id: uuid.UUID,
    report_id: uuid.UUID,
    file_id: uuid.UUID,
) -> tuple[Path, str, str]:
    """Путь к файлу и имя для скачивания; права проверяются по задаче."""
    task = _load(db, task_id)
    _require_view(user, task)
    file = db.get(TaskReportFile, file_id)
    if file is None or file.task_id != task.id or file.report_id != report_id:
        raise TaskError("Файл не найден", status_code=404)
    path = ATTACHMENTS_DIR / str(task.id) / file.stored_name
    if not path.is_file():
        raise TaskError("Файл потерян на диске", status_code=404)
    return path, file.original_name, file.content_type


def delete_report_file(
    db: Session,
    user: User,
    task_id: uuid.UUID,
    report_id: uuid.UUID,
    file_id: uuid.UUID,
) -> None:
    task = _load(db, task_id, lock=True)
    _require_view(user, task)
    file = db.get(TaskReportFile, file_id)
    if file is None or file.task_id != task.id or file.report_id != report_id:
        raise TaskError("Файл не найден", status_code=404)
    report = db.get(TaskReport, file.report_id)
    allowed = (
        can(user, "tasks", "manage")
        or user.id == file.uploaded_by_id
        or (report is not None and report.author_id == user.id)
    )
    if not allowed:
        raise TaskError("Удалить файл может автор отчёта или директор", status_code=403)
    if task.status in CLOSED_TASK_STATUSES:
        raise TaskError("Задача закрыта — файлы менять нельзя", status_code=409)
    (ATTACHMENTS_DIR / str(task.id) / file.stored_name).unlink(missing_ok=True)
    db.delete(file)
    db.commit()


def delete_task(db: Session, user: User, task_id: uuid.UUID) -> None:
    """Удалить задачу можно, только пока по ней нет отчётов."""
    _lock_dependency_graph(db)
    locked = db.execute(
        select(Task.id).where(Task.id == task_id).with_for_update()
    ).scalar_one_or_none()
    if locked is None:
        raise TaskError("Задача не найдена", status_code=404)
    task = _load(db, task_id)
    _require_view(user, task)
    _require_manage(user, task)
    if task.reports:
        raise TaskError(
            "По задаче уже есть отчёты — её можно отменить, но не удалить",
            status_code=409,
        )
    _detach_task_dependents(db, user, task)
    folder = ATTACHMENTS_DIR / str(task.id)
    if folder.is_dir():
        for file in folder.iterdir():
            file.unlink(missing_ok=True)
        folder.rmdir()
    _record(
        db,
        user,
        "task.deleted",
        task,
        f"Задача «{task.title}» удалена",
        audience=_audience(task.assignee),
        task_link=False,
    )
    db.delete(task)
    db.commit()

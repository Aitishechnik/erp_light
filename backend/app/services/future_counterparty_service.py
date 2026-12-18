"""Контрагенты будущих периодов: планируем клиента или поставщика, которого ещё нет в 1С.

Заглушка — обычная карточка ``Counterparty`` с признаком ``is_future``: планы
продаж, корректировки, помесячные планы, итоги месяца и поступления ссылаются
на неё обычным ``client_id`` / ``supplier_id`` и не требуют отдельных веток.
В обычном справочнике и списках выбора её нет, если не запросить явно.

Жизненный цикл: создать по названию и ролям → планировать → когда контрагент
появился в 1С, привязать к реальной карточке. Привязка переносит все ссылки
(совпадающие строки складывает) и удаляет заглушку; отменить её нельзя, поэтому
действие пишется в журнал. Если 1С присылает ровно такое же название, заглушка
признаётся реальной автоматически — это делает загрузка выгрузок (import_service
и receipt_import_service).
"""

from __future__ import annotations

import uuid
from decimal import Decimal
from typing import Any

from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.counterparties import Counterparty, name_key
from app.models.domain import Batch
from app.models.monthly_plans import (
    MonthlySalesPlan,
    MonthlySalesPlanEvent,
    MonthlySalesPlanItem,
)
from app.models.planning import (
    SalesPlan,
    SalesPlanCorrection,
    SalesPlanCorrectionItem,
    SalesPlanItem,
)
from app.models.sales import DeviationReason, MonthResult, SalesFact, SalesFactUnmatched
from app.schemas.counterparties import (
    FutureCounterpartyBindOut,
    FutureCounterpartyIn,
    FutureCounterpartyOut,
    FutureCounterpartyUpdate,
)
from app.services.client_product_service import move_counterparty_bindings
from app.services.directory_service import DirectoryError
from app.services.month_lock import lock_months

OPEN_CORRECTION_STATUSES = ("draft", "on_review")

# Поле-признак → ключ роли в API («customer», «local_supplier», «import_supplier»).
ROLE_FIELDS: tuple[tuple[str, str], ...] = (
    ("is_customer", "customer"),
    ("is_local_supplier", "local_supplier"),
    ("is_import_supplier", "import_supplier"),
)


def _uuid(value: object) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(value))
    except (TypeError, ValueError):
        return None


def _require_future(db: Session, counterparty_id: uuid.UUID) -> Counterparty:
    row = db.get(Counterparty, counterparty_id)
    if row is None or not row.is_future:
        raise DirectoryError("Будущий контрагент не найден", status_code=404)
    return row


def _check_roles(is_customer: bool, is_local_supplier: bool, is_import_supplier: bool) -> None:
    if not (is_customer or is_local_supplier or is_import_supplier):
        raise DirectoryError("Отметьте роль: покупатель, местный поставщик или импортный поставщик")


def _check_name(db: Session, name: str, *, exclude_id: uuid.UUID | None = None) -> str:
    """Название заглушки не должно дублировать уже существующую карточку."""
    clean = " ".join(name.split()).strip()
    if not clean:
        raise DirectoryError("Укажите наименование контрагента")
    existing = (
        db.execute(select(Counterparty).where(Counterparty.name_key == name_key(clean)))
        .scalars()
        .one_or_none()
    )
    if existing is not None and existing.id != exclude_id:
        raise DirectoryError(
            f"Контрагент «{existing.name}» уже есть — выберите его в списке", status_code=409
        )
    return clean


def _plan_usage(db: Session, counterparty_ids: set[uuid.UUID]) -> dict[uuid.UUID, dict[str, Any]]:
    """Планы продаж: строки, планы, годы и пары «план + клиент» из черновиков."""
    usage: dict[uuid.UUID, dict[str, Any]] = {
        counterparty_id: {"plan_ids": set(), "years": set(), "rows": 0, "pairs": set()}
        for counterparty_id in counterparty_ids
    }
    item_rows = db.execute(
        select(
            SalesPlanItem.client_id,
            SalesPlanItem.plan_id,
            SalesPlan.year,
        )
        .join(SalesPlan, SalesPlan.id == SalesPlanItem.plan_id)
        .where(SalesPlanItem.client_id.in_(counterparty_ids))
    ).all()
    for client_id, plan_id, year in item_rows:
        row = usage[client_id]
        row["plan_ids"].add(plan_id)
        row["years"].add(year)
        row["rows"] += 1

    draft_plans = db.execute(
        select(SalesPlan.id, SalesPlan.year, SalesPlan.draft_clients, SalesPlan.draft_rows).where(
            or_(SalesPlan.draft_clients.isnot(None), SalesPlan.draft_rows.isnot(None))
        )
    ).all()
    for plan_id, year, draft_clients, draft_rows in draft_plans:
        for draft in draft_clients or []:
            client_id = _uuid(draft.get("client_id"))
            if client_id not in usage:
                continue
            usage[client_id]["plan_ids"].add(plan_id)
            usage[client_id]["years"].add(year)
        for draft in draft_rows or []:
            client_id = _uuid(draft.get("client_id"))
            product_id = _uuid(draft.get("product_id"))
            if client_id not in usage or product_id is None:
                continue
            row = usage[client_id]
            row["plan_ids"].add(plan_id)
            row["years"].add(year)
            # Одна пара «клиент + позиция» в плане — одна строка, даже если
            # она попала и в черновик, и в сохранённые строки.
            pair = (plan_id, product_id)
            if pair not in row["pairs"]:
                row["pairs"].add(pair)
                row["rows"] += 1
    return usage


def _other_usage(db: Session, counterparty_ids: set[uuid.UUID]) -> dict[uuid.UUID, dict[str, Any]]:
    """Корректировки, помесячные планы, итоги месяца и поступления."""
    usage: dict[uuid.UUID, dict[str, Any]] = {
        counterparty_id: {"count": 0, "years": set()} for counterparty_id in counterparty_ids
    }

    corrections = db.execute(
        select(SalesPlanCorrectionItem.client_id, SalesPlan.year, func.count())
        .join(
            SalesPlanCorrection,
            SalesPlanCorrection.id == SalesPlanCorrectionItem.correction_id,
        )
        .join(SalesPlan, SalesPlan.id == SalesPlanCorrection.plan_id)
        .where(SalesPlanCorrectionItem.client_id.in_(counterparty_ids))
        .group_by(SalesPlanCorrectionItem.client_id, SalesPlan.year)
    ).all()
    for client_id, year, count in corrections:
        usage[client_id]["count"] += count
        usage[client_id]["years"].add(year)

    monthly = db.execute(
        select(MonthlySalesPlanItem.client_id, MonthlySalesPlan.year, func.count())
        .join(MonthlySalesPlan, MonthlySalesPlan.id == MonthlySalesPlanItem.plan_id)
        .where(MonthlySalesPlanItem.client_id.in_(counterparty_ids))
        .group_by(MonthlySalesPlanItem.client_id, MonthlySalesPlan.year)
    ).all()
    for client_id, year, count in monthly:
        usage[client_id]["count"] += count
        usage[client_id]["years"].add(year)

    monthly_events = db.execute(
        select(MonthlySalesPlanEvent.client_id, MonthlySalesPlan.year, func.count())
        .join(MonthlySalesPlan, MonthlySalesPlan.id == MonthlySalesPlanEvent.plan_id)
        .where(MonthlySalesPlanEvent.client_id.in_(counterparty_ids))
        .group_by(MonthlySalesPlanEvent.client_id, MonthlySalesPlan.year)
    ).all()
    for client_id, year, count in monthly_events:
        usage[client_id]["count"] += count
        usage[client_id]["years"].add(year)

    for column, year_column in (
        (SalesFact.client_id, SalesFact.year),
        (SalesFactUnmatched.client_id, SalesFactUnmatched.year),
        (DeviationReason.client_id, DeviationReason.year),
    ):
        rows = db.execute(
            select(column, year_column, func.count())
            .where(column.in_(counterparty_ids))
            .group_by(column, year_column)
        ).all()
        for client_id, year, count in rows:
            usage[client_id]["count"] += count
            usage[client_id]["years"].add(year)

    batches = db.execute(
        select(Batch.supplier_id, Batch.batch_date).where(Batch.supplier_id.in_(counterparty_ids))
    ).all()
    for supplier_id, batch_date in batches:
        if supplier_id is None:
            continue
        usage[supplier_id]["count"] += 1
        if batch_date is not None:
            usage[supplier_id]["years"].add(batch_date.year)
    return usage


def list_future_counterparties(db: Session) -> list[FutureCounterpartyOut]:
    """Список заглушек: роли, использование в планах и документах, можно ли удалить."""
    rows = (
        db.execute(
            select(Counterparty).where(Counterparty.is_future.is_(True)).order_by(Counterparty.name)
        )
        .scalars()
        .all()
    )
    if not rows:
        return []
    ids = {row.id for row in rows}
    plans = _plan_usage(db, ids)
    others = _other_usage(db, ids)
    result: list[FutureCounterpartyOut] = []
    for row in rows:
        plan = plans[row.id]
        other = others[row.id]
        result.append(
            FutureCounterpartyOut(
                id=row.id,
                name=row.name,
                is_customer=row.is_customer,
                is_local_supplier=row.is_local_supplier,
                is_import_supplier=row.is_import_supplier,
                created_at=row.created_at,
                plans_count=len(plan["plan_ids"]),
                rows_count=plan["rows"],
                other_documents=other["count"],
                years=sorted(plan["years"] | other["years"]),
                delete_allowed=not any(_references(db, row.id).values()),
            )
        )
    return result


def create_future_counterparty(db: Session, payload: FutureCounterpartyIn) -> Counterparty:
    """Завести заглушку по названию: код и ИНН появятся вместе с карточкой 1С."""
    _check_roles(payload.is_customer, payload.is_local_supplier, payload.is_import_supplier)
    name = _check_name(db, payload.name)
    row = Counterparty(
        name=name,
        name_key=name_key(name),
        is_customer=payload.is_customer,
        is_local_supplier=payload.is_local_supplier,
        is_import_supplier=payload.is_import_supplier,
        is_active=True,
        source="manual",
        is_future=True,
    )
    db.add(row)
    try:
        db.commit()
    except IntegrityError as exc:  # pragma: no cover - защита от гонки по названию
        db.rollback()
        raise DirectoryError(
            f"Контрагент «{name}» уже есть в справочнике", status_code=409
        ) from exc
    db.refresh(row)
    return row


def update_future_counterparty(
    db: Session, counterparty_id: uuid.UUID, payload: FutureCounterpartyUpdate
) -> Counterparty:
    row = _require_future(db, counterparty_id)
    data = payload.model_dump(exclude_unset=True)
    if data.get("name") is not None:
        name = _check_name(db, str(data["name"]), exclude_id=row.id)
        row.name = name
        row.name_key = name_key(name)
    for field, _key in ROLE_FIELDS:
        if data.get(field) is not None:
            setattr(row, field, bool(data[field]))
    _check_roles(row.is_customer, row.is_local_supplier, row.is_import_supplier)
    db.commit()
    db.refresh(row)
    return row


def _references(db: Session, counterparty_id: uuid.UUID) -> dict[str, int]:
    """Все живые ссылки на заглушку. Состав черновика без количеств сюда не входит."""
    return {
        "plan_rows": db.scalar(
            select(func.count())
            .select_from(SalesPlanItem)
            .where(SalesPlanItem.client_id == counterparty_id)
        )
        or 0,
        "corrections": db.scalar(
            select(func.count())
            .select_from(SalesPlanCorrectionItem)
            .where(SalesPlanCorrectionItem.client_id == counterparty_id)
        )
        or 0,
        "monthly": db.scalar(
            select(func.count())
            .select_from(MonthlySalesPlanItem)
            .where(MonthlySalesPlanItem.client_id == counterparty_id)
        )
        or 0,
        "monthly_events": db.scalar(
            select(func.count())
            .select_from(MonthlySalesPlanEvent)
            .where(MonthlySalesPlanEvent.client_id == counterparty_id)
        )
        or 0,
        "facts": db.scalar(
            select(func.count())
            .select_from(SalesFact)
            .where(SalesFact.client_id == counterparty_id)
        )
        or 0,
        "unmatched": db.scalar(
            select(func.count())
            .select_from(SalesFactUnmatched)
            .where(SalesFactUnmatched.client_id == counterparty_id)
        )
        or 0,
        "reasons": db.scalar(
            select(func.count())
            .select_from(DeviationReason)
            .where(DeviationReason.client_id == counterparty_id)
        )
        or 0,
        "batches": db.scalar(
            select(func.count()).select_from(Batch).where(Batch.supplier_id == counterparty_id)
        )
        or 0,
    }


def _strip_draft_mentions(db: Session, counterparty_id: uuid.UUID) -> None:
    """Убрать заглушку из состава черновика: без количеств это не движение."""
    plans = (
        db.execute(
            select(SalesPlan).where(
                or_(SalesPlan.draft_clients.isnot(None), SalesPlan.draft_rows.isnot(None))
            )
        )
        .scalars()
        .all()
    )
    for plan in plans:
        clients = plan.draft_clients or []
        kept_clients = [row for row in clients if _uuid(row.get("client_id")) != counterparty_id]
        if len(kept_clients) != len(clients):
            plan.draft_clients = kept_clients
        rows = plan.draft_rows or []
        kept_rows = [row for row in rows if _uuid(row.get("client_id")) != counterparty_id]
        if len(kept_rows) != len(rows):
            plan.draft_rows = kept_rows


def delete_future_counterparty(db: Session, counterparty_id: uuid.UUID) -> None:
    """Удалить неиспользованную заглушку; использованную можно только привязать."""
    row = _require_future(db, counterparty_id)
    used = {key: count for key, count in _references(db, counterparty_id).items() if count}
    if used:
        raise DirectoryError(
            "Контрагент уже использован в планах или документах — удалить нельзя. "
            "Привяжите его к реальному контрагенту.",
            status_code=409,
        )
    _strip_draft_mentions(db, counterparty_id)
    db.delete(row)
    db.commit()


def _open_correction_blocks(db: Session, counterparty_id: uuid.UUID) -> bool:
    return bool(
        db.scalar(
            select(func.count())
            .select_from(SalesPlanCorrectionItem)
            .join(
                SalesPlanCorrection,
                SalesPlanCorrection.id == SalesPlanCorrectionItem.correction_id,
            )
            .where(
                SalesPlanCorrectionItem.client_id == counterparty_id,
                SalesPlanCorrection.status.in_(OPEN_CORRECTION_STATUSES),
            )
        )
    )


def _touched_months(db: Session, counterparty_ids: set[uuid.UUID]) -> set[tuple[int, int]]:
    """Месяцы, документы которых изменит слияние source → target."""
    periods: set[tuple[int, int]] = set()
    queries = (
        select(SalesPlan.year, SalesPlanItem.month)
        .join(SalesPlanItem, SalesPlanItem.plan_id == SalesPlan.id)
        .where(SalesPlanItem.client_id.in_(counterparty_ids)),
        select(SalesPlan.year, SalesPlanCorrectionItem.month)
        .join(
            SalesPlanCorrection,
            SalesPlanCorrectionItem.correction_id == SalesPlanCorrection.id,
        )
        .join(SalesPlan, SalesPlan.id == SalesPlanCorrection.plan_id)
        .where(SalesPlanCorrectionItem.client_id.in_(counterparty_ids)),
        select(MonthlySalesPlan.year, MonthlySalesPlan.month)
        .join(MonthlySalesPlanItem, MonthlySalesPlanItem.plan_id == MonthlySalesPlan.id)
        .where(MonthlySalesPlanItem.client_id.in_(counterparty_ids)),
        select(MonthlySalesPlan.year, MonthlySalesPlan.month)
        .join(MonthlySalesPlanEvent, MonthlySalesPlanEvent.plan_id == MonthlySalesPlan.id)
        .where(MonthlySalesPlanEvent.client_id.in_(counterparty_ids)),
        select(SalesFact.year, SalesFact.month).where(SalesFact.client_id.in_(counterparty_ids)),
        select(SalesFactUnmatched.year, SalesFactUnmatched.month).where(
            SalesFactUnmatched.client_id.in_(counterparty_ids)
        ),
        select(DeviationReason.year, DeviationReason.month).where(
            DeviationReason.client_id.in_(counterparty_ids)
        ),
    )
    for query in queries:
        periods.update(
            (int(year), int(month))
            for year, month in db.execute(query).all()
            if 1 <= int(month) <= 12
        )
    return periods


def _lock_open_months(db: Session, counterparty_ids: set[uuid.UUID]) -> None:
    """Не дать привязке изменить закрытый месяц и сериализовать её с закрытием."""
    locked: set[tuple[int, int]] = set()
    while True:
        periods = _touched_months(db, counterparty_ids)
        new = periods - locked
        if new:
            lock_months(db, new)
            locked.update(new)
            # Пока ждали lock, могли появиться ссылки ещё на один месяц.
            continue
        break
    years = {year for year, _month in periods}
    closed = (
        set(
            (int(year), int(month))
            for year, month in db.execute(
                select(MonthResult.year, MonthResult.month).where(
                    MonthResult.year.in_(years), MonthResult.status == "closed"
                )
            ).all()
        )
        if years
        else set()
    )
    if closed & periods:
        labels = ", ".join(f"{month:02d}.{year}" for year, month in sorted(closed & periods))
        raise DirectoryError(
            f"Нельзя привязать: закрыты месяцы {labels}. Откройте месяц заново и повторите.",
            status_code=409,
        )


def _merge_plan_items(
    db: Session, source: Counterparty, target: Counterparty
) -> tuple[int, set[uuid.UUID]]:
    """Перенести строки плана; совпадение «план + позиция + месяц» складывается."""
    rows = (
        db.execute(select(SalesPlanItem).where(SalesPlanItem.client_id == source.id))
        .scalars()
        .all()
    )
    plan_ids: set[uuid.UUID] = set()
    for row in rows:
        plan_ids.add(row.plan_id)
        existing = (
            db.execute(
                select(SalesPlanItem).where(
                    SalesPlanItem.plan_id == row.plan_id,
                    SalesPlanItem.client_id == target.id,
                    SalesPlanItem.product_id == row.product_id,
                    SalesPlanItem.month == row.month,
                )
            )
            .scalars()
            .one_or_none()
        )
        if existing is not None and existing.id != row.id:
            existing.quantity = existing.quantity + row.quantity
            db.delete(row)
        else:
            row.client_id = target.id
    return len(rows), plan_ids


def _merge_correction_items(db: Session, source: Counterparty, target: Counterparty) -> int:
    rows = (
        db.execute(
            select(SalesPlanCorrectionItem).where(SalesPlanCorrectionItem.client_id == source.id)
        )
        .scalars()
        .all()
    )
    for row in rows:
        existing = (
            db.execute(
                select(SalesPlanCorrectionItem).where(
                    SalesPlanCorrectionItem.correction_id == row.correction_id,
                    SalesPlanCorrectionItem.client_id == target.id,
                    SalesPlanCorrectionItem.product_id == row.product_id,
                    SalesPlanCorrectionItem.month == row.month,
                )
            )
            .scalars()
            .one_or_none()
        )
        if existing is not None and existing.id != row.id:
            existing.quantity = existing.quantity + row.quantity
            existing.current_quantity = (existing.current_quantity or Decimal("0")) + (
                row.current_quantity or Decimal("0")
            )
            if existing.notes is None:
                existing.notes = row.notes
            db.delete(row)
        else:
            row.client_id = target.id
    return len(rows)


def _merge_monthly_items(db: Session, source: Counterparty, target: Counterparty) -> int:
    rows = (
        db.execute(select(MonthlySalesPlanItem).where(MonthlySalesPlanItem.client_id == source.id))
        .scalars()
        .all()
    )
    for row in rows:
        existing = (
            db.execute(
                select(MonthlySalesPlanItem).where(
                    MonthlySalesPlanItem.plan_id == row.plan_id,
                    MonthlySalesPlanItem.client_id == target.id,
                    MonthlySalesPlanItem.product_id == row.product_id,
                )
            )
            .scalars()
            .one_or_none()
        )
        if existing is not None and existing.id != row.id:
            existing.annual_quantity = existing.annual_quantity + row.annual_quantity
            existing.quantity = existing.quantity + row.quantity
            if existing.reason is None:
                existing.reason = row.reason
            db.delete(row)
        else:
            row.client_id = target.id
    db.execute(
        update(MonthlySalesPlanEvent)
        .where(MonthlySalesPlanEvent.client_id == source.id)
        .values(client_id=target.id)
    )
    return len(rows)


def _merge_facts(db: Session, source: Counterparty, target: Counterparty) -> int:
    """Продажи за месяц: совпадение «год + месяц + позиция» складывается."""
    rows = db.execute(select(SalesFact).where(SalesFact.client_id == source.id)).scalars().all()
    for row in rows:
        existing = (
            db.execute(
                select(SalesFact).where(
                    SalesFact.year == row.year,
                    SalesFact.month == row.month,
                    SalesFact.client_id == target.id,
                    SalesFact.product_id == row.product_id,
                )
            )
            .scalars()
            .one_or_none()
        )
        if existing is not None and existing.id != row.id:
            existing.quantity = existing.quantity + row.quantity
            existing.amount_rub = existing.amount_rub + row.amount_rub
            existing.discount_rub = existing.discount_rub + row.discount_rub
            db.delete(row)
        else:
            row.client_id = target.id
    return len(rows)


def _merge_reasons(db: Session, source: Counterparty, target: Counterparty) -> int:
    """Причины отклонений: при совпадении ключа остаётся причина цели."""
    rows = (
        db.execute(select(DeviationReason).where(DeviationReason.client_id == source.id))
        .scalars()
        .all()
    )
    for row in rows:
        existing = (
            db.execute(
                select(DeviationReason).where(
                    DeviationReason.year == row.year,
                    DeviationReason.month == row.month,
                    DeviationReason.client_id == target.id,
                    DeviationReason.product_id == row.product_id,
                )
            )
            .scalars()
            .one_or_none()
        )
        if existing is not None and existing.id != row.id:
            db.delete(row)
        else:
            row.client_id = target.id
    return len(rows)


def _move_unmatched(db: Session, source: Counterparty, target: Counterparty) -> int:
    result = db.execute(
        update(SalesFactUnmatched)
        .where(SalesFactUnmatched.client_id == source.id)
        .values(client_id=target.id)
    )
    return int(result.rowcount or 0)


def _merge_batches(db: Session, source: Counterparty, target: Counterparty) -> int:
    """Поступления: ссылка на поставщика и текст, если он был названием заглушки."""
    rows = db.execute(select(Batch).where(Batch.supplier_id == source.id)).scalars().all()
    for row in rows:
        row.supplier_id = target.id
        if row.supplier and name_key(row.supplier) == source.name_key:
            row.supplier = target.name
    return len(rows)


def _move_draft_mentions(db: Session, source: Counterparty, target: Counterparty) -> int:
    """Заменить клиента в составе черновиков: пары «клиент + позиция» не дублируются."""
    plans = (
        db.execute(
            select(SalesPlan).where(
                or_(SalesPlan.draft_clients.isnot(None), SalesPlan.draft_rows.isnot(None))
            )
        )
        .scalars()
        .all()
    )
    moved = 0
    for plan in plans:
        rows = plan.draft_rows or []
        rows_replaced = 0
        seen: set[tuple[str, str]] = set()
        merged_rows: list[dict[str, str]] = []
        for row in rows:
            client_id = str(row.get("client_id") or "")
            if _uuid(client_id) == source.id:
                client_id = str(target.id)
                rows_replaced += 1
            product_id = str(row.get("product_id") or "")
            pair = (client_id, product_id)
            if pair in seen:
                continue
            seen.add(pair)
            merged_rows.append({**row, "client_id": client_id})
        if rows_replaced:
            plan.draft_rows = merged_rows
            moved += rows_replaced

        clients = plan.draft_clients or []
        clients_replaced = 0
        seen_clients: set[str] = set()
        merged_clients: list[dict[str, str]] = []
        for row in clients:
            client_id = str(row.get("client_id") or "")
            if _uuid(client_id) == source.id:
                client_id = str(target.id)
                clients_replaced += 1
            if client_id in seen_clients:
                continue
            seen_clients.add(client_id)
            merged_clients.append({**row, "client_id": client_id})
        if clients_replaced:
            plan.draft_clients = merged_clients
            moved += clients_replaced
    return moved


def bind_future_counterparty(
    db: Session, counterparty_id: uuid.UUID, target_id: uuid.UUID
) -> FutureCounterpartyBindOut:
    """Заменить заглушку реальным контрагентом во всех планах и документах."""
    source = _require_future(db, counterparty_id)
    target = db.get(Counterparty, target_id)
    if target is None:
        raise DirectoryError("Контрагент не найден", status_code=404)
    if target.is_future:
        raise DirectoryError("Привязать можно только к реальному контрагенту из 1С")
    if not target.is_active:
        raise DirectoryError(f"Контрагент «{target.name}» отключён")
    if source.id == target.id:
        raise DirectoryError("Это тот же самый контрагент")
    # Строки target могут измениться только при совпадении с источником в том же
    # месяце, поэтому достаточно его месяцев. Старые закрытые факты одного
    # target, к которым source не привязан, привязку не блокируют.
    _lock_open_months(db, {source.id})
    if _open_correction_blocks(db, source.id):
        raise DirectoryError(
            "Контрагент есть в открытой корректировке плана — сначала утвердите или отмените её",
            status_code=409,
        )

    references = _references(db, source.id)
    usage = _plan_usage(db, {source.id})[source.id]
    other_usage = _other_usage(db, {source.id})[source.id]
    draft_plans = set(usage["plan_ids"])

    # Роли заглушки переносятся на цель: планы покупателя не должны ссылаться
    # на контрагента без признака покупателя.
    roles_added: list[str] = []
    for field, key in ROLE_FIELDS:
        if getattr(source, field) and not getattr(target, field):
            setattr(target, field, True)
            roles_added.append(key)
    if target.manager_id is None and source.manager_id is not None:
        target.manager_id = source.manager_id

    try:
        plan_rows, plan_ids = _merge_plan_items(db, source, target)
        plan_ids |= draft_plans
        correction_rows = _merge_correction_items(db, source, target)
        monthly_rows = _merge_monthly_items(db, source, target)
        fact_rows = _merge_facts(db, source, target)
        reason_rows = _merge_reasons(db, source, target)
        unmatched_rows = _move_unmatched(db, source, target)
        batch_rows = _merge_batches(db, source, target)
        _move_draft_mentions(db, source, target)
        move_counterparty_bindings(db, source.id, target.id)
        db.flush()
        db.delete(source)
        db.commit()
    except IntegrityError as exc:  # pragma: no cover - защита от гонки при слиянии
        db.rollback()
        raise DirectoryError(
            "Не удалось привязать: контрагент уже используется в этих же данных. "
            "Проверьте планы и повторите.",
            status_code=409,
        ) from exc

    other_rows = (
        correction_rows
        + monthly_rows
        + fact_rows
        + reason_rows
        + unmatched_rows
        + batch_rows
        + references["monthly_events"]
    )
    years = sorted(usage["years"] | other_usage["years"])
    return FutureCounterpartyBindOut(
        counterparty_id=target.id,
        counterparty_name=target.name,
        roles_added=roles_added,
        plan_rows=plan_rows,
        plans=len(plan_ids),
        other_rows=other_rows,
        years=years,
    )

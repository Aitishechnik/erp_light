"""План закупок сырья на основании финально согласованного годового плана продаж.

Позиции плана закупок — товары годового плана продаж (клиенты и менеджеры
суммируются). Закупщик вручную раскладывает позицию на сырьё: строка — сырьё,
страна, годовое количество, цена и поставщик. По месяцам количество
раскладывается расчётом (см. ``services/purchase_need.py``).

План хранит снимок источника. Если годовой план продаж пересмотрели и заново
согласовали, директор по закупкам видит diff и принимает изменения к сведению;
пока изменения не приняты, план нельзя отправить и утвердить.
"""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload

from app.models.auth import User
from app.models.countries import Country
from app.models.domain import Batch, BatchItem, Product
from app.models.planning import (
    PURCHASE_PLAN_STATUS_TITLES,
    SALES_PLAN_APPROVAL_STATUS_TITLES,
    PurchasePlan,
    PurchasePlanItem,
    PurchasePlanSourceEvent,
    SalesPlanApproval,
)
from app.models.sales import MonthResult, SalesFact
from app.permissions import can
from app.schemas.planning import (
    PurchasePlanChangeOut,
    PurchasePlanCreate,
    PurchasePlanItemIn,
    PurchasePlanItemOut,
    PurchasePlanMonthOut,
    PurchasePlanOut,
    PurchasePlanPositionOut,
    PurchasePlanScheduleEntryOut,
    PurchasePlanSignalLineOut,
    PurchasePlanSignalOut,
    PurchasePlanSourceEventOut,
    PurchasePlanSourceOut,
    PurchasePlanTemplateOut,
)
from app.services import (
    audit_service,
    purchase_signal_service,
)
from app.services import purchase_need as need
from app.services import (
    purchase_template_service as templates,
)
from app.services.plan_freeze import editable_months
from app.services.purchase_need import NeedChange, NeedPosition


class PlanError(Exception):
    """Нарушение бизнес-правила плана закупок; переносится в HTTP-ответ."""

    def __init__(self, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def _now() -> datetime:
    return datetime.now(UTC)


def _load(db: Session, plan_id: uuid.UUID) -> PurchasePlan | None:
    return (
        db.execute(
            select(PurchasePlan)
            .where(PurchasePlan.id == plan_id)
            .options(selectinload(PurchasePlan.items))
            .options(
                selectinload(PurchasePlan.source_events).selectinload(
                    PurchasePlanSourceEvent.acknowledged_by
                )
            )
            .execution_options(populate_existing=True)
        )
        .scalars()
        .one_or_none()
    )


def _require(db: Session, plan_id: uuid.UUID) -> PurchasePlan:
    plan = _load(db, plan_id)
    if plan is None:
        raise PlanError("План закупок сырья не найден", status_code=404)
    return plan


def _lock(db: Session, plan_id: uuid.UUID) -> None:
    """Заблокировать план до конца транзакции.

    Без этого две одновременные правки строк читают один и тот же набор и обе
    вставляют свои строки: в плане остаётся смесь двух версий. Блокировка
    сериализует правки, отправку и утверждение — вторая ждёт первую и видит
    актуальное состояние.
    """
    locked = db.execute(
        select(PurchasePlan.id).where(PurchasePlan.id == plan_id).with_for_update()
    ).scalar_one_or_none()
    if locked is None:
        raise PlanError("План закупок сырья не найден", status_code=404)


def _check_view(user: User) -> None:
    if not can(user, "purchase_plan", "view"):
        raise PlanError("План закупок сырья вам не виден", status_code=403)


def _check_editor(user: User) -> None:
    if not can(user, "purchase_plan", "edit"):
        raise PlanError("Вести план закупок сырья вам недоступно", status_code=403)


def _check_executive(user: User) -> None:
    if not can(user, "purchase_plan", "approve"):
        raise PlanError("Утверждать план закупок вам недоступно", status_code=403)


def _check_product(db: Session, product_id: uuid.UUID) -> Product:
    product = db.get(Product, product_id)
    if product is None:
        raise PlanError("Товар не найден", status_code=404)
    if not product.is_active:
        raise PlanError(f"«{product.name}» отключён — строку по нему не сохранить")
    if product.kind != "raw":
        raise PlanError(f"«{product.name}» — не сырьё: в этот план попадает только сырьё")
    return product


def _check_country(db: Session, country_id: uuid.UUID) -> Country:
    country = db.get(Country, country_id)
    if country is None:
        raise PlanError("Страна не найдена", status_code=404)
    if not country.is_active:
        raise PlanError(f"«{country.name}» отключена — выберите другую страну")
    return country


def _check_year_editable(plan: PurchasePlan) -> None:
    if not editable_months(plan.year):
        raise PlanError("Год прошёл — план закупок доступен только для чтения", status_code=409)


def _source_positions(db: Session, plan: PurchasePlan) -> dict[uuid.UUID, NeedPosition]:
    """Официальная потребность: текущая, если годовой план согласован, иначе снимок."""
    state, _ = need.annual_state(db, plan.year)
    if state == "ok":
        return need.need_positions(db, plan.year)
    return need.snapshot_positions(plan.source_snapshot)


def _source_changes(db: Session, plan: PurchasePlan) -> list[NeedChange]:
    state, _ = need.annual_state(db, plan.year)
    if state != "ok" or plan.source_snapshot is None:
        return []
    return need.diff_positions(
        need.snapshot_positions(plan.source_snapshot),
        need.need_positions(db, plan.year),
    )


def _change_dict(change: NeedChange) -> dict[str, Any]:
    return {
        "product_id": str(change.product_id),
        "code": change.code,
        "name": change.name,
        "unit": change.unit,
        "month": change.month,
        "was": str(change.was) if change.was is not None else None,
        "now": str(change.now) if change.now is not None else None,
        "kind": change.kind,
    }


def _change_out(change: Any) -> PurchasePlanChangeOut:
    if isinstance(change, NeedChange):
        return PurchasePlanChangeOut(
            product_id=change.product_id,
            code=change.code,
            name=change.name,
            unit=change.unit,
            month=change.month,
            was=change.was,
            now=change.now,
            kind=change.kind,
        )
    return PurchasePlanChangeOut.model_validate(change)


def _source_out(db: Session, plan: PurchasePlan) -> PurchasePlanSourceOut:
    state, approval = need.annual_state(db, plan.year)
    changes = _source_changes(db, plan)

    if state == "missing":
        public_state = "missing"
        title = (
            "Годовой план продаж ещё не согласован финально — потребность появится "
            "после утверждения генеральным директором"
        )
        annual_status_title = None
    elif state == "revision":
        public_state = "revision"
        title = (
            "Годовой план продаж пересматривается — потребность показана по последней "
            "согласованной версии"
        )
        annual_status_title = (
            SALES_PLAN_APPROVAL_STATUS_TITLES.get(approval.status) if approval else None
        )
    elif state == "stale":
        public_state = "revision"
        title = (
            "Годовой план продаж изменён — потребность показана по последней "
            "согласованной версии"
        )
        annual_status_title = SALES_PLAN_APPROVAL_STATUS_TITLES["revision"]
    elif plan.source_snapshot is None:
        public_state = "no_snapshot"
        title = "Снимок плана продаж не сохранён — примите текущую потребность к сведению"
        annual_status_title = (
            SALES_PLAN_APPROVAL_STATUS_TITLES.get(approval.status) if approval else None
        )
    elif changes:
        public_state = "changed"
        title = "План продаж пересмотрен после составления плана закупок"
        annual_status_title = (
            SALES_PLAN_APPROVAL_STATUS_TITLES.get(approval.status) if approval else None
        )
    else:
        public_state = "ok"
        title = "План продаж не менялся с момента составления плана закупок"
        annual_status_title = (
            SALES_PLAN_APPROVAL_STATUS_TITLES.get(approval.status) if approval else None
        )

    history = [
        PurchasePlanSourceEventOut(
            id=event.id,
            acknowledged_at=event.acknowledged_at,
            acknowledged_by_name=(
                event.acknowledged_by.full_name if event.acknowledged_by else None
            ),
            changes=[_change_out(row) for row in event.changes],
        )
        for event in sorted(plan.source_events, key=lambda row: row.acknowledged_at, reverse=True)
    ]

    return PurchasePlanSourceOut(
        state=public_state,
        title=title,
        annual_status_title=annual_status_title,
        annual_approved_at=approval.approved_at if approval else None,
        snapshot_at=plan.source_snapshot_at,
        acknowledged_at=plan.source_acknowledged_at,
        changes=[_change_out(change) for change in changes],
        history=history,
        revision_requested_at=plan.revision_requested_at,
        revision_requested_by_name=(
            plan.revision_requested_by.full_name if plan.revision_requested_by else None
        ),
    )


def _positions_out(
    db: Session,
    plan: PurchasePlan,
    source: dict[uuid.UUID, NeedPosition],
    *,
    closed: set[int] | None = None,
    facts: dict[uuid.UUID, dict[int, Decimal]] | None = None,
) -> list[PurchasePlanPositionOut]:
    closed_months = closed or set()
    facts_by_product = facts or {}
    state, _ = need.annual_state(db, plan.year)
    snapshot = need.snapshot_positions(plan.source_snapshot)
    current = need.need_positions(db, plan.year) if state == "ok" else {}
    changes = _source_changes(db, plan)
    changed_ids = {change.product_id for change in changes}

    positions: dict[uuid.UUID, NeedPosition] = dict(source)
    status: dict[uuid.UUID, str] = {product_id: "ok" for product_id in positions}
    if state == "ok" and plan.source_snapshot is not None:
        for product_id, position in snapshot.items():
            if product_id not in current:
                positions[product_id] = position
                status[product_id] = "removed"
        for product_id in current:
            if product_id not in snapshot:
                status[product_id] = "added"

    items_by_position: dict[uuid.UUID, list[PurchasePlanItem]] = {}
    for item in plan.items:
        items_by_position.setdefault(item.sales_product_id, []).append(item)

    for product_id, items in items_by_position.items():
        if product_id in positions:
            continue
        product = items[0].sales_product
        positions[product_id] = NeedPosition(
            product_id=product_id,
            code=product.code,
            name=product.name,
            unit=product.unit,
            months={},
        )
        status[product_id] = "orphan"

    template_summaries = templates.summaries_for(db, list(positions))
    result = [
        PurchasePlanPositionOut(
            product_id=position.product_id,
            code=position.code,
            name=position.name,
            unit=position.unit,
            total=position.total,
            months=[
                PurchasePlanMonthOut(month=month, quantity=quantity)
                for month, quantity in sorted(position.months.items())
                if quantity > 0
            ],
            fact_months=[
                PurchasePlanMonthOut(month=month, quantity=quantity)
                for month, quantity in sorted(facts_by_product.get(position.product_id, {}).items())
                if month in closed_months
            ],
            decomposed=bool(items_by_position.get(position.product_id)),
            status=status.get(position.product_id, "ok"),
            changed=position.product_id in changed_ids,
            template=template_summaries.get(position.product_id),
        )
        for position in positions.values()
    ]
    result.sort(key=lambda row: row.name)
    return result


ONE_HUNDRED = Decimal("100")
SHARE = Decimal("0.1")
ZERO = Decimal("0")


def _linked_counts(db: Session, item_ids: list[uuid.UUID]) -> dict[uuid.UUID, int]:
    """Сколько позиций поступлений ссылается на каждую строку плана."""
    if not item_ids:
        return {}
    rows = db.execute(
        select(BatchItem.purchase_plan_item_id, func.count(BatchItem.id))
        .where(BatchItem.purchase_plan_item_id.in_(item_ids))
        .group_by(BatchItem.purchase_plan_item_id)
    ).all()
    return {row[0]: int(row[1]) for row in rows if row[0] is not None}


def _fact_month(day: date, plan_year: int) -> int:
    """Месяц плана для даты прихода.

    Товар, пришедший в предыдущем году (например, в декабре под январскую
    потребность), относится к январю; пришедший после планового года — к декабрю,
    чтобы ничего не потерялось и не появилось «13-го месяца».
    """
    if day.year == plan_year:
        return day.month
    return 1 if day.year < plan_year else 12


def _arrivals(
    db: Session, item_ids: list[uuid.UUID]
) -> dict[uuid.UUID, list[tuple[date, Decimal]]]:
    """Приходы по строкам плана: дата поступления и количество.

    Дата нужна, чтобы не задвоить приход с остатком: то, что пришло до снимка
    остатков, уже лежит в остатке, и второй раз в покрытие не идёт.
    """
    if not item_ids:
        return {}
    rows = db.execute(
        select(BatchItem.purchase_plan_item_id, BatchItem.quantity, Batch.batch_date)
        .join(Batch, Batch.id == BatchItem.batch_id)
        .where(BatchItem.purchase_plan_item_id.in_(item_ids))
    ).all()
    result: dict[uuid.UUID, list[tuple[date, Decimal]]] = {}
    for item_id, quantity, day in rows:
        if item_id is None:
            continue
        result.setdefault(item_id, []).append((day, Decimal(quantity)))
    return result


def _months_of(arrivals: list[tuple[date, Decimal]], plan_year: int) -> dict[int, Decimal]:
    """Приходы по месяцам плана: месяц прихода, а не месяц потребности."""
    months: dict[int, Decimal] = {}
    for day, value in arrivals:
        month = _fact_month(day, plan_year)
        months[month] = months.get(month, ZERO) + value
    return months


def _fact_share(fact: Decimal, quantity: Decimal) -> Decimal:
    if quantity <= 0:
        return ZERO
    return (fact / quantity * ONE_HUNDRED).quantize(SHARE, rounding=ROUND_HALF_UP)


def _closed_months(db: Session, year: int) -> set[int]:
    """Закрытые месяцы года: по ним потребность считается по факту продаж."""
    return {
        int(month)
        for month in db.execute(
            select(MonthResult.month).where(
                MonthResult.year == year, MonthResult.status == "closed"
            )
        ).scalars()
    }


def _sales_facts(db: Session, year: int, months: set[int]) -> dict[uuid.UUID, dict[int, Decimal]]:
    """Факт продаж закрытых месяцев: товар → месяц → количество."""
    if not months:
        return {}
    rows = db.execute(
        select(SalesFact.product_id, SalesFact.month, func.sum(SalesFact.quantity))
        .where(SalesFact.year == year, SalesFact.month.in_(months))
        .group_by(SalesFact.product_id, SalesFact.month)
    ).all()
    result: dict[uuid.UUID, dict[int, Decimal]] = {}
    for product_id, month, quantity in rows:
        result.setdefault(product_id, {})[int(month)] = need.quantize_qty(quantity or ZERO)
    return result


def _items_out(
    plan: PurchasePlan,
    source: dict[uuid.UUID, NeedPosition],
    arrivals: dict[uuid.UUID, list[tuple[date, Decimal]]] | None = None,
    snapshot: dict[uuid.UUID, NeedPosition] | None = None,
    *,
    closed: set[int] | None = None,
    facts: dict[uuid.UUID, dict[int, Decimal]] | None = None,
) -> list[PurchasePlanItemOut]:
    closed_months = closed or set()
    facts_by_product = facts or {}
    last_closed = max(closed_months) if closed_months else 0
    arrivals_by_item = arrivals or {}
    items = sorted(
        plan.items,
        key=lambda row: (
            row.sales_product.name,
            row.country.name,
            row.product.name,
        ),
    )

    # Семейство: основное сырьё (одно и то же у нескольких позиций — общий
    # котёл) и альтернативы, которые закрывают эту же потребность.
    alternatives_by_main: dict[uuid.UUID, list[PurchasePlanItem]] = {}
    mains: list[PurchasePlanItem] = []
    for item in items:
        if item.alternative_of_id is None:
            mains.append(item)
        else:
            alternatives_by_main.setdefault(item.alternative_of_id, []).append(item)

    families: dict[uuid.UUID, list[PurchasePlanItem]] = {}
    for item in mains:
        families.setdefault(item.product_id, []).append(item)

    schedules: dict[uuid.UUID, list[need.MonthPlan]] = {}
    fact_by_item: dict[uuid.UUID, Decimal] = {}
    fact_months_by_item: dict[uuid.UUID, dict[int, Decimal]] = {}
    # Потребность по норме: год и месяцы. Пока норма не задана, потребности нет —
    # ноль вместо нормы не подставляем, строку показываем как «норма не задана».
    need_total: dict[uuid.UUID, Decimal] = {}
    need_months_by_item: dict[uuid.UUID, dict[int, Decimal]] = {}
    for item in items:
        position = source.get(item.sales_product_id) or (snapshot or {}).get(item.sales_product_id)
        months = position.months if position else {}
        # Закрытые месяцы считаем по факту продаж: сырьё, купленное под
        # невыполненный план, остаётся на складе и закрывает следующие месяцы.
        needed = months
        if item.norm is not None and item.norm > 0 and closed_months:
            fact_by_month = facts_by_product.get(item.sales_product_id, {})
            needed = dict(months)
            # Продажа могла прийти в месяц, которого нет в плановой строке:
            # для закрытого месяца факт важнее плана, иначе такая продажа
            # выпадет из потребности и покрытия.
            for month in closed_months:
                if month in needed or month in fact_by_month:
                    needed[month] = fact_by_month.get(month, ZERO)
        if item.alternative_of_id is None:
            if item.norm is not None and item.norm > 0:
                schedules[item.id] = need.split_by_norm(
                    item.norm,
                    needed,
                    item.delivery_days,
                    plan.year,
                )
            else:
                schedules[item.id] = need.split_annual(
                    item.quantity,
                    months,
                    item.delivery_days,
                    plan.year,
                )
        if item.norm is not None and item.norm > 0:
            need_months_by_item[item.id] = {
                month: need.quantize_qty(quantity * item.norm)
                for month, quantity in sorted(needed.items())
                if quantity > 0
            }
            need_total[item.id] = need.quantize_qty(sum(needed.values(), ZERO) * item.norm)
        else:
            need_months_by_item[item.id] = {}
            need_total[item.id] = ZERO
        rows = arrivals_by_item.get(item.id, [])
        fact_by_item[item.id] = sum((value for _day, value in rows), ZERO)
        fact_months_by_item[item.id] = _months_of(rows, plan.year)

    coverage_by_item: dict[uuid.UUID, list[need.CoverageEntry]] = {}
    used_by_alternative: dict[uuid.UUID, dict[int, Decimal]] = {}
    # Излишек — общий для сырья: он остаётся после последнего месяца любой строки.
    carry_by_item: dict[uuid.UUID, Decimal] = {}
    # Остаток после закрытых месяцев: уже куплено, но ещё не продано.
    carryover_by_item: dict[uuid.UUID, Decimal] = {}
    for family in families.values():
        family_alts = [alt for item in family for alt in alternatives_by_main.get(item.id, [])]
        family_arrivals: dict[uuid.UUID, dict[int, Decimal]] = {}
        for item in [*family, *family_alts]:
            family_arrivals[item.id] = fact_months_by_item[item.id]
        calculated, used, left = need.cover_family(
            {item.id: schedules[item.id] for item in family},
            [alt.id for alt in family_alts],
            family_arrivals,
        )
        coverage_by_item.update(calculated)
        used_by_alternative.update(used)
        for item in [*family, *family_alts]:
            carry_by_item[item.id] = left

    # Недобор последнего закрытого месяца: сырьё, купленное под невыполненный
    # план, остаётся на складе. План закупки оно не увеличивает — наоборот,
    # закрывает потребность следующих месяцев.
    short_by_product: dict[uuid.UUID, Decimal] = {}
    if last_closed:
        for item in items:
            if item.norm is None or item.norm <= 0:
                continue
            position = source.get(item.sales_product_id) or (snapshot or {}).get(
                item.sales_product_id
            )
            if position is None:
                continue
            planned = position.months.get(last_closed, ZERO)
            sold = facts_by_product.get(item.sales_product_id, {}).get(last_closed, ZERO)
            if planned > sold:
                short_by_product[item.sales_product_id] = planned - sold
    for item in items:
        if item.norm is not None and item.norm > 0:
            short = short_by_product.get(item.sales_product_id)
            carryover_by_item[item.id] = (
                need.quantize_qty(short * item.norm) if short is not None else ZERO
            )
        else:
            carryover_by_item[item.id] = ZERO

    ordered: list[PurchasePlanItem] = []
    for item in mains:
        ordered.append(item)
        ordered.extend(
            sorted(
                alternatives_by_main.get(item.id, []),
                key=lambda row: (row.country.name, row.product.name),
            )
        )

    result: list[PurchasePlanItemOut] = []
    for item in ordered:
        coverage = coverage_by_item.get(item.id, [])
        fact_months = fact_months_by_item[item.id]
        result.append(
            PurchasePlanItemOut(
                id=item.id,
                alternative_of_id=item.alternative_of_id,
                sales_product_id=item.sales_product_id,
                sales_product_name=item.sales_product.name,
                product_id=item.product_id,
                product_code=item.product.code,
                product_name=item.product.name,
                product_kind=item.product.kind,
                unit=item.product.unit,
                country_id=item.country_id,
                country_name=item.country.name,
                delivery_days=item.delivery_days,
                quantity=item.quantity,
                norm=item.norm,
                need_quantity=need_total[item.id],
                need_months=[
                    PurchasePlanMonthOut(month=month, quantity=quantity)
                    for month, quantity in sorted(need_months_by_item[item.id].items())
                ],
                plan_gap=(
                    need.quantize_qty(item.quantity - need_total[item.id])
                    if item.norm is not None and item.norm > 0
                    else ZERO
                ),
                price_rub=item.price_rub,
                notes=item.notes,
                fact_quantity=fact_by_item[item.id],
                fact_share=_fact_share(fact_by_item[item.id], item.quantity),
                fact_months=[
                    PurchasePlanMonthOut(month=month, quantity=quantity)
                    for month, quantity in sorted(fact_months.items())
                ],
                carry_forward=carry_by_item[item.id],
                carryover=carryover_by_item.get(item.id, ZERO),
                carryover_month=last_closed or None,
                used_quantity=sum(
                    (value for value in used_by_alternative.get(item.id, {}).values()), ZERO
                ),
                used_months=[
                    PurchasePlanMonthOut(month=month, quantity=quantity)
                    for month, quantity in sorted(used_by_alternative.get(item.id, {}).items())
                ],
                schedule=[
                    PurchasePlanScheduleEntryOut(
                        month=entry.month,
                        quantity=entry.need,
                        covered=entry.covered,
                        remaining=entry.remaining,
                        carry=entry.carry,
                        share=entry.share,
                        order_year=entry.order_year,
                        order_month=entry.order_month,
                        overdue=entry.overdue,
                    )
                    for entry in coverage
                ],
            )
        )
    return result


def _signals_out(db: Session, plan: PurchasePlan) -> list[PurchasePlanSignalOut]:
    """История изменений плана: было → стало по строкам."""
    result: list[PurchasePlanSignalOut] = []
    for row in purchase_signal_service.history(db, plan):
        result.append(
            PurchasePlanSignalOut(
                id=row["id"],
                created_at=row["created_at"],
                month=row["month"],
                reason=row["reason"],
                actor_name=row["actor_name"],
                lines=[
                    PurchasePlanSignalLineOut(
                        sales_product=line["sales_product"],
                        product=line["product"],
                        unit=line["unit"],
                        norm=Decimal(line["norm"]) if line["norm"] is not None else None,
                        plan_units=Decimal(line["plan_units"]),
                        fact_units=Decimal(line["fact_units"]),
                        units_delta=Decimal(line["units_delta"]),
                        was_kg=Decimal(line["was_kg"]) if line["was_kg"] is not None else None,
                        now_kg=Decimal(line["now_kg"]) if line["now_kg"] is not None else None,
                        delta_kg=(
                            Decimal(line["delta_kg"]) if line["delta_kg"] is not None else None
                        ),
                        alternative=bool(line.get("alternative")),
                    )
                    for line in row["lines"]
                ],
            )
        )
    return result


def _serialize(db: Session, plan: PurchasePlan) -> PurchasePlanOut:
    source = _source_positions(db, plan)
    snapshot = need.snapshot_positions(plan.source_snapshot)
    item_ids = [item.id for item in plan.items]
    arrivals = _arrivals(db, item_ids)
    closed = _closed_months(db, plan.year)
    facts = _sales_facts(db, plan.year, closed)
    return PurchasePlanOut(
        id=plan.id,
        year=plan.year,
        status=plan.status,
        status_title=PURCHASE_PLAN_STATUS_TITLES.get(plan.status, plan.status),
        created_by_name=plan.created_by.full_name,
        approved_by_name=plan.approved_by.full_name if plan.approved_by else None,
        approved_at=plan.approved_at,
        notes=plan.notes,
        created_at=plan.created_at,
        updated_at=plan.updated_at,
        editable_months=editable_months(plan.year),
        closed_months=sorted(closed),
        source=_source_out(db, plan),
        positions=_positions_out(db, plan, source, closed=closed, facts=facts),
        items=_items_out(plan, source, arrivals, snapshot, closed=closed, facts=facts),
        signals=_signals_out(db, plan),
    )


def list_plans(db: Session, user: User, *, year: int | None = None) -> list[PurchasePlanOut]:
    _check_view(user)
    statement = (
        select(PurchasePlan)
        .options(selectinload(PurchasePlan.items))
        .options(
            selectinload(PurchasePlan.source_events).selectinload(
                PurchasePlanSourceEvent.acknowledged_by
            )
        )
        .order_by(PurchasePlan.year.desc())
    )
    if year is not None:
        statement = statement.where(PurchasePlan.year == year)
    return [_serialize(db, plan) for plan in db.execute(statement).scalars().all()]


def get_plan(db: Session, user: User, plan_id: uuid.UUID) -> PurchasePlanOut:
    _check_view(user)
    return _serialize(db, _require(db, plan_id))


def _require_annual(db: Session, year: int) -> SalesPlanApproval:
    state, approval = need.annual_state(db, year)
    if state == "missing":
        raise PlanError(
            f"На {year} год нет годового плана продаж — план закупок строится на его основе",
            status_code=409,
        )
    if state == "revision":
        raise PlanError(
            f"Годовой план продаж на {year} год ещё не согласован финально", status_code=409
        )
    if state == "stale":
        raise PlanError(
            f"Годовой план продаж на {year} год изменён — сначала повторно согласуйте его",
            status_code=409,
        )
    assert approval is not None
    return approval


def auto_plan_item_id(db: Session, product_id: uuid.UUID, day: date) -> uuid.UUID | None:
    """Строка утверждённого плана того же сырья и года — для авто-привязки.

    Новое поступление не должно ждать ручной привязки: при загрузке позиций
    файлом «Партия» строка сама встаёт на первую строку плана этого сырья за
    год поступления (основную, если она есть). Привязку можно снять или
    сменить в карточке — тогда она больше не ставится автоматически.
    """
    plan_id = db.execute(
        select(PurchasePlan.id)
        .where(PurchasePlan.year == day.year, PurchasePlan.status == "approved")
        .with_for_update()
    ).scalar_one_or_none()
    if plan_id is None:
        return None
    plan = (
        db.execute(
            select(PurchasePlan)
            .where(PurchasePlan.id == plan_id)
            .options(selectinload(PurchasePlan.items))
        )
        .scalars()
        .one()
    )
    candidates = [item for item in plan.items if item.product_id == product_id]
    if not candidates:
        return None
    candidates.sort(key=lambda item: (item.alternative_of_id is not None, str(item.id)))
    return candidates[0].id


def create_plan(db: Session, user: User, payload: PurchasePlanCreate) -> PurchasePlanOut:
    _check_editor(user)
    approval = _require_annual(db, payload.year)
    positions = need.need_positions(db, payload.year)
    snapshot = need.build_snapshot(positions, approval)
    now = _now()
    plan = PurchasePlan(
        year=payload.year,
        created_by_id=user.id,
        status="draft",
        notes=payload.notes,
        source_snapshot=snapshot,
        source_hash=str(snapshot["hash"]),
        source_snapshot_at=now,
        source_acknowledged_at=now,
    )
    db.add(plan)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise PlanError(
            f"План закупок сырья на {payload.year} год уже есть", status_code=409
        ) from exc
    return _serialize(db, _require(db, plan.id))


def _allowed_positions(db: Session, plan: PurchasePlan) -> set[uuid.UUID]:
    """Позиции текущего плана продаж и снимка: строки исчезнувших позиций не теряем."""
    state, _ = need.annual_state(db, plan.year)
    if state == "ok":
        return set(need.need_positions(db, plan.year)) | set(
            need.snapshot_positions(plan.source_snapshot)
        )
    return set(need.snapshot_positions(plan.source_snapshot))


def update_items(
    db: Session,
    user: User,
    plan_id: uuid.UUID,
    items: list[PurchasePlanItemIn],
    version: datetime | None = None,
) -> PurchasePlanOut:
    """Сохранить строки: существующие обновляются на месте, новые добавляются.

    Строки плана — цели ссылок поступлений, поэтому у них постоянный ``id``.
    Убранную строку, с которой связаны поступления, убрать нельзя: сначала
    закупщик снимает привязку в карточках. У связанной строки нельзя менять
    сырьё, страну и позицию плана продаж — иначе факт приписался бы другому.
    """
    _lock(db, plan_id)
    plan = _require(db, plan_id)
    _check_editor(user)
    if plan.status != "draft":
        raise PlanError("План на проверке или утверждён — правки недоступны", status_code=409)
    _check_year_editable(plan)
    if version is not None:
        current = plan.updated_at
        seen_version = version if version.tzinfo is not None else version.replace(tzinfo=UTC)
        if current is not None and current.astimezone(UTC) != seen_version.astimezone(UTC):
            raise PlanError(
                "План изменился, пока вы его правили — обновите страницу и повторите",
                status_code=409,
            )

    allowed = _allowed_positions(db, plan)
    existing = {row.id: row for row in plan.items}
    linked = set(_linked_counts(db, list(existing)))
    prepared: list[tuple[PurchasePlanItemIn, int, PurchasePlanItem | None]] = []
    seen: set[uuid.UUID] = set()
    product_units: dict[uuid.UUID, str] = {}
    content: set[tuple[uuid.UUID, uuid.UUID, uuid.UUID, uuid.UUID | None, Decimal | None]] = set()
    for item in items:
        stored: PurchasePlanItem | None = None
        if item.id is not None:
            if item.id in seen:
                raise PlanError("Строка плана повторяется в запросе", status_code=400)
            seen.add(item.id)
            stored = existing.get(item.id)
            if stored is None:
                raise PlanError("Строка плана не найдена — обновите план", status_code=400)
        if item.sales_product_id not in allowed:
            raise PlanError(
                "Этой позиции нет в плане продаж — строку по ней не сохранить", status_code=400
            )
        if item.quantity <= 0:
            raise PlanError("Количество должно быть больше нуля")
        if item.price_rub is not None and item.price_rub < 0:
            raise PlanError("Цена не может быть отрицательной")
        product = _check_product(db, item.product_id)
        product_units[item.product_id] = product.unit
        country = _check_country(db, item.country_id)
        content_key = (
            item.sales_product_id,
            item.product_id,
            item.country_id,
            item.alternative_of_id,
            item.price_rub,
        )
        if content_key in content:
            raise PlanError(
                "Такая строка уже есть — объедините количество в одной строке", status_code=400
            )
        content.add(content_key)
        prepared.append((item, country.delivery_days, stored))

    # Проверяем альтернативы по тому состоянию, которое сохраняем, а не по
    # старому из БД: иначе в одном запросе можно сделать цикл, вложенность или
    # перенести основную строку в другую позицию, оставив альтернативу.
    requested_by_id = {item.id: item for item, _days, _stored in prepared if item.id is not None}
    for item, _, _stored in prepared:
        if item.alternative_of_id is None:
            continue
        main = requested_by_id.get(item.alternative_of_id)
        if main is None:
            raise PlanError(
                "Основная строка для альтернативы не найдена — обновите план", status_code=400
            )
        if main.id == item.id:
            raise PlanError("Альтернатива не может ссылаться на саму себя", status_code=400)
        if main.alternative_of_id is not None:
            raise PlanError("Альтернатива не может быть основной строкой", status_code=400)
        if main.sales_product_id != item.sales_product_id:
            raise PlanError(
                "Альтернатива добавляется к строке той же позиции плана продаж", status_code=400
            )
        if product_units.get(main.product_id) != product_units.get(item.product_id):
            raise PlanError(
                "У основной строки и альтернативы разные единицы измерения — "
                "складывать их в один котёл нельзя",
                status_code=400,
            )

    for item, _, stored in prepared:
        if stored is None or stored.id not in linked:
            continue
        if (
            stored.sales_product_id != item.sales_product_id
            or stored.product_id != item.product_id
            or stored.country_id != item.country_id
        ):
            raise PlanError(
                f"Строка «{stored.product.name}» ({stored.country.name}) связана с "
                "поступлениями: сырьё, страну и позицию плана продаж менять нельзя. "
                "Сначала снимите привязку в карточках поступлений",
                status_code=409,
            )

    removed = [row for row_id, row in existing.items() if row_id not in seen]
    # Убирать можно только строки без привязок — и основные, и альтернативы.
    # Раньше альтернативы удалялись без проверки, и ссылка поступления молча
    # обнулялась (ON DELETE SET NULL), а факт исчезал из плана.
    if removed:
        counts = _linked_counts(db, [row.id for row in removed])
        if counts:
            row = next(row for row in removed if row.id in counts)
            raise PlanError(
                f"Строку «{row.product.name}» ({row.country.name}) нельзя убрать: "
                f"с ней связано поступлений: {counts[row.id]}. Сначала снимите привязку "
                "в карточках поступлений",
                status_code=409,
            )
    # Основную строку убрали, а альтернативы остались — одна из них становится
    # основной, остальные переходят под неё. Так потребность не исчезает вместе
    # с убранным сырьём; объём убранной строки переходит к замене (если единицы
    # совпадают), иначе остаётся объём альтернативы.
    promoted_ids: set[uuid.UUID] = set()
    for removed_main in [row for row in removed if row.alternative_of_id is None]:
        alternatives = [row for row in plan.items if row.alternative_of_id == removed_main.id]
        if not alternatives or any(row.id in seen for row in alternatives):
            continue
        promoted = sorted(
            alternatives, key=lambda row: (row.country.name, row.product.name, str(row.id))
        )[0]
        promoted.alternative_of_id = None
        # Заменяем потребность, а не только ярлык: объём убранной основной строки
        # переходит к альтернативе. Если единицы разные, объём не переносим.
        if promoted.product.unit == removed_main.product.unit:
            promoted.quantity = removed_main.quantity
        for row in alternatives:
            if row.id != promoted.id:
                row.alternative_of_id = promoted.id
        promoted_ids.update(row.id for row in alternatives)

    removed = [row for row in removed if row.id not in promoted_ids]
    # Альтернатива уходит вместе с основной строкой: сначала снимаем ссылки.
    removed_alternatives = [row for row in removed if row.alternative_of_id is not None]
    for row in removed_alternatives:
        db.delete(row)
    if removed_alternatives:
        db.flush()
    removed = [row for row in removed if row.alternative_of_id is None]
    for row in removed:
        db.delete(row)
    if removed:
        db.flush()

    for item, delivery_days, stored in prepared:
        if stored is None:
            db.add(
                PurchasePlanItem(
                    plan_id=plan.id,
                    alternative_of_id=item.alternative_of_id,
                    sales_product_id=item.sales_product_id,
                    product_id=item.product_id,
                    country_id=item.country_id,
                    quantity=item.quantity,
                    norm=item.norm,
                    price_rub=item.price_rub,
                    delivery_days=delivery_days,
                    notes=item.notes,
                )
            )
            continue
        stored.alternative_of_id = item.alternative_of_id
        stored.sales_product_id = item.sales_product_id
        stored.product_id = item.product_id
        country_changed = stored.country_id != item.country_id
        stored.country_id = item.country_id
        stored.quantity = item.quantity
        stored.norm = item.norm
        stored.price_rub = item.price_rub
        # Срок доставки — снимок: правка справочника не переписывает строку.
        # Меняем его только вместе со страной.
        if country_changed:
            stored.delivery_days = delivery_days
        stored.notes = item.notes

    templates.create_initial_templates(
        db,
        user,
        plan,
        {item.sales_product_id for item, _days, _stored in prepared},
    )
    plan.updated_at = _now()
    db.commit()
    return _serialize(db, _require(db, plan_id))


def _require_allowed_position(db: Session, plan: PurchasePlan, sales_product_id: uuid.UUID) -> None:
    if sales_product_id not in _allowed_positions(db, plan):
        raise PlanError("Этой позиции нет в плане продаж", status_code=400)


def _position_total(db: Session, plan: PurchasePlan, sales_product_id: uuid.UUID) -> Decimal:
    position = _source_positions(db, plan).get(sales_product_id)
    if position is None:
        position = need.snapshot_positions(plan.source_snapshot).get(sales_product_id)
    if position is None:
        raise PlanError(
            "Позиция не найдена ни в текущем плане продаж, ни в его снимке", status_code=404
        )
    return position.total


def get_template(
    db: Session, user: User, sales_product_id: uuid.UUID
) -> PurchasePlanTemplateOut | None:
    """Карточка шаблона со всеми версиями для просмотра перед применением."""
    _check_view(user)
    try:
        return templates.get_template(db, sales_product_id)
    except templates.TemplateError as exc:
        raise PlanError(exc.message, status_code=exc.status_code) from exc


def save_template_from_plan(
    db: Session,
    user: User,
    plan_id: uuid.UUID,
    sales_product_id: uuid.UUID,
) -> PurchasePlanOut:
    """Явно сохранить полный текущий состав позиции как новую версию шаблона."""
    _lock(db, plan_id)
    plan = _require(db, plan_id)
    _check_editor(user)
    if plan.status != "draft":
        raise PlanError("План на проверке или утверждён — правки недоступны", status_code=409)
    _check_year_editable(plan)
    _require_allowed_position(db, plan, sales_product_id)
    try:
        version, created = templates.save_template_from_plan(db, user, plan, sales_product_id)
    except templates.TemplateError as exc:
        db.rollback()
        raise PlanError(exc.message, status_code=exc.status_code) from exc
    if created:
        product = db.get(Product, sales_product_id)
        audit_service.record(
            db,
            actor=user,
            action="purchase_plan.template_updated",
            summary=(
                f"Шаблон разложения «{product.name if product else sales_product_id}» "
                f"обновлён до версии {version.version}"
            ),
            entity_id=sales_product_id,
            entity_label="Шаблон разложения сырья",
            payload={"version": version.version, "plan_year": plan.year},
            year=plan.year,
        )
    db.commit()
    return _serialize(db, _require(db, plan_id))


def apply_template(
    db: Session,
    user: User,
    plan_id: uuid.UUID,
    sales_product_id: uuid.UUID,
) -> PurchasePlanOut:
    """Заполнить пустую позицию активной версией шаблона и сохранить черновик."""
    _lock(db, plan_id)
    plan = _require(db, plan_id)
    _check_editor(user)
    if plan.status != "draft":
        raise PlanError("План на проверке или утверждён — правки недоступны", status_code=409)
    _check_year_editable(plan)
    _require_allowed_position(db, plan, sales_product_id)
    total = _position_total(db, plan, sales_product_id)
    try:
        version = templates.apply_template(db, plan, sales_product_id, total)
    except templates.TemplateError as exc:
        db.rollback()
        raise PlanError(exc.message, status_code=exc.status_code) from exc
    plan.updated_at = _now()
    product = db.get(Product, sales_product_id)
    audit_service.record(
        db,
        actor=user,
        action="purchase_plan.template_applied",
        summary=(
            f"Шаблон версии {version.version} применён к позиции "
            f"«{product.name if product else sales_product_id}»"
        ),
        entity_id=sales_product_id,
        entity_label="План закупок сырья",
        payload={"version": version.version, "plan_year": plan.year, "rows": len(version.items)},
        year=plan.year,
    )
    db.commit()
    return _serialize(db, _require(db, plan_id))


def _ensure_source_acknowledged(db: Session, plan: PurchasePlan) -> None:
    state, _ = need.annual_state(db, plan.year)
    if state != "ok":
        raise PlanError(
            "Годовой план продаж ещё не согласован окончательно — "
            "план закупок нельзя отправлять и утверждать по старому снимку",
            status_code=409,
        )
    if _source_changes(db, plan):
        raise PlanError(
            "План продаж изменился — примите изменения к сведению перед отправкой",
            status_code=409,
        )


def submit(db: Session, user: User, plan_id: uuid.UUID) -> PurchasePlanOut:
    _lock(db, plan_id)
    plan = _require(db, plan_id)
    _check_editor(user)
    if plan.status != "draft":
        raise PlanError("План уже на проверке или утверждён", status_code=409)
    if not plan.items:
        raise PlanError("Нельзя отправить пустой план: добавьте хотя бы одну строку")
    if any(item.price_rub is None for item in plan.items):
        raise PlanError("Укажите цену у всех строк: без цены план не отправить")
    _ensure_source_acknowledged(db, plan)
    plan.status = "on_review"
    plan.revision_requested_at = None
    plan.revision_requested_by_id = None
    audit_service.record(
        db,
        actor=user,
        action="purchase_plan.submitted",
        summary=f"План закупок на {plan.year} год отправлен на утверждение",
        entity_id=plan.id,
        entity_label=f"План закупок, {plan.year}",
        year=plan.year,
    )
    db.commit()
    return _serialize(db, _require(db, plan_id))


def approve(db: Session, user: User, plan_id: uuid.UUID) -> PurchasePlanOut:
    _check_executive(user)
    _lock(db, plan_id)
    plan = _require(db, plan_id)
    if plan.status != "on_review":
        raise PlanError("Утвердить можно только план на проверке", status_code=409)
    _ensure_source_acknowledged(db, plan)
    plan.status = "approved"
    plan.approved_by_id = user.id
    plan.approved_at = _now()
    plan.revision_requested_at = None
    plan.revision_requested_by_id = None
    audit_service.record(
        db,
        actor=user,
        action="purchase_plan.approved",
        summary=f"План закупок на {plan.year} год утверждён",
        entity_id=plan.id,
        entity_label=f"План закупок, {plan.year}",
        year=plan.year,
    )
    db.commit()
    return _serialize(db, _require(db, plan_id))


def _append_note(current: str | None, note: str) -> str:
    return f"{current}\n{note}" if current else note


def reject(db: Session, user: User, plan_id: uuid.UUID, reason: str) -> PurchasePlanOut:
    _check_executive(user)
    _lock(db, plan_id)
    plan = _require(db, plan_id)
    if plan.status != "on_review":
        raise PlanError("Вернуть на доработку можно только план на проверке", status_code=409)
    plan.status = "draft"
    plan.approved_by_id = None
    plan.approved_at = None
    plan.revision_requested_at = None
    plan.revision_requested_by_id = None
    if reason:
        plan.notes = _append_note(plan.notes, f"Возврат на доработку: {reason}")
    reason_text = (reason or "").strip()
    summary = f"План закупок на {plan.year} год возвращён на доработку"
    if reason_text:
        summary = f"{summary}. Причина: {reason_text}"
    audit_service.record(
        db,
        actor=user,
        action="purchase_plan.rejected",
        summary=summary,
        entity_id=plan.id,
        entity_label=f"План закупок, {plan.year}",
        payload={"reason": reason_text or None},
        year=plan.year,
    )
    db.commit()
    return _serialize(db, _require(db, plan_id))


def reopen(db: Session, user: User, plan_id: uuid.UUID, reason: str) -> PurchasePlanOut:
    """Вернуть утверждённый план в работу: только исполнительный директор."""
    _check_executive(user)
    _lock(db, plan_id)
    plan = _require(db, plan_id)
    if plan.status != "approved":
        raise PlanError("Вернуть в работу можно только утверждённый план", status_code=409)
    plan.status = "draft"
    plan.approved_by_id = None
    plan.approved_at = None
    plan.revision_requested_at = None
    plan.revision_requested_by_id = None
    if reason:
        plan.notes = _append_note(plan.notes, f"Возврат в работу: {reason}")
    audit_service.record(
        db,
        actor=user,
        action="purchase_plan.reopened",
        summary=f"План закупок на {plan.year} год возвращён в работу",
        entity_id=plan.id,
        entity_label=f"План закупок, {plan.year}",
        year=plan.year,
    )
    db.commit()
    return _serialize(db, _require(db, plan_id))


def acknowledge_source(db: Session, user: User, plan_id: uuid.UUID) -> PurchasePlanOut:
    """Принять изменения плана продаж к сведению: обновить снимок и записать историю."""
    _lock(db, plan_id)
    plan = _require(db, plan_id)
    _check_editor(user)
    if plan.status == "approved":
        raise PlanError(
            "План утверждён — сначала запросите пересмотр и верните его в работу",
            status_code=409,
        )
    state, approval = need.annual_state(db, plan.year)
    if state != "ok":
        raise PlanError(
            "Годовой план продаж не согласован финально — принять изменения нельзя",
            status_code=409,
        )

    current = need.need_positions(db, plan.year)
    changes = need.diff_positions(need.snapshot_positions(plan.source_snapshot), current)
    snapshot = need.build_snapshot(current, approval)
    now = _now()
    plan.source_snapshot = snapshot
    plan.source_hash = str(snapshot["hash"])
    plan.source_snapshot_at = now
    plan.source_acknowledged_at = now
    if changes:
        db.add(
            PurchasePlanSourceEvent(
                plan_id=plan.id,
                acknowledged_by_id=user.id,
                source_hash=str(snapshot["hash"]),
                changes=[_change_dict(change) for change in changes],
                acknowledged_at=now,
            )
        )
    db.commit()
    return _serialize(db, _require(db, plan_id))


def request_revision(db: Session, user: User, plan_id: uuid.UUID, reason: str) -> PurchasePlanOut:
    """Попросить исполнительного директора вернуть утверждённый план в работу."""
    _lock(db, plan_id)
    plan = _require(db, plan_id)
    _check_editor(user)
    if plan.status != "approved":
        raise PlanError("Запросить пересмотр можно только у утверждённого плана", status_code=409)
    plan.revision_requested_at = _now()
    plan.revision_requested_by_id = user.id
    if reason:
        plan.notes = _append_note(plan.notes, f"Запрошен пересмотр: {reason}")
    reason_text = (reason or "").strip()
    summary = f"Запрошен пересмотр плана закупок на {plan.year} год"
    if reason_text:
        summary = f"{summary}: {reason_text}"
    audit_service.record(
        db,
        actor=user,
        action="purchase_plan.revision_requested",
        summary=summary,
        entity_id=plan.id,
        entity_label=f"План закупок, {plan.year}",
        payload={"reason": reason_text or None},
        year=plan.year,
    )
    db.commit()
    return _serialize(db, _require(db, plan_id))


def delete_plan(db: Session, user: User, plan_id: uuid.UUID) -> None:
    if not can(user, "purchase_plan", "delete"):
        raise PlanError("Удалять план закупок вам недоступно", status_code=403)
    _lock(db, plan_id)
    plan = _require(db, plan_id)
    if plan.status != "draft":
        raise PlanError("Удалить можно только черновик", status_code=409)
    if _linked_counts(db, [row.id for row in plan.items]):
        raise PlanError(
            "На строки плана ссылаются поступления — сначала снимите привязки "
            "в карточках поступлений",
            status_code=409,
        )
    db.delete(plan)
    db.commit()

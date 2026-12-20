"""Шаблоны разложения позиций плана продаж на сырьё.

Один логический шаблон на позицию продаж хранит неизменяемые версии состава.
Обычное сохранение плана создаёт только первую версию отсутствующего шаблона;
последующие изменения состава попадают в шаблон лишь явным действием.
"""

from __future__ import annotations

import uuid
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.models.auth import User
from app.models.domain import Product
from app.models.planning import (
    PurchasePlan,
    PurchasePlanItem,
    PurchasePlanTemplate,
    PurchasePlanTemplateItem,
    PurchasePlanTemplateVersion,
)
from app.schemas.planning import (
    PurchasePlanTemplateItemOut,
    PurchasePlanTemplateOut,
    PurchasePlanTemplateSummaryOut,
    PurchasePlanTemplateVersionOut,
)
from app.services.purchase_need import quantize_qty

MAX_NORM = Decimal("999999.9999")
MAX_QUANTITY = Decimal("999999999999.999")
NORM_QUANTUM = Decimal("0.0001")

MainKey = tuple[uuid.UUID, uuid.UUID]
AlternativeKey = tuple[uuid.UUID, uuid.UUID, uuid.UUID, uuid.UUID]


class TemplateError(Exception):
    """Нарушение правила шаблона; переносится в HTTP-ответ."""

    def __init__(self, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


@dataclass(frozen=True)
class Recipe:
    """Канонический состав: основные строки и альтернативы с суммой коэффициентов."""

    mains: dict[MainKey, Decimal]
    alternatives: dict[AlternativeKey, Decimal]


def _now() -> datetime:
    return datetime.now(UTC)


def _quantity(value: Decimal) -> Decimal | None:
    try:
        result = quantize_qty(value)
    except Exception:  # noqa: BLE001 — слишком большое число не должно ронять запрос 500
        return None
    if result <= 0 or result > MAX_QUANTITY:
        return None
    return result


def recipe_from_plan_rows(rows: Sequence[PurchasePlanItem]) -> Recipe | None:
    """Собрать полный канонический рецепт из сохранённых строк позиции.

    Строки без коэффициента означают, что заполнение ещё не закончено. Одинаковое
    сырьё из одной страны с разными ценами в плане допустимо, но в шаблоне это
    одна строка: коэффициенты складываются. Альтернативы сохраняют привязку к
    основной строке; совпавшие альтернативы одного сырья и страны тоже
    складываются.
    """
    if not rows:
        return None
    mains: dict[MainKey, Decimal] = defaultdict(Decimal)
    main_by_id: dict[uuid.UUID, MainKey] = {}
    for row in rows:
        if row.norm is None or row.norm <= 0:
            return None
        if row.alternative_of_id is not None:
            continue
        main_key: MainKey = (row.product_id, row.country_id)
        mains[main_key] += row.norm
        main_by_id[row.id] = main_key
    if not mains:
        return None

    alternatives: dict[AlternativeKey, Decimal] = defaultdict(Decimal)
    for row in rows:
        if row.alternative_of_id is None:
            continue
        if row.norm is None:
            return None
        parent = main_by_id.get(row.alternative_of_id)
        if parent is None:
            return None
        alternative_key: AlternativeKey = (
            parent[0],
            parent[1],
            row.product_id,
            row.country_id,
        )
        alternatives[alternative_key] += row.norm

    normalized_mains = {
        key: value.quantize(NORM_QUANTUM) for key, value in mains.items() if value > 0
    }
    normalized_alternatives = {
        key: value.quantize(NORM_QUANTUM) for key, value in alternatives.items() if value > 0
    }
    if any(
        value > MAX_NORM
        for value in (*normalized_mains.values(), *normalized_alternatives.values())
    ):
        return None
    return Recipe(mains=normalized_mains, alternatives=normalized_alternatives)


def _recipe_from_template(items: Sequence[PurchasePlanTemplateItem]) -> Recipe:
    mains: dict[MainKey, Decimal] = {}
    main_by_id: dict[uuid.UUID, MainKey] = {}
    alternatives: dict[AlternativeKey, Decimal] = {}
    for item in items:
        if item.alternative_of_id is not None:
            continue
        main_key: MainKey = (item.product_id, item.country_id)
        mains[main_key] = item.norm.quantize(NORM_QUANTUM)
        main_by_id[item.id] = main_key
    for item in items:
        if item.alternative_of_id is None:
            continue
        parent = main_by_id.get(item.alternative_of_id)
        if parent is None:
            continue
        alternative_key: AlternativeKey = (
            parent[0],
            parent[1],
            item.product_id,
            item.country_id,
        )
        alternatives[alternative_key] = item.norm.quantize(NORM_QUANTUM)
    return Recipe(mains=mains, alternatives=alternatives)


def _lock_template(db: Session, sales_product_id: uuid.UUID) -> PurchasePlanTemplate | None:
    """Заблокировать карточку шаблона, а при её отсутствии — позицию продаж."""
    header_id = db.execute(
        select(PurchasePlanTemplate.id)
        .where(PurchasePlanTemplate.sales_product_id == sales_product_id)
        .with_for_update()
    ).scalar_one_or_none()
    if header_id is not None:
        return db.get(PurchasePlanTemplate, header_id)
    # При отсутствии шаблона блокируем строку товара: иначе два плана разных
    # лет одновременно не увидят карточку и попытаются вставить две. После
    # ожидания блокировки обязательно перечитываем карточку.
    product_id = db.execute(
        select(Product.id).where(Product.id == sales_product_id).with_for_update()
    ).scalar_one_or_none()
    if product_id is None:
        raise TemplateError("Позиция плана продаж не найдена", status_code=404)
    header_id = db.execute(
        select(PurchasePlanTemplate.id)
        .where(PurchasePlanTemplate.sales_product_id == sales_product_id)
        .with_for_update()
    ).scalar_one_or_none()
    return db.get(PurchasePlanTemplate, header_id) if header_id is not None else None


def _store_version(
    db: Session,
    user: User,
    plan: PurchasePlan,
    header: PurchasePlanTemplate,
    recipe: Recipe,
    version_number: int,
) -> PurchasePlanTemplateVersion:
    now = _now()
    header.active_version = version_number
    header.updated_at = now
    version = PurchasePlanTemplateVersion(
        template_id=header.id,
        version=version_number,
        created_by_id=user.id,
        created_at=now,
        source_plan_id=plan.id,
        source_plan_year=plan.year,
    )
    db.add(version)
    db.flush()

    main_items: dict[MainKey, PurchasePlanTemplateItem] = {}
    order = 0
    for main_key in sorted(recipe.mains, key=lambda row: (str(row[0]), str(row[1]))):
        item = PurchasePlanTemplateItem(
            version_id=version.id,
            product_id=main_key[0],
            country_id=main_key[1],
            norm=recipe.mains[main_key],
            sort_order=order,
        )
        order += 1
        db.add(item)
        main_items[main_key] = item
    db.flush()

    for alternative_key in sorted(
        recipe.alternatives, key=lambda row: tuple(str(part) for part in row)
    ):
        parent = (alternative_key[0], alternative_key[1])
        db.add(
            PurchasePlanTemplateItem(
                version_id=version.id,
                alternative_of_id=main_items[parent].id,
                product_id=alternative_key[2],
                country_id=alternative_key[3],
                norm=recipe.alternatives[alternative_key],
                sort_order=order,
            )
        )
        order += 1
    db.flush()
    return version


def create_initial_templates(
    db: Session,
    user: User,
    plan: PurchasePlan,
    sales_product_ids: set[uuid.UUID],
) -> list[uuid.UUID]:
    """Создать первые версии отсутствующих шаблонов после сохранения строк.

    Вызывается внутри транзакции сохранения плана. Неполные позиции
    пропускаются; существующие шаблоны не изменяются.
    """
    if not sales_product_ids:
        return []
    db.flush()
    existing = set(
        db.scalars(
            select(PurchasePlanTemplate.sales_product_id).where(
                PurchasePlanTemplate.sales_product_id.in_(sales_product_ids)
            )
        ).all()
    )
    created: list[uuid.UUID] = []
    for sales_product_id in sorted(sales_product_ids - existing, key=str):
        header = _lock_template(db, sales_product_id)
        if header is not None:
            continue
        rows = list(
            db.scalars(
                select(PurchasePlanItem)
                .where(
                    PurchasePlanItem.plan_id == plan.id,
                    PurchasePlanItem.sales_product_id == sales_product_id,
                )
                .order_by(PurchasePlanItem.created_at, PurchasePlanItem.id)
            ).all()
        )
        recipe = recipe_from_plan_rows(rows)
        if recipe is None:
            continue
        now = _now()
        header = PurchasePlanTemplate(
            sales_product_id=sales_product_id,
            active_version=1,
            created_by_id=user.id,
            created_at=now,
            updated_at=now,
        )
        db.add(header)
        db.flush()
        _store_version(db, user, plan, header, recipe, 1)
        created.append(sales_product_id)
    return created


def _load_active_version(db: Session, header: PurchasePlanTemplate) -> PurchasePlanTemplateVersion:
    version = db.execute(
        select(PurchasePlanTemplateVersion)
        .where(
            PurchasePlanTemplateVersion.template_id == header.id,
            PurchasePlanTemplateVersion.version == header.active_version,
        )
        .options(selectinload(PurchasePlanTemplateVersion.items))
    ).scalar_one_or_none()
    if version is None:
        raise TemplateError("Активная версия шаблона не найдена", status_code=409)
    return version


def save_template_from_plan(
    db: Session,
    user: User,
    plan: PurchasePlan,
    sales_product_id: uuid.UUID,
) -> tuple[PurchasePlanTemplateVersion, bool]:
    """Явно сохранить текущий полный состав позиции как версию шаблона."""
    db.flush()
    header = _lock_template(db, sales_product_id)
    rows = list(
        db.scalars(
            select(PurchasePlanItem).where(
                PurchasePlanItem.plan_id == plan.id,
                PurchasePlanItem.sales_product_id == sales_product_id,
            )
        ).all()
    )
    recipe = recipe_from_plan_rows(rows)
    if recipe is None:
        raise TemplateError(
            "Шаблон можно сохранить, только когда у позиции есть сырьё и у всех строк "
            "заполнены положительные коэффициенты",
            status_code=400,
        )
    if header is None:
        now = _now()
        header = PurchasePlanTemplate(
            sales_product_id=sales_product_id,
            active_version=1,
            created_by_id=user.id,
            created_at=now,
            updated_at=now,
        )
        db.add(header)
        db.flush()
        version = _store_version(db, user, plan, header, recipe, 1)
        return version, True

    active = _load_active_version(db, header)
    if _recipe_from_template(active.items) == recipe:
        return active, False
    version = _store_version(db, user, plan, header, recipe, header.active_version + 1)
    return version, True


def apply_template(
    db: Session,
    plan: PurchasePlan,
    sales_product_id: uuid.UUID,
    position_total: Decimal,
) -> PurchasePlanTemplateVersion:
    """Заполнить пустую позицию строками активной версии шаблона.

    Количество считается от текущего итога позиции. Цена не переносится.
    Все проверки выполняются до добавления первой строки.
    """
    header = db.execute(
        select(PurchasePlanTemplate).where(
            PurchasePlanTemplate.sales_product_id == sales_product_id
        )
    ).scalar_one_or_none()
    if header is None:
        raise TemplateError("Для этой позиции ещё нет шаблона", status_code=404)
    has_rows = db.scalar(
        select(PurchasePlanItem.id)
        .where(
            PurchasePlanItem.plan_id == plan.id,
            PurchasePlanItem.sales_product_id == sales_product_id,
        )
        .limit(1)
    )
    if has_rows is not None:
        raise TemplateError("Шаблон применяется только к позиции без строк сырья", status_code=409)

    version = _load_active_version(db, header)
    if not version.items:
        raise TemplateError("В активной версии шаблона нет строк", status_code=409)
    by_id = {item.id: item for item in version.items}
    quantities: dict[uuid.UUID, Decimal] = {}
    for item in version.items:
        if not item.product.is_active:
            raise TemplateError(
                f"Шаблон нельзя применить: сырьё «{item.product.name}» отключено",
                status_code=409,
            )
        if item.product.kind != "raw":
            raise TemplateError(
                f"Шаблон нельзя применить: «{item.product.name}» больше не сырьё",
                status_code=409,
            )
        if not item.country.is_active:
            raise TemplateError(
                f"Шаблон нельзя применить: страна «{item.country.name}» отключена",
                status_code=409,
            )
        if item.alternative_of_id is not None:
            parent = by_id.get(item.alternative_of_id)
            if parent is None:
                raise TemplateError("В шаблоне повреждена связь альтернативы", status_code=409)
            if parent.product.unit != item.product.unit:
                raise TemplateError(
                    "Шаблон нельзя применить: у основной строки и альтернативы разные "
                    "единицы измерения",
                    status_code=409,
                )
        quantity = _quantity(position_total * item.norm)
        if quantity is None:
            raise TemplateError(
                f"Шаблон нельзя применить: по сырью «{item.product.name}» количество "
                "не рассчиталось или вышло за допустимый предел",
                status_code=409,
            )
        quantities[item.id] = quantity

    main_ids: dict[uuid.UUID, uuid.UUID] = {}
    mains = [item for item in version.items if item.alternative_of_id is None]
    alternatives = [item for item in version.items if item.alternative_of_id is not None]
    for item in mains:
        row = PurchasePlanItem(
            plan_id=plan.id,
            sales_product_id=sales_product_id,
            product_id=item.product_id,
            country_id=item.country_id,
            quantity=quantities[item.id],
            norm=item.norm,
            price_rub=None,
            delivery_days=item.country.delivery_days,
        )
        db.add(row)
        db.flush()
        main_ids[item.id] = row.id
    for item in alternatives:
        assert item.alternative_of_id is not None
        db.add(
            PurchasePlanItem(
                plan_id=plan.id,
                alternative_of_id=main_ids[item.alternative_of_id],
                sales_product_id=sales_product_id,
                product_id=item.product_id,
                country_id=item.country_id,
                quantity=quantities[item.id],
                norm=item.norm,
                price_rub=None,
                delivery_days=item.country.delivery_days,
            )
        )
    db.flush()
    return version


def _item_out(item: PurchasePlanTemplateItem) -> PurchasePlanTemplateItemOut:
    return PurchasePlanTemplateItemOut(
        id=item.id,
        alternative_of_id=item.alternative_of_id,
        product_id=item.product_id,
        product_code=item.product.code,
        product_name=item.product.name,
        product_unit=item.product.unit,
        product_kind=item.product.kind,
        product_is_active=item.product.is_active,
        country_id=item.country_id,
        country_name=item.country.name,
        country_is_active=item.country.is_active,
        norm=item.norm,
    )


def _version_out(version: PurchasePlanTemplateVersion) -> PurchasePlanTemplateVersionOut:
    return PurchasePlanTemplateVersionOut(
        id=version.id,
        version=version.version,
        created_at=version.created_at,
        created_by_name=version.created_by.full_name,
        source_plan_id=version.source_plan_id,
        source_plan_year=version.source_plan_year,
        items=[_item_out(item) for item in version.items],
    )


def get_template(db: Session, sales_product_id: uuid.UUID) -> PurchasePlanTemplateOut | None:
    header = db.execute(
        select(PurchasePlanTemplate)
        .where(PurchasePlanTemplate.sales_product_id == sales_product_id)
        .options(
            selectinload(PurchasePlanTemplate.versions).selectinload(
                PurchasePlanTemplateVersion.items
            )
        )
    ).scalar_one_or_none()
    if header is None:
        return None
    active = next(
        (version for version in header.versions if version.version == header.active_version),
        None,
    )
    if active is None:
        raise TemplateError("Активная версия шаблона не найдена", status_code=409)
    history = sorted(header.versions, key=lambda row: row.version, reverse=True)
    return PurchasePlanTemplateOut(
        id=header.id,
        sales_product_id=header.sales_product_id,
        active_version=_version_out(active),
        history=[_version_out(version) for version in history],
    )


def summaries_for(
    db: Session, sales_product_ids: Sequence[uuid.UUID]
) -> dict[uuid.UUID, PurchasePlanTemplateSummaryOut]:
    """Краткие сведения об активных версиях для карточек позиций плана."""
    if not sales_product_ids:
        return {}
    rows = db.execute(
        select(PurchasePlanTemplate.sales_product_id, PurchasePlanTemplateVersion)
        .join(
            PurchasePlanTemplateVersion,
            (PurchasePlanTemplateVersion.template_id == PurchasePlanTemplate.id)
            & (PurchasePlanTemplateVersion.version == PurchasePlanTemplate.active_version),
        )
        .where(PurchasePlanTemplate.sales_product_id.in_(sales_product_ids))
        .options(selectinload(PurchasePlanTemplateVersion.items))
    ).all()
    result: dict[uuid.UUID, PurchasePlanTemplateSummaryOut] = {}
    for product_id, version in rows:
        items = version.items
        result[product_id] = PurchasePlanTemplateSummaryOut(
            version=version.version,
            created_at=version.created_at,
            created_by_name=version.created_by.full_name,
            row_count=len(items),
            alternative_count=sum(1 for item in items if item.alternative_of_id is not None),
        )
    return result

"""Доменные модели erp_lite.

Только оперативный контур: партии, строки партий, расходы партии, снимки остатков.
Бухгалтерский слой (счета, проводки, курсовые разницы) сознательно отсутствует —
это зона 1С.

Деньги — только Numeric/Decimal. Числа с плавающей точкой в финансовых полях запрещены.
"""

from __future__ import annotations

import uuid
from datetime import date, datetime
from decimal import Decimal
from typing import TYPE_CHECKING

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    false,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base

if TYPE_CHECKING:
    from app.models.planning import PurchasePlanItem

# Виды номенклатуры: три группы выгрузки из 1С. «Товара» больше нет:
# тара и хозтовары — материалы, продажное — готовая продукция.
PRODUCT_KINDS = ("material", "raw", "finished")

PRODUCT_KIND_TITLES = {
    "material": "Материалы",
    "raw": "Сырьё",
    "finished": "Готовая продукция",
}

# Типы партий.
BATCH_TYPES = ("purchase", "production")

# Источник записи: выгрузка из 1С. Ручных поступлений больше не заводим — значение
# `manual` осталось для старых записей.
SOURCES = ("1c", "manual")

# Категории валютных платежей: инвойс и рисковая надбавка закрываются отдельно.
PAYMENT_CATEGORIES = ("invoice", "risk")

# Валюты общих расходов: выбор только из этих двух.
EXPENSE_CURRENCIES = ("RUB", "USD")


# Служебный префикс кода будущей позиции: у неё ещё нет кода 1С, но код в
# номенклатуре уникален и обязателен. В интерфейсе вместо кода — «будущая».
FUTURE_PRODUCT_CODE_PREFIX = "БУД-"


class Product(Base):
    """Номенклатура: товар, материал, сырьё или готовая продукция.

    Код — код из 1С, поэтому выгрузки обновляют позиции по нему, а не создают дубли.
    У будущей позиции кода 1С ещё нет: ``is_future`` и служебный код-заглушка.
    """

    __tablename__ = "products"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    code: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False, default="material", index=True)
    unit: Mapped[str] = mapped_column(String(16), nullable=False, default="шт")
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="manual")
    is_active: Mapped[bool] = mapped_column(nullable=False, default=True)
    # Позиция планирования, которой ещё нет в 1С. Живёт в номенклатуре, чтобы
    # планы, корректировки и закупки ссылались на неё обычным product_id.
    is_future: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false(), index=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    batch_items: Mapped[list[BatchItem]] = relationship(back_populates="product")


class Batch(Base):
    """Партия: единица оперативного учёта себестоимости."""

    __tablename__ = "batches"
    __table_args__ = (
        CheckConstraint(
            "current_exchange_rate IS NULL OR current_exchange_rate > 0",
            name="batch_current_rate_positive",
        ),
        CheckConstraint(
            "customs_rate IS NULL OR customs_rate > 0",
            name="batch_customs_rate_positive",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    batch_number: Mapped[str] = mapped_column(String(100), unique=True, nullable=False, index=True)
    batch_type: Mapped[str] = mapped_column(String(20), nullable=False, default="purchase")
    batch_date: Mapped[date] = mapped_column(Date, nullable=False)
    currency: Mapped[str] = mapped_column(String(3), nullable=False, default="RUB")
    supplier_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("counterparties.id", ondelete="SET NULL"), nullable=True, index=True
    )
    supplier: Mapped[str | None] = mapped_column(
        String(255), nullable=True, comment="Наименование поставщика на момент поступления"
    )
    current_exchange_rate: Mapped[Decimal | None] = mapped_column(
        Numeric(15, 6),
        nullable=True,
        comment="Курс валюты контракта к рублю на дату оценки (для RUB = 1)",
    )
    customs_date: Mapped[date | None] = mapped_column(
        Date, nullable=True, comment="Дата растаможки; пусто — партия не растаможена"
    )
    customs_rate: Mapped[Decimal | None] = mapped_column(
        Numeric(15, 6),
        nullable=True,
        comment="Курс на дату растаможки: по нему зафиксированы пошлина и НДС",
    )
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="manual")
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    items: Mapped[list[BatchItem]] = relationship(
        back_populates="batch", cascade="all, delete-orphan"
    )
    expenses: Mapped[list[BatchExpense]] = relationship(
        back_populates="batch", cascade="all, delete-orphan"
    )
    payments: Mapped[list[BatchPayment]] = relationship(
        back_populates="batch", cascade="all, delete-orphan"
    )


class BatchItem(Base):
    """Строка партии: товар, количество, цена за единицу и надбавки.

    Инвойсная стоимость строки не хранится: она всегда равна
    ``unit_price_currency × quantity``. Пошлину и НДС считаем в валюте партии
    (проценты от цены), Risk — отдельная валютная надбавка за единицу; в рубли
    всё переводится по курсу своей категории (см. ``services/cost.py``).

    После растаможки проценты заменяются фиксом: ``duty_fixed_rub`` и
    ``vat_fixed_rub`` — суммы в рублях, посчитанные по курсу на дату растаможки.
    Пока фикс заполнен, проценты в расчёте не участвуют (они остаются в базе,
    чтобы вернуться при отмене растаможки).
    """

    __tablename__ = "batch_items"
    __table_args__ = (
        CheckConstraint("quantity > 0", name="batch_item_quantity_positive"),
        CheckConstraint("unit_price_currency >= 0", name="batch_item_price_nonnegative"),
        CheckConstraint(
            "duty_percent >= 0 AND duty_percent <= 100", name="batch_item_duty_percent"
        ),
        CheckConstraint("vat_percent >= 0 AND vat_percent <= 100", name="batch_item_vat_percent"),
        CheckConstraint("risk_unit_currency >= 0", name="batch_item_risk_nonnegative"),
        CheckConstraint(
            "duty_fixed_rub IS NULL OR duty_fixed_rub >= 0", name="batch_item_duty_fixed"
        ),
        CheckConstraint("vat_fixed_rub IS NULL OR vat_fixed_rub >= 0", name="batch_item_vat_fixed"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    batch_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("batches.id", ondelete="CASCADE"), nullable=False, index=True
    )
    product_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("products.id", ondelete="RESTRICT"), nullable=False, index=True
    )
    quantity: Mapped[Decimal] = mapped_column(Numeric(15, 3), nullable=False, default=Decimal("0"))
    unit_price_currency: Mapped[Decimal] = mapped_column(
        Numeric(15, 4),
        nullable=False,
        default=Decimal("0.0000"),
        comment="Стоимость единицы в валюте партии",
    )
    duty_percent: Mapped[Decimal] = mapped_column(
        Numeric(9, 4),
        nullable=False,
        default=Decimal("0.0000"),
        comment="Пошлина, % от валютной стоимости единицы",
    )
    vat_percent: Mapped[Decimal] = mapped_column(
        Numeric(9, 4),
        nullable=False,
        default=Decimal("22.0000"),
        comment="НДС, % от стоимости единицы с пошлиной",
    )
    risk_unit_currency: Mapped[Decimal] = mapped_column(
        Numeric(15, 4),
        nullable=False,
        default=Decimal("0.0000"),
        comment="Risk за единицу в валюте партии",
    )
    duty_fixed_rub: Mapped[Decimal | None] = mapped_column(
        Numeric(15, 2),
        nullable=True,
        comment="Пошлина строки, ₽: фикс на дату растаможки (пусто — считаем по проценту)",
    )
    vat_fixed_rub: Mapped[Decimal | None] = mapped_column(
        Numeric(15, 2),
        nullable=True,
        comment="НДС строки, ₽: фикс на дату растаможки (пусто — считаем по проценту)",
    )
    purchase_plan_item_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid,
        ForeignKey("purchase_plan_items.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
        comment="Строка плана закупок, по которой пришёл товар; пусто — закупка без плана",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    batch: Mapped[Batch] = relationship(back_populates="items")
    product: Mapped[Product] = relationship(back_populates="batch_items", lazy="joined")
    purchase_plan_item: Mapped[PurchasePlanItem | None] = relationship()
    snapshots: Mapped[list[StockSnapshot]] = relationship(
        back_populates="batch_item", cascade="all, delete-orphan"
    )


class BatchExpense(Base):
    """Общий расход на партию (доставка, пошлина и т.п.).

    Даты у общего расхода нет: он всегда входит в себестоимость. Сумма хранится в
    своей валюте (``RUB`` или ``USD``); рублёвая величина расхода в валюте считается
    по курсу ЦБ на текущий день, поэтому меняется вместе с курсом.
    """

    __tablename__ = "batch_expenses"
    __table_args__ = (
        CheckConstraint("amount_currency >= 0", name="batch_expense_amount_nonnegative"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    batch_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("batches.id", ondelete="CASCADE"), nullable=False, index=True
    )
    amount_currency: Mapped[Decimal] = mapped_column(
        Numeric(15, 2), nullable=False, comment="Сумма расхода в его валюте"
    )
    currency: Mapped[str] = mapped_column(
        String(3), nullable=False, default="RUB", comment="RUB или USD — только выбор"
    )
    description: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="manual")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    batch: Mapped[Batch] = relationship(back_populates="expenses")


class BatchPayment(Base):
    """Валютный платёж по партии: закрывает инвойс или Risk.

    Категория (``invoice`` или ``risk``) говорит, какой валютный долг закрывает
    платёж. Курс фиксируется в момент платежа (вручную или автокурсом — ЦБ на день
    + 8 %) и больше никогда не меняется — поэтому уже сделанные платежи не
    пересчитываются при движении валюты.
    """

    __tablename__ = "batch_payments"
    __table_args__ = (
        CheckConstraint("amount_currency > 0", name="batch_payment_amount_positive"),
        CheckConstraint("exchange_rate > 0", name="batch_payment_rate_positive"),
        CheckConstraint("category IN ('invoice', 'risk')", name="batch_payment_category"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    batch_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("batches.id", ondelete="CASCADE"), nullable=False, index=True
    )
    payment_date: Mapped[date] = mapped_column(Date, nullable=False)
    amount_currency: Mapped[Decimal] = mapped_column(Numeric(15, 2), nullable=False)
    exchange_rate: Mapped[Decimal] = mapped_column(
        Numeric(15, 6), nullable=False, comment="Курс платежа, зафиксирован вручную"
    )
    auto_rate: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
        comment="Курс подставлен автокурсом (ЦБ на день + 8 %), а не введён вручную",
    )
    category: Mapped[str] = mapped_column(
        String(16), nullable=False, default="invoice", comment="invoice или risk"
    )
    comment: Mapped[str | None] = mapped_column(String(255), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    batch: Mapped[Batch] = relationship(back_populates="payments")


class StockSnapshot(Base):
    """Актуальный остаток по строке партии на дату (из отчёта «Остатки»)."""

    __tablename__ = "stock_snapshots"
    __table_args__ = (
        UniqueConstraint("batch_item_id", "snapshot_date", name="batch_item_snapshot_date"),
        CheckConstraint("quantity >= 0", name="stock_snapshot_quantity_nonnegative"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    batch_item_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("batch_items.id", ondelete="CASCADE"), nullable=False, index=True
    )
    snapshot_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    quantity: Mapped[Decimal] = mapped_column(Numeric(15, 3), nullable=False, default=Decimal("0"))
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="1c")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    batch_item: Mapped[BatchItem] = relationship(back_populates="snapshots")


class ImportSession(Base):
    """Журнал загрузки файлов выгрузки из 1С."""

    __tablename__ = "import_sessions"
    __table_args__ = (
        CheckConstraint("month IS NULL OR (month >= 1 AND month <= 12)", name="import_month"),
        CheckConstraint("rows_total >= 0", name="import_rows_total_nonnegative"),
        CheckConstraint("rows_created >= 0", name="import_rows_created_nonnegative"),
        CheckConstraint("rows_updated >= 0", name="import_rows_updated_nonnegative"),
        CheckConstraint("rows_skipped >= 0", name="import_rows_skipped_nonnegative"),
        CheckConstraint("rows_failed >= 0", name="import_rows_failed_nonnegative"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    kind: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    # Период выгрузки: у продаж — месяц, за который она снята. Нужен, чтобы
    # отличить «факт не загружали» от «продаж в месяце не было».
    year: Mapped[int | None] = mapped_column(Integer, nullable=True)
    month: Mapped[int | None] = mapped_column(Integer, nullable=True)
    file_name: Mapped[str] = mapped_column(String(255), nullable=False)
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    rows_total: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    rows_created: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    rows_updated: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    rows_skipped: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    rows_failed: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    message: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

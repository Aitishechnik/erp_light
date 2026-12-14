"""Справочник контрагентов: покупатели, локальные и импортные поставщики.

Одна компания может быть и покупателем, и поставщиком — поэтому это один справочник
с признаками, а не три отдельных. Дубли ловятся по `name_key`: наименование,
приведённое к нижнему регистру с одиночными пробелами.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import (
    Boolean,
    DateTime,
    ForeignKey,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    false,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base
from app.models.auth import User


def name_key(name: str) -> str:
    """Ключ поиска дублей: регистр и лишние пробелы не важны."""
    return " ".join(name.split()).strip().casefold()


class Counterparty(Base):
    """Контрагент с признаками роли."""

    __tablename__ = "counterparties"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    name_key: Mapped[str] = mapped_column(String(255), unique=True, nullable=False, index=True)
    inn: Mapped[str | None] = mapped_column(String(12), nullable=True)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    is_customer: Mapped[bool] = mapped_column(nullable=False, default=False, index=True)
    is_local_supplier: Mapped[bool] = mapped_column(nullable=False, default=False, index=True)
    is_import_supplier: Mapped[bool] = mapped_column(nullable=False, default=False, index=True)
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="manual")
    is_active: Mapped[bool] = mapped_column(nullable=False, default=True, index=True)
    # Заглушка планирования: контрагента ещё нет в 1С. После привязки к реальной
    # карточке заглушка удаляется, а ссылки на неё переезжают на реальную.
    is_future: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false(), index=True
    )
    # Закрепление клиента за менеджером: по нему считается KPI в итогах месяца.
    manager_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid,
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
        comment="Менеджер по продажам, за которым закреплён клиент",
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    manager: Mapped[User | None] = relationship()


class CounterpartyProduct(Base):
    """Позиция номенклатуры, закреплённая за клиентом для планирования.

    Список у каждого клиента свой: в планировании после выбора клиента
    предлагаются только эти позиции. Строки уже созданных планов от списка
    не зависят — убрать позицию из списка не значит стереть план.
    """

    __tablename__ = "counterparty_products"
    __table_args__ = (
        UniqueConstraint(
            "counterparty_id",
            "product_id",
            name="counterparty_product_unique",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    counterparty_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("counterparties.id", ondelete="CASCADE"), nullable=False, index=True
    )
    product_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("products.id", ondelete="CASCADE"), nullable=False, index=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

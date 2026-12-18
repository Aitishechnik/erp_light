"""Схемы справочника контрагентов."""

from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class CounterpartyIn(BaseModel):
    name: str = Field(min_length=1, max_length=255, description="Наименование контрагента")
    inn: str | None = Field(default=None, max_length=12, description="ИНН, необязательно")
    note: str | None = None
    is_customer: bool = False
    is_local_supplier: bool = False
    is_import_supplier: bool = False
    manager_id: uuid.UUID | None = Field(
        default=None, description="Сотрудник, который ведёт клиента (активный менеджер)"
    )


class CounterpartyUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    inn: str | None = Field(default=None, max_length=12)
    note: str | None = None
    is_customer: bool | None = None
    is_local_supplier: bool | None = None
    is_import_supplier: bool | None = None
    is_active: bool | None = None
    manager_id: uuid.UUID | None = Field(
        default=None, description="Менеджер по продажам; null — снять закрепление"
    )


class CounterpartyProductsIn(BaseModel):
    """Новый список номенклатуры клиента: заменяет прежний целиком."""

    product_ids: list[uuid.UUID] = Field(
        default_factory=list, description="Позиции, закреплённые за клиентом"
    )
    expected_product_ids: list[uuid.UUID] | None = Field(
        default=None,
        description=(
            "Список, который видел пользователь. Если на сервере он уже другой, "
            "возвращаем 409 и не затираем чужие правки."
        ),
    )


class CounterpartyOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    name: str
    inn: str | None
    note: str | None
    is_customer: bool
    is_local_supplier: bool
    is_import_supplier: bool
    source: str
    is_active: bool
    is_future: bool = False
    manager_id: uuid.UUID | None = None
    manager_name: str | None = None


# ── Контрагенты будущих периодов ───────────────────────────────────────────
# Заглушка — та же карточка Counterparty с is_future: планы и поступления
# ссылаются на неё обычным id, и после привязки ссылки переезжают на реальную.


class FutureCounterpartyIn(BaseModel):
    """Заглушка: название и роли. ИНН и менеджер появятся вместе с карточкой 1С."""

    name: str = Field(min_length=1, max_length=255, description="Наименование контрагента")
    is_customer: bool = False
    is_local_supplier: bool = False
    is_import_supplier: bool = False


class FutureCounterpartyUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    is_customer: bool | None = None
    is_local_supplier: bool | None = None
    is_import_supplier: bool | None = None


class FutureCounterpartyOut(BaseModel):
    """Строка списка: роли, где заглушка уже используется и можно ли её удалить."""

    id: uuid.UUID
    name: str
    is_customer: bool
    is_local_supplier: bool
    is_import_supplier: bool
    created_at: datetime
    plans_count: int
    rows_count: int
    other_documents: int
    years: list[int]
    delete_allowed: bool


class FutureCounterpartyBindIn(BaseModel):
    counterparty_id: uuid.UUID = Field(description="Реальный контрагент из 1С")


class FutureCounterpartyBindOut(BaseModel):
    counterparty_id: uuid.UUID
    counterparty_name: str
    roles_added: list[str] = Field(
        default_factory=list, description="Роли, которых не было у цели: customer local_supplier…"
    )
    plan_rows: int
    plans: int
    other_rows: int
    years: list[int]

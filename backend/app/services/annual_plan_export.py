"""Выгрузки годового плана продаж в .xlsx.

«Итог по позициям» повторяет вкладку страницы годового плана: та же группировка
по товару и то же округление количества до тысячных, что и на экране. Выгрузка
для сравнения — одна строка на менеджера × клиента × товар и 12 количеств по
месяцам, чтобы её можно было сопоставлять с внешними файлами через ВПР.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from io import BytesIO
from urllib.parse import quote
from uuid import UUID

from openpyxl import Workbook
from openpyxl.styles import Font
from openpyxl.utils import get_column_letter

from app.schemas.planning import AnnualSalesPlanItemOut
from app.services.sales_import_service import product_key

MEDIA_TYPE_XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
HEADERS = ("Код", "Позиция", "Единица", "Итого за год")
SHEET_TITLE = "Итог по позициям"
MONTH_HEADERS = (
    "План Январь",
    "План Февраль",
    "План Март",
    "План Апрель",
    "План Май",
    "План Июнь",
    "План Июль",
    "План Август",
    "План Сентябрь",
    "План Октябрь",
    "План Ноябрь",
    "План Декабрь",
)
COMPARISON_HEADERS = (
    "Ключ",
    "Менеджер",
    "Клиент",
    "Код товара",
    "Наименование товара",
    *MONTH_HEADERS,
)
_QUANTITY_FORMAT = "#,##0.###"
_THOUSANDTH = Decimal("0.001")
FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


@dataclass
class _PositionTotal:
    code: str
    name: str
    unit: str
    thousandths: int


@dataclass(frozen=True)
class _FutureTarget:
    """Обычная позиция, с которой по названию совпала будущая позиция плана."""

    product_id: UUID
    product_code: str
    product_name: str


@dataclass
class _ComparisonRow:
    manager_name: str
    client_name: str
    product_code: str
    product_name: str
    months: list[Decimal]


def _position_totals(items: Iterable[AnnualSalesPlanItemOut]) -> list[_PositionTotal]:
    """Одна строка на товар: менеджеры, клиенты и месяцы складываются вместе."""
    totals: dict[UUID, _PositionTotal] = {}
    for item in items:
        rounded = Decimal(item.quantity).quantize(_THOUSANDTH, rounding=ROUND_HALF_UP)
        thousandths = int(rounded * 1000)
        existing = totals.get(item.product_id)
        if existing is not None:
            existing.thousandths += thousandths
            continue
        totals[item.product_id] = _PositionTotal(
            code=item.product_code,
            name=item.product_name,
            unit=item.unit,
            thousandths=thousandths,
        )
    return sorted(totals.values(), key=lambda row: (row.name.casefold(), row.code.casefold()))


def _safe_text(value: str) -> str:
    """Текст для ячейки: Excel не должен принять его за формулу.

    Строка с ведущим ``=`` превращается в формулу при открытии книги. Такую
    позицию может завести пользователь с правом справочников, а открывает
    выгрузку уже другой сотрудник. Поэтому принудительно оставляем текст и
    добавляем апостроф к управляющим префиксам.
    """
    text = value or ""
    if text.startswith(FORMULA_PREFIXES):
        return f"'{text}"
    return text


def positions_workbook(items: Iterable[AnnualSalesPlanItemOut]) -> bytes:
    """Собрать книгу .xlsx с четырьмя столбцами итога по позициям."""
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = SHEET_TITLE
    sheet.append(list(HEADERS))
    for cell in sheet[1]:
        cell.font = Font(bold=True)

    for row in _position_totals(items):
        quantity = Decimal(row.thousandths) / 1000
        sheet.append([_safe_text(row.code), _safe_text(row.name), _safe_text(row.unit), quantity])
        for cell in sheet[sheet.max_row][:3]:
            # Даже если openpyxl увидел «=» в начале, это текст, а не формула.
            cell.data_type = "s"
        sheet.cell(row=sheet.max_row, column=4).number_format = _QUANTITY_FORMAT

    sheet.freeze_panes = "A2"
    sheet.auto_filter.ref = f"A1:D{sheet.max_row}"
    widths = {"A": 16, "B": 60, "C": 14, "D": 16}
    for letter, width in widths.items():
        sheet.column_dimensions[letter].width = width

    buffer = BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


def positions_filename(year: int) -> str:
    return f"Годовой план {year} — итог по позициям.xlsx"


def positions_content_disposition(year: int) -> str:
    ascii_name = f"annual-sales-plan-{year}-positions.xlsx"
    encoded = quote(positions_filename(year), safe="")
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{encoded}"


def _future_targets(items: list[AnnualSalesPlanItemOut]) -> dict[UUID, _FutureTarget]:
    """Для будущей позиции — единственная обычная позиция плана с тем же названием.

    Сравниваем названия по правилу загрузки продаж: регистр, «ё», кавычки,
    знаки препинания, лишние пробелы и хвосты единиц измерения не важны.
    Неоднозначное совпадение не угадываем: такая позиция остаётся как есть.
    """
    regular: dict[str, dict[UUID, _FutureTarget]] = {}
    for item in items:
        if item.product_is_future or not item.product_name.strip():
            continue
        key = product_key(item.product_name)
        if not key:
            continue
        regular.setdefault(key, {})[item.product_id] = _FutureTarget(
            product_id=item.product_id,
            product_code=item.product_code,
            product_name=item.product_name,
        )

    targets: dict[UUID, _FutureTarget] = {}
    for item in items:
        if not item.product_is_future or not item.product_name.strip():
            continue
        matches = regular.get(product_key(item.product_name), {})
        if len(matches) == 1:
            targets[item.product_id] = next(iter(matches.values()))
    return targets


def _comparison_rows(items: list[AnnualSalesPlanItemOut]) -> list[_ComparisonRow]:
    """Свернуть строки плана в одну строку на менеджера, клиента и товар."""
    targets = _future_targets(items)
    rows: dict[tuple[UUID, UUID, UUID], _ComparisonRow] = {}
    for item in items:
        target = targets.get(item.product_id)
        product_id = target.product_id if target is not None else item.product_id
        product_code = target.product_code if target is not None else item.product_code
        product_name = target.product_name if target is not None else item.product_name
        key = (item.manager_id, item.client_id, product_id)
        row = rows.get(key)
        if row is None:
            row = _ComparisonRow(
                manager_name=item.manager_name,
                client_name=item.client_name,
                product_code=product_code,
                product_name=product_name,
                months=[Decimal(0)] * 12,
            )
            rows[key] = row
        row.months[item.month - 1] += item.quantity

    result = [
        _ComparisonRow(
            manager_name=row.manager_name,
            client_name=row.client_name,
            product_code=row.product_code,
            product_name=row.product_name,
            months=[
                quantity.quantize(_THOUSANDTH, rounding=ROUND_HALF_UP) for quantity in row.months
            ],
        )
        for row in rows.values()
    ]
    return sorted(
        result,
        key=lambda row: (
            row.manager_name.casefold(),
            row.client_name.casefold(),
            row.product_code.casefold(),
            row.product_name.casefold(),
        ),
    )


def comparison_workbook(items: Iterable[AnnualSalesPlanItemOut], year: int) -> bytes:
    """Собрать книгу для сравнения: менеджер, клиент, товар и 12 месяцев.

    В файле нет формул, объединённых ячеек и итоговых строк: только шапка и
    числовые количества. Ключ (``Менеджер|Клиент|Код товара``) стоит первым,
    чтобы его можно было использовать как искомое значение ВПР.
    """
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = f"{year} г"
    sheet.append(list(COMPARISON_HEADERS))
    for cell in sheet[1]:
        cell.font = Font(bold=True)

    for row in _comparison_rows(list(items)):
        key = f"{row.manager_name}|{row.client_name}|{row.product_code}"
        sheet.append(
            [
                _safe_text(key),
                _safe_text(row.manager_name),
                _safe_text(row.client_name),
                _safe_text(row.product_code),
                _safe_text(row.product_name),
                *(quantity if quantity else 0 for quantity in row.months),
            ]
        )
        last_row = sheet[sheet.max_row]
        for cell in last_row[:5]:
            cell.data_type = "s"
        for cell in last_row[5:]:
            cell.number_format = _QUANTITY_FORMAT

    sheet.freeze_panes = "F2"
    last_column = get_column_letter(len(COMPARISON_HEADERS))
    sheet.auto_filter.ref = f"A1:{last_column}{sheet.max_row}"
    for letter, width in {"A": 46, "B": 24, "C": 30, "D": 16, "E": 55}.items():
        sheet.column_dimensions[letter].width = width
    for index in range(6, len(COMPARISON_HEADERS) + 1):
        sheet.column_dimensions[get_column_letter(index)].width = 16

    buffer = BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


def comparison_filename(year: int) -> str:
    return f"Годовой план {year} — для сравнения.xlsx"


def comparison_content_disposition(year: int) -> str:
    ascii_name = f"annual-sales-plan-{year}-comparison.xlsx"
    encoded = quote(comparison_filename(year), safe="")
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{encoded}"

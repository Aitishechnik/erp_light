"""Выгрузка «Итога по позициям» годового плана в .xlsx.

Файл повторяет вкладку страницы годового плана: та же группировка по товару
и то же округление количества до тысячных, что и на экране.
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

from app.schemas.planning import AnnualSalesPlanItemOut

MEDIA_TYPE_XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
HEADERS = ("Код", "Позиция", "Единица", "Итого за год")
SHEET_TITLE = "Итог по позициям"
_QUANTITY_FORMAT = "#,##0.###"
_THOUSANDTH = Decimal("0.001")
FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


@dataclass
class _PositionTotal:
    code: str
    name: str
    unit: str
    thousandths: int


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

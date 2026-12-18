"""Позиции партии из выгрузки 1С «Партия» (грузятся из карточки поступления).

Из файла берём только то, что есть в нашей программе: **номенклатуру** и
**количество**. Остальные колонки выгрузки — способ отражения расходов, серия,
коэффициент, цена, суммы, НДС, страна происхождения, заказ поставщику, заказ,
склад, счёт передачи — не читаются.

В форме 1С с 2026-11 появилась колонка **«Код»**, и номенклатура опознаётся по
ней: код — ключ справочника, поэтому переименование позиции в 1С больше не
ломает загрузку. Файлы прежней формы без колонки «Код» принимаются по-старому,
по наименованию.

Финансовую часть партии (цены, суммы, курс, себестоимость) этот загрузчик не
считает — это отдельная задача. Строки создаются без инвойсной суммы, поэтому
такая партия в остатки не попадает, пока суммы не появятся.

Правила:
  * файл принимается целиком или не принимается вовсе: если хоть одна строка не
    сходится со справочником, в поступлении ничего не меняется, а причины
    показываются закупщику;
  * номенклатура ищется по коду 1С — регистр и лишние пробелы не важны; кода
    нет в справочнике — файл не принимается, в причине видны и код, и название;
  * в файле без колонки «Код» (прежняя форма) позиция ищется по наименованию без
    учёта регистра, «ё» и лишних пробелов; нашлось несколько позиций — просим
    уточнить справочник, сами не угадываем;
  * новая номенклатура не заводится;
  * единица измерения из файла сверяется со справочником: количество в другой
    единице испортило бы себестоимость единицы;
  * повторная загрузка заменяет позиции партии; если у партии уже есть платежи,
    замена отклоняется — суммы платежей считались бы от другого инвойса;
  * строка сама привязывается к первой строке утверждённого плана того же сырья
    за год поступления; снять или сменить привязку можно в карточке.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.domain import Batch, BatchItem, ImportSession, Product
from app.services.import_service import (
    KIND_BATCH_ITEMS,
    MAX_PROBLEMS,
    ImportDataError,
    read_rows,
)
from app.services.purchase_plan_service import auto_plan_item_id

QUANTITY_STEP = Decimal("0.001")
MAX_QUANTITY = Decimal("999999999999.999")


def name_key(name: str) -> str:
    """Ключ поиска номенклатуры по названию: регистр, «ё» и лишние пробелы не важны."""
    return " ".join(str(name).split()).strip().casefold().replace("ё", "е")


def code_key(code: str) -> str:
    """Ключ поиска номенклатуры по коду 1С: лишние пробелы и регистр не важны."""
    return " ".join(str(code).split()).strip().casefold()


def parse_quantity(value: str) -> Decimal | None:
    """Количество из 1С: «20000», «20 000», «2 000,5». None — если не число."""
    text = " ".join(str(value).split()).replace(" ", "").replace(",", ".")
    if not text:
        return None
    try:
        number = Decimal(text)
    except InvalidOperation:
        return None
    return number if number.is_finite() else None


@dataclass(frozen=True)
class PreparedItem:
    """Разобранная и проверенная строка файла."""

    product: Product
    quantity: Decimal


def _product_maps(db: Session) -> tuple[dict[str, list[Product]], dict[str, list[Product]]]:
    """Справочник номенклатуры в двух разрезах: по коду 1С и по наименованию."""
    by_code: dict[str, list[Product]] = {}
    by_name: dict[str, list[Product]] = {}
    for product in db.execute(select(Product)).scalars().all():
        by_code.setdefault(code_key(product.code), []).append(product)
        by_name.setdefault(name_key(product.name), []).append(product)
    return by_code, by_name


def _prepare(db: Session, rows: list[dict[str, str]]) -> tuple[list[PreparedItem], list[str]]:
    """Проверить все строки файла. Пишем только если проблем нет ни в одной."""
    by_code, by_name = _product_maps(db)
    # Новая форма 1С отдаёт колонку «Код»; в прежней её нет, и тогда остаётся
    # искать по названию — так старые выгрузки продолжают грузиться.
    code_column = bool(rows) and "Код" in rows[0]
    prepared: list[PreparedItem] = []
    problems: list[str] = []

    for number, row in enumerate(rows, start=2):
        name = row["Номенклатура"].strip()
        code = row.get("Код", "").strip()
        quantity = parse_quantity(row["Количество"])
        unit = row.get("Ед.", "").strip()

        if code_column and not code:
            problems.append(
                f"строка {number}: пустой код 1С у «{name}» — без кода позиция не опознаётся"
            )
            continue
        if not code_column and not name:
            problems.append(f"строка {number}: пустая номенклатура")
            continue
        if quantity is None:
            problems.append(f"строка {number}: не разобрано количество «{row['Количество']}»")
            continue
        # В БД количество хранится как Numeric(15,3). Округляем явно, чтобы
        # CHECK(quantity > 0) не превращал 0.0004 в необработанный 500.
        quantity = quantity.quantize(QUANTITY_STEP, rounding=ROUND_HALF_UP)
        if quantity <= 0:
            problems.append(f"строка {number}: количество должно быть больше нуля")
            continue
        if quantity > MAX_QUANTITY:
            problems.append(f"строка {number}: количество больше допустимого")
            continue

        if code_column:
            matches = by_code.get(code_key(code), [])
            if not matches:
                problems.append(f"строка {number}: код «{code}» («{name}») не найден в справочнике")
                continue
            if len(matches) > 1:
                codes = ", ".join(sorted(product.code for product in matches))
                problems.append(
                    f"строка {number}: по коду «{code}» в справочнике несколько позиций ({codes})"
                )
                continue
        else:
            matches = by_name.get(name_key(name), [])
            if not matches:
                problems.append(f"строка {number}: номенклатура «{name}» не найдена в справочнике")
                continue
            if len(matches) > 1:
                codes = ", ".join(sorted(product.code for product in matches))
                problems.append(
                    f"строка {number}: по названию «{name}» в справочнике "
                    f"несколько позиций ({codes})"
                )
                continue

        product = matches[0]
        if unit and name_key(unit) != name_key(product.unit):
            problems.append(
                f"строка {number}: единица в файле «{unit}», а в справочнике «{product.unit}»"
            )
            continue

        prepared.append(PreparedItem(product=product, quantity=quantity))

    return prepared, problems


def _message(problems: list[str]) -> str:
    """Текст для закупщика: первые MAX_PROBLEMS причин и сколько ещё осталось."""
    head = problems[:MAX_PROBLEMS]
    text = "Файл не загружен. " + "; ".join(head)
    rest = len(problems) - len(head)
    if rest > 0:
        text += f" (и ещё {rest})"
    return text


def _journal(
    db: Session,
    batch: Batch,
    file_name: str,
    content: bytes,
    *,
    rows_total: int,
    loaded: int,
    replaced: int,
    problems: list[str],
) -> ImportSession:
    """Строка журнала загрузок: видно и в карточке поступления, и на «Загрузке данных»."""
    message = [f"поступление {batch.batch_number}: загружено строк {loaded}"]
    if replaced:
        message.append(f"заменено прежних строк: {replaced}")
    message.extend(problems)
    session = ImportSession(
        kind=KIND_BATCH_ITEMS,
        file_name=file_name,
        content_hash=hashlib.sha256(content).hexdigest(),
        status="failed" if problems else "ok",
        rows_total=rows_total,
        rows_created=loaded,
        rows_updated=replaced,
        rows_skipped=0,
        # Файл со списком проблем не загружается целиком: отклонены все его
        # строки, а не только те, что попали в текст ошибки.
        rows_failed=rows_total if problems else 0,
        message="; ".join(message),
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    return session


def import_items(db: Session, batch: Batch, file_name: str, content: bytes) -> ImportSession:
    """Заменить позиции партии строками файла «Партия» из 1С."""
    rows = read_rows(content, KIND_BATCH_ITEMS)
    prepared, problems = _prepare(db, rows)
    if not problems and not prepared:
        problems = ["в файле нет строк с товаром"]

    if problems:
        _journal(
            db,
            batch,
            file_name,
            content,
            rows_total=len(rows),
            loaded=0,
            replaced=0,
            problems=problems,
        )
        raise ImportDataError(_message(problems))

    replaced = len(batch.items)
    for item in list(batch.items):
        db.delete(item)
    db.flush()
    for row in prepared:
        db.add(
            BatchItem(
                batch_id=batch.id,
                product_id=row.product.id,
                quantity=row.quantity,
                purchase_plan_item_id=auto_plan_item_id(db, row.product.id, batch.batch_date),
            )
        )

    return _journal(
        db,
        batch,
        file_name,
        content,
        rows_total=len(rows),
        loaded=len(prepared),
        replaced=replaced,
        problems=[],
    )


__all__ = [
    "MAX_PROBLEMS",
    "PreparedItem",
    "code_key",
    "import_items",
    "name_key",
    "parse_quantity",
]

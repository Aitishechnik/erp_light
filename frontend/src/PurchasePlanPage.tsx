import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  acknowledgePurchasePlanSource,
  applyPurchasePlanTemplate,
  approvePurchasePlan,
  type Country,
  can,
  createPurchasePlan,
  deletePurchasePlan,
  errorMessage,
  fetchCountries,
  fetchProducts,
  fetchPurchasePlans,
  fetchPurchasePlanTemplate,
  formatDate,
  formatMoney,
  formatQuantity,
  MONTH_TITLES,
  type Product,
  type PurchasePlan,
  type PurchasePlanChange,
  type PurchasePlanItemIn,
  type PurchasePlanMonth,
  type PurchasePlanPosition,
  type PurchasePlanSourceEvent,
  type PurchasePlanTemplate,
  rejectPurchasePlan,
  reopenPurchasePlan,
  requestPurchasePlanRevision,
  type SessionUser,
  savePurchasePlanItems,
  savePurchasePlanTemplate,
  submitPurchasePlan,
} from './api'
import { PageHelp } from './PageHelp'
import { PurchaseConsumptionView } from './PurchaseConsumptionView'
import { PurchasePlanHistory } from './PurchasePlanHistory'
import { PurchasePlanTemplatePanel } from './PurchasePlanTemplatePanel'
import { SearchSelect, type SearchSelectOption } from './SearchSelect'

const QTY_PATTERN = /^\d+(?:[.,]\d{1,3})?$/
const NORM_PATTERN = /^\d+(?:[.,]\d{1,4})?$/
const PRICE_PATTERN = /^\d+(?:[.,]\d{1,2})?$/

function normalize(raw: string): string {
  return raw.trim().replace(',', '.')
}

/** «100.000» → «100», «250.50» → «250.5»: в поле лишние нули не нужны. */
function trimZeros(raw: string): string {
  return raw.includes('.') ? raw.replace(/\.?0+$/, '') : raw
}

function toMilli(raw: string): number {
  return Math.round(Number(normalize(raw)) * 1000)
}

/**
 * Количество строки: итог позиции × коэффициент.
 *
 * Закупщик вводит только коэффициент (сколько сырья нужно на единицу
 * продукции), количество считается само — и у основного сырья, и у
 * альтернативы, у каждой свой коэффициент. Округляем до трёх знаков:
 * больше сервер всё равно не хранит.
 */
function quantityFor(position: PurchasePlanPosition | undefined, norm: string): string {
  const coefficient = Number(normalize(norm))
  const total = Number(normalize(position?.total ?? ''))
  if (!Number.isFinite(coefficient) || coefficient <= 0) return ''
  if (!Number.isFinite(total) || total <= 0) return ''
  const value = Math.round(total * coefficient * 1000) / 1000
  return value > 0 ? trimZeros(value.toFixed(3)) : ''
}

function monthShort(month: number): string {
  return (MONTH_TITLES[month - 1] ?? '').slice(0, 3).toLowerCase()
}

type DraftRow = {
  key: string
  /** Строка плана на сервере; пусто у новой. */
  id: string | null
  /** Основная строка для альтернативы; пусто у обычной строки. */
  alternativeOfId: string | null
  salesProductId: string
  productId: string
  productCode: string
  productName: string
  countryId: string
  countryName: string
  deliveryDays: number
  quantity: string
  /** Норма расхода: единиц сырья на единицу позиции, пусто — не задана. */
  norm: string
  priceRub: string
  notes: string
  unit: string
  /** Поступило по связанным поступлениям и процент исполнения. */
  factQuantity: string
  factShare: string
  /** Факт по месяцам прихода: месяц → количество. */
  factMonths: { month: number; quantity: string }[]
  /** Остаток сырья после закрытого месяца: уже куплено, но не продано. */
  carryover: string
  carryoverMonth: number | null
}

type PreviewEntry = {
  month: number
  quantityMilli: number
  orderYear: number
  orderMonth: number
  overdue: boolean
}

/** Тот же расчёт, что на сервере: доли месяцев и месяц заказа от срока доставки. */
function splitPreview(
  annualMilli: number,
  position: PurchasePlanPosition | undefined,
  deliveryDays: number,
  planYear: number,
): PreviewEntry[] {
  if (!position || annualMilli <= 0) return []
  const shares = position.months
    .map((row) => ({ month: row.month, milli: toMilli(row.quantity) }))
    .filter((row) => row.milli > 0)
    .sort((left, right) => left.month - right.month)
  const total = shares.reduce((sum, row) => sum + row.milli, 0)
  if (total <= 0) return []

  const today = new Date()
  const shift = deliveryDays > 0 ? Math.ceil(deliveryDays / 30) : 0
  const result: PreviewEntry[] = []
  let remaining = annualMilli
  shares.forEach((share, index) => {
    const isLast = index === shares.length - 1
    let milli = isLast
      ? remaining
      : Math.min(Math.round((annualMilli * share.milli) / total), remaining)
    milli = Math.max(milli, 0)
    remaining -= milli
    if (milli <= 0) return
    const orderIndex = planYear * 12 + share.month - 1 - shift
    const orderYear = Math.floor(orderIndex / 12)
    const orderMonth = (((orderIndex % 12) + 12) % 12) + 1
    result.push({
      month: share.month,
      quantityMilli: milli,
      orderYear,
      orderMonth,
      overdue:
        orderYear < today.getFullYear() ||
        (orderYear === today.getFullYear() && orderMonth < today.getMonth() + 1),
    })
  })
  return result
}

/** Потребность по норме: продажи месяца × норма (тот же расчёт, что на сервере). */
function previewByNorm(
  norm: number,
  months: PurchasePlanMonth[],
  deliveryDays: number,
  planYear: number,
): PreviewEntry[] {
  if (!(norm > 0)) return []
  const today = new Date()
  const shift = deliveryDays > 0 ? Math.ceil(deliveryDays / 30) : 0
  const result: PreviewEntry[] = []
  for (const month of [...months].sort((left, right) => left.month - right.month)) {
    const sold = toMilli(month.quantity)
    if (sold <= 0) continue
    const milli = Math.round(sold * norm)
    if (milli <= 0) continue
    const orderIndex = planYear * 12 + month.month - 1 - shift
    const orderYear = Math.floor(orderIndex / 12)
    const orderMonth = (((orderIndex % 12) + 12) % 12) + 1
    result.push({
      month: month.month,
      quantityMilli: milli,
      orderYear,
      orderMonth,
      overdue:
        orderYear < today.getFullYear() ||
        (orderYear === today.getFullYear() && orderMonth < today.getMonth() + 1),
    })
  }
  return result
}

/** Месяцы потребности: закрытые — по факту продаж, остальные — по плану. */
function positionNeedMonths(
  position: PurchasePlanPosition | undefined,
  closed: Set<number>,
): PurchasePlanMonth[] {
  if (!position) return []
  if (closed.size === 0) return position.months
  const fact = new Map((position.fact_months ?? []).map((row) => [row.month, row.quantity]))
  return position.months.map((row) =>
    closed.has(row.month) ? { month: row.month, quantity: fact.get(row.month) ?? '0' } : row,
  )
}

/** Годовая потребность по норме: сумма месяцев × норма. */
function needTotalOf(months: PurchasePlanMonth[], norm: number): number {
  return months.reduce((sum, row) => sum + Number(row.quantity), 0) * norm
}

/** Как показывать график заказа: сводкой или кварталами. */
type ScheduleMode = 'summary' | 'quarters'

const SCHEDULE_MODES: { id: ScheduleMode; title: string }[] = [
  { id: 'summary', title: 'кратко' },
  { id: 'quarters', title: 'кварталы' },
]

type ScheduleRow = {
  entry: PreviewEntry
  need: number
  covered: number
  remaining: number
  carry: number
  /** Перекрыто, %: не больше 100 — перезатар показывать не нужно. */
  share: number
  /** Срок заказа — этот месяц, но ещё не прошёл. */
  soon: boolean
}

/** Сводка по сырью: строки плана с одним сырьём делят приходы и излишек. */
type GroupTotals = {
  rows: number
  positions: number
  /** Сколько альтернативных строк закрывают эту же потребность. */
  alternatives: number
  /** Сколько закрыли именно альтернативы. */
  alternativeUsed: number
  need: number
  fact: number
  covered: number
  remaining: number
  carry: number
  months: Set<number>
}

type Coverage = {
  byRow: Map<string, ScheduleRow[]>
  group: Map<string, GroupTotals>
  /** Расход альтернативы по месяцам: сколько её прихода ушло на основную потребность. */
  used: Map<string, { total: number; months: Map<number, number> }>
}

/** Строки с одним сырьём — один общий котёл; у новой строки без сырья свой. */
function groupKey(row: DraftRow): string {
  return row.productId ? `product:${row.productId}` : `row:${row.key}`
}

/** Поделить покрытие пропорционально потребности; остаток — большей доле. */
function allocateShare(needs: number[], covered: number): number[] {
  const total = needs.reduce((sum, need) => sum + need, 0)
  if (total <= 0 || covered <= 0) return needs.map(() => 0)
  const ratio = covered / total
  const parts = needs.map((need) => Math.min(Math.floor(ratio * need), need))
  let rest = covered - parts.reduce((sum, part) => sum + part, 0)
  const order = needs
    .map((need, index) => ({ index, left: ratio * need - Math.floor(ratio * need) }))
    .sort((left, right) => right.left - left.left || left.index - right.index)
  let cursor = 0
  while (rest > 0 && order.length > 0) {
    const target = order[cursor % order.length]
    if (target === undefined) break
    parts[target.index] = (parts[target.index] ?? 0) + 1
    rest -= 1
    cursor += 1
  }
  return parts
}

/** Тот же расчёт покрытия, что на сервере: сначала основное, затем альтернативы. */
function coverDrafts(
  drafts: DraftRow[],
  positions: PurchasePlanPosition[],
  planYear: number,
  closed: Set<number> = new Set(),
): Coverage {
  const byRow = new Map<string, ScheduleRow[]>()
  const group = new Map<string, GroupTotals>()
  const used = new Map<string, { total: number; months: Map<number, number> }>()

  const mains = drafts.filter((row) => row.alternativeOfId === null)
  const altsByMain = new Map<string, DraftRow[]>()
  for (const row of drafts) {
    if (row.alternativeOfId === null) continue
    const bucket = altsByMain.get(row.alternativeOfId) ?? []
    bucket.push(row)
    altsByMain.set(row.alternativeOfId, bucket)
  }

  const families = new Map<string, DraftRow[]>()
  for (const row of mains) {
    const key = groupKey(row)
    const bucket = families.get(key) ?? []
    bucket.push(row)
    families.set(key, bucket)
  }

  const today = new Date()
  const current = today.getFullYear() * 12 + today.getMonth()

  families.forEach((family, familyKey) => {
    const familyAlts = family.flatMap((row) => altsByMain.get(row.id ?? row.key) ?? [])
    const rows = [...family, ...familyAlts]
    const entries = new Map<string, PreviewEntry[]>()
    const fact = new Map<string, Map<number, number>>()
    const available = new Map<string, number>()
    for (const row of rows) {
      const position = positions.find((item) => item.product_id === row.salesProductId)
      const norm = Number(normalize(row.norm))
      const hasNorm = Number.isFinite(norm) && norm > 0
      entries.set(
        row.key,
        hasNorm
          ? previewByNorm(norm, positionNeedMonths(position, closed), row.deliveryDays, planYear)
          : splitPreview(toMilli(row.quantity), position, row.deliveryDays, planYear),
      )
      const months = new Map<number, number>()
      for (const month of row.factMonths) {
        months.set(month.month, (months.get(month.month) ?? 0) + toMilli(month.quantity))
      }
      fact.set(row.key, months)
      available.set(row.key, 0)
      byRow.set(row.key, [])
    }
    for (const row of familyAlts) used.set(row.key, { total: 0, months: new Map() })

    const needMonths = new Set<number>()
    family.forEach((row) => {
      entries.get(row.key)?.forEach((entry) => {
        needMonths.add(entry.month)
      })
    })
    // Приход может прийти в месяц без потребности: он ждёт ближайшую потребность,
    // поэтому такие месяцы тоже участвуют в расчёте.
    const monthSet = new Set(needMonths)
    rows.forEach((row) => {
      fact.get(row.key)?.forEach((_quantity, month) => {
        monthSet.add(month)
      })
    })
    const months = [...monthSet].sort((left, right) => left - right)

    let coveredMilli = 0
    for (const month of months) {
      for (const row of rows) {
        available.set(row.key, (available.get(row.key) ?? 0) + (fact.get(row.key)?.get(month) ?? 0))
      }
      const participants = family
        .map((row) => ({ row, entry: entries.get(row.key)?.find((item) => item.month === month) }))
        .filter((item): item is { row: DraftRow; entry: PreviewEntry } => item.entry !== undefined)
      const needs = participants.map((item) => item.entry.quantityMilli)
      const needTotal = needs.reduce((sum, need) => sum + need, 0)

      // Сначала основное сырьё. Котёл общий: запас любой основной строки может
      // закрыть потребность другой, даже если у неё самой в этом месяце
      // потребности нет.
      const mainAvail = family.map((row) => available.get(row.key) ?? 0)
      const taken = Math.min(
        needTotal,
        mainAvail.reduce((sum, value) => sum + value, 0),
      )
      const spentMain = allocateShare(mainAvail, taken)
      family.forEach((row, index) => {
        available.set(row.key, (available.get(row.key) ?? 0) - (spentMain[index] ?? 0))
      })

      const shortfall = needTotal - taken
      const altAvail = familyAlts.map((row) => available.get(row.key) ?? 0)
      const altTaken = Math.min(
        shortfall,
        altAvail.reduce((sum, value) => sum + value, 0),
      )
      if (altTaken > 0) {
        const spentAlt = allocateShare(altAvail, altTaken)
        familyAlts.forEach((row, index) => {
          const part = spentAlt[index] ?? 0
          available.set(row.key, (available.get(row.key) ?? 0) - part)
          if (part > 0) {
            const entry = used.get(row.key)
            if (entry) {
              entry.months.set(month, (entry.months.get(month) ?? 0) + part)
              entry.total += part
            }
          }
        })
      }

      const covered = allocateShare(needs, taken + altTaken)
      const carry = [...available.values()].reduce((sum, value) => sum + value, 0) / 1000
      participants.forEach((item, index) => {
        const part = covered[index] ?? 0
        byRow.get(item.row.key)?.push({
          entry: item.entry,
          need: item.entry.quantityMilli / 1000,
          covered: part / 1000,
          remaining: (item.entry.quantityMilli - part) / 1000,
          carry,
          share: item.entry.quantityMilli > 0 ? (part / item.entry.quantityMilli) * 100 : 0,
          soon:
            !item.entry.overdue &&
            item.entry.orderYear * 12 + item.entry.orderMonth - 1 === current,
        })
      })
      coveredMilli += taken + altTaken
    }

    const needMilli = family.reduce((sum, row) => sum + toMilli(row.quantity), 0)
    const factMilli = rows.reduce(
      (sum, row) => sum + row.factMonths.reduce((acc, month) => acc + toMilli(month.quantity), 0),
      0,
    )
    const alternativeUsed = familyAlts.reduce(
      (sum, row) => sum + (used.get(row.key)?.total ?? 0),
      0,
    )
    const totals: GroupTotals = {
      rows: family.length,
      positions: new Set(family.map((row) => row.salesProductId)).size,
      alternatives: familyAlts.length,
      alternativeUsed: alternativeUsed / 1000,
      need: needMilli / 1000,
      fact: factMilli / 1000,
      covered: coveredMilli / 1000,
      remaining: Math.max(needMilli - coveredMilli, 0) / 1000,
      carry: [...available.values()].reduce((sum, value) => sum + value, 0) / 1000,
      months: monthSet,
    }
    group.set(familyKey, totals)
  })
  return { byRow, group, used }
}

function orderDate(row: ScheduleRow): string {
  return `01.${String(row.entry.orderMonth).padStart(2, '0')}.${row.entry.orderYear}`
}

function needMonth(row: ScheduleRow, year: number): string {
  return `${(MONTH_TITLES[row.entry.month - 1] ?? '').toLowerCase()} ${year}`
}

const QUARTER_TITLES = ['I квартал', 'II квартал', 'III квартал', 'IV квартал']

/** Месяцы графика одной строки — запасной вариант, когда сырьё у строки одно. */
function monthsOf(schedule: PreviewEntry[]): Set<number> {
  return new Set(schedule.map((entry) => entry.month))
}

/** Факт по месяцам, которых нет в графике сырья: показываем отдельной строкой. */
function extraFacts(row: DraftRow, months: Set<number>): string {
  const outside = row.factMonths.filter((month) => !months.has(month.month))
  if (outside.length === 0) return ''
  return `вне графика: ${outside
    .map((month) => `${monthShort(month.month)} ${formatQuantity(month.quantity)}`)
    .join(' · ')}`
}

/** Строка «по сырью»: приход общий, поэтому показываем котёл целиком. */
function GroupNote({ group, year, unit }: { group: GroupTotals; year: number; unit: string }) {
  const share = group.need > 0 ? (group.covered / group.need) * 100 : 0
  const rest =
    group.remaining > 0 ? `докупить ${formatQuantity(group.remaining.toFixed(3))} ${unit}` : ''
  const carry =
    group.carry > 0
      ? `излишек ${formatQuantity(group.carry.toFixed(3))} ${unit} на ${year + 1}`
      : ''
  const alternative =
    group.alternativeUsed > 0
      ? `в т. ч. альтернативой ${formatQuantity(group.alternativeUsed.toFixed(3))} ${unit}`
      : ''
  return (
    <span className="sched-group" data-testid="schedule-group">
      <span className="sched-group-line">
        по сырью ({group.positions} поз.
        {group.alternatives > 0 ? `, ${group.alternatives} альт.` : ''}): перекрыто{' '}
        {formatQuantity(group.covered.toFixed(3))} из {formatQuantity(group.need.toFixed(3))} {unit}{' '}
        ({formatQuantity(share.toFixed(1))} %)
      </span>
      <span className="sched-group-line">
        {[rest, carry, alternative].filter(Boolean).join(' · ')}
      </span>
    </span>
  )
}

/** Таблица месяцев: потребность, сколько нужно, к какому числу заказать и что пришло. */
function ScheduleTable({
  rows,
  year,
  extra,
  unit,
}: {
  rows: ScheduleRow[]
  year: number
  extra: string
  unit: string
}) {
  return (
    <table className="sched-table" data-testid="schedule-table">
      <thead>
        <tr>
          <th>Месяц потребности</th>
          <th>Нужно, {unit}</th>
          <th>Заказать к</th>
          <th>Перекрыто</th>
          <th>Докупить, {unit}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr
            key={row.entry.month}
            className={row.entry.overdue ? 'overdue' : row.soon ? 'soon' : undefined}
          >
            <td>{needMonth(row, year)}</td>
            <td className="num">{formatQuantity(row.need.toFixed(3))}</td>
            <td>
              {orderDate(row)}
              {row.entry.overdue ? ' · просрочен' : ''}
            </td>
            <td>
              {row.covered > 0 ? (
                <span
                  className={row.share >= 100 ? 'cover-line done' : 'cover-line'}
                  title={`Перекрыто ${formatQuantity(row.covered.toFixed(3))} ${unit}`}
                >
                  {formatQuantity(row.share.toFixed(1))} %
                </span>
              ) : (
                '—'
              )}
            </td>
            <td className="num">
              {row.remaining > 0 ? formatQuantity(row.remaining.toFixed(3)) : '—'}
            </td>
          </tr>
        ))}
      </tbody>
      {extra ? (
        <tfoot>
          <tr>
            <td colSpan={5} className="hint">
              {extra}
            </td>
          </tr>
        </tfoot>
      ) : null}
    </table>
  )
}

/** Кварталы графика: месяцы объединены по три, расчёт тот же. */
function ScheduleView({
  rows,
  year,
  extra,
  unit,
}: {
  rows: ScheduleRow[]
  year: number
  extra: string
  unit: string
}) {
  const extraLine = extra ? <span className="month-fact extra">{extra}</span> : null

  return (
    <div className="sched-quarters" data-testid="schedule-quarters">
      {[1, 2, 3, 4].map((quarter, index) => {
        const group = rows.filter((row) => Math.ceil(row.entry.month / 3) === quarter)
        if (group.length === 0) return null
        const need = group.reduce((sum, row) => sum + row.need, 0)
        const covered = group.reduce((sum, row) => sum + row.covered, 0)
        const remaining = group.reduce((sum, row) => sum + row.remaining, 0)
        const first = group.reduce((best, row) =>
          row.entry.orderYear * 12 + row.entry.orderMonth <
          best.entry.orderYear * 12 + best.entry.orderMonth
            ? row
            : best,
        )
        return (
          <span className="q-card" key={quarter}>
            <span className="q-title">
              {QUARTER_TITLES[index]} {year}
            </span>
            <span className="q-sum">
              {formatQuantity(need.toFixed(3))} {unit}
            </span>
            <span
              className={
                first.entry.overdue ? 'q-order overdue' : first.soon ? 'q-order soon' : 'q-order'
              }
            >
              заказ к {orderDate(first)}
            </span>
            {first.entry.overdue || first.soon ? (
              <span className="q-note">
                {first.entry.overdue ? 'срок прошёл' : 'срок в этом месяце'}
              </span>
            ) : null}
            <span className="q-fact">
              {remaining > 0
                ? `перекрыто ${formatQuantity(covered.toFixed(3))} · докупить ${formatQuantity(
                    remaining.toFixed(3),
                  )} ${unit}`
                : `перекрыто полностью (${formatQuantity(covered.toFixed(3))} ${unit})`}
            </span>
          </span>
        )
      })}
      {extraLine}
    </div>
  )
}

function draftsFromPlan(plan: PurchasePlan): DraftRow[] {
  const positions = new Map(plan.positions.map((position) => [position.product_id, position]))
  return plan.items.map((item) => {
    // В интерфейсе коэффициент показываем с запятой, как остальные числа.
    const norm =
      item.norm === null || item.norm === undefined ? '' : trimZeros(item.norm).replace('.', ',')
    const position = positions.get(item.sales_product_id)
    return {
      key: item.id,
      id: item.id,
      alternativeOfId: item.alternative_of_id,
      salesProductId: item.sales_product_id,
      productId: item.product_id,
      productCode: item.product_code,
      productName: item.product_name,
      countryId: item.country_id,
      countryName: item.country_name,
      deliveryDays: item.delivery_days,
      // Количество не храним как ввод: оно всегда пересчитывается от нормы.
      quantity: quantityFor(position, norm),
      norm,
      priceRub: item.price_rub === null ? '' : trimZeros(item.price_rub),
      notes: item.notes ?? '',
      unit: item.unit,
      factQuantity: item.fact_quantity,
      factShare: item.fact_share,
      factMonths: item.fact_months ?? [],
      carryover: item.carryover ?? '0',
      carryoverMonth: item.carryover_month ?? null,
    }
  })
}

/** Все строки позиции заполнены настолько, чтобы сохранить из них шаблон. */
function rowsAreComplete(rows: DraftRow[]): boolean {
  if (rows.length === 0) return false
  return rows.every((row) => {
    const norm = normalize(row.norm)
    const quantity = normalize(row.quantity)
    return (
      row.productId !== '' &&
      row.countryId !== '' &&
      norm !== '' &&
      NORM_PATTERN.test(norm) &&
      Number(norm) > 0 &&
      QTY_PATTERN.test(quantity) &&
      Number(quantity) > 0
    )
  })
}

function changeLabel(change: PurchasePlanChange): string {
  if (change.kind === 'added') return 'новая позиция'
  if (change.kind === 'removed') return 'позиция убрана'
  const was = Number(change.was ?? 0)
  const now = Number(change.now ?? 0)
  const delta = now - was
  const sign = delta > 0 ? '+' : '−'
  return `${sign}${formatQuantity(Math.abs(delta).toFixed(3))}`
}

function ChangesTable({
  changes,
  onGo,
}: {
  changes: PurchasePlanChange[]
  onGo?: (productId: string) => void
}) {
  return (
    <div className="purchase-table">
      <table data-testid="source-changes">
        <thead>
          <tr>
            <th scope="col">Позиция</th>
            <th scope="col">Месяц</th>
            <th scope="col" className="num">
              Было
            </th>
            <th scope="col" className="num">
              Стало
            </th>
            <th scope="col">Что изменилось</th>
            <th scope="col" aria-label="Перейти" />
          </tr>
        </thead>
        <tbody>
          {changes.map((change) => (
            <tr key={`${change.product_id}-${change.month}-${change.kind}`}>
              <td>
                {change.code} · {change.name}
                <span className="unit">, {change.unit}</span>
              </td>
              <td>{MONTH_TITLES[change.month - 1]}</td>
              <td className="num">{change.was === null ? '—' : formatQuantity(change.was)}</td>
              <td className="num">{change.now === null ? '—' : formatQuantity(change.now)}</td>
              <td>{changeLabel(change)}</td>
              <td>
                {onGo ? (
                  <button type="button" className="mini" onClick={() => onGo(change.product_id)}>
                    Перейти
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function HistoryBlock({ events }: { events: PurchasePlanSourceEvent[] }) {
  if (events.length === 0) return null
  return (
    <details className="source-history" data-testid="source-history">
      <summary>История изменений плана продаж ({events.length})</summary>
      {events.map((event) => (
        <div key={event.id} className="source-history-entry">
          <p className="hint">
            {formatDate(event.acknowledged_at)} · принял: {event.acknowledged_by_name ?? '—'} ·
            изменений: {event.changes.length}
          </p>
          <ChangesTable changes={event.changes} />
        </div>
      ))}
    </details>
  )
}

export function PurchasePlanPage({ user, focus }: { user: SessionUser; focus?: string[] }) {
  const thisYear = new Date().getFullYear()
  const [year, setYear] = useState(focus?.[0] ? Number(focus[0]) : thisYear)
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>('summary')
  /** Вид плана: обычная разузловка или зеркальный расход сырья. */
  const [view, setView] = useState<'plan' | 'consumption' | 'history'>('plan')
  /** У каждой позиции своя таблица: раскрытые строки помним по ключу. */
  const [openSchedule, setOpenSchedule] = useState<string[]>([])

  const toggleSchedule = (key: string) =>
    setOpenSchedule((current) =>
      current.includes(key) ? current.filter((row) => row !== key) : [...current, key],
    )
  const [plans, setPlans] = useState<PurchasePlan[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [countries, setCountries] = useState<Country[]>([])
  const [drafts, setDrafts] = useState<DraftRow[]>([])
  /** Слепок сохранённых строк: по нему видно, есть ли несохранённые правки. */
  const [baseline, setBaseline] = useState('[]')
  const dirtyRef = useRef(false)
  const appliedFocusRef = useRef<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const [showChanges, setShowChanges] = useState(false)
  const [flashId, setFlashId] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  /** Раскрытый шаблон одной позиции: состав и история версий. */
  const [templatePreview, setTemplatePreview] = useState<{
    productId: string
    data: PurchasePlanTemplate
  } | null>(null)

  // Сырьё ищем по коду и названию, а не листаем выпадающий список из 1С.
  const productOptions = useMemo<SearchSelectOption[]>(
    () =>
      products.map((product) => ({
        value: product.id,
        label: `${product.code} · ${product.name}`,
        keywords: `${product.code} ${product.name} ${product.unit}`,
      })),
    [products],
  )

  const plan = plans.find((row) => row.year === year) ?? null
  const dirty = plan !== null && JSON.stringify(drafts) !== baseline
  dirtyRef.current = dirty
  const isEditor = can(user, 'purchase_plan', 'edit')
  const isPurchaser = isEditor
  const isExecutive = can(user, 'purchase_plan', 'approve')
  const yearEditable = (plan?.editable_months.length ?? 0) > 0
  const canEdit = plan !== null && plan.status === 'draft' && isEditor && yearEditable
  /**
   * backend `_ensure_source_acknowledged` требует annual_state == 'ok'.
   * В публичном source это missing (плана нет) и revision (пересматривается).
   */
  const annualBlocksConsent =
    plan !== null && (plan.source.state === 'missing' || plan.source.state === 'revision')
  const canSubmit =
    canEdit && drafts.length > 0 && plan?.source.state !== 'changed' && !annualBlocksConsent
  const canApprove = plan !== null && plan.status === 'on_review' && isExecutive
  const canApproveNow = canApprove && plan.source.state !== 'changed' && !annualBlocksConsent
  const submitBlockedReason =
    plan?.source.state === 'changed'
      ? 'Сначала примите изменения плана продаж'
      : annualBlocksConsent
        ? plan.source.title
        : undefined
  const approveBlockedReason =
    plan?.source.state === 'changed'
      ? 'Сначала примите изменения плана продаж'
      : annualBlocksConsent
        ? plan.source.title
        : undefined
  const canReopen = plan !== null && plan.status === 'approved' && isExecutive
  const canDelete = can(user, 'purchase_plan', 'delete') && plan !== null && plan.status === 'draft'
  const sourceChanged = plan?.source.state === 'changed' || plan?.source.state === 'no_snapshot'
  const canRequestRevision =
    plan !== null &&
    plan.status === 'approved' &&
    isPurchaser &&
    sourceChanged &&
    plan.source.revision_requested_at === null
  const canAcknowledge = plan !== null && plan.status !== 'approved' && isEditor && sourceChanged

  const reload = useCallback(async () => {
    try {
      setPlans(await fetchPurchasePlans())
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [])

  useEffect(() => {
    void reload()
    fetchProducts({ kinds: ['raw'] })
      .then((rows) => setProducts(rows.filter((row) => row.is_active && row.kind === 'raw')))
      .catch(() => setProducts([]))
    fetchCountries()
      .then(setCountries)
      .catch(() => setCountries([]))
  }, [reload])

  useEffect(() => {
    if (!plan) {
      setDrafts([])
      setBaseline('[]')
      setRejectReason('')
      return
    }
    // Смена года/перезагрузка не должна молча перетереть несохранённые строки.
    if (dirtyRef.current) return
    const next = draftsFromPlan(plan)
    setDrafts(next)
    setBaseline(JSON.stringify(next))
    setRejectReason('')
    setTemplatePreview(null)
  }, [plan])

  const run = async (action: () => Promise<unknown>, _message: string) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await action()
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const updateRow = (key: string, patch: Partial<DraftRow>) => {
    setDrafts((current) =>
      current.map((row) => {
        if (row.key !== key) return row
        const next = { ...row, ...patch }
        // Меняется коэффициент — пересчитывается количество. Другие поля
        // количество не трогают: ввести его руками нельзя.
        if (patch.norm !== undefined) {
          const position = plan?.positions.find((item) => item.product_id === row.salesProductId)
          next.quantity = quantityFor(position, next.norm)
        }
        return next
      }),
    )
  }

  const removeRow = (key: string) => {
    // Альтернативы не отправляем вместе с основной: сервер повысит одну из них
    // до основной, чтобы потребность не исчезла вместе с убранным сырьём.
    setDrafts((current) => current.filter((row) => row.key !== key && row.alternativeOfId !== key))
  }

  const addRow = (position: PurchasePlanPosition) => {
    setDrafts((current) => [
      ...current,
      {
        key: `new-${position.product_id}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        id: null,
        alternativeOfId: null,
        salesProductId: position.product_id,
        productId: '',
        productCode: '',
        productName: '',
        countryId: '',
        countryName: '',
        deliveryDays: 30,
        quantity: '',
        norm: '',
        priceRub: '',
        notes: '',
        unit: '',
        factQuantity: '0',
        factShare: '0',
        factMonths: [],
        carryover: '0',
        carryoverMonth: null,
      },
    ])
    setError(null)
  }

  const addAlternative = (main: DraftRow) => {
    if (main.id === null) return
    setDrafts((current) => [
      ...current,
      {
        key: `new-alt-${main.key}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        id: null,
        alternativeOfId: main.id,
        salesProductId: main.salesProductId,
        productId: '',
        productCode: '',
        productName: '',
        countryId: '',
        countryName: '',
        deliveryDays: 30,
        quantity: '',
        norm: '',
        priceRub: '',
        notes: '',
        unit: main.unit,
        factQuantity: '0',
        factShare: '0',
        factMonths: [],
        carryover: '0',
        carryoverMonth: null,
      },
    ])
    setError(null)
  }

  const collectItems = (): PurchasePlanItemIn[] | null => {
    const items: PurchasePlanItemIn[] = []
    for (const [index, row] of drafts.entries()) {
      if (!row.productId) {
        setError(`Строка ${index + 1}: выберите сырьё`)
        return null
      }
      if (!row.countryId) {
        setError(`Строка ${index + 1}: выберите страну — от неё зависит срок доставки`)
        return null
      }
      const norm = normalize(row.norm)
      if (norm === '' || !NORM_PATTERN.test(norm) || Number(norm) <= 0) {
        setError(
          `Строка ${index + 1}: укажите коэффициент — количество считается как итог позиции × коэффициент`,
        )
        return null
      }
      const quantity = normalize(row.quantity)
      if (!QTY_PATTERN.test(quantity) || Number(quantity) <= 0) {
        setError(
          `Строка ${index + 1}: количество не посчиталось — проверьте коэффициент и итог позиции`,
        )
        return null
      }
      const price = normalize(row.priceRub)
      if (price !== '' && !PRICE_PATTERN.test(price)) {
        setError(`Строка ${index + 1}: цена — неотрицательное число`)
        return null
      }
      items.push({
        id: row.id,
        alternative_of_id: row.alternativeOfId,
        sales_product_id: row.salesProductId,
        product_id: row.productId,
        country_id: row.countryId,
        quantity,
        norm: norm === '' ? null : norm,
        price_rub: price === '' ? null : price,
        notes: row.notes || null,
      })
    }
    return items
  }

  /** Сохранить строки на сервер. false — проверка или сервер не пропустили данные. */
  const persistDrafts = async (): Promise<boolean> => {
    if (!plan) return true
    const items = collectItems()
    if (!items) return false
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const knownTemplates = new Set(
        plan.positions
          .filter((position) => position.template)
          .map((position) => position.product_id),
      )
      const saved = await savePurchasePlanItems(plan.id, items, plan.updated_at)
      const remembered = saved.positions.filter(
        (position) => position.template && !knownTemplates.has(position.product_id),
      )
      // Сейчас строки на сервере совпадают с экраном — снимаем признак правок.
      setBaseline(JSON.stringify(drafts))
      if (remembered.length > 0) {
        setNotice(
          remembered.length === 1
            ? `Шаблон сохранён для позиции «${remembered[0]?.name ?? ''}»`
            : `Шаблоны сохранены для позиций: ${remembered.length}`,
        )
      }
      return true
    } catch (err) {
      setError(errorMessage(err))
      return false
    } finally {
      setBusy(false)
    }
  }

  const replacePlan = (updated: PurchasePlan) => {
    setPlans((current) => current.map((row) => (row.id === updated.id ? updated : row)))
  }

  const toggleTemplatePreview = async (position: PurchasePlanPosition) => {
    if (templatePreview?.productId === position.product_id) {
      setTemplatePreview(null)
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const data = await fetchPurchasePlanTemplate(position.product_id)
      setTemplatePreview({ productId: position.product_id, data })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  /** Применить шаблон к пустой позиции. Несохранённые строки сначала сохраняем. */
  const applyTemplate = async (position: PurchasePlanPosition) => {
    if (!plan) return
    setError(null)
    setNotice(null)
    setBusy(true)
    try {
      if (dirtyRef.current && !(await persistDrafts())) return
      const updated = await applyPurchasePlanTemplate(plan.id, position.product_id)
      replacePlan(updated)
      setTemplatePreview(null)
      setNotice(`Шаблон применён к позиции «${position.name}». Проверьте строки и введите цены.`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  /** Явно сохранить текущий полный состав позиции как новую версию шаблона. */
  const updateTemplate = async (position: PurchasePlanPosition) => {
    if (!plan) return
    setError(null)
    setNotice(null)
    setBusy(true)
    try {
      if (dirtyRef.current && !(await persistDrafts())) return
      const beforeVersion = position.template?.version ?? null
      const updated = await savePurchasePlanTemplate(plan.id, position.product_id)
      const afterVersion =
        updated.positions.find((row) => row.product_id === position.product_id)?.template
          ?.version ?? null
      replacePlan(updated)
      setTemplatePreview(null)
      setNotice(
        afterVersion === beforeVersion
          ? 'Текущий состав уже сохранён в активной версии шаблона'
          : `Шаблон обновлён: версия ${afterVersion ?? '—'}`,
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    if (!plan) return
    if (!(await persistDrafts())) return
    await reload()
    setError(null)
  }

  /** Сменить год: при несохранённых правках сначала сохранить их. */
  const switchYear = async (next: number) => {
    if (next === year) return
    if (dirtyRef.current) {
      if (!(await persistDrafts())) return
      await reload()
    }
    setError(null)
    setYear(next)
  }

  /** Принять изменения плана продаж, не потеряв несохранённые строки сырья. */
  const acknowledgeSource = async () => {
    if (!plan) return
    if (dirtyRef.current) {
      if (!(await persistDrafts())) return
      await reload()
    }
    await run(
      () => acknowledgePurchasePlanSource(plan.id),
      'Изменения плана продаж приняты к сведению',
    )
  }

  // Год по ссылке из сообщения может смениться уже после открытия страницы.
  useEffect(() => {
    if (!focus || focus.length === 0) return
    const key = focus.join('/')
    if (appliedFocusRef.current === key) return
    appliedFocusRef.current = key
    const nextFocusYear = Number(focus[0])
    if (!Number.isFinite(nextFocusYear) || nextFocusYear === year) return
    if (dirty) {
      setError('Есть несохранённые изменения плана закупок — сохраните их перед сменой года')
      appliedFocusRef.current = null
      return
    }
    setYear(nextFocusYear)
  }, [focus, year, dirty])

  const submit = () => {
    if (!plan) return
    if (drafts.length === 0) {
      setError('Нельзя отправить пустой план: добавьте хотя бы одну строку')
      return
    }
    if (drafts.some((row) => row.priceRub.trim() === '')) {
      setError('Укажите цену у всех строк: без цены план не отправить')
      return
    }
    if (plan.source.state === 'changed') {
      setError('Сначала примите изменения плана продаж к сведению')
      return
    }
    if (annualBlocksConsent) {
      setError(plan.source.title)
      return
    }
    const items = collectItems()
    if (!items) return
    // Отправляем то, что на экране: сначала сохраняем строки, потом отправляем.
    // Иначе несохранённые правки молча терялись, а отправлялась старая версия.
    void run(async () => {
      await savePurchasePlanItems(plan.id, items, plan.updated_at)
      setBaseline(JSON.stringify(drafts))
      await submitPurchasePlan(plan.id)
    }, 'План отправлен на согласование')
  }

  const goTo = (productId: string) => {
    const element = document.getElementById(`position-${productId}`)
    element?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    setFlashId(productId)
    window.setTimeout(() => setFlashId(null), 2000)
  }

  const totalAmount = drafts.reduce((sum, row) => {
    if (row.priceRub.trim() === '') return sum
    return sum + Number(normalize(row.priceRub) || 0) * Number(normalize(row.quantity) || 0)
  }, 0)

  const changedPositions = new Set((plan?.source.changes ?? []).map((row) => row.product_id))
  const source = plan?.source
  const closedMonths = new Set(plan?.closed_months ?? [])
  const coverage = coverDrafts(drafts, plan?.positions ?? [], plan?.year ?? year, closedMonths)

  return (
    <section>
      <header className="page-head">
        <h1>План закупок сырья</h1>
        <PageHelp>
          <p>
            Годовой план строится из финально согласованного годового плана продаж. Позиция
            раскладывается на сырьё: закупщик указывает сырьё, страну и коэффициент — сколько сырья
            нужно на единицу продукции. Количество считается само: итог позиции × коэффициент, у
            альтернативы свой коэффициент. Страна задаёт срок доставки, по нему считается месяц
            заказа. Утверждает исполнительный директор.
          </p>
          {view === 'consumption' ? (
            <p>
              В режиме «Расход сырья» план показан наоборот: сначала сырьё, под ним — готовая
              продукция и нормы. Потребность = план продаж позиции × норма расхода; закрытые месяцы
              считаются по факту продаж. Альтернативные строки — расход при замене основного сырья,
              к основному он не прибавляется. Разверните «по месяцам», чтобы увидеть расход по
              каждому месяцу.
            </p>
          ) : view === 'history' ? (
            <p>
              История изменений плана: когда перевыполнили продажи или пересмотрели план. В каждой
              записи — месяц, причина, автор и «было → стало» по строкам; раскройте запись, чтобы
              увидеть подробности.
            </p>
          ) : null}
        </PageHelp>
        <div className="toolbar">
          <button
            type="button"
            aria-label="Предыдущий год"
            disabled={busy}
            onClick={() => {
              void switchYear(year - 1)
            }}
          >
            ←
          </button>
          <strong data-testid="purchase-year">{year}</strong>
          <button
            type="button"
            aria-label="Следующий год"
            disabled={busy}
            onClick={() => {
              void switchYear(year + 1)
            }}
          >
            →
          </button>
          {plan === null && isEditor ? (
            <>
              <span className="sep" />
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    const created = await createPurchasePlan(year)
                    setYear(created.year)
                  }, 'План создан')
                }
              >
                Создать план на {year}
              </button>
            </>
          ) : null}
        </div>
      </header>

      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="hint saved template-notice" role="status" data-testid="template-notice">
          {notice}
        </p>
      ) : null}

      {plan === null ? (
        <div className="empty-state" data-testid="purchase-no-plan">
          <strong>На {year} год плана закупок сырья нет</strong>
          <span>
            {isEditor
              ? 'План создаётся на основании финально согласованного годового плана продаж за этот год.'
              : 'План создаёт директор по закупкам.'}
          </span>
        </div>
      ) : (
        <>
          <div className="purchase-summary" data-testid="purchase-plan-card">
            <span>{plan.created_by_name}</span>
            <span className={`badge status-${plan.status}`} data-testid="purchase-status">
              {plan.status_title}
            </span>
            <span>позиций: {plan.positions.length}</span>
            <span>строк: {drafts.length}</span>
            <span className="total">сумма: {formatMoney(totalAmount.toFixed(2))} ₽</span>
            {plan.approved_by_name ? <span>утвердил: {plan.approved_by_name}</span> : null}
          </div>

          {plan.notes ? (
            <p className="hint plan-notes" data-testid="plan-notes">
              {plan.notes}
            </p>
          ) : null}

          <fieldset className="sched-switch view-switch">
            <legend>Вид плана</legend>
            <span className="hint">Вид:</span>
            <button
              type="button"
              className={view === 'plan' ? 'mini active' : 'mini'}
              aria-pressed={view === 'plan'}
              data-testid="view-plan"
              onClick={() => setView('plan')}
            >
              План закупок
            </button>
            <button
              type="button"
              className={view === 'consumption' ? 'mini active' : 'mini'}
              aria-pressed={view === 'consumption'}
              data-testid="view-consumption"
              onClick={() => setView('consumption')}
            >
              Расход сырья
            </button>
            <button
              type="button"
              className={view === 'history' ? 'mini active' : 'mini'}
              aria-pressed={view === 'history'}
              data-testid="view-history"
              onClick={() => setView('history')}
            >
              История изменений
            </button>
          </fieldset>

          {view === 'plan' ? (
            <>
              {source ? (
                <>
                  {source.state === 'changed' || source.state === 'no_snapshot' ? (
                    <div className="source-alert" data-testid="source-alert">
                      <div className="source-alert-head">
                        <strong>{source.title}</strong>
                        <span className="hint">
                          снимок: {formatDate(source.snapshot_at)} · годовой план:{' '}
                          {source.annual_status_title ?? '—'}
                        </span>
                      </div>
                      <p className="hint">
                        Затронуто позиций: {changedPositions.size}.{' '}
                        {plan.status === 'approved'
                          ? isExecutive
                            ? 'План утверждён: верните его в работу, чтобы директор по закупкам поправил строки сырья.'
                            : 'План утверждён: запросите пересмотр, чтобы вернуть его в работу и поправить строки сырья.'
                          : 'Проверьте строки сырья и примите изменения к сведению — после этого план можно отправлять на согласование.'}
                      </p>
                      <div className="toolbar">
                        {canRequestRevision ? (
                          <button
                            type="button"
                            className="primary"
                            disabled={busy}
                            data-testid="source-request-revision"
                            onClick={() =>
                              run(
                                () =>
                                  requestPurchasePlanRevision(
                                    plan.id,
                                    rejectReason || 'план продаж пересмотрен',
                                  ),
                                'Запрос на пересмотр отправлен',
                              )
                            }
                          >
                            Запросить пересмотр
                          </button>
                        ) : null}
                        {canAcknowledge ? (
                          <button
                            type="button"
                            className="primary"
                            disabled={busy}
                            data-testid="source-ack"
                            onClick={() => void acknowledgeSource()}
                          >
                            Принять к сведению
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setShowChanges(!showChanges)}
                        >
                          {showChanges ? 'Скрыть изменения' : 'Показать изменения'}
                        </button>
                      </div>
                      {showChanges ? <ChangesTable changes={source.changes} onGo={goTo} /> : null}
                    </div>
                  ) : (
                    <div className="source-info" data-testid="source-info">
                      <strong>{source.title}</strong>
                      <span className="hint">
                        {source.state === 'ok'
                          ? `снимок от ${formatDate(source.snapshot_at)}`
                          : `годовой план: ${source.annual_status_title ?? 'не согласован'}`}
                      </span>
                    </div>
                  )}
                  <HistoryBlock events={source.history} />
                </>
              ) : null}

              {source?.revision_requested_at ? (
                <p className="hint warn" data-testid="revision-requested">
                  {isExecutive
                    ? `Директор по закупкам просит пересмотреть план (${
                        source.revision_requested_by_name ?? '—'
                      }, ${formatDate(source.revision_requested_at)}). Верните план в работу, чтобы он
                  его поправил.`
                    : `Запрос на пересмотр отправлен исполнительному директору (${formatDate(
                        source.revision_requested_at,
                      )}).`}
                </p>
              ) : null}

              <div className="toolbar">
                {canEdit ? (
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => void save()}
                  >
                    Сохранить
                  </button>
                ) : null}
                {canEdit ? (
                  <button
                    type="button"
                    disabled={busy || !canSubmit}
                    title={submitBlockedReason}
                    onClick={submit}
                  >
                    Отправить на согласование
                  </button>
                ) : null}
                {canApprove ? (
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !canApproveNow}
                    title={approveBlockedReason}
                    onClick={() => void run(() => approvePurchasePlan(plan.id), 'План утверждён')}
                  >
                    Утвердить
                  </button>
                ) : null}
                {canApprove || canReopen ? (
                  <input
                    aria-label="Причина"
                    placeholder="Причина"
                    value={rejectReason}
                    onChange={(event) => setRejectReason(event.target.value)}
                  />
                ) : null}
                {canApprove ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await rejectPurchasePlan(plan.id, rejectReason)
                        setRejectReason('')
                      }, 'План возвращён на доработку')
                    }
                  >
                    Вернуть на доработку
                  </button>
                ) : null}
                {canReopen ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await reopenPurchasePlan(plan.id, rejectReason)
                        setRejectReason('')
                      }, 'План возвращён в работу')
                    }
                  >
                    Вернуть в работу
                  </button>
                ) : null}
                {canDelete ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (confirm('Удалить план закупок сырья?')) {
                        void run(() => deletePurchasePlan(plan.id), 'План удалён')
                      }
                    }}
                  >
                    Удалить
                  </button>
                ) : null}
                {isEditor && plan.status === 'approved' ? (
                  <span className="status-chip" data-testid="plan-approved-chip">
                    Утверждён
                  </span>
                ) : null}
              </div>

              <fieldset className="sched-switch">
                <legend className="sr-only">Вид графика заказа</legend>
                <span className="hint">График заказа:</span>
                {SCHEDULE_MODES.map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    className={scheduleMode === mode.id ? 'mini active' : 'mini'}
                    aria-pressed={scheduleMode === mode.id}
                    onClick={() => setScheduleMode(mode.id)}
                  >
                    {mode.title}
                  </button>
                ))}
              </fieldset>

              <div className="purchase-table">
                <table className="plan-grid" data-testid="purchase-table">
                  <thead>
                    <tr>
                      <th scope="col">Сырьё</th>
                      <th scope="col">Страна</th>
                      <th
                        scope="col"
                        className="num"
                        title="Коэффициент: единиц сырья на единицу позиции"
                      >
                        Коэф.
                      </th>
                      <th
                        scope="col"
                        className="num"
                        title="Количество за год: итог позиции × коэффициент"
                      >
                        Кол-во
                      </th>
                      <th scope="col" className="num">
                        Цена, ₽
                      </th>
                      <th scope="col" className="num">
                        Сумма, ₽
                      </th>
                      <th scope="col">График заказа</th>
                      <th scope="col" aria-label="Действия" />
                    </tr>
                  </thead>
                  {plan.positions.map((position) => {
                    const rows = drafts.filter((row) => row.salesProductId === position.product_id)
                    const templateInfo = position.template ?? null
                    const completeRows = rowsAreComplete(rows)
                    // Альтернатива показывается сразу под своей основной строкой.
                    const ordered: DraftRow[] = []
                    for (const row of rows.filter((item) => item.alternativeOfId === null)) {
                      ordered.push(row)
                      if (row.id !== null) {
                        ordered.push(...rows.filter((item) => item.alternativeOfId === row.id))
                      }
                    }
                    return (
                      <tbody key={position.product_id}>
                        <tr
                          className={`need-row${flashId === position.product_id ? ' flash' : ''}`}
                          id={`position-${position.product_id}`}
                          data-testid={`position-${position.code}`}
                        >
                          <td colSpan={8}>
                            <div className="need-head">
                              <span
                                className="need-total"
                                title="Итог по позиции плана продаж (готовая продукция)"
                              >
                                <span className="need-total-caption">итог позиции</span>
                                {formatQuantity(position.total)}
                                <small>{position.unit}</small>
                              </span>
                              <span className="need-title-block">
                                <span className="need-title">
                                  {position.code} · {position.name}
                                </span>
                              </span>
                              {position.changed ? (
                                <span className="badge need-changed">изменено</span>
                              ) : null}
                              {position.status === 'added' ? (
                                <span className="badge need-added">новая позиция</span>
                              ) : null}
                              {position.status === 'removed' ? (
                                <span className="badge need-removed">
                                  позиции больше нет в плане продаж
                                </span>
                              ) : null}
                              {position.status === 'orphan' ? (
                                <span className="badge need-removed">вне плана продаж</span>
                              ) : null}
                              <span
                                className={position.decomposed ? 'need-state ok' : 'need-state'}
                              >
                                {position.decomposed ? 'разложено' : 'не разложено'}
                              </span>
                              {templateInfo ? (
                                <span
                                  className="badge template-badge"
                                  data-testid={`template-badge-${position.code}`}
                                >
                                  шаблон v{templateInfo.version} · {templateInfo.row_count} стр.
                                  {templateInfo.alternative_count > 0
                                    ? ` · альтернатив: ${templateInfo.alternative_count}`
                                    : ''}
                                </span>
                              ) : null}
                              {templateInfo ? (
                                <button
                                  type="button"
                                  className="mini"
                                  disabled={busy}
                                  data-testid={`template-toggle-${position.code}`}
                                  onClick={() => void toggleTemplatePreview(position)}
                                >
                                  {templatePreview?.productId === position.product_id
                                    ? 'Скрыть шаблон'
                                    : 'Показать шаблон'}
                                </button>
                              ) : null}
                              {templateInfo && rows.length === 0 && canEdit ? (
                                <button
                                  type="button"
                                  className="mini primary"
                                  disabled={busy}
                                  data-testid={`template-apply-${position.code}`}
                                  onClick={() => void applyTemplate(position)}
                                >
                                  Применить шаблон
                                </button>
                              ) : null}
                              {completeRows && canEdit ? (
                                <button
                                  type="button"
                                  className="mini"
                                  disabled={busy}
                                  data-testid={`template-save-${position.code}`}
                                  onClick={() => void updateTemplate(position)}
                                >
                                  {templateInfo ? 'Обновить шаблон' : 'Сохранить как шаблон'}
                                </button>
                              ) : null}
                              {canEdit ? (
                                <button
                                  type="button"
                                  className="mini"
                                  aria-label={`Добавить сырьё ${position.code}`}
                                  onClick={() => addRow(position)}
                                >
                                  + Добавить сырьё
                                </button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                        {templatePreview?.productId === position.product_id ? (
                          <tr className="template-preview-row">
                            <td colSpan={8}>
                              <PurchasePlanTemplatePanel
                                template={templatePreview.data}
                                positionName={position.name}
                                onClose={() => setTemplatePreview(null)}
                              />
                            </td>
                          </tr>
                        ) : null}
                        {rows.length === 0 ? (
                          <tr>
                            <td colSpan={8} className="hint" data-testid={`empty-${position.code}`}>
                              Сырьё не добавлено.
                            </td>
                          </tr>
                        ) : (
                          ordered.map((row, index) => {
                            const quantity = normalize(row.quantity)
                            const normText = normalize(row.norm)
                            const normValue = Number(normText)
                            const hasNorm =
                              normText !== '' && Number.isFinite(normValue) && normValue > 0
                            const monthsForNeed = hasNorm
                              ? positionNeedMonths(position, closedMonths)
                              : []
                            const schedule = hasNorm
                              ? previewByNorm(normValue, monthsForNeed, row.deliveryDays, plan.year)
                              : splitPreview(
                                  toMilli(quantity),
                                  position,
                                  row.deliveryDays,
                                  plan.year,
                                )
                            const needTotal = hasNorm ? needTotalOf(monthsForNeed, normValue) : 0
                            const price = normalize(row.priceRub)
                            const sum =
                              price !== '' && QTY_PATTERN.test(quantity)
                                ? Number(price) * Number(quantity)
                                : null
                            const label = `${position.code} ${index + 1}`
                            const isAlternative = row.alternativeOfId !== null
                            const alternativeUsed = (coverage.used.get(row.key)?.total ?? 0) / 1000
                            const group = coverage.group.get(groupKey(row))
                            const rowSchedule = coverage.byRow.get(row.key) ?? []
                            const expanded = openSchedule.includes(row.key)
                            // В строке — только действие: что и к какой дате заказать.
                            const nearestOrder =
                              rowSchedule.find((item) => item.remaining > 0) ?? null
                            const rowNeed = rowSchedule.reduce((sum, item) => sum + item.need, 0)
                            const rowCovered = rowSchedule.reduce(
                              (sum, item) => sum + item.covered,
                              0,
                            )
                            const rowRemaining = rowSchedule.reduce(
                              (sum, item) => sum + item.remaining,
                              0,
                            )
                            const coveredShare = rowNeed > 0 ? (rowCovered / rowNeed) * 100 : 0
                            const rowCarry =
                              rowSchedule.length > 0
                                ? (rowSchedule[rowSchedule.length - 1]?.carry ?? 0)
                                : 0
                            // График «ниже» — сразу под своей строкой, а не в конце позиции.
                            const wideGrouped = (group?.rows ?? 1) > 1
                            // Таблица и кварталы — сразу под своей строкой, а не в конце позиции.
                            const showWide =
                              !isAlternative &&
                              schedule.length > 0 &&
                              (scheduleMode === 'quarters' || expanded)
                            const wideRow = showWide ? (
                              <tr className="schedule-wide">
                                <td colSpan={8}>
                                  <div className="sched-wide-summary">
                                    {wideGrouped && group ? (
                                      <GroupNote
                                        group={group}
                                        year={plan.year}
                                        unit={row.unit || 'ед.'}
                                      />
                                    ) : rowSchedule.length > 1 ? (
                                      <span className="sched-line" data-testid={`need-${row.key}`}>
                                        потребность {formatQuantity(rowNeed.toFixed(3))}{' '}
                                        {row.unit || 'ед.'} · перекрыто{' '}
                                        {formatQuantity(rowCovered.toFixed(3))} (
                                        {formatQuantity(coveredShare.toFixed(1))} %) · докупить{' '}
                                        {formatQuantity(rowRemaining.toFixed(3))}{' '}
                                        {row.unit || 'ед.'}
                                        {(group?.alternativeUsed ?? 0) > 0
                                          ? ` · из них альтернативой ${formatQuantity(
                                              (group?.alternativeUsed ?? 0).toFixed(3),
                                            )}`
                                          : ''}
                                        {rowCarry > 0
                                          ? ` · излишек ${formatQuantity(
                                              rowCarry.toFixed(3),
                                            )} ${row.unit || 'ед.'} на ${plan.year + 1}`
                                          : ''}
                                      </span>
                                    ) : null}
                                    {Number(row.carryover) > 0 && row.carryoverMonth ? (
                                      <span
                                        className="sched-line sched-carryover"
                                        data-testid={`carryover-${row.key}`}
                                      >
                                        остаток после {monthShort(row.carryoverMonth)} {plan.year}:{' '}
                                        {formatQuantity(Number(row.carryover).toFixed(3))}{' '}
                                        {row.unit || 'ед.'} — на складе, закрывает следующие месяцы
                                      </span>
                                    ) : null}
                                  </div>
                                  {scheduleMode === 'quarters' ? (
                                    <>
                                      <div className="sched-wide-head">
                                        <b>{row.productName || 'Сырьё'}</b>
                                        {row.countryName ? ` · ${row.countryName}` : ''}
                                      </div>
                                      <ScheduleView
                                        rows={rowSchedule}
                                        year={plan.year}
                                        extra={extraFacts(row, group?.months ?? monthsOf(schedule))}
                                        unit={row.unit || 'ед.'}
                                      />
                                    </>
                                  ) : null}
                                  {expanded ? (
                                    <ScheduleTable
                                      rows={rowSchedule}
                                      year={plan.year}
                                      extra=""
                                      unit={row.unit || 'ед.'}
                                    />
                                  ) : null}
                                </td>
                              </tr>
                            ) : null
                            return (
                              <Fragment key={row.key}>
                                <tr
                                  className={isAlternative ? 'alt-row' : undefined}
                                  data-testid={`purchase-row-${row.key}`}
                                >
                                  <td>
                                    {canEdit ? (
                                      <SearchSelect
                                        label={`Сырьё ${label}`}
                                        value={row.productId}
                                        options={
                                          row.productId &&
                                          !products.some((item) => item.id === row.productId)
                                            ? [
                                                ...productOptions,
                                                {
                                                  value: row.productId,
                                                  label: `${row.productCode} · ${row.productName} (отключено)`,
                                                },
                                              ]
                                            : productOptions
                                        }
                                        placeholder="Код или название"
                                        emptyText="Сырьё не найдено"
                                        wide
                                        onChange={(value) => {
                                          // Пока человек печатает, поиск сообщает пустое
                                          // значение: старое сырьё строки не теряем.
                                          if (value === '') return
                                          const chosen = products.find((item) => item.id === value)
                                          updateRow(row.key, {
                                            productId: value,
                                            productCode: chosen?.code ?? '',
                                            productName: chosen?.name ?? '',
                                            unit: chosen?.unit ?? '',
                                          })
                                        }}
                                      />
                                    ) : (
                                      row.productName
                                    )}
                                    {canEdit && row.productName ? (
                                      <span className="raw-name" title={row.productName}>
                                        {row.productName}
                                      </span>
                                    ) : null}
                                    {isAlternative ? (
                                      <span
                                        className="badge badge-alt"
                                        data-testid={`alt-badge-${row.key}`}
                                      >
                                        альтернатива
                                      </span>
                                    ) : null}
                                    {canEdit && !isAlternative && row.id ? (
                                      <button
                                        type="button"
                                        className="mini alt-add"
                                        aria-label={`Добавить альтернативу ${label}`}
                                        title="Альтернативное сырьё для этой строки: другой сорт, калибр или страна"
                                        onClick={() => addAlternative(row)}
                                      >
                                        + альтернатива
                                      </button>
                                    ) : null}
                                  </td>
                                  <td>
                                    {canEdit ? (
                                      <>
                                        <select
                                          aria-label={`Страна ${label}`}
                                          value={row.countryId}
                                          onChange={(event) => {
                                            const chosen = countries.find(
                                              (item) => item.id === event.target.value,
                                            )
                                            updateRow(row.key, {
                                              countryId: event.target.value,
                                              countryName: chosen?.name ?? '',
                                              deliveryDays: chosen?.delivery_days ?? 30,
                                            })
                                          }}
                                        >
                                          <option value="">— страна —</option>
                                          {row.countryId &&
                                          !countries.some((item) => item.id === row.countryId) ? (
                                            <option value={row.countryId}>
                                              {row.countryName} (отключена)
                                            </option>
                                          ) : null}
                                          {countries.map((item) => (
                                            <option key={item.id} value={item.id}>
                                              {item.name}
                                            </option>
                                          ))}
                                        </select>
                                        {row.deliveryDays ? (
                                          <span className="country-days">
                                            {row.deliveryDays} дн
                                          </span>
                                        ) : null}
                                      </>
                                    ) : (
                                      <>
                                        {row.countryName || '—'}
                                        {row.deliveryDays ? (
                                          <span className="unit"> · {row.deliveryDays} дн</span>
                                        ) : null}
                                      </>
                                    )}
                                  </td>
                                  <td className="num">
                                    {canEdit ? (
                                      <input
                                        className="cell coef-cell"
                                        aria-label={`Коэффициент ${label}`}
                                        inputMode="decimal"
                                        placeholder="коэф."
                                        title="Коэффициент: единиц сырья на единицу позиции плана продаж. Количество считается автоматически — итог позиции × коэффициент"
                                        value={row.norm}
                                        onChange={(event) =>
                                          updateRow(row.key, { norm: event.target.value })
                                        }
                                      />
                                    ) : row.norm ? (
                                      formatQuantity(row.norm)
                                    ) : (
                                      <span className="need-missing">—</span>
                                    )}
                                  </td>
                                  <td className="num" data-testid={`quantity-${row.key}`}>
                                    {row.quantity ? (
                                      <span
                                        className="qty-read"
                                        title="Итог позиции × коэффициент. Меняется вместе с коэффициентом"
                                      >
                                        {formatQuantity(row.quantity)}
                                        {row.unit ? (
                                          <span className="unit"> {row.unit}</span>
                                        ) : null}
                                      </span>
                                    ) : (
                                      <span
                                        className="need-missing"
                                        title="Задайте коэффициент — количество посчитается"
                                      >
                                        —
                                      </span>
                                    )}
                                  </td>
                                  <td className="num">
                                    {canEdit ? (
                                      <input
                                        className="cell"
                                        aria-label={`Цена ${label}`}
                                        value={row.priceRub}
                                        onChange={(event) =>
                                          updateRow(row.key, { priceRub: event.target.value })
                                        }
                                      />
                                    ) : (
                                      formatMoney(row.priceRub || null)
                                    )}
                                  </td>
                                  <td className="num">
                                    {sum === null ? '—' : formatMoney(sum.toFixed(2))}
                                  </td>
                                  <td>
                                    {position.status === 'orphan' ? (
                                      '—'
                                    ) : isAlternative ? (
                                      <span
                                        className="sched-summary"
                                        data-testid={`alt-${row.key}`}
                                      >
                                        <span className="sched-line">
                                          план {formatQuantity(row.quantity || '0')} · пришло{' '}
                                          {formatQuantity(row.factQuantity)}
                                          {alternativeUsed > 0
                                            ? ` · на покрытие ${formatQuantity(
                                                alternativeUsed.toFixed(3),
                                              )}`
                                            : ''}
                                        </span>
                                        {hasNorm ? (
                                          <span
                                            className="sched-line"
                                            data-testid={`need-${row.key}`}
                                          >
                                            потребность {formatQuantity(needTotal.toFixed(3))}{' '}
                                            {row.unit || 'ед.'}
                                          </span>
                                        ) : (
                                          <span className="hint">коэффициент не задан</span>
                                        )}
                                        <span className="alt-note">
                                          закрывает потребность основной строки, когда основного
                                          сырья не хватает
                                        </span>
                                      </span>
                                    ) : hasNorm ? (
                                      <>
                                        {nearestOrder ? (
                                          <span
                                            className={
                                              nearestOrder.entry.overdue
                                                ? 'sched-line sched-overdue'
                                                : 'sched-line'
                                            }
                                            data-testid={`order-${row.key}`}
                                          >
                                            Заказать{' '}
                                            <b>
                                              {formatQuantity(nearestOrder.remaining.toFixed(3))}{' '}
                                              {row.unit || 'ед.'}
                                            </b>
                                            {nearestOrder.entry.overdue
                                              ? ` — срок ${orderDate(nearestOrder)} прошёл`
                                              : ` к ${orderDate(nearestOrder)}`}
                                          </span>
                                        ) : (
                                          <span className="sched-done">Потребность закрыта</span>
                                        )}
                                        <button
                                          type="button"
                                          className={
                                            expanded
                                              ? 'mini sched-toggle active'
                                              : 'mini sched-toggle'
                                          }
                                          aria-expanded={expanded}
                                          onClick={() => toggleSchedule(row.key)}
                                        >
                                          {expanded ? 'Скрыть таблицу' : 'Показать таблицей'}
                                        </button>
                                      </>
                                    ) : (
                                      <span className="hint">коэффициент не задан</span>
                                    )}
                                  </td>
                                  <td>
                                    {canEdit ? (
                                      <button
                                        type="button"
                                        className="row-remove"
                                        aria-label={`Убрать ${label}`}
                                        title="Убрать строку"
                                        onClick={() => removeRow(row.key)}
                                      >
                                        ×
                                      </button>
                                    ) : null}
                                  </td>
                                </tr>
                                {wideRow}
                              </Fragment>
                            )
                          })
                        )}
                      </tbody>
                    )
                  })}
                </table>
              </div>
            </>
          ) : view === 'consumption' ? (
            <PurchaseConsumptionView plan={plan} drafts={drafts} />
          ) : (
            <PurchasePlanHistory plan={plan} />
          )}
        </>
      )}
    </section>
  )
}

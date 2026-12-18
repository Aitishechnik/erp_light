import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  applyCustoms,
  type Batch,
  type BatchIn,
  type Counterparty,
  can,
  cancelCustoms,
  counterpartyLabel,
  deleteBatch,
  type ExpenseCurrency,
  errorMessage,
  fetchBatch,
  fetchBatches,
  fetchCounterparties,
  fetchProducts,
  fetchPurchasePlans,
  fetchRate,
  formatMoney,
  type PaymentCategory,
  PLANNING_PRODUCT_KINDS,
  type Product,
  type PurchasePlan,
  type SessionUser,
  updateBatch,
  uploadBatchItems,
} from './api'

/** Позиции из файла «Партия» грузят те же роли, что правят поступления. */

/** Подпись валюты партии: для рубля — знак, для остальных — код. */
function currencyLabel(currency: string): string {
  return currency.trim().toUpperCase() === 'RUB' ? '₽' : currency.trim().toUpperCase()
}

type ItemDraft = {
  key: string
  /** Строка партии на сервере; пусто у новой строки. */
  id: string | null
  /** Что видно в поле «Товар»: название позиции. */
  title: string
  /** Код из 1С — то, что уходит на сервер; пустой, если название не нашлось. */
  code: string
  quantity: string
  /** Стоимость за единицу в валюте партии. */
  price: string
  /** Пошлина, % от валютной стоимости единицы. */
  duty: string
  /** НДС, % от стоимости единицы с пошлиной. */
  vat: string
  /** Risk за единицу в валюте партии. */
  risk: string
  /** Пошлина строки, ₽: фикс после растаможки (вместо процента). */
  dutyRub: string
  /** НДС строки, ₽: фикс после растаможки (вместо процента). */
  vatRub: string
  /** Строка плана закупок; пусто — закупка без плана. */
  planItemId: string
  /** Подпись сохранённой строки плана — чтобы показать её, если план не в списке. */
  planLabel: string
}

/** Ключ сравнения: регистр, «ё» и лишние пробелы не важны. */
function productKey(value: string): string {
  return value.split(/\s+/).join(' ').trim().toLowerCase().replace(/ё/g, 'е')
}

/** Товар по введённому тексту: сначала по названию, потом по коду (как привыкли раньше). */
function findProduct(products: Product[], value: string): Product | undefined {
  const text = value.trim()
  if (!text) return undefined
  const key = productKey(text)
  return (
    products.find((row) => productKey(row.name) === key) ??
    products.find((row) => row.code.toLowerCase() === text.toLowerCase())
  )
}

type ExpenseDraft = {
  key: string
  description: string
  /** Валюта расхода: только руб. или usd. */
  currency: ExpenseCurrency
  amount: string
}

/** Строка утверждённого плана закупок: у одного сырья их может быть несколько. */
type PlanLine = {
  id: string
  productId: string
  year: number
  /** Подпись строки для старых привязок: год, страна и поставщик. */
  label: string
}

/** Вариант привязки: одна строка на сырьё и год — какая именно строка, не важно. */
type PlanOption = {
  id: string
  label: string
  title: string
}

/** Утверждённые планы: выбирать можно только их строки. */
function approvedPlanLines(plans: PurchasePlan[]): PlanLine[] {
  const rows: PlanLine[] = []
  for (const plan of plans) {
    if (plan.status !== 'approved') continue
    for (const line of plan.items) {
      rows.push({
        id: line.id,
        productId: line.product_id,
        year: plan.year,
        label: `${plan.year} · ${line.country_name}`,
      })
    }
  }
  return rows
}

/**
 * Приход считается по сырью, поэтому на год — один вариант: строки одного
 * сырья делят общий котёл, и выбирать между позициями незачем.
 */
function planOptions(lines: PlanLine[], productId: string): PlanOption[] {
  const byYear = new Map<number, PlanLine[]>()
  for (const line of lines) {
    if (line.productId !== productId) continue
    const bucket = byYear.get(line.year) ?? []
    bucket.push(line)
    byYear.set(line.year, bucket)
  }
  return [...byYear.entries()]
    .sort((left, right) => left[0] - right[0])
    .flatMap(([year, rows]) => {
      const first = rows[0]
      if (first === undefined) return []
      return [
        {
          id: first.id,
          label: `${year} · план закупок`,
          title: `Приход закроет все позиции этого сырья в плане ${year} — какая строка выбрана, не важно`,
        },
      ]
    })
}

/**
 * Ссылка позиции поступления на план закупок.
 *
 * Ссылку ставит закупщик: 1С не знает наш план. Предлагается сырьё из
 * утверждённых планов — одна строка на год; «не по плану» — обычное поступление.
 */
function PlanLink({
  item,
  lines,
  products,
  mayEdit,
  disabled,
  onChange,
}: {
  item: ItemDraft
  lines: PlanLine[]
  products: Product[]
  mayEdit: boolean
  disabled: boolean
  onChange: (planItemId: string, label: string) => void
}) {
  const product = findProduct(products, item.code || item.title)
  const options = product ? planOptions(lines, product.id) : []
  const current = item.planItemId ? lines.find((row) => row.id === item.planItemId) : undefined
  const linked = options.some((option) => option.id === item.planItemId)

  if (!mayEdit) {
    return current || item.planItemId ? (
      <span className="plan-chip" data-testid={`plan-link-${item.key}`}>
        план: {item.planLabel || 'строка плана'}
      </span>
    ) : null
  }
  if (!product) return null

  return (
    <>
      <span className="plan-caption">План закупок</span>
      <select
        className="plan-select"
        aria-label={`План закупок ${item.key}`}
        data-testid={`plan-select-${item.key}`}
        title="Приход считается по сырью: выбранная строка плана закрывает все позиции с этим сырьём"
        disabled={disabled}
        value={item.planItemId}
        onChange={(event) => {
          const chosen = options.find((option) => option.id === event.target.value)
          const legacy = lines.find((row) => row.id === event.target.value)
          onChange(event.target.value, chosen?.label ?? legacy?.label ?? '')
        }}
      >
        <option value="">— не по плану —</option>
        {options.map((option) => (
          <option key={option.id} value={option.id} title={option.title}>
            {option.label}
          </option>
        ))}
        {!linked && item.planItemId ? (
          <option value={item.planItemId}>
            {item.planLabel || current?.label || 'сохранённая строка плана'}
          </option>
        ) : null}
      </select>
    </>
  )
}

type PaymentDraft = {
  key: string
  date: string
  amount: string
  rate: string
  /** Курс подставлен автокурсом (ЦБ на день + 8 %), а не введён вручную. */
  auto: boolean
  /** Какой валютный долг закрывает платёж: инвойс или Risk. */
  category: PaymentCategory
  comment: string
}

type Draft = {
  id: string | null
  number: string
  date: string
  currency: string
  supplierId: string
  supplierText: string
  rate: string
  comment: string
  items: ItemDraft[]
  payments: PaymentDraft[]
  expenses: ExpenseDraft[]
  /** Черновик из выгрузки 1С: позиций ещё нет, сохранять без них можно. */
  isDraft: boolean
  /** Дата растаможки; пусто — партия не растаможена. */
  customsDate: string
  /** Курс, по которому зафиксированы пошлина и НДС. */
  customsRate: string
  /**
   * Дата курса ЦБ, которым оценён незакрытый остаток (пусто — курс введён вручную).
   * Курс остатка — всегда актуальный: дата поступления на него не влияет.
   */
  rateDate: string
}

/** Раскрывающиеся секции карточки: детали не мешаются на одном экране. */
type SectionId = 'items' | 'expenses' | 'payments' | 'customs' | 'cost'

/** Черновик окна подтверждения растаможки: дата, курс и правимые итоги. */
type CustomsDraft = {
  date: string
  rate: string
  /** Пошлина партии, ₽ — считается по строкам, но правится вручную. */
  duty: string
  /** НДС партии, ₽ — так же. */
  vat: string
  hint: string | null
}

const WEEKDAYS = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс']

const MONTHS = [
  'Январь',
  'Февраль',
  'Март',
  'Апрель',
  'Май',
  'Июнь',
  'Июль',
  'Август',
  'Сентябрь',
  'Октябрь',
  'Ноябрь',
  'Декабрь',
]

const MONTHS_GENITIVE = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
]

/** Русское склонение: 1 поступление, 2 поступления, 5 поступлений. */
function plural(value: number, one: string, few: string, many: string): string {
  const mod10 = value % 10
  const mod100 = value % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few
  return many
}

/** Локальная дата в формате ГГГГ-ММ-ДД (toISOString даёт UTC и сдвигает день). */
function iso(day: Date): string {
  const month = String(day.getMonth() + 1).padStart(2, '0')
  const date = String(day.getDate()).padStart(2, '0')
  return `${day.getFullYear()}-${month}-${date}`
}

function monthStart(month: string): Date {
  return new Date(`${month}-01T00:00:00`)
}

function monthDays(month: string): { date: string; inMonth: boolean }[] {
  const first = monthStart(month)
  const offset = (first.getDay() + 6) % 7 // понедельник — первый день недели
  const days: { date: string; inMonth: boolean }[] = []
  const start = new Date(first)
  start.setDate(first.getDate() - offset)
  for (let index = 0; index < 42; index += 1) {
    const day = new Date(start)
    day.setDate(start.getDate() + index)
    days.push({ date: iso(day), inMonth: iso(day).startsWith(month) })
  }
  let lastInMonth = 0
  days.forEach((cell, index) => {
    if (cell.inMonth) lastInMonth = index
  })
  return days.slice(0, lastInMonth + 1)
}

/** «2026-10-16» → «16.10.2026»: дата курса ЦБ в подписи карточки. */
function ruDate(value: string | null | undefined): string {
  if (!value) return '—'
  const [year, month, day] = value.split('-')
  return year && month && day ? `${day}.${month}.${year}` : value
}

/** Курс показываем с четырьмя знаками: 100.4619 вместо 100.46191999999999. */
function formatRate(value: number): string {
  return trim(value.toFixed(4))
}

/** «5000.00» → «5000», «90.000000» → «90»: в полях ввода лишние нули не нужны. */
function trim(value: string): string {
  return value.includes('.') ? value.replace(/\.?0+$/, '') : value
}

function number(value: string): number {
  const parsed = Number(value.replace(',', '.'))
  return Number.isFinite(parsed) ? parsed : 0
}

/** Совсем пустая новая строка: её по-прежнему молча пропускаем при сохранении. */
function emptyItem(row: ItemDraft): boolean {
  return (
    row.id === null &&
    row.title.trim() === '' &&
    row.code.trim() === '' &&
    row.quantity.trim() === '' &&
    row.price.trim() === '' &&
    row.planItemId === ''
  )
}

function emptyPayment(row: PaymentDraft, defaultRate: string): boolean {
  return (
    row.key.startsWith('pnew') &&
    row.amount.trim() === '' &&
    row.rate.trim() === defaultRate &&
    row.comment.trim() === ''
  )
}

function emptyExpense(row: ExpenseDraft): boolean {
  return row.key.startsWith('enew') && row.description.trim() === '' && row.amount.trim() === ''
}

/** Итог по одной категории валютного долга: инвойс или Risk. */
type CategoryTotals = {
  total: number
  paidCurrency: number
  paidRub: number
  remaining: number
  rate: number
  plannedCurrency: number
  plannedRub: number
}

/**
 * Живой расчёт себестоимости — та же формула, что на сервере:
 *   пошлина$ = цена × %пошлины;  НДС$ = (цена + пошлина$) × %НДС
 *   курс кат. = (Σ платёж × курс платежа + остаток × курс ЦБ) ÷ сумма категории$
 *   цена за ед.₽ = цена × курс инвойса + (пошлина$ + НДС$) × курс ЦБ
 *                  + Risk$ × курс Risk + доля общих расходов на единицу
 * Налоги до растаможки — по курсу ЦБ на текущий день; после — из фикса строки.
 * Общие расходы делятся по полной валютной стоимости строки (инвойс + Risk).
 */
type LiveCost = {
  invoice: CategoryTotals
  risk: CategoryTotals
  cbrRate: number
  /** Средний курс партии по инвойсу и Risk — как в списке поступлений. */
  averageRate: number
  expensesRub: number
  dutyRub: number
  vatRub: number
  unit: Record<string, number>
  itemTotal: Record<string, number>
  total: number
  limitInvoiceExceeded: boolean
  limitRiskExceeded: boolean
}

/** Округление денег до копейки (HALF_UP, как на сервере). */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** Округление курса до шести знаков — так он хранится на сервере. */
function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

/**
 * Надбавка автокурса: курс ЦБ на текущий день + 8 %.
 *
 * Правило одно на всю карточку: автокурс подставляет оценку один раз, при
 * сохранении она фиксируется как обычный курс платежа и больше не пересчитывается.
 */
const AUTO_RATE_MARKUP = 1.08

/** Сумма одного общего расхода в рублях: рубли как есть, usd — по курсу ЦБ на сегодня. */
function expenseRub(row: ExpenseDraft, usdRate: number | null): number {
  const amount = number(row.amount)
  if (row.currency === 'USD') return amount * (usdRate ?? 0)
  return amount
}

function categoryTotals(
  total: number,
  rows: { amount: number; rate: number; category: PaymentCategory; date: string }[],
  category: PaymentCategory,
  today: string,
  cbrRate: number,
): CategoryTotals {
  let paidCurrency = 0
  let paidRub = 0
  let plannedCurrency = 0
  let plannedRub = 0
  for (const row of rows) {
    if (row.category !== category) continue
    const rub = row.amount * row.rate
    // Платёж с будущей датой — план: показываем, но в расчёт не берём.
    if (row.date && row.date <= today) {
      paidCurrency += row.amount
      paidRub += rub
    } else {
      plannedCurrency += row.amount
      plannedRub += rub
    }
  }
  const remaining = Math.max(0, total - paidCurrency)
  // Курс на сервере хранится с шестью знаками — повторяем то же округление,
  // иначе живой расчёт разойдётся с сохранённым на копейку.
  const exact = total > 0 ? (paidRub + remaining * cbrRate) / total : 0
  const rate = round6(exact)
  return { total, paidCurrency, paidRub, remaining, rate, plannedCurrency, plannedRub }
}

function liveCost(draft: Draft, usdRate: number | null): LiveCost {
  const today = iso(new Date())
  const cbrRate = draft.currency.trim().toUpperCase() === 'RUB' ? 1 : number(draft.rate) || 1

  const rows = draft.items.map((item) => {
    const quantity = number(item.quantity)
    const price = number(item.price)
    const riskUnit = number(item.risk)
    return {
      key: item.key,
      quantity,
      price,
      riskUnit,
      invoice: price * quantity,
      risk: riskUnit * quantity,
    }
  })
  const invoiceTotal = rows.reduce((sum, row) => sum + row.invoice, 0)
  const riskTotal = rows.reduce((sum, row) => sum + row.risk, 0)

  const payments = draft.payments.map((row) => ({
    amount: number(row.amount),
    rate: number(row.rate),
    category: row.category,
    date: row.date,
  }))
  const invoice = categoryTotals(invoiceTotal, payments, 'invoice', today, cbrRate)
  const risk = categoryTotals(riskTotal, payments, 'risk', today, cbrRate)

  const expensesRub = draft.expenses.reduce((sum, row) => sum + expenseRub(row, usdRate), 0)

  const unit: Record<string, number> = {}
  const itemTotal: Record<string, number> = {}
  let dutyRub = 0
  let vatRub = 0
  const fullTotal = invoiceTotal + riskTotal
  // Растаможенная партия: пошлина и НДС — фикс в рублях, курс их не трогает.
  const cleared = draft.customsDate !== ''
  for (const item of draft.items) {
    const row = rows.find((candidate) => candidate.key === item.key)
    const quantity = row?.quantity ?? 0
    const price = row?.price ?? 0
    const riskUnit = row?.riskUnit ?? 0
    const share = fullTotal > 0 ? ((row?.invoice ?? 0) + (row?.risk ?? 0)) / fullTotal : 0
    // Сервер округляет долю расходов и сумму строки до копейки — повторяем,
    // чтобы живой расчёт совпадал с сохранённым.
    const expensesItem = round2(expensesRub * share)
    let rowTotal: number
    if (cleared) {
      // Как на сервере: товар по курсу инвойса, Risk по своему, таможня — фиксом.
      const dutyItem = number(item.dutyRub)
      const vatItem = number(item.vatRub)
      const goodsRub = round2(round2(price * quantity) * invoice.rate)
      const riskRub = round2(round2(riskUnit * quantity) * risk.rate)
      rowTotal = round2(goodsRub + dutyItem + vatItem + riskRub + expensesItem)
      dutyRub += dutyItem
      vatRub += vatItem
    } else {
      const dutyUnit = (price * number(item.duty)) / 100
      const vatUnit = ((price + dutyUnit) * number(item.vat)) / 100
      // До растаможки налоги — по курсу ЦБ, товар — по курсу инвойса.
      const baseUnit = price * invoice.rate + (dutyUnit + vatUnit) * cbrRate + riskUnit * risk.rate
      rowTotal = round2(baseUnit * quantity + expensesItem)
      dutyRub += round2(dutyUnit * quantity * cbrRate)
      vatRub += round2(vatUnit * quantity * cbrRate)
    }
    itemTotal[item.key] = rowTotal
    unit[item.key] = quantity > 0 ? round2(rowTotal / quantity) : 0
  }

  let total = 0
  for (const item of draft.items) total += itemTotal[item.key] ?? 0

  // Средний курс партии — по обоим валютным долгам, взвешенно по их суммам.
  const debts = invoiceTotal + riskTotal
  const averageRate =
    debts > 0 ? round6((invoice.rate * invoiceTotal + risk.rate * riskTotal) / debts) : 0

  return {
    invoice,
    risk,
    cbrRate,
    averageRate,
    expensesRub,
    dutyRub,
    vatRub,
    unit,
    itemTotal,
    total,
    limitInvoiceExceeded: invoice.paidCurrency + invoice.plannedCurrency > invoiceTotal,
    limitRiskExceeded: risk.paidCurrency + risk.plannedCurrency > riskTotal,
  }
}

function draftFrom(batch: Batch): Draft {
  const isDraft = batch.source === '1c' && batch.items.length === 0
  return {
    id: batch.id,
    number: batch.batch_number,
    date: batch.batch_date,
    currency: batch.currency,
    supplierId: batch.supplier_id ?? (batch.supplier ? '__manual__' : ''),
    supplierText: batch.supplier_id ? '' : (batch.supplier ?? ''),
    // У черновика из 1С позиций нет — курс брать неоткуда. Оставляем пустым,
    // чтобы случайный курс не попал в себестоимость, когда добавят товар.
    rate: isDraft ? '' : trim(batch.finance.exchange_rate),
    rateDate: isDraft ? '' : (batch.finance.rate_date ?? ''),
    comment: batch.comment ?? '',
    items: batch.items.map((item, index) => ({
      key: `i${index}`,
      id: item.id,
      title: item.product_name,
      code: item.product_code,
      quantity: trim(item.quantity),
      // Цена неизвестна (позиции из файла «Партия») — поле оставляем пустым.
      price: number(item.unit_price_currency) === 0 ? '' : trim(item.unit_price_currency),
      duty: trim(item.duty_percent),
      vat: trim(item.vat_percent),
      risk: trim(item.risk_unit_currency),
      dutyRub: item.duty_fixed_rub === null ? '' : trim(item.duty_fixed_rub),
      vatRub: item.vat_fixed_rub === null ? '' : trim(item.vat_fixed_rub),
      planItemId: item.purchase_plan_item_id ?? '',
      planLabel: item.purchase_plan_label ?? '',
    })),
    payments: batch.payments.map((payment, index) => ({
      key: `p${index}`,
      date: payment.payment_date,
      amount: trim(payment.amount_currency),
      rate: trim(payment.exchange_rate),
      auto: payment.auto_rate,
      category: payment.category,
      comment: payment.comment ?? '',
    })),
    expenses: batch.expenses.map((expense, index) => ({
      key: `e${index}`,
      description: expense.description,
      currency: expense.currency,
      amount: trim(expense.amount_currency),
    })),
    isDraft,
    customsDate: batch.customs_date ?? '',
    customsRate: batch.customs_rate === null ? '' : trim(batch.customs_rate),
  }
}

/**
 * Слепок карточки — то, что уйдёт на сервер при сохранении.
 *
 * Растаможка и её отмена считают суммы по **сохранённым** строкам, поэтому
 * несохранённые правки в карточке нужно поймать до нажатия кнопки: сравниваем
 * текущий слепок с тем, что пришло с сервера.
 */
function snapshot(source: Draft): string {
  return JSON.stringify({
    number: source.number.trim(),
    date: source.date,
    currency: source.currency.trim().toUpperCase(),
    supplierId: source.supplierId,
    supplierText: source.supplierText.trim(),
    rate: source.rate.replace(',', '.'),
    rateDate: source.rateDate,
    comment: source.comment,
    items: source.items.map((row) => [
      row.code,
      row.quantity,
      row.price,
      row.duty,
      row.vat,
      row.risk,
      row.dutyRub,
      row.vatRub,
      row.planItemId,
    ]),
    payments: source.payments.map((row) => [
      row.date,
      row.amount,
      row.rate,
      row.auto,
      row.category,
      row.comment,
    ]),
    expenses: source.expenses.map((row) => [row.description, row.currency, row.amount]),
  })
}

export function ReceiptsPage({ user, focus }: { user?: SessionUser; focus?: string[] }) {
  const today = iso(new Date())
  const [month, setMonth] = useState(today.slice(0, 7))
  const [batches, setBatches] = useState<Batch[]>([])
  const [day, setDay] = useState(today)
  const [draft, setDraft] = useState<Draft | null>(null)
  /** Слепок сохранённой карточки: по нему видно, есть ли несохранённые правки. */
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null)
  /** Пометка «сохранено»: карточка после сохранения остаётся открытой. */
  const [savedHint, setSavedHint] = useState<string | null>(null)
  const [suppliers, setSuppliers] = useState<Counterparty[]>([])
  /** Все позиции справочника: по ним узнаём уже сохранённые строки партии. */
  const [allProducts, setAllProducts] = useState<Product[]>([])
  /** Подсказки поля «Товар»: только сырьё и готовая продукция, без материалов. */
  const [products, setProducts] = useState<Product[]>([])
  /** Утверждённые планы закупок: из них выбирается строка для позиции. */
  const [plans, setPlans] = useState<PurchasePlan[]>([])
  const [rateHint, setRateHint] = useState<string | null>(null)
  /** Автокурс: что подставили в платёж или почему не получилось. */
  const [paymentRateHint, setPaymentRateHint] = useState<{
    text: string
    bad?: boolean
  } | null>(null)
  /** Ждём курс ЦБ для автокурса: сохранять карточку в этот момент нельзя. */
  const [autoBusy, setAutoBusy] = useState(false)
  const [itemsFile, setItemsFile] = useState<File | null>(null)
  const [itemsHint, setItemsHint] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** Окно подтверждения растаможки: дата, курс и правимые итоги. */
  const [customs, setCustoms] = useState<CustomsDraft | null>(null)
  /** Какие секции карточки раскрыты: по умолчанию — позиции. */
  const [openSections, setOpenSections] = useState<SectionId[]>(['items'])
  /** Курс ЦБ на сегодня для расходов в usd: без даты — последний доступный. */
  const [usdRate, setUsdRate] = useState<string | null>(null)
  const itemsInput = useRef<HTMLInputElement>(null)
  const draftRef = useRef<Draft | null>(null)
  const dirtyRef = useRef(false)
  // Ключи новых строк: у загруженных строк ключи вида i0/p0/e0, поэтому у новых
  // префикс другой — иначе React получает два элемента с одинаковым ключом.
  const keyCounter = useRef(1)
  const nextKey = (prefix: string) => `${prefix}new${keyCounter.current++}`
  const mayEdit = !user || can(user, 'receipts', 'edit')
  // Позиции из 1С и строку плана грузят те же роли, что правят карточку.
  // Отмена растаможки — директору по закупкам и администратору (контракт, §4).
  const mayCancelCustoms = !user || can(user, 'receipts', 'customs')

  const reload = useCallback(async () => {
    const first = `${month}-01`
    const last = iso(new Date(monthStart(month).getFullYear(), monthStart(month).getMonth() + 1, 0))
    try {
      setBatches(await fetchBatches(first, last))
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [month])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    Promise.all([
      fetchCounterparties({ role: 'local_supplier', includeFuture: true }),
      fetchCounterparties({ role: 'import_supplier', includeFuture: true }),
    ])
      .then(([local, imported]) => {
        const merged = new Map<string, Counterparty>()
        for (const row of [...local, ...imported]) merged.set(row.id, row)
        setSuppliers([...merged.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru')))
      })
      .catch(() => setSuppliers([]))
    fetchProducts()
      .then((rows) => {
        const active = rows.filter((product) => product.is_active)
        setAllProducts(active)
        setProducts(active.filter((product) => PLANNING_PRODUCT_KINDS.includes(product.kind)))
      })
      .catch(() => {
        setAllProducts([])
        setProducts([])
      })
  }, [])

  useEffect(() => {
    // Строки плана выбирают те же роли, что заполняют карточку. Остальным планы
    // недоступны (403) — у них ссылка показывается готовой подписью с сервера.
    if (!mayEdit) return
    fetchPurchasePlans()
      .then(setPlans)
      .catch(() => setPlans([]))
  }, [mayEdit])

  useEffect(() => {
    // Курс ЦБ на сегодня нужен расходам в usd; без него такой расход не оценён.
    fetchRate('USD')
      .then((rate) => setUsdRate(rate.rate))
      .catch(() => setUsdRate(null))
  }, [])

  const weeks = useMemo(() => {
    const cells = monthDays(month)
    const rows: { date: string; inMonth: boolean }[][] = []
    for (let index = 0; index < cells.length; index += 7) {
      rows.push(cells.slice(index, index + 7))
    }
    return rows
  }, [month])

  const byDay = useMemo(() => {
    const map = new Map<string, Batch[]>()
    for (const batch of batches) {
      const list = map.get(batch.batch_date) ?? []
      list.push(batch)
      map.set(batch.batch_date, list)
    }
    return map
  }, [batches])

  const dayBatches = byDay.get(day) ?? []
  const planLineOptions = useMemo(() => approvedPlanLines(plans), [plans])
  const cost = draft ? liveCost(draft, usdRate === null ? null : number(usdRate)) : null
  const hasRisk = (cost?.risk.total ?? 0) > 0
  /** Партия растаможена: пошлина и НДС — фикс в рублях, строки только для чтения. */
  const cleared = (draft?.customsDate ?? '') !== ''
  /** В карточке есть правки, которых нет на сервере: таможню считать ещё не по чему. */
  const dirty = draft !== null && savedSnapshot !== null && snapshot(draft) !== savedSnapshot
  draftRef.current = draft
  dirtyRef.current = dirty
  /**
   * Открыто окно растаможки: строки карточки за ним не правятся. Иначе количество, цену
   * или процент можно поменять уже после того, как суммы в окне посчитаны: в окне останутся
   * старые числа, а в базе — другой процент, чем тот, по которому зафиксирована таможня.
   */
  const locked = customs !== null

  const shiftMonth = (delta: number) => {
    const base = monthStart(month)
    base.setMonth(base.getMonth() + delta)
    const next = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}`
    setMonth(next)
    setDay(`${next}-01`)
  }

  const startEdit = useCallback((batch: Batch) => {
    setOpenSections(['items'])
    setRateHint(null)
    setPaymentRateHint(null)
    setAutoBusy(false)
    setError(null)
    setItemsFile(null)
    setItemsHint(null)
    setCustoms(null)
    const fresh = draftFrom(batch)
    setDraft(fresh)
    setSavedSnapshot(snapshot(fresh))
    setSavedHint(null)
  }, [])

  /**
   * Позиции из файла «Партия» (1С): в партию попадают товар и количество.
   * Цену, пошлину, НДС и Risk файл не несёт — их заполняют в карточке.
   */
  const loadItems = async () => {
    if (!draft?.id || !itemsFile) return
    const hadPlanLinks = draft.items.some((row) => row.planItemId !== '')
    setBusy(true)
    setError(null)
    setItemsHint(null)
    try {
      const result = await uploadBatchItems(draft.id, itemsFile)
      const fresh = draftFrom(result.batch)
      setDraft(fresh)
      setSavedSnapshot(snapshot(fresh))
      setSavedHint(null)
      setItemsFile(null)
      if (itemsInput.current) itemsInput.current.value = ''
      const replaced = result.report.rows_updated
      setItemsHint(
        `Из файла загружено строк: ${result.report.rows_created}` +
          (replaced ? `, заменено прежних: ${replaced}` : '') +
          (hadPlanLinks ? '. Привязки к плану сняты — свяжите позиции заново.' : ''),
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  /**
   * «Обновить курс ЦБ» — курс для незакрытого остатка.
   *
   * Берём **актуальный** курс (последний доступный день), а не курс на дату
   * поступления: дата в прошлом задаёт только растаможку.
   */
  const fillRate = async () => {
    if (!draft) return
    setRateHint(null)
    try {
      const rate = await fetchRate(draft.currency.trim().toUpperCase() || 'RUB')
      setDraft({ ...draft, rate: rate.rate, rateDate: rate.rate_date ?? '' })
      setRateHint(
        rate.source === 'base'
          ? 'Рубль — курс 1'
          : `Актуальный курс ЦБ на ${ruDate(rate.rate_date)}: ${rate.rate} ₽ за 1 ${rate.code}`,
      )
    } catch (err) {
      setRateHint(errorMessage(err))
    }
  }

  /** Снять признак «автокурс» у платежа — например, если ЦБ не ответил. */
  const setPaymentAutoOff = (key: string) => {
    setDraft((current) =>
      current === null
        ? current
        : {
            ...current,
            payments: current.payments.map((payment) =>
              payment.key === key && payment.auto ? { ...payment, auto: false } : payment,
            ),
          },
    )
  }

  /**
   * «Автокурс» — подставить курс ЦБ на дату платежа + 8 %.
   *
   * Дата берётся из платежа (по умолчанию — дата поступления, выбранная в
   * календаре). Если на эту дату курса ещё нет — платёж в будущем, — ЦБ отдаёт
   * последний доступный. Курс подставляется один раз и фиксируется при сохранении;
   * при смене даты платежа пересчитывается, чтобы не остаться от старой даты.
   */
  const applyAutoRate = async (key: string, day: string) => {
    if (!draft) return
    const code = draft.currency.trim().toUpperCase() || 'RUB'
    if (code === 'RUB') return
    setAutoBusy(true)
    setPaymentRateHint({ text: 'Считаем курс ЦБ…' })
    // Отмечаем выбор сразу: запрос курса в ЦБ может занять секунду, и галочка
    // не должна «залипать». Не получится курс — снимем её и объясним причину.
    setDraft((current) =>
      current === null
        ? current
        : {
            ...current,
            payments: current.payments.map((payment) =>
              payment.key === key ? { ...payment, auto: true } : payment,
            ),
          },
    )
    try {
      const rate = await fetchRate(code, day)
      const value = round6(number(rate.rate) * AUTO_RATE_MARKUP)
      if (value <= 0) {
        setPaymentAutoOff(key)
        setPaymentRateHint({
          text: 'Курс ЦБ не получен — введите курс вручную',
          bad: true,
        })
        return
      }
      // Пока ходили в ЦБ, галочку могли снять или сменить дату — чужой курс не навязываем.
      setDraft((current) => {
        if (current === null) return current
        const target = current.payments.find((payment) => payment.key === key)
        if (!target?.auto || target.date !== day) return current
        return {
          ...current,
          payments: current.payments.map((payment) =>
            payment.key === key ? { ...payment, rate: trim(String(value)), auto: true } : payment,
          ),
        }
      })
      const cbrDate = ruDate(rate.rate_date)
      const chosen = day ? ruDate(day) : ''
      const dayNote = chosen && chosen !== cbrDate ? ` (дата платежа ${chosen})` : ''
      setPaymentRateHint({
        text:
          `Автокурс: ЦБ ${trim(rate.rate)} на ${cbrDate}${dayNote} + 8 % = ` +
          `${trim(String(value))} ₽. Курс зафиксируется при сохранении.`,
      })
    } catch (err) {
      setPaymentAutoOff(key)
      setPaymentRateHint({
        text: `${errorMessage(err)} — введите курс вручную`,
        bad: true,
      })
    } finally {
      setAutoBusy(false)
    }
  }

  /**
   * Итоги растаможки по строкам: пошлина и НДС партии в рублях по курсу фиксации.
   * Округление как на сервере — валютная сумма строки, потом умножение на курс.
   */
  const customsTotals = (source: Draft, rate: number): { duty: number; vat: number } => {
    let duty = 0
    let vat = 0
    for (const item of source.items) {
      const quantity = number(item.quantity)
      const price = number(item.price)
      const dutyUnit = (price * number(item.duty)) / 100
      const vatUnit = ((price + dutyUnit) * number(item.vat)) / 100
      duty += round2(round2(dutyUnit * quantity) * rate)
      vat += round2(round2(vatUnit * quantity) * rate)
    }
    return { duty: round2(duty), vat: round2(vat) }
  }

  const batchCurrencyRate = (source: Draft) =>
    source.currency.trim().toUpperCase() === 'RUB' ? 1 : number(source.rate) || 1

  /**
   * Курс ЦБ на выбранную дату растаможки: подтягиваем сами при смене даты и по кнопке.
   *
   * Здесь дата в прошлом уместна — именно ею фиксируются пошлина и НДС.
   */
  const loadCustomsRate = async (day: string) => {
    if (!draft || !day) return
    try {
      const row = await fetchRate(draft.currency.trim().toUpperCase() || 'RUB', day)
      const rate = number(row.rate) || 1
      setCustoms((current) => {
        // Пока ходили в ЦБ, дату могли сменить: применяем ответ только к своей дате.
        if (current === null || current.date !== day) return current
        const totals = customsTotals(draft, rate)
        return {
          ...current,
          rate: trim(row.rate),
          duty: String(totals.duty),
          vat: String(totals.vat),
          hint:
            row.source === 'base'
              ? 'Рубль — курс 1'
              : `Курс ЦБ на ${ruDate(day)}: ${trim(row.rate)} ₽ за 1 ${row.code}`,
        }
      })
    } catch (err) {
      setCustoms((current) =>
        current === null || current.date !== day
          ? current
          : { ...current, hint: `${errorMessage(err)} — введите курс вручную` },
      )
    }
  }

  /** Открыть окно растаможки: дата — сегодня, курс — ЦБ на эту дату (если доступен). */
  const openCustoms = async () => {
    if (!draft?.id) return
    const start = iso(new Date())
    const fallbackRate = batchCurrencyRate(draft)
    const totals = customsTotals(draft, fallbackRate)
    setError(null)
    setCustoms({
      date: start,
      rate: trim(String(fallbackRate)),
      duty: String(totals.duty),
      vat: String(totals.vat),
      hint: null,
    })
    await loadCustomsRate(start)
  }

  /** Курс в окне растаможки правят руками — итоги пересчитываем по строкам. */
  const changeCustomsRate = (value: string) => {
    if (!draft || !customs) return
    const totals = customsTotals(draft, number(value))
    setCustoms({
      ...customs,
      rate: value,
      duty: String(totals.duty),
      vat: String(totals.vat),
    })
  }

  const submitCustoms = async () => {
    if (!draft?.id || !customs) return
    setBusy(true)
    setError(null)
    try {
      const batch = await applyCustoms(draft.id, {
        customs_date: customs.date,
        rate: customs.rate.replace(',', '.') || '0',
        duty_rub: customs.duty.replace(',', '.') || '0',
        vat_rub: customs.vat.replace(',', '.') || '0',
      })
      const fresh = draftFrom(batch)
      setDraft(fresh)
      setSavedSnapshot(snapshot(fresh))
      setCustoms(null)
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const dropCustoms = async () => {
    if (!draft?.id) return
    setBusy(true)
    setError(null)
    try {
      const batch = await cancelCustoms(draft.id)
      const fresh = draftFrom(batch)
      setDraft(fresh)
      setSavedSnapshot(snapshot(fresh))
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!mayEdit || !draft?.id) return
    // Автокурс ещё считается: сохранили бы платеж со старым курсом.
    if (autoBusy) {
      setError('Дождитесь курса ЦБ для автокурса или снимите галочку')
      return
    }
    // Для рублёвой партии автокурса нет: галочка могла остаться от прежней валюты.
    const batchCurrency = draft.currency.trim().toUpperCase() || 'RUB'
    const defaultPaymentRate = batchCurrency === 'RUB' ? '1' : draft.rate
    const current = liveCost(draft, usdRate === null ? null : number(usdRate))
    if (current.limitInvoiceExceeded || current.limitRiskExceeded) {
      setError('Сумма валютных платежей больше суммы партии по этой категории')
      return
    }
    // Заполненные, но неполные строки раньше молча выбрасывались. Теперь
    // говорим, что именно и в какой строке поправить, и не отправляем карточку.
    for (const [index, item] of draft.items.entries()) {
      if (emptyItem(item)) continue
      const problems: string[] = []
      if (!item.code.trim()) problems.push('выберите товар из справочника (нужен код)')
      if (!(number(item.quantity) > 0)) problems.push('укажите количество больше 0')
      if (problems.length > 0) {
        setError(`Строка ${index + 1}: ${problems.join(' и ')}`)
        return
      }
    }
    for (const [index, row] of draft.payments.entries()) {
      if (emptyPayment(row, defaultPaymentRate)) continue
      if (!(number(row.amount) > 0)) {
        setError(`Платёж ${index + 1}: укажите сумму больше 0`)
        return
      }
      if (!(number(row.rate) > 0)) {
        setError(`Платёж ${index + 1}: укажите курс больше 0`)
        return
      }
    }
    for (const [index, row] of draft.expenses.entries()) {
      if (emptyExpense(row)) continue
      if (!(number(row.amount) > 0)) {
        setError(`Расход ${index + 1}: укажите сумму больше 0`)
        return
      }
    }
    const items = draft.items
      .filter((item) => !emptyItem(item))
      .map((item) => ({
        id: item.id,
        product_code: item.code.trim(),
        quantity: item.quantity.replace(',', '.'),
        unit_price_currency: (item.price || '0').replace(',', '.'),
        duty_percent: (item.duty || '0').replace(',', '.'),
        vat_percent: (item.vat || '0').replace(',', '.'),
        risk_unit_currency: (item.risk || '0').replace(',', '.'),
        purchase_plan_item_id: item.planItemId || null,
      }))
    if (items.length === 0 && !draft.isDraft) {
      setError('Добавьте хотя бы одну строку: товар и количество')
      return
    }
    const payload: BatchIn = {
      batch_number: draft.number.trim(),
      batch_date: draft.date,
      currency: draft.currency.trim().toUpperCase() || 'RUB',
      supplier_id: draft.supplierId && draft.supplierId !== '__manual__' ? draft.supplierId : null,
      supplier:
        draft.supplierId === '__manual__'
          ? draft.supplierText.trim() || null
          : (suppliers.find((row) => row.id === draft.supplierId)?.name ?? null),
      current_exchange_rate: draft.currency === 'RUB' ? '1' : draft.rate.replace(',', '.') || null,
      auto_rate: false,
      comment: draft.comment || null,
      items,
      payments: draft.payments
        .filter((row) => !emptyPayment(row, defaultPaymentRate))
        .map((row) => ({
          payment_date: row.date,
          amount_currency: row.amount.replace(',', '.'),
          exchange_rate: row.rate.replace(',', '.'),
          auto_rate: row.auto && batchCurrency !== 'RUB',
          category: row.category,
          comment: row.comment.trim() === '' ? null : row.comment.trim(),
        })),
      expenses: draft.expenses
        .filter((row) => !emptyExpense(row))
        .map((row) => ({
          amount_currency: row.amount.replace(',', '.'),
          currency: row.currency,
          description: row.description,
        })),
    }
    setBusy(true)
    setError(null)
    try {
      const saved = await updateBatch(draft.id, payload)
      // Карточка не закрывается, а показывает то, что записал сервер: сразу видно
      // результат и можно переходить к растаможке — она работает по сохранённым строкам.
      const fresh = draftFrom(saved)
      setDraft(fresh)
      setSavedSnapshot(snapshot(fresh))
      setSavedHint('Поступление сохранено')
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  /** Снять адрес документа: иначе закрытая карточка откроется снова по focus. */
  const clearReceiptHash = () => {
    if (window.location.hash.startsWith('#/receipt/')) window.location.hash = '#/receipt'
  }

  const remove = async () => {
    if (!draft?.id) return
    setBusy(true)
    try {
      await deleteBatch(draft.id)
      setDraft(null)
      setSavedSnapshot(null)
      setSavedHint(null)
      clearReceiptHash()
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  /**
   * Подпись под шапкой: каким курсом оценён незакрытый остаток.
   * Курс остатка — актуальный ЦБ; с даты поступления он не берётся.
   */
  const rateCaption = (() => {
    if (!draft) return ''
    const code = draft.currency.trim().toUpperCase() || 'RUB'
    if (code === 'RUB') return 'Рубль — курс 1'
    if (number(draft.rate) <= 0) return 'Курс остатка не задан — нажмите «Обновить курс ЦБ».'
    const value = `${formatRate(number(draft.rate))} ₽ за 1 ${code}`
    return draft.rateDate
      ? `Незакрытый остаток оценивается по актуальному курсу ЦБ на ${ruDate(draft.rateDate)} — ${value}: дата поступления на курс не влияет.`
      : `Курс остатка введён вручную — ${value} (например, когда ЦБ недоступен).`
  })()

  /** Закрыть карточку: правая панель показывает «выберите поступление». */
  const closeDocument = () => {
    if (
      dirty &&
      !window.confirm('В карточке есть несохранённые изменения. Закрыть без сохранения?')
    ) {
      return
    }
    setCustoms(null)
    setDraft(null)
    setSavedHint(null)
    setSavedSnapshot(null)
    clearReceiptHash()
  }

  /** Выбрать день в мини-календаре: слева — только его поступления. */
  const selectDay = (next: string) => {
    if (next === day) return
    if (dirty && !window.confirm('В карточке есть несохранённые изменения. Сменить день?')) {
      return
    }
    if (next.slice(0, 7) !== month) setMonth(next.slice(0, 7))
    setDay(next)
    // Открытая партия другого дня в списке не видна — закрываем её.
    if (draft && draft.date !== next) {
      setCustoms(null)
      setDraft(null)
      setSavedHint(null)
      setSavedSnapshot(null)
    }
  }

  const toggleSection = (section: SectionId) => {
    setOpenSections((current) =>
      current.includes(section) ? current.filter((row) => row !== section) : [...current, section],
    )
  }
  const isOpen = (section: SectionId) => openSections.includes(section)

  // Переход из журнала: открыть карточку по адресу #/receipt/<id>.
  useEffect(() => {
    const id = focus?.[0]
    if (!id || draftRef.current?.id === id) return
    // Закрытая карточка снимает адрес; старый focus не должен открыть её снова.
    if (window.location.hash !== `#/receipt/${id}`) return
    const open = (batch: Batch) => {
      const current = draftRef.current
      if (
        dirtyRef.current &&
        current &&
        current.id !== batch.id &&
        !window.confirm('В карточке есть несохранённые изменения. Открыть другую?')
      ) {
        return
      }
      setMonth(batch.batch_date.slice(0, 7))
      setDay(batch.batch_date)
      startEdit(batch)
      window.setTimeout(() => {
        if (window.scrollY > 0) window.scrollTo({ top: 0 })
      }, 100)
    }
    const local = batches.find((row) => row.id === id)
    if (local) {
      open(local)
      return
    }
    // Поступление может быть за другой месяц: подтягиваем его по id.
    let alive = true
    fetchBatch(id)
      .then((batch) => {
        if (alive) open(batch)
      })
      .catch(() => {
        // Нет такого поступления — просто остаёмся на календаре.
      })
    return () => {
      alive = false
    }
  }, [focus, batches, startEdit])

  /** Открыть партию из списка дня. */
  const openBatch = (batch: Batch) => {
    if (draft?.id === batch.id) return
    if (dirty && !window.confirm('В карточке есть несохранённые изменения. Открыть другую?')) {
      return
    }
    setCustoms(null)
    setSavedHint(null)
    startEdit(batch)
    // Выбранная партия отражается в адресе: ссылку можно открыть заново.
    window.location.hash = `#/receipt/${batch.id}`
    if (window.scrollY > 0) window.scrollTo({ top: 0 })
  }

  const dayLabel = `${Number(day.slice(-2))} ${MONTHS_GENITIVE[Number(day.slice(5, 7)) - 1]}`
  const dayBatchesWord = plural(dayBatches.length, 'поступление', 'поступления', 'поступлений')
  const monthLabel = `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`

  const pageHead = (
    <header className="receipts-head">
      <h1>Поступления</h1>
      <div className="month-nav">
        <button type="button" onClick={() => shiftMonth(-1)} aria-label="Предыдущий месяц">
          ←
        </button>
        <strong data-testid="receipts-month">{monthLabel}</strong>
        <button type="button" onClick={() => shiftMonth(1)} aria-label="Следующий месяц">
          →
        </button>
      </div>
      <span className="spacer" />
    </header>
  )

  const rail = (
    <aside className="rail">
      <div className="mini-card" data-testid="receipts-calendar">
        <div className="mini-dow" aria-hidden="true">
          {WEEKDAYS.map((title) => (
            <span key={title}>{title}</span>
          ))}
        </div>
        <div className="mini-days">
          {weeks.flat().map((cell) => {
            const rows = byDay.get(cell.date) ?? []
            const clearedDay = rows.some((batch) => batch.customs_date)
            return (
              <button
                key={cell.date}
                type="button"
                data-testid={`day-${cell.date}`}
                className={[
                  'mini-day',
                  cell.inMonth ? '' : 'out',
                  cell.date === day ? 'selected' : '',
                  rows.length > 0 ? 'has' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                title={
                  rows.length > 0
                    ? `${rows.length} ${plural(rows.length, 'поступление', 'поступления', 'поступлений')}`
                    : undefined
                }
                onClick={() => selectDay(cell.date)}
              >
                {Number(cell.date.slice(-2))}
                {rows.length > 0 ? (
                  <i
                    className={clearedDay ? 'mini-dot cleared' : 'mini-dot'}
                    data-testid={`day-dot-${cell.date}`}
                  />
                ) : null}
              </button>
            )
          })}
        </div>
      </div>

      {dayBatches.length > 0 ? (
        <div className="rail-day" data-testid="rail-day">
          {dayLabel} · {dayBatches.length} {dayBatchesWord}
        </div>
      ) : null}

      <div className="rail-list" data-testid="day-receipts">
        {dayBatches.map((batch) => {
          const isDraft = batch.source === '1c' && batch.items.length === 0
          const planned = batch.items.filter((item) => item.purchase_plan_item_id).length
          const active = draft?.id === batch.id
          return (
            <button
              key={batch.id}
              type="button"
              data-testid={`day-receipt-${batch.id}`}
              className={active ? 'batch-card active' : 'batch-card'}
              onClick={() => openBatch(batch)}
            >
              <span className="batch-top">
                <strong>{batch.batch_number}</strong>
                {isDraft ? (
                  <span className="badge status-draft" data-testid="draft-badge">
                    черновик
                  </span>
                ) : null}
                {planned > 0 ? (
                  <span
                    className="badge status-plan"
                    data-testid="plan-badge"
                    title="Позиции связаны со строками плана закупок"
                  >
                    {planned === batch.items.length
                      ? 'по плану'
                      : `по плану ${planned} из ${batch.items.length}`}
                  </span>
                ) : null}
                {batch.customs_date ? (
                  <span className="badge status-clearance" data-testid="clearance-badge">
                    растаможена
                  </span>
                ) : null}
              </span>
              <span className="batch-supplier">{batch.supplier ?? '—'}</span>
              <span className="batch-bottom">
                <b>{isDraft ? '—' : `${formatMoney(batch.finance.final_cost_rub)} ₽`}</b>
                <span className="batch-note">
                  {batch.items.length} поз.
                  {isDraft ? '' : ` · ${trim(batch.finance.average_rate)}`}
                </span>
              </span>
            </button>
          )
        })}
      </div>
    </aside>
  )

  if (!draft || !cost) {
    return (
      <section className="receipts-page">
        {pageHead}
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="workplace">
          {rail}
          <div className="work-right">
            <div className="doc-empty" data-testid="empty-doc">
              <h2>
                {dayBatches.length === 0
                  ? `На ${dayLabel} поступлений нет`
                  : 'Выберите поступление'}
              </h2>
              <p className="hint">
                {dayBatches.length === 0
                  ? 'Поступления загружаются из 1С: «Загрузка данных» → «Импортные поступления». Или выберите другой день в календаре.'
                  : 'В списке дня — все поступления этой даты. Нажмите на любое, чтобы открыть его.'}
              </p>
            </div>
          </div>
        </div>
      </section>
    )
  }

  /* ── Карточка партии: отдельный экран документа ─────────────────────── */

  const currency = draft.currency.trim().toUpperCase() || 'RUB'
  const money = (value: number) => formatMoney(String(value))
  const invoiceRub = cost.invoice.total * cost.invoice.rate
  const riskRub = cost.risk.total * cost.risk.rate
  const partsTotal = invoiceRub + riskRub + cost.dutyRub + cost.vatRub + cost.expensesRub
  const sharePct = (part: number) =>
    partsTotal > 0 ? Math.round((part / partsTotal) * 1000) / 10 : 0
  const shareText = (part: number) => String(sharePct(part)).replace('.', ',')
  const paidRub = cost.invoice.paidRub + cost.risk.paidRub
  const batchDateLabel = draft.date
    ? `${Number(draft.date.slice(-2))} ${
        MONTHS_GENITIVE[Number(draft.date.slice(5, 7)) - 1]
      } ${draft.date.slice(0, 4)}`
    : '—'
  const rateBadgeState =
    currency === 'RUB' ? 'empty' : draft.rateDate ? '' : number(draft.rate) > 0 ? 'manual' : 'empty'
  const rateBadgeText =
    currency === 'RUB'
      ? 'Курс не нужен · рубли'
      : draft.rateDate
        ? `Курс ЦБ на ${ruDate(draft.rateDate)} · ${formatRate(number(draft.rate))} ₽`
        : number(draft.rate) > 0
          ? `Курс введён вручную · ${formatRate(number(draft.rate))} ₽`
          : 'Курс не задан'
  const paidPct = cost.total > 0 ? Math.round((paidRub / cost.total) * 100) : 0

  return (
    <section className="receipts-page receipt-doc-page" data-testid="receipt-doc">
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      <header className="doc-page-head">
        <div className="doc-page-head-main">
          <div className="doc-crumbs">
            <button type="button" className="back-link" onClick={closeDocument}>
              ← Поступления
            </button>
            <span className="sep">/</span>
            <span>{batchDateLabel}</span>
          </div>
          <div className="doc-page-title-row">
            <h1 className="doc-page-title">
              <span className="doc-page-kicker">Партия</span>
              <span data-testid="receipt-number">{draft.number}</span>
            </h1>
            {draft.isDraft ? <span className="badge status-draft">черновик</span> : null}
            {draft.customsDate ? (
              <span className="badge status-clearance" data-testid="customs-badge">
                растаможена {ruDate(draft.customsDate)}
                {draft.customsRate ? ` · курс ${trim(draft.customsRate)}` : ''}
              </span>
            ) : null}
            {!draft.isDraft && !draft.customsDate && draft.id ? (
              <span className="badge status-filling">в работе</span>
            ) : null}
            {draft.id ? <span className="badge status-source">из 1С</span> : null}
          </div>
          {savedHint && !dirty ? (
            <p className="hint saved" data-testid="receipt-saved">
              {savedHint}
            </p>
          ) : null}
          {draft.isDraft ? (
            <p className="hint" data-testid="draft-hint">
              Черновик из выгрузки 1С: заполнены номер, дата, поставщик и комментарий. Загрузите
              файл «Партия» из 1С или добавьте позиции вручную — и поступление станет обычным. Если
              закупка шла по плану, свяжите позиции со строками плана закупок.
            </p>
          ) : null}
          <details className="page-help">
            <summary>Как считается себестоимость</summary>
            <div className="page-help-body">
              <p>
                Себестоимость = сумма по инвойсу + Risk + пошлина + НДС + общие расходы. Незакрытый
                остаток оценивается по актуальному курсу ЦБ; пошлина и НДС до растаможки — по нему
                же, после — по курсу фиксации.
              </p>
              <p data-testid="receipt-cbr-rate">{rateCaption}</p>
            </div>
          </details>
        </div>
        <div className="doc-page-actions">
          {mayEdit && draft.customsDate === '' ? (
            <button
              type="button"
              className="primary"
              data-testid="customs-start"
              disabled={busy || dirty || !draft.id || draft.items.length === 0}
              onClick={() => void openCustoms()}
            >
              Растаможить
            </button>
          ) : mayCancelCustoms ? (
            <button
              type="button"
              data-testid="customs-cancel"
              disabled={busy || dirty}
              onClick={() => void dropCustoms()}
            >
              Отменить растаможку
            </button>
          ) : null}
        </div>
      </header>

      {rateHint ? <p className="hint doc-page-hint">{rateHint}</p> : null}
      {dirty ? (
        // Таможня считает суммы по сохранённым строкам: с несохранёнными правками
        // карточка после растаможки вернулась бы к состоянию на сервере.
        <p className="hint warn doc-page-warn" data-testid="customs-dirty">
          В карточке есть несохранённые изменения. Сначала сохраните поступление — потом растаможка
          посчитает суммы по сохранённым строкам.
        </p>
      ) : null}

      <div className="workplace doc-workplace">
        <div className="work-right">
          <form className="receipt-form batch-doc" onSubmit={submit} data-testid="receipt-form">
            <fieldset className="receipt-edit batch-doc-body" disabled={!mayEdit}>
              <section className="numbers doc-card kpi-row" aria-label="Итоги партии">
                <div className="numbers-cell numbers-main">
                  <span className="numbers-label">Себестоимость</span>
                  <span className="numbers-value" data-testid="receipt-total">
                    {money(cost.total)} ₽
                  </span>
                  <span className="numbers-sub">
                    {draft.items.length} поз. · {currency}
                  </span>
                </div>
                <div className="numbers-cell">
                  <span className="numbers-label">Средний курс</span>
                  <span className="numbers-value" data-testid="receipt-average-rate">
                    {formatRate(cost.averageRate)}
                  </span>
                  <span className="numbers-sub">
                    {trim(draft.rate)
                      ? `инвойс ${formatRate(cost.invoice.rate)} · Risk ${formatRate(cost.risk.rate)}`
                      : 'курс не задан'}
                  </span>
                </div>
                <div className="numbers-cell">
                  <span className="numbers-label">Оплачено</span>
                  <span className="numbers-value">{money(paidRub)} ₽</span>
                  <span className="numbers-sub">{paidPct}% от суммы · инвойс и Risk</span>
                </div>
                <div className="numbers-cell">
                  <span className="numbers-label">Остаток</span>
                  <span className="numbers-value">
                    {money(cost.invoice.remaining + cost.risk.remaining)} {currency}
                  </span>
                  <span className="numbers-sub">не закрыто платежами</span>
                </div>
              </section>

              <section className="doc-card passport-card">
                <header className="doc-card-head">
                  <h2 className="doc-card-title">Реквизиты партии</h2>
                  <span className="spacer" />
                  <span className={['doc-rate-badge', rateBadgeState].filter(Boolean).join(' ')}>
                    {rateBadgeText}
                  </span>
                </header>
                <fieldset
                  className="doc-passport receipt-edit"
                  disabled={!mayEdit}
                  aria-label="Реквизиты поступления"
                >
                  <label className="field">
                    Поставщик
                    <select
                      aria-label="Поставщик"
                      title={
                        suppliers.find((row) => row.id === draft.supplierId)?.name ??
                        draft.supplierText ??
                        'Поставщик'
                      }
                      value={draft.supplierId}
                      onChange={(event) => setDraft({ ...draft, supplierId: event.target.value })}
                    >
                      <option value="">— не выбран —</option>
                      {suppliers.map((row) => (
                        <option key={row.id} value={row.id}>
                          {counterpartyLabel(row)}
                        </option>
                      ))}
                      <option value="__manual__">— ввести вручную —</option>
                    </select>
                  </label>
                  {draft.supplierId === '__manual__' ? (
                    <label className="field">
                      Название поставщика
                      <input
                        aria-label="Название поставщика"
                        value={draft.supplierText}
                        onChange={(event) =>
                          setDraft({ ...draft, supplierText: event.target.value })
                        }
                      />
                    </label>
                  ) : null}
                  <label className="field">
                    Дата
                    <input
                      type="date"
                      aria-label="Дата поступления"
                      value={draft.date}
                      onChange={(event) => setDraft({ ...draft, date: event.target.value })}
                      required
                    />
                  </label>
                  <label className="field">
                    Валюта
                    <input
                      aria-label="Валюта"
                      value={draft.currency}
                      // Фикс таможни посчитан в валюте партии: после растаможки её не меняем,
                      // а пока открыто окно — тем более: суммы посчитаны в этой валюте.
                      disabled={cleared || locked}
                      onChange={(event) => setDraft({ ...draft, currency: event.target.value })}
                    />
                  </label>
                  <div className="field">
                    <span>Курс остатка, ₽</span>
                    <div className="rate-row">
                      <input
                        aria-label="Курс"
                        value={draft.rate}
                        onChange={(event) =>
                          // Курс вписан руками — дата курса ЦБ больше не применима.
                          setDraft({ ...draft, rate: event.target.value, rateDate: '' })
                        }
                      />
                      <button
                        type="button"
                        className="edit-only"
                        aria-label="Обновить курс ЦБ"
                        onClick={() => void fillRate()}
                      >
                        Курс ЦБ
                      </button>
                    </div>
                  </div>
                  <label className="field doc-comment">
                    Комментарий
                    <textarea
                      aria-label="Комментарий"
                      rows={2}
                      value={draft.comment}
                      onChange={(event) => setDraft({ ...draft, comment: event.target.value })}
                    />
                  </label>
                </fieldset>
              </section>

              <div className="accordions">
                <section className="acc">
                  <button
                    type="button"
                    className="acc-head"
                    data-testid="acc-items"
                    aria-expanded={isOpen('items')}
                    aria-label="Позиции"
                    onClick={() => toggleSection('items')}
                  >
                    <span className="acc-chev">{isOpen('items') ? '▾' : '▸'}</span>
                    <span className="acc-title">Позиции</span>
                    <span className="acc-count">{draft.items.length}</span>
                    <span className="spacer" />
                    <span className="acc-sum">{money(cost.total)} ₽</span>
                  </button>
                  {isOpen('items') ? (
                    <fieldset
                      className="doc-card acc-body receipt-edit"
                      disabled={!mayEdit}
                      id="panel-items"
                    >
                      <div className="doc-toolbar">
                        {draft.id && mayEdit && !cleared ? (
                          <div className="items-import" data-testid="batch-items-import">
                            <label className="file-pick">
                              Выбрать файл
                              <input
                                ref={itemsInput}
                                type="file"
                                accept=".xlsx"
                                aria-label="Файл партии из 1С"
                                // Пока открыто окно растаможки, позиции из файла не подменяем.
                                disabled={busy || locked}
                                onChange={(event) => {
                                  setItemsFile(event.target.files?.[0] ?? null)
                                  setItemsHint(null)
                                }}
                              />
                            </label>
                            <span className="file-pick-name">
                              {itemsFile ? itemsFile.name : 'файл «Партия», .xlsx'}
                            </span>
                            <button
                              type="button"
                              aria-label="Загрузить позиции из 1С"
                              title="Из файла берутся товар и количество"
                              disabled={busy || locked || !itemsFile}
                              onClick={() => void loadItems()}
                            >
                              {busy ? 'Загрузка…' : 'Загрузить'}
                            </button>
                          </div>
                        ) : null}
                        <span className="spacer" />
                        {cleared ? null : (
                          <button
                            className="edit-only"
                            type="button"
                            disabled={locked}
                            onClick={() =>
                              setDraft({
                                ...draft,
                                items: [
                                  ...draft.items,
                                  {
                                    key: nextKey('i'),
                                    id: null,
                                    title: '',
                                    code: '',
                                    quantity: '',
                                    price: '',
                                    duty: '0',
                                    vat: '22',
                                    risk: '0',
                                    dutyRub: '',
                                    vatRub: '',
                                    planItemId: '',
                                    planLabel: '',
                                  },
                                ],
                              })
                            }
                          >
                            Добавить строку
                          </button>
                        )}
                      </div>

                      {itemsHint ? (
                        <p className="hint doc-inline-hint" data-testid="batch-items-hint">
                          {itemsHint}
                        </p>
                      ) : null}

                      <div className="table-scroll">
                        <table className="receipt-items batch-table" data-testid="receipt-items">
                          <thead>
                            <tr>
                              <th scope="col">Товар</th>
                              <th scope="col" className="num">
                                Инвойс, {currencyLabel(draft.currency)}/ед.
                              </th>
                              <th scope="col" className="num">
                                Кол‑во
                              </th>
                              <th scope="col" className="num">
                                Пошлина, {cleared ? '₽' : '%'}
                              </th>
                              <th scope="col" className="num">
                                НДС, {cleared ? '₽' : '%'}
                              </th>
                              <th scope="col" className="num">
                                Risk, {currencyLabel(draft.currency)}
                              </th>
                              <th scope="col" className="num">
                                Себестоимость, ₽/ед.
                              </th>
                              <th scope="col" className="num">
                                Сумма, ₽
                              </th>
                              <th scope="col" aria-label="Действия" />
                            </tr>
                          </thead>
                          <tbody>
                            {draft.items.length === 0 ? (
                              <tr>
                                <td colSpan={9} className="hint">
                                  Позиций пока нет — добавьте строку или загрузите файл «Партия» из
                                  1С.
                                </td>
                              </tr>
                            ) : null}
                            {draft.items.map((item) => (
                              <tr key={item.key}>
                                <td>
                                  {cleared || !mayEdit ? (
                                    <>
                                      <span data-testid={`item-title-${item.key}`}>
                                        {item.title}
                                      </span>
                                      {item.code ? (
                                        <span
                                          className="unit"
                                          data-testid={`product-code-${item.key}`}
                                        >
                                          код {item.code}
                                        </span>
                                      ) : null}
                                    </>
                                  ) : (
                                    <>
                                      <input
                                        aria-label={`Товар ${item.key}`}
                                        list="receipt-products"
                                        disabled={locked}
                                        placeholder="название товара"
                                        value={item.title}
                                        onChange={(event) => {
                                          // В поле — название; код под полем всегда тот, что уйдёт на сервер.
                                          const title = event.target.value
                                          const found = findProduct(allProducts, title)
                                          // Сменили товар — чужая строка плана больше не подходит.
                                          const keepPlan =
                                            found !== undefined &&
                                            planLineOptions.some(
                                              (line) =>
                                                line.id === item.planItemId &&
                                                line.productId === found.id,
                                            )
                                          setDraft({
                                            ...draft,
                                            items: draft.items.map((row) =>
                                              row.key === item.key
                                                ? {
                                                    ...row,
                                                    title,
                                                    code: found?.code ?? '',
                                                    planItemId: keepPlan ? row.planItemId : '',
                                                    planLabel: keepPlan ? row.planLabel : '',
                                                  }
                                                : row,
                                            ),
                                          })
                                        }}
                                      />
                                      {item.code ? (
                                        <span
                                          className="unit"
                                          data-testid={`product-code-${item.key}`}
                                        >
                                          код {item.code}
                                        </span>
                                      ) : item.title.trim() ? (
                                        <span
                                          className="unit product-missing"
                                          data-testid={`product-missing-${item.key}`}
                                        >
                                          нет в справочнике — строка не сохранится
                                        </span>
                                      ) : null}
                                    </>
                                  )}
                                  <PlanLink
                                    item={item}
                                    lines={planLineOptions}
                                    products={allProducts}
                                    mayEdit={mayEdit}
                                    disabled={locked}
                                    onChange={(planItemId, label) =>
                                      setDraft({
                                        ...draft,
                                        items: draft.items.map((row) =>
                                          row.key === item.key
                                            ? { ...row, planItemId, planLabel: label }
                                            : row,
                                        ),
                                      })
                                    }
                                  />
                                </td>
                                <td className="num">
                                  {cleared ? (
                                    <span data-testid={`item-price-${item.key}`}>{item.price}</span>
                                  ) : (
                                    <input
                                      className="cell"
                                      aria-label={`Стоимость за ед. ${item.key}`}
                                      disabled={locked}
                                      value={item.price}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          items: draft.items.map((row) =>
                                            row.key === item.key
                                              ? { ...row, price: event.target.value }
                                              : row,
                                          ),
                                        })
                                      }
                                    />
                                  )}
                                </td>
                                <td className="num">
                                  {cleared ? (
                                    <span data-testid={`item-quantity-${item.key}`}>
                                      {item.quantity}
                                    </span>
                                  ) : (
                                    <input
                                      className="cell"
                                      aria-label={`Количество ${item.key}`}
                                      disabled={locked}
                                      value={item.quantity}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          items: draft.items.map((row) =>
                                            row.key === item.key
                                              ? { ...row, quantity: event.target.value }
                                              : row,
                                          ),
                                        })
                                      }
                                    />
                                  )}
                                </td>
                                <td className="num" data-testid={`item-duty-${item.key}`}>
                                  {cleared ? (
                                    // После растаможки в колонке — зафиксированные рубли, а не процент.
                                    formatMoney(item.dutyRub || '0')
                                  ) : (
                                    <input
                                      className="cell"
                                      aria-label={`Пошлина ${item.key}`}
                                      disabled={locked}
                                      value={item.duty}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          items: draft.items.map((row) =>
                                            row.key === item.key
                                              ? { ...row, duty: event.target.value }
                                              : row,
                                          ),
                                        })
                                      }
                                    />
                                  )}
                                </td>
                                <td className="num" data-testid={`item-vat-${item.key}`}>
                                  {cleared ? (
                                    formatMoney(item.vatRub || '0')
                                  ) : (
                                    <input
                                      className="cell"
                                      aria-label={`НДС ${item.key}`}
                                      disabled={locked}
                                      value={item.vat}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          items: draft.items.map((row) =>
                                            row.key === item.key
                                              ? { ...row, vat: event.target.value }
                                              : row,
                                          ),
                                        })
                                      }
                                    />
                                  )}
                                </td>
                                <td className="num">
                                  {cleared ? (
                                    <span data-testid={`item-risk-${item.key}`}>{item.risk}</span>
                                  ) : (
                                    <input
                                      className="cell"
                                      aria-label={`Risk ${item.key}`}
                                      disabled={locked}
                                      value={item.risk}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          items: draft.items.map((row) =>
                                            row.key === item.key
                                              ? { ...row, risk: event.target.value }
                                              : row,
                                          ),
                                        })
                                      }
                                    />
                                  )}
                                </td>
                                <td className="num" data-testid={`unit-cost-${item.key}`}>
                                  {formatMoney(String(cost.unit[item.key] ?? 0))}
                                </td>
                                <td className="num" data-testid={`item-total-${item.key}`}>
                                  {formatMoney(String(cost.itemTotal[item.key] ?? 0))}
                                </td>
                                <td>
                                  {cleared ? null : (
                                    <button
                                      type="button"
                                      className="mini"
                                      disabled={locked}
                                      onClick={() =>
                                        setDraft({
                                          ...draft,
                                          items: draft.items.filter((row) => row.key !== item.key),
                                        })
                                      }
                                    >
                                      Убрать
                                    </button>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <datalist id="receipt-products">
                        {products.map((product) => (
                          <option key={product.id} value={product.name}>
                            {product.code}
                          </option>
                        ))}
                      </datalist>
                      {cleared ? (
                        <p className="hint doc-inline-hint" data-testid="customs-hint">
                          Таможня пройдена {draft.customsDate}: пошлина и НДС зафиксированы в рублях
                          по курсу {trim(draft.customsRate)} и больше не пересчитываются. Строки
                          изменить нельзя — сначала отмените растаможку.
                        </p>
                      ) : null}
                    </fieldset>
                  ) : null}
                </section>

                <section className="acc">
                  <button
                    type="button"
                    className="acc-head"
                    data-testid="acc-expenses"
                    aria-expanded={isOpen('expenses')}
                    aria-label="Общие расходы"
                    onClick={() => toggleSection('expenses')}
                  >
                    <span className="acc-chev">{isOpen('expenses') ? '▾' : '▸'}</span>
                    <span className="acc-title">Общие расходы</span>
                    <span className="acc-count">{draft.expenses.length}</span>
                    <span className="spacer" />
                    <span className="acc-sum">{money(cost.expensesRub)} ₽</span>
                  </button>
                  {isOpen('expenses') ? (
                    <fieldset
                      className="doc-card acc-body receipt-edit"
                      disabled={!mayEdit}
                      id="panel-expenses"
                    >
                      <div className="doc-card-head">
                        <h2 className="doc-card-title">Общие расходы</h2>
                        <span className="doc-card-sub">на всю партию</span>
                        <span className="spacer" />
                        <button
                          className="edit-only"
                          type="button"
                          onClick={() =>
                            setDraft({
                              ...draft,
                              expenses: [
                                ...draft.expenses,
                                { key: nextKey('e'), description: '', currency: 'RUB', amount: '' },
                              ],
                            })
                          }
                        >
                          Добавить расход
                        </button>
                      </div>
                      <p className="hint doc-inline-hint">
                        Доставка, оформление и прочее. Валюта — только руб. или usd; расход в usd
                        считается по курсу ЦБ на сегодня
                        {usdRate === null ? ' (курс пока не получен)' : ` (${trim(usdRate)} ₽)`}.
                      </p>
                      <div className="table-scroll">
                        <table className="receipt-expenses" data-testid="receipt-expenses">
                          <thead>
                            <tr>
                              <th scope="col">Название</th>
                              <th scope="col">Валюта</th>
                              <th scope="col" className="num">
                                Сумма
                              </th>
                              <th scope="col" className="num">
                                Сумма, ₽
                              </th>
                              <th scope="col" aria-label="Действия" />
                            </tr>
                          </thead>
                          <tbody>
                            {draft.expenses.length === 0 ? (
                              <tr>
                                <td colSpan={5} className="hint">
                                  Общих расходов нет.
                                </td>
                              </tr>
                            ) : (
                              draft.expenses.map((row) => (
                                <tr key={row.key}>
                                  <td>
                                    <input
                                      aria-label={`Расход ${row.key}`}
                                      placeholder="название расхода"
                                      value={row.description}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          expenses: draft.expenses.map((expense) =>
                                            expense.key === row.key
                                              ? { ...expense, description: event.target.value }
                                              : expense,
                                          ),
                                        })
                                      }
                                    />
                                  </td>
                                  <td>
                                    <select
                                      aria-label={`Валюта расхода ${row.key}`}
                                      value={row.currency}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          expenses: draft.expenses.map((expense) =>
                                            expense.key === row.key
                                              ? {
                                                  ...expense,
                                                  currency: event.target.value as ExpenseCurrency,
                                                }
                                              : expense,
                                          ),
                                        })
                                      }
                                    >
                                      <option value="RUB">руб.</option>
                                      <option value="USD">usd</option>
                                    </select>
                                  </td>
                                  <td className="num">
                                    <input
                                      className="cell"
                                      aria-label={`Сумма расхода ${row.key}`}
                                      value={row.amount}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          expenses: draft.expenses.map((expense) =>
                                            expense.key === row.key
                                              ? { ...expense, amount: event.target.value }
                                              : expense,
                                          ),
                                        })
                                      }
                                    />
                                  </td>
                                  <td className="num" data-testid={`expense-rub-${row.key}`}>
                                    {formatMoney(
                                      String(
                                        expenseRub(row, usdRate === null ? null : number(usdRate)),
                                      ),
                                    )}
                                  </td>
                                  <td>
                                    <button
                                      type="button"
                                      className="mini"
                                      onClick={() =>
                                        setDraft({
                                          ...draft,
                                          expenses: draft.expenses.filter(
                                            (expense) => expense.key !== row.key,
                                          ),
                                        })
                                      }
                                    >
                                      Убрать
                                    </button>
                                  </td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                      <div className="doc-card-foot">
                        <span>
                          Итого расходов:{' '}
                          <strong data-testid="receipt-expenses-rub">
                            {money(cost.expensesRub)} ₽
                          </strong>
                        </span>
                      </div>
                    </fieldset>
                  ) : null}
                </section>

                <section className="acc">
                  <button
                    type="button"
                    className="acc-head"
                    data-testid="acc-payments"
                    aria-expanded={isOpen('payments')}
                    aria-label="Платежи"
                    onClick={() => toggleSection('payments')}
                  >
                    <span className="acc-chev">{isOpen('payments') ? '▾' : '▸'}</span>
                    <span className="acc-title">Платежи</span>
                    <span className="acc-count">{draft.payments.length}</span>
                    <span className="spacer" />
                    <span className="acc-sum">
                      {money(cost.invoice.paidRub + cost.risk.paidRub)} ₽
                    </span>
                  </button>
                  {isOpen('payments') ? (
                    <fieldset
                      className="doc-card acc-body receipt-edit"
                      disabled={!mayEdit}
                      id="panel-payments"
                    >
                      <div className="doc-card-head">
                        <h2 className="doc-card-title">Платежи</h2>
                        <span className="doc-card-sub">закрывают инвойс и Risk</span>
                        <span className="spacer" />
                        <button
                          className="edit-only"
                          type="button"
                          onClick={() =>
                            setDraft({
                              ...draft,
                              payments: [
                                ...draft.payments,
                                {
                                  key: nextKey('p'),
                                  date: draft.date,
                                  amount: '',
                                  rate: draft.currency === 'RUB' ? '1' : draft.rate,
                                  auto: false,
                                  category: 'invoice',
                                  comment: '',
                                },
                              ],
                            })
                          }
                        >
                          Добавить валютный платёж
                        </button>
                      </div>
                      {currency !== 'RUB' ? (
                        <details className="page-help payments-help">
                          <summary>Как работает автокурс</summary>
                          <div className="page-help-body">
                            <p>
                              Автокурс = курс ЦБ валюты партии на дату платежа + 8 %. Курс
                              подставляется в поле и фиксируется при сохранении; при смене даты
                              платежа пересчитывается. Если на эту дату курса ещё нет (платёж в
                              будущем), берётся последний доступный — в выходные это курс прошлого
                              рабочего дня.
                            </p>
                            <p>
                              Чтобы записать фактический курс, снимите галочку и введите его руками.
                            </p>
                          </div>
                        </details>
                      ) : null}
                      <div className="table-scroll">
                        <table className="receipt-payments" data-testid="receipt-payments">
                          <thead>
                            <tr>
                              <th scope="col">Категория</th>
                              <th scope="col">Валютный платёж: дата</th>
                              <th scope="col" className="num">
                                Сумма, {draft.currency}
                              </th>
                              <th scope="col" className="num">
                                Курс, ₽
                              </th>
                              <th scope="col" className="num">
                                Сумма, ₽
                              </th>
                              <th scope="col">Комментарий</th>
                              <th scope="col" aria-label="Действия" />
                            </tr>
                          </thead>
                          <tbody>
                            {draft.payments.length === 0 ? (
                              <tr>
                                <td colSpan={7} className="hint">
                                  Валютных платежей нет — инвойс не закрыт.
                                </td>
                              </tr>
                            ) : (
                              draft.payments.map((row) => (
                                <tr key={row.key}>
                                  <td>
                                    <select
                                      aria-label={`Категория платежа ${row.key}`}
                                      value={row.category}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          payments: draft.payments.map((payment) =>
                                            payment.key === row.key
                                              ? {
                                                  ...payment,
                                                  category: event.target.value as PaymentCategory,
                                                }
                                              : payment,
                                          ),
                                        })
                                      }
                                    >
                                      <option value="invoice">Инвойс</option>
                                      {/* Risk предлагаем только когда он есть в партии. */}
                                      {hasRisk || row.category === 'risk' ? (
                                        <option value="risk">Risk</option>
                                      ) : null}
                                    </select>
                                  </td>
                                  <td>
                                    <input
                                      type="date"
                                      aria-label={`Дата платежа ${row.key}`}
                                      value={row.date}
                                      onChange={(event) => {
                                        const nextDate = event.target.value
                                        setDraft({
                                          ...draft,
                                          payments: draft.payments.map((payment) =>
                                            payment.key === row.key
                                              ? { ...payment, date: nextDate }
                                              : payment,
                                          ),
                                        })
                                        // Автокурс привязан к дате платежа: сменили дату — пересчитываем.
                                        if (row.auto) void applyAutoRate(row.key, nextDate)
                                      }}
                                    />
                                  </td>
                                  <td className="num">
                                    <input
                                      className="cell"
                                      aria-label={`Сумма платежа ${row.key}`}
                                      value={row.amount}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          payments: draft.payments.map((payment) =>
                                            payment.key === row.key
                                              ? { ...payment, amount: event.target.value }
                                              : payment,
                                          ),
                                        })
                                      }
                                    />
                                  </td>
                                  <td className="num payment-rate">
                                    <input
                                      className="cell"
                                      aria-label={`Курс платежа ${row.key}`}
                                      value={row.rate}
                                      readOnly={row.auto && currency !== 'RUB'}
                                      onChange={(event) => {
                                        // Курс поправили руками — это уже не автокурс.
                                        setPaymentRateHint(null)
                                        setDraft({
                                          ...draft,
                                          payments: draft.payments.map((payment) =>
                                            payment.key === row.key
                                              ? {
                                                  ...payment,
                                                  rate: event.target.value,
                                                  auto: false,
                                                }
                                              : payment,
                                          ),
                                        })
                                      }}
                                    />
                                    {currency !== 'RUB' ? (
                                      <label
                                        className="payment-auto"
                                        title="Курс ЦБ на дату платежа + 8 %"
                                      >
                                        <input
                                          type="checkbox"
                                          aria-label={`Автокурс ${row.key}`}
                                          checked={row.auto}
                                          onChange={(event) => {
                                            if (event.target.checked) {
                                              void applyAutoRate(row.key, row.date)
                                              return
                                            }
                                            setPaymentRateHint(null)
                                            setDraft({
                                              ...draft,
                                              payments: draft.payments.map((payment) =>
                                                payment.key === row.key
                                                  ? { ...payment, auto: false }
                                                  : payment,
                                              ),
                                            })
                                          }}
                                        />
                                        автокурс
                                      </label>
                                    ) : null}
                                  </td>
                                  <td className="num" data-testid={`payment-rub-${row.key}`}>
                                    {formatMoney(String(number(row.amount) * number(row.rate)))}
                                    {row.date > iso(new Date()) ? (
                                      <span className="badge"> план</span>
                                    ) : null}
                                  </td>
                                  <td>
                                    <input
                                      aria-label={`Комментарий платежа ${row.key}`}
                                      value={row.comment}
                                      onChange={(event) =>
                                        setDraft({
                                          ...draft,
                                          payments: draft.payments.map((payment) =>
                                            payment.key === row.key
                                              ? { ...payment, comment: event.target.value }
                                              : payment,
                                          ),
                                        })
                                      }
                                    />
                                  </td>
                                  <td>
                                    <button
                                      type="button"
                                      className="mini"
                                      onClick={() =>
                                        setDraft({
                                          ...draft,
                                          payments: draft.payments.filter(
                                            (payment) => payment.key !== row.key,
                                          ),
                                        })
                                      }
                                    >
                                      Убрать
                                    </button>
                                  </td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>

                      {paymentRateHint ? (
                        <p
                          className={`payments-rate-hint ${paymentRateHint.bad ? 'error' : 'hint'}`}
                          role={paymentRateHint.bad ? 'alert' : 'status'}
                          data-testid="payment-rate-hint"
                        >
                          {paymentRateHint.text}
                        </p>
                      ) : null}

                      <div className="closing">
                        <div className="closing-group">
                          <h3>Инвойс</h3>
                          <div className="closing-row">
                            <span>Оплачено</span>
                            <strong data-testid="receipt-paid">
                              {money(cost.invoice.paidCurrency)} {currency}
                            </strong>
                            <span className="muted">= {money(cost.invoice.paidRub)} ₽</span>
                          </div>
                          <div className="closing-row">
                            <span>Незакрытая часть</span>
                            <strong data-testid="receipt-remaining">
                              {money(cost.invoice.remaining)} {currency}
                            </strong>
                            <span className="muted">
                              {trim(draft.rate)
                                ? `по курсу ${formatRate(cost.invoice.rate)}`
                                : '— курс не задан'}
                            </span>
                          </div>
                          <div className="closing-row">
                            <span>План (ещё не наступило)</span>
                            <strong data-testid="receipt-planned">
                              {money(cost.invoice.plannedCurrency)} {currency}
                            </strong>
                            <span className="muted">= {money(cost.invoice.plannedRub)} ₽</span>
                          </div>
                          <div className="closing-row">
                            <span>Свободно к оплате</span>
                            <strong data-testid="receipt-limit">
                              {money(
                                Math.max(
                                  0,
                                  cost.invoice.total -
                                    cost.invoice.paidCurrency -
                                    cost.invoice.plannedCurrency,
                                ),
                              )}{' '}
                              {currency}
                            </strong>
                            <span className="muted">лимит платежей</span>
                          </div>
                        </div>

                        <div className="closing-group">
                          <h3>Risk</h3>
                          {hasRisk ? (
                            <>
                              <div className="closing-row">
                                <span>Оплачено</span>
                                <strong data-testid="receipt-risk-paid">
                                  {money(cost.risk.paidCurrency)} {currency}
                                </strong>
                                <span className="muted">= {money(cost.risk.paidRub)} ₽</span>
                              </div>
                              <div className="closing-row">
                                <span>Незакрытая часть</span>
                                <strong data-testid="receipt-risk-remaining">
                                  {money(cost.risk.remaining)} {currency}
                                </strong>
                                <span className="muted">по курсу {formatRate(cost.risk.rate)}</span>
                              </div>
                              <div className="closing-row">
                                <span>План (ещё не наступило)</span>
                                <strong data-testid="receipt-planned-risk">
                                  {money(cost.risk.plannedCurrency)} {currency}
                                </strong>
                                <span className="muted">= {money(cost.risk.plannedRub)} ₽</span>
                              </div>
                              <div className="closing-row">
                                <span>Свободно к оплате</span>
                                <strong data-testid="receipt-risk-limit">
                                  {money(
                                    Math.max(
                                      0,
                                      cost.risk.total -
                                        cost.risk.paidCurrency -
                                        cost.risk.plannedCurrency,
                                    ),
                                  )}{' '}
                                  {currency}
                                </strong>
                                <span className="muted">лимит платежей</span>
                              </div>
                            </>
                          ) : (
                            <p className="hint closed-empty">
                              Risk в партии нет — платежи этой категории не нужны.
                            </p>
                          )}
                        </div>
                      </div>

                      {cost.limitInvoiceExceeded || cost.limitRiskExceeded ? (
                        <p className="error" role="alert" data-testid="receipt-limit-error">
                          {cost.limitRiskExceeded
                            ? 'Сумма платежей категории Risk больше Risk партии.'
                            : 'Сумма валютных платежей больше инвойсной стоимости партии.'}{' '}
                          Уменьшите платёж или добавьте товары.
                        </p>
                      ) : null}
                    </fieldset>
                  ) : null}
                </section>

                <section className="acc">
                  <button
                    type="button"
                    className="acc-head"
                    data-testid="acc-customs"
                    aria-expanded={isOpen('customs')}
                    aria-label="Таможня"
                    onClick={() => toggleSection('customs')}
                  >
                    <span className="acc-chev">{isOpen('customs') ? '▾' : '▸'}</span>
                    <span className="acc-title">Таможня</span>
                    <span className="spacer" />
                    <span className="acc-sum">
                      {cleared ? `пройдена ${ruDate(draft.customsDate)}` : 'не пройдена'}
                    </span>
                  </button>
                  {isOpen('customs') ? (
                    <fieldset
                      className="doc-card acc-body receipt-edit"
                      disabled={!mayEdit}
                      id="panel-customs"
                    >
                      <div className="doc-card-head">
                        <h2 className="doc-card-title">Таможня</h2>
                        <span className="doc-card-sub">
                          {cleared ? `пройдена ${ruDate(draft.customsDate)}` : 'не пройдена'}
                        </span>
                        <span className="spacer" />
                        {cleared && mayCancelCustoms ? (
                          <button
                            type="button"
                            disabled={busy || dirty}
                            onClick={() => void dropCustoms()}
                          >
                            Отменить растаможку
                          </button>
                        ) : null}
                      </div>

                      {cleared ? (
                        <div className="customs-facts">
                          <div>
                            <span className="kpi-label">Дата растаможки</span>
                            <strong>{ruDate(draft.customsDate)}</strong>
                          </div>
                          <div>
                            <span className="kpi-label">Курс фиксации, ₽</span>
                            <strong>{trim(draft.customsRate) || '—'}</strong>
                          </div>
                          <div>
                            <span className="kpi-label">Пошлина, ₽</span>
                            <strong>{money(cost.dutyRub)}</strong>
                          </div>
                          <div>
                            <span className="kpi-label">НДС, ₽</span>
                            <strong>{money(cost.vatRub)}</strong>
                          </div>
                        </div>
                      ) : (
                        <div className="customs-facts">
                          <div>
                            <span className="kpi-label">Пошлина сейчас</span>
                            <strong>{money(cost.dutyRub)} ₽</strong>
                          </div>
                          <div>
                            <span className="kpi-label">НДС сейчас</span>
                            <strong>{money(cost.vatRub)} ₽</strong>
                          </div>
                          <div>
                            <span className="kpi-label">Курс остатка</span>
                            <strong>{trim(draft.rate) || '—'}</strong>
                          </div>
                        </div>
                      )}

                      <p className="hint doc-inline-hint">
                        {cleared
                          ? 'Пошлина и НДС зафиксированы в рублях по курсу на дату растаможки и больше не пересчитываются. Строки партии изменить нельзя — сначала отмените растаможку.'
                          : 'Пока партия не растаможена, пошлина и НДС считаются в процентах от стоимости строки по курсу ЦБ на текущую дату. При растаможке они зафиксируются в рублях по курсу на выбранную дату — курс и суммы можно поправить вручную.'}
                      </p>
                    </fieldset>
                  ) : null}
                </section>

                <section className="acc">
                  <button
                    type="button"
                    className="acc-head"
                    data-testid="acc-cost"
                    aria-expanded={isOpen('cost')}
                    aria-label="Себестоимость"
                    onClick={() => toggleSection('cost')}
                  >
                    <span className="acc-chev">{isOpen('cost') ? '▾' : '▸'}</span>
                    <span className="acc-title">Себестоимость</span>
                    <span className="spacer" />
                    <span className="acc-sum">как получилась сумма</span>
                  </button>
                  {isOpen('cost') ? (
                    <fieldset
                      className="doc-card acc-body receipt-edit"
                      disabled={!mayEdit}
                      id="panel-cost"
                      data-testid="panel-cost"
                    >
                      <div className="doc-card-head">
                        <h2 className="doc-card-title">Из чего сложилась себестоимость</h2>
                        <span className="doc-card-sub">все суммы в рублях</span>
                        <span className="spacer" />
                        <span className="doc-card-sub">
                          средний курс {formatRate(cost.averageRate)}
                        </span>
                      </div>

                      <div className="cost-summary">
                        <div className="cost-total">
                          <span className="kpi-label">Себестоимость партии</span>
                          <strong data-testid="cost-total">{money(cost.total)} ₽</strong>
                          <span className="doc-card-sub">
                            {draft.items.length} поз. · оплачено{' '}
                            {money(cost.invoice.paidCurrency + cost.risk.paidCurrency)} {currency}
                          </span>
                        </div>
                        <div className="cost-bars">
                          <div className="cost-bar" data-testid="cost-bar">
                            {partsTotal > 0 ? (
                              <>
                                {invoiceRub > 0 ? (
                                  <span
                                    style={{
                                      width: `${sharePct(invoiceRub)}%`,
                                      background: '#1f6feb',
                                    }}
                                    title={`Инвойс ${money(invoiceRub)} ₽`}
                                  />
                                ) : null}
                                {riskRub > 0 ? (
                                  <span
                                    style={{
                                      width: `${sharePct(riskRub)}%`,
                                      background: '#6941c6',
                                    }}
                                    title={`Risk ${money(riskRub)} ₽`}
                                  />
                                ) : null}
                                {cost.dutyRub > 0 ? (
                                  <span
                                    style={{
                                      width: `${sharePct(cost.dutyRub)}%`,
                                      background: '#0f766e',
                                    }}
                                    title={`Пошлина ${money(cost.dutyRub)} ₽`}
                                  />
                                ) : null}
                                {cost.vatRub > 0 ? (
                                  <span
                                    style={{
                                      width: `${sharePct(cost.vatRub)}%`,
                                      background: '#b45309',
                                    }}
                                    title={`НДС ${money(cost.vatRub)} ₽`}
                                  />
                                ) : null}
                                {cost.expensesRub > 0 ? (
                                  <span
                                    style={{
                                      width: `${sharePct(cost.expensesRub)}%`,
                                      background: '#98a2b3',
                                    }}
                                    title={`Расходы ${money(cost.expensesRub)} ₽`}
                                  />
                                ) : null}
                              </>
                            ) : null}
                          </div>
                          <div className="cost-legend">
                            <span className="cost-legend-item">
                              <i style={{ background: '#1f6feb' }} />
                              <span className="cost-legend-name">Инвойс</span>
                              <b>{money(invoiceRub)} ₽</b>
                              <small>{shareText(invoiceRub)} %</small>
                            </span>
                            <span className="cost-legend-item">
                              <i style={{ background: '#6941c6' }} />
                              <span className="cost-legend-name">Risk</span>
                              <b>{money(riskRub)} ₽</b>
                              <small>{shareText(riskRub)} %</small>
                            </span>
                            <span className="cost-legend-item">
                              <i style={{ background: '#0f766e' }} />
                              <span className="cost-legend-name">Пошлина</span>
                              <b>{money(cost.dutyRub)} ₽</b>
                              <small>{shareText(cost.dutyRub)} %</small>
                            </span>
                            <span className="cost-legend-item">
                              <i style={{ background: '#b45309' }} />
                              <span className="cost-legend-name">НДС</span>
                              <b>{money(cost.vatRub)} ₽</b>
                              <small>{shareText(cost.vatRub)} %</small>
                            </span>
                            <span className="cost-legend-item">
                              <i style={{ background: '#98a2b3' }} />
                              <span className="cost-legend-name">Расходы</span>
                              <b>{money(cost.expensesRub)} ₽</b>
                              <small>{shareText(cost.expensesRub)} %</small>
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="table-scroll">
                        <table className="cost-lines">
                          <thead>
                            <tr>
                              <th scope="col">Слагаемое</th>
                              <th scope="col">Как получилось</th>
                              <th scope="col" className="num">
                                Сумма, ₽
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            <tr>
                              <td>Инвойс</td>
                              <td className="muted">
                                {money(cost.invoice.total)} {currency} × курс{' '}
                                <span data-testid="receipt-effective">
                                  {formatRate(cost.invoice.rate)}
                                </span>
                              </td>
                              <td className="num" data-testid="receipt-invoice">
                                {money(invoiceRub)}
                              </td>
                            </tr>
                            {cost.risk.total > 0 ? (
                              <tr>
                                <td>Risk</td>
                                <td className="muted" data-testid="receipt-risk-total">
                                  {money(cost.risk.total)} {currency} × курс{' '}
                                  <span data-testid="receipt-risk-rate">
                                    {formatRate(cost.risk.rate)}
                                  </span>
                                </td>
                                <td className="num">{money(riskRub)}</td>
                              </tr>
                            ) : null}
                            <tr>
                              <td>Пошлина</td>
                              <td className="muted">
                                {cleared ? 'зафиксирована при растаможке' : 'проценты × курс ЦБ'}
                              </td>
                              <td className="num" data-testid="receipt-duty">
                                {money(cost.dutyRub)}
                              </td>
                            </tr>
                            <tr>
                              <td>НДС</td>
                              <td className="muted">
                                {cleared ? 'зафиксирован при растаможке' : 'проценты × курс ЦБ'}
                              </td>
                              <td className="num" data-testid="receipt-vat">
                                {money(cost.vatRub)}
                              </td>
                            </tr>
                            <tr>
                              <td>Общие расходы</td>
                              <td className="muted">
                                {draft.expenses.length === 0
                                  ? 'расходов нет'
                                  : `${draft.expenses.length} шт. — делятся между строками`}
                              </td>
                              <td className="num">{money(cost.expensesRub)}</td>
                            </tr>
                            <tr className="total-row">
                              <td colSpan={2}>Себестоимость</td>
                              <td className="num">{money(cost.total)}</td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </fieldset>
                  ) : null}
                </section>
              </div>
            </fieldset>

            <footer className="doc-footer">
              <div className="doc-footer-total">
                <span className="kpi-label">Себестоимость</span>
                <strong>{money(cost.total)} ₽</strong>
              </div>
              <span className="doc-footer-note">
                Средний курс {formatRate(cost.averageRate)} · оплачено {money(paidRub)} ₽
              </span>
              <span className="spacer" />
              <button type="button" onClick={closeDocument}>
                Закрыть
              </button>
              {mayEdit ? (
                <>
                  <button
                    type="submit"
                    className="primary"
                    // Пока открыто окно растаможки, карточку не сохраняем: сначала подтвердите её.
                    // И пока считается автокурс — иначе уйдёт старый курс.
                    disabled={
                      busy ||
                      locked ||
                      autoBusy ||
                      cost.limitInvoiceExceeded ||
                      cost.limitRiskExceeded
                    }
                  >
                    Сохранить
                  </button>
                  {draft.id ? (
                    <button
                      type="button"
                      className="mini"
                      disabled={busy || locked}
                      onClick={() => void remove()}
                    >
                      Удалить
                    </button>
                  ) : null}
                </>
              ) : null}
            </footer>

            {customs ? (
              <div className="modal-backdrop">
                <div
                  className="customs-box modal"
                  role="dialog"
                  aria-modal="true"
                  aria-label="Растаможка партии"
                  data-testid="customs-box"
                >
                  <h3 className="section-title">Растаможка: проверьте курс и суммы</h3>
                  <div className="toolbar">
                    <label className="field">
                      Дата растаможки
                      <input
                        type="date"
                        aria-label="Дата растаможки"
                        value={customs.date}
                        onChange={(event) => {
                          const day = event.target.value
                          setCustoms({ ...customs, date: day })
                          // Курс ЦБ на дату растаможки — сразу, без отдельного нажатия.
                          void loadCustomsRate(day)
                        }}
                      />
                    </label>
                    <label className="field">
                      Курс фиксации, ₽
                      <input
                        aria-label="Курс растаможки"
                        value={customs.rate}
                        onChange={(event) => changeCustomsRate(event.target.value)}
                      />
                    </label>
                    <label className="field">
                      Пошлина, ₽
                      <input
                        className="cell"
                        aria-label="Пошлина партии, ₽"
                        value={customs.duty}
                        onChange={(event) => setCustoms({ ...customs, duty: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      НДС, ₽
                      <input
                        className="cell"
                        aria-label="НДС партии, ₽"
                        value={customs.vat}
                        onChange={(event) => setCustoms({ ...customs, vat: event.target.value })}
                      />
                    </label>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void loadCustomsRate(customs.date)}
                      data-testid="customs-rate"
                    >
                      Курс ЦБ на дату
                    </button>
                  </div>
                  {customs.hint ? (
                    <p className="hint" data-testid="customs-rate-hint">
                      {customs.hint}
                    </p>
                  ) : (
                    <p className="hint">Курс и суммы можно исправить до подтверждения.</p>
                  )}
                  <p className="hint" data-testid="customs-total">
                    Итог: пошлина{' '}
                    <strong data-testid="customs-duty-total">
                      {formatMoney(customs.duty || '0')} ₽
                    </strong>{' '}
                    · НДС{' '}
                    <strong data-testid="customs-vat-total">
                      {formatMoney(customs.vat || '0')} ₽
                    </strong>{' '}
                    · всего{' '}
                    <strong data-testid="customs-sum">
                      {formatMoney(String(number(customs.duty) + number(customs.vat)))} ₽
                    </strong>
                  </p>
                  <p className="hint">
                    Итог распределится по строкам пропорционально их пошлине: сумма строк в точности
                    равна введённой. После подтверждения проценты в строках заменятся этими рублями.
                  </p>
                  <div className="toolbar">
                    <button
                      type="button"
                      className="primary"
                      data-testid="customs-confirm"
                      disabled={busy || number(customs.rate) <= 0}
                      onClick={() => void submitCustoms()}
                    >
                      Подтвердить растаможку
                    </button>
                    <button type="button" disabled={busy} onClick={() => setCustoms(null)}>
                      Отмена
                    </button>
                  </div>
                </div>
              </div>
            ) : null}
          </form>
        </div>
      </div>
    </section>
  )
}

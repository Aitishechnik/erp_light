/**
 * Живой расчёт себестоимости поступления.
 *
 * Повторяет `backend/app/services/cost.py`, включая порядок округления:
 * деньги — до копейки ROUND_HALF_UP, курс — до шести знаков, валютная строка
 * округляется до налогов, общие расходы делятся в копейках с раздачей остатка.
 * Арифметика — точные десятичные дроби на BigInt, без промежуточного float.
 */

export type CostCategory = 'invoice' | 'risk'

export type CostItem = {
  key: string
  quantity: string
  price: string
  duty: string
  vat: string
  risk: string
  dutyRub?: string
  vatRub?: string
}

export type CostPayment = {
  amount: string
  rate: string
  category: CostCategory
  date: string
}

export type CostExpense = {
  currency: string
  amount: string
}

export type ReceiptCostDraft = {
  currency: string
  rate: string
  customsDate: string
  items: CostItem[]
  payments: CostPayment[]
  expenses: CostExpense[]
}

/** Итог по одной категории валютного долга: инвойс или Risk. */
export type CategoryTotals = {
  total: number
  paidCurrency: number
  paidRub: number
  remaining: number
  rate: number
  plannedCurrency: number
  plannedRub: number
}

export type LiveCost = {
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

/** Точная дробь num / den; den всегда положителен. */
type Fraction = { num: bigint; den: bigint }

const ZERO: Fraction = { num: 0n, den: 1n }
const ONE: Fraction = { num: 1n, den: 1n }
const HUNDRED: Fraction = { num: 100n, den: 1n }
const SCALE_MONEY = 2
const SCALE_RATE = 6
const RATE_ONE = 1_000_000n

function abs(value: bigint): bigint {
  return value < 0n ? -value : value
}

function gcd(left: bigint, right: bigint): bigint {
  let a = abs(left)
  let b = abs(right)
  while (b !== 0n) {
    const rest = a % b
    a = b
    b = rest
  }
  return a || 1n
}

function fractionOf(num: bigint, den = 1n): Fraction {
  if (den === 0n) return ZERO
  const sign = den < 0n ? -1n : 1n
  const divisor = gcd(num, den)
  return { num: (num / divisor) * sign, den: abs(den / divisor) }
}

/** Десятичная строка (в том числе с запятой и экспонентой) → точная дробь. */
function decimal(value: string | number | null | undefined): Fraction {
  if (value === null || value === undefined) return ZERO
  const text =
    typeof value === 'number'
      ? Number.isFinite(value)
        ? value.toString()
        : ''
      : value.trim().replace(',', '.')
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text)
  if (!match) return ZERO
  const whole = match[2] ?? '0'
  const digits = whole + (match[3] ?? '')
  const exponent = Number(match[4] ?? '0')
  if (!Number.isSafeInteger(exponent)) return ZERO
  const shift = exponent - (match[3] ?? '').length
  // Поля формы ограничены суммами/курсами; огромная экспонента не должна
  // выделять гигантский BigInt при каждом нажатии клавиши.
  if (Math.abs(shift) > 100) return ZERO
  const magnitude = BigInt(digits || '0')
  const signed = match[1] === '-' ? -magnitude : magnitude
  if (shift >= 0) return fractionOf(signed * 10n ** BigInt(shift))
  return fractionOf(signed, 10n ** BigInt(-shift))
}

function add(left: Fraction, right: Fraction): Fraction {
  return fractionOf(left.num * right.den + right.num * left.den, left.den * right.den)
}

function subtract(left: Fraction, right: Fraction): Fraction {
  return fractionOf(left.num * right.den - right.num * left.den, left.den * right.den)
}

function multiply(left: Fraction, right: Fraction): Fraction {
  return fractionOf(left.num * right.num, left.den * right.den)
}

function divide(left: Fraction, right: Fraction): Fraction {
  if (right.num === 0n) return ZERO
  return fractionOf(left.num * right.den, left.den * right.num)
}

function greater(left: Fraction, right: Fraction): boolean {
  return left.num * right.den > right.num * left.den
}

function positiveOrZero(value: Fraction): Fraction {
  return value.num > 0n ? value : ZERO
}

function intFraction(value: bigint): Fraction {
  return fractionOf(value)
}

function amountFromCents(cents: bigint): Fraction {
  return fractionOf(cents, 100n)
}

/** ROUND_HALF_UP (как Decimal): ties away from zero. Возвращает целое value × 10^scale. */
function roundScaled(value: Fraction, scale: number): bigint {
  const factor = 10n ** BigInt(scale)
  const numerator = value.num * factor
  const magnitude = abs(numerator)
  const whole = magnitude / value.den
  const rest = magnitude % value.den
  const rounded = whole + (rest * 2n >= value.den ? 1n : 0n)
  return numerator < 0n ? -rounded : rounded
}

function toCents(value: Fraction): bigint {
  return roundScaled(value, SCALE_MONEY)
}

function rubFromCents(cents: bigint): number {
  return Number(cents) / 100
}

/** Деньги до копейки (HALF_UP), как q2 в backend cost.py. */
export function roundMoney(value: string | number): number {
  return rubFromCents(toCents(decimal(value)))
}

/** Курс до шести знаков (HALF_UP), как q6 в backend cost.py. */
export function roundRate(value: string | number): number {
  return Number(roundScaled(decimal(value), SCALE_RATE)) / 1_000_000
}

/**
 * Раскладка рублёвого итога пропорционально весам в копейках.
 * Остаток от деления уходит первым строкам с наибольшей дробной частью,
 * при равных долях — более ранним (stable order, как в Python sorted).
 */
function splitCents(totalCents: bigint, weights: bigint[]): bigint[] {
  if (weights.length === 0) return []
  let positive = weights.map((weight) => (weight > 0n ? weight : 0n))
  let base = positive.reduce((sum, weight) => sum + weight, 0n)
  if (base <= 0n) {
    positive = weights.map(() => 1n)
    base = BigInt(weights.length)
  }
  const exact = positive.map((weight) => totalCents * weight)
  const whole = exact.map((value) => value / base)
  const remainder = exact.map((value, index) => value - (whole[index] ?? 0n) * base)
  const order = remainder
    .map((_, index) => index)
    .sort((left, right) => {
      const diff = (remainder[right] ?? 0n) - (remainder[left] ?? 0n)
      return diff > 0n ? 1 : diff < 0n ? -1 : left - right
    })
  const rest = totalCents - whole.reduce((sum, value) => sum + value, 0n)
  if (rest > 0n) {
    const count = Number(rest)
    for (let index = 0; index < count; index += 1) {
      const target = order[index % order.length]
      if (target !== undefined) whole[target] = (whole[target] ?? 0n) + 1n
    }
  }
  return whole
}

/** Публичный вектор той же раскладки, что split_fixed_rub в backend cost.py. */
export function splitFixedRub(
  total: string | number,
  weights: readonly (string | number)[],
): number[] {
  return splitCents(
    toCents(decimal(total)),
    weights.map((weight) => toCents(decimal(weight))),
  ).map(rubFromCents)
}

type RawCategory = {
  paidCurrency: Fraction
  paidRub: Fraction
  plannedCurrency: Fraction
  plannedRub: Fraction
}

function paymentsByCategory(
  rows: readonly CostPayment[],
  category: CostCategory,
  today: string,
): RawCategory {
  let paidCurrency = ZERO
  let paidRub = ZERO
  let plannedCurrency = ZERO
  let plannedRub = ZERO
  for (const row of rows) {
    if (row.category !== category) continue
    const amount = decimal(row.amount)
    const rub = multiply(amount, decimal(row.rate))
    if (row.date && row.date <= today) {
      paidCurrency = add(paidCurrency, amount)
      paidRub = add(paidRub, rub)
    } else {
      plannedCurrency = add(plannedCurrency, amount)
      plannedRub = add(plannedRub, rub)
    }
  }
  return { paidCurrency, paidRub, plannedCurrency, plannedRub }
}

type CategoryResult = { totals: CategoryTotals; rateScaled6: bigint; exceeded: boolean }

/**
 * Курс категории: платежи по своим курсам + остаток по курсу ЦБ.
 * Как `_category` в cost.py: курс считается по точным суммам платежей,
 * а в поля интерфейса суммы отдаются уже округлёнными до копейки.
 */
function categoryTotals(
  totalCents: bigint,
  raw: RawCategory,
  cbrRate: Fraction,
): CategoryResult {
  const total = amountFromCents(totalCents)
  const remaining = positiveOrZero(subtract(total, raw.paidCurrency))
  const exactRate =
    totalCents > 0n ? divide(add(raw.paidRub, multiply(remaining, cbrRate)), total) : ZERO
  const rateScaled6 = roundScaled(exactRate, SCALE_RATE)
  const totals: CategoryTotals = {
    total: rubFromCents(totalCents),
    paidCurrency: rubFromCents(toCents(raw.paidCurrency)),
    paidRub: rubFromCents(toCents(raw.paidRub)),
    remaining: rubFromCents(toCents(remaining)),
    rate: Number(rateScaled6) / 1_000_000,
    plannedCurrency: rubFromCents(toCents(raw.plannedCurrency)),
    plannedRub: rubFromCents(toCents(raw.plannedRub)),
  }
  const payments = add(raw.paidCurrency, raw.plannedCurrency)
  return { totals, rateScaled6, exceeded: greater(payments, total) }
}

type ParsedItem = {
  key: string
  invoiceCents: bigint
  riskCents: bigint
  dutyCents: bigint
  vatCents: bigint
  quantity: Fraction
  dutyRub: string
  vatRub: string
}

function parseItem(item: CostItem): ParsedItem {
  const quantity = decimal(item.quantity)
  const price = decimal(item.price)
  const invoiceCents = toCents(multiply(price, quantity))
  const riskCents = toCents(multiply(decimal(item.risk), quantity))
  // Налоговая база — уже округлённая валютная стоимость строки, как в cost.py.
  const dutyCents = roundScaled(
    divide(multiply(intFraction(invoiceCents), decimal(item.duty)), HUNDRED),
    0,
  )
  const vatCents = roundScaled(
    divide(multiply(intFraction(invoiceCents + dutyCents), decimal(item.vat)), HUNDRED),
    0,
  )
  return {
    key: item.key,
    invoiceCents,
    riskCents,
    dutyCents,
    vatCents,
    quantity,
    dutyRub: item.dutyRub ?? '',
    vatRub: item.vatRub ?? '',
  }
}

/** Цена в валюте по курсу категории: cents × rate6 / 10^6, затем q2. */
function applyRate(cents: bigint, rateScaled6: bigint): bigint {
  return roundScaled(fractionOf(cents * rateScaled6, RATE_ONE), 0)
}

/** Валюта строки по произвольному курсу (ЦБ, не обязательно 6 знаков), затем q2. */
function applyRateFraction(cents: bigint, rate: Fraction): bigint {
  return roundScaled(multiply(intFraction(cents), rate), 0)
}

export function calculateCustomsTotals(
  source: { items: readonly CostItem[] },
  rate: string | number,
): { duty: number; vat: number } {
  const rateValue = decimal(rate)
  let dutyCents = 0n
  let vatCents = 0n
  for (const item of source.items) {
    const parsed = parseItem(item)
    dutyCents += applyRateFraction(parsed.dutyCents, rateValue)
    vatCents += applyRateFraction(parsed.vatCents, rateValue)
  }
  return { duty: rubFromCents(dutyCents), vat: rubFromCents(vatCents) }
}

export function calculateLiveCost(
  draft: ReceiptCostDraft,
  usdRate: string | null,
  today: string,
): LiveCost {
  const currency = draft.currency.trim().toUpperCase()
  const requestedCbr = decimal(currency === 'RUB' ? '1' : draft.rate)
  // backend: cbr_rate = cbr_rate if cbr_rate > 0 else ONE.
  const cbrRate = requestedCbr.num > 0n ? requestedCbr : ONE
  const parsed = draft.items.map(parseItem)

  const invoiceTotalCents = parsed.reduce((sum, row) => sum + row.invoiceCents, 0n)
  const riskTotalCents = parsed.reduce((sum, row) => sum + row.riskCents, 0n)

  const invoiceRaw = paymentsByCategory(draft.payments, 'invoice', today)
  const riskRaw = paymentsByCategory(draft.payments, 'risk', today)
  const invoice = categoryTotals(invoiceTotalCents, invoiceRaw, cbrRate)
  const risk = categoryTotals(riskTotalCents, riskRaw, cbrRate)

  const expenseTotal = draft.expenses.reduce((sum, row) => {
    const amount = decimal(row.amount)
    if (row.currency.trim().toUpperCase() === 'USD') {
      return add(sum, multiply(amount, decimal(usdRate)))
    }
    return add(sum, amount)
  }, ZERO)
  const expensesCents = toCents(expenseTotal)
  const expenseShares = splitCents(
    expensesCents,
    parsed.map((row) => row.invoiceCents + row.riskCents),
  )

  const unit: Record<string, number> = {}
  const itemTotal: Record<string, number> = {}
  let dutyRubCents = 0n
  let vatRubCents = 0n
  let totalCents = 0n
  const cleared = draft.customsDate !== ''
  for (const [index, item] of parsed.entries()) {
    const expensesItem = expenseShares[index] ?? 0n
    let dutyItem: bigint
    let vatItem: bigint
    let rowTotal: bigint
    if (cleared) {
      // После растаможки налоги — фикс строки в рублях, курс их не меняет.
      dutyItem = toCents(decimal(item.dutyRub))
      vatItem = toCents(decimal(item.vatRub))
      rowTotal =
        applyRate(item.invoiceCents, invoice.rateScaled6) +
        dutyItem +
        vatItem +
        applyRate(item.riskCents, risk.rateScaled6) +
        expensesItem
    } else {
      // До растаможки налоги — по курсу ЦБ, товар/Risk — по своим курсам.
      dutyItem = applyRateFraction(item.dutyCents, cbrRate)
      vatItem = applyRateFraction(item.vatCents, cbrRate)
      rowTotal =
        applyRate(item.invoiceCents, invoice.rateScaled6) +
        dutyItem +
        vatItem +
        applyRate(item.riskCents, risk.rateScaled6) +
        expensesItem
    }
    dutyRubCents += dutyItem
    vatRubCents += vatItem
    totalCents += rowTotal
    itemTotal[item.key] = rubFromCents(rowTotal)
    unit[item.key] =
      item.quantity.num === 0n
        ? 0
        : rubFromCents(roundScaled(divide(intFraction(rowTotal), item.quantity), 0))
  }

  const debtsCents = invoiceTotalCents + riskTotalCents
  const averageScaled6 =
    debtsCents > 0n
      ? roundScaled(
          fractionOf(
            invoice.rateScaled6 * invoiceTotalCents + risk.rateScaled6 * riskTotalCents,
            debtsCents * RATE_ONE,
          ),
          SCALE_RATE,
        )
      : 0n

  return {
    invoice: invoice.totals,
    risk: risk.totals,
    cbrRate: Number(cbrRate.num) / Number(cbrRate.den),
    averageRate: Number(averageScaled6) / 1_000_000,
    expensesRub: rubFromCents(expensesCents),
    dutyRub: rubFromCents(dutyRubCents),
    vatRub: rubFromCents(vatRubCents),
    unit,
    itemTotal,
    total: rubFromCents(totalCents),
    limitInvoiceExceeded: invoice.exceeded,
    limitRiskExceeded: risk.exceeded,
  }
}

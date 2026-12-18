import { describe, expect, it } from 'vitest'
import {
  calculateCustomsTotals,
  calculateLiveCost,
  roundMoney,
  splitFixedRub,
  type CostItem,
  type ReceiptCostDraft,
} from './receiptCost'

function item(overrides: Partial<CostItem> = {}): CostItem {
  return {
    key: 'i1',
    quantity: '1',
    price: '1',
    duty: '0',
    vat: '0',
    risk: '0',
    dutyRub: '',
    vatRub: '',
    ...overrides,
  }
}

function draft(overrides: Partial<ReceiptCostDraft> = {}): ReceiptCostDraft {
  return {
    currency: 'USD',
    rate: '90',
    customsDate: '',
    items: [item()],
    payments: [],
    expenses: [],
    ...overrides,
  }
}

describe('receiptCost — округление как backend cost.py', () => {
  it('roundMoney округляет половину копейки вверх (ROUND_HALF_UP)', () => {
    // Math.round(1.005 * 100) из-за float даёт 100 копеек вместо 101.
    expect(roundMoney('1.005')).toBe(1.01)
    expect(roundMoney('2.675')).toBe(2.68)
    expect(roundMoney('0.005')).toBe(0.01)
  })

  it('сначала округляет валютную строку до копейки, потом считает рубли', () => {
    // Вектор backend: 0.0050 $ × 1 → инвойс 0.01 $, а не 0.005 $.
    const cost = calculateLiveCost(
      draft({ items: [item({ price: '0.0050' })] }),
      null,
      '2026-12-18',
    )

    expect(cost.invoice.total).toBe(0.01)
    expect(cost.itemTotal.i1).toBe(0.9)
    expect(cost.unit.i1).toBe(0.9)
    expect(cost.total).toBe(0.9)
  })

  it('пошлина и НДС считаются от округлённого инвойса, тот же итог до и после растаможки', () => {
    const source = draft({
      rate: '90',
      items: [item({ price: '0.3333', duty: '5', vat: '22' })],
    })
    const before = calculateLiveCost(source, null, '2026-12-18')

    // Инвойс 0.33 $; пошлина 0.33 × 5 % = 0.0165 → 0.02 $;
    // НДС (0.33 + 0.02) × 22 % = 0.077 → 0.08 $.
    expect(before.invoice.total).toBe(0.33)
    expect(before.dutyRub).toBe(1.8)
    expect(before.vatRub).toBe(7.2)
    expect(before.total).toBe(38.7)
    expect(calculateCustomsTotals(source, '90')).toEqual({ duty: 1.8, vat: 7.2 })

    const [sourceItem] = source.items
    if (!sourceItem) throw new Error('в фикстуре нет строки')
    const after = calculateLiveCost(
      {
        ...source,
        customsDate: '2026-12-18',
        items: [{ ...sourceItem, dutyRub: '1.80', vatRub: '7.20' }],
      },
      null,
      '2026-12-18',
    )
    expect(after.dutyRub).toBe(1.8)
    expect(after.vatRub).toBe(7.2)
    expect(after.total).toBe(before.total)
  })

  it('общие расходы делятся в копейках, остаток не пропадает', () => {
    const cost = calculateLiveCost(
      draft({
        currency: 'RUB',
        rate: '1',
        items: [
          item({ key: 'a', price: '1' }),
          item({ key: 'b', price: '1' }),
          item({ key: 'c', price: '1' }),
        ],
        expenses: [{ currency: 'RUB', amount: '100.00' }],
      }),
      null,
      '2026-12-18',
    )

    // Доли 100 ₽ на три равные строки: 33.34 + 33.33 + 33.33, а не 33.33 × 3.
    expect(cost.expensesRub).toBe(100)
    expect([cost.itemTotal.a, cost.itemTotal.b, cost.itemTotal.c]).toEqual([34.34, 34.33, 34.33])
    expect(cost.total).toBe(103)
  })

  it('при нулевых весах расходы делятся поровну, а не остаются нераспределёнными', () => {
    const cost = calculateLiveCost(
      draft({
        currency: 'RUB',
        rate: '1',
        items: [item({ key: 'a', price: '0' }), item({ key: 'b', price: '0' })],
        expenses: [{ currency: 'RUB', amount: '10.00' }],
      }),
      null,
      '2026-12-18',
    )

    expect([cost.itemTotal.a, cost.itemTotal.b]).toEqual([5, 5])
    expect(cost.total).toBe(10)
  })

  it('splitFixedRub раздаёт остаток первым самым дробным долям', () => {
    expect(splitFixedRub('100.00', ['1', '1', '1'])).toEqual([33.34, 33.33, 33.33])
    expect(splitFixedRub('10.00', ['0', '0'])).toEqual([5, 5])
    expect(splitFixedRub('0.03', ['1', '1', '1', '1', '1'])).toEqual([0.01, 0.01, 0.01, 0, 0])
  })
})

import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  Country,
  Product,
  PurchasePlan,
  PurchasePlanItem,
  PurchasePlanPosition,
  PurchasePlanSignal,
  PurchasePlanTemplate,
  PurchasePlanTemplateSummary,
  SessionUser,
} from './api'
import { mockApi } from './apiMock'
import { PurchasePlanPage } from './PurchasePlanPage'
import { PERMISSIONS } from './testPermissions'

const YEAR = new Date().getFullYear()

const DIRECTOR: SessionUser = {
  id: 'pd-1',
  login: 'purchase',
  full_name: 'Пётр Закупщиков',
  role: 'purchase_director',
  role_title: 'Директор по закупкам',
  permissions: PERMISSIONS['purchase_director'],
}

const EXECUTIVE: SessionUser = {
  id: 'ed-1',
  login: 'executive',
  full_name: 'Ольга Директорова',
  role: 'executive_director',
  role_title: 'Исполнительный директор',
  permissions: PERMISSIONS['executive_director'],
}

const PRODUCTS: Product[] = [
  {
    id: 'raw-1',
    code: 'RAW-1',
    name: 'Орех грецкий, вес',
    kind: 'raw',
    unit: 'кг',
    source: '1c',
    is_active: true,
  },
  {
    id: 'raw-2',
    code: 'RAW-2',
    name: 'Кокосовая стружка',
    kind: 'raw',
    unit: 'кг',
    source: '1c',
    is_active: true,
  },
]

const COUNTRIES: Country[] = [
  { id: 'th-1', name: 'Таиланд', delivery_days: 90, is_active: true, source: 'manual' },
  { id: 'cn-1', name: 'Китай', delivery_days: 65, is_active: true, source: 'manual' },
]

const POSITION: PurchasePlanPosition = {
  product_id: 'fin-1',
  code: 'FIN-1',
  name: 'Смесь ореховая, 100 гр',
  unit: 'шт',
  total: '300.000',
  months: [
    { month: 1, quantity: '100.000' },
    { month: 2, quantity: '200.000' },
  ],
  decomposed: true,
  status: 'ok',
  changed: false,
}

const TEMPLATE_SUMMARY: PurchasePlanTemplateSummary = {
  version: 1,
  created_at: '2026-12-19T10:00:00Z',
  created_by_name: 'Директор по закупкам (демо)',
  row_count: 2,
  alternative_count: 1,
}

const TEMPLATE: PurchasePlanTemplate = {
  id: 'template-1',
  sales_product_id: 'fin-1',
  active_version: {
    id: 'template-version-2',
    version: 2,
    created_at: '2026-12-20T11:00:00Z',
    created_by_name: 'Директор по закупкам (демо)',
    source_plan_id: 'plan-1',
    source_plan_year: YEAR,
    items: [
      {
        id: 'template-main',
        alternative_of_id: null,
        product_id: 'raw-1',
        product_code: 'RAW-1',
        product_name: 'Орех грецкий, вес',
        product_unit: 'кг',
        product_kind: 'raw',
        product_is_active: true,
        country_id: 'th-1',
        country_name: 'Таиланд',
        country_is_active: true,
        norm: '0.4321',
      },
      {
        id: 'template-alt',
        alternative_of_id: 'template-main',
        product_id: 'raw-2',
        product_code: 'RAW-2',
        product_name: 'Кокосовая стружка',
        product_unit: 'кг',
        product_kind: 'raw',
        product_is_active: true,
        country_id: 'cn-1',
        country_name: 'Китай',
        country_is_active: true,
        norm: '0.2500',
      },
    ],
  },
  history: [
    {
      id: 'template-version-2',
      version: 2,
      created_at: '2026-12-20T11:00:00Z',
      created_by_name: 'Директор по закупкам (демо)',
      source_plan_id: 'plan-1',
      source_plan_year: YEAR,
      items: [
        {
          id: 'template-main',
          alternative_of_id: null,
          product_id: 'raw-1',
          product_code: 'RAW-1',
          product_name: 'Орех грецкий, вес',
          product_unit: 'кг',
          product_kind: 'raw',
          product_is_active: true,
          country_id: 'th-1',
          country_name: 'Таиланд',
          country_is_active: true,
          norm: '0.4321',
        },
        {
          id: 'template-alt',
          alternative_of_id: 'template-main',
          product_id: 'raw-2',
          product_code: 'RAW-2',
          product_name: 'Кокосовая стружка',
          product_unit: 'кг',
          product_kind: 'raw',
          product_is_active: true,
          country_id: 'cn-1',
          country_name: 'Китай',
          country_is_active: true,
          norm: '0.2500',
        },
      ],
    },
    {
      id: 'template-version-1',
      version: 1,
      created_at: '2026-12-19T10:00:00Z',
      created_by_name: 'Директор по закупкам (демо)',
      source_plan_id: 'plan-0',
      source_plan_year: YEAR - 1,
      items: [
        {
          id: 'old-main',
          alternative_of_id: null,
          product_id: 'raw-1',
          product_code: 'RAW-1',
          product_name: 'Орех грецкий, вес',
          product_unit: 'кг',
          product_kind: 'raw',
          product_is_active: true,
          country_id: 'th-1',
          country_name: 'Таиланд',
          country_is_active: true,
          norm: '0.1234',
        },
      ],
    },
  ],
}

function plan(overrides: Partial<PurchasePlan> = {}): PurchasePlan {
  return {
    id: 'plan-1',
    year: YEAR,
    status: 'draft',
    status_title: 'Черновик',
    created_by_name: 'Директор по закупкам',
    approved_by_name: null,
    approved_at: null,
    notes: null,
    created_at: '2026-10-21T10:00:00Z',
    updated_at: '2026-10-21T10:00:00Z',
    editable_months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    source: {
      state: 'ok',
      title: 'План продаж не менялся с момента составления плана закупок',
      annual_status_title: 'Финально согласован',
      annual_approved_at: '2026-10-21T18:00:00Z',
      snapshot_at: '2026-10-21T18:10:00Z',
      acknowledged_at: '2026-10-21T18:10:00Z',
      changes: [],
      history: [],
      revision_requested_at: null,
      revision_requested_by_name: null,
    },
    positions: [POSITION],
    items: [
      {
        id: 'item-1',
        alternative_of_id: null,
        sales_product_id: 'fin-1',
        sales_product_name: 'Смесь ореховая',
        product_id: 'raw-1',
        product_code: 'RAW-1',
        product_name: 'Орех грецкий, вес',
        product_kind: 'raw',
        unit: 'кг',
        country_id: 'th-1',
        country_name: 'Таиланд',
        delivery_days: 90,
        quantity: '30.000',
        norm: '0.1',
        price_rub: '500.00',
        notes: null,
        fact_quantity: '10.000',
        fact_share: '33.3',
        fact_months: [{ month: 1, quantity: '10.000' }],
        used_quantity: '0',
        used_months: [],
        carry_forward: '0',
        schedule: [
          {
            month: 1,
            quantity: '10.000',
            covered: '10.000',
            remaining: '0',
            carry: '0',
            share: '100.0',
            order_year: YEAR - 1,
            order_month: 10,
            overdue: false,
          },
          {
            month: 2,
            quantity: '20.000',
            covered: '0',
            remaining: '20.000',
            carry: '0',
            share: '0.0',
            order_year: YEAR - 1,
            order_month: 11,
            overdue: false,
          },
        ],
      },
    ],
    ...overrides,
  }
}

function planItem(overrides: Partial<PurchasePlanItem> = {}): PurchasePlanItem {
  const [first] = plan().items
  if (!first) throw new Error('в фикстуре нет строки плана')
  return { ...first, ...overrides }
}

function routes(
  planBody: PurchasePlan[] = [plan()],
  extra: Record<string, { status?: number; body?: unknown }> = {},
) {
  // Метод-специфичные маршруты идут раньше общего списка, иначе PUT/approve
  // перехватит маршрут «/api/v1/purchase-plans» без метода.
  return {
    ...extra,
    '/api/v1/products': { body: PRODUCTS },
    '/api/v1/countries': { body: COUNTRIES },
    '/api/v1/purchase-plans': { body: planBody },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function calls(): string[] {
  const mock = fetch as unknown as { mock: { calls: unknown[][] } }
  return mock.mock.calls.map((call) => String(call[0]))
}

function bodies(): string[] {
  const mock = fetch as unknown as { mock: { calls: unknown[][] } }
  return mock.mock.calls.map((call) => JSON.stringify(call[1] ?? {}))
}

function postBodies(): string[] {
  const mock = fetch as unknown as { mock: { calls: [string, RequestInit?][] } }
  return mock.mock.calls
    .filter(([, init]) => init?.method === 'POST')
    .map(([, init]) => String(init?.body ?? ''))
}

function putBodies(): string[] {
  const mock = fetch as unknown as { mock: { calls: [string, RequestInit?][] } }
  return mock.mock.calls
    .filter(([, init]) => init?.method === 'PUT')
    .map(([, init]) => String(init?.body ?? ''))
}

describe('PurchasePlanPage', () => {
  it('показывает потребность из плана продаж и сохраняет строку сырья', async () => {
    const user = userEvent.setup()
    mockApi(routes([plan()], { 'PUT /api/v1/purchase-plans/plan-1/items': { body: plan() } }))
    render(<PurchasePlanPage user={DIRECTOR} />)

    expect(await screen.findByTestId('purchase-status')).toHaveTextContent('Черновик')
    expect(screen.getByTestId('position-FIN-1')).toHaveTextContent('300')
    expect(screen.getByTestId('position-FIN-1')).toHaveTextContent('FIN-1 · Смесь ореховая')
    expect(screen.getByTestId('position-FIN-1')).toHaveTextContent('разложено')
    expect(await screen.findByTestId('quantity-item-1')).toHaveTextContent('30')
    expect(screen.getByTestId('purchase-plan-card')).toHaveTextContent(/15\s*000,00/)
    // Приход 10 кг из 30 виден по покрытию: январь закрыт.
    // График по умолчанию — одна строка «ближайший заказ», январь уже перекрыт приходом.
    const table = screen.getByTestId('purchase-table')
    expect(table).toHaveTextContent('Заказать 20 кг — срок 01.11.2025 прошёл')

    // Кнопка у позиции одна: раскрывает таблицу месяцев с заказом и фактом.
    expect(screen.getAllByRole('button', { name: 'Показать таблицей' })).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: 'Показать таблицей' }))
    const detail = await screen.findByTestId('schedule-table')
    expect(detail).toHaveTextContent('январь 2026')
    expect(detail).toHaveTextContent('Нужно, кг')
    expect(detail).toHaveTextContent('Перекрыто')
    expect(detail).toHaveTextContent('Докупить, кг')
    expect(detail).toHaveTextContent('100 %')
    // Кнопка в строке одна: после раскрытия она же называется «Скрыть таблицу».
    expect(screen.getByRole('button', { name: 'Скрыть таблицу' })).toBeInTheDocument()

    // Видов графика два: «кратко» и «кварталы»; вид «полосой» убран.
    expect(screen.queryByRole('button', { name: 'полосой' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'кварталы' }))
    expect(screen.getByTestId('schedule-quarters')).toHaveTextContent('I квартал 2026')
    expect(screen.queryByTestId('schedule-bars')).not.toBeInTheDocument()
    // В кварталах кнопка та же и там же — в строке сырья.
    expect(screen.getByRole('button', { name: 'Скрыть таблицу' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Добавить сырьё FIN-1' }))
    const rawField = screen.getByLabelText('Сырьё FIN-1 2')
    await user.click(rawField)
    await user.type(rawField, 'RAW-2')
    await user.click(await screen.findByRole('option', { name: /RAW-2/ }))
    await user.selectOptions(screen.getByLabelText('Страна FIN-1 2'), 'cn-1')
    await user.type(screen.getByLabelText('Коэффициент FIN-1 2'), '0,05')
    await user.type(screen.getByLabelText('Цена FIN-1 2'), '300.25')

    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => {
      expect(calls().some((url) => url.includes('/purchase-plans/plan-1/items'))).toBe(true)
    })
    const sent = putBodies().find((body) => body.includes('"items"'))
    expect(sent).toBeDefined()
    expect(sent).toContain('"sales_product_id":"fin-1"')
    expect(sent).toContain('"product_id":"raw-2"')
    expect(sent).toContain('"country_id":"cn-1"')
    expect(sent).toContain('"quantity":"15"')
    expect(sent).toContain('"norm":"0.05"')
    expect(sent).toContain('"price_rub":"300.25"')
    // Сохранённая строка уходит со своим id — ссылки поступлений не теряются.
    expect(sent).toContain('"id":"item-1"')
  })

  it('поиск сырья не теряет выбранное, пока не выбран другой вариант', async () => {
    const user = userEvent.setup()
    mockApi(routes())
    render(<PurchasePlanPage user={DIRECTOR} />)

    const field = await screen.findByLabelText('Сырьё FIN-1 1')
    await waitFor(() => expect(field).toHaveValue('RAW-1 · Орех грецкий, вес'))
    await user.click(field)
    await user.type(field, 'кокос')
    await user.tab()

    // Пока вариант не выбран, строка остаётся со своим сырьём.
    expect(field).toHaveValue('RAW-1 · Орех грецкий, вес')
  })

  it('коэффициент даёт количество, потребность и сумму строки', async () => {
    const user = userEvent.setup()
    mockApi(routes([plan()], { 'PUT /api/v1/purchase-plans/plan-1/items': { body: plan() } }))
    render(<PurchasePlanPage user={DIRECTOR} />)

    const coefficient = await screen.findByLabelText('Коэффициент FIN-1 1')
    await user.clear(coefficient)
    await user.type(coefficient, '1.5')

    // Итог позиции 300 × 1,5 = 450 кг. Количество не вводят руками.
    expect(await screen.findByTestId('quantity-item-1')).toHaveTextContent('450')
    expect(screen.queryByLabelText('Количество FIN-1 1')).not.toBeInTheDocument()
    // Сумма — цена × расчётное количество: 500 × 450.
    expect(screen.getByTestId('purchase-plan-card')).toHaveTextContent(/225\s*000,00/)
    // Детали — в раскрытии: потребность, покрытие и что докупить.
    await user.click(screen.getByRole('button', { name: 'Показать таблицей' }))
    expect(await screen.findByTestId('need-item-1')).toHaveTextContent('потребность 450')
    // План закупки равен потребности, поэтому «запас 0» не показываем.
    expect(screen.getByTestId('need-item-1')).not.toHaveTextContent('дефицит')

    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => {
      expect(putBodies().some((body) => body.includes('"norm":"1.5"'))).toBe(true)
    })
    const sent = putBodies().find((body) => body.includes('"items"'))
    expect(sent).toContain('"quantity":"450"')
  })

  it('покрытие считает потребность по норме, а не по годовому количеству', async () => {
    const user = userEvent.setup()
    mockApi(routes([plan({ items: [planItem({ fact_months: [] })] })]))
    render(<PurchasePlanPage user={DIRECTOR} />)

    const coefficient = await screen.findByLabelText('Коэффициент FIN-1 1')
    await user.clear(coefficient)
    await user.type(coefficient, '1.5')
    await user.click(screen.getByRole('button', { name: 'Показать таблицей' }))
    const detail = await screen.findByTestId('schedule-table')
    // Потребность месяца по норме: январь 100 × 1,5 = 150, февраль 200 × 1,5 = 300.
    // Раньше покрытие считалось от годового количества (30) и давало 10 и 20.
    expect(detail).toHaveTextContent('Докупить, кг')
    expect(detail).toHaveTextContent('январь 2026')
    expect(detail).toHaveTextContent('150')
    expect(detail).toHaveTextContent('300')
  })

  it('закрытый месяц считает потребность по факту и показывает остаток', async () => {
    mockApi(
      routes([
        plan({
          closed_months: [1],
          positions: [{ ...POSITION, fact_months: [{ month: 1, quantity: '80.000' }] }],
          items: [
            planItem({
              norm: '1.5',
              quantity: '450.000',
              fact_months: [],
              carryover: '30.000',
              carryover_month: 1,
            }),
          ],
        }),
      ]),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    // Январь по факту: 80 × 1,5 = 120; февраль по плану: 200 × 1,5 = 300.
    await screen.findByTestId('purchase-row-item-1')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Показать таблицей' }))
    expect(await screen.findByTestId('need-item-1')).toHaveTextContent('потребность 420')
    const rest = screen.getByTestId('carryover-item-1')
    expect(rest).toHaveTextContent('остаток после янв')
    expect(rest).toHaveTextContent('30')
  })

  it('без коэффициента количество не считается и строку не сохранить', async () => {
    const user = userEvent.setup()
    const baseItem = plan().items[0]
    if (!baseItem) throw new Error('в плане нет строки')
    mockApi(routes([plan({ items: [{ ...baseItem, norm: null }] })]))
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-row-item-1')
    expect(screen.queryByTestId('need-item-1')).toBeNull()
    expect(screen.getByTestId('purchase-row-item-1')).toHaveTextContent('коэффициент не задан')
    expect(screen.getByTestId('quantity-item-1')).toHaveTextContent('—')

    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('укажите коэффициент')
    expect(putBodies()).toHaveLength(0)
  })

  it('показывает историю изменений: было → стало', async () => {
    const user = userEvent.setup()
    const signal: PurchasePlanSignal = {
      id: 'sig-1',
      created_at: '2026-11-05T10:30:00Z',
      month: 3,
      reason: 'перевыполнение плана продаж за март 2026',
      actor_name: 'Коммерческий директор (демо)',
      lines: [
        {
          sales_product: 'Смесь ореховая',
          product: 'Орех грецкий, вес',
          unit: 'кг',
          norm: '1.5000',
          plan_units: '100.000',
          fact_units: '150.000',
          units_delta: '50.000',
          was_kg: '150.000',
          now_kg: '225.000',
          delta_kg: '75.000',
          alternative: false,
        },
      ],
    }
    mockApi(routes([plan({ signals: [signal] })]))
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-table')
    await user.click(screen.getByTestId('view-history'))
    expect(screen.getByTestId('history-view')).toHaveTextContent('История изменений на')
    const block = await screen.findByTestId('signal-history')
    // Новое изменение раскрывается эффектом после загрузки плана.
    await waitFor(() => expect(block).toHaveTextContent('150,000'))
    expect(block).toHaveTextContent('перевыполнение плана продаж за март 2026')
    expect(block).toHaveTextContent('225,000')
    expect(block).toHaveTextContent('+75,000')
    expect(block).toHaveTextContent('100,000 → 150,000')
  })

  it('несколько изменений — лента с раскрытием и «свернуть все»', async () => {
    const user = userEvent.setup()
    const line: PurchasePlanSignal['lines'][number] = {
      sales_product: 'Смесь ореховая',
      product: 'Орех грецкий, вес',
      unit: 'кг',
      norm: '1.5000',
      plan_units: '100.000',
      fact_units: '150.000',
      units_delta: '50.000',
      was_kg: '150.000',
      now_kg: '225.000',
      delta_kg: '75.000',
      alternative: false,
    }
    const signals: PurchasePlanSignal[] = [
      {
        id: 'sig-2',
        created_at: '2026-11-05T10:30:00Z',
        month: 3,
        reason: 'перевыполнение плана продаж за март 2026',
        actor_name: 'Коммерческий директор',
        lines: [line],
      },
      {
        id: 'sig-1',
        created_at: '2026-10-05T10:30:00Z',
        month: 2,
        reason: 'перевыполнение плана продаж за февраль 2026',
        actor_name: 'Коммерческий директор',
        lines: [line],
      },
    ]
    mockApi(routes([plan({ signals })]))
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-table')
    await user.click(screen.getByTestId('view-history'))
    await screen.findByTestId('signal-history')
    expect(screen.getByTestId('signal-count')).toHaveTextContent('Изменений: 2')
    // Новое раскрыто, старое свёрнуто (раскрытие ставит эффект после загрузки).
    await waitFor(() =>
      expect(screen.getByTestId('signal-toggle-sig-2')).toHaveAttribute('aria-expanded', 'true'),
    )
    expect(screen.getByTestId('signal-toggle-sig-1')).toHaveAttribute('aria-expanded', 'false')

    await user.click(screen.getByTestId('signal-toggle-sig-1'))
    expect(screen.getByTestId('signal-toggle-sig-1')).toHaveAttribute('aria-expanded', 'true')

    await user.click(screen.getByRole('button', { name: 'Свернуть все' }))
    expect(screen.getByTestId('signal-toggle-sig-2')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('signal-toggle-sig-1')).toHaveAttribute('aria-expanded', 'false')
  })

  it('история изменений — отдельный вид с пустым состоянием', async () => {
    const user = userEvent.setup()
    mockApi(routes([plan()]))
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-table')
    await user.click(screen.getByTestId('view-history'))
    expect(screen.getByTestId('history-view')).toBeInTheDocument()
    expect(screen.getByTestId('history-empty')).toHaveTextContent('Изменений пока нет')
    expect(screen.queryByTestId('purchase-table')).toBeNull()
    expect(screen.getByText(/История изменений плана:/)).toBeInTheDocument()

    await user.click(screen.getByTestId('view-plan'))
    expect(screen.getByTestId('purchase-table')).toBeInTheDocument()
  })

  it('приход перекрывает следующие месяцы и не даёт больше 100 %', async () => {
    mockApi(
      routes([
        plan({
          items: [
            planItem({
              fact_months: [{ month: 1, quantity: '25.000' }],
            }),
          ],
        }),
      ]),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-row-item-1')
    const table = screen.getByTestId('purchase-table')
    // Январь закрыт полностью, остаток 15 кг пошёл на февраль: докупить 5 кг.
    expect(table).toHaveTextContent('Заказать 5 кг — срок 01.11.2025 прошёл')

    await userEvent.setup().click(screen.getByRole('button', { name: 'Показать таблицей' }))
    const detail = await screen.findByTestId('schedule-table')
    // Январь перекрыт полностью (100 %), февраль — на 15 из 20 кг: докупить 5.
    expect(detail).toHaveTextContent('январь 2026')
    expect(detail).toHaveTextContent('100 %')
    expect(detail).toHaveTextContent('75 %')

    // Та же кнопка скрывает таблицу: отдельной «Скрыть график» больше нет.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Скрыть таблицу' }))
    expect(screen.queryByTestId('schedule-table')).not.toBeInTheDocument()
  })

  it('таблица раскрывается у выбранной позиции и не трогает соседние', async () => {
    const user = userEvent.setup()
    mockApi(
      routes([
        plan({
          items: [
            planItem(),
            planItem({
              id: 'item-2',
              product_id: 'raw-2',
              product_code: 'RAW-2',
              product_name: 'Кокосовая стружка',
            }),
          ],
        }),
      ]),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-row-item-1')
    const toggles = screen.getAllByRole('button', { name: 'Показать таблицей' })
    expect(toggles).toHaveLength(2)

    const [firstToggle] = toggles
    if (!firstToggle) throw new Error('нет кнопки таблицы у первой позиции')
    await user.click(firstToggle)
    expect(screen.getAllByTestId('schedule-table')).toHaveLength(1)
    // Таблица идёт сразу за своей строкой, а не в конце позиции.
    expect(screen.getByTestId('purchase-row-item-1').nextElementSibling).toContainElement(
      screen.getByTestId('schedule-table'),
    )
    expect(screen.getAllByRole('button', { name: 'Скрыть таблицу' })).toHaveLength(1)
    // У второй позиции кнопка по-прежнему «Показать таблицей» — своя на строку.
    expect(screen.getAllByRole('button', { name: 'Показать таблицей' })).toHaveLength(1)
  })

  it('когда потребность закрыта целиком, показывает перенос излишка на следующий год', async () => {
    mockApi(
      routes([
        plan({
          items: [
            planItem({
              fact_months: [{ month: 1, quantity: '42.000' }],
              carry_forward: '12.000',
            }),
          ],
        }),
      ]),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-row-item-1')
    const table = screen.getByTestId('purchase-table')
    expect(screen.getByTestId('quantity-item-1')).toHaveTextContent('30')
    expect(table).toHaveTextContent('Потребность закрыта')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Показать таблицей' }))
    expect(await screen.findByTestId('need-item-1')).toHaveTextContent('излишек 12')
  })

  it('одно сырьё на две позиции: приход считаем общим котлом', async () => {
    mockApi(
      routes([
        plan({
          positions: [
            POSITION,
            {
              ...POSITION,
              product_id: 'fin-2',
              code: 'FIN-2',
              name: 'Финики',
              total: '50.000',
              months: [{ month: 1, quantity: '50.000' }],
            },
          ],
          items: [
            planItem({
              fact_quantity: '40.000',
              fact_months: [{ month: 1, quantity: '40.000' }],
            }),
            planItem({
              id: 'item-2',
              sales_product_id: 'fin-2',
              sales_product_name: 'Финики',
              norm: '0.3',
              fact_quantity: '0',
              fact_months: [],
            }),
          ],
        }),
      ]),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    // Приход связан только с первой строкой, но считается общим по сырью.
    await screen.findByTestId('purchase-row-item-1')
    const table = screen.getByTestId('purchase-table')
    expect(table).toHaveTextContent('Заказать 5 кг — срок 01.11.2025 прошёл')
    for (const toggle of screen.getAllByRole('button', { name: 'Показать таблицей' })) {
      await userEvent.setup().click(toggle)
    }
    expect(screen.getAllByTestId('schedule-group')).toHaveLength(2)
    // Нужно 45 кг, пришло 40: обе строки закрыты пропорционально, докупить 5.
    expect(table).toHaveTextContent('перекрыто 40 из 45 кг (88,9 %)')
    expect(table).toHaveTextContent('докупить 5 кг')
  })

  it('излишек одной позиции закрывает потребность другой позиции', async () => {
    const january: PurchasePlanPosition = {
      ...POSITION,
      total: '100.000',
      months: [{ month: 1, quantity: '100.000' }],
    }
    const february: PurchasePlanPosition = {
      ...POSITION,
      product_id: 'fin-2',
      code: 'FIN-2',
      name: 'Финики',
      total: '100.000',
      months: [{ month: 2, quantity: '100.000' }],
    }
    mockApi(
      routes([
        plan({
          positions: [january, february],
          items: [
            planItem({
              id: 'item-1',
              fact_quantity: '20.000',
              fact_months: [{ month: 1, quantity: '20.000' }],
            }),
            planItem({
              id: 'item-2',
              sales_product_id: 'fin-2',
              sales_product_name: 'Финики',
              fact_quantity: '0',
              fact_months: [],
            }),
          ],
        }),
      ]),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-row-item-1')
    const table = screen.getByTestId('purchase-table')
    // Январский приход закрыл январь и оставил 10 кг на февраль второй позиции.
    for (const toggle of screen.getAllByRole('button', { name: 'Показать таблицей' })) {
      await userEvent.setup().click(toggle)
    }
    expect(screen.getAllByTestId('schedule-group')).toHaveLength(2)
    expect(table).toHaveTextContent('перекрыто 20 из 20')
    expect(table).not.toHaveTextContent('докупить')
  })

  it('приход в месяц без потребности закрывает следующий месяц', async () => {
    const user = userEvent.setup()
    const position: PurchasePlanPosition = {
      ...POSITION,
      total: '300.000',
      months: [
        { month: 1, quantity: '100.000' },
        { month: 3, quantity: '200.000' },
      ],
    }
    mockApi(
      routes([
        plan({
          positions: [position],
          items: [
            planItem({
              fact_quantity: '15.000',
              fact_months: [{ month: 2, quantity: '15.000' }],
            }),
          ],
        }),
      ]),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-row-item-1')
    await user.click(screen.getByRole('button', { name: 'Показать таблицей' }))
    const detail = await screen.findByTestId('schedule-table')
    // Февральский приход не закрыл январь, но уменьшил март: 15 из 20.
    expect(detail).toHaveTextContent('январь')
    expect(detail).toHaveTextContent('март')
    expect(detail).toHaveTextContent('75 %')
  })

  it('альтернативное сырьё закрывает потребность основной строки', async () => {
    mockApi(
      routes([
        plan({
          items: [
            planItem({ fact_quantity: '0', fact_months: [] }),
            planItem({
              id: 'item-2',
              alternative_of_id: 'item-1',
              product_id: 'raw-2',
              product_code: 'RAW-2',
              product_name: 'Кокосовая стружка',
              norm: '0.05',
              fact_quantity: '12.000',
              fact_months: [{ month: 1, quantity: '12.000' }],
            }),
          ],
        }),
      ]),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    // Альтернатива — под основной строкой, со своей пометкой и расходом.
    const badge = await screen.findByTestId('alt-badge-item-2')
    expect(badge).toHaveTextContent('альтернатива')
    expect(screen.getByTestId('alt-item-2')).toHaveTextContent('план 15 · пришло 12')
    expect(screen.getByTestId('alt-item-2')).toHaveTextContent('на покрытие 12')
    expect(
      screen.getByRole('button', { name: 'Добавить альтернативу FIN-1 1' }),
    ).toBeInTheDocument()

    // Январь закрыт альтернативой, февраль — на 2 из 20: докупить 18.
    const table = screen.getByTestId('purchase-table')
    expect(table).toHaveTextContent('Заказать 18 кг — срок 01.11.2025 прошёл')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Показать таблицей' }))
    expect(table).toHaveTextContent('перекрыто 12 (40 %)')
    expect(table).toHaveTextContent('из них альтернативой 12')
  })

  it('показывает diff пересмотренного плана продаж и принимает его к сведению', async () => {
    const user = userEvent.setup()
    const changed = plan({
      positions: [
        {
          ...POSITION,
          changed: true,
          total: '350.000',
          months: [
            { month: 1, quantity: '150.000' },
            { month: 2, quantity: '200.000' },
          ],
        },
      ],
      source: {
        ...plan().source,
        state: 'changed',
        title: 'План продаж пересмотрен после составления плана закупок',
        changes: [
          {
            product_id: 'fin-1',
            code: 'FIN-1',
            name: 'Смесь ореховая, 100 гр',
            unit: 'шт',
            month: 1,
            was: '100.000',
            now: '150.000',
            kind: 'changed',
          },
        ],
      },
    })
    mockApi(
      routes([changed], {
        'POST /api/v1/purchase-plans/plan-1/acknowledge-source': { body: changed },
      }),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    expect(await screen.findByTestId('source-alert')).toHaveTextContent('План продаж пересмотрен')
    expect(screen.getByTestId('position-FIN-1')).toHaveTextContent('изменено')
    expect(screen.getByRole('button', { name: 'Отправить на согласование' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Показать изменения' }))
    expect(screen.getByTestId('source-changes')).toHaveTextContent('150')
    expect(screen.getByTestId('source-changes')).toHaveTextContent('+50')

    await user.click(screen.getByTestId('source-ack'))
    await waitFor(() => {
      expect(calls().some((url) => url.includes('/acknowledge-source'))).toBe(true)
    })
  })

  it('перед принятием изменений сохраняет несохранённые строки', async () => {
    const user = userEvent.setup()
    const changed = plan({
      source: {
        ...plan().source,
        state: 'changed',
        title: 'План продаж пересмотрен после составления плана закупок',
      },
    })
    mockApi(
      routes([changed], {
        'PUT /api/v1/purchase-plans/plan-1/items': { body: changed },
        'POST /api/v1/purchase-plans/plan-1/acknowledge-source': { body: changed },
      }),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    expect(await screen.findByTestId('source-alert')).toHaveTextContent('План продаж пересмотрен')
    const coefficient = await screen.findByLabelText('Коэффициент FIN-1 1')
    await user.clear(coefficient)
    await user.type(coefficient, '0.2')
    await user.click(screen.getByTestId('source-ack'))

    await waitFor(() => {
      expect(putBodies().some((body) => body.includes('"quantity":"60"'))).toBe(true)
      expect(calls().some((url) => url.includes('/acknowledge-source'))).toBe(true)
    })
    const putIndex = calls().findIndex((url) => url.includes('/items'))
    const ackIndex = calls().findIndex((url) => url.includes('/acknowledge-source'))
    expect(putIndex).toBeGreaterThan(-1)
    expect(putIndex).toBeLessThan(ackIndex)
  })

  it.each([
    {
      state: 'missing' as const,
      title: 'Годовой план продаж ещё не согласован финально — потребность появится позже',
    },
    {
      state: 'revision' as const,
      title: 'Годовой план продаж пересматривается — потребность показана по последней версии',
    },
  ])(
    'не даёт отправить черновик при annual_state=$state (source.state)',
    async ({ state, title }) => {
      mockApi(routes([plan({ source: { ...plan().source, state, title } })]))
      render(<PurchasePlanPage user={DIRECTOR} />)

      expect(await screen.findByTestId('purchase-status')).toHaveTextContent('Черновик')
      const submit = screen.getByRole('button', { name: 'Отправить на согласование' })
      expect(submit).toBeDisabled()
      expect(submit).toHaveAttribute('title', title)
    },
  )

  it('не даёт утвердить план на проверке, пока годовой план пересматривается', async () => {
    const title = 'Годовой план продаж пересматривается — показана последняя версия'
    mockApi(
      routes(
        [
          plan({
            status: 'on_review',
            status_title: 'На проверке',
            source: { ...plan().source, state: 'revision', title },
          }),
        ],
        { 'POST /api/v1/purchase-plans/plan-1/approve': { body: plan({ status: 'approved' }) } },
      ),
    )
    render(<PurchasePlanPage user={EXECUTIVE} />)

    expect(await screen.findByTestId('purchase-status')).toHaveTextContent('На проверке')
    const approve = screen.getByRole('button', { name: 'Утвердить' })
    expect(approve).toBeDisabled()
    expect(approve).toHaveAttribute('title', title)
    // Вернуть на доработку по-прежнему можно: это не согласование старого снимка.
    expect(screen.getByRole('button', { name: 'Вернуть на доработку' })).toBeEnabled()
    expect(calls().some((url) => url.includes('/approve'))).toBe(false)
  })

  it('при смене года с несохранёнными строками сначала сохраняет план', async () => {
    const user = userEvent.setup()
    mockApi(
      routes([plan()], {
        'PUT /api/v1/purchase-plans/plan-1/items': { body: plan() },
      }),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    const coefficient = await screen.findByLabelText('Коэффициент FIN-1 1')
    await user.clear(coefficient)
    await user.type(coefficient, '0.2')
    await user.click(screen.getByRole('button', { name: 'Следующий год' }))

    await waitFor(() => {
      expect(putBodies().some((body) => body.includes('"quantity":"60"'))).toBe(true)
    })
    expect(await screen.findByTestId('purchase-no-plan')).toHaveTextContent(String(YEAR + 1))
  })

  it('исполнительный директор утверждает план на проверке', async () => {
    const user = userEvent.setup()
    mockApi(
      routes([plan({ status: 'on_review', status_title: 'На проверке' })], {
        'POST /api/v1/purchase-plans/plan-1/approve': { body: plan({ status: 'approved' }) },
      }),
    )
    render(<PurchasePlanPage user={EXECUTIVE} />)

    expect(await screen.findByTestId('purchase-status')).toHaveTextContent('На проверке')
    expect(screen.queryByRole('button', { name: 'Сохранить' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Утвердить' }))
    await waitFor(() => {
      expect(calls().some((url) => url.includes('/purchase-plans/plan-1/approve'))).toBe(true)
    })
  })

  it('администратор ведёт черновик плана наравне с закупщиками', async () => {
    mockApi(routes())
    render(<PurchasePlanPage user={EXECUTIVE} />)

    expect(await screen.findByTestId('purchase-status')).toHaveTextContent('Черновик')
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Добавить сырьё FIN-1' })).toBeInTheDocument()
    expect(await screen.findByTestId('quantity-item-1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Удалить' })).toBeInTheDocument()
  })

  it('создаёт план на год, если его ещё нет', async () => {
    const user = userEvent.setup()
    mockApi({
      '/api/v1/products': { body: PRODUCTS },
      '/api/v1/countries': { body: COUNTRIES },
      'POST /api/v1/purchase-plans': { body: plan() },
      '/api/v1/purchase-plans': { body: [] },
    })
    render(<PurchasePlanPage user={DIRECTOR} />)

    expect(await screen.findByTestId('purchase-no-plan')).toHaveTextContent(
      'плана закупок сырья нет',
    )
    await user.click(screen.getByRole('button', { name: `Создать план на ${YEAR}` }))
    await waitFor(() => {
      expect(postBodies().some((body) => body.includes(`"year":${YEAR}`))).toBe(true)
    })
  })

  it('за прошлый год план только для чтения', async () => {
    mockApi(routes([plan({ editable_months: [] })]))
    render(<PurchasePlanPage user={DIRECTOR} />)

    expect(await screen.findByTestId('purchase-status')).toHaveTextContent('Черновик')
    expect(screen.queryByLabelText('Количество FIN-1 1')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Добавить сырьё FIN-1' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Сохранить' })).not.toBeInTheDocument()
  })

  it('показывает ошибку, если сервер отклонил сохранение', async () => {
    const user = userEvent.setup()
    mockApi(
      routes([plan()], {
        'PUT /api/v1/purchase-plans/plan-1/items': {
          status: 409,
          body: { detail: 'Год прошёл — план закупок доступен только для чтения' },
        },
      }),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-status')
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Год прошёл')
  })

  it('возвращает план на доработку с причиной', async () => {
    const user = userEvent.setup()
    mockApi(
      routes([plan({ status: 'on_review', status_title: 'На проверке' })], {
        'POST /api/v1/purchase-plans/plan-1/reject': { body: plan() },
      }),
    )
    render(<PurchasePlanPage user={EXECUTIVE} />)

    await screen.findByTestId('purchase-status')
    await user.type(screen.getByLabelText('Причина'), 'уточнить цены')
    await user.click(screen.getByRole('button', { name: 'Вернуть на доработку' }))
    await waitFor(() => {
      expect(calls().some((url) => url.includes('/purchase-plans/plan-1/reject'))).toBe(true)
    })
    expect(bodies().find((body) => body.includes('уточнить цены'))).toBeDefined()
  })

  it('запрашивает пересмотр утверждённого плана, ГД видит просьбу', async () => {
    const user = userEvent.setup()
    const approved = plan({
      status: 'approved',
      status_title: 'Утверждён',
      approved_by_name: 'Ольга Директорова',
      source: {
        ...plan().source,
        state: 'changed',
        title: 'План продаж пересмотрен после составления плана закупок',
        changes: [
          {
            product_id: 'fin-1',
            code: 'FIN-1',
            name: 'Смесь ореховая, 100 гр',
            unit: 'шт',
            month: 1,
            was: '100.000',
            now: '150.000',
            kind: 'changed',
          },
        ],
      },
    })
    mockApi(
      routes([approved], {
        'POST /api/v1/purchase-plans/plan-1/request-revision': { body: approved },
      }),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-status')
    expect(screen.getByTestId('plan-approved-chip')).toHaveTextContent('Утверждён')
    await user.click(screen.getByTestId('source-request-revision'))
    await waitFor(() => {
      expect(calls().some((url) => url.includes('/request-revision'))).toBe(true)
    })
  })

  it('перед отправкой сохраняет правки с экрана', async () => {
    const user = userEvent.setup()
    const submitted = plan({ status: 'on_review', status_title: 'На проверке' })
    mockApi(
      routes([plan()], {
        'PUT /api/v1/purchase-plans/plan-1/items': { body: plan() },
        'POST /api/v1/purchase-plans/plan-1/submit': { body: submitted },
      }),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    const coefficient = await screen.findByLabelText('Коэффициент FIN-1 1')
    await user.clear(coefficient)
    await user.type(coefficient, '0.2')
    await user.click(screen.getByRole('button', { name: 'Отправить на согласование' }))

    await waitFor(() => {
      expect(putBodies().some((body) => body.includes('"quantity":"60"'))).toBe(true)
      expect(calls().some((url) => url.endsWith('/submit'))).toBe(true)
    })
  })

  it('не отправляет план без цены и объясняет почему', async () => {
    const user = userEvent.setup()
    const baseItem = plan().items[0]
    if (!baseItem) throw new Error('в плане нет строки')
    const noPrice = plan({ items: [{ ...baseItem, price_rub: null }] })
    mockApi(routes([noPrice]))
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-status')
    await screen.findByTestId('quantity-item-1')
    await user.click(screen.getByRole('button', { name: 'Отправить на согласование' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Укажите цену у всех строк')
  })

  it('переключается на зеркальный вид расхода сырья и обратно', async () => {
    const user = userEvent.setup()
    mockApi(routes([plan({ items: [planItem({ norm: '1.5' })] })]))
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-table')
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeInTheDocument()

    await user.click(screen.getByTestId('view-consumption'))
    expect(screen.queryByTestId('purchase-table')).toBeNull()
    // В зеркальном виде план только читают: кнопок правки и согласования нет.
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull()
    expect(screen.getByTestId('consumption-view')).toBeInTheDocument()
    expect(screen.getByText(/В режиме «Расход сырья»/)).toBeInTheDocument()

    const card = screen.getByTestId('consumption-card-RAW-1')
    expect(card).toHaveTextContent('Смесь ореховая, 100 гр')
    expect(card).toHaveTextContent('450')

    await user.click(screen.getByTestId('months-toggle-item-1'))
    expect(screen.getByText(/расход по месяцам, кг/)).toBeInTheDocument()
    expect(screen.getByText(/за год:/)).toHaveTextContent('450')

    await user.click(screen.getByTestId('view-plan'))
    expect(screen.getByTestId('purchase-table')).toBeInTheDocument()
    expect(screen.queryByTestId('consumption-view')).toBeNull()
    expect(screen.getByLabelText('Коэффициент FIN-1 1')).toHaveValue('1,5')
  })

  it('предлагает шаблон пустой позиции, показывает состав и применяет его', async () => {
    const user = userEvent.setup()
    const empty = plan({
      positions: [{ ...POSITION, decomposed: false, template: TEMPLATE_SUMMARY }],
      items: [],
    })
    const appliedItem = planItem({
      id: 'item-new',
      alternative_of_id: null,
      quantity: '225.000',
      norm: '0.7500',
      price_rub: null,
      notes: null,
      fact_quantity: '0',
      fact_share: '0',
      fact_months: [],
      used_quantity: '0',
      used_months: [],
      carry_forward: '0',
      schedule: [],
    })
    const applied = plan({
      positions: [{ ...POSITION, decomposed: true, template: TEMPLATE_SUMMARY }],
      items: [appliedItem],
    })
    mockApi(
      routes([empty], {
        '/api/v1/purchase-plan-templates/fin-1': { body: TEMPLATE },
        'POST /api/v1/purchase-plans/plan-1/positions/fin-1/apply-template': {
          body: applied,
        },
      }),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    expect(await screen.findByTestId('template-badge-FIN-1')).toHaveTextContent(
      'шаблон v1 · 2 стр. · альтернатив: 1',
    )
    expect(screen.getByTestId('template-apply-FIN-1')).toHaveTextContent('Применить шаблон')

    await user.click(screen.getByTestId('template-toggle-FIN-1'))
    const panel = await screen.findByTestId('template-panel')
    expect(panel).toHaveTextContent('RAW-1 · Орех грецкий, вес')
    expect(panel).toHaveTextContent('альтернатива к «Орех грецкий, вес»')
    expect(panel).toHaveTextContent('RAW-2 · Кокосовая стружка')
    expect(panel).toHaveTextContent('История версий (1)')
    expect(panel).toHaveTextContent('0,4321')
    expect(panel).toHaveTextContent('0,1234')
    expect(panel).toHaveTextContent('Цена, количество и примечания в шаблон не входят')

    await user.click(screen.getByTestId('template-apply-FIN-1'))
    expect(await screen.findByTestId('template-notice')).toHaveTextContent(
      'Шаблон применён к позиции «Смесь ореховая, 100 гр»',
    )
    const applyCall = (
      fetch as unknown as { mock: { calls: [string, RequestInit?][] } }
    ).mock.calls.find(([url]) => url.includes('/positions/fin-1/apply-template'))
    expect(applyCall?.[1]?.method).toBe('POST')
    expect(await screen.findByLabelText('Коэффициент FIN-1 1')).toHaveValue('0,75')
    expect(screen.getByLabelText('Цена FIN-1 1')).toHaveValue('')
    expect(screen.queryByTestId('template-apply-FIN-1')).toBeNull()
    expect(screen.getByTestId('template-save-FIN-1')).toHaveTextContent('Обновить шаблон')
  })

  it('обновляет шаблон только явным действием и показывает новую версию', async () => {
    const user = userEvent.setup()
    const filled = plan({
      positions: [{ ...POSITION, template: TEMPLATE_SUMMARY }],
    })
    const changedItem = planItem({ quantity: '60.000', norm: '0.2000' })
    const updated = plan({
      positions: [
        {
          ...POSITION,
          template: { ...TEMPLATE_SUMMARY, version: 2 },
        },
      ],
      items: [changedItem],
    })
    mockApi(
      routes([filled], {
        'PUT /api/v1/purchase-plans/plan-1/items': { body: updated },
        'POST /api/v1/purchase-plans/plan-1/positions/fin-1/template': { body: updated },
      }),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    expect(await screen.findByTestId('template-badge-FIN-1')).toHaveTextContent('шаблон v1')
    const coefficient = await screen.findByLabelText('Коэффициент FIN-1 1')
    await user.clear(coefficient)
    await user.type(coefficient, '0.2')
    expect(screen.getByTestId('quantity-item-1')).toHaveTextContent('60')
    await user.click(screen.getByTestId('template-save-FIN-1'))

    expect(await screen.findByTestId('template-notice')).toHaveTextContent(
      'Шаблон обновлён: версия 2',
    )
    expect(putBodies().some((body) => body.includes('"norm":"0.2"'))).toBe(true)
    const saveCall = (
      fetch as unknown as { mock: { calls: [string, RequestInit?][] } }
    ).mock.calls.find(([url]) => url.includes('/positions/fin-1/template'))
    expect(saveCall?.[1]?.method).toBe('POST')
    expect(screen.getByTestId('template-badge-FIN-1')).toHaveTextContent('шаблон v2')
    expect(calls().some((url) => url.includes('/apply-template'))).toBe(false)
  })

  it('сообщает, что обычное сохранение запомнило новый шаблон', async () => {
    const user = userEvent.setup()
    const filled = plan()
    const remembered = plan({
      positions: [{ ...POSITION, template: TEMPLATE_SUMMARY }],
    })
    mockApi(
      routes([filled], {
        'PUT /api/v1/purchase-plans/plan-1/items': { body: remembered },
      }),
    )
    render(<PurchasePlanPage user={DIRECTOR} />)

    await screen.findByTestId('purchase-status')
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(await screen.findByTestId('template-notice')).toHaveTextContent(
      'Шаблон сохранён для позиции «Смесь ореховая, 100 гр»',
    )
    expect(calls().some((url) => url.includes('/positions/fin-1/template'))).toBe(false)
  })
})

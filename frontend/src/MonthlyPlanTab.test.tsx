import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Counterparty, MonthlyPlan, Product, SessionUser } from './api'
import { mockApi } from './apiMock'
import { MonthlyPlanTab } from './MonthlyPlanTab'
import { PERMISSIONS } from './testPermissions'

const SALES: SessionUser = {
  id: 'sm-1',
  login: 'sales',
  full_name: 'Менеджер по продажам',
  role: 'sales_manager',
  role_title: 'Менеджер по продажам',
  permissions: PERMISSIONS['sales_manager'],
}

const PLAN: MonthlyPlan = {
  year: 2026,
  month: 12,
  manager_id: 'sm-1',
  manager_name: 'Менеджер по продажам',
  status: 'draft',
  status_title: 'Черновик',
  window_start: '2026-11-23',
  window_end: '2026-11-30',
  window_state: 'open',
  can_edit: true,
  can_approve: false,
  approved_at: null,
  approved_by_name: null,
  changed_lines: 0,
  items: [
    {
      client_id: 'c-1',
      client_name: 'ООО Ромашка',
      product_id: 'p-1',
      product_code: 'SKU-1',
      product_name: 'Изюм',
      unit: 'кг',
      annual_quantity: '100.000',
      quantity: '100.000',
      reason: null,
      is_new: false,
      is_removed: false,
      updated_at: '2026-11-23T10:00:00Z',
      updated_by_name: 'Менеджер по продажам',
    },
    {
      client_id: 'c-1',
      client_name: 'ООО Ромашка',
      product_id: 'p-2',
      product_code: 'SKU-2',
      product_name: 'Курага',
      unit: 'кг',
      annual_quantity: '50.000',
      quantity: '0.000',
      reason: 'Сеть вывела позицию из торговой матрицы',
      is_new: false,
      is_removed: true,
      updated_at: '2026-11-23T10:00:00Z',
      updated_by_name: 'Менеджер по продажам',
    },
  ],
}

function routes(extra: Record<string, { status?: number; body?: unknown }> = {}) {
  return {
    '/api/v1/monthly-sales-plans/2026/12/history': { body: [] },
    '/api/v1/monthly-sales-plans?year=2026': { body: PLAN },
    '/api/v1/counterparties/c-1/products': { body: [] },
    '/api/v1/counterparties': { body: [] },
    '/api/v1/products': { body: [] },
    ...extra,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function putBodies(): string[] {
  const mock = fetch as unknown as { mock: { calls: [string, RequestInit?][] } }
  return mock.mock.calls
    .filter(([, init]) => init?.method === 'PUT')
    .map(([, init]) => String(init?.body ?? ''))
}

describe('MonthlyPlanTab', () => {
  it('показывает годовой и месячный план и требует причину при снижении', async () => {
    mockApi(routes())
    render(<MonthlyPlanTab user={SALES} year={2026} managers={[]} />)
    await userEvent.selectOptions(await screen.findByLabelText('Месяц плана'), '12')

    expect(await screen.findByLabelText('Количество Изюм')).toHaveValue('100')
    expect(screen.getByText('выведена')).toBeInTheDocument()

    const input = screen.getByLabelText('Количество Изюм')
    await userEvent.clear(input)
    await userEvent.type(input, '90')

    const reason = screen.getByLabelText('Причина Изюм')
    expect(reason).toBeEnabled()

    await userEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Укажите причину')
    expect(putBodies()).toHaveLength(0)
  })

  it('повышение выше плана сохраняется без причины', async () => {
    mockApi(
      routes({
        'PUT /api/v1/monthly-sales-plans/2026/12': {
          body: {
            ...PLAN,
            changed_lines: 1,
            items: [{ ...PLAN.items[0], quantity: '110.000', reason: null }, PLAN.items[1]],
          },
        },
      }),
    )
    render(<MonthlyPlanTab user={SALES} year={2026} managers={[]} />)
    await userEvent.selectOptions(await screen.findByLabelText('Месяц плана'), '12')

    const input = await screen.findByLabelText('Количество Изюм')
    await userEvent.clear(input)
    await userEvent.type(input, '110')
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить' }))

    await waitFor(() => expect(putBodies()).toHaveLength(1))
    const body = JSON.parse(putBodies()[0] ?? '{}') as { items: { reason: string | null }[] }
    expect(body.items[0]?.reason).toBeNull()
    expect(await screen.findByText('План месяца сохранён')).toBeInTheDocument()
  })

  it('сохраняет изменённую строку с причиной', async () => {
    mockApi(
      routes({
        'PUT /api/v1/monthly-sales-plans/2026/12': {
          body: {
            ...PLAN,
            changed_lines: 1,
            items: [
              { ...PLAN.items[0], quantity: '110.000', reason: 'Клиент подтвердил' },
              PLAN.items[1],
            ],
          },
        },
      }),
    )
    render(<MonthlyPlanTab user={SALES} year={2026} managers={[]} />)
    await userEvent.selectOptions(await screen.findByLabelText('Месяц плана'), '12')

    const input = await screen.findByLabelText('Количество Изюм')
    await userEvent.clear(input)
    await userEvent.type(input, '110')
    await userEvent.type(screen.getByLabelText('Причина Изюм'), 'Клиент подтвердил')
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить' }))

    await waitFor(() => expect(putBodies()).toHaveLength(1))
    const body = JSON.parse(putBodies()[0] ?? '{}') as { items: { reason: string }[] }
    expect(body.items[0]?.reason).toBe('Клиент подтвердил')
    expect(await screen.findByText('План месяца сохранён')).toBeInTheDocument()
  })

  it('перед сменой месяца сохраняет несохранённые правки', async () => {
    mockApi(
      routes({
        'PUT /api/v1/monthly-sales-plans/2026/12': {
          body: {
            ...PLAN,
            changed_lines: 1,
            items: [{ ...PLAN.items[0], quantity: '110.000' }, PLAN.items[1]],
          },
        },
      }),
    )
    render(<MonthlyPlanTab user={SALES} year={2026} managers={[]} />)
    await userEvent.selectOptions(await screen.findByLabelText('Месяц плана'), '12')

    const input = await screen.findByLabelText('Количество Изюм')
    await userEvent.clear(input)
    await userEvent.type(input, '110')
    await userEvent.selectOptions(screen.getByLabelText('Месяц плана'), '2')

    await waitFor(() => expect(putBodies()).toHaveLength(1))
    expect(putBodies()[0]).toContain('"quantity":"110"')
    await waitFor(() => {
      expect(screen.getByLabelText('Месяц плана')).toHaveValue('2')
    })
  })

  it('не меняет месяц, если сохранение не удалось', async () => {
    mockApi(
      routes({
        'PUT /api/v1/monthly-sales-plans/2026/12': {
          status: 500,
          body: { detail: 'Сервер недоступен' },
        },
      }),
    )
    render(<MonthlyPlanTab user={SALES} year={2026} managers={[]} />)
    await userEvent.selectOptions(await screen.findByLabelText('Месяц плана'), '12')

    const input = await screen.findByLabelText('Количество Изюм')
    await userEvent.clear(input)
    await userEvent.type(input, '110')
    await userEvent.selectOptions(screen.getByLabelText('Месяц плана'), '2')

    expect(await screen.findByRole('alert')).toHaveTextContent('Сервер недоступен')
    expect(screen.getByLabelText('Месяц плана')).toHaveValue('12')
    expect(screen.getByLabelText('Количество Изюм')).toHaveValue('110')
  })

  it('не открывает план до окна пересмотра', async () => {
    mockApi(
      routes({
        '/api/v1/monthly-sales-plans?year=2026': {
          status: 409,
          body: { detail: 'Окно пересмотра ещё не открылось' },
        },
      }),
    )
    render(<MonthlyPlanTab user={SALES} year={2026} managers={[]} />)
    expect(await screen.findByText('План месяца ещё не открыт.')).toBeInTheDocument()
    expect((await screen.findAllByText(/Окно пересмотра ещё не открылось/)).length).toBeGreaterThan(
      0,
    )
  })
})

const CLIENT_ROW: Counterparty = {
  id: 'c-1',
  name: 'ООО Ромашка',
  inn: null,
  note: null,
  is_customer: true,
  is_local_supplier: false,
  is_import_supplier: false,
  source: '1c',
  is_active: true,
}

const PRODUCT_ROWS: Product[] = [
  {
    id: 'p-1',
    code: 'SKU-1',
    name: 'Изюм',
    kind: 'finished',
    unit: 'кг',
    source: '1c',
    is_active: true,
  },
  {
    id: 'p-3',
    code: 'SKU-3',
    name: 'Чернослив',
    kind: 'finished',
    unit: 'кг',
    source: '1c',
    is_active: true,
  },
  {
    id: 'p-4',
    code: 'SKU-4',
    name: 'Курага новая',
    kind: 'finished',
    unit: 'кг',
    source: '1c',
    is_active: true,
  },
]

describe('MonthlyPlanTab — номенклатура клиента', () => {
  it('предлагает в новой строке только позиции выбранного клиента', async () => {
    const user = userEvent.setup()
    mockApi(
      routes({
        '/api/v1/counterparties/c-1/products': { body: [PRODUCT_ROWS[1]] },
        '/api/v1/counterparties': { body: [CLIENT_ROW] },
        '/api/v1/products': { body: PRODUCT_ROWS },
      }),
    )
    render(<MonthlyPlanTab user={SALES} year={2026} managers={[]} />)
    await user.selectOptions(await screen.findByLabelText('Месяц плана'), '12')

    const clientPicker = await screen.findByLabelText('Клиент новой позиции')
    await user.click(clientPicker)
    await user.type(clientPicker, 'Ромашка')
    await user.click(await screen.findByRole('option', { name: 'ООО Ромашка' }))

    await waitFor(() =>
      expect(screen.getByTestId('monthly-client-products-state')).toHaveTextContent(
        'Позиций в списке клиента: 1',
      ),
    )
    const productPicker = screen.getByLabelText('Товар новой позиции')
    await user.click(productPicker)
    expect(await screen.findByRole('option', { name: /SKU-3/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /SKU-4/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /SKU-1/ })).not.toBeInTheDocument()
  })

  it('при пустом списке клиента не даёт выбрать общую номенклатуру', async () => {
    const user = userEvent.setup()
    mockApi(
      routes({
        '/api/v1/counterparties/c-1/products': { body: [] },
        '/api/v1/counterparties': { body: [CLIENT_ROW] },
        '/api/v1/products': { body: PRODUCT_ROWS },
      }),
    )
    render(<MonthlyPlanTab user={SALES} year={2026} managers={[]} />)
    await user.selectOptions(await screen.findByLabelText('Месяц плана'), '12')

    const clientPicker = await screen.findByLabelText('Клиент новой позиции')
    await user.click(clientPicker)
    await user.type(clientPicker, 'Ромашка')
    await user.click(await screen.findByRole('option', { name: 'ООО Ромашка' }))

    await waitFor(() =>
      expect(screen.getByTestId('monthly-client-products-state')).toHaveTextContent(
        'У клиента не задан список номенклатуры.',
      ),
    )
    expect(screen.getByLabelText('Товар новой позиции')).toBeDisabled()
  })
})

import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Counterparty, FutureCounterparty, SessionUser } from './api'
import { mockApi } from './apiMock'
import { FutureCounterpartiesPage } from './FutureCounterpartiesPage'
import { PERMISSIONS } from './testPermissions'

const COMMERCIAL: SessionUser = {
  id: 'cd-1',
  login: 'commercial',
  full_name: 'Коммерческий директор',
  role: 'commercial_director',
  role_title: 'Коммерческий директор',
  permissions: PERMISSIONS.commercial_director,
}

/** Как на живом стенде: справочник только на чтение, но планы — все. */
const COMMERCIAL_NO_DIRS: SessionUser = {
  ...COMMERCIAL,
  permissions: {
    ...PERMISSIONS.commercial_director,
    directories: { actions: ['view'], scope: 'all' },
  },
}

const USED: FutureCounterparty = {
  id: 'future-1',
  name: 'ТС Новая сеть',
  is_customer: true,
  is_local_supplier: false,
  is_import_supplier: false,
  created_at: '2026-12-02T10:00:00Z',
  plans_count: 1,
  rows_count: 2,
  other_documents: 1,
  years: [2027],
  delete_allowed: false,
}

const UNUSED: FutureCounterparty = {
  id: 'future-2',
  name: 'ООО Новый поставщик',
  is_customer: false,
  is_local_supplier: false,
  is_import_supplier: true,
  created_at: '2026-12-02T10:00:00Z',
  plans_count: 0,
  rows_count: 0,
  other_documents: 0,
  years: [],
  delete_allowed: true,
}

const TARGETS: Counterparty[] = [
  {
    id: 'c-1',
    name: 'ООО Ромашка',
    inn: '7701234567',
    note: null,
    is_customer: true,
    is_local_supplier: false,
    is_import_supplier: false,
    source: '1c',
    is_active: true,
    is_future: false,
  },
  {
    id: 'c-2',
    name: 'ООО Импорт',
    inn: null,
    note: null,
    is_customer: false,
    is_local_supplier: false,
    is_import_supplier: true,
    source: '1c',
    is_active: true,
    is_future: false,
  },
]

function calls(): string[] {
  const mock = fetch as unknown as { mock: { calls: unknown[][] } }
  return mock.mock.calls.map((call) => String(call[0]))
}

function sentPayloads(): Record<string, unknown>[] {
  const mock = fetch as unknown as { mock: { calls: unknown[][] } }
  return mock.mock.calls.flatMap((call) => {
    const init = call[1] as RequestInit | undefined
    if (typeof init?.body !== 'string') return []
    try {
      return [JSON.parse(init.body) as Record<string, unknown>]
    } catch {
      return []
    }
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function baseRoutes() {
  return {
    'POST /api/v1/future-counterparties/future-1/bind': {
      body: {
        counterparty_id: 'c-2',
        counterparty_name: 'ООО Импорт',
        roles_added: ['local_supplier'],
        plan_rows: 2,
        plans: 1,
        other_rows: 1,
        years: [2027],
      },
    },
    'DELETE /api/v1/future-counterparties/future-2': { status: 204 },
    'POST /api/v1/future-counterparties': {
      status: 201,
      body: {
        id: 'future-3',
        name: 'ООО Новый поставщик',
        inn: null,
        note: null,
        is_customer: false,
        is_local_supplier: false,
        is_import_supplier: true,
        source: 'manual',
        is_active: true,
        is_future: true,
      },
    },
    '/api/v1/counterparties': { body: TARGETS },
    '/api/v1/future-counterparties': { body: [USED, UNUSED] },
  }
}

describe('FutureCounterpartiesPage', () => {
  it('ведёт будущих контрагентов, даже если справочник только на чтение', async () => {
    mockApi(baseRoutes())
    render(<FutureCounterpartiesPage user={COMMERCIAL_NO_DIRS} />)

    expect(await screen.findByLabelText('Название будущего контрагента')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Добавить' })).toBeVisible()
    expect(screen.getAllByRole('button', { name: 'Привязать' }).length).toBeGreaterThan(0)
  })

  it('показывает роли и использование, заводит по названию', async () => {
    const user = userEvent.setup()
    mockApi(baseRoutes())
    render(<FutureCounterpartiesPage user={COMMERCIAL} />)

    expect(await screen.findByText('ТС Новая сеть')).toBeInTheDocument()
    expect(screen.getByText('планов: 1, строк: 2 · в документах: 1 · 2027')).toBeInTheDocument()
    expect(screen.getByText('не используется')).toBeInTheDocument()
    expect(screen.getByText('Покупатель')).toBeInTheDocument()
    expect(screen.getByText('Импортный поставщик')).toBeInTheDocument()

    await user.type(await screen.findByLabelText('Название будущего контрагента'), 'ООО Завод')
    await user.click(screen.getByLabelText('покупатель'))
    await user.click(screen.getByLabelText('импортный поставщик'))
    await user.click(screen.getByRole('button', { name: 'Добавить' }))

    await waitFor(() => {
      expect(sentPayloads().some((body) => body.name === 'ООО Завод')).toBe(true)
    })
    const payload = sentPayloads().find((body) => body.name === 'ООО Завод')
    expect(payload?.is_customer).toBe(false)
    expect(payload?.is_import_supplier).toBe(true)
    await waitFor(() => {
      expect(screen.getByTestId('future-counterparty-notice')).toHaveTextContent('добавлен')
    })
  })

  it('не даёт завести контрагента без роли', async () => {
    const user = userEvent.setup()
    mockApi(baseRoutes())
    render(<FutureCounterpartiesPage user={COMMERCIAL} />)

    await user.type(await screen.findByLabelText('Название будущего контрагента'), 'Без роли')
    await user.click(screen.getByLabelText('покупатель'))
    expect(screen.getByRole('button', { name: 'Добавить' })).toBeDisabled()
  })

  it('привязывает заглушку к реальному контрагенту и показывает добавленные роли', async () => {
    const user = userEvent.setup()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    mockApi(baseRoutes())
    render(<FutureCounterpartiesPage user={COMMERCIAL} />)

    await screen.findByText('ТС Новая сеть')
    await user.click(screen.getAllByRole('button', { name: 'Привязать' })[0] as HTMLElement)
    const panel = await screen.findByTestId('future-counterparty-bind-panel')
    expect(panel).toHaveTextContent('Привязка «ТС Новая сеть»')

    const picker = within(panel).getByLabelText('Реальный контрагент из 1С')
    await user.click(picker)
    await user.type(picker, 'Импорт')
    await user.click(await screen.findByRole('option', { name: 'ООО Импорт' }))
    await user.click(within(panel).getByRole('button', { name: 'Привязать' }))

    await waitFor(() => {
      expect(calls().some((url) => url.includes('/future-counterparties/future-1/bind'))).toBe(true)
    })
    expect(sentPayloads().some((body) => body.counterparty_id === 'c-2')).toBe(true)
    await waitFor(() => {
      expect(screen.getByTestId('future-counterparty-notice')).toHaveTextContent(
        'Добавлены роли: местный поставщик',
      )
    })
  })

  it('удаляет только неиспользованную заглушку', async () => {
    const user = userEvent.setup()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    mockApi(baseRoutes())
    render(<FutureCounterpartiesPage user={COMMERCIAL} />)

    await screen.findByText('ТС Новая сеть')
    const rows = screen.getAllByRole('row')
    const usedRow = rows.find((row) => row.textContent?.includes('ТС Новая сеть'))
    const unusedRow = rows.find((row) => row.textContent?.includes('ООО Новый поставщик'))
    expect(usedRow).toBeDefined()
    expect(unusedRow).toBeDefined()

    expect(within(usedRow as HTMLElement).getByRole('button', { name: 'Удалить' })).toBeDisabled()
    await user.click(within(unusedRow as HTMLElement).getByRole('button', { name: 'Удалить' }))
    await waitFor(() => {
      expect(calls().some((url) => url.includes('/future-counterparties/future-2'))).toBe(true)
    })
  })
})

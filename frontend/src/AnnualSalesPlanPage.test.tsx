import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnnualSalesPlanPage } from './AnnualSalesPlanPage'
import type { AnnualSalesPlan, SessionUser } from './api'
import { mockApi } from './apiMock'
import { PERMISSIONS } from './testPermissions'

const YEAR = new Date().getFullYear()

const COMMERCIAL: SessionUser = {
  id: 'cd-1',
  login: 'commercial',
  full_name: 'Коммерческий директор',
  role: 'commercial_director',
  role_title: 'Коммерческий директор',
  permissions: PERMISSIONS['commercial_director'],
}

const EXECUTIVE: SessionUser = {
  id: 'ed-1',
  login: 'executive',
  full_name: 'Ольга Директорова',
  role: 'executive_director',
  role_title: 'Исполнительный директор',
  permissions: PERMISSIONS['executive_director'],
}

const SALES: SessionUser = {
  id: 'sm-1',
  login: 'sales',
  full_name: 'Иван Петров',
  role: 'sales_manager',
  role_title: 'Менеджер по продажам',
  permissions: PERMISSIONS['sales_manager'],
}

function annual(overrides: Partial<AnnualSalesPlan> = {}): AnnualSalesPlan {
  return {
    year: YEAR,
    status: 'draft',
    status_title: 'Не отправлен',
    submitted_by_name: null,
    submitted_at: null,
    approved_by_name: null,
    approved_at: null,
    notes: null,
    is_stale: false,
    all_approved: true,
    missing_managers: [],
    managers: [
      {
        manager_id: 'sm-1',
        manager_name: 'Иван Петров',
        plan_id: 'plan-1',
        plan_status: 'approved',
        plan_status_title: 'Утверждён',
        approved: true,
        positions: 2,
        clients: 1,
      },
    ],
    items: [
      {
        manager_id: 'sm-1',
        manager_name: 'Иван Петров',
        client_id: 'client-1',
        client_name: 'ООО Ромашка',
        product_id: 'p-1',
        product_code: 'SKU-1',
        product_name: 'Товар 1',
        unit: 'шт',
        month: 12,
        quantity: '10.000',
      },
    ],
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function calls(): string[] {
  const mock = fetch as unknown as { mock: { calls: unknown[][] } }
  return mock.mock.calls.map((call) => String(call[0]))
}

describe('AnnualSalesPlanPage', () => {
  it('коммерческий директор отправляет годовой план на финальное согласование', async () => {
    const user = userEvent.setup()
    mockApi({
      'POST **/annual-sales-plans': { body: annual({ status: 'on_review' }) },
      '/annual-sales-plans': { body: annual() },
    })
    render(<AnnualSalesPlanPage user={COMMERCIAL} />)

    expect(await screen.findByTestId('annual-status')).toHaveTextContent('Не отправлен')
    expect(screen.getByTestId('annual-managers')).toHaveTextContent('Иван Петров')
    expect(screen.getByTestId('annual-items')).toHaveTextContent('SKU-1')
    await user.click(screen.getByRole('button', { name: 'Отправить на финальное согласование' }))
    await waitFor(() => {
      expect(calls().some((url) => url.includes('/annual-sales-plans/'))).toBe(true)
    })
  })

  it('администратор тоже отправляет годовой план на согласование', async () => {
    const user = userEvent.setup()
    mockApi({
      'POST **/annual-sales-plans': { body: annual({ status: 'on_review' }) },
      '/annual-sales-plans': { body: annual() },
    })
    render(<AnnualSalesPlanPage user={EXECUTIVE} />)

    expect(await screen.findByTestId('annual-status')).toHaveTextContent('Не отправлен')
    await user.click(screen.getByRole('button', { name: 'Отправить на финальное согласование' }))
    await waitFor(() => {
      expect(calls().some((url) => url.includes('/annual-sales-plans/'))).toBe(true)
    })
  })

  it('генеральный директор финально согласует план', async () => {
    const user = userEvent.setup()
    mockApi({
      'POST **/annual-sales-plans': { body: annual({ status: 'approved' }) },
      '/annual-sales-plans': {
        body: annual({ status: 'on_review', status_title: 'На финальном согласовании' }),
      },
    })
    render(<AnnualSalesPlanPage user={EXECUTIVE} />)

    expect(await screen.findByTestId('annual-status')).toHaveTextContent(
      'На финальном согласовании',
    )
    await user.click(screen.getByRole('button', { name: 'Утвердить' }))
    await waitFor(() => {
      expect(calls().some((url) => url.includes('/annual-sales-plans/'))).toBe(true)
    })
  })

  it('показывает, что нет плана у менеджера и отправка недоступна', async () => {
    mockApi({
      '/annual-sales-plans': {
        body: annual({
          all_approved: false,
          missing_managers: ['Менеджер по продажам 3 (демо)'],
        }),
      },
    })
    render(<AnnualSalesPlanPage user={COMMERCIAL} />)

    expect(await screen.findByTestId('annual-missing')).toHaveTextContent('Менеджер по продажам 3')
    expect(screen.queryByRole('button', { name: 'Отправить на финальное согласование' })).toBeNull()
  })

  it('менеджер и закупки видят план только на чтение', async () => {
    mockApi({
      '/annual-sales-plans': {
        body: annual({ status: 'approved', status_title: 'Финально согласован' }),
      },
    })
    render(<AnnualSalesPlanPage user={SALES} />)

    expect(await screen.findByTestId('annual-status')).toHaveTextContent('Финально согласован')
    expect(screen.queryByRole('button', { name: 'Утвердить' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Отправить на финальное согласование' })).toBeNull()
    expect(screen.getByTestId('annual-items')).toBeInTheDocument()
  })

  it('показывает предупреждение об изменении состава планов', async () => {
    mockApi({
      '/annual-sales-plans': {
        body: annual({
          status: 'approved',
          status_title: 'Финально согласован',
          is_stale: true,
        }),
      },
    })
    render(<AnnualSalesPlanPage user={EXECUTIVE} />)

    expect(await screen.findByTestId('annual-stale')).toHaveTextContent('нужно повторное финальное')
    expect(screen.getByRole('button', { name: 'Вернуть в работу' })).toBeInTheDocument()
  })

  it('итог по позициям складывает менеджеров, клиентов и месяцы', async () => {
    const user = userEvent.setup()
    mockApi({
      '/annual-sales-plans': {
        body: annual({
          items: [
            {
              manager_id: 'sm-1',
              manager_name: 'Иван Петров',
              client_id: 'client-1',
              client_name: 'ООО Ромашка',
              product_id: 'p-1',
              product_code: 'SKU-1',
              product_name: 'Товар 1',
              unit: 'кг',
              month: 1,
              quantity: '10.000',
            },
            {
              manager_id: 'sm-2',
              manager_name: 'Пётр Сидоров',
              client_id: 'client-2',
              client_name: 'ООО Лютик',
              product_id: 'p-1',
              product_code: 'SKU-1',
              product_name: 'Товар 1',
              unit: 'кг',
              month: 12,
              quantity: '5.000',
            },
            {
              manager_id: 'sm-1',
              manager_name: 'Иван Петров',
              client_id: 'client-1',
              client_name: 'ООО Ромашка',
              product_id: 'p-2',
              product_code: 'SKU-2',
              product_name: 'Товар 2',
              unit: 'шт',
              month: 3,
              quantity: '2.500',
            },
          ],
        }),
      },
    })
    render(<AnnualSalesPlanPage user={COMMERCIAL} />)

    await user.click(await screen.findByRole('tab', { name: 'Итог по позициям' }))

    expect(screen.queryByTestId('annual-managers')).toBeNull()
    const rows = within(screen.getByTestId('annual-position-totals')).getAllByRole('row')
    expect(rows).toHaveLength(3)
    const first = within(rows[1] as HTMLElement).getAllByRole('cell')
    expect(first[0]).toHaveTextContent('SKU-1')
    expect(first[1]).toHaveTextContent('Товар 1')
    expect(first[3]).toHaveTextContent(/^15$/)
    const summary = screen.getByTestId('annual-positions-summary')
    expect(summary).toHaveTextContent('Позиций: 2')
    expect(summary).toHaveTextContent('Итого: 15 кг · 2,5 шт')
  })

  it('поиск в итоге по позициям оставляет только совпавшие строки', async () => {
    const user = userEvent.setup()
    mockApi({
      '/annual-sales-plans': {
        body: annual({
          items: [
            {
              manager_id: 'sm-1',
              manager_name: 'Иван Петров',
              client_id: 'client-1',
              client_name: 'ООО Ромашка',
              product_id: 'p-1',
              product_code: 'SKU-1',
              product_name: 'Товар 1',
              unit: 'кг',
              month: 1,
              quantity: '10.000',
            },
            {
              manager_id: 'sm-1',
              manager_name: 'Иван Петров',
              client_id: 'client-1',
              client_name: 'ООО Ромашка',
              product_id: 'p-2',
              product_code: 'SKU-2',
              product_name: 'Товар 2',
              unit: 'шт',
              month: 3,
              quantity: '2.500',
            },
          ],
        }),
      },
    })
    render(<AnnualSalesPlanPage user={COMMERCIAL} />)

    await user.click(await screen.findByRole('tab', { name: 'Итог по позициям' }))
    await user.type(screen.getByLabelText('Поиск по коду или названию позиции'), 'товар 2')

    const rows = within(screen.getByTestId('annual-position-totals')).getAllByRole('row')
    expect(rows).toHaveLength(2)
    expect(rows[1]).toHaveTextContent('Товар 2')
    expect(screen.getByTestId('annual-positions-summary')).toHaveTextContent('Итого: 2,5 шт')
  })

  it('показывает пустой итог, когда утверждённых строк нет', async () => {
    const user = userEvent.setup()
    mockApi({ '/annual-sales-plans': { body: annual({ items: [] }) } })
    render(<AnnualSalesPlanPage user={COMMERCIAL} />)

    await user.click(await screen.findByRole('tab', { name: 'Итог по позициям' }))
    expect(screen.getByTestId('annual-positions-empty')).toHaveTextContent(
      'Утверждённых позиций пока нет',
    )
    expect(screen.queryByRole('link', { name: 'Скачать XLSX' })).toBeNull()
  })

  it('скачивает весь итог за год, даже если включён поиск', async () => {
    const user = userEvent.setup()
    mockApi({ '/annual-sales-plans': { body: annual() } })
    render(<AnnualSalesPlanPage user={COMMERCIAL} />)

    await user.click(await screen.findByRole('tab', { name: 'Итог по позициям' }))
    const link = screen.getByRole('link', { name: 'Скачать XLSX' })
    expect(link).toHaveAttribute('href', `/api/v1/annual-sales-plans/${YEAR}/positions.xlsx`)
    expect(link).toHaveAttribute('download')

    await user.type(screen.getByLabelText('Поиск по коду или названию позиции'), 'нет такой')
    expect(screen.getByTestId('annual-positions-empty')).toHaveTextContent('Ничего не найдено')
    expect(screen.getByRole('link', { name: 'Скачать XLSX' })).toHaveAttribute(
      'href',
      `/api/v1/annual-sales-plans/${YEAR}/positions.xlsx`,
    )
  })

  it('даёт скачать весь год для сравнения независимо от фильтра менеджера', async () => {
    const user = userEvent.setup()
    mockApi({ '/annual-sales-plans': { body: annual() } })
    render(<AnnualSalesPlanPage user={COMMERCIAL} />)

    const link = await screen.findByRole('link', { name: 'Скачать для сравнения XLSX' })
    expect(link).toHaveAttribute('href', `/api/v1/annual-sales-plans/${YEAR}/comparison.xlsx`)
    expect(link).toHaveAttribute('download')

    await user.selectOptions(screen.getByLabelText('Менеджер'), 'sm-1')
    expect(screen.getByRole('link', { name: 'Скачать для сравнения XLSX' })).toHaveAttribute(
      'href',
      `/api/v1/annual-sales-plans/${YEAR}/comparison.xlsx`,
    )
  })

  it('не показывает ссылку для сравнения, когда утверждённых строк нет', async () => {
    mockApi({ '/annual-sales-plans': { body: annual({ items: [] }) } })
    render(<AnnualSalesPlanPage user={COMMERCIAL} />)

    expect(await screen.findByTestId('annual-empty')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Скачать для сравнения XLSX' })).toBeNull()
  })

  it('реагирует на смену года в адресе', async () => {
    mockApi({ '/annual-sales-plans': { body: annual() } })
    const { rerender } = render(<AnnualSalesPlanPage user={COMMERCIAL} focus={[String(YEAR)]} />)
    expect(await screen.findByTestId('annual-year')).toHaveTextContent(String(YEAR))

    rerender(<AnnualSalesPlanPage user={COMMERCIAL} focus={[String(YEAR + 1)]} />)
    await waitFor(() => {
      expect(screen.getByTestId('annual-year')).toHaveTextContent(String(YEAR + 1))
    })
  })
})

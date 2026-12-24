import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuditEvent, SessionUser } from './api'
import { NotificationsPage } from './NotificationsPage'
import { PERMISSIONS } from './testPermissions'

const COMMERCIAL: SessionUser = {
  id: 'cd-1',
  login: 'commercial',
  full_name: 'Ольга Коммерческая',
  role: 'commercial_director',
  role_title: 'Коммерческий директор',
  permissions: PERMISSIONS.commercial_director,
}

function action(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: 'ev-action',
    seq: 3,
    created_at: '2026-10-27T10:00:00Z',
    action: 'sales_plan.submitted',
    action_title: 'План продаж отправлен на согласование',
    level: 'info',
    entity_kind: 'sales_plan',
    entity_id: 'plan-1',
    entity_label: 'Иван Петров, 2026',
    summary: 'План продаж на 2026 год отправлен на согласование',
    actor_name: 'Иван Петров',
    actor_role_title: 'Менеджер по продажам',
    year: 2026,
    month: null,
    read: false,
    link: '#/sales-plan/2026/plan-1',
    notification_kind: 'action',
    ...overrides,
  }
}

function change(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    ...action(),
    id: 'ev-change',
    seq: 2,
    action: 'sales_plan.approved',
    action_title: 'План продаж утверждён',
    summary: 'План продаж на 2026 год утверждён',
    read: true,
    link: '#/sales-plan/2026/plan-1',
    notification_kind: 'change',
    ...overrides,
  }
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function stubNotifications(initial: AuditEvent[]) {
  const rows = initial.map((row) => ({ ...row }))
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url.pathname === '/api/v1/messages' && method === 'GET') {
      const kind = url.searchParams.get('kind')
      const visible = rows.filter((row) =>
        kind === 'updates'
          ? row.notification_kind === 'change' || row.notification_kind === 'info'
          : kind
            ? row.notification_kind === kind
            : true,
      )
      const counts = { action: 0, change: 0, info: 0 }
      for (const row of rows) counts[row.notification_kind ?? 'change'] += 1
      const unread = rows.filter((row) => !row.read).length
      return json({
        rows: visible,
        unread,
        total: visible.length,
        action_unread: rows.filter((row) => !row.read && row.notification_kind === 'action').length,
        counts,
        unread_counts: {
          action: rows.filter((r) => !r.read && r.notification_kind === 'action').length,
          change: rows.filter((r) => !r.read && r.notification_kind === 'change').length,
          info: rows.filter((r) => !r.read && r.notification_kind === 'info').length,
        },
      })
    }
    if (url.pathname === '/api/v1/messages/read' && method === 'POST') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { ids: string[] }
      for (const row of rows) if (payload.ids.includes(row.id)) row.read = true
      return json({
        unread: rows.filter((row) => !row.read).length,
        action_unread: rows.filter((row) => !row.read && row.notification_kind === 'action').length,
      })
    }
    if (url.pathname === '/api/v1/messages/read-all' && method === 'POST') {
      for (const row of rows) row.read = true
      return json({ unread: 0, action_unread: 0 })
    }
    return new Response(JSON.stringify({ detail: `нет мока для ${url.pathname}` }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  return rows
}

describe('Страница «Уведомления»', () => {
  beforeEach(() => {
    window.location.hash = ''
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('показывает решения отдельно, фильтрует по типу и открывает карточку выбранного', async () => {
    const user = userEvent.setup()
    const rows = stubNotifications([
      action(),
      change(),
      change({
        id: 'ev-info',
        seq: 1,
        notification_kind: 'info',
        action: 'purchase_plan.carryover',
        action_title: 'Недобор плана: остаток сырья',
        summary: 'Продажи ниже плана — поставку можно сдвинуть',
      }),
    ])
    const onUnread = vi.fn()
    render(<NotificationsPage user={COMMERCIAL} onUnreadChange={onUnread} />)

    expect(await screen.findByTestId('notice-row-ev-action')).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'План продаж отправлен на согласование' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /Требуют действия 1/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(onUnread).toHaveBeenCalledWith(1)
    // Вкладка «Требуют действия» не показывает изменения.
    expect(screen.queryByTestId('notice-row-ev-change')).toBeNull()

    await user.click(screen.getByRole('tab', { name: /Изменения 2/ }))
    expect(await screen.findByTestId('notice-row-ev-change')).toBeInTheDocument()
    expect(await screen.findByTestId('notice-row-ev-info')).toBeInTheDocument()
    expect(screen.queryByTestId('notice-row-ev-action')).toBeNull()

    await user.click(screen.getByRole('tab', { name: /Все 3/ }))
    expect(await screen.findByTestId('notice-row-ev-action')).toBeInTheDocument()
    expect(screen.getByTestId('notice-row-ev-change')).toBeInTheDocument()

    expect(rows).toHaveLength(3)
    const calls = vi.mocked(fetch).mock.calls.map(([url]) => String(url))
    expect(calls.some((url) => url.includes('kind=updates'))).toBe(true)
  })

  it('отмечает выбранное прочитанным и сообщает новый счётчик наверх', async () => {
    const user = userEvent.setup()
    stubNotifications([action()])
    const onUnread = vi.fn()
    render(<NotificationsPage user={COMMERCIAL} onUnreadChange={onUnread} />)

    await screen.findByTestId('notice-row-ev-action')
    await user.click(screen.getByRole('button', { name: 'Отметить прочитанным' }))

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Отметить прочитанным' })).toBeNull()
    })
    expect(screen.getAllByText('Прочитано').length).toBeGreaterThan(0)
    expect(onUnread).toHaveBeenLastCalledWith(0)
    const post = vi
      .mocked(fetch)
      .mock.calls.find(([url]) => String(url).includes('/api/v1/messages/read'))
    expect(post).toBeDefined()
  })

  it('открывает объект: сначала отмечает сообщение прочитанным, затем меняет адрес', async () => {
    const user = userEvent.setup()
    stubNotifications([action()])
    render(<NotificationsPage user={COMMERCIAL} />)

    await screen.findByTestId('notice-row-ev-action')
    await user.click(screen.getByRole('button', { name: 'Открыть объект' }))
    await waitFor(() => {
      expect(window.location.hash).toBe('#/sales-plan/2026/plan-1')
    })
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.body ?? '{}'))).toEqual({
      ids: ['ev-action'],
    })
  })

  it('при пустом списке решений показывает спокойное пустое состояние', async () => {
    stubNotifications([change()])
    render(<NotificationsPage user={COMMERCIAL} />)

    expect(await screen.findByTestId('notices-empty')).toHaveTextContent(
      'Нет решений, ожидающих вас',
    )
    expect(screen.getByText('Выберите уведомление слева')).toBeInTheDocument()
  })
})

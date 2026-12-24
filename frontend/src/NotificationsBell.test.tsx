import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuditEvent } from './api'
import { mockApi } from './apiMock'
import { NotificationsBell } from './NotificationsBell'

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: 'ev-action',
    seq: 2,
    created_at: '2026-10-27T10:00:00Z',
    action: 'sales_plan.submitted',
    action_title: 'План продаж отправлен на согласование',
    level: 'info',
    entity_kind: 'sales_plan',
    entity_id: 'plan-1',
    entity_label: 'Менеджер по продажам (демо), 2026',
    summary: 'План продаж на 2026 год отправлен на согласование',
    actor_name: 'Менеджер по продажам (демо)',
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
  return event({
    id: 'ev-change',
    action: 'sales_plan.approved',
    action_title: 'План продаж утверждён',
    summary: 'План продаж на 2026 год утверждён',
    notification_kind: 'change',
    link: null,
    ...overrides,
  })
}

function messages(
  rows: AuditEvent[] = [event(), change()],
  actionUnread = 1,
): {
  rows: AuditEvent[]
  unread: number
  total: number
  action_unread: number
  counts: { action: number; change: number; info: number }
  unread_counts: { action: number; change: number; info: number }
} {
  const counts = { action: 0, change: 0, info: 0 }
  const unreadCounts = { action: 0, change: 0, info: 0 }
  for (const row of rows) {
    const kind = row.notification_kind ?? 'change'
    counts[kind] += 1
    if (!row.read) unreadCounts[kind] += 1
  }
  return {
    rows,
    unread: rows.length,
    total: rows.length,
    action_unread: actionUnread,
    counts,
    unread_counts: unreadCounts,
  }
}

function routes(rows: AuditEvent[] = [event(), change()], actionUnread = 1) {
  return {
    '/api/v1/messages/count': {
      body: { unread: rows.length, action_unread: actionUnread },
    },
    'POST /api/v1/messages/read-all': { body: { unread: 0, action_unread: 0 } },
    'POST /api/v1/messages/read': { body: { unread: rows.length - 1, action_unread: 0 } },
    '/api/v1/messages': { body: messages(rows, actionUnread) },
  }
}

function renderBell(onOpenNotifications = vi.fn(), onOpenJournal = vi.fn()) {
  const onUnreadChange = vi.fn()
  render(
    <NotificationsBell
      onOpenNotifications={onOpenNotifications}
      onOpenJournal={onOpenJournal}
      onUnreadChange={onUnreadChange}
    />,
  )
  return { onOpenNotifications, onOpenJournal, onUnreadChange }
}

describe('Колокольчик — компактный центр уведомлений', () => {
  beforeEach(() => {
    window.location.hash = ''
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('показывает число действий, а не всех непрочитанных, и делит ленту на вкладки', async () => {
    const user = userEvent.setup()
    mockApi(routes())
    renderBell()

    const badge = await screen.findByTestId('bell-badge')
    expect(badge).toHaveTextContent('1')
    await user.click(screen.getByLabelText('Уведомления, требуют действия: 1'))

    expect(await screen.findByRole('dialog', { name: 'Уведомления' })).toBeInTheDocument()
    expect(screen.getByTestId('bell-row-ev-action')).toBeInTheDocument()
    expect(screen.queryByTestId('bell-row-ev-change')).toBeNull()

    await user.click(screen.getByRole('tab', { name: /Изменения/ }))
    expect(await screen.findByTestId('bell-row-ev-change')).toBeInTheDocument()
    expect(screen.queryByTestId('bell-row-ev-action')).toBeNull()
  })

  it('отмечает всё прочитанным и убирает бейдж', async () => {
    const user = userEvent.setup()
    mockApi(routes())
    renderBell()

    await screen.findByTestId('bell-badge')
    await user.click(screen.getByLabelText('Уведомления, требуют действия: 1'))
    await user.click(screen.getByRole('button', { name: 'Отметить всё прочитанным' }))

    await waitFor(() => {
      expect(screen.queryByTestId('bell-badge')).toBeNull()
    })
    expect(await screen.findByTestId('bell-empty')).toHaveTextContent('Нет решений, ожидающих вас')
  })

  it('щелчок по уведомлению отмечает его прочитанным, закрывает панель и открывает объект', async () => {
    const user = userEvent.setup()
    mockApi(routes())
    renderBell()

    await user.click(await screen.findByLabelText('Уведомления, требуют действия: 1'))
    await user.click(await screen.findByTestId('bell-row-ev-action'))

    await waitFor(() => {
      expect(window.location.hash).toBe('#/sales-plan/2026/plan-1')
    })
    expect(screen.queryByRole('dialog', { name: 'Уведомления' })).toBeNull()
    const post = vi
      .mocked(fetch)
      .mock.calls.find(([url]) => String(url).includes('/api/v1/messages/read'))
    expect(post).toBeDefined()
  })

  it('закрывается по Esc и возвращает фокус на колокольчик', async () => {
    const user = userEvent.setup()
    mockApi(routes())
    renderBell()

    const trigger = await screen.findByLabelText('Уведомления, требуют действия: 1')
    await user.click(trigger)
    await screen.findByRole('dialog', { name: 'Уведомления' })
    await user.keyboard('{Escape}')

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Уведомления' })).toBeNull()
    })
    expect(trigger).toHaveFocus()
  })

  it('ведёт на полную страницу и в отдельный журнал действий', async () => {
    const user = userEvent.setup()
    mockApi(routes())
    const { onOpenNotifications, onOpenJournal } = renderBell()

    await user.click(await screen.findByLabelText('Уведомления, требуют действия: 1'))
    await user.click(await screen.findByRole('button', { name: 'Все уведомления →' }))
    expect(onOpenNotifications).toHaveBeenCalledTimes(1)

    await user.click(screen.getByLabelText('Уведомления, требуют действия: 1'))
    await user.click(await screen.findByRole('button', { name: 'Журнал →' }))
    expect(onOpenJournal).toHaveBeenCalledTimes(1)
  })
})

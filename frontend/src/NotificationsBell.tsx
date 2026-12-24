import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AuditEvent, NotificationKind } from './api'
import {
  errorMessage,
  fetchMessages,
  fetchUnreadCount,
  markAllMessagesRead,
  markMessagesRead,
} from './api'

type Props = {
  /** Переход ко всем уведомлениям. */
  onOpenNotifications: () => void
  /** Переход в журнал действий. */
  onOpenJournal: () => void
  /** Число непрочитанных действий для бейджа в меню. */
  onUnreadChange?: (actionUnread: number) => void
  /** Внешний счётчик, если его изменил экран уведомлений или журнала. */
  actionUnread?: number
  /** Должности авторов видит только администратор. */
  showRoles?: boolean
}

type Counts = { action: number; change: number; info: number }

const ZERO_COUNTS: Counts = { action: 0, change: 0, info: 0 }
const BELL_LIMIT = 50

function kindOf(row: AuditEvent): NotificationKind {
  return row.notification_kind ?? 'change'
}

function formatWhen(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const diff = Date.now() - date.getTime()
  if (diff >= 0 && diff < 60 * 60 * 1000) {
    return `${Math.max(1, Math.floor(diff / 60000))} мин`
  }
  if (diff >= 0 && diff < 24 * 60 * 60 * 1000) {
    return `сегодня, ${date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`
  }
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function normalizeCounts(raw: Partial<Counts> | undefined, rows: AuditEvent[]): Counts {
  if (raw) {
    return {
      action: raw.action ?? 0,
      change: raw.change ?? 0,
      info: raw.info ?? 0,
    }
  }
  const counts = { ...ZERO_COUNTS }
  for (const row of rows) counts[kindOf(row)] += 1
  return counts
}

function actorLine(row: AuditEvent, showRoles: boolean): string {
  const actor = row.actor_name ?? 'Система'
  if (!showRoles || !row.actor_role_title) return actor
  if (actor.toLowerCase().startsWith(row.actor_role_title.toLowerCase())) return actor
  return `${actor} · ${row.actor_role_title}`
}

/**
 * Центр уведомлений из колокольчика.
 *
 * Пока это быстрый путь: только непрочитанное, два типа и переход к объекту.
 * Щелчок по строке отмечает её прочитанной и, если есть ссылка, открывает объект.
 * Полный список и прочитанная история живут на странице «Уведомления».
 */
export function NotificationsBell({
  onOpenNotifications,
  onOpenJournal,
  onUnreadChange,
  actionUnread: controlledActionUnread,
  showRoles = false,
}: Props) {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'action' | 'updates'>('action')
  const [rows, setRows] = useState<AuditEvent[]>([])
  const [unread, setUnread] = useState(0)
  const [actionUnread, setActionUnread] = useState(0)
  const [counts, setCounts] = useState<Counts>(ZERO_COUNTS)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)

  const publishCount = useCallback(
    (nextAction: number) => {
      setActionUnread(nextAction)
      onUnreadChange?.(nextAction)
    },
    [onUnreadChange],
  )

  const refreshCount = useCallback(async () => {
    try {
      const data = await fetchUnreadCount()
      setUnread(data.unread)
      publishCount(data.action_unread ?? data.unread)
    } catch {
      // Колокольчик не должен мешать работе: ошибку счётчика молча пропускаем.
    }
  }, [publishCount])

  useEffect(() => {
    void refreshCount()
  }, [refreshCount])

  useEffect(() => {
    if (controlledActionUnread !== undefined) setActionUnread(controlledActionUnread)
  }, [controlledActionUnread])

  const loadMessages = useCallback(async () => {
    const data = await fetchMessages({ unread: true, limit: BELL_LIMIT })
    setRows(data.rows)
    setUnread(data.unread)
    publishCount(data.action_unread ?? data.rows.filter((row) => kindOf(row) === 'action').length)
    setCounts(normalizeCounts(data.unread_counts, data.rows))
    setLoaded(true)
    setError('')
  }, [publishCount])

  const close = useCallback(() => {
    setOpen(false)
    window.setTimeout(() => triggerRef.current?.focus(), 0)
  }, [])

  const showPanel = async () => {
    if (open) {
      close()
      return
    }
    setOpen(true)
    try {
      await loadMessages()
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  useEffect(() => {
    if (!open) return
    closeRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close()
        return
      }
      if (event.key !== 'Tab' || !panelRef.current) return
      const focusable = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((node) => node.getClientRects().length > 0)
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!first || !last) return
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, close])

  const readAll = async () => {
    setBusy(true)
    try {
      const data = await markAllMessagesRead()
      setUnread(data.unread)
      publishCount(data.action_unread ?? 0)
      setRows([])
      setCounts(ZERO_COUNTS)
      setError('')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const openRow = async (row: AuditEvent) => {
    const kind = kindOf(row)
    setRows((current) => current.filter((item) => item.id !== row.id))
    setCounts((current) => ({ ...current, [kind]: Math.max(0, current[kind] - 1) }))
    if (kind === 'action') publishCount(Math.max(0, actionUnread - 1))
    setError('')
    try {
      const data = await markMessagesRead([row.id])
      setUnread(data.unread)
      publishCount(
        data.action_unread ?? (kind === 'action' ? Math.max(0, actionUnread - 1) : actionUnread),
      )
    } catch (err) {
      setError(errorMessage(err))
      void loadMessages().catch(() => undefined)
      void refreshCount()
    }
    if (row.link) {
      setOpen(false)
      window.location.hash = row.link
    }
  }

  const visibleRows = rows.filter((row) =>
    tab === 'action' ? kindOf(row) === 'action' : kindOf(row) !== 'action',
  )
  const updateCount = counts.change + counts.info
  const subtitle =
    actionUnread > 0
      ? `${actionUnread} ${plural(actionUnread, ['решение ждёт', 'решения ждут', 'решений ждут'])} вас. Остальное — в журнале и карточках объектов.`
      : 'Новых решений нет. Изменения и история — ниже.'

  return (
    <div className="notif-bell">
      <button
        type="button"
        ref={triggerRef}
        className={actionUnread > 0 ? 'notif-bell-button has-unread' : 'notif-bell-button'}
        aria-label={`Уведомления, требуют действия: ${actionUnread}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => void showPanel()}
      >
        <svg
          className="notif-bell-icon"
          viewBox="0 0 24 24"
          width="18"
          height="18"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M18 8a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6" />
          <path d="M10.3 19a2 2 0 0 0 3.4 0" />
        </svg>
        <span className="notif-bell-label">Уведомления</span>
        {actionUnread > 0 ? (
          <span className="notif-bell-badge" data-testid="bell-badge">
            {actionUnread > 99 ? '99+' : actionUnread}
          </span>
        ) : null}
      </button>

      {open
        ? createPortal(
            <>
              <div className="notif-scrim" onClick={close} aria-hidden="true" />
              <div
                className="notif-drawer"
                role="dialog"
                aria-modal="true"
                aria-label="Уведомления"
                ref={panelRef}
                data-testid="notif-drawer"
              >
                <div className="notif-drawer-head">
                  <div>
                    <div className="notif-eyebrow">Центр уведомлений</div>
                    <h2>Уведомления</h2>
                  </div>
                  <div className="notif-tools">
                    <button
                      type="button"
                      className="notif-tool"
                      aria-label="Отметить всё прочитанным"
                      title="Отметить всё прочитанным"
                      disabled={busy || unread === 0}
                      onClick={() => void readAll()}
                    >
                      <svg
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="m5 12 4.5 4.5L19 7" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      ref={closeRef}
                      className="notif-tool"
                      aria-label="Закрыть уведомления"
                      title="Закрыть"
                      onClick={close}
                    >
                      <svg
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                      >
                        <path d="m6 6 12 12M18 6 6 18" />
                      </svg>
                    </button>
                  </div>
                </div>
                <p className="notif-sub">{subtitle}</p>
                <div className="notif-tabs" role="tablist" aria-label="Тип уведомлений">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'action'}
                    className={tab === 'action' ? 'notif-tab active' : 'notif-tab'}
                    onClick={() => setTab('action')}
                  >
                    Требуют действия <span className="notif-count">{counts.action}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === 'updates'}
                    className={tab === 'updates' ? 'notif-tab active' : 'notif-tab'}
                    onClick={() => setTab('updates')}
                  >
                    Изменения <span className="notif-count">{updateCount}</span>
                  </button>
                </div>

                <div className="notif-scroll">
                  {error ? <p className="hint error">{error}</p> : null}
                  {!loaded && !error ? <p className="hint">Загрузка…</p> : null}
                  {loaded && visibleRows.length === 0 ? (
                    <div className="notif-empty" data-testid="bell-empty">
                      <strong>
                        {tab === 'action' ? 'Нет решений, ожидающих вас.' : 'Новых изменений нет.'}
                      </strong>
                      <span>Прочитанная история остаётся в уведомлениях и журнале.</span>
                    </div>
                  ) : (
                    <div className="notif-list" data-testid="bell-list">
                      {visibleRows.map((row) => (
                        <button
                          type="button"
                          className={
                            kindOf(row) === 'action'
                              ? 'notif-item is-action'
                              : 'notif-item is-update'
                          }
                          key={row.id}
                          data-testid={`bell-row-${row.id}`}
                          aria-label={`${row.action_title}: ${row.summary}`}
                          onClick={() => void openRow(row)}
                        >
                          <span className="notif-item-icon" aria-hidden="true">
                            {kindOf(row) === 'action' ? (
                              <svg
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.7"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="M5 3h9l5 5v13H5z" />
                                <path d="M14 3v5h5M8.5 14.5l2.3 2.3 4.5-5" />
                              </svg>
                            ) : (
                              <svg
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.7"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <circle cx="12" cy="12" r="8.5" />
                                <path d="m8 12 2.5 2.5L16 9" />
                              </svg>
                            )}
                          </span>
                          <span className="notif-item-copy">
                            <span className="notif-item-top">
                              <span className="notif-item-kind">
                                {kindOf(row) === 'action'
                                  ? 'Требует действия'
                                  : kindOf(row) === 'info'
                                    ? 'Для сведения'
                                    : 'Изменение'}
                              </span>
                              <span className="notif-item-when">{formatWhen(row.created_at)}</span>
                            </span>
                            <span className="notif-item-title">{row.action_title}</span>
                            <span className="notif-item-desc">{row.summary}</span>
                            <span className="notif-item-meta">{actorLine(row, showRoles)}</span>
                          </span>
                          {row.link ? (
                            <span className="notif-item-go" aria-hidden="true">
                              <svg
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="M5 12h14M13 6l6 6-6 6" />
                              </svg>
                            </span>
                          ) : null}
                        </button>
                      ))}
                    </div>
                  )}
                  {unread > rows.length && loaded ? (
                    <p className="notif-more">
                      Показаны первые {BELL_LIMIT} — остальные в разделе «Уведомления».
                    </p>
                  ) : null}
                  <div className="notif-quiet">
                    <span>Автосохранения и технические записи не показываются в колокольчике.</span>
                    <button
                      type="button"
                      className="notif-text-link"
                      onClick={() => {
                        setOpen(false)
                        onOpenJournal()
                      }}
                    >
                      Журнал →
                    </button>
                  </div>
                </div>

                <div className="notif-drawer-foot">
                  <button
                    type="button"
                    className="notif-all"
                    onClick={() => {
                      setOpen(false)
                      onOpenNotifications()
                    }}
                  >
                    Все уведомления →
                  </button>
                </div>
              </div>
            </>,
            document.body,
          )
        : null}
    </div>
  )
}

function plural(count: number, forms: [string, string, string]): string {
  const mod10 = count % 10
  const mod100 = count % 100
  if (mod10 === 1 && mod100 !== 11) return forms[0]
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1]
  return forms[2]
}

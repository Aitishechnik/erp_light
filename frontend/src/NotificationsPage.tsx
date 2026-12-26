import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AuditEvent,
  MessageFilter,
  NotificationCounts,
  NotificationKind,
  SessionUser,
} from './api'
import { errorMessage, fetchMessages, markAllMessagesRead, markMessagesRead } from './api'
import { PageHelp } from './PageHelp'

type Props = {
  user: SessionUser
  onUnreadChange?: (actionUnread: number) => void
}

const PAGE_SIZE = 100
const EMPTY_COUNTS: NotificationCounts = { action: 0, change: 0, info: 0 }

function kindOf(row: AuditEvent): NotificationKind {
  return row.notification_kind ?? 'change'
}

function kindLabel(kind: NotificationKind): string {
  if (kind === 'action') return 'Требует действия'
  if (kind === 'info') return 'Для сведения'
  return 'Изменение'
}

function formatTime(value: string): string {
  return new Date(value).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatWhen(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const diff = Date.now() - date.getTime()
  if (diff >= 0 && diff < 60 * 60 * 1000) {
    return `${Math.max(1, Math.floor(diff / 60000))} мин`
  }
  if (diff >= 0 && diff < 24 * 60 * 60 * 1000) {
    return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })
}

function initials(name: string | null): string {
  if (!name) return 'С'
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .map((part) => part[0])
      .slice(0, 2)
      .join('') || '—'
  )
}

function normalizeCounts(
  raw: Partial<NotificationCounts> | undefined,
  rows: AuditEvent[],
): NotificationCounts {
  if (raw) return { ...EMPTY_COUNTS, ...raw }
  const result = { ...EMPTY_COUNTS }
  for (const row of rows) result[kindOf(row)] += 1
  return result
}

function NoticeIcon({ kind }: { kind: NotificationKind }) {
  if (kind === 'action') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M5 3h9l5 5v13H5z" />
        <path d="M14 3v5h5M8.5 14.5l2.3 2.3 4.5-5" />
      </svg>
    )
  }
  if (kind === 'info') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="8.5" />
        <path d="M12 11v5M12 7.7v.3" />
      </svg>
    )
  }
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8 12 2.5 2.5L16 9" />
    </svg>
  )
}

type RowGroup = { title: string; rows: AuditEvent[] }

function groupRows(rows: AuditEvent[], filter: MessageFilter): RowGroup[] {
  const action = rows.filter((row) => kindOf(row) === 'action')
  const change = rows.filter((row) => kindOf(row) === 'change')
  const info = rows.filter((row) => kindOf(row) === 'info')
  if (filter === 'action') {
    return action.length > 0 ? [{ title: 'Требуют действия', rows: action }] : []
  }
  if (filter === 'updates') {
    return [
      { title: 'Изменения', rows: change },
      { title: 'Для сведения', rows: info },
    ].filter((group) => group.rows.length > 0)
  }
  return [
    { title: 'Требуют действия', rows: action },
    { title: 'Изменения', rows: change },
    { title: 'Для сведения', rows: info },
  ].filter((group) => group.rows.length > 0)
}

const HINT_BY_KIND: Record<NotificationKind, string> = {
  action: 'Откройте объект и примите решение. После этого отметьте сообщение прочитанным.',
  change: 'Объект уже изменился. Открывать его необязательно — это ваша лента изменений.',
  info: 'Это информационный сигнал. Действий с вашей стороны не требуется.',
}

/**
 * Инбокс уведомлений: слева — решения и изменения, справа — выбранное событие
 * с объяснением и переходом к объекту. Журнал действий живёт на отдельной странице.
 */
export function NotificationsPage({ user, onUnreadChange }: Props) {
  const [filter, setFilter] = useState<MessageFilter>('action')
  const [rows, setRows] = useState<AuditEvent[]>([])
  const [counts, setCounts] = useState<NotificationCounts>(EMPTY_COUNTS)
  const [unread, setUnread] = useState(0)
  const [actionUnread, setActionUnread] = useState(0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [hasMore, setHasMore] = useState(false)
  const requestVersion = useRef(0)

  const publishActionUnread = useCallback(
    (next: number) => {
      setActionUnread(next)
      onUnreadChange?.(next)
    },
    [onUnreadChange],
  )

  const loadFirst = useCallback(async () => {
    const version = ++requestVersion.current
    setLoading(true)
    setError('')
    try {
      const data = await fetchMessages({
        limit: PAGE_SIZE,
        kind: filter === 'all' ? undefined : filter,
      })
      if (version !== requestVersion.current) return
      setRows(data.rows)
      setHasMore(data.rows.length < data.total)
      setCounts(normalizeCounts(data.counts, data.rows))
      setUnread(data.unread)
      publishActionUnread(
        data.action_unread ?? data.rows.filter((row) => kindOf(row) === 'action').length,
      )
      setSelectedId((current) => {
        if (current && data.rows.some((row) => row.id === current)) return current
        return data.rows.find((row) => !row.read)?.id ?? data.rows[0]?.id ?? null
      })
    } catch (err) {
      if (version === requestVersion.current) setError(errorMessage(err))
    } finally {
      if (version === requestVersion.current) setLoading(false)
    }
  }, [filter, publishActionUnread])

  useEffect(() => {
    setSelectedId(null)
    void loadFirst()
  }, [loadFirst])

  const loadMore = async () => {
    const last = rows[rows.length - 1]
    if (!last?.seq) return
    setBusy(true)
    setError('')
    try {
      const data = await fetchMessages({
        limit: PAGE_SIZE,
        kind: filter === 'all' ? undefined : filter,
        beforeSeq: last.seq,
      })
      setRows((current) => {
        const known = new Set(current.map((row) => row.id))
        return [...current, ...data.rows.filter((row) => !known.has(row.id))]
      })
      setHasMore(rows.length + data.rows.length < data.total)
      setCounts(normalizeCounts(data.counts, data.rows))
      setUnread(data.unread)
      publishActionUnread(data.action_unread ?? actionUnread)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const markRead = async (row: AuditEvent) => {
    if (row.read) return
    setBusy(true)
    setError('')
    try {
      const data = await markMessagesRead([row.id])
      setRows((current) =>
        current.map((item) => (item.id === row.id ? { ...item, read: true } : item)),
      )
      setUnread(data.unread)
      publishActionUnread(data.action_unread ?? actionUnread)
    } catch (err) {
      setError(errorMessage(err))
      void loadFirst()
    } finally {
      setBusy(false)
    }
  }

  const markAllRead = async () => {
    setBusy(true)
    setError('')
    try {
      const data = await markAllMessagesRead()
      setRows((current) => current.map((row) => ({ ...row, read: true })))
      setUnread(data.unread)
      publishActionUnread(data.action_unread ?? 0)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const openRow = async (row: AuditEvent) => {
    if (!row.read) await markRead(row)
    if (row.link) window.location.hash = row.link
  }

  const selected = rows.find((row) => row.id === selectedId) ?? null
  const groups = useMemo(() => groupRows(rows, filter), [rows, filter])
  const updatesCount = counts.change + counts.info
  const allCount = counts.action + updatesCount

  return (
    <section className="notices-page" data-testid="notifications-page">
      <header className="page-head notices-head">
        <div>
          <div className="notices-eyebrow">Центр уведомлений</div>
          <h1>Уведомления</h1>
          <p className="notices-sub">
            Сначала — то, что ждёт вашего решения. Остальное — в хронологии объекта и журнале
            действий, без повторных сигналов.
          </p>
          <PageHelp>
            Здесь только адресованные вам уведомления: действия, изменения и сведения. События,
            адресованные другим сотрудникам, ваши собственные действия, автосохранения и технические
            записи остаются в журнале. {user.role_title}.
          </PageHelp>
        </div>
        <div className="notices-head-actions">
          <button
            type="button"
            className="btn"
            disabled={busy || unread === 0}
            onClick={() => void markAllRead()}
          >
            Отметить всё прочитанным
          </button>
        </div>
      </header>

      <div className="notices-tabs" role="tablist" aria-label="Фильтр уведомлений">
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'action'}
          className={filter === 'action' ? 'notices-tab active' : 'notices-tab'}
          onClick={() => setFilter('action')}
        >
          Требуют действия <span className="notices-tab-count">{counts.action}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'updates'}
          className={filter === 'updates' ? 'notices-tab active' : 'notices-tab'}
          onClick={() => setFilter('updates')}
        >
          Изменения <span className="notices-tab-count">{updatesCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'all'}
          className={filter === 'all' ? 'notices-tab active' : 'notices-tab'}
          onClick={() => setFilter('all')}
        >
          Все <span className="notices-tab-count">{allCount}</span>
        </button>
        <span className="notices-tab-note">Выберите сообщение слева</span>
      </div>

      {error ? <p className="hint error">{error}</p> : null}
      <div className="notices-inbox">
        <section className="notices-list" aria-label="Список уведомлений">
          {loading ? <p className="hint notices-state">Загрузка…</p> : null}
          {!loading && rows.length === 0 ? (
            <div className="notices-empty" data-testid="notices-empty">
              <strong>
                {filter === 'action'
                  ? 'Нет решений, ожидающих вас.'
                  : filter === 'updates'
                    ? 'Новых изменений нет.'
                    : 'Уведомлений пока нет.'}
              </strong>
              <span>Прочитанная история и технические события остаются в журнале действий.</span>
            </div>
          ) : null}
          {groups.map((group) => (
            <div key={group.title}>
              <div className="notices-group">
                <span>{group.title}</span>
                <span>{group.rows.length}</span>
              </div>
              {group.rows.map((row) => {
                const kind = kindOf(row)
                const active = row.id === selectedId
                return (
                  <button
                    type="button"
                    key={row.id}
                    className={
                      active
                        ? `notice-row notice-row--${kind} selected`
                        : `notice-row notice-row--${kind}`
                    }
                    aria-pressed={active}
                    data-testid={`notice-row-${row.id}`}
                    onClick={() => setSelectedId(row.id)}
                  >
                    <span className="notice-row-icon" aria-hidden="true">
                      <NoticeIcon kind={kind} />
                    </span>
                    <span className="notice-row-copy">
                      <span className="notice-row-top">
                        <span className="notice-row-title">{row.action_title}</span>
                        <span className="notice-row-time">{formatWhen(row.created_at)}</span>
                      </span>
                      <span className="notice-row-summary">{row.summary}</span>
                      <span className="notice-row-meta">
                        <span className={`notice-kind notice-kind--${kind}`}>
                          {kindLabel(kind)}
                        </span>
                        <span>{row.actor_name ?? 'Система'}</span>
                        {!row.read ? (
                          <span className="notice-unread-dot" role="img" aria-label="Новое" />
                        ) : null}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          ))}
          {hasMore ? (
            <div className="notices-load-more">
              <button type="button" className="btn" disabled={busy} onClick={() => void loadMore()}>
                Показать ещё
              </button>
            </div>
          ) : null}
        </section>

        <article className="notices-detail" aria-label="Выбранное уведомление">
          {selected ? (
            <>
              <div className="notices-detail-kicker">
                <span className={`notice-kicker-dot notice-kicker-dot--${kindOf(selected)}`} />
                <span>{kindLabel(kindOf(selected))}</span>
                <span className="notices-detail-time">{formatTime(selected.created_at)}</span>
              </div>
              <h2>{selected.action_title}</h2>
              <p className="notices-lead">{selected.summary}</p>
              <div className="notices-actor">
                <div className="notices-avatar">{initials(selected.actor_name)}</div>
                <div className="notices-actor-copy">
                  <strong>{selected.actor_name ?? 'Система'}</strong>
                  <span>{selected.actor_role_title ?? 'Служебное событие'}</span>
                </div>
                <span className="notices-status">{selected.read ? 'Прочитано' : 'Новое'}</span>
              </div>
              <div className="notices-rule" />
              <div className="notices-facts">
                <div>
                  <span>Тип</span>
                  <strong>{kindLabel(kindOf(selected))}</strong>
                </div>
                <div>
                  <span>Объект</span>
                  <strong>{selected.entity_label ?? 'Без объекта'}</strong>
                </div>
                <div>
                  <span>Получено</span>
                  <strong>{formatTime(selected.created_at)}</strong>
                </div>
              </div>
              <div className="notices-hint">
                <div className="notices-hint-icon">
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
                  </svg>
                </div>
                <div>
                  <strong>Что сделать</strong>
                  <p>{HINT_BY_KIND[kindOf(selected)]}</p>
                </div>
              </div>
              <div className="notices-actions">
                {selected.link ? (
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busy}
                    onClick={() => void openRow(selected)}
                  >
                    Открыть объект
                  </button>
                ) : null}
                {!selected.read ? (
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => void markRead(selected)}
                  >
                    Отметить прочитанным
                  </button>
                ) : (
                  <span className="notices-read">Прочитано</span>
                )}
              </div>
              <div className="notices-detail-foot">
                <span>Автосохранения и технические записи в ленту не попадают.</span>
                <a href="#/journal">Журнал действий →</a>
              </div>
            </>
          ) : (
            <div className="notices-detail-empty">
              <strong>Выберите уведомление слева</strong>
              <span>Здесь появится суть события и переход к объекту.</span>
            </div>
          )}
        </article>
      </div>
    </section>
  )
}

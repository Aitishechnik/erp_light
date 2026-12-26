import { useCallback, useEffect, useRef, useState } from 'react'
import type { AuditEvent, SessionUser } from './api'
import {
  can,
  cleanupJournal,
  errorMessage,
  fetchCleanupSuggestion,
  fetchJournal,
  isAdmin,
  scopeOf,
} from './api'
import { PageHelp } from './PageHelp'

type Props = { user: SessionUser }

const JOURNAL_PAGE = 100

function plural(count: number, forms: [string, string, string]): string {
  const mod10 = count % 10
  const mod100 = count % 100
  if (mod10 === 1 && mod100 !== 11) return forms[0]
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1]
  return forms[2]
}

/** Роль под именем не дублируем: «Коммерческий директор (демо)» + «Коммерческий директор». */
function showRole(row: AuditEvent): boolean {
  const role = row.actor_role_title
  const name = row.actor_name
  if (!role || !name) return false
  return !name.toLowerCase().startsWith(role.toLowerCase())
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

/**
 * Журнал действий: след для аудита, без смешения с персональным инбоксом.
 *
 * Поиск, уровень и курсор выполняет сервер. Это важно: после тысяч
 * автосохранений старые важные события не должны теряться в первых 100 строках.
 */
export function JournalPage({ user }: Props) {
  const [rows, setRows] = useState<AuditEvent[]>([])
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState<'info' | 'critical' | ''>('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [cleanup, setCleanup] = useState<{ year: number; events: number } | null>(null)
  const requestVersion = useRef(0)
  const mayViewJournal = can(user, 'journal', 'view')
  const mayCleanup = can(user, 'journal', 'cleanup')

  // Ввод в поиске не должен посылать запрос на каждую букву.
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 300)
    return () => window.clearTimeout(timer)
  }, [search])

  const reload = useCallback(async () => {
    if (!mayViewJournal) return
    const version = ++requestVersion.current
    setBusy(true)
    setError('')
    try {
      const data = await fetchJournal({
        limit: JOURNAL_PAGE,
        q: query || undefined,
        level: level || undefined,
      })
      if (version !== requestVersion.current) return
      setRows(data)
      setHasMore(data.length === JOURNAL_PAGE)
      setLoaded(true)
    } catch (err) {
      if (version === requestVersion.current) setError(errorMessage(err))
    } finally {
      if (version === requestVersion.current) setBusy(false)
    }
  }, [mayViewJournal, query, level])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    if (!mayCleanup) return
    fetchCleanupSuggestion()
      .then(setCleanup)
      .catch(() => setCleanup(null))
  }, [mayCleanup])

  const loadMore = async () => {
    const last = rows[rows.length - 1]
    if (!last?.seq) return
    setBusy(true)
    setError('')
    try {
      const data = await fetchJournal({
        limit: JOURNAL_PAGE,
        beforeSeq: last.seq,
        q: query || undefined,
        level: level || undefined,
      })
      setRows((current) => {
        const known = new Set(current.map((row) => row.id))
        return [...current, ...data.filter((row) => !known.has(row.id))]
      })
      setHasMore(data.length === JOURNAL_PAGE)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const cleanUp = async () => {
    if (!cleanup) return
    if (!window.confirm(`Удалить записи журнала за ${cleanup.year} год? Действие необратимо.`)) {
      return
    }
    setBusy(true)
    setNotice('')
    try {
      const done = await cleanupJournal(cleanup.year)
      setCleanup(null)
      setNotice(`Журнал за ${cleanup.year} год очищен: удалено записей ${done.deleted}`)
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section>
      <header className="page-head">
        <h1>Журнал действий</h1>
        <PageHelp>
          Полный след действий: планы, справочники, поступления, задачи, доступы и вход.
          {scopeOf(user, 'journal') === 'all'
            ? ' Вы видите действия всех сотрудников.'
            : ' Здесь ваши действия и события, где вы адресат.'}{' '}
          Уведомления живут отдельно — в колокольчике и разделе «Уведомления».
        </PageHelp>
      </header>

      {!mayViewJournal ? (
        <div className="empty-state" data-testid="journal-empty">
          <strong>Журнал действий вам недоступен.</strong>
          <span>Личные уведомления остаются в колокольчике и разделе «Уведомления».</span>
        </div>
      ) : (
        <>
          <div className="toolbar messages-toolbar journal-toolbar">
            <input
              className="audit-search"
              aria-label="Поиск по журналу"
              placeholder="Событие, объект, сотрудник"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <select
              aria-label="Уровень события"
              value={level}
              onChange={(event) => setLevel(event.target.value as 'info' | 'critical' | '')}
            >
              <option value="">Все уровни</option>
              <option value="critical">Критические</option>
              <option value="info">Рабочие</option>
            </select>
            <button type="button" className="mini" disabled={busy} onClick={() => void reload()}>
              Обновить
            </button>
            <span className="status-chip">Показано: {rows.length}</span>
          </div>
          {error ? <p className="hint error">{error}</p> : null}
          {notice ? <p className="hint saved">{notice}</p> : null}
          {cleanup ? (
            <div className="cleanup-box" data-testid="cleanup-box">
              <span>
                За {cleanup.year} год в журнале {cleanup.events}{' '}
                {plural(cleanup.events, ['запись', 'записи', 'записей'])}. Очистка удаляет их
                безвозвратно — оставить только текущий год?
              </span>
              <button
                type="button"
                className="mini danger"
                disabled={busy}
                onClick={() => void cleanUp()}
              >
                Удалить журнал за {cleanup.year} год
              </button>
            </div>
          ) : null}
          {loaded && rows.length === 0 ? (
            <div className="empty-state" data-testid="journal-empty">
              <strong>Ничего не найдено.</strong>
              <span>Измените запрос или выберите другой уровень события.</span>
            </div>
          ) : null}
          {rows.length > 0 ? (
            <div className="table-scroll">
              <table className="audit-table" data-testid="journal-table">
                <thead>
                  <tr>
                    <th scope="col">Когда</th>
                    <th scope="col">Кто</th>
                    <th scope="col">Событие</th>
                    <th scope="col">Объект</th>
                    <th scope="col">Что произошло</th>
                    <th scope="col" className="col-level">
                      Уровень
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id} data-testid={`audit-${row.action}`}>
                      <td className="nowrap">{formatTime(row.created_at)}</td>
                      <td>
                        {row.actor_name ?? 'Система'}
                        {isAdmin(user) && showRole(row) ? (
                          <div className="hint">{row.actor_role_title}</div>
                        ) : null}
                      </td>
                      <td>{row.action_title}</td>
                      <td>
                        {row.link && row.entity_label ? (
                          <a className="audit-link" href={row.link}>
                            {row.entity_label}
                          </a>
                        ) : (
                          (row.entity_label ?? '—')
                        )}
                      </td>
                      <td className="wrap">
                        {row.link ? (
                          <a className="audit-link" href={row.link}>
                            {row.summary}
                          </a>
                        ) : (
                          row.summary
                        )}
                      </td>
                      <td>
                        <span
                          className={`badge ${row.level === 'critical' ? 'badge-critical' : 'badge-info'}`}
                        >
                          {row.level === 'critical' ? 'критическое' : 'рабочее'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {hasMore ? (
            <div className="journal-more">
              <button type="button" className="btn" disabled={busy} onClick={() => void loadMore()}>
                Показать ещё
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}

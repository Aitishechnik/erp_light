import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  can,
  clearMonthReason,
  closeMonth,
  createTransferDrafts,
  errorMessage,
  fetchMonthHistory,
  fetchMonthResult,
  fetchPlanningProducts,
  formatDate,
  formatMoney,
  formatQuantity,
  type MonthDecisionIn,
  type MonthHistoryDecision,
  type MonthHistoryItem,
  type MonthResult,
  type MonthRow,
  type MonthUnmatched,
  matchMonthRow,
  type Product,
  reopenMonth,
  type SessionUser,
  saveMonthReason,
  scopeFor,
  setMonthDecision,
  type TransferDrafts,
  uploadImport,
} from './api'
import { PageHelp } from './PageHelp'

const MONTH_NAMES = [
  'Январь',
  'Февраль',
  'Март',
  'Апрель',
  'Май',
  'Июнь',
  'Июль',
  'Август',
  'Сентябрь',
  'Октябрь',
  'Ноябрь',
  'Декабрь',
]

const GROUP_TITLES: Record<MonthRow['group'], string> = {
  plan: 'по плану',
  extra: 'вне плана',
  short: 'не продано',
}

/** Кто ставит причины: менеджер по своим строкам, коммерческий директор и админ — по всем. */

/** Кто закрывает месяц и принимает решение. */

/** Следующий месяц от показанного — вариант переноса по умолчанию. */
function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const index = year * 12 + (month - 1) + delta
  return { year: Math.floor(index / 12), month: (index % 12) + 1 }
}

function targetValue(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`
}

/** Исполнение плана: процент считаем только там, где план есть. */
function share(fact: string, plan: string): string {
  const planned = Number(plan)
  if (!Number.isFinite(planned) || planned <= 0) return '—'
  const value = (Number(fact) / planned) * 100
  return `${value.toFixed(1).replace('.', ',')} %`
}

function signed(value: string): string {
  const number = Number(value)
  if (!Number.isFinite(number) || number === 0) return '0'
  return number > 0 ? `+${formatQuantity(String(number))}` : formatQuantity(String(number))
}

/** Счётчики сводки: количество разных товаров не складываем — только строки и рубли. */
type RowStats = {
  lines: number
  deviation: number
  extra: number
  short: number
  withoutReason: number
  amount: number
}

function rowStats(rows: MonthRow[]): RowStats {
  return rows.reduce<RowStats>(
    (acc, row) => {
      acc.lines += 1
      if (Number(row.deviation) !== 0) {
        acc.deviation += 1
        if (!row.reason) acc.withoutReason += 1
      }
      if (row.group === 'extra') acc.extra += 1
      if (row.group === 'short') acc.short += 1
      acc.amount += Number(row.fact_amount)
      return acc
    },
    { lines: 0, deviation: 0, extra: 0, short: 0, withoutReason: 0, amount: 0 },
  )
}

/** Подпись решения из снимка: перенос показывает месяц-получатель. */
function decisionText(decision: MonthHistoryDecision): string {
  if (!decision.target_year || !decision.target_month) return decision.title
  return `${decision.title} → ${MONTH_NAMES[decision.target_month - 1]} ${decision.target_year}`
}

function StatsCells({ stats }: { stats: RowStats }) {
  return (
    <>
      <td className="num">{stats.lines}</td>
      <td className="num">{stats.deviation}</td>
      <td className="num">{stats.extra}</td>
      <td className="num">{stats.short}</td>
      <td className="num">{stats.withoutReason}</td>
      <td className="num">{formatMoney(String(stats.amount))}</td>
    </>
  )
}

/** Сопоставление строки файла с номенклатурой: поиск и выбор карточки. */
function MatchBox({
  row,
  products,
  busy,
  onMatch,
}: {
  row: MonthUnmatched
  products: Product[]
  busy: boolean
  onMatch: (productId: string) => void
}) {
  const [query, setQuery] = useState(row.source_name)
  const [choice, setChoice] = useState('')
  const needle = query.trim().toLowerCase()
  const options = useMemo(() => {
    const found = needle
      ? products.filter((product) => product.name.toLowerCase().includes(needle))
      : products
    return found.slice(0, 40)
  }, [needle, products])

  return (
    <tr data-testid={`unmatched-${row.id}`}>
      <td>
        <div>{row.source_name}</div>
        <div className="hint">
          {row.client_name ?? 'клиент?'} · {formatQuantity(row.quantity)} ·{' '}
          {formatMoney(row.amount_rub)} ₽
        </div>
      </td>
      <td>
        <input
          aria-label={`Поиск номенклатуры для «${row.source_name}»`}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setChoice('')
          }}
        />
      </td>
      <td>
        {options.length === 0 ? (
          <div className="hint">Ничего не найдено — измените запрос</div>
        ) : null}
        <select
          aria-label={`Номенклатура для «${row.source_name}»`}
          value={choice}
          onChange={(event) => setChoice(event.target.value)}
        >
          <option value="">— выберите позицию —</option>
          {options.map((product) => (
            <option key={product.id} value={product.id}>
              {product.name} ({product.unit})
            </option>
          ))}
        </select>
      </td>
      <td>
        <button
          type="button"
          className="primary"
          disabled={!choice || busy}
          onClick={() => onMatch(choice)}
        >
          Сопоставить
        </button>
      </td>
    </tr>
  )
}

type State =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; result: MonthResult }

export function MonthResultsPage({ user, focus }: { user: SessionUser; focus?: string[] }) {
  const today = new Date()
  const [year, setYear] = useState(focus?.[0] ? Number(focus[0]) : today.getFullYear())
  const [month, setMonth] = useState(focus?.[1] ? Number(focus[1]) : today.getMonth() + 1)
  const [state, setState] = useState<State>({ status: 'loading' })
  const [onlyDeviation, setOnlyDeviation] = useState(false)
  const [search, setSearch] = useState('')
  const [manager, setManager] = useState('')
  const [products, setProducts] = useState<Product[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [onlyNoReason, setOnlyNoReason] = useState(false)
  const [group, setGroup] = useState('')
  const [openManagers, setOpenManagers] = useState<string[]>([])
  const [openClients, setOpenClients] = useState<string[]>([])
  const [editing, setEditing] = useState<string | null>(null)
  const [reasonCode, setReasonCode] = useState('')
  const [reasonComment, setReasonComment] = useState('')
  const [confirmClose, setConfirmClose] = useState(false)
  const [reopenOpen, setReopenOpen] = useState(false)
  const [reopenReason, setReopenReason] = useState('')
  const [decisionCode, setDecisionCode] = useState('')
  const [decisionTarget, setDecisionTarget] = useState(() => {
    const next = shiftMonth(today.getFullYear(), today.getMonth() + 1, 1)
    return targetValue(next.year, next.month)
  })
  const [decisionComment, setDecisionComment] = useState('')
  const [transferResult, setTransferResult] = useState<TransferDrafts | null>(null)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadFile, setUploadFile] = useState<File | null>(null)
  const [uploadYear, setUploadYear] = useState('')
  const [uploadMonth, setUploadMonth] = useState('')
  const [uploadSeq, setUploadSeq] = useState(0)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [history, setHistory] = useState<MonthHistoryItem[] | null>(null)
  const loadSeqRef = useRef(0)
  const loadAbortRef = useRef<AbortController | null>(null)
  const appliedFocusRef = useRef<string | null>(null)
  /** Текущий период для async-ответов: state ещё не обновился, а ref уже новый. */
  const periodRef = useRef({ year, month })
  const isCurrentPeriod = useCallback(
    (forYear: number, forMonth: number) =>
      periodRef.current.year === forYear && periodRef.current.month === forMonth,
    [],
  )

  /** Смена периода: панели и сообщения прошлого месяца закрываем, иначе они путают. */
  const switchPeriod = useCallback(
    (nextYear: number, nextMonth: number) => {
      if (nextYear === year && nextMonth === month) return
      periodRef.current = { year: nextYear, month: nextMonth }
      setYear(nextYear)
      setMonth(nextMonth)
      setHistory(null)
      setHistoryOpen(false)
      setConfirmClose(false)
      setReopenOpen(false)
      setUploadOpen(false)
      setEditing(null)
      setNotice(null)
      // Результат переноса относится к прошлому месяцу — не показываем его в новом.
      setTransferResult(null)
    },
    [year, month],
  )

  const mayMatch = can(user, 'month_results', 'match')
  const mayReason = can(user, 'month_results', 'reasons')
  const mayClose = can(user, 'month_results', 'close')
  const mayUpload = can(user, 'imports', 'sales')
  const mayHistory = can(user, 'month_results', 'history')

  const load = useCallback(async () => {
    // Старый обработчик после await мог сохранить замыкание прошлого периода.
    if (!isCurrentPeriod(year, month)) return
    // Поздний ответ прошлого периода не должен перетереть текущий.
    const seq = ++loadSeqRef.current
    loadAbortRef.current?.abort()
    const controller = new AbortController()
    loadAbortRef.current = controller
    setState({ status: 'loading' })
    try {
      const result = await fetchMonthResult(year, month, controller.signal)
      if (seq !== loadSeqRef.current) return
      setState({ status: 'ready', result })
    } catch (error) {
      if (seq !== loadSeqRef.current || controller.signal.aborted) return
      setState({ status: 'error', message: errorMessage(error) })
    }
  }, [isCurrentPeriod, year, month])

  useEffect(() => {
    void load()
    return () => {
      loadAbortRef.current?.abort()
    }
  }, [load])

  // Адрес из журнала/ссылки может сменить период уже после открытия страницы.
  useEffect(() => {
    if (!focus || focus.length === 0) return
    const key = focus.join('/')
    if (appliedFocusRef.current === key) return
    appliedFocusRef.current = key
    const nextYear = focus[0] ? Number(focus[0]) : year
    const nextMonth = focus[1] ? Number(focus[1]) : month
    if (!Number.isFinite(nextYear) || !Number.isFinite(nextMonth)) return
    if (nextYear === year && nextMonth === month) return
    switchPeriod(nextYear, nextMonth)
  }, [focus, year, month, switchPeriod])

  useEffect(() => {
    if (!mayMatch) return
    fetchPlanningProducts()
      .then(setProducts)
      .catch(() => setProducts([]))
  }, [mayMatch])

  // Открытый редактор причины подкручиваем в окно: строка может быть внизу списка.
  useEffect(() => {
    if (editing === null) return
    const node = document.querySelector('.reason-editor')
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'center' })
    }
  }, [editing])

  const result = state.status === 'ready' ? state.result : null

  // Закрытый месяц не редактируется: если редактор был открыт — закрываем.
  useEffect(() => {
    if (result?.status === 'closed') setEditing(null)
  }, [result])

  // Решение в форме повторяет сохранённое, пока пользователь его не поменял.
  useEffect(() => {
    if (!result) return
    const next = shiftMonth(result.year, result.month, 1)
    setDecisionCode(result.decision?.code ?? '')
    setDecisionComment(result.decision?.comment ?? '')
    setDecisionTarget(
      result.decision?.target_year && result.decision.target_month
        ? targetValue(result.decision.target_year, result.decision.target_month)
        : targetValue(next.year, next.month),
    )
  }, [result])

  const managers = useMemo(() => {
    const map = new Map<string, string>()
    for (const row of result?.rows ?? []) {
      map.set(row.manager_id ?? '', row.manager_name ?? 'Менеджер не определён')
    }
    return [...map.entries()]
  }, [result])

  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return (result?.rows ?? [])
      .filter((row) => (onlyDeviation ? Number(row.deviation) !== 0 : true))
      .filter((row) => (onlyNoReason ? Number(row.deviation) !== 0 && !row.reason : true))
      .filter((row) => (group === '' ? true : row.group === group))
      .filter((row) => (manager === '' ? true : (row.manager_id ?? '') === manager))
      .filter((row) =>
        needle
          ? `${row.client_name} ${row.product_name} ${row.manager_name ?? ''}`
              .toLowerCase()
              .includes(needle)
          : true,
      )
  }, [result, onlyDeviation, onlyNoReason, group, manager, search])

  // Сводка: менеджер → клиенты → позиции. Показываем весь месяц, фильтры — к таблице строк.
  const summary = useMemo(() => {
    const managers = new Map<
      string,
      { name: string; rows: MonthRow[]; clients: Map<string, { name: string; rows: MonthRow[] }> }
    >()
    for (const row of result?.rows ?? []) {
      const managerKey = row.manager_id ?? ''
      const manager = managers.get(managerKey) ?? {
        name: row.manager_name ?? 'Менеджер не определён',
        rows: [],
        clients: new Map<string, { name: string; rows: MonthRow[] }>(),
      }
      manager.rows.push(row)
      const client = manager.clients.get(row.client_id) ?? { name: row.client_name, rows: [] }
      client.rows.push(row)
      manager.clients.set(row.client_id, client)
      managers.set(managerKey, manager)
    }
    return [...managers.entries()]
      .map(([id, manager]) => ({
        id,
        name: manager.name,
        stats: rowStats(manager.rows),
        clients: [...manager.clients.entries()].map(([clientId, client]) => ({
          id: clientId,
          name: client.name,
          stats: rowStats(client.rows),
          rows: client.rows,
        })),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'))
  }, [result])

  const toggleManager = (id: string) => {
    setOpenManagers((list) =>
      list.includes(id) ? list.filter((item) => item !== id) : [...list, id],
    )
  }

  const toggleClient = (key: string) => {
    setOpenClients((list) =>
      list.includes(key) ? list.filter((item) => item !== key) : [...list, key],
    )
  }

  const openReason = (row: MonthRow) => {
    if (result?.status === 'closed') return
    const key = `${row.client_id}:${row.product_id}`
    if (editing === key) {
      setEditing(null)
      return
    }
    setEditing(key)
    setReasonCode(row.reason?.code ?? '')
    setReasonComment(row.reason?.comment ?? '')
  }

  const saveReason = async (row: MonthRow) => {
    if (!reasonCode) return
    const forYear = year
    const forMonth = month
    setBusy(true)
    setNotice(null)
    try {
      await saveMonthReason(
        forYear,
        forMonth,
        row.client_id,
        row.product_id,
        reasonCode,
        reasonComment.trim() === '' ? null : reasonComment.trim(),
      )
      if (!isCurrentPeriod(forYear, forMonth)) return
      setEditing(null)
      await load()
    } catch (error) {
      if (isCurrentPeriod(forYear, forMonth)) setNotice(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const clearReason = async (row: MonthRow) => {
    const forYear = year
    const forMonth = month
    setBusy(true)
    setNotice(null)
    try {
      await clearMonthReason(forYear, forMonth, row.client_id, row.product_id)
      if (!isCurrentPeriod(forYear, forMonth)) return
      setEditing(null)
      await load()
    } catch (error) {
      if (isCurrentPeriod(forYear, forMonth)) setNotice(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const doClose = async () => {
    const forYear = year
    const forMonth = month
    setBusy(true)
    setNotice(null)
    try {
      await closeMonth(forYear, forMonth)
      if (!isCurrentPeriod(forYear, forMonth)) return
      setConfirmClose(false)
      setHistory(null)
      setHistoryOpen(false)
      await load()
    } catch (error) {
      if (!isCurrentPeriod(forYear, forMonth)) return
      // Панель подтверждения убираем: причина отказа видна в сообщении под ней.
      setConfirmClose(false)
      setNotice(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const doReopen = async () => {
    if (reopenReason.trim() === '') return
    const forYear = year
    const forMonth = month
    setBusy(true)
    setNotice(null)
    try {
      await reopenMonth(forYear, forMonth, reopenReason.trim())
      if (!isCurrentPeriod(forYear, forMonth)) return
      setReopenOpen(false)
      setReopenReason('')
      setHistory(null)
      setHistoryOpen(false)
      await load()
    } catch (error) {
      if (isCurrentPeriod(forYear, forMonth)) setNotice(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  /** Загрузка выгрузки продаж прямо с экрана отчёта: период из шапки или уточнён вручную. */
  const uploadSales = async () => {
    if (!uploadFile) return
    const hasYear = uploadYear.trim() !== ''
    const hasMonth = uploadMonth.trim() !== ''
    if (hasYear !== hasMonth) {
      setNotice(
        'Укажите и год, и месяц — или оставьте оба поля пустыми, тогда период возьмётся из шапки файла',
      )
      return
    }
    const forYear = year
    const forMonth = month
    setBusy(true)
    setNotice(null)
    try {
      const period = hasYear ? { year: Number(uploadYear), month: Number(uploadMonth) } : undefined
      const outcome = await uploadImport('sales', uploadFile, period)
      if (!isCurrentPeriod(forYear, forMonth)) return
      setUploadOpen(false)
      setUploadFile(null)
      setUploadSeq((value) => value + 1)
      setNotice(
        outcome.status === 'ok'
          ? `Выгрузка принята: строк ${outcome.rows_created}, не сопоставлено ${outcome.rows_failed}.`
          : (outcome.message ?? 'Выгрузка загружена с замечаниями — смотрите журнал загрузок.'),
      )
      await load()
    } catch (error) {
      if (isCurrentPeriod(forYear, forMonth)) setNotice(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const toggleHistory = async () => {
    if (historyOpen) {
      setHistoryOpen(false)
      return
    }
    const forYear = year
    const forMonth = month
    setHistoryOpen(true)
    if (history !== null) return
    try {
      const rows = await fetchMonthHistory(forYear, forMonth)
      if (!isCurrentPeriod(forYear, forMonth)) return
      setHistory(rows)
    } catch (error) {
      if (!isCurrentPeriod(forYear, forMonth)) return
      setHistoryOpen(false)
      setNotice(errorMessage(error))
    }
  }

  const createDrafts = async () => {
    const forYear = year
    const forMonth = month
    setBusy(true)
    setNotice(null)
    setTransferResult(null)
    try {
      const result = await createTransferDrafts(forYear, forMonth)
      if (!isCurrentPeriod(forYear, forMonth)) return
      setTransferResult(result)
    } catch (error) {
      if (isCurrentPeriod(forYear, forMonth)) setNotice(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const saveDecision = async () => {
    if (decisionCode === '') return
    const forYear = year
    const forMonth = month
    const [targetYear, targetMonth] = decisionTarget.split('-').map(Number)
    const payload: MonthDecisionIn = {
      decision: decisionCode as MonthDecisionIn['decision'],
      comment: decisionComment.trim() === '' ? null : decisionComment.trim(),
    }
    if (decisionCode !== 'accept') {
      payload.target_year = targetYear ?? null
      payload.target_month = targetMonth ?? null
    }
    setBusy(true)
    setNotice(null)
    try {
      await setMonthDecision(forYear, forMonth, payload)
      if (!isCurrentPeriod(forYear, forMonth)) return
      await load()
    } catch (error) {
      if (isCurrentPeriod(forYear, forMonth)) setNotice(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const match = async (row: MonthUnmatched, productId: string) => {
    const forYear = year
    const forMonth = month
    setBusy(true)
    setNotice(null)
    try {
      const outcome = await matchMonthRow(forYear, forMonth, row.id, productId)
      if (!isCurrentPeriod(forYear, forMonth)) return
      setNotice(
        outcome.matched > 0
          ? `Сопоставлено строк: ${outcome.matched}. Осталось в очереди: ${outcome.remaining}`
          : 'Строка уже сопоставлена — обновите экран',
      )
      await load()
    } catch (error) {
      if (isCurrentPeriod(forYear, forMonth)) setNotice(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section>
      <header className="page-head">
        <h1>Итоги месяца</h1>
        <PageHelp>
          План продаж против факта из выгрузки 1С по клиенту и позиции. План — утверждённые планы
          менеджеров; факт — продажи за месяц, возвраты идут минусом. Сравнение по количеству: в
          плане продаж цен нет. Месяц не закроется, пока у каждого расхождения нет причины.
        </PageHelp>
      </header>

      <div className="toolbar">
        <label className="check">
          Год
          <input
            type="number"
            aria-label="Год итогов"
            min={2020}
            max={2100}
            value={year}
            onChange={(event) =>
              switchPeriod(Number(event.target.value) || today.getFullYear(), month)
            }
          />
        </label>
        <select
          aria-label="Месяц итогов"
          value={month}
          onChange={(event) => switchPeriod(year, Number(event.target.value))}
        >
          {MONTH_NAMES.map((title, index) => (
            <option key={title} value={index + 1}>
              {title}
            </option>
          ))}
        </select>
        <select
          aria-label="Менеджер"
          value={manager}
          onChange={(event) => setManager(event.target.value)}
        >
          <option value="">Все менеджеры</option>
          {managers.map(([id, title]) => (
            <option key={id} value={id}>
              {title}
            </option>
          ))}
        </select>
        <select
          aria-label="Группа"
          value={group}
          onChange={(event) => setGroup(event.target.value)}
        >
          <option value="">Все группы</option>
          <option value="plan">по плану</option>
          <option value="extra">вне плана</option>
          <option value="short">не продано</option>
        </select>
        <label className="check">
          <input
            type="checkbox"
            checked={onlyDeviation}
            onChange={(event) => setOnlyDeviation(event.target.checked)}
          />
          только отклонения
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={onlyNoReason}
            onChange={(event) => setOnlyNoReason(event.target.checked)}
          />
          без причины
        </label>
        <input
          aria-label="Поиск по клиенту и позиции"
          placeholder="Клиент или позиция"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>

      {result ? (
        <div className="month-state" data-testid="month-state">
          <span className={`badge ${result.status === 'closed' ? 'badge-closed' : 'badge-open'}`}>
            {result.status === 'closed' ? 'месяц закрыт' : 'месяц открыт'}
          </span>
          {result.status === 'closed' ? (
            <span className="hint">
              {`Снимок зафиксирован ${formatDate(result.closed_at)}, ${result.closed_by_name ?? '—'}. ${
                result.reopen_reason
                  ? `Месяц открывали заново — причина: «${result.reopen_reason}».`
                  : ''
              }`}
            </span>
          ) : null}
          {mayClose ? (
            result.status === 'closed' ? (
              <button type="button" className="mini" onClick={() => setReopenOpen(true)}>
                Открыть заново
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="primary"
                  disabled={result.without_reason > 0}
                  title={
                    result.without_reason > 0
                      ? 'Сначала укажите причины всех расхождений'
                      : undefined
                  }
                  onClick={() => setConfirmClose(true)}
                >
                  Закрыть месяц
                </button>
                {result.without_reason > 0 ? (
                  <span className="hint" data-testid="close-blocked">
                    Нельзя закрыть: расхождений без причины — {result.without_reason}
                  </span>
                ) : null}
              </>
            )
          ) : null}
          {mayUpload ? (
            result.status === 'closed' ? (
              <span className="hint">
                Месяц закрыт — выгрузку продаж не принять; откройте месяц заново.
              </span>
            ) : (
              <button type="button" className="mini" onClick={() => setUploadOpen((open) => !open)}>
                {uploadOpen ? 'Скрыть загрузку' : 'Загрузить продажи'}
              </button>
            )
          ) : null}
          {mayHistory ? (
            <button type="button" className="mini" onClick={() => void toggleHistory()}>
              {historyOpen ? 'Скрыть историю' : 'История закрытий'}
            </button>
          ) : null}
        </div>
      ) : null}

      {result && mayUpload && uploadOpen && result.status === 'open' ? (
        <div className="month-confirm" data-testid="upload-form">
          <p>
            Отчёт 1С «Продажи» за месяц (.xlsx). Повторная загрузка заменит месяц целиком — строки
            этого месяца в отчёте обновятся.
          </p>
          <input
            key={uploadSeq}
            type="file"
            accept=".xlsx"
            aria-label="Файл продаж за месяц"
            onChange={(event) => setUploadFile(event.target.files?.[0] ?? null)}
          />
          <label className="check">
            Год
            <input
              type="number"
              aria-label="Год в файле"
              min={2020}
              max={2100}
              placeholder="из шапки"
              value={uploadYear}
              onChange={(event) => setUploadYear(event.target.value)}
            />
          </label>
          <label className="check">
            Месяц
            <input
              type="number"
              aria-label="Месяц в файле"
              min={1}
              max={12}
              placeholder="из шапки"
              value={uploadMonth}
              onChange={(event) => setUploadMonth(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="primary"
            disabled={!uploadFile || busy}
            onClick={() => void uploadSales()}
          >
            Загрузить
          </button>
          <button
            type="button"
            className="mini"
            onClick={() => {
              setUploadOpen(false)
              setUploadFile(null)
              setUploadYear('')
              setUploadMonth('')
            }}
          >
            Отмена
          </button>
          <p className="hint">
            Период берётся из шапки файла; уточняйте, только если 1С поменяла шапку.
          </p>
        </div>
      ) : null}

      {result && mayHistory && historyOpen ? (
        <div className="month-confirm" data-testid="month-history">
          <p>
            Снимки фиксируются при закрытии и не пересчитываются: в истории видно, что было
            зафиксировано в каждой версии.
          </p>
          {history === null ? (
            <p className="hint">Загрузка истории…</p>
          ) : history.length === 0 ? (
            <p className="hint">Закрытий ещё не было.</p>
          ) : (
            <div className="table-scroll">
              <table className="month-table" data-testid="history-table">
                <thead>
                  <tr>
                    <th scope="col">Версия</th>
                    <th scope="col">Закрыт</th>
                    <th scope="col">Кто</th>
                    <th scope="col" className="num">
                      Строк
                    </th>
                    <th scope="col" className="num">
                      С откл.
                    </th>
                    <th scope="col" className="num">
                      Вне плана
                    </th>
                    <th scope="col" className="num">
                      Не продано
                    </th>
                    <th scope="col" className="num">
                      Без причины
                    </th>
                    <th scope="col" className="num">
                      Факт, ₽
                    </th>
                    <th scope="col">Решение</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((item) => (
                    <tr key={item.version} data-testid={`history-version-${item.version}`}>
                      <td>{item.version}</td>
                      <td>{formatDate(item.closed_at)}</td>
                      <td>{item.closed_by_name ?? '—'}</td>
                      <td className="num">{item.totals.lines}</td>
                      <td className="num">{item.totals.deviation_lines}</td>
                      <td className="num">{item.totals.extra_lines}</td>
                      <td className="num">{item.totals.short_lines}</td>
                      <td className="num">{item.totals.without_reason}</td>
                      <td className="num">{formatMoney(item.totals.fact_amount)}</td>
                      <td>{item.decision ? decisionText(item.decision) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {result && confirmClose && result.status === 'open' ? (
        <div className="month-confirm" data-testid="close-confirm">
          <p>
            Снимок зафиксирует план, факт, причины и решение. Строк: {result.lines}, без причины:{' '}
            {result.without_reason}
            {result.unmatched.length > 0
              ? `, в очереди сопоставления: ${result.unmatched.length}`
              : ''}
            .
          </p>
          <button type="button" className="primary" disabled={busy} onClick={() => void doClose()}>
            Закрыть месяц
          </button>
          <button type="button" className="mini" onClick={() => setConfirmClose(false)}>
            Отмена
          </button>
        </div>
      ) : null}

      {result && reopenOpen && result.status === 'closed' ? (
        <div className="month-confirm" data-testid="reopen-form">
          <p>Открыть месяц заново можно только с причиной — она попадёт в историю.</p>
          <input
            aria-label="Причина повторного открытия"
            placeholder="Что изменилось"
            value={reopenReason}
            onChange={(event) => setReopenReason(event.target.value)}
          />
          <button
            type="button"
            className="primary"
            disabled={busy || reopenReason.trim() === ''}
            onClick={() => void doReopen()}
          >
            Открыть заново
          </button>
          <button
            type="button"
            className="mini"
            onClick={() => {
              setReopenOpen(false)
              setReopenReason('')
            }}
          >
            Отмена
          </button>
        </div>
      ) : null}

      {state.status === 'error' ? (
        <p className="error" role="alert">
          {state.message}
        </p>
      ) : null}
      {state.status === 'loading' ? <p className="hint">Загрузка итогов…</p> : null}
      {notice ? <p className="hint">{notice}</p> : null}

      {result ? (
        <>
          {!result.plan_approved ? (
            <p className="error" role="status">
              На {result.year} год нет утверждённого плана продаж: сравнивать не с чем, все продажи
              считаются «вне плана».
            </p>
          ) : null}

          <p className="month-summary" data-testid="month-summary">
            Строк: <strong>{result.lines}</strong> · с отклонением:{' '}
            <strong>{result.deviation_lines}</strong> · вне плана:{' '}
            <strong>{result.extra_lines}</strong> · не продано:{' '}
            <strong>{result.short_lines}</strong> · без причины:{' '}
            <strong>{result.without_reason}</strong> · факт:{' '}
            <strong>{formatMoney(result.fact_amount)} ₽</strong>
          </p>

          <div className="month-decision" data-testid="month-decision">
            <h2>Решение месяца</h2>
            {result.decision ? (
              <p data-testid="month-decision-current">
                <strong>{result.decision.title}</strong>
                {result.decision.target_year && result.decision.target_month
                  ? ` → ${MONTH_NAMES[result.decision.target_month - 1]} ${result.decision.target_year}`
                  : ''}
                {result.decision.comment ? ` · ${result.decision.comment}` : ''}
                <span className="hint">
                  {' '}
                  — {result.decision.author_name ?? '—'}, {formatDate(result.decision.at)}
                </span>
              </p>
            ) : (
              <p className="hint">Решение не принято.</p>
            )}
            {mayClose && result.status === 'open' ? (
              <div className="month-decision-form">
                <select
                  aria-label="Решение месяца"
                  value={decisionCode}
                  onChange={(event) => setDecisionCode(event.target.value)}
                >
                  <option value="">— не принято —</option>
                  <option value="transfer_sales">Перенести в план продаж</option>
                  <option value="transfer_purchase">Перенести в план закупок</option>
                  <option value="accept">Принять как есть</option>
                </select>
                {decisionCode === 'transfer_sales' || decisionCode === 'transfer_purchase' ? (
                  <select
                    aria-label="Месяц переноса"
                    value={decisionTarget}
                    onChange={(event) => setDecisionTarget(event.target.value)}
                  >
                    {[1, 2, 3, 4, 5, 6].map((shift) => {
                      const target = shiftMonth(result.year, result.month, shift)
                      return (
                        <option
                          key={targetValue(target.year, target.month)}
                          value={targetValue(target.year, target.month)}
                        >
                          {MONTH_NAMES[target.month - 1]} {target.year}
                        </option>
                      )
                    })}
                  </select>
                ) : null}
                <input
                  aria-label="Комментарий к решению"
                  placeholder="Комментарий к решению"
                  value={decisionComment}
                  onChange={(event) => setDecisionComment(event.target.value)}
                />
                <button
                  type="button"
                  className="primary"
                  disabled={busy || decisionCode === ''}
                  onClick={() => void saveDecision()}
                >
                  Сохранить решение
                </button>
              </div>
            ) : null}
            {result.status === 'closed' &&
            result.decision?.code === 'transfer_sales' &&
            mayClose ? (
              <div className="month-decision-form">
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => void createDrafts()}
                >
                  Создать корректировки
                </button>
                <span className="hint">
                  Черновики планов менеджеров на месяц переноса; утверждать — в «Планировании
                  продаж».
                </span>
              </div>
            ) : null}

            {transferResult ? (
              <p className="hint" data-testid="transfer-result">
                {transferResult.created.length > 0
                  ? `Созданы черновики: ${transferResult.created
                      .map(
                        (row) =>
                          `${row.manager_name} — ${row.lines} стр., ${formatQuantity(row.quantity)} ед`,
                      )
                      .join('; ')}. `
                  : 'Черновики не созданы. '}
                {transferResult.skipped.length > 0
                  ? `Пропущено: ${transferResult.skipped
                      .map((row) => `${row.manager_name} — ${row.reason}`)
                      .join('; ')}. `
                  : ''}
                Утвердить корректировки можно в «Планировании продаж».
              </p>
            ) : null}

            {result.status === 'closed' ? (
              <p className="hint">
                Месяц закрыт: решение и причины не меняются. Перенос объёма оформляется
                корректировкой плана продаж, перенос закупки — пересмотром плана закупок.
              </p>
            ) : null}
          </div>

          {result.unmatched.length > 0 ? (
            <div className="unmatched-box" data-testid="unmatched-box">
              <h2>Не сопоставлено с номенклатурой: {result.unmatched.length}</h2>
              <p className="hint">
                {result.status === 'closed'
                  ? 'Месяц закрыт — сопоставлять строки уже нельзя. Откройте месяц заново, чтобы разобрать очередь.'
                  : 'Эти строки файла не попали в итоги. Сопоставьте их — выбор запомнится для следующих месяцев. Пока очередь не пуста, месяц нельзя закрыть.'}
              </p>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Название из файла</th>
                      <th scope="col">Поиск номенклатуры</th>
                      <th scope="col">Позиция</th>
                      <th scope="col" aria-label="Действие" />
                    </tr>
                  </thead>
                  <tbody>
                    {result.unmatched.map((row) => (
                      <MatchBox
                        key={row.id}
                        row={row}
                        products={products}
                        busy={busy || !mayMatch || result.status === 'closed'}
                        onMatch={(productId) => void match(row, productId)}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {result.rows.length > 0 ? (
            <>
              <h2 className="section-title">Сводка по менеджерам</h2>
              <table className="month-table summary-table" data-testid="manager-summary">
                <thead>
                  <tr>
                    <th scope="col">Менеджер / клиент</th>
                    <th scope="col" className="num">
                      Строк
                    </th>
                    <th scope="col" className="num">
                      С отклонением
                    </th>
                    <th scope="col" className="num">
                      Вне плана
                    </th>
                    <th scope="col" className="num">
                      Не продано
                    </th>
                    <th scope="col" className="num">
                      Без причины
                    </th>
                    <th scope="col" className="num">
                      Факт, ₽
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {summary.map((managerRow) => {
                    const managerOpen = openManagers.includes(managerRow.id)
                    return (
                      <Fragment key={managerRow.id || 'none'}>
                        <tr data-testid={`manager-row-${managerRow.id || 'none'}`}>
                          <td>
                            <button
                              type="button"
                              className="summary-toggle"
                              aria-expanded={managerOpen}
                              aria-label={`${managerOpen ? 'Свернуть' : 'Раскрыть'} менеджера: ${managerRow.name}`}
                              data-testid={`manager-toggle-${managerRow.id || 'none'}`}
                              onClick={() => toggleManager(managerRow.id)}
                            >
                              <span className="summary-caret">{managerOpen ? '▾' : '▸'}</span>
                              <span className="summary-name">{managerRow.name}</span>
                            </button>
                          </td>
                          <StatsCells stats={managerRow.stats} />
                        </tr>
                        {managerOpen
                          ? managerRow.clients.map((clientRow) => {
                              const key = `${managerRow.id}:${clientRow.id}`
                              const clientOpen = openClients.includes(key)
                              return (
                                <Fragment key={key}>
                                  <tr data-testid={`client-row-${key}`}>
                                    <td>
                                      <button
                                        type="button"
                                        className="summary-toggle summary-client"
                                        aria-expanded={clientOpen}
                                        aria-label={`${clientOpen ? 'Свернуть' : 'Раскрыть'} клиента: ${clientRow.name}`}
                                        data-testid={`client-toggle-${key}`}
                                        onClick={() => toggleClient(key)}
                                      >
                                        <span className="summary-caret">
                                          {clientOpen ? '▾' : '▸'}
                                        </span>
                                        <span className="summary-name">{clientRow.name}</span>
                                      </button>
                                    </td>
                                    <StatsCells stats={clientRow.stats} />
                                  </tr>
                                  {clientOpen ? (
                                    <tr>
                                      <td colSpan={7}>
                                        <table
                                          className="summary-products"
                                          data-testid={`summary-products-${key}`}
                                        >
                                          <thead>
                                            <tr>
                                              <th scope="col">Позиция</th>
                                              <th scope="col">Ед.</th>
                                              <th scope="col" className="num">
                                                План
                                              </th>
                                              <th scope="col" className="num">
                                                Факт
                                              </th>
                                              <th scope="col" className="num">
                                                Отклонение
                                              </th>
                                              <th scope="col" className="num">
                                                Исполнение
                                              </th>
                                              <th scope="col" className="num">
                                                Сумма, ₽
                                              </th>
                                              <th scope="col">Группа</th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {clientRow.rows.map((row) => (
                                              <tr key={`${row.client_id}:${row.product_id}`}>
                                                <td>{row.product_name}</td>
                                                <td>{row.unit}</td>
                                                <td className="num">
                                                  {formatQuantity(row.plan_quantity)}
                                                </td>
                                                <td className="num">
                                                  {formatQuantity(row.fact_quantity)}
                                                </td>
                                                <td className="num">{signed(row.deviation)}</td>
                                                <td className="num">
                                                  {share(row.fact_quantity, row.plan_quantity)}
                                                </td>
                                                <td className="num">
                                                  {formatMoney(row.fact_amount)}
                                                </td>
                                                <td>
                                                  <span className={`badge badge-${row.group}`}>
                                                    {GROUP_TITLES[row.group]}
                                                  </span>
                                                </td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </td>
                                    </tr>
                                  ) : null}
                                </Fragment>
                              )
                            })
                          : null}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </>
          ) : null}

          {result.rows.length === 0 ? (
            <div className="empty-state" data-testid="month-empty">
              <strong>За этот месяц продаж и плана нет</strong>
              <span>
                {mayUpload
                  ? 'Загрузите выгрузку «Продажи за месяц» кнопкой «Загрузить продажи» выше — или в разделе «Загрузка данных».'
                  : 'Загрузите выгрузку «Продажи за месяц» в разделе «Загрузка данных».'}
              </span>
            </div>
          ) : null}

          {result.rows.length > 0 ? <h2 className="section-title">Строки месяца</h2> : null}

          {result.rows.length > 0 ? (
            <div className="table-scroll">
              <table className="month-table" data-testid="month-table">
                <thead>
                  <tr>
                    <th scope="col">Менеджер</th>
                    <th scope="col">Клиент</th>
                    <th scope="col">Позиция</th>
                    <th scope="col">Ед.</th>
                    <th scope="col" className="num">
                      План
                    </th>
                    <th scope="col" className="num">
                      Факт
                    </th>
                    <th scope="col" className="num">
                      Отклонение
                    </th>
                    <th scope="col" className="num">
                      Исполнение
                    </th>
                    <th scope="col" className="num" title="Сумма факта в рублях">
                      Сумма
                    </th>
                    <th scope="col">Группа</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="hint">
                        Под фильтр ничего не подошло.
                      </td>
                    </tr>
                  ) : (
                    visible.map((row) => {
                      const key = `${row.client_id}:${row.product_id}`
                      const mayReasonRow =
                        mayReason &&
                        (scopeFor(user, 'month_results', 'reasons') === 'all' ||
                          row.manager_id === user.id)
                      return (
                        <Fragment key={key}>
                          <tr>
                            <td>
                              {row.manager_name ?? '—'}
                              {row.manager_mismatch ? (
                                <span
                                  className="badge"
                                  title="Клиент закреплён за другим менеджером, чем его план"
                                >
                                  ≠
                                </span>
                              ) : null}
                            </td>
                            <td>{row.client_name}</td>
                            <td>{row.product_name}</td>
                            <td>{row.unit}</td>
                            <td className="num">{formatQuantity(row.plan_quantity)}</td>
                            <td className="num">{formatQuantity(row.fact_quantity)}</td>
                            <td className="num">{signed(row.deviation)}</td>
                            <td className="num">{share(row.fact_quantity, row.plan_quantity)}</td>
                            <td className="num">{formatMoney(row.fact_amount)}</td>
                            <td>
                              <span className={`badge badge-${row.group}`}>
                                {GROUP_TITLES[row.group]}
                              </span>
                              {row.reason ? (
                                <button
                                  type="button"
                                  className="reason-chip"
                                  title={`${
                                    row.reason.comment ?? row.reason.title
                                  }${row.reason.author_name ? ` — ${row.reason.author_name}` : ''}`}
                                  disabled={!mayReasonRow || busy || result.status === 'closed'}
                                  onClick={() => openReason(row)}
                                >
                                  {row.reason.title}
                                </button>
                              ) : Number(row.deviation) !== 0 &&
                                mayReasonRow &&
                                result.status === 'open' ? (
                                <button
                                  type="button"
                                  className="reason-add"
                                  onClick={() => openReason(row)}
                                >
                                  + причина
                                </button>
                              ) : null}
                            </td>
                          </tr>
                          {editing === key ? (
                            <tr className="reason-editor">
                              <td colSpan={10}>
                                <span className="reason-title">
                                  Причина отклонения: {row.client_name} · {row.product_name}
                                </span>
                                <select
                                  aria-label="Причина отклонения"
                                  value={reasonCode}
                                  onChange={(event) => setReasonCode(event.target.value)}
                                >
                                  <option value="">— выберите причину —</option>
                                  {(result.reason_options ?? []).map((option) => (
                                    <option key={option.code} value={option.code}>
                                      {option.title}
                                    </option>
                                  ))}
                                </select>
                                <input
                                  aria-label="Комментарий к причине"
                                  placeholder="Комментарий (для «Другое»)"
                                  title="Комментарий необязателен, кроме причины «Другое»"
                                  value={reasonComment}
                                  onChange={(event) => setReasonComment(event.target.value)}
                                />
                                <button
                                  type="button"
                                  className="primary"
                                  disabled={busy || reasonCode === ''}
                                  onClick={() => void saveReason(row)}
                                >
                                  Сохранить
                                </button>
                                {row.reason ? (
                                  <button
                                    type="button"
                                    className="mini"
                                    disabled={busy}
                                    onClick={() => void clearReason(row)}
                                  >
                                    Убрать
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="mini"
                                  onClick={() => setEditing(null)}
                                >
                                  Отмена
                                </button>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  )
}

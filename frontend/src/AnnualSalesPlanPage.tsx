import { useCallback, useEffect, useRef, useState } from 'react'
import {
  type AnnualSalesPlan,
  type AnnualSalesPlanItem,
  annualSalesPlanAction,
  annualSalesPlanComparisonXlsxUrl,
  annualSalesPlanPositionsXlsxUrl,
  can,
  errorMessage,
  fetchAnnualSalesPlan,
  formatQuantity,
  MONTH_TITLES,
  rejectAnnualSalesPlan,
  reopenAnnualSalesPlan,
  type SessionUser,
} from './api'
import { PageHelp } from './PageHelp'
import { SortableTh } from './SortableTh'
import { type SortState, sortRows, toggleSort } from './tableSort'

type PositionTotal = {
  product_id: string
  product_code: string
  product_name: string
  unit: string
  /** Количество в тысячных долях: сумма не накапливает ошибку округления. */
  thousandths: number
}

/** Годовой итог по позициям: менеджеры, клиенты и месяцы складываются в одну строку. */
function positionTotals(items: AnnualSalesPlanItem[]): PositionTotal[] {
  const byProduct = new Map<string, PositionTotal>()
  for (const item of items) {
    const parsed = Number(item.quantity)
    if (!Number.isFinite(parsed)) continue
    const thousandths = Math.round(parsed * 1000)
    const existing = byProduct.get(item.product_id)
    if (existing) {
      existing.thousandths += thousandths
      continue
    }
    byProduct.set(item.product_id, {
      product_id: item.product_id,
      product_code: item.product_code,
      product_name: item.product_name,
      unit: item.unit,
      thousandths,
    })
  }
  return [...byProduct.values()]
}

function quantityText(thousandths: number): string {
  return formatQuantity((thousandths / 1000).toFixed(3))
}

export function AnnualSalesPlanPage({ user, focus }: { user: SessionUser; focus?: string[] }) {
  const thisYear = new Date().getFullYear()
  const [year, setYear] = useState(focus?.[0] ? Number(focus[0]) : thisYear)
  const [annual, setAnnual] = useState<AnnualSalesPlan | null>(null)
  const [managerFilter, setManagerFilter] = useState('')
  const [tab, setTab] = useState<'managers' | 'positions'>('managers')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<SortState>({ column: 'product', direction: 'asc' })
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const appliedFocusRef = useRef<string | null>(null)

  const maySubmit = can(user, 'annual_plan', 'submit')
  const mayApprove = can(user, 'annual_plan', 'approve')

  const reload = useCallback(async () => {
    try {
      setAnnual(await fetchAnnualSalesPlan(year))
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [year])

  useEffect(() => {
    void reload()
  }, [reload])

  // Год по ссылке из журнала может прийти уже после открытия страницы.
  useEffect(() => {
    if (!focus || focus.length === 0) return
    const key = focus.join('/')
    if (appliedFocusRef.current === key) return
    appliedFocusRef.current = key
    const next = Number(focus[0])
    if (!Number.isFinite(next) || next === year) return
    setYear(next)
  }, [focus, year])

  const run = async (action: () => Promise<unknown>, message: string) => {
    setBusy(true)
    setError(null)
    setSaved(null)
    try {
      await action()
      await reload()
      setSaved(message)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  if (annual === null) {
    return (
      <section>
        <h1>Годовой план отдела продаж</h1>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : (
          <p className="hint">Загрузка…</p>
        )}
      </section>
    )
  }

  const canSubmit =
    maySubmit && annual.all_approved && (annual.status === 'draft' || annual.status === 'revision')
  const canApprove = mayApprove && annual.status === 'on_review'
  const canReopen = mayApprove && annual.status === 'approved'
  const items = managerFilter
    ? annual.items.filter((row) => row.manager_id === managerFilter)
    : annual.items

  const totals = positionTotals(annual.items)
  const normalizedQuery = query.trim().toLowerCase()
  const visibleTotals = normalizedQuery
    ? totals.filter(
        (row) =>
          row.product_code.toLowerCase().includes(normalizedQuery) ||
          row.product_name.toLowerCase().includes(normalizedQuery),
      )
    : totals
  const sortedTotals = sortRows(visibleTotals, sort, (row, column) =>
    column === 'quantity' ? row.thousandths : row.product_name,
  )
  const totalsByUnit = new Map<string, number>()
  for (const row of sortedTotals) {
    totalsByUnit.set(row.unit, (totalsByUnit.get(row.unit) ?? 0) + row.thousandths)
  }
  const unitTotals = [...totalsByUnit.entries()]
    .sort(([left], [right]) => left.localeCompare(right, 'ru'))
    .map(([unit, thousandths]) => `${quantityText(thousandths)} ${unit}`)

  return (
    <section>
      <header className="page-head">
        <h1>Годовой план отдела продаж</h1>
        <PageHelp>
          Собирается из утверждённых планов всех менеджеров. Финально согласует генеральный
          директор; любое изменение плана менеджера требует повторного согласования.
        </PageHelp>
        <div className="toolbar">
          <button
            type="button"
            aria-label="Предыдущий год"
            disabled={busy}
            onClick={() => {
              setYear(year - 1)
              setSaved(null)
              setManagerFilter('')
            }}
          >
            ←
          </button>
          <strong data-testid="annual-year">{year}</strong>
          <button
            type="button"
            aria-label="Следующий год"
            disabled={busy}
            onClick={() => {
              setYear(year + 1)
              setSaved(null)
              setManagerFilter('')
            }}
          >
            →
          </button>
        </div>
      </header>

      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      {saved ? (
        <p className="hint saved" data-testid="annual-saved">
          {saved}
        </p>
      ) : null}

      <div className="purchase-summary" data-testid="annual-status">
        <span className={`badge status-${annual.is_stale ? 'revision' : annual.status}`}>
          {annual.status_title}
        </span>
        {annual.submitted_by_name ? (
          <span>
            отправил: {annual.submitted_by_name}
            {annual.submitted_at ? ` · ${annual.submitted_at.slice(0, 10)}` : ''}
          </span>
        ) : null}
        {annual.approved_by_name ? (
          <span>
            утвердил: {annual.approved_by_name}
            {annual.approved_at ? ` · ${annual.approved_at.slice(0, 10)}` : ''}
          </span>
        ) : null}
        <span className="total">менеджеров: {annual.managers.length}</span>
      </div>

      {annual.is_stale ? (
        <p className="hint warn" data-testid="annual-stale">
          Состав или данные утверждённых планов изменились — нужно повторное финальное согласование.
        </p>
      ) : null}
      {annual.missing_managers.length > 0 ? (
        <p className="hint warn" data-testid="annual-missing">
          Нет утверждённого плана: {annual.missing_managers.join(', ')}. Отправить годовой план
          нельзя, пока планы не утверждены у всех активных менеджеров.
        </p>
      ) : null}
      {annual.notes ? <p className="hint">Примечания: {annual.notes}</p> : null}

      <div className="toolbar">
        {canSubmit ? (
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() =>
              run(
                () => annualSalesPlanAction(year, 'submit'),
                'План отправлен на финальное согласование',
              )
            }
          >
            Отправить на финальное согласование
          </button>
        ) : null}
        {canApprove ? (
          <button
            type="button"
            className="primary"
            disabled={busy || annual.is_stale}
            onClick={() =>
              run(() => annualSalesPlanAction(year, 'approve'), 'Годовой план финально согласован')
            }
          >
            Утвердить
          </button>
        ) : null}
        {canApprove || canReopen ? (
          <input
            aria-label="Причина"
            placeholder="Причина"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        ) : null}
        {canApprove ? (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await rejectAnnualSalesPlan(year, reason)
                setReason('')
              }, 'Годовой план возвращён на доработку')
            }
          >
            Вернуть на доработку
          </button>
        ) : null}
        {canReopen ? (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await reopenAnnualSalesPlan(year, reason)
                setReason('')
              }, 'Годовой план возвращён в работу')
            }
          >
            Вернуть в работу
          </button>
        ) : null}
        {!maySubmit && !mayApprove ? <span className="status-chip">Только просмотр</span> : null}
      </div>

      <div className="mode-tabs" role="tablist" aria-label="Раздел годового плана">
        <button
          type="button"
          role="tab"
          id="annual-tab-managers"
          aria-selected={tab === 'managers'}
          aria-controls="annual-panel-managers"
          className={tab === 'managers' ? 'mode-tab active' : 'mode-tab'}
          onClick={() => setTab('managers')}
        >
          Планы менеджеров
        </button>
        <button
          type="button"
          role="tab"
          id="annual-tab-positions"
          aria-selected={tab === 'positions'}
          aria-controls="annual-panel-positions"
          className={tab === 'positions' ? 'mode-tab active' : 'mode-tab'}
          onClick={() => setTab('positions')}
        >
          Итог по позициям
        </button>
      </div>

      {tab === 'managers' ? (
        <div role="tabpanel" id="annual-panel-managers" aria-labelledby="annual-tab-managers">
          <table data-testid="annual-managers">
            <thead>
              <tr>
                <th scope="col">Менеджер</th>
                <th scope="col">План</th>
                <th scope="col" className="num">
                  Позиций
                </th>
                <th scope="col" className="num">
                  Клиентов
                </th>
              </tr>
            </thead>
            <tbody>
              {annual.managers.map((row) => (
                <tr key={row.manager_id}>
                  <td>{row.manager_name}</td>
                  <td>
                    <span className={`badge status-${row.plan_status ?? 'draft'}`}>
                      {row.plan_status_title ?? 'Плана нет'}
                    </span>
                  </td>
                  <td className="num">{row.positions}</td>
                  <td className="num">{row.clients}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="toolbar annual-items-head">
            <span className="hint">Утверждённые строки плана отдела</span>
            <span className="sep" />
            <select
              aria-label="Менеджер"
              value={managerFilter}
              onChange={(event) => setManagerFilter(event.target.value)}
            >
              <option value="">Все менеджеры</option>
              {annual.managers.map((row) => (
                <option key={row.manager_id} value={row.manager_id}>
                  {row.manager_name}
                </option>
              ))}
            </select>
            {annual.items.length > 0 ? (
              <a
                className="download-link"
                href={annualSalesPlanComparisonXlsxUrl(year)}
                download
                title="Весь год: менеджер, клиент, код и наименование товара, количество по месяцам и итог за год — без учёта фильтра"
              >
                Скачать для сравнения XLSX
              </a>
            ) : null}
          </div>

          <div className="purchase-table">
            <table data-testid="annual-items">
              <thead>
                <tr>
                  <th scope="col">Менеджер</th>
                  <th scope="col">Клиент</th>
                  <th scope="col">Товар</th>
                  <th scope="col">Месяц</th>
                  <th scope="col" className="num">
                    Количество
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="hint" data-testid="annual-empty">
                      Утверждённых строк пока нет.
                    </td>
                  </tr>
                ) : (
                  items.map((row) => (
                    <tr key={`${row.manager_id}-${row.client_id}-${row.product_id}-${row.month}`}>
                      <td>{row.manager_name}</td>
                      <td>{row.client_name}</td>
                      <td>
                        {row.product_code} · {row.product_name}
                        <span className="unit">, {row.unit}</span>
                      </td>
                      <td>{MONTH_TITLES[row.month - 1]}</td>
                      <td className="num">
                        {formatQuantity(row.quantity)} {row.unit}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div role="tabpanel" id="annual-panel-positions" aria-labelledby="annual-tab-positions">
          <div className="purchase-summary" data-testid="annual-positions-summary">
            <span>
              Позиций: <strong>{sortedTotals.length}</strong>
            </span>
            {unitTotals.length > 0 ? (
              <span className="total">Итого: {unitTotals.join(' · ')}</span>
            ) : null}
          </div>

          <div className="toolbar annual-items-head">
            <input
              aria-label="Поиск по коду или названию позиции"
              placeholder="Поиск по коду или названию"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {totals.length > 0 ? (
              <>
                <span className="sep" />
                <a
                  className="download-link"
                  href={annualSalesPlanPositionsXlsxUrl(year)}
                  download
                  title="Весь итог за год, без учёта поиска"
                >
                  Скачать XLSX
                </a>
              </>
            ) : null}
          </div>

          <div className="purchase-table">
            <table data-testid="annual-position-totals">
              <thead>
                <tr>
                  <th scope="col">Код</th>
                  <SortableTh
                    column="product"
                    title="Позиция"
                    sort={sort}
                    onSort={(column) => setSort((current) => toggleSort(current, column))}
                  />
                  <th scope="col">Единица</th>
                  <SortableTh
                    column="quantity"
                    title="Итого за год"
                    sort={sort}
                    onSort={(column) => setSort((current) => toggleSort(current, column))}
                    className="num"
                  />
                </tr>
              </thead>
              <tbody>
                {sortedTotals.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="hint" data-testid="annual-positions-empty">
                      {annual.items.length === 0
                        ? 'Утверждённых позиций пока нет.'
                        : 'Ничего не найдено по запросу.'}
                    </td>
                  </tr>
                ) : (
                  sortedTotals.map((row) => (
                    <tr key={row.product_id}>
                      <td>{row.product_code}</td>
                      <td>{row.product_name}</td>
                      <td>{row.unit}</td>
                      <td className="num">{quantityText(row.thousandths)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  )
}

import { useEffect, useState } from 'react'
import {
  formatDate,
  formatQuantity,
  MONTH_TITLES,
  type SalesPlanCorrection,
  type SalesPlanCorrectionItem,
} from './api'

/** Утверждённые корректировки — это и есть применённые изменения плана. */
export function approvedCorrections(rows: SalesPlanCorrection[]): SalesPlanCorrection[] {
  return rows
    .filter((row) => row.status === 'approved')
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
}

/** Строки, которые корректировка действительно меняет относительно плана. */
export function changedCorrectionItems(correction: SalesPlanCorrection): SalesPlanCorrectionItem[] {
  return correction.items.filter((item) => Number(item.quantity) !== Number(item.current_quantity))
}

/** Таблица «было / стало»: общая для открытой и уже применённой корректировки. */
export function CorrectionChangesTable({
  correction,
  testId,
}: {
  correction: SalesPlanCorrection
  testId: string
}) {
  const changed = changedCorrectionItems(correction)
  return (
    <div className="purchase-table">
      <table data-testid={testId}>
        <thead>
          <tr>
            <th scope="col">Клиент</th>
            <th scope="col">Товар</th>
            <th scope="col">Месяц</th>
            <th scope="col" className="num">
              Было
            </th>
            <th scope="col" className="num">
              Стало
            </th>
            <th scope="col">Примечание</th>
          </tr>
        </thead>
        <tbody>
          {changed.length === 0 ? (
            <tr>
              <td colSpan={6} className="hint">
                Изменений нет.
              </td>
            </tr>
          ) : (
            changed.map((item) => (
              <tr key={item.id}>
                <td>{item.client_name}</td>
                <td>
                  {item.product_code} · {item.product_name}
                  <span className="unit">, {item.unit}</span>
                </td>
                <td>{MONTH_TITLES[item.month - 1]}</td>
                <td className="num">
                  {formatQuantity(item.current_quantity)} {item.unit}
                </td>
                <td className="num">
                  {Number(item.quantity) === 0
                    ? 'удалить'
                    : `${formatQuantity(item.quantity)} ${item.unit}`}
                </td>
                <td>{item.notes ?? '—'}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  )
}

/**
 * Применённые корректировки отдельным списком: на странице действующего плана
 * им не место. Как и в истории плана закупок, свежая корректировка раскрыта,
 * остальные показывают «было / стало» по клику.
 */
export function SalesPlanCorrectionHistory({
  corrections,
}: {
  corrections: SalesPlanCorrection[]
}) {
  const [openIds, setOpenIds] = useState<string[]>([])

  useEffect(() => {
    setOpenIds((current) => {
      const known = new Set(corrections.map((row) => row.id))
      const kept = current.filter((id) => known.has(id))
      if (kept.length > 0) return kept
      const first = corrections[0]
      return first ? [first.id] : []
    })
  }, [corrections])

  return (
    <section className="signal-history correction-history" data-testid="approved-corrections">
      <div className="view-head">
        <h3>Применённые корректировки</h3>
        <span className="hint">Корректировок: {corrections.length}</span>
        {openIds.length > 0 ? (
          <button type="button" className="mini" onClick={() => setOpenIds([])}>
            Свернуть все
          </button>
        ) : null}
      </div>
      {corrections.map((row) => {
        const changed = changedCorrectionItems(row)
        const clients = new Set(changed.map((item) => item.client_id)).size
        const positions = new Set(changed.map((item) => `${item.client_id}|${item.product_id}`))
          .size
        const isOpen = openIds.includes(row.id)
        return (
          <div
            className={isOpen ? 'signal-item open' : 'signal-item'}
            key={row.id}
            data-testid={`correction-history-item-${row.id}`}
          >
            <button
              type="button"
              className="signal-toggle"
              aria-expanded={isOpen}
              onClick={() =>
                setOpenIds((current) =>
                  current.includes(row.id)
                    ? current.filter((id) => id !== row.id)
                    : [...current, row.id],
                )
              }
            >
              <span className="signal-caret">{isOpen ? '▾' : '▸'}</span>
              <span className="signal-date" title="Дата утверждения">
                {formatDate(row.reviewed_at ?? row.updated_at)}
              </span>
              <span className="signal-reason">Изменено строк: {changed.length}</span>
              <span className="signal-stats">
                клиентов: {clients} · позиций: {positions}
              </span>
              <span className="signal-actor" title={`Автор: ${row.created_by_name}`}>
                {row.created_by_name}
              </span>
            </button>
            {isOpen ? (
              <div className="correction-history-detail">
                <p className="hint">
                  Создана {formatDate(row.created_at)}
                  {row.reviewed_by_name ? ` · утвердил: ${row.reviewed_by_name}` : ''}
                </p>
                <p className="hint saved">Изменения применены к плану.</p>
                <CorrectionChangesTable
                  correction={row}
                  testId={`correction-history-table-${row.id}`}
                />
              </div>
            ) : null}
          </div>
        )
      })}
    </section>
  )
}

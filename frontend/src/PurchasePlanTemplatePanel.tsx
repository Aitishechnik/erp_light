import { formatDate, type PurchasePlanTemplate, type PurchasePlanTemplateVersion } from './api'

const normFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 4 })

function TemplateRows({ version }: { version: PurchasePlanTemplateVersion }) {
  const byId = new Map(version.items.map((row) => [row.id, row]))
  return (
    <div className="purchase-table template-rows">
      <table>
        <thead>
          <tr>
            <th scope="col">Сырьё</th>
            <th scope="col">Страна</th>
            <th scope="col" className="num">
              Коэф.
            </th>
            <th scope="col">Роль в составе</th>
          </tr>
        </thead>
        <tbody>
          {version.items.map((row) => {
            const parent = row.alternative_of_id ? byId.get(row.alternative_of_id) : undefined
            return (
              <tr key={row.id}>
                <td>
                  {row.product_code} · {row.product_name}
                  <span className="unit">, {row.product_unit}</span>
                  {!row.product_is_active ? (
                    <span className="badge need-removed">сырьё отключено</span>
                  ) : null}
                </td>
                <td>
                  {row.country_name}
                  {!row.country_is_active ? (
                    <span className="badge need-removed">страна отключена</span>
                  ) : null}
                </td>
                <td className="num">{normFormat.format(Number(row.norm))}</td>
                <td>
                  {row.alternative_of_id
                    ? `альтернатива к «${parent?.product_name ?? 'основной строке'}»`
                    : 'основное сырьё'}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export function PurchasePlanTemplatePanel({
  template,
  positionName,
  onClose,
}: {
  template: PurchasePlanTemplate
  positionName: string
  onClose: () => void
}) {
  const active = template.active_version
  const older = template.history.filter((version) => version.id !== active.id)
  const summary = [
    `версия ${active.version}`,
    `от ${formatDate(active.created_at)}`,
    active.created_by_name,
    `источник: план закупок ${active.source_plan_year}`,
  ].join(' · ')
  return (
    <div className="template-panel" data-testid="template-panel">
      <div className="template-panel-head">
        <strong>Шаблон разложения «{positionName}»</strong>
        <button type="button" className="mini" onClick={onClose}>
          Закрыть
        </button>
      </div>
      <p className="hint">{summary}. Цена, количество и примечания в шаблон не входят.</p>
      <TemplateRows version={active} />
      {older.length > 0 ? (
        <details className="template-history" data-testid="template-history">
          <summary>История версий ({older.length})</summary>
          {older.map((version) => (
            <div className="template-history-entry" key={version.id}>
              <p className="hint">
                версия {version.version} · {formatDate(version.created_at)} ·{' '}
                {version.created_by_name} · план закупок {version.source_plan_year}
              </p>
              <TemplateRows version={version} />
            </div>
          ))}
        </details>
      ) : null}
    </div>
  )
}

import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react'
import {
  bindFutureCounterparty,
  type Counterparty,
  can,
  canManageAll,
  counterpartyRoles,
  createFutureCounterparty,
  deleteFutureCounterparty,
  errorMessage,
  FUTURE_COUNTERPARTY_ROLE_TITLES,
  type FutureCounterparty,
  fetchCounterparties,
  fetchFutureCounterparties,
  type SessionUser,
  updateFutureCounterparty,
} from './api'
import { PageHelp } from './PageHelp'
import { SearchSelect } from './SearchSelect'

type RoleState = {
  is_customer: boolean
  is_local_supplier: boolean
  is_import_supplier: boolean
}

const EMPTY_FORM: { name: string } & RoleState = {
  name: '',
  is_customer: true,
  is_local_supplier: false,
  is_import_supplier: false,
}

const ROLE_OPTIONS: { key: keyof RoleState; title: string }[] = [
  { key: 'is_customer', title: 'покупатель' },
  { key: 'is_local_supplier', title: 'локальный поставщик' },
  { key: 'is_import_supplier', title: 'импортный поставщик' },
]

/** Использование заглушки для строки списка: планы, документы и годы. */
function usageText(row: FutureCounterparty): string {
  const parts: string[] = []
  if (row.plans_count > 0) parts.push(`планов: ${row.plans_count}, строк: ${row.rows_count}`)
  if (row.other_documents > 0) parts.push(`в документах: ${row.other_documents}`)
  if (parts.length === 0) return 'не используется'
  return parts.join(' · ') + (row.years.length ? ` · ${row.years.join(', ')}` : '')
}

/**
 * Контрагенты будущих периодов: клиенты и поставщики, которых ещё нет в 1С.
 *
 * Пока заглушка не привязана, она живёт только в планировании. Привязка к
 * реальной карточке переносит все ссылки (планы, корректировки, помесячные
 * планы, итоги месяца, поступления) и удаляет заглушку, поэтому доступна только
 * тому, кто отвечает за планы всех сотрудников.
 */
export function FutureCounterpartiesPage({ user }: { user: SessionUser }) {
  const [rows, setRows] = useState<FutureCounterparty[]>([])
  const [targets, setTargets] = useState<Counterparty[]>([])
  const [form, setForm] = useState(EMPTY_FORM)
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [editForm, setEditForm] = useState({ ...EMPTY_FORM })
  const [binding, setBinding] = useState<string | null>(null)
  const [targetId, setTargetId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const mayBind =
    canManageAll(user, 'sales_plans', 'edit') || canManageAll(user, 'purchase_plan', 'edit')
  const mayEdit = can(user, 'directories', 'edit') || mayBind

  const reload = useCallback(async () => {
    try {
      setRows(await fetchFutureCounterparties())
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    if (!mayBind) return
    fetchCounterparties()
      .then((list) => setTargets(list.filter((row) => row.is_active && !row.is_future)))
      .catch(() => setTargets([]))
  }, [mayBind])

  const formHasRole = form.is_customer || form.is_local_supplier || form.is_import_supplier

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const name = form.name.trim()
    if (!name || !formHasRole) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await createFutureCounterparty({
        name,
        is_customer: form.is_customer,
        is_local_supplier: form.is_local_supplier,
        is_import_supplier: form.is_import_supplier,
      })
      setForm({ ...EMPTY_FORM })
      await reload()
      setNotice(`Контрагент «${name}» добавлен в список будущих`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const startEdit = (row: FutureCounterparty) => {
    setEditing(row.id)
    setEditForm({
      name: row.name,
      is_customer: row.is_customer,
      is_local_supplier: row.is_local_supplier,
      is_import_supplier: row.is_import_supplier,
    })
    setError(null)
    setNotice(null)
  }

  const editHasRole =
    editForm.is_customer || editForm.is_local_supplier || editForm.is_import_supplier

  const saveEdit = async (row: FutureCounterparty) => {
    setBusy(true)
    setError(null)
    try {
      await updateFutureCounterparty(row.id, {
        name: editForm.name.trim(),
        is_customer: editForm.is_customer,
        is_local_supplier: editForm.is_local_supplier,
        is_import_supplier: editForm.is_import_supplier,
      })
      setEditing(null)
      await reload()
      setNotice('Название и роли обновлены — планы увидят новые данные')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (row: FutureCounterparty) => {
    if (!confirm(`Удалить будущего контрагента «${row.name}»?`)) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await deleteFutureCounterparty(row.id)
      await reload()
      setNotice(`Контрагент «${row.name}» удалён`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const startBind = (row: FutureCounterparty) => {
    setBinding(row.id)
    setTargetId('')
    setError(null)
    setNotice(null)
  }

  const bind = async () => {
    const row = rows.find((candidate) => candidate.id === binding)
    const target = targets.find((candidate) => candidate.id === targetId)
    if (!row || !target) return
    if (!confirm(bindConfirmation(row, target))) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await bindFutureCounterparty(row.id, target.id)
      setBinding(null)
      setTargetId('')
      await reload()
      const roles = result.roles_added.map((key) => FUTURE_COUNTERPARTY_ROLE_TITLES[key] ?? key)
      setNotice(
        `«${row.name}» заменён на «${result.counterparty_name}». ` +
          `Строк плана: ${result.plan_rows}, планов: ${result.plans}` +
          (result.other_rows ? `, прочих строк: ${result.other_rows}` : '') +
          (roles.length ? `. Добавлены роли: ${roles.join(', ')}` : ''),
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const needle = search.trim().toLowerCase()
  const visible = useMemo(
    () => rows.filter((row) => (needle ? row.name.toLowerCase().includes(needle) : true)),
    [rows, needle],
  )
  const bindingRow = binding ? (rows.find((row) => row.id === binding) ?? null) : null

  return (
    <section>
      <header className="page-head">
        <h1>Контрагенты будущих периодов</h1>
        <PageHelp>
          Покупатели и поставщики, которых ещё нет в 1С: планируем продажи в новую сеть или закупку
          у нового поставщика по названию. В обычном справочнике таких карточек нет, а в планах
          продаж и в карточке поступления они выбираются с пометкой «будущий». Когда контрагент
          появился в выгрузке 1С, привяжите его здесь — планы, корректировки, помесячные планы,
          итоги месяца и поступления перейдут на реальную карточку, а название и реквизиты станут
          как в 1С. Если в выгрузке придёт точно такое же название, карточка станет реальной сама.
          Неиспользованную заглушку можно удалить; если она уже попала в план или документ — только
          привязать.
        </PageHelp>
      </header>

      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="hint saved" role="status" data-testid="future-counterparty-notice">
          {notice}
        </p>
      ) : null}

      {mayEdit ? (
        <form className="inline-form" onSubmit={submit}>
          <input
            aria-label="Название будущего контрагента"
            placeholder="Название без карточки 1С"
            value={form.name}
            maxLength={255}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
            required
          />
          {ROLE_OPTIONS.map((option) => (
            <label className="check" key={option.key}>
              <input
                type="checkbox"
                checked={form[option.key]}
                onChange={(event) => setForm({ ...form, [option.key]: event.target.checked })}
              />
              {option.title}
            </label>
          ))}
          <button
            type="submit"
            className="primary"
            disabled={busy || !form.name.trim() || !formHasRole}
            title={formHasRole ? undefined : 'Отметьте хотя бы одну роль'}
          >
            Добавить
          </button>
        </form>
      ) : null}

      <div className="toolbar filter-bar">
        <input
          aria-label="Поиск по названию контрагента"
          placeholder="Поиск по названию"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <span className="hint" data-testid="future-counterparties-count">
          {visible.length}
          {visible.length !== rows.length ? ` из ${rows.length}` : ''}
        </span>
      </div>

      {bindingRow ? (
        <div className="correction-box" data-testid="future-counterparty-bind-panel">
          <div className="toolbar">
            <h2>Привязка «{bindingRow.name}»</h2>
            <span className="sep" />
            <SearchSelect
              label="Реальный контрагент из 1С"
              value={targetId}
              onChange={setTargetId}
              disabled={busy}
              wide
              placeholder="Начните вводить название"
              emptyText="Контрагент не найден"
              options={targets.map((target) => ({
                value: target.id,
                label: target.name,
                keywords: target.inn ?? undefined,
              }))}
            />
            <button type="button" className="primary" disabled={busy || !targetId} onClick={bind}>
              Привязать
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setBinding(null)
                setTargetId('')
              }}
            >
              Отмена
            </button>
          </div>
          <p className="hint">
            Заменяет заглушку во всех планах и документах: название и реквизиты берутся из карточки
            1С. Совпадающие строки складываются, недостающие роли добавляются, заглушка удаляется.
            Отменить привязку нельзя.
          </p>
        </div>
      ) : null}

      <div className="table-scroll">
        <table data-testid="future-counterparties-table">
          <thead>
            <tr>
              <th scope="col">Название</th>
              <th scope="col">Роли</th>
              <th scope="col">Использование</th>
              <th scope="col">Действия</th>
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr>
                <td colSpan={4} className="hint" data-testid="future-counterparties-empty">
                  {loading
                    ? 'Загрузка…'
                    : rows.length === 0
                      ? 'Будущих контрагентов пока нет — добавьте название выше.'
                      : 'По запросу ничего не найдено.'}
                </td>
              </tr>
            ) : (
              visible.map((row) =>
                editing === row.id ? (
                  <tr key={row.id}>
                    <td>
                      <input
                        aria-label={`Новое название ${row.name}`}
                        value={editForm.name}
                        maxLength={255}
                        onChange={(event) => setEditForm({ ...editForm, name: event.target.value })}
                      />
                    </td>
                    <td>
                      {ROLE_OPTIONS.map((option) => (
                        <label className="check" key={option.key}>
                          <input
                            type="checkbox"
                            aria-label={`${option.title} ${row.name}`}
                            checked={editForm[option.key]}
                            onChange={(event) =>
                              setEditForm({ ...editForm, [option.key]: event.target.checked })
                            }
                          />
                          {option.title}
                        </label>
                      ))}
                    </td>
                    <td className="hint">—</td>
                    <td>
                      <button
                        type="button"
                        className="primary"
                        disabled={busy || !editForm.name.trim() || !editHasRole}
                        onClick={() => void saveEdit(row)}
                      >
                        Сохранить
                      </button>
                      <button type="button" disabled={busy} onClick={() => setEditing(null)}>
                        Отмена
                      </button>
                    </td>
                  </tr>
                ) : (
                  <tr key={row.id}>
                    <td>{row.name}</td>
                    <td>{counterpartyRoles(row).join(' · ')}</td>
                    <td className="hint">{usageText(row)}</td>
                    <td>
                      {mayBind ? (
                        <button
                          type="button"
                          className="mini"
                          disabled={busy}
                          onClick={() => startBind(row)}
                        >
                          Привязать
                        </button>
                      ) : null}
                      {mayEdit ? (
                        <>
                          <button
                            type="button"
                            className="mini"
                            disabled={busy}
                            onClick={() => startEdit(row)}
                          >
                            Переименовать
                          </button>
                          <button
                            type="button"
                            className="mini"
                            disabled={busy || !row.delete_allowed}
                            title={
                              row.delete_allowed
                                ? undefined
                                : 'Контрагент уже используется — его можно только привязать'
                            }
                            onClick={() => void remove(row)}
                          >
                            Удалить
                          </button>
                        </>
                      ) : null}
                    </td>
                  </tr>
                ),
              )
            )}
          </tbody>
        </table>
      </div>
    </section>
  )
}

/** Что именно произойдёт при привязке: роли, которых у цели не хватает. */
function bindConfirmation(row: FutureCounterparty, target: Counterparty): string {
  const added: string[] = []
  if (row.is_customer && !target.is_customer) added.push('покупатель')
  if (row.is_local_supplier && !target.is_local_supplier) added.push('локальный поставщик')
  if (row.is_import_supplier && !target.is_import_supplier) added.push('импортный поставщик')
  return (
    `Заменить «${row.name}» на «${target.name}» во всех планах и документах? ` +
    'Строки «тот же план, позиция и месяц» сложатся, заглушка удалится. ' +
    (added.length ? `Цели добавится роль: ${added.join(', ')}. ` : '') +
    'Отменить привязку нельзя.'
  )
}

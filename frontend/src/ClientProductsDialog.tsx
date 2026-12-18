import { useEffect, useMemo, useRef, useState } from 'react'
import {
  errorMessage,
  fetchClientProducts,
  fetchPlanningProducts,
  type Product,
  saveClientProducts,
} from './api'
import { SearchSelect } from './SearchSelect'

export type ClientProductsClient = {
  id: string
  name: string
  is_future?: boolean
}

function productLabel(product: Product): string {
  const title = product.is_future
    ? `${product.name} · будущая`
    : `${product.code} · ${product.name}`
  return product.unit ? `${title}, ${product.unit}` : title
}

function sortByCode(rows: Product[]): Product[] {
  return [...rows].sort((left, right) => left.code.localeCompare(right.code, 'ru'))
}

/** Элементы, между которыми ходит Tab внутри модального окна. */
function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((element) => !element.hasAttribute('hidden'))
}

/**
 * Список номенклатуры клиента: какие позиции предлагать ему в планировании.
 *
 * Правка не меняет уже составленные планы: убрать позицию из списка — не значит
 * удалить её из плана. Список общий для всех менеджеров.
 */
export function ClientProductsDialog({
  client,
  onClose,
  onSaved,
}: {
  client: ClientProductsClient
  onClose: () => void
  onSaved?: (products: Product[]) => void
}) {
  const [assigned, setAssigned] = useState<Product[] | null>(null)
  const [initialIds, setInitialIds] = useState<string[] | null>(null)
  const [catalog, setCatalog] = useState<Product[]>([])
  const [addValue, setAddValue] = useState('')
  const [filter, setFilter] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const busyRef = useRef(busy)
  busyRef.current = busy

  useEffect(() => {
    let alive = true
    setAssigned(null)
    setInitialIds(null)
    setCatalog([])
    setAddValue('')
    setFilter('')
    setError(null)
    Promise.all([fetchClientProducts(client.id), fetchPlanningProducts({ includeFuture: true })])
      .then(([assignedRows, productRows]) => {
        if (!alive) return
        setAssigned(assignedRows)
        setInitialIds(assignedRows.map((row) => row.id))
        setCatalog(productRows.filter((row) => row.is_active))
      })
      .catch((err: unknown) => {
        if (!alive) return
        setAssigned([])
        setInitialIds([])
        setError(errorMessage(err))
      })
    return () => {
      alive = false
    }
  }, [client.id])

  // Модальное окно забирает фокус, держит Tab внутри и возвращает его обратно.
  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const dialog = dialogRef.current
    dialog?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        // Пока идёт сохранение, закрыть окно нельзя: запрос уже нельзя отменить,
        // а ошибку пользователь должен увидеть в открытой модалке.
        if (!busyRef.current) onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const root = dialogRef.current
      if (!root) return
      const items = focusableIn(root)
      if (items.length === 0) {
        event.preventDefault()
        root.focus()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      if (!first || !last) return
      const active = document.activeElement
      if (!(active instanceof HTMLElement) || !root.contains(active)) {
        event.preventDefault()
        const target = event.shiftKey ? last : first
        target.focus()
        return
      }
      if (event.shiftKey && active === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      const previous = previousFocusRef.current
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  // Первое поле становится доступным после загрузки списка — переводим фокус туда.
  useEffect(() => {
    if (assigned === null) return
    const root = dialogRef.current
    if (!root) return
    const active = document.activeElement
    if (active === root || active === document.body) {
      focusableIn(root)[0]?.focus()
    }
  }, [assigned])

  const assignedIds = useMemo(() => new Set((assigned ?? []).map((row) => row.id)), [assigned])
  const addOptions = useMemo(
    () =>
      catalog
        .filter((row) => !assignedIds.has(row.id))
        .map((row) => ({
          value: row.id,
          label: productLabel(row),
          keywords: row.is_future ? 'будущая' : row.code,
        })),
    [assignedIds, catalog],
  )
  const needle = filter.trim().toLocaleLowerCase('ru')
  const visibleAssigned = (assigned ?? []).filter((row) => {
    if (!needle) return true
    return `${row.code} ${row.name}`.toLocaleLowerCase('ru').includes(needle)
  })

  const addProduct = () => {
    const product = catalog.find((row) => row.id === addValue)
    if (!product) return
    setAssigned((current) => {
      const rows = current ?? []
      if (rows.some((row) => row.id === product.id)) return rows
      return sortByCode([...rows, product])
    })
    setAddValue('')
    setError(null)
  }

  const removeProduct = (productId: string) => {
    setAssigned((current) => (current ?? []).filter((row) => row.id !== productId))
  }

  const save = async () => {
    if (assigned === null) return
    setBusy(true)
    setError(null)
    try {
      const saved = await saveClientProducts(
        client.id,
        assigned.map((row) => row.id),
        initialIds ?? undefined,
      )
      onSaved?.(saved)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop">
      <div
        ref={dialogRef}
        className="modal client-products-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Номенклатура клиента ${client.name}`}
        data-testid="client-products-dialog"
        tabIndex={-1}
      >
        <h3 className="section-title">
          Номенклатура клиента {client.name}
          {client.is_future ? ' · будущий' : ''}
        </h3>
        <p className="hint">
          Эти позиции менеджер увидит в планировании после выбора клиента. Уже внесённые в планы
          строки останутся, даже если убрать позицию из списка.
        </p>

        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}

        <div className="client-products-add">
          <SearchSelect
            label="Добавить позицию в список клиента"
            value={addValue}
            onChange={setAddValue}
            disabled={busy || assigned === null}
            wide
            placeholder="Код или название позиции"
            emptyText="Позиция не найдена"
            options={addOptions}
          />
          <button
            type="button"
            className="mini"
            disabled={busy || assigned === null || !addValue}
            onClick={addProduct}
          >
            Добавить в список
          </button>
        </div>

        {assigned !== null && assigned.length > 0 ? (
          <input
            aria-label="Поиск по списку клиента"
            placeholder="Поиск по списку"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            disabled={busy}
          />
        ) : null}

        {assigned === null ? (
          <p className="hint">Загружаем список…</p>
        ) : assigned.length === 0 ? (
          <p className="hint" data-testid="client-products-empty">
            Список пока пуст — добавьте позиции, которые предлагать клиенту.
          </p>
        ) : visibleAssigned.length === 0 ? (
          <p className="hint">По этому запросу позиций нет.</p>
        ) : (
          <div className="client-products-list" data-testid="client-products-list">
            {visibleAssigned.map((product) => (
              <div className="client-products-row" key={product.id}>
                <span>
                  {productLabel(product)}
                  {!product.is_active ? <span className="unit"> · отключена</span> : null}
                </span>
                <button
                  type="button"
                  className="mini"
                  aria-label={`Убрать ${product.name} из списка клиента`}
                  disabled={busy}
                  onClick={() => removeProduct(product.id)}
                >
                  Убрать
                </button>
              </div>
            ))}
          </div>
        )}

        <footer className="modal-actions">
          <span className="hint">Позиций: {assigned?.length ?? '—'}</span>
          <button type="button" className="mini" disabled={busy} onClick={onClose}>
            Отмена
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || assigned === null}
            onClick={() => void save()}
          >
            Сохранить
          </button>
        </footer>
      </div>
    </div>
  )
}

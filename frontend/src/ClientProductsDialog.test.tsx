import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Product } from './api'
import { mockApi } from './apiMock'
import { ClientProductsDialog } from './ClientProductsDialog'

const CLIENT = { id: 'c1', name: 'ООО Ромашка' }

const P1: Product = {
  id: 'p1',
  code: 'SKU-1',
  name: 'Товар 1',
  kind: 'finished',
  unit: 'шт',
  source: '1c',
  is_active: true,
}

const P2: Product = {
  id: 'p2',
  code: 'SKU-2',
  name: 'Товар 2',
  kind: 'finished',
  unit: 'шт',
  source: '1c',
  is_active: true,
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function putBody(): string {
  const mock = fetch as unknown as { mock: { calls: [string, RequestInit?][] } }
  const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT')
  return String(call?.[1]?.body ?? '')
}

function DialogHost() {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Открыть список
      </button>
      {open ? <ClientProductsDialog client={CLIENT} onClose={() => setOpen(false)} /> : null}
    </div>
  )
}

describe('ClientProductsDialog', () => {
  it('добавляет и убирает позиции, сохраняет новый список', async () => {
    const user = userEvent.setup()
    const onSaved = vi.fn()
    mockApi({
      'PUT /api/v1/counterparties/c1/products': { body: [P2] },
      'GET /api/v1/counterparties/c1/products': { body: [P1] },
      '/api/v1/products': { body: [P1, P2] },
    })
    render(<ClientProductsDialog client={CLIENT} onClose={vi.fn()} onSaved={onSaved} />)

    expect(await screen.findByText(/SKU-1 · Товар 1/)).toBeInTheDocument()

    const picker = screen.getByLabelText('Добавить позицию в список клиента')
    await user.click(picker)
    await user.type(picker, 'Товар 2')
    await user.click(await screen.findByRole('option', { name: /SKU-2/ }))
    await user.click(screen.getByRole('button', { name: 'Добавить в список' }))
    expect(screen.getByText(/SKU-2 · Товар 2/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Убрать Товар 1 из списка клиента' }))
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith([P2]))
    // Вместе с новым списком отправляем тот, который видели: сервер не даст
    // затереть правки, сделанные другим окном.
    expect(JSON.parse(putBody())).toEqual({
      product_ids: ['p2'],
      expected_product_ids: ['p1'],
    })
  })

  it('показывает пустой список и подсказывает добавить позиции', async () => {
    mockApi({
      'GET /api/v1/counterparties/c1/products': { body: [] },
      '/api/v1/products': { body: [P1] },
    })
    render(<ClientProductsDialog client={CLIENT} onClose={vi.fn()} />)

    expect(await screen.findByTestId('client-products-empty')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeEnabled()
  })

  it('не закрывается по Escape, пока сохранение ещё идёт', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    let finishSave!: (response: Response) => void
    const saving = new Promise<Response>((resolve) => {
      finishSave = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') return saving
        return String(input).includes('/counterparties/c1/products')
          ? jsonResponse([P1])
          : jsonResponse([P1, P2])
      }),
    )
    render(<ClientProductsDialog client={CLIENT} onClose={onClose} />)

    expect(await screen.findByText(/SKU-1 · Товар 1/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled()

    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('client-products-dialog')).toBeInTheDocument()

    await act(async () => {
      finishSave(jsonResponse([P1]))
    })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('забирает фокус, держит Tab внутри, закрывается Escape и возвращает фокус', async () => {
    const user = userEvent.setup()
    mockApi({
      'GET /api/v1/counterparties/c1/products': { body: [P1] },
      '/api/v1/products': { body: [P1, P2] },
    })
    render(<DialogHost />)

    const opener = screen.getByRole('button', { name: 'Открыть список' })
    await user.click(opener)
    const dialog = await screen.findByTestId('client-products-dialog')
    expect(dialog).toContainElement(document.activeElement as HTMLElement)

    const first = screen.getByLabelText('Добавить позицию в список клиента')
    await waitFor(() => expect(first).toHaveFocus())

    // Tab с последнего элемента возвращается к первому.
    const save = screen.getByRole('button', { name: 'Сохранить' })
    act(() => {
      save.focus()
    })
    await user.tab()
    expect(first).toHaveFocus()

    // Shift+Tab с первого — обратно к последнему.
    await user.tab({ shift: true })
    expect(save).toHaveFocus()

    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByTestId('client-products-dialog')).toBeNull()
    })
    expect(opener).toHaveFocus()
  })
})

import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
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

function putBody(): string {
  const mock = fetch as unknown as { mock: { calls: [string, RequestInit?][] } }
  const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT')
  return String(call?.[1]?.body ?? '')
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
    expect(JSON.parse(putBody())).toEqual({ product_ids: ['p2'] })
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
})

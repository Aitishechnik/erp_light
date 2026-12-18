import { afterEach, describe, expect, it, vi } from 'vitest'
import { createProduct } from './api'
import { mockApi } from './apiMock'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('api: ошибки проверки', () => {
  it('422 с массивом detail показывает поле и ограничение понятным текстом', async () => {
    mockApi({
      '/api/v1/products': {
        status: 422,
        body: {
          detail: [
            {
              type: 'string_too_long',
              loc: ['body', 'name'],
              msg: 'String should have at most 255 characters',
              ctx: { max_length: 255 },
            },
          ],
        },
      },
    })

    await expect(
      createProduct({ code: 'SKU-1', name: 'X'.repeat(300), kind: 'material', unit: 'шт' }),
    ).rejects.toThrow(/наименование \(name\).*255/)
  })
})

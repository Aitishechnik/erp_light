import { afterEach, describe, expect, it, vi } from 'vitest'
import { addTaskReportWithFiles, createProduct } from './api'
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

describe('api: отчёт с файлами', () => {
  it('отправляет поля отчёта и вложения одним multipart-запросом', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ id: 't1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const file = new File(['%PDF-1.4'], 'смета.pdf', { type: 'application/pdf' })

    await addTaskReportWithFiles(
      't1',
      { kind: 'final', text: 'Готово', progress: 100, step_id: null },
      [file],
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('/api/v1/tasks/t1/reports/with-files')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toBeUndefined()
    const form = init?.body as FormData
    expect(form.get('kind')).toBe('final')
    expect(form.get('text')).toBe('Готово')
    expect(form.get('progress')).toBe('100')
    expect(form.get('step_id')).toBeNull()
    const files = form.getAll('files') as File[]
    expect(files.map((item) => item.name)).toEqual(['смета.pdf'])
  })
})

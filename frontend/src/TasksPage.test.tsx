import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionUser, Task, TaskDetail } from './api'
import { mockApi } from './apiMock'
import { TasksPage } from './TasksPage'
import { PERMISSIONS } from './testPermissions'

const MANAGER: SessionUser = {
  id: 'sm-1',
  login: 'sales',
  full_name: 'Иван Петров',
  role: 'sales_manager',
  role_title: 'Менеджер по продажам',
  permissions: PERMISSIONS['sales_manager'],
}

const TASK: Task = {
  id: 't1',
  title: 'Согласовать цены с клиентом',
  description: 'Свести матрицу цен и отправить клиенту',
  priority: 'high',
  priority_title: 'Высокий',
  status: 'in_progress',
  status_title: 'В работе',
  progress: 40,
  start_date: '2026-11-02',
  due_date: '2026-11-06',
  assignee_id: 'sm-1',
  assignee_name: 'Иван Петров',
  created_by_id: 'cd-1',
  created_by_name: 'Коммерческий директор',
  closed_at: null,
  created_at: '2026-11-01T09:00:00Z',
  updated_at: '2026-11-01T09:00:00Z',
  is_overdue: false,
  days_overdue: 0,
  steps: [
    {
      id: 's1',
      title: 'Собрать цены',
      start_date: '2026-11-02',
      due_date: '2026-11-03',
      is_done: true,
      position: 0,
      has_report: true,
      needs_report: false,
    },
  ],
  reports_count: 1,
  files_count: 0,
  last_report: null,
  is_blocked: false,
  dynamic_start: false,
  blocked_by: [],
}

const DETAIL: TaskDetail = {
  ...TASK,
  reports: [
    {
      id: 'r1',
      kind: 'interim',
      kind_title: 'Промежуточный',
      step_id: null,
      step_title: null,
      progress: 40,
      text: 'Собрал половину данных',
      author_id: 'sm-1',
      author_name: 'Иван Петров',
      created_at: '2026-11-01T10:00:00Z',
      files: [],
    },
  ],
  dependencies: [],
  actions: {
    can_edit: true,
    can_change_status: true,
    can_report: true,
    can_delete: false,
    can_reopen: false,
  },
}

afterEach(() => {
  vi.unstubAllGlobals()
  window.location.hash = ''
})

describe('TasksPage', () => {
  it('рисует Гант: цвет приоритета, готовность и этапы', async () => {
    mockApi({ '/api/v1/tasks': { body: [TASK] } })
    render(<TasksPage user={MANAGER} focus={[]} />)

    expect(await screen.findByRole('heading', { level: 1, name: 'Задачи' })).toBeInTheDocument()
    expect(screen.getByTestId('gantt')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Согласовать цены с клиентом' })).toBeInTheDocument()
    expect(screen.getByText('40%')).toBeInTheDocument()

    // Этапы раскрываются по стрелке, полоса задачи остаётся на месте.
    await userEvent.click(screen.getByRole('button', { name: 'Показать этапы' }))
    expect(screen.getByText('Собрать цены')).toBeInTheDocument()
  })

  it('открывает карточку задачи и показывает отчёты', async () => {
    mockApi({
      '/api/v1/tasks/t1': { body: DETAIL },
      '/api/v1/tasks': { body: [TASK] },
    })
    render(<TasksPage user={MANAGER} focus={[]} />)

    await userEvent.click(
      await screen.findByRole('button', { name: 'Согласовать цены с клиентом' }),
    )

    expect(await screen.findByText('Готовность: 40%')).toBeInTheDocument()
    const report = screen.getByText('Собрал половину данных').closest('.task-report') as HTMLElement
    expect(within(report).getByText('Промежуточный')).toBeInTheDocument()
  })

  it('добавляет промежуточный отчёт и показывает его в истории', async () => {
    const user = userEvent.setup()
    const reports = [...DETAIL.reports]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = (init?.method ?? 'GET').toUpperCase()
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        if (url.includes('/api/v1/tasks/t1/reports') && method === 'POST') {
          const payload = JSON.parse(String(init?.body)) as { text: string; progress: number }
          const report = {
            id: 'r2',
            kind: 'interim' as const,
            kind_title: 'Промежуточный',
            step_id: null,
            step_title: null,
            progress: payload.progress,
            text: payload.text,
            author_id: MANAGER.id,
            author_name: MANAGER.full_name,
            created_at: '2026-11-01T11:00:00Z',
            files: [],
          }
          reports.push(report)
          return json({ ...DETAIL, reports, progress: payload.progress })
        }
        if (url.includes('/api/v1/tasks/t1') && method === 'GET') {
          return json({ ...DETAIL, reports })
        }
        if (url.includes('/api/v1/tasks') && method === 'GET') {
          return json([TASK])
        }
        return new Response(JSON.stringify({ detail: 'нет мока' }), { status: 404 })
      }),
    )

    render(<TasksPage user={MANAGER} focus={['t1']} />)

    const box = await screen.findByLabelText('Что сделано')
    await user.type(box, 'Договорились о скидке')
    await user.click(screen.getByRole('button', { name: 'Отправить отчёт' }))

    expect(await screen.findByText('Договорились о скидке')).toBeInTheDocument()
  })
})

const COMMERCIAL: SessionUser = {
  id: 'cd-1',
  login: 'commercial',
  full_name: 'Коммерческий директор',
  role: 'commercial_director',
  role_title: 'Коммерческий директор',
  permissions: PERMISSIONS['commercial_director'],
}

describe('TasksPage — права отдела', () => {
  it('коммерческий директор видит кнопку новой задачи, менеджер — нет', async () => {
    mockApi({
      '/api/v1/tasks/assignees': {
        body: [{ id: 'sm-1', full_name: 'Иван Петров', role_title: 'Менеджер по продажам' }],
      },
      '/api/v1/tasks': { body: [] },
    })
    const director = render(<TasksPage user={COMMERCIAL} focus={[]} />)
    expect(await screen.findByRole('button', { name: '＋ Новая задача' })).toBeInTheDocument()
    director.unmount()

    render(<TasksPage user={MANAGER} focus={[]} />)
    expect(await screen.findByText('Вам пока не поставили ни одной задачи.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '＋ Новая задача' })).not.toBeInTheDocument()
  })
})

describe('TasksPage — этапы', () => {
  it('этап закрывается промежуточным отчётом', async () => {
    const user = userEvent.setup()
    let current: TaskDetail = {
      ...DETAIL,
      reports: [],
      steps: [
        {
          id: 's2',
          title: 'Согласовать скидки',
          start_date: '2026-11-04',
          due_date: '2026-11-06',
          is_done: false,
          position: 0,
          has_report: false,
          needs_report: false,
        },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = (init?.method ?? 'GET').toUpperCase()
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        if (url.includes('/api/v1/tasks/t1/reports') && method === 'POST') {
          const payload = JSON.parse(String(init?.body)) as { text: string; step_id: string }
          current = {
            ...current,
            progress: 100,
            steps: current.steps.map((step) =>
              step.id === payload.step_id
                ? { ...step, is_done: true, has_report: true, needs_report: false }
                : step,
            ),
            reports: [
              {
                id: 'r-step',
                kind: 'interim',
                kind_title: 'Промежуточный',
                step_id: payload.step_id,
                step_title: 'Согласовать скидки',
                progress: 100,
                text: payload.text,
                author_id: MANAGER.id,
                author_name: MANAGER.full_name,
                created_at: '2026-11-05T10:00:00Z',
                files: [],
              },
            ],
          }
          return json(current)
        }
        if (url.includes('/api/v1/tasks/t1') && method === 'GET') return json(current)
        if (url.includes('/api/v1/tasks') && method === 'GET') return json([TASK])
        return new Response(JSON.stringify({ detail: 'нет мока' }), { status: 404 })
      }),
    )

    render(<TasksPage user={MANAGER} focus={['t1']} />)

    await user.click(await screen.findByRole('button', { name: 'Отчёт по этапу' }))
    await user.type(screen.getByLabelText('Что сделано'), 'Скидки согласованы со всеми')
    await user.click(screen.getByRole('button', { name: 'Закрыть этап отчётом' }))

    expect(await screen.findByText('Отчёт получен')).toBeInTheDocument()
    expect(screen.getByText('Скидки согласованы со всеми')).toBeInTheDocument()
  })
})

describe('TasksPage — перенос задачи', () => {
  it('меняет сроки и показывает новые даты', async () => {
    const user = userEvent.setup()
    let current: TaskDetail = {
      ...DETAIL,
      start_date: '2026-11-02',
      due_date: '2026-11-06',
      steps: [],
      reports: [],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = (init?.method ?? 'GET').toUpperCase()
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        if (url.includes('/reschedule') && method === 'POST') {
          const payload = JSON.parse(String(init?.body)) as {
            start_date: string
            due_date: string
          }
          current = { ...current, start_date: payload.start_date, due_date: payload.due_date }
          return json(current)
        }
        if (url.includes('/api/v1/tasks/t1') && method === 'GET') return json(current)
        if (url.includes('/api/v1/tasks') && method === 'GET') return json([TASK])
        return new Response(JSON.stringify({ detail: 'нет мока' }), { status: 404 })
      }),
    )

    render(<TasksPage user={COMMERCIAL} focus={['t1']} />)

    await user.click(await screen.findByRole('button', { name: 'Перенести' }))
    const start = screen.getByLabelText('Новое начало')
    const due = screen.getByLabelText('Новое окончание')
    await user.clear(start)
    await user.type(start, '2026-11-05')
    await user.clear(due)
    await user.type(due, '2026-11-12')
    await user.click(screen.getByRole('button', { name: 'Сохранить перенос' }))

    expect(await screen.findByText(/05\.11\.2026 — 12\.11\.2026/)).toBeInTheDocument()
  })
})

const OTHER_TASK: Task = {
  ...TASK,
  id: 't2',
  title: 'Собрать данные',
  steps: [],
}

describe('TasksPage — зависимости', () => {
  it('показывает блокировку и не даёт отправить отчёт', async () => {
    const blocked: TaskDetail = {
      ...DETAIL,
      is_blocked: true,
      dynamic_start: true,
      blocked_by: ['задача «Собрать данные»'],
      dependencies: [
        {
          id: 'd1',
          task_id: 't2',
          task_title: 'Собрать данные',
          step_id: null,
          step_title: null,
          satisfied: false,
          label: 'задача «Собрать данные»',
        },
      ],
    }
    mockApi({
      '/api/v1/tasks/t1': { body: blocked },
      '/api/v1/tasks': { body: [TASK, OTHER_TASK] },
    })
    render(<TasksPage user={MANAGER} focus={['t1']} />)

    expect(await screen.findByText(/Задача ждёт завершения/)).toBeInTheDocument()
    expect(screen.getByText('задача «Собрать данные»')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Отправить отчёт' })).not.toBeInTheDocument()
    expect(screen.getByText(/Отчёт можно будет прислать/)).toBeInTheDocument()
    expect(screen.getByText(/Старт привязан к мастер-задаче/)).toBeInTheDocument()
  })

  it('добавляет зависимость от другой задачи', async () => {
    const user = userEvent.setup()
    let current: TaskDetail = { ...DETAIL, dependencies: [], is_blocked: false }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = (init?.method ?? 'GET').toUpperCase()
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        if (url.includes('/dependencies') && method === 'POST') {
          current = {
            ...current,
            is_blocked: true,
            blocked_by: ['задача «Собрать данные»'],
            dependencies: [
              {
                id: 'd1',
                task_id: 't2',
                task_title: 'Собрать данные',
                step_id: null,
                step_title: null,
                satisfied: false,
                label: 'задача «Собрать данные»',
              },
            ],
          }
          return json(current)
        }
        if (url.includes('/api/v1/tasks/t1') && method === 'GET') return json(current)
        if (url.includes('/api/v1/tasks') && method === 'GET') return json([TASK, OTHER_TASK])
        return new Response(JSON.stringify({ detail: 'нет мока' }), { status: 404 })
      }),
    )

    render(<TasksPage user={COMMERCIAL} focus={['t1']} />)

    await user.selectOptions(await screen.findByLabelText('Задача'), 't2')
    await user.click(screen.getByRole('button', { name: 'Добавить зависимость' }))

    expect(await screen.findByText('задача «Собрать данные»')).toBeInTheDocument()
    expect(screen.getByText(/Задача ждёт завершения/)).toBeInTheDocument()
  })
})

describe('TasksPage — отчёт с файлами', () => {
  it('финальный отчёт с файлом отправляется одним multipart-запросом и закрывает задачу', async () => {
    const user = userEvent.setup()
    const posts: Array<{
      url: string
      kind: string
      text: string
      progress: string
      files: string[]
    }> = []
    let current: TaskDetail = { ...DETAIL, steps: [], reports: [] }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = (init?.method ?? 'GET').toUpperCase()
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        if (url.endsWith('/api/v1/tasks/t1/reports/with-files') && method === 'POST') {
          const form = init?.body as FormData
          const files = form.getAll('files') as File[]
          posts.push({
            url,
            kind: String(form.get('kind')),
            text: String(form.get('text')),
            progress: String(form.get('progress')),
            files: files.map((file) => file.name),
          })
          const report = {
            id: 'r-final',
            kind: 'final' as const,
            kind_title: 'Финальный',
            step_id: null,
            step_title: null,
            progress: 100,
            text: String(form.get('text')),
            author_id: MANAGER.id,
            author_name: MANAGER.full_name,
            created_at: '2026-11-01T12:00:00Z',
            files: files.map((file, index) => ({
              id: `f-${index}`,
              original_name: file.name,
              size_bytes: file.size,
              content_type: file.type,
              uploaded_by_name: MANAGER.full_name,
              created_at: '2026-11-01T12:00:00Z',
            })),
          }
          current = {
            ...current,
            status: 'done',
            status_title: 'Выполнена',
            progress: 100,
            reports_count: 1,
            files_count: files.length,
            reports: [report],
          }
          return json(current)
        }
        if (url.includes('/api/v1/tasks/t1/reports') && method === 'POST') {
          return new Response(
            JSON.stringify({ detail: 'старый последовательный upload недопустим' }),
            {
              status: 409,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        }
        if (url.endsWith('/api/v1/tasks/t1') && method === 'GET') return json(current)
        if (url.includes('/api/v1/tasks') && method === 'GET') return json([TASK])
        return new Response(JSON.stringify({ detail: 'нет мока' }), { status: 404 })
      }),
    )

    render(<TasksPage user={MANAGER} focus={['t1']} />)

    await user.selectOptions(await screen.findByLabelText('Вид отчёта'), 'final')
    await user.type(screen.getByLabelText('Что сделано'), 'Итог с вложением')
    const file = new File(['%PDF-1.4 final'], 'смета.pdf', { type: 'application/pdf' })
    await user.upload(screen.getByLabelText(/Файлы/), file)
    await user.click(screen.getByRole('button', { name: 'Закрыть задачу' }))

    expect(await screen.findByText('Итог с вложением')).toBeInTheDocument()
    expect(screen.getByText('смета.pdf')).toBeInTheDocument()
    expect(screen.getByText('Задача закрыта: отчёты и файлы только читаются.')).toBeInTheDocument()
    expect(posts).toHaveLength(1)
    expect(posts[0]?.url).toMatch(/\/api\/v1\/tasks\/t1\/reports\/with-files$/)
    expect(posts[0]?.kind).toBe('final')
    expect(posts[0]?.text).toBe('Итог с вложением')
    expect(posts[0]?.progress).toBe('100')
    expect(posts[0]?.files).toEqual(['смета.pdf'])
  })
})

describe('TasksPage — приоритеты и выполнение', () => {
  it('зелёным показывает выполненную задачу, а 100% у незакрытой — нет', async () => {
    const done: Task = {
      ...TASK,
      id: 't-done',
      title: 'Закрытая задача',
      priority: 'high',
      status: 'done',
      status_title: 'Выполнена',
      progress: 100,
      reports_count: 1,
    }
    const almost: Task = {
      ...TASK,
      id: 't-almost',
      title: 'Этапы закрыты',
      status: 'in_progress',
      status_title: 'В работе',
      progress: 100,
    }
    mockApi({ '/api/v1/tasks': { body: [done, almost] } })
    render(<TasksPage user={MANAGER} focus={[]} />)

    const doneRow = (await screen.findByRole('button', { name: 'Закрытая задача' })).closest(
      '.gantt-row',
    )
    const almostRow = screen.getByRole('button', { name: 'Этапы закрыты' }).closest('.gantt-row')
    expect(doneRow).toHaveClass('status-done', 'priority-high')
    expect(almostRow).toHaveClass('status-in_progress')
    expect(almostRow).not.toHaveClass('status-done')
    expect(within(doneRow as HTMLElement).getByText('выполнена')).toHaveClass('gantt-done')
    expect(within(doneRow as HTMLElement).getByText('Выполнена')).toBeInTheDocument()
    expect(within(almostRow as HTMLElement).getByText('100%')).toBeInTheDocument()
    expect(screen.queryByText('низкий приоритет')).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Низкий' })).not.toBeInTheDocument()
  })
})

describe('TasksPage — редактирование задачи', () => {
  it('меняет название, описание, приоритет и исполнителя', async () => {
    const user = userEvent.setup()
    let current: TaskDetail = { ...DETAIL }
    let patched: Record<string, unknown> | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = (init?.method ?? 'GET').toUpperCase()
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        if (url.endsWith('/api/v1/tasks/assignees') && method === 'GET') {
          return json([
            { id: 'sm-1', full_name: 'Иван Петров', role_title: 'Менеджер по продажам' },
            { id: 'sm-2', full_name: 'Пётр Смирнов', role_title: 'Менеджер по продажам' },
          ])
        }
        if (url.endsWith('/api/v1/tasks/t1') && method === 'PATCH') {
          patched = JSON.parse(String(init?.body)) as Record<string, unknown>
          current = {
            ...current,
            title: String(patched.title),
            description: patched.description ? String(patched.description) : null,
            priority: 'normal',
            priority_title: 'Обычный',
            assignee_id: 'sm-2',
            assignee_name: 'Пётр Смирнов',
          }
          return json(current)
        }
        if (url.endsWith('/api/v1/tasks/t1') && method === 'GET') return json(current)
        if (url.includes('/api/v1/tasks') && method === 'GET') return json([TASK])
        return new Response(JSON.stringify({ detail: 'нет мока' }), { status: 404 })
      }),
    )
    render(<TasksPage user={MANAGER} focus={['t1']} />)

    await user.click(await screen.findByRole('button', { name: 'Редактировать' }))
    const form = screen
      .getByRole('heading', { name: 'Редактировать задачу' })
      .closest('form') as HTMLElement
    const title = within(form).getByLabelText('Название')
    await user.clear(title)
    await user.type(title, 'Новое название задачи')
    await user.clear(within(form).getByLabelText('Описание'))
    await user.click(within(form).getByRole('button', { name: 'Обычный' }))
    await within(form).findByRole('option', { name: /Пётр Смирнов/ })
    await user.selectOptions(within(form).getByLabelText('Исполнитель'), 'sm-2')
    await user.click(within(form).getByRole('button', { name: 'Сохранить изменения' }))

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Новое название задачи' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Редактировать задачу' })).not.toBeInTheDocument()
    expect(screen.getByText('Обычный')).toBeInTheDocument()
    expect(screen.getByText(/Исполнитель: Пётр Смирнов/)).toBeInTheDocument()
    expect(patched).toEqual({
      title: 'Новое название задачи',
      description: '',
      priority: 'normal',
      assignee_id: 'sm-2',
    })
  })
})

describe('TasksPage — файлы существующего отчёта', () => {
  it('позволяет прикрепить файл к уже отправленному промежуточному отчёту', async () => {
    const user = userEvent.setup()
    let current: TaskDetail = {
      ...DETAIL,
      reports: DETAIL.reports.map((report) => ({ ...report, files: [] })),
    }
    const uploads: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = (init?.method ?? 'GET').toUpperCase()
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        if (url.endsWith('/api/v1/tasks/t1/reports/r1/files') && method === 'POST') {
          const form = init?.body as FormData
          const file = form.get('file') as File
          uploads.push(`${url}|${file.name}`)
          const uploaded = {
            id: 'f-extra',
            original_name: file.name,
            size_bytes: file.size,
            content_type: file.type,
            uploaded_by_name: MANAGER.full_name,
            created_at: '2026-11-01T12:00:00Z',
          }
          current = {
            ...current,
            files_count: 1,
            reports: current.reports.map((report) =>
              report.id === 'r1' ? { ...report, files: [...report.files, uploaded] } : report,
            ),
          }
          return json(uploaded)
        }
        if (url.endsWith('/api/v1/tasks/t1') && method === 'GET') return json(current)
        if (url.includes('/api/v1/tasks') && method === 'GET') return json([TASK])
        return new Response(JSON.stringify({ detail: 'нет мока' }), { status: 404 })
      }),
    )
    render(<TasksPage user={MANAGER} focus={['t1']} />)

    const report = (await screen.findByText('Собрал половину данных')).closest(
      '.task-report',
    ) as HTMLElement
    const file = new File(['%PDF-1.4 extra'], 'уточнение.pdf', { type: 'application/pdf' })
    await user.upload(within(report).getByLabelText('Добавить файл к отчёту'), file)
    await user.click(within(report).getByRole('button', { name: 'Прикрепить файл' }))

    expect(await screen.findByRole('link', { name: 'уточнение.pdf' })).toBeInTheDocument()
    expect(uploads).toEqual(['/api/v1/tasks/t1/reports/r1/files|уточнение.pdf'])
  })
})

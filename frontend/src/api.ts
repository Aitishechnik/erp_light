/** Клиент API erp_lite. Деньги приходят строками — точность не теряется. */

export type StockRow = {
  batch_item_id: string
  batch_number: string
  batch_date: string
  product_code: string
  product_name: string
  product_kind: string
  unit: string
  quantity_on_hand: string
  unit_cost: string
  value_rub: string
  /** У остатка не заполнена цена: стоимость нулевая, товар нельзя прятать. */
  price_missing?: boolean
  snapshot_date: string | null
}

export type Role =
  | 'sales_manager'
  | 'sales_assistant'
  | 'commercial_director'
  | 'purchase_director'
  | 'import_manager'
  | 'executive_director'
  | 'admin'

/** Права на блок: что можно и в каком охвате. */
export type BlockRights = { actions: string[]; scope: 'own' | 'all' }

export type SessionUser = {
  id: string
  login: string
  full_name: string
  role: Role
  role_title: string
  is_admin?: boolean
  is_active?: boolean
  /** «Ведёт клиентов»: личные продажи независимо от должности. */
  is_manager?: boolean
  created_at?: string | null
  permissions?: Record<string, BlockRights> | null
}

/** Администратор — единственная отдельная роль с полным доступом. */
export const ADMIN_ROLES: Role[] = ['admin']

export function isAdmin(user?: SessionUser | null): boolean {
  return user != null && (user.is_admin === true || ADMIN_ROLES.includes(user.role))
}

/** Что добавляет личный статус «ведёт клиентов» сверх прав должности. */
const MANAGER_GRANTS: Record<string, string[]> = {
  sales_plans: ['view', 'edit', 'submit', 'delete'],
  corrections: ['view', 'propose'],
  annual_plan: ['view'],
  monthly_plan: ['view', 'edit'],
  month_results: ['view', 'reasons'],
  plan_fact: ['view'],
}

export function isActiveManager(user?: SessionUser | null): boolean {
  return user?.is_manager === true
}

/** Разрешено ли действие в блоке — по правам должности и личному статусу. */
export function can(user: SessionUser | null | undefined, block: string, action: string): boolean {
  if (!user) return false
  if (isAdmin(user)) return true
  if (user.permissions?.[block]?.actions.includes(action)) return true
  return isActiveManager(user) && (MANAGER_GRANTS[block]?.includes(action) ?? false)
}

/** Охват блока для чтения: «только свои» или «все». */
export function scopeOf(user: SessionUser | null | undefined, block: string): 'own' | 'all' {
  if (!user) return 'own'
  if (isAdmin(user)) return 'all'
  return user.permissions?.[block]?.scope ?? 'own'
}

/**
 * Охват конкретного действия: если его даёт только личный статус менеджера —
 * всегда «свои». Так директор по закупкам видит все планы, но правит свой.
 */
export function scopeFor(
  user: SessionUser | null | undefined,
  block: string,
  action: string,
): 'own' | 'all' {
  if (!user) return 'own'
  if (isAdmin(user)) return 'all'
  const rights = user.permissions?.[block]
  if (rights?.actions.includes(action)) return rights.scope
  return 'own'
}

/** Даёт ли должность (не личный статус) это действие на всех данных. */
export function canManageAll(
  user: SessionUser | null | undefined,
  block: string,
  action: string,
): boolean {
  if (!user) return false
  if (isAdmin(user)) return true
  const rights = user.permissions?.[block]
  return rights?.scope === 'all' && (rights.actions.includes(action) ?? false)
}

export type Product = {
  id: string
  code: string
  name: string
  kind: string
  unit: string
  source: string
  is_active: boolean
  /** Позиция будущего периода: ещё нет кода 1С, есть только название. */
  is_future?: boolean
}

export type SalesPlanItem = {
  id: string
  client_id: string
  client_name: string
  product_id: string
  product_code: string
  product_name: string
  product_kind: string
  unit: string
  month: number
  quantity: string
  notes: string | null
  product_is_future?: boolean
}

export type SalesPlanStatus = 'draft' | 'filling' | 'on_review' | 'approved'

/** Состав черновика: клиент и позиция, добавленные до ввода количеств. */
export type SalesPlanDraftClient = {
  client_id: string
  client_name: string
}

export type SalesPlanDraftRow = {
  client_id: string
  client_name: string
  product_id: string
  product_code: string
  product_name: string
  unit: string
  product_is_future?: boolean
}

export type SalesPlan = {
  id: string
  year: number
  manager_id: string
  manager_name: string
  created_by_name: string
  status: SalesPlanStatus
  status_title: string
  notes: string | null
  created_at: string
  updated_at: string
  editable_months: number[]
  items: SalesPlanItem[]
  draft_clients?: SalesPlanDraftClient[]
  draft_rows?: SalesPlanDraftRow[]
}

export type SalesPlanItemIn = {
  client_id: string
  product_id: string
  month: number
  quantity: string
}

export type SalesPlanDraftRowIn = {
  client_id: string
  product_id: string
}

/** Помесячный план: строка месяца с количеством из годового плана и причиной. */
export type MonthlyPlanItem = {
  client_id: string
  client_name: string
  product_id: string
  product_code: string
  product_name: string
  unit: string
  annual_quantity: string
  quantity: string
  reason: string | null
  is_new: boolean
  is_removed: boolean
  updated_at: string
  updated_by_name: string | null
}

export type MonthlyPlan = {
  year: number
  month: number
  manager_id: string
  manager_name: string
  status: 'draft' | 'approved'
  status_title: string
  window_start: string
  window_end: string
  window_state: 'not_started' | 'open' | 'closed'
  can_edit: boolean
  can_approve: boolean
  approved_at: string | null
  approved_by_name: string | null
  changed_lines: number
  items: MonthlyPlanItem[]
}

export type MonthlyPlanItemIn = {
  client_id: string
  product_id: string
  quantity: string
  reason: string | null
}

export type MonthlyPlanEvent = {
  kind: string
  kind_title: string
  created_at: string
  actor_name: string | null
  client_id: string | null
  client_name: string | null
  product_id: string | null
  product_name: string | null
  old_quantity: string | null
  new_quantity: string | null
  reason: string | null
}

/** Месяц на странице «План и факт». */
export type PlanFactMonth = {
  year: number
  month: number
  annual_quantity: string
  monthly_quantity: string
  fact_quantity: string
  fact_loaded: boolean
  revised: boolean
  monthly_state: 'none' | 'partial' | 'approved'
  month_closed: boolean
  window_start: string
  window_end: string
  window_state: 'not_started' | 'open' | 'closed'
}

export type PlanFactSummary = {
  year: number
  annual_total: string
  monthly_total: string
  fact_total: string
  months: PlanFactMonth[]
}

export type PlanFactRow = {
  client_id: string
  client_name: string
  manager_id: string | null
  manager_name: string | null
  product_id: string
  product_name: string
  unit: string
  annual_quantity: string
  monthly_quantity: string
  fact_quantity: string
  plan_reason: string | null
  fact_reason: string | null
  is_new: boolean
  removed: boolean
}

export type PlanFactDetail = {
  year: number
  month: number
  annual_quantity: string
  monthly_quantity: string
  fact_quantity: string
  rows: PlanFactRow[]
}

export type AnnualSalesPlanStatus = 'draft' | 'on_review' | 'approved' | 'revision'

export type AnnualSalesPlanManager = {
  manager_id: string
  manager_name: string
  plan_id: string | null
  plan_status: string | null
  plan_status_title: string | null
  approved: boolean
  positions: number
  clients: number
}

export type AnnualSalesPlanItem = {
  manager_id: string
  manager_name: string
  client_id: string
  client_name: string
  product_id: string
  product_code: string
  product_name: string
  product_is_future?: boolean
  unit: string
  month: number
  quantity: string
}

export type AnnualSalesPlan = {
  year: number
  status: AnnualSalesPlanStatus
  status_title: string
  submitted_by_name: string | null
  submitted_at: string | null
  approved_by_name: string | null
  approved_at: string | null
  notes: string | null
  is_stale: boolean
  all_approved: boolean
  missing_managers: string[]
  managers: AnnualSalesPlanManager[]
  items: AnnualSalesPlanItem[]
}

export type SalesPlanCorrectionStatus = 'draft' | 'on_review' | 'approved' | 'rejected'

export type SalesPlanCorrectionItem = {
  id: string
  client_id: string
  client_name: string
  product_id: string
  product_code: string
  product_name: string
  unit: string
  month: number
  quantity: string
  current_quantity: string
  notes: string | null
  product_is_future?: boolean
}

export type SalesPlanCorrection = {
  id: string
  plan_id: string
  status: SalesPlanCorrectionStatus
  status_title: string
  created_by_name: string
  reviewed_by_name: string | null
  reviewed_at: string | null
  reason: string | null
  review_reason: string | null
  created_at: string
  updated_at: string
  annual_needs_reapproval: boolean
  items: SalesPlanCorrectionItem[]
}

export type SalesPlanCorrectionItemIn = {
  client_id: string
  product_id: string
  month: number
  quantity: string
  notes?: string | null
}

export type PurchasePlanStatus = 'draft' | 'on_review' | 'approved'

export type PurchasePlanScheduleEntry = {
  month: number
  /** Потребность месяца. */
  quantity: string
  /** Перекрыто остатком на складе и приходами этого и прошлых месяцев. */
  covered: string
  /** Ещё нужно докупить: потребность минус покрытие. */
  remaining: string
  /** Остаток после месяца — переходит на следующий. */
  carry: string
  /** Перекрыто, %: не больше 100. */
  share: string
  order_year: number
  order_month: number
  overdue: boolean
}

export type PurchasePlanItem = {
  id: string
  /** Основная строка, если это альтернативное сырьё. */
  alternative_of_id: string | null
  sales_product_id: string
  sales_product_name: string
  product_id: string
  product_code: string
  product_name: string
  product_kind: string
  unit: string
  country_id: string
  country_name: string
  delivery_days: number
  quantity: string
  /** Норма расхода: единиц сырья на единицу позиции плана продаж. */
  norm?: string | null
  /** Потребность за год по норме, в единицах сырья. */
  need_quantity?: string
  /** Потребность по месяцам по норме. */
  need_months?: { month: number; quantity: string }[]
  /** Запас (+) или дефицит (−): план закупки − потребность. */
  plan_gap?: string
  price_rub: string | null
  notes: string | null
  /** Поступило по связанным поступлениям, в единицах сырья. */
  fact_quantity: string
  /** Исполнение, %: факт ÷ годовое количество × 100. */
  fact_share: string
  /** Поступило по месяцам прихода партии: только месяцы с фактом. */
  fact_months: { month: number; quantity: string }[]
  /** Альтернатива: сколько её прихода ушло на покрытие основной потребности. */
  used_quantity: string
  used_months: { month: number; quantity: string }[]
  /** Излишек после последнего месяца — переходит на следующий год. */
  carry_forward: string
  /** Остаток сырья на конец последнего закрытого месяца: куплено, но не продано. */
  carryover?: string
  /** Месяц, на конец которого посчитан остаток. */
  carryover_month?: number | null
  schedule: PurchasePlanScheduleEntry[]
}

export type PurchasePlanMonth = { month: number; quantity: string }

export type PurchasePlanPosition = {
  product_id: string
  code: string
  name: string
  unit: string
  total: string
  months: PurchasePlanMonth[]
  /** Продажи закрытых месяцев по факту: подменяют план в покрытии. */
  fact_months?: PurchasePlanMonth[]
  decomposed: boolean
  status: 'ok' | 'added' | 'removed' | 'orphan'
  changed: boolean
  /** Активный шаблон разложения; null или отсутствует — шаблона ещё нет. */
  template?: PurchasePlanTemplateSummary | null
}

export type PurchasePlanTemplateSummary = {
  version: number
  created_at: string
  created_by_name: string
  row_count: number
  alternative_count: number
}

export type PurchasePlanTemplateItem = {
  id: string
  alternative_of_id: string | null
  product_id: string
  product_code: string
  product_name: string
  product_unit: string
  product_kind: string
  product_is_active: boolean
  country_id: string
  country_name: string
  country_is_active: boolean
  norm: string
}

export type PurchasePlanTemplateVersion = {
  id: string
  version: number
  created_at: string
  created_by_name: string
  source_plan_id: string | null
  source_plan_year: number
  items: PurchasePlanTemplateItem[]
}

export type PurchasePlanTemplate = {
  id: string
  sales_product_id: string
  active_version: PurchasePlanTemplateVersion
  history: PurchasePlanTemplateVersion[]
}

export type PurchasePlanChange = {
  product_id: string
  code: string
  name: string
  unit: string
  month: number
  was: string | null
  now: string | null
  kind: 'added' | 'removed' | 'changed'
}

export type PurchasePlanSourceEvent = {
  id: string
  acknowledged_at: string
  acknowledged_by_name: string | null
  changes: PurchasePlanChange[]
}

export type PurchasePlanSource = {
  state: 'ok' | 'changed' | 'revision' | 'missing' | 'no_snapshot'
  title: string
  annual_status_title: string | null
  annual_approved_at: string | null
  snapshot_at: string | null
  acknowledged_at: string | null
  changes: PurchasePlanChange[]
  history: PurchasePlanSourceEvent[]
  revision_requested_at: string | null
  revision_requested_by_name: string | null
}

export type PurchasePlanSignalLine = {
  sales_product: string
  product: string
  unit: string
  norm: string | null
  plan_units: string
  fact_units: string
  units_delta: string
  was_kg: string | null
  now_kg: string | null
  delta_kg: string | null
  alternative: boolean
}

/** Одно изменение плана закупок: было → стало по строкам. */
export type PurchasePlanSignal = {
  id: string
  created_at: string
  month: number | null
  reason: string | null
  actor_name: string | null
  lines: PurchasePlanSignalLine[]
}

export type PurchasePlan = {
  id: string
  year: number
  status: PurchasePlanStatus
  status_title: string
  created_by_name: string
  approved_by_name: string | null
  approved_at: string | null
  notes: string | null
  created_at: string
  updated_at: string
  editable_months: number[]
  /** Закрытые месяцы года: потребность считается по факту продаж. */
  closed_months?: number[]
  source: PurchasePlanSource
  positions: PurchasePlanPosition[]
  items: PurchasePlanItem[]
  signals?: PurchasePlanSignal[]
}

export type PurchasePlanItemIn = {
  id: string | null
  alternative_of_id: string | null
  sales_product_id: string
  product_id: string
  country_id: string
  quantity: string
  norm?: string | null
  price_rub: string | null
  notes?: string | null
}

export type Country = {
  id: string
  name: string
  delivery_days: number
  is_active: boolean
  source: string
}

export type CountryIn = {
  name: string
  delivery_days: number
  is_active?: boolean
}

export type CountryUpdate = {
  name?: string
  delivery_days?: number
  is_active?: boolean
}

export type CounterpartyRole = 'customer' | 'local_supplier' | 'import_supplier'

export type Counterparty = {
  id: string
  name: string
  inn: string | null
  note: string | null
  is_customer: boolean
  is_local_supplier: boolean
  is_import_supplier: boolean
  source: string
  is_active: boolean
  /** Заглушка будущих периодов: карточки ещё нет в 1С. */
  is_future?: boolean
  /** Закреплённый менеджер; в старых моках поля нет — считаем «не закреплён». */
  manager_id?: string | null
  manager_name?: string | null
}

export type CounterpartyIn = {
  name: string
  inn?: string | null
  note?: string | null
  is_customer?: boolean
  is_local_supplier?: boolean
  is_import_supplier?: boolean
  /** Менеджер по продажам, за которым закреплён клиент. */
  manager_id?: string | null
}

/** Категории валютных платежей: инвойс и рисковая надбавка закрываются отдельно. */
export type PaymentCategory = 'invoice' | 'risk'

/** Валюты общих расходов: выбор только из этих двух. */
export type ExpenseCurrency = 'RUB' | 'USD'

export type BatchItem = {
  id: string
  product_code: string
  product_name: string
  product_kind: string
  unit: string
  quantity: string
  unit_price_currency: string
  duty_percent: string
  vat_percent: string
  risk_unit_currency: string
  /** Пошлина строки, ₽: фикс после растаможки, до неё — null. */
  duty_fixed_rub: string | null
  /** НДС строки, ₽: фикс после растаможки, до неё — null. */
  vat_fixed_rub: string | null
  /** Строка плана закупок; null — закупка без плана. */
  purchase_plan_item_id: string | null
  /** Готовая подпись строки плана: «2026 · Китай · поставщик». */
  purchase_plan_label: string | null
  invoice_currency: string
  risk_currency: string
  duty_rub: string
  vat_rub: string
  risk_rub: string
  expenses_rub: string
  item_total_rub: string
  unit_cost: string
  quantity_on_hand: string
}

export type BatchFinance = {
  invoice_total_currency: string
  risk_total_currency: string
  exchange_rate: string
  rate_date: string | null
  rate_updated_at: string | null
  invoice_paid_currency: string
  invoice_paid_rub: string
  invoice_remaining_currency: string
  invoice_rate: string
  risk_paid_currency: string
  risk_paid_rub: string
  risk_remaining_currency: string
  risk_rate: string
  planned_invoice_currency: string
  planned_invoice_rub: string
  planned_risk_currency: string
  planned_risk_rub: string
  expenses_rub: string
  duty_rub: string
  vat_rub: string
  /** Средний курс партии по инвойсу и Risk — он виден в списке поступлений. */
  average_rate: string
  final_cost_rub: string
}

export type BatchPayment = {
  id: string
  payment_date: string
  amount_currency: string
  exchange_rate: string
  /** Курс подставлен автокурсом (ЦБ на день + 8 %), а не введён вручную. */
  auto_rate: boolean
  amount_rub: string
  category: PaymentCategory
  comment: string | null
}

export type BatchPaymentIn = {
  payment_date: string
  amount_currency: string
  exchange_rate: string
  auto_rate: boolean
  category: PaymentCategory
  comment?: string | null
}

export type Batch = {
  id: string
  batch_number: string
  batch_type: string
  batch_date: string
  currency: string
  supplier_id: string | null
  supplier: string | null
  source: string
  comment: string | null
  created_at: string
  /** Дата растаможки; null — партия ещё не растаможена. */
  customs_date: string | null
  /** Курс, по которому зафиксированы пошлина и НДС. */
  customs_rate: string | null
  finance: BatchFinance
  payments: BatchPayment[]
  expenses: BatchExpense[]
  items: BatchItem[]
}

export type BatchItemIn = {
  /** Строка партии: нужна, чтобы сменить ссылку на план у растаможенной партии. */
  id?: string | null
  product_code: string
  product_name?: string | null
  quantity: string
  unit_price_currency: string
  duty_percent: string
  vat_percent: string
  risk_unit_currency: string
  /** Строка плана закупок; null — закупка без плана. */
  purchase_plan_item_id?: string | null
}

export type BatchExpenseIn = {
  amount_currency: string
  currency: ExpenseCurrency
  description: string
}

export type BatchExpense = {
  id: string
  amount_currency: string
  currency: ExpenseCurrency
  amount_rub: string
  description: string
}

export type BatchIn = {
  batch_number: string
  batch_date: string
  currency: string
  supplier_id: string | null
  supplier?: string | null
  current_exchange_rate: string | null
  auto_rate: boolean
  comment?: string | null
  items: BatchItemIn[]
  payments: BatchPaymentIn[]
  expenses: BatchExpenseIn[]
}

export type CurrencyRate = {
  code: string
  rate_date: string
  rate: string
  nominal: number
  source: string
}

export type ImportKind = {
  kind: string
  title: string
  entity: string
  columns: string[]
  roles: Role[]
  note: string | null
}

export type ImportSession = {
  id: string
  kind: string
  kind_title: string
  file_name: string
  status: string
  rows_total: number
  rows_created: number
  rows_updated: number
  rows_skipped: number
  rows_failed: number
  message: string | null
  created_at: string
}

export type ProductIn = {
  code: string
  name: string
  kind: string
  unit: string
}

export class ApiError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

const moneyFormat = new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})
const quantityFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 })
const dateFormat = new Intl.DateTimeFormat('ru-RU')

export const MONTH_TITLES = [
  'Январь',
  'Февраль',
  'Март',
  'Апрель',
  'Май',
  'Июнь',
  'Июль',
  'Август',
  'Сентябрь',
  'Октябрь',
  'Ноябрь',
  'Декабрь',
]

export const MONTH_SHORT = [
  'янв',
  'фев',
  'мар',
  'апр',
  'май',
  'июн',
  'июл',
  'авг',
  'сен',
  'окт',
  'ноя',
  'дек',
]

export function formatMoney(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  const parsed = Number(value)
  return Number.isFinite(parsed) ? moneyFormat.format(parsed) : value
}

export function formatQuantity(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  const parsed = Number(value)
  return Number.isFinite(parsed) ? quantityFormat.format(parsed) : value
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : dateFormat.format(parsed)
}

export const PRODUCT_KIND_LABELS: Record<string, string> = {
  material: 'Материал',
  raw: 'Сырьё',
  finished: 'Готовая продукция',
}

/** Названия видов для фильтров: там уместно множественное число. */
export const PRODUCT_KIND_FILTER_TITLES: Record<string, string> = {
  material: 'Материалы',
  raw: 'Сырьё',
  finished: 'Готовая продукция',
}

export const PRODUCT_KINDS = ['material', 'raw', 'finished']

/** Роли контрагента из его признаков. */
export function counterpartyRoles(row: {
  is_customer: boolean
  is_local_supplier: boolean
  is_import_supplier: boolean
}): string[] {
  const roles: string[] = []
  if (row.is_customer) roles.push('Покупатель')
  if (row.is_local_supplier) roles.push('Локальный поставщик')
  if (row.is_import_supplier) roles.push('Импортный поставщик')
  return roles
}

/** Подпись контрагента в списках выбора: заглушка помечена «будущий». */
export function counterpartyLabel(row: { name: string; is_future?: boolean }): string {
  return row.is_future ? `${row.name} · будущий` : row.name
}

/** Русские подписи частых полей — чтобы ошибка проверки читалась человеком. */
const VALIDATION_FIELD_TITLES: Record<string, string> = {
  name: 'наименование',
  code: 'код',
  unit: 'единица',
  quantity: 'количество',
  amount: 'сумма',
  price: 'цена',
  date: 'дата',
  inn: 'ИНН',
}

/**
 * Текст ошибки проверки FastAPI/Pydantic: detail бывает строкой или массивом
 * объектов `{loc, msg, type}` — свернуть массив в одну понятную строку.
 */
function validationMessage(detail: unknown): string | null {
  if (typeof detail === 'string') return detail
  if (!Array.isArray(detail)) return null
  const parts: string[] = []
  for (const item of detail) {
    if (typeof item === 'string') {
      parts.push(item)
      continue
    }
    if (!item || typeof item !== 'object') continue
    const row = item as { loc?: unknown; msg?: unknown; type?: unknown; ctx?: unknown }
    const loc = Array.isArray(row.loc)
      ? row.loc.filter((part) => part !== 'body' && part !== 'query' && part !== 'path').map(String)
      : []
    const type = typeof row.type === 'string' ? row.type : ''
    const msg = typeof row.msg === 'string' ? row.msg : ''
    const ctx = row.ctx && typeof row.ctx === 'object' ? (row.ctx as Record<string, unknown>) : {}
    let text = ''
    if (type === 'string_too_long') {
      text = `слишком длинное значение${
        typeof ctx.max_length === 'number' ? ` (максимум ${ctx.max_length})` : ''
      }`
    } else if (type === 'string_too_short') {
      text = `слишком короткое значение${
        typeof ctx.min_length === 'number' ? ` (минимум ${ctx.min_length})` : ''
      }`
    } else if (type === 'missing') {
      text = 'обязательное поле'
    } else if (type === 'greater_than') {
      text = `значение должно быть больше ${String(ctx.gt ?? '')}`.trim()
    } else if (type === 'less_than') {
      text = `значение должно быть меньше ${String(ctx.lt ?? '')}`.trim()
    } else {
      text = msg || 'некорректное значение'
    }
    // Оставляем и исходный текст проверки: он помогает в логах и поддержке.
    if (msg && text !== msg) text = `${text} — ${msg}`
    const field = loc
      .map((part) => {
        const title = VALIDATION_FIELD_TITLES[part]
        return title ? `${title} (${part})` : part
      })
      .join('.')
    parts.push(field ? `${field}: ${text}` : text)
  }
  return parts.length ? parts.join('; ') : null
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const isFormData = init?.body instanceof FormData
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: isFormData ? undefined : { 'Content-Type': 'application/json' },
    ...init,
  })
  if (!response.ok) {
    let detail = `Ошибка запроса: HTTP ${response.status}`
    try {
      const body = (await response.json()) as { detail?: unknown }
      const described = validationMessage(body.detail)
      if (described) detail = described
    } catch {
      // Тело не JSON — оставляем общий текст.
    }
    throw new ApiError(detail, response.status)
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

export function fetchStock(signal?: AbortSignal): Promise<StockRow[]> {
  return request<StockRow[]>('/api/v1/stock', { signal })
}

export function fetchBatches(from?: string, to?: string): Promise<Batch[]> {
  const params = new URLSearchParams()
  if (from) params.set('from', from)
  if (to) params.set('to', to)
  const query = params.toString()
  return request<Batch[]>(`/api/v1/batches${query ? `?${query}` : ''}`)
}

export function updateBatch(batchId: string, payload: BatchIn): Promise<Batch> {
  return request<Batch>(`/api/v1/batches/${batchId}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

export function deleteBatch(batchId: string): Promise<void> {
  return request<void>(`/api/v1/batches/${batchId}`, { method: 'DELETE' })
}

/** Растаможка: дата, курс фиксации и (необязательно) правка итогов вручную. */
export type CustomsIn = {
  customs_date: string
  rate: string
  duty_rub?: string | null
  vat_rub?: string | null
}

export function applyCustoms(batchId: string, payload: CustomsIn): Promise<Batch> {
  return request<Batch>(`/api/v1/batches/${batchId}/customs`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

/** Отмена растаможки: проценты пошлины и НДС возвращаются в строки. */
export function cancelCustoms(batchId: string): Promise<Batch> {
  return request<Batch>(`/api/v1/batches/${batchId}/customs`, { method: 'DELETE' })
}

/** Курс валюты: без даты — последний доступный (он же для незакрытой части). */
export function fetchRate(code: string, day?: string): Promise<CurrencyRate> {
  const query = day ? `?date=${day}` : ''
  return request<CurrencyRate>(`/api/v1/rates/${code}${query}`)
}

export function login(loginName: string, password: string): Promise<SessionUser> {
  return request<SessionUser>('/api/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify({ login: loginName, password }),
  })
}

export function logout(): Promise<void> {
  return request<void>('/api/v1/auth/logout', { method: 'POST' })
}

export function fetchMe(): Promise<SessionUser> {
  return request<SessionUser>('/api/v1/auth/me')
}

export function fetchUsers(role?: Role): Promise<SessionUser[]> {
  const query = role ? `?role=${role}` : ''
  return request<SessionUser[]>(`/api/v1/users${query}`)
}

/** Активные менеджеры по продажам — для карточки клиента и планов. */
export function fetchManagers(): Promise<SessionUser[]> {
  return request<SessionUser[]>('/api/v1/users/managers')
}

/** Виды номенклатуры, доступные в планировании: только сырьё и готовая продукция. */
export const PLANNING_PRODUCT_KINDS: readonly string[] = ['raw', 'finished']

export function fetchProducts(options?: {
  kinds?: readonly string[]
  includeFuture?: boolean
}): Promise<Product[]> {
  const parts: string[] = []
  if (options?.kinds?.length) parts.push(`kinds=${options.kinds.join(',')}`)
  if (options?.includeFuture) parts.push('include_future=true')
  const query = parts.join('&')
  return request<Product[]>(`/api/v1/products${query ? `?${query}` : ''}`)
}

/** Номенклатура для меню планирования: материалы не попадают, будущие — по запросу. */
export function fetchPlanningProducts(options?: { includeFuture?: boolean }): Promise<Product[]> {
  return fetchProducts({
    kinds: PLANNING_PRODUCT_KINDS,
    includeFuture: options?.includeFuture,
  }).then((rows) => rows.filter((row) => PLANNING_PRODUCT_KINDS.includes(row.kind)))
}

/** Одна позиция номенклатуры: объект из сообщения открывается по ссылке. */
export function fetchProduct(productId: string): Promise<Product> {
  return request<Product>(`/api/v1/products/${productId}`)
}

export function createProduct(payload: ProductIn): Promise<Product> {
  return request<Product>('/api/v1/products', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function updateProduct(
  productId: string,
  payload: Partial<ProductIn> & { is_active?: boolean },
): Promise<Product> {
  return request<Product>(`/api/v1/products/${productId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

/** Позиция будущего периода: только название и единица, кода 1С ещё нет. */
export type FutureProduct = {
  id: string
  name: string
  unit: string
  kind: string
  created_at: string
  plans_count: number
  rows_count: number
  other_documents: number
  years: number[]
  delete_allowed: boolean
}

export type FutureProductBindResult = {
  product_id: string
  product_code: string
  product_name: string
  product_unit: string
  plan_rows: number
  plans: number
  other_rows: number
  years: number[]
}

export function fetchFutureProducts(): Promise<FutureProduct[]> {
  return request<FutureProduct[]>('/api/v1/future-products')
}

export function createFutureProduct(payload: { name: string; unit: string }): Promise<Product> {
  return request<Product>('/api/v1/future-products', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function updateFutureProduct(
  productId: string,
  payload: { name?: string; unit?: string },
): Promise<Product> {
  return request<Product>(`/api/v1/future-products/${productId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export function deleteFutureProduct(productId: string): Promise<void> {
  return request<void>(`/api/v1/future-products/${productId}`, { method: 'DELETE' })
}

export function bindFutureProduct(
  productId: string,
  targetProductId: string,
): Promise<FutureProductBindResult> {
  return request<FutureProductBindResult>(`/api/v1/future-products/${productId}/bind`, {
    method: 'POST',
    body: JSON.stringify({ product_id: targetProductId }),
  })
}

/** Контрагент будущего периода: название и роли, карточки в 1С ещё нет. */
export type FutureCounterparty = {
  id: string
  name: string
  is_customer: boolean
  is_local_supplier: boolean
  is_import_supplier: boolean
  created_at: string
  plans_count: number
  rows_count: number
  other_documents: number
  years: number[]
  delete_allowed: boolean
}

export type FutureCounterpartyRoles = {
  is_customer?: boolean
  is_local_supplier?: boolean
  is_import_supplier?: boolean
}

export type FutureCounterpartyBindResult = {
  counterparty_id: string
  counterparty_name: string
  /** Роли, которых не было у цели и которые добавились при привязке. */
  roles_added: string[]
  plan_rows: number
  plans: number
  other_rows: number
  years: number[]
}

/** Подписи ролей для результата привязки: ключи те же, что у фильтра справочника. */
export const FUTURE_COUNTERPARTY_ROLE_TITLES: Record<string, string> = {
  customer: 'покупатель',
  local_supplier: 'местный поставщик',
  import_supplier: 'импортный поставщик',
}

export function fetchFutureCounterparties(): Promise<FutureCounterparty[]> {
  return request<FutureCounterparty[]>('/api/v1/future-counterparties')
}

export function createFutureCounterparty(
  payload: { name: string } & FutureCounterpartyRoles,
): Promise<Counterparty> {
  return request<Counterparty>('/api/v1/future-counterparties', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function updateFutureCounterparty(
  counterpartyId: string,
  payload: { name?: string } & FutureCounterpartyRoles,
): Promise<Counterparty> {
  return request<Counterparty>(`/api/v1/future-counterparties/${counterpartyId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export function deleteFutureCounterparty(counterpartyId: string): Promise<void> {
  return request<void>(`/api/v1/future-counterparties/${counterpartyId}`, { method: 'DELETE' })
}

export function bindFutureCounterparty(
  counterpartyId: string,
  targetCounterpartyId: string,
): Promise<FutureCounterpartyBindResult> {
  return request<FutureCounterpartyBindResult>(
    `/api/v1/future-counterparties/${counterpartyId}/bind`,
    {
      method: 'POST',
      body: JSON.stringify({ counterparty_id: targetCounterpartyId }),
    },
  )
}

export function fetchCounterparties(options?: {
  role?: CounterpartyRole
  includeInactive?: boolean
  includeFuture?: boolean
}): Promise<Counterparty[]> {
  const params = new URLSearchParams()
  if (options?.role) params.set('role', options.role)
  if (options?.includeInactive) params.set('include_inactive', 'true')
  if (options?.includeFuture) params.set('include_future', 'true')
  const query = params.toString()
  return request<Counterparty[]>(`/api/v1/counterparties${query ? `?${query}` : ''}`)
}

export function createCounterparty(payload: CounterpartyIn): Promise<Counterparty> {
  return request<Counterparty>('/api/v1/counterparties', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

/** Один контрагент: объект из сообщения открывается по ссылке. */
export function fetchCounterparty(counterpartyId: string): Promise<Counterparty> {
  return request<Counterparty>(`/api/v1/counterparties/${counterpartyId}`)
}

export function updateCounterparty(
  counterpartyId: string,
  payload: Partial<CounterpartyIn> & { is_active?: boolean },
): Promise<Counterparty> {
  return request<Counterparty>(`/api/v1/counterparties/${counterpartyId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

/** Номенклатура клиента: позиции, которые предлагаются ему в планировании. */
export function fetchClientProducts(counterpartyId: string): Promise<Product[]> {
  return request<Product[]>(`/api/v1/counterparties/${counterpartyId}/products`)
}

export function saveClientProducts(
  counterpartyId: string,
  productIds: string[],
  expectedProductIds?: string[],
): Promise<Product[]> {
  return request<Product[]>(`/api/v1/counterparties/${counterpartyId}/products`, {
    method: 'PUT',
    body: JSON.stringify({
      product_ids: productIds,
      ...(expectedProductIds ? { expected_product_ids: expectedProductIds } : {}),
    }),
  })
}

export function fetchCountries(options?: { includeInactive?: boolean }): Promise<Country[]> {
  const params = new URLSearchParams()
  if (options?.includeInactive) params.set('include_inactive', 'true')
  const query = params.toString()
  return request<Country[]>(`/api/v1/countries${query ? `?${query}` : ''}`)
}

export function createCountry(payload: CountryIn): Promise<Country> {
  return request<Country>('/api/v1/countries', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function updateCountry(countryId: string, payload: CountryUpdate): Promise<Country> {
  return request<Country>(`/api/v1/countries/${countryId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export function fetchImportKinds(): Promise<ImportKind[]> {
  return request<ImportKind[]>('/api/v1/imports/kinds')
}

export function fetchImports(limit = 20): Promise<ImportSession[]> {
  return request<ImportSession[]>(`/api/v1/imports?limit=${limit}`)
}

/** Период выгрузки, если шапку файла нужно уточнить вручную. */
export type ImportPeriod = { year: number; month: number }

export function uploadImport(
  kind: string,
  file: File,
  period?: ImportPeriod,
): Promise<ImportSession> {
  const form = new FormData()
  form.append('file', file)
  const query = period ? `?year=${period.year}&month=${period.month}` : ''
  return request<ImportSession>(`/api/v1/imports/${kind}${query}`, { method: 'POST', body: form })
}

/** Загрузка файла «Партия» из 1С в конкретное поступление (из его карточки). */
export type BatchImportResult = {
  batch: Batch
  report: ImportSession
}

export function uploadBatchItems(batchId: string, file: File): Promise<BatchImportResult> {
  const form = new FormData()
  form.append('file', file)
  return request<BatchImportResult>(`/api/v1/batches/${batchId}/import-items`, {
    method: 'POST',
    body: form,
  })
}

export function fetchSalesPlans(): Promise<SalesPlan[]> {
  return request<SalesPlan[]>('/api/v1/sales-plans')
}

export function createSalesPlan(year: number, managerId?: string): Promise<SalesPlan> {
  return request<SalesPlan>('/api/v1/sales-plans', {
    method: 'POST',
    body: JSON.stringify(managerId ? { year, manager_id: managerId } : { year }),
  })
}

export function saveSalesPlanItems(
  planId: string,
  items: SalesPlanItemIn[],
  rows: SalesPlanDraftRowIn[] = [],
  clients: string[] = [],
): Promise<SalesPlan> {
  return request<SalesPlan>(`/api/v1/sales-plans/${planId}/items`, {
    method: 'PUT',
    body: JSON.stringify({
      items,
      clients: clients.map((clientId) => ({ client_id: clientId })),
      rows,
    }),
  })
}

export function salesPlanAction(
  planId: string,
  action: 'send-to-fill' | 'submit' | 'approve',
): Promise<SalesPlan> {
  return request<SalesPlan>(`/api/v1/sales-plans/${planId}/${action}`, { method: 'POST' })
}

export function rejectSalesPlan(planId: string, reason: string): Promise<SalesPlan> {
  return request<SalesPlan>(`/api/v1/sales-plans/${planId}/reject`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function deleteSalesPlan(planId: string): Promise<void> {
  return request<void>(`/api/v1/sales-plans/${planId}`, { method: 'DELETE' })
}

export function fetchAnnualSalesPlan(year: number): Promise<AnnualSalesPlan> {
  return request<AnnualSalesPlan>(`/api/v1/annual-sales-plans?year=${year}`)
}

export function annualSalesPlanPositionsXlsxUrl(year: number): string {
  return `/api/v1/annual-sales-plans/${year}/positions.xlsx`
}

export function annualSalesPlanComparisonXlsxUrl(year: number): string {
  return `/api/v1/annual-sales-plans/${year}/comparison.xlsx`
}

export function annualSalesPlanAction(
  year: number,
  action: 'submit' | 'approve',
): Promise<AnnualSalesPlan> {
  return request<AnnualSalesPlan>(`/api/v1/annual-sales-plans/${year}/${action}`, {
    method: 'POST',
  })
}

export function rejectAnnualSalesPlan(year: number, reason: string): Promise<AnnualSalesPlan> {
  return request<AnnualSalesPlan>(`/api/v1/annual-sales-plans/${year}/reject`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function reopenAnnualSalesPlan(year: number, reason: string): Promise<AnnualSalesPlan> {
  return request<AnnualSalesPlan>(`/api/v1/annual-sales-plans/${year}/reopen`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

/** Помесячный план: пересмотр месяца в окне 23 — последний день предыдущего. */
function monthlyManagerQuery(managerId?: string | null): string {
  return managerId ? `&manager_id=${managerId}` : ''
}

export function fetchMonthlyPlan(
  year: number,
  month: number,
  managerId?: string | null,
): Promise<MonthlyPlan> {
  return request<MonthlyPlan>(
    `/api/v1/monthly-sales-plans?year=${year}&month=${month}${monthlyManagerQuery(managerId)}`,
  )
}

export function saveMonthlyPlan(
  year: number,
  month: number,
  items: MonthlyPlanItemIn[],
  managerId?: string | null,
): Promise<MonthlyPlan> {
  return request<MonthlyPlan>(
    `/api/v1/monthly-sales-plans/${year}/${month}${managerId ? `?manager_id=${managerId}` : ''}`,
    { method: 'PUT', body: JSON.stringify({ items }) },
  )
}

export function approveMonthlyPlan(
  year: number,
  month: number,
  managerId?: string | null,
): Promise<MonthlyPlan> {
  return request<MonthlyPlan>(
    `/api/v1/monthly-sales-plans/${year}/${month}/approve${managerId ? `?manager_id=${managerId}` : ''}`,
    { method: 'POST' },
  )
}

export function fetchMonthlyPlanHistory(
  year: number,
  month: number,
  managerId?: string | null,
): Promise<MonthlyPlanEvent[]> {
  return request<MonthlyPlanEvent[]>(
    `/api/v1/monthly-sales-plans/${year}/${month}/history${managerId ? `?manager_id=${managerId}` : ''}`,
  )
}

/** «План и факт»: сводка года и детализация месяца. */
export function fetchPlanFact(year: number, managerId?: string | null): Promise<PlanFactSummary> {
  return request<PlanFactSummary>(`/api/v1/plan-fact?year=${year}${monthlyManagerQuery(managerId)}`)
}

export function fetchPlanFactMonth(
  year: number,
  month: number,
  managerId?: string | null,
): Promise<PlanFactDetail> {
  return request<PlanFactDetail>(
    `/api/v1/plan-fact/${year}/${month}${managerId ? `?manager_id=${managerId}` : ''}`,
  )
}

export function fetchSalesPlanCorrections(planId: string): Promise<SalesPlanCorrection[]> {
  return request<SalesPlanCorrection[]>(`/api/v1/sales-plan-corrections?plan_id=${planId}`)
}

export function createSalesPlanCorrection(planId: string): Promise<SalesPlanCorrection> {
  return request<SalesPlanCorrection>('/api/v1/sales-plan-corrections', {
    method: 'POST',
    body: JSON.stringify({ plan_id: planId }),
  })
}

export function saveSalesPlanCorrectionItems(
  correctionId: string,
  items: SalesPlanCorrectionItemIn[],
): Promise<SalesPlanCorrection> {
  return request<SalesPlanCorrection>(`/api/v1/sales-plan-corrections/${correctionId}/items`, {
    method: 'PUT',
    body: JSON.stringify({ items }),
  })
}

export function submitSalesPlanCorrection(correctionId: string): Promise<SalesPlanCorrection> {
  return request<SalesPlanCorrection>(`/api/v1/sales-plan-corrections/${correctionId}/submit`, {
    method: 'POST',
  })
}

export function approveSalesPlanCorrection(correctionId: string): Promise<SalesPlanCorrection> {
  return request<SalesPlanCorrection>(`/api/v1/sales-plan-corrections/${correctionId}/approve`, {
    method: 'POST',
  })
}

export function rejectSalesPlanCorrection(
  correctionId: string,
  reason: string,
): Promise<SalesPlanCorrection> {
  return request<SalesPlanCorrection>(`/api/v1/sales-plan-corrections/${correctionId}/reject`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function deleteSalesPlanCorrection(correctionId: string): Promise<void> {
  return request<void>(`/api/v1/sales-plan-corrections/${correctionId}`, { method: 'DELETE' })
}

/** План закупок сырья: один ручной план на год, утверждает исполнительный директор. */
export function fetchPurchasePlans(year?: number): Promise<PurchasePlan[]> {
  const query = year ? `?year=${year}` : ''
  return request<PurchasePlan[]>(`/api/v1/purchase-plans${query}`)
}

export function createPurchasePlan(year: number): Promise<PurchasePlan> {
  return request<PurchasePlan>('/api/v1/purchase-plans', {
    method: 'POST',
    body: JSON.stringify({ year }),
  })
}

export function savePurchasePlanItems(
  planId: string,
  items: PurchasePlanItemIn[],
  version: string | null = null,
): Promise<PurchasePlan> {
  return request<PurchasePlan>(`/api/v1/purchase-plans/${planId}/items`, {
    method: 'PUT',
    body: JSON.stringify({ items, version }),
  })
}

export function fetchPurchasePlanTemplate(salesProductId: string): Promise<PurchasePlanTemplate> {
  return request<PurchasePlanTemplate>(`/api/v1/purchase-plan-templates/${salesProductId}`)
}

export function savePurchasePlanTemplate(
  planId: string,
  salesProductId: string,
): Promise<PurchasePlan> {
  return request<PurchasePlan>(
    `/api/v1/purchase-plans/${planId}/positions/${salesProductId}/template`,
    { method: 'POST' },
  )
}

export function applyPurchasePlanTemplate(
  planId: string,
  salesProductId: string,
): Promise<PurchasePlan> {
  return request<PurchasePlan>(
    `/api/v1/purchase-plans/${planId}/positions/${salesProductId}/apply-template`,
    { method: 'POST' },
  )
}

export function submitPurchasePlan(planId: string): Promise<PurchasePlan> {
  return request<PurchasePlan>(`/api/v1/purchase-plans/${planId}/submit`, { method: 'POST' })
}

export function approvePurchasePlan(planId: string): Promise<PurchasePlan> {
  return request<PurchasePlan>(`/api/v1/purchase-plans/${planId}/approve`, { method: 'POST' })
}

export function rejectPurchasePlan(planId: string, reason: string): Promise<PurchasePlan> {
  return request<PurchasePlan>(`/api/v1/purchase-plans/${planId}/reject`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function reopenPurchasePlan(planId: string, reason: string): Promise<PurchasePlan> {
  return request<PurchasePlan>(`/api/v1/purchase-plans/${planId}/reopen`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function acknowledgePurchasePlanSource(planId: string): Promise<PurchasePlan> {
  return request<PurchasePlan>(`/api/v1/purchase-plans/${planId}/acknowledge-source`, {
    method: 'POST',
  })
}

export function requestPurchasePlanRevision(planId: string, reason: string): Promise<PurchasePlan> {
  return request<PurchasePlan>(`/api/v1/purchase-plans/${planId}/request-revision`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function deletePurchasePlan(planId: string): Promise<void> {
  return request<void>(`/api/v1/purchase-plans/${planId}`, { method: 'DELETE' })
}

/** Строка итогов месяца: клиент × товар, план и факт. */
export type MonthRow = {
  client_id: string
  client_name: string
  manager_id: string | null
  manager_name: string | null
  product_id: string
  product_name: string
  unit: string
  plan_quantity: string
  fact_quantity: string
  fact_amount: string
  deviation: string
  group: 'plan' | 'extra' | 'short'
  manager_mismatch: boolean
  /** Причина отклонения; в моках может отсутствовать. */
  reason?: ReasonInfo | null
}

/** Причина отклонения по строке итогов. */
export type ReasonInfo = {
  code: string
  title: string
  comment: string | null
  author_name: string | null
  updated_at: string
}

export type ReasonOption = { code: string; title: string }

/** Решение месяца: что делаем с нереализованным объёмом. */
export type MonthDecision = {
  code: 'transfer_sales' | 'transfer_purchase' | 'accept'
  title: string
  comment: string | null
  target_year: number | null
  target_month: number | null
  author_name: string | null
  at: string
}

export type TransferDraft = {
  manager_name: string
  plan_id: string
  correction_id: string
  lines: number
  quantity: string
}

export type TransferSkipped = { manager_name: string; reason: string }

export type TransferDrafts = { created: TransferDraft[]; skipped: TransferSkipped[] }

export type MonthDecisionIn = {
  decision: 'transfer_sales' | 'transfer_purchase' | 'accept'
  target_year?: number | null
  target_month?: number | null
  comment?: string | null
}

/** Строка файла продаж, которую не удалось сопоставить с номенклатурой. */
export type MonthUnmatched = {
  id: string
  source_name: string
  client_name: string | null
  quantity: string
  amount_rub: string
}

export type MonthResult = {
  year: number
  month: number
  plan_approved: boolean
  rows: MonthRow[]
  unmatched: MonthUnmatched[]
  lines: number
  deviation_lines: number
  extra_lines: number
  short_lines: number
  without_reason: number
  reason_options: ReasonOption[]
  fact_amount: string
  status: 'open' | 'closed'
  closed_by_name: string | null
  closed_at: string | null
  reopen_reason: string | null
  decision: MonthDecision | null
}

export function fetchMonthResult(
  year: number,
  month: number,
  signal?: AbortSignal,
): Promise<MonthResult> {
  return request<MonthResult>(`/api/v1/month-results?year=${year}&month=${month}`, { signal })
}

/** Сопоставить неопознанную строку файла позиции справочника. */
export function matchMonthRow(
  year: number,
  month: number,
  unmatchedId: string,
  productId: string,
): Promise<{ matched: number; remaining: number }> {
  return request<{ matched: number; remaining: number }>(
    `/api/v1/month-results/${year}/${month}/match`,
    {
      method: 'POST',
      body: JSON.stringify({ unmatched_id: unmatchedId, product_id: productId }),
    },
  )
}

/** Поставить причину отклонения по строке месяца. */
export function saveMonthReason(
  year: number,
  month: number,
  clientId: string,
  productId: string,
  reason: string,
  comment: string | null,
): Promise<ReasonInfo> {
  return request<ReasonInfo>(`/api/v1/month-results/${year}/${month}/reasons`, {
    method: 'PUT',
    body: JSON.stringify({
      client_id: clientId,
      product_id: productId,
      reason,
      comment,
    }),
  })
}

/** Снять причину со строки месяца. */
export function clearMonthReason(
  year: number,
  month: number,
  clientId: string,
  productId: string,
): Promise<void> {
  const query = new URLSearchParams({ client_id: clientId, product_id: productId })
  return request<void>(`/api/v1/month-results/${year}/${month}/reasons?${query}`, {
    method: 'DELETE',
  })
}

/** Закрыть месяц: снимок плана, факта, причин и решения. */
export function closeMonth(year: number, month: number): Promise<MonthResult> {
  return request<MonthResult>(`/api/v1/month-results/${year}/${month}/close`, {
    method: 'POST',
  })
}

/** Открыть закрытый месяц заново: причина обязательна. */
export function reopenMonth(year: number, month: number, reason: string): Promise<MonthResult> {
  return request<MonthResult>(`/api/v1/month-results/${year}/${month}/reopen`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

/** Решение месяца: перенос в план продаж / закупок или «принять как есть». */
export function setMonthDecision(
  year: number,
  month: number,
  payload: MonthDecisionIn,
): Promise<MonthResult> {
  return request<MonthResult>(`/api/v1/month-results/${year}/${month}/decision`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

/** Создать черновики корректировок планов продаж по недобору закрытого месяца. */
export function createTransferDrafts(year: number, month: number): Promise<TransferDrafts> {
  return request<TransferDrafts>(`/api/v1/month-results/${year}/${month}/transfer-draft`, {
    method: 'POST',
  })
}

/** Итоги одного закрытия месяца — так, как они зафиксированы в снимке. */
export type MonthTotals = {
  lines: number
  deviation_lines: number
  extra_lines: number
  short_lines: number
  without_reason: number
  fact_amount: string
}

export type MonthHistoryDecision = {
  code: string
  title: string
  target_year: number | null
  target_month: number | null
  author_name: string | null
  at: string | null
}

export type MonthHistoryItem = {
  version: number
  closed_at: string
  closed_by_name: string | null
  totals: MonthTotals
  decision: MonthHistoryDecision | null
}

/** История закрытий месяца: версии снимков, от старой к новой. */
export function fetchMonthHistory(year: number, month: number): Promise<MonthHistoryItem[]> {
  return request<MonthHistoryItem[]>(`/api/v1/month-results/${year}/${month}/history`)
}

/** Одно поступление по id: нужно для перехода из журнала. */
export function fetchBatch(id: string): Promise<Batch> {
  return request<Batch>(`/api/v1/batches/${id}`)
}

/** Тип уведомления для получателя. */
export type NotificationKind = 'action' | 'change' | 'info'

/** Сообщение или строка журнала действий. */
export type AuditEvent = {
  id: string
  /** Порядковый номер для курсорной загрузки. */
  seq?: number
  created_at: string
  action: string
  action_title: string
  level: 'info' | 'critical'
  entity_kind: string | null
  entity_id: string | null
  entity_label: string | null
  summary: string
  actor_name: string | null
  actor_role_title: string | null
  year: number | null
  month: number | null
  read: boolean
  link: string | null
  notification_kind?: NotificationKind | null
}

export type NotificationCounts = { action: number; change: number; info: number }

export type Messages = {
  rows: AuditEvent[]
  unread: number
  total: number
  action_unread?: number
  counts?: Partial<NotificationCounts>
  unread_counts?: Partial<NotificationCounts>
}

/** Вкладки инбокса: решения, изменения (change + info) или все. */
export type MessageFilter = 'action' | 'updates' | 'all'

/** Уведомления текущего пользователя, свежие сверху. */
export function fetchMessages(params?: {
  unread?: boolean
  limit?: number
  beforeSeq?: number
  kind?: MessageFilter
}): Promise<Messages> {
  const query = new URLSearchParams()
  if (params?.unread) query.set('unread', '1')
  if (params?.limit) query.set('limit', String(params.limit))
  if (params?.beforeSeq) query.set('before_seq', String(params.beforeSeq))
  if (params?.kind && params.kind !== 'all') query.set('kind', params.kind)
  const suffix = query.toString() ? `?${query.toString()}` : ''
  return request<Messages>(`/api/v1/messages${suffix}`)
}

/** Счётчики непрочитанных; action_unread — бейдж колокольчика. */
export function fetchUnreadCount(): Promise<{ unread: number; action_unread?: number }> {
  return request<{ unread: number; action_unread?: number }>('/api/v1/messages/count')
}

export type Unread = { unread: number; action_unread?: number }

/** Отметить выбранные сообщения прочитанными. */
export function markMessagesRead(ids: string[]): Promise<Unread> {
  return request<Unread>('/api/v1/messages/read', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  })
}

/** Отметить все сообщения прочитанными. */
export function markAllMessagesRead(): Promise<Unread> {
  return request<Unread>('/api/v1/messages/read-all', { method: 'POST' })
}

/** Что можно почистить: прошлый год, начиная с марта. */
export function fetchCleanupSuggestion(): Promise<{ year: number; events: number } | null> {
  return request<{ year: number; events: number } | null>('/api/v1/audit/cleanup')
}

/** Удалить записи журнала за календарный год (только исполнительный директор). */
export function cleanupJournal(year: number): Promise<{ deleted: number }> {
  return request<{ deleted: number }>('/api/v1/audit/cleanup', {
    method: 'POST',
    body: JSON.stringify({ year }),
  })
}

/** Журнал действий: директор видит всё, остальные — свои действия. */
export function fetchJournal(params?: {
  limit?: number
  action?: string
  beforeSeq?: number
  q?: string
  level?: 'info' | 'critical'
}): Promise<AuditEvent[]> {
  const query = new URLSearchParams()
  if (params?.limit) query.set('limit', String(params.limit))
  if (params?.action) query.set('action', params.action)
  if (params?.beforeSeq) query.set('before_seq', String(params.beforeSeq))
  if (params?.q?.trim()) query.set('q', params.q.trim())
  if (params?.level) query.set('level', params.level)
  const suffix = query.toString() ? `?${query.toString()}` : ''
  return request<AuditEvent[]>(`/api/v1/audit${suffix}`)
}

/** Текст ошибки для показа пользователю. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message
  return err instanceof Error ? err.message : 'Не удалось выполнить действие'
}

// --- Таск-трекер ---------------------------------------------------------

export type TaskPriority = 'normal' | 'high'

export type TaskStatus = 'new' | 'in_progress' | 'postponed' | 'done' | 'cancelled'

export type TaskStep = {
  id: string
  title: string
  start_date: string
  due_date: string
  is_done: boolean
  position: number
  has_report: boolean
  needs_report: boolean
}

export type TaskReportFile = {
  id: string
  original_name: string
  size_bytes: number
  content_type: string
  uploaded_by_name: string
  created_at: string
}

export type TaskReport = {
  id: string
  kind: 'interim' | 'final'
  kind_title: string
  step_id: string | null
  step_title: string | null
  progress: number
  text: string
  author_id: string
  author_name: string
  created_at: string
  files: TaskReportFile[]
}

export type TaskLastReport = {
  created_at: string
  kind: 'interim' | 'final'
  kind_title: string
  author_name: string
  text: string
}

export type TaskDependency = {
  id: string
  task_id: string
  task_title: string
  step_id: string | null
  step_title: string | null
  satisfied: boolean
  label: string
}

export type Task = {
  id: string
  title: string
  description: string | null
  priority: TaskPriority
  priority_title: string
  status: TaskStatus
  status_title: string
  progress: number
  start_date: string
  due_date: string
  assignee_id: string
  assignee_name: string
  created_by_id: string
  created_by_name: string
  closed_at: string | null
  created_at: string
  updated_at: string
  is_overdue: boolean
  days_overdue: number
  steps: TaskStep[]
  reports_count: number
  files_count: number
  last_report: TaskLastReport | null
  is_blocked: boolean
  dynamic_start: boolean
  blocked_by: string[]
}

export type TaskActions = {
  can_edit: boolean
  can_change_status: boolean
  can_report: boolean
  can_delete: boolean
  can_reopen: boolean
}

export type TaskDetail = Task & {
  reports: TaskReport[]
  dependencies: TaskDependency[]
  actions: TaskActions
}

export type TaskAssignee = { id: string; full_name: string; role_title: string }

export type TaskIn = {
  title: string
  description?: string | null
  priority?: TaskPriority
  start_date: string
  due_date: string
  assignee_id?: string | null
}

export type TaskFilters = {
  mine?: boolean
  status?: string
  priority?: string
  overdue?: boolean
  assigneeId?: string
}

export function fetchTaskAssignees(): Promise<TaskAssignee[]> {
  return request<TaskAssignee[]>('/api/v1/tasks/assignees')
}

export function fetchTasks(filters?: TaskFilters): Promise<Task[]> {
  const query = new URLSearchParams()
  if (filters?.mine) query.set('mine', 'true')
  if (filters?.status) query.set('status', filters.status)
  if (filters?.priority) query.set('priority', filters.priority)
  if (filters?.overdue) query.set('overdue', 'true')
  if (filters?.assigneeId) query.set('assignee_id', filters.assigneeId)
  const suffix = query.toString() ? `?${query.toString()}` : ''
  return request<Task[]>(`/api/v1/tasks${suffix}`)
}

export function fetchTask(taskId: string): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/v1/tasks/${taskId}`)
}

export function createTask(payload: TaskIn): Promise<TaskDetail> {
  return request<TaskDetail>('/api/v1/tasks', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function updateTask(taskId: string, payload: Partial<TaskIn>): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/v1/tasks/${taskId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export function addTaskDependency(
  taskId: string,
  payload: { depends_on_task_id: string; depends_on_step_id?: string | null },
): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/v1/tasks/${taskId}/dependencies`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function deleteTaskDependency(taskId: string, dependencyId: string): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/v1/tasks/${taskId}/dependencies/${dependencyId}`, {
    method: 'DELETE',
  })
}

export function rescheduleTask(
  taskId: string,
  payload: { start_date: string; due_date: string; move_steps: boolean },
): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/v1/tasks/${taskId}/reschedule`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function deleteTask(taskId: string): Promise<void> {
  return request<void>(`/api/v1/tasks/${taskId}`, { method: 'DELETE' })
}

export function changeTaskStatus(taskId: string, action: string): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/v1/tasks/${taskId}/status`, {
    method: 'POST',
    body: JSON.stringify({ action }),
  })
}

export function addTaskStep(
  taskId: string,
  payload: { title: string; start_date: string; due_date: string },
): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/v1/tasks/${taskId}/steps`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function updateTaskStep(
  taskId: string,
  stepId: string,
  payload: { is_done?: boolean; title?: string; start_date?: string; due_date?: string },
): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/v1/tasks/${taskId}/steps/${stepId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export function deleteTaskStep(taskId: string, stepId: string): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/v1/tasks/${taskId}/steps/${stepId}`, { method: 'DELETE' })
}

export function addTaskReport(
  taskId: string,
  payload: {
    kind: 'interim' | 'final'
    text: string
    progress: number
    step_id?: string | null
  },
): Promise<TaskDetail> {
  return request<TaskDetail>(`/api/v1/tasks/${taskId}/reports`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

/** Отчёт вместе с файлами: один multipart-запрос, чтобы финальный отчёт
 *  не закрыл задачу до загрузки вложений. */
export function addTaskReportWithFiles(
  taskId: string,
  payload: {
    kind: 'interim' | 'final'
    text: string
    progress: number
    step_id?: string | null
  },
  files: File[],
): Promise<TaskDetail> {
  const form = new FormData()
  form.append('kind', payload.kind)
  form.append('text', payload.text)
  form.append('progress', String(payload.progress))
  if (payload.step_id) form.append('step_id', payload.step_id)
  for (const file of files) form.append('files', file)
  return request<TaskDetail>(`/api/v1/tasks/${taskId}/reports/with-files`, {
    method: 'POST',
    body: form,
  })
}

export function uploadTaskReportFile(
  taskId: string,
  reportId: string,
  file: File,
): Promise<TaskReportFile> {
  const form = new FormData()
  form.append('file', file)
  return request<TaskReportFile>(`/api/v1/tasks/${taskId}/reports/${reportId}/files`, {
    method: 'POST',
    body: form,
  })
}

export function deleteTaskReportFile(
  taskId: string,
  reportId: string,
  fileId: string,
): Promise<void> {
  return request<void>(`/api/v1/tasks/${taskId}/reports/${reportId}/files/${fileId}`, {
    method: 'DELETE',
  })
}

/** Прямая ссылка на файл отчёта: cookie сессии браузер отправит сам. */
export function taskFileUrl(taskId: string, reportId: string, fileId: string): string {
  return `/api/v1/tasks/${taskId}/reports/${reportId}/files/${fileId}`
}

// --- Администратор: сотрудники, права уровней и его отдельный журнал ---

export type AccessAction = { key: string; title: string }

export type AccessBlock = {
  key: string
  title: string
  group: string
  scoped: boolean
  actions: AccessAction[]
}

export type AccessLevel = {
  key: string
  title: string
  description: string
  rights: Record<string, BlockRights>
}

export type AccessPayload = { levels: AccessLevel[]; blocks: AccessBlock[] }

export type AdminUser = SessionUser & { is_active: boolean; created_at: string | null }

/** Блоки, действия и текущие права уровней — для конструктора. */
export function fetchAccess(): Promise<AccessPayload> {
  return request<AccessPayload>('/api/v1/access')
}

export function saveAccess(
  level: string,
  rights: Record<string, BlockRights>,
): Promise<AccessLevel> {
  return request<AccessLevel>(`/api/v1/access/${level}`, {
    method: 'PUT',
    body: JSON.stringify({ rights }),
  })
}

export function fetchAdminUsers(): Promise<AdminUser[]> {
  return request<AdminUser[]>('/api/v1/admin/users')
}

export function createAdminUser(payload: {
  login: string
  full_name: string
  password: string
  role: Role
  is_manager: boolean
}): Promise<AdminUser> {
  return request<AdminUser>('/api/v1/admin/users', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function updateAdminUser(
  id: string,
  payload: { full_name?: string; role?: Role; is_active?: boolean; is_manager?: boolean },
): Promise<AdminUser> {
  return request<AdminUser>(`/api/v1/admin/users/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export function deleteAdminUser(id: string): Promise<void> {
  return request<void>(`/api/v1/admin/users/${id}`, { method: 'DELETE' })
}

export function resetAdminPassword(id: string, password: string): Promise<AdminUser> {
  return request<AdminUser>(`/api/v1/admin/users/${id}/password`, {
    method: 'POST',
    body: JSON.stringify({ password }),
  })
}

export function fetchAdminJournal(params?: {
  limit?: number
  action?: string
}): Promise<AuditEvent[]> {
  const query = new URLSearchParams()
  if (params?.limit) query.set('limit', String(params.limit))
  if (params?.action) query.set('action', params.action)
  const suffix = query.toString() ? `?${query.toString()}` : ''
  return request<AuditEvent[]>(`/api/v1/admin/audit${suffix}`)
}

-- Один открытый черновик/проверка корректировки на план. Приложение уже
-- проверяет это запросом; индекс закрывает гонку двух одновременных POST.
create unique index if not exists sales_plan_correction_one_open
    on sales_plan_corrections (plan_id)
    where status in ('draft', 'on_review');

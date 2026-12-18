-- Точечные CHECK-ограничения.
--
-- На чистой установке Base.metadata.create_all уже создал эти ограничения,
-- поэтому ADD CONSTRAINT должен быть условным. NOT VALID не сканирует
-- исторические строки, но сразу защищает новые записи; 010 проверяет данные
-- и переводит ограничения в VALID.

DO $checks$
DECLARE
    item record;
BEGIN
    -- create_all укорачивает слишком длинные имена CHECK с hash-суффиксом,
    -- а SQL-миграции используют каноническое имя PG (до 63 байт). После
    -- create_all приводим четыре имени к единому виду, чтобы ADD ниже был no-op.
    FOR item IN
        SELECT * FROM (VALUES
            ('monthly_sales_plan_items',
             'ck_monthly_sales_plan_items_monthly_plan_item_annual_qu_af02',
             'ck_monthly_sales_plan_items_monthly_plan_item_annual_quantity_n'),
            ('monthly_sales_plan_items',
             'ck_monthly_sales_plan_items_monthly_plan_item_quantity__c7e7',
             'ck_monthly_sales_plan_items_monthly_plan_item_quantity_nonnegat'),
            ('purchase_plan_items',
             'ck_purchase_plan_items_purchase_plan_item_delivery_days_0767',
             'ck_purchase_plan_items_purchase_plan_item_delivery_days_positiv'),
            ('sales_plan_correction_items',
             'ck_sales_plan_correction_items_sales_plan_correction_it_8d06',
             'ck_sales_plan_correction_items_sales_plan_correction_item_quant')
        ) AS names(tbl, create_all_name, canonical_name)
    LOOP
        IF EXISTS (SELECT 1 FROM pg_constraint con
                   WHERE con.conrelid = item.tbl::regclass
                     AND con.contype = 'c'
                     AND con.conname = item.create_all_name)
           AND NOT EXISTS (SELECT 1 FROM pg_constraint con
                           WHERE con.conrelid = item.tbl::regclass
                             AND con.contype = 'c'
                             AND con.conname = item.canonical_name) THEN
            EXECUTE 'ALTER TABLE ' || quote_ident(item.tbl)
                    || ' RENAME CONSTRAINT ' || quote_ident(item.create_all_name)
                    || ' TO ' || quote_ident(item.canonical_name);
        END IF;
    END LOOP;

    FOR item IN
        SELECT * FROM (VALUES
            ('batch_expenses', 'ck_batch_expenses_batch_expense_amount_nonnegative', $expr$amount_currency >= 0$expr$),
            ('batch_items', 'ck_batch_items_batch_item_duty_fixed', $expr$duty_fixed_rub IS NULL OR duty_fixed_rub >= 0$expr$),
            ('batch_items', 'ck_batch_items_batch_item_duty_percent', $expr$duty_percent >= 0 AND duty_percent <= 100$expr$),
            ('batch_items', 'ck_batch_items_batch_item_price_nonnegative', $expr$unit_price_currency >= 0$expr$),
            ('batch_items', 'ck_batch_items_batch_item_quantity_positive', $expr$quantity > 0$expr$),
            ('batch_items', 'ck_batch_items_batch_item_risk_nonnegative', $expr$risk_unit_currency >= 0$expr$),
            ('batch_items', 'ck_batch_items_batch_item_vat_fixed', $expr$vat_fixed_rub IS NULL OR vat_fixed_rub >= 0$expr$),
            ('batch_items', 'ck_batch_items_batch_item_vat_percent', $expr$vat_percent >= 0 AND vat_percent <= 100$expr$),
            ('batch_payments', 'ck_batch_payments_batch_payment_amount_positive', $expr$amount_currency > 0$expr$),
            ('batch_payments', 'ck_batch_payments_batch_payment_category', $expr$category IN ('invoice', 'risk')$expr$),
            ('batch_payments', 'ck_batch_payments_batch_payment_rate_positive', $expr$exchange_rate > 0$expr$),
            ('batches', 'ck_batches_batch_current_rate_positive', $expr$current_exchange_rate IS NULL OR current_exchange_rate > 0$expr$),
            ('batches', 'ck_batches_batch_customs_rate_positive', $expr$customs_rate IS NULL OR customs_rate > 0$expr$),
            ('deviation_reasons', 'ck_deviation_reasons_deviation_reason_month', $expr$month >= 1 AND month <= 12$expr$),
            ('import_sessions', 'ck_import_sessions_import_month', $expr$month IS NULL OR (month >= 1 AND month <= 12)$expr$),
            ('import_sessions', 'ck_import_sessions_import_rows_created_nonnegative', $expr$rows_created >= 0$expr$),
            ('import_sessions', 'ck_import_sessions_import_rows_failed_nonnegative', $expr$rows_failed >= 0$expr$),
            ('import_sessions', 'ck_import_sessions_import_rows_skipped_nonnegative', $expr$rows_skipped >= 0$expr$),
            ('import_sessions', 'ck_import_sessions_import_rows_total_nonnegative', $expr$rows_total >= 0$expr$),
            ('import_sessions', 'ck_import_sessions_import_rows_updated_nonnegative', $expr$rows_updated >= 0$expr$),
            ('month_result_snapshots', 'ck_month_result_snapshots_month_snapshot_version_nonnegative', $expr$version >= 0$expr$),
            ('month_results', 'ck_month_results_month_result_month', $expr$month >= 1 AND month <= 12$expr$),
            ('month_results', 'ck_month_results_month_result_version_nonnegative', $expr$version >= 0$expr$),
            ('month_transfer_links', 'ck_month_transfer_links_month_transfer_link_target_month', $expr$target_month >= 1 AND target_month <= 12$expr$),
            ('monthly_sales_plan_items', 'ck_monthly_sales_plan_items_monthly_plan_item_annual_quantity_n', $expr$annual_quantity >= 0$expr$),
            ('monthly_sales_plan_items', 'ck_monthly_sales_plan_items_monthly_plan_item_quantity_nonnegat', $expr$quantity >= 0$expr$),
            ('monthly_sales_plans', 'ck_monthly_sales_plans_monthly_sales_plan_month', $expr$month >= 1 AND month <= 12$expr$),
            ('monthly_sales_plans', 'ck_monthly_sales_plans_monthly_sales_plan_status', $expr$status IN ('draft', 'approved')$expr$),
            ('purchase_plan_items', 'ck_purchase_plan_items_purchase_plan_item_delivery_days_positiv', $expr$delivery_days > 0$expr$),
            ('purchase_plan_items', 'ck_purchase_plan_items_purchase_plan_item_norm_positive', $expr$norm IS NULL OR norm > 0$expr$),
            ('purchase_plan_items', 'ck_purchase_plan_items_purchase_plan_item_price_nonnegative', $expr$price_rub IS NULL OR price_rub >= 0$expr$),
            ('purchase_plan_items', 'ck_purchase_plan_items_purchase_plan_item_quantity_positive', $expr$quantity > 0$expr$),
            ('purchase_plans', 'ck_purchase_plans_purchase_plan_status', $expr$status IN ('draft', 'on_review', 'approved')$expr$),
            ('role_permissions', 'ck_role_permissions_role_permission_scope', $expr$scope IN ('own', 'all')$expr$),
            ('sales_fact_unmatched', 'ck_sales_fact_unmatched_sales_fact_unmatched_month', $expr$month >= 1 AND month <= 12$expr$),
            ('sales_facts', 'ck_sales_facts_sales_fact_month', $expr$month >= 1 AND month <= 12$expr$),
            ('sales_plan_approvals', 'ck_sales_plan_approvals_sales_plan_approval_status', $expr$status IN ('draft', 'on_review', 'approved', 'revision')$expr$),
            ('sales_plan_correction_items', 'ck_sales_plan_correction_items_sales_plan_correction_item_month', $expr$month >= 1 AND month <= 12$expr$),
            ('sales_plan_correction_items', 'ck_sales_plan_correction_items_sales_plan_correction_item_quant', $expr$quantity >= 0$expr$),
            ('sales_plan_corrections', 'ck_sales_plan_corrections_sales_plan_correction_status', $expr$status IN ('draft', 'on_review', 'approved', 'rejected')$expr$),
            ('sales_plan_items', 'ck_sales_plan_items_sales_plan_item_month', $expr$month >= 1 AND month <= 12$expr$),
            ('sales_plan_items', 'ck_sales_plan_items_sales_plan_item_quantity_nonnegative', $expr$quantity >= 0$expr$),
            ('sales_plans', 'ck_sales_plans_sales_plan_status', $expr$status IN ('draft', 'filling', 'on_review', 'approved')$expr$),
            ('stock_snapshots', 'ck_stock_snapshots_stock_snapshot_quantity_nonnegative', $expr$quantity >= 0$expr$),
            ('task_dependencies', 'ck_task_dependencies_task_dependency_not_self', $expr$task_id <> depends_on_task_id$expr$),
            ('task_report_files', 'ck_task_report_files_task_report_file_size_nonnegative', $expr$size_bytes >= 0$expr$),
            ('task_reports', 'ck_task_reports_task_report_kind', $expr$kind IN ('interim', 'final')$expr$),
            ('task_reports', 'ck_task_reports_task_report_progress_range', $expr$progress >= 0 AND progress <= 100$expr$),
            ('tasks', 'ck_tasks_task_priority', $expr$priority IN ('green', 'yellow', 'red')$expr$),
            ('tasks', 'ck_tasks_task_progress_range', $expr$progress >= 0 AND progress <= 100$expr$),
            ('tasks', 'ck_tasks_task_status', $expr$status IN ('new', 'in_progress', 'postponed', 'done', 'cancelled')$expr$),
            ('users', 'ck_users_user_role', $expr$role IN ('sales_manager', 'sales_assistant', 'commercial_director', 'purchase_director', 'import_manager', 'executive_director', 'admin')$expr$)
        ) AS checks(tbl, conname, expr)
    LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_constraint con
                       WHERE con.conrelid = item.tbl::regclass
                         AND con.contype = 'c'
                         AND con.conname = item.conname) THEN
            EXECUTE 'ALTER TABLE ' || quote_ident(item.tbl)
                    || ' ADD CONSTRAINT ' || quote_ident(item.conname)
                    || ' CHECK (' || item.expr || ') NOT VALID';
        END IF;
    END LOOP;
END
$checks$;

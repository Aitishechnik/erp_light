-- Точечные CHECK-ограничения: приложение уже проверяет эти значения, но база
-- до сих пор принимала что угодно. NOT VALID не сканирует исторические строки
-- при обновлении, но сразу защищает новые записи. Для существующих данных
-- проверки можно включить отдельно после аудита.

alter table batch_items
    add constraint ck_batch_items_batch_item_quantity_positive check (quantity > 0) not valid,
    add constraint ck_batch_items_batch_item_price_nonnegative check (unit_price_currency >= 0) not valid,
    add constraint ck_batch_items_batch_item_duty_percent check (duty_percent >= 0 and duty_percent <= 100) not valid,
    add constraint ck_batch_items_batch_item_vat_percent check (vat_percent >= 0 and vat_percent <= 100) not valid,
    add constraint ck_batch_items_batch_item_risk_nonnegative check (risk_unit_currency >= 0) not valid,
    add constraint ck_batch_items_batch_item_duty_fixed check (duty_fixed_rub is null or duty_fixed_rub >= 0) not valid,
    add constraint ck_batch_items_batch_item_vat_fixed check (vat_fixed_rub is null or vat_fixed_rub >= 0) not valid;

alter table batch_expenses
    add constraint ck_batch_expenses_batch_expense_amount_nonnegative check (amount_currency >= 0) not valid;

alter table batch_payments
    add constraint ck_batch_payments_batch_payment_amount_positive check (amount_currency > 0) not valid,
    add constraint ck_batch_payments_batch_payment_rate_positive check (exchange_rate > 0) not valid,
    add constraint ck_batch_payments_batch_payment_category check (category in ('invoice', 'risk')) not valid;

alter table batches
    add constraint ck_batches_batch_current_rate_positive check (current_exchange_rate is null or current_exchange_rate > 0) not valid,
    add constraint ck_batches_batch_customs_rate_positive check (customs_rate is null or customs_rate > 0) not valid;

alter table stock_snapshots
    add constraint ck_stock_snapshots_stock_snapshot_quantity_nonnegative check (quantity >= 0) not valid;

alter table import_sessions
    add constraint ck_import_sessions_import_month check (month is null or (month >= 1 and month <= 12)) not valid,
    add constraint ck_import_sessions_import_rows_total_nonnegative check (rows_total >= 0) not valid,
    add constraint ck_import_sessions_import_rows_created_nonnegative check (rows_created >= 0) not valid,
    add constraint ck_import_sessions_import_rows_updated_nonnegative check (rows_updated >= 0) not valid,
    add constraint ck_import_sessions_import_rows_skipped_nonnegative check (rows_skipped >= 0) not valid,
    add constraint ck_import_sessions_import_rows_failed_nonnegative check (rows_failed >= 0) not valid;

alter table sales_facts
    add constraint ck_sales_facts_sales_fact_month check (month >= 1 and month <= 12) not valid;

alter table sales_fact_unmatched
    add constraint ck_sales_fact_unmatched_sales_fact_unmatched_month check (month >= 1 and month <= 12) not valid;

alter table deviation_reasons
    add constraint ck_deviation_reasons_deviation_reason_month check (month >= 1 and month <= 12) not valid;

alter table month_results
    add constraint ck_month_results_month_result_month check (month >= 1 and month <= 12) not valid,
    add constraint ck_month_results_month_result_version_nonnegative check (version >= 0) not valid;

alter table month_result_snapshots
    add constraint ck_month_result_snapshots_month_snapshot_version_nonnegative check (version >= 0) not valid;

alter table month_transfer_links
    add constraint ck_month_transfer_links_month_transfer_link_target_month check (target_month >= 1 and target_month <= 12) not valid;

alter table monthly_sales_plans
    add constraint ck_monthly_sales_plans_monthly_sales_plan_month check (month >= 1 and month <= 12) not valid,
    add constraint ck_monthly_sales_plans_monthly_sales_plan_status check (status in ('draft', 'approved')) not valid;

alter table monthly_sales_plan_items
    add constraint ck_monthly_sales_plan_items_monthly_plan_item_quantity_nonnegative check (quantity >= 0) not valid,
    add constraint ck_monthly_sales_plan_items_monthly_plan_item_annual_quantity_nonnegative check (annual_quantity >= 0) not valid;

alter table sales_plans
    add constraint ck_sales_plans_sales_plan_status check (status in ('draft', 'filling', 'on_review', 'approved')) not valid;

alter table sales_plan_items
    add constraint ck_sales_plan_items_sales_plan_item_month check (month >= 1 and month <= 12) not valid,
    add constraint ck_sales_plan_items_sales_plan_item_quantity_nonnegative check (quantity >= 0) not valid;

alter table purchase_plans
    add constraint ck_purchase_plans_purchase_plan_status check (status in ('draft', 'on_review', 'approved')) not valid;

alter table purchase_plan_items
    add constraint ck_purchase_plan_items_purchase_plan_item_quantity_positive check (quantity > 0) not valid,
    add constraint ck_purchase_plan_items_purchase_plan_item_norm_positive check (norm is null or norm > 0) not valid,
    add constraint ck_purchase_plan_items_purchase_plan_item_price_nonnegative check (price_rub is null or price_rub >= 0) not valid,
    add constraint ck_purchase_plan_items_purchase_plan_item_delivery_days_positive check (delivery_days > 0) not valid;

alter table sales_plan_approvals
    add constraint ck_sales_plan_approvals_sales_plan_approval_status check (status in ('draft', 'on_review', 'approved', 'revision')) not valid;

alter table sales_plan_corrections
    add constraint ck_sales_plan_corrections_sales_plan_correction_status check (status in ('draft', 'on_review', 'approved', 'rejected')) not valid;

alter table sales_plan_correction_items
    add constraint ck_sales_plan_correction_items_sales_plan_correction_item_month check (month >= 1 and month <= 12) not valid,
    add constraint ck_sales_plan_correction_items_sales_plan_correction_item_quantity_nonnegative check (quantity >= 0) not valid;

alter table tasks
    add constraint ck_tasks_task_progress_range check (progress >= 0 and progress <= 100) not valid,
    add constraint ck_tasks_task_priority check (priority in ('green', 'yellow', 'red')) not valid,
    add constraint ck_tasks_task_status check (status in ('new', 'in_progress', 'postponed', 'done', 'cancelled')) not valid;

alter table task_dependencies
    add constraint ck_task_dependencies_task_dependency_not_self check (task_id <> depends_on_task_id) not valid;

alter table task_reports
    add constraint ck_task_reports_task_report_progress_range check (progress >= 0 and progress <= 100) not valid,
    add constraint ck_task_reports_task_report_kind check (kind in ('interim', 'final')) not valid;

alter table task_report_files
    add constraint ck_task_report_files_task_report_file_size_nonnegative check (size_bytes >= 0) not valid;

alter table users
    add constraint ck_users_user_role check (role in ('sales_manager', 'sales_assistant', 'commercial_director', 'purchase_director', 'import_manager', 'executive_director', 'admin')) not valid;


alter table role_permissions
    add constraint ck_role_permissions_role_permission_scope check (scope in ('own', 'all')) not valid;

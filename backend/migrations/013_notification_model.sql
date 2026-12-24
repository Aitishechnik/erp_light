-- 24.12.2026. Разделяем журнал и уведомления.
--
-- У записи журнала notification_kind = NULL. У сообщения — action / change / info.
-- Старые массовые уведомления о сохранениях и справочных правках оставляем в
-- журнале, но убираем из инбокса: это исторические данные, а не удаление.

ALTER TABLE audit_events
    ADD COLUMN IF NOT EXISTS notification_kind varchar(16);

UPDATE audit_events
SET is_message = false,
    notification_kind = NULL
WHERE action IN (
    'sales_plan.items_changed',
    'purchase_plan.items_changed',
    'purchase_plan.template_created',
    'purchase_plan.template_updated',
    'purchase_plan.template_applied',
    'product.created',
    'product.updated',
    'future_product.created',
    'future_product.updated',
    'future_product.deleted',
    'future_product.bound',
    'counterparty.created',
    'counterparty.updated',
    'counterparty.products_updated',
    'future_counterparty.created',
    'future_counterparty.updated',
    'future_counterparty.deleted',
    'future_counterparty.bound',
    'auth.login_failed',
    'audit.cleanup_offered',
    'audit.cleanup_done'
);

UPDATE audit_events
SET notification_kind = 'change'
WHERE is_message IS TRUE
  AND notification_kind IS NULL;

UPDATE audit_events
SET notification_kind = 'action'
WHERE is_message IS TRUE
  AND action IN (
    'correction.rejected',
    'purchase_plan.revision_needed',
    'month.reopened',
    'month.transfer_drafts_created',
    'purchase_plan.reopened',
    'task.created',
    'task.reopened',
    'task.dependency_cancelled',
    'task.dependency_removed'
  );

UPDATE audit_events
SET notification_kind = 'info'
WHERE is_message IS TRUE
  AND action = 'purchase_plan.carryover';

ALTER TABLE audit_events
    DROP CONSTRAINT IF EXISTS ck_audit_events_notification_kind_valid;
ALTER TABLE audit_events
    ADD CONSTRAINT ck_audit_events_notification_kind_valid
    CHECK (
        notification_kind IS NULL
        OR notification_kind IN ('action', 'change', 'info')
    );

CREATE INDEX IF NOT EXISTS ix_audit_events_message_kind
    ON audit_events (is_message, notification_kind);

-- Контрагенты будущих периодов: планируем клиента или поставщика, которого ещё нет в 1С.
-- Заглушка живёт в counterparties с признаком is_future; после привязки к реальной
-- карточке её ссылки переносятся, а заглушка удаляется. Название по-прежнему
-- уникально (name_key), поэтому заглушка не дублирует существующего контрагента.
ALTER TABLE counterparties ADD COLUMN IF NOT EXISTS is_future boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS ix_counterparties_is_future ON counterparties (is_future);

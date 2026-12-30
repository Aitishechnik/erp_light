-- Тестовые БД проекта. Миграционные тесты требуют отдельную erp_lite_dev_test,
-- а остальные тесты используют БД из TEST_DATABASE_URL (по умолчанию erp_lite_test).
SELECT 'CREATE DATABASE erp_lite_test OWNER ' || quote_ident(current_user)
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'erp_lite_test')\gexec
SELECT 'CREATE DATABASE erp_lite_dev_test OWNER ' || quote_ident(current_user)
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'erp_lite_dev_test')\gexec

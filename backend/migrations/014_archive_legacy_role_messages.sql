-- 24.12.2026. До разделения инбокса и журнала адресатами были роли
-- (audience: ["executive_director"] и т. п.). Такие старые рассылки больше
-- не соответствуют матрице ответственности: переносим их в журнал.
--
-- Персональные сообщения (audience: ["user:<id>"]) не трогаем: например,
-- отклонённая корректировка или задача остаются в инбоксе адресата.

UPDATE audit_events
SET is_message = false,
    notification_kind = NULL
WHERE is_message IS TRUE
  AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(audience) AS member
      WHERE left(member, 5) <> 'user:'
  );

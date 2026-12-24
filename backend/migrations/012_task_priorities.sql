-- Приоритетов два: обычный и высокий. Цвет больше не является значением
-- приоритета; зелёным показывается статус «Выполнена».
-- Старые green/yellow переводим в normal, red — в high.
alter table tasks drop constraint if exists ck_tasks_task_priority;

update tasks
set priority = case when priority = 'red' then 'high' else 'normal' end
where priority in ('green', 'yellow', 'red');

alter table tasks alter column priority set default 'normal';
alter table tasks
    add constraint ck_tasks_task_priority check (priority in ('normal', 'high'));

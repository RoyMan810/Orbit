-- Стеки, которым после смены Variables (цели пробы, секрет приёмника) нужен принудительный деплой.
-- Пишется шагом monitoring.secrets, стирается после успешного stack.deploy: прерывание между ними не теряет передеплой.
CREATE TABLE pending_redeploy (
  stack TEXT PRIMARY KEY,
  values_sha TEXT NOT NULL,
  created_at TEXT NOT NULL
);

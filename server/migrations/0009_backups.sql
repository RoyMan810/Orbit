-- Копии бэкапов (ADR 0007). Процедуры бэкапа, восстановления и обновлений пишутся в общую таблицу procedures (журнал).
CREATE TABLE backups (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  server          TEXT NOT NULL,
  scope           TEXT NOT NULL CHECK (scope IN ('service', 'controller')),
  level           TEXT NOT NULL,
  file            TEXT NOT NULL,
  bytes           INTEGER,
  sha256          TEXT,
  created_at      TEXT NOT NULL,
  telegram_status TEXT,
  telegram_error  TEXT,
  verified_at     TEXT,
  verify_ok       INTEGER,
  verify_detail   TEXT,
  deleted_at      TEXT
);
CREATE INDEX backups_server ON backups (server, created_at);

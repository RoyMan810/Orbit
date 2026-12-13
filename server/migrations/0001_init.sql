-- В БД Orbit нет секретов: токены и пароли лежат в секретах Komodo / .env (ТЗ 17).
-- Даты хранятся как ISO-строки UTC, JSON как текст.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE revisions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  author     TEXT NOT NULL,
  summary    TEXT NOT NULL,
  diff       TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE procedures (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'unknown')),
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  author      TEXT NOT NULL,
  details     TEXT NOT NULL DEFAULT '{}',
  error       TEXT
);

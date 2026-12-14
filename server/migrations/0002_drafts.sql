-- Черновики настроек (id "topology"); секретов нет (ТЗ 17).
CREATE TABLE drafts (
  id         TEXT PRIMARY KEY,
  body       TEXT NOT NULL,
  author     TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

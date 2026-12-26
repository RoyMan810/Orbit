-- Черновики настроек (id "topology"); секретов нет.
CREATE TABLE drafts (
  id         TEXT PRIMARY KEY,
  body       TEXT NOT NULL,
  author     TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

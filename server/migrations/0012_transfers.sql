-- Передача копий через контроллер (T4a): каталог data/transfer, запись на каждый файл; автоочистка старше 24 часов.
CREATE TABLE transfers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  file       TEXT NOT NULL UNIQUE,
  scope      TEXT NOT NULL CHECK (scope IN ('service', 'controller')),
  -- имя сервера-источника или 'upload' (загружено администратором)
  source     TEXT NOT NULL,
  sha256     TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
-- Роли в копии ("модуль.роль", JSON-массив): по ним восстановление проверяет, что на цели стоят те же роли
ALTER TABLE backups ADD COLUMN roles TEXT;

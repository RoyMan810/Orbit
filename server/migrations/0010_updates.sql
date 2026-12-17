-- Версии образов модулей и закрепления (ТЗ 13, ADR 0007). Процедуры обновления пишутся в общую таблицу procedures.
-- Результат последней проверки по паре «модуль, образ»; ошибка = «неизвестно», а не «нет обновлений».
CREATE TABLE versions (
  module           TEXT NOT NULL,
  role             TEXT NOT NULL,
  image            TEXT NOT NULL,
  current_tag      TEXT NOT NULL,
  current_digest   TEXT NOT NULL,
  available_tag    TEXT,
  available_digest TEXT,
  verified         INTEGER NOT NULL DEFAULT 0,
  checked_at       TEXT NOT NULL,
  error            TEXT,
  -- тег, о котором уже уведомили; тег, который автообновление уже пробовало ставить
  notified_tag     TEXT,
  auto_tried_tag   TEXT,
  PRIMARY KEY (module, image)
);

-- Выбранная администратором версия образа (вместо строки из images.lock). Не в топологии, как окна обслуживания.
CREATE TABLE image_pins (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  module      TEXT NOT NULL,
  role        TEXT NOT NULL,
  image       TEXT NOT NULL,
  tag         TEXT NOT NULL,
  digest      TEXT NOT NULL,
  prev_tag    TEXT,
  prev_digest TEXT,
  verified    INTEGER NOT NULL DEFAULT 0,
  author      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  UNIQUE (module, image)
);

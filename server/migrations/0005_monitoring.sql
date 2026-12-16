-- M5: мониторинг, инциденты, окна обслуживания, очередь уведомлений (ADR 0006).

-- Каталог проверок: что Orbit знает о каждой проверке. Пишет сборка конфигурации мониторинга.
-- id: [a-z0-9.-]; у проверок Gatus он же description алерта. Проверки Komodo: komodo.server.<имя>,
-- komodo.stack.<имя стека>, komodo.resource.<имя>.<cpu|mem|disk>.
CREATE TABLE checks (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('gatus', 'orbit', 'komodo')),
  -- объект инцидента: server:<id> | service:<server>:<module>.<role> | link:<id> | monitoring:<point> | resource:<server>:<kind>
  object TEXT NOT NULL,
  -- JSON-массив объектов-родителей: открытый инцидент родителя делает сигнал «пропущено»
  depends TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  interval_s INTEGER NOT NULL DEFAULT 60,
  failure_threshold INTEGER NOT NULL DEFAULT 3,
  success_threshold INTEGER NOT NULL DEFAULT 2,
  -- <group>_<name> в Gatus, для сверки по /api/v1/endpoints/statuses
  gatus_key TEXT,
  updated_at TEXT NOT NULL
);

-- Последнее состояние проверки по точке наблюдения ('' у проверок без точки: Orbit, Komodo).
CREATE TABLE signals (
  check_id TEXT NOT NULL,
  point TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('ok', 'fail', 'unknown')),
  message TEXT NOT NULL DEFAULT '',
  -- подряд неудачных и удачных результатов (пороги для проверок Orbit)
  fails INTEGER NOT NULL DEFAULT 0,
  oks INTEGER NOT NULL DEFAULT 0,
  first_fail_at TEXT,
  changed_at TEXT NOT NULL,
  PRIMARY KEY (check_id, point)
);

CREATE TABLE incidents (
  id INTEGER PRIMARY KEY,
  object TEXT NOT NULL,
  -- absorbed: поглощён инцидентом причины (parent_id)
  state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'absorbed')),
  cause_check TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  -- начало: первая неудача; opened_at: когда Orbit открыл инцидент
  started_at TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  parent_id INTEGER REFERENCES incidents(id),
  reopen_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX incidents_object_state ON incidents(object, state);

-- Сигналы инцидента: причина, члены (другие проверки того же объекта) и пропущенные (зависимые объекты).
CREATE TABLE incident_signals (
  incident_id INTEGER NOT NULL REFERENCES incidents(id),
  check_id TEXT NOT NULL,
  point TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK (role IN ('cause', 'member', 'skipped')),
  at TEXT NOT NULL,
  PRIMARY KEY (incident_id, check_id, point)
);

-- Входящие события источников: журнал и защита от дублей (dedup_key уникален).
CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('gatus', 'komodo', 'orbit')),
  dedup_key TEXT NOT NULL UNIQUE,
  received_at TEXT NOT NULL,
  -- без секретов (путь приёмника в журнал не пишется)
  payload TEXT NOT NULL,
  processed_at TEXT
);

-- Окна обслуживания (ТЗ 12.2, 16.2): действуют сразу, без плана; изменение пишется в журнал ревизий.
CREATE TABLE maintenance_windows (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  starts_at TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 1 AND 10080),
  repeat TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'daily', 'weekly')),
  -- JSON-массив объектов; пустой: окно на всё
  scope TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

-- Очередь Telegram. payload: JSON со структурой сообщения, текст собирает Notifier.
CREATE TABLE notify_queue (
  id INTEGER PRIMARY KEY,
  -- incident.open | incident.close | incident.reopen | incident.absorbed | config.applied | test
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  next_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  last_error TEXT
);
CREATE INDEX notify_queue_pending ON notify_queue(sent_at, next_at);

-- Секреты приёмников событий: значение в секрете Komodo, здесь только sha256 (CR-28 п. 1).
CREATE TABLE hook_secrets (
  source TEXT PRIMARY KEY CHECK (source IN ('gatus', 'komodo')),
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);

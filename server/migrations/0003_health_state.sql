-- Последний результат хука health по стеку (сервер+роль): повторная проверка в следующем плане (ТЗ 5, честные статусы).
CREATE TABLE health_state (
  stack      TEXT PRIMARY KEY,
  status     TEXT NOT NULL CHECK (status IN ('ok', 'degraded', 'fail', 'unknown')),
  message    TEXT,
  updated_at TEXT NOT NULL
);

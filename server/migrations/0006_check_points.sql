-- Точки наблюдения, где проверка отрендерена (JSON-массив id серверов). Пустой: проверка идёт на всех точках топологии.
-- Кворум движка инцидентов считается по этому списку: проверка, которой на точке нет, не должна давать «неизвестно».
ALTER TABLE checks ADD COLUMN points TEXT NOT NULL DEFAULT '[]';

-- Читается ли Gatus точки (результат последней сверки). Нечитаемая точка исключается из кворума, как точка с открытым инцидентом.
CREATE TABLE point_status (
  point TEXT PRIMARY KEY,
  readable INTEGER NOT NULL,
  at TEXT NOT NULL
);

-- Начало последнего firewall.apply сервера: результаты проверки снаружи старше него не годятся (правила уже другие).
CREATE TABLE firewall_apply (
  server TEXT PRIMARY KEY,
  started_at TEXT NOT NULL
);

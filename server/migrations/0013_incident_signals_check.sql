-- Поиск инцидентов по проверке идёт при каждом событии и тике: без индекса таблица читалась целиком (первичный ключ начинается с incident_id).
CREATE INDEX incident_signals_check ON incident_signals(check_id);

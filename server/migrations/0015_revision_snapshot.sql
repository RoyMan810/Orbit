-- Снимок ревизии для отката (ADR 0009): применённая топология (маркеры вместо секретов) и действующие версии образов (JSON).
-- NULL у старых ревизий и ревизий настроек вне топологии: откатиться к ним нельзя.
ALTER TABLE revisions ADD COLUMN topology TEXT;
ALTER TABLE revisions ADD COLUMN versions TEXT;

-- Два уровня тревоги о нагрузке: уровень последней тревоги на сигнале и наивысший уровень на инциденте ресурса.
ALTER TABLE signals ADD COLUMN level TEXT NOT NULL DEFAULT '';
ALTER TABLE incidents ADD COLUMN level TEXT;
-- _id тревоги Komodo: опоздавший вебхук той же тревоги не откатывает уровень и не открывает закрытое
ALTER TABLE signals ADD COLUMN alert_id TEXT NOT NULL DEFAULT '';
-- открытые до обновления считаются «Предупредить»: переход в «Срочно» по ним ещё уведомит
UPDATE incidents SET level = 'warning' WHERE state IN ('open', 'absorbed') AND object LIKE 'resource:%';

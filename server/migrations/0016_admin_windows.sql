-- Окна администратора (ADR 0009, экспорт): окна, открытые процедурами Orbit, в Git не выгружаются.
ALTER TABLE maintenance_windows ADD COLUMN admin INTEGER NOT NULL DEFAULT 0;
-- прежние окна администратора узнаются по записи в журнале; id переиспользуются, поэтому сверяется и начало окна
UPDATE maintenance_windows SET admin = 1 WHERE EXISTS (SELECT 1 FROM revisions WHERE summary = 'Окно обслуживания #' || maintenance_windows.id || ' добавлено'
  AND json_extract(revisions.diff, '$.window.starts_at') = maintenance_windows.starts_at);

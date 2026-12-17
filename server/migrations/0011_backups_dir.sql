-- Каталог копии на сервере на момент записи: удаление файла идёт по нему, а не по текущему local_dir топологии.
ALTER TABLE backups ADD COLUMN dir TEXT;

-- Настройка удалена из схемы модуля (бот 5.4 шлёт архив только с паролем): с лишним полем сохранённая топология не прошла бы проверку.
UPDATE drafts SET body = json_remove(body, '$.modules.bedolaga.config.builtin_backup') WHERE json_valid(body);
UPDATE revisions SET topology = json_remove(topology, '$.modules.bedolaga.config.builtin_backup') WHERE json_valid(topology);

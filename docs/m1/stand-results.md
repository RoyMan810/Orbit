# Стенд M1: журнал проверок

## 13.12.2026. Поля API Komodo 2.3.4 (orbit-ctl в снимке `pre-G`)

Проверено вызовами через `~/komodo/k.sh` на Core 2.3.4 и сверено со справочником docs.rs (komodo_client latest = 2.4.0).

| Запрос | Итог |
| --- | --- |
| `read/ListServers` | Массив `{id, type:"Server", name, template, tags, info}`. В `info` есть `state` (`Ok`, `NotOk` или `Disabled`), `err`, `stats`, `version` (версия Periphery), `public_key`, `attempted_public_key`, `address`, `public_ip`, `region` и другие поля |
| `write/CreateOnboardingKey {name, expires}` | `expires` задаёт абсолютное unix-время в миллисекундах, `0` означает бессрочный ключ. Ответ: `{private_key, created:{public_key, enabled, expires, name, onboarded:[], created_at, tags, privileged, copy_server, create_builder}}`. В `onboarded` перечислены серверы, подключённые этим ключом, по нему видно, когда ключ можно удалять |
| `write/DeleteOnboardingKey {public_key}` | Ключ удаляется, после этого `ListOnboardingKeys` возвращает `[]` |
| `write/CreateApiKeyForServiceUser` (только docs.rs) | Параметры `{user_id, name, expires, cidr_whitelist}`, ответ `{key, secret}`. Секрет больше получить нельзя |
| `write/CreateServiceUser` (только docs.rs) | Параметры `{username, description}`, ответ `User` |
| `/auth/login/LoginLocalUser` с неверными данными | HTTP 401, `{"error":"Invalid login credentials \| You have 4 attempts remaining"}`. Для лимита Orbit (ТЗ 17) неудачей считается 4xx |
| `scripts/setup-periphery.py` и `config/periphery.config.toml` в теге v2.3.4 | Оба адреса `raw.githubusercontent.com/moghtech/komodo/v2.3.4/...` отвечают 200. Флаги скрипта: `--version`, `--core-address`, `--connect-as`, `--onboarding-key`, `--config-url` (13.12.2026) |

Не проверено: поля запросов `BeginTotpEnrollment` и `ConfirmTotpEnrollment` (имя поля с кодами восстановления), поведение `CreateLocalUser` и `UpdateUserAdmin`. Их проверю при прогоне мастера (T8).

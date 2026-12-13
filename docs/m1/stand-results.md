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

## 13.12.2026. Приёмка A1: установка контроллера

orbit-ctl откатан на `lab-base` (Ubuntu 24.04.5, сеть и SSH, Docker нет; решение заказчика). Перед этим со всех VM снят снимок `pre-M1`. Образ Orbit собран на orbit-main из `feat/m1` и передан файлом. Сертификат `orbit.lab.internal` и `komodo.lab.internal` подписан лабораторным корневым сертификатом (хранится на хосте вне репозитория).

Команда (от root):
`install.sh --orbit-domain orbit.lab.internal --komodo-domain komodo.lab.internal --admin-allow 192.168.56.1 --tls-cert … --tls-key … --tls-ca … --orbit-image orbit:m1 --orbit-image-file /tmp/orbit-m1.tar.gz`

| Проверка | Итог |
| --- | --- |
| Установщик | Завершился с кодом 0, напечатал адрес мастера `https://orbit.lab.internal/setup#code=…` |
| Контейнеры | komodo-postgres и komodo-ferretdb `healthy`, работают komodo-core, komodo-periphery, orbit, gatus, orbit-nginx; `nginx -t` проходит |
| Первый администратор Komodo | `KOMODO_INIT_ADMIN_*` срабатывает при `KOMODO_DISABLE_USER_REGISTRATION=true`: в журнале Core «Successfully created init admin user» |
| `extra_hosts` при `network_mode: host` | Работает: в контейнере Orbit `komodo.lab.internal` указывает на 127.0.0.1 |
| TLS Orbit → Komodo | `fetch` из контейнера Orbit к `https://komodo.lab.internal` проходит с `NODE_EXTRA_CA_CERTS` (401 без ключа, как и ожидалось) |
| Доступ | Сайт Komodo с 127.0.0.1 отвечает 200. Сайт Orbit с адреса, которого нет в списке администратора, отвечает 403 |
| Подключение TOTP | `BeginTotpEnrollment` (тело `{}`) отвечает `{uri, png}` и ставит cookie `id` (`HttpOnly; Secure; SameSite=Lax; Max-Age=180`). `ConfirmTotpEnrollment {code}` без этой cookie отвечает 401, с ней 200 `{recovery_codes: [10 кодов]}`. **Ошибка M1, найдена на стенде:** клиент не передавал cookie, и мастер не принимал ни одного кода. Исправлено |
| `CompleteTotpLogin` | Ответ `{"jwt": …}`, а не `{"type":"Jwt","data":{…}}`, как у `LoginLocalUser`. **Ошибка M1, найдена на стенде:** вход с TOTP в Orbit и повторный вход в мастере не работали. Исправлено |
| Отключение `orbit-bootstrap` | `UpdateUserBasePermissions {enabled:false}` отвечает 500, в журнале Core «Cannot use this method to update super admins permissions»: init admin является суперадмином. По docs.rs суперадмина нельзя удалить (`DeleteUser`), а флаг суперадмина API не меняет. **Ошибка M1, найдена на стенде:** мастер не завершал шаг 2. Исправлено: init admin сам становится администратором |
| Смена своего имени и пароля | `POST /auth/manage/UpdateUsername {username}` и `/auth/manage/UpdatePassword {password}` с JWT init admin отвечают 200 `{}`. После этого старые имя и пароль не входят, новые входят. После `docker restart` Core пользователь `orbit-bootstrap` заново не создаётся |

### Повторный прогон A1 и A2 после исправлений (коммит e5f4982)

orbit-ctl снова откатан на `lab-base`, образ Orbit пересобран из `e5f4982`.

| Шаг | Итог |
| --- | --- |
| A1: установка | Та же команда, код 0. Все контейнеры работают |
| A1: мастер | Пройден через HTTP API Console. Адреса, затем администратор `roman`: бывшая `orbit-bootstrap`, у неё сменены имя и пароль, подключён TOTP, выдано 10 кодов восстановления. Затем служебный пользователь `orbit-service` с ключом в `secrets/komodo-service.json` (600), Telegram (тестовое сообщение через Bot API, ответ `ok`), завершение. После мастера в `secrets/` только `komodo-service.json`: `wizard-code` и `bootstrap-admin` удалены |
| Вход в Orbit | Пароль, затем код TOTP, `/api/auth/me` отвечает `roman` |
| A2: подключение сервера | `POST /api/servers {name: deb}` отдаёт команду с `--version v2.3.4`, `--config-url` той же версии и `--core-address https://komodo.lab.internal`. На orbit-deb (Debian 13.8, агента нет) команда от root завершилась с кодом 0, `periphery` в состоянии `active` и `enabled` |
| A2: статус | Через 35 с `deb` виден в `/api/servers` со статусом `online` и версией 2.3.4. В журнале процедура `server.add` `succeeded` и ревизия «Сервер deb подключён». Ключ подключения удалён (`DeleteOnboardingKey` в журнале Core) |

Не проверено:
- Приход тестового сообщения в Telegram: заказчик подтвердил 14.12.2026, пришли оба сообщения (оба прогона).
- Мастер в браузере (Console): прогон шёл через тот же HTTP API.

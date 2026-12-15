# Модули Orbit

Здесь лежат модули Orbit: по одному каталогу на модуль, в каждом `module.yaml`, шаблоны, хуки и проверки.
Контракт модуля описан в ТЗ, раздел 7, и в `server/src/render/README.md`.
Файлы в корне этого каталога (в том числе этот README) загрузчик игнорирует: модулем считается только каталог с `module.yaml`.

| Модуль | Роли | Этап | README |
| --- | --- | --- | --- |
| remnawave | panel, node, subscription-page | M2 | [remnawave](remnawave/README.md) |
| bedolaga | bot, cabinet | M3 | [bedolaga](bedolaga/README.md) |
| ingress-nginx | ingress (по умолчанию, ставится установщиком на контроллер) | M2 | [ingress-nginx](ingress-nginx/README.md) |
| ingress-caddy | ingress (смена из Топологии на любом сервере) | M3 | [ingress-caddy](ingress-caddy/README.md) |

Планируются (ТЗ 4.4, 20): firewall-ufw (M4), monitoring-gatus (M5), backup (M6).

В README каждого модуля записаны вынужденные отклонения от официальной установки компонента (ТЗ 5) и то, что не проверено.

# Модули Orbit

Здесь лежат модули Orbit: по одному каталогу на модуль, в каждом `module.yaml`, шаблоны, хуки и проверки.
Контракт модуля описан в ТЗ, раздел 7, и в `server/src/render/README.md`.
Файлы в корне этого каталога (в том числе этот README) загрузчик игнорирует: модулем считается только каталог с `module.yaml`.

Если вы пишете новый модуль, см. [руководство автора модуля](../docs/modules.md). Модули принимаются только из основного репозитория после ревью.

| Модуль | Роли | Этап | README |
| --- | --- | --- | --- |
| remnawave | panel, node, subscription-page | M2 | [remnawave](remnawave/README.md) |
| bedolaga | bot, cabinet | M3 | [bedolaga](bedolaga/README.md) |
| ingress-nginx | ingress (по умолчанию, ставится установщиком на контроллер) | M2 | [ingress-nginx](ingress-nginx/README.md) |
| ingress-caddy | ingress (смена из Топологии на любом сервере) | M3 | [ingress-caddy](ingress-caddy/README.md) |
| firewall-ufw | ролей нет: шаги файрвола по серверам | M4 | [firewall-ufw](firewall-ufw/README.md) |
| monitoring-gatus | monitoring, cascade-probe | M5 | [monitoring-gatus](monitoring-gatus/README.md) |
| backup | backup (ставит ядро) | M6 | [backup](backup/README.md) |

В README каждого модуля записаны вынужденные отклонения от официальной установки компонента (ТЗ 5) и то, что не проверено.

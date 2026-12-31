# Модули Orbit

Здесь лежат модули Orbit: по одному каталогу на модуль, в каждом `module.yaml`, шаблоны, хуки и проверки.
Контракт модуля описан в [руководстве автора модуля](../docs/modules.md) и в `server/src/render/README.md`.
Файлы в корне этого каталога (в том числе этот README) загрузчик игнорирует: модулем считается только каталог с `module.yaml`.

Если вы пишете новый модуль, см. [руководство автора модуля](../docs/modules.md). Модули принимаются только из основного репозитория после ревью.

| Модуль | Роли | README |
| --- | --- | --- |
| remnawave | panel, node, subscription-page | [remnawave](remnawave/README.md) |
| bedolaga | bot, cabinet | [bedolaga](bedolaga/README.md) |
| ingress-nginx | ingress (по умолчанию, ставится установщиком на контроллер) | [ingress-nginx](ingress-nginx/README.md) |
| ingress-caddy | ingress (выбор в «Сайтах» на странице любого сервера) | [ingress-caddy](ingress-caddy/README.md) |
| firewall-ufw | ролей нет: шаги файрвола по серверам | [firewall-ufw](firewall-ufw/README.md) |
| monitoring-gatus | monitoring, cascade-probe | [monitoring-gatus](monitoring-gatus/README.md) |
| backup | backup (ставит ядро) | [backup](backup/README.md) |

В README каждого модуля записаны вынужденные отклонения от официальной установки компонента и то, что не проверено.

# Описания репозиториев Docker Hub

[English](docker-hub.en.md)

В каждом разделе приведены краткое описание и Markdown для поля Overview соответствующего репозитория.

## alexthrice/openscp-web

### Краткое описание

```text
Двухпанельный файловый менеджер для локальных папок, SFTP, SCP, FTP, WebDAV и S3.
```

### Overview

````markdown
# OpenSCP Web

OpenSCP Web открывает локальные папки и удалённые серверы в двух панелях браузера. Просматривайте и передавайте файлы по SFTP, SCP, FTP, WebDAV и S3. Личные профили подключений можно сохранять в браузере или импортировать из OpenSCP Desktop.

## Локальный запуск

Используйте Docker с Linux-контейнерами. В примере указан образ `1.1.0` для `linux/amd64`.

```sh
docker run -d --rm --name openscp-web -p 127.0.0.1:8787:8080 alexthrice/openscp-web:1.1.0
```

Откройте [http://127.0.0.1:8787/](http://127.0.0.1:8787/) в настольном Chrome или Edge. В режиме **Этот компьютер** можно выбрать локальную папку, а в режиме **Подключения** — профиль сервера. Контейнеру нужен сетевой доступ к удалённым серверам. Автономный режим открывается без входа, поэтому публикуйте его только на loopback.

Для совместной работы настройте вход через Keycloak. Добавьте Admin API и Admin UI, чтобы управлять корпоративным каталогом и выдавать доступ к подключениям пользователям и группам.

- [Запуск Web и работа в браузере](https://github.com/alex-thrice/open-scp/blob/master/docs/user/web.ru.md)
- [Варианты развёртывания Enterprise](https://github.com/alex-thrice/open-scp/blob/master/docs/user/enterprise-ops.ru.md)
- [Исходный код](https://github.com/alex-thrice/open-scp) · [Лицензия MIT](https://github.com/alex-thrice/open-scp/blob/master/LICENSE)
````

## alexthrice/openscp-admin

### Краткое описание

```text
API OpenSCP Enterprise для каталога подключений, учётных данных, прав и аудита.
```

### Overview

````markdown
# OpenSCP Admin API

Admin API хранит корпоративный каталог OpenSCP Enterprise в PostgreSQL. Сервис управляет профилями подключений, переиспользуемыми учётными данными и правами пользователей и групп Keycloak. OpenSCP Web получает каталог с учётом прав пользователя и открывает удалённые файловые сеансы. Операторы с ролью `audit-reader` могут просматривать события аудита.

## Развёртывание Enterprise

```sh
docker pull alexthrice/openscp-admin:1.1.0
```

Подготовьте PostgreSQL и примените миграции Admin. Настройте аудиторию токена `openscp-admin-api` и нужные роли клиента в Keycloak. Разместите Admin API в служебной сети и настройте доверенный HTTPS-адрес для шлюза Web. Укажите одинаковый служебный токен в Web и Admin API.

Для администрирования из браузера используйте `alexthrice/openscp-admin-ui`, а для работы с файлами — `alexthrice/openscp-web`. Образ `1.1.0` предназначен для `linux/amd64`.

- [Настройка Admin, роли Keycloak и миграции базы](https://github.com/alex-thrice/open-scp/blob/master/docs/user/admin.ru.md)
- [Архитектура и развёртывание Enterprise](https://github.com/alex-thrice/open-scp/blob/master/docs/user/enterprise-ops.ru.md)
- [Контракт OpenAPI](https://github.com/alex-thrice/open-scp/blob/master/src/admin-api/openapi.json) · [Лицензия MIT](https://github.com/alex-thrice/open-scp/blob/master/LICENSE)
````

## alexthrice/openscp-admin-ui

### Краткое описание

```text
Панель OpenSCP Enterprise для каталога подключений и доступа пользователей и групп.
```

### Overview

````markdown
# OpenSCP Admin UI

Admin UI — браузерная панель администраторов OpenSCP Enterprise. В ней можно управлять корпоративными папками, подключениями и переиспользуемыми учётными данными, а также выдавать права пользователям и группам Keycloak. Панель обращается к Admin API через собственный сервер.

## Развёртывание Enterprise

```sh
docker pull alexthrice/openscp-admin-ui:1.1.0
```

Разверните Admin UI вместе с `alexthrice/openscp-admin`, Keycloak и PostgreSQL. В `OPENSCP_ADMIN_API_URL` укажите адрес API, а в `OPENSCP_ADMIN_UI_PUBLIC_URL` — внешний HTTPS-адрес панели. Зарегистрируйте в Keycloak адрес входа `/auth/callback` и адрес выхода `/auth/signed-out`. Назначьте операторам роли Admin.

Для работы с файлами используйте `alexthrice/openscp-web`. В нём пользователи открывают доступные им подключения. Образ `1.1.0` предназначен для `linux/amd64`.

- [Настройка Admin и входа](https://github.com/alex-thrice/open-scp/blob/master/docs/user/admin.ru.md)
- [Архитектура и развёртывание Enterprise](https://github.com/alex-thrice/open-scp/blob/master/docs/user/enterprise-ops.ru.md)
- [Исходный код](https://github.com/alex-thrice/open-scp) · [Лицензия MIT](https://github.com/alex-thrice/open-scp/blob/master/LICENSE)
````

# Журнал серверных компонентов OpenSCP

[English](backend-logging.md)

Web, Admin API и Admin UI пишут структурированный журнал в stdout. Каждая запись занимает одну строку JSON. Поле `service` принимает значения `web`, `admin-api` и `admin-ui`. Общие поля — `timestamp` в ISO 8601, `level`, `service` и стабильное имя события `event`. Записи HTTP содержат `request_id`, нормализованный `route`, `method`, `status` и `elapsed_ms`. При прерванном запросе `status` равен `null`. Пароли, токены и параметры учётных данных исключены.

Задайте `OPENSCP_LOG_LEVEL` в окружении контейнера или процесса. Допустимые значения по убыванию детализации — `debug`, `info`, `warn`, `error` и `off`. По умолчанию и при неизвестном значении используется `info`. Успешные проверки готовности, доступности и метрик записываются с уровнем `debug`. Перезапустите компонент с обновлённым окружением. Значение `off` выключает этот поток. Аудит доступа и файловых операций в Admin управляется отдельно. [Наблюдение и отказ](enterprise-ops.ru.md#наблюдение-и-отказ)

## Docker Compose

Команды выполняются из корня проекта. Используйте файл и имя проекта, с которыми запускались контейнеры. Если задавали собственное имя проекта, передайте тот же флаг `-p`. Уровень журнала можно задать в `.env` перед пересозданием сервисов. Для демостенда подставьте `compose.demo.yaml`. Имена сервисов Compose — `web`, `admin` и `admin-ui`. [Команда docker compose logs](https://docs.docker.com/reference/cli/docker/compose/logs/)

```sh
docker compose -f compose.dev.yaml logs --follow --since 10m web admin admin-ui
```

Для выгрузки NDJSON используйте вывод без префиксов и цветов. `jq` выделит JSON-объекты с именами компонентов и допустимым уровнем. Укажите защищённый путь для выгрузки.

```sh
docker compose -f compose.dev.yaml logs --no-color --no-log-prefix --since 30m web admin admin-ui |
  jq -Rc 'fromjson? | objects | select((.service == "web" or .service == "admin-api" or .service == "admin-ui") and (.level == "debug" or .level == "info" or .level == "warn" or .level == "error"))' > openscp-backend.ndjson
```

В PowerShell 7 можно выполнить тот же экспорт без `jq`.

```powershell
docker compose -f compose.dev.yaml logs --no-color --no-log-prefix --since 30m web admin admin-ui |
  ForEach-Object {
    try {
      $record = $_ | ConvertFrom-Json -AsHashtable -ErrorAction Stop
    } catch {
      return
    }
    if ($record -is [System.Collections.IDictionary] -and
        $record.service -cin @('web', 'admin-api', 'admin-ui') -and
        $record.level -cin @('debug', 'info', 'warn', 'error')) {
      $record | ConvertTo-Json -Compress -Depth 20
    }
  } | Set-Content -LiteralPath 'openscp-backend.ndjson' -Encoding utf8
```

## Отправка в Loki через Grafana Alloy

[Пример конфигурации](../../deploy/monitoring/alloy/openscp-docker.alloy.example) рассчитан на отдельный Alloy с доступом к Docker-демону по `/var/run/docker.sock`. Он выбирает только сервисы `web`, `admin` и `admin-ui` в проектах `openscp-enterprise` и `openscp-enterprise-demo`. Для своего имени Compose-проекта измените соответствующее точное правило отбора. Отправляются JSON-записи приложения из stdout. Метки Loki — `job`, `compose_project`, `compose_service`, `service` и `level`. Идентификаторы запросов при необходимости ищите в теле записей. [Сбор журналов Docker](https://grafana.com/docs/alloy/latest/reference/components/loki/loki.source.docker/) · [Обработка записей](https://grafana.com/docs/alloy/latest/reference/components/loki/loki.process/)

Используйте доверенный экземпляр Alloy. Доступ к Docker socket даёт широкие полномочия над Docker-демоном. Монтирование socket как read-only не ограничивает методы его API. Ограничьте доступ коллектора назначенным хостом и сетью доставки. Для удалённого Loki используйте HTTPS и настройте авторизацию на endpoint. Храните учётные данные вне конфигурации в репозитории. [Защита доступа к Docker-демону](https://docs.docker.com/engine/security/protect-access/)

Скопируйте пример в свой файл `openscp-docker.alloy`. Укажите адрес записи Loki в `OPENSCP_LOKI_PUSH_URL` и постоянный защищённый каталог состояния Alloy в `ALLOY_STATE_DIR`. Затем выполните команды. Каталог состояния сохраняет позиции чтения при перезапуске. [Команды Alloy](https://grafana.com/docs/alloy/latest/reference/cli/) · [Настройка loki.write](https://grafana.com/docs/alloy/latest/reference/components/loki/loki.write/)

```sh
export OPENSCP_LOKI_PUSH_URL=https://loki.example.test/loki/api/v1/push
alloy validate ./openscp-docker.alloy
alloy run --storage.path="$ALLOY_STATE_DIR" ./openscp-docker.alloy
```

В Grafana Explore выберите источник Loki и выполните запрос.

```logql
{job="openscp-backend", service="admin-api"} | json
```

## Kubernetes

В Helm задайте уровень журнала через `global.logLevel`. В Kubernetes подключите штатный коллектор к stdout контейнеров в нужном namespace. Выберите поды нужного Helm release по `app.kubernetes.io/instance` и компоненты `web`, `admin-api`, `admin-ui` по `app.kubernetes.io/component`. Разбирайте JSON как отдельные строки. Используйте небольшие наборы меток вроде namespace, компонента и уровня. Срок хранения и права на просмотр задайте в системе журналов.

Для разовой проверки можно прочитать stdout компонента по его Deployment. Замените namespace и имя release согласно своей установке. [Развёртывание через Helm](helm.ru.md)

```sh
kubectl -n openscp logs deployment/openscp-admin-api --since=30m
```

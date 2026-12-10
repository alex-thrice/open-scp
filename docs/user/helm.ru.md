# Развёртывание OpenSCP Enterprise через Helm

[Chart OpenSCP](../../deploy/helm/openscp/Chart.yaml) развёртывает Web, Admin API и Admin UI. Для установки подготовьте Kubernetes 1.23 или новее, Helm 3 и внешние PostgreSQL и Keycloak. Примеры используют release `openscp` и namespace `openscp`. Имя release начинается со строчной латинской буквы и может содержать строчные буквы, цифры и дефисы.

## Подготовка внешних сервисов

1. Создайте выделенную базу PostgreSQL, роль-владельца миграций и отдельную роль Admin API. Выдайте им доступ к базе по [инструкции Admin](admin.ru.md#postgresql-и-миграции). Право создания схемы требуется владельцу миграций. После применения схемы права процесса API выдаются отдельно.
2. Создайте клиентов Web и Admin UI в одном realm Keycloak. Включите Authorization Code и PKCE S256. Внесите точные внешние HTTPS-адреса `/auth/callback` и `/auth/signed-out` для каждого клиента. Настройте аудиторию `openscp-admin-api` в access token обоих клиентов и назначьте соответствующие роли Admin. [Настройка Keycloak для Admin](admin.ru.md#keycloak)
3. Подготовьте три доступных образа приложения. Укажите опубликованные теги и обеспечьте доступ узлов к реестру. Для образов, загруженных заранее на каждый узел, выберите `image.pullPolicy: IfNotPresent` или `Never`. Web и Admin UI используют сессии в памяти процесса. Запускайте по одному экземпляру каждого из них. После перезапуска пользователи входят и открывают сеансы заново.

Создайте namespace, если он ещё отсутствует.

```sh
kubectl create namespace openscp
```

## Параметры и TLS

Скопируйте [пример values](../../deploy/helm/openscp/values.example.yaml) в `openscp-values.yaml` и замените демонстрационные адреса, ID клиентов и теги образов. Значения секретов подготовьте в Kubernetes Secret.

| Параметр                                               | Что указать                                                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `keycloak.issuer`                                      | Полный HTTPS-адрес realm. Он должен совпадать с `iss` в токенах.                                                           |
| `web.publicUrl`, `web.clientId`                        | Внешний HTTPS-адрес Web без пути и ID его клиента в Keycloak.                                                              |
| `adminUi.publicUrl`, `adminUi.clientId`                | Внешний HTTPS-адрес Admin UI без пути и ID его клиента в Keycloak.                                                         |
| `adminApi.publicUrl`                                   | HTTPS-адрес Admin API без пути, доступный из Web и сервера Admin UI. Используйте защищённую сеть или ограниченный Ingress. |
| `web.image`, `adminApi.image`, `adminUi.image`         | Для каждого компонента задайте `repository`, `tag` и при необходимости `pullPolicy`.                                       |
| `web.ingress`, `adminApi.ingress`, `adminUi.ingress`   | Укажите `enabled`, `className`, нужные `annotations` и существующий `tlsSecretName` в namespace установки.                 |
| `global.imagePullSecrets`                              | Для закрытого реестра укажите список объектов с полем `name`.                                                              |
| `global.caBundle.configMapName`, `global.caBundle.key` | Для доверия к частному центру сертификации укажите существующий ConfigMap и ключ с PEM-цепочкой доверия.                   |

Прокси должен передавать публичный `Host`, сохранять `Origin` браузера и исключать кэширование страниц входа и ответов API. Ограничьте доступ к Admin API и его внутренним маршрутам сетью доверенных сервисов. Разрешите подам исходящий доступ к нужным адресам Keycloak, PostgreSQL и корпоративным файловым серверам. [TLS, сеть и секреты](enterprise-ops.ru.md#tls-сеть-и-секреты)

Если используете проверку подключения из Admin, задайте `adminApi.catalogCheckUrl` с полным HTTPS-адресом доверенного маршрута Web `/internal/v1/catalog/check`. Разрешите этот маршрут только из сети Admin API. Для заданного имени частного CA можно создать ConfigMap следующим образом.

```sh
kubectl -n openscp create configmap openscp-trust --from-file=ca.crt=./certs/root-ca.pem
```

Укажите `global.caBundle.configMapName: openscp-trust` и `global.caBundle.key: ca.crt`. PEM-файл содержит сертификаты доверия, доступные компонентам, а приватные ключи остаются в системе, которая выдаёт сертификаты.

## Kubernetes Secrets

Подготовьте файлы со значениями в защищённом каталоге вне репозитория и укажите его в `SECRET_DIR`. Файлы с паролями, токенами и строками подключения должны содержать только значение без завершающего перевода строки. Команды для sh используют стандартные имена Secret. Пример values включает хранилище учётных данных с активным ID `key-1` и ключом Secret `catalog-keys`. [Передача файлов в kubectl create secret](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_create/kubectl_create_secret_generic/)

```sh
kubectl -n openscp create secret generic openscp-web \
  --from-file=storage-secret="$SECRET_DIR/web-storage-secret"
kubectl -n openscp create secret generic openscp-admin-api \
  --from-file=database-url="$SECRET_DIR/admin-runtime-dsn" \
  --from-file=catalog-keys="$SECRET_DIR/admin-catalog-keys.json"
kubectl -n openscp create secret generic openscp-enterprise-link \
  --from-file=service-token="$SECRET_DIR/enterprise-service-token"
kubectl -n openscp create secret generic openscp-admin-migrator \
  --from-file=database-url="$SECRET_DIR/admin-migration-dsn"
```

`storage-secret` должен сохраняться между запусками Web. Для связи Web с Admin API сгенерируйте отдельный случайный служебный токен base64url длиной не менее 43 символов. Строки подключения runtime и мигратора должны использовать разные роли в одной базе. Для PostgreSQL через TLS обеспечьте проверку сертификата и имени сервера.

Настройте дополнительные ключи до создания соответствующих Secret. Добавьте нужные `--from-file` к команде создания или передайте ключи через используемое в кластере хранилище секретов.

| Функция                                | Параметры и место хранения                                                                                                                                                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Confidential-клиент Web                | `web.secrets.name` по умолчанию `openscp-web`. `web.secrets.storageKey` указывает на `storage-secret`. Задайте `web.secrets.clientSecretKey` и создайте ключ с таким именем в этом Secret.                                                                               |
| Confidential-клиент Admin UI           | Создайте Secret, на который ссылается `adminUi.secrets.name`, по умолчанию `openscp-admin-ui`. Задайте `adminUi.secrets.clientSecretKey` и создайте одноимённый ключ.                                                                                                    |
| Хранилище корпоративных учётных данных | В Secret `adminApi.secrets.name`, по умолчанию `openscp-admin-api`, сохраните JSON-набор ключей под именем из `adminApi.secrets.catalogKeysKey`. В `adminApi.secretKeyId` укажите активный ID из набора. [Формат и ротация ключей](admin.ru.md#хранилище-учётных-данных) |
| Поиск пользователей и групп Keycloak   | Укажите `adminApi.directory.clientId` и `adminApi.directory.secretKey`. Секрет этого клиента укажите ключом с таким именем в Secret Admin API. [Настройка клиента каталога](admin.ru.md#пользователи-и-группы-keycloak)                                                  |
| Проверка соединения через Web          | При заданном `adminApi.catalogCheckUrl` добавьте отдельный токен в Secret `integration.existingSecret` под ключом `integration.catalogCheckTokenKey`, по умолчанию `catalog-check-token`. [Проверка подключения](admin.ru.md#проверка-подключения)                       |

Пустой `clientSecretKey` означает public-клиента. Для режима с пользовательским вводом данных без сохранённых корпоративных учётных записей оставьте `adminApi.secretKeyId` и `adminApi.secrets.catalogKeysKey` пустыми и опустите `--from-file=catalog-keys`. При настройке дополнительных авторизованных клиентов Admin API заполните `adminApi.authorizedClientIds` и включите в список ID Admin UI. При пустом значении используется ID Admin UI. Настройка адреса Keycloak и клиента Web передаётся Admin API отдельно.

Имена ключей runtime и мигратора настраиваются соответственно через `adminApi.secrets.databaseUrlKey` и `migrations.databaseUrlKey`. Имя Secret мигратора задаётся в `migrations.existingSecret`. Имя ключа связи Web с Admin API задаётся в `integration.serviceTokenKey`.

## Первая установка

Пример values можно использовать для локальной проверки шаблонов. Установку выполняйте с подготовленным `openscp-values.yaml`.

```sh
helm lint ./deploy/helm/openscp -f deploy/helm/openscp/values.example.yaml
helm template openscp ./deploy/helm/openscp -n openscp -f openscp-values.yaml
```

Для новой базы выполните только Job миграций. Так таблицы будут готовы к выдаче прав runtime до первого запуска Admin API. [Флаг Helm --show-only](https://docs.helm.sh/docs/helm/helm_template/)

```sh
helm template openscp ./deploy/helm/openscp -n openscp -f openscp-values.yaml \
  --show-only templates/migration-job.yaml | kubectl -n openscp apply -f -
kubectl -n openscp wait --for=condition=complete job/openscp-admin-migrate --timeout=10m
```

После выполнения Job выдайте роли API права из разделов [PostgreSQL и миграции](admin.ru.md#postgresql-и-миграции) и [Права PostgreSQL](enterprise-ops.ru.md#права-postgresql). Затем установите release. [Параметры helm upgrade](https://helm.sh/docs/helm/helm_upgrade/)

```sh
helm upgrade --install openscp ./deploy/helm/openscp -n openscp \
  -f openscp-values.yaml --wait --timeout 10m
kubectl -n openscp get deployments openscp-web openscp-admin-api openscp-admin-ui
kubectl -n openscp get services,ingresses
```

Проверьте `GET /health/ready` Admin API из доверенной сети. Войдите в Admin UI и Web через Keycloak и откройте контрольное разрешённое подключение. Проверьте, что посторонний пользователь не видит профиль и получает отказ при открытии известного ID.

## Обновление и миграции

Перед обновлением сохраните копию PostgreSQL и соответствующих ключей. Обновите теги образов и повторите `helm upgrade --install` с подготовленными values. При включённых миграциях Helm запускает отдельный Job перед установкой и обновлением. Job использует образ Admin API и строку подключения мигратора. Повторный запуск проверяет контрольные суммы уже применённых миграций. Helm заменяет прежний Job с тем же именем и удаляет успешно выполненный Job хука.

Если миграции обслуживает внешний процесс, установите `migrations.enabled: false` и применяйте нужную схему до запуска приложений. Откат Helm заменяет ресурсы release. Для отката схемы PostgreSQL используйте согласованную резервную копию и инструкцию по восстановлению. [Резервное копирование и восстановление](enterprise-ops.ru.md#резервное-копирование-и-восстановление)

## Метрики и Grafana

Для сбора stdout контейнеров используйте [инструкцию по серверным журналам](backend-logging.ru.md#kubernetes).

Служебные метрики Admin API и Admin UI включены по умолчанию через `adminApi.metrics.enabled` и `adminUi.metrics.enabled`. Ограничьте порты метрик сетью мониторинга. Для автоматического сбора включите `monitoring.podMonitor.enabled` после установки CRD `PodMonitor`. Проверьте, что Prometheus Operator выбирает этот ресурс в namespace release. Если для выбора нужны дополнительные метки, задайте их в `monitoring.podMonitor.additionalLabels`.

Импортируйте [дашборд OpenSCP Admin](../../deploy/monitoring/grafana/openscp-admin.json), выберите источник Prometheus и используйте имя задания сбора `openscp-admin` из шаблона `PodMonitor`. Если инфраструктура меняет метку `job`, укажите её фактическое значение в дашборде. Для панелей Kubernetes источник Prometheus одного кластера должен получать метрики kubelet/cAdvisor и kube-state-metrics с метками `namespace` и `pod`. [Наблюдение и отказ](enterprise-ops.ru.md#наблюдение-и-отказ)

## Сборки в CI

[Основной workflow CI](../../.github/workflows/ci.yml) собирает для `linux/amd64` образы Web, Admin API и Admin UI из `Dockerfile.web`, `Dockerfile.admin-api` и `Dockerfile.admin-ui`. [Проверка Enterprise](../../.github/workflows/enterprise.yml) при отправке тега `vX.Y.Z` проверяет Helm-чарт и пример values и запускает сквозные тесты Enterprise.

Для каждого развёртывания опубликуйте использованные образы и теги в доступном кластерам реестре по своей процедуре релиза. Сборка образов в CI и публикация в реестр выполняются отдельно. Существующий ручной сценарий публикации тестового Web обслуживает только этот образ.

# Мониторинг OpenSCP Admin

[English](admin-monitoring.md)

Admin API и сервер Admin UI публикуют метрики Prometheus на отдельном HTTP-порту. В обоих Compose это внутренний порт `9464` без публикации на хосте. При прямом запуске метрики включаются переменной `OPENSCP_ADMIN_METRICS_PORT`. Укажите порт, отличный от порта приложения. Слушатель использует тот же адрес привязки, что и соответствующий сервис Admin. При запуске двух процессов на одном адресе назначьте им разные порты метрик.

Ограничьте доступ к порту метрик сетью мониторинга. Ingress и публичный прокси направляют трафик только на порт приложения.

## Prometheus и Grafana

Импортируйте [OpenSCP Admin](../../deploy/monitoring/grafana/openscp-admin.json) через **Dashboards → New → Import**. В дашборде выберите источник Prometheus. По умолчанию дашборд использует задания сбора с меткой `job="openscp-admin"`. Если у вас другое имя, измените его в фильтре дашборда. [Импорт дашборда Grafana](https://grafana.com/docs/grafana/latest/visualizations/dashboards/build-dashboards/import-dashboards/)

- В Kubernetes подключите kubelet/cAdvisor для CPU и памяти и kube-state-metrics для перезапусков и готовности подов. Для сопоставления панелей нужны одинаковые метки `namespace` и `pod` у метрик приложений и Kubernetes. Для базовых метрик контейнеров должны также присутствовать метки `container`.
- В Compose доступны панели Admin и процесса Node.js. Prometheus можно подключить к сети `admin-services` проекта и добавить задание сбора ниже. Оставьте фильтры namespace и pod в положении **All**.

```yaml
scrape_configs:
  - job_name: openscp-admin
    metrics_path: /metrics
    scrape_interval: 15s
    static_configs:
      - targets: ['admin:9464', 'admin-ui:9464']
```

| Метрика                                       | Что показывает                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `openscp_admin_http_requests_total`           | Завершённые и прерванные HTTP-запросы по сервису, группе маршрутов, методу и классу ответа. |
| `openscp_admin_http_request_duration_seconds` | Гистограмму длительности запроса в секундах.                                                |
| `openscp_admin_http_in_flight_requests`       | Число запросов в обработке на экземпляре.                                                   |
| `openscp_admin_ready`                         | Итог последней завершённой пробы readiness. Перед первой пробой значение равно нулю.        |
| `openscp_admin_db_pool_connections`           | Размер пула, свободные соединения и запросы, ожидающие подключения к PostgreSQL.            |
| `openscp_admin_audit_retention_runs_total`    | Успешные и неуспешные запуски очистки журналов по сроку хранения.                           |

HTTP-метрики используют фиксированные группы маршрутов. Например, любой запрос к карточке корпоративного подключения получит метку `route="catalog"` независимо от ID. В метрики входят только класс ответа и технические метки.

## Проверки готовности и живости

Обе Admin-службы принимают `GET` и `HEAD` на порту приложения.

- `/health/live` возвращает `200`, пока процесс отвечает. Проверка не обращается к внешним системам. Используйте её для startup и liveness.
- `/health/ready` возвращает `200`, когда сервис готов принимать запросы, или `503` при недоступности зависимости или завершении работы. Admin API проверяет PostgreSQL, миграции и права рабочего пользователя. Admin UI проверяет сборку интерфейса и готовность Admin API. Оба Compose используют readiness для Docker healthcheck.

Для Kubernetes добавьте следующие поля в спецификацию контейнера Admin UI. В `Host` подставьте имя из `OPENSCP_ADMIN_UI_PUBLIC_URL`, включая порт, если он задан. Для Admin API используйте те же пути и порты, опуская `httpHeaders`. Настройте адрес привязки приложения так, чтобы kubelet и Prometheus могли подключиться к IP пода. [Проверки Kubernetes](https://kubernetes.io/docs/concepts/workloads/pods/probes/)

```yaml
env:
  - name: OPENSCP_ADMIN_METRICS_PORT
    value: '9464'
ports:
  - name: http
    containerPort: 8080
  - name: metrics
    containerPort: 9464
startupProbe:
  httpGet:
    path: /health/live
    port: http
    httpHeaders:
      - name: Host
        value: admin.example.test
  periodSeconds: 2
  failureThreshold: 30
livenessProbe:
  httpGet:
    path: /health/live
    port: http
    httpHeaders:
      - name: Host
        value: admin.example.test
  periodSeconds: 10
  timeoutSeconds: 2
readinessProbe:
  httpGet:
    path: /health/ready
    port: http
    httpHeaders:
      - name: Host
        value: admin.example.test
  periodSeconds: 5
  timeoutSeconds: 4
```

При установке [чартом Helm](helm.ru.md#метрики-и-grafana) включите `monitoring.podMonitor.enabled` после установки Prometheus Operator. Чарт создаст PodMonitor для обоих компонентов Admin и настроит пробы.

Для манифестов вне Helm, если установлен Prometheus Operator, добавьте метку `app.kubernetes.io/part-of: openscp-admin` в шаблоны подов обеих Admin-служб. Примените [PodMonitor](../../deploy/monitoring/kubernetes/openscp-admin-pod-monitor.yaml) в их namespace и убедитесь, что ваша конфигурация Prometheus выбирает этот объект. Для сетей с NetworkPolicy разрешите доступ к порту `metrics` только сборщику. [Справочник Prometheus Operator](https://prometheus-operator.dev/docs/api-reference/api/)

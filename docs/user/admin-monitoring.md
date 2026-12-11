# Monitor OpenSCP Admin

[Русский](admin-monitoring.ru.md)

Admin API and the Admin UI server expose Prometheus metrics on a separate HTTP port. Both Compose configurations use internal port `9464` and leave it unpublished on the host. For a direct deployment, enable metrics by setting `OPENSCP_ADMIN_METRICS_PORT` to a port different from the application port. The listener binds to the same address as the corresponding Admin service. If both processes run on the same address, give each one a different metrics port.

Restrict access to the metrics port to the monitoring network. Route Ingress and public proxy traffic to the application port only.

## Prometheus and Grafana

Import the [OpenSCP Admin dashboard](../../deploy/monitoring/grafana/openscp-admin.json) using **Dashboards → New → Import** and select your Prometheus data source. The dashboard defaults to scrape jobs with the label `job="openscp-admin"`. If your job uses a different name, update the dashboard filter. [Import a Grafana dashboard](https://grafana.com/docs/grafana/latest/visualizations/dashboards/build-dashboards/import-dashboards/)

- In Kubernetes, collect CPU and memory metrics from kubelet/cAdvisor and pod restart and readiness metrics from kube-state-metrics. The panels require matching `namespace` and `pod` labels on the application and Kubernetes metrics. Base container metrics also need a `container` label.
- In Compose, use the Admin and Node.js process panels. Connect Prometheus to the project's `admin-services` network and add the scrape job below. Leave the namespace and pod filters set to **All**.

```yaml
scrape_configs:
  - job_name: openscp-admin
    metrics_path: /metrics
    scrape_interval: 15s
    static_configs:
      - targets: ['admin:9464', 'admin-ui:9464']
```

| Metric                                        | What it shows                                                                                |
| --------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `openscp_admin_http_requests_total`           | Completed and interrupted HTTP requests by service, route group, method, and response class. |
| `openscp_admin_http_request_duration_seconds` | A histogram of request durations in seconds.                                                 |
| `openscp_admin_http_in_flight_requests`       | The number of requests an instance is currently processing.                                  |
| `openscp_admin_ready`                         | The result of the most recent completed readiness probe. The value starts at zero.           |
| `openscp_admin_db_pool_connections`           | Pool size, idle connections, and requests waiting for a PostgreSQL connection.               |
| `openscp_admin_audit_retention_runs_total`    | Successful and failed cleanup runs for expired audit records.                                |

HTTP metrics use fixed route groups. For example, any request for a corporate connection entry gets the label `route="catalog"` regardless of its ID. These metrics record the response class and technical labels only.

## Readiness and liveness probes

Both Admin services accept `GET` and `HEAD` on their application port.

- Use `/health/live` for startup and liveness probes. It returns `200` while the process responds and makes no requests to external systems.
- `/health/ready` returns `200` when the service can accept requests and `503` when a dependency is unavailable or the service is shutting down. Admin API checks PostgreSQL, migrations, and the runtime user's permissions. Admin UI checks its built interface and Admin API readiness. Both Compose configurations use readiness for the Docker health check.

For Kubernetes, add the following fields to the Admin UI container spec. Set `Host` to the host from `OPENSCP_ADMIN_UI_PUBLIC_URL`, including the port when specified. For Admin API, use the same paths and ports and omit `httpHeaders`. Bind the application so that kubelet and Prometheus can connect to the pod IP. [Kubernetes probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/)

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

If you install with the [Helm chart](helm.md#metrics-and-grafana), enable `monitoring.podMonitor.enabled` after installing Prometheus Operator. The chart creates a PodMonitor for both Admin components and configures their probes.

If you use standalone manifests with Prometheus Operator, add `app.kubernetes.io/part-of: openscp-admin` to the pod templates for both Admin services. Apply the [PodMonitor](../../deploy/monitoring/kubernetes/openscp-admin-pod-monitor.yaml) in the services' namespace and verify that Prometheus selects it. If you use NetworkPolicy, allow access to the `metrics` port only from the collector. [Prometheus Operator reference](https://prometheus-operator.dev/docs/api-reference/api/)

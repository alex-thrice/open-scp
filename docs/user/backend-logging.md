# OpenSCP server logs

[Русский](backend-logging.ru.md)

Web, Admin API, and Admin UI write structured logs to stdout, with one JSON object per line. The `service` field identifies the component as `web`, `admin-api`, or `admin-ui`. Common fields include an ISO 8601 `timestamp`, `level`, `service`, and a stable `event` name. HTTP records include a `request_id`, a normalized `route`, `method`, `status`, and `elapsed_ms`. An interrupted request records a `null` status. The logs exclude passwords, tokens, and credential parameters.

Set `OPENSCP_LOG_LEVEL` in the container or process environment. The supported values, from most to least detailed, are `debug`, `info`, `warn`, `error`, and `off`. The service uses `info` by default and for unrecognized values. It logs successful readiness, liveness, and metrics requests at `debug`. Restart the component with the updated environment. Use `off` to stop this log stream. Admin controls access and file-operation audit logs separately. [Monitoring and troubleshooting](enterprise-ops.md#monitoring-and-troubleshooting)

## Docker Compose

Run the commands from the repository root with the Compose file and project name used to start the containers. If you specified a custom project name, pass the same `-p` flag. You can set the log level in `.env` before recreating the services. For the demo, use `compose.demo.yaml`. The Compose service names are `web`, `admin`, and `admin-ui`. [The docker compose logs command](https://docs.docker.com/reference/cli/docker/compose/logs/)

```sh
docker compose -f compose.dev.yaml logs --follow --since 10m web admin admin-ui
```

To export NDJSON, turn off log prefixes and colors. The `jq` filter keeps JSON objects with a recognized component name and log level. Write the export to a protected location.

```sh
docker compose -f compose.dev.yaml logs --no-color --no-log-prefix --since 30m web admin admin-ui |
  jq -Rc 'fromjson? | objects | select((.service == "web" or .service == "admin-api" or .service == "admin-ui") and (.level == "debug" or .level == "info" or .level == "warn" or .level == "error"))' > openscp-backend.ndjson
```

You can run the same export in PowerShell 7 without `jq`.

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

## Send logs to Loki with Grafana Alloy

The [example configuration](../../deploy/monitoring/alloy/openscp-docker.alloy.example) uses a separate Alloy instance with access to the Docker daemon through `/var/run/docker.sock`. It selects only `web`, `admin`, and `admin-ui` in the `openscp-enterprise` and `openscp-enterprise-demo` projects. If you use a custom Compose project name, update the exact-match selector. Alloy sends the application's JSON records from stdout. Loki labels include `job`, `compose_project`, `compose_service`, `service`, and `level`. To find a request ID, query the log body. [Docker log collection](https://grafana.com/docs/alloy/latest/reference/components/loki/loki.source.docker/) · [Log processing](https://grafana.com/docs/alloy/latest/reference/components/loki/loki.process/)

Use a trusted Alloy instance. Access to the Docker socket grants broad control over the Docker daemon, including when you mount the socket read-only. Restrict collector access to the designated host and delivery network. Use HTTPS with authentication for a remote Loki endpoint. Keep credentials out of configuration committed to the repository. [Protect access to the Docker daemon](https://docs.docker.com/engine/security/protect-access/)

Copy the example into your own `openscp-docker.alloy` file. Set the Loki write URL in `OPENSCP_LOKI_PUSH_URL` and a persistent, protected Alloy state directory in `ALLOY_STATE_DIR`. The state directory preserves read positions across restarts. Then run the commands below. [Alloy commands](https://grafana.com/docs/alloy/latest/reference/cli/) · [Configure loki.write](https://grafana.com/docs/alloy/latest/reference/components/loki/loki.write/)

```sh
export OPENSCP_LOKI_PUSH_URL=https://loki.example.test/loki/api/v1/push
alloy validate ./openscp-docker.alloy
alloy run --storage.path="$ALLOY_STATE_DIR" ./openscp-docker.alloy
```

In Grafana Explore, select the Loki data source and run this query.

```logql
{job="openscp-backend", service="admin-api"} | json
```

## Kubernetes

Set `global.logLevel` in Helm. In Kubernetes, configure your existing collector to read container stdout in the target namespace. Select the pods for your Helm release by `app.kubernetes.io/instance` and the `web`, `admin-api`, and `admin-ui` components by `app.kubernetes.io/component`. Parse each line as a JSON object and use a small set of labels such as namespace, component, and level. Configure retention and read access in your logging system.

For a one-off check, read a component's stdout from its Deployment. Use the namespace and release name for your installation. [Deploy with Helm](helm.md)

```sh
kubectl -n openscp logs deployment/openscp-admin-api --since=30m
```

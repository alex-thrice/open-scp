# Deploy OpenSCP Enterprise with Helm

[Русский](helm.ru.md)

The [OpenSCP chart](../../deploy/helm/openscp/Chart.yaml) deploys Web, Admin API, and Admin UI. Prepare Kubernetes 1.23 or later, Helm 3, and external PostgreSQL and Keycloak services. The examples use `openscp` as both the release name and the namespace. The release name must start with a lowercase ASCII letter and may contain lowercase letters, digits, and hyphens.

## Prepare external services

1. Create a dedicated PostgreSQL database, a role that owns the migrations, and a separate role for Admin API. Grant database access as described in the [Admin guide](admin.md#postgresql-and-migrations). The migration owner needs permission to create the schema. Grant the API process its permissions separately after applying the schema.
2. Create the Web and Admin UI clients in the same Keycloak realm. Enable Authorization Code and PKCE S256. Register the exact public HTTPS URLs for `/auth/callback` and `/auth/signed-out` on each client. Configure the `openscp-admin-api` audience in both clients' access tokens and assign the appropriate Admin roles. [Configure Keycloak for Admin](admin.md#keycloak)
3. Make all three application images available. Specify published tags and ensure that each node can reach the registry. If you preload images on every node, set `image.pullPolicy` to `IfNotPresent` or `Never`. Web and Admin UI keep sessions in process memory, so run one replica of each. After a restart, users need to sign in and open their sessions again.

Create the namespace if it does not exist.

```sh
kubectl create namespace openscp
```

## Configuration and TLS

Copy the [example values](../../deploy/helm/openscp/values.example.yaml) file to `openscp-values.yaml` and replace the sample URLs, client IDs, and image tags. Store secret values in Kubernetes Secrets.

| Field                                                  | What to set                                                                                                                      |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `keycloak.issuer`                                      | Full HTTPS realm URL. It must match the `iss` claim in tokens.                                                                   |
| `web.publicUrl`, `web.clientId`                        | Public HTTPS origin for Web with no path, and the Keycloak client ID.                                                            |
| `adminUi.publicUrl`, `adminUi.clientId`                | Public HTTPS origin for Admin UI with no path, and the Keycloak client ID.                                                       |
| `adminApi.publicUrl`                                   | HTTPS URL for Admin API with no path, reachable from Web and the Admin UI server. Use a protected network or restricted Ingress. |
| `web.image`, `adminApi.image`, `adminUi.image`         | Set `repository`, `tag`, and, if needed, `pullPolicy` for each component.                                                        |
| `web.ingress`, `adminApi.ingress`, `adminUi.ingress`   | Set `enabled`, `className`, any required `annotations`, and an existing `tlsSecretName` in the installation namespace.           |
| `global.imagePullSecrets`                              | For a private registry, provide a list of objects with a `name` field.                                                           |
| `global.caBundle.configMapName`, `global.caBundle.key` | To trust a private CA, specify an existing ConfigMap and the key containing the PEM trust chain.                                 |

The proxy must forward the public `Host`, preserve the browser's `Origin`, and bypass caching for sign-in pages and API responses. Restrict access to Admin API and its internal routes to the trusted service network. Allow outbound access from the pods to the required Keycloak, PostgreSQL, and corporate file servers. [TLS, networking, and secrets](enterprise-ops.md#tls-networking-and-secrets)

If you use connection checks from Admin, set `adminApi.catalogCheckUrl` to the full HTTPS URL of the trusted Web route `/internal/v1/catalog/check`. Allow access to this route only from the Admin API network. Create a ConfigMap for a private CA as shown below.

```sh
kubectl -n openscp create configmap openscp-trust --from-file=ca.crt=./certs/root-ca.pem
```

Set `global.caBundle.configMapName: openscp-trust` and `global.caBundle.key: ca.crt`. The PEM file contains the CA certificates the components trust. Keep the private keys in the certificate issuance system.

## Kubernetes Secrets

Put files containing secret values in a protected directory outside the repository and set `SECRET_DIR` to that directory. Files containing passwords, tokens, or connection strings must contain the value alone, with no trailing newline. The sh commands use the default Secret names. The example values configure the credential vault with active key ID `key-1` and Secret key `catalog-keys`. [Pass files to kubectl create secret](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_create/kubectl_create_secret_generic/)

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

Keep the same `storage-secret` across Web restarts. Generate a separate random base64url service token at least 43 characters long for communication between Web and Admin API. The runtime and migration connection strings must use different roles in the same database. For PostgreSQL over TLS, verify both the certificate and the server name.

Configure optional keys before creating the corresponding Secrets. Add the necessary `--from-file` arguments to the creation command or provide the keys through your cluster's secret store.

| Feature                        | Settings and storage                                                                                                                                                                                                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Confidential Web client        | `web.secrets.name` defaults to `openscp-web`. `web.secrets.storageKey` points to `storage-secret`. Set `web.secrets.clientSecretKey` and create a key with that name in the Secret.                                                                                                 |
| Confidential Admin UI client   | Create the Secret referenced by `adminUi.secrets.name`, which defaults to `openscp-admin-ui`. Set `adminUi.secrets.clientSecretKey` and create a key with that name.                                                                                                                |
| Corporate credential vault     | In the Secret referenced by `adminApi.secrets.name` (default `openscp-admin-api`), store the JSON key set under the name in `adminApi.secrets.catalogKeysKey`. Set `adminApi.secretKeyId` to the active ID in the set. [Key format and rotation](admin.md#credential-storage)       |
| Keycloak user and group lookup | Set `adminApi.directory.clientId` and `adminApi.directory.secretKey`. Place the client's secret in the Admin API Secret under the configured key name. [Configure the directory client](admin.md#keycloak-users-and-groups)                                                         |
| Connection checks through Web  | When `adminApi.catalogCheckUrl` is set, add a separate token to the Secret referenced by `integration.existingSecret`. The name of its key comes from `integration.catalogCheckTokenKey`, which defaults to `catalog-check-token`. [Check a connection](admin.md#test-a-connection) |

An empty `clientSecretKey` selects a public client. If users supply their own credentials and you keep no corporate credentials in the vault, leave `adminApi.secretKeyId` and `adminApi.secrets.catalogKeysKey` empty and omit `--from-file=catalog-keys`. To authorize additional Admin API clients, set `adminApi.authorizedClientIds` and include the Admin UI client ID in the list. An empty value defaults to the Admin UI client ID. The Keycloak URL and Web client settings are passed to Admin API separately.

Set the runtime and migration key names in `adminApi.secrets.databaseUrlKey` and `migrations.databaseUrlKey` respectively. Set the migration Secret name in `migrations.existingSecret`. Set the key name for the Web to Admin API service token in `integration.serviceTokenKey`.

## First installation

Use the example values to check the templates locally. Install with your prepared `openscp-values.yaml`.

```sh
helm lint ./deploy/helm/openscp -f deploy/helm/openscp/values.example.yaml
helm template openscp ./deploy/helm/openscp -n openscp -f openscp-values.yaml
```

For a new database, run only the migration Job first. This creates the tables so that you can grant the runtime permissions before Admin API starts. [The Helm --show-only option](https://docs.helm.sh/docs/helm/helm_template/)

```sh
helm template openscp ./deploy/helm/openscp -n openscp -f openscp-values.yaml \
  --show-only templates/migration-job.yaml | kubectl -n openscp apply -f -
kubectl -n openscp wait --for=condition=complete job/openscp-admin-migrate --timeout=10m
```

After the Job finishes, grant the API role the permissions in [PostgreSQL and migrations](admin.md#postgresql-and-migrations) and [PostgreSQL permissions](enterprise-ops.md#postgresql-permissions). Then install the release. [The helm upgrade command](https://helm.sh/docs/helm/helm_upgrade/)

```sh
helm upgrade --install openscp ./deploy/helm/openscp -n openscp \
  -f openscp-values.yaml --wait --timeout 10m
kubectl -n openscp get deployments openscp-web openscp-admin-api openscp-admin-ui
kubectl -n openscp get services,ingresses
```

Check `GET /health/ready` on Admin API from a trusted network. Sign in to Admin UI and Web through Keycloak and open a known connection that you have permission to use. Check that the profile is hidden for a user without access and that the user is denied when trying to open it by its known ID.

## Upgrades and migrations

Before upgrading, back up PostgreSQL and the corresponding keys. Update the image tags and run `helm upgrade --install` again with your prepared values. When migrations are enabled, Helm runs a separate Job before installation and upgrade. The Job uses the Admin API image and the migration connection string. Subsequent runs validate the checksums of migrations that have already been applied. Helm replaces a previous Job with the same name and deletes the hook Job after it succeeds.

If you run migrations externally, set `migrations.enabled: false` and apply the expected schema before the applications start. A Helm rollback restores the release resources. To roll back the PostgreSQL schema, use a matching backup and follow the restore procedure. [Backup and restore](enterprise-ops.md#backup-and-restore)

## Metrics and Grafana

Follow the [server logs guide](backend-logging.md#kubernetes) to collect container stdout.

Admin API and Admin UI metrics are enabled by default through `adminApi.metrics.enabled` and `adminUi.metrics.enabled`. Restrict access to the metrics ports to the monitoring network. For automatic collection, enable `monitoring.podMonitor.enabled` after installing the `PodMonitor` CRD. Verify that Prometheus Operator selects this resource in the release namespace. If selection requires additional labels, set them in `monitoring.podMonitor.additionalLabels`.

Import the [OpenSCP Admin dashboard](../../deploy/monitoring/grafana/openscp-admin.json), select the Prometheus data source, and use the scrape job name `openscp-admin` from the `PodMonitor` template. If your infrastructure changes the `job` label, use its actual value in the dashboard. For the Kubernetes panels, use a Prometheus data source for a single cluster that collects kubelet/cAdvisor and kube-state-metrics data with `namespace` and `pod` labels. [Monitoring and troubleshooting](enterprise-ops.md#monitoring-and-troubleshooting)

## CI builds

The [main CI workflow](../../.github/workflows/ci.yml) builds `linux/amd64` images for Web, Admin API, and Admin UI from `Dockerfile.web`, `Dockerfile.admin-api`, and `Dockerfile.admin-ui`.

After a stable GitHub Release is published, the [release workflow](../../.github/workflows/docker-images.yml) publishes all three images to Docker Hub. Set `web.image.tag`, `adminApi.image.tag`, and `adminUi.image.tag` to the release version without its prefix, for example `1.1.0`. For your own build, set each component's `image.repository` to a registry accessible from the cluster and set `image.tag` to your tag.

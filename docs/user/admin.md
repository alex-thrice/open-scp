# OpenSCP Admin

[Русский](admin.ru.md)

Build and run Admin UI and Admin API separately. Admin UI calls the API through its own server, which keeps the user's access token. Admin API validates the token again and stores its data in PostgreSQL. Web opens remote file sessions and can also run on its own in standalone mode.

Use Admin to manage corporate folders, connection profiles, reusable credentials, and assignments on folders and profiles. A trusted Web Server requests the filtered catalog and opens corporate sessions by connection ID.

The [Enterprise operations guide](enterprise-ops.md) covers deployment, monitoring, backups, and pilot readiness checks. For Kubernetes installation, see the [Helm guide](helm.md).

## Keycloak

Create the `openscp-admin-api` resource client and add the following client roles.

| Role              | Access                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `catalog-admin`   | Manage the catalog within assigned permissions and read the configuration revision.           |
| `catalog-checker` | Test connections in combination with the `catalog-admin` role.                                |
| `access-admin`    | Manage assignments, calculate effective permissions, and browse the user and group directory. |
| `audit-reader`    | Access the planned audit history. The endpoint returns `501` until it is implemented.         |

Register the Admin UI client. The default ID is `openscp-admin-ui`. Use Authorization Code with PKCE S256. Register the exact HTTPS URLs ending in `/auth/callback` for sign-in and `/auth/signed-out` for sign-out. Include the `openscp-admin-api` audience and the resource client's roles in the access token. The API expects an RS256 signature and validates `iss`, `aud`, the expiry time, and `azp`. It reads roles from `resource_access.openscp-admin-api.roles`. [Keycloak roles and audiences](https://www.keycloak.org/docs/latest/server_admin/index.html#_audience).

If you use a separate test client, list the trusted client IDs in `OPENSCP_ADMIN_AUTHORIZED_CLIENT_IDS`, separated by commas. Include the Admin UI client ID. Issue tokens for those clients with the same audience and roles.

## Keycloak users and groups

Administrators with the `access-admin` role can open **Users and groups** (**Пользователи и группы**). Use it to search for users and groups, open their details, browse nested groups, and check membership from either side. **Blocked** (**Заблокирован**) indicates an account disabled in Keycloak.

Create a separate confidential client for the directory in the realm specified by `OPENSCP_ADMIN_ISSUER`. Enable **Service accounts roles** and disable browser sign-in and **Direct access grants**. Assign the service account the `view-users` client role on `realm-management`. This role allows it to read users and groups. [Keycloak Admin REST roles](https://www.keycloak.org/docs/latest/server_admin/index.html).

On Keycloak 26.8.2, assign the built-in `kc-admin-api` scope to this client under **Default client scopes**. It adds the audience for Admin REST. [Admin REST token requirements](https://www.keycloak.org/docs/26.8.2/upgrading/).

Set the client ID and secret in `OPENSCP_ADMIN_DIRECTORY_CLIENT_ID` and `OPENSCP_ADMIN_DIRECTORY_CLIENT_SECRET` in the local `.env`, then recreate the `admin` container. Admin API uses both variables. If both are missing, the directory reports that it needs configuration and the other Admin sections are available.

Assignments refer to the issuer, record type, and external Keycloak ID. Renaming a record preserves its ID. Recreating a group gives it a new ID. Admin matches a sign-in to the directory using `iss` and `sub`. The `sub` value must match the user's ID in the realm.

The directory shows the time of the last successful read. **Refresh** (**Обновить**) reloads the current page or record details. While the browser tab is visible, the open section refreshes once a minute. If Keycloak becomes unavailable, Admin marks the last displayed data as stale. It distinguishes an empty result from a missing record. Group search results are sorted by path and ID. Refine searches that return more than 10,000 matches.

## Corporate catalog

Organize connections in a single level of folders. A profile without a folder appears at the catalog root. Moving a profile changes the folder from which it can inherit access. Move or delete a folder's profiles before deleting the folder. A copied profile starts disabled. Choose a credential mode for it explicitly.

The corporate catalog supports SFTP, SCP, WebDAV over HTTPS, and S3. It rejects FTP. For SSH, enter an OpenSSH `SHA256:…` host-key fingerprint obtained through a trusted channel. Confirm a change to the fingerprint. Enter HTTPS values without embedded credentials. When testing a connection, the gateway must validate the HTTPS certificate chain and hostname or confirm that the SSH host key matches the pinned key.

### Profile credentials

Choose a credential mode when creating or editing a profile.

- **All credentials are configured** (**Все учётные данные заданы**). Select a reusable record. Web opens the profile without a password prompt.
- **The user enters missing credentials** (**Пользователь вводит недостающие данные**). For SFTP, SCP, and WebDAV over HTTPS, you can configure a username in Admin. Web then prompts only for the password. With the username field empty, Web prompts for both the username and password. Users fill in the requested fields. Set the address, server settings, and server identity checks in Admin.

For S3, provide the access keys in advance. Web validates user-provided credentials when connecting. Users can save credentials after a successful connection in their browser's master-password vault.

### Credential storage

Link multiple profiles to the same credential record. Replacing the secret affects every profile that references it. The API returns the record's ID, name, type, and version. You can set the secret when creating a record and replace it when editing.

Set `OPENSCP_ADMIN_SECRET_KEY_ID` and `OPENSCP_ADMIN_SECRET_KEYS` on Admin API. The first selects the active key ID. The second is a JSON object mapping IDs to random 32-byte keys encoded as unpadded base64url. You can generate each key with Node.js.

```sh
node -p "require('node:crypto').randomBytes(32).toString('base64url')"
```

Store the result in a secret store accessible only to Admin API. For local Compose, use the `.env` file ignored by Git. PostgreSQL stores the key ID and the record encrypted with AES-256-GCM. If both variables are absent, the catalog is available and operations that write or use secrets return `503`. Admin API refuses to start with a partial or invalid configuration.

To rotate keys, add the new key and retain the old one in the key set. Switch the active ID after restarting all Admin API instances. Then replace secrets in the existing credential records through Admin. Each replacement increments the record version and uses the active key. Remove the old key from the active set once `openscp_admin.credentials` contains no records with its `key_id`. Keep key backups separate from database backups and retain them for as long as the corresponding database backups. To restore, load the database and its key set into an isolated environment, verify catalog access, and test a connection. Replace the secret for any record whose key has been lost.

### Test a connection

A trusted gateway runs the test. Set `OPENSCP_ADMIN_CHECK_URL` to the gateway's internal HTTPS endpoint `/internal/v1/catalog/check`. Set the same random `OPENSCP_ADMIN_CHECK_SERVICE_TOKEN` on Admin API and Web Server, using at least 43 base64url characters. Use a distinct value for `OPENSCP_ADMIN_SERVICE_TOKEN`. The gateway must validate the `X-OpenSCP-Service-Token` service header and the user's `Authorization: Bearer …` token with both catalog roles. Enable gateway certificate validation on Admin API. The operation returns `503` if the endpoint and token are absent.

Admin API sends the validated profile and decrypted credential record to the gateway for the duration of the request. Exclude the request body, service header, and user token from logs and traces throughout the request path. The gateway opens a short session limited by `maxDurationMs` and closes it immediately after testing. The HTTP 200 response contains either `{"ok":true}` or `{"ok":false,"code":"…"}`. OpenAPI lists the accepted codes. Admin milestone 6 tested the exchange with a mock gateway. Milestone 8 also tests the gateway against a real server.

## Catalog access

In **Assignments** (**Назначения**), select a folder or connection. Copy a user or group's external ID from **Users and groups**. Grant **Read** (**Чтение**), **Edit** (**Редактирование**), or **Delete** (**Удаление**) access. The validity period includes the start time and excludes the end time. The form shows times in the browser's time zone.

Read access determines whether a folder or profile is visible. It also lets a user open an enabled connection. Editing and deleting require both read access and the `catalog-admin` role. Effective permissions show active direct and group assignments. You can disable inheritance on a profile in a folder. A user sees a new entry once it has a read assignment or inherits an active one.

After migration 004, operators can inspect the previous assignments in `openscp_admin.assignments_archive`. Review them and grant the required permissions in Admin. Migration 004 creates a new active `assignments` table. Grant the API role access to that table again.

## Web Server integration

Add the `openscp-admin-api` audience to the Web OIDC client's access token. List its client ID in `OPENSCP_ADMIN_WEB_CLIENT_IDS` on Admin API. Use `OPENSCP_ADMIN_AUTHORIZED_CLIENT_IDS` separately for Admin UI and Swagger.

Set the same random `OPENSCP_ADMIN_SERVICE_TOKEN` on Web Server and Admin API. You can generate it with the key command above. On Web Server, set `OPENSCP_ADMIN_URL` to the HTTPS address of Admin API. Accept internal Admin API calls over a secured channel, limit access to the service network, and configure the gateway to trust the Admin API certificate. Requests to internal endpoints authenticate both the user and the gateway.

The gateway returns authorized entries through `GET /api/web/enterprise/catalog`. The first `POST /api/web/enterprise/connect` request sends the connection ID. If the profile needs user credentials, Web Server returns the required input mode and a settings marker. On form submission and reconnection, the gateway verifies access and settings again. It uses the form credentials to sign in to the specified server and keeps them out of Admin API requests. Configure deployment egress rules for corporate destination networks. The gateway blocks loopback, link-local, and infrastructure metadata addresses. File operations depend on the remote account, protocol, and server capabilities. The corporate catalog is available in Web, where you can also import local Desktop profiles.

## Docker Compose setups

### Ready-to-run demo

[compose.demo.yaml](../../compose.demo.yaml) starts OpenSCP Enterprise with test data. The basic setup runs without a `.env` file.

```sh
docker compose -f compose.demo.yaml up -d --wait
docker compose -f compose.demo.yaml cp gateway:/demo-ca/ca.crt ../openscp-demo-ca.crt
```

On first startup, Compose imports the `openscp-demo` realm into Keycloak, applies PostgreSQL migrations, and creates a folder, an SFTP connection, saved credentials, and access assignments. Add the copied demo certificate to the test browser's or system's trusted certificate authorities.

| Interface        | Address                                                                | Username              | Password                |
| ---------------- | ---------------------------------------------------------------------- | --------------------- | ----------------------- |
| OpenSCP Web      | [openscp.localhost:8787](https://openscp.localhost:8787/)              | `demo-user`           | `demo-user`             |
| OpenSCP Admin    | [admin.localhost:8787](https://admin.localhost:8787/)                  | `demo-admin`          | `demo-admin`            |
| Keycloak console | [openscp.localhost:8787/admin/](https://openscp.localhost:8787/admin/) | `demo-keycloak-admin` | `openscp-demo-keycloak` |

In Web, open the corporate library and choose **Демонстрационное хранилище** → **Демо SFTP**. The gateway reaches the test server inside Docker. The `/files` folder contains `README.txt` and a directory for uploads. In Admin, open the same connection in **Catalog and access** (**Каталог и доступ**) to view direct and inherited assignments.

nginx publishes a single HTTPS port on loopback. PostgreSQL, SFTP, and the internal APIs stay inside Docker without published host ports. The demo uses publicly documented test passwords and is intended for local use.

Compose builds the applications from the current checkout and builds nginx and SFTP from the [demo files](../../deploy/demo). It pulls PostgreSQL and Keycloak from Docker Hub. To use application images already built locally, set `OPENSCP_DEMO_WEB_IMAGE`, `OPENSCP_DEMO_ADMIN_IMAGE`, and `OPENSCP_DEMO_ADMIN_UI_IMAGE` to their image names, then start the demo with `up -d --wait --no-build --pull never`. This mode also requires existing nginx and SFTP images for the current project.

Set `DEMO_PORT` before the first start to use a different port. Port `9443` is reserved for communication between services. If you have data from a previous demo configured by hand, start this setup with a new project name using `-p` and a free port. Normal restarts preserve Keycloak settings, the catalog, and SFTP files.

### Development with your own configuration

[compose.dev.yaml](../../compose.dev.yaml) builds Web, Admin API, and Admin UI locally. Copy [.env.example](../../.env.example) to `.env` and set the variables and image tags. The following sections describe how to configure this project manually.

## PostgreSQL and migrations

Start PostgreSQL and Keycloak first so you can prepare the realm and apply migrations before starting the applications.

```sh
docker compose -f compose.dev.yaml up -d pg kk
```

In a dedicated database, create a migration owner role and a separate API user. The example uses `psql` and the database name from the template.

```sql
CREATE ROLE openscp_migrator LOGIN;
CREATE ROLE openscp_runtime LOGIN;
GRANT CONNECT, CREATE ON DATABASE openscp_admin TO openscp_migrator;
GRANT CONNECT ON DATABASE openscp_admin TO openscp_runtime;
```

Set passwords with `\password openscp_migrator` and `\password openscp_runtime`. Set the migration connection string in `OPENSCP_ADMIN_MIGRATION_DATABASE_URL` for the current process and run the migrations. Save the API user's connection string in `OPENSCP_ADMIN_DATABASE_URL` in the local `.env`. Use `pg` as the PostgreSQL hostname in container connection strings.

```sh
docker compose -f compose.dev.yaml run --rm -e OPENSCP_ADMIN_MIGRATION_DATABASE_URL admin migrate
```

After migration, grant permissions to the API user as the schema owner. Allow writes only to the corporate catalog and active assignment tables.

```sql
GRANT USAGE ON SCHEMA openscp_admin TO openscp_runtime;
GRANT SELECT ON openscp_admin.schema_migrations, openscp_admin.folders,
  openscp_admin.connections, openscp_admin.credentials, openscp_admin.assignments,
  openscp_admin.configuration TO openscp_runtime;
GRANT INSERT, UPDATE, DELETE ON openscp_admin.folders, openscp_admin.connections,
  openscp_admin.credentials, openscp_admin.assignments TO openscp_runtime;
```

The migrator applies new versions in a single transaction under a lock and verifies the checksums of applied versions. If a migration fails, it rolls back the changes. Check the schema owner, permissions, database availability, and `openscp_admin.schema_migrations` history. Then retry with the same build. Back up the database before upgrading. To roll back to an incompatible version, restore its backup into a separate database and switch the application to it after verification.

Migration 003 keeps profiles in their folders and removes folder nesting. Duplicate folder names in previously separate branches cause the migration to roll back. As the owner, run `SELECT name, count(*) FROM openscp_admin.folders GROUP BY name HAVING count(*) > 1`, rename duplicates, and rerun the migration. For incomplete profiles from previous versions, fill in server settings and select a credential mode. Migration 007 adds user-provided credentials and preserves existing links to reusable credential records.

## Start Admin

Set `OPENSCP_ADMIN_ISSUER` to the full realm HTTPS URL and `OPENSCP_ADMIN_UI_PUBLIC_URL` to the public UI HTTPS URL. Specify the origin alone or include the path configured in `OPENSCP_ADMIN_UI_PATH_BASE`. If you use a different client ID or a confidential client, set `OPENSCP_ADMIN_UI_CLIENT_ID` and, if required, `OPENSCP_ADMIN_UI_CLIENT_SECRET`. The reverse proxy must preserve the public `Host` and browser `Origin` headers and disable response caching. Include the prefix in Keycloak sign-in and sign-out URLs when using a base path. [Base paths](web.md#base-paths)

After configuring Keycloak and the applications and applying migrations, start the full development project.

```sh
docker compose -f compose.dev.yaml up -d
```

By default, Admin UI forwards requests to `http://admin:8080` on a separate Compose network. For a remote deployment, set the API's HTTPS address in `OPENSCP_ADMIN_API_URL`. The default host ports are `8792` for Admin UI and `8791` for Admin API. Both bind to loopback. You can also build and run the services separately with `pnpm run build:admin-api`, `pnpm run build:admin-ui`, `pnpm run start:admin-api`, and `pnpm run start:admin-ui`. When running them on the same host, assign different ports with `OPENSCP_ADMIN_API_LISTEN_PORT` and `OPENSCP_ADMIN_UI_LISTEN_PORT`.

`GET /health/live` checks whether the process is running. On Admin API, `GET /health/ready` returns `503` if the database is unavailable, the schema is out of date, or the API role cannot read it. Admin UI readiness checks the API's readiness.

## Swagger and direct API requests

Open [Swagger UI on the local Admin API](http://127.0.0.1:8791/docs/). Select **Authorize**, paste the Keycloak access token without the `Bearer` prefix, and select **Try it out**. Swagger inserts the `Authorization: Bearer …` header and keeps the token in the page's memory. You can send the same header directly from an HTTP client. A request without a token returns `401`. A token without the required role results in `403`. The token must have been issued to a trusted OIDC client with the `openscp-admin-api` audience.

The [OpenAPI contract](../../src/admin-api/openapi.json) is available at `GET /openapi.json`. Admin endpoints are under `/api/v1/admin/`, the user catalog is under `/api/v1/me/`, and trusted gateway endpoints are under `/internal/v1/`. Use an Admin user token for direct administrative requests.

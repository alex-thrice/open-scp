# Operate OpenSCP Enterprise

[Русский](enterprise-ops.ru.md)

## Choose a Web deployment mode

| Mode                         | Configuration                                                                                                                               | Behavior                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Standalone Web               | Leave the Enterprise variables unset. Bind the Web HTTP port to loopback.                                                                   | Personal connections without sign-in. Web runs on its own.                                                                       |
| Web with Keycloak            | Set the OIDC options, a public HTTPS URL, and a persistent `OPENSCP_WEB_STORAGE_SECRET`.                                                    | Sign-in is required. Each account can use personal profiles and import profiles from Desktop.                                    |
| Web with a corporate catalog | Set the Keycloak options and the Admin API URL in `OPENSCP_ADMIN_URL`. Web and Admin API share the protected `OPENSCP_ADMIN_SERVICE_TOKEN`. | Users can access personal connections and the Admin catalog. The gateway checks access before opening a corporate profile by ID. |

If Enterprise configuration is incomplete, fix the variable reported in the diagnostic and restart Web. The [Web guide](web.md#web-with-keycloak) covers the requirements for sign-in and local imports. The [Admin guide](admin.md#keycloak) covers realm setup, the token audience, roles, and the Admin API.

For development, [compose.dev.yaml](../../compose.dev.yaml) builds application images from your checkout. Start `pg kk` first, configure Keycloak, and then [apply migrations and grant SQL permissions](admin.md#postgresql-and-migrations). The [ready-to-run demo](admin.md#ready-to-run-demo) starts the applications and loads test data automatically.

For Kubernetes, use the [Helm chart](helm.md) for Web, Admin API, and Admin UI. Connect external Keycloak and PostgreSQL services, prepare TLS, and apply the migrations as described in the installation guide.

## TLS, networking, and secrets

- Serve Web, Admin UI, and Keycloak over HTTPS with certificates trusted by both browsers and services. The proxy must preserve the public `Host` and the browser's `Origin`. Keep internal HTTP ports on loopback or a private network.
- Give the trusted gateway HTTPS access to Admin API and restrict it to approved corporate destinations. Use a secure, trusted channel for internal routes and allow inbound access to those routes from the service network only. Restrict outbound access to internal service networks and infrastructure metadata. [Example egress restrictions](web-egress.example.yaml)
- Store `OPENSCP_ADMIN_SECRET_KEYS` and the active key selection separately from PostgreSQL. Protect `OPENSCP_WEB_STORAGE_SECRET`, OIDC secrets, and service tokens as well. Use separate tokens for connection checks and the corporate gateway. Rotating the gateway token across the services changes the identifiers for profiles that use user-supplied credentials. Web will prompt for missing credentials the next time a user connects. Follow the [Admin guide](admin.md#credential-storage) for rotation.
- Exclude authorization headers, secrets, and internal request bodies from proxy, application, and monitoring logs and traces. Use the `audit-reader` role to grant access to event history.

## PostgreSQL permissions

Use separate PostgreSQL roles for the migration owner and the Admin API process. Apply the migrations and grant the [base catalog permissions](admin.md#postgresql-and-migrations) first. For migrations 005 and 006, also grant the API runtime role the following permissions.

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON openscp_admin.enterprise_sessions TO openscp_runtime;
GRANT SELECT, INSERT ON openscp_admin.access_audit_events,
  openscp_admin.file_audit_policies TO openscp_runtime;
GRANT SELECT, INSERT, DELETE ON openscp_admin.file_audit_events TO openscp_runtime;
GRANT SELECT, UPDATE ON openscp_admin.file_audit_retention TO openscp_runtime;
GRANT UPDATE (revision) ON openscp_admin.configuration TO openscp_runtime;
```

The operator retains control of the `openscp_admin.assignments_archive` archive. API readiness depends on access to the active schema and on migration checksums.

## Backup and restore

Keep a consistent PostgreSQL backup and store the keys that encrypt its records separately in protected storage. Keep the matching backup and key sets by date and test restoration with an old key after rotating it. Back up the secret for Web's local storage partitions separately. Personal data stays in the browser.

These commands use sh. Set `BACKUP_FILE` to an absolute path in a protected directory outside the repository. Substitute your Compose file and database name.

```sh
DUMP_PATH=$(docker compose -f compose.dev.yaml exec -T pg mktemp /tmp/openscp-admin.XXXXXX)
docker compose -f compose.dev.yaml exec -T pg pg_dump -U postgres -Fc -d openscp_admin -f "$DUMP_PATH"
docker compose -f compose.dev.yaml cp "pg:$DUMP_PATH" "$BACKUP_FILE"
docker compose -f compose.dev.yaml exec -T pg rm -f "$DUMP_PATH"
```

Restore into a new empty database in an isolated environment. Create the migration and API runtime roles first. This example uses `openscp_migrator` to own the restored objects.

```sh
docker compose -f compose.dev.yaml exec -T pg createdb -U postgres -O openscp_migrator openscp_admin_restore
DUMP_PATH=$(docker compose -f compose.dev.yaml exec -T pg mktemp /tmp/openscp-admin.XXXXXX)
docker compose -f compose.dev.yaml cp "$BACKUP_FILE" "pg:$DUMP_PATH"
docker compose -f compose.dev.yaml exec -T pg pg_restore -U postgres --role=openscp_migrator --no-owner --no-acl --exit-on-error -d openscp_admin_restore "$DUMP_PATH"
docker compose -f compose.dev.yaml exec -T pg rm -f "$DUMP_PATH"
```

Point the migrator at the restored database, verify its migration history, and reapply the runtime grants. Configure Admin API with the restored set of keys. Compare the catalogs and assignments, open a known corporate connection, and verify that the credentials decrypt before switching traffic. To roll back to an incompatible version, restore matching backups of that version's schema, data, and keys.

## Monitoring and troubleshooting

[Server logs](backend-logging.md) describes how to view and export JSON records and send them to a logging backend.

[Admin monitoring](admin-monitoring.md) covers the Grafana dashboard, Prometheus setup, Admin API and Admin UI metrics, container health checks, and Kubernetes probes.

| Symptom                                | What to check                                                                                                                                                                                                                                                           |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin API is unready                   | Check `GET /health/live`, then `GET /health/ready`. If readiness returns `503`, check PostgreSQL connectivity, migration history, and the runtime role's SQL permissions. Also check Admin UI readiness.                                                                |
| New corporate connections fail to open | Check Keycloak, the token audience, certificate trust, Admin API and gateway availability, the profile's enabled state, read assignments, and the record's encryption key.                                                                                              |
| Access renewal stops arriving          | The gateway closes the corporate session, terminal, and transfers when its local authorization expires. Compare the observed timing with the 60-second limit. In Admin history, an expired session with no closure timestamp means the gateway did not confirm closure. |
| File audit events go missing           | Compare the active and applied revisions in Admin and check delivery status and the dropped-event counter. If delivery fails, check Admin API availability and retention. Keep paths and contents out of alerts.                                                        |

To revoke access manually, request closure in Admin and look for the actual closure timestamp. For role- or group-based revocation, remove the last grant that provides read access and check that the session, terminal, and transfers close and that existing tickets stop working. Open a new session after restarting the gateway. Use the access audit log for sign-ins, access events, and administrative changes. A separate policy controls file audit history, which is off by default. A remote move performed through a rename is logged when the directory changes. Moves between panes record the transfers and deletions that actually complete on corporate connections. Enable both actions in the policy to monitor those moves.

## Disable the corporate catalog

Stop granting new access and end active corporate sessions through Admin. Remove `OPENSCP_ADMIN_URL` and the integration service tokens `OPENSCP_ADMIN_SERVICE_TOKEN` and `OPENSCP_ADMIN_CHECK_SERVICE_TOKEN` from Web. Keep the Keycloak and HTTPS settings and the existing Web storage secret. After restarting, verify that Web still requires sign-in and that users can access their local profiles. Revoke the integration tokens on the Admin side. To switch to standalone Web, first remove the public proxy route. Then remove the sign-in settings and the public URL and verify that Web is accessible only through loopback.

## Pre-pilot verification

For a reproducible check, install Node.js, the project's pnpm version, Docker with Linux containers and Compose, OpenSSL, and Chrome. On Windows, the runner can also find OpenSSL from Git for Windows. Free loopback ports `8790` and `8792` for the test applications. The runner picks an available port for Keycloak. Install dependencies and run the test from the repository root.

```sh
pnpm install --frozen-lockfile
node scripts/test-enterprise.mjs
```

The [test runner](../../scripts/test-enterprise.mjs) builds Web, Admin API, and Admin UI, creates temporary certificates and test secrets, and starts isolated Keycloak and PostgreSQL services. It then runs the PostgreSQL integration tests, verifies restoration from a backup, and runs browser scenarios for Web with Keycloak alone and with the corporate catalog. On exit, it cleans up only the resources of its own test project.

Before starting the pilot, verify all three Web modes, sign in as two users with different assignments, and test access to a known SFTP profile. Confirm that local imports are isolated between users, revoke read access during an active transfer, and verify that the file audit contains no personal data with the policy both enabled and disabled. Record the build version, sign-in and session startup times, time to revoke access, behavior during failures, and queue metrics. Repeat the restore in a separate environment. Record the load you actually tested and the operating limits, including available corporate protocols, standalone Desktop operation, and Desktop profile import compatibility with Web.

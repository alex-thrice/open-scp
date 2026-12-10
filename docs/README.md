# Documentation

[Русский](README.ru.md) · [Overview and downloads](../README.md)

## Using OpenSCP

- [Getting started](user/getting-started.md)
- [Install rclone and choose an SSH client](user/getting-started.md#additional-tools)
- [Files, tabs and keyboard shortcuts](user/commander.md)
- [Installation, updates and platform notes](user/platforms.md)

## Connection guides

- [SCP over SSH](user/scp.md)
- [Mail.ru Cloud](user/mailru.md)
- [Yandex Disk](user/yandex.md)
- [Google Drive with rclone](user/google.md)
- [iCloud Drive with rclone](user/icloud.md) — experimental

The cloud guides assume that you already have a service account. They describe
sign-in, permission approval and application settings. Google Drive requires a
Google remote configured in external rclone with your own OAuth client. Google
and iCloud connections are listed separately; each account can use its own remote.

## Web and Enterprise

OpenSCP Web supports personal connections and Desktop profile import. Enterprise
adds Keycloak sign-in, a managed catalog, session management and optional corporate
file auditing. The following guides are in Russian.

- [Web setup and personal connections](user/web.ru.md)
- [Admin, permissions and Docker Compose](user/admin.ru.md)
- [Kubernetes deployment with Helm](user/helm.ru.md)
- [Admin monitoring, health checks and Grafana](user/admin-monitoring.ru.md)
- [Enterprise operations, backups and recovery](user/enterprise-ops.ru.md)

## Development and maintenance

- [Build from source and development commands](development.md)
- [Provider architecture](architecture/provider-semantics.md) — Russian
- [Architecture decisions](adr)
- [Integration tests](testing/integration.md) — Russian
- Maintainer setup (Russian): [Google](development/google-oauth.md),
  [Yandex](development/yandex-oauth.md), [advanced rclone configuration](development/icloud-rclone.md)
- Acceptance checklists (Russian): [Mail.ru](testing/mailru.md), [iCloud](testing/icloud.md)
- [Packaging and releases](release/packaging.md) — Russian
- [Documentation and media workflow](documentation.md) — Russian

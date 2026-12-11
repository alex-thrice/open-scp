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
file auditing.

- [Web setup and personal connections](user/web.md)
- [Admin, permissions and Docker Compose](user/admin.md)
- [Kubernetes deployment with Helm](user/helm.md)
- [Admin monitoring, health checks and Grafana](user/admin-monitoring.md)
- [Backend logs](user/backend-logging.md)
- [Enterprise operations, backups and recovery](user/enterprise-ops.md)

## Development and maintenance

- [Build from source and development commands](development.md)
- [Provider architecture](architecture/provider-semantics.en.md)
- [Architecture decisions](adr/README.md)
- [Integration tests](testing/integration.en.md) and [installed package tests](testing/packaging.en.md)
- Maintainer guides for [Google](development/google-oauth.en.md),
  [Yandex](development/yandex-oauth.en.md), and [advanced rclone configuration](development/icloud-rclone.en.md)
- Acceptance checklists for [Mail.ru](testing/mailru.en.md) and [iCloud](testing/icloud.en.md)
- [Packaging and releases](release/packaging.en.md)
- [Docker Hub repository descriptions](release/docker-hub.en.md)
- [Documentation and media workflow](documentation.en.md)

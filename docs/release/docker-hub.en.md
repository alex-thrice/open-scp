# Docker Hub repository descriptions

[Русский](docker-hub.md)

Each section contains the short description and the Markdown for the repository's Overview field.

## alexthrice/openscp-web

### Short description

```text
Two-pane file manager for local folders, SFTP, SCP, FTP, WebDAV, and S3 in your browser.
```

### Overview

````markdown
# OpenSCP Web

OpenSCP Web is a two-pane file manager for local folders and remote servers. Browse and transfer files over SFTP, SCP, FTP, WebDAV, and S3. Save personal connection profiles in your browser or import them from OpenSCP Desktop.

## Run locally

Use Docker with Linux containers. This example uses the `1.1.0` image for `linux/amd64`.

```sh
docker run -d --rm --name openscp-web -p 127.0.0.1:8787:8080 alexthrice/openscp-web:1.1.0
```

Open [http://127.0.0.1:8787/](http://127.0.0.1:8787/) in desktop Chrome or Edge. Choose **This computer** to open a local folder or **Connections** to select a server profile. The container needs network access to the remote servers you use. This standalone setup opens without sign-in, so keep the port bound to loopback.

For a shared deployment, use Keycloak for sign-in. Add Admin API and Admin UI to manage a corporate catalog and make approved connections available to users and groups.

- [Web setup and browser usage](https://github.com/alex-thrice/open-scp/blob/master/docs/user/web.md)
- [Enterprise deployment modes and setup](https://github.com/alex-thrice/open-scp/blob/master/docs/user/enterprise-ops.md)
- [Source code](https://github.com/alex-thrice/open-scp) · [MIT license](https://github.com/alex-thrice/open-scp/blob/master/LICENSE)
````

## alexthrice/openscp-admin

### Short description

```text
OpenSCP Enterprise API for the connection catalog, credentials, permissions, and audit.
```

### Overview

````markdown
# OpenSCP Admin API

Admin API stores the OpenSCP Enterprise catalog in PostgreSQL. It manages corporate connection profiles, reusable credentials, and permissions for Keycloak users and groups. It provides the authorized catalog to OpenSCP Web, which opens remote file sessions. Operators with the `audit-reader` role can access audit events.

## Deploy with Enterprise

```sh
docker pull alexthrice/openscp-admin:1.1.0
```

Set up PostgreSQL and apply the Admin migrations. Configure Keycloak with the `openscp-admin-api` token audience and the required client roles. Keep Admin API on the service network and use a trusted HTTPS endpoint for the Web gateway. Configure the Web gateway and API with the same service token.

Use `alexthrice/openscp-admin-ui` for browser-based administration and `alexthrice/openscp-web` for the end-user file workspace. The `1.1.0` image targets `linux/amd64`.

- [Admin setup, Keycloak roles, and database migrations](https://github.com/alex-thrice/open-scp/blob/master/docs/user/admin.md)
- [Enterprise architecture and deployment](https://github.com/alex-thrice/open-scp/blob/master/docs/user/enterprise-ops.md)
- [OpenAPI contract](https://github.com/alex-thrice/open-scp/blob/master/src/admin-api/openapi.json) · [MIT license](https://github.com/alex-thrice/open-scp/blob/master/LICENSE)
````

## alexthrice/openscp-admin-ui

### Short description

```text
OpenSCP Enterprise admin console for the connection catalog and user and group access.
```

### Overview

````markdown
# OpenSCP Admin UI

Admin UI is the browser console for OpenSCP Enterprise administrators. Use it to organize corporate folders and connections, manage reusable credentials, and assign access to Keycloak users and groups. The console sends requests through its own server to Admin API.

## Deploy with Enterprise

```sh
docker pull alexthrice/openscp-admin-ui:1.1.0
```

Deploy Admin UI with `alexthrice/openscp-admin`, Keycloak, and PostgreSQL. Set `OPENSCP_ADMIN_API_URL` to the API address and `OPENSCP_ADMIN_UI_PUBLIC_URL` to the public HTTPS URL of the console. Register the UI's `/auth/callback` sign-in URL and `/auth/signed-out` sign-out URL in Keycloak. Assign Admin roles to your operators.

Use `alexthrice/openscp-web` for the file workspace where users open approved connections. The `1.1.0` image targets `linux/amd64`.

- [Admin setup and sign-in configuration](https://github.com/alex-thrice/open-scp/blob/master/docs/user/admin.md)
- [Enterprise architecture and deployment](https://github.com/alex-thrice/open-scp/blob/master/docs/user/enterprise-ops.md)
- [Source code](https://github.com/alex-thrice/open-scp) · [MIT license](https://github.com/alex-thrice/open-scp/blob/master/LICENSE)
````

# OpenSCP in the browser with Docker

[Русский](web.ru.md)

This local setup is intended for a single user. You need Docker with Linux containers and the desktop version of Chrome or Edge. The web interface opens without sign-in, so publish the port only on `127.0.0.1`. The container connects to remote servers and needs a network route to each one.

For an enterprise deployment of Web and Admin on Kubernetes with external Keycloak and PostgreSQL, see the [Helm guide](helm.md).

## Start OpenSCP

Run the published `linux/amd64` image. Choose a version from [Docker Hub](https://hub.docker.com/r/alexthrice/openscp-web/tags), such as `1.1.0`.

```sh
docker run -d --name openscp-web -p 127.0.0.1:8787:8080 alexthrice/openscp-web:1.1.0
```

To build from source instead, run these commands from the project root.

```sh
docker build -f Dockerfile.web -t openscp-web:local .
docker run -d --name openscp-web -p 127.0.0.1:8787:8080 openscp-web:local
```

Open [OpenSCP built from the current source](http://127.0.0.1:8787/web/). Image `1.1.0` uses the [root URL](http://127.0.0.1:8787/). Use `docker stop openscp-web` to stop it and `docker start openscp-web` to start it again.

### Update the container

Let active transfers finish. For a published image, replace `1.1.0` with the desired version and recreate the container on the same port.

```sh
docker pull alexthrice/openscp-web:1.1.0
docker stop openscp-web
docker rm openscp-web
docker run -d --name openscp-web -p 127.0.0.1:8787:8080 alexthrice/openscp-web:1.1.0
```

To update a source build, run these commands from the project root.

```sh
docker build -f Dockerfile.web -t openscp-web:local .
docker stop openscp-web
docker rm openscp-web
docker run -d --name openscp-web -p 127.0.0.1:8787:8080 openscp-web:local
```

Reload the OpenSCP tab. The browser stores Web profiles and settings for the current origin. A different scheme, hostname or port uses a separate store. Reconnect any remote sessions after the update.

## Base paths

| Application | Default path | Environment variable         |
| ----------- | ------------ | ---------------------------- |
| Web         | `/web`       | `OPENSCP_WEB_PATH_BASE`      |
| Admin API   | `/admin`     | `OPENSCP_ADMIN_PATH_BASE`    |
| Admin UI    | `/admin-ui`  | `OPENSCP_ADMIN_UI_PATH_BASE` |

Set the path when starting the service. For example, `OPENSCP_WEB_PATH_BASE=/tools/files` serves the interface at `/tools/files/`. Set `/` to serve an application at the root. The development Compose file, demo and Helm chart use `/` for their existing separate addresses by default.

Configure nginx to forward the full path, including the prefix. For example, use `proxy_pass http://openscp-web:8080;` inside `location /web/`. Forward the public `Host`, the browser's `Origin`, and the application's CSP header.

Include the Admin API base path in `OPENSCP_ADMIN_URL` and `OPENSCP_ADMIN_API_URL`, for example `https://api.example.test/admin`. For connection checks, set `OPENSCP_ADMIN_CHECK_URL` to the full Web endpoint, for example `https://files.example.test/web/internal/v1/catalog/check`.

## Public Web without sign-in

Set `OPENSCP_PUBLIC_URL` to the external HTTPS URL. For example, use `https://files.example.test/web` with `OPENSCP_WEB_PATH_BASE=/web`. With all `OPENSCP_AUTH_*` settings unset, Web opens in guest mode. Visitors can choose a local folder and connect to their own servers. Web creates a separate session for each browser's remote operations.

The reverse proxy forwards the public `Host`, the browser's `Origin`, and the full path. The container port stays accessible only to the proxy. Personal connections go through Web and are restricted to public network addresses. To enable Keycloak sign-in, set the authentication options in the next section.

## Web with Keycloak

Web opens the file workspace after sign-in. For personal connections, Keycloak is sufficient without PostgreSQL or Admin API.

1. Register a Keycloak client with Authorization Code and PKCE S256. Allow exact sign-in and sign-out URLs that include the Web base path, for example `https://files.example.test/web/auth/callback` and `https://files.example.test/web/auth/signed-out`.
2. In your local `.env`, set `OPENSCP_AUTH_ISSUER` to the full realm URL, `OPENSCP_AUTH_CLIENT_ID` to the client ID, and `OPENSCP_PUBLIC_URL` to the public Web HTTPS URL. Specify the origin alone or include the path configured in `OPENSCP_WEB_PATH_BASE`. Set `OPENSCP_AUTH_CLIENT_SECRET` for a confidential client. Leave it unset for a public client.
3. Generate a secret once from the command line with Node.js. Save the result as `OPENSCP_WEB_STORAGE_SECRET` in your local `.env` or server-side secret store.

   ```sh
   node -p "require('node:crypto').randomBytes(32).toString('base64url')"
   ```

   Keep the same secret across restarts and back it up. Replacing it makes existing local account storage unreadable.

4. Put Web behind an HTTPS proxy. The proxy must forward the public `Host` header, preserve the browser's `Origin` header, and disable caching for pages, authentication, and API responses. Expose the internal Web HTTP port only to the proxy or on loopback. The Web container must be able to reach the configured Keycloak HTTPS URL.
5. To configure your own environment, set the [development project's](../../compose.dev.yaml) variables in `.env` using the [Admin guide](admin.md#docker-compose-setups). Add [compose.web-keycloak.yaml](../../compose.web-keycloak.yaml) to enforce the settings required by protected Web.

   ```sh
   docker compose -f compose.dev.yaml -f compose.web-keycloak.yaml up -d web
   ```

   With authentication settings in place, the base Compose file also starts Web in protected mode. Use the [ready-to-run demo](admin.md#ready-to-run-demo) to try sign-in and the corporate catalog with a prepared configuration.

Personal profiles, settings, Desktop snapshots, and the password vault stay in the current browser. Web encrypts them separately for each account. After sign-in, the browser receives the key for that account's data when it opens the workspace and holds it in memory until sign-out. Web saves personal data locally. It sends remote connection parameters and file commands to the gateway when running an operation. The server refreshes the token during workspace requests.

Anonymous data stays in standalone storage. Use JSON export and import to move it. With Keycloak enabled, select local folders and the linked Desktop file again after reloading the page or switching users. You can save a SQLite snapshot in the browser's encrypted account storage.

Personal connections block loopback, private IP addresses, infrastructure addresses, and configured Web and Keycloak hostnames. In your deployment, also restrict outbound traffic to approved addresses. Account for routes to internal services with public IP addresses and for NAT forwarding. The [example Kubernetes policy](web-egress.example.yaml) is for network plugins that support NetworkPolicy. Replace the sample ranges, Keycloak addresses, and DNS labels with values for your environment.

## Corporate connections

Select a corporate profile from an empty pane in **Connections** mode or from the **Connections** dialog. The empty pane also lists personal profiles and profiles from a Desktop snapshot. When Admin provides all credentials, Web opens the session immediately. If credentials are missing, Web prompts for a password or for both a username and password. Server settings come from the Admin catalog.

To reuse the credentials you enter, enable saving in the dialog and create or unlock the vault with a master password. Web saves the credentials after a successful server sign-in. The vault belongs to the current Web account and browser. You can remove a credential record in the vault settings. If sign-in settings change in Admin, Web prompts for the credentials again.

## Work with files

1. In an empty pane, select **This computer** → **Choose folder** and select a working folder. Allow the browser to open it. If access is read-only, select **Allow writing** or approve the prompt the first time you copy into the folder.
2. To work with a server, select **Connections** in an empty pane and find the profile. The left pane defaults to **This computer** and the right pane defaults to **Connections**. **New tab** opens an empty tab. Open sessions stay in their own tabs.
3. Select files or folders and press **F5**, use the copy button, or drag the selection to the other pane. When names conflict, you can skip an item, replace a file, merge folders, or save a copy under a new name. You can apply the choice to the whole transfer. **Move to the other panel** deletes source items after a successful copy. If you skip a file, the source folder tree stays in place.
4. The queue shows the source and destination paths, progress, and errors. After a cancellation or error, retrying starts with the first unprocessed item. Transferred files and created folders stay in place. Navigating in a pane does not change the destination of a running transfer. If the session has ended, select **Reconnect this session** in the pane header and retry the job from the queue.

| Item                   | Action                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Local file             | Click to select a file. **Ctrl**-click or **⌘**-click toggles the selection of an individual file.               |
| Local or remote folder | Double-click or press **Enter** to open the folder in the pane.                                                  |
| Remote file            | Double-click or press **Enter** to download the file in Chrome or Edge. The browser determines where to save it. |

To locate a downloaded file on disk, open the browser's download list and choose **Show in folder**. Use **F5** to save a file directly to the local folder open in the other pane.

**F6** switches panes. The local path `/` represents the root of the folder you selected in the browser. The file and folder context menu offers copy, rename, and delete. The available commands depend on permissions and the selected panes.

## Supported connections

| Type         | Connection requirements                                                                                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SFTP and SCP | Username and password. On first connection, verify the SSH fingerprint with the server administrator.                                                                                                                       |
| FTP          | Username and password. FTP sends them and the data without encryption. If a name conflicts, choose a new name or skip the file.                                                                                             |
| WebDAV       | URL, username, and an app password if the server requires one. The gateway validates HTTPS.                                                                                                                                 |
| S3           | Region and, if needed, an endpoint, bucket, and starting prefix. Sign-in requires an access key ID and secret access key. Temporary keys also require a session token. S3-compatible servers may require path-style access. |

Edit saved profiles in **Connections**. You can enter credentials each time or save them in the browser's password vault. Google Drive, iCloud, Mail.ru Cloud, and Yandex Disk are available in Desktop. Web skips them on import.

## Connect an existing OpenSCP Desktop installation

You can import connections with your current Desktop installation and without Node.js or a home directory mount in Docker. The two connection sources are independent.

**Open a saved connection.** Select **Connections** in an empty pane to see the profile groups. Search by part of the name, address, or username and select **Connect** on the row. Double-clicking a row or pressing **Enter** opens the same dialog. Select a pane and then open **Connections** to add a server session or disconnect the current one. **Disconnect** applies to the selected pane. **Disconnect Desktop** removes the link to the Desktop settings source.

The library, protocol forms, password prompts, and appearance settings use Desktop components. You can open a SQLite profile immediately or copy it to **In this browser** and edit the copy. JSON export from the library includes browser profiles only. In Settings, **Done** applies the selected appearance. **Cancel** or **Escape** closes the dialog and discards unsaved changes.

| Action                                                                       | Where to find the profiles        | Where they are stored                                                                                                   |
| ---------------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Connections → Connect Desktop → Open SQLite snapshot**                     | **Connections → OpenSCP Desktop** | The browser stores a separate snapshot of the selected settings and profiles. Select the file again to update it.       |
| **Connections → Connect Desktop → Automatic updates outside system folders** | **Connections → OpenSCP Desktop** | The original database. The browser remembers the authorized file or folder and checks it for changes.                   |
| **Connections → Import from JSON**                                           | **Connections → In this browser** | IndexedDB in the browser profile for the site address. You can edit and delete these profiles independently of Desktop. |

### Open settings.sqlite on Windows, Linux, and macOS

1. Close OpenSCP Desktop so it can finish writing to the database.
2. Open **Connections → Connect Desktop**. The dialog suggests a path based on the browser's operating system. Choose a different system if the database is on another computer or the detected platform is incorrect.
3. Select **Open SQLite snapshot**, navigate to the folder for your operating system, and select `settings.sqlite`.

| OS      | Default location and navigation                                                                                                                                                       |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows | `%APPDATA%\OpenSCP\settings.sqlite`. Paste the path into **File name**. If the dialog does not expand the variable, open `%APPDATA%\OpenSCP` in File Explorer and copy the full path. |
| Linux   | `~/.config/OpenSCP/settings.sqlite`. In GTK, use **Ctrl+L** to open the path field. If `XDG_CONFIG_HOME` is set, look for the file in `OpenSCP` inside that directory.                |
| macOS   | `~/Library/Application Support/OpenSCP/settings.sqlite`. Press **⌘⇧G** in the dialog, paste the folder path, and select the file.                                                     |

Select a profile in **Connections → OpenSCP Desktop**. To read the database again, choose **Connections → Update snapshot** and select the file again. If you cancel or an error occurs, Web keeps the previous snapshot. If the browser blocks a folder or file, try a one-time SQLite file selection or export profiles from Desktop as JSON.

A one-time file selection gives access to the selected version of the database. After page reload, language, appearance, and profile settings remain in IndexedDB. Web leaves the database and encrypted credentials on disk. If corporate policy also blocks one-time file selection, use Desktop's built-in JSON profile export.

### Automatic updates outside system folders

If the browser allows ongoing access to the settings directory, open **Connections → Connect Desktop → Automatic updates outside system folders**. Choose **Choose OpenSCP folder** or **Choose settings.sqlite** and grant read access. When selecting a single file, close Desktop first because the browser cannot see the SQLite journals.

The browser saves a reference to the file or folder and checks it for changes when you open the page or return to its tab. **Connections → Refresh Desktop** reads the database again on demand. If access has expired, select **Connections → Reconnect Desktop**. If Desktop is writing to the database, wait for the write to finish or close the desktop app and retry.

### Shared Desktop settings

Both Desktop modes show read-only profiles and use the saved language, theme, list density, and hidden-file preference. To select a language in the browser, clear **Use Desktop language**, choose a language, and select **Done**. **Use Desktop appearance** controls the theme and other display settings separately. **Connections → Disconnect Desktop** removes the snapshot or source link and restores browser preferences. Profiles saved in the browser and imported from JSON stay available. Use the browser's site settings to revoke the permission completely.

The browser reads the database locally in a separate thread with SQLite WebAssembly. Web supports OpenSCP database schemas 1–4, files up to 64 MiB, and up to 1,000 profile records. Web opens the database read-only and leaves rows in the `credentials` table unread. Desktop uses [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) to decrypt saved passwords. This service is unavailable to ordinary web pages.

### Import profiles from JSON

In the desktop app, choose **Connections → Export profiles** and save the JSON file. In the browser, choose **Connections → Import from JSON** and select the file. Web validates the standard version 1 archive against the OpenSCP schema. It skips duplicates within **In this browser**. If the same profile also appears under **OpenSCP Desktop**, the groups keep independent records.

Both import sources transfer names, groups, and connection settings for the five supported protocols. The archive and database stay on the computer. Saved Desktop credentials and trusted fingerprints stay in Desktop. SSH connections require a server password. For WebDAV profiles that usually use browser sign-in, use an app password.

### Import just language and appearance

For a one-time transfer of settings without connecting Desktop, prepare a separate JSON file with Node.js 24. On Windows, both the standard installation and the portable edition use `%APPDATA%\OpenSCP\settings.sqlite` by default. Close the desktop app and run this command in PowerShell from the project root.

```powershell
node scripts/export-web-settings.mjs "$env:TEMP\openscp-settings.json"
```

Choose **Connections → Import from JSON** and select `%TEMP%\openscp-settings.json`. If the file exists, choose a new file name when exporting. The utility opens the database read-only and writes only supported values from the `settings` table to JSON. If Desktop is connected, importing this file switches the language and appearance to the browser's preferences. The connection list stays the same.

For a custom database location, pass the database path as the first argument and the new JSON path as the second. The example uses the standard Linux directory. The standard macOS directory is `~/Library/Application Support/OpenSCP`. Quote the full file path if it contains spaces.

```sh
node scripts/export-web-settings.mjs ~/.config/OpenSCP/settings.sqlite ./openscp-settings.json
```

## Browser settings

- **Appearance** controls the theme, language, list density, and display of hidden files. You can inherit the language and appearance from Desktop independently.
- **Workspace** controls tab and last-folder restoration and close confirmation. With **Remember tabs and paths** enabled, Web restores remote tabs with their names and paths. Select **Reconnect this session** to open the saved folder. With remembering disabled, a local pane opens at the root of the last folder you selected.
- **Keyboard shortcuts** lets you reassign the copy, navigation, and tab shortcuts. Chrome and Edge may intercept their own shortcuts. Web defaults to **Shift+F7** to open a tab and **Shift+F8** to close it.
- **Passwords** manages the browser's encrypted vault.
- **Transfers** controls the default action for name conflicts and the number of concurrent SFTP blocks. **Defaults** restores 64 upload blocks and 32 download blocks. SFTP limits take effect on the next connection. If the protocol cannot replace a file safely, the queue asks you to choose another action.

## Passwords and the master password

1. Open **Settings → Passwords** and create a master password. Use a unique passphrase of at least 12 characters.
2. Open a saved profile from the browser library or Desktop source. Enter the server password and select **Save password**. For S3, you can save the access key and session token. The record appears after a successful sign-in.
3. On the next connection, confirm that you want to use the saved credentials. If the SSH fingerprint matches the trusted key, the browser immediately offers **Connect**. If the server key has changed, Web blocks sign-in until you verify the new key.
4. After a reload, the first connection automatically prompts for the master password. The vault stays unlocked until you close the page or lock it manually. You can choose a one-time sign-in at the prompt. In **Settings → Passwords**, you can lock the vault or remove a record.

The vault works in Chrome and Edge on Windows, macOS, and Linux when Web Crypto and IndexedDB are available. Web encrypts passwords before writing them to IndexedDB. The master password and decryption key stay in browser memory and out of requests to the gateway. When you explicitly connect, the gateway receives only the login details for the selected server. JSON exports and SQLite snapshots exclude the Web vault records. If you lose the master password, resetting the vault deletes saved login details. Account and connection settings stay in the library.

## Trusted SSH keys

On the first SFTP or SCP connection to a server, verify the fingerprint with the server administrator and select **Trust this key and connect**. The browser remembers the fingerprint for the address and port even if the server rejects the password. SFTP and SCP share the record for the same address and port.

If the server key changes, OpenSCP shows the trusted and received fingerprints and stops the connection. Verify the new fingerprint through a trusted channel, open **Settings → SSH keys**, revoke trust in the old key, and reconnect. Web stores trusted keys separately from profiles and passwords. Desktop and JSON imports exclude them.

## SFTP terminal

With an active SFTP connection, select **Open terminal** in the pane header. This opens an interactive SSH terminal on the same connection. The server must allow an interactive shell and pseudo-terminal. On a compatible Unix server, the terminal opens in the current SFTP pane folder. If the server cannot start in a specified directory or the shell cannot access the folder, the terminal opens in the server's default directory. Closing the terminal ends the shell and leaves the file pane connected.

## Saved data and limitations

- Settings, profiles, tabs, and paths stay in IndexedDB in the current browser profile. Active SSH sessions and session IDs are temporary. When OpenSCP starts again, it checks folder permission and asks you to confirm access if needed. Clearing site data removes these settings.
- The browser copies files between local folders. Remote transfers go through the container. A transfer between two remote sessions moves the file over the network between the servers and the gateway. A session closes after 15 minutes of inactivity.
- Keep the browser tab open until transfers finish. The queue and remote sessions last until the page closes. A retry restarts the current file from the beginning. Desktop supports external editors, SSH-agent sign-in, and private keys.
- To write to a local folder, select a working directory and approve the browser prompt. Chrome and Edge may restrict access to system folders.

## Developer checks

Install Node.js 24, the project dependencies, and desktop Chrome. With OpenSCP running on port 8787, run the local file check from the project root.

```sh
node tests/browser/local-selection.mjs 8787
```

Add `--edge` to use Microsoft Edge. The script supplies a temporary on-disk folder handle through the Chrome DevTools Protocol and tests file selection, navigation, and the context menu. This check needs a running OpenSCP instance.

`node tests/browser/settings.mjs 8787` checks Web settings. `node tests/browser/desktop-source.mjs 8787` creates a temporary database and checks settings refresh, separate profile groups, local SQLite reads, and preservation of JSON profiles after disconnecting Desktop.

`node tests/browser/profile-connect.mjs 8787` starts temporary SFTP servers with random passwords for the test. It checks connecting from JSON and SQLite profiles, the SSH fingerprint, and access to files in the initial directory. The container must be able to reach `host.docker.internal`.

### Checks with test servers

The five-protocol matrix requires Docker Compose, `ssh-keygen`, OpenSSL, and container access to `host.docker.internal`. `pnpm fixtures:up` creates a test SSH key, starts OpenSSH, FTP, and MinIO, and seeds MinIO with test data.

```powershell
pnpm fixtures:up
node tests/fixtures/web-gateway-tls.mjs
```

Wait for TLS to start on ports 29443 and 29444 and leave the process running. In a second PowerShell window, build the image and start the test container. The certificate is mounted only in the test instance.

```powershell
docker build -f Dockerfile.web -t openscp-web:check .
$openscpTestCert = (Resolve-Path tests/fixtures/runtime/web-gateway-ca.pem).Path
docker run --rm -d --name openscp-web-check -p 127.0.0.1:8789:8080 --mount "type=bind,source=$openscpTestCert,target=/tmp/web-gateway-ca.pem,readonly" -e NODE_EXTRA_CA_CERTS=/tmp/web-gateway-ca.pem openscp-web:check
node tests/browser/protocol-transfer.mjs 8789
node tests/browser/session-transfer.mjs 8789
node tests/browser/tree-transfer.mjs 8789
node tests/browser/terminal.mjs 8789
node tests/browser/vault.mjs 8789
```

`tree-transfer.mjs` reads files from disk and verifies copying into isolated browser storage and downloading an individual file to disk. Add `--edge` to use Microsoft Edge. With `--native`, the script opens a browser window. Select the temporary folders identified in the console and allow writes to verify copying directly into them.

After testing, stop the `openscp-web-check` container with `docker stop openscp-web-check`, stop the TLS process with **Ctrl+C**, and run `pnpm fixtures:down` to stop the test services you created.

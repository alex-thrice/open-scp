# OpenSCP

**Your files, servers and cloud storage in two panels.**

[Download](https://github.com/alex-thrice/open-scp/releases/latest) ·
[Website](https://openscp.made-in-krim.ru/) ·
[Getting started](docs/user/getting-started.md) ·
[Русский](README.ru.md)

OpenSCP is a free, open-source desktop file manager for **Windows, macOS and Linux**.
Open a folder or connection in each panel, select files and copy them to the other
side. Keep several connections open in tabs and follow transfers in one queue.

![OpenSCP copying a demo project between two local folders](docs/images/workspace.png)

_Actual application window with synthetic demo files and a separate profile._

## What you can do

- Browse local folders, SFTP, SCP and FTP servers, S3-compatible storage and cloud drives.
- Upload, download and copy between connected sources through your computer.
- Create folders, rename files, handle overwrite conflicts and follow transfer progress.
- Organize saved connections into folders and find them by name.
- Work with keyboard shortcuts, drag and drop, and independent workspace tabs.
- Choose a light, dark or system theme and switch between English and Russian.

OpenSCP is under active development. Available operations depend on the connection
and the permissions of your account.

## Download and install

Get a package from the [latest release](https://github.com/alex-thrice/open-scp/releases/latest).
No development tools are needed to use OpenSCP.

| Your computer          | Package to choose                                            |
| ---------------------- | ------------------------------------------------------------ |
| Windows x64            | Setup `.exe`, or portable `.exe` to run without installation |
| Linux x64              | `.deb` for Debian/Ubuntu-based systems, or `.AppImage`       |
| macOS on Apple Silicon | `.dmg` or `.zip` for arm64                                   |

Open the downloaded package and start OpenSCP. Linux needs a working desktop
keyring to save credentials. macOS packages currently use ad-hoc signing; see
[platform notes](docs/user/platforms.md) for installation and update limitations.
The release page lists the packages actually available for that version.

### Additional tools for specific features

| Feature                       | Install separately                                                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Google Drive and iCloud Drive | [rclone](https://rclone.org/downloads/); set its path in **Settings → Advanced → Google Drive / iCloud Drive / rclone**                                                                                                                                 |
| SSH terminal on Windows       | Windows [OpenSSH Client](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse) or [PuTTY](https://www.chiark.greenend.org.uk/~sgtatham/putty/latest.html); choose in **Settings → Advanced → SSH terminal** |

These programs are not bundled with OpenSCP. OpenSSH is the default Windows SSH
terminal client; PuTTY remains available as an option. SFTP and SCP browsing and file
transfers work independently of the external terminal client.
See [installation steps](docs/user/getting-started.md#additional-tools).

## Your first transfer

1. Open the source folder in one panel and the destination folder in the other.
2. For a server or cloud drive, open **Connections → Connection**, choose the type
   and save a profile. Select it using the source picker above either panel.
3. Select files or folders and press **F5**, or use the panel's **Copy** button.
4. Check the destination and confirm. Follow progress in the queue below the panels.
   If a name already exists, choose whether to overwrite, skip or keep both.

You can try these steps between two local folders before connecting a server.
For a first SFTP or SCP connection, verify the fingerprint with the server administrator
before accepting it.

## Connections

| Source                      | What you need                                                                   |
| --------------------------- | ------------------------------------------------------------------------------- |
| Local folders               | Access to the folder on your computer                                           |
| SFTP                        | Server address, username and password, private key or SSH Agent                 |
| [SCP](docs/user/scp.md)     | SSH credentials, a compatible shell and SCP tools on the server                 |
| FTP                         | Address, username and password; plain FTP is unencrypted, FTPS is not supported |
| S3 / compatible storage     | Region, bucket and access keys; a custom endpoint for services such as MinIO    |
| Mail.ru Cloud               | Account email and an external application password with Cloud access            |
| WebDAV                      | HTTPS WebDAV URL and credentials, or browser sign-in to Nextcloud               |
| Yandex Disk                 | Sign in to your Yandex ID in your browser                                       |
| Google Drive                | Separately installed rclone and a configured Google Drive remote                |
| iCloud Drive — experimental | Separately installed rclone; account setup is available from OpenSCP            |

For WebDAV, select **Username and password** and enter the full HTTPS WebDAV URL.
For Nextcloud, you can enter the server address shown in the sync client
settings, including any installation subdirectory. OpenSCP looks up your
personal files folder. To specify that folder directly, copy the URL from
**Files → Files settings → WebDAV**. Create an app password in **Personal
settings → Security**. For browser sign-in, choose **System browser (Nextcloud)**,
enter the same server address and approve access in your browser. Click **Test
connection** and save the profile.

Google Drive uses a connection you configure in rclone with your own OAuth client.
See the [Google Drive guide](docs/user/google.md) for setup and limitations.
Google and iCloud remain separate connection types, with a distinct remote for
each account. Native Google documents and shortcuts are currently hidden.

Cloud integrations have additional limitations and real-account acceptance checks
remain open. Read the service guides before relying on a new connection for important files.

## Help

- [Getting started](docs/user/getting-started.md)
- [Keyboard, tabs and file operations](docs/user/commander.md)
- [Platform and installation notes](docs/user/platforms.md)
- Service guides: [Mail.ru](docs/user/mailru.md), [Yandex Disk](docs/user/yandex.md),
  [Google Drive](docs/user/google.md), [iCloud Drive](docs/user/icloud.md)
- [All documentation](docs/README.md)

Passwords and Yandex OAuth tokens saved by OpenSCP use the operating system's
protected storage. Google and iCloud credentials are managed separately by rclone.
Profile exports exclude passwords and tokens, but still contain connection details;
review them before sharing.

Report problems in [GitHub Issues](https://github.com/alex-thrice/open-scp/issues).
Include your OpenSCP version, operating system and steps to reproduce. Remove personal
paths and connection details from screenshots; do not attach passwords or tokens.

## Run OpenSCP Web locally

Follow the [Docker setup guide (in Russian)](docs/user/web.ru.md) to start the Linux
container. Open [OpenSCP Web](http://127.0.0.1:8787/) in desktop Chrome or Edge.
Choose a folder on your computer in either panel to copy files between panels.
Double-click a remote file to download it through your browser.

OpenSCP Web supports SFTP, SCP, FTP, WebDAV and S3. You can load settings and profiles
from the OpenSCP Desktop SQLite database or import profiles from JSON.

## OpenSCP Enterprise

Enterprise adds Keycloak sign-in and a managed connection catalog to OpenSCP Web.
Users have separate personal libraries and can import profiles from OpenSCP Desktop.

- In OpenSCP Admin, organize SFTP, SCP, HTTPS WebDAV and S3 profiles into folders,
  reuse stored credentials and grant access to Keycloak users or groups.
- In Web, open assigned profiles with managed credentials or enter the missing
  password or username and password. Users can save their credentials in the
  browser vault protected by a master password.
- In Admin, view and terminate active corporate sessions, review sign-ins and
  administrative changes, and optionally audit file operations on corporate connections.

The Helm chart deploys Web, Admin API and Admin UI with external PostgreSQL and
Keycloak. [Kubernetes deployment guide (Russian)](docs/user/helm.ru.md)

Docker Compose has a development setup that builds the applications from source
and a demo setup that uses published images. [Docker Compose guide (Russian)](docs/user/admin.ru.md#сценарии-docker-compose)

Admin exposes Prometheus metrics and health checks and includes an importable
Grafana dashboard. [Monitoring guide (Russian)](docs/user/admin-monitoring.ru.md)

CI builds the three application images for `linux/amd64` on branch pushes. Enterprise
checks validate Helm and run the integration suite when a `vX.Y.Z` tag is pushed.
[Docker image builds](.github/workflows/ci.yml) · [Helm checks](.github/workflows/enterprise.yml)

## For contributors

Build instructions, development commands and implementation details are in the
[development guide](docs/development.md).

OpenSCP's original code and artwork use the [MIT License](LICENSE).
See [third-party notices](THIRD_PARTY_NOTICES.md) for dependency licenses.

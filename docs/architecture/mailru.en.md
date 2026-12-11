# Mail.ru Cloud

[Русский](mailru.md) · English

See [ADR 0007](../adr/0007-mailru-webdav.en.md). The dedicated WebDAV client uses `https://webdav.cloud.mail.ru`, the account email address, and an external app password with **Full access to Cloud**. Regular and VK ID passwords are unsupported. This follows the [official Mail help](https://help.mail.ru/cloud/desktop/webdav/) checked on 2026-10-19. Compatibility with a live Mail.ru account still needs manual acceptance.

## Profiles, processes, and paths

`MailruConnectionProfile` contains `kind: mailru`, a name, email, initial directory, timeout, and `SecretReference`. The profile and IPC cannot override endpoint or TLS settings. Store the password with `safeStorage`. A profile copy gets a separate secret, and imports contain no credentials. Existing profiles and SQLite tables stay intact.

`MailruConnection` manages sign-in, the HTTP agent, and cancellation. `MailruProvider` implements the shared contract, `WebDavTransport` handles HTTP, and `webdav-xml` parses DAV multistatus. The saved password, Authorization, and protocol client remain in main. A connection check saves the profile and uses a short-lived connection to read the root or initial directory without a pane session or file changes. [ADR 0008](../adr/0008-profile-connection-checks.en.md) covers the common `test-profile` command and result. HTTP 401 gives `AUTHENTICATION_FAILED`. An initial root check with HTTP 403 gives `MAILRU_WEBDAV_ACCESS_DENIED`, offers app-password advice, and allows re-entry. Other account policies can also cause that response. After connecting, HTTP 403 remains `PROVIDER_ACCESS_DENIED` and does not prompt again. The denial response body is excluded from IPC.

Absolute paths are relative to the account root. Reject traversal and control characters. Encode URL segments individually, decode href once, and verify origin and directory membership. `%`, `#`, `?`, `+`, `&`, and Unicode retain literal values. `PROPFIND` uses Depth 0 or 1. XML and control responses have a 32 MiB limit. DTD and ENTITY are forbidden, and parser errors stay out of logs. Check response and propstat statuses and allow 404 for optional properties. Disable redirects and always verify TLS.

## Capabilities and transfers

| Capability                                | First release  |
| ----------------------------------------- | -------------- |
| Real directories, list/stat, mkdir        | Yes            |
| Streaming read/write, rename/move, delete | Yes            |
| Atomic rename and dependable mtime        | Not advertised |
| Resume read/write                         | Not advertised |
| POSIX permissions, symlinks, checksum     | Not advertised |
| Server-side copy and multipart            | Not advertised |

Display valid dates when available. Use a valid strong ETag as the version identifier in `versionTag` or `If-Match`. It does not serve as an MD5 or checksum. Local ↔ Mail.ru and Mail.ru ↔ SFTP, S3, and FTP share the queue and bounded buffers with backpressure. Remote-to-remote transfers use no local staging file.

PUT writes `.openscp-part-…` using a known Content-Length. After the server response, verify size and source stability, then MOVE with `Overwrite: F` or explicit `Overwrite: T`. Publication never deletes the destination beforehand. `If-None-Match: *` protects PUT without overwrite, and `Overwrite: F` protects publication from name races. An interrupted final MOVE requires user verification. Publication is never automatically retried, and the queue remains session-bound.

Cancellation aborts HTTP, but the service may leave a temporary file. The queue offers no resume. Explicit restart writes from scratch. DELETE may partially succeed. Parse HTTP 207 and surface any errors. An emptiness check before nonrecursive DELETE cannot block concurrent writes from another client. HTTP 401 prompts again for the app password, and 403 means access denied. HTTP 507 for quota and 429 for rate limits have separate localized errors. Diagnostics exclude raw responses, Authorization, email, and full paths.

## Test transport

Explicit HTTP endpoint injection is permitted only on loopback. Development Electron requires both `OPENSCP_WEBDAV_FIXTURE=1` and `OPENSCP_TEST_MAILRU_ENDPOINT=http://127.0.0.1:<port>`. Packaged applications ignore these variables. The fixture does not affect the profile format.

Contract and protocol tests use a disposable WebDAV fixture. Integration checks cover the queue, a 32 MiB round trip, conflicts, and real OpenSSH, MinIO, and FTP adapters. Electron E2E checks the form, sign-in, connection check, transfer, encryption, and reconnect after restart. Service plan limitations and live behavior require the manual [Mail.ru connection scenario](../user/mailru.md).

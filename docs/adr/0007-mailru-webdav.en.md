# ADR 0007: Mail.ru Cloud over WebDAV

[Русский](0007-mailru-webdav.md) · English

- Status: accepted for T31.
- Date: 2026-10-19.

## Context

T31 adds Mail.ru Cloud to the shared panes and queue. Mail's [official help](https://help.mail.ru/cloud/desktop/webdav/) describes WebDAV over HTTPS using an app password. The client must operate independently of OS-level mounts and keep the protocol client and saved password outside the renderer.

## Decision

- Add the `mailru` profile and path kinds. The profile contains a name, account email, initial directory, timeout, and app-password reference. The endpoint is fixed at `https://webdav.cloud.mail.ru`. Renderer input cannot override the URL or TLS settings.
- Paths are absolute strings relative to the account root. Encode segments individually. Reject traversal, control characters, and ambiguous hrefs. Preserve names with `%`, `#`, `?`, Unicode, and XML characters without decoding twice.
- Keep HTTP/WebDAV, the XML parser, and Basic credentials in the main process. Do not follow redirects automatically or forward Authorization to another address. Limit XML size and prohibit DTDs and entity declarations.
- Use `PROPFIND` with Depth 0 or 1, plus `GET`, `PUT`, `MKCOL`, `MOVE`, and `DELETE`. Check individual `response` and `propstat` statuses, including partial deletion. Use ETags as version identifiers. They do not serve as checksums.
- Advertise real directories, read and write, mkdir, delete, and rename. Exclude atomic rename, POSIX permissions, symlinks, server-side copy, checksums, and resume. Verify service behavior separately with a real smoke test. Fixtures alone cannot establish compatibility with Mail.ru.
- The queue uploads to a temporary name and checks the length before publication. MOVE uses `Overwrite: F` or explicit `Overwrite: T`. It never deletes the destination beforehand. An uncertain publication result remains in the queue's requiring-review state. An interrupted PUT may leave a temporary file. The queue offers no automatic resume.
- Use `If-None-Match: *` for PUT without overwrite and `If-Match` where a version is expected. Reads with an expected ETag are also conditional. Hidden automatic retries of writes are prohibited.
- Add typed quota and rate-limit errors with Russian and English messages. Return HTTP 403 during the initial root check as the safe `MAILRU_WEBDAV_ACCESS_DENIED` error, which suggests checking the email, app password, and **Full access to Cloud** permission and allows credential re-entry. Account policy can also cause this response. After connecting, an operation-specific 403 indicates insufficient rights and does not prompt for authorization again. WebDAV uses neither the VK ID password nor the regular account password, and browser sign-in is out of scope. Existing profile kinds remain unchanged. SQLite JSON metadata can accommodate the new kind without table changes. The profile archive stays at v1 with the new kind.
- Extract shared handling of secret references. Extend the session factory and path helpers with the new variant while preserving its distinct semantics.
- Allow explicit transport injection in the main process for integration tests. A fixture URL is allowed in development Electron only with a separate test flag, on loopback, and when `!app.isPackaged`. Neither the profile nor the production endpoint depends on it.

## Consequences

Mail.ru uses the existing password dialog, independent tabs, recent paths, secret-free import and export, localized errors, and the Transfer Engine. An upload completes after the PUT response and successful publication through MOVE. Snapshots and diagnostics omit the secret. WebDAV LOCK, resume, and guaranteed atomic operations are out of scope. Verify account availability, plan restrictions, and real MOVE behavior with a test account independently of reproducible HTTP tests.

## Rejected alternatives

- Unofficial Mail web API. The documented WebDAV API covers the first iteration.
- OS-level mounting. It adds external setup and platform dependencies.
- A generic WebDAV profile. It would broaden T31 and its allowed network addresses.
- Deleting the destination before MOVE. It can lose the previous file if the write fails.
- Saving an account password instead of an app password. It conflicts with Mail's authentication method.

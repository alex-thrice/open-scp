# Yandex Disk and desktop OAuth

[Русский](yandex.md) · English

See [ADR 0009](../adr/0009-yandex-disk-oauth-rest.en.md). `LoopbackOAuth` in main manages the browser, random state and verifier, S256, and the `127.0.0.1` callback. One listener handles independent one-time state for multiple profiles. It checks method, Host, path, duplicate parameters, expiry, and cancellation. Errors and browser responses reveal neither codes nor tokens. The sign-in deadline is three minutes.

`OAuthVault` reads an encrypted bundle through CredentialService, refreshes tokens with a 60-second margin, and coalesces refreshes for a profile. Its generation and secret reference prevent a late write after sign-out or a new sign-in. Transient refresh failures preserve credentials. `invalid_grant` deletes them. `YandexAuthorization` checks the UID before saving and prevents a linked profile from silently switching accounts. Import and clone carry neither credentials nor the UID.

`YandexConnection` checks the account through Disk info, `YandexProvider` implements the shared contract, and `YandexApi` uses the fixed HTTPS API. IPC contains just the profile and safe states. The renderer cannot supply an endpoint, client ID, code, or tokens. The SQLite schema stays intact. The client ID is public and provided at build time or runtime. If absent, the UI explains why sign-in is unavailable.

Paths are absolute relative to `disk:/` and are never decoded twice. Listing requests pages of 200 and verifies offset, total, duplicates, and every entry's parent. Cap each API response at 2 MiB and an entire listing at one million entries and 10,000 pages. MD5, ID, size, and modification time provide the version tag for checking whether the source has changed. Checksum is not an advertised capability.

Temporary URLs must use HTTPS without user info or a nonstandard port. The host must be within `disk.yandex.ru`, `disk.yandex.net`, `disk.yandex.com`, or `storage.yandex.net`. Revalidate every download redirect and allow at most three. Only the API origin receives the OAuth header. Signed upload and download URLs receive no token, and PUT never follows redirects. Manual acceptance checks live hosts. Unknown hosts produce a safe error.

Retry GET only on 429 or 503, with two retries and backoff or Retry-After up to five seconds, and once after a 401 and refresh. Do not retry mutations automatically. DELETE uses `permanently=false`. A 202 response is polled on the verified operations URL every 500 ms, with cancellation and a total wait limit of 120 seconds between requests. Each HTTP operation has the profile's separate idle and connect timeout. Normalize 401, 403, 404, 409, 429, and 507 without returning the raw body.

The common queue transfers via Web Streams with bounded buffers and backpressure. It writes under a temporary name and publishes by MOVE with an explicit overwrite policy, without first deleting the destination. Review uncertain publication. Resume and atomic rename are not advertised. Local, Mail.ru, SFTP, FTP, and S3 use the same streams without local staging files.

Fixture endpoints require explicit main-process configuration. Development Electron requires `OPENSCP_YANDEX_FIXTURE=1` and a loopback `OPENSCP_TEST_YANDEX_ENDPOINT`. Packaged builds ignore these variables. Tests cover PKCE and callbacks, refresh, account binding, pagination, asynchronous operations, signed URLs, CRUD, a 32 MiB queue run, and Electron restart, sign-out, and cancellation. The build obtains the client ID from `.env.local` or a CI variable. Sources contain no value. The callback and scopes were verified against public settings. The live smoke test remains pending. See the [guide and checklist](../development/yandex-oauth.en.md).

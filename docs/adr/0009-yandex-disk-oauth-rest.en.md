# ADR 0009: Yandex Disk over REST API and OAuth PKCE

[Русский](0009-yandex-disk-oauth-rest.md) · English

- Status: implemented. A public client ID was supplied and acceptance against the live service is pending.
- Date: 2026-10-19.

## Context

The owner selected REST with OAuth and a one-time registration for OpenSCP. On 2026-10-19, the owner supplied a public client ID for local and CI configuration outside the source tree. Public Yandex settings confirm the callback and three scopes. Live sign-in is still pending. [Yandex documentation](https://yandex.ru/dev/id/doc/ru/codes/code-url) explicitly allows code exchange without a client secret when a PKCE verifier is supplied.

WebDAV with an app password was considered. It requires a Yandex 360 plan and uses different deletion semantics. T32 retains the REST API and supplies the OAuth foundation for T33.

## Decision

- Add `yandex` profiles and paths. Each path is an absolute string relative to `disk:/`. The profile stores the initial directory, timeout, linked account ID and name, and a reference to the OAuth secret. Import and export exclude tokens. Duplicating an OAuth profile requires a new sign-in.
- Authorize in the default browser. The shared main-process service generates a random `state`, verifier, and S256 challenge. It uses an IPv4 loopback callback and accepts the code once. Each sign-in is bound to its own profile. Timeout or cancellation affects only that sign-in. Reject unrelated callbacks and duplicate parameters. The browser response contains no tokens.
- The registered callback is `http://127.0.0.1:53682/oauth/yandex/callback`. Set the client ID through `OPENSCP_YANDEX_CLIENT_ID` in the ignored local `.env.local` file or as a GitHub Actions repository variable. Keep the value out of sources and documentation. Without configuration, sign-in is disabled. Builds bundle the ID into main and accept no client secret. The scopes are `cloud_api:disk.read`, `cloud_api:disk.write`, and `cloud_api:disk.info`. The app's public settings confirm the scopes and callback. Token issuance still requires a manual check.
- Store the token bundle through CredentialService and safeStorage. Coalesce concurrent refreshes for a profile into one request with the client ID and refresh token, without a client secret. If public refresh fails, prompt for sign-in again. A linked profile cannot silently switch accounts.
- IPC exposes save, authorize, cancel, forget, and safe sign-in states without credentials. Signing out of OpenSCP deletes local tokens. Revoking Yandex access itself is handled in Yandex ID settings and covered separately in the guide.
- The API client uses the fixed HTTPS endpoint `https://cloud-api.yandex.net/v1/disk`. Limit metadata size and validate pages by offset, total, and directory membership. Poll asynchronous operations until completion is confirmed, subject to a deadline.
- Validate temporary upload and download URLs separately and never send the OAuth header to them. Restrict redirects to known HTTPS transfer hosts and limit the number of hops. Do not automatically retry PUT. GET supports bounded backoff or Retry-After with cancellation.
- Use bounded stream buffers. The queue writes to a temporary name and publishes with MOVE using an explicit overwrite policy, without first deleting the destination. An uncertain publication outcome must be reviewed. The first version does not advertise resume, POSIX permissions, atomic rename, checksums, or server-side copy.
- Allow explicit main-process configuration injection on loopback for fixtures. Development Electron requires a separate testing flag. Packaged applications ignore fixture endpoints.

## Consequences

External configuration supplies the client ID for development and release builds. The callback and scopes have been verified. Live sign-in and refresh still need verification, and T32 remains open until the live smoke test passes. The old profile types and SQLite tables stay intact while the discriminated unions and safe IPC snapshot expand.

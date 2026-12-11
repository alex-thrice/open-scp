# OpenSSH, FTP, MinIO, and WebDAV integration environment

[Русский](integration.md)

Use Docker with Linux containers and Docker Compose v2, the Node.js and pnpm versions configured for the project, and `ssh-keygen` on PATH. The environment binds every published port to `127.0.0.1`. Keep the test servers private.

```sh
pnpm fixtures:up
pnpm test:integration
pnpm fixtures:down
```

`fixtures:up` generates a disposable test key, recreates the containers, waits for health checks to pass, and seeds MinIO. Running it again clears server state. The FTP fixture uses pinned Alpine and vsftpd versions and exposes its control and passive ports on loopback only. `fixtures:wait` waits for existing servers to become ready. `fixtures:down` removes only the containers and volumes from the `openscp-integration` Compose project. The generated client key remains in the ignored `tests/fixtures/runtime/` directory, where you can reuse it.

`tests/fixtures/minio/Dockerfile` builds MinIO and `mc` from official source. It uses server release `RELEASE.2025-09-07T16-13-09Z` (`07c3a429bfed433e49018cb0f78a52145d4bedeb`) and client release `RELEASE.2025-08-13T08-35-41Z` (`7394ce0dd2a80935aded936b09fa12cbb3cb8096`). The build pins Go 1.24.7 and verifies Go modules against the checksum database. The first run downloads dependencies and compiles both binaries. Later runs use the Docker build cache. The test images include licenses and CREDITS. Building from source replaced prebuilt Docker Hub and Quay images after Quay denied an anonymous pull during the v0.4.0 build. These containers are for testing and stay out of OpenSCP packages. [MinIO Community Edition source distribution](https://github.com/minio/minio#source-only-distribution)

## Use fictitious credentials

The Google Drive tests use a fake rclone process without a real Google account. Coverage includes the `drive` and `iclouddrive` remote types, normal paths and file operations, streaming transfers, cancellation, retry from the beginning, rejection of duplicate names, hiding native documents, and migration of legacy OAuth profiles. The old T33 Google OAuth and API transport and its HTTP fixture have been retired.

```sh
pnpm exec vitest run google
pnpm build
pnpm exec playwright test tests/e2e/google-transfer.spec.ts
```

The automated OpenSCP tests run without a Google OAuth client or Google tokens. Test real remotes, accounts, and platforms separately. Follow Google's rules during acceptance and account for the limits of the user's rclone configuration. [Google Drive and rclone checklist](../development/google-oauth.en.md)

T32 uses `tests/fixtures/yandex-fixture.ts` with a fictitious client ID and tokens on a random loopback port. These checks run without a real browser or account. The unit and Electron tests run without Docker. Yandex Disk ↔ SFTP/FTP/S3 transfers require the containers listed below.

```sh
pnpm exec vitest run yandex
pnpm exec vitest run --config vitest.integration.config.ts tests/integration/yandex-transfers.test.ts
pnpm build
pnpm exec playwright test tests/e2e/yandex-transfer.spec.ts
```

The tests cover PKCE and state, cancellation, callback replay, token refresh, account isolation, pagination, asynchronous operations, signed URLs without an Authorization header, a 32 MiB round trip, conflicts, and restarting. [Yandex Disk acceptance checklist](../development/yandex-oauth.en.md)

T31 also uses `tests/fixtures/webdav-fixture.ts`, which listens on a random loopback port with fictitious `fixture@example.test` and `webdav-fixture-password-only` credentials. The tests start and stop the server. The contract, protocol, and Electron tests run without Docker. Mail.ru ↔ SFTP/S3/FTP transfers require the containers below. Keep real Mail.ru credentials for manual acceptance. [Mail.ru account checklist](mailru.en.md)

```sh
pnpm exec vitest run tests/providers/mailru-provider.contract.test.ts tests/providers/mailru-provider.test.ts tests/main/mailru-profile.test.ts
pnpm exec vitest run --config vitest.integration.config.ts tests/integration/mailru-transfers.test.ts
pnpm build
pnpm exec playwright test tests/e2e/mailru-transfer.spec.ts
```

| Service | Address                  | User or access key    | Test password or secret              |
| ------- | ------------------------ | --------------------- | ------------------------------------ |
| OpenSSH | `127.0.0.1:22222`        | `fixture`             | `fixture-password-only`              |
| FTP     | `127.0.0.1:21210`        | `fixture`             | `fixture-ftp-password-only`          |
| MinIO   | `http://127.0.0.1:29000` | `fixture-access-only` | `fixture-secret-only-not-production` |

The generated SSH key uses the passphrase `fixture-passphrase-only`. These values are intentionally public and should only be used with the fixtures. The OpenSSH container disables `PerSourcePenalties` because scenarios for unknown or changed host keys and incorrect passwords repeatedly fail to connect from the same address. This setting applies only to the test server.

The SFTP fixtures in `/home/fixture/data` include a directory with a Unicode name, a file with spaces in its name, a symbolic link, an inaccessible directory, and a 256 MiB sparse file. Each file-operation test creates and removes its own directory.

MinIO contains `fixture-bucket`, `fixture-empty`, an object with a Unicode key, a prefix, a zero-byte object, and an 80 MiB `multipart.bin`. The seed check produced a multipart ETag with suffix `-5`. The fictitious `fixture-readonly` user with password `fixture-readonly-password-only` has only ListBucket, GetBucketLocation, and GetObject access to fixture-bucket. The policy blocks writes so the tests can verify connection checks with read-only access and rejection of uploads.

## Verify the user workflow

```sh
pnpm test:e2e
pnpm test:e2e:integration
```

The second command requires running fixtures and working OS secure storage. It launches Electron with temporary userData and a local root, creates an SFTP profile, confirms its fingerprint, performs file operations and transfers in both directions, and restarts the app. It verifies that SQLite contains no plaintext password and that reconnecting after restart uses the saved credentials and trusted key. The test removes its directories when it finishes.

The S3 end-to-end test creates a MinIO profile with encrypted credentials, keeps two S3 tabs and one SFTP tab open at the same time, and verifies copy and rename, prefix preview and deletion, and upload and download through the shared queue. The FTP end-to-end test checks the persistent warning for the unencrypted protocol, navigation, local ↔ FTP transfer, that SQLite stores no password, and that reconnecting works after restart.

After `pnpm package`, you can test the packaged application in PowerShell.

```powershell
$env:OPENSCP_PACKAGED_EXE = (Resolve-Path 'release/win-unpacked/OpenSCP.exe').Path
pnpm exec playwright test packaged-smoke.spec.ts
Remove-Item Env:OPENSCP_PACKAGED_EXE
```

The smoke test uses separate temporary userData and verifies renderer isolation, SQLite, encryption, and profile persistence after restarting. By default, it runs without a network connection. With `OPENSCP_INTEGRATION=1`, it additionally checks an S3 connection and downloads a fictitious MinIO object into separate temporary userData.

Run the server scenario by setting the integration flag. Regular `test:e2e` leaves it disabled. Run integration tests with Docker fixtures manually using the commands above. CI intentionally omits that suite. Check the real Electron safeStorage on a desktop with a secure backend. CI runs without the insecure `basic_text` backend enabled.

## T04–T10 checks

- SQLite migration from 1 to 2, reapplying the migration, and preserving settings.
- Credential encryption, replacement, deletion, and corruption, plus refusal to use an insecure backend.
- Unknown or changed host keys, passwords, encrypted private keys, and failed authentication.
- Shared provider contract, Unicode, permissions, missing paths, and deleting the symbolic link itself.
- Local ↔ SFTP, recursive copy, ask/overwrite/skip/rename, cancellation, interruptions to SSH, resume, and restart.
- The final local run on 2026-09-04 saw the test process's peak RSS rise by about 9 MiB while transferring a 256 MiB sparse file. The automated limit is less than 192 MiB above baseline. The figure is for the test process only.

## T11–T13 checks

- Shared S3 provider contract, object and bucket pagination, Unicode, percent-encoding, and zero-byte objects.
- Connection checks with read-only access, invalid credentials, and typed DNS, TLS, and endpoint errors.
- Secret key and session token encryption, storage, and deletion, plus blocking TLS overrides in IPC.
- Copy preserves existing objects, rename is explicitly non-atomic, and prefix deletion follows a manifest.
- Multipart transfer with 8 MiB parts, at most two concurrent parts, Content-MD5, conditional completion, cancellation and abort, persistent cleanup after failure, retry from the beginning, Range resume, and ETag verification.
- The local 256 MiB S3 round trip increased peak RSS by about 78 MiB against a limit of less than 192 MiB.
- Tests cover MinIO behavior for `//`, `.`, and `..` in keys and conditional CopyObject. The application preserves the original keys when it encounters backend limits. [S3 architecture](../architecture/s3.en.md)

Run `pnpm test`, `pnpm test:integration`, and `pnpm test:e2e:integration`. These tests run without live AWS credentials.

## T30 checks

- FTP profiles are stored separately from encrypted passwords and import and export without credentials.
- The vsftpd tests cover passive connections, invalid passwords, UTF-8, MLSD or fallback to `LIST -a` or `LIST`, listing and stat, mkdir, rename and move, recursive deletion, and bounded streaming.
- The shared provider contract runs for FTP. FTPS, resume, atomic rename, permissions, and symbolic links are outside the advertised FTP capabilities.
- Local ↔ FTP transfers use the shared queue and the actual conflict prompt. The same suites include the SFTP and S3 regression tests.

Run `pnpm test`, `pnpm test:integration`, and `pnpm test:e2e:integration`.

## Profile connection checks

`tests/integration/profile-connection-tests.test.ts` covers the shared profile editor connection check for FTP and S3, initial directories, invalid credentials, SSH host confirmation, changed or spoofed host keys, editing profiles, encrypted SSH private keys, and preserving the open pane session. The Electron scenario `tests/e2e/connection-check.spec.ts` checks SFTP, FTP, and S3, then corrects a password and returns to the list. `tests/e2e/mailru-transfer.spec.ts` covers Mail.ru.

## T14–T17 checks

- The persistent queue waits for an explicit retry after restart before connecting or writing.
- An error after the final rename requires review and prevents automatic destructive retries.
- Error classification, three reconnect attempts for transient failures, and bounded jitter.
- A 256 MiB SFTP ↔ S3 round trip with SHA-256 verification and about 75 MiB of additional peak RSS against a limit of less than 192 MiB.
- Multiple selection, Ctrl+A, F2, F5, F7, Delete, confirmation before deletion, and the context menu.
- Both internal drag-and-drop and native File objects resolved with `webUtils.getPathForFile` go through the queue.
- Search and groups, a profile archive without credentials, and explicit known_hosts imports that preserve changed-key entries.
- Closing a tab asks for cancellation confirmation and preserves shared history. Restarted work requires review.
- Diagnostic reports exclude secrets and private metadata. The tests also check Russian/English parity, pluralization, and Intl formats.
- The Russian interface and native menus switch without restarting. Playwright checks document width and saves `commander-ru.png` and `connected-ru.png` for visual inspection.

New scenarios are in `tests/e2e/product-workflow.spec.ts`, `tests/integration/remote-transfers.test.ts`, `tests/main/queue-recovery.test.ts`, `tests/main/profile-library.test.ts`, and `tests/main/localization.test.ts`.

In the final Windows run for T14–T17 on 2026-09-04, lint and type checking passed. Unit tests had 106 passes and 1 platform skip. Integration had 31 passes. Playwright had 7 passes, including a packaged smoke test with an actual S3 download.

T19/T20 add smoke tests for installed NSIS and DEB packages and for the AppImage. They cover both protocols in both directions, actual decryption after restarting, and Linux `basic_text` refusal. This run intentionally skipped T18. [Packaging checks and artifacts](packaging.en.md)

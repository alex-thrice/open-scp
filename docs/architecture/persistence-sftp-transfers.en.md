# Persistence, SFTP, and Transfer Engine v1

[Русский](persistence-sftp-transfers.md) · English

## T04: Data and secrets

SQLite lives at `app.getPath('userData')/settings.sqlite`. Built-in `node:sqlite` runs only in main and needs no second native binding. Migrations run in transactions and store the schema version in `user_version`. Version 1 adds profiles, credentials, and settings. Version 2 adds trusted_hosts. T13 added version 3 for multipart_cleanup. Reject any unknown newer version. Foreign keys, credential cascade deletion, and secure_delete are enabled.

`ProfileStore` validates metadata against a strict schema. Profiles contain credential references instead of passwords, passphrases, and S3 secrets. `CredentialService` encrypts values through Electron safeStorage and rejects unavailable backends and Linux `basic_text`. Invalid ciphertext returns only a localizable request to re-enter the value. Replacing a secret removes the old blob in the same transaction. A profile cannot store a reference to another profile's secret.

The password input is uncontrolled. The secret never enters React state, is cleared from the DOM on submit, and is sent once to main through a fixed, validated request. Main never returns it. A native file picker selects private keys, and only main reads them with a 1 MiB limit. Raw library errors and payloads stay out of logs. Diagnostic objects use `redact`.

## T08–T09: SFTP

Use `ssh2` directly. Exclude the optional `cpu-features` module through pnpm and disable building the ssh2 addon. The application build needs no C++ toolchain. AES operations use built-in `node:crypto`.

The connection constructor requires a host key store, and every connection defines `hostVerifier`. The fingerprint is SHA-256 of the original server key. An unknown key aborts the handshake. The UI shows the address and fingerprint and requires explicit trust. Trust does not overwrite a stored key. A changed key is blocked and offers no accept button.

Authentication supports a password, a private key with optional passphrase, and the SSH Agent through `SSH_AUTH_SOCK` or the Windows OpenSSH named pipe. Agent mode requires a running agent and loaded key. Pageant, jump hosts, and keyboard-interactive are out of scope.

Every tab has its own connection. Control and streaming SFTP traffic use distinct channels on the same SSH connection. Control operations have an independent limit of eight concurrent requests. Transfers use a bounded queue. By default, uploads use up to 64 concurrent requests and downloads up to 32. **Settings → Transfers** accepts values from 1 to 128. **Defaults** restores 64 and 32. A value of 1 enables sequential mode.

Settings are stored as `transfer-settings-v1` and take effect on the next opened stream. Existing streams keep their current settings. Missing or corrupt settings fall back to defaults. The provider implements timeout, keepalive, and detection of connection loss. Safe snapshots carry errors and states to the UI without SDK types or stack traces. Listings read in batches, close the handle, discard `.` and `..`, and preserve permissions, timestamps, and object types. Recursive delete uses lstat and removes the symlink itself without following it.

## T10: Backward-compatible contract extensions

For the planned resume feature, add optional `offset` to `ProviderOperationOptions`. Existing calls continue to read and write from the beginning. An offset must be a nonnegative safe integer. Local and SFTP advertise resume. FakeProvider does not.

`RenameOptions.overwrite` must be selected explicitly. The default still rejects an existing destination. Local uses the OS rename operation, and SFTP uses the OpenSSH atomic rename extension for replacement. If the server lacks the extension, fail and leave the original in place. Never emulate overwrite by deleting the original.

Add one fixed IPC channel, `workspace:request`, with a strict discriminated union of allowed actions. It accepts neither arbitrary channel names nor command execution. Main and preload also validate responses. Existing local and runtime IPC contracts remain in place.

## Transfers and v1 boundaries

The queue runs one operation at a time. Streams use chunks up to 64 KiB with backpressure. The UI shows bytes, rate, elapsed time, ETA, cancel, resume, and restart. Directories transfer recursively. Skip symlinks in sizing and copying in every direction. Link targets are never read and destination links are never created. Selecting a link directly completes with zero bytes copied. For example, from a Certbot tree the engine downloads regular files in `archive` and skips PEM links in `live`. Special entries are still rejected. Conflict policies include ask, overwrite, skip, rename (keep both), and a programmatic fail option.

Clear history removes completed, cancelled, and failed queue entries. Active items and those waiting for a decision remain. Clearing entries deletes no files, including temporary parts of failed transfers.

SFTP upload progress counts acknowledged bytes only through `WriteOptions.onProgress` and the `writeProgress` capability. The provider waits for sent operations before closing a handle, returning an error, or completing cancellation. A download keeps blocks in order when replies arrive out of order and finishes reading short server replies. Buffers are bounded by queue depth rather than file size. Integrity checks, resume, and temporary-file publication stay in TransferEngine.

Transfers in both directions first write a unique `.openscp-part-…` name. Only after closing the stream and verifying sizes and mtime does the engine rename it to the final name. Cancellation leaves incomplete files unpublished. Cancelled or failed parts remain under their explicit temporary names for resume and can be removed as ordinary files.

Transient errors get at most two retries after the first attempt. Resume applies only to the same operation in the current process. Verify direction and providers, source size and mtime, partial size, and SHA-256 of the **entire** saved prefix through bounded streaming. A mismatch prevents resume. Restart remains available. Stable temporary names and chosen rename targets prevent hidden duplicates during retry.

Persistent queue recovery after restart belongs to T14 and lies outside this implementation. Full multi-select, drag-and-drop, the expanded profile manager, and release signing are beyond T10. Parts without a restored queue never resume automatically.

API references: [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage), [Node SQLite](https://nodejs.org/api/sqlite.html), [ssh2](https://github.com/mscdex/ssh2), and the [SFTP API](https://github.com/mscdex/ssh2/blob/master/SFTP.md).

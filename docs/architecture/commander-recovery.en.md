# T14–T17: Queue, Commander, profiles, and diagnostics

[Русский](commander-recovery.md) · English

## Durable queue and reconnect

`QueueJournal` stores versioned JSON in the existing SQLite settings table as `transfer-queue-v1`. The database stays at schema v3 because these settings require no new tables. The journal stores operation IDs, typed paths, profile and tab IDs, and a safe snapshot. Provider instances, credentials, secret references, SDK errors, signals, and file contents are excluded.

The queue saves before starting a job, before publishing a result, when a terminal state changes, and during orderly shutdown. Progress does not write to SQLite for every block. After restart, unfinished jobs require review. Loading the queue creates no network connections. Profiles resolve only on explicit retry. If a profile has been deleted or the tab already uses another profile, the operation fails with a safe error.

After restart, jobs can only start from scratch with the `ask` policy. Partial `.openscp-part-*` files are neither removed automatically nor reused across processes. Inspect and delete them in the file pane. Verified resume remains available in the current process. A separate command clears completed and cancelled history without deleting files. The queue holds up to 10,000 entries. Clear history before starting new jobs when the limit is reached.

Errors are classified as transient, auth, conflict, or permanent. The Engine makes at most three attempts, with exponential backoff of 250 and 500 ms and jitter from 0.75 to 1.25. AbortSignal cancels waiting. Individual SDK policies remain bounded as described in the S3 and SFTP documentation. Permission and authentication failures are never retried. The engine does not automatically retry an uncertain final rename or close. It warns the user to verify the destination. Explicit retry clears cached targets and rechecks conflicts.

## Streams between sessions

`remote-transfer` uses the source and destination providers of connected tabs. SFTP ↔ S3, SFTP ↔ SFTP, and S3 ↔ S3 stream forward through Web Streams with backpressure and no local staging file. For an SFTP destination, the temporary file lives on the remote server. S3 uses conditional Put or multipart complete and the existing cleanup journal. S3 buffer and in-flight part limits are independent of file size. Copying a directory into itself or a descendant on the same server is rejected. Local drag-and-drop also goes through the Engine.

Both participating tabs are busy. Closing prompts for confirmation, cancels the jobs, waits for bounded cancellation, and disconnects the session only after cancellation completes. Shared history lives outside the tabs. If cancellation times out, the tab remains open and shows an error.

## Commander and accessibility

The virtualized grid supports roving focus, Shift ranges, Ctrl, Space, or Insert toggling, Ctrl+A, Home, End, PageUp, PageDown, and opening folders with Enter. F6 moves focus between panes, including empty panes. Context menus follow capabilities and support arrow keys and Escape. Menus and tooltips show shortcuts. Dialog uses native HTML dialog for its focus trap, Escape, screen-reader name, and focus restoration. HTML validation errors are localized.

OS drop obtains the path only through `webUtils.getPathForFile(File)` in preload and then applies normal main-process path validation. Synthetic browser File objects with no OS path are rejected. Drag-and-drop is given no arbitrary IPC, Electron, or file-system API. File export uses a native save dialog and the renderer cannot dictate its destination path.

## Profiles and known_hosts

Groups and the 20 most recent remote paths are stored separately from credentials. Deleting a profile cascades to its credentials and removes its group and recent-path data. Duplicating a profile with a credential creates a separate encrypted record without passing plaintext to the renderer. A profile without a credential stays credential-free when copied. Profiles in use cannot be edited.

The JSON archive v1 contains a strict allowlist of profile fields and the group. Import has a 1 MiB and 1,000-profile limit, runs in a transaction, generates new UUIDs, and rejects secrets, tokens, and secret references. An imported SFTP password has a local placeholder ID without a credential record, so reading reports `credentialRequired` until the password is supplied. Private key contents are never exported. Key paths may need updating on a different OS.

Import known_hosts only after preview and separate confirmation. Support plain names, `[host]:port`, name lists, and `|1|` hashed hosts that match saved SFTP profiles. Support ordinary Ed25519, RSA, and ECDSA host keys. Wildcards, certificates, and marker lines such as `@cert-authority` and `@revoked` are excluded. This importer does not implement the full OpenSSH trust policy. Results report imported, skipped, and conflicting entries. Existing keys are preserved on conflict.

## Localization and diagnostics

Russian and English resources, plural forms, Intl date, size, and number formatting, and native menu labels update without restart. CI compares complete key sets and checks literal translation references in the UI. Raw AWS SDK and ssh2 messages and stack traces stay behind the IPC boundary.

`Diagnostics` keeps up to 200 local events with a timestamp, safe code, and category. Export includes runtime and platform versions, profile counts, and session and operation states. Profile and server names, usernames, paths, keys, tokens, exception messages, and stacks are excluded. The report uses an allowlist and passes through a redactor. Users see the contents before saving. Telemetry and automatic submission are disabled.

## Verification

Unit tests cover the journal and restart without automatic execution, uncertain commit, bounded retry and jitter, secrets and transactional import, known_hosts conflicts, report redaction, and Russian and English keys, plurals, and formats. Integration checks a real 256 MiB SFTP ↔ S3 round trip with SHA-256 and less than 192 MiB of RSS above baseline. A local run on 2026-09-04 added around 75 MiB of peak RSS, excluding total Electron memory.

Playwright covers keyboard and multi-select, local mutations and confirmation and context menus, profile import, diagnostic export, native and live Russian menus, internal and OS File drop, remote transfer, restart review, and close confirmation. It checks for horizontal overflow in the Russian UI.

Live AWS, hosted CI, macOS and Linux GUI, and long sleep, wake, and network soak tests were outside this verification. T18–T21 remain separate.

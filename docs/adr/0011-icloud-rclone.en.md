# ADR 0011: iCloud Drive through external rclone

[Русский](0011-icloud-rclone.md) · English

Date: 2026-10-19. Status: accepted for the T34 prototype. Acceptance against the live service remains open.

## Decision

Add an `ICloudProvider` that implements `FileSystemProvider` and runs separate rclone processes for operations. The user installs a current version of rclone and creates an `iclouddrive` connection through OpenSCP or `rclone config`. An OpenSCP profile stores only that connection name, the initial directory, and the timeout. Multiple accounts use different connection names. rclone provides direct access without the Apple system folder.

The owner requested rclone for T34. rclone's module uses iCloud web services. Apple offers no official public API for the entire iCloud Drive, and Apple changes can interrupt connections.

## Scope of the first release

- rclone handles sign-in, the main Apple Account password, 2FA, cookie and trust token refresh, and ADP. The OpenSCP form collects email, password, and a 2FA code and supports requesting SMS and selecting a trusted number. Configuration uses the `config create/update --all --non-interactive` and `--continue` JSON protocol. First pipe the password to `obscure -` on stdin. In `--all` mode, the password field response is saved directly, so the automatic `--obscure` flag cannot replace this step. Send state and responses via `RCLONE_STATE` and `RCLONE_RESULT` to the child process only. Neither an RC server nor a shell is used. IPC returns only the allowed next question type, trusted number choices, and a retry indicator. Raw stderr and internal state stay private. Allow one wizard at a time, with a ten-minute limit and child-process cancellation. Existing names cannot be overwritten. Cancellation removes only the incomplete remote created by that wizard. After successful sign-in, rclone retains control of the configuration. For new connections, the remote name comes from the email address and is not edited separately. Existing connections are selected from a refreshable list of local `iclouddrive` remotes. Validation permits email and valid rclone characters, including Unicode and interior spaces. Parse the type suffix from `listremotes --long` to preserve the entire name.
- The application neither bundles nor downloads the binary. Advanced settings accept an absolute path to the executable or its containing folder. The saved path takes priority, followed by `OPENSCP_RCLONE_PATH`, then `rclone` on PATH. Imported profiles cannot specify the executable, arguments, or the configuration path. Profile exports omit the binary path.
- Use the default rclone config or `RCLONE_CONFIG`. rclone retains control of its configuration and secrets. OpenSCP does not copy them into its database, exports, or diagnostics. `RCLONE_CONFIG_PASS` is supported for a previously encrypted config. Disable interactive configuration-password prompts so a child process cannot hang without a terminal.
- Before connecting, validate the exact remote name and type with `listremotes --long`, then check root access with `lsjson --stat`. Force `service=drive` for the remote. `lsjson --stat` treats the requested directory as the root of its own request and returns empty `Name` and `Path` even for nested directories. The adapter derives the directory's name from the requested path. File names and listing entries remain strictly validated.
- At application startup, after a binary path change, and from **Check rclone**, perform a local `version` and `listremotes --long` check with a three-second combined deadline and no Apple requests. Populate `rcloneAvailable` and `icloudRemotes` in the snapshot. A working rclone enables profile creation even without configured remotes. Source selectors omit profiles whose remotes are missing. Settings show the check status, and profiles remain in the database and connection manager. Changing the path is disabled during the sign-in wizard, active transfers, mutations, or connection checks.
- Use `lsjson`, `mkdir`, `moveto`, `rmdir`, `purge`, and `deletefile` for metadata and mutations. `cat` and `rcat` stream content through stdout and stdin with backpressure. Launch without a shell or visible console window. Memory use is independent of file size.
- Remove inherited operational `RCLONE_*` settings from child processes. Retain only the config path and config password. Normalize errors and keep stderr out of IPC, diagnostics, and user messages. Limit metadata output to 16 MiB.
- Cancellation and disconnect terminate child processes. The metadata timeout covers the whole command, and rclone's timeout covers idle network I/O.

## Transfers and conflicts

The shared queue copies between iCloud and previously supported sources. The provider does not advertise resume, server-side copy, or atomic rename. A direct `openWrite` uploads `.openscp-upload-<UUID>` in the same directory, checks its length and whether the destination has changed, then publishes through `moveto`. On error, attempt cleanup with a time limit. A network interruption or app exit can leave a temporary file in iCloud.

Version checks using ID, length, and modification time are best effort. Another client can race between the last check and publication because there is no atomic compare-and-swap. Strict protection against concurrent overwrite cannot be guaranteed. Uncertain publication uses the shared queue's review mechanism. Deletions through rclone are not guaranteed to use trash.

Each operation starts a new process, increasing browsing latency and authorization calls. Consider a persistent `rcd` after testing the live service.

## Verification and acceptance

A reproducible CLI fixture checks the provider contract, session isolation, cancellation, timeout, destination preservation on write failure, profile metadata, and the shared queue. A local smoke run with real rclone checks command compatibility without contacting Apple. Electron tests verify that unavailable profiles are hidden, the binary path can be configured, settings persist across restarts, and missing profiles return when the remote reappears. These tests do not establish compatibility with Apple.

Before closing T34, run live Windows, macOS, and Linux tests for sign-in and reauthentication, ADP, multiple accounts, CRUD, empty and large files, Unicode, network failures, cancellation, and transfers to and from every supported source. The T33 dependency conditions remain in the plan.

## Sources

- [iCloud Drive in rclone](https://rclone.org/iclouddrive/).
- [rclone lsjson](https://rclone.org/commands/rclone_lsjson/).
- [rclone rcat](https://rclone.org/commands/rclone_rcat/).
- [JSON configuration protocol](https://rclone.org/commands/rclone_config_create/).
- [rclone obscure](https://rclone.org/commands/rclone_obscure/).
- [Saving responses in --all mode in rclone 1.75.2](https://github.com/rclone/rclone/blob/v1.75.2/fs/backend_config.go).
- [iCloud client source](https://github.com/rclone/rclone/blob/master/backend/iclouddrive/api/client.go).

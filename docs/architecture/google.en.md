# Google Drive through rclone

[Русский](google.md) · English

The current decision is [ADR 0012](../adr/0012-google-drive-rclone.en.md). The historical [ADR 0010](../adr/0010-google-drive-identity-oauth.en.md) documents the previous direct Drive API integration and shared OpenSCP OAuth client.

Google retains a distinct provider kind, `google`. The profile stores a configured rclone remote name, initial folder, and timeout. Discovery checks for the `drive` backend type. `iclouddrive` remotes stay in the separate iCloud list. A remote name identifies a local connection and provides no verified email or stable account ID. Multiple remotes can refer to one account or to different roots.

External rclone handles Google sign-in, refresh, and OAuth data. OpenSCP includes no client ID, exchanges no Google codes, and stores no Google tokens. The OpenSCP website is not an OAuth callback. Users configure their own rclone client following the [official instructions](https://rclone.org/drive/#making-your-own-client-id). Google rules still apply as appropriate.

Paths are ordinary absolute addresses such as `/folder/file` relative to the selected remote's root. The old ID-chain `gdrive:` addresses no longer apply. Migration retains profile names and requires remote selection, removes previous Google credentials, and resets old-format initial and recent paths to `/`. Profile import and export carry the remote name and exclude rclone configuration and secrets.

The adapter shares iCloud's process launcher and uses a fixed executable, shell-free arguments, cleaned inherited operation flags, bounded streams, timeouts, and child-process cancellation. Google and iCloud retain their distinct provider kinds in paths, sessions, and normalized errors. The binary can be selected in advanced settings. See [rclone setup](../development/icloud-rclone.en.md) for additional options.

Ordinary files stream through `cat`. Writes use a separate temporary object and verify its size and the destination state before publication. Provider-to-provider transfers pass through the computer. The provider does not advertise `resumeRead`, `resumeWrite`, or `serverSideCopy`. Retrying an interrupted transfer starts over. Deletion uses Drive trash via `--drive-use-trash=true`.

Skip Google-native documents and shortcuts with `--drive-skip-gdocs` and `--drive-skip-shortcuts`. Historical Google Docs export and re-import and choosing a destination by ID are unsupported. Duplicate object names and ambiguous path components are treated as conflicts. The adapter does not pick arbitrary objects.

Automated tests use a substitute rclone. Live accounts, quotas, organizational policies, and platform constraints require separate [acceptance testing](../development/google-oauth.en.md).

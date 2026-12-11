# Google Drive with rclone setup and acceptance testing

[Русский](google-oauth.md)

The Google Drive provider uses a user-configured rclone remote. Building OpenSCP requires neither a Google client ID nor a client secret. The package uses the OAuth client from the rclone configuration. ADR 0012 replaced the previous OpenSCP OAuth design recorded in ADR 0010. [Historical ADR 0010](../adr/0010-google-drive-identity-oauth.en.md) · [ADR 0012](../adr/0012-google-drive-rclone.en.md)

For in-app setup, see the [Google Drive user guide](../user/google.md).

## Set up the remote

1. Install a current version of [rclone](https://rclone.org/downloads/).
2. Set up your own Google OAuth desktop client, enable the Drive API, and configure the permissions required for your use case. Follow Google's requirements for your usage mode and organization. [rclone Drive setup](https://rclone.org/drive/#making-your-own-client-id)
3. Run `rclone config` and create a remote of type `drive`. Enter your OAuth settings and sign in to an existing Google account in the browser. Keep the configuration, tokens, and downloaded credentials out of Git.
4. For multiple accounts, give each remote a distinct name such as `google-personal` and `google-work`. Check each one with `rclone lsd NAME:`, replacing `NAME` with the remote's actual name.
5. In OpenSCP, select the executable in advanced settings, check rclone, and select the remote in the Google Drive profile.

rclone's documentation warns that its shared Google OAuth client ID will stop working during 2026 and says a custom client is required. Avoid promising that users can sign in through rclone's shared client. Google verification and CASA requirements can still apply to a shared OAuth project when the transport changes. Google also sets the requirements and limits for personal projects, including Testing status, token lifetimes, and managed account policies. [rclone Drive setup](https://rclone.org/drive/#making-your-own-client-id)

See the advanced configuration guide for the config location, `RCLONE_CONFIG`, `RCLONE_CONFIG_PASS`, and executable lookup order. If a remote changes outside OpenSCP, refresh the list and reconnect the session. [Advanced rclone configuration](icloud-rclone.en.md)

## Migration

After upgrading, existing Google profiles remain editable and require you to select a remote. The upgrade removes the old OpenSCP OAuth credentials. Set up the rclone configuration independently. Old starting folders and recent `gdrive:` paths reset to `/`. You can separately revoke the previous OpenSCP access in Google Account connections.

## Acceptance testing with a real account

Automated tests use a fake rclone process. Verify these items against Google Drive.

- [ ] Discover Google remotes separately from iCloud remotes on Windows, macOS, and Linux.
- [ ] Check two Google accounts with different remote roots and verify that each remote retains its type.
- [ ] Check list and stat, empty and large files, Unicode, mkdir, rename, and moving items to the trash.
- [ ] Transfer a file of at least 1 GiB between the local computer and Google Drive and compare SHA-256 hashes.
- [ ] Check Google Drive transfers with SFTP, FTP, S3, Mail.ru, Yandex Disk, iCloud, and a second Google remote.
- [ ] Check cancellation, offline behavior, expired authorization, and retry from the beginning.
- [ ] Confirm that the provider rejects duplicate names and ambiguous parent folders.
- [ ] Confirm that the provider hides Google Docs, Sheets, Slides, and shortcuts and leaves them untouched.
- [ ] Verify legacy profile migration, removal of the old secret, and path resets.
- [ ] Confirm that deleting an OpenSCP profile leaves the remote and user data intact.

Offset-based resume, server-side copy, and the previous Google Docs export are outside the advertised capabilities. Acceptance requires these manual checks even when the automated tests pass.

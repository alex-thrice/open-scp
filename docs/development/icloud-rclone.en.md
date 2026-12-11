# Advanced rclone configuration for Google Drive and iCloud Drive

[Русский](icloud-rclone.md)

This reference is for developers and maintainers. For setup in the interface, see the [iCloud Drive user guide](../user/icloud.md).

## Executable and configuration paths

OpenSCP looks for the executable in this order. It uses the saved OpenSCP setting first, then `OPENSCP_RCLONE_PATH`, then `rclone` on `PATH`. For regular users, the setup guide uses **Settings → Advanced → Google Drive / iCloud Drive / rclone**.

For local development, set the path in the process environment.

```powershell
$env:OPENSCP_RCLONE_PATH = 'C:\Tools\rclone\rclone.exe'
```

OpenSCP uses the standard rclone configuration. To use a nondefault location, set `RCLONE_CONFIG` to an absolute path before launching the application. For an encrypted configuration, set `RCLONE_CONFIG_PASS`. The child process runs with interactive config password prompts disabled.

Executable and config paths are set outside profiles and imports. The saved executable path is local to the computer and stays out of profile exports.

## Google Drive

Set up `drive` remotes outside OpenSCP with your own OAuth client. The application uses the existing remote and keeps Google OAuth tokens out of its database. It discovers `drive` and `iclouddrive` remotes separately and uses the remote name as a label without verifying the account email. Deleting an OpenSCP profile leaves the Google remote and its credentials intact. [Google Drive and rclone setup](google-oauth.en.md)

## iCloud sign-in and recovery

OpenSCP performs setup through the external rclone executable. It sends the password to `rclone obscure -` through stdin and supplies later responses and state in the child process environment. Secrets stay out of command arguments. Cookies, opaque sign-in state, and raw rclone messages stay outside the renderer.

If the user cancels, the application tries to remove the unfinished remote it created and leaves existing remotes intact. After a successful sign-in, the remote stays in rclone even if the user later cancels editing the OpenSCP profile. An interrupted application run can leave an unfinished remote behind. Inspect and remove it through `rclone config`.

To use a configured `iclouddrive` remote, select an existing connection in OpenSCP. You can also set up a remote through `rclone config`. After changing a remote externally, run **Check rclone** in the application's advanced settings.

When a trust token expires, you may need to sign in again. To recover an existing remote, run `rclone config reconnect NAME:` with the actual remote name, then reconnect the OpenSCP pane. For session lifetime and Advanced Data Protection (ADP) requirements, see the [rclone iCloud Drive documentation](https://rclone.org/iclouddrive/).

Verify real accounts and platforms separately. [iCloud Drive acceptance testing](../testing/icloud.en.md)

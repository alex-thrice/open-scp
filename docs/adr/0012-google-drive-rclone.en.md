# ADR 0012: Google Drive through configured rclone remotes

[Русский](0012-google-drive-rclone.md) · English

- Date: 2026-11-16.
- Status: accepted. Supersedes the direct Google OAuth and API decision in [ADR 0010](0010-google-drive-identity-oauth.en.md).

## Rationale

The shared OpenSCP OAuth client received a requirement for an annual paid CASA audit. The project will no longer pursue that public verification path. Google Drive access uses an external rclone installation with a connection configured by the user. This changes the architecture and setup process. Google rules still apply to the application and user-managed OAuth projects where relevant.

## Decision

Retain a separate `google` provider kind and run file operations through rclone. The Google profile selects a `drive` remote, and iCloud uses `iclouddrive`. Different remote names distinguish accounts and roots. The application still verifies configuration at connection time, since remote names cannot establish user identity.

Share process launch and the streaming adapter with iCloud. Google uses absolute paths relative to its remote. Remove the embedded OAuth client, Google API transport, and in-app token storage. Existing profiles require remote selection, saved credentials are removed, and `gdrive:` addresses are reset.

The integration does not rely on rclone's shared OAuth client ID. [rclone warns of its retirement in 2026](https://rclone.org/drive/#making-your-own-client-id) and requires users to create their own client. rclone's documentation covers setting up the remote. OpenSCP lets users select a remote they have already configured.

## Consequences and limitations

Users install rclone separately and manage credentials in its configuration. To switch accounts, select another remote or edit rclone's configuration. Removing a profile preserves the remote.

Support ordinary files and folders, streaming reads and writes, rename, and trash. Google Docs and shortcuts are hidden and the historical export and re-import of native documents is unavailable. Reject ambiguous names. Do not advertise offset resume or direct server-side copy. Live account and platform acceptance remain separate.

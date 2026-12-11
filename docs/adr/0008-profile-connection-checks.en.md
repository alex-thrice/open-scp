# ADR 0008: Common connection check in the profile editor

[Русский](0008-profile-connection-checks.md) · English

- Status: accepted at the owner's request.
- Date: 2026-10-19.

## Context

T31 provided a check button only for Mail.ru. The owner requested the same check for SFTP, FTP, S3, and Mail.ru, plus a way to return to the connection list from the Mail.ru editor.

## Decision

- Replace the Mail.ru-specific `test-mailru-profile` IPC command with `test-profile`, which takes a saved profile ID. The button saves settings and secrets first, as the previous Mail.ru check did.
- Create a dedicated provider in main, connect, and try to read the initial directory or S3 bucket and prefix. Always close it in `finally`. Keep pane sessions, paths, and the queue untouched. The check creates no remote files and cannot confirm write access.
- Return a typed `connectionTest` result that reports success or requests confirmation of an unknown SSH key with its address, port, and fingerprint. Exclude secrets.
- For SFTP, main remembers the unknown key presented by the server and the profile settings. A repeat command may include an explicitly confirmed `trustFingerprint`. Main accepts it only if the key matches the pending confirmation and the profile has not changed. A previously trusted key that changes cannot be replaced this way. The new connection checks the live key again.
- All forms share check labels and result or confirmation UI. Correct invalid passwords in the same form. SSH agents and keys use the existing credential mechanism, so checks require no separate secret storage.

## Consequences

The editor stays open after checking. Changing a field clears the result. Editing buttons are disabled during saving and checking. Saved profiles and database formats stay the same. IPC adds a command and an optional result field.

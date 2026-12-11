# ADR 0010: Google Drive OAuth, object addresses, and resumable uploads

[Русский](0010-google-drive-identity-oauth.md) · English

- Date: 2026-10-19.
- Status: superseded by [ADR 0012](0012-google-drive-rclone.en.md) on 2026-11-16.

This record preserves the historical decision for T33. The current integration uses user-configured rclone remotes as described in ADR 0012.

## Decision

Use Drive API v3 and My Drive with Desktop app OAuth in the default browser, PKCE S256, and a one-time callback on `127.0.0.1` with a dynamic port. The shared T32 OAuth service receives the Google parameters `access_type=offline` and `prompt=consent select_account`, a case-insensitive bearer scheme, and an optional desktop client secret. The latter is not treated as a confidential server key. Web and service-account credentials are excluded. Supply the client ID and desktop secret outside the repository through `.env.local` or GitHub Actions. Keep tokens and refresh in main and safeStorage, and coalesce concurrent refreshes.

Browsing all of My Drive requires the restricted scope `https://www.googleapis.com/auth/drive`. `drive.file` covers selected and created files only. Registration, test users, and verification of the public app are external release dependencies. The owner created the OAuth client and supplied values that are set only in the ignored `.env.local` file. Validate API, consent, test-user setup, and live sign-in separately.

A `google` path contains a chain of IDs and names, `gdrive:/<id>~<encoded-name>/…`. An ID identifies the existing object and the preceding ID identifies its parent. Names are used for display. A new object's final segment has no ID and always specifies its exact parent. These addresses receive no POSIX normalization. The chain must belong to the My Drive root. Show shortcuts separately without following them. Exclude Shared Drives and the external Shared with me tree.

Listing, selection, rename, trash, and overwrite retain the exact ID. When several objects share a name, the queue requires the user to select the ID to replace. Arbitrarily choosing the first item is prohibited. Allocate a new object's ID in advance with generateIds and retain it across retries so a lost response cannot create a hidden duplicate. Overwrite uses PATCH media on the selected ID without first deleting it. DELETE in the UI sends the object to trash.

Stream ordinary files. Resumable uploads use sequential chunks in multiples of 256 KiB and a bounded buffer. Check the service's `Range` before resuming. Restrict session URLs to the Google upload origin and keep them only in memory for the current run. Check the source for changes. If safe offset reads are unsupported, restart the transfer. An expired session requires explicit restart. Verify the source before sending the final chunk. An uncertain finalization outcome requires verification.

Export Google Docs, Sheets, and Slides only with an explicit command and a chosen format. Overwriting a native document with binary content is prohibited. The API limits exports to 10 MiB. Buffer prepared exports within that limit and a count limit so the shared transfer contract has a known size. Large ordinary files are never buffered in full. Pass object capabilities to the UI and recheck them in main. Download and modification restrictions must be enforced.

Validate API requests, uploads, and redirects independently. Do not forward Bearer tokens to signed hosts. GET allows bounded retry and backoff. Mutations are never retried blindly. Cover results with OAuth and API fixtures, ID, conflict, and resume tests, and Electron. Track live accounts and OAuth verification separately in T33.

## Sources

- [Desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app).
- [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).
- [File IDs, names, and capabilities](https://developers.google.com/workspace/drive/api/reference/rest/v3/files).
- [Resumable upload](https://developers.google.com/workspace/drive/api/guides/manage-uploads).
- [Download and export](https://developers.google.com/workspace/drive/api/guides/manage-downloads).

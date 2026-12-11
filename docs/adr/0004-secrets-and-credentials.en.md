# ADR 0004: Storing secrets and credentials

[Русский](0004-secrets-and-credentials.md) · English

- Status: accepted
- Date: 2026-08-30

## Context

SFTP and S3 profiles may contain passwords, passphrases, secret keys, and session tokens. SQLite is suitable for non-secret metadata. The renderer and logs must never receive secrets, and unavailable system encryption must never trigger a silent plaintext fallback.

## Decision

Store the profile separately from the secret. It contains only a `SecretReference`. A main-process service built on Electron `safeStorage` handles encryption and decryption. Keep encrypted values as opaque blobs as needed. Plaintext secrets must never appear in SQLite, renderer state, logs, fixtures, or snapshots.

Before saving, the service checks whether a secure backend is available. If encryption is unavailable, reject the save with a clear typed error. Plaintext fallback is prohibited. Deleting a profile deletes its linked secret. A corrupt blob prompts for credentials again without displaying its contents.

## Consequences

- Secret protection relies on system mechanisms for each platform.
- Profiles can be exported without secrets and moved independently.
- Changing the bundle identifier can break access to previously saved values. Plan it before releasing.
- Integration tests must verify the `safeStorage` backend on every platform.

## Rejected alternatives

- **Plaintext in SQLite or JSON.** It provides no confidentiality and is prohibited.
- **Custom encryption with the key next to the database.** It offers no meaningful protection once the user profile is compromised.
- **Passing credentials to the renderer.** It extends the trust boundary and exposes secrets to UI code and developer tools.
- **Automatic plaintext fallback.** It silently degrades security.

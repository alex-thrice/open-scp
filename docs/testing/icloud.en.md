# Test iCloud Drive

[Русский](icloud.md)

[User guide](../user/icloud.md).

## Developer checks

These automated scenarios run without real accounts.

```text
pnpm test
pnpm test:e2e -- tests/e2e/icloud-profile.spec.ts
```

For an optional smoke test with the real rclone binary, set `OPENSCP_TEST_RCLONE_BINARY` to its absolute path and run `pnpm test -- tests/providers/rclone-local.test.ts`. The test creates a local remote and disposable files and makes no requests to Apple.

Before acceptance, manually verify initial sign-in and 2FA, signing in again, Advanced Data Protection (ADP), two accounts, create/read/update/delete operations, empty and large files, Unicode, conflicts, offline behavior, cancellation, retry, and copying with every previously supported source on each target OS. T34 remains open.

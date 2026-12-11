# Yandex OAuth setup for builds and acceptance testing

[Русский](yandex-oauth.md)

This guide is for the application owner and developers building their own version. To connect Yandex Disk in an existing OpenSCP build, see the [user guide](../user/yandex.md).

## One-time app registration for the project owner

The build takes the application client ID from `OPENSCP_YANDEX_CLIENT_ID`. Keep its value out of the repository's source, tests, and documentation. A configured build needs no additional settings for ordinary sign-in. The public Yandex configuration confirms the callback and the three required scopes. A real sign-in still needs verification. Follow these steps to register the application again or ship your own build with a different ID.

1. Create an application **for authorization**. Set its name to `OpenSCP` and use the project owner's current contact email. [Yandex ID authorization guide](https://yandex.ru/dev/id/doc/ru/register-auth) · [Registration form](https://oauth.yandex.ru/client/new/id/)
2. Select **Web services** and set the exact redirect URI to `http://127.0.0.1:53682/oauth/yandex/callback`. This callback runs on the desktop application's loopback interface and requires no public server.
3. Under additional permissions, select **Yandex Disk REST API** and grant read access to the entire Disk (`cloud_api:disk.read`), write access anywhere on Disk (`cloud_api:disk.write`), and access to Disk information (`cloud_api:disk.info`). OpenSCP requests only these scopes.
4. Copy the public **Client ID**, which has 32 hexadecimal characters. OpenSCP takes only the ID and excludes the client secret from the build.

The **For API access or debugging** form fixes the callback at `https://oauth.yandex.ru/verification_code`, so use the authorization form for automatic sign-in. The public Yandex configuration confirms the app's callback and selected scopes. Verify that token issuance and refresh work by signing in with a real account. [Yandex API app registration guide](https://yandex.ru/dev/id/doc/ru/register-api)

For local development, copy `.env.example` to `.env.local` and set `OPENSCP_YANDEX_CLIENT_ID` to your value. Git ignores `.env.local`, and the build reads it automatically when you run `pnpm dev` or `pnpm package:win`. You can also set the variable directly in PowerShell. Replace the placeholder with your client ID.

```powershell
$env:OPENSCP_YANDEX_CLIENT_ID = 'CLIENT_ID_ИЗ_КАБИНЕТА'
pnpm dev
# Or build a package with the same public ID:
pnpm package:win
```

On Linux or macOS, use `OPENSCP_YANDEX_CLIENT_ID=<id> pnpm dev` or `pnpm package`. For GitHub Actions, go to **Settings → Secrets and variables → Actions → Variables → New repository variable** and create the repository variable `OPENSCP_YANDEX_CLIENT_ID`. Set it to the client ID from the Yandex developer console. The standard CI and packaging workflows already read `${{ vars.OPENSCP_YANDEX_CLIENT_ID }}`. Leave the client secret out of the workflow.

The build embeds the client ID only in the main bundle, where it is visible inside the package. Building without the ID disables sign-in. To override the value in an existing local build, set the same variable at runtime and restart OpenSCP.

The code exchange uses `state` and PKCE S256. Yandex documents exchanging a code with `code_verifier` without a client secret. Refresh sends only the client ID and the refresh token. Verify that the registered app can refresh tokens with a real account. If the service rejects the refresh, OpenSCP prompts the user to sign in again. The desktop package omits the client secret. [Yandex code exchange documentation](https://yandex.ru/dev/id/doc/ru/codes/code-url)

## Manual acceptance after registration

Use a separate folder with test data.

- [x] Verify the callback and scopes against the public Yandex configuration.
- [ ] Confirm sign-in without a client secret and identify the hosts that serve signed URLs.
- [ ] Sign in with two different accounts in separate profiles and panes, and cancel one sign-in.
- [ ] Restart OpenSCP and verify secure token storage and refresh.
- [ ] Verify refresh without a client secret. If refresh fails, sign in again.
- [ ] Create nested and empty folders, an empty file, and a file with Unicode characters and `%` in its name. Upload and download a large file and compare the SHA-256 hashes.
- [ ] Verify pagination, rename and move, moving items to the trash, and skip/rename/overwrite conflict choices.
- [ ] Cancel a transfer, check temporary files, and retry manually.
- [ ] Revoke authorization in Yandex ID and verify that the application prompts for sign-in again.
- [ ] Transfer files in both directions with local folders, Mail.ru, SFTP, FTP, and S3.
- [ ] Record the OS, date, and results in the T32 plan.

The automated OAuth and REST fixtures verify the implementation. T32 remains open until the application is registered and the service passes testing with a real account.

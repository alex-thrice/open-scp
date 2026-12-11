# Packaging and release procedures

[Русский](packaging.md) · [Documentation index](../README.md)

T19 and T20 covered installed packaging. The owner deliberately skipped T18, so
those development builds did not establish the T18 load targets or T21 release
readiness. At that stage, they were unpublished and did not update automatically.

## Identity and original resources

`electron-builder.cjs` and `scripts/package-config.cjs` define the packaging
contract. The development identity is `com.electron.openscp` and the development
product name is `OpenSCP`. The independently implemented source uses the MIT
license and the homepage is `https://github.com/alex-thrice/open-scp`. The
release bundle ID, publisher, and channel are configured separately. The
development maintainer email at `example.invalid` is a placeholder. Settings
for the new identity are isolated from earlier development builds.

`pnpm licenses:check` checks runtime dependencies and generates full notices.
`pnpm package` runs the same check and adds the MIT license,
`THIRD_PARTY_NOTICES`, and `licenses/` to each package. Electron and Chromium notices
are included as well.

`build-resources/icon-shapes.json` defines the original icon geometry.
`pnpm icons` generates reproducible PNG (16–1024), ICO, ICNS, and SVG files at
package time. The generator uses only local geometry and has no external image,
font, or WinSCP assets. `ssh2` uses pure JavaScript crypto. Its optional
`cpu-features` dependency and native install script are explicitly disabled.
The Windows Pageant helper runs from outside the ASAR archive.

## Local development builds

Install Node.js 24.20.0 and pnpm 11.24.0, then run `pnpm install --frozen-lockfile`.

```text
pnpm package:win       # native Windows x64, NSIS setup and portable
pnpm package:linux     # Linux x64, AppImage and DEB
pnpm package:mac       # Apple Silicon, DMG and ZIP, ad-hoc signing
pnpm test:packaging    # configuration contracts and icon generation
```

`pnpm package` selects the current platform. Artifact names carry the version
and architecture. Use `amd64` for the DEB and `x86_64` for the AppImage. Build
macOS packages on an arm64 Mac and sign on the target operating system.
Development mode ignores ambient CSC credentials. An ad-hoc Mac signature works
for testing. Gatekeeper trust requires the Developer ID release process.

NSIS installs per user without elevation or automatic launch, and uninstall
keeps settings. The portable build carries the program. DPAPI credentials stay
bound to the original user and machine.

The Linux DEB installs into `/opt/OpenSCP` and adds `/usr/bin/openscp` and a
desktop entry. The installer leaves setuid binaries, sandbox settings, and
sysctl untouched. Normal launch relies on unprivileged user namespaces.
Use FUSE for AppImage or run `--appimage-extract` and then
`squashfs-root/AppRun`.

## Signing and notarization

Run from a trusted, checked checkout.

```text
pnpm package:signed
```

The build fails before compilation if a required input is missing.

| Environment variable                   | Purpose                                                        |
| -------------------------------------- | -------------------------------------------------------------- |
| `APP_BUNDLE_ID`                        | Release reverse-DNS ID, distinct from the development ID       |
| `APP_PRODUCT_NAME`                     | Approved product name used for settings paths and Keychain     |
| `APP_PUBLISHER`                        | Release publisher                                              |
| `APP_HOMEPAGE`                         | Approved website                                               |
| `CSC_LINK`, `CSC_KEY_PASSWORD`         | Certificate with private key and its password                  |
| `APPLE_API_KEY`                        | macOS path to a temporary App Store Connect API key `.p8` file |
| `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` | macOS key ID and issuer                                        |

The Mac release uses **Developer ID Application**, hardened runtime, and
electron-builder signing and timestamps. Its sole entitlement is
`com.apple.security.cs.allow-jit` for Electron and V8. The build leaves
`get-task-allow`, disabled library validation, unsigned executable memory,
App Sandbox, and shared Keychain groups off. `preAutoEntitlements` is disabled
and strict verification is enabled. This package is for distribution outside
the Mac App Store.

The bundled `@electron/notarize` submits the application to Apple and staples
the ticket. Signing or notarization errors fail the signed candidate. After
copying from the DMG, the smoke script checks `codesign`, `stapler`, and `spctl`.
See [electron-builder's macOS options](https://www.electron.build/mac/) and
[Apple's notarization requirements](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution).

Supply signing secrets through a protected environment. Keep them out of Git,
literal command-line arguments, screenshots, and artifacts. Keep Developer ID,
bundle ID, and product name consistent across releases. A change requires
migration and Keychain testing. The signed candidate uses MIT for OpenSCP code.
Publishing is a separate workflow.

## CI

`ci.yml` verifies the source on three operating systems, including filesystems,
permissions, symlinks, storage policy, and packaging contracts. `packages.yml`
builds and smoke-tests installed or copied Windows x64, Ubuntu 22.04 x64, and
macOS 15 arm64 packages.

The macOS job uses the `release-signing` environment. Set the repository
variable `MACOS_SIGNING_ENABLED=true` to sign with Developer ID and notarize.
Leave it unset or set it to `false` for ad-hoc signing. Missing credentials or
notarization failure stops a signing-enabled release. Environment protection
rules also apply to ad-hoc jobs. The workflow explicitly checks the Mac
architecture and runs natively on arm64. See the [GitHub-hosted runner labels](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-the-job).

A Git tag beginning with `v` starts desktop packaging. The workflow creates
the GitHub Release after all platform checks pass and adds the Windows, Linux,
and macOS packages. The release description comes from
`docs/release/notes/<tag>.md` if present. Otherwise GitHub generates release
notes. Reruns update the packages and notes on the same release.

After a stable GitHub Release is published, [Publish Docker images](../../.github/workflows/docker-images.yml)
builds and checks Web, Admin API, and Admin UI for `linux/amd64` from the Git
tag's commit. It publishes `alexthrice/openscp-web`, `alexthrice/openscp-admin`,
and `alexthrice/openscp-admin-ui` with a version such as `1.1.0`. It uses
`DOCKERHUB_USERNAME` and the `DOCKERHUB_TOKEN` secret with write access to the
three repositories. To retry, select **Run workflow** on `master` and enter the
published GitHub tag, for example `v1.1.0`. A change to this workflow on
`master` also checks the latest stable release. A rerun verifies existing
images against the source commit SHA and uploads missing images.

Linux CI runs disposable OpenSSH and MinIO servers, checks both protocols in
both transfer directions, and reconnects after restart. Windows and macOS
hosted CI verifies launch, IPC, persistence, and decrypting a test value after
restart. The network checks use the Linux Docker fixture environment. A local
Windows full protocol run uses Docker Desktop.

`signed-packages.yml` only runs manually. The `ref` input accepts a trusted
branch, tag, or SHA and defaults to `master`. It uses `release-signing`.
The repository owner should configure protection rules, required reviewers,
and allowed branches and tags. This workflow produces candidate artifacts
without creating a GitHub Release.

Configure the identity with environment variables `APP_BUNDLE_ID`,
`APP_PRODUCT_NAME`, `APP_PUBLISHER`, and `APP_HOMEPAGE`. Use these secrets for
signing: `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `WINDOWS_CSC_LINK`,
`WINDOWS_CSC_KEY_PASSWORD`, `APPLE_API_KEY_CONTENT` as PEM,
`APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`. The temporary Mac `.p8` file has
mode 0600 and the cleanup step always removes it. Signing inputs are checked
before dependency installation. Only packages and updater metadata are
uploaded. User data, Keychain data, certificates, debug logs, and traces stay
out of artifacts. The Windows workflow checks Authenticode. The Mac workflow
checks the signed application, ticket, and Gatekeeper. The original local
implementation did not run hosted signing workflows.

## Installed package checks

On Windows, run from a checkout without an existing development installation.

```powershell
pnpm fixtures:up
./scripts/smoke-installed-windows.ps1 -InstallerPath ./release/openscp-0.3.0-win-x64-setup.exe -Protocols
pnpm fixtures:down
```

The script refuses to overwrite an existing installation. It installs NSIS
into a unique `release/installed-smoke-*` directory and uses temporary user
data. It transfers a Unicode file between Local and SFTP and between Local
and S3, then uninstalls and cleans up. Remote writes use unique names on
disposable fixtures.

You can check Linux packages from Windows with Docker Desktop.

```powershell
pnpm fixtures:up
docker build -f tests/packaging/Dockerfile -t openscp-packaging:t20 .
$artifactDirectory = (New-Item -ItemType Directory -Force release/linux-container).FullName
docker run --rm --init -e OPENSCP_INTEGRATION=1 --mount "type=bind,source=$artifactDirectory,target=/artifacts" openscp-packaging:t20
pnpm fixtures:down
```

The container builds a native Linux ELF, installs the DEB through dpkg, and
runs Electron as a non-root user under Xvfb with a separate D-Bus and GNOME
Keyring. TCP proxies connect test-only loopback endpoints to Docker Desktop
fixture ports. These are harness settings. A separate test starts Electron
with `--password-store=basic` and verifies refusal to save a profile or secret.
Only the container test uses `--no-sandbox` because Docker limits nested
namespaces. Native Ubuntu CI tests the normal sandbox. Keep that flag out of
desktop launchers and user instructions.

On macOS, run `bash scripts/smoke-installed-macos.sh release/<exact-name>.dmg`.
The script mounts the DMG read-only and copies the app to a separate directory.
Set up fixtures and `OPENSCP_INTEGRATION=1` for protocol checks. Set
`OPENSCP_SIGNED_BUILD=1` for signed checks.

`linux-keyring-smoke.sh` requires `OPENSCP_DISPOSABLE_KEYRING=1`. Run it in the
temporary container or CI environment, which sets the variable itself.
AppImage smoke tests the unpacked `AppRun` and works without FUSE.

## Pending T19 manual acceptance

Complete physical Apple Silicon acceptance with the owner's certificate and
approved ID on a clean macOS user account.

1. Download the signed DMG with a regular browser so it carries the quarantine
   attribute. Open in Finder and copy the app to Applications with normal
   Gatekeeper handling.
2. Run `codesign --verify --deep --strict`, `xcrun stapler validate`, and
   `spctl --assess --type execute` successfully. Launch from Finder.
3. Run installed SFTP and S3 smoke tests and check SSH agent authentication
   through `SSH_AUTH_SOCK`.
4. Save a test secret, quit, reopen, and connect. Repeat after updating to
   another build with the same IDs and Developer ID.
5. In a disposable account, sign a test copy with a different bundle ID and
   the same product name to target the same Keychain service. Give it a copy
   of the test ciphertext. It must not get plaintext without Keychain approval.
   Leave **Allow** and **Always Allow** untouched. Repeat with a different
   product name and signature.
6. Record macOS and CPU, Team ID, bundle ID, artifact hashes, storage backend,
   and outcomes. Keep test secrets out of the report.

Verify Keychain isolation independently of user-data paths. The safeStorage
guarantee depends on platform, signing, and user permissions. See the
[platform guide](../user/platforms.md) for user-facing details.

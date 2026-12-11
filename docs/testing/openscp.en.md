# OpenSCP rename, license, and CI verification

[Русский](openscp.md)

The checks ran on 2026-09-04. The `origin` remote is `https://github.com/alex-thrice/open-scp.git`. The interface and application name is OpenSCP. Technical names use `openscp` and environment variables use the `OPENSCP_` prefix.

| Check                                                            | Result                                             |
| ---------------------------------------------------------------- | -------------------------------------------------- |
| Frozen lockfile, pnpm 11.24.0                                    | Passed with dependency versions preserved          |
| ESLint, Prettier, TypeScript, and production build               | Passed on Windows                                  |
| Windows unit tests                                               | 116 passed, 1 POSIX-only skip                      |
| Packaging contracts                                              | 5 passed                                           |
| OpenSSH and MinIO integration                                    | 31 passed                                          |
| Windows Electron UI, including packaged smoke and both protocols | 7 passed, 1 Linux-only skip                        |
| Runtime license review                                           | 41 dependencies, all Windows ASAR packages covered |
| GitHub Actions syntax and expressions                            | Three workflows checked with actionlint 1.7.11     |

The Windows checks use Node.js 24.19.0 (allowed by `engines`), pnpm 11.24.0, and Electron 44.0.0. The Linux Docker build and GitHub CI use Node.js 24.20.0 from `.nvmrc`.

The Windows NSIS and portable builds completed. The NSIS install to a temporary directory, packaged smoke test with SFTP and S3, and removal of the test installation passed. Both binaries have Authenticode status `NotSigned`.

The Linux DEB and AppImage were built from the final source in Debian 12 on Docker Desktop. Both smoke tests passed for each package. They covered secure storage, restart, SFTP, S3, licenses, and rejection of the real `basic_text` backend. The test installed and removed the DEB and ran the AppImage through its extract and AppRun path. Linux unit tests finished with **115 passed and 2 Windows-only skips**. The container runs as a non-root user with Xvfb and a separate GNOME Keyring. Only the test container uses `--no-sandbox`. The desktop launcher runs without that flag, and native Linux sandbox behavior still requires verification.

## Artifacts

- `release/openscp-0.2.0-win-x64-setup.exe`
- `release/openscp-0.2.0-win-x64-portable.exe`
- `release/linux-container/openscp-0.2.0-linux-amd64.deb`
- `release/linux-container/openscp-0.2.0-linux-x86_64.AppImage`

The UI smoke test checks the Electron process name, window title, file operations, SFTP and S3 transfers, credential encryption, restart, and MIT and third-party notices in the packaged resources. All network credentials are fictitious. OpenSSH and MinIO bind to localhost only.

The development app and packages report the name OpenSCP. The build loads the electron-builder configuration once and generates dependency notices before packaging. When needed, it downloads the Electron 44 runtime to copy the Chromium notices.

## Limitations

This report covers local verification. Hosted GitHub Actions results are available under [Actions](https://github.com/alex-thrice/open-scp/actions). CI includes the macOS build and native smoke test. Local verification needs a Mac. Signing and notarization require the owner's certificates, so these packages are development artifacts. Older local binaries still have their original names, and their hashes do not apply to OpenSCP.

# T19/T20 verification on 2026-09-04

[Русский](packaging.md)

The owner asked to skip T18. This run did not cover T21 or publish artifacts.

## Local results

| Check                                                    | Result                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------- |
| Windows typecheck, ESLint, Prettier, and diff whitespace | Passed                                                     |
| Windows unit tests                                       | 116 passed, 1 POSIX-only skip                              |
| Linux unit tests (Debian 12, non-root)                   | 115 passed, 2 Windows-only skips                           |
| Packaging contracts and custom icons                     | 5 passed                                                   |
| OpenSSH and MinIO integration                            | 31 passed                                                  |
| Full Windows UI suite                                    | 7 passed, 1 Linux-only skip                                |
| Windows NSIS install → packaged smoke → uninstall        | Passed with separate installation and userData directories |
| Linux DEB install → packaged smoke → uninstall           | 2 passed                                                   |
| Linux AppImage extract → AppRun packaged smoke           | 2 passed                                                   |

The packaged smoke test checks secure IPC, renderer isolation from Node.js, Unicode and spaces in userData paths and file names, encryption, actual decryption after restart, local ↔ SFTP and local ↔ S3 round trips with content verification, saved host fingerprints, and reconnecting both profiles after restart. The passwords and keys belong to disposable localhost fixtures. On Linux, an additional test uses the real `basic_text` backend and verifies that the application displays the refusal, creates no profile, and writes no plaintext to SQLite. Separate unit tests cover unknown, empty, and future unverified backend identifiers, unavailable OS storage, and corrupt ciphertext.

The Linux checks ran the Linux ELF binary in a Debian 12 container on Docker Desktop/WSL2. The container uses a non-root user, Xvfb, and separate D-Bus and GNOME Keyring instances. Because nested namespaces limit the headless harness, only that harness passes `--no-sandbox`. The package and desktop launcher omit the flag. Local container smoke leaves the full range of Linux desktops, FUSE mounting, and native sandbox behavior unverified. The AppImage test uses the documented extract path. Native Ubuntu CI runs without the override.

After verification, the test removed the Windows NSIS installation and disposable test containers and network fixtures. Existing user profiles and the old portable executable stayed in place. The reproducible test environment is in `tests/packaging/Dockerfile`.

## Artifacts

This report covers builds from before the OpenSCP rename. The old sizes and SHA-256 hashes do not apply to the new packages. See the [rename report](openscp.en.md) for OpenSCP verification results. Older local binaries still have their original names.

## Still unverified

- T19 includes configuration, resources, a signing and notarization workflow, and smoke scripts. **macOS acceptance is still pending** and requires Apple Silicon and the owner's certificates and keys.
- The pending checks include Gatekeeper and Finder on a clean Mac, Keychain isolation from a different bundle ID, the macOS SSH agent, and a signed update. [Packaging checklist](../release/packaging.en.md)
- This verification added the hosted GitHub Actions workflows without running them or publishing from them.
- Packaged support for Pageant and Cygwin is unverified. The password-based protocol smoke covers only password authentication. [Platform limitations](../user/platforms.md)
- The unsigned Windows setup still triggers a SmartScreen warning.

# Product decisions

[Русский](open-product-decisions.md) · English

On 2026-09-04 the owner chose:

- Application name **OpenSCP**.
- Repository `https://github.com/alex-thrice/open-scp.git`.
- **MIT** license for independently developed code and assets.
- `openscp` as the npm and DEB technical name, Linux command, and artifact prefix.
- `OPENSCP_` as the environment variable prefix.

`THIRD_PARTY_NOTICES.md` records dependency license checks and required notices. Development remains independent of WinSCP's code and assets under [ADR 0005](../adr/0005-winscp-reference-boundary.en.md).

The final bundle identifier, publisher, and distribution channel still need a decision before a signed public release. The development ID is `com.electron.openscp`. GitHub Actions retains verification artifacts without publishing a GitHub Release.

A signed candidate requires `APP_BUNDLE_ID`, `APP_PRODUCT_NAME` (OpenSCP), `APP_PUBLISHER`, `APP_HOMEPAGE`, and certificates. The macOS development package has only an ad-hoc signature, which Gatekeeper does not trust. See [packaging instructions and acceptance](../release/packaging.en.md).

Settings for the new identity are stored separately. Move profiles with secret-free export and import, then enter credentials again. Automatic Keychain migration is out of scope.

# Documentation, website, and demos

[Русский](documentation.md) · [Documentation index](README.md)

## Where to publish each kind of material

| Material                                | Primary location                        | Other location                         |
| --------------------------------------- | --------------------------------------- | -------------------------------------- |
| Overview, features, and platform choice | Website                                 | Short overview and downloads in README |
| First connection and file copy          | Website, in English and Russian         | Versioned guides in `docs/user/`       |
| Screenshots                             | Main screenshot in README, site gallery | Source PNGs in `docs/images/`          |
| Short demos                             | Website, with video posters             | Scripts and capture commands in Git    |
| Installers and version history          | GitHub Releases                         | Download buttons on the website        |
| Bugs and suggestions                    | GitHub Issues                           | Link from the help page                |
| Builds, tests, architecture, and ADRs   | GitHub, under `docs/`                   | Source code link on the website        |
| Privacy and terms                       | Website, at `/privacy/` and `/terms/`   | Links from README where applicable     |

README explains what the application does, who it is for, where to download it,
and how to begin.

User-facing Markdown follows the README convention. An unqualified `.md` file
contains English, and `.ru.md` contains Russian. Link to the other language at
the beginning and to the same locale throughout the page. Identify external
help or technical references that use a different language.

User guides describe actions and results. Put OAuth registration, CI setup, and
implementation details in technical documentation. State product limitations
such as the lack of FTPS and the iCloud dependency on rclone.

Assume that readers of the cloud connection guides already have a service
account. Cover sign-in, approval of access, app passwords, and the setup of
external tools. Omit service account registration. A connection profile or app
password can be new while the account already exists.

Users set the rclone path, the choice of OpenSSH or PuTTY, and the path to PuTTY
through the OpenSCP interface. Environment variables, custom configuration, and
command-line setup belong in developer documentation.

The Google Drive guide covers installing rclone, choosing a configured remote, and
finding Google's instructions for setting up a personal OAuth client. OpenSCP
ships without a shared Google OAuth client. Detailed commands and OAuth project
configuration belong in the technical guide. Google policies apply, and the
retired shared rclone client is unavailable. The guide and website should both
state current limits on file operations.

The website lives in the Git-ignored local directory `site/vps/openscp-site/`.
Keep it outside application commits. Build the public site separately from local
OAuth test sites and recordings used for Google verification.

## Website languages

- The Russian version keeps `/`, `/privacy/`, and `/terms/`.
- The English version uses `/en/`, `/en/privacy/`, and `/en/terms/`. The guide is
  available at `/guide/` and `/en/guide/`.
- An external script on Russian URLs chooses a language on the first visit. It
  checks `navigator.languages` for the first supported language, with English as
  the fallback. English URLs always serve English text.
- The Русский / English switcher stores the choice in `localStorage`, ahead of
  the browser preference. Ordinary links work when storage is disabled.
- Every page and language link works without JavaScript. The source HTML contains
  all text. The privacy policy explains language selection and local storage.
- Language selection works without geolocation or IP lookup.

## Screenshots and recordings

The capture runs the Electron app with synthetic files, reserved
`*.example.com` addresses, a separate profile, and a confined local root.
The gallery profiles stay disconnected. The file copy transfers actual
fixture files and checks their contents. Recordings of cloud-service acceptance
are kept separately.

```bash
pnpm docs:media
pnpm docs:media -- --video
pnpm docs:media -- --video --language=en
```

English and Russian PNGs are saved to `docs/images/`. Clips are saved to the
Git-ignored `test-results/documentation-media/` directory.

| Clip                       | Contents                                            | Placement      |
| -------------------------- | --------------------------------------------------- | -------------- |
| `copy-{en,ru}.webm`        | Selection, F5, destination check, result, and queue | Start of guide |
| `connections-{en,ru}.webm` | Profile folders and searching synthetic servers     | Connections    |
| `appearance-{en,ru}.webm`  | Settings and changing the theme                     | Interface      |

Video recording requires Playwright's FFmpeg. Run `pnpm exec playwright install ffmpeg`.
Linux needs a graphical session or Xvfb and a keyring, as it does for UI tests.

Show each video with playback controls, a poster, explanatory text, and
`preload="none"`. Keep autoplay off and keep videos out of the application's
Git history. Refresh screenshots after visible interface changes. Use separate
recordings and posters for each UI language. Keep product demos separate from OAuth
verification recordings. Real accounts used for Google verification stay off the
website.

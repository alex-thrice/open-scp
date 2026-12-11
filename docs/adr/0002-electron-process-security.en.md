# ADR 0002: Secure Electron process boundaries

[Русский](0002-electron-process-security.md) · English

- Status: accepted
- Date: 2026-08-30

## Context

The renderer displays file names and other data from untrusted remote sources. Direct access to Node.js, Electron, or arbitrary IPC channels could turn a UI vulnerability into system operations or disclosure of secrets.

## Decision

Create windows with `nodeIntegration: false`, `contextIsolation: true`, and the sandbox enabled. The renderer imports neither Electron nor Node.js. Preload uses `contextBridge` and exposes only a predefined typed API. Main remains the only process with access to the file system, network, SQLite, and the secure credential store.

Enumerate future IPC channels statically, validate requests and responses at the main-process boundary, and return safe typed errors. Block external navigation and new windows by default. The production CSP must exclude `unsafe-eval`.

## Consequences

- Compromising the renderer provides no direct access to system APIs.
- Every system operation requires an explicit preload contract and a main handler.
- IPC contracts and validation add code and give reviewers a boundary they can verify.
- Electron features incompatible with the sandbox cannot be added to the renderer as a workaround.

## Rejected alternatives

- **`nodeIntegration: true`.** It makes prototypes simpler and unacceptably extends the consequences of XSS and processing untrusted data.
- **Exposing the full `ipcRenderer` object.** It lets the renderer pick arbitrary channels and provides no minimal API.
- **Storing secrets or opening SQLite in the renderer.** It exposes sensitive data to UI code and developer tools, so it is prohibited.

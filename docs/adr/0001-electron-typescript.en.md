# ADR 0001: Electron and TypeScript as the application foundation

[Русский](0001-electron-typescript.md) · English

- Status: accepted
- Date: 2026-08-30

## Context

The application needs a common desktop runtime for Apple Silicon macOS, Windows, and Linux. It also needs a dual-pane interface and access to streaming I/O, the system credential store, and network protocols. The team must be able to develop the interface and system components independently while keeping strict contracts between them.

## Decision

Use Electron, React, Vite, and TypeScript with strict settings. Split the code into main, preload, renderer, and shared. Main owns system resources and providers, renderer contains the UI, and preload exposes a narrow typed bridge. Shared contains contracts that have no dependency on Electron, Node.js, the AWS SDK, or ssh2.

Install dependencies with pnpm using the pinned lockfile. Specify the Node.js LTS and pnpm versions explicitly in the repository. Use Vite to build the renderer, electron-vite to build the Electron processes, and electron-builder to produce platform packages.

## Consequences

- The three target platforms share a stack and most of the code.
- Processes can share types independently of their implementations.
- The runtime size and regular Electron updates are part of the maintenance cost.
- Native dependencies must be verified for every target platform and architecture.
- Linting, tests, and code review must maintain the process boundaries.

## Rejected alternatives

- **Native applications for each platform.** They would offer better access to platform APIs, but would require three implementations and make consistent behavior harder to maintain.
- **Tauri.** It would reduce package size while adding a second primary language and a different integration model for the chosen JavaScript protocol libraries.
- **A web application.** It would require a separate privileged component to provide the necessary access to the local file system, system secrets, and network protocols.

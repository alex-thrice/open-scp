# ADR 0003: File system providers and the capability model

[Русский](0003-provider-and-capability-model.md) · English

- Status: accepted
- Date: 2026-08-30

## Context

The local file system, SFTP, and S3 differ in how they represent paths and directories and how they rename, copy, and resume transfers. A shared interface that assumes POSIX semantics would either promise operations S3 cannot perform or hide useful capabilities of individual protocols.

## Decision

Introduce a common `FileSystemProvider` for the connection lifecycle, list and stat, creation, deletion, rename, and streaming I/O. Each instance publishes `ProviderCapabilities` covering real directories, permissions, symbolic links, atomic rename, server-side copy, multipart upload, safe resume, modification time, and checksums.

`ProviderPath` is a discriminated union that retains the provider type. Shared code must apply only the path rules appropriate to each provider. The UI and Transfer Engine check capabilities before offering or executing commands. Keep the protocol-specific reason for diagnostics and return a normalized safe error to the caller.

## Consequences

- The UI can hide or replace unsupported commands.
- S3 does not simulate real directories or atomic rename.
- Providers share a set of contract tests and retain separate protocol tests.
- Each new provider requires an explicit description of its semantics and capabilities.

## Rejected alternatives

- **A common POSIX-like interface.** It models S3 incorrectly and creates a risk of data loss in composite operations.
- **Fully independent provider APIs.** They duplicate UI and Transfer Engine logic and make a common queue harder to support.
- **Detecting support with `try/catch`.** It makes the UI unpredictable and discovers unsupported functionality only after the operation starts.

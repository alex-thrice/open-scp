# ADR 0005: Boundaries for using WinSCP as a reference

[Русский](0005-winscp-reference-boundary.md) · English

- Status: accepted
- Date: 2026-08-30

## Context

The new product needs to support useful file-client workflows. The project's license was still undecided when this ADR was accepted. The WinSCP repository was available locally and could help explain observable behavior. Copying implementation details or assets creates licensing risk and undermines an independent architecture.

## Decision

Develop the product independently. WinSCP may be consulted only for its observable behavior and user workflows. Do not copy or adapt its source code, algorithms expressed as code, graphics, icons, UI strings, translations, test data, or documentation into the new repository.

Document requirements in your own words. Base the implementation on public protocol specifications and the chosen libraries' documentation. Any proposal to use WinSCP materials requires a separate licensing decision and documented review by the project owner.

On 2026-09-04, at the owner's request, the project adopted the OpenSCP name and connected the `https://github.com/alex-thrice/open-scp.git` repository. The owner selected MIT for the independent code after reviewing dependencies. `THIRD_PARTY_NOTICES.md` records notices and license boundaries. The final signing bundle identifier and public release channel remain separate decisions.

## Consequences

- Work can begin before selecting the new product's license.
- Similar user workflows do not imply copying a specific UI or implementation.
- The origin of requirements and external materials must remain traceable.
- Some behavior must be confirmed through independent tests and specifications.

## Rejected alternatives

- **Copy then replace.** Derivative material retains its licensing risk after cosmetic changes.
- **Use WinSCP assets as temporary placeholders.** Temporary assets often reach history and packages, so this is also prohibited.
- **Wait for the product license before starting any work.** Development can proceed independently as long as no release is published before a license is selected.

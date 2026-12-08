# Changelog

All notable changes to Botlake CLI are documented in this file.

## 0.3.5 - 2026-12-08

### Security

- Update bl to serde\_json 1.0.157 (d4566ce)

  Addresses RUSTSEC-2026-0649, RUSTSEC-2026-0650, and RUSTSEC-2026-0659 in the JSON library used by bl. The supervisor and wire protocol are unchanged.

  - **Adoption (optional):** Upgrade with brew upgrade codethread/botlake/botlake. The next bl invocation uses the patched client; no supervisor restart or lake dependency change is required.

## 0.3.4 - 2026-12-04

### Changed

- Reduce bl startup time with a native Rust client (faa9f9a)

  The Rust bl client keeps the existing flags, workspace routing, terminal help and JSON/NDJSON output. The Go supervisor and its wire protocol are unchanged. On an Apple M4, median end-to-end latency for bl node list --limit 1 fell from 4.74 ms to 3.02 ms across twelve running lakes.

  - **Adoption (optional):** Upgrade with brew upgrade codethread/botlake/botlake. The next bl invocation uses the new client; no supervisor restart or lake dependency change is required to use it. Rust is a build-only dependency.

## 0.3.3 - 2026-11-19

### Added

- Edit the running supervisor's environment (5776de0)

  Use botlake env add NAME=VALUE to add or replace a variable, and botlake env remove NAME to unset it. New processes that inherit the supervisor environment see those changes; running processes and caller-supplied environments stay unchanged. Edits last until the supervisor exits.

  - **Adoption (optional):** Upgrade both CLIs through Homebrew. The commands become available after a one-time, explicit restart into this release. Installing the release does not restart the supervisor.

## 0.3.2 - 2026-11-13

### Fixed

- Omit empty lake process lists from status (f812606)

  botlake status includes a lake in activeProcesses only when it has nonterminal supervisor-owned processes. Nonempty lists, including custody retained for stopped lakes, are unchanged. With no active custody records, activeProcesses is an empty object.

  - **Adoption (optional):** Upgrade both CLIs and explicitly restart the supervisor after active work finishes to receive the quieter status output. Installing the release does not restart a running supervisor.

## 0.3.1 - 2026-11-13

### Added

- Report the core-owned lake wire version per lake (58c91a6)

  Each published lake reports lakeWireVersion beside coreVersion in status members, lake list, selected-lake status and lifecycle acknowledgements. The value comes from the validated runner handshake, not lake configuration. Top-level protocolVersion still describes CLI-supervisor requests. Startup wire mismatches report supervisor and lake versions before extension activation.

  - **Adoption (optional):** Upgrade both CLIs and explicitly restart the supervisor after active work finishes to see members\[\].lakeWireVersion. Runtime 0.4.0 independently removes minimumCore from lake configuration; remove that field before upgrading the runtime. Core requirements belong in package dependencies and extension peer dependencies.

## 0.3.0 - 2026-11-13

### Changed

- Report Core versions per lake in status (aca09fd)

  Each published lake member carries its own loaded coreVersion, including in lake list and lifecycle acknowledgements. botlake status reports botlakeVersion for the running Go supervisor instead of supervisorVersion, and no longer samples one lake for a top-level coreVersion.

  - **Breaking:** botlake status replaces supervisorVersion with botlakeVersion and removes its top-level coreVersion. Read members\[\].coreVersion for each lake instead.
  - **Adoption (required):** Update status consumers to read botlakeVersion and members\[\].coreVersion. Upgrade the CLI, then explicitly restart the supervisor after active work finishes and start your lakes again; the running supervisor retains its previous status schema until replaced.

## 0.2.0 - 2026-11-13

### Added

- First tagged Go CLI release (192c363)

  Install botlake and bl together through the codethread/botlake Homebrew tap. botlake manages the Go supervisor and lake lifecycle; bl routes structured operations to each lake's Bun runtime. Lake startup and JavaScript evaluation use the selected workspace's installed Core. The formula supports an explicitly started Homebrew service; installation does not start the supervisor or select extensions.

  - **Adoption (optional):** Tap https://github.com/codethread/botlake as codethread/botlake, then install codethread/botlake/botlake. Finish active work before explicitly restarting an existing supervisor; start its lakes again after replacement. Core and extensions remain lake-local dependencies.

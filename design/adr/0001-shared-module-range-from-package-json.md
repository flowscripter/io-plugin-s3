# 0001: Read the Shared Module Range From package.json

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

The plugin declares the `@flowscripter/pluggable-io-framework-api` range it supports in `sharedModules`, and the same range is the package's peer dependency. Keeping two copies means a developer can change `package.json` and forget the plugin source.

## Decision

The plugin imports `../package.json` (`with { type: "json" }`) and sets `sharedModules` from `peerDependencies["@flowscripter/pluggable-io-framework-api"]`. `tsconfig.json` enables `resolveJsonModule`, so `tsc` copies `package.json` into `dist/`, where the built plugin reads it. A test checks the built plugin declares the peer range.

## Consequences

- `peerDependencies` is the only place the range is edited.
- `dist/package.json` is a build-time snapshot of `package.json` and ships in the npm package. It has the same `type` as the root, so module resolution is unchanged.
- The whole `package.json` ends up in a consumer's bundle; it is small.

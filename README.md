# io-plugin-s3

[![version](https://raw.githubusercontent.com/flowscripter/io-plugin-s3/badges/version.svg)](https://github.com/flowscripter/io-plugin-s3/releases)
[![build](https://github.com/flowscripter/io-plugin-s3/actions/workflows/release-bun-library.yml/badge.svg?branch=main)](https://github.com/flowscripter/io-plugin-s3/actions/workflows/release-bun-library.yml?query=branch%3Amain+is%3Asuccess)
[![coverage](https://raw.githubusercontent.com/flowscripter/io-plugin-s3/badges/coverage.svg)](https://github.com/flowscripter/io-plugin-s3/blob/badges/coverage.md)
[![docs](https://raw.githubusercontent.com/flowscripter/io-plugin-s3/badges/docs.svg)](https://flowscripter.github.io/io-plugin-s3/index.html)
[![license](https://raw.githubusercontent.com/flowscripter/io-plugin-s3/badges/license.svg)](https://github.com/flowscripter/io-plugin-s3/blob/main/LICENSE)

> Amazon S3 source/sink plugin for [pluggable-io-framework](https://github.com/flowscripter/pluggable-io-framework)

## Key Features

- A provider factory for the `s3` protocol with the `js` payload kind,
  built on the AWS SDK (`@aws-sdk/client-s3` and `@aws-sdk/lib-storage`).
- Self-contained locations: `bucket`, `region`, `endpoint`, `path`, an
  optional `filename` or glob `pattern`, and optional credentials
  (`accessKeyId`, plus `secretAccessKey` and `sessionToken` marked
  secret). Without credentials the AWS SDK's default provider chain is used.
- Works with S3-compatible stores: an `endpoint` switches to path-style
  addressing.
- Tries to behave like the local filesystem provider for every operation.
  Containers are key prefixes: writes and `createContainer` create missing
  parent `key/` markers, `list` reports folders as a local listing would,
  `delete` removes a folder's marker and everything under it, and a key is
  never made both a file and a folder (see [Behaviour](README/behaviour.md)).
- Readable handles are [`RangeReadable`](https://flowscripter.github.io/pluggable-io-framework-api/interfaces/RangeReadable.html) through ranged `GetObject` requests.
- Writes stream through the SDK's `Upload`, and multipart transfers use a
  real S3 multipart upload within S3's limits (5 MiB to 5 GiB parts, at most
  10000 parts).
- The multipart writer is resumable: its token holds the upload id and
  completed parts, and resuming confirms them with `ListParts`.
- Server-side `CopyObject` for copies and moves within a bucket.
- `getNativeLocator` returns a presigned `GET` URL (or `PUT` with
  `write: true`) for native tools, valid for `expiresInSec` (default one
  hour, at most 7 days), see
  [behaviour](./README/behaviour.md#native-locators).
- `getProperties` reports size, last modified, content type, etag, storage
  class and tags; `setProperties` changes content type, storage class and
  tags, keeping the object's encryption settings and content headers but not
  its ACL (see [behaviour](./README/behaviour.md#properties)).

## Usage

The package ships `tsc` output with type declarations in `dist/` (Bun
resolves `index.ts` directly). `@flowscripter/pluggable-io-framework-api` is a
peer dependency: the host supplies it with [`registerSharedModules`](https://flowscripter.github.io/dynamic-plugin-framework/functions/registerSharedModules.html) from
[dynamic-plugin-framework](https://github.com/flowscripter/dynamic-plugin-framework),
and the plugin declares the API range it supports in `sharedModules`, read at
build time from that peer dependency in `package.json`, so a host which does not
supply a matching version rejects the plugin.

Install the plugin where a
[pluggable-io-framework](https://github.com/flowscripter/pluggable-io-framework)
host discovers plugins, then address objects with `s3://` locations
(`registry` is a discovered `ProviderRegistry`):

```typescript
const { source, dest, options } = await registry.createProvidersForTransfer(
  "file:///tmp/report.csv",
  "s3://media/reports/",
);
await copy(source.provider, source.target, dest.provider, dest.target, options);
```

## Further Details

- [Configuration](./README/configuration.md)
- [Behaviour](./README/behaviour.md)
- [Development](./README/development.md)
- [API Documentation](https://flowscripter.github.io/io-plugin-s3/index.html)

## Design Records

- [Architecture decision records](design/adr/) for decisions specific to this repo
- [Change specs and plans](design/changes/) from the agentic development workflow

## License

MIT © Flowscripter

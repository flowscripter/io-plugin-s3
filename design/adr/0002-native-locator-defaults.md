# 0002: Native Locator Defaults and Checks

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

`getNativeLocator` (pluggable-io-framework#20, io-plugin-s3#42) returns a presigned URL for a native tool. The API leaves the default validity to the provider, and the issue asks for paths escaping the provider root to be rejected as in the other methods. S3 keys have no root to escape, and a presigned PUT signed by the SDK with its default checksum settings carries the CRC32 of an empty body.

## Decision

- The default validity is 3600 s. `expiresInSec` must be a whole number from 1 to 604800 (the SigV4 maximum); anything else is a `PermanentIOError` rather than an SDK error.
- The bucket root and keys that `isSafeRelativePath` rejects (`.` or `..` segments, backslashes, NUL) are refused, because a tool or proxy that normalises the URL path would request a different key.
- A write locator creates the parent folder markers and fails on a folder, as `getWritableStream` does, so a tool's upload leaves the same folders as a provider write.
- The checksum headers are dropped from the URL, so any body can be uploaded.

## Consequences

- An hour covers a long-running tool without leaving a URL usable for days; callers pass `expiresInSec` for anything else.
- A write locator makes requests (HeadObject, PutObject for markers, ListObjectsV2) and has side effects even if the tool never uploads; a read locator makes none and does not check the object exists.
- Uploads through a PUT locator get no SDK-computed checksum; S3 still checks the body against `Content-MD5` if the tool sends one.

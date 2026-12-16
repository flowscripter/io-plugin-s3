# Behaviour

## Local Filesystem Semantics

The provider tries to behave like the local filesystem provider
(`io-plugin-filesystem`) for every operation, so a transfer gives the same
result whichever side is S3. The sections below describe how each
operation does that and the few places where it can't.

## Containers

A container is a key prefix: `dir` holds every object whose key starts
with `dir/`, and the empty key is the whole bucket. Folders use zero-byte
`key/` marker objects (the form S3 consoles show as folders).

- Writing an object (`getWritableStream` or `getMultipartWriter`) first
  creates the marker of each parent folder that has none, like `mkdir -p`:
  writing `p/x/y.txt` creates `p/` and `p/x/`. Existing markers and objects
  are left as they are, and a write at the bucket root creates none.
- `createContainer` creates the folder's marker and its parents' markers.
- Direct copies and moves create the markers of the destination's parents
  before copying.
- A key is never both a file and a folder, as on a local filesystem. A
  write, `createContainer` or direct transfer fails with [`PermanentIOError`](https://flowscripter.github.io/pluggable-io-framework-api/classes/PermanentIOError.html)
  when a parent folder it needs is an object (`p/x/y.txt` when `p/x` is an
  object), and a write fails when its key is a folder (writing `p` when
  objects or a marker exist under `p/`). `createContainer` fails when the
  key is an object. A direct transfer refuses to put an object where a
  folder is, or a folder where an object is. A folder copied onto an
  existing folder is merged into it, like `cp -r`. A folder moved onto an
  existing folder replaces it when that folder is empty (only its `key/`
  marker), like a local directory rename, and fails with
  [`PermanentIOError`](https://flowscripter.github.io/pluggable-io-framework-api/classes/PermanentIOError.html), changing nothing, when it has anything in it.
- `getProperties` reports a key as a container when it has no object of its
  own but has objects (or only its marker) under it.
- `list` without `recursive` reports direct children, with sub-prefixes and
  `key/` markers as containers. With `recursive` it reports every folder
  once, before the objects in it, whether the folder has a marker or is only
  implied by the keys under it.
- `delete` removes the object at a key and every object under it, including
  the folder's own marker and nested markers, in batches of 1000. Deleting
  the whole bucket is refused.

Known differences from a local filesystem:

- Deleting a key that doesn't exist succeeds, so a retried delete doesn't
  fail.
- A folder implied only by keys written without this provider (no `key/`
  marker) disappears with its last object.
- Keys written by other tools can still have an object `p` and objects
  under `p/`. The provider then reports `p` as an object, lists and
  transfers both, and still writes under a `p/` that has a marker.

## Reads

`readRange(start, end)` sends `GetObject` with `Range: bytes=<start>-<end - 1>`.
A range at or past the end of the object is an empty stream.

## Writes

`getWritableStream` streams through the SDK's `Upload`, which sends one
`PutObject` for a small body and a multipart upload for a larger one. This
path has no resume token, so a failed write restarts.

`getMultipartWriter` runs an S3 multipart upload directly: part `index`
becomes part number `index + 1`, parts upload concurrently, and the upload
completes once every part has finished.

- Its `resumeToken()` holds the upload id and the uploaded parts. The token's
  `offset` is the size of the parts before the first missing one.
- A failed write waits for the parts in flight and leaves the upload open.
- Passing the token as `getMultipartWriter(key, partSize, { resume })`
  confirms the uploaded parts with `ListParts`, skips them, and uploads the
  rest into the same upload.

Incomplete multipart uploads are kept by S3 (and billed) until completed or
aborted, so a bucket lifecycle rule to abort them after a few days is
recommended.

## Properties

`setProperties` changes content type and storage class by copying the object
onto itself with `CopyObject`, then replaces tags with `PutObjectTagging`.

- The copy keeps the object's metadata, its server-side encryption settings
  (`ServerSideEncryption`, `SSEKMSKeyId`, `BucketKeyEnabled`) and its
  `Content-Disposition`, `Content-Encoding`, `Content-Language`,
  `Cache-Control`, `Expires` and `WebsiteRedirectLocation` headers, read with
  `HeadObject`.
- The copy is conditional on the ETag from `HeadObject` (`CopySourceIfMatch`),
  so an object changed in between is not overwritten and the call fails.
- The copy does not keep the object's ACL: S3 gives the new copy the bucket's
  default ACL. Objects encrypted with a customer-provided key (SSE-C) can't be
  read with `HeadObject` without that key, so they are not supported.

## Direct Transfers

Two providers for the same bucket, region, endpoint and access key copy and
move with server-side `CopyObject` (limited by S3 to objects of up to
5 GiB per object). Like a folder copy or move on a local filesystem,
transferring `key` copies the object named `key`, if there is one, and every
object under `key/`, including the `key/` marker. A move then deletes each
source object it copied, which removes the source folder and its marker;
objects it did not copy are never deleted. A folder is not moved onto a
folder that has anything other than its marker in it. Transfers from or to the bucket
root, or into the source itself, are refused.

## Native Locators

`getNativeLocator(key, { write, expiresInSec })` returns a presigned
`https://` (or, with an `http://` endpoint, `http://`) URL that a native tool
such as ffprobe, mediainfo or curl can open itself, so no bytes pass through
the host process:

- Without `write` it is presigned for `GET`, so a tool can also send `Range`
  requests. Signing makes no request, so the object need not exist yet.
- With `write: true` it is presigned for `PUT`. As with `getWritableStream`,
  the parent folder markers are created first, and it fails with
  [`PermanentIOError`](https://flowscripter.github.io/pluggable-io-framework-api/classes/PermanentIOError.html) when `key` is a folder or a parent is an object. The
  URL carries no checksum, so the body can be anything.
- `expiresInSec` defaults to 3600 (one hour) and must be a whole number from
  1 to 604800 (7 days, the SigV4 maximum); anything else is a
  [`PermanentIOError`](https://flowscripter.github.io/pluggable-io-framework-api/classes/PermanentIOError.html). Temporary credentials (`sessionToken`) end the URL's
  validity when they expire, whichever is sooner.
- The bucket root and keys with `.` or `..` segments, backslashes or NUL
  are refused with [`PermanentIOError`](https://flowscripter.github.io/pluggable-io-framework-api/classes/PermanentIOError.html) (the same keys `list` skips as
  unsafe), since a tool or proxy that normalises the URL path would request
  a different key.

A presigned URL in a child process's argv is visible to other local users
through `ps`; use `io-gateway-http` instead where that matters.

## Errors

Failures without a response, timeouts, throttling, server errors and errors
the SDK marks retryable are reported as [`TransientIOError`](https://flowscripter.github.io/pluggable-io-framework-api/classes/TransientIOError.html), so the
framework retries them; other failures are [`PermanentIOError`](https://flowscripter.github.io/pluggable-io-framework-api/classes/PermanentIOError.html).

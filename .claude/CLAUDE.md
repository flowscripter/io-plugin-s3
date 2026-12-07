# io-plugin-s3 notes

- Created for pluggable-io-framework#18 Plan 3; now published as flowscripter/io-plugin-s3.
- `getMultipartWriter(key, partSize, opts?: { resume })` returns the API's `MultipartWriter<PayloadKind.Js> & ResumableWritable` (needs api ^3.1.0, commit e0d5c81); `bun.lock` still pins api 3.0.0 until 3.1.0 is published.
- `directCopy`/`directMove` are recursive (`supportsRecursiveDirectTransfer = true`): they copy `key`, every object under `key/` and the `key/` marker, and a move deletes exactly the keys it copied (never via `delete`, which sweeps the prefix).
- `setProperties` self-copy carries the HeadObject's SSE settings and content headers and is guarded by `CopySourceIfMatch`; ACLs are not preserved (documented in README/behaviour.md). The fake S3 (`tests/fixtures/fakeS3.ts`) stores those fields in `attributes` and enforces the ETag precondition.
- Folder semantics match the local filesystem provider (#35, #36): writes, `createContainer` and direct transfers create missing parent `key/` markers (HeadObject then PutObject, never overwriting); recursive `list` reports implied folders once (deduped with a Set) before their contents; `delete` sweeps the raw `ListObjectsV2` prefix, so it removes the `key/` marker and keys `list` would skip as unsafe. The fake S3 rolls every key containing the delimiter into `CommonPrefixes`, as real S3 does.

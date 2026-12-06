# io-plugin-s3 notes

- Created for pluggable-io-framework#18 Plan 3; now published as flowscripter/io-plugin-s3.
- `getMultipartWriter(key, partSize, opts?: { resume })` returns the API's `MultipartWriter<PayloadKind.Js> & ResumableWritable` (needs api ^3.1.0, commit e0d5c81); `bun.lock` still pins api 3.0.0 until 3.1.0 is published.
- `directMove` deletes only the exact source object with `DeleteObject`; `delete` stays recursive (prefix sweep), so never reuse it for a single-object move.
- `setProperties` self-copy carries the HeadObject's SSE settings and content headers and is guarded by `CopySourceIfMatch`; ACLs are not preserved (documented in README/behaviour.md). The fake S3 (`tests/fixtures/fakeS3.ts`) stores those fields in `attributes` and enforces the ETag precondition.

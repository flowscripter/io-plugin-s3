import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  PutObjectTaggingCommand,
  type S3Client,
  type StorageClass,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  type EntryProperties,
  type EntryPropertyChanges,
  type IOProvider,
  type MultipartWriter,
  type PartSizeConstraints,
  PayloadKind,
  PermanentIOError,
  type RangeReadable,
  type ResumableWritable,
  type ResumeToken,
  type StreamHandle,
} from "@flowscripter/pluggable-io-framework-api";
import type { S3Config } from "./schema/s3ConfigSchema.ts";
import { s3SettablePropertySchema } from "./schema/s3SettablePropertySchema.ts";
import { createMultipartWriter } from "./stream/createMultipartWriter.ts";
import { createReadableHandle } from "./stream/createReadableHandle.ts";
import { createWritableHandle } from "./stream/createWritableHandle.ts";
import { createS3Client } from "./util/createS3Client.ts";
import {
  containerPrefix,
  isSafeRelativePath,
  joinS3Key,
  normalizeS3Key,
} from "./util/s3Key.ts";
import { isNotFound, toIOError } from "./util/toIOError.ts";

const MIB = 1024 * 1024;

/** S3's multipart limits: 5 MiB to 5 GiB per part, at most 10000 parts. */
export const S3_PART_SIZE_CONSTRAINTS: PartSizeConstraints = {
  minPartSize: 5 * MIB,
  maxPartSize: 5 * 1024 * MIB,
  maxParts: 10000,
  defaultPartSize: 8 * MIB,
};

const DELETE_BATCH_SIZE = 1000;

/** Validity of a native locator when the caller gives no `expiresInSec`. */
export const DEFAULT_NATIVE_LOCATOR_EXPIRY_SEC = 3600;

/** The longest validity SigV4 allows for a presigned URL: 7 days. */
export const MAX_NATIVE_LOCATOR_EXPIRY_SEC = 7 * 24 * 3600;

/**
 * The SDK's default request checksum headers. On a presigned PUT they would
 * be signed into the URL as the checksum of an empty body, so any upload with
 * content would fail; leaving them both unhoisted and unsigned drops them
 * from the URL.
 */
const PRESIGN_OMITTED_HEADERS = [
  "x-amz-checksum-crc32",
  "x-amz-sdk-checksum-algorithm",
];

function containerProperties(): EntryProperties {
  return {
    size: undefined,
    lastModified: undefined,
    isContainer: true,
    properties: {},
  };
}

/**
 * Amazon S3 (and S3-compatible) source/sink provider for one bucket. Keys
 * are object keys; a container is a key prefix, so `dir` holds every object
 * whose key starts with `dir/`, and the empty key is the whole bucket.
 */
export class S3IOProvider implements IOProvider<PayloadKind.Js> {
  public readonly kind = PayloadKind.Js;
  public readonly supportsRecursiveDirectTransfer = true;
  readonly #config: S3Config;
  readonly #client: S3Client;

  public constructor(
    config: S3Config,
    client: S3Client = createS3Client(config),
  ) {
    this.#config = config;
    this.#client = client;
  }

  public get bucket(): string {
    return this.#config.bucket;
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    this.#client.destroy();
  }

  public joinKey(containerKey: string, name: string): string {
    return joinS3Key(containerKey, name);
  }

  /**
   * An object's properties, including its tags. A key with no object of its
   * own but with objects under `key/` is a container.
   */
  public async getProperties(key: string): Promise<EntryProperties> {
    const objectKey = normalizeS3Key(key);
    if (objectKey === "") {
      return containerProperties();
    }
    try {
      const head = await this.#client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: objectKey }),
      );
      const tagging = await this.#client.send(
        new GetObjectTaggingCommand({ Bucket: this.bucket, Key: objectKey }),
      );
      return {
        size: head.ContentLength,
        lastModified: head.LastModified,
        isContainer: false,
        contentType: head.ContentType,
        properties: {
          etag: head.ETag,
          storageClass: head.StorageClass ?? "STANDARD",
          tags: Object.fromEntries(
            (tagging.TagSet ?? []).map((tag) => [tag.Key, tag.Value]),
          ),
        },
      };
    } catch (error) {
      if (!isNotFound(error)) {
        throw toIOError(error, `HeadObject s3://${this.bucket}/${objectKey}`);
      }
    }
    const listing = await this.#call(
      `ListObjectsV2 s3://${this.bucket}/${objectKey}`,
      () =>
        this.#client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: containerPrefix(objectKey),
            MaxKeys: 1,
          }),
        ),
    );
    if ((listing.KeyCount ?? 0) > 0) {
      return containerProperties();
    }
    throw new PermanentIOError(
      `s3://${this.bucket}/${objectKey} does not exist`,
    );
  }

  /**
   * Lists the entries under a container, like a local directory listing.
   * Without `recursive`, only direct children are listed and sub-prefixes are
   * reported as containers. With `recursive`, every folder is reported once,
   * whether it has a `key/` marker or is only implied by the keys under it,
   * before the objects in it. `regex`
   * is matched against each entry's path relative to the container. Entries
   * whose relative path has `.` or `..` segments, backslashes or NUL are
   * skipped, as the AWS CLI does for `s3 sync`.
   */
  public list(
    key: string,
    options?: { recursive?: boolean; regex?: RegExp },
  ): AsyncIterable<{ path: string; properties: EntryProperties }> {
    const prefix = containerPrefix(key);
    const recursive = options?.recursive ?? false;
    const regex = options?.regex;
    const call = this.#call.bind(this);
    const client = this.#client;
    const bucket = this.bucket;
    async function* generate(): AsyncGenerator<{
      path: string;
      properties: EntryProperties;
    }> {
      const folders = new Set<string>();
      function* folder(
        path: string,
      ): Generator<{ path: string; properties: EntryProperties }> {
        if (folders.has(path)) return;
        folders.add(path);
        if (isSafeRelativePath(path) && (!regex || regex.test(path))) {
          yield { path, properties: containerProperties() };
        }
      }
      let token: string | undefined;
      do {
        const page = await call(`ListObjectsV2 s3://${bucket}/${prefix}`, () =>
          client.send(
            new ListObjectsV2Command({
              Bucket: bucket,
              Prefix: prefix,
              Delimiter: recursive ? undefined : "/",
              ContinuationToken: token,
            }),
          ),
        );
        for (const common of page.CommonPrefixes ?? []) {
          const path = normalizeS3Key(
            (common.Prefix ?? "").slice(prefix.length),
          );
          if (path !== "") yield* folder(path);
        }
        for (const object of page.Contents ?? []) {
          const relative = (object.Key ?? "").slice(prefix.length);
          const path = normalizeS3Key(relative);
          if (path === "") continue;
          const segments = path.split("/");
          for (let i = 1; i < segments.length; i++) {
            yield* folder(segments.slice(0, i).join("/"));
          }
          if (relative.endsWith("/")) {
            yield* folder(path);
            continue;
          }
          if (!isSafeRelativePath(path) || (regex && !regex.test(path)))
            continue;
          yield {
            path,
            properties: {
              size: object.Size,
              lastModified: object.LastModified,
              isContainer: false,
              properties: {
                etag: object.ETag,
                storageClass: object.StorageClass ?? "STANDARD",
              },
            },
          };
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token !== undefined);
    }
    return generate();
  }

  /**
   * Changes an object's content type and storage class by copying it onto
   * itself (S3 cannot change them in place), and replaces its tags. The copy
   * keeps the object's metadata, server-side encryption settings and content
   * headers, and only applies if the object is unchanged since it was read.
   * It does not keep the object's ACL. S3 sets `lastModified` itself, so it
   * cannot be changed.
   */
  public async setProperties(
    key: string,
    changes: EntryPropertyChanges,
  ): Promise<void> {
    if (changes.lastModified !== undefined) {
      throw new PermanentIOError("S3 does not allow lastModified to be set");
    }
    const properties = s3SettablePropertySchema.parse(changes.properties ?? {});
    const objectKey = normalizeS3Key(key);
    const target = `s3://${this.bucket}/${objectKey}`;
    if (
      changes.contentType !== undefined ||
      properties.storageClass !== undefined
    ) {
      const head = await this.#call(`HeadObject ${target}`, () =>
        this.#client.send(
          new HeadObjectCommand({ Bucket: this.bucket, Key: objectKey }),
        ),
      );
      await this.#call(`CopyObject ${target}`, () =>
        this.#client.send(
          new CopyObjectCommand({
            Bucket: this.bucket,
            Key: objectKey,
            CopySource: `${this.bucket}/${encodeURIComponent(objectKey)}`,
            CopySourceIfMatch: head.ETag,
            MetadataDirective: "REPLACE",
            Metadata: head.Metadata,
            ContentType: changes.contentType ?? head.ContentType,
            ContentDisposition: head.ContentDisposition,
            ContentEncoding: head.ContentEncoding,
            ContentLanguage: head.ContentLanguage,
            CacheControl: head.CacheControl,
            Expires: head.Expires,
            WebsiteRedirectLocation: head.WebsiteRedirectLocation,
            ServerSideEncryption: head.ServerSideEncryption,
            SSEKMSKeyId: head.SSEKMSKeyId,
            BucketKeyEnabled: head.BucketKeyEnabled,
            StorageClass: (properties.storageClass ?? head.StorageClass) as
              StorageClass | undefined,
          }),
        ),
      );
    }
    const tags = properties.tags;
    if (tags !== undefined) {
      await this.#call(`PutObjectTagging ${target}`, () =>
        this.#client.send(
          new PutObjectTaggingCommand({
            Bucket: this.bucket,
            Key: objectKey,
            Tagging: {
              TagSet: Object.entries(tags).map(([Key, Value]) => ({
                Key,
                Value,
              })),
            },
          }),
        ),
      );
    }
  }

  /**
   * Deletes the object at `key` and, like a recursive delete of a local
   * folder, every object under `key/`, including the `key/` marker and any
   * nested markers. Deleting the whole bucket (the empty key) is refused.
   */
  public async delete(key: string): Promise<void> {
    const objectKey = normalizeS3Key(key);
    if (objectKey === "") {
      throw new PermanentIOError(
        `Refusing to delete every object in bucket ${this.bucket}`,
      );
    }
    await this.#call(`DeleteObject s3://${this.bucket}/${objectKey}`, () =>
      this.#client.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: objectKey }),
      ),
    );
    let batch: string[] = [];
    const flush = async () => {
      if (batch.length === 0) return;
      await this.#call(`DeleteObjects s3://${this.bucket}/${objectKey}/`, () =>
        this.#client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
          }),
        ),
      );
      batch = [];
    };
    const prefix = containerPrefix(objectKey);
    let token: string | undefined;
    do {
      const page = await this.#call(
        `ListObjectsV2 s3://${this.bucket}/${prefix}`,
        () =>
          this.#client.send(
            new ListObjectsV2Command({
              Bucket: this.bucket,
              Prefix: prefix,
              ContinuationToken: token,
            }),
          ),
      );
      for (const object of page.Contents ?? []) {
        batch.push(object.Key ?? "");
        if (batch.length === DELETE_BATCH_SIZE) await flush();
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token !== undefined);
    await flush();
  }

  /**
   * Creates the zero-byte `key/` marker object S3 consoles show as a folder,
   * and a marker for each parent folder, like `mkdir -p`. Existing markers
   * are left as they are. Fails if `key` or a parent is an object (a file).
   */
  public async createContainer(key: string): Promise<void> {
    const objectKey = normalizeS3Key(key);
    if (objectKey === "") return;
    await this.#createParentMarkers(objectKey);
    await this.#createFolder(objectKey);
  }

  /**
   * Creates the `key/` marker of each parent folder of `objectKey`, from the
   * top down, that does not exist yet. A key at the bucket root has none.
   */
  async #createParentMarkers(objectKey: string): Promise<void> {
    const segments = objectKey.split("/");
    for (let i = 1; i < segments.length; i++) {
      await this.#createFolder(segments.slice(0, i).join("/"));
    }
  }

  /**
   * Creates the `folder/` marker unless it exists. Like a local filesystem,
   * a folder cannot be created where an object of the same name exists.
   */
  async #createFolder(folder: string): Promise<void> {
    const marker = `${folder}/`;
    if (await this.#objectExists(marker)) return;
    if (await this.#objectExists(folder)) {
      throw new PermanentIOError(
        `s3://${this.bucket}/${folder} is a file, not a folder`,
      );
    }
    await this.#call(`PutObject s3://${this.bucket}/${marker}`, () =>
      this.#client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: marker,
          Body: new Uint8Array(),
        }),
      ),
    );
  }

  /** Fails if `objectKey` is a folder, as writing a file over a local directory does. */
  async #assertNotFolder(objectKey: string): Promise<void> {
    if (await this.#hasChildren(objectKey)) {
      throw new PermanentIOError(
        `s3://${this.bucket}/${objectKey} is a folder, not a file`,
      );
    }
  }

  async #objectExists(objectKey: string): Promise<boolean> {
    try {
      await this.#client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: objectKey }),
      );
      return true;
    } catch (error) {
      if (!isNotFound(error))
        throw toIOError(error, `HeadObject s3://${this.bucket}/${objectKey}`);
      return false;
    }
  }

  /** True when any object, a marker included, has a key under `objectKey/`. */
  async #hasChildren(objectKey: string): Promise<boolean> {
    const prefix = containerPrefix(objectKey);
    const listing = await this.#call(
      `ListObjectsV2 s3://${this.bucket}/${prefix}`,
      () =>
        this.#client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            MaxKeys: 1,
          }),
        ),
    );
    return (listing.KeyCount ?? 0) > 0;
  }

  /** True when any object other than the `objectKey/` marker has a key under `objectKey/`. */
  async #hasContent(objectKey: string): Promise<boolean> {
    const prefix = containerPrefix(objectKey);
    const listing = await this.#call(
      `ListObjectsV2 s3://${this.bucket}/${prefix}`,
      () =>
        this.#client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            StartAfter: prefix,
            MaxKeys: 1,
          }),
        ),
    );
    return (listing.KeyCount ?? 0) > 0;
  }

  public getReadableStream(
    key: string,
  ): Promise<StreamHandle<PayloadKind.Js> & RangeReadable<PayloadKind.Js>> {
    return createReadableHandle(this.#client, this.bucket, normalizeS3Key(key));
  }

  /**
   * Creates the parent folder markers, then streams the object. Fails if
   * `key` is a folder or a parent is an object (a file).
   */
  public async getWritableStream(
    key: string,
  ): Promise<StreamHandle<PayloadKind.Js>> {
    const objectKey = normalizeS3Key(key);
    await this.#createParentMarkers(objectKey);
    await this.#assertNotFolder(objectKey);
    return createWritableHandle(this.#client, this.bucket, objectKey);
  }

  /**
   * A presigned `https://` URL for the object at `key`: `GET` by default,
   * `PUT` with `write: true`. It is valid for `expiresInSec` seconds (default
   * {@link DEFAULT_NATIVE_LOCATOR_EXPIRY_SEC}, at most
   * {@link MAX_NATIVE_LOCATOR_EXPIRY_SEC}). Signing makes no request, so a
   * read locator does not check that the object exists. A write locator
   * first creates the parent folder markers and fails if `key` is a folder,
   * as {@link getWritableStream} does. The bucket root and keys with `.` or
   * `..` segments, backslashes or NUL are refused, since a tool or proxy
   * that normalises the URL path would request a different key.
   */
  public async getNativeLocator(
    key: string,
    opts?: { write?: boolean; expiresInSec?: number },
  ): Promise<string> {
    const objectKey = normalizeS3Key(key);
    if (objectKey === "" || !isSafeRelativePath(objectKey)) {
      throw new PermanentIOError(
        `No native locator for s3://${this.bucket}/${objectKey}`,
      );
    }
    const expiresIn = opts?.expiresInSec ?? DEFAULT_NATIVE_LOCATOR_EXPIRY_SEC;
    if (
      !Number.isInteger(expiresIn) ||
      expiresIn < 1 ||
      expiresIn > MAX_NATIVE_LOCATOR_EXPIRY_SEC
    ) {
      throw new PermanentIOError(
        `expiresInSec must be a whole number from 1 to ${MAX_NATIVE_LOCATOR_EXPIRY_SEC}, not ${expiresIn}`,
      );
    }
    const input = { Bucket: this.bucket, Key: objectKey };
    if (opts?.write) {
      await this.#createParentMarkers(objectKey);
      await this.#assertNotFolder(objectKey);
    }
    const command = opts?.write
      ? new PutObjectCommand(input)
      : new GetObjectCommand(input);
    return this.#call(`Presign s3://${this.bucket}/${objectKey}`, () =>
      getSignedUrl(this.#client, command, {
        expiresIn,
        unhoistableHeaders: new Set(PRESIGN_OMITTED_HEADERS),
        unsignableHeaders: new Set(PRESIGN_OMITTED_HEADERS),
      }),
    );
  }

  public getPartSizeConstraints(_totalSize: number): PartSizeConstraints {
    return S3_PART_SIZE_CONSTRAINTS;
  }

  /**
   * An S3 multipart upload. Passing a token from a previous writer's
   * `resumeToken()` continues that upload. `write` creates the parent folder
   * markers before uploading, and fails as {@link getWritableStream} does.
   */
  public getMultipartWriter(
    key: string,
    _partSize: number,
    opts?: { resume?: ResumeToken },
  ): MultipartWriter<PayloadKind.Js> & ResumableWritable {
    const objectKey = normalizeS3Key(key);
    const writer = createMultipartWriter(
      this.#client,
      this.bucket,
      objectKey,
      opts?.resume,
    );
    const write = writer.write.bind(writer);
    writer.write = async (parts) => {
      await this.#createParentMarkers(objectKey);
      await this.#assertNotFolder(objectKey);
      await write(parts);
    };
    return writer;
  }

  /** True for another provider of the same bucket reached the same way. */
  public canDirectTransfer(other: IOProvider): boolean {
    if (!(other instanceof S3IOProvider)) {
      return false;
    }
    const a = this.#config;
    const b = other.#config;
    return (
      a.bucket === b.bucket &&
      a.region === b.region &&
      a.endpoint === b.endpoint &&
      a.accessKeyId === b.accessKeyId
    );
  }

  /**
   * Server-side `CopyObject` within the bucket (up to S3's 5 GiB copy limit
   * per object). Like a folder copy on a local filesystem, it copies the
   * object at `sourceKey`, if there is one, and every object under
   * `sourceKey/`, including the `sourceKey/` marker. Markers are created for
   * the destination's parent folders before copying. Like `cp -r`, an object
   * is not copied over a folder, nor a folder over an object, and copying
   * a folder onto an existing folder merges them.
   */
  public async directCopy(sourceKey: string, destKey: string): Promise<void> {
    await this.#transfer(sourceKey, destKey, false);
  }

  /**
   * {@link directCopy} followed by deleting each source object it copied, so
   * moving `key` moves everything under `key/` and removes the source folder
   * and its marker. Objects it did not copy are never deleted. Like a
   * directory rename on a local filesystem, moving a folder onto an existing
   * folder replaces it only when that folder is empty (nothing but its
   * `destKey/` marker), and otherwise fails before anything is copied.
   */
  public async directMove(sourceKey: string, destKey: string): Promise<void> {
    await this.#transfer(sourceKey, destKey, true);
  }

  async #transfer(
    sourceKey: string,
    destKey: string,
    move: boolean,
  ): Promise<void> {
    const source = normalizeS3Key(sourceKey);
    const dest = normalizeS3Key(destKey);
    if (source === "" || dest === "") {
      throw new PermanentIOError(
        `Refusing to transfer to or from the root of ${this.bucket}`,
      );
    }
    if (dest === source || dest.startsWith(containerPrefix(source))) {
      throw new PermanentIOError(
        `Refusing to transfer s3://${this.bucket}/${source} into itself (${dest})`,
      );
    }
    const sourceIsObject = await this.#objectExists(source);
    const sourceIsFolder = await this.#hasChildren(source);
    if (!sourceIsObject && !sourceIsFolder) {
      throw new PermanentIOError(
        `s3://${this.bucket}/${source} does not exist`,
      );
    }
    if (sourceIsObject) await this.#assertNotFolder(dest);
    if (sourceIsFolder && (await this.#objectExists(dest))) {
      throw new PermanentIOError(
        `s3://${this.bucket}/${dest} is a file, not a folder`,
      );
    }
    if (move && sourceIsFolder && (await this.#hasContent(dest))) {
      throw new PermanentIOError(
        `s3://${this.bucket}/${dest} is a folder that is not empty`,
      );
    }
    await this.#createParentMarkers(dest);
    let copied: string[] = [];
    const deleteCopied = async () => {
      if (!move || copied.length === 0) return;
      await this.#call(`DeleteObjects s3://${this.bucket}/${source}`, () =>
        this.#client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: copied.map((Key) => ({ Key })), Quiet: true },
          }),
        ),
      );
      copied = [];
    };
    const copy = async (from: string, to: string) => {
      await this.#client.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          Key: to,
          CopySource: `${this.bucket}/${encodeURIComponent(from)}`,
        }),
      );
      copied.push(from);
      if (copied.length === DELETE_BATCH_SIZE) await deleteCopied();
    };
    if (sourceIsObject) {
      await this.#call(`CopyObject s3://${this.bucket}/${source}`, () =>
        copy(source, dest),
      );
    }
    const prefix = containerPrefix(source);
    let token: string | undefined;
    do {
      const page = await this.#call(
        `ListObjectsV2 s3://${this.bucket}/${prefix}`,
        () =>
          this.#client.send(
            new ListObjectsV2Command({
              Bucket: this.bucket,
              Prefix: prefix,
              ContinuationToken: token,
            }),
          ),
      );
      for (const object of page.Contents ?? []) {
        const key = object.Key ?? "";
        await this.#call(`CopyObject s3://${this.bucket}/${key}`, () =>
          copy(key, `${dest}/${key.slice(prefix.length)}`),
        );
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token !== undefined);
    await deleteCopied();
  }

  async #call<T>(action: string, request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      throw toIOError(error, action);
    }
  }
}

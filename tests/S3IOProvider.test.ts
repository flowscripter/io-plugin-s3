import { describe, expect, test } from "bun:test";
import {
  type Item,
  type Part,
  PayloadKind,
  PermanentIOError,
  TransientIOError,
} from "@flowscripter/pluggable-io-framework-api";
import {
  DEFAULT_NATIVE_LOCATOR_EXPIRY_SEC,
  MAX_NATIVE_LOCATOR_EXPIRY_SEC,
  S3_PART_SIZE_CONSTRAINTS,
  S3IOProvider,
} from "../src/S3IOProvider.ts";
import { isSafeRelativePath } from "../src/util/s3Key.ts";
import { createFakeS3, type FakeS3 } from "./fixtures/fakeS3.ts";

function setup(pageSize?: number): { s3: FakeS3; provider: S3IOProvider } {
  const s3 = createFakeS3(pageSize);
  return { s3, provider: new S3IOProvider({ bucket: "bucket" }, s3.client) };
}

async function text(
  stream: ReadableStream<Item<PayloadKind.Js>>,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value.payload.data);
  }
  return Buffer.concat(chunks).toString();
}

async function listPaths(
  provider: S3IOProvider,
  key: string,
  options?: { recursive?: boolean; regex?: RegExp },
): Promise<string[]> {
  const paths: string[] = [];
  for await (const entry of provider.list(key, options)) {
    paths.push(`${entry.path}${entry.properties.isContainer ? "/" : ""}`);
  }
  return paths.sort();
}

async function writeText(
  provider: S3IOProvider,
  key: string,
  value: string,
): Promise<void> {
  const handle = await provider.getWritableStream(key);
  const writer = (
    handle.stream as WritableStream<Item<PayloadKind.Js>>
  ).getWriter();
  await writer.write({
    payload: { kind: PayloadKind.Js, data: new TextEncoder().encode(value) },
  });
  await writer.close();
}

async function* parts(values: string[]): AsyncGenerator<Part<PayloadKind.Js>> {
  for (const [index, value] of values.entries()) {
    yield {
      index,
      offset: index * value.length,
      kind: PayloadKind.Js,
      stream: new ReadableStream<Item<PayloadKind.Js>>({
        start(controller) {
          controller.enqueue({
            payload: {
              kind: PayloadKind.Js,
              data: new TextEncoder().encode(value),
            },
          });
          controller.close();
        },
      }),
      complete: async () => {},
    };
  }
}

describe("S3IOProvider properties", () => {
  test("reports object properties including storage class and tags", async () => {
    const { s3, provider } = setup();
    s3.put("dir/a.txt", "hello");
    s3.objects.get("dir/a.txt")!.tags = [{ Key: "team", Value: "media" }];
    const properties = await provider.getProperties("/dir/a.txt");
    expect(properties.size).toBe(5);
    expect(properties.isContainer).toBe(false);
    expect(properties.properties).toEqual({
      etag: '"dir/a.txt"',
      storageClass: "STANDARD",
      tags: { team: "media" },
    });
  });

  test("a prefix with objects under it, and the bucket root, are containers", async () => {
    const { s3, provider } = setup();
    s3.put("dir/a.txt", "x");
    expect((await provider.getProperties("dir")).isContainer).toBe(true);
    expect((await provider.getProperties("")).isContainer).toBe(true);
    await expect(provider.getProperties("missing")).rejects.toBeInstanceOf(
      PermanentIOError,
    );
  });

  test("failures other than not found are reported", async () => {
    const { s3, provider } = setup();
    s3.failNext("HeadObjectCommand", 503);
    await expect(provider.getProperties("a")).rejects.toBeInstanceOf(
      TransientIOError,
    );
  });

  test("setProperties copies the object onto itself and replaces tags", async () => {
    const { s3, provider } = setup();
    s3.put("a.txt", "x");
    await provider.setProperties("a.txt", {
      contentType: "text/plain",
      properties: { storageClass: "STANDARD_IA", tags: { k: "v" } },
    });
    const object = s3.objects.get("a.txt")!;
    expect(object.contentType).toBe("text/plain");
    expect(object.storageClass).toBe("STANDARD_IA");
    expect(object.tags).toEqual([{ Key: "k", Value: "v" }]);
    expect(s3.calls).toContain("CopyObjectCommand");
  });

  test("setProperties keeps encryption settings and content headers", async () => {
    const { s3, provider } = setup();
    s3.put("a.txt", "x");
    const attributes = {
      ContentDisposition: "attachment",
      ContentEncoding: "gzip",
      ContentLanguage: "en",
      CacheControl: "no-store",
      Expires: new Date(1_000_000),
      WebsiteRedirectLocation: "/b.txt",
      ServerSideEncryption: "aws:kms",
      SSEKMSKeyId: "arn:aws:kms:us-east-1:123456789012:key/k",
      BucketKeyEnabled: true,
    };
    s3.objects.get("a.txt")!.attributes = { ...attributes };
    s3.objects.get("a.txt")!.metadata = { owner: "media" };
    await provider.setProperties("a.txt", { contentType: "text/plain" });
    const object = s3.objects.get("a.txt")!;
    expect(object.attributes).toEqual(attributes);
    expect(object.metadata).toEqual({ owner: "media" });
    expect(object.contentType).toBe("text/plain");
  });

  test("setProperties does not rewrite an object changed since it was read", async () => {
    const { s3, provider } = setup();
    s3.put("a.txt", "x");
    const send = s3.client.send.bind(s3.client);
    s3.client.send = (async (command: Parameters<typeof send>[0]) => {
      const result = await send(command);
      if (command.constructor.name === "HeadObjectCommand") {
        s3.objects.get("a.txt")!.etag = '"changed"';
      }
      return result;
    }) as typeof s3.client.send;
    await expect(
      provider.setProperties("a.txt", { contentType: "text/plain" }),
    ).rejects.toBeInstanceOf(PermanentIOError);
    expect(s3.objects.get("a.txt")!.contentType).toBeUndefined();
  });

  test("setProperties only tags when nothing else changes, and rejects lastModified", async () => {
    const { s3, provider } = setup();
    s3.put("a.txt", "x");
    await provider.setProperties("a.txt", { properties: { tags: {} } });
    expect(s3.calls).not.toContain("CopyObjectCommand");
    await expect(
      provider.setProperties("a.txt", { lastModified: new Date() }),
    ).rejects.toThrow("S3 does not allow lastModified to be set");
    await expect(
      provider.setProperties("a.txt", { properties: { storageClass: 1 } }),
    ).rejects.toThrow();
  });
});

describe("S3IOProvider listing", () => {
  test("lists direct children, reporting sub-prefixes and markers as containers", async () => {
    const { s3, provider } = setup();
    s3.put("dir/a.txt", "a");
    s3.put("dir/b.md", "b");
    s3.put("dir/sub/c.txt", "c");
    s3.put("dir/empty/", "");
    s3.put("other.txt", "o");
    expect(await listPaths(provider, "dir")).toEqual([
      "a.txt",
      "b.md",
      "empty/",
      "sub/",
    ]);
  });

  test("lists recursively across pages and filters by regex", async () => {
    const { s3, provider } = setup(1);
    s3.put("dir/a.txt", "a");
    s3.put("dir/b.md", "b");
    s3.put("dir/sub/c.txt", "c");
    expect(await listPaths(provider, "dir", { recursive: true })).toEqual([
      "a.txt",
      "b.md",
      "sub/",
      "sub/c.txt",
    ]);
    expect(
      await listPaths(provider, "dir", { recursive: true, regex: /\.txt$/ }),
    ).toEqual(["a.txt", "sub/c.txt"]);
    expect(await listPaths(provider, "", { regex: /^dir$/ })).toEqual(["dir/"]);
  });

  test("lists every folder once, with or without a marker, like a local directory walk", async () => {
    const { s3, provider } = setup(1);
    s3.put("dir/", "");
    s3.put("dir/marked/", "");
    s3.put("dir/marked/a.txt", "a");
    s3.put("dir/implied/deep/b.txt", "b");
    s3.put("dir/empty/", "");
    const entries: string[] = [];
    for await (const entry of provider.list("dir", { recursive: true })) {
      entries.push(`${entry.path}${entry.properties.isContainer ? "/" : ""}`);
    }
    expect(entries.sort()).toEqual([
      "empty/",
      "implied/",
      "implied/deep/",
      "implied/deep/b.txt",
      "marked/",
      "marked/a.txt",
    ]);
    expect(await listPaths(provider, "dir")).toEqual([
      "empty/",
      "implied/",
      "marked/",
    ]);
    expect(
      await listPaths(provider, "", {
        recursive: true,
        regex: /^dir\/implied/,
      }),
    ).toEqual(["dir/implied/", "dir/implied/deep/", "dir/implied/deep/b.txt"]);
  });

  test("lists a folder before the objects in it", async () => {
    const { s3, provider } = setup();
    s3.put("p/x/y.txt", "y");
    const paths: string[] = [];
    for await (const entry of provider.list("", { recursive: true }))
      paths.push(entry.path);
    expect(paths).toEqual(["p", "p/x", "p/x/y.txt"]);
  });

  const unsafeKeys = [
    "../evil.txt",
    "a/../../evil.txt",
    "./evil.txt",
    "a/./evil.txt",
    "a\\..\\evil.txt",
    "a\0evil.txt",
    "x/..",
    "x/../",
  ];

  for (const unsafe of unsafeKeys) {
    test(`skips object key ${JSON.stringify(unsafe)} when listing recursively`, async () => {
      const { s3, provider } = setup();
      s3.put("dir/ok.txt", "ok");
      s3.put("dir/sub/nested.txt", "n");
      s3.put(`dir/${unsafe}`, "bad");
      // the folders a key implies are listed up to its first unsafe segment
      const first = unsafe.split("/")[0]!;
      const implied =
        unsafe.includes("/") && isSafeRelativePath(first) ? [`${first}/`] : [];
      expect(await listPaths(provider, "dir", { recursive: true })).toEqual(
        ["ok.txt", "sub/", "sub/nested.txt", ...implied].sort(),
      );
    });

    // a prefix is only unsafe when its own (first) segment is
    const prefixUnsafe = !isSafeRelativePath(unsafe.split("/")[0]!);
    test.if(prefixUnsafe)(
      `skips common prefix from key ${JSON.stringify(unsafe)} when listing children`,
      async () => {
        const { s3, provider } = setup();
        s3.put("dir/ok.txt", "ok");
        s3.put("dir/sub/nested.txt", "n");
        s3.put(`dir/${unsafe}/child.txt`, "bad");
        expect(await listPaths(provider, "dir")).toEqual(["ok.txt", "sub/"]);
      },
    );
  }
});

describe("S3IOProvider changes", () => {
  test("delete removes an object and everything under its prefix", async () => {
    const { s3, provider } = setup(1);
    s3.put("dir", "file named like the prefix");
    s3.put("dir/a.txt", "a");
    s3.put("dir/sub/b.txt", "b");
    s3.put("dir/empty/", "");
    s3.put("keep.txt", "k");
    await provider.delete("dir");
    expect([...s3.objects.keys()]).toEqual(["keep.txt"]);
  });

  test("delete removes a folder's marker, nested objects and nested markers", async () => {
    const { s3, provider } = setup(1);
    s3.put("p/", "");
    s3.put("p/x/", "");
    s3.put("p/x/a.txt", "a");
    s3.put("p/x/sub/", "");
    s3.put("p/x/sub/b.txt", "b");
    s3.put("p/xy.txt", "sibling");
    await provider.delete("p/x");
    expect([...s3.objects.keys()].sort()).toEqual(["p/", "p/xy.txt"]);
    expect(
      await provider.getProperties("p/x").catch((error) => error),
    ).toBeInstanceOf(PermanentIOError);
  });

  test("delete removes a folder that is only a marker", async () => {
    const { s3, provider } = setup();
    s3.put("p/", "");
    s3.put("p/x/", "");
    await provider.delete("/p/x/");
    expect([...s3.objects.keys()]).toEqual(["p/"]);
    expect(await listPaths(provider, "p", { recursive: true })).toEqual([]);
  });

  test("delete refuses the bucket root", async () => {
    const { provider } = setup();
    await expect(provider.delete("")).rejects.toThrow(
      "Refusing to delete every object",
    );
  });

  test("createContainer writes its marker and its parents' markers, except for the root", async () => {
    const { s3, provider } = setup();
    await provider.createContainer("dir/sub");
    expect([...s3.objects.keys()].sort()).toEqual(["dir/", "dir/sub/"]);
    await provider.createContainer("");
    expect(s3.objects.size).toBe(2);
  });

  test("createContainer leaves existing markers as they are", async () => {
    const { s3, provider } = setup();
    s3.put("dir/", "");
    s3.put("dir/sub/", "");
    await provider.createContainer("dir/sub");
    expect(s3.objects.get("dir/")!.lastModified).toEqual(new Date(0));
    expect(s3.objects.get("dir/sub/")!.lastModified).toEqual(new Date(0));
    expect(s3.calls.filter((call) => call === "PutObjectCommand")).toEqual([]);
  });

  test("createContainer fails where it or a parent is an object, like mkdir -p", async () => {
    const { s3, provider } = setup();
    s3.put("p", "file");
    await expect(provider.createContainer("p")).rejects.toThrow(
      "is a file, not a folder",
    );
    await expect(provider.createContainer("p/x")).rejects.toBeInstanceOf(
      PermanentIOError,
    );
    expect([...s3.objects.keys()]).toEqual(["p"]);
  });

  test("joinKey joins with /", () => {
    expect(setup().provider.joinKey("dir/", "/a.txt")).toBe("dir/a.txt");
  });
});

describe("S3IOProvider streams", () => {
  test("reads an object and ranges of it", async () => {
    const { s3, provider } = setup();
    s3.put("a.txt", "0123456789");
    const handle = await provider.getReadableStream("a.txt");
    expect(
      await text(handle.stream as ReadableStream<Item<PayloadKind.Js>>),
    ).toBe("0123456789");
    expect(await text(await handle.readRange(2, 5))).toBe("234");
  });

  test("writes an object through Upload", async () => {
    const { s3, provider } = setup();
    const handle = await provider.getWritableStream("out.txt");
    const writer = (
      handle.stream as WritableStream<Item<PayloadKind.Js>>
    ).getWriter();
    await writer.write({
      payload: { kind: PayloadKind.Js, data: new TextEncoder().encode("hi") },
    });
    await writer.close();
    expect(s3.text("out.txt")).toBe("hi");
  });

  test("writing an object creates a marker for each missing parent folder", async () => {
    const { s3, provider } = setup();
    await writeText(provider, "p/x/y.txt", "y");
    expect([...s3.objects.keys()].sort()).toEqual(["p/", "p/x/", "p/x/y.txt"]);
    expect(s3.objects.get("p/")!.data.byteLength).toBe(0);
    expect(s3.objects.get("p/x/")!.data.byteLength).toBe(0);
    expect(await listPaths(provider, "", { recursive: true })).toEqual([
      "p/",
      "p/x/",
      "p/x/y.txt",
    ]);
  });

  test("writing an object keeps existing parent markers and objects", async () => {
    const { s3, provider } = setup();
    s3.put("p/", "");
    s3.put("p", "object named like the folder");
    await writeText(provider, "p/x/y.txt", "y");
    expect([...s3.objects.keys()].sort()).toEqual([
      "p",
      "p/",
      "p/x/",
      "p/x/y.txt",
    ]);
    expect(s3.objects.get("p/")!.lastModified).toEqual(new Date(0));
    expect(s3.text("p")).toBe("object named like the folder");
  });

  test("writing an object at the bucket root creates no markers", async () => {
    const { s3, provider } = setup();
    await writeText(provider, "/root.txt", "r");
    await provider.getMultipartWriter("big.bin", 2).write(parts(["ab"]));
    expect([...s3.objects.keys()].sort()).toEqual(["big.bin", "root.txt"]);
  });

  test("a multipart write creates the missing parent markers and keeps existing ones", async () => {
    const { s3, provider } = setup();
    s3.put("p/", "");
    await provider
      .getMultipartWriter("p/x/big.bin", 2)
      .write(parts(["ab", "cd"]));
    expect([...s3.objects.keys()].sort()).toEqual([
      "p/",
      "p/x/",
      "p/x/big.bin",
    ]);
    expect(s3.objects.get("p/")!.lastModified).toEqual(new Date(0));
    expect(s3.text("p/x/big.bin")).toBe("abcd");
  });

  test("writing under a parent that is an object fails and writes nothing", async () => {
    const { s3, provider } = setup();
    s3.put("p/x", "file");
    await expect(writeText(provider, "p/x/y.txt", "y")).rejects.toThrow(
      "s3://bucket/p/x is a file, not a folder",
    );
    await expect(
      provider.getMultipartWriter("p/x/big.bin", 2).write(parts(["ab"])),
    ).rejects.toBeInstanceOf(PermanentIOError);
    expect([...s3.objects.keys()].sort()).toEqual(["p/", "p/x"]);
  });

  test("writing an object where a folder exists fails, marker or not", async () => {
    const { s3, provider } = setup();
    s3.put("p/a.txt", "a");
    s3.put("q/", "");
    await expect(writeText(provider, "p", "p")).rejects.toThrow(
      "s3://bucket/p is a folder, not a file",
    );
    await expect(
      provider.getMultipartWriter("q", 2).write(parts(["ab"])),
    ).rejects.toBeInstanceOf(PermanentIOError);
    expect([...s3.objects.keys()].sort()).toEqual(["p/a.txt", "q/"]);
  });

  test("reports S3's part-size limits and writes multipart uploads", async () => {
    const { s3, provider } = setup();
    expect(provider.getPartSizeConstraints(1)).toBe(S3_PART_SIZE_CONSTRAINTS);
    async function* parts(): AsyncGenerator<Part<PayloadKind.Js>> {
      for (const [index, value] of ["ab", "cd"].entries()) {
        yield {
          index,
          offset: index * 2,
          kind: PayloadKind.Js,
          stream: new ReadableStream<Item<PayloadKind.Js>>({
            start(controller) {
              controller.enqueue({
                payload: {
                  kind: PayloadKind.Js,
                  data: new TextEncoder().encode(value),
                },
              });
              controller.close();
            },
          }),
          complete: async () => {},
        };
      }
    }
    const writer = provider.getMultipartWriter("big.bin", 2);
    await writer.write(parts());
    expect(s3.text("big.bin")).toBe("abcd");
  });
});

describe("S3IOProvider direct transfers", () => {
  test("only providers of the same bucket and connection are eligible", () => {
    const s3 = createFakeS3();
    const provider = new S3IOProvider(
      { bucket: "bucket", region: "eu-west-1" },
      s3.client,
    );
    expect(
      provider.canDirectTransfer(
        new S3IOProvider({ bucket: "bucket", region: "eu-west-1" }, s3.client),
      ),
    ).toBe(true);
    expect(
      provider.canDirectTransfer(
        new S3IOProvider({ bucket: "other", region: "eu-west-1" }, s3.client),
      ),
    ).toBe(false);
    expect(provider.canDirectTransfer({} as never)).toBe(false);
    expect(provider.supportsRecursiveDirectTransfer).toBe(true);
  });

  test("directCopy copies server-side and directMove also deletes the source", async () => {
    const { s3, provider } = setup();
    s3.put("a b.txt", "x");
    await provider.directCopy("a b.txt", "copy.txt");
    expect(s3.text("copy.txt")).toBe("x");
    await provider.directMove("copy.txt", "moved.txt");
    expect(s3.objects.has("copy.txt")).toBe(false);
    expect(s3.text("moved.txt")).toBe("x");
  });

  test("directMove moves an object, every nested object and the folder markers", async () => {
    const { s3, provider } = setup(1);
    s3.put("p/x", "x");
    s3.put("p/x/", "");
    s3.put("p/x/a.txt", "a");
    s3.put("p/x/sub/b.txt", "b");
    s3.put("p/x/empty/", "");
    s3.put("p/xy.txt", "sibling");
    s3.put("p/y", "other");
    await provider.directMove("p/x", "q/x");
    expect([...s3.objects.keys()].sort()).toEqual([
      "p/xy.txt",
      "p/y",
      "q/",
      "q/x",
      "q/x/",
      "q/x/a.txt",
      "q/x/empty/",
      "q/x/sub/b.txt",
    ]);
    expect(s3.text("q/x")).toBe("x");
    expect(s3.text("q/x/sub/b.txt")).toBe("b");
  });

  test("directMove moves a folder that is only a marker and the objects under it", async () => {
    const { s3, provider } = setup(1);
    s3.put("p/x/", "");
    s3.put("p/x/a.txt", "a");
    await provider.directMove("/p/x/", "q");
    expect([...s3.objects.keys()].sort()).toEqual(["q/", "q/a.txt"]);
    expect(
      await provider.getProperties("p/x").catch((error) => error),
    ).toBeInstanceOf(PermanentIOError);
  });

  test("directCopy copies a folder recursively and leaves the source in place", async () => {
    const { s3, provider } = setup(1);
    s3.put("p/x/", "");
    s3.put("p/x/sub/b.txt", "b");
    await provider.directCopy("p/x", "q");
    expect([...s3.objects.keys()].sort()).toEqual([
      "p/x/",
      "p/x/sub/b.txt",
      "q/",
      "q/sub/b.txt",
    ]);
  });

  test("direct transfers refuse an object onto a folder, a folder onto an object and a file parent", async () => {
    const { s3, provider } = setup();
    s3.put("a.txt", "a");
    s3.put("dir/b.txt", "b");
    s3.put("file", "f");
    await expect(provider.directCopy("a.txt", "dir")).rejects.toThrow(
      "is a folder, not a file",
    );
    await expect(provider.directMove("dir", "file")).rejects.toThrow(
      "is a file, not a folder",
    );
    await expect(provider.directMove("a.txt", "file/a.txt")).rejects.toThrow(
      "s3://bucket/file is a file, not a folder",
    );
    expect([...s3.objects.keys()].sort()).toEqual([
      "a.txt",
      "dir/b.txt",
      "file",
    ]);
  });

  test("directCopy of a folder onto an existing folder merges them", async () => {
    const { s3, provider } = setup();
    s3.put("p/a.txt", "a");
    s3.put("q/", "");
    s3.put("q/b.txt", "b");
    await provider.directCopy("p", "q");
    expect([...s3.objects.keys()].sort()).toEqual([
      "p/a.txt",
      "q/",
      "q/a.txt",
      "q/b.txt",
    ]);
  });

  test("directMove of a folder onto a non-empty folder fails and leaves the bucket unchanged", async () => {
    for (const content of ["q/b.txt", "q/sub/", "q/sub/c.txt"]) {
      const { s3, provider } = setup(1);
      s3.put("p/", "");
      s3.put("p/a.txt", "a");
      s3.put("q/", "");
      s3.put(content, "");
      const before = [...s3.objects.keys()].sort();
      const error = await provider
        .directMove("p", "q")
        .catch((caught) => caught);
      expect(error).toBeInstanceOf(PermanentIOError);
      expect(error.message).toContain(
        "s3://bucket/q is a folder that is not empty",
      );
      expect([...s3.objects.keys()].sort()).toEqual(before);
    }
  });

  test("directMove of a folder onto a non-empty folder with no marker fails", async () => {
    const { s3, provider } = setup();
    s3.put("p/a.txt", "a");
    s3.put("q/b.txt", "b");
    await expect(provider.directMove("p", "q")).rejects.toThrow(
      "is a folder that is not empty",
    );
    expect([...s3.objects.keys()].sort()).toEqual(["p/a.txt", "q/b.txt"]);
  });

  test("directMove of a folder onto an empty folder replaces it, like a local rename", async () => {
    const { s3, provider } = setup();
    s3.put("p/", "");
    s3.put("p/a.txt", "a");
    s3.put("q/", "");
    await provider.directMove("p", "q");
    expect([...s3.objects.keys()].sort()).toEqual(["q/", "q/a.txt"]);
  });

  test("directCopy of a folder onto an empty folder copies into it", async () => {
    const { s3, provider } = setup();
    s3.put("p/a.txt", "a");
    s3.put("q/", "");
    await provider.directCopy("p", "q");
    expect([...s3.objects.keys()].sort()).toEqual(["p/a.txt", "q/", "q/a.txt"]);
  });

  test("direct transfers reject a missing source, the root and a destination inside the source", async () => {
    const { s3, provider } = setup();
    s3.put("p/x/a.txt", "a");
    await expect(provider.directMove("missing", "q")).rejects.toBeInstanceOf(
      PermanentIOError,
    );
    await expect(provider.directMove("", "q")).rejects.toBeInstanceOf(
      PermanentIOError,
    );
    await expect(provider.directMove("p/x", "")).rejects.toBeInstanceOf(
      PermanentIOError,
    );
    await expect(
      provider.directMove("p/x", "p/x/inner"),
    ).rejects.toBeInstanceOf(PermanentIOError);
    expect([...s3.objects.keys()]).toEqual(["p/x/a.txt"]);
  });

  test("a failed copy is reported and deletes nothing", async () => {
    const { s3, provider } = setup();
    s3.put("p/x", "x");
    s3.failNext("CopyObjectCommand", 503);
    await expect(provider.directMove("p/x", "q")).rejects.toBeInstanceOf(
      TransientIOError,
    );
    expect([...s3.objects.keys()]).toEqual(["p/x"]);
  });

  test("dispose destroys the client", async () => {
    const { s3, provider } = setup();
    let destroyed = false;
    s3.client.destroy = () => {
      destroyed = true;
    };
    await provider[Symbol.asyncDispose]();
    expect(destroyed).toBe(true);
  });

  test("creates its own client from the config", () => {
    expect(
      new S3IOProvider({ bucket: "bucket", region: "us-east-1" }).bucket,
    ).toBe("bucket");
  });
});

describe("S3IOProvider getNativeLocator", () => {
  test("returns a presigned GET URL without making a request", async () => {
    const { s3, provider } = setup();
    const url = new URL(await provider.getNativeLocator("/dir/a b.mov"));
    expect(`${url.origin}${url.pathname}`).toBe(
      "http://s3.test/bucket/dir/a%20b.mov",
    );
    expect(url.searchParams.get("x-id")).toBe("GetObject");
    expect(url.searchParams.get("X-Amz-Expires")).toBe(
      `${DEFAULT_NATIVE_LOCATOR_EXPIRY_SEC}`,
    );
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(s3.calls).toEqual([]);
  });

  test("returns a presigned PUT URL with write, creating parent markers", async () => {
    const { s3, provider } = setup();
    const url = new URL(
      await provider.getNativeLocator("dir/sub/out.mp4", {
        write: true,
        expiresInSec: 60,
      }),
    );
    expect(url.pathname).toBe("/bucket/dir/sub/out.mp4");
    expect(url.searchParams.get("x-id")).toBe("PutObject");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
    expect(
      [...url.searchParams.keys()].filter((key) => key.includes("checksum")),
    ).toEqual([]);
    expect([...s3.objects.keys()].sort()).toEqual(["dir/", "dir/sub/"]);
  });

  test("honours expiresInSec for read locators", async () => {
    const { provider } = setup();
    const url = new URL(
      await provider.getNativeLocator("a.mov", {
        expiresInSec: MAX_NATIVE_LOCATOR_EXPIRY_SEC,
      }),
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe(
      `${MAX_NATIVE_LOCATOR_EXPIRY_SEC}`,
    );
  });

  test("rejects an expiry outside 1 second to 7 days", async () => {
    const { provider } = setup();
    for (const expiresInSec of [
      0,
      -1,
      1.5,
      MAX_NATIVE_LOCATOR_EXPIRY_SEC + 1,
    ]) {
      await expect(
        provider.getNativeLocator("a.mov", { expiresInSec }),
      ).rejects.toBeInstanceOf(PermanentIOError);
    }
  });

  test("rejects the bucket root and keys that could escape it", async () => {
    const { s3, provider } = setup();
    for (const key of [
      "",
      "/",
      "../a.mov",
      "dir/../../a.mov",
      "dir/./a.mov",
      "a\\b",
      "a\0b",
    ]) {
      await expect(provider.getNativeLocator(key)).rejects.toBeInstanceOf(
        PermanentIOError,
      );
      await expect(
        provider.getNativeLocator(key, { write: true }),
      ).rejects.toBeInstanceOf(PermanentIOError);
    }
    expect(s3.calls).toEqual([]);
  });

  test("refuses a write locator for a folder", async () => {
    const { s3, provider } = setup();
    s3.put("dir/a.mov", "x");
    await expect(
      provider.getNativeLocator("dir", { write: true }),
    ).rejects.toBeInstanceOf(PermanentIOError);
  });

  test("refuses a write locator under an object", async () => {
    const { s3, provider } = setup();
    s3.put("dir", "x");
    await expect(
      provider.getNativeLocator("dir/a.mov", { write: true }),
    ).rejects.toBeInstanceOf(PermanentIOError);
  });
});

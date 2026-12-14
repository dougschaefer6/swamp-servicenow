import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import {
  guessContentType,
  model,
  nextTableOffset,
  withSessionScope,
} from "./instance.ts";
import {
  assertComposedQuery,
  attachmentPath,
  clientTiming,
  capErrorBody,
  ERROR_BODY_MAX_CHARS,
  encodedQueryValue,
  hasHiddenCharacter,
  parseLinkHeader,
  retryDelayMs,
  snApi,
  snBinary,
  stableName,
  termIsOrOrNq,
} from "./_client.ts";

const INSTANCE = "https://example.service-now.com";
/** Distinctive so a leak into an error message is unambiguous. */
const BEARER_SENTINEL = "sentinel-9f3a7c1e";
const globalArgs = {
  instanceUrl: INSTANCE,
  clientId: "test-id",
  clientSecret: "test-secret",
};

interface Captured {
  url: string;
  init?: RequestInit;
}

/**
 * Swap `globalThis.fetch` for a stub. OAuth token requests always succeed;
 * every other call is recorded and answered by `respond`.
 */
function mockFetch(
  calls: Captured[],
  respond: (url: URL, init?: RequestInit) => Response,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    if (url.pathname === "/oauth_token.do") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: BEARER_SENTINEL,
            expires_in: 1800,
            token_type: "Bearer",
          }),
          { status: 200 },
        ),
      );
    }
    calls.push({ url: url.toString(), init });
    return Promise.resolve(respond(url, init));
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** A fake method context that records resource and file writes. */
function fakeContext(repoDir = "/nonexistent-repo") {
  const writes: Array<{ spec: string; name: string; data: unknown }> = [];
  const files: Array<{
    spec: string;
    name: string;
    opts: { contentType: string; tags?: Record<string, string> };
    bytes?: Uint8Array;
  }> = [];
  const ctx = {
    repoDir,
    globalArgs,
    logger: { info: () => {} },
    writeResource: (spec: string, name: string, data: unknown) => {
      writes.push({ spec, name, data });
      return Promise.resolve({ name, specName: spec });
    },
    createFileWriter: (
      spec: string,
      name: string,
      opts: { contentType: string; tags?: Record<string, string> },
    ) => {
      const entry: (typeof files)[number] = { spec, name, opts };
      files.push(entry);
      return {
        writeAll: (bytes: Uint8Array) => {
          entry.bytes = bytes;
          return Promise.resolve({ name, specName: spec });
        },
      };
    },
  };
  return { ctx, writes, files };
}

// deno-lint-ignore no-explicit-any
const methods = model.methods as Record<string, any>;

function run(method: string, input: Record<string, unknown>, ctx: unknown) {
  return methods[method].execute(methods[method].arguments.parse(input), ctx);
}

const SYS_ID = "0123456789abcdef0123456789abcdef";
const ROW = {
  sys_id: SYS_ID,
  file_name: "evidence.pdf",
  content_type: "application/pdf",
  size_bytes: "4",
  table_name: "incident",
  table_sys_id: "fedcba9876543210fedcba9876543210",
};

Deno.test("version and identity upgrade to 2026.12.14.2", () => {
  assertEquals(model.version, "2026.12.14.2");
  const last = model.upgrades[model.upgrades.length - 1];
  assertEquals(last.toVersion, "2026.12.14.2");
  const old = { instanceUrl: INSTANCE, clientId: "a", clientSecret: "b" };
  assertEquals(last.upgradeAttributes(old), old);
});

Deno.test("attachmentPath builds paths and rejects empty sys_id", () => {
  assertEquals(attachmentPath(), "/api/now/attachment");
  assertEquals(attachmentPath(undefined, "file"), "/api/now/attachment/file");
  assertEquals(attachmentPath("abc", "file"), "/api/now/attachment/abc/file");
  let threw = false;
  try {
    attachmentPath("");
  } catch {
    threw = true;
  }
  assert(threw);
});

Deno.test("guessContentType maps extensions and falls back", () => {
  assertEquals(guessContentType("Report.PDF"), "application/pdf");
  assertEquals(guessContentType("trace.log"), "text/plain");
  assertEquals(guessContentType("blob.bin"), "application/octet-stream");
  assertEquals(guessContentType("noext"), "application/octet-stream");
});

Deno.test("attachmentList folds table filters into sysparm_query", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: [ROW] }), { status: 200 }),
  );
  try {
    const { ctx, writes } = fakeContext();
    const out = await run("attachmentList", {
      tableName: "incident",
      tableSysId: ROW.table_sys_id,
      query: "content_type=application/pdf",
    }, ctx);
    const url = new URL(calls[0].url);
    assertEquals(url.pathname, "/api/now/attachment");
    assertEquals(
      url.searchParams.get("sysparm_query"),
      `table_name=incident^table_sys_id=${ROW.table_sys_id}^content_type=application/pdf`,
    );
    assertEquals(url.searchParams.get("sysparm_limit"), "100");
    assertEquals(
      (calls[0].init?.headers as Record<string, string>).Authorization,
      `Bearer ${BEARER_SENTINEL}`,
    );
    assertEquals(out.dataHandles.length, 2);
    assertEquals(writes[0].spec, "attachment");
    assertEquals(writes[0].name, `attachment-${SYS_ID.slice(-12)}`);
    assertEquals(writes[1].spec, "query-summary");
    assert(writes[1].name.startsWith("attachment-list-"));
    // One row against a limit of 100 and no Link header: nothing more.
    assertEquals(
      (writes[1].data as Record<string, unknown>).truncated,
      false,
    );
    const data = writes[0].data as Record<string, unknown>;
    assertEquals(data.fileName, "evidence.pdf");
    assertEquals(data.sizeBytes, 4);
    assertEquals(data.tableName, "incident");
  } finally {
    restore();
  }
});

Deno.test("attachmentList with no filters sends no sysparm_query", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: [] }), { status: 200 }),
  );
  try {
    const { ctx, writes } = fakeContext();
    await run("attachmentList", {}, ctx);
    assertEquals(
      new URL(calls[0].url).searchParams.has("sysparm_query"),
      false,
    );
    // Only the summary: no attachment rows.
    assertEquals(writes.map((w) => w.spec), ["query-summary"]);
  } finally {
    restore();
  }
});

Deno.test("attachmentDownload stores bytes as an attachment-file", async () => {
  const calls: Captured[] = [];
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const restore = mockFetch(calls, () =>
    new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "X-Attachment-Metadata": JSON.stringify(ROW),
      },
    }));
  try {
    const { ctx, files } = fakeContext();
    const out = await run("attachmentDownload", { sysId: SYS_ID }, ctx);
    assertEquals(
      new URL(calls[0].url).pathname,
      `/api/now/attachment/${SYS_ID}/file`,
    );
    assertEquals(out.dataHandles.length, 1);
    assertEquals(files[0].spec, "attachment-file");
    assertEquals(files[0].opts.contentType, "application/pdf");
    assertEquals(files[0].opts.tags?.fileName, "evidence.pdf");
    assertEquals(files[0].opts.tags?.tableName, "incident");
    assertEquals(files[0].bytes, bytes);
  } finally {
    restore();
  }
});

Deno.test("attachmentDownload rejects a declared size over maxBytes", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () =>
    new Response(new Uint8Array(10), {
      status: 200,
      headers: { "Content-Length": "10" },
    }));
  try {
    const { ctx, files } = fakeContext();
    await assertRejects(
      () => run("attachmentDownload", { sysId: SYS_ID, maxBytes: 5 }, ctx),
      Error,
      "over the 5-byte limit",
    );
    assertEquals(files.length, 0);
  } finally {
    restore();
  }
});

Deno.test("snBinary cancels a streamed body that passes maxBytes", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(4));
        c.enqueue(new Uint8Array(4));
        c.close();
      },
    });
    return new Response(stream, { status: 200 });
  });
  try {
    await assertRejects(
      () => snBinary("/api/now/attachment/x/file", globalArgs, { maxBytes: 6 }),
      Error,
      "exceeded the 6-byte limit",
    );
  } finally {
    restore();
  }
});

Deno.test("attachmentDownload rejects maxBytes above the ceiling", () => {
  const parsed = methods.attachmentDownload.arguments.safeParse({
    sysId: SYS_ID,
    maxBytes: 1024 * 1024 * 1024,
  });
  assertEquals(parsed.success, false);
});

Deno.test("attachmentUpload posts a raw body with query params", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: ROW }), { status: 201 }),
  );
  try {
    const { ctx, writes } = fakeContext();
    await run("attachmentUpload", {
      tableName: "incident",
      tableSysId: ROW.table_sys_id,
      fileName: "evidence.pdf",
      contentBase64: btoa("abcd"),
    }, ctx);
    const url = new URL(calls[0].url);
    assertEquals(url.pathname, "/api/now/attachment/file");
    assertEquals(url.searchParams.get("table_name"), "incident");
    assertEquals(url.searchParams.get("table_sys_id"), ROW.table_sys_id);
    assertEquals(url.searchParams.get("file_name"), "evidence.pdf");
    assertEquals(calls[0].init?.method, "POST");
    const headers = calls[0].init?.headers as Record<string, string>;
    assertEquals(headers["Content-Type"], "application/pdf");
    assertEquals(
      new TextDecoder().decode(calls[0].init?.body as Uint8Array),
      "abcd",
    );
    assertEquals(writes[0].spec, "attachment");
    assertEquals((writes[0].data as Record<string, unknown>).sysId, SYS_ID);
  } finally {
    restore();
  }
});

Deno.test("attachmentUpload reads filePath and honours contentType", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/notes.bin`;
  await Deno.writeTextFile(path, "hello");
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: ROW }), { status: 201 }),
  );
  try {
    const { ctx } = fakeContext(dir);
    await run("attachmentUpload", {
      tableName: "incident",
      tableSysId: ROW.table_sys_id,
      fileName: "notes.txt",
      filePath: path,
      contentType: "text/markdown",
    }, ctx);
    const headers = calls[0].init?.headers as Record<string, string>;
    assertEquals(headers["Content-Type"], "text/markdown");
    assertEquals(
      new TextDecoder().decode(calls[0].init?.body as Uint8Array),
      "hello",
    );
  } finally {
    restore();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("attachmentUpload enforces maxBytes before sending", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/big.bin`;
  await Deno.writeFile(path, new Uint8Array(32));
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () => new Response("{}", { status: 201 }));
  try {
    const { ctx } = fakeContext(dir);
    const base = {
      tableName: "incident",
      tableSysId: ROW.table_sys_id,
      fileName: "big.bin",
      maxBytes: 16,
    };
    await assertRejects(
      () => run("attachmentUpload", { ...base, filePath: path }, ctx),
      Error,
      "over the 16-byte limit",
    );
    await assertRejects(
      () =>
        run("attachmentUpload", {
          ...base,
          contentBase64: btoa("x".repeat(32)),
        }, ctx),
      Error,
      "over the 16-byte limit",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("attachmentUpload requires exactly one content source", async () => {
  const { ctx } = fakeContext();
  const base = {
    tableName: "incident",
    tableSysId: ROW.table_sys_id,
    fileName: "a.txt",
  };
  await assertRejects(
    () => run("attachmentUpload", base, ctx),
    Error,
    "exactly one of filePath or contentBase64",
  );
  await assertRejects(
    () =>
      run("attachmentUpload", {
        ...base,
        filePath: "/nonexistent",
        contentBase64: btoa("a"),
      }, ctx),
    Error,
    "exactly one of filePath or contentBase64",
  );
});

Deno.test("attachmentDelete issues DELETE on the attachment path", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () => new Response(null, { status: 204 }));
  try {
    const { ctx } = fakeContext();
    const out = await run("attachmentDelete", { sysId: SYS_ID }, ctx);
    assertEquals(
      new URL(calls[0].url).pathname,
      `/api/now/attachment/${SYS_ID}`,
    );
    assertEquals(calls[0].init?.method, "DELETE");
    assertEquals(out.dataHandles.length, 0);
  } finally {
    restore();
  }
});

Deno.test("attachment metadata and downloaded file use different names", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    (url) =>
      url.pathname.endsWith("/file")
        ? new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { "X-Attachment-Metadata": JSON.stringify(ROW) },
        })
        : new Response(JSON.stringify({ result: [ROW] }), { status: 200 }),
  );
  try {
    const { ctx, writes, files } = fakeContext();
    await run("attachmentList", {}, ctx);
    await run("attachmentDownload", { sysId: SYS_ID }, ctx);
    assertEquals(writes[0].name, `attachment-${SYS_ID.slice(-12)}`);
    assertEquals(files[0].name, `attachment-file-${SYS_ID.slice(-12)}`);
    assertNotEquals(writes[0].name, files[0].name);
  } finally {
    restore();
  }
});

/** Upload args pointing at `filePath`, for the confinement tests. */
const uploadArgs = (filePath: string) => ({
  tableName: "incident",
  tableSysId: ROW.table_sys_id,
  fileName: "x.txt",
  filePath,
});

Deno.test("attachmentUpload resolves a relative filePath against repoDir", async () => {
  const repo = await Deno.makeTempDir();
  await Deno.mkdir(`${repo}/docs`);
  await Deno.writeTextFile(`${repo}/docs/a.txt`, "rel");
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: ROW }), { status: 201 }),
  );
  try {
    const { ctx } = fakeContext(repo);
    await run("attachmentUpload", uploadArgs("docs/a.txt"), ctx);
    assertEquals(
      new TextDecoder().decode(calls[0].init?.body as Uint8Array),
      "rel",
    );
  } finally {
    restore();
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("attachmentUpload rejects a filePath outside the repo", async () => {
  const repo = await Deno.makeTempDir();
  const outside = await Deno.makeTempDir();
  await Deno.writeTextFile(`${outside}/secret`, "s");
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () => new Response("{}", { status: 201 }));
  try {
    const { ctx } = fakeContext(repo);
    await assertRejects(
      () => run("attachmentUpload", uploadArgs(`${outside}/secret`), ctx),
      Error,
      "outside the repository",
    );
    await assertRejects(
      () =>
        run(
          "attachmentUpload",
          uploadArgs(`../${outside.split("/").pop()}/secret`),
          ctx,
        ),
      Error,
      "outside the repository",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
    await Deno.remove(repo, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("attachmentUpload rejects a symlink that points outside the repo", async () => {
  const repo = await Deno.makeTempDir();
  const outside = await Deno.makeTempDir();
  await Deno.writeTextFile(`${outside}/secret`, "s");
  await Deno.symlink(`${outside}/secret`, `${repo}/link.txt`);
  await Deno.symlink(outside, `${repo}/linkdir`);
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () => new Response("{}", { status: 201 }));
  try {
    const { ctx } = fakeContext(repo);
    await assertRejects(
      () => run("attachmentUpload", uploadArgs(`${repo}/link.txt`), ctx),
      Error,
      "outside the repository",
    );
    await assertRejects(
      () => run("attachmentUpload", uploadArgs("linkdir/secret"), ctx),
      Error,
      "outside the repository",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
    await Deno.remove(repo, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("attachmentUpload rejects files under .swamp/ and vaults/", async () => {
  const repo = await Deno.makeTempDir();
  await Deno.mkdir(`${repo}/.swamp/vault`, { recursive: true });
  await Deno.mkdir(`${repo}/vaults`);
  await Deno.writeTextFile(`${repo}/.swamp/vault/key`, "k");
  await Deno.writeTextFile(`${repo}/vaults/x.yaml`, "v");
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () => new Response("{}", { status: 201 }));
  try {
    const { ctx } = fakeContext(repo);
    for (const p of [".swamp/vault/key", "vaults/x.yaml"]) {
      await assertRejects(
        () => run("attachmentUpload", uploadArgs(p), ctx),
        Error,
        "inside .swamp/ or vaults/",
      );
    }
    assertEquals(calls.length, 0);
  } finally {
    restore();
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("attachmentUpload rejects files under a .git directory in any case", async () => {
  const repo = await Deno.makeTempDir();
  await Deno.mkdir(`${repo}/.git`);
  await Deno.mkdir(`${repo}/sub/.GiT`, { recursive: true });
  await Deno.writeTextFile(`${repo}/.git/config`, "c");
  await Deno.writeTextFile(`${repo}/sub/.GiT/HEAD`, "h");
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () => new Response("{}", { status: 201 }));
  try {
    const { ctx } = fakeContext(repo);
    for (const p of [".git/config", "sub/.GiT/HEAD"]) {
      await assertRejects(
        () => run("attachmentUpload", uploadArgs(p), ctx),
        Error,
        "inside a .git directory",
      );
    }
    assertEquals(calls.length, 0);
  } finally {
    restore();
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("attachmentUpload rejects a non-regular file", async () => {
  const repo = await Deno.makeTempDir();
  await Deno.mkdir(`${repo}/adir`);
  const fifo = new Deno.Command("mkfifo", { args: [`${repo}/pipe`] });
  const madeFifo = (await fifo.output()).success;
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () => new Response("{}", { status: 201 }));
  try {
    const { ctx } = fakeContext(repo);
    await assertRejects(
      () => run("attachmentUpload", uploadArgs("adir"), ctx),
      Error,
      "not a regular file",
    );
    if (madeFifo) {
      await assertRejects(
        () => run("attachmentUpload", uploadArgs("pipe"), ctx),
        Error,
        "not a regular file",
      );
    }
    assertEquals(calls.length, 0);
  } finally {
    restore();
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("attachmentUpload wraps an invalid base64 error", async () => {
  const { ctx } = fakeContext();
  await assertRejects(
    () =>
      run("attachmentUpload", {
        tableName: "incident",
        tableSysId: ROW.table_sys_id,
        fileName: "a.txt",
        contentBase64: "not base64!!",
      }, ctx),
    Error,
    "contentBase64 is not valid base64",
  );
});

Deno.test("attachmentUpload reports an unparseable 2xx response as possibly created", async () => {
  const base = {
    tableName: "incident",
    tableSysId: ROW.table_sys_id,
    fileName: "a.txt",
    contentBase64: btoa("a"),
  };
  for (
    const [body, sysIdInMessage] of [
      ["<html>gateway</html>", false],
      [JSON.stringify({ result: null }), false],
      [`{"result":{"sys_id":"${SYS_ID}",`, true],
    ] as const
  ) {
    const calls: Captured[] = [];
    const restore = mockFetch(calls, () => new Response(body, { status: 201 }));
    try {
      const { ctx, writes } = fakeContext();
      const err = await assertRejects(
        () => run("attachmentUpload", base, ctx),
        Error,
        "may already exist on incident/",
      );
      assertEquals(err.message.includes(SYS_ID), sysIdInMessage);
      assertEquals(writes.length, 0);
    } finally {
      restore();
    }
  }
});

Deno.test("non-2xx responses never leak the bearer token or secret", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["attachmentList", {}],
    ["attachmentDownload", { sysId: SYS_ID }],
    ["attachmentUpload", {
      tableName: "incident",
      tableSysId: ROW.table_sys_id,
      fileName: "a.txt",
      contentBase64: btoa("a"),
    }],
  ];
  for (const [method, input] of cases) {
    const calls: Captured[] = [];
    const restore = mockFetch(
      calls,
      () =>
        new Response('{"error":{"message":"User Not Authenticated"}}', {
          status: 401,
          statusText: "Unauthorized",
        }),
    );
    try {
      const { ctx } = fakeContext();
      const err = await assertRejects(
        () => run(method, input, ctx),
        Error,
        "ServiceNow API 401",
      );
      assertEquals(err.message.includes(BEARER_SENTINEL), false);
      assertEquals(err.message.includes(globalArgs.clientSecret), false);
      assertEquals(String(err.stack).includes(BEARER_SENTINEL), false);
    } finally {
      restore();
    }
  }
});

Deno.test("attachmentDelete treats a 404 as already gone", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () =>
      new Response('{"error":{"message":"No Record found"}}', {
        status: 404,
        statusText: "Not Found",
      }),
  );
  try {
    const { ctx } = fakeContext();
    const out = await run("attachmentDelete", { sysId: SYS_ID }, ctx);
    assertEquals(out.dataHandles.length, 0);
    assertEquals(calls.length, 1);
  } finally {
    restore();
  }
});

Deno.test("attachmentDelete still throws on a non-404 error", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response("denied", { status: 403, statusText: "Forbidden" }),
  );
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => run("attachmentDelete", { sysId: SYS_ID }, ctx),
      Error,
      "ServiceNow API 403",
    );
  } finally {
    restore();
  }
});

/** A sys_id containing "404", to prove 404 detection ignores message text. */
const SYS_ID_WITH_404 = "9d0c4f1a404b4e10a5c3d2e1f0a9b8c7";

Deno.test("attachmentDelete throws on a 403 even when the sys_id contains 404", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () =>
      new Response('{"error":{"message":"No Record found"}}', {
        status: 403,
        statusText: "Forbidden",
      }),
  );
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => run("attachmentDelete", { sysId: SYS_ID_WITH_404 }, ctx),
      Error,
      "ServiceNow API 403",
    );
    assertEquals(calls.length, 1);
  } finally {
    restore();
  }
});

Deno.test("tableDeleteMany reports a real 404 as absent", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () =>
      new Response('{"error":{"message":"No Record found"}}', {
        status: 404,
        statusText: "Not Found",
      }),
  );
  try {
    const { ctx, writes } = fakeContext();
    await run("tableDeleteMany", {
      records: [{ table: "incident", sysId: SYS_ID }],
    }, ctx);
    assertEquals(calls.length, 1);
    assertEquals(writes.length, 1);
    const data = writes[0].data as {
      absent: number;
      errors: number;
      results: Array<{ outcome: string }>;
    };
    assertEquals(data.absent, 1);
    assertEquals(data.errors, 0);
    assertEquals(data.results[0].outcome, "absent");
  } finally {
    restore();
  }
});

Deno.test("tableDeleteMany treats a 403 as an error even when the sys_id contains 404", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response("denied", { status: 403, statusText: "Forbidden" }),
  );
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () =>
        run("tableDeleteMany", {
          records: [{ table: "incident", sysId: SYS_ID_WITH_404 }],
        }, ctx),
      Error,
      "1 of 1 deletes failed",
    );
    assertEquals(calls.length, 1);
    const data = writes[0].data as {
      absent: number;
      errors: number;
      results: Array<{ outcome: string }>;
    };
    assertEquals(data.absent, 0);
    assertEquals(data.errors, 1);
    assert(data.results[0].outcome.startsWith("error: ServiceNow API 403"));
  } finally {
    restore();
  }
});

Deno.test("attachmentList rejects scope-escaping filters", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: [] }), { status: 200 }),
  );
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        run("attachmentList", { tableName: "incident^ORtable_name=x" }, ctx),
      Error,
      "pre-flight [format]: table",
    );
    await assertRejects(
      () => run("attachmentList", { tableSysId: "abc^ORsys_id!=x" }, ctx),
      Error,
      "pre-flight [format]: tableSysId",
    );
    for (const q of ["content_type=a^NQtable_name=x", "a=b^NQc=d"]) {
      await assertRejects(
        () => run("attachmentList", { tableName: "incident", query: q }, ctx),
        Error,
        "pre-flight [query]: query may not use the OR or NQ operator",
      );
    }
    assertEquals(calls.length, 0);
    // A plain ^-joined query (no NQ) is still allowed.
    await run("attachmentList", {
      tableName: "incident",
      query: "content_type=application/pdf^size_bytes>10",
    }, ctx);
    assertEquals(calls.length, 1);
  } finally {
    restore();
  }
});

Deno.test("a protocol-relative path never carries the token off-host", async () => {
  const seen: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    seen.push(
      new URL(typeof input === "string" ? input : input.toString()).origin,
    );
    return Promise.resolve(
      new Response(
        JSON.stringify({ access_token: BEARER_SENTINEL, expires_in: 1800 }),
        { status: 200 },
      ),
    );
  }) as typeof fetch;
  try {
    for (const path of ["//attacker.example/x", "/\\attacker.example/x"]) {
      await assertRejects(
        () => snApi(path, globalArgs),
        Error,
        "not the instance origin",
      );
      await assertRejects(
        () => snBinary(path, globalArgs, { maxBytes: 10 }),
        Error,
        "not the instance origin",
      );
    }
    assert(seen.every((o) => o === INSTANCE), `off-host fetch: ${seen}`);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("tokens are cached per instance and client", async () => {
  const sent: Array<{ origin: string; auth: string | null }> = [];
  let issued = 0;
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    if (url.pathname === "/oauth_token.do") {
      issued++;
      return Promise.resolve(
        new Response(
          JSON.stringify({ access_token: `tok-${issued}`, expires_in: 1800 }),
          { status: 200 },
        ),
      );
    }
    const headers = new Headers(init?.headers);
    sent.push({ origin: url.origin, auth: headers.get("Authorization") });
    return Promise.resolve(new Response("{}", { status: 200 }));
  }) as typeof fetch;
  try {
    const a = {
      ...globalArgs,
      instanceUrl: "https://tenant-a.service-now.com",
    };
    const b = {
      ...globalArgs,
      instanceUrl: "https://tenant-b.service-now.com",
    };
    const a2 = { ...a, clientId: "read-only-client" };
    await snApi("/api/now/table/incident", a);
    await snApi("/api/now/table/incident", b);
    await snApi("/api/now/table/incident", a2);
    await snApi("/api/now/table/incident", a);
    assertEquals(issued, 3);
    assertEquals(sent.map((s) => s.auth), [
      "Bearer tok-1",
      "Bearer tok-2",
      "Bearer tok-3",
      "Bearer tok-1",
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("a token response without access_token is refused", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(JSON.stringify({ error: "x" }), { status: 200 }),
    )) as typeof fetch;
  try {
    await assertRejects(
      () =>
        snApi("/api/now/table/incident", {
          ...globalArgs,
          instanceUrl: "https://tenant-c.service-now.com",
        }),
      Error,
      "did not include an access_token",
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("parseLinkHeader maps rel to URL", () => {
  const h =
    `<${INSTANCE}/api/now/table/incident?sysparm_limit=2&sysparm_offset=0>;rel="first",<${INSTANCE}/api/now/table/incident?sysparm_limit=2&sysparm_offset=2>;rel="next",<${INSTANCE}/api/now/table/incident?sysparm_limit=2&sysparm_offset=8>;rel="last"`;
  const links = parseLinkHeader(h);
  assertEquals(Object.keys(links).sort(), ["first", "last", "next"]);
  assert(links.next.endsWith("sysparm_offset=2"));
  assertEquals(parseLinkHeader(null), {});
  assertEquals(parseLinkHeader("garbage"), {});
});

Deno.test("nextTableOffset prefers Link, falls back to a full page", () => {
  const next = `<${INSTANCE}/x?sysparm_offset=40>;rel="next"`;
  assertEquals(nextTableOffset(next, 20, 20, 20), 40);
  assertEquals(nextTableOffset(`<${INSTANCE}/x>;rel="last"`, 20, 20, 20), null);
  assertEquals(nextTableOffset(null, 20, 20, 20), 40);
  assertEquals(nextTableOffset(null, 20, 5, 20), null);
  assertEquals(nextTableOffset(next, 20, 0, 20), null);
  // A link pointing backwards must not loop.
  assertEquals(
    nextTableOffset(`<${INSTANCE}/x?sysparm_offset=0>;rel="next"`, 20, 20, 20),
    40,
  );
});

/** Serve sys_user_group pages of `total` synthetic rows with Link headers. */
function pagedTable(total: number, linkHeaders = true) {
  return (url: URL) => {
    const limit = Number(url.searchParams.get("sysparm_limit"));
    const offset = Number(url.searchParams.get("sysparm_offset"));
    const rows = [];
    for (let i = offset; i < Math.min(offset + limit, total); i++) {
      rows.push({ sys_id: i.toString(16).padStart(32, "0") });
    }
    const headers: Record<string, string> = {
      "X-Total-Count": String(total),
    };
    if (linkHeaders) {
      const base = `${INSTANCE}${url.pathname}?sysparm_limit=${limit}`;
      const parts = [`<${base}&sysparm_offset=0>;rel="first"`];
      if (offset + limit < total) {
        parts.push(`<${base}&sysparm_offset=${offset + limit}>;rel="next"`);
      }
      headers.Link = parts.join(",");
    }
    return new Response(JSON.stringify({ result: rows }), {
      status: 200,
      headers,
    });
  };
}

Deno.test("tableQuery sends the new Table API flags", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls, pagedTable(3));
  const { ctx, writes } = fakeContext();
  try {
    await run("tableQuery", {
      table: "sys_user_group",
      limit: 2,
      excludeReferenceLink: true,
      noCount: true,
      queryNoDomain: true,
    }, ctx);
  } finally {
    restore();
  }
  assertEquals(calls.length, 1);
  const p = new URL(calls[0].url).searchParams;
  assertEquals(p.get("sysparm_exclude_reference_link"), "true");
  assertEquals(p.get("sysparm_no_count"), "true");
  assertEquals(p.get("sysparm_query_no_domain"), "true");
  const summary = writes.find((w) => w.spec === "query-summary")
    ?.data as Record<string, unknown>;
  // With no_count the header is not a table total.
  assertEquals(summary.totalCount, null);
  assertEquals(summary.truncated, true);
  assertEquals(summary.nextOffset, 2);
});

Deno.test("tableQuery omits the optional flags by default", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls, pagedTable(1));
  const { ctx } = fakeContext();
  try {
    await run("tableQuery", { table: "sys_user_group" }, ctx);
  } finally {
    restore();
  }
  const p = new URL(calls[0].url).searchParams;
  for (
    const k of [
      "sysparm_exclude_reference_link",
      "sysparm_no_count",
      "sysparm_query_no_domain",
    ]
  ) {
    assertEquals(p.get(k), null, k);
  }
});

Deno.test("tableQuery paginate follows Link to the end", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls, pagedTable(5));
  const { ctx, writes } = fakeContext();
  try {
    await run("tableQuery", {
      table: "sys_user_group",
      limit: 2,
      paginate: true,
    }, ctx);
  } finally {
    restore();
  }
  assertEquals(calls.length, 3);
  assertEquals(writes.filter((w) => w.spec === "record").length, 5);
  const summary = writes.find((w) => w.spec === "query-summary")
    ?.data as Record<string, unknown>;
  assertEquals(summary.returned, 5);
  assertEquals(summary.totalCount, 5);
  assertEquals(summary.pages, 3);
  assertEquals(summary.truncated, false);
});

Deno.test("tableQuery paginate stops at maxRecords and shrinks the last page", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls, pagedTable(100, false));
  const { ctx, writes } = fakeContext();
  try {
    await run("tableQuery", {
      table: "sys_user_group",
      limit: 4,
      paginate: true,
      maxRecords: 10,
    }, ctx);
  } finally {
    restore();
  }
  assertEquals(
    calls.map((c) => new URL(c.url).searchParams.get("sysparm_limit")),
    ["4", "4", "2"],
  );
  assertEquals(writes.filter((w) => w.spec === "record").length, 10);
  const summary = writes.find((w) => w.spec === "query-summary")
    ?.data as Record<string, unknown>;
  assertEquals(summary.truncated, true);
  assertEquals(summary.nextOffset, 10);
});

Deno.test("tableQuery without paginate makes one request", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls, pagedTable(50));
  const { ctx } = fakeContext();
  try {
    await run("tableQuery", { table: "sys_user_group", limit: 10 }, ctx);
  } finally {
    restore();
  }
  assertEquals(calls.length, 1);
});

Deno.test("tableAggregate maps having, orderBy, displayValue and list groupBy", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: [] }), { status: 200 }),
  );
  const { ctx } = fakeContext();
  try {
    await run("tableAggregate", {
      table: "incident",
      groupBy: ["priority", " state "],
      having: "count^priority^>^3",
      orderBy: "AVG^state",
      displayValue: "all",
      avgFields: "reassignment_count",
    }, ctx);
  } finally {
    restore();
  }
  const u = new URL(calls[0].url);
  assertEquals(u.pathname, "/api/now/stats/incident");
  assertEquals(u.searchParams.get("sysparm_group_by"), "priority,state");
  assertEquals(u.searchParams.get("sysparm_having"), "count^priority^>^3");
  assertEquals(u.searchParams.get("sysparm_order_by"), "AVG^state");
  assertEquals(u.searchParams.get("sysparm_display_value"), "all");
  assertEquals(u.searchParams.get("sysparm_count"), "true");
  assertEquals(u.searchParams.get("sysparm_avg_fields"), "reassignment_count");
});

Deno.test("tableAggregate refuses a request with nothing to aggregate", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: [] }), { status: 200 }),
  );
  const { ctx } = fakeContext();
  try {
    await assertRejects(
      () => run("tableAggregate", { table: "incident", count: false }, ctx),
      Error,
      "no aggregation",
    );
  } finally {
    restore();
  }
  assertEquals(calls.length, 0);
});

// ---------------------------------------------------------------------------
// Gate-fix coverage: retries, pre-flight checks, provisioning, CRUD.
// ---------------------------------------------------------------------------

const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers });

const notFound = () =>
  new Response('{"error":{"message":"No Record found"}}', {
    status: 404,
    statusText: "Not Found",
  });

/** Deterministic fake sys_id: 32 hex chars from a small counter. */
const fakeId = (n: number) => n.toString(16).padStart(32, "0");

/**
 * Route stubbed calls by method + table. `routes` receives the method, the
 * Table API table (or the raw pathname) and the URL; returning undefined
 * falls through to a generic insert answer for POSTs and an empty list
 * otherwise.
 */
function routed(
  calls: Captured[],
  routes: (method: string, table: string, url: URL, body: unknown) =>
    | Response
    | undefined,
) {
  let seq = 0x100;
  return mockFetch(calls, (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const m = url.pathname.match(/^\/api\/now\/table\/([^/]+)/);
    const table = m ? m[1] : url.pathname;
    const body = typeof init?.body === "string"
      ? JSON.parse(init.body)
      : undefined;
    const r = routes(method, table, url, body);
    if (r) return r;
    if (method === "POST") {
      return json({ result: { sys_id: fakeId(seq++), ...body } }, 201);
    }
    if (method === "PATCH") {
      // Echo the record as ServiceNow does after a successful update.
      const id = url.pathname.split("/").pop() ?? "";
      return json({ result: { sys_id: id, ...body } });
    }
    return json({ result: [] });
  });
}

/** Make sleeps instant for the duration of `fn`, recording requested waits. */
async function instantSleep<T>(fn: (waits: number[]) => Promise<T>) {
  const original = clientTiming.sleep;
  const waits: number[] = [];
  clientTiming.sleep = (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  };
  try {
    return await fn(waits);
  } finally {
    clientTiming.sleep = original;
  }
}

function loggingContext() {
  const base = fakeContext();
  const logs: Array<{ msg: string; vars?: Record<string, unknown> }> = [];
  base.ctx.logger = {
    info: (msg: string, vars?: Record<string, unknown>) => {
      logs.push({ msg, vars });
    },
  } as typeof base.ctx.logger;
  return { ...base, logs };
}

const methodsOf = (calls: Captured[]) =>
  calls.map((c) => `${c.init?.method ?? "GET"} ${new URL(c.url).pathname}`);

// --- retry ------------------------------------------------------------------

Deno.test("GET retries a 429 honouring Retry-After, then succeeds", async () => {
  const calls: Captured[] = [];
  let n = 0;
  const restore = mockFetch(
    calls,
    () =>
      n++ === 0
        ? new Response("slow down", {
          status: 429,
          headers: { "Retry-After": "2" },
        })
        : json({ result: [] }),
  );
  try {
    await instantSleep(async (waits) => {
      const out = await snApi("/api/now/table/incident", globalArgs);
      assertEquals(out, { result: [] });
      assertEquals(calls.length, 2);
      assertEquals(waits, [2000]);
    });
  } finally {
    restore();
  }
});

Deno.test("GET gives up after maxRetries on a persistent 503", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response("down", { status: 503, statusText: "Unavailable" }),
  );
  try {
    await instantSleep(async () => {
      await assertRejects(
        () => snApi("/api/now/table/incident", globalArgs),
        Error,
        "ServiceNow API 503",
      );
      assertEquals(calls.length, clientTiming.maxRetries + 1);
    });
  } finally {
    restore();
  }
});

Deno.test("POST is never retried, even on 429", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response("slow down", { status: 429 }),
  );
  try {
    await instantSleep(async (waits) => {
      await assertRejects(
        () =>
          snApi("/api/now/table/incident", globalArgs, {
            method: "POST",
            body: { short_description: "x" },
          }),
        Error,
        "ServiceNow API 429",
      );
      assertEquals(calls.length, 1);
      assertEquals(waits, []);
    });
  } finally {
    restore();
  }
});

Deno.test("retryDelayMs uses backoff, Retry-After seconds or date, and caps", () => {
  assertEquals(retryDelayMs(null, 0), clientTiming.baseDelayMs);
  assertEquals(retryDelayMs(null, 2), clientTiming.baseDelayMs * 4);
  assertEquals(retryDelayMs("3", 0), 3000);
  assertEquals(retryDelayMs("100000", 0), clientTiming.maxDelayMs);
  const future = new Date(Date.now() + 5000).toUTCString();
  const d = retryDelayMs(future, 0);
  assert(d > 3000 && d <= 5000, `date delay ${d}`);
});

// --- encoded query guard, naming -------------------------------------------

Deno.test("encodedQueryValue refuses separators, line breaks and javascript:", () => {
  assertEquals(encodedQueryValue("name", "Acme Corp"), "Acme Corp");
  for (const bad of ["Acme^ORname!=x", "a\nb", "javascript:gs.getUser()"]) {
    let threw = false;
    try {
      encodedQueryValue("name", bad);
    } catch (e) {
      threw = (e as Error).message.startsWith("pre-flight [query]");
    }
    assert(threw, bad);
  }
});

Deno.test("stableName is stable per key and distinct across keys", () => {
  const long = "x".repeat(200);
  assertEquals(stableName(long, "k1"), stableName(long, "k1"));
  assertNotEquals(stableName(long, "k1"), stableName(long, "k2"));
  assert(stableName(long, "k1").length <= 80);
});

// --- lookup ----------------------------------------------------------------

Deno.test("lookup records instance metadata and the impersonated user", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (_m, table) => {
    if (table === "sys_properties") {
      return json({
        result: [{ name: "glide.war", value: "glide-test.zip" }],
      });
    }
    if (table === "sys_user") {
      return json({
        result: [{
          sys_id: SYS_ID,
          user_name: "alice.example",
          name: "Alice Example",
          roles: "admin",
        }],
      });
    }
  });
  try {
    const { ctx, writes } = fakeContext();
    await run("lookup", {}, ctx);
    assertEquals(writes[0].spec, "instance-info");
    assertEquals(writes[0].name, "example");
    // deno-lint-ignore no-explicit-any
    const d = writes[0].data as Record<string, any>;
    assertEquals(d.warFile, "glide-test.zip");
    assertEquals(d.currentUser.userName, "alice.example");
  } finally {
    restore();
  }
});

Deno.test("lookup refuses a response without a result array", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => json({ error: "odd" }));
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => run("lookup", {}, ctx),
      Error,
      "no result array",
    );
  } finally {
    restore();
  }
});

// --- table CRUD --------------------------------------------------------------

Deno.test("tableGet fetches one record with fields and display value", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => json({ result: { sys_id: SYS_ID } }));
  try {
    const { ctx, writes } = fakeContext();
    await run("tableGet", {
      table: "incident",
      sysId: SYS_ID,
      fields: "number",
      displayValue: "true",
    }, ctx);
    const url = new URL(calls[0].url);
    assertEquals(url.pathname, `/api/now/table/incident/${SYS_ID}`);
    assertEquals(url.searchParams.get("sysparm_fields"), "number");
    assertEquals(url.searchParams.get("sysparm_display_value"), "true");
    assertEquals(writes[0].name, `incident-${SYS_ID.slice(-12)}`);
  } finally {
    restore();
  }
});

Deno.test("tableCreate POSTs the fields and records the new row", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx, writes } = fakeContext();
    await run("tableCreate", {
      table: "incident",
      fields: { short_description: "Test" },
    }, ctx);
    assertEquals(calls[0].init?.method, "POST");
    assertEquals(JSON.parse(calls[0].init?.body as string), {
      short_description: "Test",
    });
    assertEquals((writes[0].data as { sysId: string }).sysId, fakeId(0x100));
  } finally {
    restore();
  }
});

Deno.test("tableCreate fails when the insert returns no sys_id", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => json({ result: {} }, 201));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => run("tableCreate", { table: "incident", fields: {} }, ctx),
      Error,
      "returned no sys_id",
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("tableCreate refuses a malformed table name before any call", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => run("tableCreate", { table: "../incident", fields: {} }, ctx),
      Error,
      "pre-flight [format]",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("tableUpdate checks the record exists, then PATCHes", async () => {
  const calls: Captured[] = [];
  const restore = routed(
    calls,
    (m) =>
      m === "PATCH"
        ? json({ result: { sys_id: SYS_ID, state: "2" } })
        : json({ result: { sys_id: SYS_ID } }),
  );
  try {
    const { ctx, writes } = fakeContext();
    await run("tableUpdate", {
      table: "incident",
      sysId: SYS_ID,
      fields: { state: "2" },
    }, ctx);
    assertEquals(methodsOf(calls), [
      `GET /api/now/table/incident/${SYS_ID}`,
      `PATCH /api/now/table/incident/${SYS_ID}`,
    ]);
    assertEquals(
      (writes[0].data as { record: { state: string } }).record.state,
      "2",
    );
  } finally {
    restore();
  }
});

Deno.test("tableUpdate refuses a missing record without PATCHing", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => notFound());
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        run(
          "tableUpdate",
          { table: "incident", sysId: SYS_ID, fields: {} },
          ctx,
        ),
      Error,
      "pre-flight [live]",
    );
    assertEquals(calls.length, 1);
  } finally {
    restore();
  }
});

Deno.test("tableDelete looks the record up, then deletes it", async () => {
  const calls: Captured[] = [];
  const restore = routed(
    calls,
    (m) =>
      m === "DELETE"
        ? new Response(null, { status: 204 })
        : json({ result: { sys_id: SYS_ID } }),
  );
  try {
    const { ctx } = fakeContext();
    await run("tableDelete", { table: "incident", sysId: SYS_ID }, ctx);
    assertEquals(methodsOf(calls), [
      `GET /api/now/table/incident/${SYS_ID}`,
      `DELETE /api/now/table/incident/${SYS_ID}`,
    ]);
  } finally {
    restore();
  }
});

Deno.test("tableDelete treats an already-absent record as success", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => notFound());
  try {
    const { ctx, logs } = loggingContext();
    const out = await run(
      "tableDelete",
      { table: "incident", sysId: SYS_ID },
      ctx,
    );
    assertEquals(out.dataHandles, []);
    assertEquals(calls.length, 1);
    assert(logs.some((l) => l.vars?.outcome === "Already absent:"));
  } finally {
    restore();
  }
});

Deno.test("tableDelete pre-flight: sys_id format and sys_* policy", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => run("tableDelete", { table: "incident", sysId: "not-an-id" }, ctx),
      Error,
      "pre-flight [format]",
    );
    await assertRejects(
      () => run("tableDelete", { table: "sys_user", sysId: SYS_ID }, ctx),
      Error,
      "pre-flight [policy]",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("tableDelete on a sys_* table proceeds with allowSystemTables", async () => {
  const calls: Captured[] = [];
  const restore = routed(
    calls,
    (m) =>
      m === "DELETE"
        ? new Response(null, { status: 204 })
        : json({ result: { sys_id: SYS_ID } }),
  );
  try {
    const { ctx } = fakeContext();
    await run("tableDelete", {
      table: "sys_report",
      sysId: SYS_ID,
      allowSystemTables: true,
    }, ctx);
    assertEquals(calls.length, 2);
  } finally {
    restore();
  }
});

Deno.test("tableDeleteMany checks every record before deleting any", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => new Response(null, { status: 204 }));
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        run("tableDeleteMany", {
          records: [
            { table: "incident", sysId: SYS_ID },
            { table: "incident", sysId: "bad" },
          ],
        }, ctx),
      Error,
      "records[1].sysId",
    );
    await assertRejects(
      () =>
        run("tableDeleteMany", {
          records: [{ table: "sys_report", sysId: SYS_ID }],
        }, ctx),
      Error,
      "pre-flight [policy]",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("tableDeleteMany writes one stable delete-batch name", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => new Response(null, { status: 204 }));
  try {
    const { ctx, writes } = fakeContext();
    const input = {
      records: [{ table: "sys_report", sysId: SYS_ID, label: "r1" }],
      allowSystemTables: true,
    };
    await run("tableDeleteMany", input, ctx);
    await run("tableDeleteMany", input, ctx);
    assertEquals(writes.map((w) => w.name), ["delete-batch", "delete-batch"]);
    assertEquals((writes[0].data as { deleted: number }).deleted, 1);
  } finally {
    restore();
  }
});

// --- aggregate / restCall / attachmentList ------------------------------------

Deno.test("tableAggregate names are stable per query and differ across queries", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => json({ result: { stats: {} } }));
  try {
    const { ctx, writes } = fakeContext();
    await run(
      "tableAggregate",
      { table: "incident", query: "active=true" },
      ctx,
    );
    await run(
      "tableAggregate",
      { table: "incident", query: "active=true" },
      ctx,
    );
    await run(
      "tableAggregate",
      { table: "incident", query: "active=false" },
      ctx,
    );
    assertEquals(writes[0].name, writes[1].name);
    assertNotEquals(writes[0].name, writes[2].name);
    assert(writes[0].name.startsWith("aggregate-incident-"));
  } finally {
    restore();
  }
});

Deno.test("restCall records the real HTTP status", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => json({ result: { ok: true } }, 201));
  try {
    const { ctx, writes } = fakeContext();
    await run("restCall", {
      path: "/api/x_example_app/widget",
      method: "POST",
      body: { a: 1 },
    }, ctx);
    const d = writes[0].data as { status: number; response: unknown };
    assertEquals(d.status, 201);
    assertEquals(d.response, { result: { ok: true } });
  } finally {
    restore();
  }
});

Deno.test("restCall DELETE needs confirmDelete", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => new Response(null, { status: 204 }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () =>
        run("restCall", {
          path: "/api/x_example_app/widget/1",
          method: "DELETE",
        }, ctx),
      Error,
      "pre-flight [policy]",
    );
    assertEquals(calls.length, 0);
    await run("restCall", {
      path: "/api/x_example_app/widget/1",
      method: "DELETE",
      confirmDelete: true,
    }, ctx);
    assertEquals((writes[0].data as { status: number }).status, 204);
  } finally {
    restore();
  }
});

Deno.test("restCall names are stable per request and differ by params", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => json({}));
  try {
    const { ctx, writes } = fakeContext();
    const base = { path: "/api/x_example_app/widget", method: "GET" };
    await run("restCall", base, ctx);
    await run("restCall", base, ctx);
    await run("restCall", { ...base, params: { a: "1" } }, ctx);
    assertEquals(writes[0].name, writes[1].name);
    assertNotEquals(writes[0].name, writes[2].name);
  } finally {
    restore();
  }
});

Deno.test("attachmentList flags truncation when a full page came back", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => json({ result: [ROW] }));
  try {
    const { ctx, writes } = fakeContext();
    await run("attachmentList", { limit: 1 }, ctx);
    const summary = writes.find((w) => w.spec === "query-summary")!
      .data as { truncated: boolean; nextOffset: number | null };
    assertEquals(summary.truncated, true);
    assertEquals(summary.nextOffset, 1);
  } finally {
    restore();
  }
});

// --- commitAppSource -----------------------------------------------------------

const TRACKER = fakeId(0xabc);

function commitRoutes(states: string[]) {
  let i = 0;
  return (m: string, table: string) => {
    if (m === "POST" && table === "/api/x_example_app/source/commit-source") {
      return json({ result: { trackerId: TRACKER } });
    }
    if (table === "sys_execution_tracker") {
      const state = states[Math.min(i++, states.length - 1)];
      return json({ result: { state, message: `state ${state}` } });
    }
  };
}

const commitArgs = {
  commitEndpoint: "/api/x_example_app/source/commit-source",
  commitMessage: "Release",
};

Deno.test("commitAppSource succeeds when the tracker reaches state 2", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, commitRoutes(["1", "2"]));
  try {
    await instantSleep(async () => {
      const { ctx, writes } = fakeContext();
      await run("commitAppSource", commitArgs, ctx);
      const d = writes[0].data as { success: boolean; state: string };
      assertEquals(d.success, true);
      assertEquals(d.state, "2");
      assertEquals(
        JSON.parse(calls[0].init?.body as string).commitMessage,
        "Release",
      );
    });
  } finally {
    restore();
  }
});

Deno.test("commitAppSource throws on a failed commit but records it", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, commitRoutes(["4"]));
  try {
    await instantSleep(async () => {
      const { ctx, writes } = fakeContext();
      await assertRejects(
        () => run("commitAppSource", commitArgs, ctx),
        Error,
        `tracker ${TRACKER} ended in state '4'`,
      );
      assertEquals((writes[0].data as { success: boolean }).success, false);
    });
  } finally {
    restore();
  }
});

Deno.test("commitAppSource throws when the poll times out", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, commitRoutes(["1"]));
  try {
    await instantSleep(async (waits) => {
      const { ctx, writes } = fakeContext();
      await assertRejects(
        () => run("commitAppSource", { ...commitArgs, pollSeconds: 4 }, ctx),
        Error,
        "did not finish within 4s",
      );
      // 4s at a 2s interval: two reads, one wait between them.
      assertEquals(
        calls.filter((c) => c.url.includes("sys_execution_tracker")).length,
        2,
      );
      assertEquals(waits, [2000]);
      assertEquals((writes[0].data as { state: string }).state, "1");
    });
  } finally {
    restore();
  }
});

Deno.test("commitAppSource refuses an endpoint outside /api/", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        run("commitAppSource", { ...commitArgs, commitEndpoint: "/x.do" }, ctx),
      Error,
      "pre-flight [format]",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

// --- withSessionScope ------------------------------------------------------------

const PREF = fakeId(0x9);
const APP_SCOPE = fakeId(0x5c0);

function prefRoutes(opts: { value: string; concurrentValue?: string }) {
  let current = opts.value;
  return (m: string, table: string, url: URL, body: unknown) => {
    if (table !== "sys_user_preference") return undefined;
    if (m === "GET" && url.pathname.endsWith(PREF)) {
      return json({ result: { value: opts.concurrentValue ?? current } });
    }
    if (m === "GET") {
      return json({ result: [{ sys_id: PREF, value: current }] });
    }
    if (m === "PATCH") {
      current = (body as { value: string }).value;
      return json({ result: { sys_id: PREF, value: current } });
    }
  };
}

Deno.test("withSessionScope switches the preference and restores it", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, prefRoutes({ value: "global" }));
  try {
    const { ctx } = fakeContext();
    const out = await withSessionScope(
      APP_SCOPE,
      globalArgs,
      ctx.logger,
      () => Promise.resolve("done"),
    );
    assertEquals(out, "done");
    const patches = calls.filter((c) => c.init?.method === "PATCH").map((c) =>
      JSON.parse(c.init?.body as string).value
    );
    assertEquals(patches, [APP_SCOPE, "global"]);
  } finally {
    restore();
  }
});

Deno.test("withSessionScope restores after fn fails and rethrows fn's error", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, prefRoutes({ value: "global" }));
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        withSessionScope(
          APP_SCOPE,
          globalArgs,
          ctx.logger,
          () => Promise.reject(new Error("boom in fn")),
        ),
      Error,
      "boom in fn",
    );
    const patches = calls.filter((c) => c.init?.method === "PATCH").length;
    assertEquals(patches, 2);
  } finally {
    restore();
  }
});

Deno.test("withSessionScope: a failing restore never masks fn's error", async () => {
  const calls: Captured[] = [];
  let patched = 0;
  const pref = prefRoutes({ value: "global" });
  const restore = routed(calls, (m, table, url, body) => {
    if (m === "PATCH" && patched++ > 0) {
      return new Response("restore broke", { status: 403 });
    }
    return pref(m, table, url, body);
  });
  try {
    const { ctx, logs } = loggingContext();
    await assertRejects(
      () =>
        withSessionScope(
          APP_SCOPE,
          globalArgs,
          ctx.logger,
          () => Promise.reject(new Error("original failure")),
        ),
      Error,
      "original failure",
    );
    assert(logs.some((l) => l.msg.startsWith("WARNING: could not restore")));
  } finally {
    restore();
  }
});

Deno.test("withSessionScope leaves a preference another session changed", async () => {
  const calls: Captured[] = [];
  const restore = routed(
    calls,
    prefRoutes({ value: "global", concurrentValue: fakeId(0x777) }),
  );
  try {
    const { ctx, logs } = loggingContext();
    await withSessionScope(
      APP_SCOPE,
      globalArgs,
      ctx.logger,
      () => Promise.resolve(),
    );
    assertEquals(calls.filter((c) => c.init?.method === "PATCH").length, 1);
    assert(logs.some((l) => l.msg.includes("changed to")));
  } finally {
    restore();
  }
});

// --- findOrCreateCompany -----------------------------------------------------

Deno.test("findOrCreateCompany returns an existing company without inserting", async () => {
  const calls: Captured[] = [];
  const restore = routed(
    calls,
    (m, table) =>
      m === "GET" && table === "core_company"
        ? json({ result: [{ sys_id: SYS_ID, name: "Acme" }] })
        : undefined,
  );
  try {
    const { ctx, writes } = fakeContext();
    await run("findOrCreateCompany", { name: "Acme" }, ctx);
    assertEquals(
      new URL(calls[0].url).searchParams.get("sysparm_query"),
      "name=Acme",
    );
    assertEquals(calls.length, 1);
    assert(writes[0].name.startsWith("company-acme-"), writes[0].name);
    const d = writes[0].data as { companySysId: string; created: boolean };
    assertEquals(d, { ...d, companySysId: SYS_ID, created: false });
  } finally {
    restore();
  }
});

Deno.test("findOrCreateCompany creates a missing company", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx, writes } = fakeContext();
    await run("findOrCreateCompany", {
      name: "Acme",
      outputName: "customer-company",
    }, ctx);
    assertEquals(methodsOf(calls), [
      "GET /api/now/table/core_company",
      "POST /api/now/table/core_company",
    ]);
    assertEquals(JSON.parse(calls[1].init?.body as string), { name: "Acme" });
    assertEquals(writes[0].name, "customer-company");
    assertEquals((writes[0].data as { created: boolean }).created, true);
  } finally {
    restore();
  }
});

Deno.test("findOrCreateCompany refuses a name that would inject query terms", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => run("findOrCreateCompany", { name: "Acme^ORname!=x" }, ctx),
      Error,
      "may not contain '^'",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

// --- setupOAuthProvider / addOAuthAccount --------------------------------------

const ENTITY = fakeId(0xe1);
const PROFILE = fakeId(0xf1);
const providerArgs = {
  name: "Example Provider",
  authUrl: "https://provider.example.com/oauth/authorize",
  tokenUrl: "https://provider.example.com/oauth/token",
  providerClientId: "client-placeholder",
  scopes: ["read", "write"],
  connectionAliasName: "example-alias",
};

Deno.test("setupOAuthProvider creates entity, scopes, links and alias", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table) => {
    if (m === "POST" && table === "oauth_entity") {
      return json({ result: { sys_id: ENTITY } }, 201);
    }
    if (m === "GET" && table === "oauth_entity_profile") {
      return json({ result: [{ sys_id: PROFILE }] });
    }
  });
  try {
    const { ctx, writes } = fakeContext();
    await run("setupOAuthProvider", providerArgs, ctx);
    const posts = calls.filter((c) => c.init?.method === "POST");
    assertEquals(
      posts.map((c) => new URL(c.url).pathname.split("/").pop()),
      [
        "oauth_entity",
        "oauth_entity_scope",
        "oauth_entity_profile_scope",
        "oauth_entity_scope",
        "oauth_entity_profile_scope",
        "sys_alias",
      ],
    );
    const entityBody = JSON.parse(posts[0].init?.body as string);
    assertEquals(entityBody.client_secret, undefined);
    assertEquals(entityBody.use_pkce, "true");
    // deno-lint-ignore no-explicit-any
    const d = writes[0].data as Record<string, any>;
    assertEquals(d.entitySysId, ENTITY);
    assertEquals(d.profileSysId, PROFILE);
    assertEquals(d.entityReused, false);
    assertEquals(d.scopes.length, 2);
    assert(typeof d.aliasSysId === "string" && d.aliasSysId.length === 32);
    assertEquals(d.sysScope, "global");
  } finally {
    restore();
  }
});

Deno.test("setupOAuthProvider reuses an existing entity, scope and link", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table) => {
    if (m !== "GET") return undefined;
    if (table === "oauth_entity") return json({ result: [{ sys_id: ENTITY }] });
    if (table === "oauth_entity_profile") {
      return json({ result: [{ sys_id: PROFILE }] });
    }
    if (table === "oauth_entity_scope") {
      return json({ result: [{ sys_id: fakeId(0x5) }] });
    }
    if (table === "oauth_entity_profile_scope") {
      return json({ result: [{ sys_id: fakeId(0x6) }] });
    }
    if (table === "sys_alias") {
      return json({ result: [{ sys_id: fakeId(0x7) }] });
    }
  });
  try {
    const { ctx, writes } = fakeContext();
    await run("setupOAuthProvider", providerArgs, ctx);
    assertEquals(calls.filter((c) => c.init?.method === "POST").length, 0);
    assertEquals(
      (writes[0].data as { entityReused: boolean }).entityReused,
      true,
    );
  } finally {
    restore();
  }
});

Deno.test("setupOAuthProvider without a default profile fails and lists the created entity", async () => {
  const calls: Captured[] = [];
  const restore = routed(
    calls,
    (m, table) =>
      m === "POST" && table === "oauth_entity"
        ? json({ result: { sys_id: ENTITY } }, 201)
        : undefined,
  );
  try {
    await instantSleep(async (waits) => {
      const { ctx, writes } = fakeContext();
      const err = await assertRejects(
        () => run("setupOAuthProvider", providerArgs, ctx),
        Error,
        "No default oauth_entity_profile",
      );
      assert(err.message.includes(`"sysId":"${ENTITY}"`));
      assert(err.message.includes(`"table":"oauth_entity"`));
      assertEquals(waits.length, 5);
      assertEquals(writes.length, 0);
    });
  } finally {
    restore();
  }
});

Deno.test("setupOAuthProvider refuses a scope sys_id that is not a sys_id", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        run("setupOAuthProvider", { ...providerArgs, sysScope: "x_app" }, ctx),
      Error,
      "pre-flight [format]",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

const accountArgs = {
  accountName: "Contoso Org",
  oauthEntityProfileSysId: PROFILE,
  connectionUrl: "https://api.example.com",
  registryTable: "x_example_app_registry",
  registryFields: { name: "Contoso" },
};

/** Session already in global: no preference switching needed. */
/**
 * Session preference (global scope) plus a schema in which every table has
 * the customer scope columns, so the pre-flight [live] column check passes.
 */
const globalPref = (m: string, table: string, url?: URL) => {
  if (m === "GET" && table === "sys_user_preference") {
    return json({ result: [{ sys_id: PREF, value: "global" }] });
  }
  if (m === "GET" && table === "sys_db_object") {
    const q = url?.searchParams.get("sysparm_query") ?? "";
    const name = q.startsWith("name=") ? q.slice(5) : "task";
    return json({ result: [{ name, super_class: "" }] });
  }
  if (m === "GET" && table === "sys_dictionary") {
    return json({ result: [{ sys_id: SYS_ID, name: "task" }] });
  }
  return undefined;
};

Deno.test("addOAuthAccount mints alias, credential, connection and registry row", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => globalPref(m, table, url));
  try {
    const { ctx, writes } = fakeContext();
    await run("addOAuthAccount", accountArgs, ctx);
    const posts = calls.filter((c) => c.init?.method === "POST");
    assertEquals(
      posts.map((c) => new URL(c.url).pathname.split("/").pop()),
      [
        "sys_alias",
        "oauth_2_0_credentials",
        "http_connection",
        "x_example_app_registry",
      ],
    );
    const conn = JSON.parse(posts[2].init?.body as string);
    assertEquals(conn.host, "api.example.com");
    assertEquals(conn.protocol, "https");
    const row = JSON.parse(posts[3].init?.body as string);
    // deno-lint-ignore no-explicit-any
    const d = writes[0].data as Record<string, any>;
    assertEquals(row.connection, d.connectionSysId);
    assertEquals(row.name, "Contoso");
    assertEquals(d.aliasMinted, true);
    assertEquals(d.reused, []);
  } finally {
    restore();
  }
});

Deno.test("addOAuthAccount reports created records when a later insert has no sys_id", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table) => {
    if (m === "POST" && table === "http_connection") {
      return json({ result: {} }, 201);
    }
    return globalPref(m, table);
  });
  try {
    const { ctx, writes } = fakeContext();
    const err = await assertRejects(
      () => run("addOAuthAccount", accountArgs, ctx),
      Error,
      "insert into http_connection returned no sys_id",
    );
    assert(err.message.includes(`"table":"sys_alias"`));
    assert(err.message.includes(`"table":"oauth_2_0_credentials"`));
    // Nothing is inserted after the failure.
    assertEquals(
      calls.filter((c) => c.url.includes("x_example_app_registry")).length,
      0,
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

// --- provisionCustomerReports / provisionCustomerDashboard -----------------------

const COMPANY = fakeId(0xc0);

Deno.test("provisionCustomerReports scopes filters and reuses identical reports", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => {
    const g = globalPref(m, table, url);
    if (g) return g;
    if (m === "GET" && table === "sys_report") {
      const q = url.searchParams.get("sysparm_query") ?? "";
      return q.startsWith("title=Acme - Open")
        ? json({
          result: [{
            sys_id: fakeId(0xaa),
            filter: `company=${COMPANY}^active=true^company=${COMPANY}`,
          }],
        })
        : json({ result: [] });
    }
  });
  try {
    const { ctx, writes } = fakeContext();
    await run("provisionCustomerReports", {
      company: COMPANY,
      reportSet: [
        {
          title: "Acme - Open",
          table: "incident",
          type: "list",
          filter: "active=true",
        },
        { title: "Acme - All", table: "incident", type: "pie", field: "state" },
      ],
    }, ctx);
    const posts = calls.filter((c) => c.init?.method === "POST");
    assertEquals(posts.length, 1);
    const body = JSON.parse(posts[0].init?.body as string);
    assertEquals(body.filter, `company=${COMPANY}`);
    assertEquals(body.sys_scope, "global");
    assertEquals(body.field, "state");
    const d = writes[0].data as {
      reports: Array<{ reused: boolean; sysId: string }>;
    };
    assertEquals(d.reports.map((r) => r.reused), [true, false]);
    assertEquals(d.reports[0].sysId, fakeId(0xaa));
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerReports refuses a non-sys_id company and a '^' title", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        run("provisionCustomerReports", {
          company: "Acme",
          reportSet: [{ title: "t", table: "incident", type: "list" }],
        }, ctx),
      Error,
      "pre-flight [format]",
    );
    await assertRejects(
      () =>
        run("provisionCustomerReports", {
          reportSet: [{
            title: "t^ORtitle!=x",
            table: "incident",
            type: "list",
          }],
        }, ctx),
      Error,
      "pre-flight [query]",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

const dashArgs = {
  dashboardName: "Example Fleet Operations",
  tabs: [{
    name: "Overview",
    widgets: [{ reportTitle: "Acme - Open", x: 0, y: 0, w: 6, h: 8 }],
  }],
};

function dashRoutes(
  extra?: (m: string, table: string) => Response | undefined,
) {
  return (m: string, table: string) => {
    const e = extra?.(m, table);
    if (e) return e;
    const g = globalPref(m, table);
    if (g) return g;
    if (m === "GET" && table === "sys_report") {
      return json({ result: [{ sys_id: fakeId(0xaa), type: "list" }] });
    }
  };
}

Deno.test("provisionCustomerDashboard builds the canvas chain", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, dashRoutes());
  try {
    const { ctx, writes } = fakeContext();
    await run("provisionCustomerDashboard", dashArgs, ctx);
    const tables = calls.filter((c) => c.init?.method === "POST").map((c) =>
      new URL(c.url).pathname.split("/").pop()
    );
    assertEquals(tables.slice(0, 5), [
      "pa_dashboards",
      "sys_portal_page",
      "sys_grid_canvas",
      "pa_tabs",
      "pa_m2m_dashboard_tabs",
    ]);
    assertEquals(
      tables.filter((t) => t === "sys_portal_preferences").length,
      8,
    );
    assertEquals(tables[tables.length - 1], "sys_grid_canvas_pane");
    // deno-lint-ignore no-explicit-any
    const d = writes[0].data as Record<string, any>;
    assertEquals(d.tabs[0].widgets[0].reportSysId, fakeId(0xaa));
    assert(
      writes[0].name.startsWith("dashboard-example-fleet-operations-"),
      writes[0].name,
    );
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerDashboard refuses an existing dashboard name", async () => {
  const calls: Captured[] = [];
  const restore = routed(
    calls,
    dashRoutes((m, table) =>
      m === "GET" && table === "pa_dashboards"
        ? json({ result: [{ sys_id: fakeId(0xd0) }] })
        : undefined
    ),
  );
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => run("provisionCustomerDashboard", dashArgs, ctx),
      Error,
      "already exists",
    );
    assertEquals(calls.filter((c) => c.init?.method === "POST").length, 0);
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerDashboard lists created records on a mid-build failure", async () => {
  const calls: Captured[] = [];
  const restore = routed(
    calls,
    dashRoutes((m, table) =>
      m === "POST" && table === "pa_tabs"
        ? new Response("rejected", { status: 400 })
        : undefined
    ),
  );
  try {
    const { ctx, writes } = fakeContext();
    const err = await assertRejects(
      () => run("provisionCustomerDashboard", dashArgs, ctx),
      Error,
      "provisionCustomerDashboard failed after creating 3 record(s)",
    );
    for (const t of ["pa_dashboards", "sys_portal_page", "sys_grid_canvas"]) {
      assert(err.message.includes(`"table":"${t}"`), t);
    }
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerDashboard refuses a report title with '^'", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        run("provisionCustomerDashboard", {
          ...dashArgs,
          tabs: [{
            name: "T",
            widgets: [{ reportTitle: "x^ORtitle!=y", x: 0, y: 0, w: 1, h: 1 }],
          }],
        }, ctx),
      Error,
      "may not contain '^'",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

// --- re-gate regression tests (probe cases) ------------------------------------

/** Every findOrCreateCompany name the re-gate probe tried, and whether it must be refused. */
const COMPANY_NAME_PROBES: Array<[string, string, boolean]> = [
  ["NQ-no-caret", "AcmeNQname!=x", false],
  ["caret-OR", "Acme^ORname!=x", true],
  ["caret-NQ", "Acme^NQname!=x", true],
  ["newline", "Acme\nname!=x", true],
  ["u2028", "Acme ^x", true],
  ["pct5E", "Acme%5EORname!=x", false],
  ["fullwidth", "Acme＾ORname!=x", false],
  ["modifier-circ", "AcmeˆORname!=x", false],
  ["js", "javascript:gs.getUserID()", true],
  ["js-tab", "\tjavascript:x", true],
  ["js-ctrl", "\u0001javascript:x", true],
  ["js-zwsp", "​javascript:x", true],
  ["NULL", "NULL", true],
  ["blank", " ", true],
  ["EQ", "AcmeEQ", false],
  ["amp", "Acme&sysparm_limit=999", false],
];

Deno.test("findOrCreateCompany: every probe payload is refused or sent literally", async () => {
  for (const [label, name, refuse] of COMPANY_NAME_PROBES) {
    const calls: Captured[] = [];
    const restore = routed(calls, () => undefined);
    try {
      const { ctx } = fakeContext();
      if (refuse) {
        await assertRejects(
          () => run("findOrCreateCompany", { name }, ctx),
          Error,
          "pre-flight [query]",
          label,
        );
        assertEquals(calls.length, 0, label);
      } else {
        await run("findOrCreateCompany", { name }, ctx);
        // Inert payloads travel as one literal value (URLSearchParams encodes
        // '&' and '%'), so the query is exactly name=<payload>.
        assertEquals(
          new URL(calls[0].url).searchParams.get("sysparm_query"),
          `name=${name}`,
          label,
        );
      }
    } finally {
      restore();
    }
  }
});

Deno.test("encodedQueryValue refuses C1 controls, separators, zero-width and NULL", () => {
  for (
    const v of [
      "a\u0085b",
      "a b",
      "a‌b",
      "a‍b",
      "﻿Acme",
      "null",
      " NULL ",
      "",
      "\u007f",
    ]
  ) {
    let threw = false;
    try {
      encodedQueryValue("v", v);
    } catch (e) {
      threw = (e as Error).message.startsWith("pre-flight [query]");
    }
    assert(threw, JSON.stringify(v));
  }
  assertEquals(encodedQueryValue("v", "Acme Inc."), "Acme Inc.");
});

Deno.test("attachmentList: probe vectors cannot escape the table/record scope", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: [] }), { status: 200 }),
  );
  try {
    const { ctx } = fakeContext();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ tableName: "incident", tableSysId: SYS_ID, query: "NQtable_name=sys_user" }, "pre-flight [query]"],
      [{ tableSysId: SYS_ID, query: "ORsys_idISNOTEMPTY" }, "pre-flight [query]"],
      [{ tableSysId: SYS_ID, query: "  or sys_idISNOTEMPTY" }, "pre-flight [query]"],
      [{ tableName: "javascript:gs.getUserID()" }, "pre-flight [format]"],
      [{ tableName: "incident\nx" }, "pre-flight [format]"],
      [{ tableSysId: "javascript:x" }, "pre-flight [format]"],
      [{ tableName: "incident", query: "javascript:gs.getUserID()" }, "pre-flight [query]"],
    ];
    for (const [args, msg] of cases) {
      await assertRejects(
        () => run("attachmentList", args, ctx),
        Error,
        msg,
        JSON.stringify(args),
      );
    }
    assertEquals(calls.length, 0);
    await run("attachmentList", {
      tableName: "incident",
      tableSysId: SYS_ID,
      query: "content_type=application/pdf",
    }, ctx);
    assertEquals(
      new URL(calls[0].url).searchParams.get("sysparm_query"),
      `table_name=incident^table_sys_id=${SYS_ID}^content_type=application/pdf`,
    );
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerReports refuses ^NQ/^EQ filters when a company or org is set", async () => {
  for (
    const [scope, filter] of [
      [{ company: COMPANY }, "active=true^NQactive=false"],
      [{ company: COMPANY }, "active=true^NqActive=false"],
      [{ company: COMPANY }, "active=true^eQx=1"],
      [{ company: COMPANY }, "active=true^ nq"],
      [{ company: COMPANY }, "active=true^EQ"],
      [{ org: COMPANY }, "a=b^NQc=d"],
    ] as Array<[Record<string, string>, string]>
  ) {
    const calls: Captured[] = [];
    const restore = routed(calls, () => undefined);
    try {
      const { ctx } = fakeContext();
      await assertRejects(
        () =>
          run("provisionCustomerReports", {
            ...scope,
            reportSet: [{ title: "T", table: "incident", type: "list", filter }],
          }, ctx),
        Error,
        "pre-flight [policy]",
        filter,
      );
      assertEquals(calls.length, 0, filter);
    } finally {
      restore();
    }
  }
  // Lower-case fields that merely start with nq/eq are not operators.
  for (const filter of ["active=true^equipment=1", "active=true^nqx_count>1"]) {
    const { bodies } = await reportsRun({
      company: COMPANY,
      reportSet: [{ title: "T", table: "incident", type: "list", filter }],
    });
    assertEquals(
      bodies[0].filter,
      `company=${COMPANY}^${filter}^company=${COMPANY}`,
    );
  }
  // Generic (no company/org) sets carry no scope clause to escape.
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => globalPref(m, table, url));
  try {
    const { ctx } = fakeContext();
    await run("provisionCustomerReports", {
      reportSet: [{ title: "T", table: "incident", type: "list", filter: "a=b^NQc=d" }],
    }, ctx);
    const post = calls.find((c) => c.init?.method === "POST");
    assertEquals(JSON.parse(post?.init?.body as string).filter, "a=b^NQc=d");
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerReports never lets a report item override the scope stamp", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => globalPref(m, table, url));
  try {
    const { ctx, logs } = loggingContext();
    await run("provisionCustomerReports", {
      company: COMPANY,
      reportSet: [{
        title: "T",
        table: "incident",
        type: "list",
        // Top-level unknown keys are dropped by the schema.
        sys_scope: "fedcba9876543210fedcba9876543210",
        fields: {
          sys_scope: "fedcba9876543210fedcba9876543210",
          sys_package: "fedcba9876543210fedcba9876543210",
          sys_id: "fedcba9876543210fedcba9876543210",
          filter: "active=true",
          chart_size: "large",
        },
      }],
    }, ctx);
    const post = calls.find((c) => c.init?.method === "POST");
    const body = JSON.parse(post?.init?.body as string);
    assertEquals(body.sys_scope, "global");
    assertEquals("sys_package" in body, false);
    assertEquals("sys_id" in body, false);
    assertEquals(body.filter, `company=${COMPANY}`);
    assertEquals(body.chart_size, "large");
    assertEquals(body.title, "T");
    assert(logs.some((l) => l.msg.startsWith("WARNING:")));
  } finally {
    restore();
  }
});

Deno.test("addOAuthAccount refuses an operator in registryConnectionField", async () => {
  for (const field of ["connection!", "connection^OR", "a.b", ""]) {
    const calls: Captured[] = [];
    const restore = routed(calls, (m, table, url) => globalPref(m, table, url));
    try {
      const { ctx } = fakeContext();
      await assertRejects(
        () =>
          run("addOAuthAccount", {
            ...accountArgs,
            registryConnectionField: field,
          }, ctx),
        Error,
        "pre-flight [format]: registryConnectionField",
        field,
      );
      assertEquals(calls.length, 0, field);
    } finally {
      restore();
    }
  }
});

Deno.test("setupOAuthProvider refuses scope names carrying query separators", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        run("setupOAuthProvider", {
          ...providerArgs,
          scopes: ["readNQx", "a^NQb"],
        }, ctx),
      Error,
      "pre-flight [query]",
    );
    assertEquals(calls.filter((c) => c.init?.method === "POST").length, 0);
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerDashboard refuses a control-prefixed javascript: title", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        run("provisionCustomerDashboard", {
          dashboardName: "D",
          tabs: [{
            name: "t",
            widgets: [{ reportTitle: "\u0001javascript:x", x: 0, y: 0, w: 1, h: 1 }],
          }],
        }, ctx),
      Error,
      "pre-flight [query]",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerDashboard refuses an ambiguous report title", async () => {
  const calls: Captured[] = [];
  const restore = routed(
    calls,
    dashRoutes((m, table) =>
      m === "GET" && table === "sys_report"
        ? json({
          result: [
            { sys_id: fakeId(0xaa), type: "list" },
            { sys_id: fakeId(0xab), type: "list" },
          ],
        })
        : undefined
    ),
  );
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => run("provisionCustomerDashboard", dashArgs, ctx),
      Error,
      "reportSysId",
    );
    const lookup = calls.find((c) => c.url.includes("/sys_report"));
    assertEquals(new URL(lookup!.url).searchParams.get("sysparm_limit"), "2");
    assertEquals(calls.filter((c) => c.init?.method === "POST").length, 0);
  } finally {
    restore();
  }
});

Deno.test("instance names keep distinct inputs apart", async () => {
  const names: string[] = [];
  for (const name of ["Acme Inc.", "ACME, Inc"]) {
    const calls: Captured[] = [];
    const restore = routed(
      calls,
      (m, table) =>
        m === "GET" && table === "core_company"
          ? json({ result: [{ sys_id: SYS_ID, name }] })
          : undefined,
    );
    try {
      const { ctx, writes } = fakeContext();
      await run("findOrCreateCompany", { name }, ctx);
      names.push(writes[0].name);
    } finally {
      restore();
    }
  }
  assertNotEquals(names[0], names[1]);
  assert(names.every((n) => n.startsWith("company-acme-inc-")));

  // outputName is sanitized before it becomes an instance name.
  const calls: Captured[] = [];
  const restore = routed(
    calls,
    (m, table) =>
      m === "GET" && table === "core_company"
        ? json({ result: [{ sys_id: SYS_ID, name: "Acme" }] })
        : undefined,
  );
  try {
    const { ctx, writes } = fakeContext();
    await run("findOrCreateCompany", {
      name: "Acme",
      outputName: "../My Output",
    }, ctx);
    assertEquals(writes[0].name, "my-output");
  } finally {
    restore();
  }
});

Deno.test("tableQuery writes one query-summary per distinct query", async () => {
  const summaries: string[] = [];
  for (const query of ["active=true", "active=false"]) {
    const calls: Captured[] = [];
    const restore = mockFetch(
      calls,
      () => new Response(JSON.stringify({ result: [] }), { status: 200 }),
    );
    try {
      const { ctx, writes } = fakeContext();
      await run("tableQuery", { table: "incident", query }, ctx);
      const s = writes.find((w) => w.spec === "query-summary");
      summaries.push(s!.name);
    } finally {
      restore();
    }
  }
  assertNotEquals(summaries[0], summaries[1]);
  assert(summaries.every((n) => n.startsWith("query-incident-")));
});

Deno.test("a non-https instanceUrl is refused before any request", async () => {
  assertEquals(
    model.globalArguments.safeParse({
      instanceUrl: "http://example.service-now.com",
      clientId: "a",
      clientSecret: "b",
    }).success,
    false,
  );
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () => json({ result: [] }));
  try {
    await assertRejects(
      () =>
        snApi("/api/now/table/incident", {
          ...globalArgs,
          instanceUrl: "http://plain.example.com",
        }),
      Error,
      "https",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("a non-JSON 2xx body becomes a descriptive error", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () =>
      new Response("<html>Instance hibernating</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
  );
  try {
    await assertRejects(
      () => snApi("/api/now/table/incident", globalArgs),
      Error,
      "non-JSON body (content-type text/html)",
    );
  } finally {
    restore();
  }
});

Deno.test("every request carries a timeout signal and a stall becomes 'timed out'", async () => {
  const signals: Array<AbortSignal | null | undefined> = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    signals.push(init?.signal);
    const url = new URL(typeof input === "string" ? input : input.toString());
    if (url.pathname === "/oauth_token.do") {
      return Promise.resolve(
        json({ access_token: BEARER_SENTINEL, expires_in: 1800 }),
      );
    }
    // Never answer: only the signal can end this request.
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(init.signal!.reason);
      });
    });
  }) as typeof fetch;
  try {
    const ga = {
      ...globalArgs,
      instanceUrl: "https://timeout.example.com",
      timeoutMs: 20,
    };
    await assertRejects(
      () => snApi("/api/now/table/incident", ga),
      Error,
      "timed out after 20ms",
    );
    await assertRejects(
      () => snBinary("/api/now/attachment/x/file", ga, { maxBytes: 10 }),
      Error,
      "timed out after 100ms",
    );
    assert(signals.length >= 3);
    assert(signals.every((sg) => sg instanceof AbortSignal));
  } finally {
    globalThis.fetch = original;
  }
});

// --- re-gate round 3: probe2 regressions ------------------------------------

/** probe2 company-name values: each is refused or sent as one literal value. */
const COMPANY_NAME_PROBES_2 = [
  "Acme ORDERBYname",
  "AcmeRLQUERYx",
  "Acme LIKE x",
  "nameSTARTSWITHA",
  "a,b,c",
  "ISEMPTY",
  "ANYTHING",
  "Acme@x@y",
  "JavaScript:gs.getUserID()",
  " javascript:x",
  " javascript:x",
  "⁠javascript:x",
  "­javascript:x",
  "᠎javascript:x",
  "javascript :x",
  "gs.getUserID()",
  "javascript&colon;x",
  "EMPTYSTRING",
  "DYNAMIC90d1b8f3c3132000c4c8a5c6a5bfd901",
  "null ",
  "Null",
  "123TEXTQUERY321=x",
  "IR_AND_OR_QUERY=x",
];

Deno.test("findOrCreateCompany: probe2 values are refused or sent literally", async () => {
  for (const name of COMPANY_NAME_PROBES_2) {
    const calls: Captured[] = [];
    const restore = routed(calls, () => undefined);
    try {
      const { ctx } = fakeContext();
      let refused = false;
      try {
        await run("findOrCreateCompany", { name }, ctx);
      } catch (e) {
        refused = true;
        assert(
          (e as Error).message.startsWith("pre-flight [query]"),
          JSON.stringify(name),
        );
        assertEquals(calls.length, 0, JSON.stringify(name));
      }
      if (!refused) {
        assertEquals(
          new URL(calls[0].url).searchParams.get("sysparm_query"),
          `name=${name}`,
          JSON.stringify(name),
        );
      }
    } finally {
      restore();
    }
  }
  // The JavaScript-prefixed and NULL-like names must be among the refused.
  for (const name of ["JavaScript:gs.getUserID()", " javascript:x", "Null"]) {
    await assertRejects(
      () => run("findOrCreateCompany", { name }, fakeContext().ctx),
      Error,
      "pre-flight [query]",
    );
  }
});

Deno.test("attachmentList: probe2 composed-query bypasses are refused", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: [] }), { status: 200 }),
  );
  try {
    const { ctx } = fakeContext();
    for (
      const q of [
        "^ORtable_name=sys_user",
        "^^NQtable_name=sys_user",
        "^ NQx",
        "\u0001ORsys_idISNOTEMPTY",
        " ^ORx",
        "^EQ^ORx",
        "^RLQUERYx",
        "^NQ",
        "nq",
        "a=b^ORc=d",
        "a=b^ NQc=d",
        "a=b^^c=d",
        "a=b^",
        "a=b^​NQc=d",
      ]
    ) {
      await assertRejects(
        () =>
          run("attachmentList", {
            tableName: "incident",
            query: q,
          }, ctx),
        Error,
        "pre-flight [query]",
        JSON.stringify(q),
      );
    }
    await assertRejects(
      () =>
        run("attachmentList", {
          tableSysId: SYS_ID,
          query: "^ORsys_idISNOTEMPTY",
        }, ctx),
      Error,
      "pre-flight [query]",
    );
    assertEquals(calls.length, 0);
    // Upper/mixed-case OR and NQ are operators and are refused (live check
    // 2026-12-14: lower-case ^or is not an operator, upper-case ^OR is).
    for (
      const q of [
        "ORsys_idISNOTEMPTY",
        "file_name=a^ORsys_idISNOTEMPTY",
        "NQtable_name=sys_user",
        "Orsys_idISNOTEMPTY",
      ]
    ) {
      const before = calls.length;
      await assertRejects(
        () => run("attachmentList", { tableName: "incident", query: q }, ctx),
        Error,
        "pre-flight [query]",
      );
      assertEquals(calls.length, before, `${q} must send nothing`);
    }
    // ORDERBY sorts and lower-case fields (even ones starting or/nq) work.
    for (
      const q of [
        "ORDERBYx",
        "ORDERBYDESCsys_created_on",
        "file_name=a.txt^ORDERBYfile_name",
        "orsys_idISNOTEMPTY",
        "order_date>2026-01-01",
        "nqx_count>1^ORDERBYfile_name",
      ]
    ) {
      await run("attachmentList", { tableName: "incident", query: q }, ctx);
      assertEquals(
        new URL(calls[calls.length - 1].url).searchParams.get("sysparm_query"),
        `table_name=incident^${q}`,
      );
    }
  } finally {
    restore();
  }
});

Deno.test("assertComposedQuery and termIsOrOrNq classify operator positions", () => {
  for (
    const q of ["a=1^ORb=2", "a=1^NQb=2", "^a=1", "a=1^^b=2", "a=1^", "Or=1"]
  ) {
    let threw = false;
    try {
      assertComposedQuery("q", q);
    } catch {
      threw = true;
    }
    assert(threw, q);
  }
  assertEquals(
    assertComposedQuery("q", "a=1^ORDERBYb^c=3"),
    "a=1^ORDERBYb^c=3",
  );
  assertEquals(termIsOrOrNq(" ORx"), true);
  assertEquals(termIsOrOrNq("orx"), false);
  assertEquals(termIsOrOrNq("order_no=3"), false);
  assertEquals(termIsOrOrNq("nqx_count>1"), false);
  assertEquals(termIsOrOrNq("NQx"), true);
  assertEquals(termIsOrOrNq("oRx"), true);
  assertEquals(termIsOrOrNq("or"), true);
  assertEquals(termIsOrOrNq("active=true"), false);
  assertEquals(termIsOrOrNq("ORDERBYx"), false);
  assertEquals(termIsOrOrNq("nq"), true);
});

/** Run provisionCustomerReports in a global session; returns POSTed bodies. */
async function reportsRun(args: Record<string, unknown>) {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => globalPref(m, table, url));
  try {
    const { ctx, writes } = loggingContext();
    await run("provisionCustomerReports", args, ctx);
    const bodies = calls.filter((c) => c.init?.method === "POST").map((c) =>
      JSON.parse(c.init?.body as string) as Record<string, unknown>
    );
    return { bodies, writes, calls };
  } finally {
    restore();
  }
}

Deno.test("provisionCustomerReports: probe2 filter vectors with a company", async () => {
  const refused = [
    "active=true^RLQUERYtask_sla.task,>=0",
    "sys_idINSUBQUERYsys_id,incident",
    "active=true^ENDRLQUERY",
    "^ NQactive=false",
    "active=true^\u0000NQx",
    "active=true^​NQx",
    "javascript:gs.getUserID()",
    "active=true^EQ",
    "ORactive=false",
    "^active=true",
  ];
  for (const filter of refused) {
    await assertRejects(
      () =>
        reportsRun({
          company: COMPANY,
          reportSet: [{ title: "T", table: "incident", type: "list", filter }],
        }),
      Error,
      "pre-flight",
      JSON.stringify(filter),
    );
  }
  // Whatever is accepted carries the scope clause FIRST, so an OR in the
  // filter can only widen inside the customer's rows.
  for (
    const filter of [
      "active=true^ORDERBYnumber",
      "active=true^GROUPBYpriority",
      "active=true^ORcompany!=x",
    ]
  ) {
    const { bodies } = await reportsRun({
      company: COMPANY,
      reportSet: [{ title: "T", table: "incident", type: "list", filter }],
    });
    assertEquals(bodies[0].filter, `company=${COMPANY}^${filter}^company=${COMPANY}`);
  }
});

Deno.test("provisionCustomerReports refuses an item that would get no scope clause", async () => {
  await assertRejects(
    () =>
      reportsRun({
        company: COMPANY,
        reportSet: [{
          title: "T",
          table: "incident",
          type: "list",
          filter: "active=true",
          scopeBy: "org",
        }],
      }),
    Error,
    "pre-flight [policy]: reportSet[] item 'T' has scopeBy='org' but no org",
  );
  await assertRejects(
    () =>
      reportsRun({
        org: fakeId(0x0a),
        reportSet: [{ title: "T", table: "incident", type: "list" }],
      }),
    Error,
    "scoped by company but no company",
  );
  const { bodies } = await reportsRun({
    company: COMPANY,
    org: fakeId(0x0a),
    reportSet: [{
      title: "T",
      table: "incident",
      type: "list",
      filter: "active=true",
      scopeBy: "org",
    }],
  });
  assertEquals(
    bodies[0].filter,
    `org=${fakeId(0x0a)}^active=true^org=${fakeId(0x0a)}`,
  );
});

Deno.test("provisionCustomerReports: fields is an allowlist of presentation columns", async () => {
  const { bodies } = await reportsRun({
    company: COMPANY,
    reportSet: [{
      title: "T",
      table: "incident",
      type: "list",
      filter: "a=b",
      fields: {
        chart_size: "large",
        sys_scope: "x",
        SYS_SCOPE: "x",
        "sys_scope ": "x",
        filter: "x",
        Filter: "x",
        table: "sys_user",
        type: "pie",
        sys_domain: "global",
        sys_domain_path: "/",
        report_source: SYS_ID,
        sys_class_name: "x",
        is_published: true,
        roles: "public",
        user: "GLOBAL",
        field: "company",
        aggregate: "COUNT",
      },
    }],
  });
  const b = bodies[0];
  assertEquals(b.chart_size, "large");
  assertEquals(b.sys_scope, "global");
  assertEquals(b.table, "incident");
  assertEquals(b.type, "list");
  assertEquals(b.filter, `company=${COMPANY}^a=b^company=${COMPANY}`);
  for (
    const k of [
      "SYS_SCOPE",
      "sys_scope ",
      "Filter",
      "sys_domain",
      "sys_domain_path",
      "report_source",
      "sys_class_name",
      "is_published",
      "roles",
      "user",
      "field",
      "aggregate",
    ]
  ) {
    assert(!(k in b), k);
  }
});

Deno.test("provisionCustomerReports upgrades a trailing-only report in place", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => {
    const g = globalPref(m, table, url);
    if (g) return g;
    if (m === "GET" && table === "sys_report") {
      return json({
        result: [{ sys_id: fakeId(0xab), filter: `a=b^company=${COMPANY}` }],
      });
    }
  });
  try {
    const { ctx, writes, logs } = loggingContext();
    await run("provisionCustomerReports", {
      company: COMPANY,
      reportSet: [{ title: "T", table: "incident", type: "list", filter: "a=b" }],
    }, ctx);
    // No duplicate: the legacy record is PATCHed to the wrapped form and
    // keeps its sys_id (and so any dashboard binding).
    assertEquals(calls.filter((c) => c.init?.method === "POST").length, 0);
    const patches = calls.filter((c) => c.init?.method === "PATCH");
    assertEquals(patches.length, 1);
    assert(new URL(patches[0].url).pathname.endsWith(`/sys_report/${fakeId(0xab)}`));
    assertEquals(JSON.parse(patches[0].init?.body as string), {
      filter: `company=${COMPANY}^a=b^company=${COMPANY}`,
    });
    const d = writes[0].data as {
      reports: Array<{ reused: boolean; upgraded: boolean; sysId: string }>;
    };
    assertEquals(d.reports[0].sysId, fakeId(0xab));
    assertEquals(d.reports[0].reused, true);
    assertEquals(d.reports[0].upgraded, true);
    assert(logs.some((l) => l.msg.startsWith("WARNING: upgrading legacy report")));
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerReports refuses when reuse cannot be verified", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => {
    const g = globalPref(m, table, url);
    if (g) return g;
    if (m === "GET" && table === "sys_report") {
      return json({
        result: Array.from({ length: 100 }, (_, i) => ({
          sys_id: fakeId(0x1000 + i),
          filter: `other=${i}`,
        })),
      });
    }
  });
  try {
    await assertRejects(
      () =>
        run("provisionCustomerReports", {
          reportSet: [{ title: "T", table: "incident", type: "list" }],
        }, fakeContext().ctx),
      Error,
      "cannot verify reuse",
    );
    assertEquals(calls.filter((c) => c.init?.method === "POST").length, 0);
  } finally {
    restore();
  }
});

Deno.test("report-set and attachment-list names follow their identity", async () => {
  const a = await reportsRun({
    reportSet: [{ title: "A", table: "incident", type: "list" }],
  });
  const b = await reportsRun({
    reportSet: [{ title: "B", table: "incident", type: "list" }],
  });
  const a2 = await reportsRun({
    reportSet: [{ title: "A", table: "incident", type: "list" }],
  });
  assert(a.writes[0].name.startsWith("report-set-all-orgs-"));
  assertNotEquals(a.writes[0].name, b.writes[0].name);
  assertEquals(a.writes[0].name, a2.writes[0].name);

  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    () => new Response(JSON.stringify({ result: [] }), { status: 200 }),
  );
  try {
    const x = fakeContext();
    await run("attachmentList", { tableName: "incident" }, x.ctx);
    const y = fakeContext();
    await run("attachmentList", { tableName: "problem" }, y.ctx);
    assert(x.writes[0].name.startsWith("attachment-list-"));
    assertNotEquals(x.writes[0].name, y.writes[0].name);
  } finally {
    restore();
  }
});

Deno.test("OAuth redirect and connection URLs must be https", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => globalPref(m, table, url));
  try {
    const { ctx } = fakeContext();
    for (const redirectUrl of ["javascript:alert(1)", "http://a.example.com"]) {
      await assertRejects(
        () => run("setupOAuthProvider", { ...providerArgs, redirectUrl }, ctx),
        Error,
        "pre-flight [format]: redirectUrl must be an https URL",
      );
    }
    await assertRejects(
      () =>
        run("setupOAuthProvider", {
          ...providerArgs,
          tokenUrl: "http://a.example.com/t",
        }, ctx),
      Error,
      "tokenUrl must be an https URL",
    );
    for (
      const connectionUrl of [
        "javascript:alert(1)",
        "http://api.example.com",
        "data:text/plain,x",
      ]
    ) {
      await assertRejects(
        () => run("addOAuthAccount", { ...accountArgs, connectionUrl }, ctx),
        Error,
        "pre-flight [format]: connectionUrl",
      );
    }
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("addOAuthAccount: probe2 registry vectors", async () => {
  await assertRejects(
    () =>
      run("addOAuthAccount", {
        ...accountArgs,
        registryConnectionField: "connection.name",
      }, fakeContext().ctx),
    Error,
    "pre-flight [format]: registryConnectionField",
  );
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => globalPref(m, table, url));
  try {
    await run("addOAuthAccount", {
      ...accountArgs,
      registryFields: {
        connection: "ffffffffffffffffffffffffffffffff",
        sys_scope: "y",
        sys_id: SYS_ID,
      },
      registryConnectionField: "connection",
    }, fakeContext().ctx);
    const reg = calls.filter((c) =>
      c.init?.method === "POST" &&
      new URL(c.url).pathname.endsWith("/x_example_app_registry")
    );
    const body = JSON.parse(reg[0].init?.body as string);
    assert(!("sys_scope" in body));
    assert(!("sys_id" in body));
    assertNotEquals(body.connection, "ffffffffffffffffffffffffffffffff");
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerDashboard refuses a bad view before creating anything", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => globalPref(m, table, url));
  try {
    const widget = {
      reportSysId: SYS_ID,
      reportType: "list",
      x: 0,
      y: 0,
      w: 1,
      h: 1,
    };
    await assertRejects(
      () =>
        run("provisionCustomerDashboard", {
          dashboardName: "D",
          // The bad view is on the SECOND tab: the first tab must not be
          // built before the check runs.
          tabs: [{ name: "ok", widgets: [widget] }, {
            name: "t",
            view: "x^ORy",
            widgets: [{
              reportSysId: SYS_ID,
              reportType: "list",
              x: 0,
              y: 0,
              w: 1,
              h: 1,
            }],
          }],
        }, fakeContext().ctx),
      Error,
      "pre-flight [format]: tabs[].view",
    );
    assertEquals(calls.length, 0, "no request may be sent before pre-flight passes");
  } finally {
    restore();
  }
});

Deno.test("tableDeleteMany refuses an upper-case SYS_ table without the allow flag", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, () => undefined);
  try {
    await assertRejects(
      () =>
        run("tableDeleteMany", {
          records: [{ table: "SYS_user", sysId: SYS_ID }],
          allowSystemTables: false,
        }, fakeContext().ctx),
      Error,
      "pre-flight [policy]",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("tableQuery refuses a response with no result array", async () => {
  const calls: Captured[] = [];
  const restore = mockFetch(calls, () => json({ error: "odd" }));
  try {
    await assertRejects(
      () => run("tableQuery", { table: "incident" }, fakeContext().ctx),
      Error,
      "no result array",
    );
  } finally {
    restore();
  }
});

Deno.test("a stalled token error body becomes 'timed out'", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() => {
    const body = new ReadableStream({
      start(c) {
        c.error(new DOMException("stalled", "TimeoutError"));
      },
    });
    return Promise.resolve(new Response(body, { status: 500 }));
  }) as typeof fetch;
  try {
    await assertRejects(
      () =>
        snApi("/api/now/table/incident", {
          ...globalArgs,
          instanceUrl: "https://token-stall.example.com",
          timeoutMs: 50,
        }),
      Error,
      "timed out after 50ms",
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("hasHiddenCharacter catches default-ignorable code points", () => {
  for (
    const cp of [
      0x00ad, // soft hyphen
      0x180e, // Mongolian vowel separator
      0x2060, // word joiner
      0x2061, // function application
      0x2064, // invisible plus
      0x202e, // right-to-left override
      0xfe0f, // variation selector-16
      0x115f, // Hangul choseong filler
      0xe0041, // tag latin capital A
    ]
  ) {
    const value = `Acme${String.fromCodePoint(cp)}Inc`;
    assert(hasHiddenCharacter(value), `U+${cp.toString(16)} must be caught`);
    let threw = false;
    try {
      encodedQueryValue("name", value);
    } catch {
      threw = true;
    }
    assert(threw, `encodedQueryValue must refuse U+${cp.toString(16)}`);
  }
  assertEquals(hasHiddenCharacter("Acme Inc. (North) - Ltd"), false);
  assertEquals(hasHiddenCharacter("Café Zürich"), false);
});

Deno.test("API errors quote at most ERROR_BODY_MAX_CHARS of the body", async () => {
  assertEquals(capErrorBody("short"), "short");
  const big = "x".repeat(ERROR_BODY_MAX_CHARS + 1000);
  const capped = capErrorBody(big);
  assert(capped.length < ERROR_BODY_MAX_CHARS + 60);
  assert(capped.includes("1000 more chars truncated"));
  const calls: Captured[] = [];
  const restore = mockFetch(
    calls,
    (url) =>
      url.pathname.endsWith("/oauth_token.do")
        ? new Response(
          JSON.stringify({ access_token: "t", expires_in: 1800 }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
        : new Response("<html>" + "y".repeat(5000) + "</html>", {
          status: 400,
          headers: { "content-type": "text/html" },
        }),
  );
  try {
    const err = await assertRejects(() =>
      snApi("/api/now/table/incident", globalArgs)
    );
    const msg = (err as Error).message;
    assert(msg.length < ERROR_BODY_MAX_CHARS + 200, `message length ${msg.length}`);
    assert(msg.includes("more chars truncated"));
  } finally {
    restore();
  }
});

Deno.test("customer-scoped report filters refuse a leading OR/NQ operator but allow lower-case fields", async () => {
  for (
    const filter of [
      "ORsys_idISNOTEMPTY",
      "Orsys_idISNOTEMPTY",
      "NQactive=false",
    ]
  ) {
    await assertRejects(
      () =>
        reportsRun({
          company: COMPANY,
          reportSet: [{ title: "T", table: "incident", type: "list", filter }],
        }),
      Error,
      "may not start with '^', OR or NQ",
      JSON.stringify(filter),
    );
  }
  for (const filter of ["order=1^active=true", "orsys_idISNOTEMPTY"]) {
    const { bodies } = await reportsRun({
      company: COMPANY,
      reportSet: [{ title: "T", table: "incident", type: "list", filter }],
    });
    assertEquals(bodies[0].filter, `company=${COMPANY}^${filter}^company=${COMPANY}`);
  }
});

Deno.test("customer report filters are wrapped scope^filter^scope so a sort-then-OR cannot escape", async () => {
  // Dev-instance evidence 2026-12-14: active=false^ORDERBYname^ORactive=true
  // returned every row, and a trailing clause brought it back to the scoped
  // set. These forms are accepted, but only ever sent with both clauses.
  for (
    const filter of [
      "ORDERBYnumber^ORactive=true",
      "ORDERBYDESCnumber^ORactive=true",
      "GROUPBYstate^ORactive=true",
    ]
  ) {
    const { bodies } = await reportsRun({
      company: COMPANY,
      reportSet: [{ title: "T", table: "incident", type: "list", filter }],
    });
    assertEquals(
      bodies[0].filter,
      `company=${COMPANY}^${filter}^company=${COMPANY}`,
    );
  }
  // Empty terms are refused in customer mode.
  for (const filter of ["ORDERBYnumber^^ORactive=true", "active=true^"]) {
    await assertRejects(
      () =>
        reportsRun({
          company: COMPANY,
          reportSet: [{ title: "T", table: "incident", type: "list", filter }],
        }),
      Error,
      "empty term",
      filter,
    );
  }
});

Deno.test("provisionCustomerReports upgrades a front-only report in place", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => {
    const g = globalPref(m, table, url);
    if (g) return g;
    if (m === "GET" && table === "sys_report") {
      return json({
        result: [{ sys_id: fakeId(0xab), filter: `company=${COMPANY}^a=b` }],
      });
    }
  });
  try {
    const { ctx, writes, logs } = loggingContext();
    await run("provisionCustomerReports", {
      company: COMPANY,
      reportSet: [{ title: "T", table: "incident", type: "list", filter: "a=b" }],
    }, ctx);
    // No duplicate: the legacy record is PATCHed to the wrapped form and
    // keeps its sys_id (and so any dashboard binding).
    assertEquals(calls.filter((c) => c.init?.method === "POST").length, 0);
    const patches = calls.filter((c) => c.init?.method === "PATCH");
    assertEquals(patches.length, 1);
    assert(new URL(patches[0].url).pathname.endsWith(`/sys_report/${fakeId(0xab)}`));
    assertEquals(JSON.parse(patches[0].init?.body as string), {
      filter: `company=${COMPANY}^a=b^company=${COMPANY}`,
    });
    const d = writes[0].data as {
      reports: Array<{ reused: boolean; upgraded: boolean; sysId: string }>;
    };
    assertEquals(d.reports[0].sysId, fakeId(0xab));
    assertEquals(d.reports[0].reused, true);
    assertEquals(d.reports[0].upgraded, true);
    assert(logs.some((l) => l.msg.startsWith("WARNING: upgrading legacy report")));
  } finally {
    restore();
  }
});

/** Schema routes: incident extends task; `columns` lists which tables define the column. */
function schemaRoutes(columns: Record<string, string[]>) {
  const TASK_ID = fakeId(0x7a5c);
  return (m: string, table: string, url: URL) => {
    const q = url.searchParams.get("sysparm_query") ?? "";
    if (m === "GET" && table === "sys_user_preference") {
      return json({ result: [{ sys_id: PREF, value: "global" }] });
    }
    if (m === "GET" && table === "sys_db_object") {
      if (q === "name=incident") {
        return json({ result: [{ name: "incident", super_class: TASK_ID }] });
      }
      if (q === `sys_id=${TASK_ID}`) {
        return json({ result: [{ name: "task", super_class: "" }] });
      }
      if (q === "name=u_custom") {
        return json({ result: [{ name: "u_custom", super_class: "" }] });
      }
      return json({ result: [] });
    }
    if (m === "GET" && table === "sys_dictionary") {
      const mm = q.match(/^nameIN([^^]+)\^element=(\w+)\^active=true$/);
      const tables = mm ? mm[1].split(",") : [];
      const col = mm ? mm[2] : "";
      const hit = tables.some((t) => (columns[col] ?? []).includes(t));
      return json({ result: hit ? [{ sys_id: SYS_ID, name: "task" }] : [] });
    }
    return undefined;
  };
}

Deno.test("pre-flight [live]: the scope column is found through the table hierarchy", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, schemaRoutes({ company: ["task"] }));
  try {
    await run("provisionCustomerReports", {
      company: COMPANY,
      reportSet: [{ title: "T", table: "incident", type: "list", filter: "a=b" }],
    }, fakeContext().ctx);
    const dict = calls.find((c) =>
      new URL(c.url).pathname.endsWith("/sys_dictionary")
    );
    assertEquals(
      new URL(dict!.url).searchParams.get("sysparm_query"),
      "nameINincident,task^element=company^active=true",
    );
    assertEquals(calls.filter((c) => c.init?.method === "POST").length, 1);
  } finally {
    restore();
  }
});

Deno.test("pre-flight [live]: a table without the scope column creates nothing", async () => {
  for (
    const [table, scopeBy, args] of [
      ["u_custom", "company", { company: COMPANY }],
      ["incident", "org", { org: fakeId(0x0a) }],
      ["u_missing", "company", { company: COMPANY }],
    ] as const
  ) {
    const calls: Captured[] = [];
    const restore = routed(calls, schemaRoutes({ company: ["task"] }));
    try {
      await assertRejects(
        () =>
          run("provisionCustomerReports", {
            ...args,
            reportSet: [{ title: "T", table, type: "list", filter: "a=b", scopeBy }],
          }, fakeContext().ctx),
        Error,
        "pre-flight [live]",
      );
      assertEquals(
        calls.filter((c) => c.init?.method !== undefined && c.init.method !== "GET")
          .length,
        0,
        `${table}.${scopeBy} must create nothing`,
      );
    } finally {
      restore();
    }
  }
});

Deno.test("an OAuth token failure quotes at most ERROR_BODY_MAX_CHARS of its body", async () => {
  // mockFetch always answers the token endpoint, so stub fetch directly.
  const original = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response("<html>" + "z".repeat(5000) + "</html>", {
        status: 503,
        headers: { "content-type": "text/html" },
      }),
    )) as typeof fetch;
  const restore = () => {
    globalThis.fetch = original;
  };
  try {
    await instantSleep(async () => {
      const err = await assertRejects(() =>
        snApi("/api/now/table/incident", {
          ...globalArgs,
          clientId: "token-cap-test",
        })
      );
      const msg = (err as Error).message;
      assert(msg.includes("OAuth token request failed"), msg.slice(0, 120));
      assert(msg.includes("more chars truncated"));
      assert(msg.length < ERROR_BODY_MAX_CHARS + 200, `length ${msg.length}`);
    });
  } finally {
    restore();
  }
});

Deno.test("provisionCustomerReports reuses the wrapped report and upgrades both legacy copies", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => {
    const g = globalPref(m, table, url);
    if (g) return g;
    if (m === "GET" && table === "sys_report") {
      return json({
        result: [
          { sys_id: fakeId(0xa1), filter: `a=b^company=${COMPANY}` },
          { sys_id: fakeId(0xa2), filter: `company=${COMPANY}^a=b` },
          {
            sys_id: fakeId(0xa3),
            filter: `company=${COMPANY}^a=b^company=${COMPANY}`,
          },
        ],
      });
    }
  });
  try {
    const { ctx, writes } = fakeContext();
    await run("provisionCustomerReports", {
      company: COMPANY,
      reportSet: [{ title: "T", table: "incident", type: "list", filter: "a=b" }],
    }, ctx);
    assertEquals(calls.filter((c) => c.init?.method === "POST").length, 0);
    assertEquals(
      calls.filter((c) => c.init?.method === "PATCH").map((c) =>
        new URL(c.url).pathname.split("/").pop()
      ),
      [fakeId(0xa1), fakeId(0xa2)],
    );
    const d = writes[0].data as {
      reports: Array<{ reused: boolean; sysId: string }>;
    };
    assertEquals(d.reports[0].reused, true);
    assertEquals(d.reports[0].sysId, fakeId(0xa3));
  } finally {
    restore();
  }
});

Deno.test("a legacy form of a DIFFERENT filter is not upgraded", async () => {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url) => {
    const g = globalPref(m, table, url);
    if (g) return g;
    if (m === "GET" && table === "sys_report") {
      return json({
        result: [{ sys_id: fakeId(0xab), filter: `company=${COMPANY}^x=y` }],
      });
    }
  });
  try {
    const { ctx, writes } = fakeContext();
    await run("provisionCustomerReports", {
      company: COMPANY,
      reportSet: [{ title: "T", table: "incident", type: "list", filter: "a=b" }],
    }, ctx);
    assertEquals(calls.filter((c) => c.init?.method === "PATCH").length, 0);
    assertEquals(calls.filter((c) => c.init?.method === "POST").length, 1);
    const d = writes[0].data as {
      reports: Array<{ reused: boolean; upgraded: boolean }>;
    };
    assertEquals(d.reports[0].upgraded, false);
    assertEquals(d.reports[0].reused, false);
  } finally {
    restore();
  }
});

/**
 * Schema routes for the column pre-flight edge cases. `chain` maps a table
 * name to its parent row ({ name, super_class }) and `dict` answers the
 * sys_dictionary query given the raw sysparm_query.
 */
function edgeSchema(
  rows: Record<string, { name: string; super_class: string }>,
  dict: (q: string) => unknown[],
) {
  return (m: string, table: string, url: URL) => {
    const q = url.searchParams.get("sysparm_query") ?? "";
    if (m === "GET" && table === "sys_user_preference") {
      return json({ result: [{ sys_id: PREF, value: "global" }] });
    }
    if (m === "GET" && table === "sys_db_object") {
      const r = rows[q];
      return json({ result: r ? [r] : [] });
    }
    if (m === "GET" && table === "sys_dictionary") {
      return json({ result: dict(q) });
    }
    return undefined;
  };
}

async function preflightRun(
  routes: ReturnType<typeof edgeSchema>,
  table = "incident",
) {
  const calls: Captured[] = [];
  const restore = routed(calls, routes);
  try {
    await run("provisionCustomerReports", {
      company: COMPANY,
      reportSet: [{ title: "T", table, type: "list", filter: "a=b" }],
    }, fakeContext().ctx);
    return calls;
  } finally {
    restore();
  }
}

Deno.test("pre-flight [live]: an inactive scope column is refused", async () => {
  const rows = { "name=incident": { name: "incident", super_class: "" } };
  // The dictionary has the column only as an inactive entry: the
  // active=true query returns nothing.
  const dict = (q: string) =>
    q.endsWith("^active=true") ? [] : [{ sys_id: SYS_ID, name: "incident" }];
  await assertRejects(
    () => preflightRun(edgeSchema(rows, dict)),
    Error,
    "has no 'company' column",
  );
});

Deno.test("pre-flight [live]: a malformed ancestor name is refused before use", async () => {
  const PARENT = fakeId(0x9a);
  const rows = {
    "name=incident": { name: "incident", super_class: PARENT },
    [`sys_id=${PARENT}`]: { name: "x^ORelementISNOTEMPTY", super_class: "" },
  };
  const seen: string[] = [];
  const dict = (q: string) => {
    seen.push(q);
    return [{ sys_id: SYS_ID, name: "x" }];
  };
  await assertRejects(
    () => preflightRun(edgeSchema(rows, dict)),
    Error,
    "not a valid table name",
  );
  assertEquals(seen.length, 0, "the dictionary must never be queried");
});

Deno.test("pre-flight [live]: a super_class cycle terminates and still checks the tables seen", async () => {
  const A = fakeId(0xa0);
  const B = fakeId(0xb0);
  const rows = {
    "name=incident": { name: "incident", super_class: A },
    [`sys_id=${A}`]: { name: "task", super_class: B },
    [`sys_id=${B}`]: { name: "incident", super_class: A },
  };
  const seen: string[] = [];
  const dict = (q: string) => {
    seen.push(q);
    return [];
  };
  await assertRejects(
    () => preflightRun(edgeSchema(rows, dict)),
    Error,
    "has no 'company' column",
  );
  assertEquals(seen, ["nameINincident,task^element=company^active=true"]);
});

Deno.test("pre-flight [live]: the hierarchy walk stops at the depth cap", async () => {
  const rows: Record<string, { name: string; super_class: string }> = {};
  let query = "name=incident";
  for (let i = 0; i < 40; i++) {
    const parent = fakeId(0x1000 + i);
    rows[query] = { name: i === 0 ? "incident" : `t${i}`, super_class: parent };
    query = `sys_id=${parent}`;
  }
  const calls: Captured[] = [];
  const seen: string[] = [];
  const restore = routed(
    calls,
    edgeSchema(rows, (q) => {
      seen.push(q);
      return [{ sys_id: SYS_ID, name: "t1" }];
    }),
  );
  try {
    await run("provisionCustomerReports", {
      company: COMPANY,
      reportSet: [{ title: "T", table: "incident", type: "list", filter: "a=b" }],
    }, fakeContext().ctx);
  } finally {
    restore();
  }
  const walked = calls.filter((c) =>
    new URL(c.url).pathname.endsWith("/sys_db_object")
  );
  assertEquals(walked.length, 16);
  assertEquals(seen[0].split("^")[0].replace("nameIN", "").split(",").length, 16);
});

/** Run provisionCustomerReports against fixed sys_report rows and a PATCH/GET responder. */
async function upgradeRun(
  rows: Array<Record<string, unknown>>,
  patch?: (id: string, body: unknown) => Response | undefined,
  readBack?: (id: string) => Response | undefined,
) {
  const calls: Captured[] = [];
  const restore = routed(calls, (m, table, url, body) => {
    const g = globalPref(m, table, url);
    if (g) return g;
    const id = url.pathname.match(/\/sys_report\/([0-9a-f]{32})$/)?.[1];
    if (m === "GET" && table === "sys_report" && !id) {
      return json({ result: rows });
    }
    if (m === "PATCH" && id && patch) return patch(id, body);
    if (m === "GET" && id && readBack) return readBack(id);
  });
  const { ctx, writes, logs } = loggingContext();
  try {
    let err: Error | undefined;
    try {
      await run("provisionCustomerReports", {
        company: COMPANY,
        reportSet: [{ title: "T", table: "incident", type: "list", filter: "a=b" }],
      }, ctx);
    } catch (e) {
      err = e as Error;
    }
    return { calls, writes, logs, err };
  } finally {
    restore();
  }
}

const WRAPPED = `company=${COMPANY}^a=b^company=${COMPANY}`;
const END_ONLY = `a=b^company=${COMPANY}`;

Deno.test("two end-only legacy rows plus a wrapped row: all legacy rows upgraded, duplicates warned", async () => {
  const r = await upgradeRun([
    { sys_id: fakeId(0xe1), filter: END_ONLY },
    { sys_id: fakeId(0xe2), filter: END_ONLY },
    { sys_id: fakeId(0xe3), filter: WRAPPED },
  ]);
  assertEquals(r.err, undefined);
  const patched = r.calls.filter((c) => c.init?.method === "PATCH").map((c) =>
    new URL(c.url).pathname.split("/").pop()
  );
  assertEquals(patched, [fakeId(0xe1), fakeId(0xe2)]);
  const d = r.writes[0].data as {
    reports: Array<
      { sysId: string; upgraded: boolean; upgradedSysIds: string[] }
    >;
  };
  assertEquals(d.reports[0].sysId, fakeId(0xe3));
  assertEquals(d.reports[0].upgraded, true);
  assertEquals(d.reports[0].upgradedSysIds, [fakeId(0xe1), fakeId(0xe2)]);
  assert(r.logs.some((l) => l.msg.includes("now share the wrapped filter")));
  assertEquals(r.calls.filter((c) => c.init?.method === "POST").length, 0);
});

Deno.test("a non-2xx PATCH fails the upgrade and names the report", async () => {
  const r = await upgradeRun(
    [{ sys_id: fakeId(0xe1), filter: END_ONLY }],
    () => json({ error: { message: "ACL" } }, 403),
  );
  assert(r.err);
  assert(r.err.message.includes("post-check [live]"), r.err.message);
  assert(r.err.message.includes(fakeId(0xe1)));
  assertEquals(r.writes.length, 0);
});

Deno.test("a 200 PATCH that leaves the filter unchanged is an error", async () => {
  const r = await upgradeRun(
    [{ sys_id: fakeId(0xe1), filter: END_ONLY }],
    (id) => json({ result: { sys_id: id, filter: END_ONLY } }),
  );
  assert(r.err);
  assert(r.err.message.includes("filter was not changed"), r.err.message);
  assert(r.err.message.includes(fakeId(0xe1)));
  assertEquals(r.writes.length, 0);
});

Deno.test("a 200 PATCH with an empty body is verified by reading the record back", async () => {
  // Read-back shows the new filter: success.
  const ok = await upgradeRun(
    [{ sys_id: fakeId(0xe1), filter: END_ONLY }],
    () => json({}),
    (id) => json({ result: { sys_id: id, filter: WRAPPED } }),
  );
  assertEquals(ok.err, undefined);
  const get = ok.calls.find((c) =>
    (c.init?.method ?? "GET") === "GET" &&
    new URL(c.url).pathname.endsWith(`/sys_report/${fakeId(0xe1)}`)
  );
  assert(get, "the record must be read back");
  // Read-back still shows the legacy filter: error.
  const bad = await upgradeRun(
    [{ sys_id: fakeId(0xe1), filter: END_ONLY }],
    () => json({}),
    (id) => json({ result: { sys_id: id, filter: END_ONLY } }),
  );
  assert(bad.err);
  assert(bad.err.message.includes("filter was not changed"), bad.err.message);
});

Deno.test("a failure after an upgrade lists the already-upgraded report", async () => {
  const r = await upgradeRun(
    [
      { sys_id: fakeId(0xe1), filter: END_ONLY },
      { sys_id: fakeId(0xe2), filter: END_ONLY },
    ],
    (id, body) =>
      id === fakeId(0xe2)
        ? json({ error: { message: "x" } }, 500)
        : json({ result: { sys_id: id, ...(body as object) } }),
  );
  assert(r.err);
  assert(r.err.message.includes("Already upgraded in place"), r.err.message);
  assert(r.err.message.includes(fakeId(0xe1)));
});

Deno.test("legacy reports owned by another scope are not upgraded", async () => {
  const r = await upgradeRun([
    { sys_id: fakeId(0xe1), filter: END_ONLY, sys_scope: fakeId(0x5c) },
    { sys_id: fakeId(0xe2), filter: END_ONLY, sys_scope: "global" },
  ]);
  assertEquals(r.err, undefined);
  assertEquals(
    r.calls.filter((c) => c.init?.method === "PATCH").map((c) =>
      new URL(c.url).pathname.split("/").pop()
    ),
    [fakeId(0xe2)],
  );
});

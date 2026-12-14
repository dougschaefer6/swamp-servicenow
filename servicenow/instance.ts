import { z } from "npm:zod@4.3.6";
import {
  assertComposedQuery,
  assertSysId,
  assertTableName,
  ATTACHMENT_MAX_BYTES_CEILING,
  attachmentPath,
  clientTiming,
  DEFAULT_ATTACHMENT_MAX_BYTES,
  encodedQueryValue,
  ensureSysIdField,
  hasHiddenCharacter,
  isNotFoundError,
  parseLinkHeader,
  sanitizeName,
  ServicenowGlobalArgsSchema,
  snApi,
  snApiWithHeaders,
  snBinary,
  stableName,
  statsPath,
  tablePath,
  termIsOrOrNq,
} from "./_client.ts";

/**
 * `@dougschaefer/servicenow-instance` — General-purpose ServiceNow integration model.
 *
 * Surface: instance metadata, generic Table API CRUD (including a batch
 * delete), aggregate queries, Attachment API file transfer (list, download,
 * upload, delete), a passthrough REST call for endpoints outside the Table API,
 * and provisioning helpers for integration spokes (OAuth provider and account
 * wiring, company lookup, per-customer reports and dashboards, and a
 * server-side app source commit).
 *
 * Auth: OAuth 2.0 client_credentials grant. The instance must have
 * `glide.oauth.inbound.client.credential.grant_type.enabled` set to true and the
 * OAuth Application Registry record must be bound to a user (the token impersonates
 * that user, inheriting their roles and ACLs).
 */

const InstanceInfoSchema = z.object({
  instanceUrl: z.string(),
  productName: z.string().optional(),
  buildTag: z.string().optional(),
  warFile: z.string().optional(),
  scopePrefix: z.string().optional(),
  currentUser: z
    .object({
      sysId: z.string(),
      userName: z.string(),
      name: z.string(),
      roles: z.string(),
    })
    .optional(),
  capturedAt: z.string(),
});

const RecordSchema = z.object({
  table: z.string(),
  sysId: z.string(),
  record: z.record(z.string(), z.unknown()),
  capturedAt: z.string(),
});

const AggregateSchema = z.object({
  table: z.string(),
  query: z.string().optional(),
  groupBy: z.string().optional(),
  having: z.string().optional(),
  orderBy: z.string().optional(),
  result: z.unknown(),
  capturedAt: z.string(),
});

const QuerySummarySchema = z.object({
  table: z.string(),
  query: z.string().optional(),
  offset: z.number(),
  limit: z.number(),
  returned: z.number(),
  totalCount: z.number().nullable(),
  pages: z.number(),
  paginated: z.boolean(),
  truncated: z.boolean(),
  nextOffset: z.number().nullable(),
  capturedAt: z.string(),
});

/** Hard ceiling on the records one paginated tableQuery run may write. */
const TABLE_QUERY_MAX_RECORDS_CEILING = 50000;

/**
 * Work out the offset of the next Table API page.
 *
 * The `Link` header is authoritative when present: its `rel="next"` URL
 * carries the next `sysparm_offset`, and a header with no `next` means the
 * last page. With no `Link` header (suppressed, or a `sysparm_no_count`
 * response), a full page implies there may be more.
 *
 * @param link - raw `Link` header, or null
 * @param offset - offset of the page just read
 * @param returned - rows on the page just read
 * @param pageSize - sysparm_limit sent for the page just read
 * @returns the next offset, or null when the result set is exhausted
 */
export function nextTableOffset(
  link: string | null,
  offset: number,
  returned: number,
  pageSize: number,
): number | null {
  if (returned === 0) return null;
  if (link) {
    const next = parseLinkHeader(link).next;
    if (!next) return null;
    let raw: string | null = null;
    try {
      raw = new URL(next, "https://placeholder.invalid").searchParams.get(
        "sysparm_offset",
      );
    } catch {
      raw = null;
    }
    const n = raw === null ? NaN : Number(raw);
    // Never step backwards or stand still: a malformed link must not loop.
    return Number.isInteger(n) && n > offset ? n : offset + returned;
  }
  return returned >= pageSize ? offset + returned : null;
}

const RestResponseSchema = z.object({
  method: z.string(),
  path: z.string(),
  params: z.record(z.string(), z.string()).optional(),
  status: z.number(),
  response: z.unknown(),
  capturedAt: z.string(),
});

const OAuthProviderSchema = z.object({
  instanceUrl: z.string(),
  name: z.string(),
  entitySysId: z.string(),
  profileSysId: z.string(),
  aliasSysId: z.string().optional(),
  sysScope: z.string(),
  redirectUrl: z.string().optional(),
  entityReused: z.boolean(),
  scopes: z.array(z.object({ name: z.string(), sysId: z.string() })),
  secretSet: z.boolean(),
  nextSteps: z.array(z.string()),
  capturedAt: z.string(),
});

const OAuthAccountSchema = z.object({
  instanceUrl: z.string(),
  accountName: z.string(),
  credentialSysId: z.string(),
  connectionSysId: z.string(),
  aliasSysId: z.string(),
  aliasMinted: z.boolean(),
  reused: z.array(z.string()),
  registryRowSysId: z.string().optional(),
  getTokenUrl: z.string(),
  nextSteps: z.array(z.string()),
  capturedAt: z.string(),
});

const CompanySchema = z.object({
  companyName: z.string(),
  companySysId: z.string(),
  created: z.boolean(),
  capturedAt: z.string(),
});

const ReportSetSchema = z.object({
  company: z.string().optional(),
  org: z.string().optional(),
  reports: z.array(
    z.object({
      title: z.string(),
      sysId: z.string(),
      table: z.string(),
      type: z.string(),
      reused: z.boolean(),
      upgraded: z.boolean(),
      upgradedSysIds: z.array(z.string()),
    }),
  ),
  capturedAt: z.string(),
});

const DashboardCanvasSchema = z.object({
  dashboardName: z.string(),
  dashboardSysId: z.string(),
  url: z.string(),
  tabs: z.array(
    z.object({
      name: z.string(),
      tabSysId: z.string(),
      pageSysId: z.string(),
      canvasSysId: z.string(),
      widgets: z.array(
        z.object({
          title: z.string(),
          reportSysId: z.string(),
          widgetSysId: z.string(),
          paneSysId: z.string(),
        }),
      ),
    }),
  ),
  autoTabDeleted: z.boolean(),
  capturedAt: z.string(),
});

const DeleteBatchSchema = z.object({
  deleted: z.number(),
  absent: z.number(),
  errors: z.number(),
  results: z.array(
    z.object({
      table: z.string(),
      sysId: z.string(),
      label: z.string().optional(),
      outcome: z.string(),
    }),
  ),
  capturedAt: z.string(),
});

const SourceCommitSchema = z.object({
  appSysId: z.string().optional(),
  commitMessage: z.string(),
  trackerId: z.string(),
  state: z.string(),
  success: z.boolean(),
  message: z.string(),
  capturedAt: z.string(),
});

const AttachmentSchema = z.object({
  sysId: z.string(),
  fileName: z.string(),
  contentType: z.string().optional(),
  sizeBytes: z.number().optional(),
  tableName: z.string().optional(),
  tableSysId: z.string().optional(),
  record: z.record(z.string(), z.unknown()),
  capturedAt: z.string(),
});

/** Map a sys_attachment metadata row onto the attachment resource shape. */
const toAttachment = (row: Record<string, unknown>) => {
  const str = (v: unknown) => typeof v === "string" && v ? v : undefined;
  const size = row.size_bytes === undefined || row.size_bytes === ""
    ? NaN
    : Number(row.size_bytes);
  return {
    sysId: str(row.sys_id) ?? "",
    fileName: str(row.file_name) ?? "",
    contentType: str(row.content_type),
    sizeBytes: Number.isFinite(size) ? size : undefined,
    tableName: str(row.table_name),
    tableSysId: str(row.table_sys_id),
    record: row,
    capturedAt: new Date().toISOString(),
  };
};

const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  txt: "text/plain",
  log: "text/plain",
  csv: "text/csv",
  json: "application/json",
  xml: "application/xml",
  html: "text/html",
  zip: "application/zip",
  docx:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx:
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Infer an upload Content-Type from a file name's extension. */
export const guessContentType = (fileName: string): string =>
  CONTENT_TYPES[fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ""] ??
    "application/octet-stream";

/**
 * Resolve an upload `filePath` to its real path and confine it to the repo.
 *
 * Relative paths resolve against `repoDir`, not the process cwd, so the same
 * argument means the same file locally and under `swamp serve`. The real path
 * (symlinks followed) must sit inside `repoDir`, outside its `.swamp/` and
 * `vaults/` trees, and be a regular file — a device or FIFO would pass a size
 * check and then block the read forever.
 */
async function resolveUploadPath(
  filePath: string,
  repoDir: string,
): Promise<{ path: string; size: number }> {
  const root = await Deno.realPath(repoDir);
  const candidate = filePath.startsWith("/")
    ? filePath
    : `${repoDir}/${filePath}`;
  let real: string;
  try {
    real = await Deno.realPath(candidate);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`filePath ${filePath} cannot be resolved: ${msg}`);
  }
  if (!real.startsWith(`${root}/`)) {
    throw new Error(
      `filePath ${filePath} resolves outside the repository (${root}); uploads are confined to files inside it`,
    );
  }
  const segments = real.slice(root.length + 1).split("/");
  if (segments.includes(".swamp") || segments[0] === "vaults") {
    throw new Error(
      `filePath ${filePath} is inside .swamp/ or vaults/, which uploads may not read`,
    );
  }
  if (segments.some((seg) => seg.toLowerCase() === ".git")) {
    throw new Error(
      `filePath ${filePath} is inside a .git directory, which uploads may not read`,
    );
  }
  const info = await Deno.stat(real);
  if (!info.isFile) {
    throw new Error(`filePath ${filePath} is not a regular file`);
  }
  return { path: real, size: info.size };
}

/** Shared size-limit argument for the attachment transfer methods. */
const maxBytesArg = z.coerce.number().int().positive()
  .max(ATTACHMENT_MAX_BYTES_CEILING).optional()
  .default(DEFAULT_ATTACHMENT_MAX_BYTES).describe(
    `Size limit in bytes for the file moved. Default ${DEFAULT_ATTACHMENT_MAX_BYTES} (25 MiB), ceiling ${ATTACHMENT_MAX_BYTES_CEILING} (250 MiB).`,
  );

type SnContext = {
  repoDir: string;
  globalArgs: z.infer<typeof ServicenowGlobalArgsSchema>;
  logger: { info: (msg: string, vars?: Record<string, unknown>) => void };
  writeResource: (
    type: string,
    name: string,
    data: unknown,
  ) => Promise<unknown>;
  createFileWriter: (
    spec: string,
    instance: string,
    opts: { contentType: string; tags?: Record<string, string> },
  ) => { writeAll: (bytes: Uint8Array) => Promise<unknown> };
};

type GlobalArgs = z.infer<typeof ServicenowGlobalArgsSchema>;
type Logger = SnContext["logger"];

/**
 * Pull `result` out of a Table API list response, refusing any other shape
 * rather than casting it.
 *
 * @param resp - parsed response body
 * @param what - description for the error message
 * @returns the result rows
 */
export function resultRows<T = Record<string, unknown>>(
  resp: unknown,
  what: string,
): T[] {
  const result = (resp as { result?: unknown } | null)?.result;
  if (!Array.isArray(result)) {
    throw new Error(`unexpected response for ${what}: no result array`);
  }
  return result as T[];
}

/**
 * Pull `result` out of a single-record Table API response, refusing any
 * other shape rather than casting it.
 *
 * @param resp - parsed response body
 * @param what - description for the error message
 * @returns the result record
 */
export function resultRecord(
  resp: unknown,
  what: string,
): Record<string, unknown> {
  const result = (resp as { result?: unknown } | null)?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error(`unexpected response for ${what}: no result object`);
  }
  return result as Record<string, unknown>;
}

/** One record a provisioning method created, in tableDeleteMany's shape. */
type CreatedRecord = { table: string; sysId: string; label?: string };

/**
 * Insert a row and return its sys_id, throwing when the response carries
 * none (so an empty id never flows into a later `field=<sys_id>` query).
 * When `ledger` is given the new row is appended to it, so a caller can
 * report every record it created if a later step fails.
 */
async function insertRecord(
  table: string,
  fields: Record<string, unknown>,
  globalArgs: GlobalArgs,
  ledger?: CreatedRecord[],
  label?: string,
): Promise<string> {
  const resp = await snApi(tablePath(table), globalArgs, {
    method: "POST",
    body: fields,
  });
  const sysId = (resp as { result?: { sys_id?: unknown } } | null)?.result
    ?.sys_id;
  if (typeof sysId !== "string" || sysId === "") {
    throw new Error(`insert into ${table} returned no sys_id`);
  }
  ledger?.push(label ? { table, sysId, label } : { table, sysId });
  return sysId;
}

/**
 * sys_report fields a provisionCustomerReports caller may not set through
 * `fields`: scope and package are stamped by the method, sys_id is assigned by
 * the instance, and the filter is built from `filter` plus the scope clause.
 */
const REPORT_RESERVED_FIELDS = [
  "sys_scope",
  "sys_package",
  "sys_id",
  "filter",
] as const;

/**
 * The sys_report columns a provisionCustomerReports caller MAY set through
 * `fields`: presentation and grouping columns only. Anything else (for
 * example sys_domain, sys_domain_path, report_source, sys_class_name, roles,
 * user, is_published, or the method-owned title/table/type/field/aggregate)
 * is stripped with a WARNING, so `fields` can never change who sees a report,
 * which domain it lives in, or what data source it reads.
 */
const REPORT_ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  "chart_size",
  "chart_title",
  "custom_chart_size",
  "chart_height",
  "chart_width",
  "description",
  "column",
  "row",
  "group",
  "sumfield",
  "trend_field",
  "interval",
  "field_list",
  "orderby_list",
  "direction",
  "page_size",
  "display_grid",
  "show_empty",
  "show_legend",
  "show_data_label",
  "show_other",
  "others",
  "other_threshold",
  "show_chart_total",
  "decimal_precision",
  "set_color",
  "color",
  "colors",
  "color_palette",
  "x_axis_title",
  "y_axis_title",
  "stack_field",
  "bar_unstack",
  "box_field",
  "upper_limit",
  "lower_limit",
  "gauge_autoscale",
  "show_marker",
  "show_zero",
  "compute_percent",
  "donut_width_percent",
  "funnel_neck_percent",
]);

/**
 * Most sys_report rows read when looking for an identical report to reuse.
 * Reaching it without a match means reuse cannot be verified, and the method
 * refuses rather than risk a duplicate.
 */
const REPORT_REUSE_LOOKUP_LIMIT = 100;

/**
 * PATCH a legacy report's filter to the wrapped form and verify the write.
 * A field ACL or business rule can skip the write and still answer 200, so
 * the response (or, if it lacks the fields, a fresh GET) must show the same
 * sys_id and exactly the new filter; anything else throws, naming the record.
 *
 * @param sysId - sys_report sys_id (already validated as 32-hex)
 * @param filter - the wrapped scope^filter^scope filter
 * @param globalArgs - connection
 */
async function upgradeReportFilter(
  sysId: string,
  filter: string,
  globalArgs: GlobalArgs,
): Promise<void> {
  const fail = (why: string) =>
    new Error(
      `post-check [live]: upgrade of sys_report ${sysId} failed: ${why}. The report still has its legacy filter; fix or delete it by hand.`,
    );
  let resp: unknown;
  try {
    resp = await snApi(tablePath("sys_report", sysId), globalArgs, {
      method: "PATCH",
      body: { filter },
    });
  } catch (err) {
    throw fail(errMessage(err));
  }
  const pick = (r: unknown) => {
    const rec = r && typeof r === "object"
      ? (r as { result?: unknown }).result
      : undefined;
    return rec && typeof rec === "object" && !Array.isArray(rec)
      ? rec as { sys_id?: unknown; filter?: unknown }
      : undefined;
  };
  let rec = pick(resp);
  if (!rec || rec.sys_id === undefined || rec.filter === undefined) {
    try {
      rec = pick(
        await snApi(tablePath("sys_report", sysId), globalArgs, {
          params: { sysparm_fields: "sys_id,filter" },
        }),
      );
    } catch (err) {
      throw fail(`could not read it back (${errMessage(err)})`);
    }
  }
  if (!rec || rec.sys_id !== sysId) {
    throw fail("the record read back is not the one patched");
  }
  if (rec.filter !== filter) {
    throw fail(
      "the filter was not changed (a field ACL or business rule may have skipped the write)",
    );
  }
}

/** Deepest table hierarchy walked when looking for a scope column. */
const TABLE_HIERARCHY_MAX_DEPTH = 16;

/**
 * Pre-flight [live]: confirm `column` is defined on `table` or one of its
 * ancestors (sys_db_object.super_class chain), via sys_dictionary. ServiceNow
 * silently ignores a query term on a field the table does not have, so a
 * customer scope clause on such a table would be dropped without error.
 *
 * @param table - report table (already validated as a table name)
 * @param column - scope column, `company` or `org`
 * @param globalArgs - connection
 */
async function assertScopeColumn(
  table: string,
  column: string,
  globalArgs: GlobalArgs,
): Promise<void> {
  const names: string[] = [];
  let query = `name=${table}`;
  for (let depth = 0; depth < TABLE_HIERARCHY_MAX_DEPTH; depth++) {
    const rows = resultRows<
      { name?: string; super_class?: string | { value?: string } }
    >(
      await snApi(tablePath("sys_db_object"), globalArgs, {
        params: {
          sysparm_query: query,
          sysparm_fields: "name,super_class",
          sysparm_limit: "1",
          sysparm_exclude_reference_link: "true",
        },
      }),
      "sys_db_object lookup",
    );
    if (rows.length === 0) break;
    const name = String(rows[0].name ?? "");
    if (!name || names.includes(name)) break;
    // The returned name goes into a nameIN list; a name holding '^' or ','
    // could make the check pass on an unrelated dictionary row.
    assertTableName(name);
    names.push(name);
    const sup = typeof rows[0].super_class === "object"
      ? rows[0].super_class?.value
      : rows[0].super_class;
    if (!sup || !/^[0-9a-f]{32}$/i.test(sup)) break;
    query = `sys_id=${sup}`;
  }
  if (names.length === 0) {
    throw new Error(
      `pre-flight [live]: table '${table}' was not found in sys_db_object`,
    );
  }
  const dict = resultRows(
    await snApi(tablePath("sys_dictionary"), globalArgs, {
      params: {
        // An inactive dictionary entry is not part of the table, so a
        // query term on it is dropped just like a missing column.
        sysparm_query: `nameIN${names.join(",")}^element=${column}^active=true`,
        sysparm_fields: "sys_id,name",
        sysparm_limit: "1",
      },
    }),
    "sys_dictionary lookup",
  );
  if (dict.length === 0) {
    throw new Error(
      `pre-flight [live]: table '${table}' (hierarchy ${
        names.join(" > ")
      }) has no '${column}' column; the customer scope clause would be silently ignored and the report would span every customer, so it is refused`,
    );
  }
}

/**
 * First row matching an encoded query, or undefined. Every caller builds the
 * query from values passed through {@link encodedQueryValue}.
 */
async function findOne(
  table: string,
  query: string,
  fields: string,
  globalArgs: GlobalArgs,
): Promise<Record<string, unknown> | undefined> {
  const resp = await snApi(tablePath(table), globalArgs, {
    params: {
      sysparm_query: query,
      sysparm_fields: fields,
      sysparm_limit: "1",
    },
  });
  return resultRows(resp, `${table} lookup`)[0];
}

/**
 * Re-throw a provisioning failure with every record created before it, as a
 * JSON array ready to pass to tableDeleteMany, so a partial chain can be
 * rolled back or inspected instead of being lost.
 */
function withLedger(
  err: unknown,
  method: string,
  ledger: CreatedRecord[],
  upgraded: CreatedRecord[] = [],
) {
  const msg = err instanceof Error ? err.message : String(err);
  if (!ledger.length && !upgraded.length) {
    return err instanceof Error ? err : new Error(msg);
  }
  const parts = ledger.length
    ? [
      `${method} failed after creating ${ledger.length} record(s): ${msg}. Created records (pass to tableDeleteMany to roll back): ${
        JSON.stringify(ledger)
      }.`,
    ]
    : [`${method} failed: ${msg}.`];
  if (upgraded.length) {
    parts.push(
      `Already upgraded in place (filter rewritten, record kept): ${
        JSON.stringify(upgraded)
      }.`,
    );
  }
  return new Error(parts.join(" "), { cause: err });
}

/** Message of a caught value, for logs. */
const errMessage = (e: unknown) => e instanceof Error ? e.message : String(e);

/**
 * Run `fn` with the API session's application scope forced to `scope`.
 *
 * On sys_metadata tables the Table API IGNORES `sys_scope` in the payload
 * (insert AND update) — records land in the session's scope, which is the
 * bound user's application-picker preference (`apps.current_app`), not the
 * OAuth client's scope. This helper flips that preference for the duration
 * of `fn` and restores it after, so provisioning methods place records
 * deterministically: global for customer-specific artifacts (which must
 * never enter an app's source or Store package), the app scope for shipped
 * out-of-box sets. Side effect: the bound user's UI application picker
 * moves with it while `fn` runs — momentary by design.
 *
 * Concurrency: the preference belongs to the bound USER, so two runs sharing
 * that user can interleave. The restore therefore re-reads the preference
 * and only puts the old value back if it still holds the scope this call set;
 * if another run changed it meanwhile, it is left alone (and a WARNING is
 * logged). Do not run scope-sensitive provisioning concurrently under one
 * bound user.
 *
 * A failure inside `fn` always wins: if the restore also fails, the restore
 * failure is logged (WARNING) and the original error is re-thrown.
 */
export const withSessionScope = async <T>(
  scope: string,
  globalArgs: GlobalArgs,
  logger: Logger,
  fn: () => Promise<T>,
): Promise<T> => {
  const prefPath = (sysId?: string) => tablePath("sys_user_preference", sysId);
  const found = await snApi(prefPath(), globalArgs, {
    params: {
      sysparm_query: "name=apps.current_app^user=javascript:gs.getUserID()",
      sysparm_fields: "sys_id,value",
      sysparm_limit: "1",
    },
  });
  const pref = resultRows<{ sys_id: string; value: string }>(
    found,
    "apps.current_app preference",
  )[0];

  // Run fn, then restore; a restore failure never masks fn's own failure.
  const runThenRestore = async (restore: () => Promise<void>) => {
    let result: T;
    try {
      result = await fn();
    } catch (err) {
      try {
        await restore();
      } catch (restoreErr) {
        logger.info(
          "WARNING: could not restore apps.current_app after a failure: {err}",
          { err: errMessage(restoreErr) },
        );
      }
      throw err;
    }
    await restore();
    return result;
  };

  // Current value of the preference row, or undefined when it is gone.
  const currentValue = async (sysId: string) => {
    try {
      const r = await snApi(prefPath(sysId), globalArgs, {
        params: { sysparm_fields: "value" },
      });
      return String(resultRecord(r, "apps.current_app preference").value);
    } catch (err) {
      if (isNotFoundError(err)) return undefined;
      throw err;
    }
  };

  if (!pref) {
    // No preference record: the session already defaults to global.
    if (scope === "global") return await fn();
    // javascript: expressions evaluate only in query strings, so resolve the
    // session user's sys_id before creating the preference row.
    const who = resultRows<{ sys_id: string }>(
      await snApi(tablePath("sys_user"), globalArgs, {
        params: {
          sysparm_query: "user_name=javascript:gs.getUserName()",
          sysparm_fields: "sys_id",
          sysparm_limit: "1",
        },
      }),
      "session user",
    );
    if (!who.length) {
      throw new Error(
        "cannot resolve session user to create apps.current_app preference",
      );
    }
    const createdId = await insertRecord("sys_user_preference", {
      name: "apps.current_app",
      value: scope,
      user: who[0].sys_id,
    }, globalArgs);
    return await runThenRestore(async () => {
      const now = await currentValue(createdId);
      if (now === undefined) return;
      if (now !== scope) {
        logger.info(
          "WARNING: apps.current_app changed to {now} by another session; leaving it",
          { now },
        );
        return;
      }
      try {
        await snApi(prefPath(createdId), globalArgs, { method: "DELETE" });
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
      }
    });
  }
  if (pref.value === scope) return await fn();
  await snApi(prefPath(pref.sys_id), globalArgs, {
    method: "PATCH",
    body: { value: scope },
  });
  return await runThenRestore(async () => {
    const now = await currentValue(pref.sys_id);
    if (now === undefined) return;
    if (now !== scope) {
      logger.info(
        "WARNING: apps.current_app changed to {now} by another session; leaving it",
        { now },
      );
      return;
    }
    await snApi(prefPath(pref.sys_id), globalArgs, {
      method: "PATCH",
      body: { value: pref.value },
    });
  });
};

/**
 * Pre-flight [live]: throw a labelled error unless the record exists.
 */
async function requireExisting(
  table: string,
  sysId: string,
  context: SnContext,
): Promise<void> {
  try {
    await snApi(tablePath(table, sysId), context.globalArgs, {
      params: { sysparm_fields: "sys_id" },
    });
  } catch (err) {
    if (isNotFoundError(err)) {
      throw new Error(
        `pre-flight [live]: ${table} record ${sysId} does not exist`,
      );
    }
    throw err;
  }
}

/**
 * Pre-flight [policy]: platform tables (sys_*) hold configuration, users and
 * metadata; deleting from them needs an explicit opt-in.
 */
function assertDeletePolicy(table: string, allowSystemTables: boolean): void {
  if (/^sys_/i.test(table) && !allowSystemTables) {
    throw new Error(
      `pre-flight [policy]: refusing to delete from system table ${table}; pass allowSystemTables=true to confirm`,
    );
  }
}

/**
 * `@dougschaefer/servicenow-instance` model — ServiceNow integration over the
 * REST API with OAuth client_credentials and per-process token caching.
 *
 * Methods: lookup (connectivity and instance metadata); tableQuery, tableGet,
 * tableCreate, tableUpdate, tableDelete and tableDeleteMany (Table API CRUD);
 * tableAggregate (Aggregate API); restCall (any other endpoint);
 * attachmentList, attachmentDownload, attachmentUpload and attachmentDelete
 * (Attachment API); and the spoke provisioning helpers setupOAuthProvider,
 * addOAuthAccount, findOrCreateCompany, provisionCustomerReports,
 * provisionCustomerDashboard and commitAppSource.
 *
 * Write and delete methods run labelled pre-flight checks (sys_id format,
 * table name, target existence, policy guards on system tables and DELETE)
 * before touching the instance. Idempotent requests are retried on 429/5xx;
 * POST and PATCH are sent once.
 */
export const model = {
  type: "@dougschaefer/servicenow-instance",
  version: "2026.12.14.2",
  globalArguments: ServicenowGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.10.07.1",
      description:
        "Added Attachment API methods (attachmentList, attachmentDownload, attachmentUpload, attachmentDelete); globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.08.1",
      description:
        "Token cache keyed per instance/client/scope; requests refused when the path resolves off the instance origin; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.1",
      description:
        "tableQuery gains excludeReferenceLink, noCount, queryNoDomain, paginate and maxRecords and writes a query-summary; tableAggregate gains having, orderBy, displayValue and list groupBy. Behaviour changes: commitAppSource now fails when the commit fails or times out; " +
        "terms starting with the upper-case OR/NQ operator (or a mixed-case or bare form) are refused in attachmentList queries and as the first term of customer-scoped report filters; default-ignorable characters are refused in query values; " +
        "provisionCustomerDashboard validates tabs[].view before creating anything; API error messages quote at most 500 body characters; " +
        "provisionCustomerReports wraps customer filters as scope^filter^scope (a prepended clause alone leaked after ORDERBY/GROUPBY on a dev instance), refuses empty terms in customer mode, reuses the exact wrapped form and upgrades every front-only or end-only legacy copy of the same filter in its target scope in place (verified PATCH, upgraded: true, upgradedSysIds; failures list already-upgraded reports), checks the scope column is active and validates ancestor table names, refuses only upper/mixed-case NQ/EQ terms, and refuses a report table without the scope column; " +
        "tableDelete treats 404 as already absent; tableDelete/tableDeleteMany require allowSystemTables=true for sys_* tables and a 32-hex sys_id; restCall DELETE requires confirmDelete=true and records the real HTTP status; tableAggregate, restCall and tableDeleteMany write stable instance names; " +
        "attachmentList writes a query-summary with a truncated flag; provisioning methods reuse records found by name (provisionCustomerDashboard refuses an existing dashboard name) and report created sys_ids on partial failure; names and titles containing '^' are refused in encoded queries; " +
        "idempotent requests retry on 429/5xx. Re-gate hardening: optional timeoutMs global (default 60000 ms, x5 for attachments) on every request; instanceUrl must be https; a non-JSON 2xx fails descriptively; encoded-query values also refuse control, line-separator and zero-width characters, blank and NULL; " +
        "attachmentList requires a valid tableName and 32-hex tableSysId and refuses a query starting NQ/OR; addOAuthAccount registryConnectionField must be a plain field name; provisionCustomerReports refuses ^NQ/^EQ filters when company/org is set and takes extra sys_report fields only via an item's fields map " +
        "(sys_scope, sys_package, sys_id and filter stripped; other unknown keys dropped); provisionCustomerDashboard refuses a report title matching more than one report; company, oauth-provider, oauth-account and dashboard names end in a hash of the exact input, query-summary is per query, and outputName is sanitized. " +
        "Round 3: attachmentList checks the composed query term by term (no leading '^', empty term, OR/NQ term or hidden characters; ORDERBY and lower-case fields pass) and names its summary attachment-list-<hash>; provisionCustomerReports adds the scope clause at the front (round 6: at both ends), refuses scopeBy='org' without org and company-scoped items without company, " +
        "refuses RLQUERY/SUBQUERY and a leading '^'/OR/NQ in customer mode and javascript: terms in any mode, takes fields only from a presentation-column allowlist, reuses reports with the old trailing clause (superseded in round 6: only the exact wrapped form is reused), refuses when 100+ same-titled reports block reuse checks, and names report-set by company/org/scope/titles; " +
        "setupOAuthProvider redirectUrl and addOAuthAccount connectionUrl must be https; registryFields cannot set sys_scope/sys_package/sys_id; dashboard tab views must be slugs; tableQuery refuses a response without a result array. globalArguments gain optional timeoutMs",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    "instance-info": {
      description:
        "ServiceNow instance metadata snapshot — release, build, scope prefix, and the user identity the OAuth token impersonates",
      schema: InstanceInfoSchema,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    record: {
      description:
        "A single record from a ServiceNow table — full field set as returned by the Table API, tagged with table name and sys_id",
      schema: RecordSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    aggregate: {
      description:
        "Result of a ServiceNow Aggregate API query — count/avg/sum/min/max/group_by output",
      schema: AggregateSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "query-summary": {
      description:
        "Paging summary of a tableQuery run — rows returned, X-Total-Count, pages fetched, and whether a record cap cut the run short",
      schema: QuerySummarySchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "rest-response": {
      description:
        "Response body from a generic ServiceNow REST call — for endpoints outside the Table API (Scripted REST APIs, Import APIs, custom application endpoints)",
      schema: RestResponseSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "oauth-provider": {
      description:
        "Summary of a third-party OAuth 2.0 provider stood up by setupOAuthProvider — the oauth_entity (Application Registry), its default profile, and the linked scopes, plus the remaining manual UI steps (Connection & Credential Alias + interactive token grant).",
      schema: OAuthProviderSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "oauth-account": {
      description:
        "A single per-account OAuth wiring created by addOAuthAccount — the OAuth 2.0 Credential (bound to the provider profile), the HTTP Connection (bound to the shared alias), and an optional operational-registry row, plus the interactive Get-OAuth-Token consent URL.",
      schema: OAuthAccountSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    company: {
      description:
        "A ServiceNow Company (core_company) resolved or created by findOrCreateCompany — the per-customer discriminator used to scope multitenant device/alert/incident data and reports.",
      schema: CompanySchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    "report-set": {
      description:
        "The set of sys_report records provisioned by provisionCustomerReports — filtered to one customer's company (or org), or an unfiltered generic all-orgs set when no company was given.",
      schema: ReportSetSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "delete-batch": {
      description:
        "Outcome manifest of a tableDeleteMany run — per-record deleted/absent/error outcomes for a batch deprovisioning, kept for verification and audit.",
      schema: DeleteBatchSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "dashboard-canvas": {
      description:
        "A responsive dashboard (Platform Analytics canvas) assembled record-by-record by provisionCustomerDashboard — the pa_dashboards row, per-tab page/canvas/tab sys_ids, and every widget's sys_portal + pane sys_ids, for verification and rollback.",
      schema: DashboardCanvasSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "source-commit": {
      description:
        "Result of committing a scoped app's outgoing source-control changes via commitAppSource — the execution-tracker id and final state (success/failure) of the server-side commit+push to the app's linked git remote.",
      schema: SourceCommitSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    attachment: {
      description:
        "Metadata for one sys_attachment row — file name, content type, size, and the record (table_name + table_sys_id) it hangs off. Written by attachmentList and attachmentUpload.",
      schema: AttachmentSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  files: {
    "attachment-file": {
      description:
        "The raw bytes of a ServiceNow attachment fetched by attachmentDownload, tagged with its sys_id, file name, and parent record.",
      contentType: "application/octet-stream",
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    lookup: {
      description:
        "Verify OAuth credentials, capture instance metadata (release, scope prefix), and identify the user the token impersonates. Run this first to confirm connectivity.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: SnContext) => {
        context.logger.info("lookup: querying {instanceUrl}", {
          instanceUrl: context.globalArgs.instanceUrl,
        });
        const props = await snApi(
          "/api/now/table/sys_properties",
          context.globalArgs,
          {
            params: {
              sysparm_query:
                "nameINglide.product.name,glide.buildtag,glide.war,glide.appcreator.company.code",
              sysparm_fields: "name,value",
            },
          },
        );

        const propMap = new Map(
          resultRows<{ name: string; value: string }>(props, "sys_properties")
            .map((p) => [p.name, p.value]),
        );

        const whoami = await snApi(
          "/api/now/table/sys_user",
          context.globalArgs,
          {
            params: {
              sysparm_query: "user_name=javascript:gs.getUserName()",
              sysparm_fields: "sys_id,user_name,name,roles",
              sysparm_limit: "1",
            },
          },
        );

        const user = resultRows<{
          sys_id: string;
          user_name: string;
          name: string;
          roles: string;
        }>(whoami, "session user")[0];

        const info = {
          instanceUrl: context.globalArgs.instanceUrl,
          productName: propMap.get("glide.product.name"),
          buildTag: propMap.get("glide.buildtag"),
          warFile: propMap.get("glide.war"),
          scopePrefix: propMap.get("glide.appcreator.company.code"),
          currentUser: user
            ? {
              sysId: user.sys_id,
              userName: user.user_name,
              name: user.name,
              roles: user.roles,
            }
            : undefined,
          capturedAt: new Date().toISOString(),
        };

        context.logger.info(
          "Connected to {instanceUrl} as {user} (release={war})",
          {
            instanceUrl: info.instanceUrl,
            user: info.currentUser?.userName,
            war: info.warFile,
          },
        );

        const handle = await context.writeResource(
          "instance-info",
          sanitizeName(
            new URL(info.instanceUrl).hostname.replace(
              /\.service-now\.com$/,
              "",
            ),
          ),
          info,
        );
        return { dataHandles: [handle] };
      },
    },

    tableQuery: {
      description:
        "Query a ServiceNow table with an encoded query string. Returns matching records as resource artifacts plus a query-summary (X-Total-Count, pages, truncation). Use sysparm_query syntax (e.g., 'active=true^stateIN1,2^ORDERBYsys_created_on'). Set paginate=true to follow the Link header until the result set or maxRecords is exhausted.",
      arguments: z.object({
        table: z.string().describe(
          "Table name (e.g., 'incident', 'sys_user', 'sys_app')",
        ),
        query: z.string().optional().describe(
          "Encoded query string (sysparm_query). Empty returns all records up to limit.",
        ),
        fields: z.string().optional().describe(
          "Comma-separated field list to retrieve (sysparm_fields). Defaults to all fields.",
        ),
        limit: z.coerce.number().int().positive().optional().default(100)
          .describe(
            "Records per request (sysparm_limit). Default 100. Without paginate this is the total returned.",
          ),
        offset: z.coerce.number().int().nonnegative().optional().default(0)
          .describe("Pagination offset (sysparm_offset). Default 0."),
        displayValue: z
          .enum(["true", "false", "all"])
          .optional()
          .default("false")
          .describe(
            "How to render reference fields: 'false' returns sys_ids, 'true' returns display values, 'all' returns both.",
          ),
        excludeReferenceLink: z.boolean().optional().default(false).describe(
          "Drop the Table API link objects from reference fields (sysparm_exclude_reference_link)",
        ),
        noCount: z.boolean().optional().default(false).describe(
          "Skip the select count(*) on the table (sysparm_no_count). Faster on large tables; X-Total-Count is then unavailable.",
        ),
        queryNoDomain: z.boolean().optional().default(false).describe(
          "Include records outside the caller's domains (sysparm_query_no_domain). Needs admin or the query_no_domain_table_api role.",
        ),
        paginate: z.boolean().optional().default(false).describe(
          "Follow the Link rel=next header (or advance the offset) page by page until the result set ends or maxRecords is reached",
        ),
        maxRecords: z.coerce.number().int().positive().max(
          TABLE_QUERY_MAX_RECORDS_CEILING,
        ).optional().default(1000).describe(
          `Cap on records written when paginate=true. Default 1000, max ${TABLE_QUERY_MAX_RECORDS_CEILING}.`,
        ),
      }),
      execute: async (
        args: {
          table: string;
          query?: string;
          fields?: string;
          limit: number;
          offset: number;
          displayValue: "true" | "false" | "all";
          excludeReferenceLink?: boolean;
          noCount?: boolean;
          queryNoDomain?: boolean;
          paginate?: boolean;
          maxRecords?: number;
        },
        context: SnContext,
      ) => {
        context.logger.info(
          "tableQuery: {table} query={query} paginate={paginate}",
          {
            table: args.table,
            query: args.query ?? "",
            paginate: args.paginate === true,
          },
        );
        assertTableName(args.table);
        const fields = ensureSysIdField(args.fields);
        const paginate = args.paginate === true;
        const cap = paginate
          ? Math.min(args.maxRecords ?? 1000, TABLE_QUERY_MAX_RECORDS_CEILING)
          : args.limit;
        const handles = [];
        const seen = new Set<string>();
        let offset = args.offset;
        let nextOffset: number | null = null;
        let totalCount: number | null = null;
        let returned = 0;
        let pages = 0;
        while (true) {
          const pageSize = Math.min(args.limit, cap - returned);
          const { data, headers } = await snApiWithHeaders(
            tablePath(args.table),
            context.globalArgs,
            {
              params: {
                sysparm_query: args.query,
                sysparm_fields: fields,
                sysparm_limit: String(pageSize),
                sysparm_offset: String(offset),
                sysparm_display_value: args.displayValue,
                sysparm_exclude_reference_link: args.excludeReferenceLink
                  ? "true"
                  : undefined,
                sysparm_no_count: args.noCount ? "true" : undefined,
                sysparm_query_no_domain: args.queryNoDomain
                  ? "true"
                  : undefined,
              },
            },
          );
          const rows = resultRows(data, `${args.table} query page`);
          pages++;
          // With sysparm_no_count the header echoes the page size, not the
          // table total, so it is only trusted when the count query ran.
          const total = Number(headers.get("x-total-count") ?? "");
          if (
            !args.noCount && headers.has("x-total-count") &&
            Number.isFinite(total)
          ) {
            totalCount = total;
          }

          for (const record of rows) {
            // displayValue=all returns reference-shaped fields ({value, display_value}) — including sys_id
            const rawSysId = record.sys_id;
            const sysId = typeof rawSysId === "string"
              ? rawSysId
              : (rawSysId as { value?: string } | undefined)?.value ?? "";
            const baseName = sysId
              ? sanitizeName(`${args.table}-${sysId.slice(-12)}`)
              : sanitizeName(`${args.table}-row-${returned}`);
            let name = baseName;
            let suffix = 1;
            while (seen.has(name)) {
              name = `${baseName}-${suffix++}`;
            }
            seen.add(name);
            handles.push(
              await context.writeResource("record", name, {
                table: args.table,
                sysId,
                record,
                capturedAt: new Date().toISOString(),
              }),
            );
            returned++;
          }

          nextOffset = nextTableOffset(
            headers.get("link"),
            offset,
            rows.length,
            pageSize,
          );
          if (!paginate || nextOffset === null || returned >= cap) break;
          offset = nextOffset;
        }

        const truncated = nextOffset !== null;
        context.logger.info(
          "Fetched {count} record(s) from {table} in {pages} page(s); X-Total-Count {total}; truncated={truncated} nextOffset={nextOffset}",
          {
            count: returned,
            table: args.table,
            pages,
            total: totalCount,
            truncated,
            nextOffset,
          },
        );
        handles.push(
          await context.writeResource(
            "query-summary",
            // One summary per distinct query, so two tableQuery calls on one
            // table never overwrite each other's latest summary.
            stableName(
              `query-${args.table}`,
              `${args.table}\u0000${args.query ?? ""}`,
            ),
            {
              table: args.table,
              query: args.query,
              offset: args.offset,
              limit: args.limit,
              returned,
              totalCount,
              pages,
              paginated: paginate,
              truncated,
              nextOffset,
              capturedAt: new Date().toISOString(),
            },
          ),
        );
        return { dataHandles: handles };
      },
    },

    tableGet: {
      description: "Fetch a single record from a ServiceNow table by sys_id.",
      arguments: z.object({
        table: z.string().describe("Table name"),
        sysId: z.string().min(1).describe("sys_id of the record"),
        fields: z.string().optional().describe(
          "Comma-separated field list (sysparm_fields). Defaults to all fields.",
        ),
        displayValue: z
          .enum(["true", "false", "all"])
          .optional()
          .default("false"),
      }),
      execute: async (
        args: {
          table: string;
          sysId: string;
          fields?: string;
          displayValue: "true" | "false" | "all";
        },
        context: SnContext,
      ) => {
        context.logger.info("tableGet: {table} {sysId}", {
          table: args.table,
          sysId: args.sysId,
        });
        assertTableName(args.table);
        const resp = await snApi(
          tablePath(args.table, args.sysId),
          context.globalArgs,
          {
            params: {
              sysparm_fields: args.fields,
              sysparm_display_value: args.displayValue,
            },
          },
        );
        const record = resultRecord(resp, `${args.table} ${args.sysId}`);

        context.logger.info("Fetched {table} record {sysId}", {
          table: args.table,
          sysId: args.sysId,
        });

        const name = sanitizeName(`${args.table}-${args.sysId.slice(-12)}`);
        const handle = await context.writeResource("record", name, {
          table: args.table,
          sysId: args.sysId,
          record,
          capturedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    tableCreate: {
      description:
        "Insert a new record into a ServiceNow table. Pass field values as a JSON object.",
      arguments: z.object({
        table: z.string().describe("Table name"),
        fields: z.record(z.string(), z.unknown()).describe(
          "Field name → value object for the new record",
        ),
      }),
      execute: async (
        args: { table: string; fields: Record<string, unknown> },
        context: SnContext,
      ) => {
        context.logger.info("tableCreate: inserting into {table}", {
          table: args.table,
        });
        assertTableName(args.table);
        const resp = await snApi(
          tablePath(args.table),
          context.globalArgs,
          { method: "POST", body: args.fields },
        );
        const record = resultRecord(resp, `insert into ${args.table}`);
        const sysId = typeof record.sys_id === "string" ? record.sys_id : "";
        if (!sysId) {
          throw new Error(`insert into ${args.table} returned no sys_id`);
        }
        context.logger.info("Created {table} record {sysId}", {
          table: args.table,
          sysId,
        });

        const name = sanitizeName(`${args.table}-${sysId.slice(-12)}`);
        const handle = await context.writeResource("record", name, {
          table: args.table,
          sysId,
          record,
          capturedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    tableUpdate: {
      description:
        "Update fields on an existing ServiceNow record. Uses HTTP PATCH semantics — only provided fields are changed.",
      arguments: z.object({
        table: z.string().describe("Table name"),
        sysId: z.string().min(1).describe("sys_id of the record to update"),
        fields: z.record(z.string(), z.unknown()).describe(
          "Field name → value object with only the fields to change",
        ),
      }),
      execute: async (
        args: {
          table: string;
          sysId: string;
          fields: Record<string, unknown>;
        },
        context: SnContext,
      ) => {
        context.logger.info("tableUpdate: {table} {sysId}", {
          table: args.table,
          sysId: args.sysId,
        });
        assertTableName(args.table);
        assertSysId("sysId", args.sysId);
        await requireExisting(args.table, args.sysId, context);
        const resp = await snApi(
          tablePath(args.table, args.sysId),
          context.globalArgs,
          { method: "PATCH", body: args.fields },
        );
        const record = resultRecord(resp, `update of ${args.table}`);

        context.logger.info("Updated {table} record {sysId}", {
          table: args.table,
          sysId: args.sysId,
        });

        const name = sanitizeName(`${args.table}-${args.sysId.slice(-12)}`);
        const handle = await context.writeResource("record", name, {
          table: args.table,
          sysId: args.sysId,
          record,
          capturedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    tableDelete: {
      description:
        "Delete a record from a ServiceNow table by sys_id. Destructive — verify the sys_id with tableGet first. Pre-flight: the sys_id must be 32 hex characters, sys_* tables need allowSystemTables=true, and the record is looked up first. A record that is already gone (404) counts as success.",
      arguments: z.object({
        table: z.string().describe("Table name"),
        sysId: z.string().min(1).describe("sys_id of the record to delete"),
        allowSystemTables: z.boolean().optional().default(false).describe(
          "Required to delete from a sys_* (platform) table",
        ),
      }),
      execute: async (
        args: { table: string; sysId: string; allowSystemTables?: boolean },
        context: SnContext,
      ) => {
        context.logger.info("tableDelete: {table} {sysId}", {
          table: args.table,
          sysId: args.sysId,
        });
        assertTableName(args.table);
        assertSysId("sysId", args.sysId);
        assertDeletePolicy(args.table, args.allowSystemTables === true);
        let absent = false;
        try {
          await snApi(
            tablePath(args.table, args.sysId),
            context.globalArgs,
            { params: { sysparm_fields: "sys_id" } },
          );
          await snApi(
            tablePath(args.table, args.sysId),
            context.globalArgs,
            { method: "DELETE" },
          );
        } catch (err) {
          // Already gone (HTTP 404, by status, not text) is success, the same
          // convention as tableDeleteMany and attachmentDelete.
          if (!isNotFoundError(err)) throw err;
          absent = true;
        }
        context.logger.info("{outcome} {table} record {sysId}", {
          outcome: absent ? "Already absent:" : "Deleted",
          table: args.table,
          sysId: args.sysId,
        });
        return { dataHandles: [] };
      },
    },

    tableDeleteMany: {
      description:
        "Fan-out: delete a batch of records (each a table + sys_id pair) in one execution — one model-lock acquisition instead of N tableDelete calls. Built for deprovisioning record sets recorded in a manifest (e.g. a customer's provisioned reports + dashboard canvas chain). " +
        "Records already gone (404) are reported as 'absent', not errors — the method is idempotent and continues past them. Destructive — verify sys_ids against the source manifest first. Pre-flight (before any delete): every sys_id must be 32 hex characters and every table a plain name; " +
        "sys_* tables need allowSystemTables=true (a provisioning manifest of reports and dashboards is all sys_* tables). Pass records via --stdin (nested array does not survive --input key=value). Writes one delete-batch instance, versioned per run.",
      arguments: z.object({
        records: z.array(
          z.object({
            table: z.string().min(1),
            sysId: z.string().min(1),
            label: z.string().optional(),
          }),
        ).min(1).describe(
          "Records to delete, in order. Delete children before parents (e.g. canvas panes/prefs before portal pages before pa_dashboards) when cascade rules are uncertain.",
        ),
        allowSystemTables: z.boolean().optional().default(false).describe(
          "Required when any record is in a sys_* (platform) table",
        ),
      }),
      execute: async (
        args: {
          records: Array<{ table: string; sysId: string; label?: string }>;
          allowSystemTables?: boolean;
        },
        context: SnContext,
      ) => {
        context.logger.info("tableDeleteMany: {count} record(s)", {
          count: args.records.length,
        });
        // All pre-flight checks run before the first delete, so a bad entry
        // late in the list never leaves the batch half-applied.
        for (const [i, rec] of args.records.entries()) {
          assertTableName(rec.table);
          assertSysId(`records[${i}].sysId`, rec.sysId);
          assertDeletePolicy(rec.table, args.allowSystemTables === true);
        }
        const results: Array<
          { table: string; sysId: string; label?: string; outcome: string }
        > = [];
        for (const rec of args.records) {
          let outcome = "deleted";
          try {
            await snApi(
              tablePath(rec.table, rec.sysId),
              context.globalArgs,
              { method: "DELETE" },
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // Decide on the HTTP status, never on text: a sys_id or body
            // containing "404" must not turn a 403 into "absent".
            outcome = isNotFoundError(err) ? "absent" : `error: ${msg}`;
          }
          results.push({ ...rec, outcome });
        }
        const deleted = results.filter((r) => r.outcome === "deleted").length;
        const absent = results.filter((r) => r.outcome === "absent").length;
        const errors = results.filter((r) => r.outcome.startsWith("error"));
        context.logger.info(
          "Batch delete: {deleted} deleted, {absent} already absent, {errors} errors of {total}",
          {
            deleted,
            absent,
            errors: errors.length,
            total: results.length,
          },
        );
        const handle = await context.writeResource(
          "delete-batch",
          "delete-batch",
          {
            deleted,
            absent,
            errors: errors.length,
            results,
            capturedAt: new Date().toISOString(),
          },
        );
        if (errors.length) {
          throw new Error(
            `${errors.length} of ${results.length} deletes failed (first: ${
              errors[0].table
            }/${errors[0].sysId} — ${
              errors[0].outcome
            }); see delete-batch data for the full list`,
          );
        }
        return { dataHandles: [handle] };
      },
    },

    tableAggregate: {
      description:
        "Aggregate query against a ServiceNow table via the Aggregate API (count, sum, avg, min, max, group_by, having, order_by). Use this for data analysis without dragging full record sets across the wire. At least one of count or a *Fields argument is required; without one ServiceNow performs no aggregation.",
      arguments: z.object({
        table: z.string().describe("Table name"),
        query: z.string().optional().describe(
          "Encoded query (sysparm_query) to filter records before aggregation",
        ),
        count: z.boolean().optional().default(true).describe(
          "Include record count (sysparm_count)",
        ),
        avgFields: z.string().optional().describe(
          "Comma-separated numeric fields to average (sysparm_avg_fields)",
        ),
        sumFields: z.string().optional().describe(
          "Comma-separated numeric fields to sum (sysparm_sum_fields)",
        ),
        minFields: z.string().optional().describe(
          "Comma-separated numeric fields for minimum (sysparm_min_fields)",
        ),
        maxFields: z.string().optional().describe(
          "Comma-separated numeric fields for maximum (sysparm_max_fields)",
        ),
        groupBy: z.union([z.string(), z.array(z.string())]).optional()
          .describe(
            "Fields to group by (sysparm_group_by), comma-separated or as a list",
          ),
        having: z.string().optional().describe(
          "Filter groups on an aggregate (sysparm_having): aggregate^field^operator^value, comma-separated for several, e.g. 'count^priority^>^3'",
        ),
        orderBy: z.string().optional().describe(
          "Order grouped results (sysparm_order_by): a field or AGGREGATE^field, append ^DESC for descending, e.g. 'AVG^state' or 'state^DESC'",
        ),
        displayValue: z.enum(["true", "false", "all"]).optional().describe(
          "Render group-by values as display values (true), raw values (false, the server default), or both (all) — sysparm_display_value",
        ),
      }),
      execute: async (
        args: {
          table: string;
          query?: string;
          count?: boolean;
          avgFields?: string;
          sumFields?: string;
          minFields?: string;
          maxFields?: string;
          groupBy?: string | string[];
          having?: string;
          orderBy?: string;
          displayValue?: "true" | "false" | "all";
        },
        context: SnContext,
      ) => {
        context.logger.info("tableAggregate: {table} query={query}", {
          table: args.table,
          query: args.query ?? "",
        });
        assertTableName(args.table);
        const groupBy = Array.isArray(args.groupBy)
          ? args.groupBy.map((f) => f.trim()).filter((f) => f).join(",")
          : args.groupBy;
        const hasFields = [
          args.avgFields,
          args.sumFields,
          args.minFields,
          args.maxFields,
        ].some((f) => f !== undefined && f.trim() !== "");
        if (!args.count && !hasFields) {
          throw new Error(
            "tableAggregate needs count=true or at least one of avgFields, sumFields, minFields, maxFields; without one ServiceNow performs no aggregation",
          );
        }
        const params: Record<string, string | undefined> = {
          sysparm_query: args.query,
          sysparm_count: args.count ? "true" : undefined,
          sysparm_avg_fields: args.avgFields,
          sysparm_sum_fields: args.sumFields,
          sysparm_min_fields: args.minFields,
          sysparm_max_fields: args.maxFields,
          sysparm_group_by: groupBy,
          sysparm_having: args.having,
          sysparm_order_by: args.orderBy,
          sysparm_display_value: args.displayValue,
        };
        const resp = await snApi(
          statsPath(args.table),
          context.globalArgs,
          { params },
        );

        context.logger.info("Aggregate query complete on {table}", {
          table: args.table,
        });

        // Same request → same name (versioned per run); a different query
        // or grouping → a different name.
        const name = stableName(
          `aggregate-${args.table}`,
          JSON.stringify([args.table, params]),
        );
        const handle = await context.writeResource("aggregate", name, {
          table: args.table,
          query: args.query,
          groupBy,
          having: args.having,
          orderBy: args.orderBy,
          result: resp,
          capturedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    restCall: {
      description:
        "Generic REST call to any path on the ServiceNow instance. Use for Scripted REST APIs, Import APIs, application-specific endpoints, or anything outside the Table API. The OAuth token is applied automatically. Records the real HTTP status. Pre-flight policy: DELETE needs confirmDelete=true. Writes one rest-response instance per method+path+params, versioned per run.",
      arguments: z.object({
        path: z.string().describe(
          "URL path on the instance (e.g., '/api/sn_chg_rest/change' or '/api/x_example_app/widget')",
        ),
        method: z
          .enum(["GET", "POST", "PUT", "PATCH", "DELETE"])
          .optional()
          .default("GET"),
        body: z.unknown().optional().describe(
          "Request body for POST/PUT/PATCH (object will be JSON-serialized)",
        ),
        params: z.record(z.string(), z.string()).optional().describe(
          "Query string parameters",
        ),
        confirmDelete: z.boolean().optional().default(false).describe(
          "Required for method=DELETE",
        ),
      }),
      execute: async (
        args: {
          path: string;
          method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
          body?: unknown;
          params?: Record<string, string>;
          confirmDelete?: boolean;
        },
        context: SnContext,
      ) => {
        context.logger.info("restCall: {method} {path}", {
          method: args.method,
          path: args.path,
        });
        if (args.method === "DELETE" && args.confirmDelete !== true) {
          throw new Error(
            "pre-flight [policy]: restCall DELETE needs confirmDelete=true",
          );
        }
        const { data, status } = await snApiWithHeaders(
          args.path,
          context.globalArgs,
          { method: args.method, body: args.body, params: args.params },
        );

        context.logger.info("REST {method} {path} returned {status}", {
          method: args.method,
          path: args.path,
          status,
        });

        const name = stableName(
          `rest-${args.method}-${args.path}`,
          JSON.stringify([args.method, args.path, args.params ?? {}]),
        );
        const handle = await context.writeResource("rest-response", name, {
          method: args.method,
          path: args.path,
          params: args.params,
          status,
          response: data,
          capturedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    attachmentList: {
      description:
        "List attachment metadata (sys_attachment) via the Attachment API, optionally narrowed to one table and/or one record. Writes each row as an attachment resource, plus a query-summary named 'attachment-list' with truncated/nextOffset when more rows remain past limit; use attachmentDownload to fetch the bytes.",
      arguments: z.object({
        tableName: z.string().optional().describe(
          "Only attachments on this table (e.g., 'incident')",
        ),
        tableSysId: z.string().optional().describe(
          "Only attachments on this record's sys_id",
        ),
        query: z.string().optional().describe(
          "Additional encoded query against sys_attachment (e.g., 'content_type=application/pdf'), ANDed with the table filters",
        ),
        limit: z.coerce.number().int().positive().optional().default(100)
          .describe("Maximum rows to return (sysparm_limit). Default 100."),
        offset: z.coerce.number().int().nonnegative().optional().default(0)
          .describe("Pagination offset (sysparm_offset). Default 0."),
      }),
      execute: async (
        args: {
          tableName?: string;
          tableSysId?: string;
          query?: string;
          limit: number;
          offset: number;
        },
        context: SnContext,
      ) => {
        context.logger.info(
          "attachmentList: table={table} record={record} limit={limit}",
          {
            table: args.tableName ?? "",
            record: args.tableSysId ?? "",
            limit: args.limit,
          },
        );
        // The scope filters are validated as a table name and a sys_id, so
        // neither can carry a separator, an operator or a script prefix.
        if (args.tableName !== undefined) assertTableName(args.tableName);
        if (args.tableSysId !== undefined) {
          assertSysId("tableSysId", args.tableSysId);
        }
        // The extra query is joined to the scope with '^'. A leading '^' would
        // leave an empty term ('^^'), and an OR or NQ term anywhere would let
        // rows match without the table/record scope, so the COMPOSED query is
        // checked term by term (ORDERBY and lower-case field names such as
        // 'order_date' still pass).
        if (args.query !== undefined && /^\s*\^/.test(args.query)) {
          throw new Error("pre-flight [query]: query may not start with '^'");
        }
        // Folded into sysparm_query rather than sent as separate params, so the
        // filter holds on every release that supports sysparm_query here.
        const query = [
          args.tableName ? `table_name=${args.tableName}` : "",
          args.tableSysId ? `table_sys_id=${args.tableSysId}` : "",
          args.query ?? "",
        ].filter(Boolean).join("^");
        if (query) assertComposedQuery("query", query);
        const { data, headers } = await snApiWithHeaders(
          attachmentPath(),
          context.globalArgs,
          {
            params: {
              sysparm_query: query || undefined,
              sysparm_limit: String(args.limit),
              sysparm_offset: String(args.offset),
            },
          },
        );
        const rows = resultRows(data, "attachment list");
        const nextOffset = nextTableOffset(
          headers.get("link"),
          args.offset,
          rows.length,
          args.limit,
        );
        const total = Number(headers.get("x-total-count") ?? "");
        const totalCount = headers.has("x-total-count") &&
            Number.isFinite(total)
          ? total
          : null;

        context.logger.info(
          "Fetched {count} attachment row(s); truncated={truncated} nextOffset={nextOffset}",
          {
            count: rows.length,
            truncated: nextOffset !== null,
            nextOffset,
          },
        );

        const handles = [];
        for (const row of rows) {
          const att = toAttachment(row);
          const handle = await context.writeResource(
            "attachment",
            sanitizeName(`attachment-${att.sysId.slice(-12)}`),
            att,
          );
          handles.push(handle);
        }
        handles.push(
          await context.writeResource(
            "query-summary",
            stableName("attachment-list", query),
            {
              table: "sys_attachment",
              query: query || undefined,
              offset: args.offset,
              limit: args.limit,
              returned: rows.length,
              totalCount,
              pages: 1,
              paginated: false,
              truncated: nextOffset !== null,
              nextOffset,
              capturedAt: new Date().toISOString(),
            },
          ),
        );
        return { dataHandles: handles };
      },
    },

    attachmentDownload: {
      description:
        "Download one attachment's bytes (GET /api/now/attachment/{sys_id}/file) and store them as an attachment-file data artifact. Fails without writing anything if the file is larger than maxBytes.",
      arguments: z.object({
        sysId: z.string().min(1).describe("sys_attachment sys_id"),
        maxBytes: maxBytesArg,
      }),
      execute: async (
        args: { sysId: string; maxBytes: number },
        context: SnContext,
      ) => {
        context.logger.info("attachmentDownload: {sysId} maxBytes={maxBytes}", {
          sysId: args.sysId,
          maxBytes: args.maxBytes,
        });
        const r = await snBinary(
          attachmentPath(args.sysId, "file"),
          context.globalArgs,
          { maxBytes: args.maxBytes },
        );
        // The file endpoint returns the attachment row as a JSON header.
        let meta: Record<string, unknown> = {};
        const rawMeta = r.headers.get("x-attachment-metadata");
        if (rawMeta) {
          try {
            meta = JSON.parse(rawMeta);
          } catch {
            // Metadata is advisory; the bytes are what was asked for.
          }
        }
        const att = toAttachment(meta);
        const contentType = att.contentType ||
          r.headers.get("content-type") || "application/octet-stream";

        context.logger.info("Downloaded attachment {sysId} ({bytes} bytes)", {
          sysId: args.sysId,
          bytes: r.bytes.length,
        });

        const writer = context.createFileWriter(
          "attachment-file",
          sanitizeName(`attachment-file-${args.sysId.slice(-12)}`),
          {
            contentType,
            tags: {
              sysId: args.sysId,
              fileName: att.fileName,
              tableName: att.tableName ?? "",
              tableSysId: att.tableSysId ?? "",
            },
          },
        );
        const handle = await writer.writeAll(r.bytes);
        return { dataHandles: [handle] };
      },
    },

    attachmentUpload: {
      description:
        "Attach a file to a record (POST /api/now/attachment/file with a raw body). Supply exactly one of filePath (a regular file inside the repository on the host running the method, outside .swamp/ and vaults/) or contentBase64. Content-Type is taken from contentType or inferred from the file name extension. Rejects files larger than maxBytes before sending. Writes the new sys_attachment row as an attachment resource.",
      arguments: z.object({
        tableName: z.string().min(1).describe(
          "Table of the record to attach to (e.g., 'incident')",
        ),
        tableSysId: z.string().min(1).describe(
          "sys_id of the record to attach to",
        ),
        fileName: z.string().min(1).describe(
          "File name the attachment is stored under (e.g., 'evidence.pdf')",
        ),
        filePath: z.string().optional().describe(
          "Path of the file to upload, absolute or relative to the repository root. Must resolve (symlinks followed) to a regular file inside the repository, outside .swamp/ and vaults/. Read on the host running the method.",
        ),
        contentBase64: z.string().optional().describe(
          "File content as base64, as an alternative to filePath",
        ),
        contentType: z.string().optional().describe(
          "MIME type to send. Defaults to one inferred from fileName, else application/octet-stream.",
        ),
        maxBytes: maxBytesArg,
      }),
      execute: async (
        args: {
          tableName: string;
          tableSysId: string;
          fileName: string;
          filePath?: string;
          contentBase64?: string;
          contentType?: string;
          maxBytes: number;
        },
        context: SnContext,
      ) => {
        context.logger.info(
          "attachmentUpload: {fileName} to {table}/{record}",
          {
            fileName: args.fileName,
            table: args.tableName,
            record: args.tableSysId,
          },
        );
        assertTableName(args.tableName);
        assertSysId("tableSysId", args.tableSysId);
        if (
          (args.filePath === undefined) === (args.contentBase64 === undefined)
        ) {
          throw new Error(
            "attachmentUpload needs exactly one of filePath or contentBase64",
          );
        }
        let bytes: Uint8Array<ArrayBuffer>;
        if (args.filePath !== undefined) {
          const file = await resolveUploadPath(args.filePath, context.repoDir);
          if (file.size > args.maxBytes) {
            throw new Error(
              `${args.filePath} is ${file.size} bytes, over the ${args.maxBytes}-byte limit`,
            );
          }
          bytes = await Deno.readFile(file.path);
        } else {
          // Reject before decoding: base64 carries ~3 bytes per 4 chars.
          const estimate = Math.floor(
            (args.contentBase64 as string).length * 3 / 4,
          );
          if (estimate > args.maxBytes + 2) {
            throw new Error(
              `Upload is ~${estimate} bytes, over the ${args.maxBytes}-byte limit`,
            );
          }
          let decoded: string;
          try {
            decoded = atob(args.contentBase64 as string);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`contentBase64 is not valid base64: ${msg}`);
          }
          bytes = Uint8Array.from(decoded, (c) => c.charCodeAt(0));
        }
        if (bytes.length > args.maxBytes) {
          throw new Error(
            `Upload is ${bytes.length} bytes, over the ${args.maxBytes}-byte limit`,
          );
        }
        const contentType = args.contentType || guessContentType(args.fileName);

        const r = await snBinary(
          attachmentPath(undefined, "file"),
          context.globalArgs,
          {
            method: "POST",
            params: {
              table_name: args.tableName,
              table_sys_id: args.tableSysId,
              file_name: args.fileName,
            },
            body: bytes,
            contentType,
            accept: "application/json",
            // Bounds the JSON metadata response, not the upload.
            maxBytes: 1024 * 1024,
          },
        );
        // The attachment exists once ServiceNow answers 2xx, so a body we
        // cannot read must not surface as a TypeError that invites a retry.
        const text = new TextDecoder().decode(r.bytes);
        let result: Record<string, unknown> | undefined;
        try {
          const json = JSON.parse(text) as { result?: unknown };
          if (
            json && typeof json.result === "object" && json.result !== null &&
            typeof (json.result as Record<string, unknown>).sys_id ===
              "string" &&
            (json.result as Record<string, unknown>).sys_id !== ""
          ) {
            result = json.result as Record<string, unknown>;
          }
        } catch {
          // Fall through to the error below.
        }
        if (!result) {
          const found = text.match(/"sys_id"\s*:\s*"([0-9a-f]{32})"/)?.[1];
          throw new Error(
            `ServiceNow answered HTTP ${r.status} to the upload of ${args.fileName} but the response could not be parsed; the attachment may already exist on ${args.tableName}/${args.tableSysId}${
              found ? ` as sys_id ${found}` : ""
            }. Check with attachmentList before retrying.`,
          );
        }
        const att = toAttachment(result);

        context.logger.info(
          "Uploaded {fileName} ({bytes} bytes) to {table}/{record} as {sysId}",
          {
            fileName: args.fileName,
            bytes: bytes.length,
            table: args.tableName,
            record: args.tableSysId,
            sysId: att.sysId,
          },
        );

        const handle = await context.writeResource(
          "attachment",
          sanitizeName(`attachment-${att.sysId.slice(-12)}`),
          att,
        );
        return { dataHandles: [handle] };
      },
    },

    attachmentDelete: {
      description:
        "Delete one attachment by sys_attachment sys_id (DELETE /api/now/attachment/{sys_id}). Destructive — confirm the sys_id with attachmentList first. An attachment that is already gone (404) counts as success.",
      arguments: z.object({
        sysId: z.string().min(1).describe(
          "sys_attachment sys_id of the attachment to delete",
        ),
      }),
      execute: async (args: { sysId: string }, context: SnContext) => {
        context.logger.info("attachmentDelete: {sysId}", {
          sysId: args.sysId,
        });
        assertSysId("sysId", args.sysId);
        try {
          await snApi(attachmentPath(args.sysId), context.globalArgs, {
            method: "DELETE",
          });
        } catch (err) {
          // Same convention as tableDeleteMany: already gone (HTTP 404, by
          // status rather than message text) is success.
          if (!isNotFoundError(err)) throw err;
          context.logger.info("Attachment {sysId} already absent", {
            sysId: args.sysId,
          });
          return { dataHandles: [] };
        }
        context.logger.info("Deleted attachment {sysId}", {
          sysId: args.sysId,
        });
        return { dataHandles: [] };
      },
    },

    setupOAuthProvider: {
      description:
        "Fan-out: stand up a third-party OAuth 2.0 provider for an integration spoke in one execution (one model-lock acquisition). Creates the oauth_entity (Application Registry record), its default oauth_entity_profile, all oauth_entity_scope records (name + oauth_entity_scope both " +
        "set), the profile↔scope m2m links, and optionally a shared Connection & Credential Alias — replacing ~3+N manual Table API calls. Set sysScope to land every record inside a scoped app (verified: sys_scope sticks on oauth_entity via the Table API; the auto-created default profile " +
        "inherits it). The client_secret is NOT set here: client_secret is a password2 (encrypted) field, and the Table API does not encrypt it the way the SN UI password field does — a Table-API-written secret is malformed and the provider rejects the token exchange with 401 " +
        "invalid_client. Enter the secret once in the SN UI password field (returned as a nextStep). Does NOT trigger the interactive token grant (browser consent). Use addOAuthAccount for the per-account credential + connection + token grant. Idempotent: an oauth_entity of the same name, existing scopes, links and an alias with the same id are reused (an existing entity's fields are not changed). On a mid-run failure the error lists every record created so far.",
      arguments: z.object({
        name: z.string().min(1).describe(
          "Display name for the OAuth provider (Application Registry record), e.g. 'Example Spoke Integration'",
        ),
        authUrl: z.string().describe(
          "Provider authorization endpoint URL (e.g., https://provider.example.com/oauth/authorize)",
        ),
        tokenUrl: z.string().describe(
          "Provider token endpoint URL (e.g., https://provider.example.com/oauth/token)",
        ),
        providerClientId: z.string().meta({ sensitive: true }).describe(
          "OAuth client_id to configure on the provider. Named providerClientId (not clientId) to avoid collision with the model's global clientId. Use: ${{ vault.get(<vault>, <client-id-key>) }}",
        ),
        scopes: z.array(z.string()).min(1).describe(
          "List of OAuth scope strings to request (each becomes an oauth_entity_scope linked to the profile)",
        ),
        grantType: z.string().optional().default("authorization_code").describe(
          "OAuth grant type (default authorization_code)",
        ),
        usePkce: z.boolean().optional().default(true).describe(
          "Enable PKCE (default true)",
        ),
        codeChallengeMethod: z.string().optional().default("S256").describe(
          "PKCE code challenge method (default S256)",
        ),
        sendCredentialsAs: z
          .string()
          .optional()
          .default("request_body_parameter")
          .describe(
            "How client credentials are sent to the token endpoint: 'request_body_parameter' or 'basic_auth_header' (default request_body_parameter)",
          ),
        sysScope: z.string().optional().describe(
          "Scoped application sys_id to create the provider records IN. Omit for global scope. When set, sys_scope + sys_package are stamped on the oauth_entity, its oauth_entity_scope rows, and the profile↔scope m2m links so the provider ships as part of the scoped app. (Platform OAuth tables can be stricter about cross-scope writes than ordinary tables — verify the entity's resulting sys_scope after creation.)",
        ),
        redirectUrl: z.string().optional().describe(
          "Explicit redirect_url for the oauth_entity. Omit to let ServiceNow auto-generate (…/oauth_redirect.do). Set it when the provider's pre-registered redirect must match exactly.",
        ),
        connectionAliasName: z.string().optional().describe(
          "If set, also create a shared Connection & Credential Alias (sys_alias: type=connection, connection_type=http_connection, multiple_connections=true) with this name/id — the alias that per-account connections attach to (see addOAuthAccount). Returned as aliasSysId.",
        ),
      }),
      execute: async (
        args: {
          name: string;
          authUrl: string;
          tokenUrl: string;
          providerClientId: string;
          scopes: string[];
          grantType: string;
          usePkce: boolean;
          codeChallengeMethod: string;
          sendCredentialsAs: string;
          sysScope?: string;
          redirectUrl?: string;
          connectionAliasName?: string;
        },
        context: SnContext,
      ) => {
        context.logger.info(
          "setupOAuthProvider: {name} with {count} scope(s)",
          {
            name: args.name,
            count: args.scopes.length,
          },
        );
        // Pre-flight: every value that lands in an encoded query, and the
        // optional scope sys_id.
        encodedQueryValue("name", args.name);
        for (const scope of args.scopes) encodedQueryValue("scopes[]", scope);
        if (args.connectionAliasName) {
          encodedQueryValue("connectionAliasName", args.connectionAliasName);
        }
        if (args.sysScope) assertSysId("sysScope", args.sysScope);
        const urls: Array<[string, string]> = [
          ["authUrl", args.authUrl],
          ["tokenUrl", args.tokenUrl],
        ];
        // The redirect receives the authorization code, so it must be https
        // too (this also refuses javascript: and data: URLs).
        if (args.redirectUrl !== undefined) {
          urls.push(["redirectUrl", args.redirectUrl]);
        }
        for (const [label, url] of urls) {
          if (!/^https:\/\/[^\s]/i.test(url) || hasHiddenCharacter(url)) {
            throw new Error(
              `pre-flight [format]: ${label} must be an https URL`,
            );
          }
        }

        // When targeting a scoped app, stamp sys_scope + sys_package on every
        // record so the provider travels with the app. ServiceNow's auto-created
        // default profile inherits the entity's scope.
        const scopeStamp: Record<string, string> = args.sysScope
          ? { sys_scope: args.sysScope, sys_package: args.sysScope }
          : {};
        const created: CreatedRecord[] = [];
        const ga = context.globalArgs;
        try {
          // 1. oauth_entity (Application Registry record). Reused when one
          //    with this name already exists, so a rerun after a partial
          //    failure does not create a duplicate provider. An existing
          //    entity's fields are NOT changed.
          const existing = await findOne(
            "oauth_entity",
            `name=${args.name}^type=oauth_provider`,
            "sys_id",
            ga,
          );
          let entitySysId = typeof existing?.sys_id === "string"
            ? existing.sys_id
            : "";
          const entityReused = entitySysId !== "";
          if (entityReused) {
            context.logger.info(
              "WARNING: reusing existing oauth_entity {name} ({sysId}); its fields are not updated",
              { name: args.name, sysId: entitySysId },
            );
          } else {
            const entityBody: Record<string, unknown> = {
              name: args.name,
              type: "oauth_provider",
              default_grant_type: args.grantType,
              auth_url: args.authUrl,
              token_url: args.tokenUrl,
              client_id: args.providerClientId,
              use_pkce: args.usePkce ? "true" : "false",
              code_challenge_method: args.codeChallengeMethod,
              send_client_credentials_as: args.sendCredentialsAs,
              public_client: "false",
              active: "true",
              ...scopeStamp,
            };
            if (args.redirectUrl) entityBody.redirect_url = args.redirectUrl;
            // NOTE: client_secret is intentionally NOT written here. It is a
            // password2 (encrypted) field; the Table API does not encrypt it
            // the way the SN UI password field does, so a Table-API-written
            // secret is stored malformed and the provider rejects the token
            // exchange with 401 invalid_client. The secret must be entered
            // once in the SN UI — see nextSteps.
            entitySysId = await insertRecord(
              "oauth_entity",
              entityBody,
              ga,
              created,
              args.name,
            );
          }

          // 2. Use the default oauth_entity_profile that ServiceNow
          //    AUTO-CREATES on entity insert. Do NOT create one — a second
          //    profile is rejected by the platform "Validate OAuth entity
          //    profile" business rule. Poll briefly in case the
          //    auto-creation is not yet visible.
          let profileSysId = "";
          for (let attempt = 0; attempt < 5 && !profileSysId; attempt++) {
            const prof = await findOne(
              "oauth_entity_profile",
              `oauth_entity=${entitySysId}^default=true`,
              "sys_id",
              ga,
            );
            if (typeof prof?.sys_id === "string" && prof.sys_id) {
              profileSysId = prof.sys_id;
            } else {
              await clientTiming.sleep(500);
            }
          }
          if (!profileSysId) {
            throw new Error(
              `No default oauth_entity_profile was auto-created for entity ${entitySysId} ("${args.name}") — cannot attach scopes.`,
            );
          }

          // 3 + 4. scope records + profile↔scope m2m links, each reused when
          //        already present.
          const scopes: Array<{ name: string; sysId: string }> = [];
          for (const scope of args.scopes) {
            const foundScope = await findOne(
              "oauth_entity_scope",
              `oauth_entity=${entitySysId}^oauth_entity_scope=${scope}`,
              "sys_id",
              ga,
            );
            // Both fields are required: `name` is the display label, while
            // `oauth_entity_scope` is the value ServiceNow actually sends in
            // the authorize/token request. Setting only `name` leaves the
            // scope empty on the wire → the provider rejects with
            // invalid_scope.
            const scopeSysId = typeof foundScope?.sys_id === "string"
              ? foundScope.sys_id
              : await insertRecord(
                "oauth_entity_scope",
                {
                  name: scope,
                  oauth_entity_scope: scope,
                  oauth_entity: entitySysId,
                  ...scopeStamp,
                },
                ga,
                created,
                scope,
              );
            const link = await findOne(
              "oauth_entity_profile_scope",
              `oauth_entity_profile=${profileSysId}^oauth_entity_scope=${scopeSysId}`,
              "sys_id",
              ga,
            );
            if (!link) {
              await insertRecord(
                "oauth_entity_profile_scope",
                {
                  oauth_entity_profile: profileSysId,
                  oauth_entity_scope: scopeSysId,
                  ...scopeStamp,
                },
                ga,
                created,
                scope,
              );
            }
            scopes.push({ name: scope, sysId: scopeSysId });
          }

          // 5. (optional) shared Connection & Credential Alias that
          //    per-account connections attach to. multiple_connections=true
          //    lets one alias hold N connections (one per tenant/org), each
          //    with its own token set — the multi-tenant pattern. Reused when
          //    an alias with this id already exists.
          let aliasSysId: string | undefined;
          if (args.connectionAliasName) {
            const foundAlias = await findOne(
              "sys_alias",
              `id=${args.connectionAliasName}`,
              "sys_id",
              ga,
            );
            aliasSysId = typeof foundAlias?.sys_id === "string"
              ? foundAlias.sys_id
              : await insertRecord(
                "sys_alias",
                {
                  name: args.connectionAliasName,
                  id: args.connectionAliasName,
                  type: "connection",
                  connection_type: "http_connection",
                  multiple_connections: "true",
                  ...scopeStamp,
                },
                ga,
                created,
                args.connectionAliasName,
              );
          }

          context.logger.info(
            "Stood up OAuth provider {name}: entity={entity} (reused={reused}), profile={profile}, {count} scope(s) linked, alias={alias}",
            {
              name: args.name,
              entity: entitySysId,
              reused: entityReused,
              profile: profileSysId,
              count: scopes.length,
              alias: aliasSysId ?? null,
            },
          );

          const secretSet = false;
          const nextSteps = [
            `Enter the client_secret on the '${args.name}' Application Registry record (System OAuth > Application Registry), in the Client Secret password field — it cannot be set via the Table API (password2 fields are not encrypted correctly there → 401 invalid_client at token exchange).`,
            ...(aliasSysId
              ? [
                `Add one account per tenant/org with addOAuthAccount (profileSysId=${profileSysId}, connectionAliasSysId=${aliasSysId}). Each account gets its own credential + connection + one-time Get OAuth Token consent.`,
              ]
              : [
                `Create a Connection & Credential Alias with an OAuth 2.0 Credential referencing the '${args.name} default_profile' profile, and a Connection record pointing at the provider host (or re-run with connectionAliasName set, then use addOAuthAccount).`,
              ]),
            `For each account, click 'Get OAuth Token' on its Connection and complete the browser consent to mint and store the tokens.`,
          ];

          const result = {
            instanceUrl: context.globalArgs.instanceUrl,
            name: args.name,
            entitySysId,
            profileSysId,
            aliasSysId,
            sysScope: args.sysScope ?? "global",
            redirectUrl: args.redirectUrl,
            entityReused,
            scopes,
            secretSet,
            nextSteps,
            capturedAt: new Date().toISOString(),
          };
          const dataHandle = await context.writeResource(
            "oauth-provider",
            stableName(`oauth-provider-${args.name}`, args.name),
            result,
          );
          return { dataHandles: [dataHandle] };
        } catch (err) {
          throw withLedger(err, "setupOAuthProvider", created);
        }
      },
    },

    addOAuthAccount: {
      description:
        "Per-account step for an interactive (authorization_code) OAuth provider: creates an OAuth 2.0 Credential bound to the provider's default profile, an HTTP Connection bound to a shared Connection & Credential Alias, and (optionally) an operational-registry row that references the " +
        "connection. One call per account/tenant/org; many accounts share one alias (multiple_connections=true) and one oauth_entity, each holding its own token set — the multi-tenant pattern. The only remaining step is a one-time interactive 'Get OAuth Token' browser consent per account " +
        "(auth-code grant cannot be completed via API); the consent URL is returned in nextSteps. Pair with setupOAuthProvider (which returns profileSysId + aliasSysId). Idempotent: an alias, credential, connection or registry row that already exists under the same name/reference is reused and listed in `reused`. On a mid-run failure the error lists every record created so far.",
      arguments: z.object({
        accountName: z.string().min(1).describe(
          "Human label for this account/org (e.g. 'Contoso Org'). Used to name the credential and connection records.",
        ),
        oauthEntityProfileSysId: z.string().min(1).describe(
          "sys_id of the provider's default oauth_entity_profile (setupOAuthProvider returns this as profileSysId).",
        ),
        connectionAliasSysId: z.string().optional().describe(
          "sys_id of an EXISTING Connection & Credential Alias to attach this connection to. Omit (recommended) to mint a dedicated PER-ORG alias — that keeps sn_cc.ConnectionInfoProvider.getConnectionInfo(alias) deterministic per tenant (one connection per alias). Pass a shared alias only for the multiple_connections pattern.",
        ),
        connectionAliasName: z.string().optional().describe(
          "Name/id for the per-org alias when one is minted (connectionAliasSysId omitted). Defaults to '<accountName>-alias' sanitized.",
        ),
        connectionUrl: z.string().min(1).describe(
          "Base URL the connection targets, e.g. https://api.example.com. host + protocol are derived from it.",
        ),
        sysScope: z.string().optional().describe(
          "Scoped application sys_id to create the credential, connection, and registry row IN. Omit for global (recommended: per-tenant OAuth wiring is customer-specific and must never enter an app's source or Store package). Enforced via session scope — the Table API ignores payload sys_scope on these tables.",
        ),
        registryTable: z.string().optional().describe(
          "Optional operational-registry table to insert a tracking row into (e.g. x_example_app_registry). The created connection's sys_id is injected automatically.",
        ),
        registryFields: z.record(z.string(), z.unknown()).optional().describe(
          "Field map for the registry row (e.g. {name: 'Contoso', org_id: '...'}). Combined with the auto-injected connection reference. Pass via --stdin or a workflow step (nested objects don't survive --input key=value).",
        ),
        registryConnectionField: z.string().optional().default("connection")
          .describe(
            "Field on the registry row that should reference the created http_connection (default 'connection').",
          ),
      }),
      execute: async (
        args: {
          accountName: string;
          oauthEntityProfileSysId: string;
          connectionAliasSysId?: string;
          connectionAliasName?: string;
          connectionUrl: string;
          sysScope?: string;
          registryTable?: string;
          registryFields?: Record<string, unknown>;
          registryConnectionField: string;
        },
        context: SnContext,
      ) => {
        context.logger.info("addOAuthAccount: {account} -> {url}", {
          account: args.accountName,
          url: args.connectionUrl,
        });
        // Pre-flight: sys_id formats, URL shape, and every value that lands
        // in an encoded query.
        assertSysId("oauthEntityProfileSysId", args.oauthEntityProfileSysId);
        if (args.connectionAliasSysId) {
          assertSysId("connectionAliasSysId", args.connectionAliasSysId);
        }
        if (args.sysScope) assertSysId("sysScope", args.sysScope);
        if (args.registryTable) assertTableName(args.registryTable);
        encodedQueryValue("accountName", args.accountName);
        // The connection field sits in FIELD position of the registry lookup
        // (`<field>=<sys_id>`), so an operator character such as '!' would turn
        // the equality into a different test; accept a plain field name only.
        if (!/^[a-z0-9_]+$/i.test(args.registryConnectionField)) {
          throw new Error(
            `pre-flight [format]: registryConnectionField '${args.registryConnectionField}' is not a field name (letters, digits, underscores)`,
          );
        }
        if (args.connectionAliasName) {
          encodedQueryValue("connectionAliasName", args.connectionAliasName);
        }
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(args.connectionUrl);
        } catch {
          throw new Error(
            `pre-flight [format]: connectionUrl '${args.connectionUrl}' is not a URL`,
          );
        }
        // The HTTP Connection carries the account's OAuth bearer, so it may
        // only target https (this also refuses javascript: and data: URLs).
        if (parsedUrl.protocol !== "https:" || !parsedUrl.host) {
          throw new Error(
            `pre-flight [format]: connectionUrl must be an https URL (got '${parsedUrl.protocol}')`,
          );
        }
        const host = parsedUrl.host;
        const protocol = parsedUrl.protocol.replace(/:$/, "");
        const targetScope = args.sysScope ?? "global";
        const scopeStamp: Record<string, string> = args.sysScope
          ? { sys_scope: args.sysScope, sys_package: args.sysScope }
          : {};
        const ga = context.globalArgs;
        const created: CreatedRecord[] = [];
        const reused: string[] = [];
        const idOf = (row: Record<string, unknown> | undefined) =>
          typeof row?.sys_id === "string" && row.sys_id ? row.sys_id : "";

        let aliasSysId = args.connectionAliasSysId ?? "";
        let aliasMinted = false;
        let credentialSysId = "";
        let connectionSysId = "";
        let registryRowSysId: string | undefined;
        try {
          await withSessionScope(targetScope, ga, context.logger, async () => {
            // 0. Resolve the alias: use an existing one if given, else find or
            //    mint a PER-ORG alias (single connection) so
            //    getConnectionInfo(alias) is deterministic per tenant.
            if (!aliasSysId) {
              const aliasName = args.connectionAliasName ||
                (sanitizeName(args.accountName) + "-alias");
              aliasSysId = idOf(
                await findOne("sys_alias", `id=${aliasName}`, "sys_id", ga),
              );
              if (aliasSysId) {
                reused.push("sys_alias");
              } else {
                aliasSysId = await insertRecord(
                  "sys_alias",
                  {
                    name: aliasName,
                    id: aliasName,
                    type: "connection",
                    connection_type: "http_connection",
                    multiple_connections: "false",
                    ...scopeStamp,
                  },
                  ga,
                  created,
                  aliasName,
                );
                aliasMinted = true;
              }
            }

            // 1. OAuth 2.0 Credential bound to the provider's default profile.
            //    POST to the oauth_2_0_credentials child table so
            //    sys_class_name + classification/type land as oauth_2_0.
            const credName = `${args.accountName} credential`;
            credentialSysId = idOf(
              await findOne(
                "oauth_2_0_credentials",
                `name=${credName}^oauth_entity_profile=${args.oauthEntityProfileSysId}`,
                "sys_id",
                ga,
              ),
            );
            if (credentialSysId) {
              reused.push("oauth_2_0_credentials");
            } else {
              credentialSysId = await insertRecord(
                "oauth_2_0_credentials",
                {
                  name: credName,
                  oauth_entity_profile: args.oauthEntityProfileSysId,
                  type: "oauth_2_0",
                  applies_to: "all",
                  active: "true",
                  ...scopeStamp,
                },
                ga,
                created,
                credName,
              );
            }

            // 2. HTTP Connection bound to the alias + this credential.
            const connName = `${args.accountName} connection`;
            connectionSysId = idOf(
              await findOne(
                "http_connection",
                `name=${connName}^connection_alias=${aliasSysId}`,
                "sys_id",
                ga,
              ),
            );
            if (connectionSysId) {
              reused.push("http_connection");
            } else {
              connectionSysId = await insertRecord(
                "http_connection",
                {
                  name: connName,
                  connection_alias: aliasSysId,
                  credential: credentialSysId,
                  connection_url: args.connectionUrl,
                  host,
                  protocol,
                  mid_selection: "auto_select",
                  order: "100",
                  active: "true",
                  ...scopeStamp,
                },
                ga,
                created,
                connName,
              );
            }

            // 3. (optional) operational-registry row referencing the
            //    connection; the connection reference is its natural key.
            if (args.registryTable) {
              registryRowSysId = idOf(
                await findOne(
                  args.registryTable,
                  `${args.registryConnectionField}=${connectionSysId}`,
                  "sys_id",
                  ga,
                ),
              ) || undefined;
              if (registryRowSysId) {
                reused.push(args.registryTable);
              } else {
                // Scope and identity are the method's to set, never the
                // caller's: strip them from the extra registry fields.
                const regExtras = { ...(args.registryFields ?? {}) };
                for (const k of ["sys_scope", "sys_package", "sys_id"]) {
                  if (k in regExtras) {
                    context.logger.info(
                      "WARNING: registryFields.{field} is ignored; the method sets it",
                      { field: k },
                    );
                    delete regExtras[k];
                  }
                }
                registryRowSysId = await insertRecord(
                  args.registryTable,
                  {
                    ...regExtras,
                    [args.registryConnectionField]: connectionSysId,
                    ...scopeStamp,
                  },
                  ga,
                  created,
                  args.accountName,
                );
              }
            }
          });
        } catch (err) {
          throw withLedger(err, "addOAuthAccount", created);
        }

        const instanceUrl = context.globalArgs.instanceUrl.replace(/\/+$/, "");
        const getTokenUrl =
          `${instanceUrl}/http_connection.do?sys_id=${connectionSysId}`;

        context.logger.info(
          "Added OAuth account {account}: credential={cred}, connection={conn}, registryRow={row}, reused={reused}",
          {
            account: args.accountName,
            cred: credentialSysId,
            conn: connectionSysId,
            row: registryRowSysId ?? null,
            reused,
          },
        );

        const nextSteps = [
          `Open the '${args.accountName} connection' record (${getTokenUrl}) and click 'Get OAuth Token' (Related Links). Complete the browser consent as the account's admin to mint and store the token set.`,
          `Tokens land in oauth_credential (peer = the provider entity). Verify with tableQuery on oauth_credential filtered to this credential.`,
        ];

        const result = {
          instanceUrl: context.globalArgs.instanceUrl,
          accountName: args.accountName,
          credentialSysId,
          connectionSysId,
          aliasSysId,
          aliasMinted,
          reused,
          registryRowSysId,
          getTokenUrl,
          nextSteps,
          capturedAt: new Date().toISOString(),
        };
        const dataHandle = await context.writeResource(
          "oauth-account",
          stableName(`oauth-account-${args.accountName}`, args.accountName),
          result,
        );
        return { dataHandles: [dataHandle] };
      },
    },

    findOrCreateCompany: {
      description:
        "Find a ServiceNow Company (core_company) by exact name, or create it if absent. Returns the company sys_id — the per-customer discriminator used to scope multitenant device/alert/incident data and reports. Idempotent; safe to call every onboarding run. Names containing '^', line breaks or a leading 'javascript:' are refused (they would change the encoded query).",
      arguments: z.object({
        name: z.string().min(1).describe(
          "Company (customer) name to find or create, matched exactly on core_company.name.",
        ),
        outputName: z.string().optional().describe(
          "Fixed name for the produced 'company' resource so a workflow can reference it via data.latest (e.g. 'customer-company'). Defaults to 'company-<sanitized name>'.",
        ),
      }),
      execute: async (
        args: { name: string; outputName?: string },
        context: SnContext,
      ) => {
        context.logger.info("findOrCreateCompany: {name}", {
          name: args.name,
        });
        // Pre-flight [query]: the name goes into an encoded query, where a
        // '^' would add conditions and match another customer's company.
        encodedQueryValue("name", args.name);
        const rows = resultRows<{ sys_id: string; name: string }>(
          await snApi(tablePath("core_company"), context.globalArgs, {
            params: {
              sysparm_query: `name=${args.name}`,
              sysparm_fields: "sys_id,name",
              sysparm_limit: "1",
            },
          }),
          "core_company lookup",
        );

        let companySysId: string;
        let created: boolean;
        if (rows.length > 0 && rows[0].sys_id) {
          companySysId = rows[0].sys_id;
          created = false;
        } else {
          companySysId = await insertRecord(
            "core_company",
            { name: args.name },
            context.globalArgs,
          );
          created = true;
        }

        context.logger.info("{verb} company {name} ({sysId})", {
          verb: created ? "Created" : "Found",
          name: args.name,
          sysId: companySysId,
        });

        const result = {
          companyName: args.name,
          companySysId,
          created,
          capturedAt: new Date().toISOString(),
        };
        const handle = await context.writeResource(
          "company",
          args.outputName
            ? sanitizeName(args.outputName)
            : stableName(`company-${args.name}`, args.name),
          result,
        );
        return { dataHandles: [handle] };
      },
    },

    provisionCustomerReports: {
      description:
        "Fan-out: create a set of sys_report records, each optionally filtered to one customer's company (or org). Pass the report specs; with a company/org the method wraps each filter as scope^filter^scope (clause at both ends), refuses empty terms, and first confirms the scope column exists on each report table (pre-flight [live]), then inserts them all in a single execution (one model-lock — the factory " +
        "pattern, not N separate calls). Two modes: CUSTOMER (company set → every report filtered to it; create in GLOBAL scope by omitting sysScope, so customer-specific artifacts never enter the app source / Store package) and GENERIC (company omitted → reports span every org/connection " +
        "on the instance; pass the app's sysScope so the set ships with the app as its out-of-box reporting). Reusable across spokes: the caller supplies the report set. Pair with provisionCustomerDashboard for the canvas.",
      arguments: z.object({
        company: z.string().optional().describe(
          "core_company sys_id — the per-customer discriminator each report is filtered by (unless a report item sets scopeBy='org'). Omit (or pass empty) for a GENERIC all-orgs set with no customer filter.",
        ),
        org: z.string().optional().describe(
          "Optional organisation registry-row sys_id (a row in your spoke's own registry table), used to scope any report item whose scopeBy='org'.",
        ),
        reportSet: z.array(
          z.object({
            title: z.string(),
            table: z.string(),
            type: z.string(),
            field: z.string().optional(),
            aggregate: z.string().optional(),
            filter: z.string().optional(),
            scopeBy: z.enum(["company", "org"]).optional(),
            fields: z.record(z.string(), z.unknown()).optional().describe(
              "Extra sys_report presentation fields (e.g. {chart_size: 'large'}). Allowlisted columns only (chart, grouping, list and colour settings); anything else, including sys_scope, sys_domain, report_source, roles, user and is_published, is stripped with a WARNING.",
            ),
          }),
        ).min(1).describe(
          "Report specs. Each becomes a sys_report; with a company/org its filter is wrapped as '<scopeField>=<sysId>^<filter>^<scopeField>=<sysId>', and the scope column must exist (active) on the table or an ancestor. Extra sys_report presentation fields go in 'fields' (an allowlist; other keys are stripped). With a company/org set, every item must get a clause, and a filter containing an NQ/EQ operator term, RLQUERY or SUBQUERY, an empty term ('^^' or a trailing '^'), or starting with '^', OR or NQ, is refused. " +
            "A report with the same title, table and final filter that already exists is reused, not duplicated; every copy whose filter is a legacy front-only or end-only form of the same filter is upgraded in place and verified (upgraded: true, upgradedSysIds). Titles may not contain '^'. Pass via --stdin (nested array does not survive --input key=value).",
        ),
        sysScope: z.string().optional().describe(
          "Scoped application sys_id to create the reports IN. Omit for global — the right choice for customer-specific sets, which must never ship with the app.",
        ),
      }),
      execute: async (
        args: {
          company?: string;
          org?: string;
          reportSet: Array<Record<string, unknown>>;
          sysScope?: string;
        },
        context: SnContext,
      ) => {
        context.logger.info(
          "provisionCustomerReports: {count} report(s), company={company}, org={org}",
          {
            count: args.reportSet.length,
            company: args.company ?? null,
            org: args.org ?? null,
          },
        );
        // Pre-flight: discriminators are sys_ids (they wrap every
        // filter), titles go into encoded-query lookups, tables must be names.
        if (args.company) assertSysId("company", args.company);
        if (args.org) assertSysId("org", args.org);
        if (args.sysScope) assertSysId("sysScope", args.sysScope);
        for (const item of args.reportSet) {
          encodedQueryValue("reportSet[].title", String(item.title ?? ""));
          assertTableName(String(item.table ?? ""));
          // Pre-flight [policy]: with a customer discriminator, the scope
          // clause is ANDed onto the filter. '^NQ' (new query) or '^EQ' would
          // start a branch the clause does not cover, so that branch would
          // report on every customer's records.
          const filter = typeof item.filter === "string" ? item.filter : "";
          const customerMode = Boolean(args.company || args.org);
          // Pre-flight [policy]: in customer mode every item must get a scope
          // clause. An item scoped by org with no org (or by company with no
          // company) would otherwise get none and report on every customer.
          if (customerMode) {
            if (item.scopeBy === "org" && !args.org) {
              throw new Error(
                `pre-flight [policy]: reportSet[] item '${item.title}' has scopeBy='org' but no org was given; pass org or drop scopeBy`,
              );
            }
            if (item.scopeBy !== "org" && !args.company) {
              throw new Error(
                `pre-flight [policy]: reportSet[] item '${item.title}' is scoped by company but no company was given; pass company or set scopeBy='org'`,
              );
            }
            // RLQUERY/SUBQUERY open a nested related-list or sub-query block
            // that a scope clause could end up inside; a leading '^', OR or NQ
            // would detach the filter from the leading scope clause.
            if (/RLQUERY|SUBQUERY/i.test(filter)) {
              throw new Error(
                `pre-flight [policy]: reportSet[].filter for '${item.title}' uses RLQUERY/SUBQUERY, which is not allowed with company/org set`,
              );
            }
            if (/^\s*\^/.test(filter) || termIsOrOrNq(filter.split("^")[0])) {
              throw new Error(
                `pre-flight [policy]: reportSet[].filter for '${item.title}' may not start with '^', OR or NQ when company/org is set`,
              );
            }
            // An empty term ('^^' or a trailing '^') is skipped by ServiceNow,
            // which can let the next '^OR' attach to the clause before it.
            if (filter && filter.split("^").some((t) => t.trim() === "")) {
              throw new Error(
                `pre-flight [policy]: reportSet[].filter for '${item.title}' may not contain an empty term ('^^' or a trailing '^') when company/org is set`,
              );
            }
          }
          if (hasHiddenCharacter(filter)) {
            throw new Error(
              `pre-flight [query]: reportSet[].filter for '${item.title}' may not contain control, line-separator or zero-width characters`,
            );
          }
          // A term that starts with 'javascript:' is evaluated server-side as
          // a whole condition ('field=javascript:…' after '=' is unaffected).
          if (filter.split("^").some((t) => /^\s*javascript:/i.test(t))) {
            throw new Error(
              `pre-flight [query]: reportSet[].filter for '${item.title}' may not contain a term starting with 'javascript:'`,
            );
          }
          // Operators are upper case (dev instance: ^nq… is a field, ^NQ is
          // an operator), so lower-case fields such as ^equipment=1 or
          // ^nqx_count>1 pass; upper-case NQ/EQ, mixed case (Nq, eQ) and a
          // bare nq/eq term are refused.
          if (
            customerMode &&
            filter.split("^").slice(1).some((t) => {
              const x = t.trimStart();
              return /^(?:nq|eq)/i.test(x) && !/^(?:nq|eq)[a-z0-9_]/.test(x);
            })
          ) {
            throw new Error(
              `pre-flight [policy]: reportSet[].filter for '${item.title}' contains '^NQ' or '^EQ'; with company/org set that would escape the customer scope clause. Split it into separate reports instead.`,
            );
          }
          if (/[\r\n]/.test(filter)) {
            throw new Error(
              `pre-flight [query]: reportSet[].filter for '${item.title}' may not contain line breaks`,
            );
          }
        }
        // Pre-flight [live]: ServiceNow silently drops a query term on a field
        // the table does not have, so on a table without the scope column the
        // customer clause would vanish and the report would span every
        // customer. Confirm the column exists on each table (or an ancestor)
        // before anything is created.
        if (args.company || args.org) {
          const checked = new Set<string>();
          for (const item of args.reportSet) {
            const column = item.scopeBy === "org" ? "org" : "company";
            const table = String(item.table);
            const key = `${table}.${column}`;
            if (checked.has(key)) continue;
            checked.add(key);
            await assertScopeColumn(table, column, context.globalArgs);
          }
        }
        // Global must be stamped EXPLICITLY: an insert without sys_scope
        // inherits the API session's default scope, which can be the scoped
        // app itself — exactly where customer artifacts must not land.
        const scopeStamp: Record<string, string> = args.sysScope
          ? { sys_scope: args.sysScope, sys_package: args.sysScope }
          : { sys_scope: "global" };
        const reports: Array<
          {
            title: string;
            sysId: string;
            table: string;
            type: string;
            reused: boolean;
            upgraded: boolean;
            upgradedSysIds: string[];
          }
        > = [];
        const created: CreatedRecord[] = [];
        const upgradedLedger: CreatedRecord[] = [];
        const targetScope = args.sysScope || "global";

        try {
          await withSessionScope(
            args.sysScope || "global",
            context.globalArgs,
            context.logger,
            async () => {
              for (const item of args.reportSet) {
                const scopeBy = (item.scopeBy as string) === "org"
                  ? "org"
                  : "company";
                const scopeVal = scopeBy === "org"
                  ? (args.org ?? "")
                  : (args.company ?? "");
                const base = (item.filter as string) || "";
                // Generic mode: no discriminator value -> no scope clause.
                // Customer mode wraps the filter as scope^filter^scope. A
                // prepended clause alone is NOT enough: dev-instance counts on
                // sys_user (2026-12-14) gave active=false -> 1 but
                // active=false^ORDERBYname^ORactive=true -> 637 (and the same
                // with GROUPBY), so an OR after a non-condition term binds to
                // the clause before it. The trailing clause closes that:
                // active=false^ORDERBYname^ORactive=true^active=false -> 1,
                // ORDERBYname^ORactive=true^active=false -> 0, and
                // active=true^ORactive=false^active=false -> 1. A trailing
                // clause alone does not hold against NQ
                // (active=true^NQactive=true^active=false -> 636), so NQ/EQ
                // stay refused; and with a clause at BOTH ends, even an NQ
                // that slipped through would leave every branch scoped
                // (scope^a and b^scope). JOIN does not absorb the trailing
                // clause, so it stays allowed:
                // active=false^ORDERBYname^ORactive=true^JOINsys_user.sys_id=sys_id!active=true^active=false -> 1,
                // active=false^JOINsys_user.sys_id=sys_id!active=true^ORactive=true^active=false -> 1,
                // active=true^JOINsys_user.sys_id=sys_id!active=true -> 636.
                const clause = `${scopeBy}=${scopeVal}`;
                const filter = scopeVal
                  ? (base ? `${clause}^${base}^${clause}` : clause)
                  : base;
                const title = String(item.title);
                const table = String(item.table);

                // Reuse an identical report (same title, table and final
                // filter) so a rerun never duplicates. The filter itself
                // contains '^', so it is compared here, not in the query.
                const candidates = resultRows<
                  {
                    sys_id: string;
                    filter: string;
                    sys_scope?: string | { value?: string };
                  }
                >(
                  await snApi(tablePath("sys_report"), context.globalArgs, {
                    params: {
                      sysparm_query: `title=${title}^table=${table}`,
                      sysparm_fields: "sys_id,filter,sys_scope",
                      sysparm_exclude_reference_link: "true",
                      sysparm_limit: String(REPORT_REUSE_LOOKUP_LIMIT),
                    },
                  }),
                  "sys_report lookup",
                );
                // The exact wrapped filter is reused as is. Reports from
                // earlier releases carry the clause at one end only, and
                // neither form can be trusted: a trailing clause holds against
                // OR (active=true^ORactive=false^active=false -> 1) but NOT
                // against an NQ inside the filter
                // (active=true^NQactive=true^active=false -> 636), and a
                // front-only clause leaks after a sort (see above). A report
                // whose filter is exactly a legacy form of THIS filter is
                // upgraded in place (PATCH filter), so it keeps its sys_id and
                // any dashboard bindings instead of being duplicated.
                // Only reports in the scope this method writes to are
                // candidates, so a report another app owns is never touched.
                const inTargetScope = (r: (typeof candidates)[number]) => {
                  const sc = typeof r.sys_scope === "object"
                    ? r.sys_scope?.value
                    : r.sys_scope;
                  return sc === undefined || sc === "" || sc === targetScope;
                };
                const exact = candidates.find((r) =>
                  r.sys_id && (r.filter ?? "") === filter && inTargetScope(r)
                );
                const legacyForms = scopeVal && base
                  ? [`${clause}^${base}`, `${base}^${clause}`]
                  : [];
                // Every legacy copy is upgraded, even when a wrapped report
                // already exists: an unupgraded copy could still leak.
                const legacies = candidates.filter((r) =>
                  r.sys_id && legacyForms.includes(r.filter ?? "") &&
                  inTargetScope(r)
                );
                for (const l of legacies) {
                  assertSysId("sys_report sys_id", l.sys_id);
                }
                const legacy = legacies[0];
                const existing = exact ?? legacy;
                if (
                  !existing &&
                  candidates.length >= REPORT_REUSE_LOOKUP_LIMIT
                ) {
                  throw new Error(
                    `pre-flight [live]: ${candidates.length}+ sys_report rows titled '${title}' on ${table}; cannot verify reuse, so refusing to add another. Clean them up or use a distinct title.`,
                  );
                }

                const upgradedSysIds: string[] = [];
                for (const l of legacies) {
                  context.logger.info(
                    "WARNING: upgrading legacy report {title} ({sysId}) on {table} in place: filter {from} -> {to}",
                    {
                      title,
                      sysId: l.sys_id,
                      table,
                      from: l.filter,
                      to: filter,
                    },
                  );
                  await upgradeReportFilter(
                    l.sys_id,
                    filter,
                    context.globalArgs,
                  );
                  upgradedSysIds.push(l.sys_id);
                  upgradedLedger.push({ table: "sys_report", sysId: l.sys_id });
                }
                const copies = (exact ? 1 : 0) + legacies.length;
                if (copies > 1) {
                  context.logger.info(
                    "WARNING: {n} sys_report rows titled {title} on {table} now share the wrapped filter; keep one (bind dashboards by reportSysId) and delete the others",
                    { n: copies, title, table },
                  );
                }

                let sysId: string;
                if (exact) {
                  sysId = exact.sys_id;
                } else if (legacy) {
                  sysId = legacy.sys_id;
                } else if (existing) {
                  sysId = existing.sys_id;
                } else {
                  // Explicit field map: caller extras first, minus the keys the
                  // method owns, then the method's fields, then the scope stamp
                  // last so nothing can override it.
                  const extras = item.fields && typeof item.fields === "object"
                    ? { ...(item.fields as Record<string, unknown>) }
                    : {};
                  for (const k of Object.keys(extras)) {
                    if (REPORT_ALLOWED_FIELDS.has(k)) continue;
                    const owned = (REPORT_RESERVED_FIELDS as readonly string[])
                      .includes(k);
                    context.logger.info(
                      "WARNING: reportSet[].fields.{field} is ignored for {title}; {reason}",
                      {
                        field: k,
                        title,
                        reason: owned
                          ? "the method sets it"
                          : "not an allowed presentation column",
                      },
                    );
                    delete extras[k];
                  }
                  const body: Record<string, unknown> = {
                    ...extras,
                    title,
                    table,
                  };
                  for (const k of ["type", "field", "aggregate"] as const) {
                    if (item[k] !== undefined) body[k] = item[k];
                  }
                  body.filter = filter;
                  Object.assign(body, scopeStamp);
                  sysId = await insertRecord(
                    "sys_report",
                    body,
                    context.globalArgs,
                    created,
                    title,
                  );
                }

                reports.push({
                  title,
                  sysId,
                  table,
                  type: (item.type as string) || "",
                  reused: existing !== undefined,
                  upgraded: upgradedSysIds.length > 0,
                  upgradedSysIds,
                });
              }
            },
          );
        } catch (err) {
          throw withLedger(
            err,
            "provisionCustomerReports",
            created,
            upgradedLedger,
          );
        }

        context.logger.info(
          "Provisioned {n} reports ({reused} reused, {upgraded} upgraded in place), company={company}",
          {
            n: reports.length,
            reused: reports.filter((r) => r.reused).length,
            upgraded: reports.filter((r) => r.upgraded).length,
            company: args.company ?? null,
          },
        );

        const result = {
          company: args.company,
          org: args.org,
          reports,
          capturedAt: new Date().toISOString(),
        };
        const handle = await context.writeResource(
          "report-set",
          stableName(
            `report-set-${args.company || "all-orgs"}`,
            JSON.stringify({
              company: args.company ?? "",
              org: args.org ?? "",
              sysScope: args.sysScope ?? "",
              titles: args.reportSet.map((i) => String(i.title)).sort(),
            }),
          ),
          result,
        );
        return { dataHandles: [handle] };
      },
    },

    provisionCustomerDashboard: {
      description:
        "Fan-out: assemble a complete responsive dashboard (Platform Analytics canvas) from already-provisioned sys_report records, in one execution. The canvas IS Table-API-buildable — the anatomy is pa_dashboards → per tab a sys_portal_page + sys_grid_canvas + pa_tabs + " +
        "pa_m2m_dashboard_tabs, and per widget a sys_portal row + RenderReport sys_portal_preferences + a positioned sys_grid_canvas_pane (12-unit-wide grid; single scores ~h=8, charts ~h=14, lists ~h=16). Widgets reference reports by exact title (pair with provisionCustomerReports and " +
        "pass the same title prefix) or directly by sys_id. Inserting pa_dashboards auto-spawns an empty 'New Tab 1' chain — this method deletes it. Pre-flight: a dashboard with the same name must not already exist (the method refuses rather than building a duplicate; remove the old one with tableDeleteMany), report titles may not contain '^', and report sys_ids must be 32 hex characters. If a step fails midway, the error lists every record already created, ready for tableDeleteMany. Pass tabs via --stdin (nested arrays do not survive --input key=value).",
      arguments: z.object({
        dashboardName: z.string().min(1).describe(
          "Display name of the pa_dashboards record, e.g. 'Example Fleet Operations'.",
        ),
        tabs: z.array(
          z.object({
            name: z.string().describe("Tab display name"),
            view: z.string().optional().describe(
              "Portal-page view slug; derived from dashboard name + tab name when omitted (view slugs are unique instance-wide — a bare tab-name slug collides across dashboards).",
            ),
            widgets: z.array(
              z.object({
                reportTitle: z.string().optional().describe(
                  "Exact sys_report title to render (resolved to sys_id + type at run time).",
                ),
                reportSysId: z.string().optional().describe(
                  "sys_report sys_id — skips title resolution. reportType should accompany it.",
                ),
                reportType: z.string().optional().describe(
                  "Report type (pie/bar/line/single_score/list) — required with reportSysId, ignored with reportTitle.",
                ),
                x: z.coerce.number().int().min(0).max(11),
                y: z.coerce.number().int().min(0),
                w: z.coerce.number().int().min(1).max(12),
                h: z.coerce.number().int().min(1),
              }),
            ).min(1),
          }),
        ).min(1),
        sysScope: z.string().optional().describe(
          "Scoped application sys_id for the dashboard/tab/pane records. Omit for global.",
        ),
      }),
      execute: async (
        args: {
          dashboardName: string;
          tabs: Array<{
            name: string;
            view?: string;
            widgets: Array<{
              reportTitle?: string;
              reportSysId?: string;
              reportType?: string;
              x: number;
              y: number;
              w: number;
              h: number;
            }>;
          }>;
          sysScope?: string;
        },
        context: SnContext,
      ) => {
        context.logger.info(
          "provisionCustomerDashboard: {name} with {tabs} tab(s)",
          { name: args.dashboardName, tabs: args.tabs.length },
        );
        // Pre-flight [query]/[format]: everything interpolated into an
        // encoded query, and every caller-supplied sys_id.
        encodedQueryValue("dashboardName", args.dashboardName);
        if (args.sysScope) assertSysId("sysScope", args.sysScope);
        for (const tab of args.tabs) {
          // Checked here, before any record exists, so a bad view can never
          // leave a half-built dashboard behind.
          if (tab.view !== undefined && !/^[a-z0-9_]+$/i.test(tab.view)) {
            throw new Error(
              `pre-flight [format]: tabs[].view '${tab.view}' must be a slug (letters, digits, underscores)`,
            );
          }
          for (const w of tab.widgets) {
            if (w.reportTitle && !w.reportSysId) {
              encodedQueryValue("reportTitle", w.reportTitle);
            }
            if (w.reportSysId) assertSysId("reportSysId", w.reportSysId);
          }
        }
        // Same explicit-global rule as provisionCustomerReports: no stamp
        // means the session's default scope, which can be the app itself.
        const scopeStamp: Record<string, string> = args.sysScope
          ? { sys_scope: args.sysScope, sys_package: args.sysScope }
          : { sys_scope: "global" };
        const created: CreatedRecord[] = [];
        const post = (table: string, fields: Record<string, unknown>) =>
          insertRecord(table, fields, context.globalArgs, created);

        // Resolve widget report titles -> { sysId, type } in one pass.
        const titles = new Set<string>();
        for (const tab of args.tabs) {
          for (const w of tab.widgets) {
            if (!w.reportSysId && w.reportTitle) titles.add(w.reportTitle);
            if (!w.reportSysId && !w.reportTitle) {
              throw new Error(
                `tab '${tab.name}': widget needs reportTitle or reportSysId`,
              );
            }
          }
        }
        const byTitle = new Map<string, { sysId: string; type: string }>();
        for (const title of titles) {
          // Fetch two rows: titles are not unique, and binding an arbitrary
          // match could put another customer's report on this dashboard.
          const matches = resultRows<Record<string, unknown>>(
            await snApi(tablePath("sys_report"), context.globalArgs, {
              params: {
                sysparm_query: `title=${title}`,
                sysparm_fields: "sys_id,type,title",
                sysparm_limit: "2",
              },
            }),
            "sys_report lookup",
          );
          const found = matches[0];
          if (typeof found?.sys_id !== "string" || !found.sys_id) {
            throw new Error(
              `pre-flight [live]: no sys_report with exact title '${title}' — provision reports first`,
            );
          }
          if (matches.length > 1) {
            throw new Error(
              `pre-flight [live]: more than one sys_report has the title '${title}'; pass that widget's reportSysId instead of reportTitle`,
            );
          }
          byTitle.set(title, {
            sysId: found.sys_id,
            type: String(found.type ?? ""),
          });
        }

        // Pre-flight [live]: refuse to build a second dashboard of this name.
        const existingDash = await findOne(
          "pa_dashboards",
          `name=${args.dashboardName}`,
          "sys_id",
          context.globalArgs,
        );
        if (typeof existingDash?.sys_id === "string" && existingDash.sys_id) {
          throw new Error(
            `pre-flight [live]: a dashboard named '${args.dashboardName}' already exists (pa_dashboards ${existingDash.sys_id}); remove it or choose another name`,
          );
        }

        let dashboardSysId = "";
        let autoTabDeleted = false;
        const tabsOut: Array<{
          name: string;
          tabSysId: string;
          pageSysId: string;
          canvasSysId: string;
          widgets: Array<{
            title: string;
            reportSysId: string;
            widgetSysId: string;
            paneSysId: string;
          }>;
        }> = [];

        try {
          await withSessionScope(
            args.sysScope || "global",
            context.globalArgs,
            context.logger,
            async () => {
              dashboardSysId = await post("pa_dashboards", {
                name: args.dashboardName,
                ...scopeStamp,
              });

              // The insert auto-spawns an empty "New Tab 1" chain; remove it before
              // building real tabs so tab order starts clean.
              const autoM2m = resultRows<
                Record<string, { value: string } | string>
              >(
                await snApi(
                  tablePath("pa_m2m_dashboard_tabs"),
                  context.globalArgs,
                  {
                    params: {
                      sysparm_query: `dashboard=${dashboardSysId}`,
                      sysparm_fields: "sys_id,tab,tab.page,tab.canvas_page",
                      sysparm_limit: "5",
                    },
                  },
                ),
                "auto-spawned dashboard tab",
              );
              // Reference fields (incl. dot-walked ones) arrive as {value, link}.
              const refVal = (
                v: { value: string } | string | undefined,
              ): string =>
                typeof v === "object" && v !== null ? v.value : (v ?? "");
              for (const row of autoM2m) {
                const chain: Array<[string, string]> = [
                  ["pa_m2m_dashboard_tabs", refVal(row.sys_id)],
                  ["pa_tabs", refVal(row.tab)],
                  ["sys_grid_canvas", refVal(row["tab.canvas_page"])],
                  ["sys_portal_page", refVal(row["tab.page"])],
                ];
                for (const [table, sysId] of chain) {
                  if (!sysId) continue;
                  try {
                    await snApi(tablePath(table, sysId), context.globalArgs, {
                      method: "DELETE",
                    });
                  } catch (e) {
                    // Cleanup of the auto-spawned tab is best-effort — a 404 here
                    // must not abort the dashboard build.
                    context.logger.info(
                      "WARNING: auto-tab cleanup failed for {table} {sysId}: {err}",
                      { table, sysId, err: errMessage(e) },
                    );
                  }
                }
                autoTabDeleted = true;
              }

              // View slugs must be unique across ALL portal pages on the instance
              // ("Prevent duplicate homepage view" aborts the insert otherwise), so
              // the derived slug is namespaced by dashboard name, not tab name alone.
              const dashSlug = args.dashboardName.toLowerCase()
                .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
              for (let order = 0; order < args.tabs.length; order++) {
                const tab = args.tabs[order];
                const view = tab.view ||
                  `${dashSlug}_${
                    tab.name.toLowerCase().replace(/[^a-z0-9]+/g, "_")
                  }`;
                const pageSysId = await post("sys_portal_page", {
                  title: tab.name,
                  view,
                  selectable: "false",
                  ...scopeStamp,
                });
                const canvasSysId = await post("sys_grid_canvas", {
                  name: tab.name,
                  legacy_page: pageSysId,
                  ...scopeStamp,
                });
                const tabSysId = await post("pa_tabs", {
                  name: tab.name,
                  page: pageSysId,
                  canvas_page: canvasSysId,
                  ...scopeStamp,
                });
                await post("pa_m2m_dashboard_tabs", {
                  dashboard: dashboardSysId,
                  tab: tabSysId,
                  order: String(order + 1),
                  home: order === 0 ? "true" : "false",
                  ...scopeStamp,
                });

                const widgetsOut: Array<{
                  title: string;
                  reportSysId: string;
                  widgetSysId: string;
                  paneSysId: string;
                }> = [];
                for (const w of tab.widgets) {
                  const resolved = w.reportSysId
                    ? { sysId: w.reportSysId, type: w.reportType || "" }
                    : byTitle.get(w.reportTitle!)!;
                  const title = w.reportTitle || w.reportSysId || "";
                  const widgetSysId = await post("sys_portal", {
                    page: pageSysId,
                    summary: title,
                  });
                  const prefs: Array<[string, string]> = [
                    ["renderer", "com.glide.ui.portal.RenderReport"],
                    ["sys_id", resolved.sysId],
                    ["report_type", resolved.type],
                    ["title", title],
                    ["can_subscribe", "true"],
                    ["can_real_time", "true"],
                    ["is_realtime_supported", "true"],
                    ["help_text_window", "report_widget_description"],
                  ];
                  for (const [name, value] of prefs) {
                    await post("sys_portal_preferences", {
                      portal_section: widgetSysId,
                      name,
                      value,
                    });
                  }
                  const paneSysId = await post("sys_grid_canvas_pane", {
                    grid_canvas: canvasSysId,
                    portal_widget: widgetSysId,
                    posx: String(w.x),
                    posy: String(w.y),
                    width: String(w.w),
                    height: String(w.h),
                    ...scopeStamp,
                  });
                  widgetsOut.push({
                    title,
                    reportSysId: resolved.sysId,
                    widgetSysId,
                    paneSysId,
                  });
                }
                tabsOut.push({
                  name: tab.name,
                  tabSysId,
                  pageSysId,
                  canvasSysId,
                  widgets: widgetsOut,
                });
              }
            },
          );
        } catch (err) {
          throw withLedger(err, "provisionCustomerDashboard", created);
        }

        const result = {
          dashboardName: args.dashboardName,
          dashboardSysId,
          url: `${
            context.globalArgs.instanceUrl.replace(/\/$/, "")
          }/$pa_dashboard.do?sysparm_dashboard=${dashboardSysId}`,
          tabs: tabsOut,
          autoTabDeleted,
          capturedAt: new Date().toISOString(),
        };
        context.logger.info(
          "Provisioned dashboard '{name}' ({id}): {tabs} tabs, {widgets} widgets",
          {
            name: args.dashboardName,
            id: dashboardSysId,
            tabs: tabsOut.length,
            widgets: tabsOut.reduce((s, t) => s + t.widgets.length, 0),
          },
        );
        const handle = await context.writeResource(
          "dashboard-canvas",
          stableName(`dashboard-${args.dashboardName}`, args.dashboardName),
          result,
        );
        return { dataHandles: [handle] };
      },
    },

    commitAppSource: {
      description:
        "Commit a scoped application's outgoing source-control changes to its linked git remote, server-side, and wait for completion. " +
        "Wraps sn_vcs.AppSourceControl.commitOutgoingChanges() (the engine ServiceNow Studio's 'Commit Changes' calls) via a small commit endpoint the app exposes, then polls sys_execution_tracker until the commit+push finishes. " +
        "This lets a deploy pipeline commit and push the ServiceNow app without a Studio click. The app must expose the commit endpoint as a dev-only Scripted REST op; remove it before Store certification. The source-commit record is always written; " +
        "the method then FAILS if the tracker ends in any state other than 2 (success) or does not finish within pollSeconds.",
      arguments: z.object({
        commitEndpoint: z.string().min(1).describe(
          "Path of the app's commit Scripted REST op (POST), e.g. '/api/x_example_app/source/commit-source'. It runs sn_vcs.AppSourceControl.commitOutgoingChanges(...).start() and returns { trackerId }.",
        ),
        commitMessage: z.string().min(1).describe(
          "Commit message for the source-control commit.",
        ),
        appSysId: z.string().optional().describe(
          "sys_app sys_id to commit; forwarded to the endpoint (falls back to the endpoint's own application if omitted).",
        ),
        pollSeconds: z.coerce.number().int().positive().optional().default(120)
          .describe(
            "Max seconds to poll sys_execution_tracker for completion (state=2 success; 3/4 = cancelled/failed).",
          ),
      }),
      execute: async (
        args: {
          commitEndpoint: string;
          commitMessage: string;
          appSysId?: string;
          pollSeconds: number;
        },
        context: SnContext,
      ) => {
        context.logger.info(
          "commitAppSource: {endpoint} app={app} poll={poll}s",
          {
            endpoint: args.commitEndpoint,
            app: args.appSysId ?? null,
            poll: args.pollSeconds,
          },
        );
        if (!args.commitEndpoint.startsWith("/api/")) {
          throw new Error(
            "pre-flight [format]: commitEndpoint must be an instance path starting with /api/",
          );
        }
        if (args.appSysId) assertSysId("appSysId", args.appSysId);
        const start = await snApi(
          args.commitEndpoint,
          context.globalArgs,
          {
            method: "POST",
            body: {
              commitMessage: args.commitMessage,
              appSysId: args.appSysId,
            },
          },
        ) as { result?: { trackerId?: unknown }; trackerId?: unknown } | null;
        const rawTracker = start?.result?.trackerId ?? start?.trackerId;
        const trackerId = typeof rawTracker === "string" ? rawTracker : "";
        if (!trackerId) {
          throw new Error(
            "commit endpoint did not return a trackerId (check the Scripted REST op response)",
          );
        }
        assertSysId("trackerId", trackerId);

        // Poll a bounded number of times rather than against the wall clock,
        // so the wait is deterministic: one read every POLL_INTERVAL_MS.
        const POLL_INTERVAL_MS = 2000;
        const attempts = Math.max(
          1,
          Math.ceil(args.pollSeconds * 1000 / POLL_INTERVAL_MS),
        );
        let state = "";
        let message = "";
        let finished = false;
        for (let i = 0; i < attempts; i++) {
          const t = resultRecord(
            await snApi(
              tablePath("sys_execution_tracker", trackerId),
              context.globalArgs,
              { params: { sysparm_fields: "state,message,percent_complete" } },
            ),
            `sys_execution_tracker ${trackerId}`,
          );
          state = String(t.state ?? "");
          message = String(t.message ?? "");
          if (state === "2" || state === "3" || state === "4") {
            finished = true;
            break;
          }
          if (i < attempts - 1) await clientTiming.sleep(POLL_INTERVAL_MS);
        }
        const success = state === "2";

        context.logger.info(
          "App source commit finished={finished} success={success}: tracker={tracker}, state={state}",
          { finished, success, tracker: trackerId, state },
        );

        const result = {
          appSysId: args.appSysId,
          commitMessage: args.commitMessage,
          trackerId,
          state,
          success,
          message,
          capturedAt: new Date().toISOString(),
        };
        // Recorded either way, so a failed commit leaves its diagnostics.
        const handle = await context.writeResource(
          "source-commit",
          sanitizeName(`source-commit-${trackerId.slice(-12)}`),
          result,
        );
        if (!finished) {
          throw new Error(
            `App source commit did not finish within ${args.pollSeconds}s: tracker ${trackerId} still in state '${state}' (${message})`,
          );
        }
        if (!success) {
          throw new Error(
            `App source commit failed: tracker ${trackerId} ended in state '${state}' (${
              state === "3" ? "cancelled" : "failed"
            }): ${message}`,
          );
        }
        return { dataHandles: [handle] };
      },
    },
  },
};

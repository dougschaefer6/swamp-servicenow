# @dougschaefer/servicenow

This swamp extension works with a ServiceNow instance over its REST API. It
authenticates with OAuth 2.0 client_credentials, caches the access token within
the executing process, and provides typed methods covering generic Table API
CRUD (including a batch delete), the Aggregate API for analysis, Attachment API
file transfer, a passthrough REST call for everything else, and provisioning
helpers for integration spokes (OAuth provider and account wiring, company
lookup, per-customer reports and dashboards, and a server-side app source
commit). I designed it as the foundation for ServiceNow spoke development,
administrative tasks, and ad-hoc data operations driven from swamp workflows.

## Safety and resilience

Because most of these methods write to a live instance, the model checks its
inputs before it sends anything, bounds every request in time, retries only
where a retry cannot duplicate a record, and leaves provisioning runs in a state
you can rerun or tear down.

**Pre-flight checks.** Write and delete methods validate before they touch the
instance, and their errors are labelled: `pre-flight [format]` (a sys_id that is
not 32 hex characters, a malformed table name, a non-https URL),
`pre-flight [query]` (a value bound for an encoded query that contains `^`, a
line break, a control, line-separator or zero-width character, a leading
`javascript:`, or is blank or `NULL`), `pre-flight [live]` (the target record
does not exist, a dashboard of that name already does, or a widget's report
title matches more than one report) and `pre-flight [policy]` (deleting from a
`sys_*` table without `allowSystemTables=true`, a `restCall` DELETE without
`confirmDelete=true`, a customer-scoped report filter containing `^NQ` or `^EQ`,
or an `instanceUrl` that is not https). The labels are message prefixes, not
separately skippable checks.

**Timeouts.** Every request has a deadline: `timeoutMs` (global argument,
default 60000 ms), and five times that for attachment transfers. A stalled
instance fails the step with "timed out" instead of holding the model lock, and
a 2xx answer that is not JSON (typically a hibernating developer instance or an
SSO page) fails with a descriptive error.

**Retries.** GET, HEAD, PUT and DELETE requests are retried up to three times on
429 and 5xx, waiting for `Retry-After` when the server sends it (else 1 s, 2 s,
4 s; capped at 30 s). POST and PATCH are sent exactly once, since a retry could
create a second record.

**Idempotent provisioning.** The provisioning methods look records up by name
before creating them and reuse what they find, so a rerun after a partial
failure does not duplicate. If a step fails midway, the error lists every record
the run had already created as a JSON array you can pass straight to
`tableDeleteMany`.

**Session scope.** Some provisioning methods temporarily switch the bound user's
`apps.current_app` preference, because the Table API ignores `sys_scope` in
payloads on metadata tables. The original value is restored afterwards, even on
failure. The preference belongs to the user, so do not run scope-sensitive
provisioning concurrently under one bound user; if another session changed the
preference meanwhile, it is left alone and a `WARNING:` line is logged.

## Models

The extension ships a single model type, which carries every method described
below.

| Type                                | Description                                                                                                             |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `@dougschaefer/servicenow-instance` | Instance-level operations: identity, table CRUD, aggregates, attachments, generic REST, and OAuth provider provisioning |

## Installation

The extension installs from the swamp registry with a single pull.

```bash
swamp extension pull @dougschaefer/servicenow
```

## Authentication

The model uses OAuth 2.0 **client_credentials** grant against
`{instanceUrl}/oauth_token.do`. On the ServiceNow side this requires:

1. The platform property
   `glide.oauth.inbound.client.credential.grant_type.enabled` set to **true**.
   This property is not present by default, so create it as a `true | false`
   system property if it does not exist.
2. An OAuth Application Registry record (or a "Machine Identity" / inbound
   integration in newer releases) configured for client_credentials grant.
3. The Application Registry must be bound to a user record. The token
   impersonates that user, inheriting their roles and ACLs. For administrative
   work, bind to System Administrator (`admin`).

The standard scope value is `useraccount`.

## Configuration

I recommend keeping the instance URL and the client credentials in a vault and
wiring them into the model's global arguments, as in this definition:

```yaml
type: "@dougschaefer/servicenow-instance"
name: my-instance
globalArguments:
  instanceUrl: ${{ vault.get(servicenow, instance-url) }}
  clientId: ${{ vault.get(servicenow, client-id) }}
  clientSecret: ${{ vault.get(servicenow, client-secret) }}
  scope: useraccount
  timeoutMs: 60000 # optional; per-request deadline
attributes: {}
```

## Methods

Each method below has a short description of what it reads or writes, the
resources it stores, and an example invocation against an instance named
`my-instance`. The Table, Aggregate and REST methods come first, then the
Attachment API methods, and last the provisioning helpers for integration
spokes.

### `lookup`

Verifies credentials, captures instance metadata (release, build, scope prefix),
and identifies the user the token impersonates. Run first to confirm
connectivity. Writes an `instance-info` resource.

```bash
swamp model method run my-instance lookup --json
```

### `tableQuery`

This is a generic Table API list with a `sysparm_query` filter. It returns each
row as a `record` resource, plus one `query-summary` resource that records how
many rows came back, the table total from `X-Total-Count`, the number of pages
fetched, and whether more rows remain (`truncated`, `nextOffset`).

```bash
swamp model method run my-instance tableQuery \
  --input table=incident \
  --input query="active=true^state=1" \
  --input fields="number,short_description,priority,assigned_to" \
  --input limit=50 --json
```

| Argument               | Maps to                          | Notes                                                                   |
| ---------------------- | -------------------------------- | ----------------------------------------------------------------------- |
| `limit`                | `sysparm_limit`                  | Rows per request (default 100).                                         |
| `offset`               | `sysparm_offset`                 | Starting row (default 0).                                               |
| `displayValue`         | `sysparm_display_value`          | `false` (default), `true`, or `all`.                                    |
| `excludeReferenceLink` | `sysparm_exclude_reference_link` | Return reference fields as bare sys_ids instead of `{link, value}`.     |
| `noCount`              | `sysparm_no_count`               | Skip the `count(*)` on large tables; `totalCount` is then `null`.       |
| `queryNoDomain`        | `sysparm_query_no_domain`        | Cross-domain read; needs admin or the `query_no_domain_table_api` role. |
| `paginate`             | (client side)                    | Follow `Link: rel="next"` page by page until the set ends.              |
| `maxRecords`           | (client side)                    | Cap on rows when `paginate=true` (default 1000, max 50000).             |

To pull a whole result set, set `paginate=true`. I follow the `Link` header's
`rel="next"` URL; when the header is absent, a full page means there may be more
and I advance the offset by the rows received. The run stops at the end of the
set or at `maxRecords`, whichever comes first.

```bash
swamp model method run my-instance tableQuery \
  --input table=cmdb_ci \
  --input fields="name,sys_class_name" \
  --input limit=500 --input paginate=true --input maxRecords=5000 \
  --input excludeReferenceLink=true --json
```

### `tableGet`

`tableGet` reads a single record by sys_id.

```bash
swamp model method run my-instance tableGet \
  --input table=sys_user \
  --input sysId=6816f79cc0a8016401c5a33be04be441 --json
```

### `tableCreate` / `tableUpdate` / `tableDelete`

Insert, update (PATCH semantics, so only provided fields change), and delete by
sys_id. `tableUpdate` and `tableDelete` require a 32-hex sys_id and look the
record up first; `tableUpdate` fails if it does not exist, while `tableDelete`
treats an already-absent record (404) as success. Deleting from a `sys_*` table
needs `allowSystemTables=true`.

```bash
swamp model method run my-instance tableCreate \
  --input table=incident \
  --input fields='{"short_description":"Test from swamp","urgency":"3"}' --json
```

### `tableDeleteMany`

Deletes a batch of `{table, sysId, label?}` records in one execution, in order.
Every record is checked (sys_id format, table name, `sys_*` policy) before the
first delete, records already gone are reported as `absent`, and the outcome is
written to a `delete-batch` instance (one name, versioned per run). The
provisioning methods' records live in `sys_*` tables, so tearing them down needs
`allowSystemTables=true`. Pass records via `--stdin`.

```bash
echo '{"records":[{"table":"sys_report","sysId":"<sys_id>"}],"allowSystemTables":true}' |
  swamp model method run my-instance tableDeleteMany --stdin --json
```

### `tableAggregate`

Aggregate API for count, sum, avg, min, max, and group_by; use this for data
analysis without pulling full record sets. The result is written under a name
derived from the table and a hash of the query parameters, so rerunning the same
aggregate versions one instance and a different query gets its own.

```bash
swamp model method run my-instance tableAggregate \
  --input table=incident \
  --input query="active=true" \
  --input groupBy=priority --json
```

| Argument                                              | Maps to                     | Notes                                                                     |
| ----------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------- |
| `count`                                               | `sysparm_count`             | Default `true`.                                                           |
| `avgFields` / `sumFields` / `minFields` / `maxFields` | `sysparm_avg_fields` (etc.) | Comma-separated numeric fields.                                           |
| `groupBy`                                             | `sysparm_group_by`          | Comma-separated string or a list.                                         |
| `having`                                              | `sysparm_having`            | `aggregate^field^operator^value`, comma-separated for several conditions. |
| `orderBy`                                             | `sysparm_order_by`          | A field or `AGGREGATE^field`; append `^DESC` for descending.              |
| `displayValue`                                        | `sysparm_display_value`     | `true` shows reference and choice group-by values by name.                |

ServiceNow performs no aggregation when neither `sysparm_count` nor a
`sysparm_<aggregate>_fields` parameter is sent, so I refuse `count=false` with
no `*Fields` argument instead of returning an empty result.

```bash
# Callers with more than eight incidents, busiest first, by name
swamp model method run my-instance tableAggregate \
  --input table=incident \
  --input groupBy=caller_id --input displayValue=true \
  --input 'having=count^caller_id^>^8' --input 'orderBy=COUNT^DESC' --json
```

### `restCall`

This is a passthrough REST call for endpoints outside the Table API (Scripted
REST APIs, Import API, application-specific endpoints). The real HTTP status is
recorded. A DELETE needs `confirmDelete=true`. The response is written under a
name derived from the method, path and a hash of the query parameters.

```bash
swamp model method run my-instance restCall \
  --input path=/api/sn_chg_rest/change \
  --input method=GET --json
```

### `attachmentList`

Lists attachment metadata (`sys_attachment`) through the Attachment API, which
every instance has by default with no plugin to activate. The `tableName` and
`tableSysId` filters, plus any extra `query`, are ANDed into one
`sysparm_query`. Each row is written as an `attachment` resource holding the
file name, content type, size and parent record. To keep the list inside the
table and record you asked for, `tableName` must be a plain table name,
`tableSysId` a 32-hex sys_id, and `query` may not start with `^`. The composed
query (scope clauses joined to `query`) is then checked term by term: no empty
term (`^^`), no term starting with the upper-case `OR` or `NQ` operator (an
`ORDERBY…` sort and lower-case field names such as `order` are fine; see
"Encoded-query guards" below), no term starting with `javascript:`, and no line
breaks, control, line-separator or zero-width characters. A `query-summary`
named `attachment-list-<hash of the composed query>` records how many rows came
back and sets `truncated` (with `nextOffset`) when a full page suggests more
rows remain; rerun with that offset to continue.

```bash
swamp model method run my-instance attachmentList \
  --input tableName=incident \
  --input tableSysId=<incident sys_id> --json
```

### `attachmentDownload`

Fetches one attachment's bytes from `GET /api/now/attachment/{sys_id}/file` and
stores them as an `attachment-file` data artifact named
`attachment-file-<last 12 of sys_id>`, so it never overwrites the
`attachment-<last 12>` metadata record that `attachmentList` and
`attachmentUpload` write. The artifact is tagged with the sys_id, file name and
parent record taken from the response's `X-Attachment-Metadata` header.
Downloads are capped by `maxBytes` (25 MiB by default, at most 250 MiB). An
oversized file fails without anything being written.

```bash
swamp model method run my-instance attachmentDownload \
  --input sysId=<attachment sys_id> --json
```

### `attachmentUpload`

Attaches a file to a record with `POST /api/now/attachment/file`, sending the
raw bytes as the body. Supply exactly one of `filePath` or `contentBase64`. The
Content-Type comes from `contentType` if you give one, otherwise from the file
name's extension, falling back to `application/octet-stream`. Uploads over
`maxBytes` (same defaults as download) are rejected before anything is sent. The
new row is written as an `attachment` resource. If ServiceNow answers 2xx but
the body cannot be parsed, the method fails with a message saying the attachment
may already exist (quoting its sys_id when one can be recovered); check with
`attachmentList` before retrying.

`filePath` is confined to the repository. It may be absolute or relative to the
repository root, and its real path (symlinks followed) must be a regular file
inside the repository and outside `.swamp/`, `vaults/` and any `.git` directory.
Anything else is rejected before a byte is read, including symlinks that lead
out of the repo, devices and FIFOs. The path resolves on whichever host runs the
method, which under `--server` is the host running swamp serve, not your
workstation; to send a local file to a remote run, use `contentBase64` instead.

```bash
swamp model method run my-instance attachmentUpload \
  --input tableName=incident \
  --input tableSysId=<incident sys_id> \
  --input fileName=evidence.pdf \
  --input filePath=./evidence.pdf --json
```

### `attachmentDelete`

Deletes one attachment by sys_id. This is destructive, so confirm the sys_id
with `attachmentList` first. An attachment that is already gone (404) counts as
success, the same convention as `tableDeleteMany`.

```bash
swamp model method run my-instance attachmentDelete \
  --input sysId=<attachment sys_id> --json
```

### `setupOAuthProvider`

This fan-out helper stands up a third-party OAuth 2.0 provider for an
integration spoke in a single execution: creates the OAuth Application Registry
record (`oauth_entity`), its default profile, all scope records, and the
profile↔scope links. Use this to provision the provider side of a spoke before
connecting accounts. An Application Registry record with the same name, and
existing scopes, links and alias, are reused rather than duplicated; an existing
record's fields are not changed. The client secret is never written through the
API (the Table API stores password2 fields malformed); enter it once in the
ServiceNow UI, as the returned `nextSteps` say.

`authUrl`, `tokenUrl` and, when given, `redirectUrl` must be https URLs.

```bash
swamp model method run my-instance setupOAuthProvider \
  --input name="My Spoke Provider" \
  --input authUrl=https://provider.example.com/oauth/authorize \
  --input tokenUrl=https://provider.example.com/oauth/token \
  --input providerClientId='${{ vault.get(my-vault, provider-client-id) }}' \
  --input 'scopes=["read","write"]' --json
```

### `addOAuthAccount`

This is the per-account step for an interactive (authorization_code) provider.
It creates an OAuth 2.0 Credential bound to the provider's default profile, an
HTTP Connection bound to a shared Connection & Credential Alias, and optionally
an operational-registry row referencing the connection. Pass
`connectionAliasSysId` to reuse an existing alias, or `connectionAliasName` to
mint one. An alias, credential, connection or registry row that already exists
under the same name (or connection reference) is reused and listed in `reused`.

```bash
swamp model method run my-instance addOAuthAccount \
  --input accountName="Example Account" \
  --input oauthEntityProfileSysId=... \
  --input connectionUrl=https://provider.example.com/api \
  --input connectionAliasName=my-spoke-alias --json
```

### `findOrCreateCompany`

Finds a Company (`core_company`) by exact name or creates it, and writes a
`company` resource with its sys_id (named by `outputName`, sanitized, else
`company-<name>-<hash of the exact name>`, so `Acme Inc.` and `ACME, Inc` never
share a name). Names containing `^`, a line break, a control or zero-width
character, a leading `javascript:`, or that are blank or `NULL` are refused,
because they would change the encoded query and could match a different company.

```bash
swamp model method run my-instance findOrCreateCompany \
  --input name="Acme" --input outputName=customer-company --json
```

### `provisionCustomerReports`

Creates a set of `sys_report` records in one execution. With `company` (a
`core_company` sys_id) every report's filter is wrapped as
`company=<sys_id>^<filter>^company=<sys_id>` (or `org=<sys_id>` for items with
`scopeBy: org`), and the reports are created in global scope so customer
artifacts never enter an app's source. The clause goes at BOTH ends because a
prepended clause alone can leak. Dev-instance counts on `sys_user` (2026-12-14):
`active=false` returned 1, but `active=false^ORDERBYname^ORactive=true` returned
637, and so did the same with `GROUPBY`. An OR after a sort or group directive
binds to the clause before it. Adding the clause at the end restores the scope:
`active=false^ORDERBYname^ORactive=true^active=false` returned 1,
`ORDERBYname^ORactive=true^active=false` returned 0, and
`active=true^ORactive=false^active=false` returned 1. A trailing clause alone
does not hold against NQ: `active=true^NQactive=true^active=false` returned 636.
NQ and EQ therefore stay refused, and because the clause sits at both ends, even
an NQ that slipped through would leave each branch with a scope clause
(`scope^a` and `b^scope`). `JOIN` terms do not absorb the trailing clause, so
they stay allowed:
`active=false^ORDERBYname^ORactive=true^JOINsys_user.sys_id=sys_id!active=true^active=false`
returned 1,
`active=false^JOINsys_user.sys_id=sys_id!active=true^ORactive=true^active=false`
returned 1, and `active=true^JOINsys_user.sys_id=sys_id!active=true` returned
636. Invalid or empty terms did not leak
(`active=false^bogusfield=1^ORactive=true` and `active=false^^ORactive=true`
both returned 1), but empty terms are refused anyway.

Before anything is created, a pre-flight check confirms that the scope column
(`company` or `org`) exists, as an active dictionary entry, on each report table
or one of its ancestors (`sys_db_object.super_class` chain, up to 16 levels,
checked in `sys_dictionary` with `active=true`; every ancestor name must be a
plain table name). ServiceNow silently drops a query term on a missing field, so
a report on such a table would span every customer, and the method refuses it
instead.

In customer mode (`company` or `org` set) every item must get a clause:
`scopeBy: org` without `org`, or a company-scoped item without `company`, is
refused. Filters containing an `NQ` or `EQ` operator term (upper or mixed case,
or a bare `nq`/`eq`; lower-case fields such as `equipment` pass), `RLQUERY` or
`SUBQUERY` (any case), starting with `^`, `OR` or `NQ`, or holding an empty term
(`^^` or a trailing `^`), are refused too. In any mode a filter may not hold
control or zero-width characters or a term starting with `javascript:`. Extra
`sys_report` fields go in an item's `fields` map, which is an allowlist of
presentation columns (for example `chart_size`, `chart_title`, `group`,
`field_list`, `orderby_list`, `show_legend`, `page_size`, `color_palette`); any
other key, including `sys_scope`, `sys_domain`, `report_source`, `roles`, `user`
and `is_published`, is stripped with a `WARNING:` log. Without `company` the set
is generic, spanning every org.

A report with the same title, table and exact `scope^filter^scope` filter is
reused. Every report in the method's target scope (global, or `sysScope`) whose
filter is exactly an older single-clause form of the same filter
(`filter^scope`, or `scope^filter`) is upgraded in place, even when a wrapped
copy already exists: its filter is PATCHed to the wrapped form, the write is
verified (the response, or a read-back, must show the same sys_id and the new
filter, otherwise the method fails naming the report), the record keeps its
sys_id and dashboard bindings, its sys_id is listed in `upgradedSysIds` with
`upgraded: true` in the `report-set` output, and a `WARNING:` line is logged. A
`WARNING:` is also logged when several copies end up sharing the wrapped filter;
keep one and bind dashboards by `reportSysId`. If the run fails after some
upgrades, the error lists the reports already upgraded.

Releases up to 2026.10.08.1 created END-only reports (`filter^company=<id>`),
possibly several per title. An end-only report holds against OR but leaks if its
filter contains NQ (dev instance, 2026-12-14:
`active=true^NQactive=true^active=false` returned 636). Such reports cannot be
upgraded automatically, because NQ filters are now refused, so find them (for
example `sys_report` rows whose filter is LIKE `^NQ` and contains `company=`)
and fix them by hand. Re-running `provisionCustomerReports` for each customer
upgrades the rest. If 100 or more reports share the title and table without a
match, the method refuses rather than risk a duplicate. The `report-set` record
is named `report-set-<company|all-orgs>-<hash>` from the company, org, scope and
titles. Pass the set via `--stdin`.

```bash
cat <<'JSON' | swamp model method run my-instance provisionCustomerReports --stdin --json
{"company": "<core_company sys_id>",
 "reportSet": [{"title": "Acme - Open incidents", "table": "incident",
                "type": "list", "filter": "active=true"}]}
JSON
```

### `provisionCustomerDashboard`

Assembles a responsive dashboard (Platform Analytics canvas) from existing
reports: the `pa_dashboards` row, and per tab a portal page, grid canvas, tab
and dashboard-tab link, and per widget a portal row, its RenderReport
preferences and a positioned canvas pane. Widgets reference reports by exact
title or by sys_id; a title shared by more than one report is refused (pass that
widget's `reportSysId`). The method refuses a name that already exists, and on a
mid-build failure lists every record it created for `tableDeleteMany`. The
written `dashboard-canvas` resource holds every sys_id for verification and
teardown.

```bash
cat <<'JSON' | swamp model method run my-instance provisionCustomerDashboard --stdin --json
{"dashboardName": "Example Fleet Operations",
 "tabs": [{"name": "Overview",
           "widgets": [{"reportTitle": "Acme - Open incidents",
                        "x": 0, "y": 0, "w": 6, "h": 8}]}]}
JSON
```

### `commitAppSource`

Commits a scoped application's outgoing source-control changes to its linked git
remote, server-side, through a small dev-only Scripted REST op the app exposes
(it calls `sn_vcs.AppSourceControl.commitOutgoingChanges()` and returns a
tracker id). The method polls `sys_execution_tracker` every 2 seconds for up to
`pollSeconds`. It always writes a `source-commit` record, then fails unless the
tracker ends in state 2 (success); a cancelled or failed commit, or one still
running at the deadline, fails the step with the tracker id, state and message.

```bash
swamp model method run my-instance commitAppSource \
  --input commitEndpoint=/api/x_example_app/source/commit-source \
  --input commitMessage="Release 1.2" --json
```

## Encoded-query guards

ServiceNow parses the `^OR` and `^NQ` operators case-sensitively. Evidence from
a read-only `tableAggregate` count on `sys_user` on a dev instance on
2026-12-14: `active=true` returned 636, `active=true^orsys_idISNOTEMPTY`
returned 636, and `active=true^ORsys_idISNOTEMPTY` returned 637. Lower-case
`^or` is therefore not an operator, and upper-case `^OR` is. The same holds for
`NQ`, which is verified rather than inferred: `active=true^nqactive=false`
returned 636 and `active=true^NQactive=false` returned 637. The guards in
`attachmentList` and on the first term of a customer-scoped report filter refuse
terms starting with upper-case `OR`/`NQ`, mixed-case `Or`/`oR`/`Nq`/`nQ` (field
names are lower case, so those can only be an operator attempt) and a bare
`or`/`nq`; an `ORDERBY…` sort and lower-case fields such as `order` or
`nqx_count` pass. Values interpolated into queries also refuse every Unicode
default-ignorable code point (soft hyphen, word joiner, bidi overrides,
variation selectors and the like), and API error messages quote at most 500
characters of the response body.

## Token Caching

The OAuth access token is cached within the executing process, keyed by instance
origin, client id and scope, so models pointed at different instances or clients
never share a token. Every request is also checked to stay on the instance's
origin before the token is attached. A single `swamp model method run`
invocation makes one OAuth token request and reuses the token for every
subsequent HTTP call. When swamp is invoked again, a fresh token is requested.
ServiceNow access tokens have a 30-minute lifetime by default, so this
acquisition cost (roughly 80 to 150 ms per invocation) is paid at most once per
command.

If cross-invocation caching becomes important, the cached token can be persisted
to a swamp data artifact in a future revision.

## Permissions

The token inherits the ACLs of the user the OAuth client is bound to. For
development against a vendor instance, binding to System Administrator gives
full access. For production deployments, scope the bound user's roles to the
minimum needed (e.g., `personalize_choices`, `app_engine_admin`, specific table
roles).

## License

The extension is released under the MIT license; see [LICENSE.txt](LICENSE.txt).

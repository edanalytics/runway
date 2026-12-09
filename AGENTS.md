# Runway — AI Agent Context

> Context for AI coding assistants (Claude Code, Codex, Cursor, etc.). Update as the project evolves.

Runway is a UI for integrating K-12 education data to the [Ed-Fi](https://www.ed-fi.org/) standard, built on top of [earthmover](https://github.com/edanalytics/earthmover) (data transformation) and [lightbeam](https://github.com/edanalytics/lightbeam) (Ed-Fi API loading).

## Components

- **`app/`** — Node.js monorepo (NX workspace): NestJS backend + React frontend
- **`executor/`** — Python job executor (earthmover + lightbeam)
- **`cloudformation/`** — AWS deployment templates

## App Layout (`app/`)

```
app/
├── api/                # NestJS backend
│   ├── src/            # Application source
│   │   └── database/   # Prisma schema + Postgrator migrations
│   └── integration/    # Integration tests + helpers
├── fe/                 # React frontend
├── models/             # Shared TypeScript types
└── utils/              # Shared utilities
```

## Tech Stack

- **Frontend**: React 18, **Chakra UI v2** (custom tokens: `blue.50`, `pink.100`, `gray.50`, `green.100`), TanStack Router + Query, react-hook-form
- **Backend**: NestJS, Prisma ORM, PostgreSQL, Passport.js (OIDC for UI auth), [jose](https://github.com/panva/jose) (JWT for external API auth)
- **Build**: NX monorepo, TypeScript throughout `app/`
- **CI**: GitHub Actions — `.github/workflows/app_ci_pipeline.yml`

## Testing

### App tests (run from `app/`)

**Full suite — CI/local parity** (spins up a Dockerized test DB in CI and local runs):

```bash
npm run api:test
```

**Quick integration tests — local dev** (starts the test DB if needed, leaves it running):

```bash
npm run api:test:integration:local
```

To run integration suites in more than one git worktree at once, give each worktree its own test DB port and Compose project in `app/api/.env.test.local` (see `app/api/integration/README.md`).

**Unit tests** (no DB or Docker required):

```bash
npx nx test-unit api
```

Prefer integration tests; write a unit test only when integration tests can't practically reach the logic (e.g. code behind mocked AWS clients, like task-size selection in `executor.aws.service.spec.ts`). Unit tests are `*.spec.ts` files next to the code they test in `api/src/`, and must assert behavior that can really break — not just that mocks were called. Both suites run as part of `npm run api:test`.

**Frontend tests** (Jest; `*.test.ts` or `*.test.tsx` files next to the code):

```bash
npm run fe:test
```

Tests run in Node by default. DOM tests opt into the existing jsdom environment with a `@jest-environment jsdom` file comment.

**Typechecking:**

```bash
npm run api:typecheck
npm run fe:typecheck
```

## Database Migrations

Schema changes follow this workflow (all commands run from `app/`):

1. Write a SQL migration file in `app/api/src/database/postgrator/migrations/`
2. Present the SQL for review and get explicit user approval
3. Run `npm run api:migrate-local-dev` to apply the migration to the local dev DB
4. Run `npm run prisma:pull-and-generate` to introspect the DB and regenerate the Prisma schema + client
5. Verify the Prisma schema diff contains all and only the expected changes

**Do not edit `schema.prisma` directly** — it is generated from the database via `prisma:pull-and-generate`. The SQL migration is the source of truth.

The one exception is typing JSON columns with `prisma-json-types-generator`: add a `/// [TypeName]` line directly above the field, and declare `TypeName` in the `PrismaJson` namespace in `app/models/src/utils/prisma-json-types.ts`, where both the API and the frontend see it. Re-introspection preserves these annotations on existing fields, so they survive `prisma:pull-and-generate`.

Migrations run automatically at the start of the integration test suite. If tests fail with schema errors, a missing or mismatched migration is the likely cause.

The generated Prisma client lives in `node_modules` and isn't committed, so after pulling or merging changes to `schema.prisma` or `prisma-json-types.ts`, run `npm run prisma:generate-client`. Typecheck errors on Prisma JSON fields, such as `'run.job.template' is of type 'unknown'`, mean the client is stale.

## Architecture

### Deployed Infrastructure

- **App**: Elastic Beanstalk (EC2 + ALB), frontend on S3 + CloudFront
- **Executor**: ECS Fargate (3 task sizes: small/medium/large). The app picks the size per run: `medium` by default, `large` for a full run when the job's input files total at least `ECS_FILE_SIZE_THRESHOLD_MB` (default 100). A send run is always `medium`
- **Database**: RDS PostgreSQL (private subnet)
- **Network**: VPC with public + private subnets across 2 AZs
- **CI/CD**: CodePipeline + CodeBuild → Beanstalk deploy + ECR push
- **Security**: WAF on ALB, IAM scoped roles, Secrets Manager
- **Monitoring**: CloudWatch dashboards + alarms, EventBridge → Slack via Lambda

### Job Execution Flow

```mermaid
sequenceDiagram
    participant User as Browser
    participant App as App (NestJS)
    participant DB as PostgreSQL
    participant S3 as AWS S3
    participant ECS as AWS ECS Fargate
    participant Exec as Executor (Python)
    participant ODS as Ed-Fi ODS API

    User->>App: POST /jobs (create job)
    App->>DB: Create Job + JobFile records
    App->>S3: Generate presigned upload URL
    App-->>User: { jobId, uploadLocations[] }

    User->>S3: PUT file (direct upload via presigned URL)

    User->>App: PUT /jobs/{id}/start
    App->>DB: Create Run record
    App->>ECS: RunTask (Fargate) with INIT_TOKEN, INIT_JOB_URL, AWS creds

    ECS->>Exec: Container starts
    Exec->>App: GET /api/earthbeam/jobs/{runId} (init handshake)
    App-->>Exec: Auth token + job definition (files, ODS creds, bundle, callback URLs)

    Exec->>ODS: lightbeam fetch (student roster)
    Exec->>S3: Download input files
    Exec->>Exec: earthmover run (transform data)
    Exec->>ODS: lightbeam send (load to ODS)
    Exec->>S3: Upload output artifacts
    Exec->>App: POST /output-files (path + sentToOds → app lists S3, saves run_output_file_set)

    Exec->>App: POST /status, /error, /summary, /unmatched-ids
    Exec->>App: POST /status {action: done}

    App->>S3: Check for the two files it reads → create RunOutputFile records

    User->>App: GET /jobs/{id}/output-files
    App->>S3: List output/ (live)
    App-->>User: File names

    User->>App: GET /jobs/{id}/output-files/{name}
    App->>S3: List output/ → presigned download URL for the listed key
```

### AWS Dependencies

| Service | Used By | Purpose |
|---|---|---|
| **S3** | App + Executor | File storage — presigned upload/download URLs, executor artifact I/O |
| **ECS Fargate** | App | Launches executor container |
| **STS** | App | Generates scoped temporary credentials for executor S3 access |
| **SSM Parameter Store** | App | ECS cluster/subnet/task definition config |
| **Secrets Manager** | App | Database credentials, app config |
| **EventBridge** | App | Run-completion notifications (Slack, etc.) |
| **CloudWatch Logs** | App | Support users read the executor logs of each of a job's runs (`GET /jobs/:jobId/runs/:runId/logs`, paged by cursor; shown on the job view page behind `job.logs.read`, and across tenants `job.metatenant.logs.read`), located from the ECS task ARN and size stored on the run. In a deployed env, reads need the `ExecutorLogsRead` IAM policy on the Beanstalk role (`cloudformation/templates/beanstalk.yml`, owned by cloud engineering) and `ENVLABEL` set on the app; without the policy every read is a 500 |
| **ECR** | CI/CD | Executor Docker image registry |

### Key Files — AWS Touchpoints

- `app/api/src/files/file.service.ts` — S3 presigned URL generation
- `app/api/src/earthbeam/executor/executor.aws.service.ts` — ECS task launch, STS assume role
- `app/api/src/event-emitter/event-emitter.service.ts` — EventBridge notifications
- `app/api/src/earthbeam/executor/executor-logs.service.ts` — CloudWatch executor log reads
- `app/api/src/config/app-config.service.ts` — Secrets Manager + SSM reads

### Key Files — App ↔ Executor Communication

- `app/api/src/earthbeam/api/earthbeam-api.controller.ts` — HTTP callback endpoints the executor calls
- `app/api/src/earthbeam/api/earthbeam-api.service.ts` — Job payload assembly, run completion
- `app/api/src/idrs/idrs-credentials.service.ts` — IDRS OAuth token minting + per-partner cache
- `app/models/src/dtos/earthbeam-api.dto.ts` — Job payload shape
- `executor/executor/executor.py` — Main executor: S3 operations, HTTP callbacks, earthmover/lightbeam invocation

### Executor Lifecycle

1. **Init**: GET `INIT_JOB_URL` with `INIT_TOKEN` → receives auth token + job URL
2. **Job fetch**: GET job URL → full job definition (files, ODS creds, bundle, callback URLs)
3. **Bundle refresh**: git fetch/checkout/pull the earthmover bundle
4. **Roster fetch**: `lightbeam fetch` student roster from ODS, upload artifact to S3
5. **File download**: Download user-uploaded input files from S3
6. **Transform**: `earthmover run` against the ODS roster (with encoding detection + retry)
7. **Cross-year retry** (when `crossYearMatchAvailable` and the first pass produced unmatched students): GET `appUrls.roster` for the cross-year NDJSON roster, write to a `.jsonl` file, and re-run `earthmover` against it using the same ID type.
8. **Load**: `lightbeam send` to Ed-Fi ODS
9. **Report**: POST summary, unmatched IDs, errors to app via callback URLs
10. **Output files**: POST output file path + `sentToOds` flag to `/output-files` callback; app requires a path under the job's `output/` (no `.`, `..` or empty segment), lists S3, saves `run_output_file_set`
11. **Done**: POST status `{action: DONE, status: success|failure}`. `completeRun` records the `done` update in the same transaction as the run's new status, before anything that can fail. A run's status only moves forward, each step one conditional update: init moves it from `new` to `running` (anything else is a 401), a failed launch from `new` to `error`, and `done` from `new` or `running` to its outcome. A launch that fails once the task has initialized changes nothing and counts as launched; that would need ECS to report a failure tens of seconds after accepting the task, so it's a guard rather than an expected path. So `success` and `error` are final: a `done` for a run that is already either gets a 409 that records nothing, changes nothing and emits no event. The Executor ignores the response

In the fuzzy matching modes the executor also calls `appUrls.identityService` immediately before using IDRS, exchanging its run-scoped bearer token for `{ token, url }`. See ID matching modes below. (Executor-side IDRS use is EDFIAL-481.)

**Run kinds.** Every run has a `kind`, sent in the payload as `runType`. A `full` run does the steps above. A job is started once, so it has one full run: starting a job that already has a run, of any kind or status, is a 400, "Job already started", from both start routes. Re-running isn't supported. A `send` run, created by submitting matches (see **Submitting** below), only delivers given match decisions, from the files the job's full run left in `output/`. Its payload adds `send: { runId, students: [{ correlationId, studentUniqueId, isCrossYear }] }`, read from its `send_run_decision` rows and sorted by correlation id, and has no `identityService` or `studentMatchResults` URL (nor a roster source, since only `fuzzy` jobs have send runs). `studentUniqueId` is the decision's answer. `isCrossYear` is whether its basis's roster `school_years` exclude the job's end year, whatever the partner's cross-year setting; the Executor keeps those students out of the ODS. Missing or malformed `school_years` fail the payload with a 500.

On `done`, `completeRun` records a full run's named output files (see **Output Files** below). For each `done` it accepts, it also emits the `run_complete` event, with the run's `kind` as `runType` and the job's `idMatchingMode`. A send run's summary string starts with "send run: " and says how many students it was sent. Its `completedWithErrors` reflects only its own resource errors. A `fuzzy` full run's unmatched count is the job's outstanding students (at that point, every student it reported); other full runs use the unmatched IDs the Executor sent. Once a `fuzzy` job's full run has succeeded, its events end with `jobProgress`: the job's student counts, outstanding total and send runs so far, oldest first.

### Output Files

The job page's Output Files lists the job's `output/` live from S3, including each send run's `send_run_{runId}/` folder, and its download route presigns only a key that listing returns. Both need `job.output-files.read` (and across tenants `job.metatenant.output-files.read`). That privilege reaches every file under `output/`, including students' details, so a role given it should also hold the match-results privileges.

The app reads two files by name, each through its own route and privileges: `input_no_student_id_match.csv` and `auto_matches.csv` (see **Student match results**). On a full run's `done`, `completeRun` records a `run_output_file` row for each that exists directly under `output/`, and the route serves that row. A send run records none. With no row, such as for an `auto_matches.csv` written after `done`, a caller the route admits gets the listed file if they also hold the Output Files privileges, and a 404 otherwise. The app relies on nothing else the Executor writes under `output/`.

### Cross-Year Matching Flow

When cross-year matching runs, the executor progresses through each stage of processing for both rosters before moving on, to avoid mixed-status jobs (e.g., a file failing "insufficient matches" against the ODS roster but succeeding against the cross-year roster, when those matches really belonged in the ODS).

```mermaid
flowchart TD
    Input[Uploaded input rows] --> T1[earthmover: match + transform<br/>against ODS roster]
    T1 -->|on success, if crossYearMatchAvailable<br/>and step 7 triggered| T2[earthmover: match + transform<br/>against cross-year EDU roster]
    T1 -->|on success, otherwise| Load
    T2 -->|both transforms succeeded| Load[lightbeam send<br/>ODS-matched rows → ODS]
    Load -->|ODS load succeeded| App[POST results to Runway app<br/>ODS-matched + cross-year-matched rows<br/>exposed via API]
    App -.fetched by.-> EDU[EDU / external API consumers]
```

Cross-year-matched rows are never sent to the ODS — they're only made available through the Runway app's API, which EDU and other external consumers query.

### Roster sources & no-ODS year selectability

A roster is the student lookup the executor matches input rows against. Source precedence:

1. **ODS** — for `sendToOds` years, the executor fetches the roster from the ODS API.
2. **EDU** — the cross-year roster from EDU (Snowflake), pulled via `appUrls.roster` as NDJSON when `crossYearMatchAvailable`. Two roles: for ODS years, it's the second-pass match for IDs that didn't match the ODS roster (see Cross-Year Matching Flow — those rows are never sent to the ODS); for no-ODS (`sendToOds=false`) years, it's the roster source, preferred over the S3 file (the executor handles this preference).
3. **S3 roster file** — the fallback for no-ODS years when cross-year matching is unavailable (`__rosters/...jsonl`). The app omits `rosterFilePath` from the payload when `crossYearMatchAvailable` is true (it would be a dangling pointer).

A no-ODS year is **selectable** at job creation, and shows **green** ("roster available") on the ODS-config page, when a roster file exists **OR** the partner has cross-year matching enabled. The executor payload's `crossYearMatchAvailable` is the same partner setting (`crossYearMatchingEnabled`) — there is no creds/connection check at run-prep time. The admin enable endpoint requires working EDU creds to turn the toggle on; once on, the EDU connection is an assumed dependency like postgres or S3: if EDU is unavailable mid-run, the run fails loudly at roster-fetch time rather than silently degrading to weaker matching. (In practice a tenant has either a roster file or an EDU connection, not both, so there is no fallback to preserve.)

All of this applies to the `id_based` and `id_based_fuzzy_background` modes. Pure `fuzzy` does no roster matching at all, so the payload carries neither roster source — but the existing no-ODS selectability gate is unchanged, so a no-ODS fuzzy job is still only creatable when a roster file exists or cross-year matching is enabled. Widening that is follow-on work.

### ID matching modes

How student identities are resolved is a per-partner setting, `id_matching_mode`. Each job snapshots its effective mode at creation: `fuzzy` if its tenant has a fuzzy opt-in (below), else the partner's mode (`JobsService.createJob` writes it explicitly; the column default is migration safety only). Every run of a job uses that snapshot, so changing the partner's mode or a tenant's opt-in affects only jobs created afterwards. Partner admins change the mode with cross-year matching in the admin page's partner-wide configuration form, through `GET` and `PUT /api/partners/config` (`partner-config.read` and `.update`, granted only to `PartnerAdmin`; the partner comes from the session tenant). The PUT carries both settings plus `expected`, the saved values the edit started from, and writes only if the partner row still holds them; otherwise it's a 409 and nothing changes. Each setting's check runs only when that setting changes: the EDU check when cross-year matching is turned on, and the enablement gate below when the mode changes to a fuzzy mode, including from the other one.

| Mode | Authoritative path | Roster matching | `appUrls.identityService` / `appUrls.studentMatchResults` |
|---|---|---|---|
| `id_based` | Existing ID-based processing | ODS / EDU / S3 as above | absent |
| `id_based_fuzzy_background` | Existing ID-based processing | ODS / EDU / S3 as above | present |
| `fuzzy` | IDRS fuzzy matching | none — `appUrls.roster` and `rosterFilePath` are both omitted | present |

`crossYearMatchAvailable` still mirrors the live partner setting in every mode; in `fuzzy` it only tells the executor that IDRS results may span years.

**Enablement gate.** Changing the mode to either fuzzy mode first requires `IdrsCredentialsService.verifyAccess`: the partner's credentials must yield a token, and `GET <IDRS_URL>/token/verify` must answer 200 with `scopes` including both `partner:<partnerId>` and `student:identity:read`. IDRS verifies any valid token, even one without scopes, so the scopes decide. A cached token IDRS still accepts passes, even if the partner's secret has since changed; a refused one is dropped from the cache, so a retry after fixing access mints a new one. Otherwise the PUT is a 400 and nothing is saved; the log says why. Changing to `id_based` doesn't contact IDRS. The check is at save time only; it doesn't monitor IDRS or test Executor compatibility.

**Tenant fuzzy opt-ins.** An opt-in, a row in `tenant_fuzzy_opt_in`, is a partner admin's standing instruction that new jobs in one tenant use `fuzzy`, whatever the partner's mode. Opt-ins are kept through partner mode changes, so under a `fuzzy` partner, adding or removing one changes nothing until the partner leaves `fuzzy`. Partner admins manage them one tenant at a time, below the configuration form, with the same `partner-config.read` and `.update` privileges. `GET /api/partners/tenant-fuzzy-opt-ins` returns `{ tenants: [{ tenantCode, fuzzyOptIn }] }`: every tenant of the session partner, by code, including soft-deleted ones, which can still get jobs. Runway knows a tenant only once it has been synced from user management or someone has logged in to it. `PUT /api/partners/tenant-fuzzy-opt-ins/:tenantCode` takes `{ fuzzyOptIn }` and returns `{ tenantCode, fuzzyOptIn }`; a code that isn't one of the session partner's tenants is a 404. Only newly opting a tenant in runs the enablement gate, for the partner; a failure is a 400 with nothing saved.

**Credential handoff.** The payload never carries an IDRS token. The executor calls `GET /earthbeam/jobs/:runId/identity-service` with its run-scoped bearer token, which is the whole trust boundary: it names the run, hence the partner whose connection info may be returned. The callback deliberately has no mode check, no run-status check (background fuzzy work continues after the run reports `done`) and no one-call limit.

One IDRS service per deployment at `IDRS_URL`, with each partner addressed by request path and authenticated as its own OAuth client. The app loads that partner's `{ clientId, clientSecret }` from the `{ENVLABEL}-idrs-connection-info-{partnerId}` secret, uncached and bounded to 5s, then mints a client-credentials token from the shared `IDRS_OAUTH_TOKEN_URL` (one request, bounded to 5s) with `audience` set to `IDRS_URL` verbatim and `scope` of `student:identity:read partner:<partner-id>`. Locally, `IDRS_CLIENT_ID` / `IDRS_CLIENT_SECRET` stand in for the secret. Tokens are cached per partner per app instance while more than ten minutes of life remain; anything shorter or without a usable `expires_in` is returned but not cached. The `url` returned to the executor is the full student-search route — `IDRS_URL` plus `/partners/{partnerId}/tenants/{tenantCode}/students/search` — because the executor calls it as-is. `IDRS_URL` itself is never rewritten; it is also the OAuth audience, which must match verbatim.

Every identity-service callback failure is the same response, `500 identity_service_unavailable`: the executor only distinguishes 200 from non-200, so a finer taxonomy would have bought nothing it could act on. Diagnosis comes from the log line at the callback boundary (run id, partner id, elapsed time, upstream error name or status); credentials, tokens, OAuth bodies and the callback response are never logged. `AppConfigService.getIdrsConnectionInfo` follows the adjacent EDU getter — null for missing or malformed config, real AWS failures thrown.

Rollout order: set `IDRS_OAUTH_TOKEN_URL` and `IDRS_URL` and deploy an executor that implements EDFIAL-481, both once per deployment; then, per partner, provision the secret and change the partner's mode or opt tenants in. An `id_based` executor calling the unadvertised callback gets a `500` and a `no IDRS connection info for partner <id>` log, which is expected and harmless.

The executor step is a hard prerequisite, not an ordering preference. An executor that predates EDFIAL-481 ignores `idMatchingMode` and `appUrls.identityService` entirely, so a partner switched to either fuzzy mode, or an opted-in tenant, gets the old roster-based path against a payload built for the new one: pure fuzzy omits both roster sources the old executor unconditionally reads. Deploying the app itself is safe at any time while every partner is still `id_based` and no tenant is opted in.

Send runs are a hard prerequisite in the same way: an executor without them ignores `runType` and treats a send run's payload as a full run's. Only `fuzzy` jobs have send runs.

The config and secret steps are owned by the cloud engineering team and happen outside this repo: neither `IDRS_OAUTH_TOKEN_URL` nor `IDRS_URL` is threaded through `cloudformation/` (unlike `OAUTH2_ISSUER` or `UM_CONFIG_SECRET`), and the per-partner `{ENVLABEL}-idrs-connection-info-{partnerId}` secrets are provisioned directly. Don't add the stack wiring here — coordinate with cloud eng instead.

#### Student match results

The Executor posts IDRS match results — each group of input details with the suggestions IDRS returned for it — to `POST /api/earthbeam/jobs/:runId/student-match-results` (`StudentMatchResultsService`), advertised as `appUrls.studentMatchResults` alongside the identity service. Today it sends only students IDRS could not resolve. Sending auto-matched students too would need a way to record the automatic resolution; otherwise they would look like students awaiting review. It is unrelated to the older `unmatchedIds` callback.

The body is a JSON array of `EarthbeamApiStudentMatchResultDto` (`app/models`): a `correlation_id` (opaque, 1–128 characters), a `candidate` object of input details, and a possibly empty `matches` array whose entries carry a `student_unique_id`, a numeric `score` and roster details. It is stored exactly as sent, with unknown keys kept and nothing normalized, so fields IDRS adds later are already stored when the app starts using them, and malformed details — which may be why a record needs review — survive verbatim.

Three tables hold it: `student_input_details`, keyed by `(job_id, correlation_id)`; `student_match_result`, one row per input group per run, present even when the run found no suggestions; and `student_match_suggestion`, keyed by `(result_id, ordinal)`, a position within a result rather than a student identity. Job, partner and tenant come from the authenticated run, never the body, and composite `(run_id, job_id)` foreign keys enforce it.

**Validation.** The DTO checks the shape, and the columns the fields land in back it up. One rule is the DTO's alone: that `matches` is an array, since the array lands in no column; without the check, a missing `matches` would be stored as "IDRS found nothing". Any rejection rolls back the whole request.

**Duplicate correlation ids** within a request aren't checked: the DTO can't see across records, and the Executor sends one entry per correlation id. If it ever sent duplicates, a shared id means the same input and therefore the same matches. Duplicates without matches collapse into one input row and one result. Duplicates with matches collide on the suggestion primary key, so the request fails with nothing written. Stored data could be wrong only if a correlation id were attached to the wrong input or matches at the source, which the app doesn't guard against.

| Status | Meaning |
|---|---|
| 201 | Stored, or a retry that changed nothing. Empty body. The same as the other Executor callbacks, one of which the Executor checks for exactly 201 |
| 400 | The body doesn't match the DTO. `message` names each failing record by index and rule, e.g. `[3] matches must be an array`, never a value. The app doesn't log 400s, so the Executor should log this body |
| 401 / 403 | Missing token, or a token for a different run |
| 404 | No such run |
| 413 | Body over 1 MiB (below) |
| 500 | The database rejected the payload, or persistence failed. Nothing was written. The app logs the SQLSTATE, never the message, since a constraint violation's detail quotes the failing row. A payload containing a NUL character (`\u0000`) always lands here, since PostgreSQL's `jsonb` cannot store one; retrying the same bytes fails the same way |

**Retries and runs.** A retry re-sends exactly what was already sent; the Executor never re-queries IDRS for a group it has reported. So a retry is a no-op: the first report of a group wins, and nothing stored is rewritten. A job's first run is the one that extracts input details and calls IDRS, so it establishes every input row. Results are keyed by run so that a later search of the same input, such as rematching (not yet built), adds history rather than overwriting it.

Each request is one transaction, for atomicity: a failure between the three inserts would otherwise leave a result with no suggestions, which looks like a genuine no-match and which a retry cannot repair. No row lock is taken: every insert is `ON CONFLICT DO NOTHING` against a unique key, so overlapping requests, such as a timed-out retry racing its original, still store one consistent dataset.

This endpoint never changes run state; acting on a failure is the Executor's job. In `fuzzy` it fails the run; in `id_based_fuzzy_background` it stops only the background processing. That mode is watched through app and Executor logs, with no background-failure UI.

**Body limit.** This route alone has its own JSON parser, limited to 1 MiB (`json-body-parsers.ts`); every other route keeps the parser's 100kb default. Elastic Beanstalk's nginx proxy sets no `client_max_body_size`, so its 1 MiB default also applies: a higher limit would need it raised too. The WAF's `SizeRestrictions_BODY` rule only counts (`cloudformation/templates/0-waf.yml`).

Auto-matched students reach users only as a file. When IDRS resolves any students in a `fuzzy` full run, the Executor writes `auto_matches.csv` to the job's `output/`, which `completeRun` records. When the full run succeeded and recorded it (`GetJobDto.hasAutoMatches`), the job page's Summary offers it through `GET /api/jobs/:jobId/output-files/auto_matches.csv`. Since the file holds students' details, it needs the match-results privileges, `job.match-results.read` and across tenants `job.metatenant.match-results.read`, rather than `job.output-files.read`, which most roles lack. `id_based_fuzzy_background` runs IDRS after `done`, once the output files are recorded, so their Summary never offers it; support users can download it from Output Files (see **Output Files**).

`GET /api/jobs/:jobId/student-match-results` (`StudentMatchReviewService.getStudentMatchResults`) returns a job's students to match, for review. The job page's Unmatched Students tab reads it, for `fuzzy` jobs only, and uses the decision, search and submit routes below. It is tenant-scoped like the job's other reads, and needs `job.match-results.read`, which every role has. Across tenants it also needs `job.metatenant.match-results.read`, which only support users have: each match-results route pairs its privilege with a `job.metatenant` one of the same name, as the output-file routes do, since the results expose students' details. It returns `{ counts, students, sendRuns }`, where `counts` is `{ total, toReview, ready, excluded, reprocessing, reprocessed, runFailed }`: every student has exactly one status, so the statuses add up to the total. Each student carries its input details, its `status` and `decision` (see **Decisions**), its `sendRunId`, the send run that decides its status (null before it is submitted), and every run's result for it, ordered by run, with each result's suggestions in ordinal order. `sendRuns` is the job's send runs, newest first, each a run (`status`, raw `summary`) with its submitter, `createdBy`, and `studentCount`, how many students it delivered; the page can turn each summary into counts as the job does its total. `sendRunId` is a student's latest send run, so grouping students by it shows where each stands now, while `studentCount` counts everyone a run delivered, including students since resent. Students are ordered by correlation id for a stable order (the ids are opaque hashes, so it isn't file order). Result ids come back as strings because they are `BIGINT`, and scores as numbers. The details and roster JSON come back as stored, in snake_case. The counts, the students and the send runs are read in one snapshot, so they agree.

Review data is available only when the job's latest full run has status `success`, matching the submit gate. Until then (including no full run, `new`, `running` or `error`), the review read returns zero counts, `students: []` and `sendRuns: []`, and job reads return zero `studentMatchCounts`. Stored input details, results and decisions are retained.

There is no pagination. A real review queue is under 10 students, a few hundred at most; thousands means the file needs fixing, not reviewing. Past `MATCH_REVIEW_STUDENT_LIMIT` (1,000) the endpoint returns `counts` and `sendRuns` with `students: null`, and doesn't fetch the students.

**Decisions.** `POST /api/jobs/:jobId/student-match-results/:correlationId/decisions` saves a match, excludes the student from the job, or clears either, returning the student to review rather than restoring an earlier decision. A match is an answer, the student unique id of the student the record is, plus its basis, what the answer rests on. The body is `{ replacesVersion, kind, resultId?, ordinal?, studentUniqueId?, search? }`, with `kind` one of `match`, `exclude` or `clear`. Only a match names a basis: either one of the student's suggestions, by `resultId`, a string since it is `BIGINT`, and `ordinal`, whose student is the answer; or the reviewer's `search`, `{ searchDetails, rosterDetails }`, the details they searched with and the student as **Search** (below) returned them, with that student's `studentUniqueId` as the answer. With a `search`, `studentUniqueId` is required. Any field outside the decision's shape is a 400: `resultId` or `ordinal` with a `search`, `studentUniqueId` without one, and any of the four with an exclude or clear. A null for any of these four is the same as an absent one. The endpoint needs `job.match-results.update`, which every role has, and across tenants also `job.metatenant.match-results.update`, which only support users have. It works only on `fuzzy` jobs. Any other mode is 403 for every role, checked in the handler from the job's own mode. The body and the path's correlation id, which must be 1–128 characters with no NUL, are validated first, so a malformed one is 400 in any mode.

Decisions are append-only, in `student_match_decision`. Each write inserts the student's next `seq`, from 1 with no gaps. The app never updates rows, and they are deleted only with their job. A student's current decision is their highest `seq`, and a `clear` there means they have none. Their `status` follows from it (`studentMatchStatus`): `exclude` is `excluded`, `clear` or none is `to-review`, and `match` is `ready` until that decision row is in a send run. Then the latest send run holding the row decides: `reprocessing` while it is `new` or `running`, `reprocessed` once it is `success`, whatever its resource errors, and `run-failed` once it is `error`, including a send run that failed to start. `decided_by_id` and `decided_on` are written by the insert; the table has no audit triggers. Every match stores its answer in `student_unique_id`. A match to a suggestion references it by `(result_id, ordinal)`, and its answer is read from the suggestion before the insert; composite foreign keys ensure the suggestion comes from a result for the same student, and that the answer is the suggestion's student. A match to a search stores the search instead, in `search_details`, as the search route sends them to IDRS, and `roster_details`, as sent. A check allows exactly one basis. Besides display and audit, the basis decides three things: a match to a suggestion must pick from the latest result (below), and the basis's roster `school_years` decide whether the match can be submitted (`invalid_school_years`) and whether its send run delivers it as a cross-year match (`isCrossYear`). A match to a search is stored without searching again or rechecking the student's school years, so its `school_years` are the client's, and nothing else about the search is stored, including IDRS's score, which measures the student against the search terms rather than the file.

A decision's `seq` is also its `version`, the concurrency token. A write names, as `replacesVersion`, the version of the decision it saw, or null if it saw none, and a single guarded insert writes the next `seq` only if that is still current: the latest row for a version, or no rows or a clear for null. Two racing writes compute the same `seq`, so the primary key refuses the loser in the same statement. Clears never reach the client, which only ever sees a decision or none. Since `seq` never restarts, a decision cleared and made again has a new version, so a view of the old one is refused. A view of no decision stays current across a decision made and cleared, since the student is undecided again, just as it showed.

A match to a suggestion must pick from the student's latest result, the one from the highest run. New results never invalidate a decision already made, so a current match can point into an earlier result. That's why the read returns every result.

| Status | Meaning |
|---|---|
| 201 | `{ decision }`: the student's current decision, which is null after a clear. A decision is `{ version, kind, studentUniqueId, resultId, ordinal, search, decidedBy, decidedOn }`. `studentUniqueId` is set for a match and null otherwise. `search` is null unless the match rests on a search, and then `resultId` and `ordinal` are null |
| 400 | The body or correlation id doesn't match its DTO, or `invalid_target`: the suggestion isn't in one of this student's results |
| 401 / 403 | Not logged in, another tenant, no privilege, or not a `fuzzy` job |
| 404 | `not_found`: the job has no such student. An unknown job is also a 404, with Nest's body and no `code` |
| 409 `decision_changed` | `replacesVersion` isn't the current decision's, or a clear has nothing to clear. Nothing was written |
| 409 `results_changed` | A match to an earlier result: a later run has searched again. Nothing was written |
| 409 `already_submitted` | Any of the student's decision rows is in any send run, whatever its status (see **Submitting**, where the code is narrower), for every kind, including `clear`. Nothing was written |
| 500 | An unexpected database failure, logged with the job id and the SQLSTATE when Prisma reports one, never the message. If it came after the insert, the decision was saved, and a retry gets a 409. A match to a search containing a NUL character (`\u0000`) always lands here, since PostgreSQL's `text` and `jsonb` cannot store one; retrying the same bytes fails the same way |

The coded errors (404, 400 `invalid_target`, 409) have the body `{ statusCode, code, message }`: the page acts on `code`, and `message` is for generic error display. Neither carries student data. On a 409 the page refetches. A 400 from DTO validation has Nest's own body, with no `code`.

**Search.** `POST /api/jobs/:jobId/student-match-results/:correlationId/search` searches IDRS for one of the job's students with a reviewer's details, to find a student IDRS didn't suggest. It's a POST because the details are student data, which stay out of URLs, and it stores nothing. It needs `job.match-results.search`, which every role has, and across tenants also `job.metatenant.match-results.search`, which only support users have. Like decisions, it works only on `fuzzy` jobs, and the body and correlation id are validated first.

The body is IDRS's own input, in its snake_case: `{ first_name?, last_name?, birth_date?, school_ids?, student_ids? }`, the shape of the stored input details. It's validated against IDRS's input schema: strings, a real `YYYY-MM-DD`, integer `school_ids` and string `student_ids`, with null the same as absent. Only those five fields are forwarded, since the global `ValidationPipe` keeps unknown keys and IDRS rejects them. A student unique id in `student_ids` finds that student, if the other details don't conflict. Inputs are bounded only by the JSON body limit: they go only to IDRS and, for a match to a search, into one JSONB column, so per-field caps would guard nothing more. The app sends one input, under the student's correlation id, to the job's tenant's search route, with the partner's token from the same credentials service and cache as the identity-service callback, and a 45 s timeout.

The response is an array of the students IDRS found that the job could load, `[{ studentUniqueId, score, rosterDetails }]` (`GetIdrsStudentDto`, which a suggestion extends), in IDRS's order, highest score first. `rosterDetails` is the record as IDRS returned it, minus `student_unique_id` and `score`. Students are kept by the school-year rule (`isLoadableStudent`): with the partner's `crossYearMatchingEnabled` on, every student, since those partners can deliver any student outside the ODS, as cross-year matches are; off, only students whose `school_years` (Ed-Fi end years) include the job's `endYear`. `school_years` that aren't an array of integers, which submit refuses (`hasSchoolYears`), include no year. The setting is read live at each search, as the Executor payload reads it. The Executor's suggestion filter must apply the same rule.

| Status | Meaning |
|---|---|
| 200 | The students, possibly none. IDRS answers a tenant it doesn't know with no matches, not an error |
| 400 | The body or correlation id doesn't match its DTO |
| 401 / 403 | Not logged in, another tenant, no privilege, or not a `fuzzy` job |
| 404 | `not_found`: the job has no such student. IDRS isn't called. An unknown job is also a 404, with Nest's body and no `code` |
| 500 | An unexpected failure, such as the database's in the student lookup. It has Nest's body, and no `student match search:` log line |
| 502 `identity_service_unavailable` | IDRS couldn't answer: missing config or connection info, a token failure, a timeout, any non-200 (including a 400 and 404 `partner_not_found`) or a malformed response |

The 404 and 502 have the coded body, as for decisions. Each search logs one line: the job, partner and user ids, the outcome and the duration; on success, how many students IDRS found and how many were kept; and for a 502 its cause: a credentials error, as the identity-service callback logs it, or IDRS's status, the error's name or a malformed response. Neither that line nor any error body carries search terms, students found, IDRS bodies or the correlation id, except Nest's 400 for malformed JSON, which quotes the body back to its sender.

**Submitting.** `POST /api/jobs/:jobId/student-match-results/submit` submits saved matches for sending: it creates a send run (see **Run kinds**) that delivers exactly the given decisions, recorded in `send_run_decision`, which is never changed and deleted only with the job. The body is `{ students: [{ correlationId, version }] }`: 1 to `MATCH_REVIEW_STUDENT_LIMIT` students with distinct correlation ids (1–128 characters, no NUL), each with the `version` of the match the page showed. It admits two kinds of student, together if need be: a ready student, whose current match is in no send run, and a run-failed student, whose current match's send runs have all ended in `error`, including a failed launch. A run-failed student is sent again with the same decision row and `version`, since no decision can follow a send. It needs `job.match-results.submit`, which every role has, and across tenants also `job.metatenant.match-results.submit`, which only support users have. Like decisions, it works only on `fuzzy` jobs, and the body is validated first.

A submit is all or nothing: one transaction on the session client, so the send run's `created_by_id` is the submitter. Any refusal writes nothing, and a stale `version` is reported before anything about the student's decision. After commit, `RunsService.launch` launches the send run as `startJob` launches a full run. A failed launch marks the run `error` with `failed_to_start_executor` and returns `launched: false`, and the submit still stands: its students are `run-failed`, and can be submitted again. A launch that fails after the task has initialized is reported as launched (see **Done** above).

| Status | Meaning |
|---|---|
| 201 | `{ runId, launched }`: the send run's id, also when its launch failed, and whether it launched |
| 400 | The body doesn't match the DTO |
| 401 / 403 | Not logged in, another tenant, no privilege, or not a `fuzzy` job |
| 409 `full_run_not_done` | The job's full run hasn't succeeded. Its results are what was reviewed, and its files are what the send run delivers from |
| 404 `not_found` | The job has no student with one of the correlation ids |
| 409 `decision_changed` | A `version` isn't the student's current decision's, including for an undecided student |
| 409 `not_a_match` | A current decision isn't a match |
| 409 `invalid_school_years` | A match's basis has no `school_years` array of integers in its roster details |
| 409 `already_submitted` | A student is in a send run that isn't `error`: they're `reprocessing` or `reprocessed`, as when two reviewers submit the same student |
| 500 | An unexpected failure, logged with the job id and the cause, never the message. Only recording a failed launch can fail after the commit, leaving the send run `new` with its decisions submitted, so a retry gets `already_submitted`. Its students read `reprocessing` and can't be resent until support marks the run `error` |

The coded errors have the decisions' body, `{ statusCode, code, message }`. Every 409 but `full_run_not_done` adds `indices`, the failing positions in `students`. For `decision_changed` and `already_submitted` the page refetches, and the reviewer can leave those students out and submit the rest; for `not_a_match` and `invalid_school_years` they can also exclude them. None names a student.

Two rules have no database constraint: every send of a student delivers the same decision row, and a student is in at most one send run that isn't `error`. A resend delivers the row again, so a decision row isn't unique in `send_run_decision`. Everything that creates a job's runs or writes its decisions takes the job row's lock first, with `lockJobRow`: submit and `startJob` take `FOR NO KEY UPDATE`, which doesn't block ingestion's foreign-key checks as `FOR UPDATE` would; a decision takes `FOR SHARE`, so decisions wait out a submit but not each other. The decision insert's guard refuses a student any of whose decision rows is in a send run, so any new decision writer must go through it.

Job reads (`GET /api/jobs`, `GET /api/jobs/:jobId`) carry `idMatchingMode`, every run with its `kind`, and `studentMatchCounts`, the review read's `counts` from the same query. Their `total` is zero until the full run succeeds; after that it never goes down. Status is computed by `GetJobDto` from these, so `toGetJobDto` requires the counts: set them with `StudentMatchReviewService.withStudentMatchCounts`, whose single query reads only the given jobs.

A job's status is its full run's (`fullRun`), so a send run never stands in for the job. A job's latest run of a kind is the one with the highest `id`, since `created_on` is its transaction's start time. A successful full run makes the job `complete with errors` if it has outstanding students (below), ID-based unmatched students from the full run, or failed records the bundle reports on in the job's combined summary. The combined summary (`combinedSummary`, which `resourceSummaries` and `resourceErrors` read) is one summary in a run summary's shape, with each resource's record counts summed over the full run, when it is `success`, and each successful send run, which deliver disjoint students. A failed send run's partial loads are left out, since its students are `run-failed` until sent again. The job page's status updates and errors (`/status-updates`, `/errors`), its start date and the jobs table's order are the full run's too.

The mode decides who reads the results and whether they affect the status:

- **`id_based_fuzzy_background`**: only `PartnerAdmin` and `SupportUser`, through `job.match-results.background.read`. The mode exists for them to check suggestions before a partner switches to fuzzy. The ID-based run has already delivered, so nothing can be decided and the counts leave the status alone.
- **`fuzzy`** (and `id_based`): any user with `job.match-results.read`. In fuzzy mode, outstanding students make a successful full run's job `complete with errors` (above), which can be marked resolved, as with unmatched student IDs. The outstanding students are `toReview + ready + reprocessing + runFailed`: a saved match delivers nothing on its own, and a send run's students aren't done until it succeeds. Excluded and reprocessed students aren't outstanding. A failed send run counts only through its run-failed students, so sending them again successfully clears it.

### S3 Path Structure

```
{partnerId}/{tenantCode}/{schoolYearId}/{jobId}/input/{templateKey}__{fileName}
{partnerId}/{tenantCode}/{schoolYearId}/{jobId}/output/{artifactFileName}
{partnerId}/{tenantCode}/{schoolYearId}/{jobId}/output/send_run_{runId}/{artifactFileName}
__rosters/{partnerId}/{tenantCode}/{schoolYearEndYear}/*
```

## Development Conventions

- **Commits**: lowercase subject + body explaining the "why"
- **API**: Controllers and services may use Prisma directly, including for transactions and raw SQL; there is no separate repository layer. Keep straightforward endpoint-specific reads, writes and orchestration in the controller. Extract a service when it owns substantial or reusable behavior, such as an external integration; avoid services that only wrap Prisma calls or mirror a controller.
- **Transactions on the session client** (`PRISMA_APP_USER`): `$transaction(fn)` is one real transaction, attributed to the logged-in user for the audit triggers (`created_by_id`). Use it for locked writes and for writes that must commit together. The array form, `$transaction([...])`, is refused: each operation sets the user in its own transaction, so it couldn't be atomic
- **Error handling**: When logic belongs in a service, return result objects (`{ status: 'SUCCESS', data }` / `{ status: 'ERROR', code }`) for expected failure modes; unexpected errors throw. Controllers map error results to HTTP exceptions. Services should not import or throw HTTP exceptions. Endpoint-specific logic can stay in the controller and use HTTP exceptions directly; this convention does not require adding a service.
- **DTOs**: DTO classes in `app/models` belong at the controller: they validate what comes in, whitelist what goes out (`@Expose`) and are the contract the FE imports. Services work in domain types: Prisma models, or a type the service declares when it adapts an outside system, as `ExecutorLogsService` does. A service may take a validated inbound DTO, but shouldn't return or build an outbound one; the controller serializes it (`toGet…Dto`), and the serializer's input type checks the shapes match. Services that return DTOs predate this; change them when you touch them.
- **FE**: Chakra UI v2 with custom design tokens; prefer inline readable code over extracted helpers for short logic
- **FE colors**: use the theme's color tokens (`app/fe/src/app/theme/index.ts`), not new hex values, and keep text at WCAG AA contrast (4.5:1) against its background. That rules out light accents like `blue.200` as text on white, and dark panels in the light UI
- **Icons**: `app/fe/src/assets/icons/`
- **Data fetching and suspense**:
  - Critical data → `useSuspenseQuery` in the component, `ensureQueryData` in an ancestor loader.
  - Optional data → `useQuery` with a fallback value. Optionally `prefetchQuery` in a loader to warm the cache.
  - Never `useSuspenseQuery` on a query only reached via `prefetchQuery` — a failed prefetch will re-suspend.
  - Scope prefetches to the route that needs them, not `__root`.
  - Always `await` or `return` a prefetch from the loader — fire-and-forget won't warm the cache in time. Pair `prefetchQuery` with a soft fallback (`data ?? default`) in the component, since errored prefetches leave the cache empty.
  - Per-major-route pending/error UI via TanStack Router's `pendingComponent` and `errorComponent` (set on the section's parent route, e.g., `/ods-configs`). Route-level pending covers all sub-routes; the top-level React `<Suspense>` in `app.tsx` is only a safety net for unexpected suspends.
- **Documentation**: When changing behavior described in nearby docs (README.md, AGENTS.md, code comments), update the docs in the same commit. When creating a commit, review changed files for references to documentation and flag any that may need updating.

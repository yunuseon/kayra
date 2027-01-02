# kayra — AI assistant guide

You are working in **kayra**: a self-hosted app platform (Traefik + Authelia + Registry + BuildKit + a small deployer, deployed to Hetzner, home machines or Multipass VMs via Ansible/OpenTofu) and the CLI that runs it. kayra is the **engine**; a **fleet** — a repository holding `servers/`, one folder per server — is its configuration, and apps live in their own repositories as plain data. kayra knows no fleet and no app by name.

Read this file before making infrastructure, CI/CD, or compose changes — there are non-obvious load-bearing rules below that have already cost real time.

Open work lives in GitHub issues.

## Where this repo lives: GitHub

`github.com/yunuseon/kayra` — public, MIT-licensed (`LICENSE`). Issues, pull requests, checks and releases all happen there.

- **A change:** branch off `main`, push, open a PR (`gh pr create`). The checks (`.github/workflows/checks.yml`: `run.sh --platform`) run on the PR. Commits carry a DCO sign-off (`git commit -s`, see `CONTRIBUTING.md`).
- **Releases** are tags `vMAJOR.MINOR.PATCH`, cut from `main` after bumping `version` in `package.json`: `release.yml` publishes `@yunuseon/kayra` to npmjs.org through trusted publishing (no token; provenance included). `0.x` while the fleet contract may still change in any release; a fleet pins the version it runs.
- **Dependencies** arrive as Renovate PRs (`renovate.json`): Renovate runs daily as a workflow here (`.github/workflows/renovate.yml`), self-hosted with the secret `RENOVATE_TOKEN` (a fine-grained token on this repository), not as the hosted app. Its commits carry the DCO sign-off (`commitBody`).

---

## Repo layout (load-bearing)

The engine only: it knows no fleet and no app by name. A fleet is the directory holding `servers/` (`FLEET_ROOT`); kayra finds it from the working directory and never derives it from its own location (`KAYRA_ROOT`).

| Path | Concern |
|---|---|
| `ansible/`, `compose/`, `terraform/`, `cloud-init.yml.tpl`, `hosts.conf` | The platform: Traefik, Authelia, Registry, BuildKit, the builder and the deployer, Ansible roles, OpenTofu modules, cloud-init |
| `cli/src/deployer/` | The deployer: the builder and deployer daemons and their `ctl` — the one pipeline every app runs |
| `ci/` | The compose-policy tests, the checks (`ci/checks/`) |
| `cli/` | kayra, the CLI: every server's lifecycle — the only layer that touches both host setup and apps |
| `site/` | The docs site (Starlight on GitHub Pages): pages in `src/content/docs/`, the architecture model in `model/*.c4` (LikeC4) |

Shell scripts live in three places, by **where they run**:

| Path | Runs on |
|---|---|
| `scripts/local/` | the operator's machine, called by kayra (`require-main.sh`, `certs.sh`, `setup-hosts.sh`, …); a script reading the fleet's files takes `FLEET_ROOT` from kayra |
| `scripts/server/` | the server: installed to `/opt/platform/bin` by the platform role (`app-apply`, `app-remove`, `app-purge`) |
| `scripts/platform/` | the builder or the deployer, copied into their images (`resolve-images.sh`, `compose-policy.sh`, `registry-gc.sh`) |

App-specific code does **not** belong here: no app a fleet registers may be named apart from comments (checked by the fleet's checks, `run.sh --fleet`).

---

## CLI (`kayra`)

`cli/` is kayra: TypeScript run by Node 24's type stripping, [Optique](https://optique.dev) for arguments. The repo root is the npm package `@yunuseon/kayra` (the CLI plus every engine file it uses); a checkout runs `cli/src` as is, the published package `cli/dist`, compiled at `npm pack`/`publish` (Node strips no types inside `node_modules`). `bin/kayra.js` picks one. Once per machine:

```bash
npm ci                  # and after a lockfile change
npm link                # `kayra` on PATH (again after switching Node)
kayra doctor                           # tools, age keys, home servers' SSH
```

**Common flows** (from anywhere in a fleet; server names complete in the shell):

```bash
kayra up shop-test           # provision + host setup + apps + /etc/hosts
kayra deploy shop-test       # host setup + apps, no re-provision
kayra setup shop-test        # host layer only (the playbook for its kind, then its own setup.yml)
kayra plan shop-prod         # what provision + setup would change, changing nothing
kayra access                 # who can get in to each server; changes nothing
kayra drift                  # are the servers still as the fleet says? every one at once
kayra validate               # the fleet beyond its schemas (secrets, apps, stacks, routes)
kayra verify shop-prod       # does it work as users see it (deploy and up run it at the end)
kayra apps shop-test         # register every app (config, secrets, jobs)
kayra ssh shop-test          # SSH into it
kayra down shop-test         # destroy
kayra status                 # every server: address, SSH, login (--offline, --json)
kayra setup shop-prod --dry-run   # any command: print the plan, run nothing
kayra setup shop-prod -v          # any command: playbooks with Ansible's own output
kayra deploy --help               # a command's arguments, the fleet's servers, examples
```

`kayra init` starts a fleet where there is none (`core/fleet-init/plan.ts`: the files, pure; `cli/src/fleet-init.ts` generates the secrets and writes them, so none is in a plan or a log); the getting-started page follows it, and a setting a first server cannot do without goes into both. Also `provision`, `hosts`, `adopt`, `backup test`, `app purge|runs|logs|deploy|rollback`, `job`, `certs`, and `app check [dir]`, the one command that runs outside a fleet: in an app's repository, it runs the image plan and the compose policy as the builder and the deployer do (`scripts/local/app-check.sh`, bash 3.2-safe), so a refusal shows before a push. App repos are cloned locally (`.cache/apps`) with the operator's own git credentials (`gh auth setup-git`). App development happens in each app's own repository.

- **A fleet pins its kayra:** `@yunuseon/kayra` as an exact dev dependency in the fleet's `package.json`. Whatever `kayra` is on PATH hands over to the fleet's `node_modules/@yunuseon/kayra` (`bin/kayra.js`), so the version the fleet pins is the one that runs. To try a kayra checkout against a fleet: `npm link @yunuseon/kayra` in the fleet.
- **One version for the Mac and the servers:** the server runs what the Mac's kayra copies to it — compose files, Ansible, the deployer's code and its scripts — so the version the fleet pins is the one the server runs. Nothing on the server loads kayra from git. Releases: bump `version` in `package.json`, merge, tag `v<version>` (release.yml publishes to npmjs.org).
- **A command is pure:** `(engine, server) => Result<Plan>`, a readonly list of steps: `run` (with env, and `$(…)`-style substitutions resolved when it runs; its stdout shown, discarded, or drawn by the client as a `DeployerAnswer`), a `check` (a guard stops the plan; doctor's report and go on), `confirm`, `note`. The interpreter (`core/interpreter/`) is the only code that runs anything.
- **Two roots:** the engine (`KAYRA_ROOT`, `kayra`) and the fleet (`FLEET_ROOT`, the directory holding `servers/`) are named apart everywhere, so the engine can live elsewhere (A2). kayra passes `FLEET_ROOT` to the local scripts; Ansible has `kayra_root` (above the playbooks) and `fleet_root` (above `server_dir`). Never derive one from the other.
- **Every server is validated whenever kayra loads the fleet** (`parseServer`): kind, target, domain, apps, inventory or `terraform/`, that `secrets.yml` is SOPS-encrypted outside multipass, and every file against its schema. A broken file anywhere stops every command.
- **A setup is up to three playbooks** (`hostPlaybooks` in `core/recipes/host.ts`), each a step of its own: the kind's (`custom` has none), the server's own `setup.yml` from the fleet, and `ansible/playbooks/finish.yml` (backup, monitor, version) last, since the backup's dumps join the networks of what the other two run. Only `setup.yml` runs with the fleet's `roles/` on the roles path: in one run, a fleet role could stand in for a role of the platform's by its name.
- **What a fleet sets up itself stays the fleet's:** kayra gives `setup.yml` the guards, the secrets and the plan, and knows nothing of what it does. Before adding a role, a kind or a setting, ask whether someone running their own apps would want it; if not, it is a role in a fleet. Settings kayra does not know pass only where `setup.yml` or a fleet role uses them (`checkVars`).
- **No playbook runs for a server its `inventory.ini` does not name** (`inInventory` in `core/recipes/steps.ts`, a guard asked when it runs, since `up` provisions first): Ansible would match no hosts, do nothing and succeed. `setup`, `plan`, `apps`, `adopt` and `app purge` carry it; `plan` of a server not provisioned yet ends after OpenTofu's plan and says so. A platform server whose `secrets.yml` lacks what Authelia does not start without (`missingSecrets`, `core/fleet/secrets.ts`) is refused by `setup` and `plan`, and is a problem to `validate`.
- **Every setup records which kayra ran it**, last (`kayra-version` role, in `finish.yml`): kayra passes its version as `-e kayra_version=…` and where to keep it as `-e kayra_dir=…` (`/opt/kayra`, or a custom server's `kayra_dir`; `kayraDirOf` in `core/fleet/parse.ts`, which status reads too). Ansible never reads it from the repo.
- **`kayra plan <server>`** shows what `provision` and `setup` would change and changes nothing: `tofu plan`, then the setup playbook with `--check --diff`. Not tied to `main` — it previews a branch against a server. So every role must run in check mode: **a task that only reads (a lookup, a `GET`, a status command) gets `check_mode: false`**, since Ansible skips commands and `uri` there and later tasks read their results; **a file task whose content holds secrets gets `diff: false`** (or `no_log`), or `--diff` prints them.
- **`kayra verify <server>`** checks a platform server as its users see it (`scripts/local/verify.sh`): from the Mac, each name pinned to the server's address, `auth.` answers, the platform's pages send a browser to the login (a 403 means Authelia runs rules without that host), every certificate is real (never `TRAEFIK DEFAULT CERT`), an unsigned webhook is refused, every app hostname answers without 5xx; over SSH, the registrations match `server.yml`, every container runs and none is unhealthy, each app runs the images its live release was built as, no app's last run failed, no alert is open. A server set up by another kayra than the one that runs (`KAYRA_VERSION`) is noted, not failed: it works, and a rollout reaches servers one at a time. The probes retry for `VERIFY_WAIT` seconds (150) for certificates that are still coming. `deploy` and `up` run it last on platform servers, so a deploy that leaves a server broken fails. Each way a server has broken is a case in `ci/tests/verify/run.sh` (stubbed curl, openssl, ssh); a new one gets a case.
- **A server's monitor** (role `monitor`, with `monitor` in its `vars.yml`, either kind; a custom server cannot be in `watch`, its pages go in `extra`): Gatus in `/opt/monitor`, checking every minute what `scripts/local/monitor-endpoints.sh` derives for each server in `monitor.watch` — from the same sources as `verify` (`hosts.conf`, the apps' routes), plus `deploy.<domain>/health` with that server's token (`monitor_health_tokens`) — and `monitor.extra`. kayra passes the script's JSON to the playbook as `-e`; each name is pinned to its server's inventory address (`extra_hosts`), so names only a private DNS knows resolve from outside that network too. Requests go as a browser (`Accept: text/html`), or Authelia answers 401 instead of the login. Alerts go to the notifier's ntfy after three failures, again every 24 hours while it lasts, and on recovery. On a platform server its page is `status.<domain>`, behind the login (Gatus on `platform-internal` with its Traefik labels); `status` is in `hosts.conf`, so no app takes it, but `verify` and the monitors expect it only where a monitor runs. Each output of the script is a case in `ci/tests/monitor/run.sh`.
- **A server's backup** (role `restic-backup`, with `restic_backup` in its `vars.yml`, either kind): restic over SFTP from a compose stack in `restic_backup.dir`, its paths mounted read-only and asserted to exist, `restic_backup.postgres` dumped first over each database's network. It runs in `finish.yml`, after the server's own `setup.yml`, so those networks exist. `kayra backup test <server>` starts the restore test and follows it.
- **Apps' databases are backed up only where a server asks** (`restic_backup.app_databases`, a cron spec; opt-in, never a default): an app declares them in `app.yml` (`databases: [{service, name}]`, into its registration), the deployer's `databases` job dumps each with `pg_dump` **inside its own container** over the local socket (`scripts/platform/database.sh`), so no password travels, and the backup takes `backups/databases/` along. `kayra app restore` has the backup fetch a snapshot's dumps into `backups/restore/`, then the deployer put them in place (`deployer/runs/databases.ts`): loaded beside the one in use while the app serves, then the app stopped, both renamed in one transaction (the old one stays as `<name>_before_restore`), and the last good release deployed, whose migrations catch up. A restore cut short after the app stopped deploys that release again (`resume`). `test/lab/restore.sh` practises it, a lost server included.
- **`kayra validate [server]`** checks what the schemas cannot: every unknown key in `secrets.yml` must be used by `vars.yml`, or by the server's own setup; each app's `app.yml` (from `.cache/apps`) against the fleet's values for it; each redirect against the apps' routes; that `secrets.yml` is encrypted to exactly the recipients `.sops.yaml` names. `secrets.yml` is read without its key (`core/fleet/secrets.ts`: SOPS leaves keys and each value's type in plaintext), so the fleet's CI checks it too; apps only where cloned — otherwise noted as not checked. Each finding is `passed`, `problem` or `unchecked`, with a hint saying what to do; the view groups them per server under a mark and ends with a summary; exit 1 on a problem. The fleet's checks run it (`fleet:kayra-validate`).
- **`kayra status`** knows a server's address from its `inventory.ini` where there is one (a home server's is hand-written), else from OpenTofu's `server_ip` if the state holds a machine (`hcloud_server`, `multipass_instance`; a storage box is none). Then every server is probed at once, through `Network` (`core/adapters/network.ts`, the adapter): a TCP connect to SSH (2 s; refused is `off`, an on-demand SSH), once it is open the version file its setup wrote, over SSH in batch mode (the `KAYRA` column: another than the kayra that runs is marked with the pin) and the fleet's commits its last `setup` and `apps` ran from, and on platform servers HTTPS on `auth.<domain>/api/health`. On a terminal the table appears at once on stderr and its cells fill in (`watch`, in `clients/cli/terminal.ts`), then the finished table goes to stdout. `--offline` asks only OpenTofu: the golden case runs it, since probes are not deterministic.
- **Merged, not deployed** (the `WAITING` column, `core/status/waiting.ts`): `setup` and `apps` get the fleet's commit (`scripts/local/fleet-commit.sh`, `-e fleet_commit=…`) and record it last, beside the version; `kayra plan` passes none, or every preview would show it as a change. Status fetches `origin main` (the one thing it changes, behind the `History` port) and counts the commits on main's own line that touch what each record covers (`coveredPaths`). A new file of the fleet's that a playbook reads belongs in there.
- **`kayra drift [server]`** (`core/drift/`) runs the preview for every server at once and reports only what differs: `tofu plan -json`, and the playbooks with `--check --diff`, whose changed tasks the output plugin writes to the file `KAYRA_CHANGES` names, one JSON line each. It is only worth something while an untouched server shows nothing, so **a task that reports a change on every preview is a bug**: the plugin leaves out a finished run-once container (one another container awaits with `service_completed_successfully`); anything else is fixed in its role. What fetches (`beforeComparison`) runs one server after the other: two fetches in one repository trip over each other's ref locks. The lab changes a server by hand and expects to read it here.
- **Who may log in over SSH** is the setting `operators` (a name to public keys), applied by role `ssh-access` in `finish.yml`, either kind: the login user's keys become exactly those, `authorized_keys2` goes. A server's key is otherwise set once, at creation. Before it changes anything the role asks `ssh -v` which key this run logs in with and refuses a list without it: never weaken that guard, or a typo locks the operator out. Unset, the keys stay as they are.
- **`kayra access [server]`** (`core/access/`) says who gets in: the keys of every account with a login shell, read over SSH (`Network.run`) and matched to `operators` by fingerprint, what else sshd accepts, the age keys `secrets.yml` opens with against `.sops.yaml`, and the names of the staff logins. It exits 1 unless everybody is named by the fleet and all of it was read: what it could not read it says, never passes.
- **`--json`** on `status`, `drift`, `access` and `validate`: one document on stdout, nothing on stderr; the shapes are documented in the site's CLI reference. Add fields freely; renaming or removing one is a change a release must call out.
- **Settings are a registry** (`cli/src/core/fleet/settings.ts`): every variable a role reads from a fleet, with its kinds, type, description and whether it is secret. From it come the schemas (Zod): `server.yml` and `vars.yml` strict (an unknown key is an error, with a "did you mean"), a secret in `vars.yml` refused, nested structures typed but open; `defaults.yml` any kind's settings; `secrets.yml` its known keys typed. Also the JSON Schemas for editors (`schema/`, in the package) and the docs' settings page. **A role reading a new variable from the fleet gets its entry in the same PR**, or every fleet setting it is refused; then `npm run schemas` (a test fails while `schema/` or the page are stale). A value that never varies is not a setting.
- **Golden tests:** `test/golden/record.sh <out>` runs `test/golden/cases` against a fixture fleet with ansible, tofu, ssh and the local scripts stubbed, recording argv, Ansible env, stdout and exit status; `cli-test` holds kayra to `expected/`. It was recorded from the justfiles kayra replaced, which proved the two equal. Re-record a case only for a change meant to alter it, and read the diff.
- **Output is spans of meaning, painted at the edge** (`core/text/spans.ts`; drawing and the terminal's painting in `clients/cli/`): a `Line` is spans with a `Tone` (`ok`, `bad`, `muted`, …) and maybe an `href` (an OSC 8 link where `Screen.links`), never escape codes; tables with `table`/`fit` (`clients/cli/text.ts`); `main.ts` paints each stream by its own `Screen` (`FORCE_COLOR`, `NO_COLOR`, a TTY), so tests compare plain text. **stdout is what a command reports, stderr what is around it**: `framed` puts a heading, each step (titled: every `run` has one) with its time, part headings (`partOf`: the commands a longer one is made of) and a footer on stderr, which is why the golden tests, recording stdout, never see it. `ssh`, `app` and `job` run `silent`: their output is the point. Renderers are pure; only `clients/cli/terminal.ts` (spinner, escapes) and `main.ts` touch a stream.
- **The deployer's answers are data, drawn by kayra:** `ctl runs|rollback <app> --json` (`deployer/ctl/answers.ts`, every time ISO 8601) is what a `run` step with a `DeployerAnswer` captures, and the command line's `clients/cli/views.ts` draws it (through `Io.draw`) (`app runs`, `app rollback` without a commit; `app logs` marked, the same bytes when uncoloured). Between a kayra bump and the server's `kayra deploy` a newer kayra asks an older ctl: an answer a view cannot read is printed as it came (an older ctl refuses `rollback <app> --json`, deploying nothing). A new answer gets its type in `deployer/ctl/answers.ts`, its schema in `core/ctl/answers.ts`, its view in `clients/cli/views.ts`, and a case in `cli/test/deployer/ctl.test.ts`.
- **Help is Optique's, arranged in `clients/cli/parser.ts`:** commands in `group()` sections (on a server, apps on a server, the whole fleet; `sectionOrder` keeps that order), a brief per command, a `description` and an examples `footer` where they help, `runOptions` for the program's brief, examples and docs link. Global options sit in a `merge` beside the commands, not in an `object` around them: `object()` drops a command's description and footer from its help page. Server names are a `choice()` with `suggest: "nearest"` (a "did you mean"), shown in help by `showChoices`. Errors come without the usage above them (`aboveError: "none"`): the root's would bury them.
- **`-v`/`--verbose` is a plan transform** (`verbose` in `core/recipes/steps.ts`): every `ansible-playbook` step gets `-v` and `ANSIBLE_STDOUT_CALLBACK=default`, so `--dry-run` and the golden tests see it.
- **Brands for every meaningful string** (`cli/src/core/fleet/brand.ts`, the only file where `as` is allowed; arguments are minted by the command line's Optique value parsers, `clients/cli/values.ts`); errors are `Result` values, not exceptions.
- Strictest tsconfig, `typescript-eslint` strict + `eslint-plugin-functional` (no `let`, no mutation). An inline `eslint-disable` says why. Lint runs with `NODE_ENV=test`, which turns off the plugin's process-wide immutability cache: keyed by a generic's declaration, it made results depend on the order files were linted (RebeccaStevens/is-immutable-type#625). Slower, but every run finds the same. Dependencies are pinned exactly (`.npmrc`).
- The checks run `cli-typecheck`, `cli-lint`, `cli-test`. Locally: `npm run typecheck|lint|test` at the root.

### Core and clients

`cli/src/` is one engine and the clients around it; lint (`no-restricted-imports` in `cli/eslint.config.ts`) keeps them apart:

- **`core/`**, by domain: `fleet/` (brands, the model, parsing and loading the fleet, the settings registry, schemas and their docs), `plan/` (steps as data, and how --dry-run says them), `recipes/` (each command's plan), `interpreter/` (runs a plan: processes, questions and secrets, ptys), `operations/` (the catalog and the one way in), `status/`, `drift/`, `access/` and `validation/` (what those find), `ctl/` (the deployer's answers as kayra reads them), `adapters/` (OpenTofu, the network), and `text/` (spans of meaning, durations). The core returns data and its own messages as spans; drawing is the clients': views, tables and the status and validate reports in `clients/cli/`, their JSON in `clients/wire/` (the API answers it, the CLI's `--json` prints it), a deployer's answer drawn through `Io.draw`. It imports no client; of `deployer/` only types (ctl's answers are its wire format).
- **`clients/cli/`**, **`clients/api/`**, **`clients/ui/`**, **`clients/mcp/`**: the command line (Optique, the terminal's painting, frames, spinners), the HTTP API, the browser side's assets, the MCP server for agents. No client imports another.
- **`clients/wire/`**: the JSON every machine client speaks: its zod schemas (`schemas.ts`), the generated contract, the status and validate shapes, the queries' answers. Any client may import it; it imports no client.
- **`main.ts`** and **`serve.ts`** compose them (`kayra mcp` in `main.ts`); **`deployer/`** runs on servers and imports neither.
- **`lib/`** is what any TypeScript project could use, knowing nothing of kayra: `Result`, `typed`, the `Brand` type, a schema as a constructor (`minting`), YAML as values, "did you mean". Everything may import it; it imports none of the above. Ansible copies it next to the deployer, whose image installs no packages: the deployer may not import the modules that use one (`schema.ts`, `yaml.ts`; lint says so).
- **A fleet file's schema is its parser:** `server.yml` and `app.yml` are parsed by their Zod schemas in `core/fleet/settings.ts`, built from the brands' schemas in `core/fleet/brand.ts` (`appNameSchema`, `domainSchema`, …), so the rule a name follows is written once and reaches the editors' JSON Schemas (`io: "input"`) as a pattern. A brand's constructor is minted from its schema (`appName = minting(appNameSchema)`). What only the server's other files can say (an inventory, an encrypted secrets.yml) stays in `parseServer`.

The command line and the agent tools (MCP) offer kayra's full feature set: a new operation reaches both, and the API dispatches whatever the catalog holds. **The browser shows status and handles deploys**, nothing else: an operation is added to it only when it is one of those two.

- **The catalog** (`core/operations/catalog.ts`) declares each operation once: its summary (every client's one line), scope, effect (`reads`, `changes`, `destroys`), kind (`plan`, `query`, `stream`, `session`) and input schema (plain JSON, zod). `core/operations/dispatch.ts` is the one way in: `invocation(name, input)` checks the input; `planOf`, `query` and `stream` run it, each a table typed over every operation of its kind, so one without an implementation does not compile.
- **Interactions** (`core/interpreter/`): questions distinguish confirmations from secrets; the CLI hides secret typing and the API records only the question. A step that reads a server's `secrets.yml` needs it (`secrets`, `core/recipes/steps.ts`: `withSecrets`, `withVariables`): the run opens it once per server through SOPS (`core/adapters/sops.ts`; one Touch ID where the age key asks), as a plaintext copy in a private temporary directory (named by `KAYRA_SECRETS`, which the playbooks' `vars_files` read) or, for OpenTofu, its `terraform` mapping as `TF_VAR_*`; the directory is removed when the run ends. A step that needs no secret opens nothing. Sudo passwords reach `setup-hosts.sh` through stdin. Interactive SSH is a `session` step: the CLI inherits its terminal; other clients supply input and receive a pty through `script`. Cancellation also releases questions and terminates child process groups.
- **Coverage is compiled in:** each client maps its own input onto invocations and holds a table `satisfies Record<OperationName, …>`; the command line's is `reaches` in `clients/cli/invocation.ts`, MCP's `reaches` in `clients/mcp/tools.ts` (a tool, or refused with a reason: only the interactive `ssh`). `cli/test/parity.test.ts` parses each and checks it lands on its operation. A new operation: its catalog entry, its implementation, then both tables, or nothing compiles. The browser's table is `Partial`.

### Local server (`kayra serve`)

`kayra serve` starts the browser interface (`--ui`, the default), a local program API (`--api`), or both. The browser is a view of the CLI in a browser on the operator's machine, never a second control plane: the Mac holds the fleet, the age key that opens its secrets, OpenTofu's state and the SSH keys, and nothing of that moves to a server for it.

- **One engine:** `planOf` (`core/operations/dispatch.ts`) builds the same plans as the command line; the interpreter runs them with `Io.output` (a step's output piped, no stdin) and `Io.signal` (Stop = SIGINT, SIGTERM after 10s); `reporting` (`core/interpreter/events.ts`) is `framed` as events. Guards travel with the plans: `require-main`, `latest-state`, `down`'s typed name.
- **The server** (`cli/src/serve.ts` composing `clients/api/` and `clients/ui/`, node:http, no runtime dependency of its own): 127.0.0.1 only; admission (`auth.ts`) wants this listener's Host on every request (DNS rebinding), its Origin on cookie-authenticated writes, the launch token (a cookie named per port) on the API. A change to a server that is not multipass needs its name in the request, checked here, not only in the browser. One run per server; runs are recorded as JSON lines under the fleet's `.cache/ui/runs/`. Sudo passwords are secret questions answered in the client; their answers never enter the run record.
- **The API** lives at `/api`, without a separate API version: the fleet's pinned kayra defines the contract, and upgrades replace the API and bundled UI together. `GET /operations` exposes the catalog; `POST /operations/<name>` dispatches plans, queries, streams and terminal sessions. Plans support previews, `verbose` and `dryRun`; runs replay over SSE or NDJSON. Real-server changes still require an explicit name, and the plans retain their own guards and typed confirmations.
- **Program access** is opt-in (`--api`): the launch writes `.cache/serve.json` with URL, bearer token and pid, mode 0600, and removes it on shutdown. The browser uses an HttpOnly, SameSite=Strict cookie. Every request needs this listener's Host; cookie writes need that host's exact Origin. Bearer writes require no Origin. No CORS.
- **The contract** (`clients/wire/contract.gen.ts`), OpenAPI (`clients/api/openapi.json`) and API reference (`site/src/content/docs/reference/api.md`) are generated by `npm run contract`. The reference renderer (`cli/scripts/api-reference.ts`) takes the OpenAPI document; update its guide there. `web/` imports only the generated types; the server assigns its results to them, and tests reject stale artifacts. Query serializers are typed over the complete catalog's query names.
- **What the browser offers:** `web/src/operations.ts` (`reaches`): `plan`, `verify`, `validate`, `doctor`, an app's runs, log and releases, and `deploy`, `app.deploy`, `app.rollback`; `setup` only on a server without the platform, where it is the deploy. Forms are built from each operation's JSON Schema; the parity test round-trips CLI samples through them and refuses an operation that destroys. Fleet and server action bars and ⌘K open the same form. Questions use password fields for secrets and expose HTTP failures without retaining answers.

- **`web/`** is its own npm project (Preact, `@preact/signals`, Vite; exact pins), built at `prepack` into `cli/dist/browser` (never `cli/dist/web`: that is where tsc puts the server's own modules, and the build empties its directory; 0.16.0 shipped that way and did not start), served from `web/dist` in a checkout. Same strictness as the CLI: its lint config reuses the CLI's rules from the root's `node_modules`, with signals' `.value` and the DOM's objects exempt. Pure modules (the router, the SGR parser, the run reducer, the palette's matching, the status cells) are vitest-tested; the one place a server answer takes a type is `api.ts`'s `trusted`. Dev: `kayra serve --port 7700 --no-open` beside `npm --prefix web run dev` (Vite proxies `/api` as if from kayra serve's own page).
- Test the browser against a fixture fleet or a Multipass lab, not a real fleet's `kayra serve`.
- The checks run `web-typecheck`, `web-lint`, `web-test`, `web-build`.

### MCP (`kayra mcp`)

`kayra mcp` serves the catalog to an agent (Claude Code) as MCP tools over stdin and stdout: `clients/mcp/`, on the official SDK's low-level `Server` (`@modelcontextprotocol/server`), so tools/list and tools/call stay kayra's and go through `invocation()`. A fleet's `.mcp.json` starts it (`{"kayra": {"command": "kayra", "args": ["mcp"]}}`); nothing listens on a port. The site's MCP reference says what an operator sees.

- **stdout is the protocol.** Nothing in the `mcp` branch of `main.ts` writes there; every step runs with `Io.output`, so no program inherits kayra's stdio.
- **A tool per operation**, named after it with `.` spelled `_` (Claude's API takes no dots). Its input is the catalog's, `server` narrowed to the fleet's names (the CLI's `choice()`), plus `dryRun`/`verbose` on plans. Annotations from the effect (`readOnlyHint`, `destructiveHint`); `destroys` also carries `_meta["anthropic/requiresUserInteraction"]`, so Claude Code asks on every call, in every mode.
- **Results:** a plan's run as plain text (each step, its output, the footer; `render` for `dryRun`), a tool error when it failed *or stopped* (for an agent, declined is not done); queries and `status` in `clients/wire/`'s shapes as structured content; a progress notification as each step begins.
- **Questions:** a plan's `confirm` steps (the typed name before `down` on Hetzner) are asked up front, as MCP's multi-round-trip `inputRequired` form elicitations, answered in Claude Code's dialog by the operator and never seen by the model; the SDK's shim serves the same code to 2025-era clients. **Secrets are never asked:** SOPS opens `secrets.yml` with the operator's age key (any Touch ID is on the operator's Mac, not in the dialog); a sudo need stops the step and says how else to give it (a cached sudo, a terminal).
- **One change per server at a time** in the process (Claude calls tools in parallel); cancelling a call aborts the plan as Ctrl-C does.
- `cli/test/mcp.test.ts` drives it with the SDK's client, in memory in both protocol eras and spawned over stdio.

---

## The fleet contract: one folder per server

What a fleet holds (`server.yml`, `vars.yml`, `secrets.yml`, `apps/`, `terraform/`), where a value goes, the kinds and targets, adopting a server and testing a branch against a multipass one: the site's `site/src/content/docs/concepts/fleet.mdx`, the one copy. Read it before changing what kayra reads from a fleet. What it means for kayra's own code:

- `kind` picks the playbook (`ansible/playbooks/<kind>.yml`; `custom`: only the server's own `setup.yml`, which any server may have); only `platform` servers run apps.
- **Hetzner servers only change from `main` as merged, with a released kayra.** Every kayra command deploys the local checkout; `require-main.sh` makes `provision`, `adopt`, `setup`, `apps` and `app purge` refuse a hetzner or home server unless the fleet's checkout is a clean `main` equal to `origin/main` (other servers' folders may be dirty — that is where test pointers live) and its kayra is the pinned package, not a link; nor while the server's `setup.yml` or anything under `roles/` is unknown to git. A secrets edit for prod therefore goes through a PR before it is deployed. Never add a bypass: deploying a feature branch to prod once turned the platform's own checks off there.
- **The upgrade lab, before a platform change merges:** `bash test/lab/upgrade.sh` (about 15 minutes, on the Mac: Multipass, mkcert, OpenTofu, Ansible). A throwaway fleet in a temp directory brings a Multipass server up at the **last release**, deploys the fixture app (`test/lab/app`) by a signed webhook, upgrades the fleet's kayra to this checkout and `kayra deploy`s (which ends with `kayra verify`), then: a new commit by webhook, the same commit again (`CACHED`), a commit the compose policy refuses (the old one keeps serving), a rollback, the registry GC, `kayra verify`. What broke on real servers broke on upgrades, not fresh installs; a bug found there gets a step here. After a failure the VM, the fleet and the log are kept (it prints where); `--keep` keeps them after a pass too, `--from <version>` starts elsewhere. The fixture app is served over git's smart HTTP from the Mac (`test/lab/git-http.py`), which is why a multipass server may clone `http://` repos and nothing else may.

---

## Apps: the contract (read before touching any app or pipeline)

An app is **data**. It never contains a pipeline, Ansible or platform config — that is what lets it move to its own repo and be handed to a customer without exposing the platform.
The customer-facing version of this section is the site's `site/src/content/docs/concepts/app-contract.md` — keep the two in step.

```yaml
# app.yml, at the root of the app's repository
name: shop
compose: [deploy/compose.yml, deploy/compose.deploy.yml]
routes:                                       # <host>.<domain>[path] → a service's port
  - {host: www, service: web, port: 3000}
  - {host: api, path: /signup, service: api, port: 3000, rate_limit: {average: 20, period: 10m, burst: 5}}
  - {host: app, service: web, port: 3000, check: /healthz}   # must answer 2xx/3xx before a deploy counts
secrets: [DATABASE_PASSWORD]
config: [FEATURE_FLAGS]
blue_green: {services: {db: stable}}          # optional; without it a deploy replaces the containers in place
```

Plus, per artifact, `docker/image.json` — `{image: "<app>/<name>", dockerfile, context, inputs}`, all relative to the app root — and its Dockerfile. **The Dockerfile is the whole build**: checks such as typecheck run inside it, so the build agent needs no toolchain.

What the platform does with it:

| Step | Who | What |
|---|---|---|
| `kayra apps <server>` | platform `app` role | reads `app.yml` + `servers/<server>/apps/<app>.yml`; fails on missing values or a platform host (the routes' hosts); writes `/opt/apps/<app>/.env` (config), pipes secrets to `bin/app-apply`, writes the registration `/opt/platform/apps/<app>.json` (repo, ref, path, hosts, secret keys); then `bin/app-restore` deploys the live release again if the app runs nothing, or if the registration or `.env` just changed (`--changed`: a new domain or config reaches a running app only by a deploy) |
| push to the app's ref | builder, then deployer | the forge's webhook (a server with `webhooks: false` serves none; `kayra app hook` sets one up over the forge's REST API) or the poll (`deploy_poll`, hourly by default) queues a run: the ref to a commit, each missing content-addressed image built through buildkitd (`kayra/build`), then that exact commit deployed (`kayra/deploy`) |
| a run's deploy half | deployer | the bundle from the builder (images + the compose files and routes `app.yml` lists at the commit) checked again, **admitted** with `compose-policy.sh`, the routes written (`routes.yml`), `docker compose up --wait` (every service without a restart policy gets unless-stopped), then every route asked through Traefik (`curl --connect-to …:traefik:443`) until ready — its `check` path 2xx/3xx, else its own path below 500 — and the release recorded, or the run fails with what answered and the last good release is deployed again |
| `kayra app deploy\|rollback <server> <app> [ref]` | deployer, over SSH | the same run for any branch, tag or commit; rollback lists or redeploys release records. The run's id is given when it is asked for (`queued`; replaced while waiting: `superseded`), and `ctl` follows it to its end: log, then outcome, exit 0 only on success |
| app dropped from `server.yml`, then `kayra apps <server>` | `bin/app-remove` (via `apps-prune.yml`) | registration first (no run starts after it), containers down, secrets, `.env`, runs and release records gone; **volumes kept** — `kayra app purge <server> <app>` deletes them, and only once the app is unregistered; the next registry GC collects its images |

On the server:

```
/opt/platform/                       compose project "platform"
├── .env                             incl. COMPOSE_FILE: plain `docker compose` works here
├── apps/<app>.json                  ← the registration, by the app role: what may deploy where
├── app-secrets/<app>/<KEY>          ← written by bin/app-apply, read by the deployer only
├── runs/<app>/<id>/{meta.json,log}  ← every run, newest 50 per app (runs/_gc, runs/_renovate, runs/_databases, runs/_expiry: the jobs)
├── backups/databases/<app>/<service>/<database>.dump  ← the newest dump of each declared database; backups/restore/: what a restore fetched
├── traefik/dynamic/app_<app>.yml    ← a blue/green app's live copy, written by the deployer
├── releases/<app>/<time>-<sha>.env  ← every successful deploy: rollback and GC work from these
├── deployer/                        build context of both images: Dockerfiles + app/ (code, scripts)
└── bin/app-apply <app>              secrets on stdin → files
/opt/apps/<app>/.env                 compose project "<app>": operator config only
```

Rules that keep apps untrusted-safe:

- **The pipeline is the platform's.** Every app runs the same run (`cli/src/deployer/runs/run.ts`); nothing in an app's repository is executed except its Dockerfiles, inside BuildKit. Never let a run read a script, pipeline or hook from the app's repo.
- **Everything the operator approves comes from the registration, not from the app at the commit**: hosts (the routes' hosts) and secret keys are written at `kayra apps`. Only the compose file list and the routes are read from `app.yml` at the commit, and a route's host must be a registered one.
- **Compose files come from the commit being deployed** and are admitted before `up`. The policy (`scripts/platform/compose-policy.sh`, modelled on Pod Security "restricted") is an **allow-list** of service keys — extend it deliberately, never switch it back to a deny-list. On top: every service needs a memory limit, no bind mounts, foreign images/networks/volumes, no `traefik.*` label and no `platform-*` network, and each route to one of the app's services on one of its registered hosts. Changing it: add a case to `ci/tests/compose-policy/cases/` and run `bash ci/tests/compose-policy/run.sh`.
- **Routing is the platform's.** An app declares `routes` in `app.yml`; after admission the deployer writes `routes.yml` (`cli/src/deployer/build/routes.ts`, pure): each routed service joins `platform-public` beside the networks it has, with the Traefik labels its routes become. Never let an app write a Traefik label again: the policy that once vetted them checked names and `Host()` rules, never what the values pointed at (another app's service or middleware). A route's path and host go into a Traefik rule, so their brands refuse backticks, quotes and `$`.
- **The run's directory keeps the app's files under `app/`**, the platform's (`images.env`, `routes.yml`) beside it, so no compose file of the app can stand in for one of them.
- **Admission runs `config --no-env-resolution`.** Otherwise Compose reads `env_file` in the deployer, from any path — `/run/app-secrets/<other-app>/` included — and bakes it into the app's container. With it, `env_file` stays visible and the allow-list refuses it.
- **The deployer trusts nothing the builder returns.** The builder handles app code; the bundle it hands over is checked again (`cli/src/deployer/build/bundle.ts`: the commit asked for, images only under `localhost:5000/<app>/`, compose paths relative and inside the app, every route field by its brand and nothing else) before admission. Keep that check when the bundle grows.
- **Two networks.** `platform-public` is Traefik + apps; `platform-internal` is the builder, the deployer, BuildKit, registry, Authelia, with Traefik as the only bridge. Platform services go on `internal` with `traefik.docker.network=platform-internal`; never put one on `public` again, or every app can reach it. The platform attaches only routed services to `platform-public`, and apps can still reach each other there: an app addresses its own services on a network of its own, never across `platform-public` (`api` there is anyone's).
- **Traefik router/service/middleware names are global** — hence the `<app>-` prefix on every name `routes.ts` writes; two apps with a router called `api` would knock each other out.
- **Secrets are injected by app name**: the deployer reads `app-secrets/<app>/<KEY>` for the keys of the app it is deploying, into the environment of that app's compose commands only. An app cannot name another app's secret.
- **What is registered on a server is its set of `apps/<app>.json` files** — `apps-prune.yml`, the registry GC and both daemons read them. Never register an app any other way.
- **Never export `COMPOSE_PROJECT_NAME` in the deployer** *(checked)*. Deploys pass `-p <app>`; an exported name would beat it.
- **Known gap:** the registry is unauthenticated on `platform-internal`, and BuildKit `RUN` steps reach it, so one app's build could overwrite another app's images. Fine while every app is ours or a trusted customer's; per-app registry credentials (Zot) come before the first untrusted tenant.

### Blue/green (opt-in, `blue_green` in `app.yml`)

Operators' version: the site's `site/src/content/docs/concepts/blue-green.mdx`. The pure part is `cli/src/deployer/build/blue-green.ts`, the run `cli/src/deployer/runs/blue-green.ts`. Without the key a deploy is exactly the in-place one.

- **Three compose projects:** `<app>` holds what both copies share (`stable`: its volumes never move), `<app>_blue` and `<app>_green` a copy each. An app's name has no underscore, so these are nobody else's. Whatever looks an app's containers up by project asks for all three (`appProjects` in `cli/src/deployer/build/copies.ts`; `app-remove`, `app-restore`, `verify.sh` by hand).
- **`/opt/platform/traefik/dynamic/app_<app>.yml` is the one record of which copy is live.** Written beside and renamed, so Traefik never reads half a file. Never keep a second record: a deployer that was killed reads this one at its start and removes the other copy (`clearCopies`).
- **An error in one file of that directory stops Traefik reading all of it**, the platform's own middlewares included: it keeps what it had, and has nothing after a restart. So the file is generated from checked brands only, never with an empty `routers` or `services`.
- **A copy's file is derived from the admitted config**, after `compose-policy.sh` passed it and `blue-green-policy.sh` passed the arrangement. Never admit one document and run another.
- **Nothing is guessed about what may run twice.** A service without a route that `app.yml` does not place is refused. A new way for two copies to hurt each other gets a rule in `scripts/platform/blue-green-policy.sh` and a case in `ci/tests/blue-green-policy/cases/`.
- **Traefik reaches a copy at `<service>.<color>.<app>.kayra.internal`** on `platform-public`, where every app is: the compose policy refuses a service named under `.kayra.internal`, or another app could answer for it.
- **With `overlap: false` a failed release leaves the app down.** Its migration may have run; starting the old code again by itself could damage data. Never add an automatic way back there.
- **The lab:** `test/lab/blue-green.sh`, three apps under steady traffic.

### Config and secrets

- Non-secret app config → `config:` in `app.yml` + value in `servers/<server>/apps/<app>.yml` (plaintext) → `/opt/apps/<app>/.env`.
- App secrets → `secrets:` in `app.yml` + value under `app_secrets.<app>` in `servers/<server>/secrets.yml` (SOPS) → `app-secrets/<app>/<KEY>` → injected as env at deploy. Never in any `.env`.
- Host settings → `servers/<server>/vars.yml`, host secrets → `servers/<server>/secrets.yml` → `/opt/platform/.env`, or the roles of its `setup.yml`.
- `server.yml` → topology only. No passwords, no acme emails, no app config.
- Use `${VAR:?required}` for secrets. No `${VAR:-fallback}` for required values.
- Secrets travel as a file named in the environment: kayra decrypts `secrets.yml` (SOPS, the age identity from `age_key_file` in `server.yml` or SOPS's default) and sets `KAYRA_SECRETS` on the Ansible it runs; OpenTofu gets `TF_VAR_*`.

---

## Platform internals

### Auth: Authelia is the platform's, apps own their users

Authelia guards the platform's own pages (the runs pages, Traefik's dashboard, the monitor's) for
the operators. An app's users belong to the app and its customer: the app
brings its own login, so it runs the same
without the platform, and hiring or firing staff never needs an operator.

- **Never route an app through `authelia@file`** — apps write no Traefik
  label, and a route has no field for it. Its access rules name only platform hosts, so it would answer 403
  anyway; and the app would be back to trusting identity headers, which any
  container on `platform-public` can forge.
- **The registry has no public router.** Builds push to `registry:5000` on
  `platform-internal`, the host daemon pulls from `localhost:5000`; nothing
  outside the server needs it. Do not route it again.
- **`deploy.<domain>` sits behind `authelia@file`**, except `/hook/` and
  `/health` (their own higher-priority routers; the builder checks the HMAC,
  and `health_token` for `/health`, which it asks the deployer for over
  platform-internal: `cli/src/deployer/health.ts`). The pages are
  read-only: anything that starts a run goes through `kayra app …` over SSH,
  into the deployer's control port, which listens on its loopback only.
- **Do not set `forwardedHeaders.trustedIPs`** on a Traefik entrypoint. Authelia
  trusts `X-Forwarded-*` unconditionally on its authz endpoint; Traefik
  overwriting them is the only thing making that safe.
- Neither Authelia nor Traefik expands `${VAR}` in its own config file. Traefik's ACME email is substituted by the platform role on copy; Authelia uses the
  `template` config filter and Go templating (`{{ env "DOMAIN" }}`).
- **Authelia reads `configuration.yml` once at startup**; the platform role
  restarts it when the file changed (as it does Traefik and BuildKit for
  theirs). A new access rule that never loads is Authelia's default deny: 403.
  `users_database.yml` needs no restart — `file.watch` reloads it.

### CI: only the deployer touches the docker socket

The builder handles code from arbitrary commits and faces the internet, so it
has **no docker socket and no docker CLI**. Builds go to a rootless `buildkitd`
over TCP and push straight to the registry. The deployer holds the socket and
the app secrets, and Traefik never routes to it.

- **Traefik never mounts the Docker socket** *(checked)*. It reads containers through `socket-proxy` (`tecnativa/docker-socket-proxy`: containers, events, version, ping; no POST), on `platform-socket`, an internal network only the two join. Traefik faces the internet; the socket, even `:ro`, is the whole Docker API.
- **Only the deployer mounts the socket** *(checked)* — and socket-proxy, read-only. Never mount it into the builder: that is the thing this arrangement exists to prevent; it made any pushed branch host root.
- **The builder has no docker CLI** *(checked)* **and no language toolchain** (git, buildctl, jq, yq, node). Apps build and check inside their Dockerfiles; adding Node or Go tools for an app is the platform learning about an app.
- **The builder's two ports:** `:8080` is Traefik's (`/hook/<app>`, the pages); `:8081` (`/resolve`, `/prepare`) is reachable on platform-internal only. Never route `:8081`.
- **A run is one data flow, two halves** (`cli/src/deployer/runs/run.ts`): the ref resolved and the images built by the builder, admission + `compose up` by the deployer. Do not move the build into the deployer or the up into the builder.
- **One run per app at a time, two at once, the registry GC alone** (`cli/src/deployer/runs/queue.ts`): a push while a run goes collapses with any waiting one into one follow-up run; the GC stops the registry, so it waits for everything and nothing starts while it runs. The queue lives in memory: a deploy the deployer went away from, waiting or at work, is on record as `interrupted` and is asked for again 30 seconds after it starts (`resume` in `deployer/runs/restore.ts`), once; a second time in a row it raises an alert instead. Its files are written whole or not at all (`replaceFile`), a run never ends over a log line, and a deploy is refused while the disk has less than 1 GiB free.
- **What is deployed is an image by its digest**, never by a tag alone:
  `resolve-images.sh --ensure` ends with the ref and the digest it built or
  found, the bundle carries it (a tag alone is refused), the release records it,
  and `kayra verify` compares what runs with that record. A tag can be built
  again or overwritten between the build and the pull.
- `resolve-images.sh` pushes to `registry:5000` and emits `localhost:5000` refs.
  Both point at the same storage; the first is reachable from containers, the
  second from the host daemon. Do not "fix" the mismatch.
- **A build context's files are touched right before its build**, each time anew: BuildKit compares what it is sent only by path, size and time with what it kept from any directory of any app, so an image was once built with another image's file. (buildctl cannot name local directories apart: `contextkey` breaks the build.)
- `resolve-images.sh <app> <app-root>` has two modes: `--plan` (pure git, no
  registry, no buildkit) and `--ensure <artifact>`. It refuses an `image` outside
  `<app>/`. Keep `--plan` side-effect free — the builder calls it before
  building anything.
- `moby/buildkit` ignores `BUILDKITD_FLAGS` — flags go in the container command,
  or it listens on a unix socket nothing can reach.
- **buildkitd runs under the named AppArmor profile `buildkit-rootless`**, not
  unconfined. Ubuntu 23.10+ denies unprivileged user namespaces to unconfined
  processes, so rootlesskit cannot start without it. Do **not** "fix" this by
  setting `kernel.apparmor_restrict_unprivileged_userns=0` — the profile grants
  userns to that one container and leaves the host protection intact. The
  profile is installed by the `docker` role and must load before the platform
  play.
- The platform role copies `compose/buildkit/`. Without it the
  bind mount has no source, Docker creates a **directory** where the config file
  should be, and buildkitd crash-loops. `docker restart` cannot recover that —
  the container has to be recreated.
- **Pushes arrive as webhooks** at `/hook/<app>`, proved the way the app's forge does it: HMAC-SHA256 over the body with `webhook_secret` (GitHub's `X-Hub-Signature-256`, Forgejo's `X-Forgejo-Signature`), or GitLab's `X-Gitlab-Token`, the secret itself; only a push to the app's ref queues a run. The **hourly poll** queues one for an app whose ref points at a commit no run has tried yet — a failing commit is not retried every hour. Both post commit statuses (`kayra/build`, `kayra/deploy`) linking to the run's page.
- **A repo on GitHub, GitLab or a Forgejo works the same.** Everything the
  platform asks of a forge — commit statuses, a webhook's proof — is an adapter
  in `cli/src/deployer/forges/` (`forge.ts` picks it from the repo URL):
  `https://github.com/…` is GitHub, `https://gitlab.com/…` GitLab (group paths
  included), any other host a Forgejo, so a self-hosted GitLab is not supported
  yet. Clones need none: all three take `GIT_TOKEN` as a Basic password. A Forgejo on the same server calls
  `http://builder:8080/hook/<app>` over platform-internal. Renovate takes
  `renovate_platform: gitlab` for gitlab.com, and for a Forgejo
  `renovate_platform: forgejo`, `renovate_endpoint`, `renovate_git_url:
  endpoint` (clone over the internal address, not the public one Forgejo's API
  reports) and an `allowInternal` host rule for a Forgejo, and runs on
  platform-internal to reach it. Off GitHub it needs `renovate_github_com_token`
  (public read only) for versions published on GitHub.
- **Tokens are files** in `/opt/platform/platform-secrets/` (`GIT_TOKEN`,
  `RENOVATE_TOKEN`), read on every use, so a new one needs no restart. The
  platform role writes them from `git_token` / `renovate_token`; the ones in
  `tokens_from_setup` are written by the server's own `setup.yml` instead, as
  where it hosts the forge that mints them.
- **What runs out is looked at daily** (job `expiry`, 08:00 UTC, `cli/src/deployer/runs/expiry.ts`): each platform token is asked of the forge that issued it (`validity` in its adapter: GitHub names the end in a header, GitLab in `/personal_access_tokens/self`, a Forgejo's have none; 401 is refused), each certificate of the platform's pages (`status` where a monitor runs: `PLATFORM_MONITOR`) and the apps' hosts is read from Traefik. One alert per token and one for all certificates, at 14 or 10 days, and a second (`.last`) at 3; something that did not answer neither raises nor resolves. Their keys start with `_expiry.`: `kayra verify` notes those and fails on any other open alert, so a warning never fails a deploy. A new token kayra keeps gets its entry in `gatherExpiry`.
- **Alerts go through a notifier** (`cli/src/deployer/forges/notify.ts`: `raise` / `resolve` per key, `decide()` pure). A failed deploy of an app's own ref (a push or the poll) or a failed job raises; a failed `kayra app deploy|rollback` does not, since whoever started it is watching; any success resolves. The one notifier is `ntfy` (`cli/src/deployer/forges/ntfy.ts`): a message to `notifier.topic` on the ntfy server at `notifier.url` when an alert opens and one when it is resolved, published with `notifier_ntfy_token` (in `deployer-secrets/`, which only the deployer mounts). A push has no state, so open alerts are kept in `/opt/platform/alerts/<key>`, each holding its title. The monitor sends to the same `notifier`. A notifier's failure lands in the run's log, never fails the run. A new notifier is a new `kind` in the `notifier` setting and an adapter for `Notifier`.
- **Releases are the source of truth for GC and rollback.** Every successful
  deploy writes `releases/<app>/<time>-<sha>.env`. The nightly registry GC
  (03:00, `scripts/platform/registry-gc.sh`) keeps what the newest 10 of those
  (plus running containers) reference and deletes the rest — by digest, never a
  digest a kept tag shares, and never in an app that has no releases yet.
  `kayra app rollback` offers the same records; a deleted image is rebuilt.
  The same job clears the host's images no container uses: untagged ones (what a
  CI job's `docker build` leaves) after a day, others after a week, or after a
  day while less than 20 % of the disk is free. Renovate's image is excepted by
  its version label; cases in `ci/tests/registry-gc/run.sh`.
  The newest is what runs, unless a later run failed after it began to replace
  it (`replaced` in its `meta.json`; `liveRelease` in `deployer/runs/records.ts`):
  then nothing is live, and the newest is the last good one.
- **A release is recorded once it is ready, and one that is not gives way**
  (`returnToLast` in `deployer/runs/run.ts`): what replaced the one before it
  and did not come up is followed, in the same run, by the newest release on
  record, through the whole path again (bundle, admission, up, readiness). The
  run still fails. Once only, never back to the commit that failed, and never to
  a release with `overlap: false`, which says its code may not live with newer
  data.
- Registry `garbage-collect` only runs with the registry stopped (upstream:
  unsafe while pushing). The GC script stops and restarts it itself.
- **Every version is pinned exactly** *(checked for images)* — images, base images, `buildctl`, `yq`,
  the Renovate image (`compose/deployer/Dockerfile.deployer`), Ansible collections (`ansible/requirements.yml`),
  OpenTofu providers (the committed `.terraform.lock.hcl`; the range each provider may move in is
  the module's `required_providers`, so a provider's major is a kayra change, through the lab, and a
  fleet's root declares none of its own). Updates arrive as
  Renovate PRs (`renovate.json`, and the Renovate job on each server with
  `renovate_repositories`); no
  floating tags such as `latest` or `lts`.

See the site's `site/src/content/docs/concepts/ci-isolation.mdx` for what is still reachable.

### Checks: the rules above, enforced

The workflow `.github/workflows/checks.yml` runs on every pull request and push to `main`: shellcheck, yamllint, ansible-lint (production
profile), `tofu fmt`/`validate`, the compose-policy cases, the kayra CLI's
types, lint and tests, and the rules marked *(checked)* in this file. It is a
Docker build of `ci/checks/Dockerfile`; the last `RUN` is
`ci/checks/run.sh`.

- **The repo's own CI is the forge's** (GitHub Actions here; a fleet on Forgejo uses
  Forgejo Actions), not the platform's deployer: the deployer builds and deploys apps.

- **Two parts:** `run.sh --platform` checks the engine (`kayra`) on
  its own; `run.sh --fleet <dir>` checks a fleet against it (its YAML, stacks,
  Terraform, and that the engine names none of its apps). Each repo runs its
  part: this one `--platform`, a fleet `--fleet` with the same image. A rule
  about the engine's files is a platform check, one about `servers/` a fleet
  check.
- **Turning a rule into a check:** add a `rule_*` function to `run.sh`, prove it
  fails on a planted violation, mark the rule *(checked)* here. Rules without a
  check stay prose on purpose — not everything greps.
- **No private key is committed** *(checked)*: keys, certs and state stay gitignored, secrets go in `secrets.yml` (SOPS).
- **Every file path this document names exists** *(checked)*: backticked, with a `/` and an extension, from the repo root or from `cli/src` (which it drops for the CLI's source). Not checked: absolute paths, `.cache/`, `<placeholders>` and globs, and the layouts of other repos (`servers/`, `apps/`, `docker/`, `releases/`) — `claude_md_paths` in `ci/checks/run.sh` is the list. A file that moves takes its mentions with it.
- **A linter finding you disagree with** goes into its config
  (`ansible/.ansible-lint`, `ci/checks/yamllint.yml`)
  with the reason, never into an inline ignore without one.
- Locally, and in a fleet's CI: `docker build --output type=cacheonly -f ci/checks/Dockerfile .` (`cacheonly`: the build is the check, and without it each run leaves an image behind; the platform part, as the workflow runs it). A fleet adds itself as a named context: `--build-context fleet=<fleet> --build-arg CHECKS="--platform --fleet /fleet"`.

### When to re-run what

| Changed | Re-run |
|---|---|
| Host config (`defaults.yml`, `vars.yml`, `secrets.yml`) | `kayra setup <name>` |
| App values (`apps/<app>.yml`, `apps/<app>.secrets.yml`), or an app's secrets/config or a new route host in `app.yml` | `kayra apps <name>` |
| App code or compose files | nothing — push; the next deploy takes them from the commit |
| kayra's version (the deployer's code included) | `kayra deploy <name>` — a new version may change the app role, which `setup` alone does not run |
| Everything (fresh server) | `kayra up <name>` |
| Config changes only, no re-provision | `kayra deploy <name>` |

---

## Host setup: cloud-init is minimal on purpose

`cloud-init.yml.tpl` creates the hostname and the `deploy` user, nothing else.
Packages, Docker (pinned to a major via `docker_version` and `apt-mark hold`;
logs rotated through `/etc/docker/daemon.json`), swap and SSH hardening
live in the `common`/`docker` roles, because those run on every deploy and
cloud-init never runs again. Don't add host setup back to cloud-init — it
cannot reach existing servers, so it becomes a second, drifting copy.

## TLS — same Traefik config, two cert sources

| Env | Cert source |
|---|---|
| Local, VM | mkcert wildcard in `.cache/certs/` under the fleet root (gitignored), copied by the platform role |
| Home network (`target: home`, `acme_dns: hetzner` in `vars.yml`) | Let's Encrypt via DNS-01 in the `dns` Hetzner project, a certificate per hostname (token `acme_dns_token`, in secrets.yml) |
| Production | Let's Encrypt via Traefik ACME (HTTP-01) |

- Every Traefik-routed service: `entrypoints=websecure` + `tls.certresolver=le`. `web` is 301-redirect + ACME only.
- **Never `tls=true` on a deployed router** *(checked)*. The entrypoint's default `certResolver` only applies to routers with *no* TLS section; `tls=true` is one, so ACME never runs and prod serves `TRAEFIK DEFAULT CERT`. Where mkcert covers the host, Traefik skips ACME on its own.
- Mac calls use `https://` (mkcert CA trusted). Ansible-on-VM tasks use `validate_certs: false`.
- Local dev and the multipass VM share one mkcert dir with different domains. `scripts/local/certs.sh` regenerates whenever the cert does not cover the requested domain — never check only that the file exists.
- `acme_email` (in `servers/defaults.yml`) is the Let's Encrypt contact for every server.

---

## The docs site

`site/` is published to https://yunuseon.github.io/kayra/ by `docs.yml` on every push to `main` that touches it (`cd site && npm ci && npm run dev` locally).

- **Diagrams come from one model**, `site/model/*.c4` ([LikeC4](https://likec4.dev)): elements and relationships once, views select from them. A change to what talks to what — a new service, a moved boundary, a new network — changes the model in the same PR; never draw a diagram by hand. `npx likec4 validate model` in `site/`.
- **Pages** are Markdown/MDX in `site/src/content/docs/`; a view goes in with `<LikeC4View viewId="…" client:only="react" />`.
- The site is its own npm project (`site/package.json`), never part of the published package.

## Stack & conventions

- **Reverse proxy:** Traefik v3.7. Platform subdomains: `auth.`, `traefik.`, `deploy.`, and `status.` where the server runs a monitor; apps claim their own (e.g. `www.`, `api.`). Platform subdomains live in `hosts.conf`, app ones in each `app.yml`'s routes — `scripts/local/setup-hosts.sh`, `scripts/local/certs.sh` and the app role all read those, so they cannot drift.
- **Auth:** Authelia at `auth.<domain>`, passkeys. Staff only, one `admin` group, users in a YAML file rendered from `secrets.yml`. See the site's `site/src/content/docs/concepts/authentication.mdx`.
- **Ansible's output is kayra's** (`ansible/callback_plugins/kayra.py`, the `stdout_callback` in `ansible.cfg`): changed tasks (with diffs under `--diff`, so `kayra plan` shows them), failures with their message and output, what a `debug` task says, a recap; ok and skipped tasks are only counted. Indented to sit under kayra's step, the task at work redrawn in place on a terminal, holding Display's lock. A task whose result an operator must read uses `debug`, not an ok result. `ANSIBLE_STDOUT_CALLBACK=default` brings back Ansible's own. Each kind of result is a task in `ci/tests/ansible-output/play.yml` (`platform:ansible-output`); a new kind gets one.

## Working here as an AI agent

- **Procedures are skills** (`agent/skills/`, shipped in the package; `.claude/skills/` links them here): **kayra-release** (bump PR → checks → merge → tag → `release.yml` → the published package), **kayra-lab** (the upgrade lab, reading its failures), **kayra-rollout** (a release into each fleet: the bump PR in a worktree, then `kayra deploy` server by server with `verify`). A fleet links `kayra-rollout` from its pinned kayra. A procedure that went wrong gets its lesson written into its skill.
- **Types come from the language server:** `.claude/settings.json` enables the `typescript-lsp` plugin (once per machine: `npm install -g typescript-language-server typescript`). Before reading files to work out a type, hover the symbol for what TypeScript inferred, and use go-to-definition and find-references to follow it; after an edit, its diagnostics before `npm run typecheck`. Where no language server runs, `npm run signatures` writes every module's inferred declarations to `.cache/signatures/` (`.d.ts`, the tree of `cli/src`): read those instead of guessing.
- **The user works in the same checkouts in parallel.** Changes happen in a separate git worktree off `origin/main`, steps as one `set -euo pipefail` script, never a write after `;` behind a guard.
- **CODEOWNERS** (`.github/CODEOWNERS`) names the trust boundary, the files a change to which the maintainer reviews: the compose policy, the deployer's webhook, forge and bundle code, the platform compose files, `require-main.sh`, the checks.
- **`main` is protected on GitHub:** changes arrive through a pull request with green checks; no direct push, no force push, no deletion, for admins too.

## Code style

- No comments unless WHY is non-obvious. Names narrate the code.
- No defensive code for impossible cases. Validate at boundaries.
- No speculative abstractions. No backwards-compat shims.
- Except at the edge: an external dependency (GitHub, a forge, a notifier, a registry API) goes behind an interface with an adapter, even with one implementation today; the decision stays pure, the service is an adapter. Skip it only when that is far more hassle than it is worth, and lean towards the interface.
- Match scope. Bug fix ≠ surrounding cleanup.

**TypeScript** (`cli/`, `web/`):

- **A function is known by its arguments; its return type is inferred.** Never declare one. The exceptions are what inference cannot say: a type guard (`x is T`), an assertion signature (`asserts x`), and recursion TypeScript cannot infer (rewrite the recursion first; where it stays, a `// Recursive:` comment says why the annotation is there). Where a result has a name, say it at the value: `typed<Step>({ … })` (`cli/src/lib/typed.ts`, an identity typed by its parameter, so inference returns the named type, and the literal is checked against it), `ok<Plan>(…)`, `new Promise<string>(…)`, `reduce<T>(…)`, a typed callback parameter.
- **A string or number that means something is a brand** (`core/fleet/brand.ts`, `deployer/brand.ts`: the only `as`): server and app names, paths, hosts, ports, URLs, commits, run ids, durations, exit codes. A constructor checks the value where it enters (YAML, argv, HTTP, a program's output) and returns a `Result`; plain `string` is for free text only (titles, messages, log lines).
- **Readonly lives in the value, and lint checks what is inferred:** `functional/prefer-immutable-types` holds every inferred return to `ReadonlyDeep` in the core and the command line. A named type is readonly already (`typed<…>`); a computed list is `Object.freeze(list.map(…))`; a tuple or a small anonymous object is `as const`. A Zod schema or a value holding one cannot be proven readonly: an `eslint-disable` says so. The local server (Node's I/O objects, JSON on its way out), tests, scripts and `web/`'s components (they return JSX) are not checked for this; `web/`'s modules are. `web/` has its own `typed` (`web/src/typed.ts`): it imports nothing of `cli/` but the contract.
- **Ask the language server for a type, don't guess it** (see Working here as an AI agent). Never add a return type to find out what a function returns.

## Communication style

- Direct, terse. No filler. No closing summaries.
- Dark humor + bilingual DE/EN fine — match register.
- Exploratory questions: 2-3 sentences + recommendation + main tradeoff. Don't implement without alignment.
- Architecture reviews: honest diagnosis, name smells, propose cleaner shape. No rubber-stamping.

---

## Common pitfalls (don't repeat these)

The rules above, broken once each. One that no section says:

- **Relative paths in OpenTofu that end up in generated files** (SSH key paths, inventory paths) — `templatefile()`/module-passed relative paths resolve against whichever module's directory contains the call, not wherever the string was built. Any path written into content another tool reads later (Ansible inventory, `local_file`) must be `abspath()`-wrapped. This exact bug shipped three times in one sitting — `${DOCKER_VERSION}` colliding with Terraform's `${...}` interpolation in `cloud-init.yml.tpl`, a wrong `../..` depth in `prod`'s `inventory_path`, and the same in the new `multipass-instance` module — all invisible until something was actually applied.

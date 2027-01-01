---
title: Try the Forgejo plan runner
description: Dispatch a pinned Kayra plan to a dedicated Forgejo Actions lab runner and recover its result by request ID.
---

This experiment runs `kayra plan` from a dedicated Linux worker. It uses a
trusted Kayra source checkout or verified npm tarball, a pinned fleet checkout
containing a disposable home target, and a private Forgejo workflow repository. The host needs a static
SSH inventory and no OpenTofu state. Local `kayra plan` and `kayra setup` are
still available. The Forgejo adapter currently supports previews.

## Configure the operator and worker

Give the operator a Forgejo token that can dispatch the named workflow. The
worker uses a separate read token to fetch the run from Forgejo and verify its
repository, workflow, ref, commit, event and triggering actor. It uses
Forgejo's numeric user ID in the grant, so changing a username does not change
the grant. Use a dedicated repository-scoped runner whose workflow can only
be changed by trusted lab maintainers. Host-mode workflow steps run as the
runner's OS account.

Create a private coordinator directory with mode `0700` for the worker's
SQLite database. The worker's account needs Git, Node 24, Ansible, and the
tools for the fleet's existing plan recipe. Install Kayra's dependencies
with `npm ci`, and give the worker a lab-only SSH identity and target key in
`~/.ssh/known_hosts`. Add any lab SOPS keys referenced by the fleet checkout.
The worker verifies the target's host pin and enables strict Ansible SSH
verification.

Use this configuration on the worker. The operator config only needs the
`provider` block. Substitute the fixture commits, paths and user ID.

```json
{
  "provider": {
    "url": "https://forgejo.example.test",
    "owner": "fleet-lab",
    "repo": "runner",
    "workflow": "kayra-plan.yml",
    "ref": "refs/heads/main",
    "commit": "cccccccccccccccccccccccccccccccccccccccc",
    "lab": true
  },
  "worker": {
    "fleet": "fleet-lab",
    "database": "/home/runner/state/jobs.sqlite",
    "fleetDirectory": "/home/runner/fleet",
    "fleetCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "kayraDirectory": "/home/runner/kayra",
    "kayraCommit": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "home": "/home/runner",
    "principal": "worker:forgejo",
    "grants": [
      { "principal": "forgejo:12", "server": "lab-nas", "actions": ["plan"] },
      { "principal": "worker:forgejo", "server": "lab-nas", "actions": ["execute", "interrupt", "inspect"] }
    ]
  }
}
```

Set `KAYRA_FORGEJO_TOKEN` in the operator shell and in the worker's trusted
environment with their respective credentials. Initialize the worker database
once with `kayra runner init worker.json`. Keep worker state and credentials
outside the workflow checkout. The adapter accepts plain HTTP only for
loopback lab instances.

In the private repository, create `.forgejo/workflows/kayra-plan.yml` and
pin the resulting workflow commit in both configurations.

```yaml
name: Kayra experimental plan
on:
  workflow_dispatch:
    inputs:
      request_id:
        type: string
        required: true
      request:
        type: string
        required: true
jobs:
  plan:
    runs-on: kayra-infrastructure-lab
    steps:
      - name: Run the pinned lab plan
        run: kayra runner work /home/runner/worker.json
```

`kayra` in the workflow must be the trusted installation on the worker.
The worker reads `FORGEJO_RUN_ID` and fetches the request from Forgejo.
The workflow does not place request inputs into shell commands.

## Run a packaged preview

Stage the Kayra npm tarball on the worker, then obtain its SHA-256 from the
trusted artifact you intend to run. Provision a separate `node_modules` tree for
that package and keep it outside the fleet and workflow checkouts. The worker
uses the provisioned dependencies without installing packages during a job.

Replace `kayraDirectory` and `kayraCommit` in the worker config with
`artifact` (absolute tarball path), `dependencies` (absolute path to the
trusted `node_modules`), and `release` (an object with `kind: "release"`,
`version`, and `sha256`). Use the same release object as the request's
`engine`. Keep the lab opt-in, fleet pin, and target restrictions.
The worker verifies the tarball digest and package version before starting the
job, then runs the compiled CLI from a private extraction.

## Keep the executor apart from the workflow

With `runner work`, the workflow's own account runs the plan, so every
workflow step can read the SSH key and the SOPS identity. `runner watch`
separates the two. The workflow runs under an account without privileges. A
second account, the executor, holds the identities, the job database and a
Forgejo token that can only read, and picks up runs by itself:

- Every five seconds it asks Forgejo for running dispatches of the pinned
  workflow. It verifies each one as `work` does, reads it again right before
  its turn, and runs them one after the other. A cancelled or finished run is
  not picked up.
- The plan's output goes to `logs/REQUEST_ID.log` beside the database, mode
  `0600`. It can quote configuration, so it is not published.
- The result goes to `RUN_ID.json` in the `results` directory: the state, the
  exit code, times, and the number of tasks per outcome. A refused run says
  `refused` and nothing else; the reason is in the executor's own log.
- A plan that runs longer than 20 minutes is stopped and recorded as
  interrupted.
- After a restart, a job that was still running is recorded as interrupted.
  It is not run again.

Add `"results": "/var/lib/kayra-runner/results"` to the `worker` block. The
directory belongs to the executor and nobody else may write to it. Start one
watcher per database, and do not run `runner work` on that database:

```ini
[Service]
User=kayra-executor
EnvironmentFile=/etc/kayra-runner/token.env
ExecStart=/usr/local/bin/kayra runner watch /etc/kayra-runner/worker.json
Restart=on-failure
KillMode=control-group
```

The workflow's step waits for the result of its own run:

```yaml
    timeout-minutes: 25
    steps:
      - name: Wait for the executor's result
        run: |
          set -eu
          result="/var/lib/kayra-runner/results/$FORGEJO_RUN_ID.json"
          until [ -f "$result" ]; do sleep 2; done
          cat "$result"
          grep -q '"state":"succeeded"' "$result"
```

The executor can open the target's secrets and run privileged commands there.
Give it its own SSH key and its own SOPS recipient, each for that one target.

## Submit and inspect

Save a request as JSON. Generate a fresh UUID for each intended run and keep
that UUID when recovering a lost response.

```json
{
  "version": 1,
  "requestId": "583c3682-2f09-4c50-8fa4-956380cbd501",
  "operation": "plan",
  "server": "lab-nas",
  "fleetCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "engine": { "kind": "source", "commit": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
}
```

```bash
kayra runner submit provider.json request.json
kayra runner status provider.json 583c3682-2f09-4c50-8fa4-956380cbd501
```

A successful submission means Forgejo received the dispatch. Status lists
matching provider runs and links to their logs. It searches up to five pages.
On the worker, `kayra runner receipt worker.json REQUEST_ID` reads the durable
Kayra result using the worker's inspection grant. Multiple provider attempts
can refer to one Kayra receipt. A worker killed without recording its exit
can leave that receipt running and requires inspection.

For the contract and the earlier signed-setup experiment, see the
[infrastructure runner RFC](../../concepts/infrastructure-runner-rfc/).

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

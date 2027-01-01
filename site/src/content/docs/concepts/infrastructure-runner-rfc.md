---
title: Optional infrastructure runners
description: A proposed contract for running Kayra infrastructure jobs away from the operator's machine.
---

**Status: proposed.** A Multipass pilot ran `kayra plan` and `kayra setup` from
a Linux VM against a disposable NAS-shaped VM. The submitting process returned
before the jobs ended. A repeat setup changed zero tasks, and the target
rejected an SSH connection without its pinned host key. This RFC defines what
a supported runner would have to guarantee.

## Scope and ownership

Kayra manages a fleet from versioned configuration. Local execution stays the
default. A fleet may opt into remote execution for individual hosts. The first
integration covers the existing `plan` and `setup` operations, through the
same catalog, recipes and guards as local execution.

| Owner | Responsibility |
| --- | --- |
| Operator core | Interpret fleet configuration, build plans, and verify Kayra's operation guards. |
| Runner provider | Authenticate callers, apply fleet grants and approval rules, accept and execute jobs, and retain receipts and logs. |
| Target host | Authenticate the runner's execution identity and enforce its privileges. Ansible can continue to use SSH with pinned host keys. |
| Application platform | Own application releases, migrations, rollout status, and recovery. |

Provisioning, interactive sessions, app deploys, and NAS-local execution are
outside the initial runner scope. A runner can reach the NAS over SSH only
while SSH is available. App deployments and their read models require no
infrastructure runner.

## Job contract

The runner's configured fleet binding identifies the trusted repository and
permitted hosts and operations. A version 1 request carries:

- A UUID `requestId`, scoped to the configured fleet.
- The named operation, `plan` or `setup`, and the target server name.
- The full fleet commit and exact Kayra identity. An installed release is
  identified by its version and SHA-256 of the package tarball. Source checkouts
  use a full commit and are accepted only in an explicitly configured lab.

The runner gets the repository, inventory, SSH identity, and secret access
from trusted configuration. Callers supply no shell arguments, inventory
overrides, repository URLs, credential references, or self-asserted identities.
The runner checks that the installed Kayra artifact matches both the request
and the pin in the approved fleet checkout. A version string alone is
insufficient. Before effects, it revalidates the requested host and runs the
existing operation guards. A stale `setup` request must fail the current
`main` check if the approved fleet revision is no longer the current approved
revision.

`plan` and `setup` have independent grants. A plan may open fleet secrets and
contact a host, so preview access and log access are scoped too. A setup
approval binds the authenticated requester, fleet, host, operation, and
revisions. The fleet may allow self-approval. Only the authenticated runner
provider can attest who requested or approved a job. An approval from a CI
provider must refer to the exact immutable request, including the target and
revisions. Approval for a mutable branch name is insufficient.

The runner publishes a version 1 receipt with the exact request, provider job
ID, authenticated requester, approval evidence where required, state,
timestamps, and any known exit code. The receipt begins at authorized,
durable acceptance. Provider dispatch or a pending approval may exist before
that point. The receipt and redacted logs must be recoverable without the
submitting client. They follow provider retention and access policy and
carry no resolved secrets.

## Failure and retry

- Accept an authorized request at most once per fleet and UUID. Reuse with the
  same inputs returns the original job. Reuse with changed inputs is refused.
  Authenticate and authorize before returning a stored receipt or logs. A
  matching request can recover its receipt after its original approval
  expires. Expiry still prevents new admission or execution. A duplicate
  lookup never extends an approval.
- Serialize privileged execution per target, including across provider
  restarts and job retries. Once a setup is admitted, the operator uses the
  runner for changes to that target. The pilot has no shared lock with local
  applies, so it must run on a lab target without concurrent operators.
- Keep acceptance separate from execution and completion. When the client
  loses the response, it looks up the original request. If the provider
  cannot establish the outcome, surface it as unknown. Do not retry a setup
  by dispatching a fresh job.
- An interrupted job has no trusted exit code. A failed or interrupted setup
  may have made partial changes. Retain its record and observe the target
  before approving another apply. Never turn a network timeout into evidence
  that the host was unchanged.

## First provider experiment

Prove the contract using one named, manually launched CI job with private
network reach to a disposable host. Begin with `plan`. Use a trusted workflow
revision, a pinned fleet checkout and engine artifact, verified SSH host keys,
and credentials scoped to the experiment. Keep the local path available for
comparison. Exercise `setup` only after verifying the approval and admission
rules.

GitHub Actions is a candidate adapter. Workflow dispatch and workflow run
lookups supply provider identities and logs. Environments can gate access to
credentials and require reviewers where the repository configuration supports
it. A provider run ID and a concurrency group are insufficient to establish
deduplication by Kayra request ID. The experiment must demonstrate recovery
from an uncertain dispatch, prevention of duplicate effects after rerun, and
an approval tied to immutable inputs before considering setup supported.
[Workflow dispatch](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event) ·
[Workflow runs](https://docs.github.com/en/rest/actions/workflow-runs) ·
[Deployment protections](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/control-deployments)

Acceptance cases cover an unauthorized target, plan-only access, approval
mismatch, a changed host key, duplicate submissions, a disconnected client,
and an interrupted setup. A second authorized setup against the same lab
revision should show zero changes. If a provider can only satisfy the read
and preview cases, it remains a plan-only adapter. A public HTTPS runner
API, if needed, would be a separately versioned interface.

## CI lab findings

An isolated Forgejo lab ran the named `plan` job. A reader could retrieve
logs and was refused dispatch. The original request could be recovered
after a dropped dispatch response. A repeated dispatch created a second CI
run, which reused the first receipt without executing Ansible again.

The lab also ran a `setup` job gated by a separate signing key. An absent
valid signature, changed approval bytes, mismatched request identity, and
expired approval all prevented admission. Killing the worker after the
first observed change left a partial apply. The authenticated replay
recovered the original receipt as interrupted, and the runner held further
applies while that outcome remained unresolved.

Forgejo provided the dispatch, run records, and logs. The lab job enforced
the signed approval and owned its durable receipt and target hold. The
experiment used a single worker, a single synthetic target, and a dedicated
lab signing key. The lab results inform the runner custody implementation below.

## Runner custody foundation

A coordinator-owned SQLite database admits jobs, arbitrates claims from
competing workers, and records target holds. It uses local durable storage
for one fleet. The coordinator owns a private directory and initializes the
database explicitly. Opening missing state fails so a restart cannot
silently forget a hold. Workers on separate machines would need to call the same
coordinator through a trusted adapter. Independent databases and shared
network filesystem copies cannot coordinate ownership.

The policy grants preview, apply, review, execution, inspection, and hold
resolution separately per target. By default, a setup requester cannot
approve their own request. Verified approval evidence comes from a trusted
adapter and binds both principals and the immutable request to the fleet.
Queued jobs must begin within five minutes and before approval expiry. A
worker starts only after receiving an exclusive grant in a committed
transaction. An expired or revoked unstarted job releases capacity.

An authorized interruption records evidence for the existing worker. A
failed or interrupted setup holds the target. An inspector who has verified
that the previous job cannot still make changes can clear that specific
hold with an evidence reference. The audit keeps the interruption and
resolution separately and preserves the original outcome. A preview is
available on a held target once there is no active job.

The custody store is independent of the transport. The
[Forgejo plan lab](../../guides/forgejo-runner-lab/) connects it to a
dedicated CI workflow and exposes submission, status, and receipt commands.
It accepts pinned lab previews. Its watcher picks up runs under an account
of its own, so the workflow never holds the target's identities. Setup and hold resolution through a CI
provider remain subsequent integration work. Local execution stays the default.

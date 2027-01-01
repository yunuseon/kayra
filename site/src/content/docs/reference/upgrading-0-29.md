---
title: Upgrade to 0.29.0
description: The kinds edge and nas, and the roles that served one home network, leave kayra for the fleet that needs them.
---

kayra sets up the app platform. Until 0.28 it also carried playbooks and roles
for two other machines, a gateway into a private network and a NAS. In 0.29.0
they are gone: what a server runs besides the platform is its fleet's own
[`setup.yml`](../../concepts/fleet/#a-servers-own-setup).

**A fleet of platform servers that set none of the settings below changes
nothing.** Otherwise move while still on 0.28, which has both ways: then
`kayra plan` shows, server by server, that the move changes nothing.

| Gone | Now |
|---|---|
| `kind: edge`, `kind: nas` | `kind: custom` with a `setup.yml` |
| roles `wireguard`, `edge-proxy`, `ntfy`, `backup-check`, `compose-stacks`, `forgejo-config` and their settings | the same roles in the fleet's `roles/`, named in `setup.yml`; the settings stay where they are in `vars.yml` and `secrets.yml` |
| `nas_root`, which also placed kayra's own file | `kayra_dir: <nas_root>/.kayra`; `nas_root` if your `setup.yml` uses it |
| `monitor.watch` naming an edge server | its pages in `monitor.extra`, each with `server: <name>` |
| `forgejo_config.tokens` filling the platform's tokens | `tokens_from_setup: [GIT_TOKEN, RENOVATE_TOKEN]`, and the role in `setup.yml` |
| `stacks/` checked by `kayra validate`, its hosts named in the mkcert certificate | nothing: the certificate covers `*.<domain>` |

1. Copy the roles you use from kayra 0.28's package
   (`node_modules/@yunuseon/kayra/ansible/roles/`) into `roles/`.
   `forgejo-config` uses `platform_dir`, which is `/opt/platform`.
2. Write `servers/<server>/setup.yml` from the playbook of its old kind
   (`ansible/playbooks/edge.yml` or `nas.yml`), and set `kind: custom`. A
   platform server keeps its kind and gets a `setup.yml` beside it.
3. `kayra validate`, then `kayra plan <server>`: no changed task you cannot
   explain. Merge, `kayra setup <server>`.
4. Bump kayra to 0.29.0.

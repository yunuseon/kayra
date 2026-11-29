---
title: Getting started
description: Install kayra and point it at a fleet.
sidebar:
  order: 1
---

Start with a disposable Multipass server and a fleet checkout. You'll validate
the fleet, bring up one platform server, then check that its routes and apps
work. Kayra is `0.x`, so pin an exact version and review changes before
upgrading a fleet.

## Install

You need Node 24, `yq`, `jq`, OpenTofu and Ansible — plus Multipass and
`mkcert` for a local test server:

```bash
brew install yq jq opentofu ansible mkcert nss && mkcert -install
npm install -g @yunuseon/kayra
```

## A fleet

A fleet is a git repository that describes your servers and pins the kayra
version it runs:

```
my-fleet/
├── package.json          # devDependencies: { "@yunuseon/kayra": "<exact version>" }
└── servers/
    ├── defaults.yml      # what is the same on every server
    └── shop-test/        # one folder per server — see The fleet
```

```bash
npm install -D -E @yunuseon/kayra
```

Any `kayra` on your PATH hands over to the version the fleet pins, so a fleet
always runs the release it was tested with — on the operator's machine and,
since the server runs what that release copies to it, on every server.

## First server

```bash
kayra doctor              # tools, age keys, what is still missing
kayra validate shop-test  # check fleet and available app inputs
kayra up shop-test --dry-run
kayra up shop-test        # provision, set up the host, register the apps
kayra verify shop-test    # platform health, TLS and app routes
kayra status              # every server and whether a machine exists
```

Every command can print its plan instead of running it: `--dry-run`.

Follow a [fleet change](../../guides/change-a-fleet/) or prepare your first
app with [the app contract](../../concepts/app-contract/).

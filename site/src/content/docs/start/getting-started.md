---
title: Getting started
description: From an empty directory to an app on a local server, then a real one.
sidebar:
  order: 1
---

You'll start a fleet with one local test server, a Multipass VM, put an app on
it, then add a real server. kayra is 0.x: a fleet pins an exact version, and a
release may ask you to change files in it.

## Install

On a Mac, with Node 24 and [Homebrew](https://brew.sh):

```bash
brew install git yq jq opentofu ansible mkcert nss
brew install --cask multipass
mkcert -install
npm install -g @yunuseon/kayra
```

`mkcert -install` makes this machine trust the certificates of local servers. A
real server also needs `brew install sops age`.

## A fleet

A fleet is a git repository that describes your servers and pins the kayra
version it runs. `kayra init` starts one:

```bash
kayra init my-fleet
cd my-fleet
```

```text
my-fleet/
├── package.json             pins kayra
├── .gitignore
└── servers/
    ├── defaults.yml         what is the same on every server
    └── lab/
        ├── server.yml       what it is: a platform on Multipass, lab.test, its apps
        ├── vars.yml         its settings
        ├── secrets.yml      its secrets, generated
        └── terraform/
            └── main.tf      the machine
```

The VM exists on this machine only, so its address, SSH key, OpenTofu state and
`secrets.yml` are in `.gitignore`; the rest is yours to commit. `--server` and
`--domain` give it other names. What each file is for: [the fleet](../../concepts/fleet/).

Any `kayra` on your PATH hands over to the version the fleet pins, so a fleet
always runs the release it was tested with.

## The test server

```bash
kayra doctor       # what is still missing on this machine
kayra up lab       # the VM, the platform on it, then a check of the result
```

`up` takes a few minutes. Its last step asks for your password, to point
`lab.test`'s names at the VM in `/etc/hosts`. Then open
`https://deploy.lab.test`, where the runs of your apps will show. The login is in
`servers/lab/secrets.yml`.

`kayra down lab` destroys the VM, and `kayra up lab` makes it again. Every
command prints its plan instead of running it with `--dry-run`.

## An app

An app lives in a repository of its own. If yours already runs with Docker
Compose or from a Dockerfile, let kayra write [what the platform needs](../../concepts/app-contract/), in its
repository:

```bash
cd ../shop
kayra app init
```

Review what it wrote, commit and push it. Then, in the fleet:

```bash
kayra app launch lab shop --repo https://github.com/you/shop.git --dir ../shop
```

It registers the app, and stops with the command for each value the app still
needs. Set those, run the launch again, and it deploys and prints the app's
address. Add the app's names to `/etc/hosts` with `kayra hosts lab`.

The builder clones the repository from its URL, not from your disk. A private
one needs a token that reads it: `git_token` in `servers/lab/secrets.yml`, then
`kayra setup lab`. No forge reaches a VM on your machine, so a push deploys
within the hour, or at once with `kayra app deploy lab shop`.

## A real server

A real server differs in three ways: its `secrets.yml` is encrypted, its
OpenTofu state is committed (encrypted too), and it changes only from a clean
`main` that matches its remote. This one is at Hetzner. A machine of your own
is `target: home`, see [the fleet](../../concepts/fleet/).

**1. A key for the secrets.** SOPS encrypts them to an age key, and `.sops.yaml`
at the fleet's root says which:

```bash
mkdir -p ~/.config/sops/age
age-keygen -o ~/.config/sops/age/keys.txt    # prints the public key, age1…
```

```yaml
# .sops.yaml
creation_rules:
  - path_regex: ^servers/[^/]+/secrets\.yml$
    age: age1…
```

SOPS looks for the key elsewhere on a Mac, so name it in `server.yml`, and keep
a copy in your password manager: without it nobody opens the secrets.

```yaml
# servers/shop/server.yml
kind: platform
target: hetzner
domain: shop.example.com
age_key_file: ~/.config/sops/age/keys.txt
apps: []
```

**2. Its secrets.** Write `servers/shop/secrets.yml` with these, then encrypt it
with `sops encrypt --in-place servers/shop/secrets.yml` **before** you commit it:

```yaml
# servers/shop/secrets.yml
authelia_session_secret: …            # openssl rand -hex 32
authelia_storage_encryption_key: …    # openssl rand -hex 32
webhook_secret: …                     # openssl rand -hex 32
git_token: …                          # reads your apps' repositories, writes commit statuses
authelia_users:
  sam:
    displayname: Sam
    email: sam@example.com
    password: "$argon2id$…"           # see Authentication
    groups: [admin]
terraform:
  hcloud_token: …                     # an API token of a Hetzner project, read and write
  state_passphrase: …                 # openssl rand -hex 32
```

[Authentication](../../concepts/authentication/) has the command for the password's hash.

**3. Its settings.** `servers/shop/vars.yml` may stay empty: the
[defaults](../../reference/settings/) are for a real server. Put your address in
`acme_email` in `servers/defaults.yml`, for Let's Encrypt.

**4. Its machine.**

```hcl
# servers/shop/terraform/main.tf
terraform {
  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "~> 1.45"
    }
  }
  encryption {
    key_provider "pbkdf2" "state" {
      passphrase = var.state_passphrase
    }
    method "aes_gcm" "state" {
      keys = key_provider.pbkdf2.state
    }
    state {
      method   = method.aes_gcm.state
      enforced = true
    }
    plan {
      method   = method.aes_gcm.state
      enforced = true
    }
  }
}

variable "hcloud_token" {
  type      = string
  sensitive = true
}

variable "state_passphrase" {
  type      = string
  sensitive = true
}

provider "hcloud" {
  token = var.hcloud_token
}

module "firewall" {
  source = "../../../node_modules/@yunuseon/kayra/terraform/modules/hcloud-firewall"
  name   = "shop"
}

module "server" {
  source               = "../../../node_modules/@yunuseon/kayra/terraform/modules/hcloud-server"
  name                 = "shop"
  ssh_public_key       = file(pathexpand("~/.ssh/id_ed25519.pub"))
  ssh_private_key_path = pathexpand("~/.ssh/id_ed25519")
  firewall_ids         = [module.firewall.firewall_id]
  inventory_path       = abspath("${path.root}/../inventory.ini")
}

output "server_ip" {
  value = module.server.ipv4_address
}
```

**5. Make it.** Add `/servers/shop/inventory.ini` to `.gitignore`, merge all of
this to `main`, push, and:

```bash
kayra validate shop
kayra provision shop       # the machine; kayra status shows its address
```

Point `deploy`, `auth` and `traefik` under your domain, and each app's hosts, at
that address: certificates come only once the names do. Commit the new
`terraform.tfstate` and `.terraform.lock.hcl` to `main`, push, then:

```bash
kayra deploy shop
```

Next: [change a fleet safely](../../guides/change-a-fleet/), and
[launch an app](../../reference/cli/#launching-an-app) with a webhook, so that a
push deploys at once.

# =============================================================================
# The checks — linters, validators and CLAUDE.md's rules, as a build. The
# context is the engine (KAYRA_ROOT); a fleet comes as the named context
# `fleet`, and CHECKS says which parts run (run.sh --platform / --fleet).
#
# The checks bring their own toolchain: the repo's workflow builds this, and
# the last RUN is the check. A failure fails the build.
#
# With --output type=cacheonly no image is left behind: nothing runs it.
#
#   docker build --output type=cacheonly -f ci/checks/Dockerfile .   # the engine alone
#   docker build --output type=cacheonly -f ci/checks/Dockerfile \
#     --build-context fleet=<fleet> \
#     --build-arg CHECKS="--platform --fleet /fleet" .                # with a fleet
# =============================================================================
# The kayra CLI's dependencies, from the package's lockfile; the checks need
# only node itself.
FROM node:24.22.1-trixie-slim AS cli
WORKDIR /cli
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts

# kayra ui's browser side (web/), from its own lockfile.
FROM node:24.22.1-trixie-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json web/.npmrc ./
RUN npm ci --ignore-scripts

FROM python:3.14.9-slim-trixie AS tools

# renovate: datasource=github-releases depName=koalaman/shellcheck
ARG SHELLCHECK_VERSION=v0.11.0
# renovate: datasource=github-releases depName=opentofu/opentofu
ARG TOFU_VERSION=v1.13.14
# renovate: datasource=github-releases depName=mikefarah/yq
ARG YQ_VERSION=v4.55.1
# renovate: datasource=github-releases depName=docker/compose
ARG COMPOSE_VERSION=v5.6.1
# renovate: datasource=github-releases depName=getsops/sops
ARG SOPS_VERSION=v3.13.3
# renovate: datasource=github-releases depName=FiloSottile/age
ARG AGE_VERSION=v1.3.2
# renovate: datasource=pypi depName=ansible-lint
ARG ANSIBLE_LINT_VERSION=26.10.1
# renovate: datasource=pypi depName=ansible-core
ARG ANSIBLE_CORE_VERSION=2.21.5
# renovate: datasource=pypi depName=yamllint
ARG YAMLLINT_VERSION=1.38.0

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl git jq xz-utils && \
    rm -rf /var/lib/apt/lists/*

RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) sc=x86_64; go=amd64; dc=x86_64 ;; \
      arm64) sc=aarch64; go=arm64; dc=aarch64 ;; \
    esac; \
    curl -fsSL "https://github.com/koalaman/shellcheck/releases/download/${SHELLCHECK_VERSION}/shellcheck-${SHELLCHECK_VERSION}.linux.${sc}.tar.xz" \
      | tar -xJ --strip-components=1 -C /usr/local/bin "shellcheck-${SHELLCHECK_VERSION}/shellcheck"; \
    curl -fsSL "https://github.com/opentofu/opentofu/releases/download/${TOFU_VERSION}/tofu_${TOFU_VERSION#v}_linux_${go}.tar.gz" \
      | tar -xz -C /usr/local/bin tofu; \
    curl -fsSL -o /usr/local/bin/yq "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/yq_linux_${go}"; \
    curl -fsSL -o /usr/local/bin/docker-compose "https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-${dc}"; \
    curl -fsSL -o /usr/local/bin/sops "https://github.com/getsops/sops/releases/download/${SOPS_VERSION}/sops-${SOPS_VERSION}.linux.${go}"; \
    curl -fsSL "https://github.com/FiloSottile/age/releases/download/${AGE_VERSION}/age-${AGE_VERSION}-linux-${go}.tar.gz" \
      | tar -xz --strip-components=1 -C /usr/local/bin age/age-keygen; \
    chmod +x /usr/local/bin/yq /usr/local/bin/docker-compose /usr/local/bin/sops

RUN pip install --no-cache-dir \
      "ansible-core==${ANSIBLE_CORE_VERSION}" \
      "ansible-lint==${ANSIBLE_LINT_VERSION}" \
      "yamllint==${YAMLLINT_VERSION}"

COPY ansible/requirements.yml /tmp/requirements.yml
# --no-cache: a build starts with no cache to gain from, and a reply Galaxy
# garbles once lands in it and fails the install ("Missing expected 'results'
# in ansible-galaxy cache").
RUN ansible-galaxy collection install --no-cache -r /tmp/requirements.yml

COPY --from=cli /usr/local/bin/node /usr/local/bin/node

# Replaced by --build-context fleet=<dir>; empty when the engine is checked alone.
FROM scratch AS fleet

FROM tools AS checks
ARG CHECKS=--platform
WORKDIR /kayra
COPY . .
COPY --from=cli /cli/node_modules node_modules
COPY --from=web /web/node_modules web/node_modules
COPY --from=fleet / /fleet
# OpenTofu's providers kept between runs, so the checks do not hang on GitHub.
RUN --mount=type=cache,id=tofu-providers,target=/root/.cache/tofu-providers \
    TF_PLUGIN_CACHE_DIR=/root/.cache/tofu-providers bash ci/checks/run.sh $CHECKS

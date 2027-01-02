import { inStep, type Report } from "../../core/drift/model.ts";

/** `kayra drift --json`: the shape cli.md documents. */
export const driftJson = (reports: readonly Report[]) => ({
  inStep: inStep(reports),
  servers: reports.map(({ server, compared }) => ({
    name: server.name,
    kind: server.kind,
    target: server.target,
    result: compared.kind,
    differences: compared.kind === "differs" ? compared.differences.map(({ what, detail }) => ({ what, detail: detail ?? null })) : [],
    undeployed: compared.kind === "differs" ? compared.undeployed.map(({ commit, title }) => ({ commit, title })) : [],
    reason: compared.kind === "not-compared" ? compared.reason : null,
  })),
} as const);

import { bad, muted, ok, pointing, strong, warn, type Line } from "../../core/text/spans.ts";
import { count } from "../../core/text/plural.ts";
import { inStep, type Compared, type Report } from "../../core/drift/model.ts";
import { typed } from "../../lib/typed.ts";

const mark = ({ kind }: Compared) => (kind === "same" ? ok("✓") : kind === "differs" ? bad("✗") : muted("·"));

const named = 3;

/** What was found on a server, under its name. */
const found = ({ server, compared }: Report) => {
  switch (compared.kind) {
    case "same":
      return typed<readonly Line[]>([]);
    case "not-compared":
      return typed<readonly Line[]>([["    ", `not compared: ${compared.reason}`]]);
    case "differs":
      return typed<readonly Line[]>([
        ...compared.differences.map(({ what, detail }) => typed<Line>(["    ", warn("~"), ` ${what}`, ...(detail === undefined ? [] : [muted(` · ${detail}`)])])),
        ...(compared.undeployed.length === 0
          ? []
          : [
              typed<Line>(["    ", warn("!"), ` ${count(compared.undeployed.length, "change")} of the fleet never deployed here, which may be all of it:`]),
              ...compared.undeployed.slice(0, named).map(({ commit, title }) => typed<Line>(["        ", muted(commit.slice(0, 8)), ` ${title}`])),
              ...(compared.undeployed.length > named ? [typed<Line>(["        ", muted(`and ${String(compared.undeployed.length - named)} more`)])] : []),
            ]),
        pointing("      ", `kayra plan ${server.name}`),
      ]);
  }
};

/** Each server with its mark and what differs, then the summary. */
export const driftView = (reports: readonly Report[]) => {
  const names = Math.max(0, ...reports.map(({ server }) => server.name.length));
  const differ = reports.filter(({ compared }) => compared.kind === "differs").length;
  const notCompared = reports.filter(({ compared }) => compared.kind === "not-compared").length;
  return typed<readonly Line[]>([
    ...reports.flatMap((report) => typed<readonly Line[]>([
      [mark(report.compared), " ", strong(report.server.name.padEnd(names)), muted(`  ${report.server.kind} on ${report.server.target}`)],
      ...found(report),
    ])),
    [],
    [
      inStep(reports) ? ok("✓") : differ > 0 ? bad("✗") : muted("·"), " ", count(reports.length, "server"), muted(" · "),
      differ === 0 ? ok("no differences") : bad(`${String(differ)} ${differ === 1 ? "differs" : "differ"} from the fleet`),
      ...(notCompared === 0 ? [] : [muted(" · "), `${String(notCompared)} not compared`]),
    ],
  ]);
};

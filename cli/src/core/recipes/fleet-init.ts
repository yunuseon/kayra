import { within, type AbsolutePath, type Domain, type ServerName } from "../fleet/brand.ts";
import { run, type Plan } from "../plan/model.ts";
import { onPath, type Engine } from "./steps.ts";
import { typed } from "../../lib/typed.ts";

/**
 * Where there is no fleet yet: one with a local test server, and this kayra
 * pinned in it. The files are fleet-init.ts's, so nothing it generates is in a
 * plan, a log or an answer.
 */
export const fleetInit = ({ kayra, version }: Engine, root: AbsolutePath, server: ServerName, domain: Domain) => typed<Plan>([
  onPath("git is installed", "git", "brew install git", "stop"),
  onPath("npm is installed", "npm", "it comes with Node", "stop"),
  run("Write the fleet", [process.execPath, within(kayra, "bin", "kayra-fleet-init.js"), JSON.stringify({ root, server, domain })]),
  run(`Pin kayra ${version}`, ["npm", "install", "--prefix", root, "--save-dev", "--save-exact", "--no-audit", "--no-fund", `@yunuseon/kayra@${version}`]),
  {
    kind: "note",
    text: [
      `Next, in ${root}:`,
      `  ${"kayra doctor".padEnd(`kayra up ${server}`.length)}  what is still missing on this machine`,
      `  kayra up ${server}  the VM, the platform on it, and its names in /etc/hosts (asks for sudo)`,
      `Then sign in at https://deploy.${domain}; the login is in servers/${server}/secrets.yml.`,
    ].join("\n"),
  },
]);

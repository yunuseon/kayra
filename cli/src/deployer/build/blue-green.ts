import { colors, copyProject, type Color } from "../../contracts/app-copies.ts";
import { all, attempt, err, flatMap, ok } from "../../lib/result.ts";
import { typed } from "../../lib/typed.ts";
import { serviceName, type AppName, type ServiceName } from "../brand.ts";
import { routeRule, type Route } from "./routes.ts";

export type { Color } from "../../contracts/app-copies.ts";

/**
 * Blue/green: an app that says so in app.yml (`blue_green`) runs as two copies
 * of its services during a deploy, `blue` and `green`, each a compose project
 * of its own, beside what both share in the app's own project. The next copy
 * starts next to the live one, is tried through Traefik behind a header only
 * the deployer sends, and takes over by one file Traefik reads. That file is
 * also the only record of which copy is live. Everything here is pure; the
 * run is runs/blue-green.ts.
 */
/**
 * Where a service runs. `copied`: once per copy, two at once during a deploy.
 * `stable`: once, in the app's own project, shared by both copies (a
 * database). `single`: in the copy, but never in two at once (a worker).
 */
export type Placement = "copied" | "stable" | "single";

export type BlueGreen = {
  readonly services: Readonly<Record<string, Placement>>;
  /** false: this release must never run beside the one before it (a migration the old code cannot live with). */
  readonly overlap: boolean;
};

const isPlacement = (value: unknown): value is Placement => value === "copied" || value === "stable" || value === "single";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

/** app.yml's `blue_green` as the builder read it at the commit: untrusted, so every field is checked. */
export const parseBlueGreen = (json: unknown) => {
  if (json === undefined || json === null) return ok<BlueGreen | undefined>(undefined);
  if (!isRecord(json)) return err("blue_green is not a mapping");
  const extra = Object.keys(json).find((key) => key !== "services" && key !== "overlap");
  if (extra !== undefined) return err(`blue_green.${extra} is not a blue_green field`);
  const overlap = json["overlap"] ?? true;
  const services = json["services"] ?? {};
  if (typeof overlap !== "boolean") return err("blue_green.overlap is not true or false");
  if (!isRecord(services)) return err("blue_green.services is not a mapping");
  const entries = all(Object.entries(services).map(([name, placement]) =>
    flatMap(serviceName(name), (service) =>
      isPlacement(placement)
        ? ok<readonly [ServiceName, Placement]>([service, placement])
        : err(`blue_green.services.${name}: ${String(placement)} is not copied, stable or single`))));
  return entries.ok ? ok<BlueGreen | undefined>({ services: Object.fromEntries(entries.value), overlap }) : entries;
};

export const other = (color: Color | undefined) => typed<Color>(color === "blue" ? "green" : "blue");

/**
 * How Traefik finds a copied service on platform-public, where every app is.
 * Compose also puts each service's own name there, so the policy refuses a
 * service named under `.kayra.internal`: nobody else can answer to this.
 */
const address = (app: AppName, color: Color, service: string) => `${service}.${color}.${app}.kayra.internal`;

const placementOf = (spec: BlueGreen, service: string) => (Object.hasOwn(spec.services, service) ? spec.services[service] : undefined) ?? "copied";

/** A service's name in a copy, also where the copy meets what it shares with the other. */
export const serviceInCopy = (service: string, color: Color) => `${service}-${color}`;

type Services = Readonly<Record<string, Readonly<Record<string, unknown>>>>;
type Admitted = { readonly services: Services; readonly networks: Readonly<Record<string, unknown>> };

const parseAdmitted = (admitted: string) =>
  flatMap(
    attempt(() => ok<unknown>(JSON.parse(admitted)), (why) => `the admitted config is not JSON: ${why}`),
    (config) => {
      const services = isRecord(config) ? config["services"] : undefined;
      const networks = isRecord(config) ? config["networks"] : undefined;
      if (!isRecord(services)) return err("the admitted config has no services");
      return ok<Admitted>({
        services: Object.fromEntries(Object.entries(services).flatMap(([name, definition]) => typed<readonly (readonly [string, Readonly<Record<string, unknown>>])[]>(isRecord(definition) ? [[name, definition]] : []))),
        networks: isRecord(networks) ? networks : {},
      });
    },
  );

/** The app's services by where they run. */
export const placements = (spec: BlueGreen, admitted: string) =>
  flatMap(parseAdmitted(admitted), ({ services }) => {
    const placed = (placement: Placement) => Object.freeze(Object.keys(services).filter((name) => placementOf(spec, name) === placement));
    return ok<Readonly<Record<Placement, readonly string[]>>>({ copied: placed("copied"), stable: placed("stable"), single: placed("single") });
  });

/** The networks a service joins; Compose spells out the implicit default. */
const networksOf = (definition: Readonly<Record<string, unknown>>) => (isRecord(definition["networks"]) ? definition["networks"] : { default: null });

/** On each of a copy's containers: the services it shares, so the deployer knows later what is not left over. */
const stableLabel = "kayra.stable";

const aliasesOf = (settings: unknown) => {
  const aliases: unknown = isRecord(settings) ? settings["aliases"] : undefined;
  return Object.freeze(Array.isArray(aliases) ? aliases.filter((alias) => typeof alias === "string") : []);
};

const sharedNetwork = (network: string) => `kayra-shared-${network}`;

const copiedService = (app: AppName, color: Color, routed: readonly string[], shared: readonly string[], stable: readonly string[]) =>
  ([name, definition]: readonly [string, Readonly<Record<string, unknown>>]) => {
    const dependsOn = isRecord(definition["depends_on"]) ? definition["depends_on"] : {};
    const networks = Object.entries(networksOf(definition));
    return typed<readonly [string, unknown]>([serviceInCopy(name, color), {
      ...definition,
      restart: definition["restart"] ?? "unless-stopped",
      // A shared service is up before the copy starts, and depends on nothing in it.
      depends_on: Object.fromEntries<unknown>(Object.entries(dependsOn).filter(([service]) => !stable.includes(service)).map(([service, condition]) => [serviceInCopy(service, color), condition] as const)),
      networks: Object.fromEntries<unknown>([
        // Its own network answers first: a name of this app is this copy's.
        ...networks.map(([network, settings]) => [network, {
          aliases: [name, ...aliasesOf(settings)],
          gw_priority: 1,
        }] as const),
        ...networks.filter(([network]) => shared.includes(network)).map(([network]) => [sharedNetwork(network), null] as const),
        ...(routed.includes(name) ? [["platform-public", { aliases: [address(app, color, name)] }] as const] : []),
      ]),
      labels: {
        ...(isRecord(definition["labels"]) ? definition["labels"] : {}),
        [stableLabel]: stable.join(","),
      },
    }]);
  };

/**
 * One copy's compose file, from the admitted config: what the policy checked,
 * with its variables resolved, is what runs. Each service keeps its name as
 * an alias on the copy's own networks, so a copy only ever talks to itself;
 * on a network it shares with a stable service it is known by its copy's name.
 */
export const copyFile = (app: AppName, color: Color, spec: BlueGreen, routes: readonly Route[], admitted: string) =>
  flatMap(parseAdmitted(admitted), ({ services, networks }) => {
    const entries = Object.entries(services);
    const stable = entries.filter(([name]) => placementOf(spec, name) === "stable");
    const copied = entries.filter(([name]) => placementOf(spec, name) !== "stable");
    const used = [...new Set(copied.flatMap(([, definition]) => Object.freeze(Object.keys(networksOf(definition)))))];
    const shared = used.filter((network) => stable.some(([, definition]) => Object.hasOwn(networksOf(definition), network)));
    const nameOf = (network: string) => {
      const definition = networks[network];
      const name = isRecord(definition) ? definition["name"] : undefined;
      return typeof name === "string" ? name : `${app}_${network}`;
    };
    const own = (network: string) => typed<Readonly<Record<string, unknown>>>(Object.fromEntries(Object.entries(isRecord(networks[network]) ? networks[network] : {}).filter(([key]) => key !== "name")));
    return ok<string>(`${JSON.stringify({
      services: Object.fromEntries(copied.map(copiedService(app, color, routes.map((route) => route.service), shared, stable.map(([name]) => name)))),
      networks: {
        ...Object.fromEntries(used.map((network) => [network, own(network)] as const)),
        ...Object.fromEntries(shared.map((network) => [sharedNetwork(network), { name: nameOf(network), external: true }] as const)),
        "platform-public": { name: "platform-public", external: true },
      },
    }, null, 2)}\n`);
  });

/** What a copy's services may take at most, in bytes: the policy makes each of them say. */
export const copyMemory = (spec: BlueGreen, admitted: string) =>
  flatMap(parseAdmitted(admitted), ({ services }) => ok<number>(Object.entries(services)
    .filter(([name]) => placementOf(spec, name) !== "stable")
    .reduce((sum, [, definition]) => {
      const deploy = isRecord(definition["deploy"]) ? definition["deploy"] : {};
      const resources = isRecord(deploy["resources"]) ? deploy["resources"] : {};
      const limits = isRecord(resources["limits"]) ? resources["limits"] : {};
      const replicas = typeof deploy["replicas"] === "number" ? deploy["replicas"] : 1;
      const limit = Number(definition["mem_limit"] ?? limits["memory"]);
      return sum + (Number.isFinite(limit) ? limit * replicas : 0);
    }, 0)));

/** The answer names the copy it came from, so the deployer sees Traefik follow. */
export const copyHeader = "X-Kayra-Copy";
/** Shown with a run's token, it reaches the copy that is not live yet. */
export const candidateHeader = "X-Kayra-Candidate";

/** Above every router Docker's labels make, whose priority is their rule's length: an app's first copy takes over from its containers. */
const priority = { live: 100_000, candidate: 200_000 } as const;

type Part = keyof typeof priority;

/** Traefik's routers, services and middlewares, by name. */
type Routing = Readonly<Record<"routers" | "services" | "middlewares", Readonly<Record<string, unknown>>>>;

/** Every name Traefik shares between apps starts `<app>_`: an app's name has no underscore, so none is another's. */
const header = (app: AppName, part: Part) => `${app}_${part}`;

const routing = (app: AppName, domain: string, routes: readonly Route[], color: Color, token: string | undefined) => {
  const part = token === undefined ? "live" : "candidate";
  const named = routes.map((route, index) => {
    const limit = token === undefined ? route.rateLimit : undefined;
    return Object.freeze({ route, name: `${header(app, part)}_${String(index)}`, limits: Object.freeze(limit === undefined ? [] : [limit]) });
  });
  const entry = (name: string, value: unknown) => typed<readonly [string, unknown]>([name, value]);
  return typed<Routing>({
    routers: Object.fromEntries(named.map(({ route, name, limits }) => {
      const rule = token === undefined ? routeRule(route, domain) : `${routeRule(route, domain)} && Header(\`${candidateHeader}\`, \`${token}\`)`;
      return entry(name, {
        rule, entryPoints: ["websecure"], tls: { certResolver: "le" }, service: name,
        // A longer rule first, as Traefik orders them itself: a route with a path beats its host's without one.
        priority: priority[part] + rule.length,
        middlewares: [header(app, part), ...limits.map(() => `${name}_limit`)],
      });
    })),
    services: Object.fromEntries(named.map(({ route, name }) =>
      entry(name, { loadBalancer: { servers: [{ url: `http://${address(app, color, route.service)}:${String(route.port)}` }] } }))),
    middlewares: Object.fromEntries([
      entry(header(app, part), { headers: { customResponseHeaders: { [copyHeader]: color } } }),
      ...named.flatMap(({ name, limits }) => Object.freeze(limits.map((rateLimit) => entry(`${name}_limit`, { rateLimit })))),
    ]),
  });
};

const written = (http: Readonly<Record<string, unknown>>) => `${JSON.stringify({ http }, null, 2)}\n`;

/** What Traefik reads for an app with copies: every route to this one; with a token, only for whoever shows it. */
export const copyRoutes = (app: AppName, domain: string, routes: readonly Route[], color: Color, token?: string) => written(routing(app, domain, routes, color, token));

const httpOf = (routes: string) => {
  const parsed = attempt(() => ok<unknown>(JSON.parse(routes)), () => "");
  const http = parsed.ok && isRecord(parsed.value) ? parsed.value["http"] : undefined;
  return typed<Readonly<Record<string, unknown>>>(isRecord(http) ? http : {});
};

/** The live copy's routes exactly as they are, and the candidate's beside them. */
export const withCandidate = (live: string | undefined, candidate: string) => {
  const [now, next] = [httpOf(live ?? ""), httpOf(candidate)] as const;
  return written(Object.fromEntries(Object.entries(next).map(([kind, entries]) => [kind, { ...(isRecord(now[kind]) ? now[kind] : {}), ...(isRecord(entries) ? entries : {}) }] as const)));
};

/** The live copy, as the file Traefik reads says; undefined where an app has none. */
export const liveCopy = (app: AppName, routes: string | undefined) => {
  if (routes === undefined) return undefined;
  const color = ["middlewares", header(app, "live"), "headers", "customResponseHeaders", copyHeader]
    .reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), httpOf(routes));
  return color === "blue" || color === "green" ? color : undefined;
};

/** One of an app's containers, in its own project or a copy's. */
export type AppContainer = {
  readonly id: string;
  /** undefined: the app's own project. */
  readonly copy: Color | undefined;
  readonly service: string;
  readonly state: string;
  /** What a copy shares with the other; empty on the app's own containers. */
  readonly stable: readonly string[];
};

export const containerFormat = ["{{.ID}}", ...["com.docker.compose.project", "com.docker.compose.service", stableLabel].map((name) => `{{.Label "${name}"}}`), "{{.State}}"].join("|");

export const parseAppContainers = (app: AppName, stdout: string) =>
  Object.freeze(stdout.split("\n").flatMap((line) => {
    const [id = "", project = "", service = "", stable = "", state = ""] = line.split("|");
    const copy = colors.find((color) => project === copyProject(app, color));
    if (copy === undefined && project !== app) return Object.freeze([]);
    return Object.freeze([typed<AppContainer>({ id, copy, service, stable: stable.split(",").filter((name) => name !== ""), state })]);
  }));

/** What answers the app's visitors now, and so gives way to the next copy: the live copy, or the app's own containers but for the stable ones. */
export const serving = (live: Color | undefined, containers: readonly AppContainer[], stable: readonly string[]) =>
  Object.freeze(containers.filter((container) => container.copy === live && (live !== undefined || !stable.includes(container.service))));

/** What is left over beside the live copy: the other copy, and the app's own containers from before it had copies. */
export const leftOver = (live: Color | undefined, containers: readonly AppContainer[]) => {
  const stable = containers.find((container) => container.copy === live && live !== undefined)?.stable;
  return Object.freeze({
    copies: Object.freeze(colors.filter((color) => color !== live && containers.some((container) => container.copy === color))),
    // Without a live copy the app's own containers are what serves.
    containers: Object.freeze(stable === undefined ? [] : containers.filter((container) => container.copy === undefined && !stable.includes(container.service)).map((container) => container.id)),
  });
};

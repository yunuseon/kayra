import type { ReachState, Status, Tone } from "../../cli/src/clients/wire/contract.gen.ts";
import { typed } from "./typed.ts";

export type Server = Status["servers"][number];

/** A cell of the status: what it says, and in which tone; `waiting` while its answer is still coming. */
export type Cell = { readonly text: string; readonly tone: Tone | "waiting"; readonly title?: string };

const ms = (value: number | null) => (value === null ? "" : ` · ${String(value)} ms`);

/** A failed answer in words. */
const failed: Readonly<Record<ReachState, string>> = {
  pending: "asking",
  open: "open",
  answered: "answered",
  refused: "refused",
  "no-answer": "no answer",
  unreachable: "unreachable",
  "unknown-host": "unknown host",
  "bad-certificate": "bad certificate",
  failed: "failed",
  skipped: "not asked",
};

export const machine = (server: Server) => {
  const { state, address, reason } = server.machine;
  switch (state) {
    case "pending":
      return typed<Cell>({ text: "asking OpenTofu", tone: "waiting" });
    case "found":
      return typed<Cell>({ text: address ?? "an address OpenTofu does not give", tone: address === null ? "warn" : "strong" });
    case "not-provisioned":
      return typed<Cell>({ text: "not provisioned", tone: "muted" });
    case "no-machine":
      return typed<Cell>({ text: "no machine in its state", tone: "muted" });
    case "unreadable":
      return typed<Cell>({ text: "state unreadable", tone: "bad", ...(reason === null ? {} : { title: reason }) });
  }
};

export const ssh = (server: Server) => {
  const { state, error } = server.ssh;
  switch (state) {
    case "pending":
      return typed<Cell>({ text: "connecting", tone: "waiting" });
    case "open":
      return typed<Cell>({ text: `port ${String(server.ssh.port)} open${ms(server.ssh.ms)}`, tone: "ok" });
    case "refused":
      return typed<Cell>({ text: "off (refused)", tone: "warn", title: "Nothing listens: SSH may be on only on demand." });
    case "skipped":
      return typed<Cell>({ text: "not asked", tone: "muted" });
    case "answered":
    case "no-answer":
    case "unreachable":
    case "unknown-host":
    case "bad-certificate":
    case "failed":
      return typed<Cell>({ text: failed[state], tone: "bad", ...(error === null ? {} : { title: error }) });
  }
};

/** Its login (Authelia's health), on a platform server; nothing to ask elsewhere. */
export const login = (server: Server) => {
  const { https } = server;
  if (https === null) return undefined;
  switch (https.state) {
    case "pending":
      return typed<Cell | undefined>({ text: "asking", tone: "waiting" });
    case "answered":
      return typed<Cell | undefined>({
        text: `HTTP ${String(https.status ?? "?")}${ms(https.ms)}`,
        tone: https.status !== null && https.status < 400 ? "ok" : "bad",
      });
    case "skipped":
      return typed<Cell | undefined>({ text: "not asked", tone: "muted" });
    case "open":
    case "refused":
    case "no-answer":
    case "unreachable":
    case "unknown-host":
    case "bad-certificate":
    case "failed":
      return typed<Cell | undefined>({ text: failed[https.state], tone: "bad", ...(https.error === null ? {} : { title: https.error }) });
  }
};

/** Which kayra set it up; where that is not the fleet's pin, a warning naming both. Not part of its health: an older kayra still works. */
export const kayra = (server: Server) => {
  const { state, pin, version, error } = server.kayra;
  const behind = `This fleet pins kayra ${pin}: a setup records it.`;
  switch (state) {
    case "pending":
      return typed<Cell>({ text: "asking", tone: "waiting" });
    case "recorded":
      return version === pin ? typed<Cell>({ text: pin, tone: "ok" }) : typed<Cell>({ text: `${version ?? "?"} → ${pin}`, tone: "warn", title: behind });
    case "unrecorded":
      return typed<Cell>({ text: `unrecorded → ${pin}`, tone: "warn", title: `Set up by a kayra that recorded no version. ${behind}` });
    case "unreadable":
      return typed<Cell>({ text: "unreadable", tone: "bad", ...(error === null ? {} : { title: error }) });
    case "skipped":
      return typed<Cell>({ text: "not asked", tone: "muted" });
  }
};

/** The merged changes it has not received; their titles on hover. Not part of its health: it runs as it was set up. */
export const waiting = (server: Server) => {
  const { state, changes, error, fetched } = server.waiting;
  switch (state) {
    case "pending":
      return typed<Cell>({ text: "asking", tone: "waiting" });
    case "known":
      return changes.length === 0
        ? typed<Cell>({ text: fetched === false ? "none (origin did not answer)" : "none", tone: "ok" })
        : typed<Cell>({ text: `${String(changes.length)} merged change${changes.length === 1 ? "" : "s"}`, tone: "warn", title: changes.map(({ title }) => title).join("\n") });
    case "unrecorded":
      return typed<Cell>({ text: "unrecorded", tone: "muted", title: "Its last setup recorded no commit; the next one does." });
    case "unreadable":
      return typed<Cell>({ text: "unreadable", tone: "bad", ...(error === null ? {} : { title: error }) });
    case "skipped":
      return typed<Cell>({ text: "not asked", tone: "muted" });
  }
};

/** One word for a server at a glance: up when everything it was asked answered well. */
export const health = (server: Server | undefined) => {
  if (server === undefined) return typed<Tone | "waiting">("waiting");
  const cells = [machine(server), ssh(server), login(server)].flatMap((cell) => (cell === undefined ? Object.freeze([]) : Object.freeze([cell.tone])));
  if (cells.includes("waiting")) return typed<Tone | "waiting">("waiting");
  if (cells.includes("bad")) return typed<Tone | "waiting">("bad");
  if (cells.includes("warn")) return typed<Tone | "waiting">("warn");
  return cells.includes("ok") ? typed<Tone | "waiting">("ok") : typed<Tone | "waiting">("muted");
};

/** A server's state as a boot log says it: a word in brackets, and its tone. Behind the pin only when nothing else is wrong. */
export type Verdict = { readonly word: string; readonly tone: Tone | "waiting" };
export const verdict = (server: Server | undefined) => {
  const tone = health(server);
  if (tone === "waiting") return typed<Verdict>({ word: "ASKING", tone });
  if (tone === "bad") return typed<Verdict>({ word: "FAIL", tone });
  if (tone === "warn") return typed<Verdict>({ word: "WARN", tone });
  if (server !== undefined && kayra(server).tone === "warn") return typed<Verdict>({ word: "BEHIND", tone: "warn" });
  return tone === "ok" ? typed<Verdict>({ word: "OK", tone }) : typed<Verdict>({ word: "--", tone });
};

/** A word centred in a six-wide bracket, as init systems print it: `[  OK  ]`. */
export const bracket = (word: string) => {
  const room = Math.max(0, 6 - word.length);
  return `[${" ".repeat(Math.floor(room / 2))}${word}${" ".repeat(Math.ceil(room / 2))}]`;
};

/** A tone as one glyph, so a state never rests on its colour alone. */
export const glyph: Readonly<Record<Tone | "waiting", string>> = {
  ok: "●",
  warn: "▲",
  bad: "✕",
  waiting: "◌",
  active: "◐",
  muted: "○",
  strong: "●",
  accent: "◆",
};

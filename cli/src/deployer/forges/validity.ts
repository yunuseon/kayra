import { typed } from "../../lib/typed.ts";
import type { Answered, Validity } from "./forge.ts";

/** What an answer says of the token it was asked with: 401 is a refusal, and only a good answer is read further. */
export const until = (answer: Answered | undefined, read: (answer: Answered) => Validity) => {
  if (answer === undefined) return typed<Validity>({ kind: "unknown", why: "no answer" });
  if (answer.status === 401) return typed<Validity>({ kind: "refused" });
  if (answer.status !== 200) return typed<Validity>({ kind: "unknown", why: `HTTP ${String(answer.status)}` });
  const valid = read(answer);
  return valid.kind === "until" && Number.isNaN(valid.at) ? typed<Validity>({ kind: "unknown", why: "its end is no date" }) : valid;
};

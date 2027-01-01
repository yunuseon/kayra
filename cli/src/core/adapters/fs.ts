import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { typed } from "../../lib/typed.ts";

/** A file's text; undefined where there is none. */
export const textAt = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

/** The folders in a directory, by name; none where it is missing. */
export const foldersIn = (path: string) =>
  existsSync(path)
    ? readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .toSorted()
    : typed<readonly string[]>([]);

/** The files in a directory ending in `suffix`, by name; none where it is missing. */
export const filesIn = (path: string, suffix: string) =>
  existsSync(path)
    ? readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
        .map((entry) => entry.name)
        .toSorted()
    : typed<readonly string[]>([]);

/** The text of every file under a directory, at any depth; none where it is missing. */
export const textsUnder = (path: string) =>
  existsSync(path)
    ? readdirSync(path, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    : typed<readonly string[]>([]);

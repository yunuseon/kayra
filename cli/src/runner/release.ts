import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, copyFile, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { z } from "zod";
import type { infrastructureReleaseSchema } from "../contracts/infrastructure-job.ts";

type Release = z.infer<typeof infrastructureReleaseSchema>;
const manifest = z.object({ name: z.literal("@yunuseon/kayra"), version: z.string() });
const execute = promisify(execFile);

export const withVerifiedRelease = async <T>(release: Release, artifact: string, dependencies: string, run: (entry: string) => Promise<T>) => {
  const directory = await mkdtemp(join(tmpdir(), "kayra-runner-release-"));
  try {
    // Hash and unpack the same private copy even if the staged artifact is replaced.
    const archive = join(directory, "kayra.tgz");
    await copyFile(artifact, archive);
    const hash = createHash("sha256");
    await pipeline(createReadStream(archive), hash);
    if (hash.digest("hex") !== release.sha256) throw new Error("Kayra package SHA-256 does not match the pinned release");
    await execute("tar", ["-xzf", archive, "-C", directory, "--no-same-owner"], { env: { PATH: process.env["PATH"] }, timeout: 30_000 });
    const root = join(directory, "package");
    const metadata = manifest.parse(JSON.parse(await readFile(join(root, "package.json"), "utf8")));
    if (metadata.version !== release.version) throw new Error("Kayra package version does not match the pinned release");
    const entry = join(root, "cli/dist/main.js");
    await access(entry, constants.R_OK);
    if (!(await stat(dependencies)).isDirectory()) throw new Error("Kayra release dependencies must be a provisioned directory");
    await symlink(dependencies, join(root, "node_modules"), "dir");
    return await run(entry);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

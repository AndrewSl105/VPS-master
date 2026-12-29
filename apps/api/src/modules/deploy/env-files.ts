import path from "node:path";
import { serializeDotenv } from "@panel/shared";
import type { NodeFs } from "../../nodes/types";
import { contentHash, managedFiles, setContentHash } from "../env/files";
import { resolveEnvFiles } from "../env/service";

export interface EnvValues {
  vars: Record<string, string>;
  secretKeys: string[];
}

/** Env of a deployment, stored encrypted with it. `files` is absent in deployments made before 0.13. */
export interface EnvSnapshot extends EnvValues {
  files?: Record<string, EnvValues>;
}

const content = (v: EnvValues) => serializeDotenv(Object.entries(v.vars).map(([key, value]) => ({ key, value })));

export interface WriteEnvInput {
  fs: Pick<NodeFs, "readFile" | "writeFile" | "exists" | "mkdirp">;
  repo: string;
  envFile: string;
  projectId: string;
  snapshot: EnvSnapshot;
  /** Is the file part of the commit being deployed? */
  isTracked: (file: string) => Promise<boolean>;
  log: { info(text: string): void; addSecrets(values: string[]): void };
}

/**
 * Writes the main .env and every managed env file; returns the snapshot of what was written. All
 * managed files are checked first: when one was edited on the server, nothing at all is written.
 */
export async function writeProjectEnv(input: WriteEnvInput): Promise<EnvSnapshot> {
  const { fs, repo, projectId, snapshot, log } = input;
  const secrets = (v: EnvValues) => v.secretKeys.map((k) => v.vars[k] ?? "");
  log.addSecrets(secrets(snapshot));

  const current = resolveEnvFiles(projectId);
  const plan: { file: string; abs: string; values: EnvValues; data: string; hash: string; write: boolean }[] = [];
  const changed: string[] = [];
  for (const row of managedFiles(projectId)) {
    if (await input.isTracked(row.path)) {
      log.info(`${row.path} is part of this commit: left as it is in the repository`);
      continue;
    }
    const old = snapshot.files?.[row.path];
    if (snapshot.files && !old) log.info(`${row.path} was not managed in that deployment: using its current values`);
    const values = old ?? current[row.path] ?? { vars: {}, secretKeys: [] };
    log.addSecrets(secrets(values));
    const abs = path.posix.join(repo, row.path);
    const data = content(values);
    const hash = contentHash(data);
    const onServer = (await fs.exists(abs)) ? contentHash(await fs.readFile(abs)) : null;
    if (onServer !== null && onServer !== hash && onServer !== row.contentHash) changed.push(row.path);
    plan.push({ file: row.path, abs, values, data, hash, write: onServer !== hash });
  }
  if (changed.length) {
    throw new Error(
      `${changed.join(", ")} changed on the server since the panel last read or wrote it. No env file was written. ` +
        "Open the project's Environment tab, select the file, and either import it again or keep the panel's version",
    );
  }

  await fs.writeFile(input.envFile, content(snapshot), 0o600);
  log.info(`Wrote ${Object.keys(snapshot.vars).length} variable(s) to ${path.posix.relative(repo, input.envFile)} (values hidden)`);
  const files: Record<string, EnvValues> = {};
  for (const p of plan) {
    if (p.write) {
      const dir = path.posix.dirname(p.abs);
      if (!(await fs.exists(dir))) await fs.mkdirp(dir, 0o755);
      await fs.writeFile(p.abs, p.data, 0o600);
    }
    // Right after the write: a deploy that fails later must not look like a change made on the server.
    setContentHash(projectId, p.file, p.hash);
    log.info(`${p.write ? "Wrote" : "Unchanged:"} ${Object.keys(p.values.vars).length} variable(s) ${p.write ? "to" : "in"} ${p.file} (values hidden)`);
    files[p.file] = p.values;
  }
  return { vars: snapshot.vars, secretKeys: snapshot.secretKeys, files };
}

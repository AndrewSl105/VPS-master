import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { ZodError } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EnvDto, EnvFileDto, EnvFileImportResult, EnvVersionDto } from "@panel/shared";
import { db, runMigrations } from "../src/db/client";
import { auditLog, envVars, envVersions, projectEnvFiles, projects } from "../src/db/schema";
import { composeLocation } from "../src/modules/deploy/compose";
import { writeProjectEnv, type EnvSnapshot } from "../src/modules/deploy/env-files";
import { contentHash, envFilesOf, safeComposeError } from "../src/modules/env/files";
import { envRoutes } from "../src/modules/env/routes";
import { listVars, replaceVars, resolveEnv } from "../src/modules/env/service";
import { nodes } from "../src/nodes/registry";

// `compose config` needs the CLI only, not a Docker daemon.
const hasCompose = spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0;

const project = { id: "ef1", slug: "envy", serverId: "local", rootDir: ".", composePath: "docker-compose.yml" };
let repo: string;
let app: FastifyInstance;
const on = (f: string) => path.join(repo, f);
const put = (f: string, text: string) => {
  fs.mkdirSync(path.dirname(on(f)), { recursive: true });
  fs.writeFileSync(on(f), text);
};
const read = (f: string) => fs.readFileSync(on(f), "utf8");

const COMPOSE = `
services:
  web:
    image: x
    env_file:
      - path: ./app/base.env
      - path: ./app/.env.\${STAGE:?set it}
  worker:
    image: x
    profiles: [extra]
    env_file:
      - path: ./optional.env
        required: false
  other:
    image: x
    env_file: [./unmanaged.env, ../outside.env]
`;

async function call<T>(method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) {
  const res = await app.inject({ method, url: `/projects/${project.id}${url}`, payload });
  return { status: res.statusCode, body: res.json() as T & { error?: { message: string } }, text: res.body };
}

/** What `docker compose` really hands to each service. */
function containerEnv(service: string): Record<string, string> {
  const res = spawnSync("docker", ["compose", "-f", on("docker-compose.yml"), "--profile", "*", "config", "--format", "json"], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(res.stderr);
  const doc = JSON.parse(res.stdout) as { services: Record<string, { environment?: Record<string, string> }> };
  return doc.services[service]!.environment ?? {};
}

const logs: string[] = [];
const masked: string[] = [];
const deployEnv = (snapshot: EnvSnapshot = { vars: { STAGE: "live" }, secretKeys: [] }, tracked: string[] = []) =>
  writeProjectEnv({
    fs: nodes.get("local").fs,
    repo,
    envFile: composeLocation(project).envFile,
    projectId: project.id,
    snapshot,
    isTracked: async (f) => tracked.includes(f),
    log: { info: (t) => logs.push(t), addSecrets: (v) => masked.push(...v) },
  });
const manage = (file: string, vars: Record<string, string>, hash: string | null) => {
  replaceVars({ projectId: project.id, file }, Object.entries(vars).map(([key, value]) => ({ key, value, isSecret: true })));
  db.insert(projectEnvFiles).values({ id: `row-${file}`, projectId: project.id, path: file, contentHash: hash }).run();
};

beforeAll(async () => {
  runMigrations();
  db.insert(projects).values({ ...project, name: "Envy", repoUrl: "https://github.com/a/envy", authType: "public" }).run();
  repo = composeLocation(project).repo;
  app = Fastify();
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) =>
    reply.status(err instanceof ZodError ? 400 : (err.statusCode ?? 500)).send({ error: { message: err.message } }),
  );
  await app.register(envRoutes);
});
afterAll(() => app.close());

beforeEach(() => {
  logs.length = masked.length = 0;
  db.delete(projectEnvFiles).run();
  db.delete(envVars).run();
  db.delete(envVersions).run();
  fs.rmSync(repo, { recursive: true, force: true });
  put("docker-compose.yml", COMPOSE);
  put(".env", "STAGE=live\nROOT=from-root\n");
  put("app/base.env", "FIRST=one\n");
  put("app/.env.live", "# comment\nA=1\nREF=${FIRST}-${ROOT}\nCUT=abc$nope\nQ=\"it's\"\nLIT='a$b'\nMULTI=\"l1\nl2\"\nPEM='-----BEGIN-----\nx$y=\n-----END-----'\n");
  put("unmanaged.env", "KEEP=me # exactly\n");
});

describe.skipIf(!hasCompose)("with docker compose", () => {
  it("lists every env file the compose file names, interpolated and across profiles", async () => {
    const { body } = await call<EnvFileDto[]>("GET", "/env-files/scan");
    expect(body.map((f) => [f.path, f.state, f.required, f.managed])).toEqual(
      expect.arrayContaining([
        ["app/.env.live", "present", true, false],
        ["app/base.env", "present", true, false],
        ["optional.env", "missing", false, false],
        ["unmanaged.env", "present", true, false],
      ]),
    );
    expect(body).toHaveLength(5);
    expect(body.find((f) => f.path.endsWith("/outside.env"))?.blocked).toMatch(/Outside/);
  });

  it("imports what containers receive, and writing it back changes nothing for them", async () => {
    fs.writeFileSync(path.join(repo, "../outside.env"), "");
    const before = containerEnv("web");
    expect(before).toMatchObject({ REF: "one-from-root", CUT: "abc", MULTI: "l1\nl2" });
    expect(before.PEM).toBe("-----BEGIN-----\nx$$y=\n-----END-----"); // config prints $ as $$

    const ask = await call<EnvFileImportResult>("POST", "/env-files/import", { path: "app/.env.live" });
    expect(ask.body.imported).toBe(false);
    expect(ask.body.expanded).toEqual(expect.arrayContaining(["REF", "CUT"]));
    expect(ask.body.expanded).not.toContain("LIT");
    expect(ask.text).not.toContain("abc");
    expect(db.select().from(projectEnvFiles).all()).toHaveLength(0);

    const ok = await call<EnvFileImportResult>("POST", "/env-files/import", { path: "app/.env.live", confirmHash: ask.body.hash });
    expect(ok.body.imported).toBe(true);
    expect(listVars({ projectId: project.id, file: "app/.env.live" }).every((v) => v.isSecret)).toBe(true);

    await deployEnv({ vars: { STAGE: "live", ROOT: "from-root" }, secretKeys: [] });
    expect(containerEnv("web")).toEqual(before);
    expect(read("app/.env.live")).not.toContain("# comment");
    expect(read("unmanaged.env")).toBe("KEEP=me # exactly\n");
    expect(read("app/base.env")).toBe("FIRST=one\n");
  });

  it("asks again when the file changed after the question", async () => {
    const ask = await call<EnvFileImportResult>("POST", "/env-files/import", { path: "app/.env.live" });
    fs.appendFileSync(on("app/.env.live"), "NEW=$FIRST\n");
    const again = await call<EnvFileImportResult>("POST", "/env-files/import", { path: "app/.env.live", confirmHash: ask.body.hash });
    expect(again.body.imported).toBe(false);
    expect(again.body.expanded).toContain("NEW");
  });

  it("refuses what it can't keep, by name, without showing values", async () => {
    put("unmanaged.env", "GOOD=hunter2hunter2\nBARE\n");
    const bare = await call("POST", "/env-files/import", { path: "unmanaged.env" });
    expect([bare.status, bare.body.error?.message]).toEqual([422, expect.stringContaining("line 2")]);
    put("unmanaged.env", "GOOD=hunter2hunter2\n1BAD=x\n");
    expect((await call("POST", "/env-files/import", { path: "unmanaged.env" })).body.error?.message).toMatch(/not imported/);
    put("unmanaged.env", "OK=1\nBROKEN='hunter2hunter2\n");
    const broken = await call("POST", "/env-files/import", { path: "unmanaged.env" });
    expect(broken.body.error?.message).toBe("unmanaged.env is not valid near line 3");
    expect(broken.text + bare.text).not.toContain("hunter2");
    expect(db.select().from(projectEnvFiles).all()).toHaveLength(0);
  });

  it("refuses a value that differs between services", async () => {
    put("docker-compose.yml", "services:\n  a: {image: x, env_file: [one.env, shared.env]}\n  b: {image: x, env_file: [two.env, shared.env]}\n");
    put("one.env", "WHO=a\n");
    put("two.env", "WHO=b\n");
    put("shared.env", "SAME=1\nHELLO=hi-${WHO}\n");
    const r = await call("POST", "/env-files/import", { path: "shared.env" });
    expect(r.status).toBe(422);
    expect(r.body.error?.message).toMatch(/differ between services.*: HELLO$/);
  });

  it("only opens paths the compose file names", async () => {
    put("private.txt", "S=1\n");
    for (const p of ["private.txt", "../../../etc/passwd", "/etc/passwd", ".env"]) {
      expect((await call("POST", "/env-files/import", { path: p })).status).toBe(404);
    }
    fs.writeFileSync(path.join(repo, "../outside.env"), "S=1\n");
    const outside = (await call<EnvFileDto[]>("GET", "/env-files/scan")).body.find((f) => f.blocked)!;
    expect((await call("POST", "/env-files/import", { path: outside.path })).status).toBe(409);
  });

  it("creates a file that is missing, and refuses one that is there", async () => {
    expect((await call("POST", "/env-files", { path: "app/base.env" })).status).toBe(409);
    expect((await call("POST", "/env-files", { path: "optional.env" })).status).toBe(200);
    await call("PUT", "/env?file=optional.env", { vars: [{ key: "K", value: "v", isSecret: true }] });
    await deployEnv();
    expect(read("optional.env")).toBe("K=v\n");
  });

  it("explains a compose file it can't read", async () => {
    put(".env", "");
    const r = await call("GET", "/env-files/scan");
    expect(r.body.error?.message).toMatch(/needs STAGE, which is not set/);
  });
});

describe("env files of a compose config", () => {
  it("accepts entries as objects, plain paths and a single string", () => {
    const loc = { repo: "/r", projectDir: "/r/deploy", envFile: "/r/deploy/.env" };
    const doc = {
      services: {
        a: { env_file: ["/r/deploy/.env", "/r/x.env", { path: "/r/opt.env", required: false }] },
        b: { env_file: "./y.env" },
        c: { env_file: null },
      },
    };
    expect(envFilesOf(doc, loc).map((f) => [f.path, f.required, f.services, f.preceding])).toEqual([
      ["deploy/y.env", true, ["b"], [[]]],
      ["opt.env", false, ["a"], [["/r/deploy/.env", "/r/x.env"]]],
      ["x.env", true, ["a"], [["/r/deploy/.env"]]],
    ]);
  });
});

describe("compose errors", () => {
  it("never repeat text of an env file", () => {
    expect(safeComposeError("failed to read /r/repo/a.env: line 3: unterminated quoted value 'topsecret", "/r/repo")).toBe("a.env is not valid near line 3");
    expect(safeComposeError("something odd: topsecret", "/r")).not.toContain("topsecret");
    expect(safeComposeError("unknown flag: --no-env-resolution", "/r")).toMatch(/too old/);
  });
});

describe("writing on deploy", () => {
  it("stops before writing anything when one managed file was edited on the server", async () => {
    manage("a.env", { A: "new" }, null);
    manage("b.env", { B: "new" }, contentHash("B=old\n"));
    put("b.env", "B=edited-by-hand\n");
    const main = read(".env");
    await expect(deployEnv({ vars: { NEW: "1" }, secretKeys: [] })).rejects.toThrow(/^b\.env changed on the server/);
    expect(read(".env")).toBe(main);
    expect(fs.existsSync(on("a.env"))).toBe(false);
    expect(read("b.env")).toBe("B=edited-by-hand\n");

    // "Keep the panel's version" accepts exactly that content …
    expect((await call("POST", "/env-files/overwrite", { path: "b.env" })).status).toBe(200);
    await deployEnv();
    expect(read("b.env")).toBe("B=new\n");
    // … and a later edit stops the deploy again.
    put("b.env", "B=again\n");
    await expect(deployEnv()).rejects.toThrow(/b\.env changed/);
  });

  it("stops for a file that appeared on the server after it was created in the panel", async () => {
    manage("a.env", { A: "1" }, null);
    put("a.env", "SOMEONE=else\n");
    await expect(deployEnv()).rejects.toThrow(/a\.env changed/);
  });

  it("writes missing files in new folders, private, and accepts its own content", async () => {
    manage("deep/er/a.env", { A: "it's $x" }, "stale");
    await deployEnv();
    expect(fs.statSync(on("deep/er/a.env")).mode & 0o777).toBe(0o600);
    // e.g. the panel stopped between the write and saving the hash
    db.update(projectEnvFiles).set({ contentHash: "stale" }).run();
    await deployEnv();
    expect(logs.at(-1)).toMatch(/^Unchanged/);
  });

  it("leaves a file alone that the commit contains", async () => {
    manage("a.env", { A: "panel" }, null);
    put("a.env", "A=git\n");
    await deployEnv(undefined, ["a.env"]);
    expect(read("a.env")).toBe("A=git\n");
  });

  it("rolls back with the target's files, and with current values when it has none", async () => {
    manage("a.env", { A: "one" }, null);
    const first = await deployEnv();
    expect(first.files).toEqual({ "a.env": { vars: { A: "one" }, secretKeys: ["A"] } });
    replaceVars({ projectId: project.id, file: "a.env" }, [{ key: "A", value: "two", isSecret: true }]);
    manage("later.env", { L: "now" }, null);
    await deployEnv();
    expect(read("a.env")).toBe("A=two\n");

    const back = await deployEnv(first);
    expect(read("a.env")).toBe("A=one\n");
    expect(read("later.env")).toBe("L=now\n");
    expect(back.files?.["a.env"]?.vars).toEqual({ A: "one" });

    await deployEnv({ vars: {}, secretKeys: [] }); // a snapshot from before env files existed
    expect(read("a.env")).toBe("A=two\n");

    // Not managed any more: a rollback must not bring the file back.
    await call("DELETE", "/env-files?path=a.env");
    put("a.env", "A=mine\n");
    await deployEnv(first);
    expect(read("a.env")).toBe("A=mine\n");
  });

  it("masks the files' secrets and keeps them out of the main .env", async () => {
    replaceVars({ projectId: project.id }, [{ key: "MAIN", value: "main-value", isSecret: false }]);
    manage("a.env", { TOKEN: "file-secret-1" }, null);
    const r = resolveEnv(project.id);
    expect(r.vars).toEqual({ MAIN: "main-value" });
    expect(r.secrets).toContain("file-secret-1");
    await deployEnv({ vars: r.vars, secretKeys: r.secretKeys });
    expect(masked).toContain("file-secret-1");
    expect(read(".env")).toBe("MAIN=main-value\n");
  });
});

describe("api scopes", () => {
  const save = (file: string, value: string) =>
    call(`PUT`, `/env${file && `?file=${file}`}`, { vars: [{ key: "SAME", value, isSecret: true }], groupIds: [] });
  const reveal = async (scope: object, versionId?: string) =>
    (await app.inject({ method: "POST", url: "/env/reveal", payload: { scope: { projectId: project.id, ...scope }, key: "SAME", versionId } })).json() as { value?: string };

  it("keeps variables, versions and reveals of each file apart", async () => {
    manage("a.env", {}, null);
    await save("", "main");
    await save("a.env", "file");
    expect((await reveal({})).value).toBe("main");
    expect((await reveal({ file: "a.env" })).value).toBe("file");

    const mainV = (await call<EnvVersionDto[]>("GET", "/env/versions")).body;
    const fileV = (await call<EnvVersionDto[]>("GET", "/env/versions?file=a.env")).body;
    expect([mainV.length, fileV.length, mainV[0]!.version, fileV[0]!.version]).toEqual([1, 1, 1, 1]);
    expect((await call("POST", `/env/restore/${fileV[0]!.id}`, {})).status).toBe(404);
    expect((await call("GET", `/env/versions/${mainV[0]!.id}?file=a.env`)).status).toBe(404);
    expect((await reveal({}, fileV[0]!.id)).value).toBeUndefined();
    expect((await reveal({ file: "a.env" }, fileV[0]!.id)).value).toBe("file");
    expect((await call<EnvDto>("GET", "/env?file=a.env")).body.versionCount).toBe(1);
  });

  it("answers 404 for a file that isn't managed, and forgets one with its history", async () => {
    expect((await save("a.env", "x")).status).toBe(404);
    manage("a.env", { A: "1" }, null);
    replaceVars({ projectId: project.id }, [{ key: "MAIN", value: "1", isSecret: false }]);
    put("a.env", "A=1\n");
    expect((await call("DELETE", "/env-files?path=a.env")).status).toBe(200);
    expect(read("a.env")).toBe("A=1\n");
    expect(db.select().from(envVersions).where(eq(envVersions.file, "a.env")).all()).toHaveLength(0);
    expect(listVars({ projectId: project.id })).toHaveLength(1);
  });

  it("never puts a value in the audit log", async () => {
    manage("a.env", {}, null);
    await save("a.env", "audited-secret");
    expect(JSON.stringify(db.select().from(auditLog).all())).not.toContain("audited-secret");
  });
});

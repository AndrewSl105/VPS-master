import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseDotenv, serializeDotenv } from "./dotenv";

const VALUES = [
  "", "plain", "abc$def", "${HOME}", "$$x", "$", "100%", "a#b", "a #b", " padded ", "tab\there", 'a"b', "`x`",
  "it's", "it's $def", "it's ${HOME}", "it's $", "it's \\$x", "it's \\", "it's\\nb", "it's\ta",
  "ends\\", "a\\b", "a\\nb", "\\'", "\\$x'",
  "l1\nl2", "l1\r\nl2", 'l1\nit\'s $x "q"', "-----BEGIN X-----\nabc=\n-----END X-----\n",
  '{"a":"b$c"}', "пароль's $5",
];
const entries = VALUES.map((value, i) => ({ key: `V${i}`, value }));

describe("parseDotenv", () => {
  it("reads single-quoted values over several lines", () => {
    const r = parseDotenv("PEM='-----BEGIN-----\nab$c=\n-----END-----'\nNEXT=1\n");
    expect(r.errors).toEqual([]);
    expect(r.entries.map((e) => [e.key, e.value])).toEqual([["PEM", "-----BEGIN-----\nab$c=\n-----END-----"], ["NEXT", "1"]]);
  });

  it("reports an unclosed single quote and goes on with the next line", () => {
    const r = parseDotenv("A='oops\nNEXT=1\n");
    expect(r.errors).toEqual([{ line: 1, message: "Unterminated single quote" }]);
    expect(r.entries.map((e) => e.key)).toEqual(["NEXT"]);
  });
});

describe("serializeDotenv", () => {
  it("is read back unchanged by our own parser", () => {
    const r = parseDotenv(serializeDotenv(entries));
    expect(r.errors).toEqual([]);
    expect(r.entries.map((e) => e.value)).toEqual(VALUES);
  });

  // `compose config` needs the CLI only, not a Docker daemon.
  const hasCompose = spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0;
  it.skipIf(!hasCompose)("is read back unchanged by docker compose", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotenv-"));
    fs.writeFileSync(path.join(dir, "t.env"), serializeDotenv(entries));
    const doc = { name: "t", services: { s: { image: "x", env_file: ["./t.env"] } } };
    const res = spawnSync("docker", ["compose", "--project-directory", dir, "-f", "-", "config", "--format", "json"], {
      input: JSON.stringify(doc),
      encoding: "utf8",
    });
    fs.rmSync(dir, { recursive: true });
    expect(res.status, res.stderr).toBe(0);
    const env = (JSON.parse(res.stdout) as { services: { s: { environment: Record<string, string> } } }).services.s.environment;
    // `config` prints $ as $$ so that its output is a valid compose file.
    expect(entries.map((e) => env[e.key]!.replaceAll("$$", "$"))).toEqual(VALUES);
  });
});

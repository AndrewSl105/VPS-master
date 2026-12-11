import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/server.ts", "src/cli.ts", "src/restore.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  sourcemap: true,
  clean: true,
  // Workspace TS sources get bundled; real npm deps stay in node_modules.
  noExternal: ["@panel/shared"],
});

// Prepares what the installer carries besides the window: the worker as two plain files, and the Node program that runs it.
import { copyFileSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, "../../orchestrator");
const out = path.resolve(here, "../src-tauri/resources");
rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, "node"), { recursive: true });

// One build for each file: shared pieces would otherwise move to a third file, and each checks that it was started itself.
for (const name of ["worker", "mcpServer"]) {
  await build({
    configFile: false, root: source, logLevel: "warn", ssr: { noExternal: true, target: "node" },
    build: {
      ssr: path.join(source, `${name}.ts`), outDir: path.join(out, "orchestrator"), emptyOutDir: false, target: "node22", minify: false,
      rolldownOptions: { output: { format: "es", entryFileNames: `${name}.js`, codeSplitting: false } },
    },
  });
}
writeFileSync(path.join(out, "orchestrator", "package.json"), '{ "private": true, "type": "module" }\n');

copyFileSync(process.execPath, path.join(out, "node", path.basename(process.execPath)));
copyFileSync(path.resolve(here, "../src-tauri/licenses/NODE-LICENSE.txt"), path.join(out, "node", "LICENSE.txt"));
console.log(`Worker ${(statSync(path.join(out, "orchestrator", "worker.js")).size / 1e6).toFixed(1)} MB, Node ${process.version}.`);

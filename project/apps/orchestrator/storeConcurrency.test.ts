import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { RelayStore } from "./store.js";

it("lets several processes open and write a brand-new database at the same moment", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-race-"));
  const dbPath = path.join(dir, "relay.sqlite");
  const storeUrl = new URL("./dist/store.js", import.meta.url).href;
  const code = `const { RelayStore } = await import(${JSON.stringify(storeUrl)});
    while (Date.now() < Number(process.argv[2]));
    const s = new RelayStore(process.argv[1]);
    for (let i = 0; i < 100; i++) s.appendEvent({ level: "info", source: "workflow", code: "race", message: "m" });
    s.close();`;
  const startAt = String(Date.now() + 1_000);
  try {
    const exits = await Promise.all(
      Array.from({ length: 4 }, () =>
        new Promise<string>((resolve) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", code, dbPath, startAt], {
            stdio: ["ignore", "ignore", "pipe"],
            windowsHide: true,
          });
          let err = "";
          child.stderr.on("data", (d) => (err += d));
          child.once("close", (c) => resolve(c === 0 ? "ok" : err.slice(-400)));
        }),
      ),
    );
    expect(exits).toEqual(["ok", "ok", "ok", "ok"]);
    const store = new RelayStore(dbPath);
    expect(store.listEvents(1000).length).toBe(400);
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it("waits for another process that is briefly writing the same database, on open and on write", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-busy-"));
  const dbPath = path.join(dir, "relay.sqlite");
  const first = new RelayStore(dbPath);
  const holdLock = async () => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1]);
         db.exec("BEGIN IMMEDIATE");
         console.log("locked");
         setTimeout(() => { db.exec("COMMIT"); db.close(); }, 600);`,
        dbPath,
      ],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    const exited = new Promise((r) => child.once("exit", r));
    await new Promise((r) => child.stdout.once("data", r));
    return { exited }; // Wrapped: returning the bare promise would wait for the lock to be released.
  };
  try {
    let lock = await holdLock();
    first.upsertProject(dir, "written while locked");
    await lock.exited;
    lock = await holdLock();
    const second = new RelayStore(dbPath);
    expect(second.listProjects().map((p) => p.name)).toEqual(["written while locked"]);
    second.close();
    await lock.exited;
  } finally {
    first.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

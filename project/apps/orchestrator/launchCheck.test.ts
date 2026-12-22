import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkLaunch } from "./launchCheck.js";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const check = (handler: string, endpoints: string[], expected: "starts" | "page" = "starts") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-launchtest-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "server.mjs"), `import http from "node:http";
http.createServer(async (req, res) => {
  const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  ${handler}
}).listen(process.env.PORT);`);
  return checkLaunch(dir, "node server.mjs", new AbortController().signal, { expect: expected, endpoints });
};

describe.concurrent("start check", () => {
  it("finds a server that listens but crashes on the first request, and shows the crash", async () => {
    const r = await check("return list(req); function list() { return reply(res, 200); }", ["GET /api/items"]);
    expect(r).toMatchObject({ ok: false });
    expect(r.detail).toMatch(/GET \/api\/items[\s\S]*reply is not defined/);
  });

  it("finds an agreed endpoint that does not exist or fails on an empty body", async () => {
    expect((await check("send(404, {});", ["GET /api/items"])).detail).toContain("GET /api/items answered 404");
    const post = `if (req.method === "GET") return send(200, []); let b = ""; for await (const c of req) b += c; const v = JSON.parse(b); send(v.name.trim() ? 201 : 400, {});`;
    expect((await check(post, ["GET /api/items", "POST /api/items"])).ok).toBe(false);
  });

  it("finds a page whose own script or style does not load", async () => {
    const page = (src: string) => `if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end('<link rel="stylesheet" href="/style.css?v=1"><script src="https://example.com/x.js"></script><script src="${src}"></script>'); } if (req.url.startsWith("/style.css") || req.url === "/app.js") return send(200, {}); send(404, {});`;
    expect((await check(page("js/app.js"), [], "page")).detail).toMatch(/js\/app\.js[\s\S]*404/);
    expect((await check(page("app.js"), [], "page")).ok).toBe(true);
  });

  it("says that an agreed address must be answered before files are looked up", async () => {
    expect((await check("send(404, {});", ["GET /state"])).detail).toMatch(/GET \/state answered 404[\s\S]*before/);
  });

  it("points at the line that sends an agreed address elsewhere", async () => {
    const r = await check('if (!req.url.startsWith("/api")) return send(404, {}); send(200, {});', ["GET /state"]);
    expect(r.detail).toMatch(/server\.mjs:\d+: .*startsWith\("\/api"\)/);
  });

  it("accepts a server that answers, and skips endpoints that need an id", async () => {
    const r = await check(`if (req.url !== "/api/items") return send(404, {}); send(req.method === "GET" ? 200 : 400, []);`, ["GET /api/items", "POST /api/items", "DELETE /api/items/:id", "GET /api/items/{id}"]);
    expect(r).toMatchObject({ ok: true, serves: true });
  });
});

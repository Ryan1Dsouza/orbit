import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AGY_INSTALLER_URL, AgySetup, parseAgyModels } from "./agySetup.js";
import { discoverAgents } from "./discovery.js";

const MODELS = "Fetching available models...\ngemini-helium-high\tGemini Helium (High)\r\ngemini-4-hydrogen-low\tGemini Hydrogen (Low)\n";

describe("Antigravity setup", () => {
  it("finds agy where Google's current installer puts it", () => {
    const exe = "C:\\Users\\x\\AppData\\Local\\agy\\bin\\agy.exe";
    const found = discoverAgents({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local", PATH: "C:\\none" }, fs: { isFile: (p: string) => p === exe, isExecutable: () => false, listDir: () => [], isDirectory: () => false } as never });
    expect(found.agents.find((a) => a.id === "agy")).toMatchObject({ cliStatus: "detected", executablePath: exe });
  });

  it("reads the model list and skips other lines", () => {
    expect(parseAgyModels(MODELS)).toEqual([{ id: "gemini-helium-high", label: "Gemini Helium (High)" }, { id: "gemini-4-hydrogen-low", label: "Gemini Hydrogen (Low)" }]);
  });

  it("reports the account and models, and asks for no models when signed out", async () => {
    const seen: string[][] = [];
    const make = (code: number) => new AgySetup({ findAgy: () => "agy.exe", run: async (_c, args) => {
      seen.push(args);
      return args[0] === "models" ? { code: 0, output: MODELS } : { code, output: code ? "Not signed in." : "Signed in as a@example.com (Google OAuth)." };
    } });
    expect(await make(0).status()).toMatchObject({ installed: true, signedIn: true, account: "a@example.com", models: [{ id: "gemini-helium-high" }, { id: "gemini-4-hydrogen-low" }] });
    seen.length = 0;
    expect(await make(1).status()).toMatchObject({ signedIn: false, account: null, models: [] });
    expect(seen).toEqual([["login", "--status"]]);
  });

  it("runs only Google's script, once, and removes it afterwards", async () => {
    let installed = false;
    let file = "";
    const urls: string[] = [];
    const s = new AgySetup({
      platform: "win32", findAgy: () => (installed ? "agy.exe" : null),
      download: async (u) => (urls.push(u), "# script"),
      run: async (_c, args) => {
        file = args.at(-1)!;
        expect(readFileSync(file, "utf8")).toBe("# script");
        installed = true;
        return { code: 0, output: "" };
      },
    });
    const first = s.install();
    expect(s.install().started).toBe(false);
    await first.done;
    expect(urls).toEqual([AGY_INSTALLER_URL]);
    expect(existsSync(file)).toBe(false);
    expect(s.install().started).toBe(false);
  });

  it("keeps a failed step visible and allows another try", async () => {
    const s = new AgySetup({ platform: "win32", findAgy: () => null, download: async () => { throw new Error("No network."); } });
    await s.install().done;
    expect((await s.status()).step).toEqual({ name: "install", state: "failed", detail: "No network." });
    expect(s.install().started).toBe(true);
    expect(() => s.login()).toThrow(/Install/);
    expect(() => new AgySetup({ platform: "linux", findAgy: () => null }).install()).toThrow(/Windows/);
  });
});

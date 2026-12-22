import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { validateRelPath, type PatchFileEdit } from "./workspace.js";

const TEST_FILE = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test\.[cm]?[jt]s$/i;
const CODE_EXT = /\.(?:[cm]?[jt]sx?)$/i;

/** `temp.mjs`, `temp.mjs.js`, `temp-fixed.js` and `temp (copy).mjs` all name the module "temp". */
function moduleName(fileName: string): string {
  let name = fileName;
  while (CODE_EXT.test(name)) name = name.replace(CODE_EXT, "");
  return name.replace(/[\s._-]*\(?(?:copy|fixed|new|v?\d+)\)?$/i, "").toLowerCase() || name.toLowerCase();
}

function findLookalike(absPath: string): string | null {
  const own = path.basename(absPath);
  if (!CODE_EXT.test(own)) return null;
  try {
    return (
      readdirSync(path.dirname(absPath)).find(
        (f) => f !== own && CODE_EXT.test(f) && moduleName(f) === moduleName(own),
      ) ?? null
    );
  } catch {
    return null;
  }
}

interface ImportStatement {
  clause: string;
  specifier: string;
}

/** Splits a module into its static imports and everything else, ignoring indentation and blank lines. */
function splitImports(source: string): { imports: ImportStatement[]; body: string } {
  const imports: ImportStatement[] = [];
  const body = source.replace(
    /^[ \t]*import\s+(?:([^"';]+?)\s+from\s+)?["']([^"']+)["'][ \t]*;?/gm,
    (_all, clause: string | undefined, specifier: string) => {
      imports.push({ clause: (clause ?? "").replace(/\s+/g, " ").trim(), specifier });
      return "";
    },
  );
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return { imports, body: lines.join("\n") };
}

/** Explains why a change to a test file is more than an import correction, or returns null if it is one. */
function refuseTestChange(absPath: string, before: string, after: string, incoming: ReadonlySet<string>): string | null {
  const old = splitImports(before);
  const next = splitImports(after);
  if (old.body !== next.body) return "changes the approved tests; only import corrections are allowed";

  const resolves = (specifier: string) => {
    if (!specifier.startsWith(".")) return true;
    const target = path.resolve(path.dirname(absPath), specifier);
    return incoming.has(target) || existsSync(target);
  };
  const same = (a: ImportStatement) => (b: ImportStatement) => a.clause === b.clause && a.specifier === b.specifier;

  for (const imp of old.imports) {
    if (next.imports.some(same(imp))) continue;
    if (resolves(imp.specifier)) return `drops or redirects the working import "${imp.specifier}"`;
    if (!next.imports.some((n) => n.clause === imp.clause)) return `changes what is imported from "${imp.specifier}"`;
  }
  for (const imp of next.imports) {
    if (old.imports.some(same(imp))) continue;
    if (!resolves(imp.specifier)) return `imports "${imp.specifier}", which does not exist`;
    if (/\b(?:skip|todo)\b/.test(imp.clause)) return "imports a skipped test function";
  }
  return null;
}

/**
 * Decides which edits from an automatic repair may be written without asking the user again.
 * The user approved `approvedFiles`; a repair may change those files, may add a genuinely missing
 * file, and may correct imports in tests. Everything else needs a new approval and is refused.
 */
export function screenRepairEdits(
  rootDir: string,
  edits: readonly PatchFileEdit[],
  approvedFiles: readonly string[],
): { accepted: PatchFileEdit[]; refused: { relPath: string; reason: string }[] } {
  const approved = new Set(approvedFiles);
  const accepted: PatchFileEdit[] = [];
  const refused: { relPath: string; reason: string }[] = [];
  const tests: { edit: PatchFileEdit; absPath: string }[] = [];

  for (const edit of edits) {
    const { absPath, relPath } = validateRelPath(rootDir, edit.relPath);
    if (!existsSync(absPath)) {
      const lookalike = findLookalike(absPath);
      if (lookalike) {
        refused.push({ relPath, reason: `duplicates the existing module ${lookalike}; fix the import or that file instead` });
      } else {
        accepted.push(edit);
      }
    } else if (!approved.has(relPath)) {
      refused.push({ relPath, reason: "is an existing file outside the approved change" });
    } else if (TEST_FILE.test(relPath)) {
      tests.push({ edit, absPath });
    } else {
      accepted.push(edit);
    }
  }

  const incoming = new Set(accepted.map((e) => validateRelPath(rootDir, e.relPath).absPath));
  for (const { edit, absPath } of tests) {
    const reason = refuseTestChange(absPath, readFileSync(absPath, "utf8"), edit.newContent, incoming);
    if (reason) refused.push({ relPath: edit.relPath, reason });
    else accepted.push(edit);
  }
  return { accepted, refused };
}

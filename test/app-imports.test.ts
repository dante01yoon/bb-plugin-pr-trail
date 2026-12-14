import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// A marketplace install builds app.tsx without devDependencies. The host
// supplies only these modules to frontend bundles; anything else the app
// imports at runtime must be a real dependency, or the install fails.
const ROOT = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
  bb: { app: string };
};
const HOST_PROVIDED = ["@get-bb/plugin-sdk/app", "react", "react/jsx-runtime"];
const allowed = (specifier: string) =>
  HOST_PROVIDED.includes(specifier) ||
  Object.keys(pkg.dependencies ?? {}).some((dep) => specifier === dep || specifier.startsWith(`${dep}/`));

const IMPORT = /^\s*(?:import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/gm;

/** Runtime (non-type) imports of each file reachable from the app entry. */
function runtimeImports(entry: string): { file: string; specifier: string }[] {
  const found: { file: string; specifier: string }[] = [];
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const [, typeOnly, clause = "", specifier = ""] of source.matchAll(IMPORT)) {
      const names = clause.replace(/[{}]/g, "").split(",").map((n) => n.trim()).filter(Boolean);
      if (typeOnly || (names.length > 0 && names.every((n) => n.startsWith("type ")))) continue;
      if (specifier.startsWith(".")) {
        const base = resolve(dirname(file), specifier.replace(/\.js$/, ""));
        const target = [".ts", ".tsx"].map((ext) => base + ext).find((p) => {
          try {
            readFileSync(p);
            return true;
          } catch {
            return false;
          }
        });
        if (target) visit(target);
      } else {
        found.push({ file: file.slice(ROOT.length + 1), specifier });
      }
    }
  };
  visit(resolve(ROOT, pkg.bb.app));
  return found;
}

describe("app bundle imports", () => {
  it("imports only host-provided modules and real dependencies at runtime", () => {
    const bad = runtimeImports(resolve(ROOT, pkg.bb.app)).filter(({ specifier }) => !allowed(specifier));
    expect(bad).toEqual([]);
  });
});

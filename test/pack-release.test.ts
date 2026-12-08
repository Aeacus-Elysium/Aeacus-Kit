/**
 * K-22: the release tarballs must be installable outside this repo. A tarball that still says
 * `workspace:*`, ships TypeScript for Node to refuse under node_modules, or loses a vendored package's
 * licence installs fine here and breaks for everyone else, so this checks the packed files themselves.
 *
 * Needs `pnpm build` first, like the CLI tests: the script packs compiled output.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://example.test/releases/v0.3.0";
let out: string;

const listing = (file: string) => execFileSync("tar", ["-tzf", join(out, file)], { encoding: "utf8" }).trim().split("\n");
const manifest = (file: string) =>
  JSON.parse(execFileSync("tar", ["-xzOf", join(out, file), "package/package.json"], { encoding: "utf8" })) as {
    name: string;
    private?: boolean;
    dependencies?: Record<string, string>;
    exports: Record<string, { types: string; default: string }>;
    bin?: Record<string, string>;
  };

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "pack-release-"));
  execFileSync("node", ["scripts/pack-release.mjs", "--base", BASE, "--out", out], { cwd: ROOT, stdio: "pipe" });
}, 120_000);

afterAll(() => {
  rmSync(out, { recursive: true, force: true });
});

describe("release tarballs", () => {
  const tarballs = () => readdirSync(out).filter((f) => f.endsWith(".tgz")).sort();

  it("packs the twelve packages and the vendored one they depend on", () => {
    expect(tarballs()).toEqual([
      "aeacus-adapters-0.3.0.tgz",
      "aeacus-agent-0.3.0.tgz",
      "aeacus-ai-tools-0.3.0.tgz",
      "aeacus-cli-0.3.0.tgz",
      "aeacus-contracts-client-0.3.0.tgz",
      "aeacus-core-0.3.0.tgz",
      "aeacus-facilitator-0.3.0.tgz",
      "aeacus-mcp-0.3.0.tgz",
      "aeacus-seller-0.3.0.tgz",
      "aeacus-testing-0.3.0.tgz",
      "aeacus-verifier-0.3.0.tgz",
      "create-aeacus-seller-0.3.0.tgz",
      "witness-core-0.0.1.tgz",
    ]);
  });

  it("leaves no workspace: dependency, and points each one at a sibling tarball that exists", () => {
    const files = new Set(tarballs());
    for (const file of tarballs()) {
      const pkg = manifest(file);
      expect(pkg.private, `${file} is still private`).toBeUndefined();
      for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
        expect(range, `${pkg.name} -> ${name}`).not.toContain("workspace:");
        if (range.startsWith(BASE)) expect(files.has(range.slice(BASE.length + 1)), `${pkg.name} -> ${range}`).toBe(true);
      }
    }
    expect(manifest("aeacus-cli-0.3.0.tgz").dependencies!["@witness/core"]).toBe(`${BASE}/witness-core-0.0.1.tgz`);
  });

  it("ships compiled JavaScript that every export and bin points at, and no TypeScript source", () => {
    for (const file of tarballs()) {
      const files = new Set(listing(file));
      const pkg = manifest(file);
      for (const target of Object.values(pkg.exports)) {
        expect(target.default, `${file} export`).toMatch(/^\.\/dist\/.+\.js$/);
        expect(files.has(`package/${target.default.slice(2)}`), `${file} lacks ${target.default}`).toBe(true);
        expect(files.has(`package/${target.types.slice(2)}`), `${file} lacks ${target.types}`).toBe(true);
      }
      for (const bin of Object.values(pkg.bin ?? {})) expect(files.has(`package/${bin.slice(2)}`), `${file} lacks ${bin}`).toBe(true);
      expect([...files].filter((f) => /\/src\/.*\.ts$/.test(f) && !f.includes("/template/")), `${file} ships source`).toEqual([]);
    }
  });

  it("keeps each vendored package's own licence, and gives ours the repo's", () => {
    for (const file of ["witness-core-0.0.1.tgz"]) {
      const files = listing(file);
      expect(files).toContain("package/LICENSE");
      expect(files).toContain("package/NOTICE");
    }
    const witness = execFileSync("tar", ["-xzOf", join(out, "witness-core-0.0.1.tgz"), "package/LICENSE"], { encoding: "utf8" });
    expect(witness).toBe(readFileSync(join(ROOT, "vendor/witness-core/LICENSE"), "utf8"));
    for (const file of tarballs().filter((f) => f.startsWith("aeacus-") || f.startsWith("create-"))) {
      expect(listing(file), file).toContain("package/LICENSE");
      expect(listing(file), file).toContain("package/NOTICE");
    }
  });

  it("ships the scaffolder's template with its dotfiles unhidden, as npm would otherwise drop them", () => {
    const files = listing("create-aeacus-seller-0.3.0.tgz");
    for (const f of ["template/src/index.ts", "template/src/settings.ts", "template/env.example", "template/gitignore", "template/README.md"]) {
      expect(files, f).toContain(`package/${f}`);
    }
  });

  it("writes checksums and a manifest for the release", () => {
    const sums = readFileSync(join(out, "SHA256SUMS"), "utf8").trim().split("\n");
    expect(sums).toHaveLength(13);
    for (const line of sums) expect(line).toMatch(/^[0-9a-f]{64} {2}\S+\.tgz$/);
    const packages = JSON.parse(readFileSync(join(out, "packages.json"), "utf8"));
    expect(packages.base).toBe(BASE);
    expect(packages.packages).toHaveLength(13);
  });
});

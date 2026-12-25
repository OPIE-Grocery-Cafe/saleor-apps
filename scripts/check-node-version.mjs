/*
 * `.nvmrc` is the one Node version of this repository, and other files have to repeat it. Railway
 * installs the version in `.nvmrc` and `.node-version`; the Railway release workflow has no checkout
 * to read them from. This fails when one of them names another version.
 *
 * To change the version: edit `.nvmrc`, run `pnpm check:node-version`, and fix what it lists.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const read = (file) => readFile(file, "utf8");
const version = (await read(".nvmrc")).trim();
const major = Number(version.split(".")[0]);
const problems = [];

function expect(place, found, expected) {
  if (found !== expected) problems.push(`${place}: "${found}", expected "${expected}"`);
}

if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push(`.nvmrc: "${version}" is not an exact version`);
expect(".node-version", (await read(".node-version")).trim(), version);
expect(
  "package.json engines.node",
  JSON.parse(await read("package.json")).engines.node,
  `>=${version} <${major + 1}.0.0`,
);

for (const name of await readdir(".github/workflows")) {
  const file = join(".github/workflows", name);

  for (const [, found] of (await read(file)).matchAll(/^\s*node-version:\s*["']?([^\s"'#]+)/gm)) {
    expect(file, found, version);
  }
}

for (const entry of await readdir(".devcontainer", { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const file = join(".devcontainer", entry.name, "Dockerfile");

  // The dev container images are published per major version only.
  expect(file, (await read(file)).match(/typescript-node:(\S+)/)?.[1], String(major));
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.info(`Every setting names Node ${version}`);

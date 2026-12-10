// Builds `@bruits/satteri-wasm32-wasi` from this tree: compiles the parser to WebAssembly with
// Sätteri's own napi command, writes the notices of every crate and npm package compiled into the
// module, and packs the published package of the same version with its module replaced by this
// build's and the notices beside it.
//
// Usage, from the repository root after `pnpm install --frozen-lockfile`:
//   node sidekicks/build-wasm-package.mjs <output folder>

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NPM_PACKAGE = path.join(ROOT, "packages", "satteri");
const PACKAGE_NAME = "@bruits/satteri-wasm32-wasi";
const MODULE_FILE = "satteri_napi.wasm32-wasi.wasm";
const WASM_TARGET = "wasm32-wasip1-threads";
const LICENSES_FOLDER = "THIRD_PARTY_LICENSES";
const NOTICES_FILE = "THIRD_PARTY_NOTICES.md";
const LEGAL_FILE_NAME = /^(licen[cs]e|copying|notice)/i;
/** napi's CLI, which links emnapi's Node-API layer into the module from its own install. */
const NAPI_MANIFEST = realpathSync(
  createRequire(path.join(ROOT, "package.json")).resolve("@napi-rs/cli/package.json"),
);

const outputDirectory = path.resolve(process.argv[2] ?? "");
if (process.argv[2] === undefined) {
  throw new Error("usage: node sidekicks/build-wasm-package.mjs <output folder>");
}
const { version } = JSON.parse(readFileSync(path.join(NPM_PACKAGE, "package.json"), "utf8"));
const scratch = mkdtempSync(path.join(tmpdir(), "satteri-wasm-package-"));
try {
  const buildMessages = buildModule(path.join(scratch, "build"));
  const packageDirectory = await unpackPublishedPackage(path.join(scratch, "published"));
  copyFileSync(path.join(scratch, "build", MODULE_FILE), path.join(packageDirectory, MODULE_FILE));
  writeNotices(buildMessages, packageDirectory, scratch);
  const manifestPath = path.join(packageDirectory, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.files.push(NOTICES_FILE, LICENSES_FOLDER);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  mkdirSync(outputDirectory, { recursive: true });
  execFileSync("pnpm", ["pack", "--pack-destination", outputDirectory], {
    cwd: packageDirectory,
    stdio: "inherit",
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

/** Compiles the module as Sätteri's release does and returns Cargo's JSON build messages. */
function buildModule(buildDirectory) {
  execFileSync("rustup", ["toolchain", "install"], { cwd: ROOT, stdio: "inherit" });
  execFileSync("rustup", ["target", "add", WASM_TARGET], { cwd: ROOT, stdio: "inherit" });
  const napi = path.join(
    path.dirname(NAPI_MANIFEST),
    JSON.parse(readFileSync(NAPI_MANIFEST, "utf8")).bin.napi,
  );
  return execFileSync(
    process.execPath,
    [
      napi,
      "build",
      "--manifest-path",
      "../../crates/satteri-napi-binding/Cargo.toml",
      "--output-dir",
      buildDirectory,
      "--platform",
      "--release",
      "--esm",
      "--strip",
      "--target",
      WASM_TARGET,
      "--",
      "--locked",
      "--message-format=json-render-diagnostics",
    ],
    {
      cwd: NPM_PACKAGE,
      encoding: "utf8",
      maxBuffer: Infinity,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
}

/** Downloads the published package of this version, checks it against the registry's integrity and unpacks it. */
async function unpackPublishedPackage(directory) {
  const metadataUrl = `https://registry.npmjs.org/${PACKAGE_NAME}/${version}`;
  const metadata = await (await fetchOk(metadataUrl)).json();
  const tarball = Buffer.from(await (await fetchOk(metadata.dist.tarball)).arrayBuffer());
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  if (integrity !== metadata.dist.integrity) {
    throw new Error(
      `${metadata.dist.tarball} is ${integrity}, not the registry's ${metadata.dist.integrity}`,
    );
  }
  mkdirSync(directory);
  execFileSync("tar", ["-xzf", "-", "-C", directory], { input: tarball });
  return path.join(directory, "package");
}

async function fetchOk(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }
  return response;
}

/**
 * Writes the notices and license files of what the module carries: each crate the build compiled
 * that the bindings crate links (its normal dependencies, no procedural macro), the bindings crate
 * itself, and emnapi, whose Node-API layer napi links in.
 */
function writeNotices(buildMessages, packageDirectory, scratchDirectory) {
  const messages = buildMessages
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  if (!messages.some((message) => message.reason === "build-finished" && message.success)) {
    throw new Error("Cargo did not finish the build; its errors are printed above");
  }
  const artifacts = messages.filter((message) => message.reason === "compiler-artifact");
  const moduleArtifact = artifacts.find(
    (artifact) =>
      artifact.target.name === "satteri_napi" && artifact.target.kind.includes("cdylib"),
  );
  const compiled = new Set(artifacts.map((artifact) => artifact.package_id));
  const procMacros = new Set(
    artifacts
      .filter((artifact) => artifact.target.kind.includes("proc-macro"))
      .map((artifact) => artifact.package_id),
  );
  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: Infinity,
    }),
  );
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const linked = new Set([moduleArtifact.package_id]);
  for (const pending = [moduleArtifact.package_id]; pending.length > 0; ) {
    for (const dependency of nodes.get(pending.pop()).deps) {
      const isLinked =
        dependency.dep_kinds.some((kind) => kind.kind === null) &&
        compiled.has(dependency.pkg) &&
        !procMacros.has(dependency.pkg);
      if (isLinked && !linked.has(dependency.pkg)) {
        linked.add(dependency.pkg);
        pending.push(dependency.pkg);
      }
    }
  }
  const crates = metadata.packages
    .filter((crate) => linked.has(crate.id))
    .toSorted((left, right) =>
      `${left.name} ${left.version}`.localeCompare(`${right.name} ${right.version}`),
    )
    .map((crate) => Object.assign(crate, legalFilesOfCrate(crate, metadata, scratchDirectory)));
  const emnapiDirectory = path.dirname(createRequire(NAPI_MANIFEST).resolve("emnapi/package.json"));
  const emnapi = JSON.parse(readFileSync(path.join(emnapiDirectory, "package.json"), "utf8"));
  const projects = [
    ...crates,
    {
      name: emnapi.name,
      version: emnapi.version,
      license: emnapi.license,
      repository: emnapi.repository?.url ?? emnapi.repository,
      legalDirectory: emnapiDirectory,
    },
  ];
  writeFileSync(
    path.join(packageDirectory, NOTICES_FILE),
    [
      "# Third-Party Notices",
      `\`${MODULE_FILE}\` carries the compiled code of these projects, each under the license named ` +
        `here; their license files are in \`${LICENSES_FOLDER}/\`.`,
      ...projects.map((project) => noticeOf(project, packageDirectory)),
    ].join("\n\n") + "\n",
  );
}

/** Where a crate's legal files are: its own folder, the workspace's, or its repository's at the published commit. */
function legalFilesOfCrate(crate, metadata, scratchDirectory) {
  const crateDirectory = path.dirname(crate.manifest_path);
  if (legalFilesIn(crateDirectory).length > 0) {
    return { legalDirectory: crateDirectory };
  }
  if (metadata.workspace_members.includes(crate.id)) {
    return { legalDirectory: metadata.workspace_root };
  }
  const legalDirectory = path.join(scratchDirectory, "licenses", `${crate.name}-${crate.version}`);
  mkdirSync(legalDirectory, { recursive: true });
  const vcsInfoPath = path.join(crateDirectory, ".cargo_vcs_info.json");
  if (crate.repository === null || !existsSync(vcsInfoPath)) {
    throw new Error(
      `${crate.name} ${crate.version} ships no license file and names no repository and commit`,
    );
  }
  const { git, path_in_vcs: folderInRepository } = JSON.parse(readFileSync(vcsInfoPath, "utf8"));
  const gitDirectory = path.join(
    scratchDirectory,
    "repositories",
    createHash("sha1")
      .update(crate.repository + git.sha1)
      .digest("hex"),
  );
  if (!existsSync(gitDirectory)) {
    execFileSync("git", ["init", "--quiet", "--bare", gitDirectory]);
    execFileSync("git", ["--git-dir", gitDirectory, "remote", "add", "origin", crate.repository]);
    // A remote with a filter is a promisor, so Git fetches a file the first time it is read.
    execFileSync(
      "git",
      [
        "--git-dir",
        gitDirectory,
        "fetch",
        "--quiet",
        "--depth",
        "1",
        "--filter=blob:none",
        "origin",
        git.sha1,
      ],
      {
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
  }
  const folders = folderInRepository === "" ? [] : folderInRepository.split("/");
  for (let depth = folders.length; depth >= 0; depth -= 1) {
    const folder = folders.slice(0, depth).join("/");
    const files = execFileSync(
      "git",
      ["--git-dir", gitDirectory, "ls-tree", git.sha1, ...(folder === "" ? [] : [`${folder}/`])],
      {
        encoding: "utf8",
      },
    )
      .split("\n")
      .map((line) => /^\d+ blob (\w+)\t(.+)$/.exec(line))
      .filter((match) => match !== null && LEGAL_FILE_NAME.test(path.posix.basename(match[2])));
    if (files.length > 0) {
      for (const [, objectId, filePath] of files) {
        writeFileSync(
          path.join(legalDirectory, path.posix.basename(filePath)),
          execFileSync("git", ["--git-dir", gitDirectory, "cat-file", "blob", objectId]),
        );
      }
      return {
        legalDirectory,
        origin: `from its source at commit ${git.sha1}; the published crate ships none`,
      };
    }
  }
  throw new Error(
    `${crate.name} ${crate.version} ships no license file, and ${crate.repository} holds none at ${git.sha1}`,
  );
}

function legalFilesIn(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LEGAL_FILE_NAME.test(entry.name))
    .map((entry) => entry.name)
    .toSorted();
}

/** Copies a project's legal files into the package and returns its section of the notices. */
function noticeOf(project, packageDirectory) {
  const legalFiles = legalFilesIn(project.legalDirectory);
  if (legalFiles.length === 0) {
    throw new Error(
      `${project.name} ${project.version} ships no license file in ${project.legalDirectory}`,
    );
  }
  const folder = `${LICENSES_FOLDER}/${project.name}-${project.version}`;
  mkdirSync(path.join(packageDirectory, folder), { recursive: true });
  for (const file of legalFiles) {
    copyFileSync(
      path.join(project.legalDirectory, file),
      path.join(packageDirectory, folder, file),
    );
  }
  return [
    `## ${project.name} ${project.version}`,
    [
      `- License: ${project.license ?? "not declared"}`,
      `- Source: ${project.repository ?? "not declared"}`,
      project.origin === undefined ? "- License files:" : `- License files (${project.origin}):`,
      ...legalFiles.map((file) => `  - [\`${folder}/${file}\`](${folder}/${file})`),
    ].join("\n"),
  ].join("\n\n");
}

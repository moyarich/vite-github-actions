import {
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  rmSync,
  statSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { Plugin } from "vite";
import { transform } from "esbuild";

/** A file glob and destination template, relative to projectRoot. */
export interface FileMapping {
  from: string;
  /** Destination file or directory. Supports {name}, {parent}, and {relative}. */
  to: string;
}

export interface BuildInput extends FileMapping {
  /** Override the default bundling behavior for this input. */
  bundle?: boolean;
}

export interface GithubActionsOptions {
  /** Base directory for input and output, like Vite's root. */
  root?: string;
  /** Build configuration, following Vite's build/input conventions. */
  build?: {
    /** Source glob to destination mappings. */
    input?: BuildInput[];
    /** Bundle sources by default; false transpiles files independently. */
    bundle?: boolean;
    /** Node.js target. */
    target?: string;
    /** Bundle imported packages rather than externalizing them. */
    bundleDependencies?: boolean;
  };
  /** Static files to copy unchanged, like publicDir assets. */
  copy?: FileMapping[];
}

interface ResolvedFile {
  source: string;
  destination: string;
}

function within(root: string, value: string): boolean {
  const rel = relative(root, value);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))
  );
}

function safe(root: string, value: string): string {
  const full = resolve(root, value);
  if (!within(root, full)) throw new Error("Path escapes root: " + value);
  return full;
}

function globBase(pattern: string): string {
  const prefix = pattern.split(/[?*[{]/, 1)[0];
  return prefix.endsWith("/") ? prefix.slice(0, -1) : dirname(prefix);
}

function mappingFiles(root: string, mappings: FileMapping[]): ResolvedFile[] {
  const results: ResolvedFile[] = [];
  for (const mapping of mappings) {
    const prefix = safe(root, globBase(mapping.from));
    const names = globSync(mapping.from, { cwd: root }).sort();
    if (!names.length) throw new Error("No files match: " + mapping.from);
    for (const file of names) {
      const source = safe(root, file);
      if (lstatSync(source).isSymbolicLink())
        throw new Error("Symlink source not supported: " + source);
      if (!statSync(source).isFile()) continue;
      const name = basename(source, extname(source));
      const parent = basename(dirname(source));
      const remainder = relative(prefix, source).split(sep).join("/");
      const destinationTemplate = mapping.to
        .replaceAll("{name}", name)
        .replaceAll("{parent}", parent)
        .replaceAll("{relative}", remainder);
      const destination =
        destinationTemplate.includes("{") && destinationTemplate.includes("}")
          ? (() => {
              throw new Error(
                "Unknown destination placeholder: " + destinationTemplate,
              );
            })()
          : safe(
              root,
              mapping.to.endsWith("/") || !extname(destinationTemplate)
                ? join(destinationTemplate, remainder)
                : destinationTemplate,
            );
      results.push({ source, destination });
    }
  }
  return results;
}

function assertDistinct(files: ResolvedFile[]): void {
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.destination))
      throw new Error("Duplicate destination: " + file.destination);
    seen.add(file.destination);
  }
}

export function githubActions(options: GithubActionsOptions = {}): Plugin {
  const root = resolve(process.cwd(), options.root ?? ".");
  const staging = safe(root, ".vite-github-actions-build");
  let built: ResolvedFile[] = [];
  let copied: ResolvedFile[] = [];
  let transpiled: ResolvedFile[] = [];
  let outputNames: Record<string, string> = {};
  return {
    name: "vite-github-actions",
    apply: "build",
    resolveId(id) {
      if (id === "virtual:vite-github-actions-copy-only")
        return "\\0vite-github-actions:copy-only";
      return null;
    },
    load(id) {
      if (id === "\\0vite-github-actions:copy-only") return "export {};";
      return null;
    },
    config() {
      const inputs = options.build?.input ?? [];
      const shouldBundle = (input: BuildInput) =>
        input.bundle ?? options.build?.bundle ?? true;
      built = mappingFiles(root, inputs.filter(shouldBundle));
      transpiled = mappingFiles(
        root,
        inputs.filter((input) => !shouldBundle(input)),
      );
      copied = mappingFiles(root, options.copy ?? []);
      assertDistinct([...built, ...transpiled, ...copied]);
      if (!built.length && !transpiled.length && !copied.length)
        throw new Error("Provide build.input or copy");
      // Keep shared chunks and assets inside the common distribution tree.
      // Otherwise entries under actions/<name>/ would import ../../_chunks
      // from the repository root, outside the published actions directory.
      let distributionRoot = dirname(built[0]?.destination ?? root);
      for (const file of built.slice(1)) {
        while (!within(distributionRoot, file.destination)) {
          const parent = dirname(distributionRoot);
          if (parent === distributionRoot)
            throw new Error("No common output directory");
          distributionRoot = parent;
        }
      }
      const sharedPrefix = relative(root, distributionRoot)
        .split(sep)
        .join("/");
      const sharedFile = (folder: string, template: string) =>
        [sharedPrefix, folder, template].filter(Boolean).join("/");
      outputNames = Object.fromEntries(
        built.map((entry, index) => [String(index), entry.source]),
      );
      if (!built.length)
        return {
          build: {
            outDir: staging,
            emptyOutDir: true,
            rollupOptions: {
              input: { __copy_only__: "virtual:vite-github-actions-copy-only" },
            },
          },
        };
      return {
        ssr: {
          noExternal:
            options.build?.bundleDependencies === false ? undefined : true,
        },
        build: {
          ssr: true,
          target: options.build?.target ?? "node24",
          outDir: staging,
          emptyOutDir: true,
          minify: false,
          rollupOptions: {
            input: outputNames,
            output: {
              entryFileNames: (chunk: { name: string }) => {
                const item = built[Number(chunk.name)];
                if (!item)
                  throw new Error("Unknown build entry: " + chunk.name);
                return relative(root, item.destination).split(sep).join("/");
              },
              chunkFileNames: sharedFile("_chunks", "[name]-[hash].mjs"),
              assetFileNames: sharedFile("_assets", "[name]-[hash][extname]"),
            },
          },
        },
      };
    },
    async writeBundle() {
      for (const file of transpiled) {
        const extension = extname(file.source);
        const loader =
          extension === ".tsx" ? "tsx" :
          extension === ".jsx" ? "jsx" :
          [".ts", ".mts", ".cts"].includes(extension) ? "ts" :
          [".js", ".mjs", ".cjs"].includes(extension) ? "js" : undefined;
        if (!loader) throw new Error("Unsupported build source: " + file.source);
        const result = await transform(readFileSync(file.source, "utf8"), {
          loader,
          sourcefile: file.source,
          target: options.build?.target ?? "node24",
          format: extname(file.destination) === ".cjs" ? "cjs" : "esm",
        });
        mkdirSync(dirname(file.destination), { recursive: true });
        writeFileSync(file.destination, result.code);
      }
      for (const file of copied) {
        if (file.source === file.destination) continue;
        mkdirSync(dirname(file.destination), { recursive: true });
        cpSync(file.source, file.destination);
      }
      if (built.length) {
        const copyBuildTree = (directory: string): void => {
          for (const item of readdirSync(directory, { withFileTypes: true })) {
            const source = join(directory, item.name);
            if (item.isSymbolicLink())
              throw new Error("Symlink in generated files: " + source);
            if (item.isDirectory()) copyBuildTree(source);
            else if (item.isFile()) {
              const destination = safe(root, relative(staging, source));
              mkdirSync(dirname(destination), { recursive: true });
              cpSync(source, destination);
            }
          }
        };
        try {
          copyBuildTree(staging);
        } finally {
          rmSync(staging, { recursive: true, force: true });
        }
      } else if (existsSync(staging)) {
        rmSync(staging, { recursive: true, force: true });
      }
    },
  };
}

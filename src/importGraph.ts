import * as path from "path";

// Reading import statements and resolving them to workspace files, for the
// File map. No vscode and no file system here: callers pass an `exists`
// lookup over workspace-relative POSIX paths, so the same code resolves
// imports against any state of the workspace (a checkpoint, the baseline,
// or the files on disk).
//
// This reads the text of import statements; it does not run a compiler.
// What it does not follow (packages, aliases outside the root tsconfig.json
// or jsconfig.json, AMD define() modules, paths built at runtime) is absent
// from the map, and the map says so.

const posix = path.posix;

export type ImportLang = "js" | "py";

const JS_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
  ".svelte",
  ".astro",
]);
const PY_EXTS = new Set([".py", ".pyi"]);

/** Source files that have imports this module cannot read. */
const OTHER_CODE_EXTS = new Set([
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".scala",
  ".swift",
  ".rb",
  ".php",
  ".cs",
  ".fs",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".cxx",
  ".hpp",
  ".m",
  ".mm",
  ".dart",
  ".lua",
  ".ex",
  ".exs",
  ".erl",
  ".elm",
  ".clj",
  ".hs",
  ".css",
  ".scss",
  ".sass",
  ".less",
]);

/** Which reader handles this file's imports, if any. */
export function importLang(relPath: string): ImportLang | undefined {
  const ext = posix.extname(relPath).toLowerCase();
  if (JS_EXTS.has(ext)) {
    return "js";
  }
  if (PY_EXTS.has(ext)) {
    return "py";
  }
  return undefined;
}

/** A source file in a language whose imports are not read. */
export function isUnreadCode(relPath: string): boolean {
  return OTHER_CODE_EXTS.has(posix.extname(relPath).toLowerCase());
}

// ---- JavaScript / TypeScript ------------------------------------------------

/** Not part of a longer name or a property (obj.import), but `...require(` is fine. */
const KEYWORD_START = String.raw`(?<![$\w])(?<!(?<!\.\.)\.)`;
/** import … from "x", export … from "x" */
const JS_FROM_RE = new RegExp(
  String.raw`${KEYWORD_START}(?:import|export)\b[^;'"\x60]*?\bfrom\s*(["'])([^"'\n]+)\1`,
  "g",
);
/** import "x" (side effects only) */
const JS_BARE_RE = new RegExp(
  String.raw`${KEYWORD_START}import\s*(["'])([^"'\n]+)\1`,
  "g",
);
/** require("x"), import("x"), import x = require("x") */
const JS_CALL_RE = new RegExp(
  String.raw`${KEYWORD_START}(?:require|import)\s*\(\s*(["'])([^"'\n]+)\1\s*[,)]`,
  "g",
);

/** Module specifiers a JS/TS file imports, in order of first appearance. */
export function parseJsImports(text: string): string[] {
  const code = stripJsComments(text, false);
  const found = new Set<string>();
  for (const re of [JS_FROM_RE, JS_BARE_RE, JS_CALL_RE]) {
    re.lastIndex = 0;
    for (let m = re.exec(code); m; m = re.exec(code)) {
      found.add(m[2]);
    }
  }
  return [...found];
}

/**
 * Blank out comments and template literals, keeping line breaks. Strings
 * are kept when `keepStrings` is set; otherwise only those in the place of
 * an import specifier are kept, so code quoted in a string is not read as
 * an import. A quote with no closing quote on its line is not treated as a
 * string, so a regex literal like /['"]/ cannot swallow the file.
 */
export function stripJsComments(text: string, keepStrings = true): string {
  const parts: string[] = [];
  const n = text.length;
  let last = 0;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x2f /* / */) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x2f) {
        parts.push(text.slice(last, i));
        const end = text.indexOf("\n", i);
        i = last = end === -1 ? n : end;
        continue;
      }
      if (next === 0x2a /* * */) {
        parts.push(text.slice(last, i));
        const close = text.indexOf("*/", i + 2);
        const end = close === -1 ? n : close + 2;
        parts.push(" ", "\n".repeat(countNewlines(text, i, end)));
        i = last = end;
        continue;
      }
      // A regex literal: skip it, so quotes inside it are not read as strings.
      const end = regexStartsAt(text, i) ? regexEnd(text, i) : -1;
      i = end === -1 ? i + 1 : end;
      continue;
    }
    if (c === 0x22 /* " */ || c === 0x27 /* ' */) {
      const end = lineStringEnd(text, i, c);
      if (end === -1) {
        i++;
        continue;
      }
      if (!keepStrings && !isSpecifierPlace(text, i)) {
        parts.push(text.slice(last, i), '""');
        last = end + 1;
      }
      i = end + 1;
      continue;
    }
    if (c === 0x60 /* ` */) {
      parts.push(text.slice(last, i));
      const end = templateEnd(text, i);
      parts.push("``", "\n".repeat(countNewlines(text, i, end)));
      i = last = end;
      continue;
    }
    i++;
  }
  parts.push(text.slice(last));
  return parts.join("");
}

const REGEX_AFTER_CHARS = new Set([..."(,=:[!&|?{};+-*%<>~^"]);
const REGEX_AFTER_WORDS = /(?:^|[^\w$.])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/;

/** A slash at `i` opens a regex literal rather than dividing. */
function regexStartsAt(text: string, i: number): boolean {
  const j = skipSpaceBack(text, i - 1);
  if (j < 0 || REGEX_AFTER_CHARS.has(text[j])) {
    return true;
  }
  return REGEX_AFTER_WORDS.test(text.slice(Math.max(0, j - 10), j + 1));
}

/** Index just past the regex literal opening at `start`, or -1 if it does not close on this line. */
function regexEnd(text: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      i++;
    } else if (c === "\n") {
      return -1;
    } else if (c === "[") {
      inClass = true;
    } else if (c === "]") {
      inClass = false;
    } else if (c === "/" && !inClass) {
      return i + 1;
    }
  }
  return -1;
}

/** A string at `quote` follows `from`, `import`, `require(` or `import(`. */
function isSpecifierPlace(text: string, quote: number): boolean {
  let j = skipSpaceBack(text, quote - 1);
  if (text[j] === "(") {
    j = skipSpaceBack(text, j - 1);
    return wordEndsAt(text, j, "require") || wordEndsAt(text, j, "import");
  }
  return wordEndsAt(text, j, "from") || wordEndsAt(text, j, "import");
}

function skipSpaceBack(text: string, j: number): number {
  while (j >= 0 && /\s/.test(text[j])) {
    j--;
  }
  return j;
}

/** `word` ends at index `end` and is not part of a longer name or a property (spread is fine). */
function wordEndsAt(text: string, end: number, word: string): boolean {
  const start = end - word.length + 1;
  if (start < 0 || !text.startsWith(word, start)) {
    return false;
  }
  const before = text[start - 1];
  if (before === ".") {
    return text.slice(start - 3, start) === "...";
  }
  return start === 0 || !/[\w$]/.test(before);
}

/** Index of the quote closing the string that opens at `start`, or -1 if it does not close on this line. */
function lineStringEnd(text: string, start: number, quote: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x5c /* \ */) {
      i++;
      continue;
    }
    if (c === quote) {
      return i;
    }
    if (c === 0x0a /* \n */) {
      return -1;
    }
  }
  return -1;
}

/** Index just past the backtick closing the template literal at `start`. */
function templateEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x5c) {
      i++;
    } else if (c === 0x60) {
      return i + 1;
    }
  }
  return text.length;
}

function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  for (let i = text.indexOf("\n", from); i !== -1 && i < to; i = text.indexOf("\n", i + 1)) {
    count++;
  }
  return count;
}

// ---- Python -------------------------------------------------------------------

/** One Python import statement. */
export interface PyImport {
  /** Leading dots of a relative import; 0 = absolute. */
  level: number;
  /** Dotted module path; empty for `from . import x`. */
  module: string;
  /** Names after `from … import`; empty for `import module`. */
  names: string[];
}

const PY_FROM_RE =
  /(?:^|;)[ \t]*from[ \t]+(\.*)[ \t]*([\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n;]*)/gm;
const PY_IMPORT_RE = /(?:^|;)[ \t]*import[ \t]+([^\n;]+)/gm;

/** Import statements of a Python file. */
export function parsePyImports(text: string): PyImport[] {
  const code = stripPython(text).replace(/\\\r?\n/g, " ");
  const out: PyImport[] = [];
  PY_FROM_RE.lastIndex = 0;
  for (let m = PY_FROM_RE.exec(code); m; m = PY_FROM_RE.exec(code)) {
    const level = m[1].length;
    const module = m[2].replace(/^\.+|\.+$/g, "");
    if (!level && !module) {
      continue;
    }
    const names = m[3]
      .replace(/[()]/g, " ")
      .split(",")
      .map((part) => part.trim().split(/\s+/)[0])
      .filter((name) => name === "*" || /^\w+$/.test(name ?? ""));
    out.push({ level, module, names });
  }
  PY_IMPORT_RE.lastIndex = 0;
  for (let m = PY_IMPORT_RE.exec(code); m; m = PY_IMPORT_RE.exec(code)) {
    for (const part of m[1].split(",")) {
      const module = part.trim().split(/\s+/)[0];
      if (module && /^\w+(?:\.\w+)*$/.test(module)) {
        out.push({ level: 0, module, names: [] });
      }
    }
  }
  return out;
}

/** Blank out comments and string contents, keeping line breaks. */
export function stripPython(text: string): string {
  const parts: string[] = [];
  const n = text.length;
  let last = 0;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x23 /* # */) {
      parts.push(text.slice(last, i));
      const end = text.indexOf("\n", i);
      i = last = end === -1 ? n : end;
      continue;
    }
    if (c === 0x22 || c === 0x27) {
      const quote = text[i];
      parts.push(text.slice(last, i));
      let end: number;
      if (text.startsWith(quote.repeat(3), i)) {
        end = n;
        for (let j = i + 3; j < n; j++) {
          if (text.charCodeAt(j) === 0x5c) {
            j++;
          } else if (text.startsWith(quote.repeat(3), j)) {
            end = j + 3;
            break;
          }
        }
      } else {
        end = n;
        for (let j = i + 1; j < n; j++) {
          const d = text.charCodeAt(j);
          if (d === 0x5c) {
            j++;
          } else if (d === c) {
            end = j + 1;
            break;
          } else if (d === 0x0a) {
            end = j;
            break;
          }
        }
      }
      parts.push('""', "\n".repeat(countNewlines(text, i, end)));
      i = last = end;
      continue;
    }
    i++;
  }
  parts.push(text.slice(last));
  return parts.join("");
}

// ---- Resolution ---------------------------------------------------------------

/** compilerOptions.baseUrl and .paths of the root tsconfig.json / jsconfig.json. */
export interface PathAliases {
  /** Workspace-relative folder that bare imports are also tried against. */
  baseUrl?: string;
  paths: AliasPattern[];
}

interface AliasPattern {
  prefix: string;
  suffix: string;
  wildcard: boolean;
  /** Workspace-relative targets, still holding their "*". */
  targets: string[];
}

export interface Resolver {
  /** The file's path as stored, if a file exists at this workspace path. */
  exists(relPath: string): string | undefined;
  aliases?: PathAliases;
}

const JS_TRY_EXTS = [
  ".ts",
  ".tsx",
  ".d.ts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".json",
  ".vue",
  ".svelte",
];
const JS_INDEX_EXTS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
/** TypeScript lets "./a.js" name ./a.ts (ESM style). */
const TS_FOR_JS: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** The workspace file a JS/TS import specifier names, if it names one. */
export function resolveJsImport(
  from: string,
  spec: string,
  r: Resolver,
): string | undefined {
  if (spec.startsWith("#") || spec.startsWith("/")) {
    return undefined; // package.json "imports", absolute paths
  }
  const clean = spec.split("?")[0];
  if (!clean) {
    return undefined;
  }
  if (clean === "." || clean === ".." || clean.startsWith("./") || clean.startsWith("../")) {
    return probeJs(joinRel(posix.dirname(from), clean), r);
  }
  const aliases = r.aliases;
  if (!aliases) {
    return undefined; // a package
  }
  for (const target of aliasTargets(aliases.paths, clean)) {
    const hit = probeJs(target, r);
    if (hit) {
      return hit;
    }
  }
  if (aliases.baseUrl !== undefined) {
    return probeJs(joinRel(aliases.baseUrl, clean), r);
  }
  return undefined;
}

function probeJs(base: string | undefined, r: Resolver): string | undefined {
  if (base === undefined) {
    return undefined;
  }
  base = base.replace(/\/+$/, "");
  if (base) {
    const exact = r.exists(base);
    if (exact) {
      return exact;
    }
    const ext = posix.extname(base);
    for (const swap of TS_FOR_JS[ext.toLowerCase()] ?? []) {
      const hit = r.exists(base.slice(0, -ext.length) + swap);
      if (hit) {
        return hit;
      }
    }
    for (const e of JS_TRY_EXTS) {
      const hit = r.exists(base + e);
      if (hit) {
        return hit;
      }
    }
  }
  const dir = base ? `${base}/index` : "index";
  for (const e of JS_INDEX_EXTS) {
    const hit = r.exists(dir + e);
    if (hit) {
      return hit;
    }
  }
  return undefined;
}

/** Targets of the alias pattern TypeScript would pick: exact first, then the longest prefix. */
function aliasTargets(paths: AliasPattern[], spec: string): string[] {
  let best: AliasPattern | undefined;
  for (const p of paths) {
    if (!p.wildcard) {
      if (p.prefix === spec) {
        return p.targets;
      }
      continue;
    }
    const fits =
      spec.length >= p.prefix.length + p.suffix.length &&
      spec.startsWith(p.prefix) &&
      spec.endsWith(p.suffix);
    if (fits && (!best || p.prefix.length > best.prefix.length)) {
      best = p;
    }
  }
  if (!best) {
    return [];
  }
  const star = spec.slice(best.prefix.length, spec.length - best.suffix.length);
  return best.targets.map((t) => t.replace("*", star));
}

/**
 * Workspace files a Python import names. Relative imports resolve from the
 * importing file; absolute ones from its folder, each parent folder up to
 * the workspace root, then src/, and the first that has the module wins.
 * `from m import a, b` names m/a.py and m/b.py when those are modules, and
 * m itself for names that are not.
 */
export function resolvePyImport(
  from: string,
  imp: PyImport,
  r: Resolver,
): string[] {
  const roots: string[] = [];
  let dir = posix.dirname(from);
  if (imp.level > 0) {
    for (let k = 1; k < imp.level; k++) {
      if (dir === ".") {
        return []; // Above the workspace root.
      }
      dir = posix.dirname(dir);
    }
    roots.push(dir === "." ? "" : dir);
  } else {
    for (;;) {
      roots.push(dir === "." ? "" : dir);
      if (dir === ".") {
        break;
      }
      dir = posix.dirname(dir);
    }
    roots.push("src");
  }
  const modPath = imp.module.split(".").filter(Boolean).join("/");
  for (const root of roots) {
    const base = joinRel(root, modPath) ?? "";
    // The module itself: m.py or m/__init__.py; for `from . import x`, the package.
    const moduleFile = modPath
      ? probePy(base, r)
      : r.exists(joinRel(base, "__init__.py") ?? "__init__.py");
    const hits: string[] = [];
    let wantsModule = imp.names.length === 0;
    for (const name of imp.names) {
      const sub = name === "*" ? undefined : probePy(joinRel(base, name) ?? name, r);
      if (sub) {
        hits.push(sub);
      } else {
        wantsModule = true;
      }
    }
    if (wantsModule && moduleFile) {
      hits.push(moduleFile);
    }
    if (hits.length || moduleFile) {
      return hits;
    }
  }
  return [];
}

function probePy(base: string, r: Resolver): string | undefined {
  for (const candidate of [
    `${base}.py`,
    `${base}.pyi`,
    `${base}/__init__.py`,
    `${base}/__init__.pyi`,
  ]) {
    const hit = r.exists(candidate);
    if (hit) {
      return hit;
    }
  }
  return undefined;
}

/** Join and normalize workspace-relative parts; undefined if it leaves the workspace. */
function joinRel(dir: string, rel: string): string | undefined {
  const joined = posix.normalize(posix.join(dir || ".", rel || "."));
  if (joined === ".." || joined.startsWith("../") || posix.isAbsolute(joined)) {
    return undefined;
  }
  return joined === "." ? "" : joined.replace(/^\.\//, "");
}

// ---- tsconfig.json / jsconfig.json ----------------------------------------------

/**
 * Path aliases from a root tsconfig.json or jsconfig.json (`configDir` is
 * its workspace-relative folder, "" for the root). "extends" is not
 * followed. Throws if the file is not valid JSON with comments.
 */
export function pathAliases(
  configText: string,
  configDir: string,
): PathAliases | undefined {
  const json = stripJsComments(configText).replace(/,(\s*[}\]])/g, "$1");
  const config = JSON.parse(json) as {
    compilerOptions?: { baseUrl?: unknown; paths?: unknown };
  };
  const options = config?.compilerOptions;
  if (!options || typeof options !== "object") {
    return undefined;
  }
  const baseUrl =
    typeof options.baseUrl === "string"
      ? joinRel(configDir, options.baseUrl)
      : undefined;
  const pathsBase = baseUrl ?? configDir;
  const paths: AliasPattern[] = [];
  if (options.paths && typeof options.paths === "object") {
    for (const [pattern, targets] of Object.entries(
      options.paths as Record<string, unknown>,
    )) {
      if (!Array.isArray(targets)) {
        continue;
      }
      const star = pattern.indexOf("*");
      const resolved = targets
        .filter((t): t is string => typeof t === "string")
        .map((t) => joinRel(pathsBase, t))
        .filter((t): t is string => t !== undefined);
      if (resolved.length) {
        paths.push({
          prefix: star === -1 ? pattern : pattern.slice(0, star),
          suffix: star === -1 ? "" : pattern.slice(star + 1),
          wildcard: star !== -1,
          targets: resolved,
        });
      }
    }
  }
  if (!paths.length && baseUrl === undefined) {
    return undefined;
  }
  return { ...(baseUrl !== undefined ? { baseUrl } : {}), paths };
}

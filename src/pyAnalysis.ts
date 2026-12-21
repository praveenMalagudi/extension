// Python files, read from the text of their statements. Python has no parser
// in this extension, so unlike the JavaScript/TypeScript analyzer this is not
// an AST: declarations are found by indentation, and an imported name counts
// as used where it appears as a word in a declaration (not after a dot, and
// not when the declaration assigns or takes a parameter of that name). The
// result says `method: "text"`, and the Change Flow panel shows it.

import { PyImport, parsePyImports, stripPython } from "./importGraph";
import { FileAnalysis, ImportBinding, SymbolDecl, SymbolKind } from "./analysisTypes";

/** Key naming one Python import for resolution: `py|level|module|names`. */
export function pySpec(level: number, module: string, names: string[]): string {
  return `py|${level}|${module}|${names.join(",")}`;
}

export function parsePySpec(spec: string): PyImport | undefined {
  const m = /^py\|(\d+)\|([^|]*)\|(.*)$/.exec(spec);
  return m ? { level: Number(m[1]), module: m[2], names: m[3] ? m[3].split(",") : [] } : undefined;
}

interface Block {
  name: string;
  kind: SymbolKind;
  start: number; // 0-based line index
  end: number; // inclusive
  indent: number;
}

export function analyzePython(text: string): FileAnalysis {
  const imports = parsePyImports(text);
  const specs: string[] = [];
  const bindings: ImportBinding[] = [];
  for (const imp of imports) {
    specs.push(pySpec(imp.level, imp.module, imp.names));
    for (const name of imp.names) {
      if (name !== "*") {
        bindings.push({ spec: pySpec(imp.level, imp.module, [name]), imported: name, local: name, typeOnly: false });
      }
    }
  }

  const lines = text.split(/\r\n|\n|\r/);
  const code = stripPython(text).split(/\r\n|\n|\r/);
  const blocks = findBlocks(lines, code);
  const decls: SymbolDecl[] = [];
  const exports: { exported: string; decl?: string }[] = [];

  for (const b of blocks) {
    const exported = !b.name.split(".").some((part) => part.startsWith("_"));
    decls.push(declOf(b, lines, code, bindings, exported));
    if (exported && !b.name.includes(".")) {
      exports.push({ exported: b.name, decl: b.name });
    }
  }
  return { method: "text", specs, bindings, reexports: [], exports, decls };
}

function indentOf(line: string): number {
  const m = /^[ \t]*/.exec(line)![0];
  return m.replace(/\t/g, "    ").length;
}

const DEF_RE = /^(?:async[ \t]+def|def)[ \t]+(\w+)/;
const CLASS_RE = /^class[ \t]+(\w+)/;
const ASSIGN_RE = /^([A-Za-z_]\w*)[ \t]*(?::[^=\n]+)?=(?!=)/;

/** Top-level definitions and assignments, and the methods of top-level classes. */
function findBlocks(lines: string[], code: string[]): Block[] {
  const blocks: Block[] = [];
  const isCode = (i: number) => code[i].trim() !== "" && !/^\s*#/.test(lines[i]);
  /** Last code line of the statement that starts at `start`, nested under `indent`. */
  const endOf = (start: number, indent: number, limit: number): number => {
    let end = start;
    for (let j = start + 1; j < limit; j++) {
      if (!isCode(j)) {
        continue;
      }
      const ind = indentOf(code[j]);
      const closer = /^\s*[)\]}]/.test(code[j]);
      if (ind <= indent && !closer) {
        break;
      }
      end = j;
    }
    return end;
  };
  let i = 0;
  while (i < lines.length) {
    if (!isCode(i) || indentOf(code[i]) !== 0) {
      i++;
      continue;
    }
    const text = code[i];
    let start = i;
    while (start > 0 && /^@/.test(lines[start - 1])) {
      start--;
    }
    const def = DEF_RE.exec(text);
    const cls = CLASS_RE.exec(text);
    const asg = ASSIGN_RE.exec(text);
    if (def || cls || asg) {
      const end = endOf(i, 0, lines.length);
      const name = (def ?? cls ?? asg)![1];
      blocks.push({ name, kind: def ? "function" : cls ? "class" : "variable", start, end, indent: 0 });
      if (cls) {
        let memberIndent = -1;
        for (let j = i + 1; j <= end; j++) {
          if (!isCode(j)) {
            continue;
          }
          const ind = indentOf(code[j]);
          if (memberIndent < 0) {
            memberIndent = ind;
          }
          if (ind !== memberIndent) {
            continue;
          }
          const mdef = DEF_RE.exec(code[j].trim());
          const masg = ASSIGN_RE.exec(code[j].trim());
          if (mdef || masg) {
            let mstart = j;
            while (mstart > i + 1 && /^\s*@/.test(lines[mstart - 1])) {
              mstart--;
            }
            blocks.push({
              name: `${name}.${(mdef ?? masg)![1]}`,
              kind: mdef ? "method" : "property",
              start: mstart,
              end: Math.min(end, endOf(j, memberIndent, end + 1)),
              indent: memberIndent,
            });
          }
        }
      }
      i = end + 1;
    } else {
      i++;
    }
  }
  return blocks;
}

function declOf(
  b: Block,
  lines: string[],
  code: string[],
  bindings: ImportBinding[],
  exported: boolean,
): SymbolDecl {
  // A class's own hash covers its header lines only; members have their own.
  let end = b.end;
  if (b.kind === "class") {
    end = b.start;
    while (end < b.end && !/:\s*$/.test(code[end].trimEnd())) {
      end++;
    }
  }
  const body = lines.slice(b.start, end + 1).map(normalizeLine).filter(Boolean).join("\n");
  const codeText = code.slice(b.start, end + 1).join("\n");
  const uses = [];
  const seen = new Set<string>();
  for (const bd of bindings) {
    if (seen.has(bd.local)) {
      continue;
    }
    const word = escapeRe(bd.local);
    if (!new RegExp(`(?<![\\w.])${word}(?!\\w)`).test(codeText)) {
      continue;
    }
    // Assigned or taken as a parameter here: it may not be the import.
    const shadow = new RegExp(
      `(?<![\\w.])${word}[ \\t]*(?::[^=\\n]+)?=(?!=)|(?:def|lambda)[^\\n]*[(, ]${word}[,):= ]|\\bfor[ \\t]+${word}\\b|\\bas[ \\t]+${word}\\b`,
    );
    if (shadow.test(codeText)) {
      continue;
    }
    seen.add(bd.local);
    uses.push({ spec: bd.spec, imported: bd.imported });
  }
  return {
    name: b.name,
    kind: b.kind,
    exported,
    line: b.start + 1,
    endLine: b.end + 1,
    hash: hashText(body),
    uses,
  };
}

/** A line without its comment, trailing space, and indentation changes. */
function normalizeLine(line: string): string {
  return line.replace(/(^|[^\\])#.*$/, "$1").trim().replace(/\s+/g, " ");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hashText(s: string): string {
  // FNV-1a, 64 bits as two 32-bit halves: enough to tell versions apart.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

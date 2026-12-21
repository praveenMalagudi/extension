// The source-code analyzer for JavaScript and TypeScript (including JSX/TSX,
// and the <script> parts of Vue, Svelte and Astro files). It is bundled on its
// own (out/analyzer.js) and loaded the first time Change Flow needs it, so the
// TypeScript parser does not slow the extension's start.
//
// It reads each file with the TypeScript parser only: no type checker, no
// project, nothing leaves the machine. From the syntax tree it reports what a
// file imports, what it exports, its declarations (functions, classes and
// their members, types…) with a hash of each one's tokens, and which imported
// names each declaration uses. Nothing is guessed: an imported name counts as
// used only where the tree shows a reference, and a name that a declaration
// also declares for itself (a parameter, a local variable) is not counted.

import { createHash } from "crypto";
import * as ts from "typescript";
import {
  AnalyzerApi,
  FileAnalysis,
  ImportBinding,
  ReExport,
  SymbolDecl,
  SymbolKind,
  SymbolUse,
} from "./analysisTypes";

const EMBEDDED_RE = /\.(vue|svelte|astro)$/i;

export const version = "1";

// ---- Embedded languages -------------------------------------------------------

/**
 * The code of a file that holds code among markup: everything outside the
 * <script> blocks (and an Astro file's --- frontmatter) is blanked, with the
 * line breaks kept, so line numbers still match the file.
 */
function codeOf(text: string, relPath: string): string {
  if (!EMBEDDED_RE.test(relPath)) {
    return text;
  }
  const ranges: [number, number][] = [];
  const script = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;
  for (let m = script.exec(text); m; m = script.exec(text)) {
    const start = m.index + m[0].indexOf(">") + 1;
    ranges.push([start, start + m[1].length]);
  }
  if (/\.astro$/i.test(relPath)) {
    const front = /^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (front) {
      const start = front.index + front[0].indexOf(front[1]);
      ranges.push([start, start + front[1].length]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const blank = (s: string) => s.replace(/[^\r\n]/g, " ");
  let out = "";
  let pos = 0;
  for (const [s, e] of ranges) {
    if (s < pos) {
      continue;
    }
    out += blank(text.slice(pos, s)) + text.slice(s, e);
    pos = e;
  }
  return out + blank(text.slice(pos));
}

function scriptKind(relPath: string): ts.ScriptKind {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".tsx")) {
    return ts.ScriptKind.TSX;
  }
  if (lower.endsWith(".jsx")) {
    return ts.ScriptKind.JSX;
  }
  if (/\.(js|mjs|cjs)$/.test(lower)) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

// ---- Fast import scan ---------------------------------------------------------

/**
 * Module specifiers a file imports, found by TypeScript's import scanner (the
 * one editors use to find a file's imports): quick, since it builds no tree,
 * and aware of strings, comments and templates. Includes require() and
 * import() calls with a literal argument.
 */
export function scanImports(text: string, relPath: string): string[] {
  const code = codeOf(text, relPath);
  const info = ts.preProcessFile(code, true, true);
  const seen = new Set<string>();
  for (const f of info.importedFiles) {
    seen.add(f.fileName);
  }
  return [...seen];
}

// ---- Analysis -------------------------------------------------------------------

export function analyze(text: string, relPath: string): FileAnalysis {
  const code = codeOf(text, relPath);
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile(relPath, code, ts.ScriptTarget.Latest, true, scriptKind(relPath));
  } catch (err) {
    return {
      method: "ast",
      specs: [],
      bindings: [],
      reexports: [],
      exports: [],
      decls: [],
      error: (err as Error)?.message ?? String(err),
    };
  }
  return new FileReader(sf).read();
}

class FileReader {
  private readonly specs = new Set<string>();
  private readonly bindings: ImportBinding[] = [];
  private readonly reexports: ReExport[] = [];
  private readonly exports: { exported: string; decl?: string }[] = [];
  private readonly decls = new Map<string, SymbolDecl>();
  /** `export { a as b }` of local names: local → exported names. */
  private readonly localExports = new Map<string, string[]>();
  /** Import bindings by the name they have inside this file. */
  private readonly byLocal = new Map<string, ImportBinding>();
  /** Statements that are not declarations: kept together as the "top level". */
  private readonly loose: ts.Node[] = [];

  constructor(private readonly sf: ts.SourceFile) {}

  read(): FileAnalysis {
    const sf = this.sf;
    for (const s of ts.preProcessFile(sf.text, true, true).importedFiles) {
      this.specs.add(s.fileName);
    }
    for (const stmt of sf.statements) {
      this.collectImportsAndExports(stmt);
    }
    for (const binding of this.bindings) {
      // The first binding of a local name wins; a repeat is a syntax error anyway.
      if (!this.byLocal.has(binding.local)) {
        this.byLocal.set(binding.local, binding);
      }
    }
    for (const stmt of sf.statements) {
      this.collectDeclarations(stmt);
    }
    this.addLoose();
    return {
      method: "ast",
      specs: [...this.specs],
      bindings: this.bindings,
      reexports: this.reexports,
      exports: this.exportList(),
      decls: [...this.decls.values()],
    };
  }

  // -- Pass 1: imports and export lists ---------------------------------------

  private collectImportsAndExports(stmt: ts.Statement): void {
    if (ts.isImportDeclaration(stmt)) {
      const spec = literal(stmt.moduleSpecifier);
      if (spec === undefined) {
        return;
      }
      this.specs.add(spec);
      const clause = stmt.importClause;
      if (!clause) {
        return;
      }
      const typeOnly = clause.isTypeOnly;
      if (clause.name) {
        this.bind(spec, "default", clause.name.text, typeOnly);
      }
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        this.bind(spec, "*", named.name.text, typeOnly);
      } else if (named) {
        for (const el of named.elements) {
          this.bind(spec, (el.propertyName ?? el.name).text, el.name.text, typeOnly || el.isTypeOnly);
        }
      }
    } else if (ts.isImportEqualsDeclaration(stmt)) {
      const ref = stmt.moduleReference;
      if (ts.isExternalModuleReference(ref)) {
        const spec = literal(ref.expression);
        if (spec !== undefined) {
          this.specs.add(spec);
          this.bind(spec, "*", stmt.name.text, stmt.isTypeOnly);
        }
      }
    } else if (ts.isExportDeclaration(stmt)) {
      const spec = stmt.moduleSpecifier ? literal(stmt.moduleSpecifier) : undefined;
      const clause = stmt.exportClause;
      if (spec !== undefined) {
        this.specs.add(spec);
        if (!clause) {
          this.reexports.push({ spec, names: "*" });
        } else if (ts.isNamespaceExport(clause)) {
          this.reexports.push({ spec, names: [{ imported: "*", exported: clause.name.text }] });
        } else {
          this.reexports.push({
            spec,
            names: clause.elements.map((el) => ({
              imported: (el.propertyName ?? el.name).text,
              exported: el.name.text,
            })),
          });
        }
      } else if (clause && ts.isNamedExports(clause)) {
        for (const el of clause.elements) {
          const local = (el.propertyName ?? el.name).text;
          this.localExports.set(local, [...(this.localExports.get(local) ?? []), el.name.text]);
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        this.collectRequire(d);
      }
    }
  }

  /** `const x = require("m")`, `const { a } = require("m")`, `const a = require("m").a`. */
  private collectRequire(d: ts.VariableDeclaration): void {
    const init = d.initializer;
    if (!init) {
      return;
    }
    let call: ts.Expression = init;
    let member: string | undefined;
    if (ts.isPropertyAccessExpression(call)) {
      member = call.name.text;
      call = call.expression;
    }
    const spec = requireSpec(call);
    if (spec === undefined) {
      return;
    }
    this.specs.add(spec);
    if (ts.isIdentifier(d.name)) {
      this.bind(spec, member ?? "*", d.name.text, false);
    } else if (ts.isObjectBindingPattern(d.name) && member === undefined) {
      for (const el of d.name.elements) {
        if (ts.isIdentifier(el.name)) {
          this.bind(spec, el.propertyName ? propertyText(el.propertyName) : el.name.text, el.name.text, false);
        }
      }
    }
  }

  private bind(spec: string, imported: string, local: string, typeOnly: boolean): void {
    this.bindings.push({ spec, imported, local, typeOnly });
  }

  // -- Pass 2: declarations ---------------------------------------------------

  private collectDeclarations(stmt: ts.Statement): void {
    const sf = this.sf;
    if (ts.isImportDeclaration(stmt) || ts.isImportEqualsDeclaration(stmt)) {
      return;
    }
    if (ts.isExportDeclaration(stmt)) {
      return;
    }
    const exported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);

    if (ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? "default";
      this.addDecl(name, "function", exported, stmt, [stmt]);
      this.noteExport(name, exported, isDefault);
    } else if (ts.isClassDeclaration(stmt)) {
      this.addClass(stmt, exported, isDefault);
    } else if (ts.isInterfaceDeclaration(stmt)) {
      this.addDecl(stmt.name.text, "interface", exported, stmt, [stmt]);
      this.noteExport(stmt.name.text, exported, isDefault);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      this.addDecl(stmt.name.text, "type", exported, stmt, [stmt]);
      this.noteExport(stmt.name.text, exported, false);
    } else if (ts.isEnumDeclaration(stmt)) {
      this.addDecl(stmt.name.text, "enum", exported, stmt, [stmt]);
      this.noteExport(stmt.name.text, exported, false);
    } else if (ts.isModuleDeclaration(stmt)) {
      const name = stmt.name.getText(sf).replace(/^["']|["']$/g, "");
      this.addDecl(name, "namespace", exported, stmt, [stmt]);
      this.noteExport(name, exported, false);
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (this.isRequire(d)) {
          continue; // An import, not a declaration.
        }
        const kind: SymbolKind =
          d.initializer && isFunctionLike(d.initializer) ? "function" : "variable";
        for (const name of boundNames(d.name)) {
          this.addDecl(name, kind, exported, stmt.declarationList.declarations.length === 1 ? stmt : d, [d]);
          this.noteExport(name, exported, false);
        }
      }
    } else if (ts.isExportAssignment(stmt)) {
      if (ts.isIdentifier(stmt.expression)) {
        this.exports.push({ exported: "default", decl: stmt.expression.text });
      } else {
        this.addDecl("default", isFunctionLike(stmt.expression) ? "function" : "variable", true, stmt, [stmt.expression]);
        this.exports.push({ exported: "default", decl: "default" });
      }
    } else if (ts.isExpressionStatement(stmt) && this.collectCommonJsExport(stmt)) {
      return;
    } else {
      this.loose.push(stmt);
    }
  }

  private isRequire(d: ts.VariableDeclaration): boolean {
    let init = d.initializer;
    if (init && ts.isPropertyAccessExpression(init)) {
      init = init.expression;
    }
    return init !== undefined && requireSpec(init) !== undefined;
  }

  private noteExport(name: string, exported: boolean, isDefault: boolean): void {
    if (isDefault) {
      this.exports.push({ exported: "default", decl: name });
    } else if (exported) {
      this.exports.push({ exported: name, decl: name });
    }
  }

  /** `module.exports = …`, `module.exports.x = …`, `exports.x = …`. */
  private collectCommonJsExport(stmt: ts.ExpressionStatement): boolean {
    const e = stmt.expression;
    if (!ts.isBinaryExpression(e) || e.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
      return false;
    }
    const target = e.left;
    if (!ts.isPropertyAccessExpression(target) && !ts.isIdentifier(target)) {
      return false;
    }
    const chain = target.getText(this.sf);
    const value = e.right;
    if (chain === "module.exports") {
      if (ts.isIdentifier(value)) {
        this.exports.push({ exported: "default", decl: value.text });
      } else if (ts.isObjectLiteralExpression(value)) {
        for (const p of value.properties) {
          if (ts.isShorthandPropertyAssignment(p)) {
            this.exports.push({ exported: p.name.text, decl: p.name.text });
          } else if (ts.isPropertyAssignment(p) && p.name) {
            const name = propertyText(p.name);
            if (ts.isIdentifier(p.initializer)) {
              this.exports.push({ exported: name, decl: p.initializer.text });
            } else {
              this.addDecl(name, isFunctionLike(p.initializer) ? "function" : "variable", true, p, [p.initializer]);
              this.exports.push({ exported: name, decl: name });
            }
          } else if (ts.isMethodDeclaration(p)) {
            const name = propertyText(p.name);
            this.addDecl(name, "function", true, p, [p]);
            this.exports.push({ exported: name, decl: name });
          }
        }
      } else {
        this.addDecl("default", isFunctionLike(value) ? "function" : "variable", true, stmt, [value]);
        this.exports.push({ exported: "default", decl: "default" });
      }
      return true;
    }
    const m = /^(?:module\.)?exports\.(\w+)$/.exec(chain);
    if (m) {
      const name = m[1];
      if (ts.isIdentifier(value)) {
        this.exports.push({ exported: name, decl: value.text });
      } else {
        this.addDecl(name, isFunctionLike(value) ? "function" : "variable", true, stmt, [value]);
        this.exports.push({ exported: name, decl: name });
      }
      return true;
    }
    return false;
  }

  private addClass(stmt: ts.ClassDeclaration, exported: boolean, isDefault: boolean): void {
    const name = stmt.name?.text ?? "default";
    const sf = this.sf;
    const headEnd = stmt.members.pos;
    const headNodes: ts.Node[] = [...(stmt.heritageClauses ?? []), ...(stmt.typeParameters ?? [])];
    const mods = ts.canHaveDecorators(stmt) ? ts.getDecorators(stmt) ?? [] : [];
    headNodes.push(...mods);
    this.addDeclRaw(name, "class", exported, stmt, hashRange(sf.text, stmt.getStart(sf), headEnd), headNodes);
    this.noteExport(name, exported, isDefault);
    for (const m of stmt.members) {
      let memberName: string | undefined;
      let kind: SymbolKind = "method";
      if (ts.isConstructorDeclaration(m)) {
        memberName = "constructor";
      } else if (ts.isClassStaticBlockDeclaration(m)) {
        memberName = "(static block)";
      } else if (
        ts.isMethodDeclaration(m) ||
        ts.isGetAccessorDeclaration(m) ||
        ts.isSetAccessorDeclaration(m)
      ) {
        memberName = propertyText(m.name);
        if (ts.isGetAccessorDeclaration(m)) {
          memberName = `get ${memberName}`;
        } else if (ts.isSetAccessorDeclaration(m)) {
          memberName = `set ${memberName}`;
        }
      } else if (ts.isPropertyDeclaration(m)) {
        memberName = propertyText(m.name);
        kind = m.initializer && isFunctionLike(m.initializer) ? "method" : "property";
      }
      if (memberName !== undefined) {
        this.addDecl(`${name}.${memberName}`, kind, exported, m, [m]);
      }
    }
  }

  private addDecl(
    name: string,
    kind: SymbolKind,
    exported: boolean,
    node: ts.Node,
    usesIn: ts.Node[],
  ): void {
    const sf = this.sf;
    this.addDeclRaw(name, kind, exported, node, hashRange(sf.text, node.getStart(sf), node.end), usesIn);
  }

  private addDeclRaw(
    name: string,
    kind: SymbolKind,
    exported: boolean,
    node: ts.Node,
    hash: string,
    usesIn: ts.Node[],
  ): void {
    const sf = this.sf;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(node.end).line + 1;
    const uses = this.usesOf(usesIn);
    const previous = this.decls.get(name);
    if (previous) {
      // Overloads and repeated declarations (interface merging) share one name.
      previous.hash = createHash("sha1").update(previous.hash + hash).digest("hex").slice(0, 16);
      previous.endLine = Math.max(previous.endLine, endLine);
      previous.line = Math.min(previous.line, line);
      previous.exported ||= exported;
      for (const u of uses) {
        if (!previous.uses.some((x) => sameUse(x, u))) {
          previous.uses.push(u);
        }
      }
      return;
    }
    this.decls.set(name, { name, kind, exported, line, endLine, hash, uses });
  }

  /** The statements that are not declarations, as one pseudo-declaration. */
  private addLoose(): void {
    if (!this.loose.length) {
      return;
    }
    const sf = this.sf;
    const first = this.loose[0];
    const last = this.loose[this.loose.length - 1];
    const h = createHash("sha1");
    for (const node of this.loose) {
      h.update(hashRange(sf.text, node.getStart(sf), node.end));
    }
    this.decls.set("(top level)", {
      name: "(top level)",
      kind: "module",
      exported: false,
      line: sf.getLineAndCharacterOfPosition(first.getStart(sf)).line + 1,
      endLine: sf.getLineAndCharacterOfPosition(last.end).line + 1,
      hash: h.digest("hex").slice(0, 16),
      uses: this.usesOf(this.loose),
    });
  }

  private exportList(): { exported: string; decl?: string }[] {
    const out = [...this.exports];
    for (const [local, names] of this.localExports) {
      for (const exported of names) {
        out.push({ exported, decl: this.decls.has(local) ? local : undefined });
      }
    }
    for (const e of out) {
      const d = e.decl ? this.decls.get(e.decl) : undefined;
      if (d) {
        d.exported = true;
        for (const member of this.decls.values()) {
          if (member.name.startsWith(`${d.name}.`)) {
            member.exported = true;
          }
        }
      }
    }
    // Skip exports of names that were also listed twice.
    const seen = new Set<string>();
    return out.filter((e) => {
      const key = `${e.exported}\u0000${e.decl ?? ""}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  // -- Uses of imported names ----------------------------------------------------

  /**
   * The imported names the nodes refer to. A name the nodes declare for
   * themselves anywhere inside (parameter, local variable, type parameter…)
   * is left out: it might refer to that, and a connection is only reported
   * when the tree proves it.
   */
  private usesOf(nodes: ts.Node[]): SymbolUse[] {
    if (!this.byLocal.size) {
      return [];
    }
    const declared = new Set<string>();
    for (const node of nodes) {
      collectDeclared(node, declared);
    }
    const found = new Map<string, SymbolUse>();
    const note = (b: ImportBinding, member?: string) => {
      const key = `${b.spec}\u0000${b.imported}\u0000${member ?? ""}`;
      if (!found.has(key)) {
        found.set(key, { spec: b.spec, imported: b.imported, ...(member ? { member } : {}) });
      }
    };
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const b = this.byLocal.get(node.expression.text);
        if (b && b.imported === "*" && !declared.has(node.expression.text)) {
          note(b, node.name.text);
          return;
        }
      }
      if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const b = this.byLocal.get(node.expression.text);
        const arg = node.argumentExpression;
        if (b && b.imported === "*" && !declared.has(node.expression.text) && ts.isStringLiteralLike(arg)) {
          note(b, arg.text);
          return;
        }
      }
      if (ts.isQualifiedName(node) && ts.isIdentifier(node.left)) {
        const b = this.byLocal.get(node.left.text);
        if (b && b.imported === "*" && !declared.has(node.left.text)) {
          note(b, node.right.text);
          return;
        }
      }
      if (ts.isIdentifier(node) && isReference(node)) {
        const b = this.byLocal.get(node.text);
        if (b && !declared.has(node.text)) {
          note(b);
        }
      }
      ts.forEachChild(node, visit);
    };
    for (const node of nodes) {
      visit(node);
    }
    return [...found.values()];
  }
}

// ---- Helpers ----------------------------------------------------------------------

function literal(node: ts.Expression | undefined): string | undefined {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

/** `require("m")` → "m". */
function requireSpec(node: ts.Expression): string | undefined {
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "require" &&
    node.arguments.length === 1
  ) {
    return literal(node.arguments[0]);
  }
  return undefined;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
}

function isFunctionLike(node: ts.Expression): boolean {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function propertyText(name: ts.PropertyName | ts.BindingName): string {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteralLike(name) ||
    ts.isNumericLiteral(name) ||
    ts.isPrivateIdentifier(name)
  ) {
    return name.text;
  }
  return name.getText();
}

function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) {
    return [name.text];
  }
  const out: string[] = [];
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) {
      out.push(...boundNames(el.name));
    }
  }
  return out;
}

/** Every name declared anywhere inside `node`. */
function collectDeclared(node: ts.Node, into: Set<string>): void {
  const visit = (n: ts.Node): void => {
    if (ts.isParameter(n) || ts.isVariableDeclaration(n)) {
      boundNames(n.name).forEach((x) => into.add(x));
    } else if (
      (ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isClassDeclaration(n) ||
        ts.isClassExpression(n) ||
        ts.isEnumDeclaration(n) ||
        ts.isInterfaceDeclaration(n) ||
        ts.isTypeAliasDeclaration(n)) &&
      n.name
    ) {
      into.add(n.name.text);
    } else if (ts.isTypeParameterDeclaration(n)) {
      into.add(n.name.text);
    } else if (ts.isImportEqualsDeclaration(n)) {
      into.add(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  // The root itself declares its own name, which is not a shadow of an import.
  ts.forEachChild(node, visit);
  if (ts.isParameter(node) || ts.isVariableDeclaration(node)) {
    boundNames(node.name).forEach((x) => into.add(x));
  }
}

/** False for identifiers that are a property's name or a declaration's own name. */
function isReference(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) {
    return true;
  }
  if (ts.isPropertyAccessExpression(p) && p.name === id) {
    return false;
  }
  if (ts.isQualifiedName(p) && p.right === id) {
    return false;
  }
  if (
    (ts.isPropertyAssignment(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isPropertySignature(p) ||
      ts.isMethodSignature(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p) ||
      ts.isEnumMember(p) ||
      ts.isJsxAttribute(p)) &&
    p.name === id
  ) {
    return false;
  }
  if (ts.isBindingElement(p) && p.propertyName === id) {
    return false;
  }
  if (
    (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) &&
    p.name === id
  ) {
    return false;
  }
  if (
    (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) &&
    (p as { label?: ts.Identifier }).label === id
  ) {
    return false;
  }
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) {
    return false;
  }
  return true;
}

function sameUse(a: SymbolUse, b: SymbolUse): boolean {
  return a.spec === b.spec && a.imported === b.imported && a.member === b.member;
}

/**
 * Hash of the tokens in text[start, end): unchanged by whitespace and
 * comments, so reformatting a declaration does not count as changing it.
 */
function hashRange(text: string, start: number, end: number): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text.slice(start, end));
  const h = createHash("sha1");
  for (let t = scanner.scan(); t !== ts.SyntaxKind.EndOfFileToken; t = scanner.scan()) {
    h.update(scanner.getTokenText());
    h.update("\u0001");
  }
  return h.digest("hex").slice(0, 16);
}

const api: AnalyzerApi = { version, scanImports, analyze };
export default api;

import * as path from "path";
import {
  AnalyzerApi,
  EMPTY_ANALYSIS,
  FileAnalysis,
} from "./analysisTypes";
import {
  ImportLang,
  Resolver,
  importLang,
  parseJsImports,
  parsePyImports,
  resolveJsImport,
  resolvePyImport,
} from "./importGraph";
import { analyzePython, parsePySpec, pySpec } from "./pyAnalysis";

/**
 * Reads source files for Change Flow. JavaScript and TypeScript go through
 * the TypeScript parser, which lives in its own bundle (out/analyzer.js) and
 * is loaded on first use. If that bundle cannot be loaded, `error` says why
 * and the files are read from the text of their import statements only:
 * Change Flow then shows no functions or classes, and says so.
 */
export class CodeAnalysis {
  private api: AnalyzerApi | undefined;
  private tried = false;
  /** Why the TypeScript analyzer could not be loaded, if it could not. */
  error: string | undefined;

  constructor(private readonly analyzerPath: string) {}

  /** True when JavaScript/TypeScript files are read with the parser. */
  get astAvailable(): boolean {
    return this.load() !== undefined;
  }

  private load(): AnalyzerApi | undefined {
    if (!this.tried) {
      this.tried = true;
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(this.analyzerPath);
        if (typeof mod?.analyze !== "function" || typeof mod?.scanImports !== "function") {
          throw new Error("the analyzer bundle does not export analyze() and scanImports()");
        }
        this.api = mod as AnalyzerApi;
      } catch (err) {
        this.error = `${path.basename(this.analyzerPath)} could not be loaded: ${(err as Error)?.message ?? err}`;
        console.error(`Agent Change Guard: ${this.error}`);
      }
    }
    return this.api;
  }

  /** Module specifiers a file imports, quickly: for the shared index. */
  scanSpecs(relPath: string, text: string): string[] {
    const lang = importLang(relPath);
    if (lang === "py") {
      return parsePyImports(text).map((i) => pySpec(i.level, i.module, i.names));
    }
    if (lang === "js") {
      const api = this.load();
      return api ? api.scanImports(text, relPath) : parseJsImports(text);
    }
    return [];
  }

  /** The full reading of a file: imports, exports, declarations and their uses. */
  analyze(relPath: string, text: string): FileAnalysis {
    const lang = importLang(relPath);
    if (lang === "py") {
      return analyzePython(text);
    }
    if (lang === "js") {
      const api = this.load();
      if (api) {
        try {
          return api.analyze(text, relPath);
        } catch (err) {
          return { ...EMPTY_ANALYSIS, method: "ast", error: (err as Error)?.message ?? String(err) };
        }
      }
      return { ...EMPTY_ANALYSIS, method: "text", specs: parseJsImports(text) };
    }
    return EMPTY_ANALYSIS;
  }
}

/** The workspace files an import specifier of `from` names. */
export function resolveSpec(
  from: string,
  lang: ImportLang | undefined,
  spec: string,
  resolver: Resolver,
): string[] {
  if (lang === "py") {
    const imp = parsePySpec(spec);
    return imp ? resolvePyImport(from, imp, resolver) : [];
  }
  if (lang === "js") {
    const hit = resolveJsImport(from, spec, resolver);
    return hit ? [hit] : [];
  }
  return [];
}

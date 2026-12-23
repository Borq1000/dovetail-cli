import ts from "typescript";
import { createRequire } from "node:module";
import type { Source, Hit } from "./search.js";
import type { Work } from "./index.js";
const compiler = /\.[cm]?[jt]sx?$/i;
type Point = { line: number; character: number };
type Position = { textDocument: { uri: string }; position: Point };
const prefix = "/workspace/";
const uri = (file: string) =>
  "file://" + prefix + file.split("/").map(encodeURIComponent).join("/");
function point(s: ts.LineAndCharacter) {
  return { line: s.line, character: s.character };
}
function location(file: ts.SourceFile, span: ts.TextSpan) {
  return {
    uri: uri(file.fileName.slice(prefix.length)),
    range: {
      start: point(file.getLineAndCharacterOfPosition(span.start)),
      end: point(file.getLineAndCharacterOfPosition(span.start + span.length)),
    },
  };
}
// Closed virtual workspace. Never instantiate ts.sys, discover tsconfig plugins,
// read node_modules, or follow references outside the inspected snapshot.
export class SnapshotServer {
  private service: ts.LanguageService;
  private documents = new Map<string, Source>();
  private ready = false;
  constructor(sources: Source[]) {
    for (const file of sources)
      if (compiler.test(file.path))
        this.documents.set(prefix + file.path, file);
    const host: ts.LanguageServiceHost = {
      getCompilationSettings: () => ({
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        allowJs: true,
        jsx: ts.JsxEmit.Preserve,
        noLib: true,
        types: [],
        allowImportingTsExtensions: true,
      }),
      getCurrentDirectory: () => prefix,
      getDefaultLibFileName: () => "",
      getScriptFileNames: () => [...this.documents.keys()],
      getScriptVersion: (p) => this.documents.get(p)?.hash ?? "",
      getScriptSnapshot: (p) => {
        const f = this.documents.get(p);
        return f && ts.ScriptSnapshot.fromString(f.text);
      },
      fileExists: (p) => this.documents.has(p),
      readFile: (p) => this.documents.get(p)?.text,
      readDirectory: () => [],
      useCaseSensitiveFileNames: () => true,
    };
    this.service = ts.createLanguageService(host);
  }
  dispose() {
    this.service.dispose();
  }
  request(request: {
    jsonrpc: "2.0";
    id: number;
    method: string;
    params?: unknown;
  }) {
    const { method, id } = request;
    const p = request.params as Position & {
      query?: string;
      context?: { includeDeclaration: boolean };
    };
    const success = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    if (method === "initialize") {
      this.ready = true;
      return success({
        capabilities: {
          positionEncoding: "utf-16",
          workspaceSymbolProvider: true,
          documentSymbolProvider: true,
          referencesProvider: true,
          definitionProvider: true,
        },
      });
    }
    if (!this.ready) throw Error("LSP not initialized");
    const program = this.service.getProgram();
    if (!program) return success([]);
    if (
      method === "workspace/symbol" ||
      method === "textDocument/documentSymbol"
    ) {
      const symbols: unknown[] = [];
      for (const file of program.getSourceFiles()) {
        if (!this.documents.has(file.fileName)) continue;
        if (
          method === "textDocument/documentSymbol" &&
          uri(file.fileName.slice(prefix.length)) !== p.textDocument.uri
        )
          continue;
        function visit(node: ts.Node) {
          if (symbols.length > 100) return;
          if (
            ts.isFunctionDeclaration(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isMethodSignature(node) ||
            ts.isClassDeclaration(node) ||
            ts.isInterfaceDeclaration(node) ||
            ts.isTypeAliasDeclaration(node) ||
            ts.isEnumDeclaration(node) ||
            ts.isPropertyDeclaration(node) ||
            ts.isPropertySignature(node) ||
            ts.isVariableDeclaration(node) ||
            ts.isGetAccessor(node) ||
            ts.isSetAccessor(node)
          ) {
            const name = node.name?.getText(file);
            if (
              name &&
              (!p.query || name.toLowerCase().includes(p.query.toLowerCase()))
            ) {
              const kind = ts.isClassDeclaration(node)
                ? 5
                : ts.isMethodDeclaration(node) || ts.isMethodSignature(node)
                  ? 6
                  : ts.isInterfaceDeclaration(node)
                    ? 11
                    : ts.isFunctionDeclaration(node)
                      ? 12
                      : ts.isPropertyDeclaration(node)
                        ? 7
                        : 13;
              const loc = location(file, {
                start: node.name!.getStart(file),
                length: node.name!.getWidth(file),
              });
              symbols.push({ kind, name, location: loc });
            }
          }
          ts.forEachChild(node, visit);
        }
        visit(file);
      }
      return success(symbols);
    }
    const doc = [...this.documents.keys()].find(
      (f) => uri(f.slice(prefix.length)) === p.textDocument.uri,
    );
    if (!doc) throw Error("Unknown LSP document");
    const file = program.getSourceFile(doc)!;
    const offset = file.getPositionOfLineAndCharacter(
      p.position.line,
      p.position.character,
    );
    const check = file.getLineAndCharacterOfPosition(offset);
    if (
      check.line !== p.position.line ||
      check.character !== p.position.character
    )
      throw Error("Invalid LSP position");
    const refs =
      method === "textDocument/references"
        ? this.service.getReferencesAtPosition(doc, offset)
        : method === "textDocument/definition"
          ? this.service.getDefinitionAtPosition(doc, offset)
          : undefined;
    if (!refs) return success([]);
    return success(
      refs
        .filter(
          (r) =>
            this.documents.has(r.fileName) &&
            (p.context?.includeDeclaration !== false ||
              !("isDefinition" in r && r.isDefinition)),
        )
        .slice(0, 101)
        .map((r) => location(program.getSourceFile(r.fileName)!, r.textSpan)),
    );
  }
}
interface Loc {
  uri: string;
  range: { start: Point };
}
function hit(loc: Loc, tag: string): Hit {
  if (!loc.uri.startsWith("file://" + prefix))
    throw Error("Foreign LSP location");
  return {
    path: decodeURIComponent(loc.uri.slice(("file://" + prefix).length)),
    line: loc.range.start.line + 1,
    column: loc.range.start.character + 1,
    tag,
  };
}
async function syntax(files: Source[], query: string, refs: boolean) {
  const hits: Hit[] = [];
  if (!files.length) return { hits, partial: false };
  const require = createRequire(import.meta.url);
  const { Parser, Language } = await import("web-tree-sitter");
  await Parser.init();
  const parser = new Parser();
  let partial = false;
  try {
    for (const language of ["python", "go"]) {
      const docs = files.filter((f) =>
        f.path.endsWith(language === "python" ? ".py" : ".go"),
      );
      if (!docs.length) continue;
      const wasm = require.resolve(
        "@vscode/tree-sitter-wasm/wasm/tree-sitter-" + language + ".wasm",
      );
      parser.setLanguage(await Language.load(wasm));
      for (const file of docs) {
        const tree = parser.parse(file.text);
        if (!tree) {
          partial = true;
          continue;
        }
        try {
          if (tree.rootNode.hasError) partial = true;
          const defKinds = [
            "function_definition",
            "class_definition",
            "function_declaration",
            "method_declaration",
            "type_spec",
            "const_spec",
            "var_spec",
          ];
          const nodes = tree.rootNode.descendantsOfType(
            refs
              ? ["identifier", "field_identifier", "type_identifier"]
              : defKinds,
          );
          for (const node of nodes) {
            const name = refs ? node : node.childForFieldName("name");
            if (
              !name ||
              !(refs
                ? name.text === query
                : name.text.toLowerCase().includes(query.toLowerCase()))
            )
              continue;
            hits.push({
              path: file.path,
              line: name.startPosition.row + 1,
              column: name.startPosition.column + 1,
              tag: refs ? "syntax occurrence" : "declaration",
            });
            if (hits.length > 100) return { hits, partial: true };
          }
        } finally {
          tree.delete();
        }
      }
    }
  } finally {
    parser.delete();
  }
  return { hits, partial };
}
export async function lookup(req: Work, snapshot: Source[]) {
  const docs = snapshot.filter(
    (f) => compiler.test(f.path) || /\.(go|py)$/.test(f.path),
  );
  const files = docs.slice(0, 1500);
  let hits: Hit[] = [],
    partial =
      docs.length > files.length ||
      snapshot.some((f) =>
        /\.(?:rs|java|cpp|c|h|rb|kt|php|swift|cs|scala|sh|vue|svelte)$/.test(
          f.path,
        ),
      );
  if (req.line && req.column) {
    const file = files.find((f) => f.path === req.path);
    if (!file || !compiler.test(file.path))
      throw Error("Position requires JS or TS");
    const line = file.text.split(/\r?\n/)[req.line - 1];
    if (
      !line ||
      req.column > line.length ||
      (req.query && !line.startsWith(req.query, req.column - 1))
    )
      throw Error("Stale location");
  }
  const server = new SnapshotServer(files);
  try {
    let id = 0;
    const request = (method: string, params: unknown) =>
      server.request({ jsonrpc: "2.0", id: ++id, method, params }).result;
    request("initialize", {
      capabilities: { general: { positionEncodings: ["utf-16"] } },
    });
    if (req.line && req.column) {
      const result = request(
        req.kind === "definition"
          ? "textDocument/definition"
          : "textDocument/references",
        {
          textDocument: { uri: uri(req.path) },
          position: { line: req.line - 1, character: req.column - 1 },
          context: { includeDeclaration: true },
        },
      ) as Loc[];
      hits = result.map((l) => hit(l, "TS language service"));
    } else if (req.kind === "symbol") {
      const result = request("workspace/symbol", { query: req.query }) as {
        location: Loc;
      }[];
      hits = result.map((s) => hit(s.location, "declaration"));
    } else {
      // Without a position show syntax occurrences explicitly, never conflate
      // same-name occurrences with references to one binding.
      for (const f of files.filter((f) => compiler.test(f.path))) {
        const doc = ts.createSourceFile(f.path, f.text, ts.ScriptTarget.Latest);
        function visit(n: ts.Node) {
          if (hits.length > 100) return;
          if (ts.isIdentifier(n) && n.text === req.query) {
            const p = doc.getLineAndCharacterOfPosition(n.getStart(doc));
            hits.push({
              path: f.path,
              line: p.line + 1,
              column: p.character + 1,
              tag: "syntax occurrence",
            });
          }
          ts.forEachChild(n, visit);
        }
        visit(doc);
      }
    }
  } finally {
    server.dispose();
  }
  if (!req.line && hits.length < 100)
    try {
      const result = await syntax(
        files.filter((f) => /\.(go|py)$/.test(f.path)),
        req.query,
        req.kind === "references",
      );
      hits.push(...result.hits);
      partial ||= result.partial;
    } catch {
      partial = true;
    }
  return { hits, partial };
}

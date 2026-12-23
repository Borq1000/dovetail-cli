import ts from "typescript";
import { createRequire } from "node:module";
import type { Source, Hit } from "./search.js";
import type { Work } from "./index.js";
const compiler = /\.[cm]?[jt]sx?$/i;
const settings: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowJs: true,
  jsx: ts.JsxEmit.Preserve,
  noLib: true,
  types: [],
  allowImportingTsExtensions: true,
};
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
function targetAt(file: ts.SourceFile, pos: Point, expected?: string) {
  const starts = file.getLineStarts();
  if (
    !Number.isSafeInteger(pos?.line) ||
    !Number.isSafeInteger(pos?.character) ||
    pos.line < 0 ||
    pos.line >= starts.length ||
    pos.character < 0
  )
    throw Error("Invalid LSP position");
  const start = starts[pos.line],
    offset = start + pos.character;
  if (offset > file.getLineEndOfPosition(start))
    throw Error("Invalid LSP position");
  // The compiler also accepts the space just after a name and can search
  // arbitrary string literals. Require a cursor inside an actual token.
  let node: ts.Node = file;
  while (true) {
    const child: ts.Node | undefined = ts.forEachChild(node, (n) =>
      n.pos <= offset && offset < n.end ? n : undefined,
    );
    if (!child) break;
    node = child;
  }
  const valid =
    (ts.isIdentifier(node) ||
      ts.isPrivateIdentifier(node) ||
      node.kind === ts.SyntaxKind.ThisKeyword ||
      node.kind === ts.SyntaxKind.SuperKeyword) &&
    node.getStart(file) <= offset;
  if (
    expected &&
    (!valid ||
      offset !== node.getStart(file) ||
      expected !== node.getText(file))
  )
    throw Error("Stale location");
  return valid ? node : undefined;
}

function spanKey({ fileName, textSpan }: ts.DocumentSpan) {
  return fileName + ":" + textSpan.start + ":" + textSpan.length;
}
// Closed virtual workspace. Never instantiate ts.sys, discover tsconfig plugins,
// read node_modules, or follow references outside the inspected snapshot.
export class SnapshotServer {
  partial = false;
  private service: ts.LanguageService;
  private documents = new Map<string, Source>();
  private ready = false;
  constructor(sources: Source[]) {
    for (const file of sources)
      if (compiler.test(file.path))
        this.documents.set(prefix + file.path, file);
    const host: ts.LanguageServiceHost = {
      getCompilationSettings: () => settings,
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
    const doc =
      method === "workspace/symbol"
        ? undefined
        : [...this.documents.keys()].find(
            (f) => uri(f.slice(prefix.length)) === p?.textDocument?.uri,
          );
    if (method !== "workspace/symbol" && !doc)
      throw Error("Unknown LSP document");
    const program = this.service.getProgram();
    if (!program) return success([]);
    if (
      method === "workspace/symbol" ||
      method === "textDocument/documentSymbol"
    ) {
      const symbols: unknown[] = [];
      for (const file of program.getSourceFiles()) {
        if (!this.documents.has(file.fileName)) continue;
        if (doc && doc !== file.fileName) continue;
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
    if (
      method !== "textDocument/references" &&
      method !== "textDocument/definition"
    )
      throw Error("Unknown LSP method");
    const file = doc && program.getSourceFile(doc);
    if (!file) throw Error("Unknown LSP document");
    const target = targetAt(file, p.position, p.query);
    if (!target) return success([]);
    const checker = program.getTypeChecker();
    const symbol = checker.getSymbolAtLocation(target);
    if (!symbol) this.partial = true;
    const origin =
      symbol && symbol.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(symbol)
        : symbol;
    if (origin !== symbol && !origin?.declarations?.length) {
      // The service can fall back to an import statement for a missing module.
      this.partial = true;
      if (method === "textDocument/definition") return success([]);
    }
    const locations: Loc[] = [];
    const seen = new Set<string>();
    const add = (r: ts.DocumentSpan) => {
      const source =
        this.documents.has(r.fileName) && program.getSourceFile(r.fileName);
      if (!source) return;
      const key = spanKey(r);
      if (!seen.has(key)) {
        seen.add(key);
        locations.push(location(source, r.textSpan));
      }
    };
    if (method === "textDocument/definition") {
      for (const def of this.service.getDefinitionAtPosition(
        file.fileName,
        target.getStart(),
      ) ?? []) {
        if (!def.unverified) add(def);
        if (locations.length > 100) break;
      }
    } else {
      // Querying an alias directly can return only its local uses.
      const originalName =
        origin !== symbol
          ? ts.getNameOfDeclaration(origin?.declarations?.[0])
          : undefined;
      const at =
        originalName && ts.isIdentifier(originalName) ? originalName : target;
      const groups =
        this.service.findReferences(
          at.getSourceFile().fileName,
          at.getStart(),
        ) ?? [];
      const usagesOnly = p.context?.includeDeclaration === false;
      if (usagesOnly) {
        // isDefinition is optional at a use site, and group.definition only
        // identifies the first signature of an overloaded function.
        for (const group of groups) seen.add(spanKey(group.definition));
        for (const decl of origin?.declarations ?? []) {
          const name = ts.getNameOfDeclaration(decl);
          if (name)
            seen.add(
              spanKey({
                fileName: name.getSourceFile().fileName,
                textSpan: { start: name.getStart(), length: name.getWidth() },
              }),
            );
        }
      }
      for (const group of groups) {
        for (const ref of group.references) {
          if (usagesOnly && ref.isDefinition) continue;
          add(ref);
          if (locations.length > 100) return success(locations);
        }
      }
    }
    return success(locations);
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
const maxDocuments = 1500;

// For a capped project, prefer the requested document, its dependencies and
// their consumers (including renamed exports). Only resolve inside this map.
function selectDocuments(req: Work, docs: Source[]) {
  if (docs.length <= maxDocuments) return docs;
  const selected = new Set<Source>();
  if (req.line) {
    const files = new Map(docs.map((f) => [prefix + f.path, f]));
    const root = files.get(prefix + req.path);
    if (!root) throw Error("Unknown LSP document");
    selected.add(root);
    const host: ts.ModuleResolutionHost = {
      fileExists: (name) => files.has(name),
      readFile: () => undefined,
    };
    const neighbors = new Map<Source, Source[]>();
    function connect(a: Source, b: Source) {
      const links = neighbors.get(a);
      if (links) links.push(b);
      else neighbors.set(a, [b]);
    }
    let remaining = 16384;
    for (const file of selectedFirst(root, docs)) {
      if (!/\b(import|export|require)\b/.test(file.text)) continue;
      const imports = ts.preProcessFile(file.text, true, true).importedFiles;
      for (const { fileName } of imports) {
        if (!fileName.startsWith(".") || fileName.length > 2048) continue;
        const path = ts.resolveModuleName(
          fileName,
          prefix + file.path,
          settings,
          host,
        ).resolvedModule?.resolvedFileName;
        const dep = path && files.get(path);
        if (dep) {
          connect(file, dep);
          connect(dep, file);
        }
        if (--remaining === 0) break;
      }
      if (!remaining) break;
    }
    for (const file of selected) {
      for (const neighbor of neighbors.get(file) ?? []) {
        selected.add(neighbor);
        if (selected.size === maxDocuments) return [...selected];
      }
    }
  }
  const query = req.query.toLowerCase();
  for (const file of docs) {
    if (!query || file.text.toLowerCase().includes(query)) selected.add(file);
    if (selected.size === maxDocuments) return [...selected];
  }
  for (const file of docs) {
    selected.add(file);
    if (selected.size === maxDocuments) break;
  }
  return [...selected];
}
function* selectedFirst(root: Source, docs: Source[]) {
  yield root;
  for (const doc of docs) if (doc !== root) yield doc;
}

export async function lookup(req: Work, snapshot: Source[]) {
  const positioned = req.line !== undefined || req.column !== undefined;
  if (
    positioned &&
    (!(req.line && req.column) ||
      (req.kind !== "definition" && req.kind !== "references") ||
      !compiler.test(req.path))
  )
    throw Error("Position requires JS or TS, line and column");
  if (!positioned && req.kind === "definition")
    throw Error("Definition requires a position");
  const docs = snapshot
    .filter(
      (f) =>
        !f.unsupportedPositions &&
        (compiler.test(f.path) || (!positioned && /\.(go|py)$/.test(f.path))),
    )
    .map((f) => (f.code === undefined ? f : { ...f, text: f.code }));
  const files = selectDocuments(req, docs);
  let hits: Hit[] = [],
    partial =
      docs.length > files.length ||
      snapshot.some(
        (f) =>
          f.unsupportedPositions ||
          /\.(?:rs|java|cpp|c|h|rb|kt|php|swift|cs|scala|sh|vue|svelte)$/.test(
            f.path,
          ),
      );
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
          query: req.query,
          context: { includeDeclaration: true },
        },
      ) as Loc[];
      hits = result.map((l) => hit(l, "TS language service"));
      partial ||= server.partial;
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
  if (!req.line && hits.length <= 100)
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
  return { hits, partial: partial || hits.length > 100 };
}

import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { Language, Parser, type Node as SyntaxNode, type Tree } from 'web-tree-sitter'
import { redactSensitiveText } from './security.js'

const require = createRequire(import.meta.url)

export type AstSymbolKind =
  | 'function'
  | 'method'
  | 'class'
  | 'struct'
  | 'interface'
  | 'type'
  | 'enum'
  | 'trait'
  | 'module'
  | 'variable'
  | 'service'
  | 'rpc'

export interface AstSymbol {
  name: string
  kind: AstSymbolKind
  startLine: number
  endLine: number
  signature: string
  containerName?: string
  exported?: boolean
}

export interface FileOutlineResult {
  language: string
  parserEngine: 'tree-sitter' | 'fallback'
  totalLines: number
  symbols: AstSymbol[]
}

export interface ExtractedCodeBlock {
  startLine: number
  endLine: number
  code: string
  symbolName: string | null
  symbolKind: AstSymbolKind | null
  parserEngine: 'tree-sitter' | 'fallback'
}

export interface ExtractedEndpointItem {
  endpoint: string
  method: string
  line: number
  role: 'server' | 'client' | 'rpc' | 'ref'
  framework?: string
}

const AST_MAX_SOURCE_BYTES = 512 * 1024
const AST_CACHE_MAX_ENTRIES = 500

let wasmsOutDirCache: string | null | undefined
let parserInitPromise: Promise<boolean> | null = null
const loadedLanguages = new Map<string, Promise<Language | null>>()
const fileSymbolsCache = new Map<string, FileOutlineResult>()
const fileEndpointsCache = new Map<string, ExtractedEndpointItem[]>()

function setBoundedCache<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.has(key)) {
    cache.delete(key)
  } else if (cache.size >= AST_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  cache.set(key, value)
}

/**
 * 清空文件级 AST 解析缓存
 */
export function clearAstCache(): void {
  fileSymbolsCache.clear()
  fileEndpointsCache.clear()
}

function getWasmsOutDir(): string | null {
  if (wasmsOutDirCache !== undefined) {
    return wasmsOutDirCache
  }
  try {
    const pkgJsonPath = require.resolve('tree-sitter-wasms/package.json')
    const candidate = path.join(path.dirname(pkgJsonPath), 'out')
    wasmsOutDirCache = fs.existsSync(candidate) ? candidate : null
  } catch {
    wasmsOutDirCache = null
  }
  return wasmsOutDirCache
}

/**
 * 动态返回本机 tree-sitter-wasms 可用的 AST 语言列表
 */
export function getSupportedAstLanguages(): string[] {
  const outDir = getWasmsOutDir()
  if (!outDir) return []
  try {
    return fs
      .readdirSync(outDir)
      .filter((f) => f.startsWith('tree-sitter-') && f.endsWith('.wasm'))
      .map((f) => f.slice('tree-sitter-'.length, -'.wasm'.length))
      .sort()
  } catch {
    return []
  }
}

/**
 * 根据文件路径（扩展名或特殊文件名）检测源码语言标识
 */
export function detectLanguageByPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const baseName = path.posix.basename(normalized).toLowerCase()

  if (baseName === 'dockerfile' || baseName.startsWith('dockerfile.')) return 'dockerfile'
  if (baseName === 'makefile' || baseName === 'gnumakefile') return 'makefile'
  if (baseName === 'cmakelists.txt') return 'cmake'

  const ext = path.posix.extname(baseName)
  switch (ext) {
    case '.ts':
    case '.mts':
    case '.cts':
      return 'typescript'
    case '.tsx':
      return 'tsx'
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'javascript'
    case '.jsx':
      return 'jsx'
    case '.vue':
      return 'vue'
    case '.svelte':
      return 'svelte'
    case '.astro':
      return 'astro'
    case '.py':
    case '.pyi':
      return 'python'
    case '.go':
      return 'go'
    case '.java':
      return 'java'
    case '.kt':
    case '.kts':
      return 'kotlin'
    case '.rs':
      return 'rust'
    case '.cs':
      return 'csharp'
    case '.php':
      return 'php'
    case '.rb':
    case '.rake':
      return 'ruby'
    case '.c':
    case '.h':
      return 'c'
    case '.cpp':
    case '.cc':
    case '.cxx':
    case '.hpp':
    case '.hxx':
      return 'cpp'
    case '.swift':
      return 'swift'
    case '.scala':
    case '.sc':
      return 'scala'
    case '.dart':
      return 'dart'
    case '.ex':
    case '.exs':
      return 'elixir'
    case '.lua':
      return 'lua'
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'bash'
    case '.sql':
      return 'sql'
    case '.graphql':
    case '.gql':
      return 'graphql'
    case '.proto':
      return 'proto'
    case '.thrift':
      return 'thrift'
    case '.prisma':
      return 'prisma'
    case '.json':
    case '.jsonc':
      return 'json'
    case '.yaml':
    case '.yml':
      return 'yaml'
    case '.toml':
      return 'toml'
    case '.css':
    case '.scss':
    case '.less':
      return 'css'
    case '.html':
    case '.htm':
      return 'html'
    case '.md':
    case '.mdx':
      return 'markdown'
    case '.zig':
      return 'zig'
    case '.sol':
      return 'solidity'
    default:
      return 'plaintext'
  }
}

function mapLanguageToWasmName(language: string): string | null {
  switch (language) {
    case 'typescript':
      return 'typescript'
    case 'tsx':
      return 'tsx'
    case 'javascript':
    case 'jsx':
      return 'javascript'
    case 'python':
      return 'python'
    case 'go':
      return 'go'
    case 'java':
      return 'java'
    case 'kotlin':
      return 'kotlin'
    case 'rust':
      return 'rust'
    case 'csharp':
      return 'c_sharp'
    case 'php':
      return 'php'
    case 'ruby':
      return 'ruby'
    case 'c':
      return 'c'
    case 'cpp':
      return 'cpp'
    case 'swift':
      return 'swift'
    case 'scala':
      return 'scala'
    case 'dart':
      return 'dart'
    case 'elixir':
      return 'elixir'
    case 'lua':
      return 'lua'
    case 'bash':
      return 'bash'
    case 'json':
      return 'json'
    case 'yaml':
      return 'yaml'
    case 'toml':
      return 'toml'
    case 'css':
      return 'css'
    case 'html':
      return 'html'
    case 'zig':
      return 'zig'
    case 'solidity':
      return 'solidity'
    default:
      return null
  }
}

async function initParserRuntime(): Promise<boolean> {
  if (!parserInitPromise) {
    parserInitPromise = Parser.init()
      .then(() => true)
      .catch(() => false)
  }
  return parserInitPromise
}

async function loadLanguageGrammar(wasmName: string): Promise<Language | null> {
  const cached = loadedLanguages.get(wasmName)
  if (cached) return cached

  const promise = (async (): Promise<Language | null> => {
    const ok = await initParserRuntime()
    if (!ok) return null
    const outDir = getWasmsOutDir()
    if (!outDir) return null
    const wasmPath = path.join(outDir, `tree-sitter-${wasmName}.wasm`)
    if (!fs.existsSync(wasmPath)) return null
    try {
      return await Language.load(wasmPath)
    } catch {
      return null
    }
  })()

  loadedLanguages.set(wasmName, promise)
  return promise
}

interface PreparedParseUnit {
  language: string
  parseLanguage: string
  sourceToParse: string
  lineOffset: number
}

/**
 * 针对 Vue / Svelte / Astro 提取全部 <script> 块转交给 TS/JS AST 解析，并记录各自的行号偏移
 */
function prepareParseUnits(filePath: string, source: string): PreparedParseUnit[] {
  const language = detectLanguageByPath(filePath)
  if (language === 'vue' || language === 'svelte' || language === 'astro') {
    const scriptMatches = Array.from(
      source.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi),
    )
    if (scriptMatches.length > 0) {
      return scriptMatches.map((chosen) => {
        const attrs = chosen[1] ?? ''
        const body = chosen[2] ?? ''
        const startIndex = (chosen.index ?? 0) + chosen[0].indexOf('>') + 1
        const lineOffset = source.slice(0, startIndex).split(/\r?\n/).length - 1
        const isTsx = /lang\s*=\s*["']tsx["']/i.test(attrs)
        const isTs =
          /lang\s*=\s*["']ts["']/i.test(attrs) || /lang\s*=\s*["']typescript["']/i.test(attrs)
        return {
          language,
          parseLanguage: isTsx ? 'tsx' : isTs ? 'typescript' : 'javascript',
          sourceToParse: body,
          lineOffset,
        }
      })
    }
  }
  return [
    {
      language,
      parseLanguage: language,
      sourceToParse: source,
      lineOffset: 0,
    },
  ]
}

async function parsePreparedUnit<T>(
  unit: PreparedParseUnit,
  sourceLines: string[],
  fn: (ctx: {
    tree: Tree
    unit: PreparedParseUnit
    sourceLines: string[]
  }) => T,
): Promise<{ ok: true; value: T } | { ok: false }> {
  if (Buffer.byteLength(unit.sourceToParse, 'utf8') > AST_MAX_SOURCE_BYTES) {
    return { ok: false }
  }
  const wasmName = mapLanguageToWasmName(unit.parseLanguage)
  if (!wasmName) {
    return { ok: false }
  }
  const grammar = await loadLanguageGrammar(wasmName)
  if (!grammar) {
    return { ok: false }
  }

  let parser: Parser | null = null
  let tree: Tree | null = null
  try {
    parser = new Parser()
    parser.setLanguage(grammar)
    tree = parser.parse(unit.sourceToParse)
    if (!tree) {
      return { ok: false }
    }
    return {
      ok: true,
      value: fn({ tree, unit, sourceLines }),
    }
  } catch {
    return { ok: false }
  } finally {
    try {
      tree?.delete()
    } catch {
      // 忽略清理异常
    }
    try {
      parser?.delete()
    } catch {
      // 忽略清理异常
    }
  }
}

async function withParsedTrees<T>(
  filePath: string,
  source: string,
  fn: (ctx: {
    tree: Tree
    unit: PreparedParseUnit
    sourceLines: string[]
  }) => T,
): Promise<{
  language: string
  sourceLines: string[]
  results: Array<{ unit: PreparedParseUnit; value: T }>
}> {
  const units = prepareParseUnits(filePath, source)
  const sourceLines = source.split(/\r?\n/)
  const results: Array<{ unit: PreparedParseUnit; value: T }> = []

  for (const unit of units) {
    const res = await parsePreparedUnit(unit, sourceLines, fn)
    if (res.ok) {
      results.push({ unit, value: res.value })
    }
  }

  return {
    language: units[0]?.language ?? detectLanguageByPath(filePath),
    sourceLines,
    results,
  }
}

function makeSignature(lineText: string | undefined): string {
  const redacted = redactSensitiveText(lineText ?? '').text
  const cleaned = redacted.trim().replace(/\s+/g, ' ')
  return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned
}

function findFirstChildByType(node: SyntaxNode, types: string[]): SyntaxNode | null {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child && types.includes(child.type)) {
      return child
    }
  }
  return null
}

function isExportedAncestor(node: SyntaxNode): boolean {
  let curr: SyntaxNode | null = node.parent
  while (curr) {
    if (curr.type === 'export_statement' || curr.type === 'export_clause') {
      return true
    }
    if (curr.type === 'program' || curr.type === 'statement_block') {
      break
    }
    curr = curr.parent
  }
  return false
}

function findEnclosingClassOrImplName(node: SyntaxNode): string | undefined {
  let curr: SyntaxNode | null = node.parent
  while (curr) {
    if (
      curr.type === 'class_declaration' ||
      curr.type === 'abstract_class_declaration' ||
      curr.type === 'class_definition' ||
      curr.type === 'class' ||
      curr.type === 'interface_declaration' ||
      curr.type === 'struct_declaration' ||
      curr.type === 'record_declaration' ||
      curr.type === 'object_declaration' ||
      curr.type === 'trait_declaration' ||
      curr.type === 'module'
    ) {
      const nameNode =
        curr.childForFieldName('name') ??
        findFirstChildByType(curr, ['type_identifier', 'simple_identifier', 'identifier', 'constant', 'name'])
      if (nameNode?.text) return nameNode.text
    }
    if (curr.type === 'impl_item') {
      const typeNode =
        curr.childForFieldName('type') ??
        findFirstChildByType(curr, ['type_identifier', 'generic_type', 'scoped_type_identifier'])
      if (typeNode?.text) return typeNode.text.replace(/<.*>$/, '')
    }
    curr = curr.parent
  }
  return undefined
}

function collectTreeSitterSymbols(
  root: SyntaxNode,
  parseLanguage: string,
  lineOffset: number,
  sourceLines: string[],
): AstSymbol[] {
  const symbols: AstSymbol[] = []
  const seen = new Set<string>()

  const pushSymbol = (
    name: string | undefined,
    kind: AstSymbolKind,
    startRowZero: number,
    endRowZero: number,
    extra?: { containerName?: string; exported?: boolean; sigRowZero?: number },
  ) => {
    const cleanName = name?.trim()
    if (!cleanName) return
    const startLine = startRowZero + 1 + lineOffset
    const endLine = endRowZero + 1 + lineOffset
    const sigIdx = Math.max(0, Math.min(sourceLines.length - 1, (extra?.sigRowZero ?? startRowZero) + lineOffset))
    const key = `${kind}::${extra?.containerName ?? ''}::${cleanName}::${startLine}`
    if (seen.has(key)) return
    seen.add(key)
    symbols.push({
      name: cleanName,
      kind,
      startLine,
      endLine,
      signature: makeSignature(sourceLines[sigIdx]),
      ...(extra?.containerName ? { containerName: extra.containerName } : {}),
      ...(extra?.exported ? { exported: true } : {}),
    })
  }

  const getPrecedingRustAttrStartRow = (node: SyntaxNode): number => {
    let startRow = node.startPosition.row
    let prev = node.previousNamedSibling
    while (prev && prev.type === 'attribute_item') {
      startRow = prev.startPosition.row
      prev = prev.previousNamedSibling
    }
    return startRow
  }

  const visit = (node: SyntaxNode) => {
    const t = node.type

    // --- TypeScript / JavaScript / TSX ---
    if (
      parseLanguage === 'typescript' ||
      parseLanguage === 'tsx' ||
      parseLanguage === 'javascript' ||
      parseLanguage === 'jsx'
    ) {
      if (t === 'function_declaration' || t === 'generator_function_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'function', node.startPosition.row, node.endPosition.row, {
          exported: isExportedAncestor(node),
        })
      } else if (t === 'class_declaration' || t === 'abstract_class_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'class', node.startPosition.row, node.endPosition.row, {
          exported: isExportedAncestor(node),
        })
      } else if (t === 'method_definition') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'method', node.startPosition.row, node.endPosition.row, {
          containerName: findEnclosingClassOrImplName(node),
        })
      } else if (t === 'interface_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'interface', node.startPosition.row, node.endPosition.row, {
          exported: isExportedAncestor(node),
        })
      } else if (t === 'type_alias_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'type', node.startPosition.row, node.endPosition.row, {
          exported: isExportedAncestor(node),
        })
      } else if (t === 'enum_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'enum', node.startPosition.row, node.endPosition.row, {
          exported: isExportedAncestor(node),
        })
      } else if (t === 'lexical_declaration' || t === 'variable_declaration') {
        const topLevel =
          node.parent?.type === 'program' || node.parent?.type === 'export_statement'
        if (topLevel) {
          const exported = isExportedAncestor(node)
          for (let i = 0; i < node.namedChildCount; i++) {
            const decl = node.namedChild(i)
            if (!decl || decl.type !== 'variable_declarator') continue
            const nameNode = decl.childForFieldName('name')
            const valNode = decl.childForFieldName('value')
            if (!nameNode || !valNode) continue
            const isFn =
              valNode.type === 'arrow_function' ||
              valNode.type === 'function_expression' ||
              valNode.type === 'function' ||
              (valNode.type === 'call_expression' &&
                /defineEventHandler|createRouter|defineStore/.test(
                  valNode.childForFieldName('function')?.text ?? '',
                ))
            if (isFn) {
              pushSymbol(nameNode.text, 'function', node.startPosition.row, node.endPosition.row, {
                exported,
              })
            } else if (exported) {
              pushSymbol(nameNode.text, 'variable', node.startPosition.row, node.endPosition.row, {
                exported: true,
              })
            }
          }
        }
      }
    }

    // --- Python ---
    else if (parseLanguage === 'python') {
      if (t === 'decorated_definition') {
        const defNode = node.childForFieldName('definition')
        if (defNode) {
          const nameNode = defNode.childForFieldName('name')
          const kind: AstSymbolKind =
            defNode.type === 'class_definition'
              ? 'class'
              : findEnclosingClassOrImplName(node)
                ? 'method'
                : 'function'
          pushSymbol(nameNode?.text, kind, node.startPosition.row, node.endPosition.row, {
            containerName: kind === 'method' ? findEnclosingClassOrImplName(node) : undefined,
            sigRowZero: defNode.startPosition.row,
          })
          // 继续遍历 class 内部方法，跳过直接重复访问 defNode
          if (defNode.type === 'class_definition') {
            const body = defNode.childForFieldName('body')
            if (body) visit(body)
          }
          return
        }
      } else if (t === 'function_definition') {
        const nameNode = node.childForFieldName('name')
        const containerName = findEnclosingClassOrImplName(node)
        pushSymbol(
          nameNode?.text,
          containerName ? 'method' : 'function',
          node.startPosition.row,
          node.endPosition.row,
          { containerName },
        )
      } else if (t === 'class_definition') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'class', node.startPosition.row, node.endPosition.row)
      }
    }

    // --- Go ---
    else if (parseLanguage === 'go') {
      if (t === 'function_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'function', node.startPosition.row, node.endPosition.row, {
          exported: Boolean(nameNode?.text && /^[A-Z]/.test(nameNode.text)),
        })
      } else if (t === 'method_declaration') {
        const nameNode = node.childForFieldName('name')
        const recvNode = node.childForFieldName('receiver')
        let recvType: string | undefined
        if (recvNode) {
          const typeId = recvNode.descendantsOfType(['type_identifier'])[0]
          recvType = typeId?.text
        }
        pushSymbol(nameNode?.text, 'method', node.startPosition.row, node.endPosition.row, {
          containerName: recvType,
          exported: Boolean(nameNode?.text && /^[A-Z]/.test(nameNode.text)),
        })
      } else if (t === 'type_spec') {
        const nameNode = node.childForFieldName('name')
        const typeNode = node.childForFieldName('type')
        const kind: AstSymbolKind =
          typeNode?.type === 'struct_type'
            ? 'struct'
            : typeNode?.type === 'interface_type'
              ? 'interface'
              : 'type'
        const declRow =
          node.parent?.type === 'type_declaration' && node.parent.namedChildCount === 1
            ? node.parent.startPosition.row
            : node.startPosition.row
        const endRow =
          node.parent?.type === 'type_declaration' && node.parent.namedChildCount === 1
            ? node.parent.endPosition.row
            : node.endPosition.row
        pushSymbol(nameNode?.text, kind, declRow, endRow, {
          sigRowZero: node.startPosition.row,
          exported: Boolean(nameNode?.text && /^[A-Z]/.test(nameNode.text)),
        })
      }
    }

    // --- Java ---
    else if (parseLanguage === 'java') {
      if (t === 'class_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'class', node.startPosition.row, node.endPosition.row)
      } else if (t === 'interface_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'interface', node.startPosition.row, node.endPosition.row)
      } else if (t === 'record_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'struct', node.startPosition.row, node.endPosition.row)
      } else if (t === 'enum_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'enum', node.startPosition.row, node.endPosition.row)
      } else if (t === 'method_declaration' || t === 'constructor_declaration') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'method', node.startPosition.row, node.endPosition.row, {
          containerName: findEnclosingClassOrImplName(node),
        })
      }
    }

    // --- Kotlin ---
    else if (parseLanguage === 'kotlin') {
      if (t === 'class_declaration' || t === 'object_declaration') {
        const nameNode = findFirstChildByType(node, ['type_identifier', 'simple_identifier'])
        const kind: AstSymbolKind = /\binterface\b/.test(node.text.slice(0, 40))
          ? 'interface'
          : /\benum\b/.test(node.text.slice(0, 40))
            ? 'enum'
            : 'class'
        pushSymbol(nameNode?.text, kind, node.startPosition.row, node.endPosition.row)
      } else if (t === 'function_declaration') {
        const nameNode = findFirstChildByType(node, ['simple_identifier'])
        const containerName = findEnclosingClassOrImplName(node)
        pushSymbol(
          nameNode?.text,
          containerName ? 'method' : 'function',
          node.startPosition.row,
          node.endPosition.row,
          { containerName },
        )
      } else if (t === 'type_alias') {
        const nameNode = findFirstChildByType(node, ['type_identifier', 'simple_identifier'])
        pushSymbol(nameNode?.text, 'type', node.startPosition.row, node.endPosition.row)
      }
    }

    // --- Rust ---
    else if (parseLanguage === 'rust') {
      if (t === 'function_item') {
        const nameNode = node.childForFieldName('name')
        const containerName = findEnclosingClassOrImplName(node)
        const startRow = getPrecedingRustAttrStartRow(node)
        pushSymbol(
          nameNode?.text,
          containerName ? 'method' : 'function',
          startRow,
          node.endPosition.row,
          { containerName, sigRowZero: node.startPosition.row },
        )
      } else if (t === 'struct_item') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'struct', getPrecedingRustAttrStartRow(node), node.endPosition.row, {
          sigRowZero: node.startPosition.row,
        })
      } else if (t === 'enum_item') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'enum', getPrecedingRustAttrStartRow(node), node.endPosition.row, {
          sigRowZero: node.startPosition.row,
        })
      } else if (t === 'trait_item') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'trait', getPrecedingRustAttrStartRow(node), node.endPosition.row, {
          sigRowZero: node.startPosition.row,
        })
      } else if (t === 'type_item') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'type', node.startPosition.row, node.endPosition.row)
      } else if (t === 'mod_item') {
        const nameNode = node.childForFieldName('name')
        pushSymbol(nameNode?.text, 'module', node.startPosition.row, node.endPosition.row)
      }
    }

    // --- C# ---
    else if (parseLanguage === 'csharp') {
      if (t === 'class_declaration') {
        pushSymbol(node.childForFieldName('name')?.text, 'class', node.startPosition.row, node.endPosition.row)
      } else if (t === 'struct_declaration' || t === 'record_declaration') {
        pushSymbol(node.childForFieldName('name')?.text, 'struct', node.startPosition.row, node.endPosition.row)
      } else if (t === 'interface_declaration') {
        pushSymbol(node.childForFieldName('name')?.text, 'interface', node.startPosition.row, node.endPosition.row)
      } else if (t === 'enum_declaration') {
        pushSymbol(node.childForFieldName('name')?.text, 'enum', node.startPosition.row, node.endPosition.row)
      } else if (t === 'method_declaration') {
        pushSymbol(node.childForFieldName('name')?.text, 'method', node.startPosition.row, node.endPosition.row, {
          containerName: findEnclosingClassOrImplName(node),
        })
      }
    }

    // --- PHP ---
    else if (parseLanguage === 'php') {
      if (t === 'class_declaration') {
        pushSymbol(node.childForFieldName('name')?.text, 'class', node.startPosition.row, node.endPosition.row)
      } else if (t === 'interface_declaration') {
        pushSymbol(node.childForFieldName('name')?.text, 'interface', node.startPosition.row, node.endPosition.row)
      } else if (t === 'trait_declaration') {
        pushSymbol(node.childForFieldName('name')?.text, 'trait', node.startPosition.row, node.endPosition.row)
      } else if (t === 'enum_declaration') {
        pushSymbol(node.childForFieldName('name')?.text, 'enum', node.startPosition.row, node.endPosition.row)
      } else if (t === 'function_definition') {
        pushSymbol(node.childForFieldName('name')?.text, 'function', node.startPosition.row, node.endPosition.row)
      } else if (t === 'method_declaration') {
        pushSymbol(node.childForFieldName('name')?.text, 'method', node.startPosition.row, node.endPosition.row, {
          containerName: findEnclosingClassOrImplName(node),
        })
      }
    }

    // --- Ruby ---
    else if (parseLanguage === 'ruby') {
      if (t === 'class') {
        pushSymbol(node.childForFieldName('name')?.text, 'class', node.startPosition.row, node.endPosition.row)
      } else if (t === 'module') {
        pushSymbol(node.childForFieldName('name')?.text, 'module', node.startPosition.row, node.endPosition.row)
      } else if (t === 'method' || t === 'singleton_method') {
        const containerName = findEnclosingClassOrImplName(node)
        pushSymbol(
          node.childForFieldName('name')?.text,
          containerName ? 'method' : 'function',
          node.startPosition.row,
          node.endPosition.row,
          { containerName },
        )
      }
    }

    // --- C / C++ / Swift / Scala / Dart / Lua / Zig / Solidity 等通用节点匹配 ---
    else {
      if (
        t === 'function_definition' ||
        t === 'function_declaration' ||
        t === 'function_signature' ||
        t === 'function_item'
      ) {
        const nameNode =
          node.childForFieldName('name') ??
          findFirstChildByType(node, ['identifier', 'simple_identifier', 'field_identifier'])
        pushSymbol(nameNode?.text, 'function', node.startPosition.row, node.endPosition.row)
      } else if (t === 'class_specifier' || t === 'class_declaration' || t === 'class_definition') {
        const nameNode =
          node.childForFieldName('name') ??
          findFirstChildByType(node, ['type_identifier', 'identifier', 'simple_identifier'])
        pushSymbol(nameNode?.text, 'class', node.startPosition.row, node.endPosition.row)
      } else if (t === 'struct_specifier' || t === 'struct_declaration' || t === 'struct_definition') {
        const nameNode =
          node.childForFieldName('name') ??
          findFirstChildByType(node, ['type_identifier', 'identifier'])
        pushSymbol(nameNode?.text, 'struct', node.startPosition.row, node.endPosition.row)
      } else if (t === 'protocol_declaration' || t === 'trait_definition' || t === 'interface_declaration') {
        const nameNode =
          node.childForFieldName('name') ??
          findFirstChildByType(node, ['type_identifier', 'identifier'])
        pushSymbol(nameNode?.text, 'interface', node.startPosition.row, node.endPosition.row)
      } else if (t === 'enum_specifier' || t === 'enum_declaration') {
        const nameNode =
          node.childForFieldName('name') ??
          findFirstChildByType(node, ['type_identifier', 'identifier'])
        pushSymbol(nameNode?.text, 'enum', node.startPosition.row, node.endPosition.row)
      }
    }

    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i)
      if (child) visit(child)
    }
  }

  visit(root)
  return symbols.sort((a, b) => a.startLine - b.startLine)
}

function extractFallbackSymbols(filePath: string, source: string): FileOutlineResult {
  const language = detectLanguageByPath(filePath)
  const lines = source.split(/\r?\n/)
  const symbols: AstSymbol[] = []

  const findBraceEnd = (startIdx: number): number => {
    let depth = 0
    let sawOpen = false
    for (let i = startIdx; i < Math.min(lines.length, startIdx + 120); i++) {
      for (const ch of lines[i]) {
        if (ch === '{') {
          depth += 1
          sawOpen = true
        } else if (ch === '}') {
          depth -= 1
        }
      }
      if (sawOpen && depth <= 0) return i + 1
    }
    return Math.min(lines.length, startIdx + 1)
  }

  if (language === 'proto') {
    let currentService: string | undefined
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const svc = line.match(/^\s*service\s+([A-Za-z_][A-Za-z0-9_]*)\b/)
      if (svc) {
        currentService = svc[1]
        symbols.push({
          name: svc[1],
          kind: 'service',
          startLine: i + 1,
          endLine: findBraceEnd(i),
          signature: makeSignature(line),
        })
        continue
      }
      const rpc = line.match(/^\s*rpc\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
      if (rpc) {
        symbols.push({
          name: rpc[1],
          kind: 'rpc',
          startLine: i + 1,
          endLine: i + 1,
          signature: makeSignature(line),
          ...(currentService ? { containerName: currentService } : {}),
        })
        continue
      }
      const msg = line.match(/^\s*(message|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/)
      if (msg) {
        symbols.push({
          name: msg[2],
          kind: msg[1] === 'enum' ? 'enum' : 'struct',
          startLine: i + 1,
          endLine: findBraceEnd(i),
          signature: makeSignature(line),
        })
      }
    }
    return { language, parserEngine: 'fallback', totalLines: lines.length, symbols }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const m = line.match(
      /^\s*(?:export\s+)?(?:public\s+|private\s+|protected\s+|pub\s+)?(?:async\s+)?(function|def|fn|func|class|struct|interface|type|enum|trait|model)\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
    )
    if (!m) continue
    const rawKind = m[1]
    const kindMap: Record<string, AstSymbolKind> = {
      function: 'function',
      def: 'function',
      fn: 'function',
      func: 'function',
      class: 'class',
      struct: 'struct',
      interface: 'interface',
      type: 'type',
      enum: 'enum',
      trait: 'trait',
      model: 'struct',
    }
    symbols.push({
      name: m[2],
      kind: kindMap[rawKind] ?? 'function',
      startLine: i + 1,
      endLine: line.includes('{') ? findBraceEnd(i) : i + 1,
      signature: makeSignature(line),
    })
  }

  return { language, parserEngine: 'fallback', totalLines: lines.length, symbols }
}

/**
 * 提取任意语言源码文件的符号大纲（优先 Tree-sitter AST，大文件或无 grammar 时自动降级）
 */
export async function extractFileSymbols(
  filePath: string,
  source: string,
  cacheKey?: string,
): Promise<FileOutlineResult> {
  if (cacheKey) {
    const cached = fileSymbolsCache.get(cacheKey)
    if (cached) return cached
  }

  const parsed = await withParsedTrees(filePath, source, ({ tree, unit, sourceLines }) =>
    collectTreeSitterSymbols(tree.rootNode, unit.parseLanguage, unit.lineOffset, sourceLines),
  )

  let result: FileOutlineResult
  if (parsed.results.length > 0) {
    const merged: AstSymbol[] = []
    const seen = new Set<string>()
    for (const item of parsed.results) {
      for (const sym of item.value) {
        const key = `${sym.kind}::${sym.containerName ?? ''}::${sym.name}::${sym.startLine}`
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(sym)
      }
    }
    merged.sort((a, b) => a.startLine - b.startLine)
    result = {
      language: parsed.language,
      parserEngine: 'tree-sitter',
      totalLines: parsed.sourceLines.length,
      symbols: merged,
    }
  } else {
    result = extractFallbackSymbols(filePath, source)
  }

  if (cacheKey) {
    setBoundedCache(fileSymbolsCache, cacheKey, result)
  }
  return result
}

function extractFallbackCodeBlock(
  filePath: string,
  lines: string[],
  targetLineOneBased: number,
): ExtractedCodeBlock {
  const language = detectLanguageByPath(filePath)
  const idx = Math.max(0, Math.min(lines.length - 1, targetLineOneBased - 1))
  const isIndentLang = language === 'python' || language === 'ruby' || language === 'yaml' || language === 'elixir'

  let start = idx
  for (let i = idx; i >= Math.max(0, idx - 25); i--) {
    const line = lines[i]
    if (
      /^\s*(?:export\s+(?:async\s+)?function|export\s+const|export\s+default|export\s+(?:interface|type|enum|class)|(?:async\s+)?function\s+\w+|defineEventHandler|def\s+\w+|async\s+def\s+\w+|func\s+|fn\s+|pub\s+(?:async\s+)?fn\s+|(?:public|private|protected)\s+.*\(.*\)|class\s+\w+|struct\s+\w+|type\s+\w+\s+(?:struct|interface)|message\s+\w+|service\s+\w+|@\w+|#\[)/.test(
        line,
      )
    ) {
      start = i
      if (!/^\s*(@|#\[)/.test(line)) {
        // 向前合并紧邻的装饰器/注解行
        while (start > 0 && /^\s*(@|#\[)/.test(lines[start - 1])) {
          start -= 1
        }
        break
      }
    }
    if (i < idx && /^\s*$/.test(line) && i < idx - 2) {
      start = i + 1
      break
    }
    start = i
  }

  let end = Math.min(lines.length - 1, start + 50)
  if (isIndentLang) {
    const baseIndent = lines[start].length - lines[start].trimStart().length
    for (let i = start + 1; i < Math.min(lines.length, start + 100); i++) {
      const l = lines[i]
      if (!l.trim()) continue
      const indent = l.length - l.trimStart().length
      if (indent <= baseIndent && !/^\s*(@|#|else|elif|except|finally)/.test(l)) {
        break
      }
      end = i
    }
  } else {
    let braceDepth = 0
    let sawOpenBrace = false
    for (let i = start; i < Math.min(lines.length, start + 90); i++) {
      for (const ch of lines[i]) {
        if (ch === '{') {
          braceDepth += 1
          sawOpenBrace = true
        } else if (ch === '}') {
          braceDepth -= 1
        }
      }
      end = i
      if (sawOpenBrace && braceDepth <= 0 && i > idx) {
        break
      }
      if (!sawOpenBrace && i > idx + 10 && /^\s*$/.test(lines[i])) {
        break
      }
    }
  }

  const redacted = redactSensitiveText(lines.slice(start, end + 1).join('\n'))
  return {
    startLine: start + 1,
    endLine: end + 1,
    code: redacted.text,
    symbolName: null,
    symbolKind: null,
    parserEngine: 'fallback',
  }
}

/**
 * 基于 AST 提取包裹目标行的最内层完整函数/类/结构体/路由处理代码块
 */
export async function extractEnclosingBlockAst(
  filePath: string,
  source: string,
  targetLineOneBased: number,
): Promise<ExtractedCodeBlock> {
  const lines = source.split(/\r?\n/)
  const clampedTarget = Math.max(1, Math.min(lines.length, targetLineOneBased))

  const parsed = await withParsedTrees(filePath, source, ({ tree, unit, sourceLines }) => {
    const symbols = collectTreeSitterSymbols(
      tree.rootNode,
      unit.parseLanguage,
      unit.lineOffset,
      sourceLines,
    )
    const containing = symbols.filter(
      (s) => clampedTarget >= s.startLine && clampedTarget <= s.endLine,
    )
    containing.sort((a, b) => {
      const spanDiff = (a.endLine - a.startLine) - (b.endLine - b.startLine)
      if (spanDiff !== 0) return spanDiff
      return a.kind === 'variable' ? 1 : -1
    })
    const best = containing[0]
    if (!best) return null

    let startLine = best.startLine
    let endLine = best.endLine
    if (endLine - startLine + 1 > 120) {
      startLine = Math.max(best.startLine, clampedTarget - 40)
      endLine = Math.min(best.endLine, startLine + 119)
    }
    const redacted = redactSensitiveText(sourceLines.slice(startLine - 1, endLine).join('\n'))
    return {
      startLine,
      endLine,
      code: redacted.text,
      symbolName: best.name,
      symbolKind: best.kind,
      parserEngine: 'tree-sitter' as const,
    }
  })

  for (const item of parsed.results) {
    if (item.value) {
      return item.value
    }
  }
  return extractFallbackCodeBlock(filePath, lines, clampedTarget)
}

const BUILTIN_TYPE_NAMES = new Set([
  // TS / JS
  'Promise', 'Record', 'Partial', 'Required', 'Pick', 'Omit', 'Readonly', 'Array', 'Date', 'Error',
  'FormData', 'Blob', 'File', 'URLSearchParams', 'Response', 'Request', 'Headers', 'String', 'Number',
  'Boolean', 'Object', 'Unknown', 'Any', 'Void', 'Null', 'Undefined', 'Ref', 'ComputedRef', 'Map', 'Set',
  // Go
  'Context', 'HandlerFunc', 'RouterGroup', 'Engine', 'Time', 'Duration',
  // Python
  'BaseModel', 'TypedDict', 'Optional', 'List', 'Dict', 'Tuple', 'Union', 'Sequence', 'Mapping', 'Callable',
  'APIRouter', 'FastAPI', 'Depends', 'Query', 'Body', 'Path', 'Header', 'HTTPException',
  // Java / Kotlin / C#
  'Integer', 'Long', 'Double', 'Float', 'Short', 'Byte', 'Character', 'BigDecimal', 'BigInteger',
  'LocalDate', 'LocalDateTime', 'Instant', 'UUID', 'ResponseEntity', 'HttpServletRequest', 'HttpServletResponse',
  'Task', 'ActionResult', 'IActionResult', 'IEnumerable', 'IList', 'Dictionary', 'CancellationToken',
  // Rust
  'Vec', 'Option', 'Result', 'Box', 'Arc', 'Rc', 'Cow', 'HashMap', 'HashSet', 'BTreeMap', 'Json', 'State', 'Extension',
  'Self', 'StatusCode', 'IntoResponse',
])

function extractReferencedTypeNamesFallback(snippet: string): string[] {
  const found = new Set<string>()
  const patterns = [
    /:\s*\*?(?:\[\])?(?:[a-z_][A-Za-z0-9_]*\.)?([A-Z][A-Za-z0-9_]{2,})/g,
    /->\s*(?:\w+\[)?([A-Z][A-Za-z0-9_]{2,})/g,
    /<\s*([A-Z][A-Za-z0-9_]{2,})/g,
    /\bas\s+([A-Z][A-Za-z0-9_]{2,})/g,
    /\b(?:func|fn|public|private|protected)\b[^({\n]*?\b([A-Z][A-Za-z0-9_]{2,})\b/g,
  ]
  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(snippet)) !== null) {
      const name = m[1]
      if (name && !BUILTIN_TYPE_NAMES.has(name)) {
        found.add(name)
      }
    }
  }
  return Array.from(found).slice(0, 10)
}

/**
 * 基于 AST 从指定行区间提取跨语言引用的自定义类型/结构体/模型名
 */
export async function extractReferencedTypeNamesAst(
  filePath: string,
  source: string,
  startLine: number,
  endLine: number,
): Promise<string[]> {
  const lines = source.split(/\r?\n/)
  const rangeSnippet = lines.slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine)).join('\n')

  const parsed = await withParsedTrees(filePath, source, ({ tree, unit }) => {
    const found = new Set<string>()
    const relStartZero = Math.max(0, startLine - 1 - unit.lineOffset)
    const relEndZero = Math.max(relStartZero, endLine - 1 - unit.lineOffset)

    const addCandidate = (raw: string | undefined) => {
      if (!raw) return
      const simple = raw.split('.').pop()?.replace(/[<>\[\]*&?\s]/g, '') ?? ''
      if (/^[A-Z][A-Za-z0-9_]{2,}$/.test(simple) && !BUILTIN_TYPE_NAMES.has(simple)) {
        found.add(simple)
      }
    }

    const visit = (node: SyntaxNode, insideImport = false) => {
      const inRange =
        node.endPosition.row >= relStartZero && node.startPosition.row <= relEndZero
      const isTopImportStmt =
        node.startPosition.row <= 40 &&
        /import|using|use_declaration/.test(node.type)
      const nextInsideImport = insideImport || isTopImportStmt

      if (inRange || nextInsideImport) {
        if (
          node.type === 'type_identifier' ||
          node.type === 'qualified_type' ||
          node.type === 'user_type' ||
          node.type === 'named_type'
        ) {
          addCandidate(node.text)
        } else if (
          (unit.parseLanguage === 'python' && node.type === 'type') ||
          (unit.parseLanguage === 'csharp' && node.type === 'parameter' && node.childForFieldName('type'))
        ) {
          const ids = node.descendantsOfType(['identifier'])
          for (const id of ids) {
            if (id) addCandidate(id.text)
          }
        } else if (
          nextInsideImport &&
          (node.type === 'import_specifier' || node.type === 'dotted_name' || node.type === 'identifier')
        ) {
          addCandidate(node.text)
        }
      }

      if (node.endPosition.row < relStartZero && !nextInsideImport && node.startPosition.row > 40) return
      if (node.startPosition.row > relEndZero) return

      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i)
        if (child) visit(child, nextInsideImport)
      }
    }

    visit(tree.rootNode, false)
    return Array.from(found)
  })

  if (parsed.results.length > 0) {
    const merged = new Set<string>()
    for (const item of parsed.results) {
      for (const t of item.value) merged.add(t)
    }
    if (merged.size > 0) {
      return Array.from(merged).slice(0, 10)
    }
  }
  return extractReferencedTypeNamesFallback(`${lines.slice(0, 30).join('\n')}\n${rangeSnippet}`)
}

function joinUrlPrefix(prefix: string, subPath: string): string {
  const cleanPrefix = prefix.trim()
  const cleanSub = subPath.trim()
  if (!cleanPrefix) return cleanSub.startsWith('/') ? cleanSub : `/${cleanSub}`
  if (!cleanSub || cleanSub === '/') return cleanPrefix.startsWith('/') ? cleanPrefix : `/${cleanPrefix}`
  const p = cleanPrefix.replace(/\/+$/, '')
  const s = cleanSub.replace(/^\/+/, '')
  const joined = `${p}/${s}`
  return joined.startsWith('/') ? joined : `/${joined}`
}

function stripQuotes(text: string): string {
  return text.trim().replace(/^['"`]|['"`]$/g, '')
}

function extractFallbackEndpoints(
  language: string,
  source: string,
  relativePath: string,
): ExtractedEndpointItem[] {
  const results: ExtractedEndpointItem[] = []
  const lines = source.split(/\r?\n/)

  // Protobuf / gRPC 提取
  if (language === 'proto' || relativePath.endsWith('.proto')) {
    let pkg = ''
    let currentSvc = ''
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const pkgM = line.match(/^\s*package\s+([A-Za-z0-9_.]+)\s*;/)
      if (pkgM) pkg = pkgM[1]
      const svcM = line.match(/^\s*service\s+([A-Za-z_][A-Za-z0-9_]*)\b/)
      if (svcM) currentSvc = svcM[1]
      const rpcM = line.match(/^\s*rpc\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
      if (rpcM && currentSvc) {
        const fullSvc = pkg ? `${pkg}.${currentSvc}` : currentSvc
        results.push({
          endpoint: `/${fullSvc}/${rpcM[1]}`,
          method: 'RPC',
          line: i + 1,
          role: 'rpc',
          framework: 'gRPC/Protobuf',
        })
      }
    }
    return results
  }

  const urlRegex = /['"`](\/(?:api|v\d+|oauth|auth|pay|order|user|admin)[A-Za-z0-9_\-./{}$:<>]*?)['"`]/g
  for (let i = 0; i < lines.length; i++) {
    urlRegex.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = urlRegex.exec(lines[i])) !== null) {
      const rawUrl = m[1]
      if (rawUrl.length < 4 || rawUrl.startsWith('//')) continue
      results.push({
        endpoint: rawUrl,
        method: 'REF',
        line: i + 1,
        role: 'ref',
      })
    }
  }
  return results
}

const NON_ENDPOINT_LANGUAGES = new Set([
  'css',
  'markdown',
  'html',
  'toml',
  'dockerfile',
  'makefile',
  'cmake',
  'sql',
])

function markNodeLineSpan(
  matchedLines: Set<number>,
  node: SyntaxNode,
  offset: number,
): void {
  const from = node.startPosition.row + 1 + offset
  const to = node.endPosition.row + 1 + offset
  for (let l = from; l <= to; l++) {
    matchedLines.add(l)
  }
}

/**
 * 结合 AST 与多语言 Web 框架规则提取 API 端点 / RPC 路由
 */
export async function extractEndpointsFromFileAst(
  filePath: string,
  source: string,
  relativePath: string,
  cacheKey?: string,
): Promise<ExtractedEndpointItem[]> {
  if (cacheKey) {
    const cached = fileEndpointsCache.get(cacheKey)
    if (cached) return cached
  }

  const language = detectLanguageByPath(filePath)
  if (NON_ENDPOINT_LANGUAGES.has(language)) {
    if (cacheKey) setBoundedCache(fileEndpointsCache, cacheKey, [])
    return []
  }

  const results: ExtractedEndpointItem[] = []
  const matchedLines = new Set<number>()
  const lines = source.split(/\r?\n/)

  // 1. Nuxt / Nitro server/api 文件路径路由
  if (relativePath.startsWith('server/api/')) {
    const routeRaw =
      '/' +
      relativePath
        .replace(/^server\//, '')
        .replace(/\.(get|post|put|delete|patch)\.(ts|js|mts|mjs)$/i, '')
        .replace(/\.(ts|js|mts|mjs)$/i, '')
        .replace(/\/index$/i, '')
    const methodMatch = relativePath.match(/\.(get|post|put|delete|patch)\./i)
    results.push({
      endpoint: routeRaw,
      method: methodMatch ? methodMatch[1].toUpperCase() : 'ANY',
      line: 1,
      role: 'server',
      framework: 'Nuxt/Nitro',
    })
  }

  // 2. 使用 AST 遍历精准提取主流语言与框架路由/请求
  const astRes = await withParsedTrees(filePath, source, ({ tree, unit }) => {
    const lang = unit.parseLanguage
    const offset = unit.lineOffset
    const items: ExtractedEndpointItem[] = []

    const goGroupPrefixes = new Map<string, string>() // varName -> prefix
    const pyRouterPrefixes = new Map<string, string>() // varName -> prefix

    const visit = (node: SyntaxNode) => {
      const lineNo = node.startPosition.row + 1 + offset

      // --- TS / JS / TSX 客户端请求与 Express/Fastify/Hono/NestJS ---
      if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript' || lang === 'jsx') {
        if (node.type === 'call_expression') {
          const fnText = node.childForFieldName('function')?.text ?? ''
          const argsNode = node.childForFieldName('arguments')
          const firstArg = argsNode?.namedChild(0)
          if (firstArg && (firstArg.type === 'string' || firstArg.type === 'template_string')) {
            const urlVal = stripQuotes(firstArg.text)
            if (urlVal.startsWith('/') && !urlVal.startsWith('//')) {
              const clientMatch = fnText.match(
                /^(?:.*\.)?(?:axios|request|http|client|\$fetch|useFetch|fetch)(?:\.(get|post|put|delete|patch))?$/i,
              )
              if (clientMatch) {
                items.push({
                  endpoint: urlVal,
                  method: (clientMatch[1] || 'CALL').toUpperCase(),
                  line: lineNo,
                  role: 'client',
                  framework: 'HTTP Client',
                })
                markNodeLineSpan(matchedLines, node, offset)
              } else {
                const srvMatch = fnText.match(
                  /^(?:app|router|server|fastify|hono)\.(get|post|put|delete|patch|all)$/i,
                )
                if (srvMatch) {
                  items.push({
                    endpoint: urlVal,
                    method: srvMatch[1].toUpperCase(),
                    line: lineNo,
                    role: 'server',
                    framework: 'Node Web',
                  })
                  markNodeLineSpan(matchedLines, node, offset)
                }
              }
            }
          }
        } else if (node.type === 'class_declaration') {
          let ctrlPrefix = ''
          const classBody = node.childForFieldName('body')
          const bodyStartRow = classBody ? classBody.startPosition.row : Number.MAX_SAFE_INTEGER
          const decorators =
            node.parent?.type === 'export_statement'
              ? node.parent.descendantsOfType(['decorator'])
              : node.descendantsOfType(['decorator'])
          for (const dec of decorators) {
            if (!dec) continue
            if (dec.startPosition.row >= bodyStartRow) continue
            const cm = dec.text.match(/^@Controller\s*\(\s*(['"`][^'"`]*['"`])/)
            if (cm) {
              ctrlPrefix = stripQuotes(cm[1])
              markNodeLineSpan(matchedLines, dec, offset)
              break
            }
          }
          const methods = node.descendantsOfType(['method_definition'])
          for (const mNode of methods) {
            if (!mNode) continue
            const mLine = mNode.startPosition.row + 1 + offset
            const mDecs = mNode.descendantsOfType(['decorator'])
            for (const dec of mDecs) {
              if (!dec) continue
              const rm = dec.text.match(/^@(Get|Post|Put|Delete|Patch|All)\s*\(\s*(['"`][^'"`]*['"`])?\s*\)/)
              if (rm) {
                const sub = rm[2] ? stripQuotes(rm[2]) : ''
                items.push({
                  endpoint: joinUrlPrefix(ctrlPrefix, sub),
                  method: rm[1].toUpperCase(),
                  line: mLine,
                  role: 'server',
                  framework: 'NestJS',
                })
                matchedLines.add(mLine)
                markNodeLineSpan(matchedLines, dec, offset)
              }
            }
          }
        }
      }

      // --- Go: Gin / Echo / Fiber / Chi / net/http（支持多级 Group 前缀级联） ---
      else if (lang === 'go') {
        if (node.type === 'short_var_declaration' || node.type === 'assignment_statement') {
          const left = node.childForFieldName('left')?.text?.trim()
          const right = node.childForFieldName('right')?.text ?? ''
          const gm = right.match(/([A-Za-z_][A-Za-z0-9_]*)\.Group\(\s*"([^"]+)"/)
          if (left && gm) {
            const parentPrefix = goGroupPrefixes.get(gm[1]) ?? ''
            goGroupPrefixes.set(left, joinUrlPrefix(parentPrefix, gm[2]))
            markNodeLineSpan(matchedLines, node, offset)
          }
        } else if (node.type === 'call_expression') {
          const fnNode = node.childForFieldName('function')
          const argsNode = node.childForFieldName('arguments')
          if (fnNode?.type === 'selector_expression' && argsNode) {
            const operand = fnNode.childForFieldName('operand')?.text?.trim() ?? ''
            const field = fnNode.childForFieldName('field')?.text?.trim() ?? ''
            const firstArg = argsNode.namedChild(0)
            if (firstArg && firstArg.type === 'interpreted_string_literal') {
              const rawPath = stripQuotes(firstArg.text)
              if (/^(GET|POST|PUT|DELETE|PATCH|Any|Get|Post|Put|Delete|Patch|Handle|HandleFunc)$/.test(field)) {
                const prefix = goGroupPrefixes.get(operand) ?? ''
                items.push({
                  endpoint: joinUrlPrefix(prefix, rawPath),
                  method: field === 'Handle' || field === 'HandleFunc' || field === 'Any' ? 'ANY' : field.toUpperCase(),
                  line: lineNo,
                  role: 'server',
                  framework: 'Go HTTP',
                })
                markNodeLineSpan(matchedLines, node, offset)
              }
            }
          }
        }
      }

      // --- Python: FastAPI / Flask / Django ---
      else if (lang === 'python') {
        if (node.type === 'assignment') {
          const left = node.childForFieldName('left')?.text?.trim()
          const right = node.childForFieldName('right')?.text ?? ''
          const pm = right.match(/APIRouter\([^)]*prefix\s*=\s*['"]([^'"]+)['"]/)
          if (left && pm) {
            pyRouterPrefixes.set(left, pm[1])
            markNodeLineSpan(matchedLines, node, offset)
          }
        } else if (node.type === 'decorator') {
          const decText = node.text.trim()
          const dm = decText.match(
            /^@([A-Za-z_][A-Za-z0-9_]*)\.(get|post|put|delete|patch|route)\s*\(\s*(['"][^'"]+['"])/i,
          )
          if (dm) {
            const routerVar = dm[1]
            let method = dm[2].toUpperCase()
            if (method === 'ROUTE') {
              const mm = decText.match(/methods\s*=\s*\[([^\]]+)\]/i)
              method = mm ? stripQuotes(mm[1].split(',')[0]).toUpperCase() : 'ANY'
            }
            const prefix = pyRouterPrefixes.get(routerVar) ?? ''
            items.push({
              endpoint: joinUrlPrefix(prefix, stripQuotes(dm[3])),
              method,
              line: lineNo,
              role: 'server',
              framework: 'FastAPI/Flask',
            })
            markNodeLineSpan(matchedLines, node, offset)
          }
        } else if (node.type === 'call') {
          const fnName = node.childForFieldName('function')?.text ?? ''
          if (fnName === 'path' || fnName === 're_path') {
            const firstArg = node.childForFieldName('arguments')?.namedChild(0)
            if (firstArg?.type === 'string') {
              const rawPath = stripQuotes(firstArg.text)
              items.push({
                endpoint: rawPath.startsWith('/') ? rawPath : `/${rawPath}`,
                method: 'ANY',
                line: lineNo,
                role: 'server',
                framework: 'Django',
              })
              markNodeLineSpan(matchedLines, node, offset)
            }
          }
        }
      }

      // --- Java / Kotlin: Spring Boot ---
      else if (lang === 'java' || lang === 'kotlin') {
        if (node.type === 'class_declaration') {
          let classPrefix = ''
          const classBody =
            node.childForFieldName('body') ?? findFirstChildByType(node, ['class_body'])
          const bodyStartRow = classBody ? classBody.startPosition.row : Number.MAX_SAFE_INTEGER
          const mods = node.descendantsOfType(['annotation'])
          for (const ann of mods) {
            if (!ann) continue
            if (ann.startPosition.row >= bodyStartRow) continue
            if (/RequestMapping/.test(ann.text)) {
              const pm = ann.text.match(/['"]([^'"]+)['"]/)
              if (pm) {
                classPrefix = pm[1]
                markNodeLineSpan(matchedLines, ann, offset)
                break
              }
            }
          }
          const methods = node.descendantsOfType(['method_declaration', 'function_declaration'])
          for (const mNode of methods) {
            if (!mNode) continue
            const mLine = mNode.startPosition.row + 1 + offset
            const anns = mNode.descendantsOfType(['annotation'])
            for (const ann of anns) {
              if (!ann) continue
              const am = ann.text.match(
                /@?(Get|Post|Put|Delete|Patch|Request)Mapping\s*(?:\(([^)]*)\))?/,
              )
              if (am) {
                const subMatch = (am[2] ?? '').match(/['"]([^'"]+)['"]/)
                const subPath = subMatch ? subMatch[1] : ''
                let method = am[1].toUpperCase()
                if (method === 'REQUEST') {
                  const mm = (am[2] ?? '').match(/RequestMethod\.(GET|POST|PUT|DELETE|PATCH)/)
                  method = mm ? mm[1] : 'ANY'
                }
                items.push({
                  endpoint: joinUrlPrefix(classPrefix, subPath),
                  method,
                  line: mLine,
                  role: 'server',
                  framework: 'Spring',
                })
                matchedLines.add(mLine)
                markNodeLineSpan(matchedLines, ann, offset)
              }
            }
          }
        }
      }

      // --- Rust: Axum / Actix ---
      else if (lang === 'rust') {
        if (node.type === 'attribute_item') {
          const am = node.text.match(/^#\[(get|post|put|delete|patch)\(\s*"([^"]+)"/)
          if (am) {
            items.push({
              endpoint: am[2],
              method: am[1].toUpperCase(),
              line: lineNo,
              role: 'server',
              framework: 'Actix/Rocket',
            })
            markNodeLineSpan(matchedLines, node, offset)
          }
        } else if (node.type === 'call_expression') {
          const fnText = node.childForFieldName('function')?.text ?? ''
          if (/\.route$/.test(fnText)) {
            const args = node.childForFieldName('arguments')
            const first = args?.namedChild(0)
            const second = args?.namedChild(1)
            if (first?.type === 'string_literal') {
              const mMatch = (second?.text ?? '').match(/\b(get|post|put|delete|patch)\s*\(/i)
              items.push({
                endpoint: stripQuotes(first.text),
                method: mMatch ? mMatch[1].toUpperCase() : 'ANY',
                line: lineNo,
                role: 'server',
                framework: 'Axum',
              })
              markNodeLineSpan(matchedLines, node, offset)
            }
          }
        }
      }

      // --- C# ASP.NET ---
      else if (lang === 'csharp') {
        if (node.type === 'class_declaration') {
          let classPrefix = ''
          const clsName = node.childForFieldName('name')?.text ?? ''
          const ctrlShort = clsName.replace(/Controller$/i, '').toLowerCase()
          const classBody = node.childForFieldName('body')
          const bodyStartRow = classBody ? classBody.startPosition.row : Number.MAX_SAFE_INTEGER
          const attrs = node.descendantsOfType(['attribute'])
          for (const attr of attrs) {
            if (!attr) continue
            if (attr.startPosition.row >= bodyStartRow) continue
            if (/^Route$/i.test(attr.childForFieldName('name')?.text ?? '')) {
              const rm = attr.text.match(/"([^"]+)"/)
              if (rm) {
                classPrefix = rm[1].replace(/\[controller\]/gi, ctrlShort)
                markNodeLineSpan(matchedLines, attr, offset)
                break
              }
            }
          }
          const methods = node.descendantsOfType(['method_declaration'])
          for (const mNode of methods) {
            if (!mNode) continue
            const mLine = mNode.startPosition.row + 1 + offset
            const mAttrs = mNode.descendantsOfType(['attribute'])
            for (const attr of mAttrs) {
              if (!attr) continue
              const hm = attr.text.match(/^Http(Get|Post|Put|Delete|Patch)(?:\(\s*"([^"]*)"\s*\))?/i)
              if (hm) {
                items.push({
                  endpoint: joinUrlPrefix(classPrefix, hm[2] ?? ''),
                  method: hm[1].toUpperCase(),
                  line: mLine,
                  role: 'server',
                  framework: 'ASP.NET',
                })
                matchedLines.add(mLine)
                markNodeLineSpan(matchedLines, attr, offset)
              }
            }
          }
        }
      }

      // --- PHP Laravel ---
      else if (lang === 'php') {
        if (node.type === 'scoped_call_expression') {
          const txt = node.text
          const lm = txt.match(/^Route::(get|post|put|delete|patch|any)\(\s*(['"][^'"]+['"])/i)
          if (lm) {
            items.push({
              endpoint: stripQuotes(lm[2]),
              method: lm[1].toUpperCase(),
              line: lineNo,
              role: 'server',
              framework: 'Laravel',
            })
            markNodeLineSpan(matchedLines, node, offset)
          }
        }
      }

      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i)
        if (child) visit(child)
      }
    }

    visit(tree.rootNode)
    return items
  })

  if (astRes.results.length > 0) {
    for (const item of astRes.results) {
      results.push(...item.value)
    }
  } else if (language === 'proto' || relativePath.endsWith('.proto')) {
    const protoRes = extractFallbackEndpoints(language, source, relativePath)
    if (cacheKey) setBoundedCache(fileEndpointsCache, cacheKey, protoRes)
    return protoRes
  }

  // 3. 对未命中的代码行补充通用 URL 字符串引用（如常量定义、OpenAPI 引用等）
  const urlRegex = /['"`](\/(?:api|v\d+|oauth|auth|pay|order|user|admin)[A-Za-z0-9_\-./{}$:<>]*?)['"`]/g
  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1
    if (matchedLines.has(lineNo)) continue
    urlRegex.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = urlRegex.exec(lines[idx])) !== null) {
      const rawUrl = m[1]
      if (rawUrl.length < 4 || rawUrl.startsWith('//')) continue
      results.push({
        endpoint: rawUrl,
        method: 'REF',
        line: lineNo,
        role: 'ref',
      })
    }
  }

  if (cacheKey) {
    setBoundedCache(fileEndpointsCache, cacheKey, results)
  }
  return results
}

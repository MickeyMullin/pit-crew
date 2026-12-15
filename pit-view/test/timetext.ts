// test/timetext.ts
// the time text rule, judged by the type checker: outside public/format.ts, no code the browser runs holds a Date, the Intl namespace, an Intl formatter instance that can write a time (as its own type, a subclass, or a generic constrained to one), the Temporal namespace, or an instance of one of Temporal's classes; it calls the Date constructor only for a number (milliseconds, for arithmetic and comparison), and it reads no member that only a time has from a value typed any or unknown, which the checker cannot judge; so a time can become text only through the shared formatter, whatever method, conversion, or template would write it
import { readdir, readFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { SyntaxKind, type Node, type SourceFile } from 'typescript/unstable/ast'
import { isCallExpression, isElementAccessExpression, isExportDeclaration, isExpression, isImportDeclaration, isNoSubstitutionTemplateLiteral, isPropertyAccessExpression, isStringLiteral } from 'typescript/unstable/ast/is'
import { API, SymbolFlags, TypeFlags, type Type } from 'typescript/unstable/sync'

export const root = join(import.meta.dirname, '..')

// the one file allowed to turn a time into text
export const formatter = join(root, 'public/format.ts')

export type Source = { path: string, text: string }

// members only a time, or the globals that make one, have: read from a value typed any or unknown, each is a time on its way to text that the type rule cannot see
export const timeMembers: ReadonlySet<string> = new Set([
  'Date', 'Intl', 'Temporal', 'DateTimeFormat', 'RelativeTimeFormat', 'DurationFormat',
  'toLocaleTimeString', 'toLocaleDateString', 'toTimeString', 'toDateString', 'toUTCString', 'toGMTString', 'toISOString',
  'getHours', 'getUTCHours', 'getMinutes', 'getUTCMinutes',
])

// a browser file the checker reads as code, by extension; inline scripts in a page are read as JavaScript
export const codeExtensions = new Set(['.ts', '.mts', '.js', '.mjs'])

// a page is checked through its inline scripts; the other served files are data and must hold no script
export const pageExtensions = new Set(['.html'])
export const inertExtensions = new Set(['.css', '.json', '.png', '.ico', '.webp', '.woff2', '.svg', '.webmanifest'])

const walk = async (dir: string): Promise<string[]> => {
  const files: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...await walk(path))
    else files.push(path)
  }
  return files
}

export const publicFiles = async (): Promise<string[]> => (await walk(join(root, 'public'))).sort()

// a page's classic and module scripts that carry their code inline, each as its own JavaScript source beside the page
export const inlineScripts = (page: string, html: string): Source[] =>
  [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((match, at) => ({ path: `${page}.inline-${at + 1}.js`, text: match[1] ?? '' }))

// value imports only: an import type is erased before the browser sees the file, and anything else (an import of named types included) still loads the module
const valueImports = (file: SourceFile): string[] => {
  const specifiers: string[] = []
  for (const statement of file.statements) {
    if (isImportDeclaration(statement) && statement.importClause?.phaseModifier !== SyntaxKind.TypeKeyword && isStringLiteral(statement.moduleSpecifier)) specifiers.push(statement.moduleSpecifier.text)
    if (isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier !== undefined && isStringLiteral(statement.moduleSpecifier)) specifiers.push(statement.moduleSpecifier.text)
  }
  return specifiers.filter((specifier) => specifier.startsWith('.')).map((specifier) => resolve(dirname(file.fileName), specifier))
}

type Checked = { offenders: string[], shipped: string[] }

// the checker itself: reads the given sources over the real tree (a source at a real path stands in for that file), follows value imports from them, and reports every expression outside the formatter that breaks the rule as path:line: code
export const checkTimeText = (sources: readonly Source[]): Checked => {
  const overlay = new Map(sources.map((source) => [source.path, source.text]))
  const config = join(root, 'tsconfig.timetext.json')
  overlay.set(config, JSON.stringify({ extends: './tsconfig.json', compilerOptions: { allowJs: true, checkJs: false }, include: [], files: sources.map((source) => source.path) }))
  const api = new API({
    cwd: root,
    fs: {
      readFile: (name) => overlay.get(name),
      fileExists: (name) => overlay.has(name) ? true : undefined,
    },
  })
  try {
    const snapshot = api.updateSnapshot({ openProject: config })
    const project = snapshot.getProject(config)
    if (project === undefined) throw new Error('the time text project did not load')
    const { checker, program } = project
    const fileOf = (path: string): SourceFile => {
      const file = program.getSourceFile(path)
      if (file === undefined) throw new Error(`${path} is not in the time text project`)
      return file
    }

    // the browser runs the given sources and everything they reach by a value import
    const shipped = new Set<string>()
    const pending = sources.map((source) => source.path)
    while (pending.length > 0) {
      const path = pending.pop() ?? ''
      if (shipped.has(path)) continue
      shipped.add(path)
      pending.push(...valueImports(fileOf(path)))
    }

    const anchor = fileOf(sources[0]?.path ?? formatter)
    const globalType = (name: string, meaning: SymbolFlags): Type => {
      const symbol = checker.resolveName(name, meaning, anchor)
      const type = symbol === undefined ? undefined : meaning === SymbolFlags.Type ? checker.getDeclaredTypeOfSymbol(symbol) : checker.getTypeOfSymbol(symbol)
      if (type === undefined) throw new Error(`the global ${name} was not found`)
      return type
    }
    // an Intl formatter instance that can write a time: a clock or a day, a relative age, a duration, or a number in a time unit; one handed in as a parameter, a property, or a return value never names the Intl namespace
    const intlFormatterType = (name: string): Type => {
      const intl = checker.resolveName('Intl', SymbolFlags.Value, anchor)
      const member = [...intl?.getExports().values() ?? []].find((symbol) => symbol.name === name)
      if (member === undefined) throw new Error(`Intl.${name} was not found`)
      return checker.getDeclaredTypeOfSymbol(member)
    }
    // every Intl formatter is created through the Intl namespace and every Temporal value made here through the Temporal namespace; a Temporal value handed in from elsewhere is an instance of one of its classes (Instant, PlainTime, ZonedDateTime, Duration, and the rest), each both a value and an interface in the namespace. The Date constructor makes a Date or a string unless it answers a number; all of these are held only as themselves
    const temporal = checker.resolveName('Temporal', SymbolFlags.Value, anchor)
    if (temporal === undefined) throw new Error('the global Temporal was not found')
    const temporalClasses = [...temporal.getExports().values()].filter((symbol) => (symbol.flags & SymbolFlags.Interface) !== 0 && (symbol.flags & SymbolFlags.Value) !== 0)
    if (temporalClasses.length === 0) throw new Error('Temporal\'s classes were not found')
    const heldTypes = new Set([
      globalType('Intl', SymbolFlags.Value).id, globalType('Temporal', SymbolFlags.Value).id,
      ...temporalClasses.map((symbol) => checker.getDeclaredTypeOfSymbol(symbol).id),
    ])
    const untyped = (type: Type | undefined): boolean => type !== undefined && (type.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0
    const constructorType = globalType('Date', SymbolFlags.Value).id
    // a Date instance can be written as a clock in any number of ways, and a formatter instance writes a time without naming Date or the namespace; a value counts as one when its type is assignable to one, so a subclass, a mapped copy, or a generic constrained to one counts too
    const instanceTypes = [globalType('Date', SymbolFlags.Type), ...['DateTimeFormat', 'RelativeTimeFormat', 'DurationFormat', 'NumberFormat'].map(intlFormatterType)]

    // any, unknown, and never are assignable to everything or have no constraint, so they say nothing about what a value holds; a union holds an instance when one of its members does, and a generic whose constraint is a union (T extends Intl.DateTimeFormat | undefined) when one member of the constraint does
    const opaque = TypeFlags.AnyOrUnknown | TypeFlags.Never
    const instanceOf = new Map<number, boolean>()
    const holdsInstance = (type: Type | undefined): boolean => {
      if (type === undefined || (type.flags & opaque) !== 0) return false
      if (type.isUnionType() || type.isIntersectionType()) return type.getTypes().some(holdsInstance)
      const known = instanceOf.get(type.id)
      if (known !== undefined) return known
      instanceOf.set(type.id, false)
      const constraint = (type.flags & TypeFlags.Instantiable) !== 0 ? checker.getBaseConstraintOfType(type) : undefined
      const answer = instanceTypes.some((instance) => checker.isTypeAssignableTo(type, instance)) || (constraint !== undefined && constraint.id !== type.id && holdsInstance(constraint))
      instanceOf.set(type.id, answer)
      return answer
    }
    const holds = (type: Type | undefined, ids: Set<number>): boolean => {
      if (type === undefined) return false
      if (ids.has(type.id)) return true
      return (type.isUnionType() || type.isIntersectionType()) && type.getTypes().some((member) => holds(member, ids))
    }
    const isNumber = (type: Type | undefined): boolean => type !== undefined && (type.flags & TypeFlags.NumberLike) !== 0

    const offenders: string[] = []
    for (const path of [...shipped].sort()) {
      if (path === formatter) continue
      const file = fileOf(path)
      const nodes: Node[] = []
      // the name in a.b has the type of a.b itself, so the access is judged and its name is not judged again apart from it
      const isMemberName = (node: Node): boolean => node.parent !== undefined && isPropertyAccessExpression(node.parent) && node.parent.name === node
      const visit = (node: Node): void => {
        if (isExpression(node) && !isMemberName(node)) nodes.push(node)
        node.forEachChild(visit)
      }
      file.forEachChild(visit)
      const types = checker.getTypeAtLocation(nodes)
      const typeOf = new Map(nodes.map((node, at) => [node, types[at]]))
      const offending = new Set<Node>()
      // the constructor is allowed only as Date.member(...) answering a number: Date.now() and Date.parse(iso) are milliseconds; Date() is a string and new Date() a Date
      const countsMilliseconds = (node: Node): boolean => {
        const access = node.parent
        const call = access?.parent
        return access !== undefined && isPropertyAccessExpression(access) && access.expression === node && call !== undefined && isCallExpression(call) && call.expression === access && isNumber(typeOf.get(call))
      }
      // obj.toLocaleTimeString or obj['Intl'] where obj is typed any or unknown: the checker cannot say what obj is, so the member's name decides
      const memberName = (node: Node): string | undefined => {
        if (isPropertyAccessExpression(node)) return node.name.text
        if (isElementAccessExpression(node) && (isStringLiteral(node.argumentExpression) || isNoSubstitutionTemplateLiteral(node.argumentExpression))) return node.argumentExpression.text
        return undefined
      }
      const readsTimeMember = (node: Node): boolean => {
        const name = memberName(node)
        return name !== undefined && timeMembers.has(name) && (isPropertyAccessExpression(node) || isElementAccessExpression(node)) && untyped(typeOf.get(node.expression))
      }
      nodes.forEach((node, at) => {
        const type = types[at]
        const offends = holdsInstance(type) || holds(type, heldTypes) || (holds(type, new Set([constructorType])) && !countsMilliseconds(node)) || readsTimeMember(node)
        // report the outermost offending expression once, not each part of it
        const parent = node.parent
        const parentOffends = parent !== undefined && isExpression(parent) && offending.has(parent)
        if (offends) offending.add(node)
        if (offends && !parentOffends) {
          const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
          offenders.push(`${path.slice(root.length + 1)}:${line + 1}: ${file.text.slice(node.getStart(file), node.end).replace(/\s+/g, ' ').slice(0, 100)}`)
        }
      })
    }
    return { offenders, shipped: [...shipped].map((path) => path.slice(root.length + 1)).sort() }
  } finally {
    api.close()
  }
}

// every code source the browser can load from public/: its scripts and modules as they are, and each page's inline scripts
export const browserSources = async (): Promise<Source[]> => {
  const sources: Source[] = []
  for (const path of await publicFiles()) {
    const extension = extname(path).toLowerCase()
    if (codeExtensions.has(extension)) sources.push({ path, text: await readFile(path, 'utf8') })
    if (pageExtensions.has(extension)) sources.push(...inlineScripts(path, await readFile(path, 'utf8')))
  }
  return sources
}

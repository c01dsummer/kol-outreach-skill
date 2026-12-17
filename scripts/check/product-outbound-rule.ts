/**
 * 产品代码往外连的口（ADR-278，认领 S1.a「代码中不存在任何 SMTP / 邮件发送 API 调用」）。
 *
 * **为什么这样核**：发一封信，代码得往外连 —— 要么经 Node 联网的内建模块（SMTP 要 `node:net`、`node:tls`），
 * 要么经一个发信的第三方包，要么经全局的 `fetch` 去调发信服务的接口。所以「没有发信调用」能落成三件语法树上确切回答得了的事：
 * 产品代码只引一张白名单里的内建模块与第三方包；联网的全局名只出现在登记过的位置；没有认不出要加载什么的写法。
 * 业界同样的做法是 ESLint 的 `no-restricted-imports`、`no-restricted-globals` 与 dependency-cruiser 的依赖白名单；
 * 这里不加新依赖，用仓库里已有的 TypeScript 编译器读语法树，与起子进程接口闸门（ADR-217）同一个读法。
 *
 * **产品代码是哪些文件**（`productEntries` + `productFiles`）：`package.json` 里每一条命令都要对上认得的几种形状（`COMMAND_SHAPES`），
 * 对不上的列出来、测试红；带着用户 `.env` 跑 `scripts/` 下文件的那种是入口。从入口顺着字面量写的相对引用一路走到底，走到的文件全算；
 * 相对引用只认写 `.js`、同名 `.ts` 在的那一种，别的写法记一处（走不下去就答不了，不模仿各家的找法）。
 *
 * **每个文件里记哪几处**（`outboundSites`，只看语法树，不建类型检查的程序；类型位置上的不算，类的 `extends (…)` 会真跑，算）：
 * 1. 模块：字面量写的模块名（导入、再导出、`import x = require`、直接调用的 `require`、`import()`、`getBuiltinModule`），
 *    去掉 `node:` 前缀后不在 `ALLOWED_BUILTINS` 里、也不是 `ALLOWED_PACKAGES` 里的包（按整个模块名认，带 `node:` 的不算包）、也不是相对路径的，记一处。整条只带类型的导入不加载模块，不算。
 * 2. 动态取模块：上面那几种调用的实参不是字面量；`require`、`getBuiltinModule` 不是被直接调用（存进变量、解构、`.call`、按字符串取）；`createRequire` 出现。
 * 3. 联网的全局名：`NETWORK_GLOBALS` 里的名字作标识符或字符串出现。
 * 4. 字符串里的代码：`eval`、`Function`、`constructor`（从任何函数摸得到 `Function`）、`Reflect`（不写名字取全局函数）作标识符或字符串出现。
 * 5. 进程内部的口：`binding`、`_linkedBinding`、`dlopen`、`execve`、`mainModule`。
 * 6. 起线程：`Worker` 出现一次记一次；起线程那一处连着头一个参数的名字记（`Worker(BEAT_SOURCE)`），不是一个名字记 `Worker(?)`。
 * 7. 全局对象：`globalThis`、`global`、`process` 除了「点一个写死的名字」「按字面量取下标」以外的用法（存进变量、传出去、按拼出来的名字取）。
 *
 * **登记**（`DOORS`）：上面任何一处，只有登记在那个文件名下、个数对得上才放过；登记了却不在产品代码里、或个数对不上，也算不对
 * （逼着清名单）。每一处登记带理由，新加一行由评审判理由对不对 —— 例如 `fetch` 那两处去的都是 TikHub 的数据接口，
 * 不是发信服务：语法树只保证「再多一处 `fetch` 就红」；去向由真跑那一半核（ADR-279：测试与自检跑到的路上，请求只许去 TikHub）。
 *
 * **写在字符串里、会被拿去跑的代码**（`CODE_IN_STRINGS`）：任务锁的心跳线程是一段字符串，以 `eval: true` 交给 `Worker` 跑。
 * 登记在这里的字符串常量照同样的读法当一份 JavaScript 读，记成「文件#常量名」，同样要逐处登记。
 *
 * **它答应的只到这里**：对照常写的代码是确切的 —— 照常引一个联网或发信的模块、包，照常多调一处 `fetch`、多起一个线程，一定记得出。
 * 对刻意躲的写法不保证：把名字拆开拼、再按拼出来的名字从任何对象上取东西（`obj[['constr', 'uctor'].join('')]`），语法树上只是一个普通变量，
 * 认不出；这一整类与别的认不出的见 ADR-278 第三节，靠评审。
 */
import { createRequire } from 'node:module'
import { posix } from 'node:path'
import type * as Ts from 'typescript'

let compiler: typeof Ts | undefined
const typescript = (): typeof Ts => compiler ??= createRequire(import.meta.url)('typescript') as typeof Ts

/**
 * 产品代码可以引的模块，按整个模块名认（不按包名第一段：`ajv/../别的包` 能走出 ajv）。内建模块带不带 `node:` 前缀都算同一个。
 * 内建的五个都不联网、不起进程、不跑字符串里的代码（Node 文档）；`ajv` 只在内存里校验。要用别的（哪怕是 `ajv` 的子路径）逐个加，评审看理由。
 */
export const ALLOWED_BUILTINS: Readonly<Record<string, string>> = {
  fs: '读写文件', path: '拼路径', crypto: '算指纹、随机数', os: '取临时目录与主机名', zlib: '压缩 xlsx',
}
export const ALLOWED_PACKAGES: Readonly<Record<string, string>> = {
  ajv: '读增强结果时按由类型生成的格式说明整份校验（ADR-232）；只在内存里校验，不联网',
}
/** 能往外连的全局名（本机 Node 22 的全局对象里联网的是 fetch、WebSocket；另两个是别的运行环境里的同类，一并记）。 */
export const NETWORK_GLOBALS: readonly string[] = ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']
/** 能把一段字符串当代码跑的名字：`constructor` 能从任何函数摸到 `Function`，`Reflect` 能不写名字取全局函数。 */
const CODE_NAMES: readonly string[] = ['eval', 'Function', 'constructor', 'Reflect']
/** 进程内部、能绕开模块白名单的口。 */
const INTERNAL_NAMES: readonly string[] = ['binding', '_linkedBinding', 'dlopen', 'execve', 'mainModule']
/** 取模块的口：只有「直接调用、实参是字面量」那一种按模块名认，名字在别处出现（存进变量、解构、`.call`、按字符串取）一律记一处；`createRequire` 出现就记。 */
const LOADER_NAMES: readonly string[] = ['require', 'getBuiltinModule']
/** 起线程的名字：线程能跑一个不经相对引用的文件或一段字符串，出现一次记一次。 */
const THREAD_NAMES: readonly string[] = ['Worker']
/** 全局对象：只许「点一个写死的名字」或「按字面量取下标」，别的用法（存进变量、传出去、按拼出来的名字取）记一处。 */
const GLOBAL_OBJECTS: readonly string[] = ['globalThis', 'global', 'process']

/** 写在字符串里、会被拿去跑的代码：文件 → 那个字符串常量的名字。 */
export const CODE_IN_STRINGS: Readonly<Record<string, string>> = {
  'scripts/lib/lock-beat-source.ts': 'BEAT_SOURCE',
}

/** 登记过的口：文件（或「文件#常量名」）→ 哪一处（`种类:名字`）→ 个数与理由。 */
export const DOORS: Readonly<Record<string, Readonly<Record<string, { count: number; why: string }>>>> = {
  'scripts/providers/tikhub.ts': {
    '联网的全局名:fetch': { count: 1, why: 'TikHub 数据源取数：地址是 https://api.tikhub.io 加端点，每次发出前先按端点预留预算（P3.c）' },
  },
  'scripts/probe-ig-paging.ts': {
    '联网的全局名:fetch': { count: 1, why: '核 Instagram 翻页的探针：同样只连 https://api.tikhub.io，同样先预留预算' },
  },
  'scripts/lib/task-lock.ts': {
    '模块:worker_threads': { count: 1, why: '任务锁的心跳线程：只拿它起 BEAT_SOURCE 那一段（ADR-263、ADR-264）' },
    '起线程:Worker': { count: 1, why: '导入一次' },
    '起线程:Worker(BEAT_SOURCE)': { count: 1, why: '起一次，起的就是下面另行登记的 BEAT_SOURCE 那一段；换成别的东西、再多一处起线程都红' },
    '字符串里的代码:eval': { count: 1, why: '`eval: true` 是交给 Worker 的选项：跑的就是 BEAT_SOURCE，那一段在下面另行登记、照样逐处核' },
  },
  'scripts/lib/lock-beat-source.ts#BEAT_SOURCE': {
    '模块:worker_threads': { count: 1, why: '心跳线程跟主线收发消息（parentPort、workerData），不起别的线程' },
  },
}

export type SiteKind = '模块' | '动态取模块' | '联网的全局名' | '字符串里的代码' | '进程内部的口' | '起线程' | '全局对象' | '走不下去的引用'
export interface Site { line: number; kind: SiteKind; name: string }
export interface Scan { sites: Site[]; relative: string[] }

const builtinName = (spec: string): string => spec.startsWith('node:') ? spec.slice(5) : spec
const isRelative = (spec: string): boolean => spec.startsWith('./') || spec.startsWith('../')

/** 一份源码里往外连的每一处（行号从 1 起），以及字面量写的相对引用（给 `productFiles` 往下走）。 */
export function outboundSites(path: string, text: string): Scan {
  const ts = typescript()
  const kind = /\.[cm]?js$/.test(path) || path.includes('#') ? ts.ScriptKind.JS : ts.ScriptKind.TS
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind)
  const found: Site[] = [], refs: string[] = []
  const add = (node: Ts.Node, k: SiteKind, name: string) =>
    found.push({ line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, kind: k, name })
  const literalText = (node: Ts.Node | undefined): string | undefined =>
    node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined

  // 运行时不存在的位置：整条只带类型的导入、再导出，类型注解里。类的 `extends (…)` 与 `f<T>` 这种带类型实参的表达式会真跑，不算
  const typeOnly = (node: Ts.Node): boolean => {
    for (let p: Ts.Node | undefined = node.parent; p; p = p.parent) {
      if (ts.isImportDeclaration(p)) return p.importClause?.isTypeOnly === true
      if (ts.isExportDeclaration(p)) return p.isTypeOnly
      if (ts.isImportEqualsDeclaration(p)) return p.isTypeOnly
      if (ts.isExpressionWithTypeArguments(p)) {
        const h = p.parent
        if (!(ts.isHeritageClause(h) && (h.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(h.parent)))) return false
        return true
      }
      if (ts.isTypeNode(p)) return true
    }
    return false
  }
  const wrapped = (node: Ts.Node): boolean => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)
  // 往上跳过括号、类型断言、`!`：`(globalThis as any).x` 的「用法」看的是外面那一层
  const outer = (node: Ts.Node): Ts.Node => wrapped(node.parent) ? outer(node.parent) : node
  const isGlobalObject = (node: Ts.Node): boolean => {
    let n = node
    while (wrapped(n)) n = (n as Ts.ParenthesizedExpression).expression
    return ts.isIdentifier(n) && GLOBAL_OBJECTS.includes(n.text)
  }
  // 名字是不是被直接调用的那个函数：`require('…')`、`x.require('…')`、`getBuiltinModule('…')`、`x.getBuiltinModule('…')`（`import('…')` 在下面另认）
  const loaderCall = (node: Ts.Node): Ts.CallExpression | undefined => {
    const callee = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node
    return ts.isCallExpression(callee.parent) && callee.parent.expression === callee ? callee.parent : undefined
  }

  const moduleUse = (at: Ts.Node, spec: string): void => {
    if (isRelative(spec)) { refs.push(spec); return }
    // 带 `node:` 的只可能是内建模块，不拿去对包名
    const ok = Object.hasOwn(ALLOWED_BUILTINS, builtinName(spec)) || (!spec.startsWith('node:') && Object.hasOwn(ALLOWED_PACKAGES, spec))
    if (!ok) add(at, '模块', builtinName(spec))
  }
  const visit = (node: Ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
      const spec = literalText(node.moduleSpecifier)
      if (spec !== undefined && !typeOnly(node.moduleSpecifier)) moduleUse(node, spec)
    }
    if (ts.isExternalModuleReference(node) && !typeOnly(node)) {
      const spec = literalText(node.expression)
      if (spec !== undefined) moduleUse(node, spec); else add(node, '动态取模块', '')
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = literalText(node.arguments[0])
      if (spec !== undefined) moduleUse(node, spec); else add(node, '动态取模块', '')
    }
    const text = ts.isIdentifier(node) ? node.text : literalText(node)
    if (text !== undefined && !typeOnly(node)) {
      if (NETWORK_GLOBALS.includes(text)) add(node, '联网的全局名', text)
      if (CODE_NAMES.includes(text)) add(node, '字符串里的代码', text)
      if (INTERNAL_NAMES.includes(text)) add(node, '进程内部的口', text)
      if (THREAD_NAMES.includes(text)) {
        // 起线程那一处连着它起的是什么一起记：头一个参数是一个名字就记那个名字，别的写法记「?」；登记表按这个对，换了起的东西就对不上
        const head = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node
        const made = (ts.isNewExpression(head.parent) || ts.isCallExpression(head.parent)) && head.parent.expression === head ? head.parent : undefined
        const first = made?.arguments?.[0]
        add(node, '起线程', made === undefined ? text : `${text}(${first !== undefined && ts.isIdentifier(first) ? first.text : '?'})`)
      }
      if (text === 'createRequire') add(node, '动态取模块', text)
      if (LOADER_NAMES.includes(text)) {
        const call = loaderCall(node)
        if (call === undefined) add(node, '动态取模块', text)
        else {
          const spec = literalText(call.arguments[0])
          if (spec !== undefined) moduleUse(call, spec); else add(call, '动态取模块', '')
        }
      }
    }
    if (ts.isIdentifier(node) && GLOBAL_OBJECTS.includes(node.text) && !typeOnly(node)) {
      const p = node.parent
      // 别的对象上同名的字段（`re.global`、`x.process`）不是全局对象；全局对象自己身上的（`globalThis.globalThis`）是
      const field = (ts.isPropertyAccessExpression(p) && p.name === node && !isGlobalObject(p.expression))
        || ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p)) && p.name === node)
      const use = outer(ts.isPropertyAccessExpression(p) && p.name === node ? p : node), up = use.parent
      const plain = (ts.isPropertyAccessExpression(up) && up.expression === use)
        || (ts.isElementAccessExpression(up) && up.expression === use && literalText(up.argumentExpression) !== undefined)
      if (!field && !plain) add(node, '全局对象', node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return { sites: found, relative: refs }
}

/** 登记在 `CODE_IN_STRINGS` 里的那个常量的原文：必须是一个不带插值的字符串，否则答不了它跑的是什么。 */
export function codeInString(path: string, text: string, constName: string): string | undefined {
  const ts = typescript()
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let found: string | undefined
  const visit = (node: Ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === constName && node.initializer
        && (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer))) found = node.initializer.text
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

/**
 * `package.json` 里每一条命令必须整条对上认得的几种形状之一，认不出的列进 `unknown`（测试据此红），不当成「没有入口」：
 * - 用户跑的入口：`node --env-file-if-exists=.env node_modules/.bin/tsx scripts/<名字>.ts` —— 带着用户的 `.env`（接口密钥）跑；
 * - 开发用的：`tsx scripts/check/<名字>.ts`（可带 `--` 开头的参数）、`tsx scripts/test.ts`、`tsc --noEmit`、`npm run <名字>`、`npm test` 用 `&&` 串起来的一串。
 */
export const COMMAND_SHAPES: readonly { kind: 'entry' | 'dev'; shape: RegExp }[] = [
  { kind: 'entry', shape: /^node --env-file-if-exists=\.env node_modules\/\.bin\/tsx (scripts\/[a-z0-9-]+\.ts)$/ },
  { kind: 'dev', shape: /^tsx scripts\/check\/[a-z0-9-]+\.ts( --[a-z-]+)*$/ },
  { kind: 'dev', shape: /^tsx scripts\/test\.ts$/ },
  { kind: 'dev', shape: /^tsc --noEmit$/ },
  { kind: 'dev', shape: /^npm (run [a-z0-9:-]+|test)( && npm (run [a-z0-9:-]+|test))*$/ },
]
export function productEntries(packageJsonText: string): { entries: string[]; unknown: string[] } {
  const scripts = (JSON.parse(packageJsonText) as { scripts?: Record<string, string> }).scripts ?? {}
  const seen = new Set<string>(), odd: string[] = []
  for (const [name, command] of Object.entries(scripts)) {
    const hit = COMMAND_SHAPES.find(c => c.shape.test(command))
    if (hit === undefined) odd.push(name)
    else if (hit.kind === 'entry') seen.add(hit.shape.exec(command)![1])
  }
  return { entries: [...seen].sort(), unknown: odd }
}

/**
 * 相对引用落到哪个文件：只认写 `.js`、同名 `.ts` 在的那一种（tsx 这样找；产品代码今天的相对引用全是这一种）。
 * 别的写法（不带扩展名、`.ts`、`index`、`.mjs`）各家找法有分叉，不去模仿，给 undefined，记成走不下去。
 */
export function resolveRelative(from: string, spec: string, exists: (path: string) => boolean): string | undefined {
  const base = posix.normalize(posix.join(posix.dirname(from), spec))
  if (!base.endsWith('.js')) return undefined
  const ts = base.slice(0, -'js'.length) + 'ts'
  return exists(ts) ? ts : undefined
}

export interface Product { files: string[]; sites: Map<string, Site[]> }

/** 从入口顺着相对引用走到底：走到的文件（含登记的字符串代码，记作「文件#常量名」）与各自记下的每一处。 */
export function productFiles(entries: readonly string[], read: (path: string) => string | undefined): Product {
  const byFile = new Map<string, Site[]>()
  const queue = [...entries]
  while (queue.length > 0) {
    const file = queue.shift()!
    if (byFile.has(file)) continue
    const text = read(file)
    if (text === undefined) { byFile.set(file, [{ line: 0, kind: '走不下去的引用', name: file }]); continue }
    const scan = outboundSites(file, text)
    for (const spec of scan.relative) {
      const to = resolveRelative(file, spec, p => read(p) !== undefined)
      if (to === undefined) scan.sites.push({ line: 0, kind: '走不下去的引用', name: spec })
      else queue.push(to)
    }
    byFile.set(file, scan.sites)
    const constName = Object.hasOwn(CODE_IN_STRINGS, file) ? CODE_IN_STRINGS[file] : undefined
    if (constName !== undefined) {
      const code = codeInString(file, text, constName)
      const key = `${file}#${constName}`
      byFile.set(key, code === undefined ? [{ line: 0, kind: '走不下去的引用', name: `${constName}（不是一个不带插值的字符串）` }]
        // 那一段里的相对引用没有可以照着找的目录（线程按什么找由 Node 定），一律记「走不下去」，不悄悄丢掉
        : (scan => [...scan.sites, ...scan.relative.map(spec => ({ line: 0, kind: '走不下去的引用' as const, name: spec }))])(outboundSites(key, code)))
    }
  }
  return { files: [...byFile.keys()].sort(), sites: byFile }
}

/** 判：每一处都要登记在它那个文件名下、个数对得上；登记了却不在产品代码里、个数对不上的也列出来。空表就是没有不对。 */
export function judgeOutbound(product: Product, doors: typeof DOORS = DOORS): string[] {
  const problems: string[] = []
  for (const file of product.files) {
    const counted = new Map<string, Site[]>()
    for (const s of product.sites.get(file) ?? []) counted.set(`${s.kind}:${s.name}`, [...counted.get(`${s.kind}:${s.name}`) ?? [], s])
    const registered = Object.hasOwn(doors, file) ? doors[file] : {}
    for (const [key, at] of counted) {
      const door = Object.hasOwn(registered, key) ? registered[key] : undefined
      const lines = at.map(s => s.line).join('、')
      if (door === undefined) problems.push(`${file} 第 ${lines} 行：${key} 没有登记`)
      else if (door.count !== at.length) problems.push(`${file} 第 ${lines} 行：${key} 登记的是 ${door.count} 处，实际 ${at.length} 处`)
    }
    for (const key of Object.keys(registered)) if (!counted.has(key)) problems.push(`${file}：登记了 ${key}，实际一处没有`)
  }
  for (const file of Object.keys(doors)) if (!product.sites.has(file)) problems.push(`${file}：登记了，却不在产品代码里`)
  return problems
}

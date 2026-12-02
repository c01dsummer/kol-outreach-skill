/**
 * 自检组之间共享的运行态，`needs` 有没有写全 —— 按语法树扫 `selfcheck.ts`。
 *
 * 完整自检拆进程之后（ADR-132），`needs` 连通的族是派工单位：同一族在同一个进程里、按登记顺序跑，
 * 不同族各在各的进程里，各有一份模块级变量、各有一个 `tmp`。一组读了别族的组写下的东西，
 * 拆进程跑时它读到的就是初始值 —— 被 `if (dir) { … }` 守着的那一节会整节静默跳过，自检照样全绿
 * （`group-rule.ts` 的 `wanted` 头上那段）。单进程整跑时这种漏写照样成立，所以拆进程之前没人看得见。
 *
 * 扫的是什么：
 * - **状态** = 顶层声明的非函数绑定。组里给它赋值（含解构赋值的目标、for-of／for-in 的循环变量）、
 *   `++`／`--`、`delete`、改它（或它的别名）的属性、调它会改自己的方法（`add`、`push`…），算写；
 *   其余提到它，算读。
 * - **`tmp` 下的固定路径** = 顶层 `const x = join(tmp, '字面量', …)`，以及组里直接写的
 *   `join(tmp, '字面量', …)`。谁写谁读源码里看不出（多半是子进程在写），提到就算又读又写；
 *   一条路径是另一条的上级目录也算碰到同一处。
 * - **经由顶层函数**：组里提到一个顶层函数（调用或当实参传），它（及它再提到的顶层函数）读写的
 *   都记到这一组头上。
 * - 名字按作用域认（编译器的符号表）：组里一个同名的局部变量不是那个顶层绑定。
 *
 * 判三种（写方 ≠ 读方）：
 * - `family`：写方与读方不在同一族 —— **完整跑**拆进程时读方拿不到写方那一份。
 * - `closure`：同一族，读方只读不写、而它的 `needs` 闭包里没有写方 —— `--only` 点它时写方不跑。
 *   自己也写这份状态的组（惰性建夹具的那种）、碰同一路径的组，不在这一种里判：看不出谁靠谁。
 * - `order`：同一族，读方只读不写、而它登记在写方之前 —— 族内与选跑都按登记顺序跑，读方跑的时候
 *   写方还没跑（ADR-131 第 211 行）。不判的那两种同上 —— 所以经 `tmp` 下的路径交出去的结果，
 *   登记先后没人判（欠条现挂在 ADR-212「只读的组先登记、读别组文件没人判先后」）。`needs` 指向登记在后的组本身不报：
 *   拉着合法对照一起跑、却不读它写的东西的组今天就有（ADR-131 发现二）。与 `closure` 各判各的。
 *
 * 子进程交回、父进程合并的那几样（`MERGED`）各进程各写一份、由合并收回，写不算共享；
 * 组里**读**它们另判（`merged`）：拆进程后一组只看得见本进程那一份。
 *
 * ⚠️ 看不见的（这些仍只有真跑才证得了，ADR-99 第二节）：拿 `tmp` 下的目录当当前目录起的子进程按相对路径
 * 读写的文件（`memory/creators.json` 那一类）—— 这一种由完整自检收尾时补核，见文件末尾 `judgeCwds`（ADR-212）；拼出来的路径（模板串、变量，`join(tmp, 非字面量)`
 * 静默放过，不进 `problems`）；经由实参或返回值交出去之后再被改的对象（`Object.assign(S, …)`、
 * `S.get(k)!.add(…)` 都记成读）；对象方法、条件表达式里的函数体；`process.env`、`globalThis`、
 * import 进来的模块的状态；顶层收尾段读组写下的东西。**扫描绿只说明扫得见的共享都在 `needs` 里。**
 *
 * 报出来之后怎么回应：读方漏了写方，就把写方补进读方的 `needs`；读方登记在写方之前，
 * 就把读方挪到写方之后。同一份状态有几个写方、读方只靠登记在前的那个时，`order` 照样报后面那个，
 * 这时挪不对：让读方读一份只有它靠的那个写方写的状态（与 `closure` 一样有意保守，真源码今天没有这一种）。两族各自建、各自用同一处（`tmp` 下同名的落点、惰性夹具）也会报 —— 这是规则有意保守：改成各组各用各的路径或状态，
 * **不要补一条假依赖**让两族并成一族，那只会静默降低拆进程的并行度。
 */
import type * as Ts from 'typescript'
import { createRequire } from 'node:module'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Group, type ShardReport, families, wanted } from './group-rule.js'

/**
 * 子进程交回、父进程合并的那几样。类型钉在 `ShardReport` 的字段上：想把别的名字塞进来让这道
 * 检查闭嘴，得先让子进程把它交回、让父进程合并它。
 */
export const MERGED: readonly Exclude<keyof ShardReport, 'groups'>[] = ['failed', 'claimed', 'covered', 'cwds']

/** 会改调用对象自己的方法 —— 调了算写 */
const MUTATORS = new Set(['add', 'set', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift',
  'splice', 'sort', 'reverse', 'fill', 'copyWithin'])

export interface Share { state: string; writer: string; reader: string }
export interface ShareFault extends Share { kind: 'family' | 'closure' | 'order' | 'merged' }
/** 一组（连同它提到的顶层函数）读了什么、写了什么 */
export interface Effect { reads: ReadonlySet<string>; writes: ReadonlySet<string> }
export interface ShareJudgement {
  /** 全部「写方 → 碰到它的另一组」配对，同族的也在内 —— 给调用方做阳性对照 */
  pairs: Share[]
  faults: ShareFault[]
}
export interface ShareScan extends ShareJudgement {
  groups: Group[]
  effects: ReadonlyMap<string, Effect>
  /** 扫不了的形状 —— 扫不了不能当成没共享 */
  problems: string[]
}

export function scanShares(source: string, root = 'tmp', merged: readonly string[] = MERGED): ShareScan {
  const ts = createRequire(import.meta.url)('typescript') as typeof Ts
  const name = 'selfcheck.ts'
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true)
  const host: Ts.CompilerHost = {
    getSourceFile: f => f === name ? file : undefined,
    getDefaultLibFileName: () => 'lib.d.ts', writeFile: () => {}, getCurrentDirectory: () => '/',
    getCanonicalFileName: f => f, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
    fileExists: f => f === name, readFile: () => undefined,
  }
  const checker = ts.createProgram([name], { noLib: true, noResolve: true, types: [] }, host).getTypeChecker()
  const symbolOf = (id: Ts.Identifier): Ts.Symbol | undefined =>
    ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
      ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id)
  const literal = (n: Ts.Node | undefined): string | undefined =>
    n !== undefined && ts.isStringLiteralLike(n) ? n.text : undefined
  const problems: string[] = []

  // ── 顶层：哪些是函数（经由它传递），哪些是状态，哪些是 tmp 下的固定路径 ──
  const helpers = new Map<Ts.Symbol, Ts.Node>()
  const states = new Map<Ts.Symbol, string>()
  let base: Ts.Symbol | undefined
  const PATH = `${root}/`
  const fixedPath = (n: Ts.Node | undefined): string | undefined => {
    if (n === undefined || !ts.isCallExpression(n) || !ts.isIdentifier(n.expression)) return undefined
    if (!['join', 'resolve'].includes(n.expression.text)) return undefined
    const [first, ...rest] = n.arguments
    if (first === undefined || !ts.isIdentifier(first) || base === undefined || symbolOf(first) !== base) return undefined
    const parts = rest.map(literal)
    return parts.length && parts.every(p => p !== undefined) ? PATH + parts.join('/') : undefined
  }
  const names = (b: Ts.BindingName): Ts.Identifier[] => ts.isIdentifier(b) ? [b]
    : b.elements.flatMap(e => ts.isOmittedExpression(e) ? [] : names(e.name))
  for (const st of file.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) {
      const s = checker.getSymbolAtLocation(st.name)
      if (s) helpers.set(s, st)
    }
    if (!ts.isVariableStatement(st)) continue
    for (const d of st.declarationList.declarations) {
      const init = d.initializer
      if (ts.isIdentifier(d.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
        const s = checker.getSymbolAtLocation(d.name)
        if (s) helpers.set(s, init)
        continue
      }
      for (const id of names(d.name)) {
        const s = checker.getSymbolAtLocation(id)
        if (!s) continue
        states.set(s, fixedPath(init) ?? id.text)
        if (id.text === root) base = s
      }
    }
  }
  if (base === undefined) problems.push(`顶层没有 ${root} 这个绑定，${root} 下的固定路径一条都扫不了`)

  // ── 一个函数体直接读写了什么、提到了哪些顶层函数 ──
  interface Touch { reads: Set<string>; writes: Set<string>; calls: Set<Ts.Symbol> }
  /** `const completed = renderInputCompleted` 这种别名：经由它改属性，算改那份状态 */
  const aliases = new Map<Ts.Symbol, string>()
  const bare = (e: Ts.Expression): Ts.Expression =>
    ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)
      || ts.isSatisfiesExpression(e) ? bare(e.expression) : e
  /** 这一处提到它，是不是在写它。`deep`：只认改属性、调会改自己的方法（别名自己被重新赋值不算） */
  const writes = (id: Ts.Identifier, deep: boolean): boolean => {
    let n: Ts.Node = id
    const up = (p: Ts.Node): boolean => (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p))
      && p.expression === n || ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p)
      || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)
    while (up(n.parent)) n = n.parent
    const member = ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)
    if (deep && !member) return false
    const p = n.parent
    if (!deep) {
      // 解构赋值的目标、for-of／for-in 的循环变量：写的就是这个绑定本身
      let t: Ts.Node = n
      while (ts.isShorthandPropertyAssignment(t.parent) || ts.isSpreadElement(t.parent) || ts.isSpreadAssignment(t.parent)
             || (ts.isPropertyAssignment(t.parent) && t.parent.initializer === t)
             || ts.isArrayLiteralExpression(t.parent) || ts.isObjectLiteralExpression(t.parent)) t = t.parent
      if (t !== n && ts.isBinaryExpression(t.parent) && t.parent.left === t
          && t.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return true
      if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === n) return true
    }
    if (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
        && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true
    if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p))
        && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) return true
    if (ts.isDeleteExpression(p)) return true
    return ts.isCallExpression(p) && p.expression === n && ts.isPropertyAccessExpression(n) && MUTATORS.has(n.name.text)
  }
  const touches = (body: Ts.Node): Touch => {
    const t: Touch = { reads: new Set(), writes: new Set(), calls: new Set() }
    const visit = (n: Ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const init = bare(n.initializer)
        const from = ts.isIdentifier(init) ? symbolOf(init) : undefined
        const state = from === undefined ? undefined : states.get(from) ?? aliases.get(from)
        const self = checker.getSymbolAtLocation(n.name)
        if (state !== undefined && self !== undefined && !state.startsWith(PATH)) aliases.set(self, state)
      }
      const path = fixedPath(n)
      if (path !== undefined) { t.reads.add(path); t.writes.add(path) }
      if (ts.isIdentifier(n)) {
        const s = symbolOf(n)
        if (s !== undefined && helpers.has(s)) t.calls.add(s)
        const direct = s === undefined || s === base ? undefined : states.get(s)
        const via = s === undefined ? undefined : aliases.get(s)
        const state = direct ?? via
        if (state !== undefined && state.startsWith(PATH)) { t.reads.add(state); t.writes.add(state) }
        else if (state !== undefined) (writes(n, direct === undefined) ? t.writes : t.reads).add(state)
      }
      ts.forEachChild(n, visit)
    }
    visit(body)
    return t
  }

  // ── 顶层函数的读写传递闭包（不动点） ──
  const viaHelpers = new Map([...helpers].map(([s, body]) => [s, touches(body)]))
  const absorb = (t: Touch): boolean => {
    let grew = false
    for (const c of [...t.calls]) {
      const u = viaHelpers.get(c)!
      for (const [from, to] of [[u.reads, t.reads], [u.writes, t.writes]] as const) {
        for (const x of from) if (!to.has(x)) { to.add(x); grew = true }
      }
      for (const x of u.calls) if (!t.calls.has(x)) { t.calls.add(x); grew = true }
    }
    return grew
  }
  for (let grew = true; grew;) {
    grew = false
    for (const t of viaHelpers.values()) if (absorb(t)) grew = true
  }

  // ── 组：只认顶层的 group('字面量', ['字面量'…], () => {…}) ──
  const groups: Group[] = []
  const effects = new Map<string, Touch>()
  const topLevel = new Set(file.statements.filter(ts.isExpressionStatement).map(s => s.expression))
  const findGroups = (n: Ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'group') {
      const [idArg, needsArg, fn] = n.arguments
      const id = literal(idArg)
      const needs = needsArg !== undefined && ts.isArrayLiteralExpression(needsArg)
        ? needsArg.elements.map(literal) : undefined
      const where = `第 ${file.getLineAndCharacterOfPosition(n.getStart()).line + 1} 行的 group(…)`
      if (!topLevel.has(n)) problems.push(`${where}不在顶层，扫不了`)
      else if (id === undefined || needs === undefined || needs.some(x => x === undefined)
               || fn === undefined || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
        problems.push(`${where}不是 group('字面量', ['字面量'…], () => {…}) 的形状，扫不了`)
      } else {
        groups.push({ id, needs: needs as string[] })
        const t = touches(fn)
        absorb(t)
        effects.set(id, t)
      }
    }
    ts.forEachChild(n, findGroups)
  }
  findGroups(file)
  // needs 指到没扫到的组（那一组形状扫不了被跳过，或名字写错）也是扫不了：报出来、去掉那条边再判。
  // 留着那条边的话族划分当场抛，同一次扫出的别的 problems 全丢，报错还指着用它的那一组
  const known = new Set(groups.map(g => g.id))
  const judged = groups.map(g => {
    const unknown = g.needs.filter(x => !known.has(x))
    for (const x of unknown) problems.push(`组 ${g.id} 的 needs 里的 ${x} 没有扫到对应的组，扫不了`)
    return unknown.length ? { ...g, needs: g.needs.filter(x => known.has(x)) } : g
  })
  return { groups: judged, effects, problems, ...judgeShares(judged, effects, root, merged) }
}

/**
 * 只判不扫：同一份读写，换一套 `needs` 再判一遍 —— 调用方拿真源码扫出的读写做阳性对照时，
 * 不必改源码文本、再扫一遍。
 */
export function judgeShares(groups: readonly Group[], effects: ReadonlyMap<string, Effect>,
  root = 'tmp', merged: readonly string[] = MERGED): ShareJudgement {
  const PATH = `${root}/`
  // `tmp` 本身也是一处路径：子进程拿它当当前目录时（`judgeCwds`），碰到的是整个 `tmp`
  const isPath = (s: string): boolean => s === root || s.startsWith(PATH)
  const familyOf = new Map<string, number>()
  families(groups).forEach((f, i) => { for (const id of f) familyOf.set(id, i) })
  const registered = new Map(groups.map((g, i) => [g.id, i]))
  const overlap = (a: string, b: string): boolean =>
    a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
  const pairs: Share[] = [], faults: ShareFault[] = []
  for (const w of groups) for (const state of effects.get(w.id)!.writes) {
    if (merged.includes(state)) continue
    for (const r of groups) {
      if (r.id === w.id) continue
      const e = effects.get(r.id)!
      const hit = isPath(state)
        ? [...e.writes].find(x => isPath(x) && overlap(x, state))
        : e.reads.has(state) || e.writes.has(state) ? state : undefined
      if (hit === undefined) continue
      const pair = { state, writer: w.id, reader: r.id }
      pairs.push(pair)
      if (familyOf.get(w.id) !== familyOf.get(r.id)) faults.push({ ...pair, kind: 'family' })
      else if (!isPath(state) && !e.writes.has(state)
               && !wanted(groups, [r.id])!.has(w.id)) faults.push({ ...pair, kind: 'closure' })
      if (familyOf.get(w.id) === familyOf.get(r.id) && !e.writes.has(state) && !isPath(state)
          && registered.get(w.id)! > registered.get(r.id)!) faults.push({ ...pair, kind: 'order' })
    }
  }
  for (const g of groups) for (const state of effects.get(g.id)!.reads) {
    if (merged.includes(state)) faults.push({ state, writer: '各进程', reader: g.id, kind: 'merged' })
  }
  return { pairs, faults }
}

/**
 * 一个子进程的当前目录落在 `tmp` 底下的哪一处：交回相对 `tmp` 的路径（`tmp` 本身是空串），
 * 不在 `tmp` 底下（仓库根、系统临时目录里另建的目录）交回 `undefined`。
 * `tmp` 与当前目录都按真实路径比：macOS 的 `/tmp` 是 `/private/tmp` 的软链，有的组拿 `realpathSync`
 * 过的目录起子进程；`tmp` 里的软链也按它指向的那一处记。取不到真实路径（目录不在）时按原样比。
 */
export function cwdUnder(tmp: string, cwd: string, real: (p: string) => string = p => p): string | undefined {
  // 两边都取真实路径再比：`tmp` 在软链底下（macOS 的 /tmp）、或子进程经 `tmp` 里的软链起，
  // 记下的都是它真正落在的那一处 —— 同一个目录不会因为叫法不同记成两处、躲过对照
  const base = safe(real, resolve(tmp))
  const here = safe(real, resolve(cwd))
  const rel = relative(base, here)
  if (rel === '') return ''
  // 只认 `..` 这一整段：`tmp` 底下一个叫 `..foo` 的目录仍在底下
  if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return rel.split(sep).join('/')
  return undefined
}
const safe = (real: (p: string) => string, p: string): string => { try { return real(p) } catch { return p } }

/**
 * 起子进程那一次的参数里，子进程在哪个目录起（自检记当前目录那一处用，ADR-212；从 `selfcheck.ts` 挪出来，好让需求测试守着，ADR-264 之后那条）：
 * 选项是第一个既不是数组也不是 URL 的对象（`fork(new URL(…), args, { cwd })` 的模块路径可以是 URL）；
 * 它的 `cwd` 不在或是 null 时，子进程在 `here`（本进程此刻的当前目录）起；`cwd` 是 URL 时取它的文件路径
 */
export function launchCwd(args: readonly unknown[], here: string): string {
  const options = args.find(x => typeof x === 'object' && x !== null && !Array.isArray(x) && !(x instanceof URL)) as { cwd?: unknown } | undefined
  const raw = options?.cwd
  return raw === undefined || raw === null ? here : raw instanceof URL ? fileURLToPath(raw) : String(raw)
}

/** 记一笔：正在跑某一组、子进程落在 `tmp` 底下时，记到那一组名下；不在哪一组里（顶层、收尾段）或不在 `tmp` 底下的不记 */
export function noteCwd(cwds: Map<string, Set<string>>, group: string | undefined, at: string | undefined): void {
  if (group === undefined || at === undefined) return
  cwds.set(group, (cwds.get(group) ?? new Set()).add(at))
}

/**
 * 完整跑收尾时对照当前目录，交回不成立的每一处（空数组是成立）。
 * 先看阳性对照：`control.group` 那一组在 `control.dir` 起的子进程要记得下来 —— 记账没接上时一笔都记不下，对照就是空转、照样绿。
 * 对照成立才判：`judge` 拿到合并好的当前目录，交回扫不了的与报出的重叠；它抛了，记成一处「抛了」
 */
export function cwdFindings(cwds: ReadonlyMap<string, ReadonlySet<string>>, control: { group: string; dir: string | undefined },
  judge: (cwds: Map<string, string[]>) => { problems: readonly string[]; faults: readonly ShareFault[] }): string[] {
  if (control.dir === undefined || cwds.get(control.group)?.has(control.dir) !== true)
    return [`阳性对照没成立：${control.group} 那一组在 tmp/${control.dir ?? '（不在 tmp 底下）'} 里起的子进程没记下来，当前目录的记账没接上`]
  try {
    const r = judge(new Map([...cwds].map(([id, dirs]) => [id, [...dirs]])))
    return [...r.problems.map(p => `扫不了：${p}`), ...r.faults.map(f => `${f.writer} 碰到的 ${f.state} 与 ${f.reader} 那一族碰到的重叠（${f.kind}）`)]
  } catch (e) { return [`抛了：${e instanceof Error ? e.message : String(e)}`] }
}

/**
 * 补上扫描看不见的那一条通道：**拿 `tmp` 下的目录当当前目录起的子进程，按相对路径读写的文件**
 * （ADR-134 第二节第一条，ADR-212）。源码里看不出子进程读写了什么，但看得出、也记得下它在哪个目录里起 ——
 * 完整自检跑的时候，每组起的每个子进程的当前目录都记一笔（`cwds`：组 → 相对 `tmp` 的路径，空串是 `tmp` 本身）。
 *
 * 判法与 `tmp` 下的固定路径同一套（`judgeShares`）：当前目录算这一组又读又写了那一处 ——
 * 子进程在那里按相对路径能碰到它底下的任何东西；与别族的组碰到的路径（固定路径或当前目录）
 * 一处是另一处的上级目录、或相同，就报 `family`。`tmp` 本身当当前目录，碰到的是整个 `tmp`。
 *
 * 交回的是合进当前目录之后**整份**判下来的结论，扫描本来就报的也在里面（真源码上那一份今天是空的，
 * 由需求测试 `h-group-share-real` 守着）。`effects` 不改：合进去的是一份副本。
 *
 * 报出来之后的回应与第二节一样：给那一组一个只归它用的目录当当前目录，**不补假依赖**。
 */
export function judgeCwds(groups: readonly Group[], effects: ReadonlyMap<string, Effect>,
  cwds: ReadonlyMap<string, readonly string[]>, root = 'tmp', merged: readonly string[] = MERGED): ShareJudgement {
  const known = new Set(groups.map(g => g.id))
  const stray = [...cwds.keys()].filter(id => !known.has(id))
  if (stray.length) throw new Error(`记下了当前目录、却不在组表里的组：${stray.join('、')}`)
  const joined = new Map<string, Effect>()
  for (const g of groups) {
    const e = effects.get(g.id)
    if (e === undefined) throw new Error(`组 ${g.id} 没有扫出读写`)
    const here = (cwds.get(g.id) ?? []).map(rel => rel === '' ? root : `${root}/${rel}`)
    joined.set(g.id, { reads: new Set([...e.reads, ...here]), writes: new Set([...e.writes, ...here]) })
  }
  return judgeShares(groups, joined, root, merged)
}

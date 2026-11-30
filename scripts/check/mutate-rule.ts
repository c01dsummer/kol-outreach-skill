/**
 * 变异跑完一次之后的判定 —— 抽出来是为了它能被测(它自己也在判定模块的名单上)。
 *
 * 「被抓到」原先的定义是「进程以非零退出」。评审指出这太宽:一个把进程弄崩的变异
 * (语法错、`TypeError`)也算被抓到,而崩溃不是任何一条断言的功劳。自己撞过:M-H12-b
 * 最初删掉整个 if 块、留下一个悬空的右花括号,`mutate` 照样报「被抓到」。
 *
 * 四态,不压成三态:
 *
 * | 状态 | 判据 |
 * |---|---|
 * | `caught` | 非零退出,打出了那个验证者的失败汇总,而且点了名的话名单里**每一条**都红了 |
 * | `elsewhere` | 断言确实红了,**但 `kills` 点名的那些里至少有一条没红** |
 * | `crashed` | 非零退出但没有汇总,或者这一次出过进程级的失败 |
 * | `survived` | 零退出 |
 *
 * **一条例外:见齐就停的那一次。** 它是被我们主动杀掉的,退出码和汇总都拿不到,
 * 于是不问这两样,改问「点名的那些是不是真的都红过、而且没有记号」—— 那几行
 * 不带记号的 `✗ <名字>` 比「打出了汇总」这个代理更硬(见 `judgeRun`)。
 *
 * `elsewhere` 单成一态,是因为另外三条路都错:压进 `caught` 会让人以为那条夹具有效,
 * 压进 `survived` 或 `crashed` 又都是假话 —— 它确实被某条断言抓到了,只是不是那一条。
 *
 * 这道检查**没有死亡条件,而那是判过的结论、不是漏了** —— 理由记在 ADR-85。
 */
import type * as Ts from 'typescript'
import { createRequire } from 'node:module'
import { type GitAsk, resolveBaseline } from './size-rule.js'
import { type Group, wanted } from './group-rule.js'
import { SELFCHECK_FIXTURE_MARK, SELFCHECK_PROCESS_MARK } from './verifier-rule.js'
import { duplicateIds } from './attribution-rule.js'

let compiler: typeof Ts | undefined
const typescript = (): typeof Ts => compiler ??= createRequire(import.meta.url)('typescript') as typeof Ts

/** 一个验证者:跑哪个脚本,失败汇总长什么样,进程级失败带什么记号,哪些调用给夹具起名。 */
export interface Verifier {
  script: string
  summary: RegExp
  /** 正常代码跑完子集的汇总；基线不能只凭退出码 0 认作测到了断言。 */
  subsetSuccess: RegExp
  /** 不填就是这个验证者分不出「进程级失败」与「断言红了」(`test` 就是) */
  processMark?: string
  /** 不填就是这个验证者分不出「夹具没造对」与「断言红了」(`test` 就是) */
  fixtureMark?: string
  /**
   * 哪些调用**声明**一条夹具的名字 —— 清册只认这些调用的第一个字面量实参。
   *
   * 门槛是「这个名字有没有可能满足 `kills`」,不是「有没有起过名」(评审指出)。
   * 自检的 `run` / `runBoth` / `runTool` 起过名,可它们失败时只打
   * `✗ <名字>（进程）：…` —— `killsMatched` 认的是 `<名字>` 或 `<名字>：`,
   * 对不上;就算对上了,`judgeRun` 见了记号也整次判 `crashed`。
   * **登记它们等于放行一批永远得不到 `caught` 的点名**,正是这道闸要拦的。
   */
  declares: string[]
}

/**
 * 认得的验证者。变异的 `by` 缺省 `test` —— 不写的那些逐字保持今天的行为。
 *
 * **判定认的是验证者自成一行的失败汇总,而每个验证者的汇总不一样**:自检打的是
 * `✗ 脚本自检：N 项失败`,测试打的是 `N 个失败`。所以「跑哪个脚本」和「它的汇总长什么样」
 * 在同一处声明 —— 分开放的话,换一边不换另一边的症状是「它真的红了,却被判成崩了」。
 *
 * 用 `Record` 不用 `as const` 加 `keyof typeof`(与 `verifier-rule.ts` 的 `SELFCHECK_TOOLS`
 * 有意不同):那张表的消费方是 TS 代码,而 `by` 是从 JSON 读进来的字符串,编译期不在场。
 * 认不得的名字只能在运行时拦,写成 `keyof` 只会让人以为有一道并不存在的编译期保证。
 */
export const VERIFIERS: Record<string, Verifier> = {
  test: {
    script: 'scripts/test.ts',
    summary: /(^|\n)\d+ 个失败\s*(\n|$)/,
    subsetSuccess: /(^|\n)全部通过（执行 [1-9]\d* 条断言；覆盖 \d+ 条需求）\s*(\n|$)/,
    declares: ['eq', 'ok'],
  },
  selfcheck: {
    script: 'scripts/check/selfcheck.ts',
    summary: /(^|\n)✗ 脚本自检：\d+ 项失败\s*(\n|$)/,
    subsetSuccess: /(^|\n)✓ 脚本自检（只跑 [1-9]\d* 组）：点名的那几组都跑完了，一条断言都没红\s*(\n|$)/,
    processMark: SELFCHECK_PROCESS_MARK,
    fixtureMark: SELFCHECK_FIXTURE_MARK,
    declares: ['endPath', 'named'],
  },
}

/**
 * 这条变异跑的时候会不会见齐就停：有 `kills`，且不是「需求测试 ＋ 选了组」。
 *
 * 需求测试的选跑组含有 finally 清理临时目录，见齐即杀会跳过 finally，后续变异便可能读到上一条留下的文件；
 * 所以那一类让它自行跑完，照常核对具名失败。自检和未归组的旧路径见齐即停。
 * `mutate.ts` 的 `stopIfSeen` 与启动数的判定（`launch-rule.ts`，ADR-145）共用这一处：判定立的规矩，
 * 要是停法管不到的，账面上的「会停」与实际不停就各说各的。
 */
export function stopsEarly(verifier: Verifier, kills: readonly string[] | undefined,
  only: readonly string[] | undefined): boolean {
  return kills !== undefined && !(only !== undefined && verifier === VERIFIERS.test)
}

/** 施加任何变异之前，正常代码的同一子集必须实际跑完且全绿。 */
export function baselineFault(status: number | null, output: string, verifier: Verifier): string | undefined {
  if (status !== 0) return `退出码 ${status === null ? '无（被信号终止）' : status}`
  if (!verifier.subsetSuccess.test(output)) return '没有正常完成的子集汇总'
  return undefined
}

/** 这一次运行里,有没有过一条带**这个记号**的失败 —— 哪一种记号由调用方给。 */
export function processFailed(output: string, mark: string): boolean {
  return output.split('\n').some(l => l.trimStart().startsWith('✗ ') && l.includes(mark))
}

/**
 * 自检源码里**记号该打却没打**的那几处诊断 —— 按语法树找，两种记号各交回一串说明，空的就是都打了。
 *
 * 判定认记号（上面那条 `processFailed`），可记号是自检那边打的：那边哪一句漏了，判定就把
 * 「夹具废了」「进程崩了」当成断言红了、记成被抓到。`selfcheck.ts` 在验证基础设施的闭包里，
 * 指名自检的变异施在它上面会被「自己验自己」拦下，所以这一半只能由需求测试静态地问
 * （ADR-70「自检的诊断真带着记号：需求测试按语法树问」）。问两件：
 *
 * - **说了「夹具没造对」的，要带夹具记号。** 一个串或模板串的某一段里有这几个字，往上最近的
 *   那个调用又是 `console.error` 或 `named`，它就得带着 `SELFCHECK_FIXTURE_MARK`。
 *   字是说给人看的「这条夹具废了」，记号是说给判定看的同一件事，两边要对得上。
 * - **`runBoth` 里的每一句 `console.error` 都要带进程记号。** 起进程的夹具都走它，进程级失败
 *   就是它报的。源码里找不到 `runBoth`，或它里面一句 `console.error` 都没有，也报 ——
 *   改了名、挪了地方，不能让这一条悄悄变成空的。
 *
 * **「带着」指打在 ✗ 那一行上**，因为 `processFailed` 只认以「✗ 」开头的那一行：把实参按源码先后拆成拼接（`+`）
 * 与模板串的一段一段，光秃秃的那个名字自己是一段，又落在去掉行首空白后以「✗ 」开头的那一行上，才算 ——
 * 落在换行之后、或落在 ✗ 那一行之前的行上，都不算。
 * 包在别的表达式里的（`String(记号)`、`条件 ? 记号 : ''`、`记号.length`）、`别的对象.记号`
 * 都不算一段；按语法树而不是按正则，注释里写着这几个字的也不是诊断。
 * `phraseSites` 是查过的「说了这几个字」的诊断有几句，调用方拿它判这一条是不是空的。
 *
 * ⚠️ 看不见的，照实列：
 * - 它认的是「说了这几个字」，不是「夹具废了」：用别的字说夹具废了的那些带夹具记号的诊断，这里不问。
 * - 不走 `runBoth` 报进程失败的那几处（拆进程跑之类），这里不问。
 * - 先存进变量再印的、中间隔了别的调用的（`[…].join()`、`String(…)`）、不是直接写 `console.error`
 *   或 `named` 的（别名、`process.stderr.write`、`console['error']`），这几个字都看不见。
 * - 拿 `named` 去断言**别人的输出**里有这几个字，会被当成一句诊断、报没带记号（宁可多报）。
 * - 同名的 `runBoth` 不止一个时只看文档里头一个。
 */
export function unmarkedDiagnostics(source: string): { fixture: string[]; process: string[]; phraseSites: number } {
  const ts = typescript()
  const tree = ts.createSourceFile('selfcheck.ts', source, ts.ScriptTarget.Latest, true)
  const lineOf = (node: Ts.Node) => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1
  const consoleError = (call: Ts.CallExpression) => ts.isPropertyAccessExpression(call.expression)
    && ts.isIdentifier(call.expression.expression) && call.expression.expression.text === 'console'
    && call.expression.name.text === 'error'
  /**
   * 记号打没打在 ✗ 那一行上：实参拆成一段一段，按先后拼出「到这儿为止的这一行」，这个名字自己是一段、
   * 又落在去掉行首空白后以「✗ 」开头的那一行上才算。`named` 自己先打「✗ 」，所以它从那一行起算；
   * 认不出印什么的一段当成非空白
   */
  const passes = (call: Ts.CallExpression, name: string): boolean => {
    const pieces: Ts.Node[] = []
    const flatten = (e: Ts.Expression): void => {
      if (ts.isParenthesizedExpression(e)) flatten(e.expression)
      else if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) { flatten(e.left); flatten(e.right) }
      else if (ts.isTemplateExpression(e)) {
        pieces.push(e.head)
        for (const span of e.templateSpans) { flatten(span.expression); pieces.push(span.literal) }
      } else pieces.push(e)
    }
    call.arguments.forEach(flatten)
    let line = ts.isIdentifier(call.expression) && call.expression.text === 'named' ? '✗ ' : ''
    for (const piece of pieces) {
      if (ts.isIdentifier(piece) && piece.text === name) return line.trimStart().startsWith('✗ ')
      if (ts.isStringLiteralLike(piece) || ts.isTemplateHead(piece) || ts.isTemplateMiddle(piece) || ts.isTemplateTail(piece)) {
        const parts = piece.text.split('\n')
        line = parts.length > 1 ? parts[parts.length - 1] : line + parts[0]
      } else line += '\u0000'
    }
    return false
  }
  const fixtureFaults: string[] = [], processFaults: string[] = []
  const checked = new Set<Ts.CallExpression>()
  let runBoth: Ts.Node | undefined
  const scan = (node: Ts.Node): void => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
        && node.text.includes('夹具没造对')) {
      let call = node.parent
      while (call !== undefined && !ts.isCallExpression(call)) call = call.parent
      if (call !== undefined && ts.isCallExpression(call) && !checked.has(call)
          && (consoleError(call) || (ts.isIdentifier(call.expression) && call.expression.text === 'named'))) {
        checked.add(call)
        if (!passes(call, 'SELFCHECK_FIXTURE_MARK')) fixtureFaults.push(`第 ${lineOf(call)} 行说了「夹具没造对」，却没带夹具记号`)
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'runBoth') runBoth ??= node.initializer
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'runBoth') runBoth ??= node
    ts.forEachChild(node, scan)
  }
  scan(tree)
  if (runBoth === undefined) processFaults.push('找不到 runBoth —— 进程失败那句在哪儿打，这里问不着')
  else {
    const errors: Ts.CallExpression[] = []
    const collect = (node: Ts.Node): void => {
      if (ts.isCallExpression(node) && consoleError(node)) errors.push(node)
      ts.forEachChild(node, collect)
    }
    collect(runBoth)
    if (errors.length === 0) processFaults.push('runBoth 里一句 console.error 都没有 —— 进程失败那句挪走了')
    for (const call of errors) {
      if (!passes(call, 'SELFCHECK_PROCESS_MARK')) processFaults.push(`第 ${lineOf(call)} 行是 runBoth 报的失败，却没带进程记号`)
    }
  }
  return { fixture: fixtureFaults, process: processFaults, phraseSites: checked.size }
}

/**
 * 判 `crashed` 时该把哪几行现场留下来。**带记号的一条都不许丢**,其余的封顶。
 *
 * 带记号的那几行是判定一票否决的**原因**(`notAssertion`) —— 把它们和普通失败行
 * 混在一起按顺序截,吵一点的一次运行就会把唯一说得清原因的那行挤掉,
 * 而留下来的十几行全是无关的。⚠️ 头一版正是「先 filter 再 slice(0,15)」,
 * 评审指出:承诺的是「每一条失败行」,做的是「前十五条」,而**最该留的那条恰好可能在后面**。
 *
 * 截掉了几行要报出来 —— 不报的话,一份被截过的现场和一份本来就这么短的现场长得一样。
 *
 * ⚠️ **一条成形的失败行都没有时,交回原始输出的末尾几行**(`raw`)。真崩掉的那一次
 * (抛异常、语法错误)打的是**栈**,一行以「✗ 」开头的都没有 —— 只认成形的失败行的话,
 * 现场恰恰在**最需要它的那一档**是空的,而这段代码存在的唯一理由就是诊断那一次
 * (#105 第四轮评审指出;实测:语法错误那一次打的是 `Error: Transform failed`)。
 * 两者**不混**:有成形的失败行就只交那些,`raw` 为假 —— 掺进栈只会把它们淹掉。
 */
export function crashEvidence(output: string, verifier: Verifier, cap = 15):
  { lines: string[]; omitted: number; raw: boolean } {
  // 「失败行」的文法与 `processFailed` / `killsMatched` **逐字同一条**：trim 之后以
  // 「✗ 」开头。只问「含不含这个字」的话，一行顺带提到它的诊断（或某个值里带着它）
  // 就能占掉普通行的名额，把真正的失败行挤出去（#105 第二轮评审指出）。
  const fails = output.split('\n').map(l => l.trim()).filter(l => l.startsWith('✗ '))
  const marked = (l: string): boolean =>
    (verifier.processMark !== undefined && l.includes(verifier.processMark))
    || (verifier.fixtureMark !== undefined && l.includes(verifier.fixtureMark))
  const causal = fails.filter(marked)
  const plain = fails.filter(l => !marked(l))
  if (fails.length === 0) {
    const tail = output.split('\n').map(l => l.trim()).filter(l => l !== '')
    return { lines: tail.slice(-cap), omitted: Math.max(tail.length - cap, 0), raw: true }
  }
  const room = Math.max(cap - causal.length, 0)
  return {
    lines: [...causal, ...plain.slice(0, room)],
    omitted: Math.max(plain.length - room, 0),
    raw: false,
  }
}

/**
 * `by` 与 `kills` 这一对写得成不成立 —— 四种不成立各有名字,成立时返回 `undefined`。
 *
 * 判定在这里、打印在入口(`docs/CONVENTIONS.md` 第 10 条)。同一个入口里的另外两道体检
 * 早就是这形状(`attribution-rule.ts` / `why-rule.ts`),这一道原先留在入口里是它自己不合群。
 *
 * | 不成立 | 不拦会怎样 |
 * |---|---|
 * | `unknown-verifier` | 判定拿到的不是验证者,当场抛在跑变异那一段 —— 人看见的是一个栈,不是「名字写错了」 |
 * | `missing-kills` | 只知道「那个验证者红了」,红在哪儿不问,一条把别处弄红的变异照样记成被抓到 |
 * | `kills-without-by` | 那是 ADR-70 明写要另外评定的延伸:机制生效、没有规矩、没有记录 |
 * | `kills-not-list` | 老写法那个字符串会被按一组名字**逐个字符**遍历,每个字都得红才算抓到 —— 那条变异从此永远判「红错了地方」,没有一句话说得出为什么 |
 *
 * ⚠️ **认的是自有键,不是「原型链上有没有」**(评审指出):后者会放行语言内建的那几个名字,
 * 它们「在」这个对象上,取出来却不是验证者 —— 这道体检就在它唯一该说话的时候抛了个栈。
 */
export type WiringFault = 'unknown-verifier' | 'missing-kills' | 'kills-without-by'
  | 'kills-not-list'

/**
 * 一条变异的 `find` 在目标文件里出现几处 —— **按起点数，重叠的也算**（ADR-99 第十一节）。
 *
 * 替换只改第一处，所以要问的是「有几个位置都能被当成这一处」。按不重叠数（切开再数段）
 * 会把 `aa` 在 `aaa` 里数成一处，而替换挑中的那一处未必是作者想的那一处。
 * 空锚点在每个起点都出现。
 *
 * ⚠️ `indexOf` 的起点越过末尾时会被夹回末尾，空锚点就会在最后一个位置原地打转 ——
 * 所以数到末尾就停，不靠「找不到」停。
 */
export function anchorMatches(content: string, find: string): number {
  let n = 0
  let at = content.indexOf(find)
  while (at !== -1) {
    n++
    if (at >= content.length) break
    at = content.indexOf(find, at + 1)
  }
  return n
}

/**
 * 变异目录对着一棵树：每条变异的锚点在它的目标文件里还对不对得上。对不上的五种各有名字，
 * 全对得上交回空表（ADR-70 历史文件「落地 3 第一片:自检开始发认领」第六小节与「合入后清点：#105 的欠条 PR」第三小节那两张欠条；检查链第一步经下面的 `anchorVerdict` 用它，见 ADR-70「变异残留」几节）。
 *
 * 干净的树上，每条变异的 `find` 在目标文件里恰好一处（不唯一的由检查链第一步与 `mutate.ts` 开跑前那道体检拦下）。
 * 一处变异没还原、躺在树里时（被打断、`--jobs=1` 正跑着就提交），那个文件是「`find` 换成了 `replace`」的
 * 样子 —— 目录自己就是那张对照表。前提是施加照字面，已满足：`mutate.ts` 经下面的 `applyMutation` 施加，
 * 替换文本里的 `$$` 等记号不展开，盘上就是登记的那段（ADR-70「施加照字面」一节）：
 *
 * | 名字 | 判据 | 多半是什么 |
 * |---|---|---|
 * | `unreadable` | 目标文件读不到 | 文件挪了、删了 |
 * | `residue` | `replace` 包着 `find` 的：整段 `replace` 在；别的：`find` 一处没有、`replace` 在，而 `replace` 不是空串、也不是 `find` 的一段 | 这条变异还在树里；也可能是同文件另一条没还原，连带的 |
 * | `ambiguous` | `find` 不止一处（照 `anchorMatches` 数），又不是上一行 | 锚点不唯一；或者同一个文件里另一条没还原，连带的 |
 * | `unclear` | `find` 一处没有、`replace` 在，而 `replace` 是空串或是 `find` 的一段 | 分不开：没还原是这样，锚点失效也常是这样 |
 * | `stale` | `find` 一处没有，又不是上面几行 | 锚点失效：代码改了目录没跟上，或者改动被按回去了；也可能是同文件另一条没还原，连带的 |
 *
 * **`unclear` 为什么单列**：`replace` 是空串（删一段）或是 `find` 的一段（`M-D6-d` 那样）时，干净的树上它本来就在，
 * 「`replace` 在」什么也不说明。正常改代码改掉了 `find`、目录没跟上，树也是这个样子 —— 报成「没还原」的话，
 * 人会去把 `find` 按回来，按回去的正是自己的改动（第 1402–1407 行那次判反就是这个形状）。所以报「分不开」，
 * 让人先看 `git diff`。剩下一类判不出：`replace` 在同一个文件别处本来就有的，锚点失效时照样报成 `residue`
 * —— 单看一棵树分不开，入口那句话要叫人先看 `git diff` 再动手。
 *
 * **`replace` 整段包着 `find` 的要单独判**：残留时 `find` 照样在，只数 `find` 的话这种残留一处也看不出来，所以改问
 * 整段 `replace` 在不在，而且先于「不唯一」问 —— 「扣两次钱」那种整段重复 `find` 的变异，没还原时 `find` 有两处，
 * 先问不唯一就报成了锚点的毛病。这一问也有分不开的时候：干净的文件里本来就有整段 `replace` 的（比如 `find` 是
 * `ok(x)`、`replace` 是 `!ok(x)`，文件里本来就写着 `!ok(x)`），干净的树也报 `residue`，而它施加了是有改动的
 * （写成 `!!ok(x)`）。所以目录要守一条：包着 `find` 的变异，`replace` 不能在干净的文件里本来就有 —— 有的话把
 * `find` 加长。`replace` 与 `find` 一字不差的，施加没施加分不出来，不判残留。
 *
 * 读文件由调用方给，判定不碰盘；读不到交 `undefined`，不当成空文件 —— 当空文件的话，
 * 指着它的每一条都成了锚点失效，真正的原因（文件不在）反倒淹在里面。
 */
export type AnchorFault =
  | { kind: 'unreadable' | 'residue' | 'unclear' | 'stale'; id: string; file: string }
  | { kind: 'ambiguous'; id: string; file: string; count: number }

export function anchorFaults(muts: readonly { id: string; file: string; find: string; replace: string }[],
  read: (file: string) => string | undefined): AnchorFault[] {
  const faults: AnchorFault[] = []
  for (const m of muts) {
    const content = read(m.file)
    if (content === undefined) { faults.push({ kind: 'unreadable', id: m.id, file: m.file }); continue }
    const count = anchorMatches(content, m.find)
    const wraps = m.replace !== m.find && m.replace.includes(m.find)
    const applied = wraps ? content.includes(m.replace) : count === 0 && content.includes(m.replace)
    // 干净的树上 replace 本来就在：空串、或 find 的一段。这时「在」不说明它施加过
    const givenAnyway = !wraps && m.find.includes(m.replace)
    if (applied && !givenAnyway) faults.push({ kind: 'residue', id: m.id, file: m.file })
    else if (count > 1) faults.push({ kind: 'ambiguous', id: m.id, file: m.file, count })
    else if (count === 0) faults.push({ kind: applied ? 'unclear' : 'stale', id: m.id, file: m.file })
  }
  return faults
}

/**
 * 变异锚点那一步对一棵树的结论：编号重复时只报这一种；否则逐条报对不上的，`knockOn` 标出多半是被连带的，
 * `advice` 说该附哪两句话（先看差异 / 改目录），入口照着打，不自己判
 */
export type AnchorVerdict =
  | { kind: 'duplicate'; ids: string[] }
  | { kind: 'faults'; faults: (AnchorFault & { knockOn: boolean })[]; advice: { diff: boolean; catalog: boolean } }

/** 变异目录读出来的东西是不是一组变异：是数组、非空、每条的 `id`、`file`、`find`、`replace` 都是字符串。不是交回 `undefined` */
export function anchorCatalog(json: unknown): { id: string; file: string; find: string; replace: string }[] | undefined {
  const muts = typeof json === 'object' && json !== null ? (json as { mutations?: unknown }).mutations : undefined
  if (!Array.isArray(muts) || muts.length === 0) return undefined
  const ok = muts.every(m => typeof m === 'object' && m !== null
    && ['id', 'file', 'find', 'replace'].every(k => typeof (m as Record<string, unknown>)[k] === 'string'))
  return ok ? muts : undefined
}

/**
 * 检查链第一步（`anchors.ts`）的判定：先问编号唯一，再按 `anchorFaults` 逐条判，再标连带、定附哪两句话
 * （ADR-70「变异残留」第二片）。
 *
 * **先问编号**：报告按编号指回目录里那一行，两条重名时指不回（ADR-34）。这一步排在 `mutate.ts` 那道重复编号检查之前，
 * 所以自己先问，用的是同一个 `duplicateIds`。先后有语义，所以在这里，不在入口（`docs/CONVENTIONS.md` 第 10 条）。
 *
 * **连带**：一处变异没还原，常把同一个文件里别的锚点一起弄坏 —— 它改掉的那段要是别的变异的 `find`，那一条就跟着
 * 失效或不唯一（ADR-70 第一片那一节的逐条模拟）。照「改那条变异的 `find`」去改，就把好好的目录改坏了。所以：一条判成
 * `stale` 或 `ambiguous` 的，同一个文件里又有一条判成 `residue` 或 `unclear`（分不开的也可能是没还原），标成 `knockOn`，
 * 入口对它说「先撤那一处，再看」。`residue`、`unclear` 自己不标 —— 它们本身就是要先看的那一处，标了就成了互相指。
 * 不替人猜哪条是源头。
 *
 * **附哪两句话**：有 `residue` 或 `unclear` 的，附「先看差异再动手」；有不是被连带的 `stale`、`ambiguous`、
 * `unreadable` 的，附「改目录」。被连带的那几条不附「改目录」—— 先撤那一处，它们多半自己就好了。
 */
export function anchorVerdict(muts: readonly { id: string; file: string; find: string; replace: string }[],
  read: (file: string) => string | undefined): AnchorVerdict {
  const ids = duplicateIds([...muts])
  if (ids.length) return { kind: 'duplicate', ids }
  const found = anchorFaults(muts, read)
  const sources = found.filter(f => f.kind === 'residue' || f.kind === 'unclear')
  const faults = found.map(f => ({
    ...f,
    knockOn: (f.kind === 'stale' || f.kind === 'ambiguous') && sources.some(s => s.file === f.file),
  }))
  return {
    kind: 'faults',
    faults,
    advice: { diff: sources.length > 0, catalog: faults.some(f => !f.knockOn && f.kind !== 'residue' && f.kind !== 'unclear') },
  }
}

export type StagedFault = { kind: 'residue' | 'unclear' | 'unconfirmed'; id: string; file: string }

/**
 * 拆 `git cat-file --batch` 的回话（ADR-220 第三节；原先在 `anchors.ts` 里）：问了几样，就按顺序交回几样正文。
 * 每一样先是一行头 `<对象名> <类型> <字节数>`，是 blob 的接着那么多字节正文、再一个换行；问不到的（缺、歧义）git 只回
 * 一行 `<问法> missing` 之类，没有正文。头一行认不出的、不是 blob 的交 `undefined`。回话在半截断了（找不到下一个换行、
 * 正文不够字节数）的，这一样和后面的都交 `undefined`：读不全不当成读到了。
 */
export function batchBlobs(out: Buffer, count: number): (string | undefined)[] {
  const blobs: (string | undefined)[] = []
  let at = 0
  for (let n = 0; n < count; n++) {
    const eol = out.indexOf(0x0a, at)
    if (eol < 0) break
    const head = out.toString('utf8', at, eol).match(/^[0-9a-f]+ (\S+) (\d+)$/)
    at = eol + 1
    if (head === null) { blobs.push(undefined); continue }
    const size = Number(head[2])
    if (at + size > out.length) break
    blobs.push(head[1] === 'blob' ? out.toString('utf8', at, at + size) : undefined)
    at += size + 1
  }
  while (blobs.length < count) blobs.push(undefined)
  return blobs
}

/**
 * 暂存区里躺着的变异：工作树上那一条对得上，暂存区里却是施加之后的样子（ADR-70「暂存区」一节；#457 上 CodeRabbit 第六轮）。
 *
 * 检查链第一步读的是工作树。变异被 `git add` 进了暂存区、工作树那一处后来又按回去了的，工作树上锚点完好，
 * `anchorVerdict` 一条也不报 —— 下一次 `git commit` 却会把暂存区里那一处带进去。所以对暂存区再判一遍，只交回两种：
 *
 * - 只看**工作树上一条毛病都没有**的变异。工作树上已经报了的（任何一种），那条该先处理的是工作树，暂存区不再重复说。
 * - 只交 `residue` 与 `unclear`（意思同 `anchorFaults` 那张表）。暂存区里锚点失效、不唯一、读不到，
 *   多半是暂存了一版旧代码、或者那个文件根本没进暂存区，不是变异躺在那里。
 * - **HEAD 上已是同一种的不交。** 改完还没 `git add` 时暂存区就是 HEAD 的旧代码：新写的「删一段」变异在旧代码里
 *   必然分不开，「把修复按回去」的变异在旧代码里正是没还原 —— 那是暂存区还没跟上，不是暂存了变异
 *   （复审拿主干上的提交模拟过：工作树取该提交、暂存区取父提交，不比 HEAD 时确有误报）。
 *   HEAD 上已经提交了的残留不归这一步：那是已提交的，`git diff HEAD` 那条路去找。
 * - **HEAD 里没有这个文件的，分不开的交 `unconfirmed`（认不准），不交 `unclear`。** 新文件先暂存一版旧稿（或 `git add -N`
 *   只登记了一个空文件）、再在工作树里写上那段并登记删一段的变异，暂存区里那段本来就没有 —— 与上一条同理，是暂存区
 *   没跟上，可 HEAD 里没有可比的（复审实测两种都误报）；而删一段的变异真暂存进去了，暂存区也正是这个样子，两种分不开
 *   （#460 上 CodeRabbit 第一轮）。所以单列一种，由入口说「认不准」、不报错也不说查过。没还原的照交：暂存区里有
 *   `replace`、没有 `find`，旧稿碰巧长这样的少。
 *
 * 读暂存区、读 HEAD 由调用方给：文件不在暂存区或 HEAD 里（没跟踪、新文件、不是 git 仓库）交 `undefined`；
 * 暂存区与工作树一样的，交工作树那份也行，结论一样。判定不碰 git。
 * **前提：编号唯一。** 按编号排除，两条同编号的会互相遮住；入口先过 `anchorVerdict`，重名时不调这一个。
 */
export function stagedResidue(muts: readonly { id: string; file: string; find: string; replace: string }[],
  readWork: (file: string) => string | undefined, readIndex: (file: string) => string | undefined,
  readHead: (file: string) => string | undefined): StagedFault[] {
  const faultedInWork = new Set(anchorFaults(muts, readWork).map(f => f.id))
  const rest = muts.filter(m => !faultedInWork.has(m.id))
  const inHead = new Map(anchorFaults(rest, readHead).map(f => [f.id, f.kind]))
  return anchorFaults(rest, readIndex)
    .filter((f): f is StagedFault & AnchorFault => f.kind === 'residue' || f.kind === 'unclear')
    .filter(f => inHead.get(f.id) !== f.kind)
    .map(f => f.kind === 'unclear' && inHead.get(f.id) === 'unreadable' ? { ...f, kind: 'unconfirmed' as const } : f)
}

/**
 * git 读不到暂存区时，是**这里本来就不是仓库**（没有下一次提交可带，暂存区那一步可以不做），还是 **git 出了别的毛病**
 * （属主不符的 dubious ownership、`.git` 坏了、没装 git……仓库可能就在那里，暂存区里可能正躺着一条）。
 * 只有前一种放过，其余都算没得核 —— 没得核不是核过了。认的是 `LC_ALL=C` 下 git 的那句原话；调用方要按这个语言起 git。
 * 认的是**往上找仓库没找到**那一句（带括号里「或任何一层上级目录」，停在挂载点的那一种也算）：`GIT_DIR` 指向一个不存在的目录时
 * git 也说「not a git repository」，可那时人明明在仓库里，只是环境变量指错了，放过就是对着仓库说「不是仓库，暂存区没查」（#460 上 CodeRabbit 第三轮）。
 * ADR-70「变异残留：暂存区」第五片（复审实测：属主不符时 `git diff` 以 129 退出，旧入口当成不是仓库、以 0 退出）。
 */
export function notARepo(gitStderr: string): boolean {
  return /^fatal: not a git repository \(or any (?:of the )?parent/m.test(gitStderr)
}

/**
 * 把一条变异施加到源码上：`find` 的第一处换成 `replace`，**照字面**（ADR-70「施加照字面」一节）。
 *
 * `String.prototype.replace` 的字符串形式把替换文本里的 `$$`、`$&`、`` $` ``、`$'` 当记号展开，盘上写出的
 * 就不是目录里登记的那一段 —— `M-D13-r` 登记的是两个 `$`，施加时只剩一个，顺带多改了一处。交一个函数进去，
 * 它的返回值原样落盘。只换第一处：锚点要恰好一处，由开跑前那道体检拦，这里不另判。
 */
export function applyMutation(source: string, find: string, replace: string): string {
  return source.replace(find, () => replace)
}

export function wiringFault(mut: { by?: string; kills?: unknown }): WiringFault | undefined {
  if (mut.by === undefined) return mut.kills === undefined ? undefined : 'kills-without-by'
  if (!Object.hasOwn(VERIFIERS, mut.by)) return 'unknown-verifier'
  if (mut.kills === undefined) return 'missing-kills'
  // JSON 读进来的东西编译期不在场：老写法 `kills: '某条夹具'` 是个字符串，按一组名字遍历
  // 它会逐个字符走一遍 —— 每个字都得红才算抓到，永远判「红错了地方」。静默，所以要拦。
  if (!Array.isArray(mut.kills) || mut.kills.some(k => typeof k !== 'string')) return 'kills-not-list'
  // 点了验证者、名单却是空的 = 没点名任何夹具，与漏写同一件事
  return mut.kills.length === 0 ? 'missing-kills' : undefined
}

/** 开跑前按先后问的那三道体检 */
export type PrecheckStep = 'wiring' | 'self-verify' | 'labels'

/**
 * 开跑前那三道体检的先后：接线成不成立 → 自己验自己 → `kills` 点的夹具立不立得住（ADR-238）。
 *
 * 由粗到细：名字不认得连判定都拿不到验证者；自己验自己是**这份证据整份不算数**；点不着夹具是
 * **证据算数、功劳记错了人**。反过来排，一条自己验自己的变异会先因为名字问题被打回，人改完名字
 * 再撞第二堵墙。每一道交一个函数进来，照这个先后逐道问，交回第一道有毛病的那一道和它的毛病，
 * 后面的**不再问** —— 不只是省事：第三道要读验证者的源码建清册，拿到不认得的验证者会当场抛。
 * 三道都没毛病交回 `undefined`。先后原先写在入口里、在验证基础设施闭包里，指名自检的变异施不上去，
 * 挪到这里才配得上变异。
 */
export function firstPrecheckFault<T>(checks: { readonly [K in PrecheckStep]: () => readonly T[] }):
  { step: PrecheckStep; faults: readonly T[] } | undefined {
  const order: readonly PrecheckStep[] = ['wiring', 'self-verify', 'labels']
  for (const s of order) {
    const found = checks[s]()
    if (found.length) return { step: s, faults: found }
  }
  return undefined
}

/**
 * 源码里的**硬退出**各在第几行 —— 验证者一处也不许有，交回空表才算过。
 *
 * 汇总是最后打的,紧跟着硬退出、而输出又接着管道(变异就是这么跑的),那一行可能还没
 * 写出去就被截掉:退出码非零、汇总没有,判定只能判 `crashed`。**一条真被抓到的变异被
 * 报成跑不起来,而且时红时绿。** 实测(40 次一组):积压全在另一条流上时一次不丢 ——
 * 我上一轮只量了这一种,结论下早了;而自检真失败时诊断和汇总都在 stderr,积压 400 行
 * 丢 18 次、3400 行丢 31 次。改成设退出码让进程自己走完,两种都是 0 次。
 *
 * 顺带买到第二样:**没有提前退出,就没有绕过汇总的路** —— 自检原先「孤儿文件」那一条
 * 就是打完自己那句话直接退出,它的失败根本到不了汇总。
 *
 * **按语法树认，不按字面扫**（ADR-70「硬退出收口」一节；原先按正则扫，注释与字符串里长得一样的也算数，
 * ADR-70「硬退出收口」）：认的是 `process.exit(…)` 与 `process['exit'](…)` 这两种调用（前面带 `globalThis.` 的也认），注释、字符串、
 * 模板串里写全了的结构上就不是调用（同 `labelsOf`）。先把它赋给别的名字再调的认不出，不假装认得出。
 * 套在调用目标或 `process` 外面的括号先剥掉：`(process.exit)(1)`、`(process).exit(1)` 没换名字，照认（#462 上 CodeRabbit 第一轮）。
 */
const isProcessExit = (wrapped: Ts.Expression): boolean => {
  const ts = typescript()
  const bare = (e: Ts.Expression): Ts.Expression => ts.isParenthesizedExpression(e) ? bare(e.expression) : e
  const callee = bare(wrapped)
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return false
  const named = ts.isPropertyAccessExpression(callee) ? callee.name.text
    : ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : undefined
  const owner = bare(callee.expression)
  const isProcess = (ts.isIdentifier(owner) && owner.text === 'process')
    || (ts.isPropertyAccessExpression(owner) && owner.name.text === 'process'
        && ts.isIdentifier(owner.expression) && owner.expression.text === 'globalThis')
  return named === 'exit' && isProcess
}

/** 一个调用在第几行（从 1 数），报给人看的那个数 */
const lineOf = (tree: Ts.SourceFile, node: Ts.Node): number =>
  tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1

export function exitRace(source: string): number[] {
  const ts = typescript()
  const tree = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true)
  const lines: number[] = []
  const visit = (node: Ts.Node): void => {
    if (ts.isCallExpression(node) && isProcessExit(node.expression)) lines.push(lineOf(tree, node))
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return lines
}

/** 入口的硬退出哪里没收口：出了收口函数的硬退出（`outside`），硬退出之前同一段里还有异步写（`async-before`） */
export interface ExitFault { kind: 'outside' | 'async-before'; line: number }

/**
 * 一个**入口**的硬退出收没收口（ADR-70「硬退出收口」一节，还第 2082 行那张：`exitRace` 只查验证者，
 * 查不到 `mutate.ts` 自己）。
 *
 * 入口跟验证者不一样，不能一处硬退出都没有：被打断时要当场杀干净、收目录、退出，等不了进程自己走完。
 * 所以这里要的是**只有一处**：`process.exit` 只许出现在名叫 `helper` 的那个函数声明里（写成
 * `function 名字(…): never`；赋给常量的箭头函数 TypeScript 认不出它不返回，这里也不认），那个函数先把要说的话
 * 同步写出去再退出；别处出现一处，报一处 `outside`。
 *
 * 光收口还不够：先 `console.error` 一句、再退出，那一句照样是异步的，照样被掐。所以每一段语句里，叫 `helper`
 * （或者叫一个里面会叫到 `helper` 的具名函数，比如被打断时那条 `hardStop`）的
 * 那一句、或者直接硬退出的那一句，**之前**的同级语句里有 `console.` 的调用，报一处 `async-before` —— 收口函数
 * 自己的函数体也照这样查。只看同一段：外面一层先打的报告行不算（那是正常输出，不是退出前那句话），
 * 里面一层函数体里的也不算（定义在那儿，不是这一刻在写）。
 *
 * 从别的模块引进来、叫了就会退出的名字（比如 `mutate-restore.ts` 的 `onInterrupt`），这份源码里推不出来，
 * 由调用方用 `imported` 交进来。
 */
export function exitFaults(source: string, helper: string, imported: readonly string[] = []): ExitFault[] {
  const ts = typescript()
  const tree = ts.createSourceFile('entry.ts', source, ts.ScriptTarget.Latest, true)
  const faults: ExitFault[] = []
  /** 这一句里（不进里面一层函数）有没有 `console.` 的调用 */
  const writesConsole = (node: Ts.Node): boolean => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'console') return true
    if (ts.isFunctionLike(node)) return false
    return ts.forEachChild(node, writesConsole) === true
  }
  /**
   * 叫了就会退出的名字：收口函数本身，加上标了 `: never`、函数体里（不进里面一层函数）叫了它们的具名函数 ——
   * 一直推到不再多。不推的话，先 `console.error` 一句、再叫一个里面才 `helper` 的函数（`hardStop` 那样），就查不到了。
   * 只认函数声明与赋给常量的箭头函数、函数表达式，而且要标 `: never`：没标的只是「有一条路会退出」（`dispatch`
   * 出错时才收尾），叫它之前打的是正常输出，不是退出前那句话；标了 `never` 而不退出，TypeScript 自己会报。
   */
  const named = new Map<string, Ts.Node>()
  const never = (fn: Ts.SignatureDeclaration): boolean => fn.type?.kind === ts.SyntaxKind.NeverKeyword
  const collect = (node: Ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined && never(node)) {
      named.set(node.name.text, node.body)
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined
        && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) && never(node.initializer)) {
      named.set(node.name.text, node.initializer.body)
    }
    ts.forEachChild(node, collect)
  }
  collect(tree)
  const exiting = new Set([helper, ...imported])
  /** 这一段里（不进里面一层函数）有没有叫一个会退出的名字 */
  const callsExiting = (node: Ts.Node): boolean => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && exiting.has(node.expression.text)) return true
    if (ts.isFunctionLike(node)) return false
    return ts.forEachChild(node, callsExiting) === true
  }
  for (let grew = true; grew;) {
    grew = false
    for (const [name, body] of named) {
      if (!exiting.has(name) && callsExiting(body)) { exiting.add(name); grew = true }
    }
  }
  /** 这一句是不是「退出」：叫会退出的名字，或者直接硬退出；`return`／`throw` 着的、`await`／`void` 包着的、
   *  不带花括号的 `if` 子句里的也算 */
  const exits = (statement: Ts.Statement): boolean => {
    if (ts.isIfStatement(statement)) {
      return exits(statement.thenStatement) || (statement.elseStatement !== undefined && exits(statement.elseStatement))
    }
    let e = ts.isExpressionStatement(statement) || ts.isReturnStatement(statement) || ts.isThrowStatement(statement)
      ? statement.expression : undefined
    while (e !== undefined && (ts.isAwaitExpression(e) || ts.isVoidExpression(e) || ts.isParenthesizedExpression(e))) e = e.expression
    if (e === undefined || !ts.isCallExpression(e)) return false
    return (ts.isIdentifier(e.expression) && exiting.has(e.expression.text)) || isProcessExit(e.expression)
  }
  const checkList = (statements: readonly Ts.Statement[]): void => {
    let wrote = false
    for (const st of statements) {
      if (wrote && exits(st)) faults.push({ kind: 'async-before', line: lineOf(tree, st) })
      if (writesConsole(st)) wrote = true
    }
  }
  const walk = (node: Ts.Node, inHelper: boolean): void => {
    if (ts.isCallExpression(node) && isProcessExit(node.expression) && !inHelper) {
      faults.push({ kind: 'outside', line: lineOf(tree, node) })
    }
    if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
      checkList(node.statements)
    }
    const inside = inHelper || (ts.isFunctionDeclaration(node) && node.name?.text === helper)
    ts.forEachChild(node, child => walk(child, inside))
  }
  walk(tree, false)
  return faults.sort((x, y) => x.line - y.line)
}

/**
 * 「这是不是一条具名夹具」—— `groupOfLabel` 与 `labelsOf` 两个 walk 共用这一处（ADR-99「2026-11-13：归组与清册共用『什么算具名夹具』」一节）。
 *
 * 三条判据：调用的是光秃秃一个名字（`别的对象.eq(…)` 不是那个函数）、名字在 `declared` 里、
 * 首参是字符串字面量或不带插值的反引号串（两种都静态定得下来）。是就交回标签，不是交回 `undefined`。
 * 原先这三条在两个 walk 里各写了一份，改一处另一处不跟（ADR-25：一个判断只放一处）。
 * 「`group('<id>', …)` 开了一组」也是同一种形状，`groupOfLabel` 拿只装着 `group` 的集合问它。
 */
function fixtureLabel(node: Ts.Node, declared: { has(name: string): boolean }): string | undefined {
  const ts = typescript()
  if (!ts.isCallExpression(node)) return undefined
  const callee = ts.isIdentifier(node.expression) ? node.expression.text : undefined
  const first = node.arguments[0]
  const label = first !== undefined && ts.isStringLiteralLike(first) ? first.text : undefined
  return callee !== undefined && declared.has(callee) ? label : undefined
}

const OPENS_GROUP = new Set(['group'])

/**
 * 每条夹具标签属于哪一组 —— 把负片 `kills` 点名的夹具翻成 `--only` 要的组 id。
 *
 * 「什么算给夹具起名」与 `labelsOf` 共用 `fixtureLabel`。语法树仍是两棵（这里与 `labelsOf`
 * 各 `createSourceFile` 一次；`executionRoutes` 读一次源码、两个 walk 都喂它；`mutate.ts` 的 `inventoryOf` 另读一次、再跑一遍 `labelsOf`）；
 * 合成一趟同时产出两张表是可以的，没做 —— 两趟各花一次解析，判据只有一份。
 *
 * 认的是 `group('<id>', [...], () => { … })` 这个**代码结构**本身，不认任何注释约定 ——
 * 注释里的分节线只是装饰，改了不影响这里。
 *
 * 重名不在这里判：`labelsOf` 的计数那道闸已经管着「同一个标签出现不止一次」，
 * 这里只记第一处，免得两处各自报一遍同一件事（ADR-25：一个判断只放一处）。
 */
export function groupOfLabel(source: string, declares: readonly string[]): Map<string, string> {
  const ts = typescript()
  const out = new Map<string, string>()
  const tree = ts.createSourceFile('verifier.ts', source, ts.ScriptTarget.Latest, true)
  const declared = new Set(declares)
  const walk = (node: Ts.Node, group: string | undefined): void => {
    let inner = group
    const opened = fixtureLabel(node, OPENS_GROUP)
    if (opened !== undefined) inner = opened
    else {
      const fixture = fixtureLabel(node, declared)
      if (fixture !== undefined && group !== undefined && !out.has(fixture)) out.set(fixture, group)
    }
    ts.forEachChild(node, n => walk(n, inner))
  }
  walk(tree, undefined)
  return out
}

/**
 * 一个验证者能打出哪些夹具名字,各起过几次 —— **按语法树**数,不是按字面扫。
 *
 * 不拿「某一次跑出来打了什么」当清册。落地 2 第 5 步要的「见齐 `kills` 就停」会让
 * 一次运行只走到一部分夹具,那样清册装什么取决于停在哪一条上;而「有没有重名」
 * 恰恰要看全体。**两件事互斥,静态这一头两件都成立。**
 *
 * **按语法树而不是按正则,是评审指出来的,而且买到的东西不一样**:正则分不出
 * 「真的在调用」与「串里、注释里写着一句长得像调用的话」。第一版就自带一处
 * —— `scripts/test.ts` 里喂给本函数的测试数据 `eq('甲', …)` 被数进了 `test` 的
 * 真清册。**方向是放行**:
 * 往任何一份源码里写一句 `"eq('幽灵', …)"`,`kills: '幽灵'` 就过得了这道闸。
 * 语法树没有这个洞 —— 串的内容是一个 `StringLiteral` 节点的值,**结构上就不是调用**。
 * 顺带还分得出 `别的对象.eq('甲')`(不是那个函数)和写在块里的调用(要递归才看得见)。
 *
 * 认第一个实参是**字符串字面量或不带插值的反引号串**的那些调用 —— 两种都静态定得下来。
 * 带插值的、传变量的(`run(label, …)` 这种转发)定不下来,定不下来就不进清册:
 * 清册唯一的用途是「点的这条真的在」,小了是拦住,大了是放行。
 */
export function labelsOf(source: string, declares: readonly string[]): Map<string, number> {
  const ts = typescript()
  const seen = new Map<string, number>()
  const tree = ts.createSourceFile('verifier.ts', source, ts.ScriptTarget.Latest, true)
  // 名字不同于 `groupOfLabel` 里那个 `declared`，是故意的：变异的锚点在文件里必须只出现一次
  // （出现两次就按有歧义拒掉），两处写成同一串字面量，`M-H43-b` 与 `M-H20-b` 就各钉不住自己那一侧
  const known = new Set(declares)
  const walk = (node: Ts.Node): void => {
    const label = fixtureLabel(node, known)
    if (label !== undefined) {
      const had = seen.get(label)
      seen.set(label, had === undefined ? 1 : had + 1)
    }
    ts.forEachChild(node, walk)
  }
  walk(tree)
  return seen
}

/**
 * 这条豁免的编号,有没有变异记在它名下。
 *
 * 报告里那句「无变异(显式缺口)」原先是写死的,而落地 2 第 5 步起它变成假话:
 * D6.f 挂着豁免、同时被 `M-D6-j` 真守着,同一份报告里两句话打架。
 *
 * **只报事实,不判「豁免该不该撤」。** 后者要看 `scope`（豁免有,变异没有):按 `req`
 * 去判覆盖关系,会因为同一判据**另一半**有了负片,删掉这一半唯一的缓解记录(#88 的评审
 * 照这个把当时那道硬失败拦了下来)。范围写成整条的那一种,变异一步开跑前另有一道拦
 * (`attribution-rule.ts` 的 `exemptionClashes`,ADR-261;「名下」与这里同一个判法:编号逐字相同)。
 * 这里只说「有没有一条变异写着这个编号」,那是数据直接答得出来的。
 *
 * **编号要逐字相同**:`D6` 的变异不算守着 `D6.f`,反过来也不算 —— 判据比需求细,
 * 拿粗的去顶细的正是判据级计量当初要治的那件事。
 */
export function exemptionCovered(req: string,
  mutations: readonly { req: string }[]): boolean {
  return mutations.some(m => m.req === req)
}

/**
 * 报告里那条豁免旁边怎么说 —— 排版留在判定里,与 `criteriaCell` 同一个理由。
 *
 * **只回答一个问题:名下有没有一条变异。** 短到不带括号,是为了让三处报告各自组框:
 * `--brief` 后面接 `（scope）`、整跑接冒号、审计接在它自己那句「显式缺口,不消灭」之后。
 * 各写一份的话,一条判据有了负片之后改了两处忘了第三处,症状是「同一件事,两份报告
 * 说两样」——本 PR 头一版正是只改了 `mutate.ts` 那两处（#91 评审指出）。
 */
export const exemptionLead = (covered: boolean): string =>
  covered ? '名下有负片' : '名下无变异'

/**
 * 一个**入口**的源码里,那句豁免行是不是从判定取的 —— **按语法树**问,不是按字面扫。
 *
 * 同一句话有三处入口在印(`mutate` 的 `--brief` 与整跑、`audit` 的报告)。`mutate`
 * 那两处各有自检夹具启动入口、断言输出；`audit` 的输出级夹具在 `audit-entry`，
 * 经自检工具表启动普通报告，按实际关联资料核两类显式豁免。工具表同时是基础设施闭包的
 * 种子来源，登记 audit 会扩大闭包；不能为输出夹具绕过自己验自己判据添加官方自检负片。
 *
 * 这里保留较弱的源码接线判定：只问「这个入口还在调那个判定吗」，不证明输出正确；
 * 调用保留、结果丢掉仍可能通过，而且按文件问，分不出同文件中断了哪一处。
 * 输出级夹具与这层判定各保留原边界，不把源码调用存在当作报告语义证据（ADR-70）。
 *
 * **头一版写成正则,评审当场指出洞在哪**:`// exemptionLead(exemptionCovered(x, y))`
 * 也算数,于是真调用删掉、同一句话留在注释或串里,这条断言照样绿 —— **它证不了
 * 「还在调」,只证得了「还写着这几个字」**。而这正是本文件上面 `labelsOf` 刚补过的
 * 同一个洞,同样是评审指出来的。语法树没有它:注释不进树,串的内容是一个
 * `StringLiteral` 节点的值,结构上就不是调用。
 */
export function leadWired(source: string): boolean {
  const ts = typescript()
  const tree = ts.createSourceFile('entry.ts', source, ts.ScriptTarget.Latest, true)
  /** 调的是不是光秃秃这个名字 —— `别的对象.exemptionLead(…)` 不是那个函数 */
  const callTo = (node: Ts.Node | undefined, name: string): node is Ts.CallExpression =>
    node !== undefined && ts.isCallExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === name
  let wired = false
  const visit = (node: Ts.Node): void => {
    if (callTo(node, 'exemptionLead') && callTo(node.arguments[0], 'exemptionCovered')) wired = true
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return wired
}

export type LabelFault = 'unknown-label' | 'ambiguous-label'

/**
 * `kills` 点的那条夹具,在这个验证者的清册里立不立得住。
 *
 * | 立不住 | 不拦会怎样 |
 * |---|---|
 * | `unknown-label` | 点了一个谁也不会打出来的名字。那条变异从此只会判 `elsewhere` —— 读起来像「抓到了,只是抓错地方」,其实是名字打错了或那条夹具没了 |
 * | `ambiguous-label` | 两条夹具同名,红的是哪一条分不出。**那正是 `kills` 要堵的错误归因,换个入口又发生一次** |
 *
 * 重名只在**被点到**时才拦,不做全局唯一:`scripts/test.ts` 今天就有几个名字各起了
 * 不止一次,而谁也没点它们(是哪几个,用本文件的 `labelsOf` 建出清册、数计数大于 1 的)。全局唯一要为一条没人用到的性质去改一批无关的断言;
 * 「后来有人把某条 `kills` 点着的名字弄重了」这一头,这道体检本来就每次都查。
 */
export function labelFault(kills: string,
  inventory: ReadonlyMap<string, number>): LabelFault | undefined {
  const n = inventory.get(kills)
  if (n === undefined) return 'unknown-label'
  return n > 1 ? 'ambiguous-label' : undefined
}

export type RunVerdict = 'caught' | 'elsewhere' | 'crashed' | 'survived'

/**
 * 名单里**每一项各查一次**,立不住的连同它自己的名字一起交回。
 *
 * 「每一项都要查」是语义,不是打印:只查头一项的话,后面几项点着不存在的夹具没人说,
 * 而判定要求它们全红 —— 那条变异会一直判「红错了地方」,报出来的却是「没红」
 * 而不是「没这条」。语义留在入口就没有负片守得住它(`docs/CONVENTIONS.md` 第 10 条,
 * #97 评审指出:入口那道循环改成只查首项,当时的测试与三条新负片仍会全绿)。
 */
export function labelFaults(kills: readonly string[], inventory: ReadonlyMap<string, number>):
  { label: string; fault: LabelFault }[] {
  return kills.flatMap(label => {
    const fault = labelFault(label, inventory)
    return fault === undefined ? [] : [{ label, fault }]
  })
}

/**
 * `kills` 点名的那条夹具红了没有。
 *
 * **匹配精确到 label 边界**:`✗ ` 之后要么正好是那条 label,要么是「label ＋ `：`」。
 * 不这么钉的话,一条 label 是另一条的前缀时,红了短的会被算成红了长的 —— 那正是
 * `kills` 要堵的错误归因,换个入口又发生一次(评审指出)。
 *
 * 用字符串比不用正则:label 里满是中文全角括号,拼进正则要转义,而转义漏一个是静默的。
 *
 * ⚠️ **它管不了「崩溃算不算数」,那一道在 `judgeRun` 上。**
 */
export function killsMatched(output: string, label: string): boolean {
  return output.split('\n').some(line => {
    const rest = line.trimStart()
    if (!rest.startsWith('✗ ')) return false
    const body = rest.slice(2)
    return body === label || body.startsWith(`${label}：`)
  })
}

/**
 * 收到的字节里**已经成行**的那一段 —— 最后一截可能还没写完,不算数。
 *
 * 边收边看的时候,半行会让名字**写到一半就算数**:`✗ 某条夹具` 与
 * `✗ 某条夹具又长了一截` 的前缀一模一样,而后者不该满足点名。两股流要**各自**截,
 * 合起来再截会把它们之间那个人为插入的换行当成行尾(#99 评审指出)。
 */
export function complete(chunk: string): string {
  return chunk.slice(0, chunk.lastIndexOf('\n') + 1)
}

/**
 * 点名的那些是不是**都**已经红过了 —— 见齐就可以停,不必等验证者跑完。
 *
 * 判据只此一份:入口靠它决定什么时候杀掉子进程,`judgeRun` 靠它给 `caught`。
 * 各写一份的话,「停下的条件」和「算不算抓到」会悄悄分家 —— 停早了的那一次
 * 照样被判成抓到,而它其实什么都没见齐。
 */
export function allKilled(output: string, kills: readonly string[]): boolean {
  return kills.every(k => killsMatched(output, k))
}

/**
 * 这一次运行里,有没有过一条**不是任何断言功劳**的失败:进程级的,或者夹具自己废了。
 *
 * 两种记号同一个理由、同一个待遇,合在一处 —— 分开写的话,新加一种记号时
 * 很容易只补一条路(提前停下那条路今天就差点漏掉)。
 */
export function notAssertion(output: string, verifier: Verifier): boolean {
  return (verifier.processMark !== undefined && processFailed(output, verifier.processMark))
    || (verifier.fixtureMark !== undefined && processFailed(output, verifier.fixtureMark))
}

/**
 * 一次运行算什么。
 *
 * **被信号杀掉(没有退出码)一律 `crashed`** —— **除了我们自己为「见齐就停」杀的那一次**
 * (那一条在下面单说),哪怕汇总已经打出来了:那一次没跑完,
 * 它剩下的断言一条也没说过话,拿它当证据就是拿半份跑当整份用。这个洞从判定第一版
 * 就在,是 ADR-70 把四态表写出来之后才看得见「散文说的」与「代码做的」对不上。
 *
 * `kills` 没写时不判第四态 —— 缺省跑测试的那些一条夹具也没点名,行为逐字如旧。
 *
 * **出过进程级失败,这一次的证据就不算数。** 记号只贴在打那句话的那一行上,护不住它
 * 后面照打的派生诊断 —— 实测一条只把 `collect` 弄崩的变异会漏出「没有留下可读的断点」
 * 这类不带记号的 `✗`,`kills` 点它就成了把崩溃的功劳记到断言头上(评审第三轮指出,
 * 我第一轮驳回错了)。所以拦在**整次运行**这一层:记号只有一个打点(`runBoth`),
 * 而派生诊断有几十处、还会长 —— 保证要挂在不随数量长的那一头。
 *
 * 代价是**保守的假阴性**:一次里既崩了、又真红了点名那条,现在也判 `crashed`;
 * 「入口的退出码接线」也从此没法靠 `kills` 认领 —— 那条路本来就只能靠点名派生诊断
 * 走通,而那正是要堵的错误归因。
 *
 * **夹具自己废了,这一次同样什么也没证明。** 同一个道理第二次发生:一条夹具红在
 * 「夹具没造对」上,`killsMatched` 只认名字、分不出红的理由,于是自检在说
 * 「我什么也没测到」而这里记成「被抓到」。两道闸的形状一样、理由逐字一样,
 * 只是记号不同 —— 那不是任何一条断言的功劳(ADR-70 的欠条,5c 第一片)。
 *
 * **「停没停」与「停的那一刻它说过什么」合成一个形参(`atStop`)。** 分成
 * `stoppedOnKills: boolean` 加一份快照的话,两者对不上是表示得出来的状态,而对不上的
 * 症状是判定悄悄换了一份输入。给了就是停过,没给就是跑到尾了。
 *
 * **点名是一组,每一条都要红。** 只收一个名字的时候,一条变异只要弄红名单里的头一条
 * 就算被抓到 —— `M-D6-j` 因此只证明了「四条收尾里的第一条还活着」,后三条夹具删光它
 * 照样绿(#91 复查实测)。一组里有一条没红,这条变异对那一条就什么也没证明,
 * 判的是 `elsewhere`(ADR-70 的欠条,5c 第二片)。
 */
export function judgeRun(exitCode: number | null, output: string,
  verifier: Verifier, kills?: readonly string[], atStop?: string): RunVerdict {
  if (exitCode === 0) return 'survived'
  // 见齐就停的那一次:退出码和汇总都拿不到(是我们主动杀的、也没跑到尾),
  // 但**看见那几行不带记号的 `✗ <名字>`** 本身就是「断言真的跑了、真的红了」的直接证据,
  // 比「打出了汇总」这个代理更硬 —— 汇总那道闸是给不点名的那一大批用的。
  //
  // **入口说停了不算数,这里自己再问一遍 `allKilled`**(#99 评审指出):不然入口那边一漂,
  // 一次连一行具名失败都没有的运行也能拿到 `caught` —— 而「两边共用同一判据」正是
  // `allKilled` 只此一份的理由,只让入口用、判定不用,等于把那句承诺自己作废。
  // 记号照旧一票否决:崩了或夹具废了,这一次整份不算数。
  //
  // **判的是我们动手那一刻它说过的话(`atStop`),不是最终输出。** 那一刀杀的是整个
  // 进程组,验证者手上正跑着的子进程跟着一起没,于是它临死前会补打一句
  // `✗ …(进程):预期以退出码 0 结束,实际是 null` —— 那是**我们自己打出来的**,
  // 不是这条变异的罪证。拿最终输出去判,这一句就一票否决掉一次本来成立的抓到。
  // 实测:`M-D6-j` 四条点名的夹具全红了,却被判成「跑不起来」;主干上串行跑、
  // 机器占满时 8 次里红 5 次,空闲时 0 次 —— 是台机器忙不忙决定的,不是这条变异。
  // 动手之前就有的记号照旧一票否决(那时候我们还没开枪,记号是真的)。
  if (atStop !== undefined) {
    return kills !== undefined && allKilled(atStop, kills) && !notAssertion(atStop, verifier)
      ? 'caught' : 'crashed'
  }
  if (exitCode === null) return 'crashed'
  if (!verifier.summary.test(output)) return 'crashed'
  if (kills === undefined) return 'caught'
  if (notAssertion(output, verifier)) return 'crashed'
  return allKilled(output, kills) ? 'caught' : 'elsewhere'
}


/** CI 事件只提供其自身的比较起点；提交格式与祖先资格由既有 Git 判定核实。 */
export function mutationEventBase(eventName: string | undefined, event: unknown): string {
  const object = (value: unknown): Record<string, unknown> => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('事件基线对象缺失或形状不合规')
    return value as Record<string, unknown>
  }
  const payload = object(event)
  let base: unknown
  if (eventName === 'pull_request') {
    base = object(object(payload.pull_request).base).sha
  } else if (eventName === 'push') {
    base = payload.before
  } else throw new Error('不能从这个 CI 事件确定变异基线')
  if (typeof base !== 'string') throw new Error('事件基线字段缺失或不是字符串')
  return base
}

/** Git 与读盘由入口负责；读不到可信旧版本不能解释成「没有变化」。 */
export function resolveMutationBaseline(ask: GitAsk, explicitBase?: string):
  { kind: 'compare'; base: string; head: string } | { kind: 'cannot-answer'; why: string } {
  const cannot = (why: string): { kind: 'cannot-answer'; why: string } => ({ kind: 'cannot-answer', why })
  let base: string
  let head: string
  if (explicitBase === undefined) {
    const old = resolveBaseline(ask)
    if (old.kind === 'cannot-answer') return cannot(old.why)
    if (old.kind === 'not-applicable') return cannot('没有可比的祖先版本，不能判断变异维护变化')
    ;({ base, head } = old)
  } else {
    if (!/^[0-9a-f]{40}$/i.test(explicitBase) || /^0{40}$/.test(explicitBase)) {
      return cannot('显式变异基线必须是非零的完整 40 位提交 SHA')
    }
    const current = ask('rev-parse', 'HEAD')
    if (current === null) return cannot('取不到待验提交 HEAD')
    if (ask('rev-parse', '--is-shallow-repository') !== 'false') return cannot('历史不完整或无法确认不是浅克隆')
    base = explicitBase.toLowerCase()
    head = current
  }
  if (![base, head].every(s => /^[0-9a-f]{40}$/i.test(s) && !/^0{40}$/.test(s))) {
    return cannot('基线或待验提交不是可核实的完整提交 SHA')
  }
  base = base.toLowerCase()
  head = head.toLowerCase()
  if (base === head) return cannot('基线不能与待验提交相同')
  if (ask('rev-parse', '--verify', `${base}^{commit}`) !== base) return cannot('基线不是可解析的真实提交')
  if (ask('merge-base', base, head) !== base) return cannot('基线不是待验提交的祖先或祖先关系无法核实')
  return { kind: 'compare', base, head }
}

export interface MutationRouteInput {
  id: string; req: string; file: string; find: string; replace: string
  by?: string; kills?: readonly string[]; full_run?: unknown
}
export interface RouteSnapshot {
  mutations: readonly MutationRouteInput[]
  routes: { id: string; by: string; only?: readonly string[]; executes: readonly string[] }[]
  layouts: Record<string, readonly Group[]>
}

/** 只接受现有两种字面登记；合法无分组验证者仍可全跑，读不懂不能变成空布局。 */
function routeLayout(source: string): Group[] {
  const ts = typescript()
  const tree = ts.createSourceFile('verifier.ts', source, ts.ScriptTarget.Latest, true)
  if ((tree as Ts.SourceFile & { parseDiagnostics: readonly Ts.Diagnostic[] }).parseDiagnostics.length) {
    throw new Error('验证者源码无法解析')
  }
  const literal = (n: Ts.Node | undefined): string => {
    if (n === undefined || !ts.isStringLiteralLike(n) || n.text.trim() === '') throw new Error('分组登记必须是非空字面字符串')
    return n.text
  }
  const list = (n: Ts.Node | undefined): string[] => {
    if (n === undefined || !ts.isArrayLiteralExpression(n)) throw new Error('分组依赖必须是字面数组')
    return n.elements.map(literal)
  }
  const unwrap = (n: Ts.Expression): Ts.Expression =>
    ts.isAsExpression(n) || ts.isTypeAssertionExpression(n) || ts.isSatisfiesExpression(n)
      || ts.isParenthesizedExpression(n) ? unwrap(n.expression) : n
  let registered: Group[] | undefined
  const calls: Ts.CallExpression[] = []
  const readLayout = (n: Ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'GROUPS') {
      if (registered !== undefined || n.initializer === undefined) throw new Error('分组清单缺失或重复登记')
      const init = unwrap(n.initializer)
      if (!ts.isArrayLiteralExpression(init)) throw new Error('分组清单必须是字面数组')
      registered = init.elements.map(item => {
        if (!ts.isObjectLiteralExpression(item)) throw new Error('分组清单包含动态登记')
        const props = new Map<string, Ts.Expression>()
        for (const p of item.properties) {
          if (!ts.isPropertyAssignment(p) || (!ts.isIdentifier(p.name) && !ts.isStringLiteralLike(p.name))) {
            throw new Error('分组清单包含动态字段')
          }
          if (props.has(p.name.text)) throw new Error('分组登记字段重复')
          props.set(p.name.text, p.initializer)
        }
        return { id: literal(props.get('id')), needs: list(props.get('needs')) }
      })
    }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'group') {
      const parent = ts.isAwaitExpression(n.parent) ? n.parent.parent : n.parent
      if (!ts.isExpressionStatement(parent) || !ts.isSourceFile(parent.parent)) throw new Error('分组调用不是静态顶层登记')
      calls.push(n)
    }
    ts.forEachChild(n, readLayout)
  }
  readLayout(tree)
  const groups = registered === undefined ? calls.map(c => {
    if (c.arguments.length !== 3) throw new Error('没有字面分组清单的调用必须登记依赖与回调')
    return { id: literal(c.arguments[0]), needs: list(c.arguments[1]) }
  }) : registered
  if (registered !== undefined && JSON.stringify(calls.map(c => literal(c.arguments[0]))) !== JSON.stringify(groups.map(g => g.id))) {
    throw new Error('分组登记与实际调用顺序不一致')
  }
  for (const c of calls) {
    const fn = c.arguments[registered === undefined ? 2 : 1]
    if (fn === undefined || (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn))) throw new Error('分组回调无法静态确认')
  }
  wanted(groups, groups.map(g => g.id))
  return groups
}

/** 每个实际验证者只读源一次；路由依据实际标签、登记、依赖与原执行顺序。 */
export function executionRoutes(muts: readonly MutationRouteInput[], readSource: (path: string) => string | undefined): RouteSnapshot {
  const layouts: Record<string, readonly Group[]> = Object.create(null)
  const maps = new Map<string, Map<string, string>>()
  const inventories = new Map<string, Map<string, number>>()
  const ids = new Set<string>()
  const routes = muts.map(m => {
    if (ids.has(m.id)) throw new Error(`变异编号重复：${m.id}`)
    ids.add(m.id)
    const fault = wiringFault(m)
    if (fault !== undefined) throw new Error(`${m.id}：${fault}`)
    const by = m.by === undefined ? 'test' : m.by
    const verifier = VERIFIERS[by]
    if (!Object.hasOwn(layouts, by)) {
      const source = readSource(verifier.script)
      if (source === undefined) throw new Error(`读不到验证者源码：${verifier.script}`)
      layouts[by] = routeLayout(source)
      maps.set(by, groupOfLabel(source, verifier.declares))
      inventories.set(by, labelsOf(source, verifier.declares))
    }
    if (m.kills !== undefined && labelFaults(m.kills, inventories.get(by)!).length) throw new Error(`${m.id}：点名断言缺失或不唯一`)
    const picked = m.kills?.map(k => maps.get(by)!.get(k))
    const only = picked === undefined || picked.some(id => id === undefined) ? undefined : [...new Set(picked as string[])]
    const selected = wanted(layouts[by], only)
    return { id: m.id, by, ...(only === undefined ? {} : { only }),
      executes: layouts[by].filter(g => selected === undefined || selected.has(g.id)).map(g => g.id) }
  })
  return { mutations: muts.map(m => ({ ...m, ...(m.kills === undefined ? {} : { kills: [...m.kills] }) })), routes, layouts }
}

/** 解释只检查形状；是否值得接受由评审判断，不据此减少验证范围。 */
export function routeDelta(base: RouteSnapshot, head: RouteSnapshot): {
  changes: { id: string; kind: 'added-full' | 'back-to-full' | 'changed-full' | 'configuration' }[]
  faults: string[]; layoutChanges: string[]
} {
  const changes: { id: string; kind: 'added-full' | 'back-to-full' | 'changed-full' | 'configuration' }[] = []
  const faults: string[] = []
  const old = new Map(base.mutations.map(m => [m.id, m]))
  const oldRoutes = new Map(base.routes.map(r => [r.id, r]))
  const newRoutes = new Map(head.routes.map(r => [r.id, r]))
  const reasonOK = (v: unknown): boolean => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
    const fields = v as Record<string, unknown>
    return ['reason', 'recheck_when'].every(k => typeof fields[k] === 'string' && (fields[k] as string).trim() !== '')
  }
  const core = (m: MutationRouteInput): string => JSON.stringify([m.file, m.find, m.replace, m.req, m.by, m.kills])
  const config = (r: RouteSnapshot['routes'][number]): string => JSON.stringify([r.by, r.only === undefined ? null : [...r.only].sort(), r.executes])
  for (const m of head.mutations) {
    const before = old.get(m.id)
    const prior = oldRoutes.get(m.id)
    const current = newRoutes.get(m.id)
    if (current === undefined || (before !== undefined && prior === undefined)) throw new Error('路由快照不完整')
    let kind: typeof changes[number]['kind'] | undefined
    if (current.only === undefined) {
      if (before === undefined) kind = 'added-full'
      else if (prior!.only !== undefined) kind = 'back-to-full'
      else if (core(before) !== core(m)) kind = 'changed-full'
    }
    const requires = kind !== undefined
    if (kind === undefined && (prior === undefined || config(prior) !== config(current))) kind = 'configuration'
    if (kind !== undefined) changes.push({ id: m.id, kind })
    if ((requires || m.full_run !== undefined || before?.full_run !== undefined) && !reasonOK(m.full_run)) {
      faults.push(`${m.id}：full_run 必须保留非空 reason 与 recheck_when`)
    }
  }
  for (const m of base.mutations) if (!newRoutes.has(m.id)) changes.push({ id: m.id, kind: 'configuration' })
  const verifiers = new Set([...Object.keys(base.layouts), ...Object.keys(head.layouts)])
  const layoutChanges = [...verifiers].filter(by => JSON.stringify(base.layouts[by]) !== JSON.stringify(head.layouts[by]))
  return { changes, faults, layoutChanges }
}

type RouteChange = ReturnType<typeof routeDelta>['changes'][number]

/**
 * 维护报告的呈现分组（ADR-120「入口夹具的 Git 环境隔离」一节末尾那张欠条：维护报告缺便于评审辨认重点的呈现）：按「基线目录里有没有这条、现在的路由里有没有这条」分新增、删除、
 * 改配置三类 —— 与 `routeDelta` 判新增、判删除用的是同一对来源。`routeDelta` 的 kind 与判定一字不动：同一条变化
 * 照旧带着它的 kind，只是换个地方列。三类合起来就是原清单；每类里先列路由/全跑正文变化、再列执行配置变化，
 * 各自照原清单的先后，评审先看到要解释的那几条。
 */
export function groupRouteChanges(base: RouteSnapshot, head: RouteSnapshot, changes: readonly RouteChange[]):
  { added: RouteChange[]; removed: RouteChange[]; changed: RouteChange[] } {
  const before = new Set(base.mutations.map(m => m.id)), after = new Set(head.routes.map(r => r.id))
  const groups = { added: [] as RouteChange[], removed: [] as RouteChange[], changed: [] as RouteChange[] }
  for (const change of changes) {
    if (!before.has(change.id)) groups.added.push(change)
    else if (!after.has(change.id)) groups.removed.push(change)
    else groups.changed.push(change)
  }
  const routeFirst = (list: RouteChange[]) => [...list.filter(change => change.kind !== 'configuration'),
    ...list.filter(change => change.kind === 'configuration')]
  return { added: routeFirst(groups.added), removed: routeFirst(groups.removed), changed: routeFirst(groups.changed) }
}

const KIND_NAMES: Record<RouteChange['kind'], string> = { 'added-full': '新增全跑', 'back-to-full': '选跑退回全跑',
  'changed-full': '旧全跑正文改变', configuration: '执行配置改变' }

/**
 * 维护比较的报告正文（不含抬头那一行）：摘要在前，完整清单在后，按新增、删除、改配置分三段，验证者布局变化殿后。
 * `explain` 给某条变异的全跑解释（没有就 undefined），有就在那一条下面跟一行。只拼字，不判。
 */
export function routeReport(base: RouteSnapshot, head: RouteSnapshot, delta: ReturnType<typeof routeDelta>,
  explain: (id: string) => { reason?: unknown; recheck_when?: unknown } | undefined): string[] {
  const groups = groupRouteChanges(base, head, delta.changes)
  const before = new Map(base.routes.map(r => [r.id, r])), after = new Map(head.routes.map(r => [r.id, r]))
  const describe = (r: RouteSnapshot['routes'][number] | undefined): string => r === undefined ? '不存在'
    : `${r.by} ${r.only === undefined ? '全跑' : `选组 ${r.only.join(',')}`}（执行 ${r.executes.join(',') || '无分组'}）`
  const count = (kind: RouteChange['kind']) => delta.changes.filter(change => change.kind === kind).length
  const lines = [
    `  新增 ${groups.added.length} 条，删除 ${groups.removed.length} 条，改配置 ${groups.changed.length} 条；`
      + `其中路由/正文 ${delta.changes.length - count('configuration')} 条（新增全跑 ${count('added-full')}，`
      + `选跑退回全跑 ${count('back-to-full')}，旧全跑正文改变 ${count('changed-full')}），执行配置 ${count('configuration')} 条；`
      + `验证者布局 ${delta.layoutChanges.length} 份`,
  ]
  const section = (title: string, list: readonly RouteChange[]) => {
    lines.push(`  ${title}（完整清单，${list.length} 条）：`)
    if (!list.length) lines.push('    无')
    for (const change of list) {
      lines.push(`    ${change.id} ${KIND_NAMES[change.kind]}：${describe(before.get(change.id))} → ${describe(after.get(change.id))}`)
      const explanation = explain(change.id)
      if (explanation !== undefined) lines.push(`      全跑原因：${explanation.reason}；重评条件：${explanation.recheck_when}`)
    }
  }
  section('新增', groups.added)
  section('删除', groups.removed)
  section('改配置', groups.changed)
  for (const by of delta.layoutChanges) {
    lines.push(`  ${by} 分组依赖/顺序变化：${JSON.stringify(base.layouts[by])} → ${JSON.stringify(head.layouts[by])}`)
  }
  return lines
}

/**
 * 给一次验证者运行一份**专属的临时目录**（ADR-243）：常见的三个临时目录变量都指过去，验证者和它起的子进程
 * 建的临时文件都落在里面，这一跑结束（含见齐就停被叫停）由入口整个删掉 —— 被叫停的验证者来不及删自己建的目录，
 * 原先就留在系统临时目录里没人收（ADR-158「见齐就停的验证者留下的临时目录没人收」）。
 */
export function ownTmpEnv(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  return { ...env, TMPDIR: dir, TMP: dir, TEMP: dir }
}

/**
 * tsx 把编译缓存放在「临时目录/tsx-<用户号>」（没有用户号的平台用用户名）。换了临时目录缓存就冷了，
 * 所以入口在专属目录里放一个这个名字的链接，指回系统临时目录里共用的那一份。
 */
export function tsxCacheName(user: number | string): string {
  return `tsx-${user}`
}

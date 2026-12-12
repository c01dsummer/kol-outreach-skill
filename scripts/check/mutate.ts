#!/usr/bin/env tsx
/**
 * 变异测试 —— 给测试做的测试。
 *
 * 逐个应用「故意违反需求」的改动，跑**验证者**，**期望它失败**。
 * 变异被抓到 = 那条测试有效；**变异存活 = 那条测试是假的**，要修测试不是删变异。
 * **验证者崩了不算抓到**（`mutate-rule.ts`）：崩溃不是任何一条断言的功劳。
 *
 * 验证者缺省是 `scripts/test.ts`；`by` 选择实际验证者，`test` 和 `selfcheck` 都可显式选择。
 * 入口接线须由实际启动入口的独立验证者验证，需求测试也能承担这类验证。
 * ⚠️ 原先这类缺口只能靠显式缺口顶着，
 * **落地 4 起改成闸门**：只由自检认领的判据没有一条 `by: "selfcheck"` 的负片就硬失败
 * （判定在 `spec-rule.ts`，分类在 `audit-rule.ts`）。
 * `by` 与 `kills` **同进同出**，理由在下面那道校验上。
 *
 * 用法：
 *   tsx scripts/check/mutate.ts            逐个应用变异并跑测试
 *   tsx scripts/check/mutate.ts --brief    只列出每条「违反了什么」，不跑任何东西
 *   tsx scripts/check/mutate.ts --jobs=N   同时跑几条（也可以用环境变量 MUTATE_JOBS）
 *
 * 缺省按机器核数派工，**一人一个隔离目录**；`--jobs=1` 回到一条一条串着跑那条路。
 * 为什么必须隔离到目录、为什么一条一派、派出去没回话的怎么算，都在 `jobs-rule.ts`
 * 和 ADR-72 上。**串行跑和派工跑共用同一套判定** —— 同一批变异、同一个验证者、
 * 同一套归因。⚠️ 但「判定本身一个字没改」这句话在本条**不成立**：`judgeRun` 的
 * 「主动停掉」那一档改成了判开枪那一刻的快照（修一处间歇性假红，ADR-72 末节记着）。
 * 两句话不是一回事，别把前一句读成后一句。
 *
 * `--brief` 是给**写测试的那个上下文**用的：它打每条变异的 `why`、每条豁免的范围与 `why`，
 * 都是需求语言，可以给；`find`/`replace` 是实现原文，给了就等于让它读实现。
 * 见 process/4-VERIFY.md 的「给测试上下文一张准入读物清单」。
 *
 * 这条防线的强度取决于打出去的那几段怎么写 —— 开跑前用 `why-rule.ts` 的 `briefLeaks` 逐段查，
 * 夹带了实现原文就不开跑、`--brief` 也不打（ADR-70「清单夹带（入口）」一节）。查得出的只是
 * 形如代码的那几种写法，snake_case 的内部名字挡不住（见 `why-rule.ts`）；打的清单（下面 `--brief`
 * 那一段）与查的清单（`briefLeaks`）各写一份，哪天这边多打一栏，那边不跟也不红。
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { attributionFault, exemptionClashes } from './attribution-rule.js'
import { MUTATION_CATALOG, catalogFaultText, readCatalog } from './catalog-rule.js'
import { orderBindingFaults, type OrderFault } from './order-rule.js'
import { briefLeaks } from './why-rule.js'
import {
  type LabelFault, type Verifier, type WiringFault,
  VERIFIERS, allKilled, complete, crashEvidence, exemptionCovered, exemptionLead, judgeRun,
  executionRoutes, labelFaults, labelsOf, mutationEventBase, resolveMutationBaseline, routeDelta, routeReport, type RouteSnapshot,
  anchorMatches, applyMutation, baselineFault, firstPrecheckFault, ownTmpEnv, stopsEarly, tsxCacheName, wiringFault,
} from './mutate-rule.js'
import { CLAIMS_PATH, mutationSourceIdentity } from './claims.js'
import {
  type Ran, type CostBaseline, type CostCombination, type CostIdentity, type CostMutation,
  BEACON_FLAG, beaconFrom, beaconGone, beaconNote, beaconPathOf, billLines,
  configurationCost, configurationCostLines, configurationKey, costObservation,
  groupShot, handNext, hardStopPlan, jobsRunDir, jobsWanted, missingVerdicts, shardKey, shardPlan, shardWanted,
  noStdio, ownGroup, reportLine, staleRunDirs, verifierBill, workerCopyList, workerLine,
} from './jobs-rule.js'
import {
  INTERRUPTS, beginMutation, claimsRestoreAction, onInterrupt, restoreMutation, shootTree, stopJobs, trackTest,
} from './mutate-restore.js'
import { compileCacheDir, tsxCommand } from './tsx-cmd.js'
import { MAIN_COSTS_ENV, mainCostWeights, pileWeigher, type ShardWeights } from './shard-load-rule.js'
import { asTsx, prebuildOne, prebuiltCommand } from './prebuilt.js'
import { countingEnv, parseLaunchLog } from './launch-count.js'
import {
  type BaselineLaunches, type LaunchFinding, type LaunchMutation, type LaunchVerifier, LAUNCH_PART_NAME,
  inProcessLine, launchPartFile, launchFindings, launchRecheck, launchReport, launchTally, settleLaunches, tallyLine,
} from './launch-rule.js'
import { LAUNCH_PRELOAD, infraClosure, selfVerifying } from './verifier-rule.js'
import { realIo, writeAllSync } from './sync-write.js'
import { spawn, type ChildProcess } from './start-process.js'
import { runGitAsync } from './git-entry.js'
import { REDS_DIR, REDS_PART_NAME, REDS_SCHEMA, type RedsRecord, creditedReds, earlyStopWanted, ranAssertions, redsPartName } from './never-red-rule.js'

/**
 * 本文件**唯一**的硬退出（ADR-70「硬退出收口」一节）：退出前要说的话先同步写满 fd 2，再退出。
 *
 * 接管道时 `console.error` 是异步的，排在队里那句会被紧跟着的硬退出掐掉（ADR-72 第 431 行起那张表）；
 * 光换成 `writeFileSync` 也不够，管道一满它写进去一截就抛（`sync-write.ts` 头注释那次实测）。所以退出前的话
 * 全交给这里。需求测试对本文件跑 `exitFaults`：硬退出出了这个函数，或叫它之前同一段里先 `console.` 了一句，
 * 都红。写不出去（读的那头关了、一直不读）也照样退出：这一步的承诺是退出码，那句话尽力写完。
 */
function exitWith(code: number, ...lines: string[]): never {
  if (lines.length) writeAllSync(2, `${lines.join('\n')}\n`)
  process.exit(code)
}

// 观察不参与检查判定；普通收尾的人读行与机器段共用这一份原料。
const costEnabled = !process.argv.includes('--brief') && !process.argv.includes('--worker')
// 启动数文件这一跑重写，开跑先删旧的，排在变异集体检之前：这一跑在哪一步停下、数没数成，
// 检查链最后一步都读不到上一跑的（ADR-145 第十三节第 2 小节）。删不掉（比如那是个目录、没有权限）
// 就以 1 退出、不往下跑，同变异集那几道体检：留着它，最后一步读到的就是上一跑的数
// 分份跑写的那几份（ADR-200）一起删：留着别的份上一跑的，最后一步会拿它与这一跑的拼在一起
const LAUNCHES_FILE = 'output/mutation-launches/launches.json'
if (costEnabled) try {
  rmSync(LAUNCHES_FILE, { force: true })
  if (existsSync(dirname(LAUNCHES_FILE))) for (const name of readdirSync(dirname(LAUNCHES_FILE)))
    if (LAUNCH_PART_NAME.test(name)) rmSync(join(dirname(LAUNCHES_FILE), name), { force: true })
} catch (e) {
  exitWith(1, `✗ 变异测试：上一跑留下的启动数文件删不掉（${e instanceof Error ? e.message : String(e)}）—— 留着它，检查链最后一步读到的是上一跑的数；未施加任何变异`,
    `\n  先把 ${LAUNCHES_FILE} 挪走或删掉再跑。`)
}
// 「每条负片红过哪些断言」那份记录（ADR-240）同样这一跑重写、开跑先删：留着上一跑的，`npm run never-red`
// 读到的就是上一跑的；分份跑写的那几份一起删。删不掉同上，以 1 退出、不往下跑
if (costEnabled) try {
  if (existsSync(REDS_DIR)) for (const name of readdirSync(REDS_DIR))
    if (REDS_PART_NAME.test(name)) rmSync(join(REDS_DIR, name), { force: true })
} catch (e) {
  exitWith(1, `✗ 变异测试：上一跑留下的「红过哪些断言」记录删不掉（${e instanceof Error ? e.message : String(e)}）—— 留着它，npm run never-red 读到的是上一跑的；未施加任何变异`,
    `\n  先把 ${REDS_DIR} 下的 reds*.json 挪走或删掉再跑。`)
}
// 点名的都红了就停（见齐就停）开不开：缺省开；MUTATE_NO_EARLY_STOP=1 关掉，每一条都跑到底，记下的红过哪些断言才是全的（ADR-240）。
// 读不出来就不跑：说不清这一跑停没停，记录就说不清是哪一种。派工的 worker 继承同一份环境，各自读到同一个值
const earlyStop = earlyStopWanted(process.env.MUTATE_NO_EARLY_STOP)
if (earlyStop === undefined) {
  exitWith(1, `✗ 变异测试：说不清要不要提前停 —— MUTATE_NO_EARLY_STOP 只认 1（现在是 ${JSON.stringify(process.env.MUTATE_NO_EARLY_STOP)}）\n`,
    '  照常提前停请把它去掉；未施加任何变异。')
}
let costContext: { identity: CostIdentity; combinations: CostCombination[] } | undefined
const costBaselines: CostBaseline[] = []
const costMutations: CostMutation[] = []
const costMutationIndex = new Map<string, number>()
const costReported = new Set<string>()
const successfulBaselines = new Map<string, string>()
let costPublished = false
const costOutput = (): string => {
  if (costContext === undefined) return 'MUTATION_COST_JSON ' + JSON.stringify({
    schema: 'mutation-cost/v1', kind: 'unavailable', reason: '可信运行身份与实际路由尚未形成',
  }) + '\n'
  const report = configurationCost({ ...costContext, baselines: costBaselines, mutations: costMutations })
  return [...configurationCostLines(report), 'MUTATION_COST_JSON ' + JSON.stringify({
    schema: 'mutation-cost/v1', kind: 'summary', report,
  })].join('\n') + '\n'
}
const publishCost = async (): Promise<void> => {
  if (!costEnabled || costPublished) return
  costPublished = true
  // 等待整段写完再允许硬退出，不能用人读行补一份被截断的机器证据。
  try {
    const output = costOutput()
    await new Promise<void>((done, reject) => {
      const onError = (e: Error): void => reject(e)
      process.stdout.once('error', onError)
      process.stdout.write(output, e => {
        if (e) reject(e)
        else { process.stdout.off('error', onError); done() }
      })
    })
  } catch (e) {
    // 缺段／截断不能作成本证据；观察输出故障不为旧检查另立通过闸门。
    writeAllSync(2, `成本报告未能完整输出：${e instanceof Error ? e.message : String(e)}\n`)   // 写不出去不抛
  }
}
const publishCostAtExit = (): void => {
  if (!costEnabled || costPublished) return
  costPublished = true
  // 早期拒绝与不能异步收尾的路径；写不成只表示没有可用成本段，不改原结论。
  // 管道满了等着写完（`sync-write.ts`）；写不出去不抛
  try { writeAllSync(1, costOutput()) } catch { /* 信号、崩溃或输出故障不保证有段 */ }
}
process.on('exit', publishCostAtExit)
const observeHand = (id: string): void => {
  const index = costMutationIndex.get(id)
  if (index === undefined) return
  costMutations[index] = { id, key: costMutations[index].key, state: 'unknown', reason: '已派出，尚未取得实际启动回报' }
}

interface Mut {
  id: string; req: string; why: string; file: string; find: string; replace: string
  /** 谁来验它。缺省 `test` —— 不写的那些逐字保持原来的行为 */
  by?: string
  /**
   * 该红的那些夹具的名字，**一组，每一条都要红**。和 `by` 同进同出 —— 写了 `by` 就必填，
   * 没写 `by` 就不许写。只收一个名字时，弄红头一条就算抓到，剩下几条明天删光也照样绿。
   */
  kills?: string[]
  /** 实际全跑的维护解释；形状与历史兼容由 routeDelta 判。 */
  full_run?: unknown
}
interface Exemption { req: string; scope?: string; why: string; mitigation?: string }
// 读变异目录只经读取函数（ADR-242）：读不出、形状不对、编号重复都在这一道拒，后面每一步拿到的编号都是唯一的
const catalog = readCatalog(existsSync(MUTATION_CATALOG) ? readFileSync(MUTATION_CATALOG, 'utf8') : undefined)
if (!catalog.ok && catalog.fault.kind === 'duplicate') {
  exitWith(1, `✗ 变异集：${catalog.fault.ids.length} 个编号重复 —— 多条顶着同一个名字，报告指不回表里哪一行\n`,
    ...catalog.fault.ids.map(d => `  ${d}  出现不止一次`),
    '\n  编号是报告里唯一能把一条变异指回表里那一行的东西。复制一条就改掉它的字母。')
}
if (!catalog.ok) exitWith(1, `✗ 变异集：${catalogFaultText(catalog.fault)}`)
const muts = catalog.mutations as unknown as Mut[]
const exemptions = catalog.exemptions as Exemption[]

// 记在谁名下。审计拿 req 回答「这条需求有没有变异守着」—— 写成一个不存在的
// 编号时，变异照样跑、照样被抓到，全绿，而它对任何一条需求都不算数（ADR-34）。
// 名下可以是一条需求，也可以是一条验收判据 —— 豁免常常只豁免其中一条判据。
// 登记表里的 accept 拆成判据数组之前是一段话，那时名单里只有需求编号。
const registry: { id: string; accept: string | { id: string }[] }[] =
  JSON.parse(readFileSync('docs/requirements.json', 'utf8')).requirements
const known = new Set<string>(registry.flatMap(r =>
  [r.id, ...(Array.isArray(r.accept) ? r.accept.map(c => c.id) : [])]))
// 编号重复已在上面读目录那一道拒过（ADR-242），这里交回的只会是记错名下那一种；
// 两种的先后仍由 attributionFault 定（`attribution-rule.ts`）
const fault = attributionFault(muts, [
  ...muts,
  ...exemptions.map(e => ({ id: `豁免 ${e.req}`, req: e.req })),
], known)
if (fault?.kind === 'orphan') {
  exitWith(1, `✗ 变异集：${fault.entries.length} 条记在不存在的需求名下 —— 它们对任何一条需求都不算数\n`,
    ...fault.entries.map(o => `  ${o.id}  记在 ${o.req} 名下，而登记表里没有这条`),
    '\n  守检查链本身的写 harness；守某条需求的写它真实的编号。')
}

// 整条豁免了、名下又有负片：两句话不能都真，审计会把同一条判据同时印成「部分豁免」和「有负片守着」。
// 判定在 `attribution-rule.ts` 的 `exemptionClashes`（只拦范围写成整条的，ADR-261）
const clashes = exemptionClashes(exemptions, muts)
if (clashes.length) {
  exitWith(1, `✗ 变异集：${clashes.length} 条判据整条豁免了、名下又有负片 —— 豁免说没有判定可以认领，负片说改坏了有断言会红，两句不能都真\n`,
    ...clashes.map(c => `  豁免 [${c.req}]  范围写的是整条，名下有 ${c.ids.join('、')}`),
    '\n  负片守住的若只是一部分，把豁免的范围改写成没守住的那一部分；若整条都守住了，撤掉这条豁免；负片其实守的是别的判据，就改它记在谁名下。')
}

// `--brief` 打出去的每一段（变异的 why、豁免的范围与 why）都过一遍；排在上面拒重复编号之后 ——
// `briefLeaks` 按编号报、自己不拒重复（ADR-34 末尾）。两侧分开报：变异的 why 归写变异的人改，
// 豁免的归登记豁免的人改（ADR-70「清单夹带（入口）」一节）。
const leaks = briefLeaks(muts, exemptions)
if (leaks.length) {
  const mutSide = leaks.flatMap(l => l.side === 'mutation' ? [`    ${l.id}  why 夹带实现原文：${l.leak}`] : [])
  const exSide = leaks.flatMap(l => l.side === 'exemption'
    ? [`    豁免 [${l.req}]  ${l.field === 'scope' ? '范围' : 'why'} 夹带实现原文：${l.leak}`] : [])
  exitWith(1, `✗ 变异集：${leaks.length} 处夹带实现原文 —— --brief 会把它漏给写测试的上下文\n`,
    ...(mutSide.length ? [`  变异一侧 ${mutSide.length} 处（改变异的 why）：`, ...mutSide] : []),
    ...(exSide.length ? [`  豁免一侧 ${exSide.length} 处（改豁免的范围或 why）：`, ...exSide] : []),
    '\n  打出去的每一段都说「什么会变错、用户会看到什么」，不引代码。对外契约里的名字不算实现原文。')
}

// 锚点在目标文件里必须恰好出现一次 —— 出现两处以上时替换只改第一处，作者要验的那一处
// 可能一个字没动，而报告照样是绿的（ADR-99 第八、十一、十二节）。数法在 `mutate-rule.ts`
// 的 `anchorMatches`，这里只渲染。零处不在这里拦：那条照旧走「锚点失效，未能应用」。
const ambiguous = muts.flatMap(m => {
  if (!existsSync(m.file)) return []
  const n = anchorMatches(readFileSync(m.file, 'utf8'), m.find)
  return n > 1 ? [`${m.id}  锚点在 ${m.file} 里出现 ${n} 处`] : []
})
if (ambiguous.length) {
  exitWith(1, `✗ 变异集：${ambiguous.length} 条的锚点不唯一 —— 替换只改第一处，要验的那一处可能一个字没动\n`,
    ...ambiguous.map(a => `  ${a}`),
    '\n  把 find 加长到在目标文件里只出现一次（按起点数，重叠的也算两处）。')
}

// 四种写错都在开跑之前拦下 —— 判据在 `mutate-rule.ts` 的 `wiringFault`，这里只把它的
// 裁定翻成人话（`docs/CONVENTIONS.md` 第 10 条）。「名字不认得」与「漏了 kills」是
// **静默的坏**；「不写 by 只写 kills」相反 —— 它**真会生效**（判定收的是验证者和点的名
// 两个独立参数），正因为生效才要拦：那是 ADR-70 明写不承诺、要另外评定的延伸。
// 第四种「kills 不是一组名字」拦的是老写法那个字符串：它连拒都拒不干净 —— 入口拿它去
// 逐项核对清册时当场抛，人看见的是一个栈，而不是「kills 写错了」。
const SAY: Record<WiringFault, (m: Mut) => string> = {
  'unknown-verifier': m => `指的验证者 ${m.by} 不认得 —— 认得的是 ${Object.keys(VERIFIERS).join('、')}`,
  'missing-kills': m => `指了验证者 ${m.by}，却没说该红的是哪几条夹具`,
  'kills-without-by': () => '写了 kills 却没写 by —— 缺省验证者那些不点名（ADR-70 说这条延伸另外评定）',
  'kills-not-list': m => `kills 要写成一组名字（["…"]），${m.by} 那条写的不是`,
}
const miswired = (): string[] => muts.flatMap(m => {
  const fault = wiringFault(m)
  return fault === undefined ? [] : [`${m.id}  ${SAY[fault](m)}`]
})

// 指名了验证者的变异，不许改**验证者自己要用的东西** —— 那是自己验自己，跑出来的
// 绿或红都不算数（ADR-70「两处接缝」第二条）。**整条判据都在 `verifier-rule.ts`**，
// 连遍历也在：递归到多深是判定，不是 I/O（评审指出）—— 留在入口的话，「少走一层」
// 这种坏法没有任何断言够得着，而闭包缩小的那一头是放行。入口只出一个读法。
// 闭包用到才建、只建一次：报错那句的文件数也从它来，不靠哪一道先跑过
let infraBuilt: string[] | undefined
const infraOf = (): string[] => infraBuilt ??= infraClosure(f => existsSync(f) ? readFileSync(f, 'utf8') : undefined)
const selfVerified = (): string[] => muts.filter(m => selfVerifying(m, infraOf()))
  .map(m => `${m.id}  改的 ${m.file} 是 ${m.by} 自己要用的东西`)

// 点的那些夹具真的在，而且各自只有一条叫那个名字 —— 判据在 `mutate-rule.ts` 的
// `labelsOf` / `labelFault`。**扫源码也是判定**（`mutate-restore.ts` 判字面形状那条的同一路数）：
// 扫得出什么决定了清册有多大，而清册小了是拦住、大了是放行。入口只出一个读法，
// 外加「同一个验证者只读一次」—— 上面两道体检已经放行，`by` 到这里必定认得。
// 排在隔离之后，先后由 `mutate-rule.ts` 的 `firstPrecheckFault` 定（见下面那一处调用）。
const inventories = new Map<string, ReadonlyMap<string, number>>()
const inventoryOf = (by: string): ReadonlyMap<string, number> => {
  const had = inventories.get(by)
  if (had !== undefined) return had
  const v = VERIFIERS[by]
  const built = labelsOf(existsSync(v.script) ? readFileSync(v.script, 'utf8') : '', v.declares)
  inventories.set(by, built)
  return built
}
/**
 * 这条负片只要跑验证者的哪几组 —— 交回 `undefined` 就是「整跑」。
 *
 * **任何一条点名的夹具落不进某一组，就整跑。** 那说明它在组外（比如文件末尾
 * 不属于任何一组的那段），缩到子集会把它整段漏掉 —— 而漏掉的表现是「跑完、没红」，
 * 一条本该被抓到的变异会被判成没人抓得住。宁可多跑，不可漏验。
 */
let currentRoutes: RouteSnapshot | undefined
let routesById: Map<string, RouteSnapshot['routes'][number]> | undefined
const currentSnapshot = (): RouteSnapshot => {
  if (currentRoutes === undefined) {
    currentRoutes = executionRoutes(muts, file => existsSync(file) ? readFileSync(file, 'utf8') : undefined)
    routesById = new Map(currentRoutes.routes.map(r => [r.id, r]))
  }
  return currentRoutes
}
const onlyFor = (m: Mut): string[] | undefined => {
  currentSnapshot()
  const only = routesById!.get(m.id)!.only
  return only === undefined ? undefined : [...only]
}
const SAY_LABEL: Record<LabelFault, (m: Mut, label: string) => string> = {
  'unknown-label': (m, k) => `点的夹具「${k}」不在 ${m.by} 的清册里 —— 名字写岔了，或者那条夹具没了`,
  'ambiguous-label': (m, k) => `${m.by} 里不止一条夹具叫「${k}」—— 红的是哪一条分不出`,
}
// 「名单里每一项各查一次」是语义，判定在 mutate-rule.ts，这儿只渲染（CONVENTIONS 第 10 条）
const misnamed = (): string[] => muts.flatMap(m => {
  if (m.by === undefined || m.kills === undefined) return []
  return labelFaults(m.kills, inventoryOf(m.by)).map(f => `${m.id}  ${SAY_LABEL[f.fault](m, f.label)}`)
})
// 三道的先后（接线 → 自己验自己 → 点的夹具）与「见了第一道毛病就不再往下问」都在判定里，
// 这里只把每一道的毛病翻成人话、设退出码（ADR-238）。
const precheck = firstPrecheckFault({ wiring: miswired, 'self-verify': selfVerified, labels: misnamed })
if (precheck?.step === 'wiring') {
  exitWith(1, `✗ 变异集：${precheck.faults.length} 条的验证者接线不成立 —— 它们的绿或红都不算数\n`,
    ...precheck.faults.map(w => `  ${w}`),
    '\n  by 只能写 mutate-rule.ts 认得的那几个；by 与 kills 同进同出，写一个就要写另一个。')
}
if (precheck?.step === 'self-verify') {
  exitWith(1, `✗ 变异集：${precheck.faults.length} 条在自己验自己 —— 它们的绿或红都不算数\n`,
    ...precheck.faults.map(w => `  ${w}`),
    `\n  验证基础设施闭包共 ${infraOf().length} 个文件。要么把变异挪到被测对象上，要么让缺省那个验证者来验它。`)
}
if (precheck?.step === 'labels') {
  exitWith(1, `✗ 变异集：${precheck.faults.length} 条点的夹具立不住 —— 它们的绿或红都不算数\n`,
    ...precheck.faults.map(w => `  ${w}`),
    '\n  kills 要逐字抄验证者里那条夹具的名字。清册静态扫源码得出，只认字面量 ——'
      + '拼出来的名字点不着，把那条夹具的名字写成字面量。')
}

// 顺序契约表上点名的变异对不对得上 —— 判据在 `order-rule.ts`（ADR-148），这里只读那份文档、
// 按种类说人话、设退出码（变异目录用开头读进来的那一份）。**排在最后**：前几道判一条变异的证据算不算数、记在谁名下，
// 这一道判一份文档对变异目录的说法，最细；排在重复编号之后，按编号查才不会查到同名的另一条。
// 读不到交 `undefined`，由判定报成一处 —— 不当成「没有表、没得核」放过去。
const ORDER_DOC = 'docs/ARCHITECTURE.md'
const SAY_ORDER: { [K in OrderFault['kind']]: (f: Extract<OrderFault, { kind: K }>) => string } = {
  unreadable: () => `${ORDER_DOC} 读不到`,
  markers: f => `起止标记不对：BEGIN:ORDER 出现 ${f.begins} 次、END:ORDER 出现 ${f.ends} 次，`
    + `要各恰好一次、开始在前 —— ${ORDER_DOC} 正文里别处不能照抄这两段字`,
  header: () => '表头不对：范围里第一条表格行要恰好有一格「位置」、一格「守它的变异」，下一行紧接着是分隔行',
  stray: () => '不是表格行：表的范围里只能有表格行与空行',
  shape: f => `有 ${f.cells} 格，表头有 ${f.expected} 格`,
  malformed: f => `「${f.text}」像变异编号又不是 —— 编号写成 M-H47-a，区间写成 M-H47-a…n`,
  empty: () => '一条变异也没点名',
  unknown: f => `点名的 ${f.id} 不在变异目录里`,
  'off-site': f => `点名的 ${f.id} 改的是 ${f.file}，不在这一行的位置栏里`,
}
const orderFaults = orderBindingFaults((() => {
  try { return readFileSync(ORDER_DOC, 'utf8') } catch { return undefined }
})(), muts)
// 攒起来一次同步写 fd 2（与下面 `--brief` 同一个理由）：一张表可能报几十处，紧跟着就是硬退出
if (orderFaults.length) {
  const out = [`✗ 变异集：顺序契约表有 ${orderFaults.length} 处与变异目录对不上 —— `
               + `${ORDER_DOC} 里点名的变异要在目录里、改的文件要在那一行的位置栏里\n`]
  for (const f of orderFaults) {
    const say = (SAY_ORDER[f.kind] as (f: OrderFault) => string)(f)
    out.push(`  ${'line' in f ? `第 ${f.line} 行  ` : ''}${say}`)
  }
  out.push('\n  改表或改变异，让两边对上。这里只核点名的变异在不在、file 在不在那一行的位置栏里；'
           + '守不守那一行要人按施加之后的后果判（ADR-146 第一节）。')
  exitWith(1, ...out)
}

if (process.argv.includes('--brief')) {
  // **攒起来一次同步写，不是逐行 console.log。** 下面那句硬退出紧跟在打印之后，而 stdout
  // 接管道时 `console.log` 是异步的 —— 排在队里还没写出去就被 `process.exit` 掐掉。
  // 照自检那条 spawn 路径实测 8 次：豁免行只活下来 2 次，末尾那句汇总只活 1 次，
  // 另外 6 次停在 139／140／221／233 行。而豁免行恰好在最末尾，正是要断言的那一段。
  // 这就是 `mutate-rule.ts` 的 `exitRace` 记着的那个坑 —— 那道判据当时只查**验证者**，
  // 查不到 `mutate.ts` 自己，于是同一个坑在检查链自己身上又踩了一次（#91 评审引出）。
  // 现在本文件的硬退出收口在 `exitWith`，由 `exitFaults` 查（ADR-70「硬退出收口」一节）。
  const out = ['\n变异集 —— 每条变异「违反了什么」。不含实现原文，可以交给写测试的上下文。\n']
  for (const m of muts) out.push(`  ${m.id}  [${m.req}]  ${m.why}`)
  for (const e of exemptions) {
    const lead = exemptionLead(exemptionCovered(e.req, muts))
    out.push(`  ⊘     [${e.req}]  ${lead}${e.scope === undefined ? '' : `（${e.scope}）`}：${e.why}`)
  }
  out.push(`\n共 ${muts.length} 个变异、${exemptions.length} 处显式豁免。`)
  // 主产物：写不满不放过（不设上限），写不出去（读的那头关了）就非零退出、在 fd 2 说一句 —— 交给写测试的
  // 上下文的那份读物缺了半截还以 0 退出，比崩溃更坏（ADR-70「硬退出收口」一节）
  if (writeAllSync(1, `${out.join('\n')}\n`, realIo, Infinity)) exitWith(0)
  exitWith(1, '✗ 变异测试：--brief 那份清单没写完 —— 读的那头关了')
}

/**
 * 验证者那几百个进程共用的一份 V8 编译缓存。
 *
 * 一次验证者跑里真正在断言的部分只占一成三，其余是起进程和装模块 —— 而装模块里
 * 有一大块是同一批源文件被反复编译。Node 自己的这份缓存把编译结果落到盘上，
 * **本仓库只做一件事：告诉它放哪，好让几百次跑共用同一份**（跑在隔离目录里的
 * 那几个 worker 各有各的 cwd，不指绝对路径的话就成了几份互不相通的缓存）。
 *
 * **它失效在源码上，不失效在时间上。** 缓存条目由 Node 按源文本、Node 版本与 V8
 * 参数校验，对不上就当场重编 —— 也就是说，一条变异改过的那个文件永远不会命中
 * 未改之前那一条。缓存里没有任何「上一次的结论」，只有「这段字节码是这段源码编出来的」。
 * 这一层对判定不可见：跑的还是那批断言，抓到还是抓到。
 *
 * 认已有的值：外面已经指了一份就用那份，不覆盖人家的安排。
 */
const NODE_COMPILE_CACHE = compileCacheDir()

const survived: Mut[] = []
const elsewhere: Mut[] = []
const crashed: Mut[] = []
const notApplied: Mut[] = []
const silent: Mut[] = []

// 变异跑不得留下痕迹 —— 源码在 finally 里还原，那份覆盖记录同理。
// 平时 test.ts 认得 MUTATING 标记、既不清也不写；但**变异改的正可能是那个判定
// 本身**，那一次跑就会把记录清掉或写脏。记录只由一次干净的 npm test 产生，
// 在这里存下再放回去，免得一个被抓到的变异顺手把后面的审计弄红。
const claimsBackup = existsSync(CLAIMS_PATH) ? readFileSync(CLAIMS_PATH) : undefined
// 本来就没有记录时**要把新长出来的删掉**：变异改的可能正是写盘资格那个判定，
// 那一跑会凭空写下一份由被改过的源码产生的记录，留下就是给后面的审计递假证。
const restoreClaims = () => {
  const current = existsSync(CLAIMS_PATH) ? readFileSync(CLAIMS_PATH) : undefined
  const action = claimsRestoreAction(claimsBackup, current)
  if (action === 'restore') writeFileSync(CLAIMS_PATH, claimsBackup!)
  else if (action === 'remove') rmSync(CLAIMS_PATH, { force: true })
}
process.on('exit', restoreClaims)
process.off('exit', publishCostAtExit)
process.on('exit', publishCostAtExit)
// 但**没人接管信号时 exit 处理靠不住** —— 裸 node 起时三种打断都不跑它；经 tsx 起时只有 SIGINT／SIGTERM
// 落在没卡在同步等里、也没摘过处理的真进程上才跑（ADR-158 第四节那张表）。Ctrl-C、被杀掉、CI 超时、终端关掉之后
// 留下的是一份被改写的源文件加一份对不上的覆盖记录，而没有任何东西说过它们在那儿。
// 下面记现场那一步顺手把这几个信号接管了（`mutate-restore.ts`），
// 让「被打断」和「跑完」走同一条还原路径 —— 这里不再单写一行，是为了没有一行可忘。

/**
 * 跑一次验证者。**异步等，不能同步等。**
 *
 * 信号处理是排在事件循环上的：同步等子进程（`node:child_process` 里带 Sync 的那几个）
 * 会把事件循环整个挡住，挡住的那段时间里，接管过的信号一次也派发不出去。而变异跑起来
 * 之后，**几乎所有时间都在等子进程**——挡住的正是要接管的那一段。
 *
 * 上一版就是同步等的，实测两条路都不成立：只给这个进程发 SIGTERM，信号被整个吞掉
 * （接管压住了默认动作，处理函数又轮不上），循环跑完还以 0 退出；Ctrl-C 打到整个
 * 进程组时这一轮靠 `finally` 还回去了，但循环照样把剩下两百个变异跑完才停。
 * 两条都是「接管了信号，看上去做了，实际没有」（评审指出）。
 *
 * stdout 和 stderr 分开收：判定认的是自成一行的失败汇总，两股混着收会在块边界
 * 把那一行劈开（`mutate-rule.ts`）。
 *
 * ⚠️ **Windows 上的打断没修，别把下面那个 `detached` 当成全的。**
 *
 * 「起不起得来」那一半已经修好，而且是**三处一起修**的：怎么起 tsx 全仓只此一份，
 * 连同选它的理由都在 `tsx-cmd.ts` 上（ADR-69 第一块欠条 —— 那条欠条自己写明
 * 修法是三处一起改，只改一处就是又一次「只修实例」）。这里只剩没修的那一半。
 *
 * 没修的是**「把它停下来」**：`mutate-restore.ts` 的 `killTest` 打的是
 * 负 pid（经 `shootTree`）—— 负号是 POSIX 的进程组语义，配的是这里的 `detached`。
 * 而 `detached` 在 Windows 上给的是**一个自己的控制台窗口，不是进程组**，
 * 那一刀落不到任何东西上，还被 `catch` 吞掉。
 *
 * 落空的**不是**还原：`onInterrupt` 是「先杀、再还原、才退出」，那一刀被吞掉之后
 * `restoreMutation` 照样跑，源文件还是还得回去（**评审指出，我原先在这里写错了**）。
 * 落空的是子进程那一半：它活着，跑的是被改过的源码，而父进程已经还原完、退出了 ——
 * 正是 `trackTest` 那段注释说的「父进程退掉不会把它带走」那个窗口，
 * 在 Windows 上没有东西关得上它。
 *
 * **覆盖记录也在这个窗口里，但坏法是「被清掉」，不是「被写脏」**（这一段前后被评审
 * 纠正了三次，最后这版是我实际跑出来的）：平时 `MUTATING=1` 让子进程既不清也不写
 * 那份记录，而**变异改坏的可能正是那个判定本身** —— M-H14-e 就是把「谁拥有这份记录」
 * 改成人人有份，于是子进程开跑时把记录**删了**。它写不回一份新的：M-H14-e 自己会被
 * `test.ts` 里那条断言抓到，`fail` 不为零，而写盘资格还要求 `fail === 0`
 * （`claimsPublishable`，那一半没被同时变异）。
 *
 * 实测：造一份记录，改坏 `claimsOwnedBy`，带 `MUTATING=1` 跑一次 —— 退出码 1，
 * 记录没了，也没有新的写出来。所以 Windows 上子进程没被杀掉时，它可能在父进程把
 * 备份放回去**之后**再清一次，盘上于是没有记录：审计报「先跑 `npm test`」。
 * 那是个**响**的坏法（假的「没测过」），不是静默的假证据 —— 方向要说准，
 * 否则修它的人会去防一个不会发生的事。
 *
 * ⚠️ 从「覆盖记录也在这个窗口里」起的这两段，说的是**跑全套、又走串行**的那一种（只派一个：
 * `--jobs=1`、`MUTATE_JOBS=1`、单核机器、清单只剩一条）。
 * 照今天的派法，前一样走不到：`test.ts` 删和写都只在跑全套时做，而 M-H14-e 从 #229 起只跑
 * `h-infra-rules` 一组（ADR-128）—— 它那一跑连删都不删，事先放的记录原样留着（实测记在
 * ADR-69 末尾那块）。后一样在多核机器上也不是缺省：派工跑时验证者跑在 worker 自己那份目录里，那份目录
 * 不带 `.check-cache`（`jobs-rule.ts` 的 `workerCopyList`），删的写的都不是审计读的那一份。
 * 两样都退回去，这两段才又成立。
 *
 * **这一条至今没修，也不假装修了** —— 改它要碰 `mutate-restore.ts` 的杀进程策略
 * （Windows 上得换成 `taskkill /T` 之类），是另一个证据问题。
 *
 * **本仓库的 CI 只跑 Linux，所以上面关于 Windows 的话没有任何自动化验过。**
 * 它靠的是 Node 官方文档 + 代码推理，不是一次真的 Windows 运行。Linux 这一侧
 * 是真跑过的：整条变异链绿。
 */
/**
 * 跑一次验证者。点了名的话**见齐就停** —— 名单里每一条都红过之后不必再等它跑完。
 *
 * 「见齐了没有」是判据，在 `mutate-rule.ts` 的 `allKilled`；这里只管什么时候杀
 * （`docs/CONVENTIONS.md` 第 10 条）。只按**整行**问：收到的字节按 \n 切，最后一段
 * 可能是半行，留着等下一块 —— 拿半行去匹配，名字会在写到一半时就算数。
 */
/**
 * 这一跑有没有人收验证者的号。判定在 `beaconFrom`：串行那条路、被当工具起的 `mutate`、
 * `--brief`，argv 里都没有那个参数，于是这里是 undefined，一个字节都不落盘。
 */
const BEACON = beaconFrom(process.argv)

/**
 * 这一轮的验证者没了，把号抹掉。**判定在 `beaconGone`** —— 这里只剩「它给了就抹」。
 *
 * **先作废，再删。** 只删不作废的话，删失败（只读、盘满）会留下一份**号还合法**的文件；
 * 下一次硬来会拿那个早就死了的号去发刀，而那个号可能已经被系统分给了别人 ——
 * 那正是 ADR-74 里「死号」那一段说的最坏情形，也是这个仓库栽过两次的形状
 * （#116 第二轮评审指出）。先写一个**读回来认不出**的空正文：即便接着的删失败了，
 * 硬来那一步读到的是「号在却认不得」，于是**出一句话、不发刀** —— 响，而且不误伤。
 */
const forgetVerifier = (): void => {
  const gone = beaconGone(BEACON)
  if (gone === undefined) return
  let why: string | undefined
  try { writeFileSync(gone, '') } catch (e) { why = e instanceof Error ? e.message : String(e) }
  try { rmSync(gone, { force: true }); why = undefined } catch { /* 作废成了就够 */ }
  if (why === undefined) return
  // **两步都没成 = 文件里还是一个合法的号**，而这个 worker 接着就去接下一条了。
  // 那个号迟早被系统回收分给别人，下一次硬来就对着无关的一组开刀 —— 正是上面
  // 整段要挡的那一格。所以不许往下走：就地停（#116 第五轮评审指出）。
  // 出话这一步**必须兜住**：它抛出去就是从 `close` 监听器里抛，promise 不 resolve、
  // `runOne` 的 `finally` 走不到 —— 被改过的源码留在 worker 树里。和第五轮在 `hardStop`
  // 那头修的是同一类，我在同一条提交里又犯了一次（#116 第六轮评审指出）。
  writeAllSync(2, `\n⚠️ 验证者的号作废不掉(${why}) —— 这个 worker 停在这里，这一条没有结论\n`)   // 写不出去不抛，说不出也要停
  // **停要走 `onInterrupt`，不能自己还原完就退。** 走信号那条路进来时手上正有一个
  // 活着的验证者（号文件里有号就是证据），而 `onInterrupt` 的顺序是定死的：先杀那一组、
  // 再还原、最后退。自己写「还原+退出」会把杀组那一步整个跳过 —— 恰好在最需要它的那一格
  // 留下孤儿（#116 第七轮评审指出）。从 `close` 那条路进来也安全：`trackTest` 的监听器
  // 装在前面、先跑，已经把这个收摊的子进程抹掉了，`killTest` 拿不到号直接返回。
  onInterrupt()
}

// 正常基线那一跑注入的计数预加载（ADR-145 第十三节）；按本文件的位置找，玩具树里起的 mutate 也找得到
const launchPreload = new URL(`../${LAUNCH_PRELOAD}`, import.meta.url).href
const verifierEnv = (verifier: Verifier, cwd: string | undefined, countLog: string | undefined): NodeJS.ProcessEnv => {
  // 分份只管这一跑自己发哪几条（ADR-197）：验证者里再起的 mutate（玩具树）一律整份，不带它；主干实测（ADR-254）同样只给这一跑
  const { MUTATE_SHARD: _shard, [MAIN_COSTS_ENV]: _costs, ...inherited } = process.env
  const env = { ...inherited, MUTATING: '1', NODE_COMPILE_CACHE }
  return countLog === undefined ? env
    : countingEnv(env, { log: countLog, target: resolve(cwd ?? '.', verifier.script), preload: launchPreload })
}
/** 还没删的专属临时目录：被中断时 `onInterrupt` 直接退出、等不到验证者的 `close`，由退出时那一道补删 */
const ownDirs = new Set<string>()
/** 删一份专属临时目录：链接只删链接本身，共用的编译缓存不动。删不掉（验证者那边又自成一组的子进程还在往里写）不影响结论，那一次留着 */
const dropOwnDir = (own: string): void => {
  // 删成了才从登记里拿掉：这一次删不掉的，退出时那一道再试一次
  try { rmSync(own, { recursive: true, force: true, maxRetries: 3 }); ownDirs.delete(own) } catch { /* 留着，退出时再试 */ }
}
process.on('exit', () => { for (const own of [...ownDirs]) dropOwnDir(own) })
/**
 * 建一份验证者专属的临时目录，里面放好指回共用 tsx 编译缓存的链接（ADR-243）。建不成交 `undefined`：
 * 那一跑照旧用系统临时目录，只是这一次留下的没人收，不因此判这条变异跑不起来
 */
const ownTmpDir = (): string | undefined => {
  let own: string | undefined
  try {
    // 前缀取短：tsx 把通信用的 socket 开在「临时目录/tsx-<用户号>/<进程号>.pipe」，Mac 上这条路径过 104 字节就起不来；验证者里再起玩具 mutate 还会套一层
    own = mkdtempSync(join(tmpdir(), 'kv-'))
    const user = typeof process.geteuid === 'function' ? process.geteuid() : userInfo().username
    const shared = join(tmpdir(), tsxCacheName(user))
    mkdirSync(shared, { recursive: true })
    try { symlinkSync(shared, join(own, tsxCacheName(user)), 'dir') } catch { /* 链不上只是缓存冷，照跑 */ }
    ownDirs.add(own)
    return own
  } catch {
    if (own !== undefined) dropOwnDir(own)
    return undefined
  }
}
const runTest = (verifier: Verifier, kills?: readonly string[], only?: readonly string[], cwd?: string,
  baselineLive?: Set<ChildProcess>, observeSpawn?: () => void, countLog?: string):
  Promise<{ status: number | null; output: string; atStop?: string; started: boolean; ms: number }> =>
  new Promise(resolve => {
    // 带标记跑：变异跑的是被改过的源码，那一次执行留下的覆盖记录不作数，
    // 记录只能由一次干净的测试运行写（test.ts 据此跳过写盘）。
    // 自成一组：被打断时要连它一起结束，而只杀手上这一个是杀不掉的 —— 那一刀是 SIGKILL
    // （`mutate-restore.ts` 的 `killTest`），`tsx` 壳转发不了它，壳底下真正跑脚本的那个进程
    // 照样跑到底（ADR-74 第一节那张表；按这里的起法又实跑过几轮，见 ADR-70 历史文件「追记：补两条负片」一节第六小节那块）。
    // 见齐就停发的是 SIGTERM，要这一组另有理由，见下面 `stopIfSeen`。负 pid 是进程组语义，
    // POSIX 上才成立（见 `tsx-cmd.ts`）
    // 预编缓存里有整棵树现在这一版就裸 node 起，否则照旧 tsx（`prebuilt.ts`，ADR-158）。裸 node 没有壳：
    // 下面说的「壳会转发」「壳隔几十毫秒改发 SIGKILL」那几句只在退回 tsx 时成立，整组照杀，结果一样
    // 这一跑专属的临时目录：结束时整个删掉，被叫停的验证者留下的也一起（ADR-243）。tsx 的编译缓存经链接指回共用那份
    const own = ownTmpDir()
    const env = own === undefined ? verifierEnv(verifier, cwd, countLog) : ownTmpEnv(verifierEnv(verifier, cwd, countLog), own)
    const [exe, argv] = prebuiltCommand(
      only === undefined ? [verifier.script] : [verifier.script, `--only=${only.join(',')}`], cwd, env)
    const kid = spawn(exe, argv, { cwd, stdio: 'pipe', detached: true, env })
    let started = false
    let began: number | undefined
    kid.on('spawn', () => { started = true; began = performance.now(); observeSpawn?.() })
    if (baselineLive === undefined) trackTest(kid)
    else {
      baselineLive.add(kid)
      kid.on('close', () => baselineLive.delete(kid))
    }
    let out = ''
    let err = ''
    /** 我们动手那一刻它说过的话。**没动手就是 undefined** —— 判定据此分岔 */
    let atStop: string | undefined
    // 见齐了就把整组停掉。**杀的是进程组**（负的 pid）。只给手上那个 `tsx` 壳发 SIGTERM，
    // 真正跑脚本的那个进程也会停 —— 壳会转发（ADR-74 第一节那张表）；里面那个卡在同步等里
    // 回不了话时，壳隔几十毫秒改发 SIGKILL（读 tsx 4.23.12 的源码得来，见 ADR-70 历史文件「追记：补两条负片」一节第六小节）。
    // 自检的子进程不接这边的管道，关闭照样几十毫秒就来，省下的时间不会丢。
    // 只给壳发的话，停不到的是验证者**自己起的**子进程：没人杀它们，验证者停了，它们照样
    // 跑到自己结束、照样写盘（按这里的起法实跑过，见 ADR-70 历史文件「追记：补两条负片」一节第六小节那块）—— 所以要杀整组，它们在
    // 组里，一起停。验证者那边又自成一组的子进程整组收不到，由 `shootTree` 照进程表另补一刀（ADR-270）。自检是同步等子进程的，
    // 见齐那一刻手上可能正跑着一个 —— 下面「快照留在开枪之前」那句说的临死补打，就是这一刀打到了它
    const stopIfSeen = (): void => {
      // 停不停与启动数的判定共用一个谓词（`stopsEarly`，理由在它头上）；`kills === undefined` 那一半它也判，
      // 这里再写一遍只为让下面拿到收窄过的类型
      if (atStop !== undefined || kills === undefined || !stopsEarly(verifier, kills, only)) return
      // 关了提前停的这一跑每一条都跑到底（ADR-240）；启动数的账照旧按会停记，这一跑不拿去比启动数
      if (!earlyStop) return
      // **两股各自截**：合起来再截会把两者之间那个人为插入的换行当成行尾，于是先到的
      // 那一股的半行被当成整行 —— 名字写到一半就算数，后缀还没到就把人杀了（#99 评审指出）
      const whole = complete(out) + complete(err)
      if (!allKilled(whole, kills)) return
      // **杀成了才算停过**：信号发不出去（负 pid 在别的平台上不成立、或者它正好自己退了）
      // 时把标志立起来，判定就会去走那条绕开汇总的路，而这一次其实是跑到底的 ——
      // 一次普通的「非零退出、没有汇总」会被记成被抓到（#99 第二轮评审指出）
      // 验证者再脱离出去起的进程一起停（`shootTree`，ADR-270）；那一组这一刀没发出去，才算没杀成
      if (shootTree(-(kid.pid as number), 'SIGTERM', false)) {
        // **快照留在开枪之前。** 这一刀连验证者手上的子进程一起杀，它临死会补打一句
        // 带「进程」记号的失败 —— 那是我们自己打出来的，不能算进这条变异的账
        atStop = whole
      } /* 没杀成：这一次就当没停过，按老规矩判 */
    }
    kid.stdout.on('data', d => { out += d; stopIfSeen() })
    kid.stderr.on('data', d => { err += d; stopIfSeen() })
    // 压根没起来（命令不在、权限不足）也要留下话：那时两股都是空的，
    // 判定只会说「跑不起来」，而人得知道是没起来还是跑崩了
    kid.on('error', e => { err += `\n${e}` })
    kid.on('close', (code, signal) => {
      const ms = began === undefined ? 0 : Math.round(performance.now() - began)
      forgetVerifier()
      // 裸 node 起的按 tsx 的壳会报的那样换算信号死亡（`asTsx`）：判定与成本账看到的退出码不随起法变
      const { status } = asTsx(argv, code, signal)
      if (own !== undefined) dropOwnDir(own)
      resolve({ status, output: `${out}\n${err}`, atStop, started, ms })
    })
    // **留号在装完那两个监听器之后。** 放在 `trackTest` 紧后面的话,这一句一抛就落在
    // 「验证者已经起来、监听器还没装」那个缝里 —— promise 永不落地,`runOne` 的 `finally`
    // 不跑,被改过的源文件留在工作区。
    //
    // **抛了不能就这么放着。** 头一版在这里把异常吞掉,注释还写着「不许留下孤儿」——
    // 而那正是它干的事:验证者已经在跑,号文件却不存在,派工那头读到 ENOENT 会当成
    // 「压根没起验证者」,于是这一组被静默过继出去(#116 第一轮评审指出)。
    // 手上有号,就地连组收掉:这一条于是没有结论,而**没有结论不是通过**
    // (`process/README.md` 总纲),下游会当作「跑不起来」报出来,带着下面这句现场。
    const note = beaconNote(BEACON, kid.pid)
    if (note !== undefined) {
      try { writeFileSync(note.path, note.text) } catch (e) {
        err += `\n⚠️ 验证者的号发不出去(${e instanceof Error ? e.message : String(e)})`
             + ` —— 就地把那一组收掉,这一条没有结论`
        // 算号走同一道判定(同样的往返核对与自保守卫),不在入口里另写一份
        const shot = groupShot(`${kid.pid}\n`, { pid: process.pid, pgid: readOwnGroup() })
        if (shot !== undefined) shootTree(shot, 'SIGKILL', true)
      }
    }
  })

/**
 * 跑一条变异：应用、跑验证者、判、还原。**串行跑和派工跑共用这一份。**
 *
 * 两边各写一份的话，「还原」「判定」这些正是分岔的地方 —— 而分岔出来的差别，
 * 在报告上和「这条变异本来就是这个结论」长得一模一样。
 *
 * **现场跟着结论一起交出去，不留在这儿。** 判 `crashed` 那一档要摆出验证者说过什么，
 * 而派工跑的时候「跑」在 worker 进程里、「报」在派工进程里 —— 现场留在局部变量里，
 * 过不了那道进程边界，报告就只剩一句「跑不起来」而没有为什么。那正是这一档
 * 唯一的用处（分辨「真崩了」与「这一次不巧」）。
 */
const runOne = async (m: Mut): Promise<Ran> => {
  const orig = readFileSync(m.file, 'utf8')
  if (!orig.includes(m.find)) return { outcome: 'not-applied', status: null, stopped: false, output: '', ms: 0, started: false, red: [] }
  beginMutation(m.file, orig)
  try {
    // 写盘也在这一段里面：写盘是先截断再写的，写到一半抛出去（盘满、IO 错）留下的是
    // 半份源文件，而那时 `finally` 要是够不着，被截断的那份就留在工作区里，
    // 记着的现场谁也不去取（评审指出）
    const mutated = applyMutation(orig, m.find, m.replace)
    writeFileSync(m.file, mutated, 'utf8')
    // 被改的这一个文件编进预编缓存（按正文存，不必还原）；编不出来就不写，验证者退回 tsx（ADR-158）
    prebuildOne(m.file, mutated)
    // 非零退出是期望的结果 —— 但要看是断言红的,还是进程死在半路(被信号杀掉时 status 为 null);
    // 点了名的还要再看一层:红的是不是 kills 说的那一条
    const verifier = VERIFIERS[m.by ?? 'test']
    // 量的是验证者那一段：起验证者到它退出（或点名的都红了被停掉）—— 乘法要的就是这个数
    const r = await runTest(verifier, m.kills, onlyFor(m))
    const outcome = judgeRun(r.status, r.output, verifier, m.kills, r.atStop)
    return {
      outcome, status: r.status, stopped: r.atStop !== undefined, output: r.output, ms: r.ms, started: r.started,
      // 这一次红过的有名字的断言，名字只认这个验证者清册里的（ADR-240）。停下的那一次与判结论一样只认停下那一刻的输出：
      // 停掉之后才冒出来的、被截了半截的那一行不算
      red: creditedReds(outcome, r.atStop ?? r.output, inventoryOf(m.by ?? 'test')),
    }
  } finally {
    restoreMutation()
  }
}

/** 真跑了的每一条用的哪个验证者、跑了多久 —— 收尾时按验证者记账（ADR-99 第八节那个乘法） */
const timed: { verifier: string; ms: number }[] = []
/** 每一条红过哪些断言 —— 收尾时写成一份记录，`npm run never-red` 读（ADR-240） */
const reds: RedsRecord[] = []

/** 一条变异的结论怎么报、记在哪一摞里。**派工那一侧也走这里**，报告只此一份写法 */
const record = (m: Mut, ran: Ran): void => {
  const route = routesById?.get(m.id)
  if (costEnabled && route !== undefined) {
    const key = configurationKey(route)
    const observation = costObservation(m.id, key, ran, successfulBaselines.get(key))
    const index = costMutationIndex.get(m.id)
    if (index === undefined || costReported.has(m.id)) costMutations.push(observation)
    else costMutations[index] = observation
    costReported.add(m.id)
  }
  if (ran.outcome !== 'not-applied') timed.push({ verifier: m.by ?? 'test', ms: ran.ms })
  // 记的是这一次真跑了的那几组：选中的连同它们依赖的（路由的 executes）—— 依赖组的断言也跑了，只记选中的会把它们报成没跑到
  const only = onlyFor(m) === undefined ? undefined : [...routesById!.get(m.id)!.executes]
  // 没带红过哪些的回报（旧 worker）不记：记成「什么都没红」清单就多报；少了这一条，never-red 拼记录时说缺了哪条、不出清单
  if (ran.red === undefined) console.log(`  ⚠ ${m.id}  回报里没有红过哪些断言，这一条不进记录`)
  else reds.push({ id: m.id, by: m.by ?? 'test', ...(only === undefined ? {} : { only }), ran: ranAssertions(ran.outcome), stopped: ran.stopped, red: ran.red })
  if (ran.outcome === 'not-applied') {
    notApplied.push(m)
    console.log(`  ⚠ ${m.id}  锚点失效，未能应用`)
  } else if (ran.outcome === 'caught') console.log(`  ✓ ${m.id}  [${m.req}] 被抓到`)
  else if (ran.outcome === 'elsewhere') {
    elsewhere.push(m)
    console.log(`  ✗ ${m.id}  [${m.req}] 红的不是点名的那些 —— ${m.by} 确实红了，`
                + `但点名的「${(m.kills ?? []).join('」「')}」里有没红的`)
  } else if (ran.outcome === 'crashed') {
    crashed.push(m)
    console.log(`  ✗ ${m.id}  [${m.req}] 跑不起来 —— 验证者死在半路,没有任何一条断言抓到它`)
    // 现场：退出码、有没有因为见齐点名而主动停、以及验证者打出来的失败行。
    // 带记号的那些是判定一票否决的原因,不带记号的说明断言真的红过 —— 两者分得开。
    // ⚠️ 「没主动停」**不等于「跑到了尾」**：被信号杀掉的那一次也是没主动停（评审指出，
    // 头一版写成「跑到了尾」，跟「无，被信号杀掉」摆在同一行里自相矛盾）。
    // 留哪几行是判定，在 `mutate-rule.ts`（`docs/CONVENTIONS.md` 第 10 条）。
    console.log(`      退出码 ${ran.status === null ? '（无，被信号杀掉）' : ran.status}`
                + ` · ${ran.stopped ? '见齐点名的就停了' : '未因见齐点名而主动停'}`)
    const scene = crashEvidence(ran.output, VERIFIERS[m.by ?? 'test'])
    if (scene.lines.length === 0) console.log('      验证者一个字都没打出来')
    else {
      // 两种现场的前缀**分得开**：`│` 是成形的失败行（断言说了话），
      // `┆` 是原始输出的尾巴（一条成形的失败行都没有，八成是真崩了）。
      if (scene.raw) console.log('      没有成形的失败行，下面是它最后几行输出：')
      for (const l of scene.lines) console.log(`      ${scene.raw ? '┆' : '│'} ${l}`)
    }
    if (scene.omitted) console.log(`      （另有 ${scene.omitted} 行未显示）`)
  } else { survived.push(m); console.log(`  ✗ ${m.id}  [${m.req}] 存活 —— ${m.why}`) }
}

/**
 * 干活的那一侧：从 stdin 一行一个编号收，跑一条回一句，收到 EOF 就收工。
 *
 * **只往 stdout 写结论那一种行**，人看的报告由派工那一侧打 —— 两边都打的话，
 * 同一条变异在同一份输出里出现两次，而两次的措辞将来一定会岔开。
 *
 * 每条结论等待 stdout 的写回回调再接下一条或正常退出；暂时背压交给流等待，
 * 写回失败向外传播，不能把排队未交回的结论当成正常完成。
 */
if (process.argv.includes('--worker')) {
  // coordinator 已核可信历史；worker 在施变前冻结同一正常源码路由，不读取被排除的 .git。
  currentSnapshot()
  // **抹号的处理函数要装在第一次 `beginMutation` 之前**，也就是排在 `mutate-restore`
  // 那个会退掉进程的处理函数之前 —— 否则温和那条路上 worker 收到 SIGTERM 就走
  // `onInterrupt` 硬退出，`close` 永远不来，整 5 秒宽限期里人人都留着一份死号。
  //
  // ⚠️ **它必须自己也把进程收掉，不能只做清理。** 装上任何一个处理函数，Node 的默认
  // 终止动作就被压住（实测：只做清理的那种，进程照样活着）—— 这一句到 `beginMutation`
  // 装上真正那个之间收到 SIGTERM 的 worker 会只清理、接着等 stdin，派工看不到它
  // `close`，白等满整个宽限期（#116 第四轮评审指出）。抹号排在收尾**之前**是有意的：
  // 万一在这两句中间被硬杀，号文件已**作废**（写空），派工读到「号在却认不得」——
  // 出一句话、不发刀，而不是对着一个可能已被回收的号开刀。
  for (const sig of INTERRUPTS) process.on(sig, () => { forgetVerifier(); onInterrupt() })
  const byId = new Map(muts.map(m => [m.id, m]))
  for await (const line of createInterface({ input: process.stdin })) {
    const m = byId.get(line.trim())
    if (m === undefined) break
    const report = `${reportLine(m.id, await runOne(m))}\n`
    await new Promise<void>((done, reject) => {
      process.stdout.write(report, error => error ? reject(error) : done())
    })
  }
  exitWith(0)
}

/**
 * 派工那一侧：一人一个隔离目录，一条一派，谁先空出来谁接下一条。
 *
 * **隔离到目录，不是到进程。** 一条变异是真的改写一份源文件；两条同时改同一棵树，
 * 验证者跑的就是「两处叠在一起」那棵树，而报告仍按条归因 —— 每一条的绿或红都不算数。
 * 所以每个 worker 拿一份自己的源码树：改的、还的、它那一跑写下的覆盖记录，全在自己那份里。
 * `node_modules` 是符号链接，那份没人改。
 *
 * 副本带哪些文件由 git 说（`workerCopyList`，ADR-72 第 303 行）：受跟踪的加上没被忽略的，`.check-cache`
 * 不带 —— worker 目录自己就在那底下，带进去会一路复制自己。原先是 `cpSync` 整棵复制、靠一张手抄的跳过表挡，
 * 还靠着它一处没写进文档的次序（`filter` 跑在「目标在源底下」那道检查之前）；照清单一份一份建之后两样都不靠了。
 *
 * 报告的行序是**跑完的先后**，不再是清单的顺序（串行那条路仍是清单顺序）。
 * 每行自带编号，归因不受影响；换来的是跑的过程中一直有东西在动，而不是憋到最后一次吐完。
 */
const JOBS_ROOT = '.check-cache/mutate-jobs'
/**
 * 这一跑自己那一层（ADR-74 第 237 行）：副本与号只建在这一层里。开工前另清进程已不在的那几层，
 * 作业根本身不删 —— 同一棵树上同时开、还活着的另一跑那一层不碰（同一个进程号空间里）。
 */
const JOBS_DIR = jobsRunDir(JOBS_ROOT, process.pid)
/** 那个进程还在不在。问不出来（`EPERM`：在，只是不归我们管）也算在 —— 宁可留着不收，不可删掉人家的 */
const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
}
/**
 * 开工前：清掉已经不在的那几跑留下的层（判定在 `staleRunDirs`），再清自己这一层。
 * 原先这里是整删作业根 —— 两跑同时开时，后来的把先来的那份连号文件一起抹掉。
 */
const freshJobs = (): void => {
  let names: string[] = []
  try { names = readdirSync(JOBS_ROOT) } catch { /* 还没有作业根 */ }
  for (const name of staleRunDirs(names, pidAlive)) rmSync(join(JOBS_ROOT, name), { recursive: true, force: true })
  rmSync(JOBS_DIR, { recursive: true, force: true })
}
/**
 * 收尾：只删自己这一层，作业根留着（空的也留）。删空根那一下会撞上另一跑正在建自己那一层的
 * 头一级目录，那一跑的复制当场 `ENOENT`、整跑硬来（#466 CodeRabbit 第 1 轮指出，ADR-74 末节）；
 * 一个空目录留在 `.check-cache` 底下无害，不进 worker 副本
 */
const dropJobs = (): void => {
  rmSync(JOBS_DIR, { recursive: true, force: true })
}
/** 宽限期：请 worker 自己收摊之后等多久。它们要停掉手上的验证者、把动过的那份还回去 */
const GRACE_MS = 5000
const SELF = fileURLToPath(import.meta.url)

/**
 * 读一份号。**「没有这个文件」与「读不动」不能压成同一个值**：前者是「量出来是零」
 * （那个 worker 没起验证者），后者是「没量成」（fd 到顶、权限），而硬来那一步正是
 * fd 到顶最爱发生的地方。压成一个值的话，真出事那次就淹在一堆正常里（`CONVENTIONS.md` 第 3、6 条）。
 */
const readBeacon = (path: string): { text?: string; error?: string } => {
  try { return { text: readFileSync(path, 'utf8') } }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'ENOENT' ? {} : { error: code ?? String(e) }
  }
}

/**
 * 要带进 worker 副本的文件，开工前问一次 git、整跑共用（判定在 `workerCopyList`，ADR-72 第 303 行）。git 起不来、
 * 以非 0 退出、或判定说不开工的，在建任何隔离目录之前以 1 退出 —— 一份不知道该带什么的副本不能拿来跑。
 */
let copyList: string[] | undefined
const workerFiles = async (): Promise<void> => {
  if (copyList !== undefined) return
  // 异步问：这个入口接管了信号，同步等子进程的那一会儿信号处理器跑不了（h-mutate 的「没有一处同步等子进程」）
  // 经 git 入口异步问（ADR-221）：不在它表里的问法当场抛错
  const git = async (...args: string[]): Promise<string> => {
    const r = await runGitAsync(args)
    if (r.error !== undefined || r.status !== 0) {
      exitWith(1, `✗ 变异测试：没法问 git 哪些文件要带进 worker 的副本（git ${args.join(' ')}）—— `
        + `${r.stderr.trim() || r.error?.message || `退出码 ${r.status}`}；没有建任何隔离目录，也没施加任何变异`)
    }
    return r.stdout.toString('utf8')
  }
  const plan = workerCopyList(await git('rev-parse', '--show-prefix'), await git('ls-files', '-z', '--cached', '--others', '--exclude-standard'))
  if ('fault' in plan) exitWith(1, `✗ 变异测试：${plan.fault} —— 没有建任何隔离目录，也没施加任何变异`)
  copyList = plan.files
}
/**
 * 照那份清单建一份副本。受跟踪、工作树里却已删掉或已不是文件的（`--cached` 照列）跳过 —— 副本跟工作树一样没有它；
 * 符号链接照原样建成符号链接，不跟进去。空目录不在清单里，副本里没有（原先整棵复制时有）。
 */
const copyIntoWorker = (dir: string): void => {
  mkdirSync(dir, { recursive: true })
  if (copyList === undefined) throw new Error('建副本之前没问过 git 要带哪些文件')
  for (const rel of copyList) {
    let link: boolean
    try {
      const st = lstatSync(rel)
      // 受跟踪的路径在工作树里成了目录（或是个子模块）、管道之类的特殊文件：副本跟工作树一样，没有那个文件。
      // 管道不能拿去复制 —— 没人写的时候一打开就挂住，整跑停在建副本那一步（#467 CodeRabbit 第 1 轮）
      if (!st.isFile() && !st.isSymbolicLink()) continue
      link = st.isSymbolicLink()
    } catch (e) {
      // 已删掉，或上一级成了文件：同上
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      throw e
    }
    const to = join(dir, rel)
    mkdirSync(dirname(to), { recursive: true })
    if (link) symlinkSync(readlinkSync(rel), to)
    else copyFileSync(rel, to)
  }
}

/**
 * 这个进程自己那一组的号，拿不到就 undefined。判定（怎么从那一行里切出来）在 `ownGroup`。
 * 拿不到时自保守卫那一格就是没守 —— 非 Linux、procfs 没挂的时候如此，记在 ADR-74。
 */
const readOwnGroup = (): number | undefined => {
  try { return ownGroup(readFileSync('/proc/self/stat', 'utf8')) } catch { return undefined }
}

const dispatch = async (jobs: number): Promise<void> => {
  await workerFiles()
  freshJobs()
  const queue = mine.map(m => m.id)
  const byId = new Map(muts.map(m => [m.id, m]))
  const reported = new Set<string>()
  /** 一个槽 = 一个 worker 壳,加上它那份号文件搁哪 */
  const live = new Set<{ kid: ChildProcess; beacon: string }>()
  // 硬来那一步：还没停的 worker 直接杀掉，把目录收干净，非零退出（这一跑没跑完，不能算过）。
  // ⚠️ **那一刀落在 tsx 壳上，连 worker 自己都没杀到**（实测：SIGTERM 壳会转发、worker 死；
  // SIGKILL 转发不了、worker 活着，而且 `close` 永远不来）。验证者更够不到 —— 它是
  // `detached` 起的、自成一组。所以这里不再只发那一刀：判定 `hardStopPlan` 排出整张计划，
  // 壳一刀、每个读得出号的验证者组一刀、读不动或认不出的各出一句话、最后才删目录。
  // **「真 worker 仍然活着」这一格本条没修**，边界与修法记在 ADR-74（ADR-72 那张欠条已还）
  //
  // ⚠️ **没起来的那个不许杀。** `spawn` 因为资源不够没起来时交回的对象上 `pid` 是
  // undefined，而对它调 `kill` 打出去的**不是「那个子进程」** —— 实测那一刀落在
  // **调用者自己这个进程组**上：派工进程当场 137（SIGKILL，不是未捕获异常的 1），
  // 收目录那一句再也走不到，半成品副本连同里面那份**被改过的源码**留在盘上。
  // 在终端里跑的话，挨这一刀的还包括人的那个前台组。
  // `mutate-restore.ts` 的 `killTest` 早就有这个守卫（`pid === undefined` 就返回），
  // 这里漏了 —— 同一个坑的第二处。
  //
  // 是 #111 的 CI 逼出来的：同一个提交两个 job 一绿一红，红的那次报「隔离目录没收干净」。
  // 本地同形状 32 次复现到 2 次，插同步标记定位到死在「杀第 N 个 pid=undefined」那一句。
  // 起不来那几条路要说的那句话交进来、头一个同步写出去（ADR-70「硬退出收口」一节）：先 `console.error`
  // 再叫它的话，那句排在队里，随后的硬退出把它掐掉 —— ADR-72 那张表「派工循环」三行说的正是这几条路
  const hardStop = (...lines: string[]): never => {
    if (lines.length) writeAllSync(2, `${lines.join('\n')}\n`)
    const self = { pid: process.pid, pgid: readOwnGroup() }
    for (const step of hardStopPlan(live, readBeacon, self)) {
      if (step.do === 'kid') { try { step.kid.kill('SIGKILL') } catch { /* 早没了 */ } }
      // 连验证者再脱离出去起的进程一起收（`shootTree`，ADR-270）
      else if (step.do === 'group') shootTree(step.shot, 'SIGKILL', true)
      else if (step.do === 'warn') writeAllSync(2, step.text)   // 写不出去不抛，说不出也要收完
      else break
    }
    // 收不动也要把话说完整。这一步的承诺是「杀干净、收目录、非零退出」，而递归删一棵树
    // 是要开目录的：实测剩 0 个 fd 时 `rmSync` 抛 `EMFILE(scandir)`，剩 1 个就够。
    // 这条路触发的条件正是 fd 到顶，所以那一支够得着 —— 真撞上时让人知道半成品留在哪，
    // 比让异常冒上去盖掉上面那句真正的诊断强。（⚠️ 这一支在真入口上还没撞到过。）
    try {
      dropJobs()
    } catch (e) {
      // **走 `exitWith`，不用 `console.error`。** 这就是硬退出前那句话：这一句的**全部用处**就是告诉人
      // 半成品留在哪，被截掉就等于没有（#112 第二轮机器评审指出）
      exitWith(1, `\n  ⚠️ 隔离目录没收干净（${e instanceof Error ? e.message : String(e)}）`
                  + ` —— 半成品副本留在 ${JOBS_DIR}，以后哪一跑开头见这个进程已不在就会清掉`)
    }
    exitWith(1)
  }
  for (const sig of INTERRUPTS) {
    process.on(sig, () => stopJobs([...live].map(s => s.kid), () => hardStop(), GRACE_MS,
                                   (fn, ms) => { setTimeout(fn, ms) }))
  }
  // **建目录那一步抛出来的，也要走收尾。** 建副本 / `symlinkSync` 在第 i 个上失败时，
  // 前面已经起来的 worker 正拿着任务在跑，而 `Promise.all` 会把异常直接抛上去、
  // 跳过下面那句删目录 —— 活着的子进程和半成品目录都留下了。走跟打断同一条硬来路径
  // （杀干净、收目录、非零退出），不另写一份（#109 第四轮评审指出）
  try {
    await Promise.all(Array.from({ length: jobs }, (_unused, i) => new Promise<void>(done => {
    const dir = join(JOBS_DIR, `w${i}`)
    copyIntoWorker(dir)
    symlinkSync(resolve('node_modules'), join(dir, 'node_modules'))
    // 号文件搁在 `w<i>/` 的**兄弟**位置(判定在 `beaconPathOf`),绝对路径交给 worker ——
    // 它的 cwd 是 `dir`,相对路径会落进那棵被复制的树里
    const beacon = resolve(beaconPathOf(JOBS_DIR, i))
    const [exe, argv] = tsxCommand([SELF, '--worker', `${BEACON_FLAG}${beacon}`])
    const kid = spawn(exe, argv,
      { cwd: dir, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, NODE_COMPILE_CACHE } })
    const slot = { kid, beacon }
    live.add(slot)
    // **起不来有三种形状，缺哪一条都是洞**（实测与事件序记在 ADR-72）：有的 errno
    // 同步抛（ENOTDIR），外层 `try/catch` 接得到；有的只发 `error` 事件（ENOENT），
    // 接不到 —— 而 `error` 没人听的话 Node 当未捕获异常退掉，活着的 worker 和隔离目录
    // 全留下；资源不够那一种更早，连 stdio 都没装上，由下面那一问认出来
    kid.on('error', e => {
      hardStop(`\n✗ 变异测试：worker 起不来 —— ${e.message}`)
    })
    // 为什么这一问必须在这里、而且在给 stdin 装监听器之前：判定与理由见 `noStdio`。
    // 实测（node v22.22.2）：`spawn` 那一刻剩 ≤6 个 fd 走这一支，剩 ≥8 个正常。
    // 耗尽位置随环境变化，小语料也可能在前面建副本那一步先撞 EMFILE（ADR-104）。
    // 自检现在给复制留空间，只在真实 worker spawn 前耗尽描述符，专门验证下面这一支。
    if (noStdio(kid)) {
      hardStop('\n✗ 变异测试：worker 起不来 —— 起进程时资源不够，Node 连管道都没装上。'
               + '最常见是打开的文件数到顶（EMFILE／ENFILE）：调高 `ulimit -n`，'
               + '或者用 `--jobs=` 少派几个。')
    }
    // worker 已经没了还往它 stdin 写，常见情形是流已关闭、编号被**静默丢掉**（由核账兜住）；
    // 只有死亡窗口里那一下才真发 EPIPE，而那是异步的，没人听就是未捕获退出
    kid.stdin.on('error', () => {})
    // 派哪一条、什么时候关输入是判定（`handNext`），这里只照做
    const hand = () => {
      const h = handNext(queue)
      if ('end' in h) kid.stdin.end()
      else { observeHand(h.send); kid.stdin.write(`${h.send}\n`) }
    }
    createInterface({ input: kid.stdout }).on('line', line => {
      const got = workerLine(line)
      if (!('report' in got)) {
        // **带着记号却读不出来 = 协议坏了，得让这个 worker 收摊。** 它这会儿正等着下一个
        // 编号，而那一条已经不会有结论了；不收摊的话它永远等下去、`close` 永远不来、
        // 这里的 `Promise.all` 也就永远不返回 —— **整条检查挂住，而不是硬失败**。
        // 模块头上承诺的是后者（「汇报行被截断……少一个就是硬失败」），挂住连核账
        // 那一步都走不到。收摊之后剩下的编号由别的 worker 领，没领到的由核账报出来。
        // 不带记号的那种是验证者漏出来的闲话，照旧跳过（#109 第三轮评审指出）。哪一种由 `workerLine` 判
        if ('end' in got) kid.stdin.end()
        return
      }
      const r = got.report
      reported.add(r.id)
      const m = byId.get(r.id)
      if (m !== undefined) record(m, r)
      else costMutations.push(costObservation(r.id, '未知配置', r))
      hand()
    })
    kid.on('close', () => { live.delete(slot); done() })
    hand()
    })))
  } catch (e) {
    hardStop(`\n✗ 变异测试：派工没能起来 —— ${e instanceof Error ? e.message : String(e)}`)
  }
  dropJobs()
  // 派出去却没回话的：跑它的那一份崩了、被杀了、或者那一行没写出来。三种在输出上
  // 长得一样 —— **那一条没有结论**，而没有结论不是通过（`process/README.md` 总纲）
  for (const id of missingVerdicts(mine.map(m => m.id), reported)) {
    const m = byId.get(id)
    if (m === undefined) continue
    silent.push(m)
    console.log(`  ✗ ${m.id}  [${m.req}] 没有结论 —— 派出去了，跑它的那一份没回话`)
  }
}

// 这一跑只跑清单的第几份（ADR-197）：CI 上几台 runner 各跑一份，本地不写就是整份。开跑前的检查照旧按整份清单做；
// 子集基线、启动数、成本报告、施变、派工与收尾那一句按这一份（ADR-200）
const shard = shardWanted(process.env.MUTATE_SHARD)
if (shard === undefined) {
  exitWith(1, `✗ 变异测试：说不清这一跑是第几份 —— MUTATE_SHARD 要写成「k/n」，1 ≤ k ≤ n（现在是 ${JSON.stringify(process.env.MUTATE_SHARD)}）\n`,
    '  跑整份请把它去掉，不要写一个读不出来的值；未施加任何变异。')
}
// 同一种子集配置的整摞落在同一份里（ADR-200），这一份只跑自己那几种配置的基线；整跑的没有子集基线，各自成一摞
// 按主干上一跑的实测秒数分（ADR-254）：每摞的秒数取 `MAIN_COSTS_ENV` 指着的那份成本报告（`mainCostWeights` 认），
// 与负载闸门（`npm run shard-load`）读同一份文件、用同一个函数，各份与闸门的分法处处一样。
// 只分一份时用不着秒数，也就不读；要分却没设那个变量是接线错了，不跑。设了但取不到（主干上没有能用的一跑、文件认不得）就按条数分：
// 每一条照样有一份跑它，只是分得不平 —— 各份读的是同一个文件，退回按条数时也一起退，不会一份按秒数、一份按条数
const sharded = shard.count > 1
let weights: ShardWeights | undefined
let measuredFrom: string | undefined
if (sharded) {
  const costsPath = process.env[MAIN_COSTS_ENV]
  if (costsPath === undefined) exitWith(1, `✗ 变异测试：要分份却没设 ${MAIN_COSTS_ENV}（主干上一跑的成本报告在哪）\n`, '  未施加任何变异。')
  else {
    let got: ReturnType<typeof mainCostWeights>
    try { got = mainCostWeights(readFileSync(costsPath, 'utf8')) } catch (e) { got = { unavailable: `读不到 ${costsPath}（${e instanceof Error ? e.message : String(e)}）` } }
    if ('unavailable' in got) console.log(`⚠ 变异测试：取不到主干上一跑的实测（${got.unavailable}），这一跑按条数分份`)
    else { weights = got.weights; measuredFrom = `主干 run ${got.run}、提交 ${got.headSha.slice(0, 7)}` }
  }
}
// 分法与称出来的每份重量出自同一次 `shardPlan`：按秒数分时把每份多重打出来，与负载闸门那一行、与这一份的实际墙钟对得上
const plan = shardPlan(muts, m => shardKey(m.by, onlyFor(m)),
  weights === undefined ? (_key, pile) => pile.length : pileWeigher(weights), shard.count)
const mine = muts.filter((_unused, i) => plan.shardAt[i] === shard.index - 1)
if (measuredFrom !== undefined) {
  console.log(`变异测试：按${measuredFrom} 的实测秒数分份：这一份约 ${Math.round(plan.loads[shard.index - 1])} 验证者秒（各份 ${plan.loads.map(Math.round).join(' / ')}）`)
}
const jobs = jobsWanted(process.argv, process.env.MUTATE_JOBS, availableParallelism(), mine.length)
if (jobs === undefined) {
  exitWith(1, '✗ 变异测试：说不清要派几个 —— --jobs= 或 MUTATE_JOBS 要一个 1 以上的整数\n',
    '  按机器核数跑请把它去掉，不要写一个读不出来的值。')
}
// 可信历史与实际路由的核对只由 coordinator 做；拒绝发生在基线或任何施变之前。
// 经 git 入口异步问（ADR-221），去首尾空白留在这一层；答不上来交回 null。名字不叫 askGit：git 入口导出的那个是同步的
const askGitLater = async (...args: string[]): Promise<string | null> => {
  const r = await runGitAsync(args)
  return r.error === undefined && r.status === 0 ? r.stdout.toString('utf8').trim() : null
}
// 纯判定仍用同步注入接口；缺一个实际 Git 应答就异步读取并缓存，再继续求值。
// 缓存保存 null 与空串的区别，不复制主干/祖先选择逻辑，也不在信号入口同步等待。
const withGit = async <T>(consume: (ask: (...args: string[]) => string | null) => T): Promise<T> => {
  const answers = new Map<string, string | null>()
  const pending = Symbol('需要 Git 应答')
  let requested: string[] = []
  for (;;) {
    try {
      return consume((...args) => {
        const key = JSON.stringify(args)
        if (answers.has(key)) return answers.get(key)!
        requested = args
        throw pending
      })
    } catch (e) {
      if (e !== pending) throw e
      answers.set(JSON.stringify(requested), await askGitLater(...requested))
    }
  }
}
let explicitBase = process.env.MUTATE_BASE_SHA
try {
  if (explicitBase === undefined && process.env.GITHUB_ACTIONS === 'true') {
    const eventPath = process.env.GITHUB_EVENT_PATH
    if (eventPath === undefined || eventPath.trim() === '') throw new Error('CI 事件文件路径缺失')
    explicitBase = mutationEventBase(process.env.GITHUB_EVENT_NAME, JSON.parse(readFileSync(eventPath, 'utf8')))
  }
} catch (e) {
  exitWith(1, `✗ 维护基线：无法读取 CI 事件：${e instanceof Error ? e.message : String(e)}；未施加任何变异`)
}
const comparison = await withGit(ask => resolveMutationBaseline(ask, explicitBase))
if (comparison.kind === 'cannot-answer') {
  exitWith(1, `✗ 维护基线：${comparison.why}；未施加任何变异`)
}
try {
  const base = readCatalog(await askGitLater('show', `${comparison.base}:${MUTATION_CATALOG}`) ?? undefined)
  if (!base.ok) throw new Error(`基线的${catalogFaultText(base.fault)}`)
  const previous = await withGit(ask => executionRoutes(base.mutations as unknown as Parameters<typeof executionRoutes>[0],
    file => ask('show', `${comparison.base}:${file}`) ?? undefined))
  const current = currentSnapshot()
  const delta = routeDelta(previous, current)
  console.log(`\n维护比较 ${comparison.base.slice(0, 7)}..${comparison.head.slice(0, 7)}：${delta.changes.length} 条路由/正文变化`)
  for (const line of routeReport(previous, current, delta,
    id => muts.find(m => m.id === id)?.full_run as { reason?: unknown; recheck_when?: unknown } | undefined)) console.log(line)
  if (delta.faults.length) {
    exitWith(1, ...delta.faults.map(fault => `✗ 维护比较：${fault}`), '✗ 维护比较未通过，未启动子集基线，未施加任何变异')
  }
} catch (e) {
  exitWith(1, `✗ 维护比较：无法核实旧目录或实际分组：${e instanceof Error ? e.message : String(e)}；未施加任何变异`)
}
// 在首次正常基线和施变之前冻结 live 源码、目录与锁的原字节身份；读取失败保留未知。
const combinations = new Map<string, CostCombination>()
// 分份时（ADR-200）组合只按这一份建：子集基线也只跑这一份的配置，别的份的配置与变异都不在这一份的成本报告里
const mineIds = new Set(mine.map(m => m.id))
for (const route of currentSnapshot().routes.filter(r => mineIds.has(r.id))) {
  const key = configurationKey(route)
  const ids = [route.id]
  const previous = combinations.get(key)
  if (previous === undefined) combinations.set(key, { key,
    route: { by: route.by, ...(route.only === undefined ? {} : { only: [...route.only].sort() }), executes: [...route.executes] },
    mutationIds: ids })
  else combinations.set(key, { ...previous, mutationIds: [...previous.mutationIds, ...ids] })
}
const identity: CostIdentity = {
  headSha: comparison.head, comparisonBaseSha: comparison.base,
  command: [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
  nodeVersion: process.version, platform: process.platform, arch: process.arch,
  workers: jobs, state: 'incomplete', reason: '变异执行尚未完成',
}
try {
  identity.sourceIdentity = mutationSourceIdentity()
} catch (e) {
  identity.identityFault = `待验源码／目录／依赖锁身份未取得：${e instanceof Error ? e.message : String(e)}`
}
costContext = { identity, combinations: [...combinations.values()] }
for (const route of currentSnapshot().routes.filter(r => mineIds.has(r.id))) {
  costMutationIndex.set(route.id, costMutations.length)
  costMutations.push({ id: route.id, key: configurationKey(route), state: 'not-started', reason: '尚未派出变异，未启动验证者' })
}
/**
 * 全部正常基线都绿了以后：照启动数闸门的判法判一遍，超线的配置在头一个基线目录里各再跑一次基线确认，
 * 交回要打的那几行，并把同样的东西写进 `output/mutation-launches/launches.json`（ADR-145 第十三节第 2 小节）。
 * 只报数：这里的任何结果都不改任何一条变异的结论，也不改退出码；出了错只打一行，变异照常跑。
 */
const countLaunches = async (configs: readonly { by: string; only: string[]; key: string; id: string }[], dir: string,
  live: Set<ChildProcess>): Promise<string[]> => {
  try {
    const mutations: LaunchMutation[] = mine.map(m =>
      ({ id: m.id, by: (m.by ?? 'test') as LaunchVerifier, only: onlyFor(m), kills: m.kills ?? [] }))
    const declared = { selfcheck: [...inventoryOf('selfcheck').keys()], test: [...inventoryOf('test').keys()] }
    const again = new Map<string, BaselineLaunches | undefined>()
    let findings: LaunchFinding[] = launchFindings(mutations, launchCounts, declared)
    for (const key of launchRecheck(findings)) {
      const config = configs.find(c => c.key === key)!
      const verifier = VERIFIERS[config.by]
      const ran = await runTest(verifier, undefined, config.only, dir, live, undefined, launchLog(`${config.id}-again`))
      again.set(key, baselineFault(ran.status, ran.output, verifier) === undefined ? launchRead(launchLog(`${config.id}-again`)) : undefined)
    }
    findings = settleLaunches(findings, launchCounts, again)
    const tally = launchTally(mutations, launchCounts, declared)
    const record = { schema: 'mutation-launches/v1', head: comparison.head, source: identity.sourceIdentity ?? null, tally, findings }
    const lines = [`  ${tallyLine(tally)}`]
    if (findings.length) lines.push('  检查链最后一步的启动数闸门会照下面这些判（变异一步只报数）：', ...launchReport(findings).map(l => `    ${l}`))
    try {
      // 分份时写这一份自己的那个文件、记下是第几份，检查链最后一步拼回整份（ADR-200）
      const file = sharded ? launchPartFile(shard.index, shard.count) : LAUNCHES_FILE
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify({ ...record, ...(sharded ? { shard: { index: shard.index, count: shard.count } } : {}),
        baselines: Object.fromEntries(launchCounts),
        again: Object.fromEntries([...again].map(([key, b]) => [key, b ?? null])) }, null, 2) + '\n')
    } catch (e) {
      lines.push(`  启动数文件没写成（${e instanceof Error ? e.message : String(e)}）`)
    }
    return [...lines, 'MUTATION_LAUNCHES_JSON ' + JSON.stringify(record)]
  } catch (e) {
    return [`  启动数没数成（${e instanceof Error ? e.message : String(e)}）；只报数，变异照常跑`]
  }
}
// 同一组选跑配置只做一次正常代码基线（启动数超线的配置另在 countLaunches 里为计数重跑一次，不进成本报告）。用与变异 worker 相同的复制规则建隔离目录，
// 在任何一条变异落盘之前跑完；子集及其 needs 由验证者本身解析并执行。
const subsets = new Map<string, { by: string; only: string[]; count: number }>()
// 启动数（ADR-145 第二片）：只报数，不改任何结论、不改退出码。计数只在正常基线那一跑里数
const launchCounts = new Map<string, BaselineLaunches>()
const launchLog = (name: string): string => resolve(JOBS_DIR, `${name}.launches.jsonl`)
// 读不出来（没有权限、是个目录）与没有这份日志一样算缺计数：数的那一段从不让变异一步失败
const launchRead = (log: string): BaselineLaunches | undefined => {
  try { return parseLaunchLog(existsSync(log) ? readFileSync(log, 'utf8') : '') } catch { return undefined }
}
let launchOutput: string[] = []
let fullWithoutKills = 0
let fullUngrouped = 0
for (const m of mine) {
  const only = onlyFor(m)
  if (only === undefined) {
    if (m.by === undefined || m.kills === undefined) fullWithoutKills++
    else fullUngrouped++
    continue
  }
  const by = m.by!
  const selected = [...only].sort()
  const key = JSON.stringify([by, selected])
  const previous = subsets.get(key)
  if (previous === undefined) subsets.set(key, { by, only: selected, count: 1 })
  else previous.count++
}
if (subsets.size) {
  const configs = [...subsets].map(([key, config], i) => {
    const id = `baseline-${i + 1}`
    costBaselines.push({ id, key, state: 'not-started', reason: '尚未实际启动正常基线' })
    return { ...config, key, id, index: costBaselines.length - 1 }
  })
  const baselineJobs = Math.min(jobs, configs.length)
  const dirs = Array.from({ length: baselineJobs }, (_unused, i) => join(JOBS_DIR, `baseline-${i}`))
  let next = 0
  const faults: string[] = []
  const baselineLive = new Set<ChildProcess>()
  const stopBaseline = (): never => {
    for (const kid of baselineLive) {
      // 连验证者再脱离出去起的进程一起收（`shootTree`，ADR-270）
      if (kid.pid !== undefined) shootTree(-kid.pid, 'SIGKILL', true)
    }
    dropJobs()
    exitWith(1)
  }
  await workerFiles()
  for (const sig of INTERRUPTS) process.on(sig, stopBaseline)
  freshJobs()
  try {
    for (const dir of dirs) {
      copyIntoWorker(dir)
      symlinkSync(resolve('node_modules'), join(dir, 'node_modules'))
    }
    await Promise.all(dirs.map(async dir => {
      while (next < configs.length) {
        const config = configs[next++]
        const verifier = VERIFIERS[config.by]
        const ran = await runTest(verifier, undefined, config.only, dir, baselineLive, () => {
          costBaselines[config.index] = { id: config.id, key: config.key, state: 'incomplete',
            elapsed: { kind: 'unavailable', reason: '正常基线已实际启动，尚未取得退出计时' }, reason: '正常基线尚未退出' }
        }, launchLog(config.id))
        const fault = baselineFault(ran.status, ran.output, verifier)
        const counted = fault === undefined ? launchRead(launchLog(config.id)) : undefined
        if (counted !== undefined) launchCounts.set(config.key, counted)
        const baseline = { id: config.id, key: config.key }
        if (!ran.started) costBaselines[config.index] = { ...baseline, state: 'start-failed', reason: '验证者没有实际 spawn 启动' }
        else if (fault === undefined) {
          costBaselines[config.index] = { ...baseline, state: 'succeeded', elapsed: { kind: 'measured', ms: ran.ms } }
          successfulBaselines.set(config.key, config.id)
        } else costBaselines[config.index] = { ...baseline, state: ran.status === null ? 'incomplete' : 'failed',
          elapsed: { kind: 'measured', ms: ran.ms }, reason: fault }
        if (fault !== undefined) {
          faults.push(`${config.by} --only=${config.only.join(',')}（${fault}）\n`
            + ran.output.split('\n').slice(-20).join('\n'))
          continue
        }
        console.log(`  ✓ 子集基线 ${config.by} --only=${config.only.join(',')}（供 ${config.count} 条变异使用）`)
      }
    }))
    if (faults.length === 0) launchOutput = await countLaunches(configs, dirs[0], baselineLive)
  } finally {
    for (const sig of INTERRUPTS) process.off(sig, stopBaseline)
    dropJobs()
  }
  if (faults.length) {
    // 先同步写出来再等成本段：顺序同原来（诊断在前），而且不在异步那条路上排队（ADR-70「硬退出收口」一节）
    writeAllSync(2, `${[...faults.map(fault => `\n✗ 子集基线：${fault}`),
      `\n✗ 变异测试：${faults.length} 种子集未通过正常代码基线，未施加任何变异`].join('\n')}\n`)
    identity.state = 'failed'
    identity.reason = '正常代码子集基线未全部通过；未施加任何变异'
    await publishCost()
    exitWith(1)
  }
} else launchOutput = await countLaunches([], '.', new Set())
const selectedCount = [...subsets.values()].reduce((n, s) => n + s.count, 0)
console.log(`  子集选跑 ${selectedCount} 条、${subsets.size} 种配置；整跑 ${fullWithoutKills + fullUngrouped} 条`
  + `（${fullWithoutKills} 条未点名断言，${fullUngrouped} 条断言尚未归组）`)
for (const line of launchOutput) console.log(line)
// 只有一条路走串行：清单只剩一条、机器只有一个核、或者人明确要求。那条路逐字保持原样，
// 派工那一侧一个进程都不起 —— 自检里那几份最小语料走的正是它
if (sharded) console.log(`  这一跑只跑第 ${shard.index}/${shard.count} 份：${mine.length} 条（整份 ${muts.length} 条，ADR-197）；子集基线与启动数只做这一份的配置（ADR-200）`)
if (jobs === 1) for (const m of mine) { observeHand(m.id); record(m, await runOne(m)) }
else await dispatch(jobs)
// 红过哪些断言那份记录（ADR-240）：结论出来之前就写，有变异没被抓到的这一跑也照样留下 —— 每周不提前停的那一跑
// 正要靠它出清单。派出去没回话的那几条不在里面，`never-red` 读的时候按「目录里有、记录里没有」拒出清单
try {
  mkdirSync(REDS_DIR, { recursive: true })
  writeFileSync(join(REDS_DIR, redsPartName(shard.index, shard.count)), `${JSON.stringify({
    schema: REDS_SCHEMA, head: comparison.head, earlyStop, shard: { index: shard.index, count: shard.count }, records: reds,
  })}\n`)
} catch (e) {
  console.log(`  ⚠ 「红过哪些断言」那份记录没写成（${e instanceof Error ? e.message : String(e)}）—— 不影响这一跑的结论，npm run never-red 会说读不到`)
}

console.log()
for (const e of exemptions) {
  console.log(`  ⊘ ${e.req} ${exemptionLead(exemptionCovered(e.req, muts))}：${e.why.split('。')[0]}。`)
}

// 那个乘法：每个验证者被几条用 × 每条跑多久。秒数只是参考数，不拿它判任何事（ADR-97）；启动数另由检查链最后一步判（ADR-145）。
// 合计是逐条墙钟相加，不是串着跑要花多久的估计：同时跑几条时可能互相抢核（`BillRow.totalMs`）—— 表头印出这一跑是串着跑还是派了几个 worker
const bill = billLines(verifierBill(timed))
if (bill.length) {
  const how = jobs === 1 ? '这一跑一条一条串着跑，没起 worker' : `这一跑 ${jobs} 个 worker 同时跑`
  console.log(`\n  按验证者记账（${how}；逐条墙钟相加，不是串着跑要花多久的估计；单跑一次，不是区间）：`)
  for (const line of bill) console.log(line)
}
// 组内不起进程的配置，进程内耗时（ADR-145 第二十七节）：计数用每种配置第一次正常基线的；只报数，不改结论与退出码
if (costEnabled) console.log(`\n  ${inProcessLine(launchCounts, costMutations)}`)

if (survived.length || elsewhere.length || crashed.length || notApplied.length || silent.length) {
  // 先同步写出来再等成本段，同子集基线那一处
  const verdict = [`\n✗ 变异测试：${survived.length} 个存活，${elsewhere.length} 个红错了地方，`
                + `${crashed.length} 个跑不起来，${notApplied.length} 个锚点失效，`
                + `${silent.length} 个没有结论`]
  if (silent.length) verdict.push('  没有结论不是通过：那一条派出去了，而跑它的那一份没回话 —— 重跑，或者用 MUTATE_JOBS=1 串行跑一遍看它到底怎么了。')
  if (survived.length) verdict.push('  存活意味着对应的测试证明不了任何事 —— 修测试，不要删变异。')
  if (elsewhere.length) verdict.push('  红错了地方也不算抓到：点名的夹具里有没红的，它对那几条就什么也没证明。'
                                     + '先核对名单里的名字是不是都指对了，再看没红的那条夹具在不在、这个变异该不该弄红它。')
  if (crashed.length) verdict.push('  跑不起来不算抓到：崩溃不是断言的功劳。让那条测试作为断言失败，或者把变异改成一处语义改动而不是语法错误。')
  writeAllSync(2, `${verdict.join('\n')}\n`)
  identity.state = silent.length ? 'incomplete' : 'failed'
  identity.reason = silent.length ? '部分变异未回报执行结论' : '有变异未满足既有被抓到资格'
  await publishCost()
  exitWith(1)
}
console.log(sharded ? `✓ 变异测试：第 ${shard.index}/${shard.count} 份 ${mine.length} 个变异全部被抓到（整份 ${muts.length} 个，其余几份在别的 runner 上跑）`
  : `✓ 变异测试：${muts.length} 个变异全部被抓到`)
identity.state = 'succeeded'
delete identity.reason
await publishCost()

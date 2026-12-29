#!/usr/bin/env tsx
/**
 * 脚本自检 —— 回答 process/4-VERIFY.md 的「未执行的路径」。
 *
 * 每个可执行文件都要有出处，分两种，**两种买到的东西不一样**：
 *
 * - **本文件用假 fetch 从头跑到尾的**（采集管线那几个）：喂完所有分支，
 *   跑通即证明结构成立，不证明结果正确
 * - **在 `npm run check` 里各自成一步的**（检查脚本自己）：每次跑检查链都会
 *   真的执行一遍。但**不保证跑到尾** —— 一个检查可以合法地提前退出
 *   （体量闸门在主干上就会打印「只报数不判定」走掉）
 *
 * 两种都没有的，就是没人跑过，报错。末尾那句话按这两组分开说 ——
 * 合起来说一句「全都从头执行到尾」，在单独跑 `npm run selfcheck` 时是假的。
 *
 * `--only=<组 id>` 只跑点名的那几组 ＋ 依赖闭包（`group-rule.ts`），给上面那句
 * 无条件的「两种都没有的就报错」开了**两处例外**：子集跑不判孤儿，也不碰入口认领。
 * 缩掉的面由运行时那两行照实打出来（ADR-77 的先例），这里不假装没缩。
 *
 * 不带 `--only` 的完整跑（非变异）默认拆成多个子进程（ADR-132）：本进程按 `needs` 把组并成族，
 * 每个子进程用 `--only` 跑一整族，跑完交回回报；本进程合并之后，孤儿检查、汇总与入口认领照上面
 * 的规矩走，与单进程整跑同一段收尾。`SELFCHECK_JOBS=1` 照旧单进程；子集跑与变异跑从来不拆。
 * 子进程虽带着 `--only`，却不打上面那两行里的「没验」，也不打末尾汇总：它只是用户那一次完整跑的一段，
 * 出处与汇总由本进程合并之后说。
 *
 * 死亡条件记在 ADR-85:一身三半,三半的答案不一样,所以没有整道的那一份。孤儿检查那一半的现行条件
 * 在 ADR-251 第五节(ADR-85 原先写的那条等的是审计扩范围,那一节后来撤了)。
 */
import * as asHashtagCliFs from 'node:fs';
import * as asHashtagCliPath from 'node:path';
import * as asHashtagCliUrl from 'node:url';
import {
  chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, lstatSync, symlinkSync, utimesSync, realpathSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, openSync,
} from 'node:fs'
import { spawn, spawnSync } from './start-process.js'
import { fixtureGit, fixtureGitOrThrow } from './git-fixture.js'
import { askGit } from './git-entry.js'
import { noteSpawns } from './selfcheck-spawn-notes.js'
import { availableParallelism, tmpdir, userInfo } from 'node:os'
import { createRequire } from 'node:module'
import { createRequire as entrySelfcheckCreateRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { isDeepStrictEqual } from 'node:util'
import { compileCacheDir, tsxCommand } from './tsx-cmd.js'
import { asTsx, brandObserverEnv, fixtureLoader, prebuiltCommand } from './prebuilt.js'
import {
  CLAIMS_PATH, ENTRY_CLAIMS_PATH, claimInputs, claimsOwnedBy, claimsPublishable, fingerprint, mutationSourceIdentity, sourceFiles,
} from './claims.js'
import { countingEnv, parseLaunchLog } from './launch-count.js'
import { SELFCHECK_LAUNCHES_FILE, SELFCHECK_LAUNCHES_SCHEMA } from './launch-rule.js'
import { sandboxWorks } from './observer-run.js'
import { type Group, parseOnlyStrict, wanted } from './group-rule.js'
import { type ShardRun, families, mergeShards, readShardReport, shardJobs, shardOrder } from './group-rule.js'
import { type ProcessProbe, processEnded } from './jobs-rule.js'
import { MAIN_COSTS_ENV } from './shard-load-rule.js'
import { cwdFindings, cwdUnder, judgeCwds, launchCwd, noteCwd, scanShares } from './share-rule.js'
import { writeFileAtomic } from '../lib/atomic.js'
import { SELFCHECK_EXEMPT, staleExemptions } from './exemption-reasons-rule.js'
import {
  LAUNCH_PRELOAD, SELFCHECK_FIXTURE_MARK, SELFCHECK_PRELOAD, SELFCHECK_PROCESS_MARK, SELFCHECK_TOOLS,
  selfcheckSummary,
} from './verifier-rule.js'

// 具名豁免挪到判定文件里：每条除了理由，还写出由哪个需求测试组起、由哪个组守，需求测试组 h-exemption-reasons 照着核；豁免用不上了（文件没了、自检起过了、进了检查链）自检自己报红（ADR-277）
const EXEMPT = SELFCHECK_EXEMPT

/**
 * **入口认领**:哪几条验收判据是这一次端到端真跑过的。
 *
 * 与单元认领同一套纪律,逐条复用 `claims.ts` 的判定:开跑前先清掉(不清的话,
 * 源码没改而这一跑半路死了,上一次的记录就成了这一次的证据);跑完全绿、
 * 源码一路没动过、且不是变异跑,才写得下(`claimsPublishable`)。
 *
 * `criterion()` 写在它认领的那几条断言**后面** —— 与 `test.ts` 的约定一样:
 * 那句话的意思是「上面那几条真的跑到了这里」,不是「打算测这一条」。
 *
 * 它们大多落在条件分支里(夹具没造起来就整段跳过)。跳过不会写下一条假认领:
 * 每一处跳过都是先记了一次失败才跳的,而 `claimsPublishable` 要求这一跑**全绿** ——
 * 认领与失败计数是同一个闸的两边,少认领一条与写下一条假的不是同一回事。
 */
const claimed = new Set<string>()
const criterion = (...ids: string[]): void => { for (const id of ids) claimed.add(id) }
const mutating = process.env.MUTATING === '1'
const onlyIds = parseOnlyStrict(process.argv.slice(2))
const subset = onlyIds !== undefined
// 完整跑拆成多个子进程时（ADR-132），父进程把回报落点交给子进程。读完就从本进程的环境里摘掉：
// 本文件有几组会再起一次自检入口当夹具，继承了它就会把回报写到同一处、盖掉真正那一份。
const shardReportPath = process.env.SELFCHECK_SHARD_REPORT
delete process.env.SELFCHECK_SHARD_REPORT
// 拆进程跑的子进程 = 交到了回报落点、又带着 `--only` 的那一跑。收尾那两句（出处、末尾汇总）它都不说，
// 只交回回报、照旧设退出码，由父进程拿退出码与回报对账（`mergeShards`）后说唯一那一遍（ADR-132 第五节）。
// 只认落点的话，一次继承了落点、`SELFCHECK_JOBS` 又写错的完整跑也会被当成子进程，那句失败汇总就被吞掉
const shardChild = shardReportPath !== undefined && subset
// **子集跑既不删也不写入口认领。** `claimed` 只装这一跑真跑到的那几条判据，
// 写回去等于拿残缺的记录盖掉完整的，而审计读的就是这份文件（它会报一批
// 「没有认领」）。删了不写更糟：审计连文件都读不到。所以子集跑按变异跑那一侧走。
const ownsEntryClaims = !subset && claimsOwnedBy(mutating)
if (ownsEntryClaims) rmSync(ENTRY_CLAIMS_PATH, { force: true })
// 按族的启动计数（ADR-145 第三十一节第 2 小节）：完整、非变异的跑先删旧的，拆进程跑、每一族都绿才写新的。
// 删不掉不红、不停：这一份只报数，最后一步还要按树身份认
if (!subset && !mutating) try { rmSync(SELFCHECK_LAUNCHES_FILE, { force: true }) } catch { /* 只报数 */ }
// 入口认领的指纹算整个仓库（claimInputs，ADR-233），要问 git；不写记录的跑（子集、变异）不算
const startHash = ownsEntryClaims ? fingerprint(claimInputs()) : ''

/** 脚本用绝对路径 —— 下面几处会切到临时目录里跑，让产出落在那边 */
const covered = new Set<string>()
const S = (f: string) => { covered.add(`scripts/${f}`); return resolve('scripts', f) }

const tmp = mkdtempSync(join(tmpdir(), 'kol-selfcheck-'))
// **收尾那句 `rmSync(tmp)` 够不到顶层抛出去的那一路。** `--only` 点错组名会在
// `runGroups` 里抛，那时目录已经建好、语料已经写盘，收尾一行都不跑，每敲错一次
// 漏一个目录。照 `mutate.ts` 里 `restoreClaims` 的先例挂在 exit 上 —— 信号杀进来的那一路它靠不住：
// 裸 node 起时（变异的验证者、拆进程的子进程，ADR-158）三种打断都不跑它；经 tsx 起时 SIGINT／SIGTERM
// 落在没卡在同步等里的真进程上才跑，而本文件几乎一直在同步等子进程（ADR-158 第四节那张表）。
// 写在这儿是为了别把它当成已经保证了的事。
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }))

/**
 * **每组起的子进程在 `tmp` 底下哪个目录里起，逐组记一笔**（ADR-212）。
 *
 * 子进程拿 `tmp` 下的目录当当前目录、按相对路径读写的文件，语法树扫描看不见（`share-rule.ts` 头注
 * 「看不见的」第一条，ADR-134 第二节）。看得见的是它在哪个目录里起：完整跑收尾时把这几笔合进扫描的读写，
 * 与别族碰到的 `tmp` 路径对照（`judgeCwds`），一处是另一处的上级目录或相同就红。
 *
 * 记在 `node:child_process` 这一处，不记在 `runBoth` 里：组里经通用启动函数、git 夹具、git 入口起的，
 * 都是调用时才从那个模块上取函数，也都从这里过。绕得开的有四种，都记不下：换之前就抓下的函数引用、
 * `execSync('cd … && …')` 在命令里换目录、组跑完之后才触发的回调里起的、子进程再起的孙进程
 * （ADR-212 第六节）。换掉模块对象上那几个函数的包装在单独登记的 `selfcheck-spawn-notes.ts` 里（ADR-222），
 * 这里只交给它「记哪一笔」。不在任何一组里起的
 * （顶层与收尾段、拆进程派的子进程）不记：它们不属于哪一组。不在 `tmp` 底下的（仓库根、系统临时目录里
 * 另建的）不记：别族碰不到。
 *
 * 记的状态叫 `cwds`，拆进程跑时各进程各记一份、经回报交回父进程合并（`group-rule.ts` 的 `ShardReport`），
 * 所以它在 `share-rule.ts` 的 `MERGED` 里 —— 写不算共享，哪一组读它就报。
 */
const cwds = new Map<string, Set<string>>()
let runningGroup: string | undefined
noteSpawns((a: unknown[]): void => noteCwd(cwds, runningGroup,
  runningGroup === undefined ? undefined : cwdUnder(tmp, launchCwd(a, process.cwd()), realpathSync)))
const env = {
  ...process.env,
  TIKHUB_API_KEY: 'fake-key-for-selfcheck',
  // 与变异那一步共用一份编译缓存：检查链里它先跑，这里起的几百个进程直接命中（ADR-132）
  NODE_COMPILE_CACHE: compileCacheDir(),
  NODE_OPTIONS: `--import ${JSON.stringify(pathToFileURL(resolve('scripts', SELFCHECK_PRELOAD)).href)}`,
  // CI 的检查链给这一串设了主干上一跑的成本报告在哪（ADR-254），还是相对路径：玩具树里起的负载闸门、分份的 mutate 不认它，
  // 要的夹具自己显式写上（值写成 undefined：子进程的环境里就没有这一项）
  [MAIN_COSTS_ENV]: undefined,
}

let failed = 0
/**
 * 跑一个脚本，把退出码当成被检查的对外契约，交回其中一股输出。
 *
 * `expect` 说的是**预期哪个退出码**，`0` 也算 —— 成功那条路径也有对外承诺，
 * 而且它的话打在 stderr（结果走 stdout）。
 *
 * `stream` 说的是交回哪一股。中止的脚本把「你接下来怎么办」打在 stderr，
 * 所以写了 `expect` 时默认给 stderr；但有的脚本是**带着结果**非零结束的
 * （预算用尽那次，断点目录仍然打在 stdout），拿错了那一股，后面的断言就成了空转。
 * 没写 `expect` 的那些调用点拿的仍是 stdout。
 *
 * 用 `spawnSync` 不用 `execFileSync`：后者只在非零退出时抛，而抛出来的错误对象上
 * 才同时挂着两股。于是**退出码 0 的那条路径根本拿不到 stderr** —— 成功收尾时
 * 那句「续跑要不要花钱」就是这么长期没人断言的（ADR-25 的欠条）。
 * `spawnSync` 不抛，两股和退出码一起交回来，收尾各条路径于是一视同仁。
 *
 * 两股都要的用 `runBoth` —— 有的断言得同时读结果（stdout）和说给用户的话（stderr），
 * 比如「这一次到底走的是哪一种收尾」写在 stdout 的 `stopped` 里，而那句话在 stderr。
 * 分两次跑拿不到同一次的两股：进程跑两遍，两次的状态不保证一样。
 *
 * ## 进程级的失败要和断言红了分得开
 *
 * 两种原先打的是同一句 `✗ <名字>：…`。人看得出，机器看不出 —— 而变异的 `kills` 认的
 * 正是这句话，于是一条只把被测脚本弄崩的变异会被记成被抓到。所以进程级的带记号
 * （记号只此一份，在 `verifier-rule.ts`），断言红的不带；`endPath` 那一族还**一失败就
 * 不再往下断言**，免得再打一句不带记号的同名诊断。
 *
 * **每个调用点自己判。** `run` 交回 `string | undefined`，没跑起来给 `undefined`；
 * 调用点判空之后**整段跳过依赖它的断言**，不补打一句 —— 失败已经由这里带记号报过一次。
 * 早先 `run` 把 `ok` 丢了，被测脚本崩掉之后派生诊断照打、且不带记号（实测漏出
 * 「没有留下可读的断点」等两条，`failed` 还重复计数）。那笔账已经还完（ADR-70）。
 */
/**
 * 一条**有名字的**断言 —— 名字进清册(`labelsOf` 按 `VERIFIERS.selfcheck.declares` 扫),
 * 于是指着入口接线的变异写得出 `kills`、点得着这一条。
 *
 * 本文件几十句诊断是行内散文(`✗ <一句话>`)。那种句子是夹具的**后果**,不是夹具的名字,
 * 清册不收 —— `scripts/test.ts` 有一条断言钉着。收了的话 `kills` 就能点着一句在崩溃之后
 * 照打的话,正是 `judgeRun` 那道记号闸要堵的错误归因。
 *
 * 要点名哪一句,就把那一句写成 `named`;没人点名的照旧是散文,不为改而改(ADR-70「5b」
 * 那一节的欠条按这条做法销掉了,见 ADR-70 历史文件「追记：补两条负片」一节第六小节)。点到散文不会悄悄放过:`kills` 点的名字
 * 不在清册里,`mutate` 开跑前就停,报「点的夹具「…」不在 selfcheck 的清册里」。
 */
const named = (label: string, ok: boolean, why: string) => {
  if (ok) { console.log(`  ✓ ${label}`); return }
  failed++
  console.error(`  ✗ ${label}：${why}`)
}

const runBoth = (label: string, args: string[], cwd = process.cwd(),
  expect?: { status: number; soft?: readonly number[]; timeoutMs?: number }, extra: NodeJS.ProcessEnv = {}): { ok: boolean; stdout: string; stderr: string; status: number | null } => {
  // extra 只给这一次 spawn：崩溃续跑那几条轨迹要给「杀掉那一跑」传旋钮、给续跑不传
  const kidEnv = { ...env, ...extra }
  // 预编缓存里有整棵树现在这一版就裸 node 起，否则照旧 tsx（`prebuilt.ts`，ADR-158）；
  // 退出码按 tsx 的壳会报的那样换算（夹具「被杀」那几条认的是 137）
  const [exe, argv] = prebuiltCommand(args, cwd, kidEnv)
  // `timeoutMs` 给的是「卡住了也要有个了断」：到点用 SIGKILL 杀掉这一个子进程，`r.error` 带 ETIMEDOUT，
  // 下面照「起不来 / 被打死」那一支报（带进程记号，`soft` 救不回来）——卡住就是没跑完，不是哪条断言判了不过。
  // 只杀直接起的这一个：调用点要自己说清楚卡住那一刻底下还有没有孙进程（#467 CodeRabbit 第 1 轮）。
  const spawned = spawnSync(exe, argv, { env: kidEnv, cwd, encoding: 'utf8',
    ...(expect?.timeoutMs === undefined ? {} : { timeout: expect.timeoutMs, killSignal: 'SIGKILL' as const }) })
  const r = { ...spawned, ...asTsx(argv, spawned.status, spawned.signal) }
  const stdout = r.stdout ?? ''   // P1 例外：拿不到就是空输出，不是「没查过」——这是子进程的两股流
  const stderr = r.stderr ?? ''   // P1 例外：同上
  const want = expect?.status ?? 0
  const bad = Boolean(r.error) || r.status !== want
  // `soft` 列的是**退出码本身就是判据点名的东西**时，调用点准备用 `named()` 判的那几个
  // 取值（D6.k 逐字写着「不得以退出码 0 收尾」，所以那里写 `soft: [0]`）。对上了就不打
  // 进程记号 —— 记号是一票否决（`judgeRun` 的 `notAssertion`），指着这条行为的变异会被判
  // 「跑不起来」而不是「被抓到」，功劳记错了人。**标签要写成字面量**，否则 `labelsOf`
  // 看不见它（它按语法树找 `named(…)` 的第一个实参，helper 包一层就认不出来）。
  //
  // ⚠️ **列的是取值，不是一个开关。** 头一版写成 `soft: true`，于是**起不来**（`r.error`）
  // 和**被信号打死**也一起走了这一支：进程记号不打、崩溃现场不打，而后面几条断言接着
  // 对着半截产出跑。实测（给这条夹具挂上 `FAKE_FETCH_KILL_AFTER_OK`）：退出码 137
  // 照样被当成「由具名断言判」（#139 评审指出）。真崩了就该是崩了。
  if (bad && !r.error && r.status !== null && (expect?.soft?.includes(r.status) ?? false)) {
    console.log(`  · ${label}（退出码 ${r.status}，由下面的具名断言判）`)
    return { ok: true, stdout, stderr, status: r.status }
  }
  if (bad) {
    failed++
    const why = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
      ? `过了 ${(expect?.timeoutMs ?? 0) / 1000} 秒还没结束，已杀掉（卡住了）`
      : r.error ? String(r.error) : `预期以退出码 ${want} 结束，实际是 ${r.status}`
    console.error(`  ✗ ${label}${SELFCHECK_PROCESS_MARK}：${why}\n${(stderr || stdout).split('\n').slice(-12).join('\n')}`)
    return { ok: false, stdout: '', stderr: '', status: r.status }
  }
  console.log(`  ✓ ${label}${expect ? `（按预期以退出码 ${want} 结束）` : ''}`)
  return { ok: true, stdout, stderr, status: r.status }
}

/**
 * 起一个被测对象。**没跑起来交回 `undefined`,不是空串。**
 *
 * 早先这里把 `runBoth` 的 `ok` 丢了,于是「没跑起来」和「跑起来了、输出为空」
 * 拿到的都是空串。二十来个调用点照样接着打派生诊断,说的是「没有留下可读的断点」,
 * 实际是脚本压根没起来 —— **自检报的原因是错的**,`failed` 还重复计一次。
 * 改成可空之后,编译器把接返回值的那些逐个逼出来;不接返回值、却在后面读磁盘副作用
 * 的那几处编译器看不见,是人肉扫出来的(ADR-70 那条欠条,重启条件已触发)。
 *
 * 判空之后**直接跳过派生断言,不再补打一句** —— 失败已经由 `runBoth` 带着
 * `SELFCHECK_PROCESS_MARK` 报过一次,再打一句不带记号的同名诊断,正是变异那边
 * `judgeRun` 要拦的错误归因。
 */
const run = (label: string, args: string[], cwd = process.cwd(),
  expect?: { status: number; stream?: 'stdout' | 'stderr' }, extra?: NodeJS.ProcessEnv): string | undefined => {
  const { ok, stdout, stderr } = runBoth(label, args, cwd, expect, extra)
  if (!ok) return undefined
  // 没写 expect 的调用点历来拿的是 stdout，写了的默认拿 stderr —— 保持原样，
  // 免得几十个既有断言在这次改动里悄悄换了读的那一股。
  return (expect?.stream ?? (expect ? 'stderr' : 'stdout')) === 'stdout' ? stdout : stderr
}

/**
 * 起一个**检查链自己的工具**（不是被测对象）。
 *
 * 路径只能来自 `SELFCHECK_TOOLS` —— 形参类型是它的键，起一个表里没有的**编译期就过不去**。
 * 那张表同时是隔离判据的种子来源（`verifier-rule.ts`），所以「自检起了什么」和
 * 「闭包以为它起了什么」不可能对不上：两边读的是同一份东西。
 */
// 既有变异执行夹具也提供真实历史：未改的旧全量项按生产规则兼容，不能绕过维护比较。
// 变异锚点入口会读 git 暂存区：它在玩具树里起时不读用户与系统配置、不认继承来的仓库指向与注入的配置 ——
// 环境里带着 GIT_DIR、GIT_INDEX_FILE 时（比如从 git 钩子里起检查）读到的是别人的索引（ADR-70「变异残留：暂存区」第五片）。
// 值写成 undefined：子进程的环境里就没有这几项
const GIT_ISOLATED: NodeJS.ProcessEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_TEMPLATE_DIR']) GIT_ISOLATED[key] = undefined
// 玩具树里起的 mutate 不认外面带进来的「提前停」开关：外面写了 MUTATE_NO_EARLY_STOP=1 再跑自检，见齐就停的那几组夹具
// 就会照着不停跑、白白红掉（ADR-240）。要关提前停的夹具自己显式写上
const mutationFixtureEnv = (tool: keyof typeof SELFCHECK_TOOLS, rest: readonly string[], cwd: string): NodeJS.ProcessEnv =>
  tool === 'mutate' ? { MUTATE_NO_EARLY_STOP: undefined, ...mutationFixtureEnvOf(tool, rest, cwd) } : mutationFixtureEnvOf(tool, rest, cwd)
const mutationFixtureEnvOf = (tool: keyof typeof SELFCHECK_TOOLS, rest: readonly string[], cwd: string): NodeJS.ProcessEnv => {
  // never-red 问一句工作区在哪个提交，与记录对：同样不认继承来的仓库指向
  if (tool === 'anchors' || tool === 'shard-load' || tool === 'never-red') return GIT_ISOLATED
  // 准入读物包的入口也读 git（清单写出自哪个提交）：同样隔离；玩具树在 tmp 下、没有 .git，天花板设在它的父目录，
  // 往上找不到仓库 —— 清单该写「无从确认」（ADR-202 第二节第 0 份）
  if (tool === 'admission') return { ...GIT_ISOLATED, GIT_CEILING_DIRECTORIES: dirname(resolve(cwd)) }
  if (tool !== 'mutate' || rest.includes('--brief') || cwd === process.cwd()) return {}
  // 夹具的 git 经 git 夹具模块起：不读本机配置、不认继承来的 GIT_* 由它管（ADR-222）
  const git = (...args: string[]): string => {
    const r = fixtureGit(args, { cwd })
    if (r.status !== 0) {
      console.error(`  ✗ 变异历史夹具${SELFCHECK_FIXTURE_MARK}：${r.stderr || r.error}`)
      throw new Error('无法建立变异夹具的真实历史')
    }
    return r.stdout.trim()
  }
  if (!existsSync(join(cwd, '.git'))) {
    git('init', '--quiet', '-b', 'main')
    git('config', 'user.name', 'Mutation fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('add', '--', 'scripts', 'docs')
    git('commit', '--quiet', '-m', 'fixture baseline')
    git('commit', '--quiet', '--allow-empty', '-m', 'fixture head')
  }
  return { MUTATE_BASE_SHA: git('rev-parse', 'HEAD^1') }
}

const runTool = (label: string, tool: keyof typeof SELFCHECK_TOOLS, rest: string[] = [],
  cwd = process.cwd(), expect?: { status: number }) =>
  run(label, [S(SELFCHECK_TOOLS[tool]), ...rest], cwd, expect, mutationFixtureEnv(tool, rest, cwd))

/**
 * 同 `runTool`,但把 `ok` 一并交出来。
 *
 * 早先 `run` 只给一个字符串,「没跑起来」和「跑起来了、一个字也没输出」拿到的都是空串,
 * 拿 `if (out && …)` 当前置条件的调用点于是把后一种当成「无需检查」跳过 ——
 * **而那恰好就是下面两处入口夹具要防的那种退化**:整跑那份报告或 `--brief`
 * 什么也不打、照样以 0 退出,断言全部静默跳过,夹具打勾(#91 评审指出)。
 *
 * `run` 现在也交回可空了,所以这两件事都有了准确的表达:`undefined` 是「没跑起来」,
 * 空串是「跑起来了、什么也没打」。这里要 `ok` 的理由只剩一个 —— 那两处夹具**同时**
 * 要读 stdout 与判成败,`run` 只给一股。
 */
const runToolBoth = (label: string, tool: keyof typeof SELFCHECK_TOOLS, rest: string[] = [],
  cwd = process.cwd(), expect?: { status: number; soft?: readonly number[]; timeoutMs?: number }) =>
  runBoth(label, [S(SELFCHECK_TOOLS[tool]), ...rest], cwd, expect, mutationFixtureEnv(tool, rest, cwd))

console.log('\n[脚本自检] 假 fetch，无真实请求\n')


// ── 跨节引用的声明外提到这里 ──────────────────────────────────
//
// 这些名字被后面好几节用着。摊在某一节里的时候，那一节不跑、用它的那几节就
// `ReferenceError` 当场崩 —— 而崩了不算被抓到（ADR-70）。外提之后它们与「哪一节跑了」
// 无关，跨节引用只剩下面两个**真运行态**那两条。
//
// ⚠️ `bothTmp` 整段一起搬，不是只搬那行 `join(tmp, …)`。只搬路径常量的话，造目录与
// 写语料还留在原处，用它的地方会拿到 ENOENT —— 那会打出带（进程）记号的失败，
// 一票否决，整次判「跑不起来」。这一条是 #142 之后那轮独立复核指出的。

const searchHits = (ledger: string): number => !existsSync(ledger) ? 0
  : readFileSync(ledger, 'utf8').split('\n')
      .filter(l => l.startsWith('200\t') && l.includes('fetch_video_search_result')).length

const ledgerLines = (ledger: string, ok: boolean) => !existsSync(ledger) ? 0
  : readFileSync(ledger, 'utf8').split('\n').filter(l => /^\d/.test(l) && l.startsWith('200\t') === ok).length
const warnLines = (s: string) => s.split('\n').filter(l => l.includes('💰 已用')).length
const onlyDir = (cwd: string, product: string): string | undefined => {
  const hits = existsSync(join(cwd, 'output'))
    ? readdirSync(join(cwd, 'output')).filter(n => n.startsWith(`${product}-`)) : []
  return hits.length === 1 ? join('output', hits[0]) : undefined
}
// 断点不在约定的文件名下（M-D6-n 那类变异）→ 读成 NaN 让断言红，不是让自检崩：崩了不算抓到
const requestsOnDisk = (file: string): number => {
  try { return (JSON.parse(readFileSync(file, 'utf8')) as { requests: number }).requests } catch { return NaN }
}
const diskRequests = (cwd: string, dir: string): number => requestsOnDisk(join(cwd, dir, 'task.json'))
// 抽取列，只打印不判定：提醒行数是 F7.a「一次是每进程还是每任务」那张欠条的原料
const extract = (tag: string, disk: number, ledger: string, a: string, b: string) =>
  console.log(`    抽取 ${tag}：盘上 ${disk} · 账本 200 行 ${ledgerLines(ledger, true)} · 非 200 行 ${ledgerLines(ledger, false)}`
    + ` · 提醒行 杀掉那跑 ${warnLines(a)} 续跑 ${warnLines(b)}`)

const summaryOf = (stdout: string): any => { try { return JSON.parse(stdout) } catch { return {} } }

// F3.c／F3.d／F3.e：probe 因输入问题以退出码 2 结束时，stderr 不带内部异常的类名与调用堆栈（F3.c 管配置里的问题、F3.e 管缺 key），
// 配置里的问题还要写出配置路径与问题本身（F3.d）。三条会被不同的代码路径各自弄坏，所以分开认领（process/1-REQUIREMENTS.md）。
// probe、cost-input、hashtag-route、cost-save-errors 几组各拿它判一类输入问题（配置读不出、预算不合法、初始费用不可用、
// 路线不合规、缺 API key），判据只此一份。
// 期望只出自 F3.c 原文与 ADR-112 第六节第一张欠条，没有读 probe.ts 的函数体，也没有照着实现的输出抄：
//  · 类名：按 JS 的命名惯例认以 `Error` 结尾的标识符 —— 覆盖欠条点名的 `BudgetInputError`，也覆盖换个名字的
//    同一种泄漏（`TypeError`、`SyntaxError`、`Error: …` 前缀）。给运营看的问题描述用不着这个词
//  · 调用堆栈：认栈帧的形状「行首空白加 at 」，逐行认（`m` 旗标 —— 不带它只看得到整段的第一行，这半条就成了摆设）
//  · 配置路径：读作 `--config` 实参那个**文件路径**的原字符串，不是配置里的字段路径。依据：F3.c 把「配置读不出」
//    列在同一条里，读不出时能指认的只有文件路径；collect 的同类报错也是点名文件（skill/SKILL.md「stderr 提到
//    memory/creators.json」）。夹具一律传绝对路径，实现照原样打或先 resolve 再打都是同一串
const probeInputLeak = (stderr: string) => ({
  className: /\b[A-Za-z]*Error\b/.test(stderr),
  frames: /^\s+at\s/m.test(stderr),
})
// 末 8 行而不是 6 行：泄漏了堆栈时末尾几行全是栈帧，6 行时报错那一句容易被截掉，看不出红在哪
const stderrTail = (s: string) => JSON.stringify(s.split('\n').filter(Boolean).slice(-8))

// ADR-107/108 的公开账目形状与固定价格；只给调用方明确选择的已知夹具使用。
// 旧费用未知的夹具故意不调这个函数，不能在写盘辅助里见到缺账就补零。
const COST_VERSION = 'tikhub-public-20260720-5d52fe8fb109'
const COST_BASIS = '按固定公开基础价、不计优惠的估算；不是实际账单，也不保证供应商未来价格上限。'
const TT_SEARCH = '/api/v1/tiktok/app/v3/fetch_video_search_result'
const TT_PROFILE = '/api/v1/tiktok/web/fetch_user_profile'
const TT_POSTS = '/api/v1/tiktok/app/v3/fetch_user_post_videos_v3'
const IG_REELS = '/api/v1/instagram/v2/search_reels'
const IG_USERS = '/api/v1/instagram/v2/search_users'
const IG_PROFILE = '/api/v1/instagram/v1/fetch_user_info_by_username_v3'
const IG_PROFILE_V2 = '/api/v1/instagram/v1/fetch_user_info_by_username_v2'
const costEntry = (endpoint: string, unit: number, http = 0, unknown = 0) => ({
  endpoint, price_version: COST_VERSION, unit_micro_usd: unit,
  http_200_count: http, unknown_result_count: unknown,
})
const knownCosts = (limit: number, entries: ReturnType<typeof costEntry>[], pending?: Record<string, unknown>) => {
  const requests = entries.reduce((sum, e) => sum + e.http_200_count + e.unknown_result_count, 0)
  return { requests, cost_ledger: { schema: 1, currency: 'USD', unit: 'micro_usd', scope: 'task',
    limit_micro_usd: limit, next_attempt_id: requests + (pending ? 2 : 1), entries,
    ...(pending ? { pending } : {}) } }
}
const jsonFile = (path: string): any => {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
}
/** 把新建出来的任务状态就地退回旧记法：没有 progress_version，还没有记录的任务在表里没有键（ADR-283）。
 * 造「上一版留下的目录」都先过它，再删要删的那几张表 —— 只删表、留着版本号的是被改坏的新目录，会被拒绝（D19.p）。 */
const toOldProgress = (state: any): any => {
  delete state.progress_version
  for (const field of ['offsets', 'answered', 'found', 'pages']) for (const key of Object.keys(state[field] ?? {}))
    if (state[field][key] === 'none_yet') delete state[field][key]
  return state
}
const fileText = (path: string): string => {
  try { return readFileSync(path, 'utf8') } catch { return '' }
}
const fetchAttempts = (path: string): string[] => fileText(path).split('\n').filter(Boolean)
// JSON source context 只读原 token，不用生产 parser，也不以舍入后的 Number 作精度 oracle。
const rootToken = (text: string, key: string, path: readonly (string | number)[] = []): string | undefined => {
  const tokens = new WeakMap<object, Map<string, string>>()
  let root: object | undefined
  try {
    ;(JSON.parse as any)(text, function (this: object, name: string, value: unknown, context?: { source?: string }) {
      if (context?.source !== undefined) {
        let own = tokens.get(this)
        if (!own) { own = new Map(); tokens.set(this, own) }
        own.set(name, context.source)
      }
      if (name === '') root = value as object
      return value
    })
    let holder: any = root
    for (const part of path) holder = holder?.[part]
    return holder !== null && typeof holder === 'object' ? tokens.get(holder)?.get(key) : undefined
  } catch { return undefined }
}
// 账号带连字符的夹具传 fit: undefined：正本缺席时带旧判断而账号规范化不了会以 2 拒绝（D21.s），这些夹具原本就不靠 fit。
const costPerson = (platform = 'tiktok', handle = 'cost_person', over: Record<string, unknown> = {}) => ({
  platform, handle, nickname: handle, followers: 10000, post_count: 50, bio: null,
  bio_links: ['https://example.com'], verified: false, profile_url: '', source_keyword: 'local',
  source_dimension: 'category', recent_posts: [], fit: '✅', ...over,
})
const costFixture = (name: string, costs: Record<string, unknown>,
  over: Record<string, unknown> = {}, people: ReturnType<typeof costPerson>[] = []) => {
  const cwd = join(tmp, `cost-${name}`), taskDir = join(cwd, 'task')
  mkdirSync(join(cwd, 'memory'), { recursive: true })
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(join(taskDir, 'task.json'), JSON.stringify({ product: name, market: 'US',
    target_count: 9999, budget_usd: 1,
    tasks: [{ keyword: 'local', dimension: 'category', platform: 'tiktok' }],
    done: [0], offsets: { 0: 5 }, pages: { 0: 1 }, answered: { 0: 1 }, found: { 0: 3 },
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    ...costs, ...over }))
  for (const file of ['creators.json', 'creators.raw.json'])
    writeFileSync(join(taskDir, file), JSON.stringify(people))
  return { cwd, taskDir, task: join(taskDir, 'task.json'), log: join(cwd, 'attempts.tsv') }
}
const costEnv = (log: string, extra: NodeJS.ProcessEnv = {}) => ({
  FAKE_FETCH_LEDGER: log, FAKE_FETCH_NO_429: '1', ...extra,
})
const moneyFields = ['cost_estimate_usd', 'budget_usd', 'cost_http_200_usd',
  'cost_unknown_result_usd', 'cost_pending_usd'] as const
const costViewMatches = (v: any, expected: Record<string, unknown>): boolean => v !== undefined
  && v.cost_basis === COST_BASIS && Array.isArray(v.cost_price_versions)
  && Array.isArray(v.cost_problems) && v.cost_problems.every((p: any) =>
    typeof p?.path === 'string' && typeof p?.reason === 'string')
  && moneyFields.every(k => v[k] === null || typeof v[k] === 'number')
  && Object.entries(expected).every(([key, value]) => JSON.stringify(v[key]) === JSON.stringify(value))

/**
 * 变异一步开跑前那道顺序契约表体检要读的最小一份（ADR-148 第十四节第 2 条）：起止标记、表头、分隔行，
 * 没有数据行，判定交回空。走得到那一道的玩具树都写它（`mutation-baseline` 走不到的那棵跟着共用的造树函数也写了）；
 * 专拦更早几道体检的那五棵故意不写。
 */
const ORDER_TABLE_STUB = '<!-- BEGIN:ORDER -->\n| 位置 | 守它的变异 |\n|---|---|\n<!-- END:ORDER -->\n'

const bothTmp = join(tmp, 'exempt-lead')
mkdirSync(join(bothTmp, 'scripts', 'check'), { recursive: true })
mkdirSync(join(bothTmp, 'docs'), { recursive: true })
writeFileSync(join(bothTmp, 'docs', 'ARCHITECTURE.md'), ORDER_TABLE_STUB, 'utf8')
writeFileSync(join(bothTmp, 'docs', 'requirements.json'),
  JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }, { id: 'X1.b' }] }] }), 'utf8')
// 语料自带的「被测对象」与「验证者」：变异把 keep 改成 gone，而这份测试见了 gone 就红
writeFileSync(join(bothTmp, 'scripts', 'check', 'a.ts'), "export const v = 'keep'\n", 'utf8')
// **那一句拼出来，不写成整串** —— 与上面 isoTmp 的 `importLine` 同一个理由：
// 抽边认的是本文件源码字面里任何一处「from ＋ 相对路径」，写成整串的话，
// 这行夹具会被当成本文件真的 import，往真闭包里塞一个磁盘上不存在的路径。
// 头一版正是这么写的，`scripts/test.ts` 里那条「真闭包里没有磁盘上不存在的路径」
// 当场红（#84 评审抓过同一个诱饵、#85 为它记了欠条，这是第三次 —— 这回是断言抓的）。
const q = "'"
writeFileSync(join(bothTmp, 'scripts', 'test.ts'),
  `import { v } from ${q}./check/a.js${q}\n`
  + `if (v !== ${q}keep${q}) { console.log('\\n1 个失败\\n'); process.exitCode = 1 }\n`, 'utf8')
writeFileSync(join(bothTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({
  mutations: [{ id: 'M-X-h', req: 'X1.a', why: '把那个值改掉，测试该红', 
                file: 'scripts/check/a.ts', find: 'keep', replace: 'gone' }],
  exemptions: [
    { req: 'X1.a', scope: '一半', why: '这一条名下有变异。' },
    { req: 'X1.b', scope: '一半', why: '这一条名下没有。' },
  ],
}), 'utf8')

/** `mark`：语料里的验证者每跑一遍记一笔当前目录的落点。各组各给一个：共用一处就是跨族共用 `tmp` 下同一路径（`share-rule.ts`） */
const seedJobs = (dir: string, muts: unknown[], mark: string) => {
  mkdirSync(join(dir, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(dir, 'docs'), { recursive: true })
  writeFileSync(join(dir, 'docs', 'requirements.json'),
    JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }), 'utf8')
  writeFileSync(join(dir, 'docs', 'ARCHITECTURE.md'), ORDER_TABLE_STUB, 'utf8')
  writeFileSync(join(dir, 'scripts', 'check', 'a.ts'),
    "export const v = 'keep'\nexport const w = 'hold'\n", 'utf8')
  // 验证者每跑一遍就把自己那一刻的当前目录记一笔 —— 派工时它该在某个 worker 副本里
  const q = "'"
  writeFileSync(join(dir, 'scripts', 'test.ts'), [
    `import { v, w } from ${q}./check/a.js${q}`,
    `import { appendFileSync } from ${q}node:fs${q}`,
    `appendFileSync(${JSON.stringify(mark)}, process.cwd() + ${q}\\n${q})`,
    `const bad = (v !== ${q}keep${q} ? 1 : 0) + (w !== ${q}hold${q} ? 1 : 0)`,
    `if (bad) { console.log(${q}\\n${q} + bad + ${q} 个失败\\n${q}); process.exitCode = 1 }`,
  ].join('\n') + '\n', 'utf8')
  writeFileSync(join(dir, 'scripts', 'check', 'mutations.json'),
    JSON.stringify({ mutations: muts, exemptions: [] }), 'utf8')
}
const jobMut = (id: string, find: string, replace: string, file = 'scripts/check/a.ts') =>
  ({ id, req: 'X1.a', why: '把那个值改掉，测试该红', file, find, replace })


/**
 * collect、enrich、render 那一族（连同续跑与记忆两组）的当前目录。`dir` 相对它，记忆按它找（`memory/creators.json`）。
 * 原先这一族拿 `tmp` 本身当当前目录：子进程按相对路径碰得到别族放在 `tmp` 下的任何东西，别族在 `tmp` 里起的
 * 子进程也读得到这一族写下的记忆（ADR-212）
 */
const pipeCwd = join(tmp, 'pipeline')
mkdirSync(pipeCwd, { recursive: true })
/** collect 那一跑的产出目录（相对 `pipeCwd`）—— 真运行态，值由下面那一节写进来 */
let dir = ''
/** render 那一跑的产出 —— 真运行态，同上 */
let rendered: string | undefined


// ── 夹具分组：先登记，后统一派跑 ───────────────────────────────
//
// **两遍是必须的。** 一组要不要跑，取决于后面有没有别的组 `needs` 它 —— 边登记边跑的话，
// 第三组执行的那一刻还不知道第八组会不会点它，于是只能另外维护一张手写的依赖表，
// 而手写清单会烂（ADR-77 撤掉的那张手写敏感字段表就是先例）。登记完再派，
// 依赖只写在 `group(...)` 的第二个实参上，只此一份。
//
// 判定（哪几组该跑）在 `group-rule.ts`，这里只剩登记与执行。
const REGISTERED: (Group & { fn: () => void })[] = []
const group = (id: string, needs: readonly string[], fn: () => void): void => {
  REGISTERED.push({ id, needs, fn })
}
const runGroups = (): Set<string> | undefined => {
  const pick = wanted(REGISTERED, onlyIds)
  if (pick !== undefined) {
    // 子集跑先把「这一跑到底跑了哪几组」印出来 —— 后面几处「本次没验」都指着它
    console.log(`[只跑 ${[...pick].join('、')}]（其余 ${REGISTERED.length - pick.size} 组没跑）\n`)
  }
  for (const g of REGISTERED) if (pick === undefined || pick.has(g.id)) {
    runningGroup = g.id
    try { g.fn() } finally { runningGroup = undefined }
  }
  return pick
}

/**
 * 完整、非变异的整跑拆成多个子进程（ADR-132）。**本进程一组也不跑**：按族派给子进程，
 * 每个子进程用现有的 `--only` 跑一整族（族内同进程、按登记顺序，与单进程整跑一样），
 * 跑完各自交回回报；合并之后把失败数、认领、出处并进本进程，后面的收尾一字不改。
 *
 * 派工是队列：谁空了领下一族，不靠写死的耗时表（那种表会烂，ADR-77）。各族的输出
 * 先落盘，再按族的登记顺序整段转出，不交错。合并是判定，在 `group-rule.ts`。
 * 子进程的两股输出写进同一份日志、整段转到本进程的 stdout，红行也在 stdout；要分开看用 `SELFCHECK_JOBS=1`。
 *
 * 带时间窗口的组（`TIME_WINDOW_GROUPS`）所在的族不进队列：其余各族全部交回之后，再一族一族单独跑
 * （ADR-132 第十节）。先后是判定（`shardOrder`）；这里只照它派工。名单不是耗时表：列的是判红取决于
 * 子进程起停时刻的组，就是 ADR-132 第十节点名的那两组。
 */
const TIME_WINDOW_GROUPS = ['mutation-cost-entry', 'claims-restoration-entry']
const runShards = async (jobs: number): Promise<void> => {
  const fams = families(REGISTERED), { parallel, serial } = shardOrder(fams, TIME_WINDOW_GROUPS)
  console.log(`[拆成 ${jobs} 个子进程跑 ${fams.length} 族，带时间窗口的 ${serial.length} 族最后单独跑；各族输出按登记顺序整段转出]\n`)
  const shardDir = mkdtempSync(join(tmp, 'shards-'))
  const runs: ShardRun[] = [], logs: string[] = [], launches: (number | null)[] = []
  // 每族的子进程顺便带着计数预加载起（第三十一节第 2 小节）：不多跑；树身份在派工之前取，读不成的那一族记 null
  const tree = (() => { try { return mutationSourceIdentity() } catch { return undefined } })()
  const preload = pathToFileURL(resolve('scripts', LAUNCH_PRELOAD)).href, script = resolve('scripts/check/selfcheck.ts')
  let next = 0, printed = 0
  const one = (i: number) => new Promise<void>(done => {
    const report = join(shardDir, `${i}.json`), out = join(shardDir, `${i}.log`)
    const count = join(shardDir, `${i}.launches`)
    const kidEnv = countingEnv({ ...process.env, SELFCHECK_SHARD_REPORT: report, NODE_COMPILE_CACHE: env.NODE_COMPILE_CACHE },
      { log: count, target: script, preload })
    let settled = false, fd: number | undefined
    const settle = (status: number | null, signal: string | null, error?: string) => {
      if (settled) return
      settled = true
      if (fd !== undefined) closeSync(fd)
      let text: string | undefined
      try { text = readFileSync(report, 'utf8') } catch { /* 没写出来：下面按没交回结果算 */ }
      runs[i] = { family: fams[i], status, signal, error, report: text === undefined ? undefined : readShardReport(text) }
      try { launches[i] = parseLaunchLog(readFileSync(count, 'utf8'))?.total ?? null } catch { launches[i] = null }
      // 日志打不开的那一族（下面）没有这份文件：读不到当空，不在这里再抛一次
      try { logs[i] = readFileSync(out, 'utf8') } catch { logs[i] = '' }
      for (; printed < fams.length && runs[printed] !== undefined; printed++) process.stdout.write(logs[printed])
      done()
    }
    // 起不来时 Node 给原因有两条路（ADR-72）：有的 errno 同步抛，其余只发 `error` 事件（资源
    // 不够那一种也走事件；这里不接管道，不必另问 `noStdio`）。两条都把原因交给合并、报成
    // 「没起来」—— 混进「没交回结果」的话，人会去翻那份空的子进程输出。
    // 打开这一族的日志也在这个 `try` 里：资源不够时它可能先于 `spawn` 撞上（ADR-72 在变异派工那一侧
    // 量到过 `cpSync` 先撞 EMFILE），放在外面就是未捕获异常 —— 本进程当场退出，已起的几族没人收（ADR-158「五、拆进程跑打不开某一族的日志」）
    try {
      fd = openSync(out, 'w')
      const [exe, args] = prebuiltCommand([script, `--only=${fams[i].join(',')}`], process.cwd(), kidEnv)
      const kid = spawn(exe, args, { stdio: ['ignore', fd, fd], env: kidEnv })
      kid.on('error', e => settle(null, null, e.message))
      kid.on('close', (code, sig) => { const { status, signal } = asTsx(args, code, sig); settle(status, signal) })
    } catch (e) { settle(null, null, e instanceof Error ? e.message : String(e)) }
  })
  await Promise.all(Array.from({ length: jobs }, async () => { while (next < parallel.length) await one(parallel[next++]) }))
  for (const i of serial) await one(i)
  const merged = mergeShards(runs, REGISTERED.map(g => g.id))
  for (const p of merged.problems) console.error(`  ✗ 拆进程跑${SELFCHECK_PROCESS_MARK}：${p}`)
  failed += merged.failed
  for (const c of merged.claimed) claimed.add(c)
  for (const c of merged.covered) covered.add(c)
  for (const [id, dirs] of merged.cwds) cwds.set(id, new Set(dirs))
  // 合并结论零失败才写；写不成打一行、不计失败（只报数）
  if (merged.failed === 0) try {
    if (tree === undefined) throw new Error('取不到这棵树的源码身份')
    mkdirSync(dirname(SELFCHECK_LAUNCHES_FILE), { recursive: true })
    writeFileAtomic(SELFCHECK_LAUNCHES_FILE, JSON.stringify({ schema: SELFCHECK_LAUNCHES_SCHEMA, source: tree,
      families: fams.map((groups, i) => ({ groups, launches: launches[i] })) }))
  } catch (e) { console.log(`  · 按族的启动计数没写成（只报数）：${e instanceof Error ? e.message : String(e)}`) }
}

// ---- probe：双平台 + hashtag + 关键词搜索 ----
group('probe', [], () => {
  const probeCfg = join(tmp, 'probe.json')
  writeFileSync(probeCfg, JSON.stringify({
    market: 'US', budget_usd: 0.5,
    tasks: [
      { keyword: 'power bank review', dimension: 'category', platform: 'tiktok' },
      { keyword: 'smoothie', dimension: 'scene', platform: 'instagram' },
      { keyword: 'traveltech', dimension: 'audience', platform: 'instagram' },
    ],
  }))
  const probeOut = run('probe 三种发现路径', [S('probe.ts'), '--config', probeCfg])
  if (probeOut !== undefined && !probeOut.includes('bio_available')) {
    failed++; console.error('  ✗ probe 输出缺少 bio_available（P1 要求给出分母）')
  }

  // ADR-106：同词同平台、不同维度与完全重复项都保留原任务身份。
  const identityCfg = join(tmp, 'probe-identity.json')
  writeFileSync(identityCfg, JSON.stringify({
    market: 'US', budget_usd: 0.5,
    tasks: [
      { keyword: 'selfcare', dimension: 'category', platform: 'instagram', as_hashtag: true },
      { keyword: '#Self Care', dimension: 'audience', platform: 'instagram', as_hashtag: true },
      { keyword: 'selfcare', dimension: 'scene', platform: 'instagram', as_hashtag: true },
      { keyword: 'selfcare', dimension: 'scene', platform: 'instagram', as_hashtag: true },
      // 普通错误会结束本次试探，放在末尾，前面每个成功任务才真正被执行。
      { keyword: 'force-402-selfcare', dimension: 'competitor', platform: 'tiktok' },
    ],
  }))
  // 末尾那个任务回 402：probe 照出部分结果、以 5 收尾（ADR-193）。当前目录是只归这一跑的空目录：
  // 原先是 `tmp` 本身，子进程按相对路径碰得到别族放在 `tmp` 下的任何东西（ADR-212）
  const identityCwd = join(tmp, 'probe-identity')
  mkdirSync(identityCwd, { recursive: true })
  const identityRun = runBoth('probe 同词与失败任务身份', [S('probe.ts'), '--config', identityCfg],
    identityCwd, { status: 5 }, { FAKE_FETCH_NO_429: '1' })
  if (identityRun.ok) {
    const results = summaryOf(identityRun.stdout).results
    const rows: any[] = Array.isArray(results) ? results : []
    named('probe 成功行带原下标与维度，完全重复任务也不合并',
      JSON.stringify(rows.filter(r => !r.error).map(r => [r.task_index, r.dimension]))
        === JSON.stringify([[0, 'category'], [1, 'audience'], [2, 'scene'], [3, 'scene']]),
      `成功行身份实际为 ${JSON.stringify(rows.filter(r => !r.error).map(r => [r.task_index, r.dimension]))}`)
    named('probe 普通错误行带原下标与维度，失败能定位到原任务',
      JSON.stringify(rows.filter(r => r.error).map(r => [r.task_index, r.dimension]))
        === JSON.stringify([[4, 'competitor']]),
      `错误行身份实际为 ${JSON.stringify(rows.filter(r => r.error).map(r => [r.task_index, r.dimension]))}`)
    const successLines = identityRun.stderr.split('\n').filter(l => l.trimStart().startsWith('✓'))
    const expected = [
      '任务 1 · category · instagram · 关键词「selfcare」',
      '任务 2 · audience · instagram · 关键词「#Self Care」',
      '任务 3 · scene · instagram · 关键词「selfcare」',
      '任务 4 · scene · instagram · 关键词「selfcare」',
    ]
    named('probe 每条成功进度保留原任务标签，原词不因配置加井号',
      successLines.length === expected.length && expected.every((label, i) => successLines[i]?.includes(label)),
      `成功进度实际为 ${JSON.stringify(successLines)}`)
    const failureLines = identityRun.stderr.split('\n').filter(l => l.trimStart().startsWith('✗'))
    named('probe 每条失败进度保留原任务标签',
      failureLines.length === 1
        && failureLines[0].includes('任务 5 · competitor · tiktok · 关键词「force-402-selfcare」'),
      `失败进度实际为 ${JSON.stringify(failureLines)}`)
    criterion('U8.f', 'U8.g', 'U8.h')
  }

  const postsCfg = join(tmp, 'probe-posts.json')
  writeFileSync(postsCfg, JSON.stringify({
    market: 'US', budget_usd: 0.5,
    tasks: [
      { keyword: 'force-noparse', dimension: 'category', platform: 'instagram' },
      { keyword: 'force-probe-captions', dimension: 'scene', platform: 'instagram' },
      { keyword: 'force-probe-nocaption', dimension: 'scene', platform: 'instagram' },
    ],
  }))
  const postsOut = run('probe 作品证据三态', [S('probe.ts'), '--config', postsCfg])
  if (postsOut !== undefined) {
    const summary = summaryOf(postsOut)
    const results: any[] = Array.isArray(summary.results) ? summary.results : []
    const topPost = (keyword: string, handle: string): unknown => {
      const sample = results.find(r => r.keyword === keyword)?.sample
      return Array.isArray(sample) ? sample.find(c => c.handle === handle)?.top_post : undefined
    }
    const missing = topPost('force-noparse', 'wanderwithmei')
    const empty = topPost('force-probe-captions', 'probeempty')
    const text = topPost('force-probe-captions', 'probetext')
    const long = topPost('force-probe-captions', 'probelong')
    const notGiven = topPost('force-probe-nocaption', 'probenocaption')
    named('小样试探：未查询作品明确显示未查询', missing === '（未查询）',
      `top_post 应为「（未查询）」，实际 ${JSON.stringify(missing)}`)
    named('小样试探：来源给了空文案时为空串', empty === '',
      `top_post 应为空串，实际 ${JSON.stringify(empty)}`)
    named('小样试探：来源没给文案时写文案未取到，不是空串', notGiven === '（文案未取到）',
      `top_post 应为「（文案未取到）」，实际 ${JSON.stringify(notGiven)}`)
    named('小样试探：有文案时保留第一条而非最高播放', text === 'First caption',
      `top_post 应为第一条文案，实际 ${JSON.stringify(text)}`)
    named('小样试探：文案仅保留前120字符', long === 'a'.repeat(119) + 'B',
      `top_post 应保留第120字符 B、去掉第121字符 C，实际 ${JSON.stringify(long)}`)
    // 入口只读实时搜索，不读盘上旧记录；当前 search 不产生 recent_posts: []。
    // 旧空数组的输出要求因此不能靠此入口的假 HTTP 响应走到，不伪造不可达的生产输入。
    // 旧版本那种分不清的空串文案同理走不到（适配器不再写空串），由 P1.u 在交付表那一侧测（三处读文案共用的 `captionState`）
    criterion('P1.s')
  }

  // F3.c／F3.d「配置读不出」那一类：文件不存在、文件在但不是合法 JSON。退出码 2 出自 ADR-108 退出契约表
  // （probe 的配置问题退出 2），F3.c 也把它列作以退出码 2 结束的输入问题。读不出就无从说是哪一个字段，
  // 所以问题的措辞不设判据，只要求除了配置路径（和假 fetch 那行接管声明）之外还写着别的 —— 否则只打一个路径
  // 就能让这条绿，而 F3.d 要的是「配置路径与问题本身」。零请求不在 F3.c／F3.d 里，这里不判
  const unreadableDir = join(tmp, 'probe-unreadable')
  mkdirSync(unreadableDir, { recursive: true })
  const brokenCfg = join(unreadableDir, 'broken.json')
  writeFileSync(brokenCfg, '{"market": "US", "budget_usd": 0.5, "tasks": [')
  for (const [what, cfg] of [['文件不存在', join(unreadableDir, 'missing.json')], ['不是合法 JSON', brokenCfg]] as const) {
    const r = runBoth(`probe 配置读不出：${what}`, [S('probe.ts'), '--config', cfg], unreadableDir,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, { FAKE_FETCH_NO_429: '1' })
    if (!r.ok) continue
    const leak = probeInputLeak(r.stderr)
    // 「问题本身」：写着配置路径的那一行，去掉路径之后还得剩下字母或数字 —— 只剩一个冒号不算写了问题。
    // 这是对「问题本身与配置路径」的一种读法：路径和问题分两行打的实现会在这里红（独立审阅指出，照需求原文收紧）
    const problem = r.stderr.split('\n').filter(l => l.includes(cfg))
      .some(l => /[\p{L}\p{N}]/u.test(l.split(cfg).join('')))
    named('F3.c：probe 的配置读不出以退出码 2 结束时，stderr 不带异常类名与调用栈',
      r.status === 2 && !leak.className && !leak.frames,
      `${what}：退出码 ${r.status}、带异常类名=${leak.className}、带栈帧=${leak.frames}，stderr 末几行 ${stderrTail(r.stderr)}`
      + ' —— F3.c：配置读不出是输入问题，内部异常的类名与堆栈都不该出现')
    criterion('F3.c')
    named('F3.d：probe 的配置读不出以退出码 2 结束时，stderr 写出配置路径与问题本身',
      r.status === 2 && r.stderr.includes(cfg) && problem,
      `${what}：退出码 ${r.status}、写着配置路径=${r.stderr.includes(cfg)}、路径之外写着问题=${problem}，stderr 末几行 ${stderrTail(r.stderr)}`
      + ' —— F3.d：配置读不出时，stderr 要写出是哪个配置文件、出了什么问题')
    criterion('F3.d')
  }
})

// ---- IG 分页探针：每一种读法各造一次，尤其是最容易被读成假结论的那几种 ----
//
// 这个探针只报告链和原样重发各自观察到的累计量。两条曲线不是随机对照实验：
// 端点会漂，即使链多拿到人，也不能把差值归因给游标（夹具 `force-drift`）。
//
// 另外三种假结论各有一支守着：把「条目在涨」读成「人在涨」（`force-onecreator`）、
// 把「这 N 次之内没再涨」读成「服务端就只有这么多人」、以及把链提前断掉时
// 没发生过的那几次算进结论（`force-paged` 第三次无后续令牌）。
//
// ⚠️ 这一组 2026-09-22 整个重写过。上一版守的是「试猜来的参数名」那套三句判词，
// 而那些参数名在官方 spec 里根本不存在（ADR-101 第十、十一节），机器连同判词一起删了。
group('ig-paging-probe', [], () => {
  const P = S('probe-ig-paging.ts')
  // 关掉假 fetch 那个「第 7 次回 429」的定位触发器 —— 探针的请求数随跑数增长，
  // 而它不走 `TikHub.get()`、没有重试，撞上就是整跑中止
  const NO429 = { FAKE_FETCH_NO_429: '1' }
  const probe = (label: string, kw: string, mode?: string, n?: number): any =>
    summaryOf(run(label, mode ? [P, '--keyword', kw, mode, String(n)] : [P, '--keyword', kw],
                  process.cwd(), undefined, NO429) ?? '')

  // ---- 默认模式：只打一次，报形状 ----
  const shape = probe('IG 探针：只打一次，报响应形状', 'smoothie')
  // 2026-09-22 真跑时栽的就是这儿：几个参数的对比全判作废，而响应里躺着一个
  // `data.pagination_token` —— 只读结论那一行的人整个错过了最重要的发现，
  // 而那个键后来正是翻页真正的钥匙。游标那一条与任何对比无关（是对一份响应的直接
  // 观测），所以必须**不分支**地打出来。
  named('响应里有游标时，结论那句话自己要说出来 —— 不许只躺在字段里',
    String(shape.reading ?? '').includes('pagination_token'),
    `reading 里没提响应中的游标键：${JSON.stringify(shape.reading)}`)
  named('只打一次就只发一次请求 —— 看形状不该顺带花钱',
    shape.requests === 1,
    `应当只发 1 次请求，实际 ${JSON.stringify(shape.requests)}`)

  // ---- 链式翻页：服务端真认游标 ----
  // force-paged 带着游标来就回新一批，翻到第三页不再给游标。
  const paged = probe('IG 探针：链 —— 游标可传递，第三次无后续令牌', 'force-paged', '--chain', 3)
  named('链比对照多拿到人，只报告观测差值，不归因也不建议继续付费',
    paged.chain_cum_creators === 3 && paged.control_cum_creators === 1
      && String(paged.reading ?? '').includes('链累计 3 人，对照累计 1 人')
      && !/翻页确实|翻页多拿到|该把|接进|值得往大|加跑数/.test(String(paged.reading ?? '')),
    `链应当 3 人、对照 1 人，且不能作因果或加跑建议，实际 ${JSON.stringify([paged.chain_cum_creators, paged.control_cum_creators, paged.reading])}`)
  named('响应不再给游标就停下，只报本次不可续与停在第几次',
    paged.chain_stopped_at_call === 3
      && String(paged.reading ?? '').includes('第 3 次响应没有可继续的令牌')
      && !/没有下一页|是它自己说的|服务端不再给/.test(String(paged.reading ?? '')),
    `应当停在第 3 次，只说明没有可继续令牌，实际 ${JSON.stringify([paged.chain_stopped_at_call, paged.reading])}`)
  named('链要发够两组 —— 缺原样重发就算不出本次差值',
    paged.requests === 2 * 3,
    `--chain 3 应当发 6 次请求（3 链 ＋ 3 对照），实际 ${JSON.stringify(paged.requests)}`)

  // 链提前断掉时，读法里那个次数必须是**实际跑了几次**，不是要求的次数。
  // 上一版的写法在链不断时两个数恰好相等，所以看不出来 —— 这里特意要 5 次、断在第 3 次。
  const earlyStop = probe('IG 探针：链 —— 要 5 次，第三次响应没有后续令牌', 'force-paged', '--chain', 5)
  named('链提前断掉时，读法里报的是实际跑了几次，不是要求的次数',
    earlyStop.chain_stopped_at_call === 3
      && String(earlyStop.reading ?? '').includes('链：3 次累计')
      && !String(earlyStop.reading ?? '').includes('链：5 次累计')
      && !String(earlyStop.reading ?? '').includes('没有下一页'),
    `应当停在第 3 次且读法说「链：3 次累计」，实际 ${JSON.stringify([earlyStop.chain_stopped_at_call, earlyStop.reading])}`)
  // 链断在第三次时原样重发也只跑三次。若重发仍跑满要求次数，
  // 两边就不再是同次数的累计量，不能并列解释当次差值。
  named('链提前停止时重发曲线等长，累计量才有同次数口径',
    Array.isArray(earlyStop.control_curve) && earlyStop.control_curve.length === 3
      && earlyStop.requests === 6,
    `对照曲线应当也是 3 行、总请求 6 次，实际 ${JSON.stringify([(earlyStop.control_curve ?? []).length, earlyStop.requests])}`)

  // ---- 链式翻页：两条曲线都增加，但不支持把来源归因给任何一方 ----
  // force-drift 每次都换一批人、每次都照给游标；两条曲线一样高。
  const drifting = probe('IG 探针：链 —— 端点在漂，链和对照涨得一样多', 'force-drift', '--chain', 3)
  named('链与对照打平，只报告观测量，不能说新人都由漂移产生',
    drifting.chain_cum_creators === 3 && drifting.control_cum_creators === 3
      && String(drifting.reading ?? '').includes('链累计 3 人，对照累计 3 人')
      && !/是\*\*漂\*\*给的|不是翻页给的|翻页没比/.test(String(drifting.reading ?? '')),
    `链与对照都该是 3 人，只说明观测打平，实际 ${JSON.stringify([drifting.chain_cum_creators, drifting.control_cum_creators, drifting.reading])}`)

  // ---- 链式翻页：游标收了，但回来的还是同一批（实测 2026-09-22 就是这一支）----
  const ignored = probe('IG 探针：链 —— 游标收下了，回来的还是同一批', 'smoothie', '--chain', 3)
  named('末尾不涨只说得出「这几次之内没再涨」 —— 不许说成「就只有这么多人」',
    ignored.tail_calls_without_new_creator === 2
      && String(ignored.reading ?? '').includes('不可区分'),
    `末尾平段应当是 2 次且结论里带「不可区分」，实际 ${JSON.stringify([ignored.tail_calls_without_new_creator, ignored.reading])}`)

  // ---- 评审第六轮抓到的三条：工具自己在说假话 ----
  // 非 200 撤销本次同额占用，不增加净次数（D13.n）；这不是实际账单断言。
  // 中止那一次真的发出去了，故应分别报告发出 1 次、净次数 0 与费用占用为零。
  const aborted = run('IG 探针：对面拒收时，发出数与净次数分开报',
                      [P, '--keyword', 'force-402'], process.cwd(),
                      { status: 1, stream: 'stderr' }, NO429)
  const abortedText = String(aborted ?? '')
  named('中止时报的「发出几次」是真发出的次数，不是计费次数',
    /发出\s*1\s*次请求/.test(abortedText)
      && /净(?:请求)?次数\s*[:：]?\s*0(?![\d.])/.test(abortedText)
      && /(?:预算|费用|估算)占用(?:估算)?\s*[:：]?\s*\$0(?:\.0+)?(?![\d.])/.test(abortedText),
    `中止诊断应当报告发出 1 次、净次数 0 与费用占用 $0，实际是 ${JSON.stringify(aborted)}`)

  // 「没写这个 flag」与「写了但没给数」必须分开：合起来的话，要了一次链式跑会静默
  // 退化成只发一次请求的形状 dump，而且不报错 —— 用户拿到的东西和他要的不是一回事。
  const noOperand = run('IG 探针：--chain 后面没跟数字',
                        [P, '--keyword', 'smoothie', '--chain'], process.cwd(),
                        { status: 2, stream: 'stderr' }, NO429)
  named('flag 写了却没给数就报错退出 —— 不许静默当成没写过',
    String(noOperand ?? '').includes('--chain 后面要跟一个'),
    `应当因缺少操作数退出并说明，实际是 ${JSON.stringify(noOperand)}`)

  // ---- 原样重发：只报本次观测，不碰游标 ----
  const REP = 3
  const oc = probe('IG 探针：照搬 —— 条目一直换，人是同一个', 'force-onecreator', '--repeat', REP)
  named('召回数的是人不是条目 —— 同一个人的多条视频不算多个人',
    oc.cum_creators === 1 && oc.cum_items === 2 * REP,
    `同一个人发的 ${2 * REP} 条应当只算 1 个人，实际 ${JSON.stringify([oc.cum_creators, oc.cum_items])}`)
  // 这一句是整条曲线最贵的那种误读：曲线在涨，而涨的全是同一批人的更多视频。
  // 只把数放进字段里不算 —— 读的人会照着「累计条目」下结论（ADR-73）。
  named('条目在涨而人没涨，结论那句话自己要说出来 —— 不能只躺在字段里',
    String(oc.reading ?? '').includes('条目在涨，人没涨'),
    `结论里没点出「条目涨、人没涨」：${JSON.stringify(oc.reading)}`)
  named('照搬几次就发几次请求 —— 这一支不带任何游标',
    oc.requests === REP && Array.isArray(oc.curve) && oc.curve.length === REP,
    `应当是 ${REP} 次请求与 ${REP} 行曲线，实际 ${JSON.stringify([oc.requests, (oc.curve ?? []).length])}`)

  const mixed = probe('IG 探针：作者身份键混用且部分条目缺失身份',
    'force-mixedidentity', '--repeat', 2)
  named('身份键混用与缺失时，作者数不能声称是严格下限',
    mixed.cum_creators === 2 && mixed.unidentified_items === 2
      && String(mixed.reading ?? '').includes('可能少计')
      && String(mixed.reading ?? '').includes('可能多计')
      && !String(mixed.reading ?? '').includes('人数是**下限**'),
    `同一作者的 id 与 username 被分作两键，另有无身份条目；读法须说明上下两种误差，实际 ${JSON.stringify(mixed.reading)}`)
})

// ---- 入口：钱字段比不了大小就不许开跑（P3 · D6.a）----
group('budget-gate', [], () => {
  // 闸门是一句「已花 + 本次开销 > 上限」的比较。两边有一个不是数，这句话恒为假 ——
  // 闸门不是宽了一点，是整条不存在，而且百分比同时恒为 0，连提醒都不出现。
  // 判定在 lib/cost-json.ts 与 lib/cost-ledger.ts（有变异守着），但**接线在每条入口各一份**，
  // 而缺省那个验证者够不到入口，所以只能由这里真跑一遍。
  // 下面六条都是具名断言，各有 `by: "selfcheck"` 的负片指着（ADR-95 第 43 行那张欠条）：上限那三条是
  // M-D13-w／x（入口把写了却不是数的上限当成没写），`--budget` 那条是 M-D13-y（读不懂就当没给），
  // 坏次数那两条是 M-D13-z／aa（入口把坏账当成运行中的内部错误，退出码 2 变 1）。「停下问人」按三样
  // 一起判：退出码 2、stderr 点出了是哪个值、假 fetch 一个请求都没收到。退出码 0、1、3 交给具名断言判，
  // 被信号打死照旧带进程记号。坏次数原先是一个名字在循环里断两次，红了分不出是哪条入口，现在两条入口
  // 各一个名字、各一份坏账目录。
  //
  // **「一个请求都没收到」先要证明观察器记得到。** 假 fetch 在每次响应前往 FAKE_FETCH_LEDGER 追加一行；
  // 落点没接上、或者这条入口根本没装上它，读回来同样是 0 行 —— 那种 0 什么也没证明。所以三条入口各先跑
  // 一次阳性对照：起进程与观察的接线和下面的断言相同（`runBoth`、`costEnv` 交落点、读回同一个落点），输入换成
  // 合法的，账本里要真记下请求。probe 只把上限换成 0.5；enrich 只把次数换成 0；collect 用合法账目续跑、
  // `--budget 3` —— 与坏次数、`--budget 3.0.0` 两条同走续跑，「上限不是数字」那条走新建，那一条与对照差的
  // 不只是那个值。对照没成立是夹具失格（带夹具记号），那条入口的几条具名断言都不判（零请求是每条的一拍，
  // 这一拍没有依据就整条不判）。probe 那份与两条 probe 夹具一样以 `process.cwd()` 起；collect、enrich 的对照与
  // 下面几条坏账、坏上限共用一个当前目录 `observerCwd`（`tmp/budget-gate-observer`），任务数据各在它底下一个子目录。
  // 配置与账本是 `tmp` 下各自的一份，不碰 `tmp` 下共用的记忆与产出（记忆按当前目录找；probe.ts 不写盘）。
  // 这几条原先拿 `tmp` 本身当当前目录 —— 子进程按相对路径碰得到别族放在 `tmp` 下的任何东西（ADR-212）
  const observerCwd = join(tmp, 'budget-gate-observer')
  mkdirSync(observerCwd, { recursive: true })
  // collect 那一跑达标收尾，退 4（ADR-193）；其余入口跑完退 0
  const observed = (label: string, args: string[], cwd: string, log: string, status = 0): boolean => {
    const r = runBoth(label, args, cwd, { status }, costEnv(log))
    if (!r.ok) return false
    const attempts = fetchAttempts(log).length
    if (attempts > 0) { console.log(`    观察器记下 ${attempts} 次请求`); return true }
    failed++
    console.error(`  ✗ ${label}${SELFCHECK_FIXTURE_MARK}：合法输入照常跑完，账本里却一次请求也没记下 —— `
                  + '观察器没接上，这条入口的几条具名断言都要零请求，没有依据，都不判')
    return false
  }
  const budgetStop = (label: string, args: string[], cwd: string, log: string) => {
    const r = runBoth(label, args, cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(log))
    return r.ok ? { ...r, attempts: fetchAttempts(log).length } : undefined
  }
  type Stopped = NonNullable<ReturnType<typeof budgetStop>>
  const refused = (r: Stopped, said: RegExp) => r.status === 2 && said.test(r.stderr) && r.attempts === 0
  const stopDetail = (r: Stopped) =>
    `退出码 ${r.status}、发出的请求 ${r.attempts} 次，stderr 末几行 ${stderrTail(r.stderr)}`
  const tasks = [{ keyword: 'k', dimension: 'category', platform: 'tiktok' }]
  const probeConfig = (name: string, budget: unknown) => {
    const f = join(tmp, name)
    writeFileSync(f, JSON.stringify({ market: 'US', budget_usd: budget, tasks }))
    return f
  }
  // 盘上那个「已经花了多少次」同样是外部输入：null 会让整本账退回零
  const stateOf = (requests: unknown) => JSON.stringify({
    product: 'badledger', market: 'US', target_count: 1, budget_usd: 1, tasks,
    done: [], offsets: {}, ...knownCosts(1_000_000, []), requests, created_at: '', updated_at: '',
  })
  const paidCreator = [{ platform: 'tiktok', handle: 'costgate', nickname: 'Cost gate',
    followers: 10000, post_count: 50, bio: null, bio_links: ['https://example.com'],
    verified: false, profile_url: '', source_keyword: 'k', source_dimension: 'category', fit: '✅' }]
  const ledgerDir = (at: string, requests: unknown) => {
    mkdirSync(at, { recursive: true })
    writeFileSync(join(at, 'task.json'), stateOf(requests))
    writeFileSync(join(at, 'creators.json'), JSON.stringify(paidCreator))
    writeFileSync(join(at, 'creators.raw.json'), JSON.stringify(paidCreator))
  }

  if (observed('probe 合法上限照常试探（请求观察器阳性对照）',
      [S('probe.ts'), '--config', probeConfig('probe-okbudget.json', 0.5)], process.cwd(), join(tmp, 'probe-okbudget.tsv'))) {
    const probeBad = budgetStop('probe 上限写成 "abc"', [S('probe.ts'), '--config', probeConfig('probe-badbudget.json', 'abc')],
                                process.cwd(), join(tmp, 'probe-badbudget.tsv'))
    if (probeBad) named('probe 上限不是数字 → 停下问人', refused(probeBad, /budget_usd/), stopDetail(probeBad))
    // 写了个 null 不等于没写：默认值只给 undefined，null 要被拦下
    const probeNull = budgetStop('probe 上限写成 null', [S('probe.ts'), '--config', probeConfig('probe-nullbudget.json', null)],
                                 process.cwd(), join(tmp, 'probe-nullbudget.tsv'))
    if (probeNull) named('probe 上限是 null → 也停下问人', refused(probeNull, /budget_usd/), stopDetail(probeNull))
  }

  ledgerDir(join(observerCwd, 'collect-ok'), 0)
  if (observed('collect 合法账目、合法 --budget 照常续跑（请求观察器阳性对照）',
      [S('collect.ts'), '--resume', 'collect-ok', '--budget', '3'], observerCwd, join(observerCwd, 'collect-ok.tsv'), 4)) {
    const badCfg = join(tmp, 'collect-badbudget.json')
    writeFileSync(badCfg, JSON.stringify({ product: 'badbudget', market: 'US', target_count: 1, budget_usd: 'abc', tasks }))
    const collectBad = budgetStop('collect 上限写成 "abc"', [S('collect.ts'), '--config', badCfg], observerCwd,
                                  join(tmp, 'collect-badbudget.tsv'))
    if (collectBad) named('collect 上限不是数字 → 停下问人', refused(collectBad, /budget_usd/), stopDetail(collectBad))

    ledgerDir(join(observerCwd, 'badledger-collect'), null)
    const collectLedger = budgetStop('collect 已知空账却将次数写成 null',
      [S('collect.ts'), '--resume', 'badledger-collect'], observerCwd, join(tmp, 'badledger-collect.tsv'))
    if (collectLedger) named('collect 坏次数必须指明费用问题并在实际付费前拒绝',
      refused(collectLedger, /requests|次数/), stopDetail(collectLedger))

    mkdirSync(join(observerCwd, 'okledger'), { recursive: true })
    writeFileSync(join(observerCwd, 'okledger', 'task.json'), stateOf(0))
    // 报的必须是**用户打的那个东西**：`3.0.0` 解析成 NaN，照解析结果印是「null」
    const badArg = budgetStop('collect --budget 写成 3.0.0',
      [S('collect.ts'), '--resume', 'okledger', '--budget', '3.0.0'], observerCwd, join(tmp, 'okledger-budget.tsv'))
    if (badArg) named('collect 设置的总预算不是数字 → 停下问人，报错指名用户打的那个值',
      refused(badArg, /3\.0\.0/), stopDetail(badArg))
  }

  ledgerDir(join(observerCwd, 'enrich-ok'), 0)
  if (observed('enrich 合法账目照常补全（请求观察器阳性对照）',
      [S('enrich.ts'), '--dir', 'enrich-ok'], observerCwd, join(observerCwd, 'enrich-ok.tsv'))) {
    ledgerDir(join(observerCwd, 'badledger-enrich'), null)
    const enrichLedger = budgetStop('enrich 已知空账却将次数写成 null',
      [S('enrich.ts'), '--dir', 'badledger-enrich'], observerCwd, join(tmp, 'badledger-enrich.tsv'))
    if (enrichLedger) named('enrich 坏次数必须指明费用问题并在实际付费前拒绝',
      refused(enrichLedger, /requests|次数/), stopDetail(enrichLedger))
  }
})

// ADR-108：独立进程测试。预期取自原始输入、固定价目及公开输出契约，没有读取生产函数体。
group('cost-input', [], () => {
  const preciseBad = '0.00499999999999999999999999999999999999999'
  for (const entry of ['collect', 'probe']) {
    for (const token of [preciseBad, '9007199254.740992', '1e999', 'null', '"0.005"']) {
      const cwd = join(tmp, `input-${entry}-${token.replace(/[^a-z0-9]/gi, '_')}`)
      mkdirSync(cwd, { recursive: true })
      const cfg = join(cwd, 'config.json'), log = join(cwd, 'attempts.tsv')
      writeFileSync(cfg, `{"product":"input","market":"US","target_count":1,"nested":{"budget_usd":0.005},"budget_usd":${token},"tasks":[{"keyword":"k","dimension":"category","platform":"tiktok"}]}`)
      const result = runBoth(`${entry} 原始金额 ${token}`, [S(`${entry}.ts`), '--config', cfg], cwd,
        { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(log))
      if (result.ok) named('原始非法预算不能被浮点舍入、嵌套字段或默认值救活',
        result.status === 2 && fetchAttempts(log).length === 0 && /budget|预算|金额/i.test(result.stderr),
        `${entry} token=${token}, status=${result.status}, attempts=${fetchAttempts(log).length}`)
      // F3.c／F3.d「配置不合规」那一类（budget_usd 不合法），只管 probe（collect 不在这两条里）。「初始费用不可用」另有夹具。
      // 问题本身认 `budget_usd` 或「预算／金额」—— 区分大小写，不认裸的 budget：类名 BudgetInputError 本身就含 budget，
      // 不区分大小写的话，这半条会被要禁掉的那个类名满足
      if (result.ok && entry === 'probe') {
        const leak = probeInputLeak(result.stderr)
        const problem = /budget_usd|预算|金额/.test(result.stderr)
        named('F3.c：probe 的 budget_usd 不合法以退出码 2 结束时，stderr 不带异常类名与调用栈',
          result.status === 2 && !leak.className && !leak.frames,
          `token=${token}、退出码 ${result.status}、带异常类名=${leak.className}、带栈帧=${leak.frames}，stderr 末几行 ${stderrTail(result.stderr)}`
          + ' —— F3.c：预算不合法是输入问题，内部异常的类名与堆栈都不该出现')
        criterion('F3.c')
        named('F3.d：probe 的 budget_usd 不合法以退出码 2 结束时，stderr 写出配置路径与问题本身',
          result.status === 2 && result.stderr.includes(cfg) && problem,
          `token=${token}、退出码 ${result.status}、写着配置路径=${result.stderr.includes(cfg)}、写着预算问题=${problem}，stderr 末几行 ${stderrTail(result.stderr)}`
          + ' —— F3.d：预算不合法时，stderr 要写出是哪个配置文件、预算哪里不对')
        criterion('F3.d')
      }
    }
  }
  criterion('D13.a')

  for (const entry of ['collect', 'enrich']) {
    for (const token of ['3.0.0', preciseBad, '9007199254.740992', undefined]) {
      const f = costFixture(`cli-${entry}-${String(token)}`, knownCosts(5000, []),
        { budget_usd: 0.005, done: [] }, [costPerson()])
      const result = runBoth(`${entry} CLI 原始金额 ${String(token)}`,
        [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir, '--budget',
          ...(token === undefined ? [] : [token])], f.cwd,
        { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(f.log))
      if (result.ok) named('CLI 非法金额保留原输入，缺操作数不能当成未指定',
        result.status === 2 && fetchAttempts(f.log).length === 0
          && result.stderr.includes(token === undefined ? '--budget' : token)
          && jsonFile(f.task)?.cost_ledger?.limit_micro_usd === 5000,
        `${entry} token=${String(token)}, status=${result.status}, stderr=${result.stderr}`)
    }
  }
  criterion('D13.b')

  for (const token of ['0.005', '9007199254.740991']) {
    const cwd = join(tmp, `precise-${token}`)
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    const cfg = join(cwd, 'config.json'), log = join(cwd, 'attempts.tsv')
    // 嵌套坏值放在根之后；有效根值不能被同名嵌套字段污染。
    writeFileSync(cfg, `{"product":"precise","market":"US","target_count":1,"budget_usd":${token},"nested":{"budget_usd":${preciseBad}},"tasks":[{"keyword":"k","dimension":"category","platform":"tiktok"}]}`)
    const result = runBoth(`collect 精确保存 ${token}`, [S('collect.ts'), '--config', cfg], cwd,
      { status: 4 }, costEnv(log))
    if (!result.ok) continue
    const taskDir = onlyDir(cwd, 'precise')
    if (!taskDir) { named('精确金额的新任务必须留下断点目录', false, '没有唯一的 precise 目录'); continue }
    const task = join(cwd, taskDir, 'task.json')
    const render = runBoth(`render 精确金额 ${token}`, [S('render.ts'), '--dir', taskDir], cwd,
      undefined, costEnv(log, { TIKHUB_API_KEY: undefined }))
    if (render.ok) {
      named('task、meta 与 stdout 保留最大安全微美元和 0.005 的原数值',
        [fileText(task), fileText(join(cwd, taskDir, 'meta.json')), result.stdout]
          .every(text => rootToken(text, 'budget_usd') === token)
          && fileText(join(cwd, taskDir, 'report.html')).includes(`$${token}`),
        `token=${token}, task=${rootToken(fileText(task), 'budget_usd')}, stdout=${rootToken(result.stdout, 'budget_usd')}`)
      criterion('D13.c')
    }
  }

  for (const entry of ['collect', 'probe']) {
    const cwd = join(tmp, `default-${entry}`)
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    const cfg = join(cwd, 'config.json'), log = join(cwd, 'attempts.tsv')
    writeFileSync(cfg, JSON.stringify({ product: 'default', market: 'US', target_count: 1,
      tasks: [{ keyword: 'default', dimension: 'category', platform: 'tiktok' }] }))
    const result = runBoth(`${entry} 缺席预算声明默认与范围`, [S(`${entry}.ts`), '--config', cfg],
      cwd, { status: entry === 'collect' ? 4 : 0 }, costEnv(log))
    if (result.ok) named('只有新输入预算缺席才使用有范围说明的默认值',
      costViewMatches(summaryOf(result.stdout), { budget_usd: entry === 'collect' ? 2 : 0.5,
        cost_scope: entry === 'collect' ? 'task' : 'process', cost_status: 'known' })
        && /默认/.test(result.stderr) && /任务|进程/.test(result.stderr) && fetchAttempts(log).length > 0,
      `${entry}: ${result.stdout}\n${result.stderr}`)
  }
  // 新建任务给了 --budget 就是总上限本身，比默认 $2 小也一样 —— 不与默认取大（ADR-208 复核 B1：只用比默认大的值验分不出「替换」与「取大」）
  {
    const cwd = join(tmp, 'small-budget-collect')
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    const cfg = join(cwd, 'config.json'), log = join(cwd, 'attempts.tsv')
    writeFileSync(cfg, JSON.stringify({ product: 'smallbudget', market: 'US', target_count: 1,
      tasks: [{ keyword: 'small', dimension: 'category', platform: 'tiktok' }] }))
    const result = runBoth('collect 新建任务给了比默认小的 --budget', [S('collect.ts'), '--config', cfg, '--budget', '0.003'],
      cwd, { status: 3, soft: [0, 4] }, costEnv(log))
    if (result.ok) named('新建任务的 --budget 比默认 $2 小时就是总上限，不打默认说明',
      result.status === 3 && costViewMatches(summaryOf(result.stdout), { budget_usd: 0.003, cost_scope: 'task', cost_status: 'known' })
        && !/默认/.test(result.stderr) && fetchAttempts(log).length > 0,
      `${result.stdout}\n${result.stderr}`)
    // D13.u 原文：建出的 task.json 根 budget_usd 为 --budget 所给金额的美元 JSON 数值，费用账总上限为该金额的整数微美元（0.003 → 3000）
    const dir = onlyDir(cwd, 'smallbudget'), task = dir === undefined ? '' : fileText(join(cwd, dir, 'task.json'))
    if (result.ok) named('新建任务给了 --budget 时 task.json 根 budget_usd 与费用账总上限都取该金额',
      rootToken(task, 'budget_usd') === '0.003' && jsonFile(join(cwd, dir ?? '', 'task.json'))?.cost_ledger?.limit_micro_usd === 3000,
      `目录 ${dir}，task.json 根 budget_usd=${rootToken(task, 'budget_usd')}，limit_micro_usd=${jsonFile(join(cwd, dir ?? '', 'task.json'))?.cost_ledger?.limit_micro_usd}`)
    criterion('D13.u')
  }

  // 只给这两个子进程固定时间，保证同配置得到同一目录名。没有修改系统时钟。
  const collision = join(tmp, 'cost-collision')
  mkdirSync(join(collision, 'memory'), { recursive: true })
  const clock = join(collision, 'fixed-time.mjs')
  writeFileSync(clock, `const OriginalDate = Date; globalThis.Date = class extends OriginalDate { constructor(...args) { super(...(args.length ? args : ['2026-01-02T03:04:05.000Z'])); } static now() { return 1767323045000; } };`)
  const cfg = join(collision, 'config.json'), log = join(collision, 'attempts.tsv')
  writeFileSync(cfg, JSON.stringify({ product: 'collision', market: 'US', target_count: 1, budget_usd: 0.001,
    tasks: [{ keyword: 'collision', dimension: 'category', platform: 'tiktok' }] }))
  const extra = costEnv(log, { NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(clock).href)}` })
  const first = runBoth('同目录第一次新建', [S('collect.ts'), '--config', cfg], collision, { status: 3 }, extra)
  if (first.ok) {
    const taskDir = onlyDir(collision, 'collision'), beforeAttempts = fetchAttempts(log).length
    const task = taskDir ? join(collision, taskDir, 'task.json') : ''
    const before = fileText(task)
    const second = runBoth('同目录第二次新建必须拒绝', [S('collect.ts'), '--config', cfg], collision,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, extra)
    if (second.ok) {
      named('再次 config 不能覆盖已有任务、归零账目或重发请求',
        second.status === 2 && before !== '' && fileText(task) === before
          && fetchAttempts(log).length === beforeAttempts && /resume/.test(second.stderr),
        `status=${second.status}, attempts=${beforeAttempts}→${fetchAttempts(log).length}`)
      criterion('D13.d')
    }
  }
  const missingJson = join(tmp, 'cost-no-raw-json')
  mkdirSync(missingJson, { recursive: true })
  const noRaw = join(missingJson, 'no-raw-json.mjs'), noRawConfig = join(missingJson, 'config.json')
  writeFileSync(noRaw, 'JSON.rawJSON = undefined; console.error("[test-json-capability-disabled]");')
  writeFileSync(noRawConfig, '{"product":"nojson","market":"US","target_count":1,"budget_usd":0.005,"tasks":[{"keyword":"k","dimension":"category","platform":"tiktok"}]}')
  const noRawLog = join(missingJson, 'attempts.tsv')
  const noRawRun = runBoth('缺少精确 JSON 写出能力不得降级付费', [S('collect.ts'), '--config', noRawConfig], missingJson,
    { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(noRawLog, {
      NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(noRaw).href)}`,
    }))
  if (noRawRun.ok) named('精确 JSON 能力缺失确实被注入，且没有浮点降级或真实请求',
    noRawRun.status === 2 && noRawRun.stderr.includes('[test-json-capability-disabled]')
      && fetchAttempts(noRawLog).length === 0 && /JSON|精确/.test(noRawRun.stderr),
    `status=${noRawRun.status}, attempts=${fetchAttempts(noRawLog).length}`)
  // F3.c／F3.d「初始费用不可用」那一类：同一份注入（运行时没有精确 JSON 写出能力），换 probe 跑。
  // 问题本身沿用上面那条对同一情形的判据（/JSON|精确/，区分大小写 —— 注入标记那行是小写的 json，不会顺带满足）
  const noRawProbeCfg = join(missingJson, 'probe.json')
  writeFileSync(noRawProbeCfg, '{"market":"US","budget_usd":0.5,"tasks":[{"keyword":"k","dimension":"category","platform":"tiktok"}]}')
  const noRawProbe = runBoth('probe 缺少精确 JSON 写出能力', [S('probe.ts'), '--config', noRawProbeCfg], missingJson,
    { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(join(missingJson, 'probe-attempts.tsv'), {
      NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(noRaw).href)}`,
    }))
  if (noRawProbe.ok) {
    const leak = probeInputLeak(noRawProbe.stderr)
    const problem = /JSON|精确/.test(noRawProbe.stderr.split('\n')
      .filter(l => !l.startsWith('[fake-fetch]') && !l.includes('[test-json-capability-disabled]'))
      .join('\n').split(noRawProbeCfg).join(''))
    const injected = noRawProbe.stderr.includes('[test-json-capability-disabled]')
    named('F3.c：probe 的初始费用不可用以退出码 2 结束时，stderr 不带异常类名与调用栈',
      noRawProbe.status === 2 && injected && !leak.className && !leak.frames,
      `退出码 ${noRawProbe.status}、注入生效=${injected}、带异常类名=${leak.className}、带栈帧=${leak.frames}，stderr 末几行 ${stderrTail(noRawProbe.stderr)}`
      + ' —— F3.c：初始费用不可用是输入问题，内部异常的类名与堆栈都不该出现')
    criterion('F3.c')
    named('F3.d：probe 的初始费用不可用以退出码 2 结束时，stderr 写出配置路径与问题本身',
      noRawProbe.status === 2 && injected && noRawProbe.stderr.includes(noRawProbeCfg) && problem,
      `退出码 ${noRawProbe.status}、注入生效=${injected}、写着配置路径=${noRawProbe.stderr.includes(noRawProbeCfg)}、写着问题=${problem}，stderr 末几行 ${stderrTail(noRawProbe.stderr)}`
      + ' —— F3.d：初始费用不可用时，stderr 要写出是哪个配置文件、出了什么问题')
    criterion('F3.d')
  }
})

group('cost-local', [], () => {
  const pending = { endpoint: TT_PROFILE, price_version: COST_VERSION, unit_micro_usd: 1000, attempt_id: 3 }
  const badPrice = knownCosts(1_000_000, [costEntry(TT_SEARCH, 1001, 1)])
  const unknownVersion = knownCosts(1_000_000, [costEntry(TT_SEARCH, 1000, 1)])
  unknownVersion.cost_ledger.entries[0].price_version = 'unknown-version'
  const cases: { name: string; costs: Record<string, unknown>; status: string }[] = [
    { name: 'unknown-zero', costs: { requests: 0 }, status: 'unknown-history' },
    { name: 'unknown-positive', costs: { requests: 7 }, status: 'unknown-history' },
    { name: 'unknown-invalid-count', costs: { requests: null }, status: 'unknown-history' },
    { name: 'invalid-price', costs: badPrice, status: 'invalid-ledger' },
    { name: 'unknown-version', costs: unknownVersion, status: 'unavailable-evidence' },
    { name: 'pending', costs: knownCosts(1_000_000,
      [costEntry(TT_SEARCH, 1000, 1), costEntry(IG_REELS, 2000, 0, 1)], pending), status: 'known' },
  ]
  for (const scenario of cases) for (const entry of ['collect', 'enrich', 'render']) {
    // requests=0 的未知 collect/render 最小交点由独立需求测试进程认领；这里保留其余矩阵。
    if (scenario.name === 'unknown-zero' && entry !== 'enrich') continue
    const people = entry === 'enrich'
      ? [costPerson('tiktok', 'cached'), costPerson('instagram', 'private', { is_private: true })]
      : [costPerson()]
    const f = costFixture(`local-${scenario.name}-${entry}`, scenario.costs, {}, people)
    if (entry === 'enrich') writeFileSync(join(f.taskDir, 'enrichment.json'), JSON.stringify({
      version: 1, updated_at: '2026-01-01T00:00:00.000Z', accounts: {
        'tiktok:cached': { platform: 'tiktok', handle: 'cached', followers: 10000, following: 100,
          sample: { status: 'measured', value: Array.from({ length: 6 }, (_, i) => ({
            id: `cached-${i}`, views: 1000 + i, likes: 20, comments: 1,
            published_at: `2026-01-0${i + 1}T00:00:00.000Z`, is_pinned: false })),
          source: { kind: 'public_api', provider: 'tikhub', endpoint: TT_POSTS },
          observed_at: '2026-01-07T00:00:00.000Z', sample_size: 6, basis: 'cached six posts' } },
      },
    }))
    const before = jsonFile(f.task)
    const result = runBoth(`${entry} 本地处理 ${scenario.name}`,
      [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir], f.cwd,
      { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(f.log, { TIKHUB_API_KEY: undefined }))
    if (!result.ok) continue
    const after = jsonFile(f.task)
    named('历史费用不可用和恢复 pending 不阻止三个本地入口，缺 key 仍零请求',
      result.status === 0 && fetchAttempts(f.log).length === 0,
      `${entry}/${scenario.name}: status=${result.status}, attempts=${JSON.stringify(fetchAttempts(f.log))}`)
    named('本地保存不新建、修复或结算原费用记录',
      after !== undefined && ['cost_ledger', 'requests', 'budget_usd'].every(key =>
        Object.hasOwn(before, key) === Object.hasOwn(after, key)
          && JSON.stringify(before[key]) === JSON.stringify(after[key])),
      `${entry}/${scenario.name}: before=${JSON.stringify(scenario.costs)}, after=${JSON.stringify(after?.cost_ledger)}`)
    const view = entry === 'render' ? jsonFile(join(f.taskDir, 'meta.json')) : summaryOf(result.stdout)
    const expected = scenario.status === 'known'
      ? { cost_status: 'known', requests: 2, cost_estimate_usd: 0.004, cost_http_200_usd: 0.001,
          cost_unknown_result_usd: 0.002, cost_pending_usd: 0.001, cost_price_versions: [COST_VERSION], cost_scope: 'task' }
      : { cost_status: scenario.status, requests: scenario.costs.requests, cost_estimate_usd: null,
          budget_usd: 1, cost_scope: null, cost_http_200_usd: null,
          cost_unknown_result_usd: null, cost_pending_usd: null, cost_price_versions: [] }
    named('本地费用输出区分未知、损坏、未知版本和三种已知金额',
      costViewMatches(view, expected) && (scenario.status === 'known'
        ? view.cost_problems.length === 0 : view.cost_problems.length > 0),
      `${entry}/${scenario.name}: ${JSON.stringify(view)}`)
    if (entry === 'enrich') {
      const accounts = jsonFile(join(f.taskDir, 'enrichment.json'))?.accounts
      named('离线 enrich 真正完成缓存重算和私密账号记录',
        accounts?.['tiktok:cached']?.metrics?.median_views?.status === 'measured'
          && accounts?.['instagram:private']?.sample?.status === 'unavailable'
          && accounts?.['instagram:private']?.sample?.reason === 'private_account',
        JSON.stringify(accounts))
    }
    if (entry === 'render') {
      const html = fileText(join(f.taskDir, 'report.html'))
      named('HTML 的未知金额没有伪造零费用，已知保守留存与未结额分别可见',
        html !== '' && (scenario.status === 'known'
          ? html.includes('$0.004') && html.includes('$0.002') && html.includes('$0.001')
            && /结果不明|保守/.test(html) && /未结|预留/.test(html)
          : !/\$null|\$0(?:\.0+)?(?=[\s<／/])|已用[^<\n]*0%/.test(html)
            && /无从确认|未知|不可用|损坏|invalid-ledger|unavailable-evidence/.test(html)),
        `${scenario.name}: report length=${html.length}`)
    }
  }
  criterion('D13.f', 'D13.g', 'D13.h', 'D13.r')

  // 即使旧根预算本身非法，纯本地写回也不能先 JSON.parse 再把它舍入或变成 null。
  for (const entry of ['collect', 'enrich']) for (const token of [
    '0.00499999999999999999999999999999999999999', '1e999', 'null', '"old-budget"', undefined,
  ]) {
    const f = costFixture(`raw-${entry}-${String(token)}`, { requests: 0 })
    const before = fileText(f.task).replace('"budget_usd":1,', token === undefined ? '' : `"budget_usd":${token},`)
    writeFileSync(f.task, before)
    const result = runBoth(`${entry} 原样保留历史预算 ${String(token)}`,
      [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir], f.cwd,
      { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(f.log, { TIKHUB_API_KEY: undefined }))
    if (result.ok) named('未知费用本地写回保留原预算 token，缺席不制造字段',
      result.status === 0 && fetchAttempts(f.log).length === 0
        && rootToken(fileText(f.task), 'budget_usd') === token
        && !Object.hasOwn(jsonFile(f.task) ?? {}, 'cost_ledger'),
      `${entry}/${String(token)}: status=${result.status}, saved=${rootToken(fileText(f.task), 'budget_usd')}`)
  }
  // 根预算类型非法也不是丢弃原始数字的理由；容器里的数字必须直接取 source token。
  for (const entry of ['collect', 'enrich']) for (const [shape, raw, keys] of [
    ['object', '{"overflow":1e400,"integer":9007199254740993,"fraction":0.99999999999999999}', ['overflow', 'integer', 'fraction']],
    ['array', '[1e400,9007199254740993,0.99999999999999999]', ['0', '1', '2']],
  ] as const) {
    const f = costFixture(`raw-${entry}-${shape}`, { requests: 0 })
    writeFileSync(f.task, fileText(f.task).replace('"budget_usd":1,', `"budget_usd":${raw},`))
    const result = runBoth(`${entry} 原样保留非法${shape}预算中的数字`,
      [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir], f.cwd,
      { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(f.log, { TIKHUB_API_KEY: undefined }))
    if (!result.ok) continue
    const after = jsonFile(f.task), saved = fileText(f.task)
    const tokens = keys.map(key => rootToken(saved, key, ['budget_usd']))
    named('非法对象或数组预算的零请求写回保留内部原数字，不新造费用账',
      result.status === 0 && fetchAttempts(f.log).length === 0 && after !== undefined
        && after.requests === 0 && !Object.hasOwn(after, 'cost_ledger')
        && JSON.stringify(tokens) === JSON.stringify(['1e400', '9007199254740993', '0.99999999999999999']),
      `${entry}/${shape}: status=${result.status}, saved tokens=${JSON.stringify(tokens)}`)
  }
  criterion('D13.i')
})

group('cost-resume', [], () => {
  // IG 的一页历史也会被页数上限挡住，不能单独证明 done 生效。再放一个只抓过
  // 一页的已完成 TT：它尚未达四页上限、目标也未达标，只有 done 应让它退出调度。
  // 历史共占 0.003，剩余 0.001 只够未完成 TT 搜一次；按任务下标区分两条 TT 的痕迹。
  const skipped = costFixture('done-skipped', knownCosts(4000, [
    costEntry(IG_REELS, 2000, 1), costEntry(TT_SEARCH, 1000, 1),
  ]), {
    budget_usd: 0.004, tasks: [
      { keyword: 'already-done', dimension: 'scene', platform: 'instagram' },
      { keyword: 'already-done-tt', dimension: 'scene', platform: 'tiktok' },
      { keyword: 'still-pending', dimension: 'category', platform: 'tiktok' },
    ], done: [0, 1], offsets: { 0: 5, 1: 5 }, pages: { 0: 1, 1: 1 },
    answered: { 0: 1, 1: 1 }, found: { 0: 2, 1: 3 },
  })
  const skippedRun = runBoth('续跑跳过 done 中的任务', [S('collect.ts'), '--resume', skipped.taskDir], skipped.cwd,
    { status: 3 }, costEnv(skipped.log))
  if (skippedRun.ok) {
    const state = jsonFile(skipped.task)
    named('续跑已完成 IG 不重搜，未完成 TT 确实发出请求',
      JSON.stringify(fetchAttempts(skipped.log)) === JSON.stringify([`200\t${TT_SEARCH}`])
        && state?.done?.includes(0) && state?.done?.includes(1)
        && state?.answered?.[0] === 1 && state?.answered?.[1] === 1 && state?.answered?.[2] === 1
        && state?.requests === 3,
      `attempts=${JSON.stringify(fetchAttempts(skipped.log))}, task=${JSON.stringify(state)}`)
    // 期望出自 D6.n 原文「done 数组中的索引被跳过」：跳过就是不再经手，不会被再记一次完成。
    named('续跑不把 done 里已有的任务再记一遍',
      Array.isArray(state?.done) && new Set(state.done).size === state.done.length,
      `盘上 done=${JSON.stringify(state?.done)} —— 同一个下标出现两次，说明已完成的任务又被调度了一遍`)
    criterion('D6.n')
  }
  const bad = knownCosts(5000, [costEntry(TT_SEARCH, 1001, 1)])
  const missingVersion = knownCosts(5000, [costEntry(TT_SEARCH, 1000, 1)])
  missingVersion.cost_ledger.entries[0].price_version = 'unverified'
  const pending = knownCosts(5000, [], {
    endpoint: TT_SEARCH, price_version: COST_VERSION, unit_micro_usd: 1000, attempt_id: 1,
  })
  for (const entry of ['collect', 'enrich']) for (const [kind, costs] of [
    ['missing', { requests: 0 }], ['bad-price', bad], ['unknown-version', missingVersion], ['pending', pending],
  ] as const) for (const change of [false, true]) {
    if (entry === 'collect' && kind === 'missing' && !change) continue
    const f = costFixture(`blocked-${entry}-${kind}-${change}`, costs,
      { budget_usd: 0.005, done: [], offsets: {}, pages: {}, answered: {}, found: {} }, [costPerson()])
    const before = jsonFile(f.task)
    const result = runBoth(`${entry} ${kind} ${change ? '不能借改额恢复' : '首次付费拒绝'}`,
      [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir,
        ...(change ? ['--budget', '0.006'] : [])], f.cwd,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(f.log))
    if (result.ok) {
      const after = jsonFile(f.task)
      named('历史未知、坏价、未知版本和恢复 pending 都在付费前拒绝，改额不能洗白',
        result.status === 2 && fetchAttempts(f.log).length === 0 && after !== undefined
          && ['cost_ledger', 'budget_usd', 'requests', 'done', 'pages', 'answered', 'found'].every(key =>
            JSON.stringify(after[key]) === JSON.stringify(before[key]))
          && /费用|预算|pending|价目|未结/.test(result.stderr),
        `${entry}/${kind}/${change}: status=${result.status}, attempts=${JSON.stringify(fetchAttempts(f.log))}`)
    }
  }
  criterion('D13.e')

  const history = [costEntry(TT_PROFILE, 1000, 1), costEntry(IG_REELS, 2000, 0, 1)]
  for (const entry of ['collect', 'enrich']) {
    const f = costFixture(`conflict-${entry}`, knownCosts(5000, structuredClone(history)),
      { budget_usd: 0.007, done: [], offsets: {}, pages: {}, answered: {}, found: {} },
      Array.from({ length: 4 }, (_, i) => costPerson('tiktok', `resume_${i}`)))
    const before = jsonFile(f.task)
    const denied = runBoth(`${entry} 根预算冲突禁止付费`,
      [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir], f.cwd,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(f.log))
    if (!denied.ok) continue
    named('根预算冲突不静默选择一份，也不发出新请求',
      denied.status === 2 && fetchAttempts(f.log).length === 0
        && jsonFile(f.task)?.budget_usd === before.budget_usd
        && JSON.stringify(jsonFile(f.task)?.cost_ledger) === JSON.stringify(before.cost_ledger),
      `${entry}: status=${denied.status}, attempts=${fetchAttempts(f.log).length}`)
    const rendered = runBoth(`${entry} 冲突仍可离线导出`, [S('render.ts'), '--dir', f.taskDir], f.cwd,
      undefined, costEnv(f.log, { TIKHUB_API_KEY: undefined }))
    if (rendered.ok) {
      const view = jsonFile(join(f.taskDir, 'meta.json'))
      named('根预算冲突整体 invalid-ledger，金额与 scope 全 null 且保留合法次数',
        costViewMatches(view, { cost_status: 'invalid-ledger', requests: 2, cost_scope: null,
          cost_price_versions: [], ...Object.fromEntries(moneyFields.map(k => [k, null])) })
          && view.cost_problems.some((p: any) => p.path === 'budget_usd' && p.reason.length > 0),
        `${entry}: ${JSON.stringify(view)}`)
    }
    // 在真正 fetch 的观察点读取磁盘，证实改额先保存了两份一致上限。
    const observer = join(f.cwd, 'observe-saved-limit.mjs'), snapshots = join(f.cwd, 'at-fetch.jsonl')
    writeFileSync(observer, `import { readFileSync, appendFileSync } from 'node:fs'; const previous = globalThis.fetch; globalThis.fetch = async (...args) => { appendFileSync(${JSON.stringify(snapshots)}, readFileSync(${JSON.stringify(f.task)}, 'utf8').replace(/\\n/g, '') + '\\n'); return previous(...args); };`)
    const changed = runBoth(`${entry} 显式设置总额修正冲突`,
      [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir, '--budget', '0.006'], f.cwd,
      { status: 3, soft: [0, 1, 2, 4, 5, 6, 7] }, costEnv(f.log, {
        NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(observer).href)}`,
      }))
    if (!changed.ok) continue
    const after = jsonFile(f.task), atFetch = fileText(snapshots).split('\n').filter(Boolean).map(summaryOf)
    named('显式预算替换总上限，保存一致后才请求，历史混价费用保持连续',
      changed.status === 3 && fetchAttempts(f.log).length === 3 && atFetch.length === 3
        && atFetch.every(s => s.budget_usd === 0.006 && s.cost_ledger?.limit_micro_usd === 6000)
        && after?.budget_usd === 0.006 && after?.cost_ledger?.limit_micro_usd === 6000
        && after?.requests === 5 && after?.cost_ledger?.next_attempt_id === 6
        && history.every(old => after.cost_ledger.entries.some((e: any) =>
          JSON.stringify(e) === JSON.stringify(old)))
        && costViewMatches(summaryOf(changed.stdout), { requests: 5, cost_estimate_usd: 0.006,
          cost_http_200_usd: 0.004, cost_unknown_result_usd: 0.002, cost_pending_usd: 0,
          budget_usd: 0.006, cost_status: 'known', cost_scope: 'task' }),
      `${entry}: status=${changed.status}, attempts=${fetchAttempts(f.log).length}, summary=${changed.stdout}`)
    // D13.x：剩下的钱不够付下一次请求、停下时，两个入口在 stderr 末尾打同一套三行（措辞由需求方 2026-11-15 选定，ADR-213）。
    // 第一行的金额与 stdout 汇总同源；第二行说存了多少（collect 说名单里几位，enrich 说查好几个账号、共几个）；
    // 第三行是照抄就能续跑的命令，必须带 --budget —— 光续跑会立刻再撞一次 3。
    const tail = changed.stderr.trimEnd().split('\n').slice(-3), told = summaryOf(changed.stdout)
    named('钱不够付下一次请求停下：stderr 末尾三行说花了多少、存好了多少、带 --budget 的续跑命令',
      changed.status === 3 && tail[0] === '⛔ 剩下的钱不够付下一次请求了（最多已花 $0.006 / 上限 $0.006），已停下。'
        && tail[1] === (entry === 'collect'
          ? `✅ 进度已存好：已找到 ${told?.collected} 位达人，已经拿到的搜索结果和已补完资料的达人下次不会再花钱重抓。`
          : `✅ 进度已存好：已查好 ${told?.accounts_selected} 个达人账号的数据（共 4 个要查），已经拿到的下次不会再花钱重抓。`)
        && tail[2] === `👉 想继续：把命令里的 <新总上限> 换成新的总上限（美元数字）再跑：npm run ${entry} -- ${entry === 'collect' ? '--resume' : '--dir'} ${f.taskDir} --budget <新总上限>`,
      `${entry}: ${tail.join(' | ')}`)
  }

  // D13.x 的数取自夹具、不取自同一跑的输出（上面那条是对着汇总 JSON 比的，夹具里几个数又恰好相等，分不出取错了数）：
  // collect 累加器 4 人、其中 1 人在记忆里标了已联系，名单 3 人；enrich 4 个账号里 1 个已有缓存样本，额度只够再查 1 个，
  // 已查好 2 个、本跑新查 1 个；带 --refresh 时缓存的也重查，说的是这次刷新了几个、续跑命令带上 --refresh。
  {
    const contacted = (h: string) => ({ platform: 'tiktok', handle: h, nickname: h, followers: 10000, first_seen: '2026-01-01',
      recommendations: [], contacted: true, replied: false, blocked: false, note: 'operator marked' })
    // 目录名带空格和单引号：续跑命令里的目录得是 shell 的一个参数，照抄才续得上（#498 上 CodeRabbit 第一轮）
    const lc = costFixture("stop lines collect's", knownCosts(0, []),
      { budget_usd: 0, done: [], offsets: {}, pages: {}, answered: {}, found: {} },
      Array.from({ length: 4 }, (_, i) => costPerson('tiktok', `stop_${i}`)))
    writeFileSync(join(lc.cwd, 'memory', 'creators.json'),
      JSON.stringify({ version: 1, updated_at: '2026-01-01', creators: { 'tiktok:stop_0': contacted('stop_0') } }))
    const cr = runBoth('collect 钱不够付第一次请求就停下（记忆里有一人已联系）', [S('collect.ts'), '--resume', lc.taskDir], lc.cwd,
      { status: 3, soft: [0, 1, 2, 4, 5, 6, 7] }, costEnv(lc.log))
    if (cr.ok) named('钱不够付下一次请求停下：collect 第二行报名单人数（已联系的不算），不是累加器人数',
      cr.status === 3 && fetchAttempts(lc.log).length === 0
        && cr.stderr.trimEnd().split('\n').slice(-2)[0] === '✅ 进度已存好：已找到 3 位达人，已经拿到的搜索结果和已补完资料的达人下次不会再花钱重抓。',
      cr.stderr.trimEnd().split('\n').slice(-3).join(' | '))
    if (cr.ok) {
      const cmd = cr.stderr.trimEnd().split('\n').at(-1)!.replace(/^👉 想继续：[^：]*：/, '')
      const argv = cmd.startsWith('npm run collect -- --resume ')
        // 照用户会做的那样先把 <新总上限> 换成一个数（尖括号在 shell 里是重定向），再交给 shell 拆参数
        ? spawnSync('sh', ['-c', `printf '%s\\n' ${cmd.slice('npm run collect -- --resume '.length).replace('<新总上限>', '3')}`], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)
        : []
      named('钱不够付下一次请求停下：续跑命令里带空格、单引号的目录照抄进 shell 还是同一个目录',
        argv.length === 3 && argv[0] === lc.taskDir && argv[1] === '--budget' && argv[2] === '3', cmd)
    }
    const cachedAccount = {
      'tiktok:stop_0': { platform: 'tiktok', handle: 'stop_0', followers: 10000, following: 100,
        sample: { status: 'measured', value: Array.from({ length: 6 }, (_, i) => ({
          id: `stop-${i}`, views: 1000 + i, likes: 20, comments: 1,
          published_at: `2026-01-0${i + 1}T00:00:00.000Z`, is_pinned: false })),
        source: { kind: 'public_api', provider: 'tikhub', endpoint: TT_POSTS },
        observed_at: '2026-01-07T00:00:00.000Z', sample_size: 6, basis: 'cached six posts' } },
      // 没有样本的旧条目：续跑照样会查它，不能算进「已查好」（#498 上 CodeRabbit 第一轮）
      'tiktok:stop_2': { platform: 'tiktok', handle: 'stop_2', followers: 10000, following: 100 },
    }
    for (const refresh of [false, true]) {
      const le = costFixture(`stop-lines-enrich-${refresh}`, knownCosts(1000, []), { budget_usd: 0.001 },
        Array.from({ length: 4 }, (_, i) => costPerson('tiktok', `stop_${i}`)))
      writeFileSync(join(le.taskDir, 'enrichment.json'),
        JSON.stringify({ version: 1, updated_at: '2026-01-01T00:00:00.000Z', accounts: cachedAccount }))
      const er = runBoth(`enrich 钱只够再查一个就停下${refresh ? '（--refresh）' : ''}`,
        [S('enrich.ts'), '--dir', le.taskDir, ...(refresh ? ['--refresh'] : [])], le.cwd,
        { status: 3, soft: [0, 1, 2, 4, 5, 6, 7] }, costEnv(le.log))
      if (!er.ok) continue
      const tail = er.stderr.trimEnd().split('\n').slice(-2)
      named('钱不够付下一次请求停下：enrich 第二行分清已查好与这次新查，--refresh 时照实说并在命令里带上它',
        er.status === 3 && fetchAttempts(le.log).length === 1
          && tail[0] === (refresh
            ? '✅ 进度已存好：这次刷新了 1 个达人账号的数据（共 4 个要刷新），刷新接不上上次的进度，再刷会从头重查。'
            : '✅ 进度已存好：已查好 2 个达人账号的数据（共 4 个要查），已经拿到的下次不会再花钱重抓。')
          && tail[1] === `👉 想继续：把命令里的 <新总上限> 换成新的总上限（美元数字）再跑：npm run enrich -- --dir ${le.taskDir}${refresh ? ' --refresh' : ''} --budget <新总上限>`,
        `refresh=${refresh}: ${tail.join(' | ')}`)
    }
  }
  criterion('D13.j', 'D13.k', 'D6.o', 'D13.x')

  for (const entry of ['collect', 'enrich']) for (const limit of ['0.003', '0.002']) {
    const f = costFixture(`lower-${entry}-${limit}`, knownCosts(5000, structuredClone(history)),
      { budget_usd: 0.005, done: [] }, [costPerson()])
    const before = jsonFile(f.task)
    const wanted = limit === '0.003' ? 3 : 2
    const result = runBoth(`${entry} 降额 ${limit}`,
      [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir, '--budget', limit], f.cwd,
      { status: wanted, soft: [0, 1, 2, 3, 4, 5, 6, 7].filter(n => n !== wanted) }, costEnv(f.log))
    if (result.ok) {
      const after = jsonFile(f.task)
      named('总上限可降到占用，低于占用拒绝且不写半份上限',
        result.status === wanted && fetchAttempts(f.log).length === 0 && after?.requests === 2
          && after?.budget_usd === (limit === '0.003' ? 0.003 : before.budget_usd)
          && after?.cost_ledger?.limit_micro_usd === (limit === '0.003' ? 3000 : 5000)
          && after?.cost_ledger?.next_attempt_id === before.cost_ledger.next_attempt_id
          && JSON.stringify(after?.cost_ledger?.entries) === JSON.stringify(history),
        `${entry}/${limit}: status=${result.status}, task=${JSON.stringify(after)}`)
    }
  }
  const reminders = costFixture('restored-thresholds', knownCosts(10000, [costEntry(TT_PROFILE, 1000, 8)]),
    { budget_usd: 0.01, done: [], offsets: {}, pages: {}, answered: {}, found: {} })
  const reminded = runBoth('恢复已过两条提醒线的费用账', [S('collect.ts'), '--resume', reminders.taskDir],
    reminders.cwd, { status: 3 }, costEnv(reminders.log))
  if (reminded.ok) named('恢复已过80%的任务在首个成功预留后提醒两次，后续预留不重复提醒',
    warnLines(reminded.stderr) === 2 && fetchAttempts(reminders.log).length === 2
      && summaryOf(reminded.stdout).cost_estimate_usd === 0.01,
    `提醒=${warnLines(reminded.stderr)}, attempts=${fetchAttempts(reminders.log).length}, stderr=${reminded.stderr}`)
})

group('cost-http', [], () => {
  for (const fault of ['bad-json-200', 'bad-body-201', 'bad-body-204', 'bad-body-429', 'bad-body-500', 'no-http-status']) {
    const cwd = join(tmp, `http-${fault}`)
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    const cfg = join(cwd, 'config.json'), log = join(cwd, 'attempts.tsv')
    writeFileSync(cfg, JSON.stringify({ product: 'http', market: 'US', target_count: 9999, budget_usd: 0.001,
      tasks: [{ keyword: 'http', dimension: 'category', platform: 'tiktok' }] }))
    // 不额外定义供应商重试策略。若既有策略重试，下一次为200且恰好占满额度。
    // 费用 oracle 只读真正发出的响应序列：非200为零、200/无状态各保留1000。
    const result = runBoth(`collect HTTP 结算 ${fault}`, [S('collect.ts'), '--config', cfg], cwd,
      { status: 1, soft: [0, 2, 3, 4, 5, 6, 7] }, costEnv(log, {
        FAKE_FETCH_FAULT_PATH: TT_SEARCH, FAKE_FETCH_FAULT: fault,
      }))
    if (!result.ok) continue
    const taskDir = onlyDir(cwd, 'http'), task = taskDir ? jsonFile(join(cwd, taskDir, 'task.json')) : undefined
    const rows = fetchAttempts(log)
    const unknown = fault === 'no-http-status'
    const firstStatus = unknown ? 'NO_HTTP_STATUS' : fault === 'bad-json-200' ? '200' : fault.slice('bad-body-'.length)
    const http200 = rows.filter(row => row === `200\t${TT_SEARCH}`).length
    const retained = http200 + (unknown ? 1 : 0)
    named('HTTP 故障确实发生在指定搜索端点，退款重试各自独立预检',
      rows[0] === `${firstStatus}\t${TT_SEARCH}` && rows.length >= 1 && rows.length <= 2
        && rows.slice(1).every(row => row === `200\t${TT_SEARCH}`) && retained <= 1
        && (rows.length === 2 ? result.status === 3 : result.status === 1),
      `${fault}: status=${result.status}, attempts=${JSON.stringify(rows)}`)
    const view = summaryOf(result.stdout)
    named('HTTP 200 坏正文仍留存，非 200 坏正文撤销，无状态单列保守占用并保存',
      task !== undefined && costViewMatches(view, {
        requests: retained, budget_usd: 0.001, cost_estimate_usd: retained * 0.001,
        cost_http_200_usd: http200 * 0.001, cost_unknown_result_usd: unknown ? 0.001 : 0,
        cost_pending_usd: 0, cost_status: 'known', cost_scope: 'task', cost_price_versions: retained ? [COST_VERSION] : [],
      }) && task.requests === view.requests && !Object.hasOwn(task.cost_ledger ?? {}, 'pending')
        && task.cost_ledger?.entries?.reduce((sum: number, e: any) => sum
          + (e.http_200_count + e.unknown_result_count) * e.unit_micro_usd, 0) === retained * 1000
        && (retained === 0 ? task.answered?.[0] === 'none_yet' && task.found?.[0] === 'none_yet'
          : task.answered?.[0] === 1 && (rows.length === 2 || task.found?.[0] === null)),
      `${fault}: summary=${result.stdout}, task=${JSON.stringify(task)}`)
  }
  criterion('D13.m', 'D13.n', 'D13.o', 'D6.s')

  // IG profile 无关键词；第一次500退款后 v2 正常返回，只保留 v2 的 0.001。
  const profile = costFixture('profile-fallback', knownCosts(1000, []), { budget_usd: 0.001 },
    [costPerson('instagram', 'profile-fallback', { bio: undefined, bio_links: [], fit: undefined })])
  const profileRun = runBoth('collect IG profile 一次故障后换 v2',
    [S('collect.ts'), '--resume', profile.taskDir], profile.cwd, undefined, costEnv(profile.log, {
      FAKE_FETCH_FAULT_PATH: IG_PROFILE, FAKE_FETCH_FAULT: 'bad-body-500',
    }))
  if (profileRun.ok) named('profile fallback 两次实际端点分别计价，非 200 不占后续额度',
    JSON.stringify(fetchAttempts(profile.log)) === JSON.stringify([`500\t${IG_PROFILE}`, `200\t${IG_PROFILE_V2}`])
      && costViewMatches(summaryOf(profileRun.stdout), { requests: 1, cost_estimate_usd: 0.001,
        cost_http_200_usd: 0.001, cost_unknown_result_usd: 0, cost_pending_usd: 0 }),
    `attempts=${JSON.stringify(fetchAttempts(profile.log))}, summary=${profileRun.stdout}`)

  // probe 普通错误仍输出部分结果；费用不足也保留既有成功结果，退出 3、stopped 为 budget（ADR-193）。
  const probeCwd = join(tmp, 'cost-probe')
  mkdirSync(probeCwd, { recursive: true })
  const probeCfg = join(probeCwd, 'config.json'), probeLog = join(probeCwd, 'attempts.tsv')
  writeFileSync(probeCfg, JSON.stringify({ market: 'US', budget_usd: 0.003, tasks: [
    { keyword: 'first', dimension: 'category', platform: 'instagram' },
    { keyword: 'second', dimension: 'scene', platform: 'instagram' },
  ] }))
  const probe = runBoth('probe 余额不够下一次仍输出部分结果', [S('probe.ts'), '--config', probeCfg], probeCwd,
    { status: 3, soft: [0, 1, 2, 5] }, costEnv(probeLog))
  if (probe.ok) named('probe 预算不足退出3、stopped 为 budget，且保留一次 IG 成果，不把三分之二说成100%',
    probe.status === 3 && summaryOf(probe.stdout).stopped === 'budget' && JSON.stringify(fetchAttempts(probeLog)) === JSON.stringify([`200\t${IG_REELS}`])
      && costViewMatches(summaryOf(probe.stdout), { cost_status: 'known', cost_scope: 'process',
        requests: 1, budget_usd: 0.003, cost_estimate_usd: 0.002, cost_http_200_usd: 0.002,
        cost_unknown_result_usd: 0, cost_pending_usd: 0 })
      && summaryOf(probe.stdout).results?.some((r: any) => r.keyword === 'first' && !r.error)
      && !/已用[^\n]*100%/.test(probe.stderr),
    `status=${probe.status}, stdout=${probe.stdout}, stderr=${probe.stderr}`)

  // 直接分页探针的当前目录是只归它们的空目录：原先是 `tmp` 本身，子进程按相对路径碰得到别族放在
  // `tmp` 下的任何东西（ADR-212）
  const directCwd = join(tmp, 'cost-direct')
  mkdirSync(directCwd, { recursive: true })
  for (const fault of ['bad-json-200', 'bad-body-201', 'bad-body-204', 'bad-body-429', 'bad-body-500', 'no-http-status']) {
    const log = join(tmp, `direct-${fault}.tsv`)
    const direct = runBoth(`直接探针错误 ${fault}`, [S('probe-ig-paging.ts'), '--keyword', 'cost-fault'], directCwd,
      { status: 1, soft: [0, 2, 3, 4, 5, 6, 7] }, costEnv(log, { FAKE_FETCH_FAULT_PATH: IG_REELS, FAKE_FETCH_FAULT: fault }))
    if (direct.ok) named('直接分页探针非 200、坏正文与无状态均中止且不输出成功 JSON',
      direct.status === 1 && fetchAttempts(log).length === 1 && direct.stdout.trim() === '',
      `${fault}: status=${direct.status}, attempts=${JSON.stringify(fetchAttempts(log))}, stdout=${direct.stdout}`)
  }
  const directLog = join(tmp, 'direct-known.tsv')
  const direct = runBoth('直接探针已知费用出口', [S('probe-ig-paging.ts'), '--keyword', 'cost-known'], directCwd,
    undefined, costEnv(directLog))
  if (direct.ok) named('直接探针固定进程上限1，一次 Reels 的费用为0.002',
    costViewMatches(summaryOf(direct.stdout), { requests: 1, cost_estimate_usd: 0.002, budget_usd: 1,
      cost_http_200_usd: 0.002, cost_unknown_result_usd: 0, cost_pending_usd: 0,
      cost_status: 'known', cost_scope: 'process', cost_price_versions: [COST_VERSION] })
      && JSON.stringify(fetchAttempts(directLog)) === JSON.stringify([`200\t${IG_REELS}`]),
    direct.stdout)
  criterion('D13.l', 'D13.q', 'F7.d')
})

// ADR-109：独立作者只读需求、费用公开形状及测试设施；未读生产函数体。
group('discovery', [], () => {
  // D15/ADR-110：期望取自三条公开路径及五字段契约，不读取适配或输出实现。
  const tasks = [
    { keyword: '#Source', dimension: 'category', platform: 'tiktok', as_hashtag: true },
    { keyword: 'reel-source', dimension: 'scene', platform: 'instagram', as_hashtag: true },
    { keyword: 'force-empty-reels', dimension: 'audience', platform: 'instagram' },
  ]
  const endpoints = [TT_SEARCH, IG_REELS, IG_USERS]
  const source = (i: number, handle: string) => ({ platform: tasks[i].platform, handle,
    keyword: tasks[i].keyword, dimension: tasks[i].dimension, endpoint: endpoints[i] })
  const canonical = (v: any): any => Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v
  const equal = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
  const f = costFixture('discovery', knownCosts(50000, []), { budget_usd: 0.05, target_count: 1,
    tasks, done: [], offsets: {}, pages: {}, answered: {}, found: {} },
    ['techwithsarah', 'powerbankdeals', 'mysteryuser'].map(h => costPerson('tiktok', h)).concat(
      ['techwithsarah', 'privateaccount', 'wanderwithmei'].map(h => costPerson('instagram', h))))
  const config = join(f.cwd, 'probe.json')
  writeFileSync(config, JSON.stringify({ market: 'US', budget_usd: 0.05, tasks }))
  const probeLog = join(f.cwd, 'probe.tsv')
  const probed = runBoth('发现来源 probe 三路', [S('probe.ts'), '--config', config], f.cwd, undefined, costEnv(probeLog))
  if (probed.ok) {
    const view = summaryOf(probed.stdout), rows = view.results
    named('probe 原样保留三路账号的五字段实际来源，hashtag配置不改端点',
      Array.isArray(rows) && rows.length === 3 && rows.every((r: any, i: number) =>
        Array.isArray(r.sample) && r.sample.length > 0 && r.sample.every((c: any) =>
          equal(c.discovery_sources, [source(i, c.handle)]))), probed.stdout)
    named('发现来源不增加probe请求或改变原路线费用',
      equal(fetchAttempts(probeLog), [`200\t${TT_SEARCH}`, `200\t${IG_REELS}`, `200\t${IG_REELS}`, `200\t${IG_USERS}`])
        && view.requests === 4 && view.cost_estimate_usd === 0.007, probed.stdout)
  }
  const emptyCfg = join(f.cwd, 'empty.json')
  writeFileSync(emptyCfg, JSON.stringify({ market: 'US', tasks: [
    { keyword: 'force-discovery-zero', dimension: 'category', platform: 'instagram' },
    { keyword: 'force-402-source', dimension: 'scene', platform: 'tiktok' },
  ] }))
  const empty = runBoth('发现来源 空结果及错误', [S('probe.ts'), '--config', emptyCfg], f.cwd, { status: 5 },
    costEnv(join(f.cwd, 'empty.tsv')))
  if (empty.ok) named('零账号与请求错误不制造账号发现来源',
    summaryOf(empty.stdout).results?.[0]?.sample?.length === 0
      && Boolean(summaryOf(empty.stdout).results?.[1]?.error)
      && !empty.stdout.includes('discovery_sources'), empty.stdout)
  const collected = runBoth('发现来源 collect 保存', [S('collect.ts'), '--resume', f.taskDir], f.cwd, { status: 4 }, costEnv(f.log))
  if (collected.ok) {
    const raw = jsonFile(join(f.taskDir, 'creators.raw.json')), delivery = jsonFile(join(f.taskDir, 'creators.json'))
    named('三路来源进入raw，空Reels后的账号只有users来源',
      Array.isArray(raw) && raw.length === 6 && raw.every((c: any) =>
        equal(c.discovery_sources, [source(c.platform === 'tiktok' ? 0 : c.handle === 'wanderwithmei' ? 2 : 1, c.handle)])),
      JSON.stringify(raw))
    named('交付JSON合并账号后保留双方真实来源与原账号', Array.isArray(delivery)
      && equal(delivery.find((c: any) => c.handle === 'techwithsarah')?.discovery_sources,
        [source(0, 'techwithsarah'), source(1, 'techwithsarah')])
      && equal(delivery.find((c: any) => c.handle === 'wanderwithmei')?.discovery_sources, [source(2, 'wanderwithmei')]),
      JSON.stringify(delivery))
    const resumed = runBoth('发现来源 collect 零请求恢复', [S('collect.ts'), '--resume', f.taskDir], f.cwd,
      { status: 4 }, costEnv(f.log))
    if (resumed.ok) named('来源保存恢复不丢记录且不改变请求次数和费用',
      equal(jsonFile(join(f.taskDir, 'creators.raw.json')), raw)
        && equal(jsonFile(join(f.taskDir, 'creators.json')), delivery)
        && fetchAttempts(f.log).length === 4 && summaryOf(resumed.stdout).requests === 4
        && summaryOf(resumed.stdout).cost_estimate_usd === 0.007, resumed.stdout)
  }
  const profile = costFixture('discovery-profile', knownCosts(2000, []), { budget_usd: 0.002 }, [
    costPerson('tiktok', 'techwithsarah', { bio: undefined, bio_links: [], discovery_sources: [source(0, 'techwithsarah')] }),
    costPerson('tiktok', 'legacy-source', { bio: undefined, bio_links: [], fit: undefined }),
  ])
  const profiles = runBoth('发现来源 profile 仅补资料', [S('collect.ts'), '--resume', profile.taskDir], profile.cwd,
    undefined, costEnv(profile.log))
  if (profiles.ok) {
    const raw = jsonFile(join(profile.taskDir, 'creators.raw.json'))
    named('profile保留已有发现来源，旧账号未知来源不从资料或任务倒推', Array.isArray(raw)
      && equal(raw.find((c: any) => c.handle === 'techwithsarah')?.discovery_sources, [source(0, 'techwithsarah')])
      && !Object.hasOwn(raw.find((c: any) => c.handle === 'legacy-source') ?? {}, 'discovery_sources')
      && equal(fetchAttempts(profile.log), [`200\t${TT_PROFILE}`, `200\t${TT_PROFILE}`])
      && summaryOf(profiles.stdout).cost_estimate_usd === 0.002, JSON.stringify(raw))
  }
  criterion('D15.a', 'D15.b', 'D15.d', 'D15.e', 'D15.f', 'D15.g')
  const shown = [source(0, 'display-known'), source(1, 'linked-ig'), source(2, 'users-ig')]
  shown[0].keyword = 'source,<attribution&payload>'
  const routes = ['TikTok 视频搜索', 'Instagram Reels 搜索', 'Instagram 账号名搜索']
  const text = shown.map((s, i) => `${routes[i]} · ${s.platform}:@${s.handle} · ${s.keyword} · ${s.dimension}`).join('；')
  const display = costFixture('discovery-display', knownCosts(1000, []), { budget_usd: 0.001 }, [
    costPerson('tiktok', 'display-known', { discovery_sources: shown, fit: undefined }),
    costPerson('tiktok', 'display-missing', { fit: undefined }), costPerson('instagram', 'display-empty', { discovery_sources: [], fit: undefined }),
  ])
  const rendered = runBoth('发现来源 真实交付文件', [S('render.ts'), '--dir', display.taskDir], display.cwd,
    undefined, costEnv(display.log))
  if (rendered.ok) {
    // 只解读标准CSV/ZIP/XML，不调用生产格式化器当预期。
    const csvRows = fileText(join(display.taskDir, 'kol.csv')).trim().replace(/^\uFEFF/, '').split(/\r?\n/)
      .map(line => [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map(m => (m[1] ?? m[2]).replace(/""/g, '"')))
    const sourceColumn = csvRows[0]?.indexOf('discovery_sources') ?? -1
    named('CSV实际文件按来源列展示，缺席与空数组均明确未知',
      sourceColumn >= 0 && csvRows.some(r => r[sourceColumn] === text)
        && csvRows.filter(r => r[sourceColumn] === '来源未知').length === 2, JSON.stringify(csvRows))
    const entries = new Map<string, string>(), xlsx = join(display.taskDir, 'kol.xlsx')
    try {
      const b = readFileSync(xlsx), end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
      let p = b.readUInt32LE(end + 16)
      for (let n = b.readUInt16LE(end + 10); n > 0; n--) {
        const method = b.readUInt16LE(p + 10), size = b.readUInt32LE(p + 20), nameLen = b.readUInt16LE(p + 28)
        const name = b.subarray(p + 46, p + 46 + nameLen).toString(), local = b.readUInt32LE(p + 42)
        const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28), bytes = b.subarray(start, start + size)
        entries.set(name, (method === 8 ? inflateRawSync(bytes) : bytes).toString('utf8'))
        p += 46 + nameLen + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32)
      }
    } catch { /* malformed/missing XLSX is the named assertion below, not a verifier crash */ }
    const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    const cellText = (s: string) => [...s.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(m => decode(m[1])).join('')
    const shared = [...(entries.get('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => cellText(m[1]))
    const sheetRows = [...entries].filter(([name]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
      .flatMap(([, xml]) => {
        const rows = [...xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)]
        const cells = (row: string) => [...row.matchAll(/<c\b[^>]*>[\s\S]*?<\/c>/g)].map(m => m[0])
        const content = (c: string) => /\bt="s"/.test(c)
          ? shared[Number(c.match(/<v>(\d+)<\/v>/)?.[1])] : cellText(c)
        const sourceRef = cells(rows[0]?.[1] ?? '').find(c => content(c) === 'discovery_sources')
          ?.match(/\br="([A-Z]+)1"/)?.[1]
        if (!sourceRef) return []
        return rows.map((row, i) => {
          const sourceCell = cells(row[1]).find(c => c.includes(`r="${sourceRef}${i + 1}"`))
          return sourceCell ? content(sourceCell) : ''
        })
      })
    named('XLSX实际工作表按来源列展示，缺席与空数组均明确未知',
      sheetRows.filter(v => v === 'discovery_sources').length === 3 && sheetRows.includes(text)
        && sheetRows.filter(v => v === '来源未知').length === 2, JSON.stringify(sheetRows))
    const html = fileText(join(display.taskDir, 'report.html'))
    named('HTML展示并转义账号发现来源，未知不伪造路径且声明记录边界',
      html.includes('已观察发现来源') && html.includes(text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'))
        && !html.includes('<attribution&payload>') && (html.match(/来源未知/g)?.length ?? 0) === 2
        && html.includes('仅含已记录的账号发现来源，可能不含完整历史；不对应具体作品或请求次数'), html)
    named('发现来源渲染不新增请求或制造历史费用', fetchAttempts(display.log).length === 0
      && jsonFile(join(display.taskDir, 'task.json'))?.requests === 0, rendered.stdout)
    criterion('D15.h', 'D15.i')
  }
})

group('cost-durable', [], () => {
  const history = [costEntry(TT_PROFILE, 1000, 1), costEntry(IG_REELS, 2000, 0, 1)]
  const fresh = { budget_usd: 0.007, done: [], offsets: {}, pages: {}, answered: {}, found: {} }
  const fixture = (name: string, entry: string, over: Record<string, unknown> = {}) => {
    const f = costFixture(`durable-${name}-${entry}`, knownCosts(7000, structuredClone(history)),
      { ...fresh, ...over }, entry === 'enrich'
        ? [costPerson('tiktok', 'durable_a'), costPerson('tiktok', 'durable_b')] : [])
    return { ...f, events: join(f.cwd, 'events.jsonl'), marks: join(f.cwd, 'save-events.jsonl') }
  }
  type Fixture = ReturnType<typeof fixture>
  const events = (path: string): any[] => fileText(path).split('\n').filter(Boolean).map(line => JSON.parse(line))
  const args = (entry: string, f: Fixture) => [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir]
  const observeEnv = (f: Fixture, extra: NodeJS.ProcessEnv = {}) => costEnv(f.log, {
    FAKE_FETCH_COST_EVENTS: f.events, FAKE_FETCH_COST_TASK: f.task, ...extra,
  })
  const retained = (task: any) => Array.isArray(task?.cost_ledger?.entries)
    ? task.cost_ledger.entries.reduce((n: number, e: any) => n + e?.http_200_count + e?.unknown_result_count, 0) : undefined
  const unknown = (task: any) => Array.isArray(task?.cost_ledger?.entries)
    ? task.cost_ledger.entries.reduce((n: number, e: any) => n + e?.unknown_result_count, 0) : undefined
  const sameEntries = (actual: any, expected: any[]) => {
    const rows = (items: any[]) => items.map(e => [e?.endpoint, e?.price_version, e?.unit_micro_usd,
      e?.http_200_count, e?.unknown_result_count]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    return Array.isArray(actual) && JSON.stringify(rows(actual)) === JSON.stringify(rows(expected))
  }
  const validRun = (result: ReturnType<typeof runBoth>) => {
    if (!result.ok) return false
    if (/SyntaxError|ReferenceError|TypeError|ERR_MODULE_NOT_FOUND|does not provide an export|TransformError|Error: listen EPERM/.test(result.stderr)) {
      failed++
      console.error(`  ✗ 持久费用入口未运行${SELFCHECK_PROCESS_MARK}：缺实现或无法加载，不能记作行为断言\n${result.stderr}`)
      return false
    }
    return true
  }
  // 正向顺序 oracle 仅按 ADR-107 手算：历史200一次、无状态一次，共3000微美元。
  // 下一次 id 从3起；429不加净次数但消耗尝试号；每次正文只能看见已移除 pending 的终态。
  for (const scenario of ['collect-retry', 'collect-fallback', 'collect-profile-fallback', 'enrich-retry']) {
    const entry = scenario.startsWith('collect') ? 'collect' : 'enrich'
    const fallback = scenario === 'collect-fallback', profile = scenario === 'collect-profile-fallback'
    const endpoint = entry === 'collect' ? (fallback ? IG_REELS : profile ? IG_PROFILE : TT_SEARCH) : TT_POSTS
    const f = fixture(scenario, entry, fallback ? { tasks: [
      { keyword: 'force-noparse', dimension: 'category', platform: 'instagram' },
    ] } : profile ? { done: [0] } : {})
    if (profile) for (const file of ['creators.json', 'creators.raw.json'])
      writeFileSync(join(f.taskDir, file), JSON.stringify([
        costPerson('instagram', 'durable-profile', { bio: undefined, bio_links: [], fit: undefined }),
      ]))
    const result = runBoth(`持久费用逐次顺序 ${scenario}`, args(entry, f), f.cwd,
      { status: entry === 'enrich' || profile ? 0 : 3, soft: [0, 1, 2, 3] }, observeEnv(f, fallback ? {} : {
        FAKE_FETCH_FAULT_PATH: endpoint, FAKE_FETCH_FAULT: profile ? 'bad-body-500' : 'bad-body-429',
      }))
    if (!validRun(result)) continue
    const seen = events(f.events), fetches = seen.filter(e => e.kind === 'fetch')
    const expectedEntries = structuredClone(history)
    let attempt = 3, requests = 2, pendingOK = true, terminalOK = true
    for (const e of seen) {
      if (e.kind === 'fetch') {
        const p = e.task?.cost_ledger?.pending
        const unit = [IG_REELS, IG_USERS].includes(e.endpoint) ? 2000 : 1000
        pendingOK &&= p?.endpoint === e.endpoint && p?.price_version === COST_VERSION
          && p?.unit_micro_usd === unit && p?.attempt_id === attempt++
          && e.task?.cost_ledger?.next_attempt_id === attempt && e.task?.requests === requests
          && sameEntries(e.task?.cost_ledger?.entries, expectedEntries)
      } else if (e.kind === 'http' && e.status === 200) {
        requests++
        let row = expectedEntries.find(r => r.endpoint === e.endpoint)
        if (!row) { row = costEntry(e.endpoint, [IG_REELS, IG_USERS].includes(e.endpoint) ? 2000 : 1000); expectedEntries.push(row) }
        row.http_200_count++
      } else if (e.kind === 'body') {
        terminalOK &&= e.task?.cost_ledger?.pending === undefined && e.task?.requests === requests
          && sameEntries(e.task?.cost_ledger?.entries, expectedEntries)
      }
    }
    const exercised = fallback
      ? fetches[0]?.endpoint === IG_REELS && fetches[1]?.endpoint === IG_USERS
      : profile ? fetches[0]?.endpoint === IG_PROFILE && fetches[1]?.endpoint === IG_PROFILE_V2
      : fetches.length >= 2 && fetches[0]?.endpoint === endpoint && fetches[1]?.endpoint === endpoint
        && seen.some(e => e.kind === 'http' && e.status === 429)
    named('collect/enrich 每次实际请求前已保存对应预留，重试与兜底不例外',
      exercised && pendingOK && fetches.length >= 2,
      `${scenario}: fetches=${JSON.stringify(fetches)}, stderr=${result.stderr}`)
    named('collect/enrich 每次正文读取前已保存HTTP终态，历史费用及净次数连续',
      exercised && terminalOK && seen.some(e => e.kind === 'body'),
      `${scenario}: body=${JSON.stringify(seen.filter(e => e.kind === 'body'))}`)
  }
  criterion('D14.a')

  // 在文件替换边界注入EIO：看将要落盘的公开pending字段和fetch事件，不依赖临时文件名。
  // once只失败一次，随后允许收尾保存；persistent持续阻止同阶段保存，两者盘上预期不同。
  const failSave = (f: Fixture, phase: string, mode: string) => {
    const preload = join(f.cwd, 'fail-cost-checkpoint.mjs')
    writeFileSync(preload, [
      `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';`,
      `const original = fs.renameSync; let failures = 0;`,
      `const mark = row => fs.appendFileSync(${JSON.stringify(f.marks)}, JSON.stringify(row)+'\\n');`,
      `fs.renameSync = function(src, dest) {`,
      `  if (String(dest) !== ${JSON.stringify(f.task)}) return original(src, dest);`,
      `  const next = JSON.parse(fs.readFileSync(src, 'utf8'));`,
      `  const fetched = fs.existsSync(${JSON.stringify(f.events)}) && fs.readFileSync(${JSON.stringify(f.events)}, 'utf8').includes('"kind":"fetch"');`,
      `  const hit = ${JSON.stringify(phase)} === 'reserve' ? !!next.cost_ledger?.pending && !fetched : fetched && !next.cost_ledger?.pending;`,
      `  if (hit && (${JSON.stringify(mode)} === 'persistent' || failures === 0)) { failures++; mark({kind:'injected', task:next}); throw Object.assign(new Error('test durable cost save denied'), {code:'EIO'}); }`,
      `  const result = original(src, dest); mark({kind:'saved', task:next}); return result;`,
      `}; syncBuiltinESMExports(); mark({kind:'armed'});`,
    ].join('\n'))
    return `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`
  }
  for (const route of ['collect-search', 'collect-profile', 'enrich']) for (const outcome of ['reserve', 'http200', 'non200', 'nostatus'])
    for (const mode of ['persistent', 'once']) {
      const entry = route.startsWith('collect') ? 'collect' : 'enrich', profile = route === 'collect-profile'
      const f = fixture(`${route}-${outcome}-${mode}`, entry, profile ? { done: [0] } : entry === 'collect' ? { tasks: [
        { keyword: 'force-noparse', dimension: 'category', platform: 'instagram' },
      ] } : {})
      if (profile) for (const file of ['creators.json', 'creators.raw.json'])
        writeFileSync(join(f.taskDir, file), JSON.stringify(['a', 'b'].map(h =>
          costPerson('instagram', `durable-profile-${h}`, { bio: undefined, bio_links: [], fit: undefined }))))
      const endpoint = entry === 'collect' ? (profile ? IG_PROFILE : IG_REELS) : TT_POSTS
      const unit = entry === 'collect' && !profile ? 2000 : 1000
      const beforePeople = fileText(join(f.taskDir, 'creators.json'))
      // 收尾若错误进入记忆读取，会遇到坏JSON；D14.m要求原费用运行错误仍是退出6（ADR-193）。
      if (mode === 'once') writeFileSync(join(f.cwd, 'memory', 'creators.json'), '{broken-memory')
      const result = runBoth(`持久费用保存故障 ${route}/${outcome}/${mode}`, args(entry, f), f.cwd,
        { status: 6, soft: [0, 1, 2, 3, 7] }, observeEnv(f, {
          NODE_OPTIONS: failSave(f, outcome === 'reserve' ? 'reserve' : 'terminal', mode),
          ...(outcome === 'non200' || outcome === 'nostatus' ? {
            FAKE_FETCH_FAULT_PATH: endpoint,
            FAKE_FETCH_FAULT: outcome === 'non200' ? (profile ? 'bad-body-500' : 'bad-body-429') : 'no-http-status',
          } : {}),
        }))
      if (!validRun(result)) continue
      const seen = events(f.events), marks = events(f.marks), after = jsonFile(f.task)
      if (!marks.some(e => e.kind === 'armed')) {
        failed++
        console.error(`  ✗ 持久费用故障未安装${SELFCHECK_FIXTURE_MARK}：${result.stderr}`)
        continue
      }
      const injected = marks.filter(e => e.kind === 'injected'), count = seen.filter(e => e.kind === 'fetch').length
      const why = `${route}/${outcome}/${mode}: exit=${result.status}, fetch=${count}, injected=${injected.length}, disk=${JSON.stringify(after)}, stderr=${result.stderr}`
      if (outcome === 'reserve') {
        named('预留保存失败退出6且零请求，不伪造无HTTP状态留存',
          injected.length > 0 && result.status === 6 && count === 0 && after?.requests === 2
            && unknown(after) === 1 && retained(after) === 2, why)
      } else {
        const stopped = injected.length > 0 && result.status === 6 && count === 1
          && !seen.some(e => e.kind === 'body')
        if (outcome === 'http200') named('HTTP200终态保存失败停止正文及后续请求，不走兜底', stopped, why)
        if (outcome === 'non200') named('非200终态保存失败停止正文及重试，不走兜底', stopped, why)
        if (outcome === 'nostatus') named('无HTTP状态终态保存失败停止后续请求，不退款或兜底', stopped, why)
        const pending = after?.cost_ledger?.pending
        const stablePending = pending?.endpoint === endpoint && pending?.unit_micro_usd === unit
          && pending?.attempt_id === 3 && pending?.price_version === COST_VERSION
          && after?.requests === 2 && sameEntries(after?.cost_ledger?.entries, history)
        const terminal = pending === undefined && after?.requests === (outcome === 'non200' ? 2 : 3)
          && retained(after) === after.requests && unknown(after) === (outcome === 'nostatus' ? 2 : 1)
          && (outcome !== 'non200' || sameEntries(after.cost_ledger.entries, history))
          && (outcome !== 'http200' || after.cost_ledger.entries.some((e: any) => e.endpoint === endpoint && e.http_200_count === 1))
        named('费用保存持续失败保留盘上pending，一次失败后收尾只保存真实终态',
          injected.length > 0 && (mode === 'persistent' ? stablePending
            : terminal && marks.some(e => e.kind === 'saved')), why)
      }
      named('费用保存失败不生成常规结果或成功续跑提示，后续记忆错误不覆盖退出6',
        injected.length > 0 && result.status === 6 && result.stdout.trim() === ''
          && !/断点已保存|已保存.*(?:续跑|继续)|进度已存好|重抓|追加预算|续跑不产生|续跑会继续/.test(result.stderr)
          && result.stderr.includes('test durable cost save denied')
          && fileText(join(f.taskDir, 'creators.json')) === beforePeople, why)
    }
  criterion('D14.i', 'D14.j', 'D14.k', 'D14.l', 'D14.m')

  {
    // ADR-193：enrich 遇供应商余额不足（HTTP 402）照出汇总 JSON、stopped 为 error，退出码 5（以前与其他运行错误同为 1）。
    // fake-fetch 见 URL 里带 force_402 就回 402；TikTok 近期作品请求的 unique_id 就是账号名，所以只有这个人那一次被拒
    const f = costFixture('enrich-402', knownCosts(1_000_000, []), {},
      [costPerson('tiktok', 'force_402_enrich'), costPerson('tiktok', 'enrich_after_402')])
    const r = runBoth('enrich 遇 TikHub 402', [S('enrich.ts'), '--dir', f.taskDir], f.cwd,
      { status: 5, soft: [0, 1, 2, 3, 4, 6, 7] }, costEnv(f.log))
    if (r.ok) {
      const lines = fetchAttempts(f.log), at = lines.findIndex(l => l.startsWith('402\t'))
      named('enrich 遇 TikHub 402：照出汇总 JSON，stopped 为 error，退出码 5，402 之后不再请求',
        r.status === 5 && summaryOf(r.stdout).stopped === 'error' && at >= 0 && at === lines.length - 1,
        `退出码 ${r.status}，stopped=${JSON.stringify(summaryOf(r.stdout).stopped)}，账本 ${JSON.stringify(lines)}，stderr=${stderrTail(r.stderr)}`)
      criterion('D14.n')
    }
  }

  for (const entry of ['collect', 'enrich']) {
    const f = fixture('kill-barrier', entry)
    const controller = join(f.cwd, 'kill-at-fetch.mjs')
    // 控制器是同步自检的一个子进程；被测入口是其直接IPC子进程，没有tsx壳的信号换算。
    const childOptions = '--import ' + JSON.stringify(fixtureLoader(S(`${entry}.ts`), env, f.cwd)) + ' '
    writeFileSync(controller, [
      `import { spawn } from 'node:child_process';`,
      `const childEnv = { ...process.env, NODE_OPTIONS: ${JSON.stringify(childOptions)} + (process.env.NODE_OPTIONS ?? '') };`,
      `const child = spawn(process.execPath, ${JSON.stringify(args(entry, f))}, {cwd:${JSON.stringify(f.cwd)}, env:childEnv, stdio:['ignore','pipe','pipe','ipc']});`,
      `let stdout='', stderr='', barrier=false;`,
      `child.stdout.on('data', x => stdout += x); child.stderr.on('data', x => stderr += x);`,
      `const timer = setTimeout(() => { child.kill('SIGKILL'); }, 15000);`,
      `child.on('message', m => { if (m?.kind === 'cost-fetch-barrier' && m.pid === child.pid) { barrier=true; child.kill('SIGKILL'); } });`,
      `child.on('error', error => { clearTimeout(timer); console.error(error); process.exitCode=1; });`,
      `child.on('close', (code, signal) => { clearTimeout(timer); console.log(JSON.stringify({code,signal,barrier,stdout,stderr})); });`,
    ].join('\n'))
    const killed = runBoth(`持久费用确定屏障强杀 ${entry}`, [controller], f.cwd, undefined,
      observeEnv(f, { FAKE_FETCH_COST_BARRIER: '1' }))
    if (!killed.ok) continue
    const report = summaryOf(killed.stdout)
    if (!report.barrier || report.signal !== 'SIGKILL') {
      failed++
      console.error(`  ✗ 持久费用强杀未到屏障${SELFCHECK_FIXTURE_MARK}：${JSON.stringify(report)}`)
      continue
    }
    const before = fileText(f.task), disk = jsonFile(f.task)
    named('强杀发生在fetch确定屏障时，盘上保留未结占用且不增加净次数',
      disk?.cost_ledger?.pending?.endpoint === (entry === 'collect' ? TT_SEARCH : TT_POSTS)
        && disk?.cost_ledger?.pending?.attempt_id === 3 && disk?.requests === 2
        && sameEntries(disk?.cost_ledger?.entries, history)
        && events(f.events).filter(e => e.kind === 'fetch').length === 1,
      `${entry}: disk=${before}, report=${JSON.stringify(report)}`)
    for (const change of [false, true]) {
      const log = join(f.cwd, `resume-${change}.tsv`)
      const resumed = runBoth(`强杀后拒绝付费 ${entry}/${change}`, [...args(entry, f),
        ...(change ? ['--budget', '0.009'] : [])], f.cwd,
        { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(log))
      if (validRun(resumed)) {
        const after = jsonFile(f.task)
        const changed = [...new Set([...Object.keys(disk ?? {}), ...Object.keys(after ?? {})])]
          .filter(key => JSON.stringify(disk?.[key]) !== JSON.stringify(after?.[key]))
        if (changed.length) console.log(`  · ${entry}/change=${change} 恢复拒绝后的任务变字段：${changed.join('、')}`)
        named('强杀后恢复未结费用拒绝新增付费及显式改额，退出2且零请求',
          resumed.status === 2 && fetchAttempts(log).length === 0
            && after?.requests === disk?.requests
            && JSON.stringify(after?.cost_ledger) === JSON.stringify(disk?.cost_ledger)
            && rootToken(fileText(f.task), 'budget_usd') === rootToken(before, 'budget_usd'),
          `${entry}/change=${change}: exit=${resumed.status}, requests=${fetchAttempts(log).length}, changed=${changed}, stderr=${resumed.stderr}`)
      }
    }
  }
  criterion('D14.f')

  // 无任务的两个探针沿用process预算；不得因本次任务持久化改动引入task落盘。
  for (const direct of [false, true]) {
    const f = fixture(`process-${direct}`, 'probe')
    const config = join(f.cwd, 'probe.json'), before = fileText(f.task)
    writeFileSync(config, JSON.stringify({ market: 'US', budget_usd: 0.005, tasks: [
      { keyword: 'local', dimension: 'category', platform: 'tiktok' },
    ] }))
    const result = runBoth(`探针仍为进程费用 ${direct}`, direct
      ? [S('probe-ig-paging.ts'), '--keyword', 'local'] : [S('probe.ts'), '--config', config], f.cwd,
      undefined, observeEnv(f, { NODE_OPTIONS: failSave(f, 'reserve', 'persistent') }))
    if (validRun(result)) named('probe与直接分页探针保持process费用，不新增任务检查点',
      summaryOf(result.stdout).cost_scope === 'process' && fetchAttempts(f.log).length === 1
        && fileText(f.task) === before && !existsSync(join(f.cwd, 'output'))
        && !events(f.marks).some(e => e.kind === 'injected' || e.kind === 'saved'), result.stderr)
  }
})

group('cost-save-errors', [], () => {
  for (const entry of ['collect', 'enrich', 'probe']) {
    const f = costFixture(`missing-key-${entry}`, knownCosts(1000, []),
      { budget_usd: 0.001, done: [] }, [costPerson()])
    const cfg = join(f.cwd, 'config.json')
    writeFileSync(cfg, JSON.stringify({ market: 'US', budget_usd: 0.001,
      tasks: [{ keyword: 'key-required', dimension: 'category', platform: 'tiktok' }] }))
    const args = entry === 'probe' ? [S('probe.ts'), '--config', cfg]
      : [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir]
    const result = runBoth(`${entry} 真正需付费却缺 key`, args, f.cwd,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(f.log, { TIKHUB_API_KEY: undefined }))
    if (result.ok) named('真正需要请求时缺 key 是输入错误，零 fetch 且不冒充预算不足',
      result.status === 2 && fetchAttempts(f.log).length === 0 && /TIKHUB_API_KEY|密钥|key/i.test(result.stderr),
      `${entry}: status=${result.status}, attempts=${fetchAttempts(f.log).length}, stderr=${result.stderr}`)
    // F3.e：缺 API key 只写缺 key 这件事；它不是配置里的问题，不要求写配置路径
    if (result.ok && entry === 'probe') {
      const leak = probeInputLeak(result.stderr)
      named('F3.e：probe 缺 API key 以退出码 2 结束时，stderr 只写缺 key 这件事，不带异常类名与调用栈',
        result.status === 2 && !leak.className && !leak.frames && /TIKHUB_API_KEY|密钥|key/i.test(result.stderr),
        `退出码 ${result.status}、带异常类名=${leak.className}、带栈帧=${leak.frames}，stderr 末几行 ${stderrTail(result.stderr)}`
        + ' —— F3.e：缺 API key 是输入问题，stderr 只写缺 key 这件事，内部异常的类名与堆栈都不该出现')
      criterion('F3.e')
    }
  }
  for (const entry of ['collect', 'enrich']) for (const scenario of ['budget', 'change', 'after-http']) {
    const costs = scenario === 'after-http' ? knownCosts(1000, []) : knownCosts(1000, [costEntry(TT_PROFILE, 1000, 1)])
    const f = costFixture(`save-${entry}-${scenario}`, costs,
      { budget_usd: 0.001, done: [], offsets: {}, pages: {}, answered: {}, found: {} },
      [costPerson('tiktok', 'save_a'), costPerson('tiktok', 'save_b')])
    const preload = join(f.cwd, 'fail-task-save.mjs'), mark = join(f.cwd, 'save-fault.txt')
    // 只拦公开最终写入触点 renameSync(src,dest) 的目标；不依赖临时文件名或生产函数体。
    // after-http 的名字限定失败位置：D14预留必须先成功，不能拿「预留失败」代替终态故障。
    writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const original = fs.renameSync; fs.renameSync = function(src, dest) { const active = ${JSON.stringify(scenario)} !== 'after-http' || (fs.existsSync(${JSON.stringify(f.log)}) && fs.readFileSync(${JSON.stringify(f.log)}, 'utf8').length > 0); if (active && String(dest) === ${JSON.stringify(f.task)}) { fs.appendFileSync(${JSON.stringify(mark)}, 'injected\\n'); throw Object.assign(new Error('test task save denied'), { code: 'EIO' }); } return original(src, dest); }; syncBuiltinESMExports(); fs.appendFileSync(${JSON.stringify(mark)}, 'armed\\n');`)
    const before = fileText(f.task)
    const result = runBoth(`${entry} 保存失败 ${scenario}`,
      [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir,
        ...(scenario === 'change' ? ['--budget', '0.003'] : [])], f.cwd,
      { status: 6, soft: [0, 1, 2, 3, 7] }, costEnv(f.log, {
        NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`,
      }))
    if (!result.ok) continue
    if (!fileText(mark).includes('armed')) {
      failed++
      console.error(`  ✗ 费用保存故障注入${SELFCHECK_FIXTURE_MARK}：预加载夹具未成功安装\n${result.stderr}`)
      continue
    }
    const attempts = fetchAttempts(f.log)
    named('费用保存故障确实发生，失败不得退3、宣称已保存或继续请求',
      fileText(mark).includes('injected') && result.status === 6 && !/已保存|已存好/.test(result.stderr)
        && attempts.length === (scenario === 'after-http' ? 1 : 0)
        && (scenario !== 'after-http' || attempts[0] === `200\t${entry === 'collect' ? TT_SEARCH : TT_POSTS}`)
        && (scenario === 'after-http' ? jsonFile(f.task)?.cost_ledger?.pending?.endpoint === (entry === 'collect' ? TT_SEARCH : TT_POSTS)
          && jsonFile(f.task)?.requests === 0 : fileText(f.task) === before),
      `${entry}/${scenario}: injected=${fileText(mark)}, status=${result.status}, attempts=${JSON.stringify(attempts)}, stderr=${result.stderr}`)
  }
  criterion('P3.d', 'D13.p')

  // D6.t：作者累加器写失败时，盘上这一页的分页进度不得前进（ADR-113）。
  // 同上一段只拦最终改名写入的目标，这次是 creators.raw.json；task.json 照常可写，费用检查点不受影响。
  // 一页一次付费请求：先落盘的若是分页进度，续跑会从下一页接着翻，这一页的作者就永远丢了。
  {
    const f = costFixture('raw-save-order', knownCosts(1000, []),
      { budget_usd: 0.001, done: [], offsets: {}, pages: {}, answered: {}, found: {} })
    const raw = join(f.taskDir, 'creators.raw.json')
    const preload = join(f.cwd, 'fail-raw-save.mjs'), mark = join(f.cwd, 'raw-fault.txt')
    writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const original = fs.renameSync; fs.renameSync = function(src, dest) { if (String(dest) === ${JSON.stringify(raw)}) { fs.appendFileSync(${JSON.stringify(mark)}, 'injected\\n'); throw Object.assign(new Error('test raw save denied'), { code: 'EIO' }); } return original(src, dest); }; syncBuiltinESMExports(); fs.appendFileSync(${JSON.stringify(mark)}, 'armed\\n');`)
    const result = runBoth('collect 作者累加器写失败', [S('collect.ts'), '--resume', f.taskDir], f.cwd,
      { status: 6, soft: [0, 1, 2, 3, 7] }, costEnv(f.log, {
        NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`,
      }))
    if (result.ok) {
      if (!fileText(mark).includes('armed')) {
        failed++
        console.error(`  ✗ 作者累加器写入故障注入${SELFCHECK_FIXTURE_MARK}：预加载夹具未成功安装\n${result.stderr}`)
      } else {
        const disk = jsonFile(f.task)
        const attempts = fetchAttempts(f.log)
        named('作者累加器写失败时，盘上这一页的分页进度不前进',
          fileText(mark).includes('injected') && result.status === 6
            && attempts.length === 1 && attempts[0] === `200\t${TT_SEARCH}`
            && disk?.offsets !== undefined && !Object.hasOwn(disk.offsets, '0')
            && disk?.pages !== undefined && !Object.hasOwn(disk.pages, '0')
            && Array.isArray(disk?.done) && !disk.done.includes(0),
          `status=${result.status}, attempts=${JSON.stringify(attempts)}, task=${JSON.stringify(disk)}, stderr=${result.stderr}`)
      }
    }
  }
  criterion('D6.t')

  // 公共方法级注入纯费用错误，避免用普通 fetch 错误冒充内部费用错误。
  // 与入口一致的加载器在夹具前加载；不读或改写 Budget/CostError 的函数体。
  const fixtureImport = (cwd: string) => fixtureLoader(S('collect.ts'), env, cwd)
  const budgetModule = pathToFileURL(resolve('scripts/lib/budget.ts')).href
  const costModule = pathToFileURL(resolve('scripts/lib/cost-ledger.ts')).href
  for (const entry of ['collect', 'enrich', 'probe']) for (const method of ['reserve', 'settle']) {
    const f = costFixture(`internal-${entry}-${method}`, knownCosts(10000, []),
      { budget_usd: 0.01, done: [], offsets: {}, pages: {}, answered: {}, found: {} },
      [costPerson('tiktok', 'internal_a'), costPerson('tiktok', 'internal_b')])
    const mark = join(f.cwd, 'internal-fault.txt'), preload = join(f.cwd, 'internal-fault.mjs')
    writeFileSync(preload, [
      `import { appendFileSync } from 'node:fs';`,
      `import { Budget } from ${JSON.stringify(budgetModule)};`,
      `import { CostError, createCostBudget } from ${JSON.stringify(costModule)};`,
      `const isolated = createCostBudget(1000, 'process', { test: { '/attempt': 1000 } });`,
      `const receipt = isolated.reserve({ endpoint: '/attempt', price_version: 'test', unit_micro_usd: 1000 });`,
      `isolated.settle(receipt, { kind: 'http', status: 200 });`,
      `let internalError; try { isolated.settle(receipt, { kind: 'http', status: 200 }); } catch (error) { internalError = error; }`,
      `if (!(internalError instanceof CostError) || internalError.code !== 'invalid-receipt') { console.error(${JSON.stringify(SELFCHECK_FIXTURE_MARK)}); throw new Error('cannot construct public receipt-error fixture'); }`,
      `Budget.prototype.${method} = function() { appendFileSync(${JSON.stringify(mark)}, 'injected\\n'); throw internalError; };`,
      `appendFileSync(${JSON.stringify(mark)}, 'armed\\n');`,
    ].join('\n'))
    const cfg = join(f.cwd, 'probe.json')
    writeFileSync(cfg, JSON.stringify({ market: 'US', budget_usd: 0.01, tasks: [
      { keyword: 'internal-a', dimension: 'category', platform: 'tiktok' },
      { keyword: 'internal-b', dimension: 'scene', platform: 'tiktok' },
    ] }))
    const args = entry === 'probe' ? [S('probe.ts'), '--config', cfg]
      : [S(`${entry}.ts`), entry === 'collect' ? '--resume' : '--dir', f.taskDir]
    const result = runBoth(`${entry} 运行中 ${method} 费用错误`, args, f.cwd,
      { status: 1, soft: [0, 2, 3, 4, 5, 6, 7] }, costEnv(f.log, {
        NODE_OPTIONS: `--import ${JSON.stringify(fixtureImport(f.cwd))} ${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`,
      }))
    if (result.ok) {
      if (!fileText(mark).includes('armed')) {
        failed++
        console.error(`  ✗ 内部费用错误注入${SELFCHECK_FIXTURE_MARK}：预加载夹具未成功安装\n${result.stderr}`)
        continue
      }
      named('运行中费用错误穿透入口，退出1且不再请求，不伪装成输入或余额不足',
        fileText(mark).split('\n').filter(line => line === 'injected').length === 1 && result.status === 1
          && fetchAttempts(f.log).length === (method === 'reserve' ? 0 : 1)
          && !/追加预算|加钱|余额不足|不够付下一次|已存好/.test(result.stderr),
        `${entry}/${method}: injected=${fileText(mark)}, status=${result.status}, attempts=${JSON.stringify(fetchAttempts(f.log))}, stderr=${result.stderr}`)
    }
  }
  criterion('D13.s')
})

// ---- 契约 kol-test-observer/v1（测试观察用的记录文件与保存失败注入）----
// 期望全部出自需求所有者确认的公开说明原文（引号里是原文），写于实现之前；没有读 obs.ts 与各入口的函数体。
// 契约没有登记编号，所以这两组不 criterion()。夹具形状沿用 cost-* 几组：空账、上限 1000 微美元＝一次 TikTok 搜索（$0.001），
// 搜完一页再买不起下一次 → 今天以 3 收尾（SKILL.md 收尾表）；手算的数都写在断言旁边。
const TOBS_VAR = 'KOL_TEST_OBSERVER_EVENTS', TOBS_CONTRACT = 'kol-test-observer/v1'
// 开着开关：每一跑一个还不存在的记录文件（「不存在就新建」），放在夹具的当前目录之外，上一跑的记录碰不到这一跑。
// 目录与计数两组各在自己的组里建一份：完整自检拆进程时两组可能不在同一个进程里，共用一处会撞名（share-rule.ts 头上那段）
const tobsSwitch = (dir: string) => {
  let runs = 0
  return (): NodeJS.ProcessEnv => {
    mkdirSync(dir, { recursive: true })
    return { [TOBS_VAR]: join(dir, `run-${++runs}.jsonl`) }
  }
}
// 「每条记录占一整行，是一个单行 JSON 对象，以换行结束」：读不成对象的行、最后没有换行的那一截，都换成 kind 不对的记录留着，
// 判 kind／contract 的断言因此红；文件不在（关着，或入口一条都没写）就是没有记录
const recordsOf = (extra: NodeJS.ProcessEnv): any[] => {
  const path = extra[TOBS_VAR]
  if (!path || !existsSync(path)) return []
  const lines = readFileSync(path, 'utf8').split('\n'), tail = lines.pop()
  const parse = (l: string) => {
    try { const o = JSON.parse(l); return typeof o === 'object' && o !== null && !Array.isArray(o) ? o : { kind: '<不是 JSON 对象>', raw: l } }
    catch { return { kind: '<不是单行 JSON>', raw: l } }
  }
  return [...lines.map(parse), ...(tail ? [{ kind: '<最后一条没有以换行结束>', raw: tail }] : [])]
}
const ofKind = (records: any[], kind: string) => records.filter(o => o?.kind === kind)
const reserves = (records: any[], result: string) => ofKind(records, 'reserve').filter(o => o.result === result)
type TobsRun = { ok: boolean; stdout: string; stderr: string; status: number | null; records: any[] }
// 循环里每一例先把判定（成没成、为什么）收进表里，循环之后一例一个字面量标签地报（`process/4-VERIFY.md`「核对标签的运行身份」）：
// 变异红在哪一例，看得出是哪个入口、哪个原因；没跑成的那一例表里没有，照旧不报
type Verdict = readonly [boolean, string]
// 跑一次入口，连同这一跑记录文件里的记录（没开开关的是 []）
const tobsRun = (label: string, args: string[], cwd: string, expect: { status: number; soft?: readonly number[] },
  log: string, extra: NodeJS.ProcessEnv = {}): TobsRun => ({ ...runBoth(label, args, cwd, expect, costEnv(log, extra)), records: recordsOf(extra) })
const FAULT_FILE = '.kol-save-fault.json'
const FAULT_OK = { schema: 'kol-save-fault/v1', point: 'SP-R', occurrence: 1 }
const obsFixture = (name: string, costs: Record<string, unknown> = knownCosts(1000, []),
  over: Record<string, unknown> = {}, people: ReturnType<typeof costPerson>[] = []) =>
  costFixture(`obs-${name}`, costs, { budget_usd: 0.001, done: [], offsets: {}, pages: {}, answered: {}, found: {}, ...over }, people)
// 同一目录再跑一次：整个任务目录清空重建（上一跑落下的任何产物都不留）、清掉账本与控制文件，路径不变 —— 两跑的 stdout／stderr 才比得了
const obsAgain = (mk: () => ReturnType<typeof costFixture>) => {
  rmSync(mk().taskDir, { recursive: true, force: true })
  const f = mk(); rmSync(f.log, { force: true }); rmSync(join(f.cwd, FAULT_FILE), { force: true }); return f
}
const obsResume = (label: string, f: ReturnType<typeof costFixture>, extra: NodeJS.ProcessEnv = {},
  expect: { status: number; soft?: readonly number[] } = { status: 3, soft: [0, 1, 2, 4, 5, 6, 7] }) =>
  tobsRun(label, [S('collect.ts'), '--resume', f.taskDir], f.cwd, expect, f.log, extra)
const obsSaid = (r: { status: number | null; stdout: string; stderr: string; records?: any[] }, log?: string) =>
  `exit=${r.status}, attempts=${log ? JSON.stringify(fetchAttempts(log)) : '-'}, records=${JSON.stringify(r.records ?? [])}, `
  + `stdout=${r.stdout.slice(0, 200)}, stderr 末几行 ${stderrTail(r.stderr)}`
const obsFault = (cwd: string, body: unknown) => {
  const p = join(cwd, FAULT_FILE); writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body)); return p
}
// 两跑的 stderr 对比时去掉假 fetch 自己那句「已接管 fetch」：它由测试的预加载打出，落在入口第一句之前还是之后不定
// （实测一次：两跑只差在它落的位置），不是入口写的
const entryStderr = (s: string) => s.split('\n').filter(l => !l.startsWith('[fake-fetch]')).join('\n')
// 当前目录底下的路径名（不看内容）：「除了这个文件也不因此写任何别的文件」按名字比
const namesUnder = (root: string): string[] => {
  const out: string[] = []
  const walk = (dir: string) => { for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name); out.push(p.slice(root.length)); if (e.isDirectory()) walk(p)
  } }
  walk(root); return out.sort()
}

group('test-observer-events', [], () => {
  const TOBS_ON = tobsSwitch(join(tmp, 'test-observer-events-records'))
  // 不带任务目录的那几跑（配置不存在、不带参数、probe）在这个只归本组的空目录里起：原先是 `tmp` 本身，
  // 子进程按相对路径碰得到别族放在 `tmp` 下的任何东西（ADR-212）
  const obsCwd = join(tmp, 'test-observer-events-cwd')
  mkdirSync(obsCwd, { recursive: true })
  // 「没设这个变量、或者值为空时，collect、probe、enrich 的行为、输出和落盘，与没有这一节时完全相同」—— 同一目录、同一夹具跑两次，
  // 一次没设、一次设成空串（没设的那一跑另在下面「对照跑」里与开着开关的比）
  const mkEmpty = () => obsFixture('empty'), e1 = mkEmpty()
  const unset = obsResume('collect 没设记录文件变量', e1), unsetNames = namesUnder(e1.cwd)
  const e2 = obsAgain(mkEmpty), empty = obsResume('collect 记录文件变量设成空串', e2, { [TOBS_VAR]: '' })
  if (unset.ok && empty.ok) named('记录文件变量设成空串时与没设时一样：stdout、入口写的 stderr、退出码逐字相同，当前目录底下的文件名也相同',
    empty.stdout === unset.stdout && entryStderr(empty.stderr) === entryStderr(unset.stderr) && empty.status === unset.status
      && JSON.stringify(namesUnder(e2.cwd)) === JSON.stringify(unsetNames), `空串: ${obsSaid(empty)}\n    没设: ${obsSaid(unset)}`)
  // 「入口一启动、读取任何输入（命令行参数、配置、task.json）之前写一条，每一跑恰好一条」—— 配置路径不存在、以 2 结束时也要有
  const readyOf: Record<string, Verdict> = {}
  for (const entry of ['collect', 'probe']) {
    const r = tobsRun(`${entry} 配置不存在时的就绪记录`, [S(`${entry}.ts`), '--config', join(tmp, 'obs-no-such-config.json')], obsCwd,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, join(tmp, `obs-ready-${entry}.tsv`), TOBS_ON())
    if (r.ok) readyOf[entry] = [ofKind(r.records, 'ready').length === 1 && ofKind(r.records, 'ready')[0].entry === entry
        && ofKind(r.records, 'ready')[0].contract === TOBS_CONTRACT, `${entry}: ${obsSaid(r)}`]
  }
  if (readyOf.collect) named('collect 读不到输入也先写恰好一条 ready 记录：entry 是 collect、contract 是 kol-test-observer/v1', ...readyOf.collect)
  if (readyOf.probe) named('probe 读不到输入也先写恰好一条 ready 记录：entry 是 probe、contract 是 kol-test-observer/v1', ...readyOf.probe)
  // 「读取任何输入（命令行参数、…）之前」—— 一个参数都不给，入口连 argv 都接受不了（用法错误，照 D26.a 的先例以 2 拒绝）
  const argvOf: Record<string, Verdict> = {}
  for (const entry of ['collect', 'probe', 'enrich']) {
    const r = tobsRun(`${entry} 不带任何参数`, [S(`${entry}.ts`)], obsCwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, join(tmp, `obs-argv-${entry}.tsv`), TOBS_ON())
    if (r.ok) argvOf[entry] = [ofKind(r.records, 'ready').length === 1 && ofKind(r.records, 'ready')[0].entry === entry, `${entry}: ${obsSaid(r)}`]
  }
  if (argvOf.collect) named('collect 连命令行参数都接受不了时也已写出恰好一条 ready 记录，entry 是 collect', ...argvOf.collect)
  if (argvOf.probe) named('probe 连命令行参数都接受不了时也已写出恰好一条 ready 记录，entry 是 probe', ...argvOf.probe)
  if (argvOf.enrich) named('enrich 连命令行参数都接受不了时也已写出恰好一条 ready 记录，entry 是 enrich', ...argvOf.enrich)
  // 付费跑：「每一次真实的 HTTP 尝试（包括重试和换路）恰好对应一条 reserved 记录」「scope：task 是写进 task.json 的任务账（collect、enrich）；
  // process 是只在本进程里的账（probe）」「attempt_id：只在 scope 为 task 且 result 为 reserved 时有」「reason：只在 rejected 时有」。
  // 单价只对搜索那一路钉死：原文例子与 tikhub.md 都是 $0.001 ＝ 1000；attempt_id ＝ 夹具 next_attempt_id ＝ 0 次 + 1 ＝ 1。
  const pc = obsFixture('paid-collect'), pe = obsFixture('paid-enrich', knownCosts(1000, []), {}, [costPerson()])
  const probeCfg = join(tmp, 'obs-probe.json'), probeLog = join(tmp, 'obs-probe.tsv')
  writeFileSync(probeCfg, JSON.stringify({ market: 'US', budget_usd: 0.001, tasks: [{ keyword: 'obs', dimension: 'category', platform: 'tiktok' }] }))
  const paid = [['collect', ['--resume', pc.taskDir], pc.cwd, pc.log, 'task'], ['enrich', ['--dir', pe.taskDir], pe.cwd, pe.log, 'task'],
    ['probe', ['--config', probeCfg], obsCwd, probeLog, 'process']] as const
  const shapeOf: Record<string, Verdict> = {}, pairOf: Record<string, Verdict> = {}, idOf: Record<string, Verdict> = {}
  for (const [entry, args, cwd, log, scope] of paid) {
    const r = tobsRun(`${entry} 开着开关的付费跑`, [S(`${entry}.ts`), ...args], cwd, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, log, TOBS_ON())
    if (!r.ok) continue
    const attempts = fetchAttempts(log), ok = reserves(r.records, 'reserved'), ready = ofKind(r.records, 'ready')
    if (attempts.length === 0) { failed++; console.error(`  ✗ ${entry} 付费跑${SELFCHECK_FIXTURE_MARK}：假 fetch 一次请求都没记下`); continue }
    shapeOf[entry] = [r.records.every(o => typeof o.kind === 'string' && o.contract === TOBS_CONTRACT) && ready.length === 1
        && ready[0].entry === entry && r.records[0].kind === 'ready', `${entry}: ${obsSaid(r, log)}`]
    pairOf[entry] = [ok.length === attempts.length && ok.every((o, i) => o.entry === entry && o.scope === scope && o.endpoint === attempts[i].split('\t')[1]
        && Number.isInteger(o.unit_micro_usd) && o.unit_micro_usd > 0 && (o.endpoint !== TT_SEARCH || o.unit_micro_usd === 1000) && !('reason' in o)),
      `${entry}: ${obsSaid(r, log)}`]
    idOf[entry] = [ok.length >= 1 && ok.every(o => scope === 'task' ? Number.isInteger(o.attempt_id) : !('attempt_id' in o)) && (scope !== 'task' || ok[0].attempt_id === 1),
      `${entry}: ${obsSaid(r, log)}`]
  }
  if (shapeOf.collect) named('collect 每条记录都是带 kind 与 contract 的单行 JSON 对象、以换行结束，ready 恰好一条且是第一条', ...shapeOf.collect)
  if (shapeOf.enrich) named('enrich 每条记录都是带 kind 与 contract 的单行 JSON 对象、以换行结束，ready 恰好一条且是第一条', ...shapeOf.enrich)
  if (shapeOf.probe) named('probe 每条记录都是带 kind 与 contract 的单行 JSON 对象、以换行结束，ready 恰好一条且是第一条', ...shapeOf.probe)
  if (pairOf.collect) named('collect 的 reserved 记录与账本里的真实 HTTP 尝试一一对应：endpoint 是请求路径、unit_micro_usd 是这一路单价、scope 是 task、没有 reason', ...pairOf.collect)
  if (pairOf.enrich) named('enrich 的 reserved 记录与账本里的真实 HTTP 尝试一一对应：endpoint 是请求路径、unit_micro_usd 是这一路单价、scope 是 task、没有 reason', ...pairOf.enrich)
  if (pairOf.probe) named('probe 的 reserved 记录与账本里的真实 HTTP 尝试一一对应：endpoint 是请求路径、unit_micro_usd 是这一路单价、scope 是 process、没有 reason', ...pairOf.probe)
  if (idOf.collect) named('collect 的 reserved 记录都有 attempt_id，首次是任务账里的序号 1', ...idOf.collect)
  if (idOf.enrich) named('enrich 的 reserved 记录都有 attempt_id，首次是任务账里的序号 1', ...idOf.enrich)
  if (idOf.probe) named('probe 的 reserved 记录没有 attempt_id（process 账）', ...idOf.probe)
  // 「`reserved` 记录在这次预留已经存好（任务账）之后、真正发出这次 HTTP 请求之前写出」—— 假 fetch 在第 1 个 200 响应交还之前把进程 SIGKILL
  // （crash-resume 的手法，退出码 137），所以文件里收到的每一条都写于响应被处理之前；只比条数的断言挡不住「响应处理完才写」
  const killed = obsFixture('kill-first')
  const kr = obsResume('collect 第一次响应交还前被杀', killed, { ...TOBS_ON(), FAKE_FETCH_KILL_AFTER_OK: '1' }, { status: 137 })
  if (kr.ok) named('第一次请求的响应还没交还就被杀时，那条 reserved 记录已经在记录文件里：恰好一条、端点是搜索路径、attempt_id 1',
    fetchAttempts(killed.log).length === 1 && reserves(kr.records, 'reserved').length === 1 && reserves(kr.records, 'reserved')[0].endpoint === TT_SEARCH
      && reserves(kr.records, 'reserved')[0].attempt_id === 1 && ofKind(kr.records, 'ready').length === 1, obsSaid(kr, killed.log))
  // 「包括重试」：第一次 429、若既有策略重试则下一次 200 —— 不另定重试策略，只要 reserved 记录数等于账本行数
  const retry = obsFixture('retry')
  const rr = obsResume('collect 搜索先吃 429', retry, { ...TOBS_ON(), FAKE_FETCH_FAULT_PATH: TT_SEARCH, FAKE_FETCH_FAULT: 'bad-body-429' }, { status: 3, soft: [0, 1, 2, 4, 5, 6, 7] })
  if (rr.ok) named('429 那次与重试各算一次真实尝试：reserved 记录数等于账本行数，端点逐条对应',
    fetchAttempts(retry.log)[0] === `429\t${TT_SEARCH}` && reserves(rr.records, 'reserved').length === fetchAttempts(retry.log).length
      && reserves(rr.records, 'reserved').every((o, i) => o.endpoint === fetchAttempts(retry.log)[i].split('\t')[1]), obsSaid(rr, retry.log))
  // 被拒：「rejected 记录在被拒的那一刻写出，这次请求不发」，reason 取五个之一：
  // budget＝已用 1000/1000「已知额度不够付这一次」；pending＝「账上有没结的预留」；ledger-unavailable＝「费用账缺席、损坏或版本认不得」；
  // root-conflict＝根 budget_usd 0.002 对账上 limit 1000「根预算与账上的上限冲突」。退出码按 SKILL.md 收尾表（3／2／2／2），只软判。
  const rejects: [string, Record<string, unknown>, Record<string, unknown>, number][] = [
    ['budget', knownCosts(1000, [costEntry(TT_PROFILE, 1000, 1)]), {}, 3],
    ['pending', knownCosts(1000, [], { endpoint: TT_SEARCH, price_version: COST_VERSION, unit_micro_usd: 1000, attempt_id: 1 }), {}, 2],
    ['ledger-unavailable', { requests: 0, cost_ledger: { version: 'unusable' } }, {}, 2],
    ['root-conflict', knownCosts(1000, []), { budget_usd: 0.002 }, 2],
  ]
  const rejectOf: Record<string, Verdict> = {}
  for (const [reason, costs, over, today] of rejects) {
    const f = obsFixture(`reject-${reason}`, costs, over)
    const r = obsResume(`collect 预留被拒 ${reason}`, f, TOBS_ON(), { status: today, soft: [0, 1, 2, 3].filter(n => n !== today) })
    if (r.ok) rejectOf[reason] = [reserves(r.records, 'rejected').length >= 1 && ofKind(r.records, 'reserve').every(o => o.result === 'rejected' && o.reason === reason
        && o.entry === 'collect' && o.scope === 'task' && !('attempt_id' in o)) && fetchAttempts(f.log).length === 0, `${reason}: ${obsSaid(r, f.log)}`]
  }
  if (rejectOf.budget) named('额度不够时被拒的预留写 rejected 记录：reason 是 budget、没有 attempt_id、没有 reserved 记录，请求一次都没发', ...rejectOf.budget)
  if (rejectOf.pending) named('账上有没结的预留时被拒的预留写 rejected 记录：reason 是 pending、没有 attempt_id、没有 reserved 记录，请求一次都没发', ...rejectOf.pending)
  if (rejectOf['ledger-unavailable']) named('费用账认不得时被拒的预留写 rejected 记录：reason 是 ledger-unavailable、没有 attempt_id、没有 reserved 记录，请求一次都没发', ...rejectOf['ledger-unavailable'])
  if (rejectOf['root-conflict']) named('根预算与账上的上限冲突时被拒的预留写 rejected 记录：reason 是 root-conflict、没有 attempt_id、没有 reserved 记录，请求一次都没发', ...rejectOf['root-conflict'])
  // save-failed＝「这次预留没能存进任务账」：同 cost-save-errors，只拦 task.json 最终改名写入的目标
  const sf = obsFixture('reject-save-failed'), preload = join(sf.cwd, 'deny-task-save.mjs'), mark = join(sf.cwd, 'mark.txt')
  writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const original = fs.renameSync; fs.renameSync = function(src, dest) { if (String(dest) === ${JSON.stringify(sf.task)}) { fs.appendFileSync(${JSON.stringify(mark)}, 'injected\\n'); throw Object.assign(new Error('test task save denied'), { code: 'EIO' }); } return original(src, dest); }; syncBuiltinESMExports(); fs.appendFileSync(${JSON.stringify(mark)}, 'armed\\n');`)
  const sr = obsResume('collect 预留存不进任务账', sf, { ...TOBS_ON(), NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}` }, { status: 6, soft: [0, 1, 2, 3, 7] })
  if (sr.ok && !fileText(mark).includes('armed')) { failed++; console.error(`  ✗ 预留保存故障注入${SELFCHECK_FIXTURE_MARK}：预加载夹具未成功安装\n${sr.stderr}`) }
  else if (sr.ok) named('预留存不进任务账时写 reason 为 save-failed 的 rejected 记录，没有 reserved 记录，请求不发，退出 6',
    fileText(mark).includes('injected') && sr.status === 6 && fetchAttempts(sf.log).length === 0 && reserves(sr.records, 'reserved').length === 0
      && reserves(sr.records, 'rejected').some(o => o.reason === 'save-failed' && !('attempt_id' in o)), obsSaid(sr, sf.log))
  // 「记录只写进这个文件：stdout 和 stderr 一行都不因此多写，除了这个文件也不因此写任何别的文件」—— 同一目录、同一夹具跑两次
  const mkSame = () => obsFixture('same'), s1 = mkSame()
  const off = obsResume('collect 关着开关的对照跑', s1), offNames = namesUnder(s1.cwd)
  const s2 = obsAgain(mkSame), on = obsResume('collect 开着开关的同一跑', s2, TOBS_ON())
  if (off.ok && on.ok) named('开着开关时 stdout、入口写的 stderr、退出码与关着时逐字相同，当前目录底下的文件名也相同，记录只在记录文件里',
    on.records.length >= 2 && entryStderr(on.stderr) === entryStderr(off.stderr) && on.stdout === off.stdout && on.status === off.status
      && JSON.stringify(namesUnder(s2.cwd)) === JSON.stringify(offNames),
    `stderr 相同=${entryStderr(on.stderr) === entryStderr(off.stderr)}, stdout 相同=${on.stdout === off.stdout}; on: ${obsSaid(on)}\n    off stderr 末几行 ${stderrTail(off.stderr)}`)
  // 「不存在就新建，已存在就接着往后写，不清空」—— 记录文件里先放一条别的记录，跑完它还在第一行，后面接这一跑的
  const pre = TOBS_ON(), preText = '{"kind":"before","contract":"earlier"}\n'
  writeFileSync(String(pre[TOBS_VAR]), preText)
  const ap = obsResume('collect 记录文件已存在', obsFixture('append'), pre)
  if (ap.ok) named('记录文件已存在时接着往后写：原有的那一条一字不动，后面是这一跑的记录、第一条是 ready',
    fileText(String(pre[TOBS_VAR])).startsWith(preText) && ap.records[0]?.kind === 'before' && ap.records[1]?.kind === 'ready'
      && reserves(ap.records, 'reserved').length >= 1, obsSaid(ap))
  // 同上，但原有的最后一行没有以换行结束（例如上一个写它的人断在半行）：「每条记录占一整行」—— 这一跑的就绪记录不能接在那半行后面
  const half = TOBS_ON(), halfText = '{"kind":"before","contract":"earlier"}'
  writeFileSync(String(half[TOBS_VAR]), halfText)
  const hp = obsResume('collect 记录文件已存在、最后一行没有换行', obsFixture('append-half'), half)
  if (hp.ok) named('记录文件已存在、最后一行没有以换行结束时：原有内容一字不动，这一跑的记录各占一整行、第一条是 ready',
    fileText(String(half[TOBS_VAR])).startsWith(halfText) && hp.records[0]?.kind === 'before' && hp.records[1]?.kind === 'ready'
      && hp.records.slice(1).every(o => o?.contract === TOBS_CONTRACT) && reserves(hp.records, 'reserved').length >= 1, obsSaid(hp))
  // 同上，但这个文件只能追加、读不出（例如只给了写权限）：最后一行有没有换行确认不了，就照「启动时就打不开」以 1 退出、什么都不写。
  // 预加载换掉 fs.openSync：除了只追加的那种打开，打开这个记录文件都回 EACCES（以 root 跑也一样读不出）；手法同下面「中途写不进去」那一例
  const denyRead = (cwd: string, path: string) => {
    const preload = join(cwd, 'deny-read.mjs'), mark = join(cwd, 'deny-read.txt')
    writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const original = fs.openSync; fs.openSync = function(p, flags, ...rest) { if (String(p) === ${JSON.stringify(path)} && flags !== 'a') { fs.appendFileSync(${JSON.stringify(mark)}, 'injected\\n'); throw Object.assign(new Error('EACCES: permission denied, open ' + JSON.stringify(String(p))), { code: 'EACCES', errno: -13, syscall: 'open' }); } return original.call(this, p, flags, ...rest); }; syncBuiltinESMExports(); fs.appendFileSync(${JSON.stringify(mark)}, 'armed\\n');`)
    return { mark, NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}` }
  }
  const wo = TOBS_ON(), woPath = String(wo[TOBS_VAR]), woF = obsFixture('append-unreadable'), woDeny = denyRead(woF.cwd, woPath)
  writeFileSync(woPath, halfText)
  const wr = obsResume('collect 记录文件已存在、最后一行没有换行、又读不出', woF, { ...wo, NODE_OPTIONS: woDeny.NODE_OPTIONS }, { status: 1, soft: [0, 2, 3, 4, 5, 6, 7] })
  if (wr.ok && !fileText(woDeny.mark).includes('armed')) { failed++; console.error(`  ✗ 记录文件读不出的注入${SELFCHECK_FIXTURE_MARK}：预加载夹具未成功安装\n${wr.stderr}`) }
  else if (wr.ok) named('记录文件已存在、最后一行没有以换行结束、又读不出时：以 1 退出、stderr 说出是哪个文件，一次请求都不发，记录文件一字不动',
    fileText(woDeny.mark).includes('injected') && wr.status === 1 && wr.stderr.includes(woPath) && fetchAttempts(woF.log).length === 0
      && fileText(woPath) === halfText, obsSaid(wr, woF.log))
  // 对照：同样读不出，但文件还不存在（入口新建、是空的），用不着看最后一行，照常跑
  const wn = TOBS_ON(), wnF = obsFixture('fresh-unreadable'), wnDeny = denyRead(wnF.cwd, String(wn[TOBS_VAR]))
  const nr = obsResume('collect 记录文件还不存在、新建之后读不出', wnF, { ...wn, NODE_OPTIONS: wnDeny.NODE_OPTIONS })
  if (nr.ok && !fileText(wnDeny.mark).includes('armed')) { failed++; console.error(`  ✗ 记录文件读不出的注入${SELFCHECK_FIXTURE_MARK}：预加载夹具未成功安装\n${nr.stderr}`) }
  else if (nr.ok) named('只能追加、读不出的记录文件原来不存在时照常跑：第一条是 ready，后面有 reserved 记录',
    nr.records[0]?.kind === 'ready' && nr.records.every(o => o?.contract === TOBS_CONTRACT) && reserves(nr.records, 'reserved').length >= 1, obsSaid(nr, wnF.log))
  // 「这个文件打不开或写不进去时，入口在 stderr 说明原因，以 1 退出：启动时就打不开的，什么输入都不读」—— 路径的上一级目录不存在。
  // 三个入口都指着读得出、本来会付费跑的输入：读了的话会发请求；任务目录一字不改
  const unopen = join(tmp, 'test-observer-no-such-dir', 'records.jsonl')
  const uc = obsFixture('unopenable-collect'), ue = obsFixture('unopenable-enrich', knownCosts(1000, []), {}, [costPerson()])
  const unopenable = [['collect', ['--resume', uc.taskDir], uc.cwd, uc.log, uc.taskDir], ['enrich', ['--dir', ue.taskDir], ue.cwd, ue.log, ue.taskDir],
    ['probe', ['--config', probeCfg], obsCwd, join(tmp, 'obs-unopenable-probe.tsv'), undefined]] as const
  const unopenOf: Record<string, Verdict> = {}
  for (const [entry, args, cwd, log, dir] of unopenable) {
    const before = dir ? ['task.json', 'creators.json', 'creators.raw.json'].map(n => fileText(join(dir, n))) : []
    const r = tobsRun(`${entry} 记录文件打不开`, [S(`${entry}.ts`), ...args], cwd, { status: 1, soft: [0, 2, 3, 4, 5, 6, 7] }, log, { [TOBS_VAR]: unopen })
    if (r.ok) unopenOf[entry] = [r.status === 1 && r.stderr.includes(unopen) && fetchAttempts(log).length === 0 && !existsSync(unopen)
        && (!dir || ['task.json', 'creators.json', 'creators.raw.json'].every((n, i) => fileText(join(dir, n)) === before[i])), `${entry}: ${obsSaid(r, log)}`]
  }
  if (unopenOf.collect) named('collect 的记录文件启动时就打不开：以 1 退出、stderr 说出是哪个文件，一次请求都不发、任务目录一字不改，记录文件也没建出来', ...unopenOf.collect)
  if (unopenOf.enrich) named('enrich 的记录文件启动时就打不开：以 1 退出、stderr 说出是哪个文件，一次请求都不发、任务目录一字不改，记录文件也没建出来', ...unopenOf.enrich)
  if (unopenOf.probe) named('probe 的记录文件启动时就打不开：以 1 退出、stderr 说出是哪个文件，一次请求都不发，记录文件也没建出来', ...unopenOf.probe)
  // 「中途写不进去的，就停在那里，还没发出的请求都不再发」（写的是预留记录：那一次请求也没发）—— 预加载换掉 fs.writeSync：就绪记录照写，写 reserve 记录的那一次回 EIO（手法同上面 save-failed 那一例）
  const mid = obsFixture('write-fails'), midPreload = join(mid.cwd, 'deny-record.mjs'), midMark = join(mid.cwd, 'deny-record.txt')
  writeFileSync(midPreload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const original = fs.writeSync; fs.writeSync = function(fd, data, ...rest) { const bytes = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength); if (fd > 2 && bytes.includes('"kind":"reserve"')) { fs.appendFileSync(${JSON.stringify(midMark)}, 'injected\\n'); throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO', errno: -5, syscall: 'write' }); } return original.call(this, fd, data, ...rest); }; syncBuiltinESMExports(); fs.appendFileSync(${JSON.stringify(midMark)}, 'armed\\n');`)
  const midOn = TOBS_ON()
  const mr = obsResume('collect 记录文件中途写不进去', mid, { ...midOn, NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(midPreload).href)}` }, { status: 1, soft: [0, 2, 3, 4, 5, 6, 7] })
  if (mr.ok && !fileText(midMark).includes('armed')) { failed++; console.error(`  ✗ 记录写不进的注入${SELFCHECK_FIXTURE_MARK}：预加载夹具未成功安装\n${mr.stderr}`) }
  else if (mr.ok) named('记录文件中途写不进去：以 1 退出、stderr 说出是哪个文件，那一次请求不发',
    fileText(midMark).includes('injected') && mr.status === 1 && mr.stderr.includes(String(midOn[TOBS_VAR])) && fetchAttempts(mid.log).length === 0
      && ofKind(mr.records, 'ready').length === 1, obsSaid(mr, mid.log))
})

group('test-observer-save-fault', [], () => {
  const TOBS_ON = tobsSwitch(join(tmp, 'test-observer-save-fault-records'))
  const hits = (records: any[]) => ofKind(records, 'save-fault'), misses = (records: any[]) => ofKind(records, 'save-fault-miss')
  const noSummary = (stdout: string) => Object.keys(summaryOf(stdout)).length === 0   // 收尾表：保存失败 → stdout 无汇总 JSON、退出 6（ADR-193）
  // SP-R 第 1 次＝「每次真实 HTTP 尝试之前，把这次预留写进 task.json 的那次保存」—— 一个请求都发不出去；attempt_id ＝ next_attempt_id ＝ 1
  const mkR = () => obsFixture('spr'), spr = mkR(), ctl = obsFault(spr.cwd, FAULT_OK), bytes = fileText(ctl)
  const r1 = obsResume('collect 注入 SP-R 第 1 次', spr, TOBS_ON(), { status: 6, soft: [0, 1, 2, 3, 7] })
  if (r1.ok) {
    const h = hits(r1.records)
    named('SP-R 命中：退出 6、stdout 没有汇总 JSON、零请求；恰好一条命中记录指着 SP-R 第 1 次，带 attempt_id 1 与搜索端点，not_written 为 true，没有未命中记录',
      r1.status === 6 && noSummary(r1.stdout) && fetchAttempts(spr.log).length === 0 && h.length === 1 && h[0].entry === 'collect'
        && h[0].contract === TOBS_CONTRACT && h[0].point === 'SP-R' && h[0].occurrence === 1 && h[0].attempt_id === 1
        && h[0].endpoint === TT_SEARCH && h[0].not_written === true && misses(r1.records).length === 0, obsSaid(r1, spr.log))
    // 「stderr 报保存失败，原因写明是 .kol-save-fault.json 注入的」「只读，不改也不删」
    named('命中时 stderr 报保存失败并点名 .kol-save-fault.json，控制文件一字不改',
      /保存/.test(r1.stderr) && r1.stderr.includes(FAULT_FILE) && fileText(ctl) === bytes, obsSaid(r1))
    // 那次预留「没能存进任务账」→ 另有一条 save-failed 的 rejected 记录，而 reserved 记录不会有（它只在「预留已经存好之后」写）
    named('SP-R 注入同时留下 reason 为 save-failed 的 rejected 记录，没有 reserved 记录',
      reserves(r1.records, 'rejected').some(o => o.reason === 'save-failed') && reserves(r1.records, 'reserved').length === 0, obsSaid(r1, spr.log))
  }
  // 「只在设了 KOL_TEST_OBSERVER_EVENTS 时生效」「没设这个变量……当前目录里放着 .kol-save-fault.json 也一样」—— 同一目录两跑都没设：
  // 一跑不放控制文件、一跑放着 SP-R 第 1 次，两跑逐字相同、都照常发出那一次请求
  const mkOff = () => obsFixture('spr-off')
  const offCtl = obsResume('collect 没设开关、没放控制文件', mkOff())
  const offFault = obsAgain(mkOff); obsFault(offFault.cwd, FAULT_OK)
  const ro = obsResume('collect 没设开关、放着控制文件', offFault)
  if (offCtl.ok && ro.ok) named('没设记录文件变量时控制文件不起作用：照常请求，stdout、入口写的 stderr、退出码与没放控制文件时逐字相同',
    fetchAttempts(offFault.log).length === 1 && ro.stdout === offCtl.stdout && entryStderr(ro.stderr) === entryStderr(offCtl.stderr) && ro.status === offCtl.status,
    `stderr 相同=${entryStderr(ro.stderr) === entryStderr(offCtl.stderr)}, stdout 相同=${ro.stdout === offCtl.stdout}; ${obsSaid(ro, offFault.log)}\n    对照 ${obsSaid(offCtl)}`)
  // SP-200／SP-N200／SP-NS＝「收到 HTTP 200 之后」「收到非 200 的 HTTP 状态之后」「没拿到 HTTP 状态（例如连不上）之后」的那次保存：
  // 各在恰好一次请求之后命中（假 fetch 的 500 与断连都只打一次），「注入不改变请求的端点、价目、调度和重试次数」
  const finalOf: Record<string, Verdict> = {}
  for (const [point, kind, status] of [['SP-200', undefined, '200'], ['SP-N200', 'bad-body-500', '500'], ['SP-NS', 'no-http-status', 'NO_HTTP_STATUS']] as const) {
    const f = obsFixture(`sp-${point}`); obsFault(f.cwd, { ...FAULT_OK, point })
    const r = obsResume(`collect 注入 ${point} 第 1 次`, f, { ...TOBS_ON(), ...(kind ? { FAKE_FETCH_FAULT_PATH: TT_SEARCH, FAKE_FETCH_FAULT: kind } : {}) }, { status: 6, soft: [0, 1, 2, 3, 7] })
    if (r.ok) finalOf[point] = [r.status === 6 && noSummary(r.stdout) && JSON.stringify(fetchAttempts(f.log)) === JSON.stringify([`${status}\t${TT_SEARCH}`])
        && hits(r.records).length === 1 && hits(r.records)[0].point === point && hits(r.records)[0].occurrence === 1 && hits(r.records)[0].attempt_id === 1
        && hits(r.records)[0].endpoint === TT_SEARCH && hits(r.records)[0].not_written === true && misses(r.records).length === 0, `${point}: ${obsSaid(r, f.log)}`]
  }
  if (finalOf['SP-200']) named('SP-200 在恰好一次 200 之后命中：退出 6、无汇总 JSON，命中记录指着 SP-200、occurrence 1、attempt_id 1、搜索端点、not_written', ...finalOf['SP-200'])
  if (finalOf['SP-N200']) named('SP-N200 在恰好一次 500 之后命中：退出 6、无汇总 JSON，命中记录指着 SP-N200、occurrence 1、attempt_id 1、搜索端点、not_written', ...finalOf['SP-N200'])
  if (finalOf['SP-NS']) named('SP-NS 在恰好一次没拿到状态之后命中：退出 6、无汇总 JSON，命中记录指着 SP-NS、occurrence 1、attempt_id 1、搜索端点、not_written', ...finalOf['SP-NS'])
  // SP-BUD＝「已知额度不足、停下时的断点保存；注入时作者文件和 task.json 都不写」—— 已用 1000/1000 的续跑，没有文件时今天以 3 收尾
  const mkBud = () => obsFixture('spbud', knownCosts(1000, [costEntry(TT_PROFILE, 1000, 1)]), {}, [costPerson()])
  const budCtl = obsResume('collect 额度不足的对照跑', mkBud(), TOBS_ON(), { status: 3, soft: [0, 1, 2, 4, 5, 6, 7] })
  const bud = obsAgain(mkBud); obsFault(bud.cwd, { ...FAULT_OK, point: 'SP-BUD' })
  const budFiles = ['task.json', 'creators.json', 'creators.raw.json'].map(n => join(bud.taskDir, n)), budBefore = budFiles.map(fileText)
  const br = obsResume('collect 注入 SP-BUD 第 1 次', bud, TOBS_ON(), { status: 6, soft: [0, 1, 2, 3, 7] })
  if (budCtl.ok && br.ok) {
    named('SP-BUD 命中：对照跑以 3 收尾，注入跑以 6 收尾、stdout 没有汇总 JSON、零请求，stderr 不说已保存',
      budCtl.status === 3 && br.status === 6 && noSummary(br.stdout) && fetchAttempts(bud.log).length === 0 && !/已保存|已存好/.test(br.stderr), obsSaid(br, bud.log))
    named('SP-BUD 的命中记录没有 attempt_id 与 endpoint，作者文件和 task.json 一字没写',
      hits(br.records).length === 1 && hits(br.records)[0].point === 'SP-BUD' && hits(br.records)[0].occurrence === 1 && hits(br.records)[0].not_written === true
        && !('attempt_id' in hits(br.records)[0]) && !('endpoint' in hits(br.records)[0]) && budFiles.every((p, i) => fileText(p) === budBefore[i]), obsSaid(br))
  }
  // not-reached＝「没到第 k 次」，「seen 是本跑里这个保存点实际出现的次数」：SP-R 第 5 次，而这一跑只发得出 1 次请求 → seen 1
  const mkMiss = () => obsFixture('miss')
  const missCtl = obsResume('collect 未命中的对照跑', mkMiss(), TOBS_ON())
  const miss = obsAgain(mkMiss); obsFault(miss.cwd, { ...FAULT_OK, occurrence: 5 })
  const mr = obsResume('collect 注入 SP-R 第 5 次（到不了）', miss, TOBS_ON())
  if (missCtl.ok && mr.ok) named('没到第 k 次：恰好一条未命中记录，why 是 not-reached、seen 等于实际次数 1；退出码与 stdout 和没有文件时相同，没有命中记录',
    misses(mr.records).length === 1 && misses(mr.records)[0].point === 'SP-R' && misses(mr.records)[0].occurrence === 5 && misses(mr.records)[0].why === 'not-reached'
      && misses(mr.records)[0].seen === 1 && fetchAttempts(miss.log).length === 1 && hits(mr.records).length === 0
      && mr.status === missCtl.status && mr.stdout === missCtl.stdout,
    `stdout 与对照相同=${mr.stdout === missCtl.stdout}; ${obsSaid(mr, miss.log)}\n    对照 ${obsSaid(missCtl)}`)
  // 「这个文件打不开或写不进去时，入口在 stderr 说明原因，以 1 退出」也管退出时那一条：同上 SP-R 第 5 次，预加载只让写未命中记录的那一次回 EIO
  // （手法同 test-observer-events 里「中途写不进去」那一例）；没有这一处故障时这一跑以对照跑的退出码收尾
  const exitW = obsAgain(mkMiss); obsFault(exitW.cwd, { ...FAULT_OK, occurrence: 5 })
  const exitPreload = join(exitW.cwd, 'deny-miss.mjs'), exitMark = join(exitW.cwd, 'deny-miss.txt'), exitOn = TOBS_ON()
  writeFileSync(exitPreload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const original = fs.writeSync; fs.writeSync = function(fd, data, ...rest) { const bytes = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength); if (fd > 2 && bytes.includes('"kind":"save-fault-miss"')) { fs.appendFileSync(${JSON.stringify(exitMark)}, 'injected\\n'); throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO', errno: -5, syscall: 'write' }); } return original.call(this, fd, data, ...rest); }; syncBuiltinESMExports(); fs.appendFileSync(${JSON.stringify(exitMark)}, 'armed\\n');`)
  const er = obsResume('collect 退出时未命中记录写不进去', exitW, { ...exitOn, NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(exitPreload).href)}` }, { status: 1, soft: [0, 2, 3, 4, 5, 6, 7] })
  if (er.ok && !fileText(exitMark).includes('armed')) { failed++; console.error(`  ✗ 未命中记录写不进的注入${SELFCHECK_FIXTURE_MARK}：预加载夹具未成功安装\n${er.stderr}`) }
  else if (er.ok && missCtl.ok) named('退出时未命中记录写不进去：以 1 退出（没有这处故障时是对照跑的退出码）、stderr 说出是哪个文件，记录文件里没有未命中记录',
    fileText(exitMark).includes('injected') && er.status === 1 && missCtl.status !== 1 && er.stderr.includes(String(exitOn[TOBS_VAR]))
      && misses(er.records).length === 0 && ofKind(er.records, 'ready').length === 1, obsSaid(er, exitW.log))
  // invalid-file＝「文件不是合格的 JSON、schema 不对、point 不在上面五个里，或 occurrence 不是正整数」：「文件不合格时不注入、其余照常，读不出的字段写 null」
  // 「读不出的字段写 null」按字段的契约类型读：point 读得出＝五个名字之一，occurrence 读得出＝正整数 k，否则 null；
  // 「seen 是本跑里这个保存点实际出现的次数」—— point 读得出（SP-R）时「其余照常」跑完一次搜索 → 1；point 读不出时没有保存点可数，原文没定，不判。
  // 每项：[tag, 文件内容, 期望 point, 期望 occurrence]
  const invalid: [string, unknown, string | null, number | null][] = [['not-json', '{nope', null, null], ['schema', { ...FAULT_OK, schema: 'kol-save-fault/v0' }, 'SP-R', 1],
    ['point', { ...FAULT_OK, point: 'SP-X' }, null, 1], ['occ-0', { ...FAULT_OK, occurrence: 0 }, 'SP-R', null],
    ['occ-1.5', { ...FAULT_OK, occurrence: 1.5 }, 'SP-R', null], ['occ-str', { ...FAULT_OK, occurrence: '1' }, 'SP-R', null]]
  const invalidOf: Record<string, Verdict> = {}, fieldsOf: Record<string, Verdict> = {}
  for (const [tag, body, point, occurrence] of invalid) {
    const f = obsFixture(`invalid-${tag}`); obsFault(f.cwd, body)
    const r = obsResume(`collect 不合格的控制文件 ${tag}`, f, TOBS_ON())
    if (!r.ok || !missCtl.ok) continue
    const m = misses(r.records)
    invalidOf[tag] = [m.length === 1 && m[0].why === 'invalid-file' && m[0].entry === 'collect' && hits(r.records).length === 0
        && fetchAttempts(f.log).length === 1 && r.status === missCtl.status, `${tag}: ${obsSaid(r, f.log)}`]
    fieldsOf[tag] = [m.length === 1 && m[0].point === point && m[0].occurrence === occurrence && (point === null || m[0].seen === 1),
      `${tag}: 期望 point=${JSON.stringify(point)} occurrence=${JSON.stringify(occurrence)}；${obsSaid(r, f.log)}`]
  }
  // 「恰好一条 why 为 invalid-file 的未命中记录、没有命中记录，照常请求、退出码与没有文件时相同」
  if (invalidOf['not-json']) named('控制文件不是 JSON：恰好一条 invalid-file 未命中记录、没有命中记录，照常请求、退出码与没有文件时相同', ...invalidOf['not-json'])
  if (invalidOf.schema) named('控制文件 schema 不对：恰好一条 invalid-file 未命中记录、没有命中记录，照常请求、退出码与没有文件时相同', ...invalidOf.schema)
  if (invalidOf.point) named('控制文件 point 不在五个里：恰好一条 invalid-file 未命中记录、没有命中记录，照常请求、退出码与没有文件时相同', ...invalidOf.point)
  if (invalidOf['occ-0']) named('控制文件 occurrence 为 0：恰好一条 invalid-file 未命中记录、没有命中记录，照常请求、退出码与没有文件时相同', ...invalidOf['occ-0'])
  if (invalidOf['occ-1.5']) named('控制文件 occurrence 为 1.5：恰好一条 invalid-file 未命中记录、没有命中记录，照常请求、退出码与没有文件时相同', ...invalidOf['occ-1.5'])
  if (invalidOf['occ-str']) named('控制文件 occurrence 是字符串：恰好一条 invalid-file 未命中记录、没有命中记录，照常请求、退出码与没有文件时相同', ...invalidOf['occ-str'])
  // 「读得出的字段照原样、读不出的字段是 null，point 读得出时 seen 是这一跑实际的次数」
  if (fieldsOf['not-json']) named('控制文件不是 JSON 时未命中记录的 point、occurrence 都是 null', ...fieldsOf['not-json'])
  if (fieldsOf.schema) named('控制文件 schema 不对时未命中记录照原样写 point SP-R、occurrence 1，seen 是实际次数 1', ...fieldsOf.schema)
  if (fieldsOf.point) named('控制文件 point 不在五个里时未命中记录的 point 是 null、occurrence 照原样是 1', ...fieldsOf.point)
  if (fieldsOf['occ-0']) named('控制文件 occurrence 为 0 时未命中记录的 occurrence 是 null、point 照原样，seen 是实际次数 1', ...fieldsOf['occ-0'])
  if (fieldsOf['occ-1.5']) named('控制文件 occurrence 为 1.5 时未命中记录的 occurrence 是 null、point 照原样，seen 是实际次数 1', ...fieldsOf['occ-1.5'])
  if (fieldsOf['occ-str']) named('控制文件 occurrence 是字符串时未命中记录的 occurrence 是 null、point 照原样，seen 是实际次数 1', ...fieldsOf['occ-str'])
  // 「只对 collect 生效」：probe 与 enrich 开着开关、当前目录里放着合格的控制文件，不写 save-fault 记录，退出码与没有文件时相同
  const ign = join(tmp, 'obs-ignore-probe'); mkdirSync(ign, { recursive: true })
  const ignCfg = join(ign, 'probe.json'), ignLog = join(ign, 'attempts.tsv')
  writeFileSync(ignCfg, JSON.stringify({ market: 'US', budget_usd: 0.001, tasks: [{ keyword: 'obs-ignore', dimension: 'category', platform: 'tiktok' }] }))
  const mkEnrich = () => obsFixture('ignore-enrich', knownCosts(1000, []), {}, [costPerson()]), en = mkEnrich()
  const ignoreOf: Record<string, Verdict> = {}
  for (const [entry, args, cwd, log, again] of [['probe', ['--config', ignCfg], ign, ignLog, () => rmSync(ignLog, { force: true })],
    ['enrich', ['--dir', en.taskDir], en.cwd, en.log, () => obsAgain(mkEnrich)]] as const) {
    const without = tobsRun(`${entry} 没有控制文件`, [S(`${entry}.ts`), ...args], cwd, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, log, TOBS_ON())
    again(); obsFault(cwd, FAULT_OK)
    const withFile = tobsRun(`${entry} 当前目录有控制文件`, [S(`${entry}.ts`), ...args], cwd, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, log, TOBS_ON())
    if (without.ok && withFile.ok) ignoreOf[entry] = [hits(withFile.records).length === 0 && misses(withFile.records).length === 0
      && withFile.status === without.status && fetchAttempts(log).length >= 1, `${entry}: ${obsSaid(withFile, log)}`]
  }
  if (ignoreOf.probe) named('probe 无视 .kol-save-fault.json：没有 save-fault／save-fault-miss 记录，照常请求，退出码不变', ...ignoreOf.probe)
  if (ignoreOf.enrich) named('enrich 无视 .kol-save-fault.json：没有 save-fault／save-fault-miss 记录，照常请求，退出码不变', ...ignoreOf.enrich)
})

// ---- 崩溃续跑 A / B：业务保存窗口仍要验证，费用窗口由D14持久预留封住 ----
group('crash-resume', [], () => {
  // 第n个假200响应确定触发SIGKILL，状态尚未交还，终态未保存。
  // D14要求盘上已有该次pending，并保留此前终态；D6仍要求此前完成页的业务断点不丢。
  // tsx 壳把孙进程的 SIGKILL 译成 128 + 信号号的退出码（实测记在 ADR-96 第三节），所以杀掉那一跑走 runBoth 照常判。
  // 每条轨迹一个独立 cwd：别处把 tmp/memory/creators.json 截坏之后不恢复，共用会让续跑退 2 而不是 3。
  // 被杀那一跑打不出目录名（summary 在循环之后），按产品名前缀在 output/ 下找。**只数账本里 200 的行**：
  // 假 fetch 每进程到某一次调用会回一个 429（第几次写在 fake-fetch.ts），这几条轨迹每进程的调用数够不到；碰到也只是多一行 429。
  const crashCwd = (name: string) => {
    const cwd = join(tmp, name)
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    return cwd
  }
  /** 账本里关键词搜索的成功次数。端点路径出自 `scripts/providers/tikhub.ts` 的 `searchTikTok`；
   *  只数搜索，不数 profile —— 续跑要补 profile，拿总请求数当判据会把两件事混在一起。 */

  {
    // A：单关键词第一页完成，第二页请求已开始但未取得可供入口结算的状态。
    // 只有一个词，避免F9先补另一个词的第一页，使第二次请求确实验证同一分页断点。
    // 前提：罐头 has_more 为 1，kw0 不进 done，续跑才会再搜它。
    const cwd = crashCwd('crash-a')
    const ledger = join(tmp, 'ledger-a.tsv')
    const observations = join(cwd, 'fetch-events.jsonl')
    const cfg = join(cwd, 'crash-a.json')
    writeFileSync(cfg, JSON.stringify({
      product: 'crasha', market: 'US', target_count: 500, budget_usd: 0.002,
      tasks: [{ keyword: 'kw0', dimension: 'category', platform: 'tiktok' }],
    }))
    const first = runBoth('collect 搜索循环里被杀：进程以 137 结束', [S('collect.ts'), '--config', cfg], cwd,
                          { status: 137 }, { FAKE_FETCH_LEDGER: ledger, FAKE_FETCH_KILL_AFTER_OK: '2',
                            FAKE_FETCH_COST_EVENTS: observations })
    const dir = first.ok ? onlyDir(cwd, 'crasha') : undefined
    if (first.ok && dir === undefined) {
      failed++
      console.error(`  ✗ collect 搜索循环里被杀${SELFCHECK_FIXTURE_MARK}：output/ 下找不到恰好一个 crasha- 目录 —— 夹具没造对`)
    }
    if (dir !== undefined) {
      const disk = jsonFile(join(cwd, dir, 'task.json'))
      const raw = jsonFile(join(cwd, dir, 'creators.raw.json'))
      const nextQuery = fileText(observations).split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter(e => e.kind === 'fetch')[1]?.query
      const nextOffset = nextQuery?.offset
      named('collect 搜索循环里被杀：此前页的作者与分页断点已保存',
        disk?.pages?.[0] === 1 && Number.isSafeInteger(disk?.offsets?.[0]) && disk.offsets[0] > 0
          && nextQuery?.keyword === 'kw0' && nextOffset !== undefined
          && disk.offsets[0] === Number(nextOffset) && disk?.answered?.[0] === 1
          && disk?.found?.[0] === 3 && Array.isArray(raw)
          && raw.some(c => c.platform === 'tiktok' && c.handle === 'techwithsarah'
            && c.recent_posts?.some((p: any) => p.desc === 'Testing the new GaN charger')),
        `task=${JSON.stringify(disk)}, nextOffset=${nextOffset}, raw=${JSON.stringify(raw)}`)
      named('collect 搜索循环里被杀：最后一次预留在盘上且此前终态未丢',
        diskRequests(cwd, dir) === 1 && ledgerLines(ledger, true) === 2
          && disk?.cost_ledger?.pending?.endpoint === TT_SEARCH
          && disk?.cost_ledger?.pending?.unit_micro_usd === 1000
          && disk?.cost_ledger?.entries?.some((e: any) => e.endpoint === TT_SEARCH && e.http_200_count === 1),
        `task=${JSON.stringify(disk)}, attempts=${ledgerLines(ledger, true)}`)
      const second = runBoth('collect 搜索循环里被杀后续跑：未结费用退 2', [S('collect.ts'), '--resume', dir], cwd,
                             { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, { FAKE_FETCH_LEDGER: ledger })
      if (second.ok) {
        named('collect 搜索循环里被杀后续跑：未结占用阻止任何新请求',
              second.status === 2 && ledgerLines(ledger, true) === 2,
              `退出 ${second.status}，账本 200 行 ${ledgerLines(ledger, true)}，应仍是 2`)
        extract('A', diskRequests(cwd, dir), ledger, first.stderr, second.stderr)
      }
    }
  }

  {
    // B：搜索及第一个profile已取得200，第二个profile响应交还前被杀。
    // 即使profile业务结果尚未批量保存，前两次费用终态也不得被清空。
    const cwd = crashCwd('crash-b')
    const ledger = join(tmp, 'ledger-b.tsv')
    const cfg = join(cwd, 'crash-b.json')
    writeFileSync(cfg, JSON.stringify({
      product: 'crashb', market: 'US', target_count: 1, budget_usd: 0.004,
      tasks: [{ keyword: 'kw0', dimension: 'category', platform: 'tiktok' }],
    }))
    const first = runBoth('collect 补 profile 循环里被杀：进程以 137 结束', [S('collect.ts'), '--config', cfg], cwd,
                          { status: 137 }, { FAKE_FETCH_LEDGER: ledger, FAKE_FETCH_KILL_AFTER_OK: '3' })
    const dir = first.ok ? onlyDir(cwd, 'crashb') : undefined
    if (first.ok && dir === undefined) {
      failed++
      console.error(`  ✗ collect 补 profile 循环里被杀${SELFCHECK_FIXTURE_MARK}：output/ 下找不到恰好一个 crashb- 目录 —— 夹具没造对`)
    }
    if (dir !== undefined) {
      const disk = jsonFile(join(cwd, dir, 'task.json'))
      named('collect 补 profile 循环里被杀：历史搜索与profile终态均已保存',
        diskRequests(cwd, dir) === 2 && ledgerLines(ledger, true) === 3
          && [TT_SEARCH, TT_PROFILE].every(endpoint => disk?.cost_ledger?.entries?.some((e: any) =>
            e.endpoint === endpoint && e.http_200_count === 1 && e.unknown_result_count === 0))
          && disk?.cost_ledger?.pending?.endpoint === TT_PROFILE
          && disk?.cost_ledger?.pending?.attempt_id === 3,
        `task=${JSON.stringify(disk)}, attempts=${ledgerLines(ledger, true)}`)
      const second = runBoth('collect 补 profile 循环里被杀后续跑：未结费用退 2', [S('collect.ts'), '--resume', dir], cwd,
                             { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, { FAKE_FETCH_LEDGER: ledger })
      if (second.ok) {
        named('collect 补 profile 循环里被杀后续跑：未结占用阻止任何新请求',
              second.status === 2 && ledgerLines(ledger, true) === 3,
              `退出 ${second.status}，账本 200 行 ${ledgerLines(ledger, true)}，应仍是 3`)
        extract('B', diskRequests(cwd, dir), ledger, first.stderr, second.stderr)
      }
    }
  }
})

// ---- collect：完整采集 + profile 补全 + 同人合并 + 记忆 ----
group('collect', [], () => {
  const taskCfg = join(pipeCwd, 'task.json')
  writeFileSync(taskCfg, JSON.stringify({
    product: 'selfcheck', market: 'US', target_count: 100, budget_usd: 1,
    tasks: [
      { keyword: 'power bank review', dimension: 'category', platform: 'tiktok' },
      { keyword: 'smoothie', dimension: 'scene', platform: 'instagram' },
    ],
  }))
  const collected = runBoth('collect 完整流程', [S('collect.ts'), '--config', taskCfg], pipeCwd)
  if (collected.ok) {
    try { dir = JSON.parse(collected.stdout).dir } catch {}
    const completed = collected.stderr.split('\n').filter(l => l.trimStart().startsWith('✓'))
    named('collect 搜索完成进度保留原任务序号、维度、平台和原词',
      completed.some(l => l.includes('任务 2 · scene · instagram · 关键词「smoothie」')),
      `搜索完成进度实际为 ${JSON.stringify(completed)}`)
    criterion('U8.i')
    // 走到这里说明进程跑起来了、退出码也对，只是 stdout 里没有可解析的 dir
    if (!dir) { failed++; console.error('  ✗ collect 未输出可解析的 dir') }
  }
})

// ---- collect：预算用尽 → 断点 → 续跑 ----
group('collect-resume', [], () => {
  const tightCfg = join(tmp, 'tight.json')
  writeFileSync(tightCfg, JSON.stringify({
    product: 'tight', market: 'US', target_count: 500, budget_usd: 0.002,
    tasks: Array.from({ length: 6 }, (_, i) => ({
      keyword: `kw${i}`, dimension: 'category', platform: 'tiktok',
    })),
  }))
  // 本组的几跑都在只归本组的目录里起，断点目录（`dir`，相对当前目录）落在它底下：原先是 `tmp` 本身，
  // 子进程按相对路径碰得到别族放在 `tmp` 下的任何东西，也写得进别族读的记忆（ADR-212）
  const resumeCwd = join(tmp, 'collect-resume')
  mkdirSync(resumeCwd, { recursive: true })
  const tightOut = run('collect 预算用尽保存断点',
    [S('collect.ts'), '--config', tightCfg], resumeCwd, { status: 3, stream: 'stdout' })
  let tightDir = ''
  if (tightOut !== undefined) { try { tightDir = JSON.parse(tightOut).dir } catch {} }
  const tightTask = tightDir ? join(resumeCwd, tightDir, 'task.json') : ''
  // 断点没落盘、或落盘在读不出来的地方，下面那几条断言就无从跑起 ——
  // 跳过不能算通过，否则 P3.b 可以一直是坏的而这一步照样打勾。
  if (tightOut === undefined) {
    // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
  } else {
    // P3.b 的「保存断点」那一半改成**具名**断言：名字进清册，于是指着入口接线的变异
    // 写得出 `kills`、点得着它（落地 2 第 5 步 · 5b）。原先这里是一句行内散文，点不着。
    // 断点不只要**在**，还要记到**中止那一刻**：`requests` 与这一次实际发出的请求数对得上。
    // 只验「文件存在」太弱 —— 这份语料给 6 个 tiktok 关键词、预算只够两次请求，
    // 第三次搜索在 `run()` 里就抛了；而前两次成功的搜索**每次都调过 `persist()`**
    // （循环里那一处），所以几乎任何坏法下那个文件都在（实测：两条变异都从这条断言下滑过去了）。
    //
    // 两次解析都要兜住：退出码对得上、stdout 却是坏的时候，不兜的那一次会**抛**，
    // 于是本该红的具名断言变成了验证者崩溃，判定看到的是 `crashed` 而不是「被抓到」（#95 评审指出）。
    const saved = Boolean(tightDir) && existsSync(tightTask)
    let tightTaskJson: any
    if (saved) { try { tightTaskJson = JSON.parse(readFileSync(tightTask, 'utf8')) } catch {} }
    let tightSummary: any = {}
    try { tightSummary = JSON.parse(tightOut) } catch {}
    named('collect 预算用尽后留下的断点记到了中止那一刻',
          tightTaskJson !== undefined && tightTaskJson.requests === tightSummary.requests,
          tightTaskJson === undefined ? '断点读不出来'
            : `断点记着 ${tightTaskJson.requests} 次请求，而这一次实际发出了 `
              + `${tightSummary.requests} 次 —— 续跑的预算从断点里这个数起算，`
              + '记少了就等于同一份额度被反复重开，用户在没确认过的情况下超出上限')
    // 断点读不出来时，底下这些诊断全建立在同一份读不出来的文件上 —— 整段跳过。
    // 在这儿再解析一次会**抛**：刚刚红掉的那条具名断言就变成了验证者崩溃，判定看到的是
    // `crashed` 而不是「被抓到」。上一轮堵的是前两处解析，这一处漏了（#95 第二轮评审指出）。
    // 续跑之后那次解析同样兜住 —— 坏了就说「读不出来」，而不是把整个自检掀掉。
    if (tightTaskJson !== undefined) {
      const before = tightTaskJson
      // **续跑的预算要从断点里那个数起算 —— 这是 `D6.a`，不是 `P3.b`。**
      // `D6.a` 逐字：「以 --resume 重入时，task.json 的 done 数组中的索引被跳过；
      // Budget 以已有 requests 初始化，spent 连续不归零。」后半句说的就是这件事。
      // ⚠️ 下面那句认领原先把它列进 `P3.b` 的账里 —— 那是**另一条需求的判据**，
      // 而 `D6.a` 至今没有任何认领（审计逐条报着）。
      //
      // 这一半原先只有下面那条「请求数涨了没有」的散文诊断顶着，而它在结构上分不出两种
      // 起算法：续跑给的额度宽得多，从零起算发的请求只会更多，那条判断照样过
      // （实测：把起算点改成零，整份自检全绿）。
      //
      // 分得开的办法是把额度卡在**只够已经花掉那么多**：起算点对的话第一次请求就超限、
      // 一个请求都不再发；从零起算的话同一份额度被原样重花一遍。
      // ⚠️ 认的是**采集进度**，不是断点里那个请求数 —— 两种起算法下那个数都停在
      // 「额度 ÷ 单价」，恰好相等，拿它断言等于写下一句永远为真的话。
      const stingyLedger = join(tmp, 'stingy-attempts.tsv')
      const stingy = run('collect --resume 额度只够已经花掉的那些',
                         [S('collect.ts'), '--resume', tightDir, '--budget', '0.002'], resumeCwd,
                         { status: 3, stream: 'stdout' }, { FAKE_FETCH_LEDGER: stingyLedger })
      let afterStingy: any
      if (stingy !== undefined) { try { afterStingy = JSON.parse(readFileSync(tightTask, 'utf8')) } catch {} }
      const pagesOf = (t: { offsets?: unknown } | undefined): string =>
        `${t === undefined ? '读不出来' : JSON.stringify(t.offsets)}`
      const pagesBefore = pagesOf(before)
      // ⚠️ 还要求中止那一刻**真的抓到过页**：语料造不出这个前提时两边都空、比较恒真，
      // 这条断言从写下那天起就没验过任何事 —— 那是这个仓库反复栽的形状。
      const measurable = Object.values(before?.offsets ?? {}).some(v => typeof v === 'number')
      named('续跑的额度只够已经花掉的那些时，一个请求都不再发',
            measurable && pagesOf(afterStingy) === pagesBefore && fetchAttempts(stingyLedger).length === 0
              && afterStingy?.requests === before.requests
              && JSON.stringify(afterStingy?.cost_ledger) === JSON.stringify(before.cost_ledger),
            measurable
              ? `采集进度从 ${pagesBefore} 动到了 ${pagesOf(afterStingy)} —— 续跑的预算没有从`
                + '断点里那个数起算，同一份额度被原样重花了一遍，而用户只确认过一次'
              : `中止那一刻的采集进度是 ${pagesBefore} —— 这条断言的前提没造出来，它证不了任何事`)
      const resumed = run('collect --resume 设置新总预算续跑',
                          [S('collect.ts'), '--resume', tightDir, '--budget', '1'], resumeCwd)
      let after: any
      try { after = JSON.parse(readFileSync(tightTask, 'utf8')) } catch {}
      if (resumed === undefined) {
        // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
      } else if (after === undefined) {
        failed++; console.error('  ✗ 续跑之后断点读不出来')
      } else if (after.requests <= before.requests) {
        failed++; console.error('  ✗ 续跑后请求数未增长，断点恢复可能没生效')
      } else if (after.done.length <= before.done.length) {
        failed++; console.error('  ✗ 续跑后已完成关键词数未增长')
      } else {
        console.log(`  ✓ 断点恢复：关键词 ${before.done.length}→${after.done.length}，请求 ${before.requests}→${after.requests}`)
      }
      if (stingy !== undefined && resumed !== undefined) criterion('D6.o')
    }
    // 写在整段之后，不写在「续跑」那一半之前：`P3.b` 逐字要求的每一件事都要跑到过才认领得起
    // ——正本在 `docs/requirements.json` 的 `P3.b`，这里不复述它，也不数它有几件。
    // ⚠️ **原先这里数过**（「四半」），而那张清单与 ADR-70 里同名的那张装的不是同一批东西，
    // 两张都少一件，全仓也没有第三处写下过总数。一个写在散文里的数没有任何东西守着它（ADR-82）。
    // 缺省那个验证者够不到入口，所以这条认领只有自检发得出（落地 3 第一片）。
    // ⚠️ 它原先的显式豁免逐字写的就是这个理由，**落地 4 已经撤掉** —— 现在由硬失败
    // 盯着：只由自检认领的判据没有一条 `by: "selfcheck"` 的负片就红。
    // ⚠️ 这条认领只认 `P3.b`。上面那条紧额度断言守的是 `D6.a`（续跑从断点起算），
    // **不在这条认领里** —— 它另有半句（done 里的索引被跳过）这段夹具没有断言，
    // 认领整条就是把没验的那半也算进来。`D6.a` 今天仍按「没有认领」报着，这是实情。
    // ⚠️ 名下的负片各守各的一件：`M-P3-b` 守断点记的内容（`P3.b`）；
    // `M-D6-m` 守续跑的预算从断点起算、`M-D6-n` 守断点还在契约点名的那个文件名（都是 `D6.a`）。
    // 后一条**由 `P3.b` 这条夹具抓到** —— 违反的是谁、被谁抓到，不必是同一条。
    // 「捕获」今天拿不到负片，理由是判定层的结论，记在 ADR-70；「退出码 3」那件在入口改成设 exitCode 之后
    // enrich 一侧有了负片 `M-P3-h`（`cost-resume` 组那条三行断言抓）；collect 一侧去掉设 3 的那一行，先撞上的是
    // 好几处按「必须退 3」起的跑，判成跑不起来而不是被断言抓到，仍拿不到干净的负片（ADR-213）。
    criterion('P3.d')
  }
})

// ---- enrich：主页近期样本、公开指标、断点文件 ----
group('enrich', ['collect'], () => {
  if (dir) {
    const creatorsPath = join(pipeCwd, dir, 'creators.json')
    const creators = JSON.parse(readFileSync(creatorsPath, 'utf8'))
    // enrich 消费评审正本；这里只补原费用/样本夹具已明确的 fit 输入。
    const reviewPath = join(pipeCwd, dir, 'agent-review.json')
    const reviews = JSON.parse(readFileSync(reviewPath, 'utf8'))
    for (const c of creators) {
      const key = `${c.platform}:${c.handle}`
      reviews.reviews[key] = { account_keys: [key], fit: '✅' }
    }
    writeFileSync(reviewPath, JSON.stringify(reviews, null, 2), 'utf8')

    const out = run('enrich 公开指标完整流程', [S('enrich.ts'), '--dir', dir], pipeCwd)
    const enrichment = join(pipeCwd, dir, 'enrichment.json')
    if (out === undefined) {
      // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
    } else if (!existsSync(enrichment)) { failed++; console.error('  ✗ 未生成 enrichment.json') }
    else {
      const data = JSON.parse(readFileSync(enrichment, 'utf8'))
      const accounts = Object.values(data.accounts ?? {}) as any[]
      if (!accounts.some(a => a.metrics?.median_views?.status === 'measured')) {
        failed++; console.error('  ✗ enrichment.json 没有已测量的中位播放量')
      } else if (!accounts.some(a => a.metrics?.activity_status?.status === 'measured')) {
        failed++; console.error('  ✗ enrichment.json 没有已测量的活跃状态')
      } else if (!out.includes('samples_measured')) {
        failed++; console.error('  ✗ enrich 输出缺少样本状态统计')
      } else console.log('  ✓ enrichment.json 含公开指标与测量状态')

      // 模拟旧版本：原始样本在，但还没有活跃字段。再次 enrich 必须本地补算，不能付费重抓。
      for (const account of accounts) {
        if (!account.metrics) continue
        delete account.metrics.latest_post_at
        delete account.metrics.days_since_last_post
        delete account.metrics.activity_status
      }
      writeFileSync(enrichment, JSON.stringify(data, null, 2), 'utf8')
      const taskPath = join(pipeCwd, dir, 'task.json')
      const beforeRequests = JSON.parse(readFileSync(taskPath, 'utf8')).requests
      const migrationOut = run('enrich 旧样本零请求补算活跃状态', [S('enrich.ts'), '--dir', dir], pipeCwd)
      const afterRequests = JSON.parse(readFileSync(taskPath, 'utf8')).requests
      const migrated = JSON.parse(readFileSync(enrichment, 'utf8'))
      const migratedAccounts = Object.values(migrated.accounts ?? {}) as any[]
      let migrationSummary: any = {}
      if (migrationOut !== undefined) { try { migrationSummary = JSON.parse(migrationOut) } catch {} }
      if (migrationOut === undefined) {
        // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
      } else if (afterRequests !== beforeRequests || migrationSummary.newly_queried !== 0) {
        failed++; console.error('  ✗ 旧样本补算产生了新的 API 请求')
      } else if (!(migrationSummary.locally_recomputed > 0) ||
        !migratedAccounts.some(a => a.metrics?.activity_status)) {
        failed++; console.error('  ✗ 旧样本没有在本地补出活跃状态')
      } else console.log('  ✓ 旧 enrichment 样本零请求补出活跃状态')

      // 第二种旧缓存：活跃字段齐全，但中位数是上一版口径算出来的。这批账号以前
      // 会被整段跳过 —— 交付物里留着旧口径的数，而且看不出区别。见 ADR-13。
      const staleData = JSON.parse(readFileSync(enrichment, 'utf8'))
      let tampered = 0
      for (const account of Object.values(staleData.accounts ?? {}) as any[]) {
        if (account.metrics?.median_views?.status !== 'measured') continue
        account.metrics.median_views.value = 1
        tampered++
      }
      writeFileSync(enrichment, JSON.stringify(staleData, null, 2), 'utf8')
      const staleBefore = JSON.parse(readFileSync(taskPath, 'utf8')).requests
      const staleOut = run('enrich 旧口径缓存零请求纠正', [S('enrich.ts'), '--dir', dir], pipeCwd)
      const staleAfter = JSON.parse(readFileSync(taskPath, 'utf8')).requests
      const fixed = Object.values(
        JSON.parse(readFileSync(enrichment, 'utf8')).accounts ?? {}) as any[]
      let staleSummary: any = {}
      if (staleOut !== undefined) { try { staleSummary = JSON.parse(staleOut) } catch {} }
      if (staleOut === undefined) {
        // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
      } else if (!tampered) {
        // 一个没篡改到任何东西的检查，下面两条断言会无条件通过 —— 那等于没检查。
        failed++; console.error('  ✗ 没有可篡改的中位播放量，这条检查什么都没验')
      } else if (staleAfter !== staleBefore || staleSummary.newly_queried !== 0) {
        failed++; console.error('  ✗ 纠正旧口径缓存产生了新的 API 请求')
      } else if (fixed.some(a => a.metrics?.median_views?.value === 1) ||
        !(staleSummary.locally_recomputed > 0)) {
        failed++; console.error('  ✗ 旧口径缓存没有被就地纠正')
      } else console.log(`  ✓ 旧口径缓存零请求就地纠正（篡改 ${tampered} 个账号）`)

      // 第三种旧缓存：样本记录本身超窗（提供方多返回、在收窄之前写下的那些）。
      // 交付物照着记录自己的说法报样本量，所以记录也必须被收 —— 见 ADR-14。
      const oversized = JSON.parse(readFileSync(enrichment, 'utf8'))
      let padded = 0
      for (const account of Object.values(oversized.accounts ?? {}) as any[]) {
        if (account.sample?.status !== 'measured' || !Array.isArray(account.sample.value)) continue
        for (let i = 0; i < 4; i++) {
          account.sample.value.push({ id: `padded-${i}`, views: 1, likes: 1, comments: 1 })
        }
        account.sample.sample_size = account.sample.value.length
        padded++
      }
      writeFileSync(enrichment, JSON.stringify(oversized, null, 2), 'utf8')
      const padBefore = JSON.parse(readFileSync(taskPath, 'utf8')).requests
      const padOut = run('enrich 超窗样本记录零请求收窄', [S('enrich.ts'), '--dir', dir], pipeCwd)
      const padAfter = JSON.parse(readFileSync(taskPath, 'utf8')).requests
      const trimmed = Object.values(
        JSON.parse(readFileSync(enrichment, 'utf8')).accounts ?? {}) as any[]
      let padSummary: any = {}
      if (padOut !== undefined) { try { padSummary = JSON.parse(padOut) } catch {} }
      const inconsistent = trimmed.filter(a => a.sample?.status === 'measured' &&
        (a.sample.value.length > 12 || a.sample.sample_size !== a.sample.value.length))
      if (padOut === undefined) {
        // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
      } else if (!padded) {
        failed++; console.error('  ✗ 没有可撑大的样本记录，这条检查什么都没验')
      } else if (padAfter !== padBefore || padSummary.newly_queried !== 0) {
        failed++; console.error('  ✗ 收窄样本记录产生了新的 API 请求')
      } else if (inconsistent.length) {
        failed++
        console.error(`  ✗ ${inconsistent.length} 个账号的样本记录与它自己的说法仍不一致`)
      } else console.log(`  ✓ 超窗样本记录零请求收窄（撑大 ${padded} 个账号）`)
    }

    // ---- 崩溃续跑 C：上一账号的业务缓存与下一请求的费用预留都须保存（D6/D14）----
    // 复制为独立夹具，明确放三个 TikTok 账号、完整新账及一致上限，删掉缓存。
    // 每个主页作品端点 0.001，0.002 正好够两个；不能只把旧 requests 改零而留下旧账。
    // 第一跑：第一个账号查完落盘，在第二个账号的 200 那一瞬被杀。
    // 第二跑同一条命令拒绝未结费用，不重新查询第二个账号。
    const crashDir = `${dir}-crash`
    cpSync(join(pipeCwd, dir), join(pipeCwd, crashDir), { recursive: true })
    const crashTaskFile = join(pipeCwd, crashDir, 'task.json')
    const crashTask = existsSync(crashTaskFile)
      ? JSON.parse(readFileSync(crashTaskFile, 'utf8')) as Record<string, unknown> : undefined
    if (!crashTask) {
      failed++
      console.error(`  ✗ enrich 两个账号之间被杀${SELFCHECK_FIXTURE_MARK}：复制出来的目录里没有 task.json，改不了预算 —— 夹具没造对`)
    } else {
      crashTask.budget_usd = 0.002
      Object.assign(crashTask, knownCosts(2000, []))
      writeFileSync(crashTaskFile, JSON.stringify(crashTask, null, 2))
      const crashPeople = Array.from({ length: 3 }, (_, i) => costPerson('tiktok', `crash_${i}`))
      for (const file of ['creators.json', 'creators.raw.json'])
        writeFileSync(join(pipeCwd, crashDir, file), JSON.stringify(crashPeople))
      writeFileSync(join(pipeCwd, crashDir, 'agent-review.json'), JSON.stringify({ version: 1,
        updated_at: '2026-01-01T00:00:00.000Z', rounds: [],
        reviews: Object.fromEntries(crashPeople.map(c => [`${c.platform}:${c.handle}`,
          { account_keys: [`${c.platform}:${c.handle}`], fit: '✅' }])) }))
      rmSync(join(pipeCwd, crashDir, 'enrichment.json'), { force: true })
      const ledgerC = join(pipeCwd, 'ledger-c.tsv')
      const diskC = () => requestsOnDisk(crashTaskFile)
      const firstC = runBoth('enrich 两个账号之间被杀：进程以 137 结束', [S('enrich.ts'), '--dir', crashDir], pipeCwd,
                             { status: 137 }, { FAKE_FETCH_LEDGER: ledgerC, FAKE_FETCH_KILL_AFTER_OK: '2' })
      if (firstC.ok) {
        const disk = jsonFile(crashTaskFile)
        const cached = jsonFile(join(pipeCwd, crashDir, 'enrichment.json'))?.accounts
        named('enrich 两个账号之间被杀：已完成账号的样本缓存已保存',
          cached?.['tiktok:crash_0']?.sample?.status === 'measured'
            && cached['tiktok:crash_0'].sample.value.length === 12
            && cached['tiktok:crash_1'] === undefined,
          `accounts=${JSON.stringify(cached)}`)
        named('enrich 两个账号之间被杀：最后一次预留在盘上且此前终态未丢',
          diskC() === 1 && ledgerLines(ledgerC, true) === 2
            && disk?.cost_ledger?.pending?.endpoint === TT_POSTS
            && disk?.cost_ledger?.pending?.unit_micro_usd === 1000
            && disk?.cost_ledger?.entries?.some((e: any) => e.endpoint === TT_POSTS && e.http_200_count === 1),
          `task=${JSON.stringify(disk)}, attempts=${ledgerLines(ledgerC, true)}`)
        const secondC = runBoth('enrich 两个账号之间被杀后续跑：未结费用退 2', [S('enrich.ts'), '--dir', crashDir], pipeCwd,
                                { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, { FAKE_FETCH_LEDGER: ledgerC })
        if (secondC.ok) {
          named('enrich 两个账号之间被杀后续跑：未结占用阻止任何新请求',
                secondC.status === 2 && ledgerLines(ledgerC, true) === 2,
                `退出 ${secondC.status}，账本 200 行 ${ledgerLines(ledgerC, true)}，应仍是 2`)
          extract('C', diskC(), ledgerC, firstC.stderr, secondC.stderr)
        }
      }
    }
  }
})

// ---- render：算分、分层、CSV、HTML、记忆写回 ----
group('render', ['collect', 'enrich'], () => {
  // **整段一起守住,不是只守第一条链。** 这一段往下每一条断言读的都是这次 render 的
  // 产出物,只在第一条链前面判空的话,后面几条兄弟断言照样会跑 —— 轻则拿上一次的
  // 陈旧产物报「✓」,重则 `readFileSync` 直接抛,自检连末尾那句汇总都打不出来
  // （#94 评审指出；本文件另外两处同一形状,改法相同）。
  rendered = dir ? run('render 完整产出', [S('render.ts'), '--dir', dir], pipeCwd) : undefined
  if (dir && rendered !== undefined) {
    const csv = join(pipeCwd, dir, 'kol.csv')
    const html = join(pipeCwd, dir, 'report.html')
    if (!existsSync(csv)) { failed++; console.error('  ✗ 未生成 CSV') }
    else {
      const buf = readFileSync(csv)
      if (buf[0] !== 0xef || buf[1] !== 0xbb || buf[2] !== 0xbf) {
        failed++; console.error('  ✗ CSV 缺少 UTF-8 BOM（违反 D5）')
      } else console.log('  ✓ CSV 带 BOM')
      if (!buf.toString('utf8').includes('未查询')) {
        failed++; console.error('  ✗ CSV 未出现「未查询」—— P1 的三档区分没到达产出物')
      } else console.log('  ✓ CSV 区分「未查询」与空值')
    }
    const xlsx = join(pipeCwd, dir, 'kol.xlsx')
    if (!existsSync(xlsx)) { failed++; console.error('  ✗ 未生成 xlsx') }
    else {
      const b = readFileSync(xlsx)
      if (b.subarray(0, 2).toString() !== 'PK') { failed++; console.error('  ✗ xlsx 不是 ZIP 容器') }
      else if (!b.toString('latin1').includes('xl/worksheets/sheet3.xml')) {
        failed++; console.error('  ✗ xlsx 缺 sheet（应为 A/B/C 三个）')
      } else console.log('  ✓ xlsx 三个 sheet 齐全')
    }
    const metaPath = join(pipeCwd, dir, 'meta.json')
    if (!existsSync(metaPath)) { failed++; console.error('  ✗ 未生成 meta.json') }
    else {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
      named('meta 关键词行保留原任务下标',
        JSON.stringify(meta.keywords?.map((k: any) => k.task_index)) === '[0,1]',
        `meta 关键词下标实际为 ${JSON.stringify(meta.keywords?.map((k: any) => k.task_index))}`)
      const activity = meta.capabilities?.creator_activity
      if (!activity || activity.measured + activity.unavailable + activity.unqueried !== activity.total) {
        failed++; console.error('  ✗ meta.json 缺少完整的 creator_activity 三态统计')
      } else console.log('  ✓ meta.json 含 creator_activity 三态统计')
      // 上面那条只看一个能力，而且**恒等式本身盖不住要防的那件事**：把 unqueried 并进
      // unavailable，三项之和照样等于 total，报表上却再也分不出「没查」和「查了测不出」。
      // 所以这里加两层，各管一件事：**这一条**把平账铺到每个能力上（哪一个漏项都报得出名字），
      // **下一条**才是冲着并桶去的 —— 并桶时这一条仍然全绿，只有下一条会红。
      //
      // ⚠️ 下一条不是「三个桶都得有人」。那个写法试过，**并桶之后照样全绿** ——
      // 六个能力里有两个（邮箱验证、受众地域）的计数另算、不走被并掉的那个函数（今天都在 scripts/lib/capability-counts.ts），它们把全局的和撑住了
      // （ADR-90 第三节）。所以下一条钉的是场景，不是求和。
      const caps: Array<[string, Record<string, number>]> = Object.entries(meta.capabilities ?? {})
      const offBooks = caps.filter(([, v]) => v.measured + v.unavailable + v.unqueried !== v.total)
      named('每个能力的三态各自平账', caps.length > 0 && offBooks.length === 0,
        `对不上账的是 ${offBooks.map(([k]) => k).join('、') || '（一个能力都没报出来）'}`)
      // 这一跑没有配置报价层，所以 collaboration_quote 是**一个人都没查过** ——
      // 整数必须落在 unqueried 上。并桶的那一刻它会跑到 unavailable 去，
      // 而恒等式对此一声不吭：上面那两条在并桶时照样全绿，只有这一条会红。
      // 挑它而不挑别的：这一跑里只有它既走 countMeasurements、又整份是「没查过」。
      const quote = meta.capabilities?.collaboration_quote
      named('「没查过」没被并进「查了测不出」', quote !== undefined && quote.unqueried === quote.total,
        `这一跑没配报价层，collaboration_quote 应当整份记在 unqueried，实际 ${JSON.stringify(quote)}`)
      // P5.h：这条自检的管线不配置邮箱/地域增强层，
      // enriched 必须是 false —— 公开指标不能把邮箱/受众增强伪装成已完成。
      if (meta.enriched !== false) {
        failed++; console.error('  ✗ meta.json 的 enriched 不实 —— 未配置邮箱/地域增强却报 true（P5.h）')
      } else console.log('  ✓ meta.json 的 enriched 如实（未配置外部增强层时为 false）')
    }
    if (!existsSync(html)) { failed++; console.error('  ✗ 未生成 HTML') }
    else {
      const h = readFileSync(html, 'utf8')
      if (!h.includes('未做有效性验证')) {
        failed++; console.error('  ✗ HTML 缺少数据边界声明（违反 P5）')
      } else console.log('  ✓ HTML 含数据边界声明')
      if (!h.includes('不是假粉率') || !h.includes('公开指标')) {
        failed++; console.error('  ✗ HTML 缺少公开指标或其边界声明（违反 U7/P5）')
      } else console.log('  ✓ HTML 展示公开指标且声明不是假粉率')
      if (!h.includes('活跃状态') || !h.includes('最后发布')) {
        failed++; console.error('  ✗ HTML 缺少 KOL 活跃状态（违反 D10/U7）')
      } else console.log('  ✓ HTML 展示 KOL 活跃状态')
      // 生产入口采用 U10；U9.a 的旧公共单层行为仍由原需求测试守住。
      const buttons = h.match(/<button\b[^>]*>/g) ?? []
      const hasDefaultAll = (filter: string) => buttons.some(button =>
        /class="[^"]*\btab\b[^"]*"/.test(button) && /class="[^"]*\bon\b[^"]*"/.test(button) &&
        button.includes(`data-filter="${filter}"`) && button.includes('data-value="all"') &&
        button.includes('aria-pressed="true"'))
      if (!hasDefaultAll('priority') || !hasDefaultAll('tier') || !h.includes('data-tier=')) {
        failed++; console.error('  ✗ HTML 缺默认全部双筛选按钮或卡片 data-tier（U10 结构检查）')
      } else if (h.includes('scrollIntoView')) {
        failed++; console.error('  ✗ HTML 含 scrollIntoView（U10）')
      } else console.log('  ✓ HTML 双筛选结构齐全且未含 scrollIntoView')
    }

    // P5.h、P5.f 端到端，**不认领判据**（两条都由 test.ts 认领）：盘上名单人人带着
    // email_verified，而这条自检的管线不配置任何外部增强层 —— enriched 照样是 false，
    // 那句「未做有效性验证」照样要印，meta.json 也不能把它记作邮箱已验证（ADR-150）。
    // 值写 false，换成 true 结论一样；它是什么意思不在这里定。**每个人都写上**：只写一个人时
    // measured 本来就小于总数，那句声明照印，P5.f 那一半测不到。负片 M-P5-z 点后两条；
    // 第一条的判定在 report.ts，由 test.ts 认领 P5.h 的那两条与 M-P5-y 守着。
    const cPath = join(pipeCwd, dir, 'creators.json')
    const pristine = readFileSync(cPath, 'utf8')
    const patched = JSON.parse(pristine)
    for (const c of patched) c.email_verified = false
    writeFileSync(cPath, JSON.stringify(patched, null, 2), 'utf8')
    const reRendered = run('render 名单人人带着 email_verified、没配外部增强层',
                           [S('render.ts'), '--dir', dir], pipeCwd)
    // 读也放进判空里：没跑起来时读到的是上一次留下的产出物，拿它判会把功劳记错
    if (reRendered !== undefined) {
      // 前提：交付名单不空、人人都还带着这个值。名单空了（总数为 0）或值在路上被丢掉，
      // 下面三条照样全绿，却什么也没证明。三处读都兜住，不让自检崩：名单读不出来算前提没造出来，
      // meta.json 与报告读不出来红在具名断言上
      let delivered: any, rerenderedMeta: any, rerenderedHtml = ''
      try { delivered = JSON.parse(readFileSync(cPath, 'utf8')) } catch {}
      try { rerenderedMeta = JSON.parse(readFileSync(metaPath, 'utf8')) } catch {}
      try { rerenderedHtml = readFileSync(html, 'utf8') } catch {}
      const carried = Array.isArray(delivered) && delivered.length > 0 &&
        delivered.every((c: any) => c.email_verified === false)
      if (!carried) {
        failed++
        // 记号在这儿：前提没造出来是夹具废了，不是断言说了话 —— 照旧点着三条的名字红，
        // M-P5-z 会拿这份空证据记成被抓到（process/4-VERIFY.md「夹具没造对也不算抓到」，
        // 同 endPath 的先例）。所以单报这一行，三条不判
        console.error(`  ✗ 名单人人带着 email_verified 的夹具${SELFCHECK_FIXTURE_MARK}：前提没造出来 —— `
                      + '交付名单是空的、读不出来，或有人没带着 email_verified，依赖它的三条断言没判')
      } else {
        named('名单人人带着 email_verified、没配外部增强层 → meta.json 的 enriched 仍为 false',
          rerenderedMeta?.enriched === false,
          `enriched 实际为 ${JSON.stringify(rerenderedMeta?.enriched)} —— 没配增强层却声称跑过（P5.h）`)
        named('名单人人带着 email_verified、没配外部增强层 → 报告照样声明邮箱未做有效性验证',
          rerenderedHtml.includes('未做有效性验证'),
          '报告里没有「未做有效性验证」—— 一个地址都没验证过，这句数据边界声明却不见了（P5.f）')
        const verification = rerenderedMeta?.capabilities?.email_verification
        named('名单人人带着 email_verified、没配外部增强层 → meta.json 不把它记作邮箱已验证',
          verification?.measured === 0 && verification?.unqueried === verification?.total,
          `email_verification 实际为 ${JSON.stringify(verification)} —— 没有验证层，measured 应为 0、全数记在 unqueried`)
      }
    }
    // 复位：后面几段接着用这个任务目录，交付物与产出物都要回到原先的样子。
    writeFileSync(cPath, pristine, 'utf8')
    // 这一处不判空：它后面没有派生断言，跑不起来时 runBoth 已经带记号报过一次，
    // 再加一道判空只会多一层缩进而不多守住任何东西。
    run('render 复位（名单回到原样）', [S('render.ts'), '--dir', dir], pipeCwd)
  }
})

// ---- 名单排序的 P1.h 端到端跑一遍：交付的 CSV 与 xlsx 里真是这个顺序（ADR-92 第 101 行那张欠条）----
// 规则本身由 scripts/test.ts 在单元层断言、M-P1-m／M-P1-n 守着；那两条跑的是缺省那个验证者，
// render 写交付物时用的是不是这个比较器、排完有没有被别的步骤打乱，它们够不到。本组读交付的文件核顺序，
// 只看文件里最后是什么顺序，不分是哪一处排的。负片 M-P1-ai 把几处排序共用的比较器 byFollowers 改成恒返回 0，
// 几处一起失守，证的是下面两条产物断言能红；它不单独证明 render 里每一处排序调用都接着 —— 只拿掉 render.ts
// 里紧跟 `rankCreators` 的那一处 `sortForReviewOutput` 照绿（`rankCreators` 已经排过），见 ADR-92 末尾。
// 三个人同平台、都是 ✅ 但没有邮箱（都落 B 层）、都没有有效建议，粉丝数分别是 0、未查询、100：
// 100 和 0 都在计分区间外，其余字段一样，于是同分，先后只剩 P1.h 那一档在定。
// 期望照 P1.h 原文写死：已查到且不是 0 → 未查询 → 确实是 0。同一组人按 ADR-92 第三节正序、逆序各写进名单一次，
// 两次都要求这个结论：只交逆序的话，一个只把名单倒过来的实现照样绿；只交正序的话，比较器不排粉丝数时
// 排序稳定、原样留着输入顺序，照样绿。账号名故意取成期望顺序既不是字母序也不是字母倒序 —— 哪一步按账号名
// 重排，这组照样红。交付物里三个人不同层、不同分、缺人或多人，先后就轮不到 P1.h 来定 —— 那是夹具没造对，
// 带夹具记号报，不算排序红了；文件读不出来、解不开同样。
// 两样文件各读各的，都不调用生产的排序与格式化：CSV 按引号规则逐字符解（字段里的逗号、引号、换行都认）；
// xlsx 只解 ZIP 的中央目录、workbook.xml 与它的关系表找到 B 层那张表，再按单元格引用读表头与各行
// （共享字符串、内联字符串都认）。xlsx 单独断一条：它由 buildSheets 按层分表、表内再排一遍，和 CSV 不是同一句排序。
group('render-order', [], () => {
  const known = costPerson('tiktok', 'order_c_known', { followers: 100 })
  const unqueried = costPerson('tiktok', 'order_a_unqueried', { followers: undefined })
  const zero = costPerson('tiktok', 'order_b_zero', { followers: 0 })
  const want = ['order_c_known', 'order_a_unqueried', 'order_b_zero']

  const csvTable = (text: string): string[][] => {
    const rows: string[][] = []
    let row: string[] = [], cell = '', quoted = false
    for (let i = 0; i < text.length; i++) {
      const c = text[i]
      if (quoted) {
        if (c !== '"') cell += c
        else if (text[i + 1] === '"') { cell += '"'; i++ }
        else quoted = false
      } else if (c === '"') quoted = true
      else if (c === ',') { row.push(cell); cell = '' }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++
        row.push(cell); rows.push(row); row = []; cell = ''
      } else cell += c
    }
    if (quoted) throw new Error('有一个引号没闭合')
    if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
    return rows
  }
  const decode = (s: string) => s.replace(/&#(x[0-9a-f]+|\d+);|&(amp|lt|gt|quot|apos);/gi, (_, n: string | undefined, e: string) =>
    n ? String.fromCodePoint(n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : Number(n))
      : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()])
  const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1]
  const unzip = (b: Buffer): Map<string, string> => {
    let end = b.length - 22
    while (end >= 0 && b.readUInt32LE(end) !== 0x06054b50) end--
    if (end < 0) throw new Error('找不到 ZIP 的目录结束记录')
    const out = new Map<string, string>()
    let at = b.readUInt32LE(end + 16)
    for (let n = b.readUInt16LE(end + 10); n > 0; n--) {
      if (b.readUInt32LE(at) !== 0x02014b50) throw new Error('ZIP 中央目录项不对')
      const method = b.readUInt16LE(at + 10), size = b.readUInt32LE(at + 20), nameLen = b.readUInt16LE(at + 28)
      const local = b.readUInt32LE(at + 42), name = b.subarray(at + 46, at + 46 + nameLen).toString('utf8')
      if (b.readUInt32LE(local) !== 0x04034b50) throw new Error('ZIP 本地项不对')
      if (method !== 0 && method !== 8) throw new Error(`不认得的压缩方法 ${method}`)
      const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28), data = b.subarray(start, start + size)
      out.set(name, (method === 8 ? inflateRawSync(data) : data).toString('utf8'))
      at += 46 + nameLen + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32)
    }
    return out
  }
  // B 层那张表的各行（第一行是表头），一格一个字符串，按单元格引用的列号落位
  const xlsxTierB = (b: Buffer): string[][] => {
    const files = unzip(b)
    const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(m => decode(m[1])).join('')
    const shared = [...(files.get('xl/sharedStrings.xml') ?? '').matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)].map(m => texts(m[1]))
    const targets = new Map([...(files.get('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b[^>]*>/g)]
      .map(m => [attr(m[0], 'Id'), attr(m[0], 'Target')]))
    const sheets = [...(files.get('xl/workbook.xml') ?? '').matchAll(/<sheet\b[^>]*>/g)]
      .map(m => ({ name: decode(attr(m[0], 'name') ?? ''), target: targets.get(attr(m[0], 'r:id')) }))
      .filter(s => s.name.startsWith('B级'))
    if (sheets.length !== 1 || sheets[0].target === undefined) throw new Error(`名字以「B级」开头、指得到表的有 ${sheets.length} 张`)
    const target = sheets[0].target.startsWith('/') ? sheets[0].target.slice(1) : `xl/${sheets[0].target}`
    const xml = files.get(target)
    if (xml === undefined) throw new Error(`关系表指的 ${target} 不在包里`)
    return [...xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map(row => {
      const cells: string[] = []
      for (const c of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = attr(c[1], 'r')?.match(/^([A-Z]+)\d+$/)?.[1]
        if (ref === undefined) throw new Error('有一格没写单元格引用')
        const col = [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1
        const body = c[2] ?? '', type = attr(c[1], 't'), v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1]
        cells[col] = type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? texts(body) : decode(v ?? '')
      }
      return Array.from(cells, x => x ?? '')
    })
  }
  // 一份交付物读出来的表 → 三个人的先后；读不出来、或三个人没落在同一层同一分，交回为什么不算数
  const orderIn = (file: string, read: () => string[][]): { order: string[] } | { unfit: string } => {
    let table: string[][]
    try { table = read() } catch (e) { return { unfit: `${file} 读不出来：${e instanceof Error ? e.message : String(e)}` } }
    const [head = [], ...body] = table
    const col = (name: string) => head.indexOf(name)
    if (col('handle') < 0 || col('tier') < 0 || col('score') < 0) return { unfit: `${file} 的表头里找不到 handle／tier／score：${JSON.stringify(head)}` }
    const order = body.map(row => row[col('handle')])
    const tierScore = new Set(body.map(row => `${row[col('tier')]}/${row[col('score')]}`))
    if (body.length !== want.length || JSON.stringify([...order].sort()) !== JSON.stringify([...want].sort()))
      return { unfit: `${file} 里的人不是夹具写进去的那三个：${JSON.stringify(order)}` }
    if (tierScore.size !== 1 || ![...tierScore][0].startsWith('B/'))
      return { unfit: `${file} 里三个人没落在同一层（B）同一分：${JSON.stringify([...tierScore])}` }
    return { order }
  }
  const noBom = (s: string) => s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
  type Got = ReturnType<typeof orderIn>
  const runs: { input: string; csv: Got; xlsx: Got }[] = []
  for (const [input, slug, people] of [['逆序', 'reversed', [zero, unqueried, known]], ['正序', 'forward', [known, unqueried, zero]]] as const) {
    const f = costFixture(`render-order-${slug}`, knownCosts(1000, []), { budget_usd: 0.001 }, [...people])
    const r = runBoth(`render 只差粉丝数三档的三个人（${input}写进名单）`, [S('render.ts'), '--dir', f.taskDir], f.cwd,
      undefined, costEnv(f.log))
    if (!r.ok) return
    runs.push({ input,
      csv: orderIn('kol.csv', () => csvTable(noBom(readFileSync(join(f.taskDir, 'kol.csv'), 'utf8')))),
      xlsx: orderIn('kol.xlsx', () => xlsxTierB(readFileSync(join(f.taskDir, 'kol.xlsx')))) })
  }
  for (const run of runs) for (const got of [run.csv, run.xlsx]) if ('unfit' in got) {
    failed++
    console.error(`  ✗ 名单排序夹具${SELFCHECK_FIXTURE_MARK}：${run.input}写进名单的那一份，${got.unfit} —— 先后轮不到 P1.h 来定，夹具没造对`)
  }
  // 两份都过了夹具那一关才判；两份读回的都得是 P1.h 那个顺序
  const verdict = (pick: (run: typeof runs[number]) => Got) => {
    const got = runs.map(run => ({ input: run.input, got: pick(run) }))
    if (!got.every(g => 'order' in g.got)) return undefined
    const orders = got.map(g => ({ input: g.input, order: (g.got as { order: string[] }).order }))
    return { pass: orders.every(o => JSON.stringify(o.order) === JSON.stringify(want)),
      said: orders.map(o => `${o.input}写进名单时读回 ${JSON.stringify(o.order)}`).join('；') }
  }
  const csv = verdict(run => run.csv), xlsx = verdict(run => run.xlsx)
  if (csv) named('render 交付的 CSV 里，同层同分的人按粉丝数三档排：已查到且不是 0 → 未查询 → 确实是 0',
    csv.pass, `CSV：${csv.said}`)
  if (xlsx) named('render 交付的 xlsx 里，B 层那张表上同层同分的人也按粉丝数三档排',
    xlsx.pass, `xlsx 那张表：${xlsx.said}`)
  if (csv && xlsx) criterion('P1.h')
})

// ---- 回归：collect → render → --resume 之后，已采集的人必须还在 ----
group('resume-after-render-keeps-creators', ['collect', 'render'], () => {
  // 早先 creators.json 一个文件身兼两职：既是 --resume 的输入，又是过滤后的交付物。
  // render 把这批人写进记忆后再续跑，记忆过滤判定「本产品已推荐过」，交付物被清成
  // 空数组 —— 已经付费采集的数据不可恢复地消失。触发路径不冷门：用户看完报告说
  // 「人不够，再多找点」，Agent 就会去跑 --resume。
  // 这一段验的是「render 之后再续跑，已采集的人还在」—— render 没跑起来它就无从验起
  if (dir && rendered !== undefined) {
    const deliverable = join(pipeCwd, dir, 'creators.json')
    const rawPath = join(pipeCwd, dir, 'creators.raw.json')
    const before = JSON.parse(readFileSync(deliverable, 'utf8')).length
    const afterRender = run('collect --resume（在 render 之后）',
                            [S('collect.ts'), '--resume', dir, '--budget', '1'], pipeCwd)

    if (afterRender === undefined) {
      // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
    } else if (!existsSync(rawPath)) {
      failed++; console.error('  ✗ 缺少采集累加器 creators.raw.json')
    } else {
      const after = JSON.parse(readFileSync(deliverable, 'utf8')).length
      const rawN = JSON.parse(readFileSync(rawPath, 'utf8')).length
      if (rawN < before) { failed++; console.error(`  ✗ 累加器缩水 ${before}→${rawN}`) }
      else if (!after) { failed++; console.error(`  ✗ render 之后续跑把交付物清空了（${before}→0）`) }
      else console.log(`  ✓ render 后续跑数据未丢：交付物 ${before}→${after}，累加器 ${rawN}`)
    }
  }
})

// ---- 记忆读不出来：不产出名单、不覆盖原文件、逃生口要显式打出来（ADR-15）----
group('memory', ['collect', 'render'], () => {
  // 触发它的不是天灾 —— 这个产品要求运营手改 memory/creators.json 来标 contacted，
  // 手改 JSON 就是最常见的损坏来源。原实现在这里退化成空记忆，于是打扰过的人
  // 重新进名单，紧接着 render 又拿一份「谁都没联系过」的记忆盖掉原文件。
  // 同样依赖上面那次 render：memory/creators.json 是它写回来的。
  // 不带这个前置条件的话，render 没跑起来时下一行 readFileSync 直接抛 ——
  // **自检整个死掉，连末尾那句失败汇总都打不出来**（#94 评审指出，实测两版都会死）
  if (dir && rendered !== undefined) {
    const memFile = join(pipeCwd, 'memory', 'creators.json')
    const healthy = readFileSync(memFile, 'utf8')
    const broken = healthy.slice(0, Math.floor(healthy.length * 0.6))
    writeFileSync(memFile, broken, 'utf8')

    const deliverable = join(pipeCwd, dir, 'creators.json')
    const beforeList = readFileSync(deliverable, 'utf8')

    // ADR-193：读不出记忆单独退 7，不与输入问题的 2 混在一起；别的退出码交给下面这条具名断言判
    const memRun = runBoth('collect 记忆读不出来时不产出名单',
                       [S('collect.ts'), '--resume', dir, '--budget', '1'], pipeCwd,
                       { status: 7, soft: [0, 1, 2, 3, 4, 5, 6] })
    if (memRun.ok) named('collect 记忆读不出来以退出码 7 结束（不是输入问题的 2），stdout 不出汇总',
      memRun.status === 7 && memRun.stdout.trim() === '', `退出=${memRun.status}，stdout=${memRun.stdout.slice(0, 200)}`)
    const stderr = memRun.ok && memRun.status === 7 ? memRun.stderr : undefined
    // 整段一起守住 —— 下面四条断言全都依赖这一次中止。逐条判空的写法里第三条
    // 会判出**假绿**：`stderr` 为空时两个布尔都是 false，`budgetGone !== cmdHasBudget`
    // 不成立，于是它在进程失败之后打了一个 ✓（#94 评审指出）
    if (stderr !== undefined) {
      if (!stderr.includes('--ignore-memory') || !stderr.includes('--resume')) {
        failed++
        console.error('  ✗ 中止时没有告诉用户怎么往下走 —— 一条人照做不了的报错等于没报')
      } else console.log('  ✓ 中止时给出了修复与强出名单两条路')
      // 这一轮采集已经跑完，所以续跑确实不花钱 —— 但那句话必须是**算出来的**，
      // 不是无条件写死的。还有关键词没跑完时它要说的是相反的话（ADR-22）。
      if (!stderr.includes('续跑不产生新的请求') && !stderr.includes('续跑会继续发请求')) {
        failed++
        console.error('  ✗ 没有说清续跑的代价 —— 或者把「已抓到的不重抓」写成了「续跑免费」')
      } else console.log('  ✓ 续跑的代价按实际剩余工作量说话')
      // 钱不够付下一次请求时，光 --resume 会再退 3（F7.d、D13）；
      // 无待查项时不该要求改额，有「剩下的钱也不够付下一次请求了」这句时修复命令必须带 --budget，两者同进同出。
      const budgetInsufficient = /剩下的钱也不够付下一次请求/.test(stderr)
      const cmdHasBudget = /修好它再跑:.*--budget <新总上限>/.test(stderr)
      if (budgetInsufficient !== cmdHasBudget) {
        failed++
        console.error('  ✗ 恢复命令与预算状态不一致 —— 用户照着敲会立刻再撞一次退出码 3')
      } else console.log('  ✓ 恢复命令按预算状态决定要不要带 --budget')
      if (readFileSync(deliverable, 'utf8') !== beforeList) {
        failed++; console.error('  ✗ 中止时仍改写了交付物 creators.json')
      } else console.log('  ✓ 中止未触碰交付物')
    }

    // ---- 收尾那句话：两种剩余工作量各真跑一遍（D6.e 的入口那一半，今 D6.q）----
    // 说哪一句、两个剩余量怎么数，都由 scripts/test.ts 断言；这里验的是**入口真的
    // 调了它**。上面那条老断言用的是「两句里出现一句」的或，两支对调它照样绿 ——
    // 而这一段的接线至今没有变异守着：变异缺省跑的是 scripts/test.ts，够不到入口脚本
    // （改跑自检的那条路要在变异上写 by，这一处还没写，ADR-70）。
    // 记忆此刻仍是坏的，所以两次都会走到收尾中止那条路（退出码 2）。
    //
    // 没活可干：target_count 给 1，达标提前停下 —— 三个关键词都在第一轮问过了第一页
    // （F9），第一页之后照旧按达标停，所以续跑一个都不会抓（D6.g）；
    // profile 也在这一轮补全过了（D6.d）。
    const zeroCfg = join(pipeCwd, 'zero.json')
    writeFileSync(zeroCfg, JSON.stringify({
      product: 'zero', market: 'US', target_count: 1, budget_usd: 1,
      tasks: Array.from({ length: 3 }, (_, i) => ({
        keyword: `zk${i}`, dimension: 'category', platform: 'tiktok',
      })),
    }))
    const zeroErr = run('collect 收尾：没活了就说续跑不产生新请求',
                        [S('collect.ts'), '--config', zeroCfg], pipeCwd, { status: 7, stream: 'stderr' })
    if (zeroErr === undefined) {
      // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
    } else if (!zeroErr.includes('续跑不产生新的请求')) {
      failed++
      console.error('  ✗ 都跑完了却没说「续跑不产生新的请求」—— 用户不敢续跑，那份已经付过钱的名单就拿不到')
    } else if (zeroErr.includes('续跑会继续发请求')) {
      failed++; console.error('  ✗ 两句话同时出现 —— 用户不知道该信哪一句')
    } else console.log('  ✓ 收尾：没活了，说的是续跑不产生新的请求')

    // 还有活：预算卡死在第一个关键词上，剩下的续跑真的会去抓
    const leftCfg = join(pipeCwd, 'left.json')
    writeFileSync(leftCfg, JSON.stringify({
      product: 'left', market: 'US', target_count: 500, budget_usd: 0.002,
      tasks: Array.from({ length: 6 }, (_, i) => ({
        keyword: `lk${i}`, dimension: 'category', platform: 'tiktok',
      })),
    }))
    const leftErr = run('collect 收尾：还有活就说续跑要继续花钱',
                        [S('collect.ts'), '--config', leftCfg], pipeCwd, { status: 7, stream: 'stderr' })
    if (leftErr === undefined) {
      // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
    } else if (!leftErr.includes('续跑会继续发请求、继续花钱')) {
      failed++
      console.error('  ✗ 还有活却没说续跑要继续花钱 —— 用户放心去续跑，账单在他不知情时又长一截')
    } else if (!/还有 \d+ 个关键词/.test(leftErr)) {
      failed++; console.error('  ✗ 说了要花钱却没说还剩什么 —— 用户没法判断值不值得续跑')
    } else console.log('  ✓ 收尾：还有活，说的是续跑要继续花钱，并点名了还剩多少')

    // 只剩 profile：上面两条都护不住**递进去的那批人**（评审指出，实测坐实）——
    // 把那个实参换成 `[]`，「没活」那条本来就没人要补，「还有活」那条光靠关键词
    // 就选中了要花钱的那支，两条照样绿，而少报的正是最危险的那一种：
    // 关键词全跑完、只剩 profile 没补时说成「续跑不产生新的请求」，
    // 而续跑第一件事就是去发那些付费请求。
    //
    // 造法：**只给一个关键词** —— 它抓完第一页就不再欠着，target_count 给 1 让它
    // 当场达标，于是关键词那一半确实为空（D6.g）。预算恰好只够那一次搜索
    // （0.001 = 一次请求），补全循环第一个人就撞上预算，没人补成（D6.d）。
    // 所以这一条**只能**由 profile 那一半说话，关键词那一半必须一个字都不出现。
    //
    // ⚠️ **原先给的是三个关键词**，靠的是「第一个就达标、剩下两个续跑一个都不会抓」——
    // F9 之后那句不成立了：没抓过第一页的任务，达标也照样会去抓，于是关键词那一半
    // 又冒了出来，这条夹具当场红。**它红得对** —— 它守的是「递进去的那批人有没有人守着」，
    // 而不是「达标之后一律不抓」。把前提换成真正为空的那一种，守的东西一点没变。
    const onlyCfg = join(pipeCwd, 'only-profile.json')
    writeFileSync(onlyCfg, JSON.stringify({
      product: 'onlyprofile', market: 'US', target_count: 1, budget_usd: 0.001,
      tasks: [{ keyword: 'ok0', dimension: 'category', platform: 'tiktok' }],
    }))
    const onlyErr = run('collect 收尾：只剩 profile 也要说续跑要花钱',
                        [S('collect.ts'), '--config', onlyCfg], pipeCwd, { status: 7, stream: 'stderr' })
    if (onlyErr === undefined) {
      // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
    } else if (!/还有 \d+ 个人的 profile/.test(onlyErr)) {
      failed++
      console.error('  ✗ 只剩 profile 没补时没点名它 —— 递进去的那批人没人守着')
    } else if (!onlyErr.includes('续跑会继续发请求、继续花钱')) {
      failed++
      console.error('  ✗ 只剩 profile 没补却说续跑不花钱 —— 续跑第一件事就是去发那些付费请求')
    } else if (/还有 \d+ 个关键词/.test(onlyErr)) {
      failed++
      console.error('  ✗ 这一条本该只由 profile 那一半说话，关键词那一半也出现了'
                    + ` —— 夹具没造对${SELFCHECK_FIXTURE_MARK}`)
    } else console.log('  ✓ 收尾：只剩 profile 没补时也说要花钱，并点名了是 profile')

    // ---- 产出了名单的四种收尾都说续跑代价（D6.f 的入口那一半，今 D6.r）----
    // 这四条路径原先一个字都不说，用户手里没有判断「值不值得续跑」的依据（ADR-25 的欠条）。
    // 四条共用分支之前的同一句话，所以是一条判据；也正因为共用，**一条把话写死就会被
    // 别的抓住** —— 前两条要的是「不花钱」，后两条要的是「花钱 + 还剩多少」。
    // 缺省那个验证者（scripts/test.ts）够不到入口脚本，所以这一段只能这样真跑。
    // **现在有一条负片指着它**：M-D6-j 删掉那行共用的接线、改跑自检来验，kills 点名下面
    // 四条夹具**全部** —— 一条没红就判「红错了地方」（5c 第二片把 kills 收成一组之前只点得着
    // 第一条，剩下三条删光它照样绿）。它证明的是四条都还活着、都靠那一行。
    // 「四条路能各自坏掉」那半由 M-D6-bi…bl 证：每条让那一行只对一种 `stopped` 闭嘴，
    // kills 只点名对应的那一条夹具 —— 四条各自能红、只红在自己身上（还 ADR-70「还第 1087 行」
    // 那张欠条）。
    // ⚠️ 这条缺口原先在 mutations.json 的 exemptions 里按 P3.b 的先例登记着，
    // **落地 4 已经撤掉那条豁免** —— 那条判据（D6.f 已退役，#155 起由 D6.r 接替，见 ADR-108 那张
    // 退役表）现在靠 M-D6-j、M-D6-bi…bl 与那条硬失败顶着。
    //
    // **每条都断言这一次到底走的是哪一种收尾**（stdout 的 `stopped`）—— 只看那句话的话，
    // 「达标提前停下」和「关键词跑完」都说「不花钱」（ADR-193 之前还同为退出码 0），一条夹具会让另一条
    // 看起来也测过了，而它们是 `stopped` 的两个不同取值（评审指出）。
    const paths = join(pipeCwd, 'paths')
    mkdirSync(join(paths, 'memory'), { recursive: true })
    const pathCfg = (name: string, over: Record<string, unknown>, keyword = 'pk') => {
      const f = join(paths, `${name}.json`)
      writeFileSync(f, JSON.stringify({
        product: name, market: 'US', target_count: 500, budget_usd: 1,
        tasks: Array.from({ length: 3 }, (_, i) => ({
          keyword: `${keyword}${i}`, dimension: 'category', platform: 'tiktok',
        })),
        ...over,
      }))
      return f
    }
    /** 一条收尾路径：退出码、`stopped` 取值、那句话该说什么 —— 三样一起验 */
    const endPath = (label: string, cfg: string, status: number, stopped: string,
                     want: RegExp, deny: RegExp) => {
      const { ok, stdout, stderr } = runBoth(label, [S('collect.ts'), '--config', cfg], paths, { status })
      if (!ok) return                            // 没跑起来，下面每一句诊断都会说错原因
      if (!new RegExp(`"stopped":\\s*"${stopped}"`).test(stdout)) {
        failed++
        // 记号在这儿:这一行红说明**夹具废了**,不是断言说了话 —— 判定见了整次判
        // 「跑不起来」,不许把它记成 `kills` 点名那条的功劳(5c 第一片,与进程记号同形)
        console.error(`  ✗ ${label}${SELFCHECK_FIXTURE_MARK}：`
                      + `这一次走的不是 ${stopped} 那条收尾 —— 夹具没造对，`
                      + `断言绿了也不算测过那条路径`)
      } else if (!want.test(stderr)) {
        failed++
        console.error(`  ✗ ${label}：没说清续跑的代价 —— 用户手里就没有判断值不值得续跑的依据`)
      } else if (deny.test(stderr)) {
        failed++
        console.error(`  ✗ ${label}：说反了 —— 两句话不能同时出现，用户不知道该信哪一句`)
      } else console.log(`  ✓ ${label}（stopped=${stopped}）`)
    }

    const FREE = /续跑不产生新的请求/
    const COST = /还有 .*没跑完，续跑会继续发请求、继续花钱/

    // 关键词跑完：target 给得比罐头人口（3 人）高，达标那条路永远走不到，
    // 三个关键词各跑到页数上限才收工 —— 这才是 D6.f 点名的「关键词跑完」。
    endPath('collect 关键词跑完（退出码 0）也说续跑代价',
            pathCfg('pdone', { target_count: 9999 }), 0, 'done', FREE, COST)

    // 达标提前停下：和上面同说「不花钱」，但 stopped 不同、退出码是 4（ADR-193）——
    // 这个夹具里补全没把人筛下去，收尾时 qualified 仍够目标，且三个关键词都问过了
    // 第一页，所以那句话说不花钱（D6.g 按调用那一刻的 qualified 算）。
    // 筛掉之后结论会反过来 —— ADR-94 第十三节。
    endPath('collect 达标提前停下（退出码 4）也说续跑代价',
            pathCfg('ptarget', { target_count: 1 }), 4, 'target', FREE, COST)

    // 预算用尽：退出码 3，带着断点目录走 stdout，那句话在 stderr
    endPath('collect 预算用尽（退出码 3）也说续跑代价',
            pathCfg('pbudget', { budget_usd: 0.002 }), 3, 'budget', COST, FREE)

    // 出错中止：402 是对面拒收（余额不足），和预算用尽不是一回事，退出码 5（ADR-193）——
    // 关键词里带 force-402 让罐头 fetch 抛它，这是走到这条路径的唯一办法。
    endPath('collect 出错中止（402，退出码 5）也说续跑代价',
            pathCfg('perror', {}, 'force-402-k'), 5, 'error', COST, FREE)

    // 四条收尾各跑过一次，每次都验了退出码、`stopped` 取值、那句话说什么 ——
    // D6.f 逐字要求的正是这四条路都说清续跑要不要花钱（落地 3 第一片）
    criterion('D6.r')

    // 逃生口：出名单，但状态必须原样带到 stdout
    const forced = run('collect --ignore-memory 强出名单',
                       [S('collect.ts'), '--resume', dir, '--budget', '1', '--ignore-memory'], pipeCwd)
    let forcedSummary: any = {}
    if (forced !== undefined) { try { forcedSummary = JSON.parse(forced) } catch {} }
    if (forced === undefined) {
      // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
    } else if (forcedSummary.memory_status !== 'unreadable_ignored') {
      failed++
      console.error(`  ✗ 强出的名单没有声明未去重（memory_status=${forcedSummary.memory_status}）`)
    } else console.log('  ✓ 强出的名单在 stdout 声明 memory_status')

    // 直接重导出也必须重新读当前记忆。坏记忆未获显式豁免时，旧交付和记忆均不动。
    const deliveryFiles = ['task.json', 'creators.json', 'kol.csv', 'kol.xlsx', 'meta.json', 'report.html']
    const beforeRender = deliveryFiles.map(name => fileText(join(pipeCwd, dir, name)))
    const refusedRender = runBoth('render 坏记忆默认拒绝交付',
      [S('render.ts'), '--dir', dir], pipeCwd, { status: 7, soft: [0, 1, 2] })
    named('render 坏记忆默认拒绝且不改旧交付或记忆',
      refusedRender.status === 7 && deliveryFiles.every((name, i) =>
        fileText(join(pipeCwd, dir, name)) === beforeRender[i]) && fileText(memFile) === broken,
      `退出=${refusedRender.status}，stderr=${stderrTail(refusedRender.stderr)}`)

    const keptMemory = runBoth('render 显式忽略坏记忆',
      [S('render.ts'), '--dir', dir, '--ignore-memory'], pipeCwd)
    if (keptMemory.ok) {
      const metaAfter = jsonFile(join(pipeCwd, dir, 'meta.json'))
      const taskAfter = jsonFile(join(pipeCwd, dir, 'task.json'))
      const htmlAfter = fileText(join(pipeCwd, dir, 'report.html'))
      named('render 显式忽略坏记忆时名单与任务状态都声明未去重',
        fileText(memFile) === broken && metaAfter?.memory_written === false
          && metaAfter?.memory_status === 'unreadable_ignored'
          && taskAfter?.memory_status === 'unreadable_ignored'
          && htmlAfter.includes('未做「已联系 / 已推荐」去重'),
        `meta=${JSON.stringify(metaAfter)}，task=${JSON.stringify(taskAfter)}`)
    }

    // ADR-193：交付物写不进去以保存失败（6）结束，不说成成功或输入问题。kol.csv 那个位置换成目录，写它必然失败；跑完原样换回
    const csvAt = join(pipeCwd, dir, 'kol.csv'), csvText = fileText(csvAt)
    rmSync(csvAt, { force: true }); mkdirSync(join(csvAt, 'held'), { recursive: true })
    let unsaved: ReturnType<typeof runBoth>
    try { unsaved = runBoth('render 交付物写不进去', [S('render.ts'), '--dir', dir, '--ignore-memory'], pipeCwd, { status: 6, soft: [0, 1, 2, 7] }) }
    finally { rmSync(csvAt, { recursive: true, force: true }); writeFileSync(csvAt, csvText) }
    if (unsaved.ok) {
      named('render 交付物写不进去以退出码 6 结束，stdout 不出交付 JSON',
        unsaved.status === 6 && unsaved.stdout.trim() === '' && unsaved.stderr.includes('kol.csv'),
        `退出=${unsaved.status}，stdout=${unsaved.stdout.slice(0, 200)}，stderr=${stderrTail(unsaved.stderr)}`)
      // D4.u 的三半：读不出记忆退 7（上面那条）、交付物保存失败退 6（这条）、写回失败照常退 0（上面「显式忽略坏记忆」那跑）
      criterion('D4.u')
    }
    // render 写盘的另几处（名单、xlsx、meta、报告页）各自包着保存失败那一路，上面那条只走到 CSV 那一处：
    // 每一处各弄坏一次，看它各自以 6 结束、stdout 不出交付 JSON、stderr 点名那个文件。排在前面的那几处照常写成功，
    // 所以每一次红的只会是弄坏的那一处。弄法两种：render 开头要读的名单不能换成目录 —— 换了就在读那一步
    // 以 2 拒绝、走不到写 —— 改成只读：整体替换遇到不可写的目标不替换、直接抛（root 跑也一样，先看权限位），读照常；
    // 只写不读的（xlsx、meta、报告页）把那个位置换成目录。跑完原样换回，内容与权限位都换回
    const unsavedAt = (name: string, how: 'readonly' | 'dir'): ReturnType<typeof runBoth> => {
      const at = join(pipeCwd, dir, name), text = readFileSync(at), mode = statSync(at).mode & 0o777
      if (how === 'readonly') chmodSync(at, 0o444)
      else { rmSync(at, { force: true }); mkdirSync(join(at, 'held'), { recursive: true }) }
      try { return runBoth(`render ${name} 写不进去`, [S('render.ts'), '--dir', dir, '--ignore-memory'], pipeCwd, { status: 6, soft: [0, 1, 2, 7] }) }
      finally {
        if (how === 'dir') { rmSync(at, { recursive: true, force: true }); writeFileSync(at, text) }
        chmodSync(at, mode)
      }
    }
    const unsavedOk = (r: ReturnType<typeof runBoth>, name: string): boolean =>
      r.status === 6 && r.stdout.trim() === '' && r.stderr.includes(name)
    const unsavedWhy = (r: ReturnType<typeof runBoth>): string =>
      `退出=${r.status}，stdout=${r.stdout.slice(0, 200)}，stderr=${stderrTail(r.stderr)}`
    const listUnsaved = unsavedAt('creators.json', 'readonly')
    if (listUnsaved.ok) named('render 名单写不进去以退出码 6 结束，stdout 不出交付 JSON',
      unsavedOk(listUnsaved, 'creators.json'), unsavedWhy(listUnsaved))
    const xlsxUnsaved = unsavedAt('kol.xlsx', 'dir')
    if (xlsxUnsaved.ok) named('render xlsx 写不进去以退出码 6 结束，stdout 不出交付 JSON',
      unsavedOk(xlsxUnsaved, 'kol.xlsx'), unsavedWhy(xlsxUnsaved))
    const metaUnsaved = unsavedAt('meta.json', 'dir')
    if (metaUnsaved.ok) named('render meta 写不进去以退出码 6 结束，stdout 不出交付 JSON',
      unsavedOk(metaUnsaved, 'meta.json'), unsavedWhy(metaUnsaved))
    const pageUnsaved = unsavedAt('report.html', 'dir')
    if (pageUnsaved.ok) named('render 报告页写不进去以退出码 6 结束，stdout 不出交付 JSON',
      unsavedOk(pageUnsaved, 'report.html'), unsavedWhy(pageUnsaved))

    // 旧任务目录：task.json 里根本没有这个字段。**不能读成「去重跑过了」** ——
    // 产出它的那一版遇到读不出来的记忆会静默当成空记忆（ADR-18）。
    writeFileSync(memFile, healthy, 'utf8')
    const taskFile = join(pipeCwd, dir, 'task.json')
    const legacy = JSON.parse(readFileSync(taskFile, 'utf8'))
    delete legacy.memory_status
    writeFileSync(taskFile, JSON.stringify(legacy, null, 2), 'utf8')

    const legacyRun = run('render 旧任务目录按当前记忆重核', [S('render.ts'), '--dir', dir], pipeCwd)
    // 读也放进判空里 —— 同上
    if (legacyRun !== undefined) {
      const legacyMeta = JSON.parse(readFileSync(join(pipeCwd, dir, 'meta.json'), 'utf8'))
      const legacyHtml = readFileSync(join(pipeCwd, dir, 'report.html'), 'utf8')
      if (legacyMeta.memory_status !== 'ok') {
        failed++
        console.error(`  ✗ 当前记忆可用却报 ${legacyMeta.memory_status}`)
      } else if (jsonFile(taskFile)?.memory_status !== 'ok') {
        failed++; console.error('  ✗ 任务里的去重状态没有随本次重核更新')
      } else if (legacyHtml.includes('本次没有做去重')) {
        failed++; console.error('  ✗ 报告仍保留旧的未知声明')
      } else console.log('  ✓ 旧任务按本次记忆重核为 ok')
    }
  }
})

// ---- D4.t 那一次（render --ignore-memory）首次读不出、写回前再读得出：ADR-185 第 173 行 ----
// 入口接线要真起入口才证得了（process/4-VERIFY.md「入口的实际接线，不能靠内部判定单测证明」）。期望只出自 D4.t、D4.n、
// D4.d、D4.f 原文与 ADR-185 第 173 行的还法；独立测试上下文写的，没读 memory.ts、render.ts 的函数体，也没照实现的输出抄。
// 自成一组、不依赖别组：每一跑都在本组自建的临时目录里起，入口以那里为当前目录、按相对路径读写那里的
// memory/creators.json —— 碰不到仓库里的记忆、样本或夹具，也不请求真实 TikHub（假 fetch 账本必须是空的）。
// 预加载让「这一次运行第一次读记忆文件」失败（读不到，D4.d 第一类；ADR-185 第 173 行举的就是暂时性 I/O 错误），
// 失败原文是这里写定的一串标记，于是「报的是首次那一次」可以按 D4.d「报错原样带出真实原因」、D4.n「交付物带出失败
// 原因原文」直接断言。同一份预加载还记下落在记忆目录里的写类调用：零写入那几条靠它，阳性对照是第一跑。
// 不认领 D4.t：D4.t 由需求测试 `d4t-independent-claim` 经冻结用例 G3-19、G3-19N 认领（ADR-185 末尾）；这一组补的是那两例不造的
// 「读不到」一类与首次读不出、写回前再读得出那一种。
group('ignore-unreadable-memory', [], () => {
  const FIRST = 'D4T-FIRST-READ-FAILED-7c41', SECOND = 'D4T-SECOND-READ-FAILED-2e9b'
  const held = { platform: 'tiktok', handle: 'd4t_held', nickname: 'd4t_held', followers: 12000, first_seen: '2026-01-01',
    recommendations: [], contacted: true, replied: false, blocked: false, note: 'operator marked' }
  const VALID = JSON.stringify({ version: 1, updated_at: '2026-01-01', creators: { 'tiktok:d4t_held': held } }, null, 2) + '\n'
  const BROKEN = VALID.slice(0, Math.floor(VALID.length * 0.6))
  const realMemory = resolve('memory', 'creators.json')
  const realBefore = existsSync(realMemory) ? readFileSync(realMemory) : undefined
  // observe 只记不扰；restore 首次读失败、紧接着把文件修好；both 每一次读都失败（首次与之后各一串标记）
  const hookSource = (memory: string, log: string, plan: 'observe' | 'restore' | 'both') => String.raw`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const MEMORY = ${JSON.stringify(memory)}, LOG = ${JSON.stringify(log)}, PLAN = ${JSON.stringify(plan)};
const REPAIR = ${JSON.stringify(VALID)}, FIRST = ${JSON.stringify(FIRST)}, SECOND = ${JSON.stringify(SECOND)};
const DIR = dirname(MEMORY), orig = {};
for (const k of ['readFileSync', 'writeFileSync', 'appendFileSync', 'renameSync', 'copyFileSync', 'cpSync', 'linkSync', 'symlinkSync', 'truncateSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'openSync']) orig[k] = fs[k];
let quiet = false, reads = 0;
const note = (line) => { const was = quiet; quiet = true; try { orig.appendFileSync(LOG, line + '\n'); } finally { quiet = was; } };
const toPath = (p) => typeof p === 'number' ? undefined : p instanceof URL ? fileURLToPath(p) : resolve(String(p));
const inDir = (p) => { const q = toPath(p); return q !== undefined && (q === DIR || q.startsWith(DIR + sep)); };
const writes = (f) => typeof f === 'number' ? (f & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0 : typeof f === 'string' && /[wa+]/.test(f);
const record = (name, targets) => { if (quiet) return; for (const t of targets) if (inDir(t)) note('write\t' + name + '\t' + toPath(t)); };
const fail = (message) => Object.assign(new Error(message), { code: 'EIO' });
fs.readFileSync = function (p, ...rest) {
  if (quiet || toPath(p) !== MEMORY) return orig.readFileSync.call(this, p, ...rest);
  reads += 1;
  if (PLAN === 'restore' && reads === 1) {
    orig.readFileSync.call(this, p, ...rest);
    quiet = true; try { orig.writeFileSync(MEMORY, REPAIR); } finally { quiet = false; }
    note('read\t1\tfirst-failed\trestored');
    throw fail(FIRST);
  }
  if (PLAN === 'both') { note('read\t' + reads + '\t' + (reads === 1 ? 'first-failed' : 'later-failed')); throw fail(reads === 1 ? FIRST : SECOND); }
  note('read\t' + reads + '\tpassed');
  return orig.readFileSync.call(this, p, ...rest);
};
for (const [name, pick] of [['writeFileSync', (a) => [a[0]]], ['appendFileSync', (a) => [a[0]]], ['renameSync', (a) => [a[0], a[1]]], ['copyFileSync', (a) => [a[1]]], ['cpSync', (a) => [a[1]]], ['linkSync', (a) => [a[1]]], ['symlinkSync', (a) => [a[1]]], ['truncateSync', (a) => [a[0]]], ['unlinkSync', (a) => [a[0]]], ['rmSync', (a) => [a[0]]], ['rmdirSync', (a) => [a[0]]]]) {
  fs[name] = function (...args) { record(name, pick(args)); return orig[name].apply(this, args); };
}
fs.openSync = function (p, flags, ...rest) { if (writes(flags)) record('openSync', [p]); return orig.openSync.call(this, p, flags, ...rest); };
syncBuiltinESMExports();
note('armed\t' + process.pid);
`
  const MANUAL_HEADER = 'round_id,platform,handle,manual_eligible,manual_adopted,manual_content_fit,manual_engagement,manual_comment_authenticity,manual_reject_reason,manual_note'
  // 夹具形状照 render-raw-memory 组那份（任务、名单、采集原件、Agent 正本、空人工表），只是各建一份在自己的目录里
  const setup = (name: string, plan: 'observe' | 'restore' | 'both', start: string) => {
    const handle = `d4t_${name}`, account = `tiktok:${handle}`, product = `d4t-${name}`
    const f = costFixture(product, knownCosts(1000000, []), { memory_status: 'ok' },
      [costPerson('tiktok', handle, { bio_links: [], followers: 12000 })])
    writeFileSync(join(f.taskDir, 'agent-review.json'), JSON.stringify({ version: 1, updated_at: '2026-01-01', reviews: { [account]: {
      account_keys: [account], eligibility: '合格', adoption_priority: '优先联系', observed_content: `observed ${account}`,
      work_evidence: `work ${account}`, natural_integration: `integration ${account}`, mismatch_risk: `risk ${account}`, fit: '✅' } },
    rounds: [{ round_id: 'r1', created_at: '2026-01-01', source: 'task.json',
      candidates: [{ account_key: account, source_tasks: null }] }] }, null, 2) + '\n')
    writeFileSync(join(f.taskDir, 'manual-feedback.csv'), MANUAL_HEADER + '\n')
    const cwd = realpathSync(f.cwd), memory = join(cwd, 'memory', 'creators.json')
    const hook = join(cwd, 'd4t-hook.mjs'), hookLog = join(cwd, 'd4t-hook.log')
    writeFileSync(memory, start)
    writeFileSync(hook, hookSource(memory, hookLog, plan))
    return { ...f, cwd, handle, account, product, memory, hook, hookLog, start: readFileSync(memory) }
  }
  type Case = ReturnType<typeof setup>
  const launch = (label: string, s: Case) => runBoth(label, [S('render.ts'), '--dir', s.taskDir, '--ignore-memory'], s.cwd,
    { status: 0 }, costEnv(s.log, { NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(s.hook).href)}` }))
  const hookLines = (s: Case) => fileText(s.hookLog).split('\n').filter(Boolean)
  const writesOf = (s: Case) => hookLines(s).filter(l => l.startsWith('write\t'))
  const outcome = (s: Case) => ({
    meta: jsonFile(join(s.taskDir, 'meta.json')), task: jsonFile(join(s.taskDir, 'task.json')),
    list: jsonFile(join(s.taskDir, 'creators.json')), html: fileText(join(s.taskDir, 'report.html')),
    after: existsSync(s.memory) ? readFileSync(s.memory) : undefined, entries: readdirSync(dirname(s.memory)),
  })
  // 夹具前提，任一不成立都与 D4.t 无关：预加载没装上、该失败的那一次读没发生、入口发了请求（费用账）、这一跑没写出
  // 交付、交付名单里没有夹具那个人（数据缺失）。带记号报、跳过断言 —— 这些失败不让 D4.t 的断言替它作证，也不被它盖住
  const fixtureFault = (s: Case, o: ReturnType<typeof outcome>, read: string): string | undefined => {
    const lines = hookLines(s)
    if (!lines.some(l => l.startsWith('armed\t'))) return '预加载没装上'
    if (!lines.includes(read)) return `预加载没记到「${read}」：${JSON.stringify(lines)}`
    if (fetchAttempts(s.log).length !== 0) return `render 发了请求：${JSON.stringify(fetchAttempts(s.log))}`
    if (o.meta === null || typeof o.meta !== 'object') return '这一跑没写出可读的 meta.json'
    if (!Array.isArray(o.list) || !o.list.some((p: any) => p?.handle === s.handle)) return `交付名单里没有夹具那个人：${JSON.stringify(o.list)}`
    return undefined
  }
  const diag = (s: Case, o: ReturnType<typeof outcome>, stderr: string) =>
    `meta=${JSON.stringify(o.meta)}，记忆=${JSON.stringify(o.after?.toString('utf8'))}，记忆目录=${JSON.stringify(o.entries)}，`
    + `写入=${JSON.stringify(writesOf(s))}，stderr=${stderrTail(stderr)}`

  // 一、对照，也是写入观察器的阳性对照：记忆读得出时 --ignore-memory 照常写回。
  //     不留它，「--ignore-memory 一律不写回」的实现也能让后两跑全绿
  let observerProven = false
  const normal = setup('normal', 'observe', VALID)
  const n = launch('render --ignore-memory 记忆读得出（对照）', normal)
  if (n.ok) {
    const o = outcome(normal), fault = fixtureFault(normal, o, 'read\t1\tpassed')
    if (fault !== undefined) { failed++; console.error(`  ✗ D4.t 入口对照夹具${SELFCHECK_FIXTURE_MARK}：${fault}`) }
    else {
      const changed = o.after !== undefined && !o.after.equals(normal.start)
      const mem = (() => { try { return JSON.parse(o.after?.toString('utf8') ?? '') } catch { return undefined } })()
      named('D4.t 入口对照：记忆读得出时 --ignore-memory 照常写回这一批，已联系的标记原样保留',
        o.meta.memory_status === 'ok' && o.meta.memory_written === true && !('memory_write_error' in o.meta) && changed
          && mem?.creators?.[normal.account]?.recommendations?.some((r: any) => r?.product === normal.product) === true
          && mem?.creators?.['tiktok:d4t_held']?.contacted === true,
        diag(normal, o, n.stderr))
      // 文件真被改写了，同一接线就必须记到一次落在它上面的写入；记不到是观察器没接上，后两跑的「没有写入」
      // 什么也证明不了 —— 那是夹具没造对，不是 D4.t 红了（4-VERIFY「观察器的零记录不能单独证明没有事件」）
      if (changed) {
        observerProven = writesOf(normal).some(l => l.endsWith(`\t${normal.memory}`))
        if (!observerProven) {
          failed++
          console.error(`  ✗ D4.t 写入观察器阳性对照${SELFCHECK_FIXTURE_MARK}：记忆文件被改写了，同一接线却没记到落在它上面的写入：`
            + JSON.stringify(writesOf(normal)))
        }
      } else console.log('  · D4.t 写入观察器阳性对照没成立（对照这一跑本身没写回，见上一条）：后两跑的「没有写入」只按字节与目录判')
    }
  }

  // 二、首次读不出、写回前再读得出（ADR-185 第 173 行那一路）。夹具在首次读之后修好文件，扮演的是另一个写入方
  //     （ADR-185「排除范围」第 3 条：并发写入方不归 D4.t 判），所以这一跑比的是修好之后那一份：这一次运行自己
  //     一个字节都没写。与运行开始前逐字节比的是第三跑
  const restore = setup('restore', 'restore', BROKEN)
  const r = launch('render --ignore-memory 首次读不出、第二次读得出', restore)
  if (r.ok) {
    const o = outcome(restore), fault = fixtureFault(restore, o, 'read\t1\tfirst-failed\trestored')
    if (fault !== undefined) { failed++; console.error(`  ✗ D4.t 入口首次读不出夹具${SELFCHECK_FIXTURE_MARK}：${fault}`) }
    else {
      named('D4.t 入口：首次读不出、第二次读得出时，记忆文件停在修好的那一份，记忆目录里没有一次写入',
        o.after !== undefined && o.after.equals(Buffer.from(VALID)) && isDeepStrictEqual(o.entries, ['creators.json'])
          && (!observerProven || writesOf(restore).length === 0),
        diag(restore, o, r.stderr))
      named('D4.t 入口：首次读不出、第二次读得出时，交付声明未去重、未写回，原因原样是首次那一次',
        o.meta.memory_status === 'unreadable_ignored' && o.task?.memory_status === 'unreadable_ignored'
          && o.meta.memory_written === false && typeof o.meta.memory_write_error === 'string'
          && o.meta.memory_write_error.includes(FIRST) && o.html.includes(FIRST),
        diag(restore, o, r.stderr))
    }
  }

  // 三、两次都读不出：D4.t 原文那一种 —— 结束后与运行开始前逐字节相同；未写回的原因报首次那一次，不报第二次的
  const both = setup('both', 'both', BROKEN)
  const b = launch('render --ignore-memory 两次都读不出', both)
  if (b.ok) {
    const o = outcome(both), fault = fixtureFault(both, o, 'read\t1\tfirst-failed')
    if (fault !== undefined) { failed++; console.error(`  ✗ D4.t 入口两次读不出夹具${SELFCHECK_FIXTURE_MARK}：${fault}`) }
    else {
      named('D4.t 入口：两次都读不出时，记忆文件与运行开始前逐字节相同，记忆目录里没有一次写入',
        o.after !== undefined && o.after.equals(both.start) && isDeepStrictEqual(o.entries, ['creators.json'])
          && (!observerProven || writesOf(both).length === 0),
        diag(both, o, b.stderr))
      named('D4.t 入口：两次都读不出时，未写回的原因报首次那一次、不报第二次的',
        o.meta.memory_status === 'unreadable_ignored' && o.task?.memory_status === 'unreadable_ignored'
          && o.meta.memory_written === false && typeof o.meta.memory_write_error === 'string'
          && o.meta.memory_write_error.includes(FIRST) && !o.meta.memory_write_error.includes(SECOND)
          && o.html.includes(FIRST) && !o.html.includes(SECOND),
        diag(both, o, b.stderr))
    }
  }

  // 隔离：这一组前后，仓库里的 memory/creators.json 在不在、字节都不变
  const realAfter = existsSync(realMemory) ? readFileSync(realMemory) : undefined
  if (realBefore === undefined ? realAfter !== undefined : realAfter === undefined || !realBefore.equals(realAfter)) {
    failed++
    console.error(`  ✗ D4.t 入口夹具隔离${SELFCHECK_FIXTURE_MARK}：仓库里的 memory/creators.json 在这一组前后不一样 —— 入口没在临时目录里读写记忆`)
  }
})

// ---- F9：达标判断不得让任何一个关键词×平台连第一页都没抓到 ----
group('first-page-before-target-stop', [], () => {
  // 达标判断原先跑在**每一次**搜索之前、第一轮也不例外：前面几个词各抓一页就填满目标时，
  // 后面的任务一个请求都不发 —— 而 task.json 的顺序由 Agent 决定，实测 IG 写在后面时
  // 整个平台为零，报告里它和「查了没人」长得一模一样（ADR-94）。
  //
  // 只能这样真跑：缺省那个验证者（scripts/test.ts）够不到入口脚本的调度循环。
  // scripts/test.ts 那一头断言的是「续跑会去抓哪些」那份判定本身（D6.g、F9.c～F9.e）。
  //
  // 「这个任务问过第一页没有」不另外数请求，读 task.json 的分页记录表：那一格换成数
  // 就是这个任务抓过第一页的记录（F9），所以看它是不是数。
  const firstPage = join(tmp, 'firstpage')
  mkdirSync(join(firstPage, 'memory'), { recursive: true })
  const F9_TASKS = 6
  /**
   * 六个关键词、两个平台交替，`order` 决定它们在 task.json 里的先后。
   *
   * `target_count` 给 1：第一个词抓完第一页就达标，于是**整轮都在达标之后跑** ——
   * 这正是这条需求要管的那个局面。
   */
  const f9Cfg = (name: string, order: number[], over: Record<string, unknown> = {}) => {
    const f = join(firstPage, `${name}.json`)
    const all = Array.from({ length: F9_TASKS }, (_, i) => ({
      keyword: `f9k${i}`,
      dimension: i % 2 ? 'scene' : 'category',
      platform: i % 2 ? 'instagram' : 'tiktok',
    }))
    writeFileSync(f, JSON.stringify({
      product: name, market: 'US', target_count: 1, budget_usd: 1,
      tasks: order.map(i => all[i]), ...over,
    }))
    return f
  }
  /** 分页记录表里记着数的任务 —— 「问过第一页」的唯一记录；新目录里没问过的那一格写着 "none_yet"（D6.ac） */
  const askedKeys = (st: any): string[] => Object.keys(st.offsets ?? {}).filter(k => typeof st.offsets[k] === 'number')
  const asked = (dir: string): number =>
    askedKeys(JSON.parse(readFileSync(join(firstPage, dir, 'task.json'), 'utf8'))).length

  const ascRun = runBoth('collect 第一页保证：正序跑一遍',
                         [S('collect.ts'), '--config', f9Cfg('asc', [0, 1, 2, 3, 4, 5])], firstPage, { status: 4 })
  const descRun = runBoth('collect 第一页保证：同一批任务倒序再跑一遍',
                          [S('collect.ts'), '--config', f9Cfg('desc', [5, 4, 3, 2, 1, 0])], firstPage, { status: 4 })
  if (ascRun.ok && descRun.ok) {
    const asc = summaryOf(ascRun.stdout)
    const desc = summaryOf(descRun.stdout)
    if (asc.stopped !== 'target' || desc.stopped !== 'target') {
      failed++
      // 记号在这儿：这一行红说明**夹具废了**，不是断言说了话 —— F9.a 逐字说的是
      // 「以达标收尾时」，走的不是那条收尾，下面绿了也不算测过（同 endPath 的先例）
      console.error(`  ✗ 第一页保证的夹具${SELFCHECK_FIXTURE_MARK}：这两次走的不是达标那条收尾`
                    + `（正序 ${asc.stopped}、倒序 ${desc.stopped}）`)
    } else {
      named('达标收尾时每个关键词×平台都问过一次，换个顺序也一样',
            asked(asc.dir) === F9_TASKS && asked(desc.dir) === F9_TASKS,
            `正序问过 ${asked(asc.dir)}/${F9_TASKS} 个、倒序 ${asked(desc.dir)}/${F9_TASKS} 个`
            + ' —— 没问到的那些在报告里和「查了没人」长得一模一样，用户据此以为那个平台没有合适的人')

      // F9.d：第一页保证是**范围边界**，不是「无视达标一直翻」。这个目录里每个任务都
      // 已经问过第一页，所以续跑一个请求都不该发。请求数跨运行累加（D6.a），
      // 两次的差就是这一次真发了多少 —— 不必另外数。
      //
      // 负片：`M-F9-i` 删掉入口里达标之后「不欠第一页就跳过」那一行，指着这一条；`M-F9-d` 弄坏的是
      // 那份共用判定，由 `scripts/test.ts` 那一头抓。变异只跑点名断言所在的组（本组 needs 为空），
      // 所以多发请求顶坏别组夹具（比如「补 profile 循环里被杀后续跑」）不进它的判定（ADR-94 历史文件末节）。
      const again = run('collect 第一页保证：每个任务都问过之后再续跑一次',
                        [S('collect.ts'), '--resume', asc.dir, '--budget', '2'], firstPage,
                        { status: 4, stream: 'stdout' })
      if (again !== undefined) {
        const after = summaryOf(again).requests
        named('第一页之后照旧按达标停下 —— 已经问过的不再多翻一页',
              after === asc.requests,
              `续跑又发了 ${after - asc.requests} 次请求 —— 第一页保证只保证第一页，`
              + '接着翻下去花的是用户没打算花的钱')
      }
    }
  }

  // F9.b：预算不够给每个任务抓第一页时 **P3 赢** —— 照旧退 3、存断点，
  // 没问到的如实列出，不得为了抓齐第一页超出预算（F9×P3 的裁定，ADR-94 第三节）。
  // 六个任务，预算只够三次搜索，所以没问到的正好三个。**这个数字写死是有意的**：
  // 写成 `\d+` 的话，把没问到的少报一个照样绿 —— 而少报的那一个，续跑不会去抓它，
  // 它的第一页就永远丢了。
  const tightRun = runBoth('collect 第一页保证：预算不够抓齐第一页',
                           [S('collect.ts'), '--config',
                            f9Cfg('tight', [0, 2, 4, 1, 3, 5], { budget_usd: 0.003 })],
                           firstPage, { status: 3 })
  if (tightRun.ok) {
    const tight = summaryOf(tightRun.stdout)
    if (tight.stopped !== 'budget') {
      failed++
      console.error(`  ✗ 预算不够抓齐第一页的夹具${SELFCHECK_FIXTURE_MARK}：`
                    + `这一次走的不是预算那条收尾，是 ${tight.stopped}`)
    } else {
      named('预算不够抓齐第一页时按预算停下，没问到的如实列出',
            tight.cost_estimate_usd <= tight.budget_usd && /还有 3 个关键词/.test(tightRun.stderr),
            `花了 ${tight.cost_estimate_usd}/${tight.budget_usd}，那句话说的是`
            + `「${tightRun.stderr.split('\n').find(l => l.includes('续跑')) ?? '（没说）'}」`
            + ' —— 第一页保证在达标判断之前生效，不在预算之前；少报一个，那个词的第一页就永远丢了')
      // F9.g：同一跑里，排在前面的三个 TikTok 词各搜过一页（假供应商说还有下一页，所以没跑完），
      // 后面三个 Instagram 词一次都没搜。两种都在 pending_keywords 里，分组要分得出来。
      const groups = tight.pending_by_status
      const words = (list: unknown): string[] => Array.isArray(list)
        ? list.map(l => /「(.+)」/.exec(String(l))?.[1] ?? String(l)) : ['（不是列表）']
      named('预算先用尽时，汇总把没搜过的词和搜过没跑完的词分开列',
            tight.pending_keywords?.length === F9_TASKS
            && isDeepStrictEqual(words(groups?.unqueried), ['f9k1', 'f9k3', 'f9k5'])
            && isDeepStrictEqual(words(groups?.queried), ['f9k0', 'f9k2', 'f9k4'])
            && isDeepStrictEqual(groups?.unknown, []),
            `pending_keywords ${JSON.stringify(tight.pending_keywords)}，pending_by_status ${JSON.stringify(groups)}`
            + ' —— 分不开的话，用户不知道哪些方向是真没看过')
    }
  }

  // **预算那一侧，顺序照样决定谁被砍掉** —— 达标那一侧不决定（上面 asc／desc 两跑），
  // 两件事必须分开说。`skill/SKILL.md` 一度把它写成无条件的「顺序不再决定谁被砍掉，
  // IG 写在前面还是后面都一样」，而那句话在预算先用尽时是假的：排在后面的**整个平台**
  // 可能一次都没被问过 —— 正是这条需求最初要修的那个形状的另一半（ADR-94 第一节）。
  // 这一条钉住的就是那句改过的话：散文不会红，夹具会。
  {
    const platformsAsked = (dir: string): string[] => {
      const st = JSON.parse(readFileSync(join(firstPage, dir, 'task.json'), 'utf8'))
      return askedKeys(st).map((k: string) => st.tasks[Number(k)].platform).sort()
    }
    // 上面那一跑是 [0,2,4,1,3,5]：偶数下标是 tiktok，所以 TikTok 三个排在前面
    const tkFirstDir = tightRun.ok ? summaryOf(tightRun.stdout).dir : undefined
    const igRun = runBoth('collect 第一页保证：同一批任务、同样预算，只把 IG 排到最前',
                          [S('collect.ts'), '--config',
                           f9Cfg('tightig', [1, 3, 5, 0, 2, 4], { budget_usd: 0.003 })],
                          firstPage, { status: 3 })
    const igFirstDir = igRun.ok ? summaryOf(igRun.stdout).dir : undefined
    if (tkFirstDir !== undefined && igFirstDir !== undefined) {
      const a = platformsAsked(tkFirstDir)
      const b = platformsAsked(igFirstDir)
      named('预算先用尽时顺序决定哪个平台整个挨刀 —— 换个顺序，挨刀的就换一个',
            a.length === 3 && b.length === 1
            && a.every(x => x === 'tiktok') && b.every(x => x === 'instagram'),
            `TikTok 排前时问过的是 ${JSON.stringify(a)}，IG 排前时是 ${JSON.stringify(b)}`
            + ' —— 两次问过的平台必须相反；一样的话说明顺序不再决定谁挨刀，'
            + '那 SKILL.md 里「预算不够时把最在意的平台排在前面」这条建议就成了空话')
    }
  }

  // 三条一起才是这条需求：换顺序都问过（F9.a）、预算不够时 P3 赢（F9.b）、
  // 第一页之后照旧按达标停（F9.d）。剩下两条判据在 scripts/test.ts 里 ——
  // 「续跑会去抓哪些」那份判定只此一份（F9.c）、整张分页记录表缺失读作无从确认（F9.e）。

  // F9.e：旧目录 —— `task.json` 里**根本没有**分页记录表（F9 落地之前那一版留下的）。
  // 「无从确认」不得读成「都没查过」：读错了就从 offset 0 把已经付过钱的几页重买一遍。
  //
  // **必须端到端跑。** 单元那一头只看得到判定的返回值，看不到入口在**达标判断之前**
  // 有没有真的把闸放下 —— #138 评审之前那道闸写在 `target` 分支里面，没达标那条路
  // 压根走不到它，实测 `requests` 4 → 172、已付过钱的 offsets 被整批重买。
  //
  // 夹具的两个前提，缺一个这一条就什么都证不到（头一版两个都没造对，M-F9-f 当场存活）：
  // ① **第一跑要被预算卡停，不能跑满页数上限** —— 跑满了两个词都会进 `done`，
  //    续跑在 `exhausted` 那一关就 continue 了，根本走不到要测的那道闸；
  // ② **要数供应商真正收到几次搜索，不能数 `requests`、也不能看盘上那张表** ——
  //    续跑要补 profile，`requests` 本来就会涨；而闸被拿掉时写入落进的是一张丢弃的
  //    局部表，盘上那张表照样缺失（`collect.ts` 里那对注释说的正是这个静默）。
  const legacyCfg = join(firstPage, 'legacy.json')
  writeFileSync(legacyCfg, JSON.stringify({
    product: 'legacy', market: 'US', target_count: 9999, budget_usd: 0.004,
    tasks: [{ keyword: 'lg0', dimension: 'category', platform: 'tiktok' },
            { keyword: 'lg1', dimension: 'category', platform: 'tiktok' }],
  }))
  const legacyFirst = runBoth('collect 第一页保证：先跑出一个被预算卡停的目录',
                              [S('collect.ts'), '--config', legacyCfg], firstPage, { status: 3 })
  if (legacyFirst.ok) {
    const before = summaryOf(legacyFirst.stdout)
    const taskPath = join(firstPage, before.dir, 'task.json')
    // 断点不在约定的文件名下时（`M-D6-n` 那类变异）读成 `undefined` 让下面整段跳过，
    // **不是让自检崩** —— 崩了那条变异就被判「跑不起来」，而它本该被别处的夹具抓到
    // （同本文件 `requestsOnDisk` 的先例）。
    let legacyState: any
    try { legacyState = JSON.parse(readFileSync(taskPath, 'utf8')) } catch { legacyState = undefined }
    if (legacyState !== undefined) {
      // 把整张分页记录表删掉 —— 这就是旧目录在盘上的样子（`offsets` 是 7b1acd7 才加的字段）
      delete toOldProgress(legacyState).offsets
      writeFileSync(taskPath, JSON.stringify(legacyState, null, 2), 'utf8')
    }

    const legacyLedger = join(tmp, 'ledger-legacy.tsv')
    const again = runBoth('collect 第一页保证：在旧目录上续跑',
                          [S('collect.ts'), '--resume', before.dir, '--budget', '2'], firstPage,
                          undefined, { FAKE_FETCH_LEDGER: legacyLedger })
    if (legacyState !== undefined && !legacyState.done.length && again.ok) {
      named('分页记录表整张缺失时，一次关键词搜索都不发',
            searchHits(legacyLedger) === 0,
            `供应商收到了 ${searchHits(legacyLedger)} 次关键词搜索`
            + ' —— 这个目录里哪些词查过是无从确认的，照第一页重抓等于把已经付过钱的那几页再买一遍')
      // 期望出自 F9.e 原文「不得读作『都查过了』」：done 就是「查完了」（D6.n），
      // 这个目录的第一跑没把任何词记完成（上面那个 if 的前提），续跑也不许记。
      const legacyAfter = jsonFile(taskPath)
      named('分页记录表整张缺失时，续跑不把任何关键词记成已完成',
            Array.isArray(legacyAfter?.done) && legacyAfter.done.length === 0,
            `盘上 done=${JSON.stringify(legacyAfter?.done)} —— 无从确认哪些词查过，记进 done 就是读成了「都查过了」，`
            + 'F9.e 逐字禁的第二种误读；这些词此后再也不会被碰')
      named('分页记录表整张缺失时，收尾那句话说得出「无从确认」',
            again.stderr.includes('无从确认') && !again.stderr.includes('采集与补全都已跑完'),
            // 认代价那句话的三种写法，**不认「续跑」两个字** —— 那会先抓到入口打的
            // 「续跑 <目录> —— 已完成 …」那句横幅，诊断于是说错话（实测）
            `那句话是「${again.stderr.split('\n').find(l =>
                /无从确认|续跑不产生新的请求|续跑会继续发请求/.test(l)) ?? '（没说）'}」`
            + ' —— 说成「都已跑完」就是把无从确认读成了「都查过了」，F9.e 逐字禁的第二种误读')
    } else if (legacyState !== undefined && again.ok) {
      failed++
      console.error(`  ✗ 旧目录夹具${SELFCHECK_FIXTURE_MARK}：第一跑把关键词标完成了`
                    + `（done=${JSON.stringify(legacyState.done)}）—— 续跑在 exhausted 那一关就跳过了，`
                    + '走不到要测的那道闸')
    }
  }

  criterion('F9.a')
  criterion('F9.b')
  criterion('F9.d')
  criterion('F9.g')
  criterion('F9.e')
})

// ---- F10：用户说「人不够，再多找点」，续跑时把目标人数调高 ----
group('raise-target-entry', [], () => {
  // 单元那一头（scripts/test.ts 的 raise-target 组）量判定；这里量入口：真的先存再搜、拒绝时什么都没动、预算没跟着变、先抓少抓的那个词。
  // 起点：目标 1 已达标（合格的 1 位，另有 1 位粉丝太少、不该算），第一个词抓过两页、第二个词一页 —— 上一跑断在半圈的样子
  const raised = (name: string, limit: number, usd: number) => costFixture(`raise-${name}`, knownCosts(limit, []), {
    target_count: 1, budget_usd: usd, done: [],
    tasks: ['ahead', 'behind'].map(keyword => ({ keyword, dimension: 'category', platform: 'tiktok' })),
    offsets: { 0: 10, 1: 5 }, pages: { 0: 2, 1: 1 }, answered: { 0: 2, 1: 1 }, found: { 0: 6, 1: 3 },
  }, [costPerson(), costPerson('tiktok', 'too_small', { followers: 10 })])
  const go = (f: ReturnType<typeof raised>, what: string, args: string[], status: number, extra: NodeJS.ProcessEnv = {}) =>
    runBoth(`collect 调高目标人数：${what}`, [S('collect.ts'), '--resume', f.taskDir, ...args], f.cwd,
      { status, soft: [0, 1, 2, 3, 4, 5, 6, 7].filter(x => x !== status) }, costEnv(f.log, extra))

  const f = raised('ok', 1_000_000, 1)
  const first = go(f, '从 1 调到 2', ['--target', '2'], 4, { FAKE_FETCH_COST_EVENTS: `${f.log}.events`, FAKE_FETCH_COST_TASK: f.task })
  if (first.ok) {
    const t = jsonFile(f.task), sum = summaryOf(first.stdout)
    named('collect --resume --target 按新目标接着搜，新目标存进 task.json，stderr 说从几调到几',
      first.status === 4 && sum.stopped === 'target' && sum.target === 2 && t?.target_count === 2
        && searchHits(f.log) === 1 && first.stderr.includes('目标人数 1 → 2，已采到 1 位'),
      `退出 ${first.status}，stopped=${sum.stopped}，target=${sum.target}，盘上=${t?.target_count}，搜了 ${searchHits(f.log)} 次`)
    // 假供应商在每次请求发出时抄一份盘上的 task.json
    const [seen] = fileText(`${f.log}.events`).split('\n').filter(Boolean).map(l => JSON.parse(l))
    named('第一次请求发出时，新目标已经存在盘上',
      seen?.kind === 'fetch' && seen?.task?.target_count === 2, `第一次请求那一刻盘上 target_count=${seen?.task?.target_count}`)
    named('调高目标后新加的名额先给少抓了一页的关键词，不先给排在前面的',
      t?.pages?.[0] === 2 && t?.pages?.[1] === 2, `盘上 pages=${JSON.stringify(t?.pages)}，应为 {"0":2,"1":2}`)
    const again = go(f, '不带 --target 再续跑', [], 4)
    if (again.ok) named('调高过的目标人数留在任务里，之后不带 --target 续跑仍按它',
      summaryOf(again.stdout).target === 2 && jsonFile(f.task)?.target_count === 2 && searchHits(f.log) === 1,
      `target=${summaryOf(again.stdout).target}，盘上=${jsonFile(f.task)?.target_count}，一共搜了 ${searchHits(f.log)} 次`)
    const kept = fileText(f.task)
    const less = go(f, '比现在的目标小', ['--target', '1'], 2)
    if (less.ok) named('--target 比盘上的目标人数小时以 2 拒绝，任务不变',
      less.status === 2 && less.stderr.includes('只用来调高') && less.stderr.includes('现在的目标是 2 人') && fileText(f.task) === kept,
      `退出 ${less.status}：${less.stderr.trim().slice(-200)}`)
  }

  const no = raised('refused', 1_000_000, 1)
  const before = fileText(no.task)
  const refusals = [
    { what: '缺人数', args: ['--target'], says: '已采到 1 位' },
    { what: '用等号连着写', args: ['--target=9'], says: '--target=9' },
    { what: '人已经够了', args: ['--target', '1'], says: '已采到 1 位' },
  ].map(c => ({ ...c, r: go(no, c.what, c.args, 2) }))
  if (refusals.every(c => c.r.ok)) named('--target 被拒时以 2 退出、一次请求都不发、task.json 逐字不变、不写评审正本',
    refusals.every(c => c.r.status === 2 && c.r.stderr.includes(c.says))
      && fileText(no.log) === '' && fileText(no.task) === before && !existsSync(join(no.taskDir, 'agent-review.json')),
    refusals.map(c => `${c.what}：退出 ${c.r.status}`).join('；') + `；请求「${fileText(no.log)}」，task.json ${fileText(no.task) === before ? '没变' : '变了'}`)

  const cfg = join(no.cwd, 'new.json')
  writeFileSync(cfg, JSON.stringify({ product: 'raisenew', market: 'US', target_count: 1, budget_usd: 1,
    tasks: [{ keyword: 'k', dimension: 'category', platform: 'tiktok' }] }))
  const fresh = runBoth('collect 调高目标人数：用在新建上', [S('collect.ts'), '--config', cfg, '--target', '5'], no.cwd,
    { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(no.log))
  if (fresh.ok) named('--target 用在新建上以 2 拒绝，不建任务目录、不发请求',
    fresh.status === 2 && fresh.stderr.includes('--resume') && !existsSync(join(no.cwd, 'output')) && fileText(no.log) === '',
    `退出 ${fresh.status}，output ${existsSync(join(no.cwd, 'output')) ? '建了' : '没建'}，请求「${fileText(no.log)}」`)

  // 总上限 $0.001 只够一次搜索：调高目标以后照旧停在这个上限
  const tight = raised('budget', 1000, 0.001)
  const stopped = go(tight, '预算没加', ['--target', '9'], 3)
  if (stopped.ok) {
    const t = jsonFile(tight.task)
    named('调高目标人数不加预算：总上限不变，钱不够照旧存断点以 3 停下',
      stopped.status === 3 && t?.target_count === 9 && t?.budget_usd === 0.001 && t?.cost_ledger?.limit_micro_usd === 1000,
      `退出 ${stopped.status}，盘上 target_count=${t?.target_count}，budget_usd=${t?.budget_usd}，上限=${t?.cost_ledger?.limit_micro_usd}`)
    const kept = fileText(tight.task)
    const low = go(tight, '同时给的 --budget 比已花的少', ['--target', '20', '--budget', '0.0005'], 2)
    if (low.ok) named('同时给的 --budget 被拒时，目标人数也不变',
      low.status === 2 && fileText(tight.task) === kept, `退出 ${low.status}，盘上 target_count=${jsonFile(tight.task)?.target_count}`)
    const both = go(tight, '同时加预算', ['--target', '20', '--budget', '0.002'], 3)
    if (both.ok) named('--target 与 --budget 一起给时两个都写进 task.json',
      jsonFile(tight.task)?.target_count === 20 && jsonFile(tight.task)?.budget_usd === 0.002,
      `盘上 target_count=${jsonFile(tight.task)?.target_count}，budget_usd=${jsonFile(tight.task)?.budget_usd}`)
  }
  // 根上的总预算与账上的上限对不上：给一个新总上限就能修好，不许因此拒绝调高
  const mixed = raised('conflict', 1_000_000, 3)
  const fixed = go(mixed, '两处总上限对不上，同时给新的', ['--target', '2', '--budget', '1'], 4)
  if (fixed.ok) named('两处总上限对不上时 --target 与 --budget 一起给照样收下、接着搜',
    fixed.status === 4 && jsonFile(mixed.task)?.target_count === 2 && jsonFile(mixed.task)?.budget_usd === 1 && searchHits(mixed.log) === 1,
    `退出 ${fixed.status}，target_count=${jsonFile(mixed.task)?.target_count}，budget_usd=${jsonFile(mixed.task)?.budget_usd}，搜了 ${searchHits(mixed.log)} 次`)
  // 发请求途中被强行结束留下的没结清的一次：续跑付不了钱，调高要拒绝，并照实说
  const stuck = costFixture('raise-pending',
    knownCosts(1_000_000, [], { endpoint: TT_PROFILE, price_version: COST_VERSION, unit_micro_usd: 1000, attempt_id: 1 }),
    { target_count: 1, done: [] }, [costPerson()])
  const frozen = fileText(stuck.task)
  const refused = go(stuck, '有没结清的一次请求', ['--target', '9'], 2)
  if (refused.ok) named('有没结清的费用时 --target 以 2 拒绝：说不能再发付费请求，任务不变、不发请求',
    refused.status === 2 && refused.stderr.includes('没有能接着搜的关键词（费用账核不了')
      && fileText(stuck.task) === frozen && fileText(stuck.log) === '',
    `退出 ${refused.status}：${refused.stderr.trim().slice(-300)}`)
  criterion('F10.a')
  criterion('F10.b')
  criterion('F10.c')
  criterion('F10.d')
  criterion('F10.f')
})

// ---- D6.i／D6.l：请求发出去了、钱扣了，在记下来之前抛了 ----
group('paid-request-crash-before-record', [], () => {
  // 供应商换了响应结构：200 已返回、`charge()` 已计费且不退，而 `pickList` 认不出结构抛出。
  // 这条路上 `offsets` 那个键从头到尾没被写过 —— 一度打算拿它兼职回答「问过没有」，
  // 于是一个付过钱的词在盘上看起来像从没问过（ADR-94 第十五节甲，独立复核的实测反例）。
  // **只能端到端跑**：写它的是入口脚本搜索调用外面那个 finally，缺省那个验证者够不到。
  const paid = join(tmp, 'paidbutlost')
  mkdirSync(join(paid, 'memory'), { recursive: true })
  const paidCfg = join(paid, 'paid.json')
  writeFileSync(paidCfg, JSON.stringify({
    product: 'paidlost', market: 'US', target_count: 9999, budget_usd: 1,
    tasks: [{ keyword: 'force-schema-kw', dimension: 'category', platform: 'tiktok' }],
  }))
  // 认不出结构 → TikHubError 冒到 main()，stopped='error'、退出码 1
  const paidRun = runBoth('collect 请求成功计费之后才抛：以出错收尾',
                          [S('collect.ts'), '--config', paidCfg], paid, { status: 1 })
  if (paidRun.ok) {
    const pdir = onlyDir(paid, 'paidlost')
    // 断点不在约定的文件名下时（`M-D6-n` 那类变异）读成 undefined 让这一段跳过，
    // **不是让自检崩** —— 崩了那条变异会被判「跑不起来」，功劳记错了人
    // （同本文件 `requestsOnDisk` 的先例）。
    let pstate: any
    try { pstate = JSON.parse(readFileSync(join(paid, pdir ?? '', 'task.json'), 'utf8')) } catch {}
    if (pstate !== undefined) {
      named('请求付过钱就留得下痕迹，哪怕它抛在记录之前',
            pstate.answered?.[0] >= 1 && pstate.requests >= 1
            && pstate.offsets !== undefined && pstate.offsets[0] === 'none_yet',
            `盘上 answered=${JSON.stringify(pstate.answered)}、offsets=${JSON.stringify(pstate.offsets)}、`
            + `requests=${pstate.requests} —— 只认 offsets 的话这个词看起来从没问过，`
            + '而它的钱已经花掉了，续跑会再买一次同样的第一页')
      named('那一次拿回几条永远补不回来 → 条数记成「注定不全」',
            pstate.found !== undefined && pstate.found[0] === null,
            `盘上 found=${JSON.stringify(pstate.found)} —— 不记 null 的话，下一页成功时`
            + '它会从 0 重新数起，凑出一个偏小、却和真测量值印在同一列的数')
    }
    // 供应商把结构改回来之后**又抓成功了几页**：那个 null 不许被凑成一个数（D6.l）。
    // ⚠️ 这一段就是独立复核第二条 blocking 的复现，实测 found 会从 null 变成 12。
    if (pdir !== undefined) {
      let ok = false
      try {
        const f = join(paid, pdir, 'task.json')
        const st = JSON.parse(readFileSync(f, 'utf8'))
        st.tasks[0].keyword = 'recovered-kw'      // 结构认得出了
        writeFileSync(f, JSON.stringify(st, null, 2), 'utf8')
        ok = true
      } catch {}
      if (ok) {
        const again = runBoth('collect 供应商把结构改回来了：同一个词又抓成功几页',
                              [S('collect.ts'), '--resume', pdir, '--budget', '1'], paid)
        if (again.ok) {
          let st2: any
          try { st2 = JSON.parse(readFileSync(join(paid, pdir, 'task.json'), 'utf8')) } catch {}
          named('又抓成功几页，也不把「注定不全」凑成一个数',
                st2?.found !== undefined && st2.found[0] === null && st2.offsets?.[0] > 0,
                `盘上 found=${JSON.stringify(st2?.found)}、offsets=${JSON.stringify(st2?.offsets)}`
                + ' —— 真值是它加上第一次那笔已付费的未知条数，凑出来的那个数偏小却像测量值')
        }
      }
    }
  }
})

// ---- D6.i／D6.l：402 退了费 —— 钱没花，盘上不许记成「发出过付费请求」 ----
group('refunded-402-not-recorded-paid', [], () => {
  // 判据逐字：「402／429 退了费的不计入 —— 钱没花、续跑会照常重试，读作『还没问过』
  // 既如实也可行动。」这一半在**入口**：`paid` 取的是预算计数器的**净**增量，
  // `charge()` 加、`refund()` 减，402 那一次净增 0。
  // ⚠️ 独立复核实测：把 `paid` 换成 `Math.max(…, 1)`，整条检查链一个字都不说 ——
  // 一个一分钱没花的词从此在盘上「发出过 1 次付费请求」，而且因为它抛了，
  // 条数还被永久钉成 `null`（ADR-94 第十五节丙）。
  const refunded = join(tmp, 'refunded402')
  mkdirSync(join(refunded, 'memory'), { recursive: true })
  const refCfg = join(refunded, 'ref.json')
  writeFileSync(refCfg, JSON.stringify({
    product: 'refunded', market: 'US', target_count: 9999, budget_usd: 1,
    tasks: [{ keyword: 'force-402-kw', dimension: 'category', platform: 'tiktok' }],
  }))
  // 402 是对面拒收：不重试、直接抛穿搜索循环 → stopped='error'、退出码 5（ADR-193）
  const refRun = runBoth('collect 供应商拒收（402）：以出错收尾',
                         [S('collect.ts'), '--config', refCfg], refunded, { status: 5 })
  if (refRun.ok) {
    let rstate: any
    try {
      rstate = JSON.parse(readFileSync(join(refunded, onlyDir(refunded, 'refunded') ?? '', 'task.json'), 'utf8'))
    } catch {}
    if (rstate !== undefined) {
      named('退了费的那一次不留痕迹 —— 钱没花，续跑会照常重试它',
            rstate.answered !== undefined && rstate.answered[0] === 'none_yet'
            && rstate.found !== undefined && rstate.found[0] === 'none_yet'
            && rstate.requests === 0,
            `盘上 answered=${JSON.stringify(rstate.answered)}、found=${JSON.stringify(rstate.found)}、`
            + `requests=${rstate.requests} —— 一分钱没花的词被记成「发出过付费请求」，`
            + '而且因为它抛了，条数还会被永久钉成 null：一个从没查过的词从此「注定不全」')
    }
  }
})

// ---- profile 补全阶段遇 TikHub 402 立即停，以 stopped=error 收尾（退出码原为 1，ADR-193 起为 5） ----
group('profile-402-stop', [], () => {
  // 改前（主干 0917a2f 实测，与卡片「复现步骤与实测结果」一致）：profile 端点回 402 时只计作那个人补全失败，
  // 接着为其余待补的人照发请求，收尾仍是 done／target、退 0。先于修补写成，看过它对着未修的代码红。
  //
  // 期待值的出处（没读 collect.ts 补全函数与 main 的函数体，也没把实现打印的值抄进来）：
  //  · skill/references/providers/tikhub.md「错误处理」402 那一行：「**停止**，告诉用户去充值，不要重试」。
  //    修法照需求所有者定的修复范围（D6.ab）：profile 补全阶段的 402 与搜索阶段同一种收尾 —— stdout 照常有汇总 JSON，
  //    `stopped` 为 `error`、`error` 为 402 的提示、退出码 1；第一个 402 之后不再发任何请求（同一人的 IG V2 降级、
  //    其余待补的人都不发）；非 402 的单人失败照旧计数、接着补其余的人，不扩大成「任何错误都停」。
  //  · 402 的提示原文是 scripts/providers/tikhub.ts 遇 402 抛出的那一句（卡片「代码位置」转述）；卡片「其余 402
  //    路径核对结果」记的搜索阶段实测汇总 `error` 也正是这一句。同组最后一条对照把搜索阶段再验一遍。
  //  · 待补 profile 几人：D6.p（简介没查过、或查过但没有外链的仍待补）手数；四种收尾同一续跑口径（D6.q／D6.r）。
  //  · 断点的净次数：D6.s，只数 HTTP 200（这里没有无 HTTP 状态的），402／404 已撤销、不计。
  //  · `profile_failed`：需求方 2026-10-31 13:00 CST 裁决（派发方转达，D6.z，今 D6.ab）—— 402 那人不计入、算待补，只数 402 之前非 402 的失败。
  //
  // 夹具：关键词带 `profile-halt` 时假 fetch 回三个人（profhalt_a／b／c，粉丝 82000／90000／95000，都在闸门之内、
  // 都没带简介），`FAKE_FETCH_HALT_*` 让这三人发到某个 profile 端点的第 n 次请求起都回 402 或 404（fake-fetch.ts
  // `HALT_PEOPLE` 那段）。「先补谁」不在契约里，下面每条都写成与先后无关的形状。
  //
  // 「402 之后零请求」看的是假 fetch 的账本（FAKE_FETCH_LEDGER，每次响应之前追加一行「状态 ⇥ pathname」）。
  // 零记录不单独当证据（process/4-VERIFY.md「观察器的零记录」）：**同一次运行、同一份账本**里，402 之前的搜索要真记下了、
  // 402 那一行也要记下了，才去判「402 之后再无记录」。对照不成立是夹具失格（带夹具记号），这一跑的具名断言都不判。
  // IG「不降级 V2」另配一份阳性对照：同一种接线下 V3 回 404 时账本要真记下 V2 那一行。
  //
  // 认领 D6.ab（组末尾；ADR-193 接替 D6.z，补上「N 人补全失败」那一行）。整条映射由 D6.aa（接替 D6.y、D6.x）管，留给独立黑盒测试包，这里不认（ADR-183 末尾、ADR-193）。
  const root = join(tmp, 'profile-402-stop')
  const HALT = ['profhalt_a', 'profhalt_b', 'profhalt_c']
  const MSG_402 = 'TikHub 余额不足，请充值后重试'
  const FREE = /续跑不产生新的请求/
  const isSearch = (l: string) => l === `200\t${TT_SEARCH}` || l === `200\t${IG_REELS}`
  type Halt = { name: string; cwd: string; status: number | null; stdout: string; stderr: string; sum: any; lines: string[] }
  /** 起一次 collect（新建任务、预算 $1），交回两股输出、汇总（读不成 JSON 是 undefined）与这一跑的账本 */
  const collectHalt = (name: string, label: string, task: Record<string, unknown>, target: number,
    fault: { path: string; status: 402 | 404; from: number; before?: 404 } | undefined, want: number,
    extraEnv: NodeJS.ProcessEnv = {}): Halt | undefined => {
    const cwd = join(root, name)
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    const cfg = join(cwd, 'config.json'), log = join(cwd, 'attempts.tsv')
    writeFileSync(cfg, JSON.stringify({ product: name, market: 'US', target_count: target, budget_usd: 1, tasks: [task] }))
    const knobs = fault === undefined ? {} : { FAKE_FETCH_HALT_PATH: fault.path,
      FAKE_FETCH_HALT_STATUS: String(fault.status), FAKE_FETCH_HALT_FROM: String(fault.from),
      ...(fault.before === undefined ? {} : { FAKE_FETCH_HALT_BEFORE: String(fault.before) }) }
    // 退出码本身就是下面具名断言点名的东西：别的正常退出码交给它们判，被信号打死照旧带进程记号
    const r = runBoth(label, [S('collect.ts'), '--config', cfg], cwd,
      { status: want, soft: [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== want) }, costEnv(log, { ...knobs, ...extraEnv }))
    if (!r.ok) return undefined
    let sum: any
    try { sum = JSON.parse(r.stdout) } catch { sum = undefined }
    return { name, cwd, status: r.status, stdout: r.stdout, stderr: r.stderr, sum, lines: fetchAttempts(log) }
  }
  /** 账本里第一次拒收那一行的下标。它之前要有搜索、除 `early` 那几行外全是 200；不成立报夹具失格、交回 undefined */
  const refusedAt = (h: Halt, path: string, status: number, early: string[] = []): number | undefined => {
    const at = h.lines.indexOf(`${status}\t${path}`)
    const before = at > 0 ? h.lines.slice(0, at) : []
    if (before.some(isSearch) && JSON.stringify(before.filter(l => !l.startsWith('200\t'))) === JSON.stringify(early)) return at
    failed++
    console.error(`  ✗ ${h.name} 夹具${SELFCHECK_FIXTURE_MARK}：账本里要先记下搜索${early.length ? `与 ${JSON.stringify(early)}` : ''}、再记下 ${status} ${path}，`
      + `实际 ${JSON.stringify(h.lines)} —— 观察器没接上、或这一跑没走到 profile 补全，这一跑的具名断言都不判`)
    return undefined
  }
  const stopsWith402 = (h: Halt) => h.status === 5 && h.sum !== undefined
    && h.sum.stopped === 'error' && h.sum.error === MSG_402
  const how = (h: Halt) => `退出码 ${h.status}、汇总 ${h.sum === undefined ? '读不成 JSON' : `stopped=${JSON.stringify(h.sum.stopped)}`
    + `、error=${JSON.stringify(h.sum.error)}、profile_failed=${JSON.stringify(h.sum.profile_failed)}`}，账本 ${JSON.stringify(h.lines)}`
  const after = (h: Halt, at: number) => `第一次拒收之后账本里还记了 ${JSON.stringify(h.lines.slice(at + 1))}`
  const pending = (h: Halt, n: number) => new RegExp(`还有 ${n} 个人的 profile`).test(h.stderr) && !FREE.test(h.stderr)
  const okCount = (h: Halt) => h.lines.filter(l => l.startsWith('200\t')).length
  const outFile = (h: Halt, file: string) => jsonFile(join(h.cwd, onlyDir(h.cwd, h.name) ?? '', file))
  const TT = { keyword: 'profile-halt', dimension: 'category', platform: 'tiktok' }
  const IG = { keyword: 'profile-halt', dimension: 'category', platform: 'instagram' }

  // ① TikTok，关键词跑完之后补 profile，第一个人就 402 —— 卡片复现那一跑的形状（改前 done、退 0）。
  // target_count 9999：三个人凑不够，收尾不会是达标。
  const first = collectHalt('tt-first', 'collect TikTok profile 第一次请求起就回 402', TT, 9999,
    { path: TT_PROFILE, status: 402, from: 1 }, 5)
  const firstAt = first === undefined ? undefined : refusedAt(first, TT_PROFILE, 402)
  if (first !== undefined && firstAt !== undefined) {
    named('collect 在 profile 补全阶段遇 TikHub 402（TikTok）：照常输出汇总 JSON，stopped 为 error、error 为余额不足的提示，退出码 5',
      stopsWith402(first), how(first))
    named('collect 在 profile 补全阶段遇 TikHub 402 之后不再发任何请求：其余待补的人一个都不请求（TikTok）',
      first.lines.length === firstAt + 1, after(first, firstAt))
    // 402 那人不计入 profile_failed（需求方 2026-10-31 裁决）；402 之前没有别的单人失败 → 0
    named('collect 在 profile 补全第一次请求就遇 TikHub 402（TikTok）：汇总的 profile_failed 为 0，402 那人不计入补全失败',
      first.sum?.profile_failed === 0, how(first))
    // 三人都没带简介 → 三人待补（D6.p）；第一次 profile 请求就 402、之后不再请求 → 一个也没补成，仍是三人
    named('profile 补全遇 402 收尾时，续跑提示把 402 那人与之后没请求的人都算作待补 profile',
      pending(first, 3), `应说还有 3 个人的 profile、且不说续跑不产生新的请求；stderr 末几行 ${stderrTail(first.stderr)}`)
    // D6.s：净次数只数 HTTP 200，402 已撤销不计 —— 账本里回 200 的行数就是该留存的次数
    const st = outFile(first, 'task.json')
    named('profile 补全遇 402 收尾时照常保存断点：task.json 的净次数等于账本里回 200 的次数，402 不计',
      st !== undefined && st.requests === okCount(first),
      `task.json ${st === undefined ? '读不到' : `requests=${JSON.stringify(st.requests)}`}，账本里回 200 的 ${okCount(first)} 行`)
  }

  // ② TikTok，第一次 profile 请求照常回资料、第二次起 402：402 之前补好的那人要落盘，第三个人不再请求。
  const mid = collectHalt('tt-mid', 'collect TikTok profile 第二次请求起回 402', TT, 9999,
    { path: TT_PROFILE, status: 402, from: 2 }, 5)
  const midAt = mid === undefined ? undefined : refusedAt(mid, TT_PROFILE, 402)
  if (mid !== undefined && midAt !== undefined) {
    named('collect 在 profile 补全中途遇 TikHub 402（TikTok）：stopped 为 error、error 为余额不足的提示，退出码 5',
      stopsWith402(mid), how(mid))
    named('collect 在 profile 补全中途遇 TikHub 402 之后不再请求下一个人',
      mid.lines.length === midAt + 1, after(mid, midAt))
    named('collect 在 profile 补全中途遇 TikHub 402（TikTok）：汇总的 profile_failed 为 0，402 之前补成的不算失败，402 那人也不计入',
      mid.sum?.profile_failed === 0, how(mid))
    // 第一个被请求的人拿回了资料：简介是假 fetch 回的 signature、外链里有 bioLink（tikhub.md「补全：用户 Profile」），
    // 于是不再待补（D6.p）；402 那人与没被请求的那人简介仍是「没查过」（键缺席 = undefined，P1.a 的三态）→ 两人待补
    const people = outFile(mid, 'creators.raw.json')
    const three: any[] = Array.isArray(people) ? people.filter((c: any) => HALT.includes(c?.handle)) : []
    const done = three.filter(c => typeof c.bio === 'string')
    const kept = done.length === 1 && done[0].bio === `bio of ${done[0].handle}: ${done[0].handle}@example.com`
      && Array.isArray(done[0].bio_links) && done[0].bio_links.includes(`https://example.com/${done[0].handle}`)
    named('profile 补全中途遇 402 收尾时，402 之前补好的 profile 落盘，402 那人与之后没请求的人仍算待补',
      three.length === 3 && kept && three.filter(c => !('bio' in c)).length === 2 && pending(mid, 2),
      `creators.raw.json 里这三人 ${JSON.stringify(three.map(c => [c.handle, c.bio, c.bio_links]))}；`
      + `stderr 应说还有 2 个人的 profile，末几行 ${stderrTail(mid.stderr)}`)
  }

  // ③ 达标之后补 profile 撞 402（改前收尾是 target、退 0，卡片验收第 2 条）。target_count 1，第一页三个人就够；
  // `profile-halt-more` 让搜索声明还有下一页，而预算 $1 够翻满 4 页上限（skill/SKILL.md「单关键词页数上限 4 页」），
  // 于是账本里只有一次搜索 = 走到了达标。不是一次就是夹具没造对。
  const tgt = collectHalt('tt-target', 'collect 达标之后补 TikTok profile 第一次请求起就回 402',
    { ...TT, keyword: 'profile-halt-more' }, 1, { path: TT_PROFILE, status: 402, from: 1 }, 5)
  let tgtAt = tgt === undefined ? undefined : refusedAt(tgt, TT_PROFILE, 402)
  if (tgt !== undefined && tgtAt !== undefined && tgt.lines.slice(0, tgtAt).filter(isSearch).length !== 1) {
    failed++
    console.error(`  ✗ ${tgt.name} 夹具${SELFCHECK_FIXTURE_MARK}：402 之前搜了 ${tgt.lines.slice(0, tgtAt).filter(isSearch).length} 页，`
      + '不是一页 —— 没走到达标那条收尾，这一跑的具名断言都不判')
    tgtAt = undefined
  }
  if (tgt !== undefined && tgtAt !== undefined) {
    named('collect 达标之后补 profile 遇 TikHub 402：stopped 为 error（不是 target）、error 为余额不足的提示，退出码 5',
      stopsWith402(tgt), how(tgt))
    named('collect 达标之后补 profile 遇 TikHub 402 之后不再发任何请求',
      tgt.lines.length === tgtAt + 1, after(tgt, tgtAt))
    named('collect 达标之后补 profile 遇 TikHub 402：汇总的 profile_failed 为 0，402 那人不计入补全失败',
      tgt.sum?.profile_failed === 0, how(tgt))
  }

  // ④ V2 降级的观察器阳性对照：V3 回 404（不是 402）时照旧降级去请求 V2（卡片「代码位置」：只有 402 原样重抛、
  // 不降级 V2）。同一份假 fetch、同一种账本接线，要真记下 V2 那一行，⑤ 里「402 时不发 V2」的零记录才有依据。
  const igDown = collectHalt('ig-404', 'collect IG profile V3 一律回 404（V2 降级请求观察器阳性对照）', IG, 9999,
    { path: IG_PROFILE, status: 404, from: 1 }, 0)
  let v2Seen = false
  if (igDown !== undefined) {
    v2Seen = igDown.lines.includes(`200\t${IG_PROFILE_V2}`)
    if (!v2Seen) {
      failed++
      console.error(`  ✗ ${igDown.name} 夹具${SELFCHECK_FIXTURE_MARK}：V3 回 404，账本里却一次 V2 请求也没记下 `
        + `${JSON.stringify(igDown.lines)} —— 观察器看不见 V2，「402 时不降级 V2」那条没有依据，不判`)
    } else {
      // 非 402 的失败不停（卡片「修复范围」末句）：关键词跑完、三人凑不够 9999 → done、退 0，同改前
      named('collect 在 IG profile V3 遇非 402 的失败（404）时不停：照旧降级到 V2，收尾仍是 done、退出码 0',
        igDown.status === 0 && igDown.sum?.stopped === 'done', how(igDown))
    }
  }

  // ⑤ IG，profile V3 第一个人就 402（卡片未核实项 2；改前实测：不降级 V2，但接着请求了下一个人，done、退 0）
  const ig = collectHalt('ig-first', 'collect IG profile V3 第一次请求起就回 402', IG, 9999,
    { path: IG_PROFILE, status: 402, from: 1 }, 5)
  const igAt = ig === undefined ? undefined : refusedAt(ig, IG_PROFILE, 402)
  if (ig !== undefined && igAt !== undefined) {
    named('collect 在 profile 补全阶段遇 TikHub 402（IG，V3 回 402）：照常输出汇总 JSON，stopped 为 error、error 为余额不足的提示，退出码 5',
      stopsWith402(ig), how(ig))
    named('collect 在 IG profile V3 遇 TikHub 402 之后不再发任何请求：同一人不降级 V2，其余待补的人也不请求',
      ig.lines.length === igAt + 1, after(ig, igAt))
    named('collect 在 IG profile V3 遇 TikHub 402：汇总的 profile_failed 为 0，402 那人不计入补全失败',
      ig.sum?.profile_failed === 0, how(ig))
    if (v2Seen) {
      named('collect 在 IG profile V3 遇 TikHub 402 时，同一人不降级去请求 V2',
        !ig.lines.some(l => l.endsWith(`\t${IG_PROFILE_V2}`)), `账本 ${JSON.stringify(ig.lines)}`)
    }
  }

  // ⑥ 非 402 的单人失败不扩大成「停」：第一次 profile 请求照常回资料，第二次起 404。手数：第二、三个人各失败一次
  // → profile_failed 2（第三个人被请求了才数得到 2 —— 这就是「接着补其余的人」）；关键词跑完、凑不够 9999 → done、
  // 退 0（同改前）；那两人简介没查过 → 续跑提示两人待补（D6.p）。
  const nf = collectHalt('tt-404', 'collect TikTok profile 第二次请求起回 404', TT, 9999,
    { path: TT_PROFILE, status: 404, from: 2 }, 0)
  const nfAt = nf === undefined ? undefined : refusedAt(nf, TT_PROFILE, 404)
  if (nf !== undefined && nfAt !== undefined) {
    named('collect 在 profile 补全遇非 402 的单人失败（404）时照旧计入 profile_failed、接着补其余的人，收尾仍是 done、退出码 0',
      nf.status === 0 && nf.sum?.stopped === 'done' && nf.sum?.profile_failed === 2 && pending(nf, 2),
      `${how(nf)}；stderr 应说还有 2 个人的 profile，末几行 ${stderrTail(nf.stderr)}`)
  }

  // ⑦ 对照：搜索阶段的 402 本来就是这种收尾（卡片「其余 402 路径核对结果」第一条，实测）—— profile 阶段修好后与它一致
  const search = collectHalt('search-402', 'collect 搜索阶段就回 402',
    { keyword: 'force-402-searchstage', dimension: 'category', platform: 'tiktok' }, 9999, undefined, 5)
  if (search !== undefined) {
    named('collect 在搜索阶段遇 TikHub 402 照旧：stopped 为 error、error 为余额不足的提示，退出码 5',
      stopsWith402(search), how(search))
  }

  // ⑧ 402 之前已有一次非 402 的单人失败：第一次 profile 请求回 404、第二次起 402。手数（2026-10-31 裁决：profile_failed
  // 只数 402 之前非 402 的失败）：404 那人计 1，402 那人不计，第三个人不再请求 → 1；三人简介都没查成 → 三人待补（D6.p）。
  // 账本里 404、402 两行都要真记下（`refusedAt` 的 early），才判 402 之后再无记录。
  const mix = collectHalt('tt-404-402', 'collect TikTok profile 第一次请求回 404、第二次起回 402', TT, 9999,
    { path: TT_PROFILE, status: 402, from: 2, before: 404 }, 5)
  const mixAt = mix === undefined ? undefined : refusedAt(mix, TT_PROFILE, 402, [`404\t${TT_PROFILE}`])
  if (mix !== undefined && mixAt !== undefined) {
    named('collect 在 profile 补全先遇一次 404、再遇 TikHub 402（TikTok）：stopped 为 error、error 为余额不足的提示，退出码 5',
      stopsWith402(mix), how(mix))
    named('collect 在 profile 补全先遇 404、再遇 TikHub 402 之后不再请求下一个人', mix.lines.length === mixAt + 1, after(mix, mixAt))
    named('collect 在 profile 补全先遇 404、再遇 TikHub 402：汇总的 profile_failed 为 1，只数 402 之前那次 404，不含 402 那人',
      mix.sum?.profile_failed === 1, how(mix))
    named('profile 补全先 404 后 402 收尾时，续跑提示把 404 那人、402 那人与之后没请求的人都算作待补 profile',
      pending(mix, 3), `应说还有 3 个人的 profile、且不说续跑不产生新的请求；stderr 末几行 ${stderrTail(mix.stderr)}`)
    // 402 收尾修复第 1 项：补全循环被 402 打断时，「N 人补全失败」那一行也照打，与汇总的 profile_failed 对得上
    named('collect 在 profile 补全先遇 404、再遇 TikHub 402：stderr 照打「1 人补全失败」那一行，与汇总的 profile_failed 对得上',
      /1 人补全失败/.test(mix.stderr) && mix.sum?.profile_failed === 1, `stderr 末几行 ${stderrTail(mix.stderr)}`)
  }
  // ⑨ 402 收尾修复 11-01 追加的那一段：补 profile 的单人 catch 重抛费用错误（CostError）时，「N 人补全失败」那一行也照打。
  // 造法：TikTok profile 每一次都回 404（三人逐个失败），再用测试观察的保存失败注入（kol-test-observer/v1，
  // skill/references/output-format.md「测试观察用的记录文件与保存失败注入」）让第 K 次预留保存（保存点 SP-R）失败 ——
  // 预算把它记成保存费用失败、以费用错误抛出，正落在补 profile 那一处单人 catch 的重抛那一支。
  // K = 搜索那几次预留 + 2：第一个人的 profile 请求照常发出并 404，第二个人的预留保存就失败。
  // 手数：失败前只有第一个人 404 → stderr 打「1 人补全失败」；这一路是保存失败，按 ADR-193 退 6、不出汇总。
  const searchReserves = 1 // TikTok 一页搜索（profile-halt 关键词，has_more 为 0）
  const costCwd = join(root, 'tt-404-cost')
  mkdirSync(costCwd, { recursive: true })
  writeFileSync(join(costCwd, FAULT_FILE), JSON.stringify({ ...FAULT_OK, occurrence: searchReserves + 2 }))
  const cost = collectHalt('tt-404-cost', 'collect TikTok profile 每次都回 404、第二个人的预留保存被注入失败', TT, 9999,
    { path: TT_PROFILE, status: 404, from: 1 }, 6, { [TOBS_VAR]: join(root, 'tt-404-cost-observer.jsonl') })
  if (cost !== undefined) {
    // 夹具资格只核走到了 profile 补全：先是搜索、紧接着第一次 profile 请求回 404。之后怎样交给具名断言判。
    const firstProfile = cost.lines.findIndex(l => !isSearch(l))
    const shaped = firstProfile > 0 && cost.lines.slice(0, firstProfile).every(isSearch)
      && cost.lines[firstProfile] === `404\t${TT_PROFILE}`
    if (!shaped) {
      failed++
      console.error(`  ✗ tt-404-cost 夹具${SELFCHECK_FIXTURE_MARK}：要先记下搜索、紧接着记下一次 404 ${TT_PROFILE}，`
        + `实际账本 ${JSON.stringify(cost.lines)}，stderr 末几行 ${stderrTail(cost.stderr)} —— 这一跑的具名断言不判`)
    } else {
      // 费用错误照样往外抛（不被当成那一个人的失败吞掉、接着补下一个人）：注入那次之后再无请求，保存失败退 6、不出汇总
      named('collect 在 profile 补全遇费用错误（保存费用失败）即中止：退出码 6、不出汇总、之后不再请求下一个人',
        cost.status === 6 && cost.stdout.trim() === '' && cost.lines.length === firstProfile + 1 && /注入的保存失败/.test(cost.stderr),
        `退出码 ${cost.status}，stdout ${JSON.stringify(cost.stdout.slice(0, 120))}，账本 ${JSON.stringify(cost.lines)}，stderr 末几行 ${stderrTail(cost.stderr)}`)
      named('collect 在 profile 补全先遇 404、再因费用错误（保存费用失败）中止：stderr 照打「1 人补全失败」那一行',
        /1 人补全失败/.test(cost.stderr), `退出码 ${cost.status}，stderr 末几行 ${stderrTail(cost.stderr)}`)
    }
  }

  // ①–⑧ 合起来是 D6.ab 的每一半：停与提示、零请求（含 IG 不降级）、profile_failed 只数 402 之前非 402 的失败、
  // 待补与续跑提示、402 之前补成的落盘、非 402 不停（④⑥）、达标与否都一样（①③）。负片 M-D6-bm、M-D6-bn
  criterion('D6.ab')
})

// ---- D6.aa：collect 的收尾标签与退出码，一种收尾一跑 ----
// 期待值只出自 D6.aa 原文（docs/requirements.json），没有照实现打印的值抄：每种收尾的 `stopped`、退出码、
// 有没有汇总 JSON。402 那一句的原文与 profile-402-stop 组同一处出处（skill/references/providers/tikhub.md 与 D6.ab）。
// 夹具只用公开的触发方式：假 fetch 的关键词与环境变量（fake-fetch.ts 文件头）、缺 API key、
// 公开契约 kol-test-observer/v1 的保存失败注入（skill/references/output-format.md 末节）、写坏的记忆文件。
// profile 补全阶段的 402 那一路归 D6.ab（profile-402-stop 组）；收尾时评审文件有问题退 2、收尾保存评审正本或名单失败退 6
// 由 review-cli-entry-collect-exit、review-cli-entry-collect-wrapup 两组判。三组都跑完了，D6.aa 由下面的 collect-wrap-up-claim 组认领。
const collectWrapUpDone = { scenarios: false, reviewExit: false, reviewWrapup: false }
group('collect-wrap-up-mapping', [], () => {
  const root = join(tmp, 'collect-wrap-up-mapping')
  const MSG_402 = 'TikHub 余额不足，请充值后重试'
  const TT = (keyword: string) => ({ keyword, dimension: 'category', platform: 'tiktok' })
  type Run = { cwd: string; status: number | null; stdout: string; stderr: string; sum: any; lines: string[]; taskDir?: string }
  /** 起一次 collect：新建任务（`config`）或续跑（`resume` 给目录）；`prepare` 在起之前往当前目录里放东西 */
  const collect = (name: string, label: string, want: number,
    o: { config?: Record<string, unknown>; resume?: string; cwd?: string; prepare?: (cwd: string) => void; env?: NodeJS.ProcessEnv }): Run | undefined => {
    const cwd = o.cwd ?? join(root, name)
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    const log = join(cwd, `attempts-${name}.tsv`)
    o.prepare?.(cwd)
    let args: string[]
    if (o.resume !== undefined) args = [S('collect.ts'), '--resume', o.resume]
    else {
      const cfg = join(cwd, 'config.json')
      writeFileSync(cfg, JSON.stringify({ product: name, market: 'US', ...o.config }))
      args = [S('collect.ts'), '--config', cfg]
    }
    const r = runBoth(label, args, cwd, { status: want, soft: [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== want) }, costEnv(log, o.env ?? {}))
    if (!r.ok) return undefined
    let sum: any
    try { sum = JSON.parse(r.stdout) } catch { sum = undefined }
    const dir = onlyDir(cwd, name)
    return { cwd, status: r.status, stdout: r.stdout, stderr: r.stderr, sum, lines: fetchAttempts(log),
      ...(dir === undefined ? {} : { taskDir: join(cwd, dir) }) }
  }
  const how = (r: Run) => `退出码 ${r.status}、stdout ${JSON.stringify(r.stdout.slice(0, 160))}、账本 ${JSON.stringify(r.lines)}，stderr 末几行 ${stderrTail(r.stderr)}`
  const isSummary = (r: Run, stopped: string) => r.sum !== undefined && r.sum.stopped === stopped
  const noSummary = (r: Run) => r.stdout.trim() === ''
  const badMemory = (cwd: string) => writeFileSync(join(cwd, 'memory', 'creators.json'), '{这不是 JSON')
  const saveFault = (cwd: string) => writeFileSync(join(cwd, '.kol-save-fault.json'),
    JSON.stringify({ schema: 'kol-save-fault/v1', point: 'SP-200', occurrence: 1 }))
  const observed = (name: string) => ({ KOL_TEST_OBSERVER_EVENTS: join(root, name, 'observer-events.ndjson') })
  const searches = (r: Run) => r.lines.filter(l => l.endsWith(`\t${TT_SEARCH}`)).length

  // 关键词跑完：三个人凑不够 9999，搜索那页说没有下一页（`profile-halt`）—— done、退 0、有汇总
  const done = collect('wrap-done', 'collect 关键词跑完', 0,
    { config: { target_count: 9999, budget_usd: 1, tasks: [TT('profile-halt')] } })
  if (done !== undefined) named('collect 关键词跑完：stdout 出汇总 JSON，stopped 为 done，退出码 0',
    done.status === 0 && isSummary(done, 'done') && searches(done) > 0, how(done))

  // 分页记录表整张缺失（F9.e）：拿上一跑的任务，done 清空、offsets 删掉再续跑 —— 不发关键词搜索请求，照样 done、退 0，
  // 汇总里 keywords_done 与 pending_keywords 照实说进度（关键词没记进 done，所以仍在待办里）
  if (done !== undefined && done.taskDir === undefined) {
    failed++; console.error(`  ✗ wrap-offsets 夹具${SELFCHECK_FIXTURE_MARK}：上一跑找不到唯一的任务目录，续跑这一种没法验`)
  } else if (done?.taskDir !== undefined) {
    const file = join(done.taskDir, 'task.json'), task = jsonFile(file)
    if (task === undefined) { failed++; console.error(`  ✗ wrap-offsets 夹具${SELFCHECK_FIXTURE_MARK}：上一跑没留下可读的 task.json`) }
    else {
      delete toOldProgress(task).offsets; task.done = []
      writeFileSync(file, JSON.stringify(task))
      const resumed = collect('wrap-offsets', 'collect 续跑没有分页记录表的任务', 0, { cwd: done.cwd, resume: done.taskDir })
      if (resumed !== undefined) named('collect 续跑整张分页记录表缺失的任务：不发关键词搜索请求，照样 done、退出码 0，汇总的 keywords_done 与 pending_keywords 照实说进度',
        resumed.status === 0 && isSummary(resumed, 'done') && searches(resumed) === 0
          && resumed.sum.keywords_done === 0 && Array.isArray(resumed.sum.pending_keywords) && resumed.sum.pending_keywords.length === 1,
        how(resumed))
    }
  }

  // 达标：第一页三个人就够目标 1 人，搜索那页说还有下一页（`profile-halt-more`）—— target、退 4
  const target = collect('wrap-target', 'collect 达标', 4,
    { config: { target_count: 1, budget_usd: 1, tasks: [TT('profile-halt-more')] } })
  if (target !== undefined) named('collect 达标：stdout 出汇总 JSON，stopped 为 target，退出码 4',
    target.status === 4 && isSummary(target, 'target'), how(target))

  // 预算 0：付不起第一个请求 —— budget、退 3，断点存下了
  const budget = collect('wrap-budget', 'collect 预算不够付下一个请求', 3,
    { config: { target_count: 9999, budget_usd: 0, tasks: [TT('profile-halt')] } })
  if (budget !== undefined) named('collect 余额不足以支付下一请求：断点存下，stdout 出汇总 JSON，stopped 为 budget，退出码 3',
    budget.status === 3 && isSummary(budget, 'budget') && budget.taskDir !== undefined
      && jsonFile(join(budget.taskDir, 'task.json'))?.budget_usd === 0 && budget.lines.length === 0, how(budget))

  // 搜索阶段 402：第一个关键词就 402，第二个关键词不再请求
  const s402 = collect('wrap-402', 'collect 搜索阶段遇 402', 5,
    { config: { target_count: 9999, budget_usd: 1, tasks: [TT('force-402-wrap'), TT('profile-halt')] } })
  if (s402 !== undefined) named('collect 搜索阶段遇供应商余额不足（402）：汇总 stopped 为 error、error 为余额不足的提示，退出码 5，之后不再发任何请求',
    s402.status === 5 && isSummary(s402, 'error') && s402.sum.error === MSG_402
      && JSON.stringify(s402.lines) === JSON.stringify([`402\t${TT_SEARCH}`]), how(s402))

  // 运行中才查出的费用输入问题：缺 API key，发第一个请求时才发现 —— error、退 2、有汇总
  const nokey = collect('wrap-nokey', 'collect 缺 API key', 2,
    { config: { target_count: 9999, budget_usd: 1, tasks: [TT('profile-halt')] }, env: { TIKHUB_API_KEY: '' } })
  if (nokey !== undefined) named('collect 运行中才查出缺 API key：stdout 出汇总 JSON，stopped 为 error，退出码 2',
    nokey.status === 2 && isSummary(nokey, 'error') && nokey.lines.length === 0, how(nokey))

  // 其余运行中出错：搜索请求没拿到 HTTP 状态就断了 —— error、退 1、有汇总
  const lost = collect('wrap-lost', 'collect 搜索请求断在拿到状态之前', 1,
    { config: { target_count: 9999, budget_usd: 1, tasks: [TT('profile-halt')] },
      env: { FAKE_FETCH_FAULT: 'no-http-status', FAKE_FETCH_FAULT_PATH: TT_SEARCH } })
  if (lost !== undefined) named('collect 运行中其余出错（请求断在拿到 HTTP 状态之前）：stdout 出汇总 JSON，stopped 为 error，退出码 1',
    lost.status === 1 && isSummary(lost, 'error') && lost.lines.length === 1, how(lost))

  // 保存失败：第一次 HTTP 200 之后那次保存注入失败 —— 退 6、不出汇总
  const save = collect('wrap-save', 'collect 运行中保存费用失败', 6,
    { config: { target_count: 9999, budget_usd: 1, tasks: [TT('profile-halt')] }, prepare: saveFault, env: observed('wrap-save') })
  if (save !== undefined) named('collect 运行中保存失败：退出码 6，不出汇总 JSON',
    save.status === 6 && noSummary(save) && save.lines.length === 1, how(save))

  // 保存失败之后又读不出记忆：仍退 6
  const saveMem = collect('wrap-save-mem', 'collect 保存失败且记忆读不出', 6,
    { config: { target_count: 9999, budget_usd: 1, tasks: [TT('profile-halt')] },
      prepare: cwd => { saveFault(cwd); badMemory(cwd) }, env: observed('wrap-save-mem') })
  if (saveMem !== undefined) named('collect 保存失败之后又读不出记忆：仍退出码 6，不出汇总 JSON',
    saveMem.status === 6 && noSummary(saveMem), how(saveMem))

  // 采集跑完、断点已存之后读不出记忆：退 7、不出汇总
  const mem = collect('wrap-mem', 'collect 跑完后读不出记忆', 7,
    { config: { target_count: 9999, budget_usd: 1, tasks: [TT('profile-halt')] }, prepare: badMemory })
  if (mem !== undefined) named('collect 采集结束、断点已存之后读不出记忆：退出码 7，不出汇总 JSON',
    mem.status === 7 && noSummary(mem) && mem.taskDir !== undefined && existsSync(join(mem.taskDir, 'task.json')), how(mem))

  // 402 之后本地收尾失败（读不出记忆）：按失败的那一种取值（7），不出汇总
  const s402Mem = collect('wrap-402-mem', 'collect 搜索阶段 402 之后读不出记忆', 7,
    { config: { target_count: 9999, budget_usd: 1, tasks: [TT('force-402-wrap')] }, prepare: badMemory })
  if (s402Mem !== undefined) named('collect 402 之后本地收尾失败（读不出记忆）：按失败的那一种退出码 7，不出汇总 JSON',
    s402Mem.status === 7 && noSummary(s402Mem), how(s402Mem))

  // 开跑前查出的输入问题：任务列表是空的 —— 退 2、不出汇总、一个请求都不发
  const input = collect('wrap-input', 'collect 开跑前查出任务列表不合规', 2,
    { config: { target_count: 9999, budget_usd: 1, tasks: [] } })
  if (input !== undefined) named('collect 开跑前查出输入问题：退出码 2，不出汇总 JSON',
    input.status === 2 && noSummary(input) && input.lines.length === 0, how(input))

  // 其余意外异常：测试观察记录文件开不了（目录不在）—— 退 1、不出汇总
  const odd = collect('wrap-odd', 'collect 遇到意料之外的异常', 1,
    { config: { target_count: 9999, budget_usd: 1, tasks: [TT('profile-halt')] },
      env: { KOL_TEST_OBSERVER_EVENTS: join(root, 'wrap-odd', '没有这个目录', 'events.ndjson') } })
  if (odd !== undefined) named('collect 遇到其余意外异常：退出码 1，不出汇总 JSON',
    odd.status === 1 && noSummary(odd), how(odd))

  // 入口最外层的兜底：采集与收尾都过了、打汇总那一步抛出一个普通异常（预加载把 console.log 换成抛出，不碰产品代码），
  // 不是评审文件问题、也不是保存失败 —— 按 D6.aa「其余意外异常」退 1，汇总没打出来。上面那一跑走的是测试观察设施自己的退出，
  // 到不了这里；这一跑守的是入口最外层那一处
  const throwOnLog = join(root, 'throw-on-log.mjs')
  mkdirSync(root, { recursive: true })
  writeFileSync(throwOnLog, `console.log = () => { throw new Error('自检注入：打汇总那一步抛出的普通异常') }\n`)
  const outer = collect('wrap-outer', 'collect 收尾之后抛出普通异常', 1,
    { config: { target_count: 9999, budget_usd: 1, tasks: [TT('profile-halt')] },
      env: { NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(throwOnLog).href)}` } })
  if (outer !== undefined) named('collect 入口最外层兜住的其余意外异常：退出码 1，不出汇总 JSON，stderr 说出异常',
    outer.status === 1 && noSummary(outer) && outer.stderr.includes('自检注入：打汇总那一步抛出的普通异常'), how(outer))

  collectWrapUpDone.scenarios = true
})

// ---- D6.j：上一版留下的目录，两张表缺着就一直缺着 ----
group('legacy-dir-missing-tables', [], () => {
  // **只能端到端跑**：建表那两处都在入口脚本里，缺省那个验证者够不到
  // （实测 `M-D6-q` 在 npm test 下存活）。
  //
  // 造法：正常跑出一个目录 → 删掉 answered／found 两张表（＝本条落地之前建的目录）
  // → 续跑 → 看盘上有没有凭空长出一张空表。
  //
  // ⚠️ 代价是明写在判据里的：这种目录升级之后**也不会**长出这两张表，一直说「无从确认」。
  // 上一版试过「按分页记录照实迁移」，独立复核当场推翻：`offsets` 为空（钱花了、
  // 在写游标之前抛了）的那种旧目录，迁移照样建出 `answered: {}` ——
  // 一句肯定的假话，而同一份文件里 `requests: 1` 证明反面（ADR-94 第十五节丙，含实测）。
  const migBase = join(tmp, 'migrate')
  mkdirSync(join(migBase, 'memory'), { recursive: true })
  const migCfg = (name: string, budget: number) => {
    const f = join(migBase, `${name}.json`)
    writeFileSync(f, JSON.stringify({
      product: name, market: 'US', target_count: 9999, budget_usd: budget,
      tasks: [{ keyword: 'mg0', dimension: 'category', platform: 'tiktok' }],
    }))
    return f
  }
  /** 删掉两张新表，把目录退回成上一版的样子 */
  const stripNewTables = (dir: string): boolean => {
    const f = join(migBase, dir, 'task.json')
    try {
      const st = toOldProgress(JSON.parse(readFileSync(f, 'utf8')))
      delete st.answered; delete st.found
      writeFileSync(f, JSON.stringify(st, null, 2), 'utf8')
      return true
    } catch { return false }
  }
  const migState = (dir: string): any => {
    try { return JSON.parse(readFileSync(join(migBase, dir, 'task.json'), 'utf8')) } catch { return undefined }
  }
  /** 两张表还缺着没有 —— 诊断文案共用，**标签留给调用点写字面量**（见 `runBoth` 的 soft） */
  const tablesAbsent = (st: any): [boolean, string] => [
    st !== undefined && st.answered === undefined && st.found === undefined,
    `盘上 answered=${JSON.stringify(st?.answered)}、found=${JSON.stringify(st?.found)}、`
    + `requests=${st?.requests} —— 空表是一句肯定的假话（「一个都没问过」），`
    + '而这种目录的钱早就花了；一句诚实的「无从确认」退化成假话，而且不可逆',
  ]

  // (a) 续跑一次请求都发不出去：两张表缺着就该一直缺着
  {
    const first = runBoth('collect 旧目录夹具 a：先跑出一个正常目录',
                          [S('collect.ts'), '--config', migCfg('miga', 0.004)], migBase, { status: 3 })
    const dir = first.ok ? summaryOf(first.stdout).dir : undefined
    if (dir !== undefined && stripNewTables(dir)) {
      // 新总上限等于已经占用的 0.004；不能改到占用以下来伪造预算不足分支。
      const again = runBoth('collect 旧目录夹具 a：旧目录上续跑，一次请求都发不出去',
                            [S('collect.ts'), '--resume', dir, '--budget', '0.004'],
                            migBase, { status: 3 })
      if (again.ok) {
        named('旧目录续跑之后，两张表仍然缺着 —— 不凭空建出一张空表', ...tablesAbsent(migState(dir)))
      }
    }
  }

  // (b) 续跑真的又抓了几页：照样不建表 —— 惰性建表和开跑就建一样坏
  {
    const first = runBoth('collect 旧目录夹具 b：先跑出一个被预算卡停的目录',
                          [S('collect.ts'), '--config', migCfg('migb', 0.002)], migBase, { status: 3 })
    const dir = first.ok ? summaryOf(first.stdout).dir : undefined
    if (dir !== undefined && stripNewTables(dir)) {
      const again = runBoth('collect 旧目录夹具 b：旧目录上续跑，这次真的又抓了几页',
                            [S('collect.ts'), '--resume', dir, '--budget', '1'], migBase)
      if (again.ok) {
        named('旧目录上又抓了几页，两张表照样不建 —— 惰性建表和开跑就建一样坏',
              ...tablesAbsent(migState(dir)))
      }
    }
  }
})

// ---- D6.h / D6.m：页数上限跨运行有效 ----
group('page-cap-across-runs', [], () => {
  // **只能端到端跑**：计数与那道闸都在入口脚本里，缺省那个验证者够不到；而且这条判据
  // 说的正是「**跨运行**」—— 一次进程内的断言天然证不了它。
  //
  // 修之前实测：同一个关键词跨四次续跑累计抓到 **12** 页（上限 4）。原因不是「预算
  // 那条路径」—— 把本轮页数兑现成持久事实的那段收尾循环排在搜索循环**之后**，
  // 任何从 `api.search` 抛穿 `run()` 的异常都会把它整个掀掉（预算用尽只是其中一种，
  // 供应商换了响应结构走的是同一条），于是翻满 4 页却没进 done 的词在续跑里重新拿一份配额。
  const capBase = join(tmp, 'pagecap')
  mkdirSync(join(capBase, 'memory'), { recursive: true })
  const capCfg = (name: string, budget: number, keywords: readonly string[]) => {
    const f = join(capBase, `${name}.json`)
    writeFileSync(f, JSON.stringify({
      product: name, market: 'US', target_count: 9999, budget_usd: budget,
      tasks: keywords.map(k => ({ keyword: k, dimension: 'category', platform: 'tiktok' })),
    }))
    return f
  }
  const capState = (dir: string): any => {
    try { return JSON.parse(readFileSync(join(capBase, dir, 'task.json'), 'utf8')) } catch { return undefined }
  }

  // (a) 跨运行累计。额度手算：TikTok 搜索单价 0.001/次（ADR-107/108），budget 0.003 → 正好 3 次付费搜索，
  //     于是第一跑停在 3 页（不到上限 4、也没进 done）——这一半正是修之前会被丢掉的记录。
  {
    const first = runBoth('collect 页数上限夹具 a：先被预算卡停在上限以下',
                          [S('collect.ts'), '--config', capCfg('capa', 0.003, ['cap0'])],
                          capBase, { status: 3 })
    const dir = first.ok ? summaryOf(first.stdout).dir : undefined
    if (dir !== undefined) {
      const mid = capState(dir)
      named('被预算卡停的那一跑也把已抓页数落了盘 —— 丢了它，续跑就是一份新配额',
            mid?.pages?.[0] === 3 && mid.done.includes(0) === false,
            `盘上 pages=${JSON.stringify(mid?.pages)}、done=${JSON.stringify(mid?.done)}`)
      const capLedger = join(tmp, 'ledger-pagecap.tsv')
      const again = runBoth('collect 页数上限夹具 a：预算给足，续跑',
                            [S('collect.ts'), '--resume', dir, '--budget', '2'], capBase,
                            undefined, { FAKE_FETCH_LEDGER: capLedger })
      if (again.ok) {
        const after = capState(dir)
        named('collect 本轮达到页数上限的进度保留完整原任务标签',
          again.stderr.split('\n').some(l => l.includes('达页数上限')
            && l.includes('任务 1 · category · tiktok · 关键词「cap0」')),
          `达上限进度实际为 ${JSON.stringify(again.stderr.split('\n').filter(l => l.includes('达页数上限')))}`)
        // 4 是 `MAX_PAGES`（`lib/pipeline.ts`）。改那个常量本来就该让这一条红 —— 它是对外契约
        named('跨运行累计停在页数上限 4 页 —— 预算给多少都一样',
              after?.pages?.[0] === 4 && after.done.includes(0) === true,
              `盘上 pages=${JSON.stringify(after?.pages)}、done=${JSON.stringify(after?.done)}、`
              + `offsets=${JSON.stringify(after?.offsets)} —— 修之前这里会一路涨到 12 页`)
        const moreLedger = join(tmp, 'ledger-pagecap-more.tsv')
        const third = runBoth('collect 页数上限夹具 a：达上限之后再续一次',
                              [S('collect.ts'), '--resume', dir, '--budget', '2'], capBase,
                              undefined, { FAKE_FETCH_LEDGER: moreLedger })
        if (third.ok) {
          named('达上限之后续跑一次关键词搜索都不发', searchHits(moreLedger) === 0,
                `供应商收到了 ${searchHits(moreLedger)} 次关键词搜索 —— 上限只有在「不再发请求」时才是上限`)
        }
      }
    }
  }

  // (b) 上一版留下的目录（有游标、没有页数表）。两种读法必须分开，不能一刀切。
  {
    const first = runBoth('collect 页数上限夹具 b：先跑出一个目录',
                          [S('collect.ts'), '--config', capCfg('capb', 0.002, ['cap1', 'cap2'])],
                          capBase, { status: 3 })
    const dir = first.ok ? summaryOf(first.stdout).dir : undefined
    let staged = false
    if (dir !== undefined) {
      try {
        const f = join(capBase, dir, 'task.json')
        const st = toOldProgress(JSON.parse(readFileSync(f, 'utf8')))
        delete st.pages                 // ← 退回成上一版的样子
        st.offsets = { 0: 9 }           // 任务 0 抓过（几页无从确认）；任务 1 连键都没有
        st.done = []
        writeFileSync(f, JSON.stringify(st, null, 2), 'utf8')
        staged = true
      } catch {}
    }
    if (dir !== undefined && staged) {
      const legLedger = join(tmp, 'ledger-pagecap-legacy.tsv')
      const again = runBoth('collect 页数上限夹具 b：上一版留下的目录上续跑',
                            [S('collect.ts'), '--resume', dir, '--budget', '2'], capBase,
                            undefined, { FAKE_FETCH_LEDGER: legLedger })
      if (again.ok) {
        const after = capState(dir)
        named('旧目录：页数表缺着就一直缺着，不凭空建出一张空表',
              after !== undefined && after.pages === undefined,
              `盘上 pages=${JSON.stringify(after?.pages)} —— 空表把「无从确认」抹成`
              + '「一页都没抓过」，而那正好给它一份新的满配额，且不可逆')
        named('旧目录：游标里有键的不再翻页，游标里没有键的照样补到第一页（F9 不受影响）',
              after?.offsets?.[0] === 9 && typeof after?.offsets?.[1] === 'number',
              `盘上 offsets=${JSON.stringify(after?.offsets)} —— 任务 0 的游标一格都不许动`
              + '（抓了几页无从确认→按已达上限处理），而任务 1 一页都没抓过、必须拿到它的第一页')
        named('旧目录：冻住的任务写进 done —— 不写的话调度不抓，而收尾那句话仍把它算进要花钱的那一半',
              after?.done?.includes(0) === true,
              `盘上 done=${JSON.stringify(after?.done)} —— \`pendingKeywords\` 读的就是它（D6.g）`)
      }
    }
  }

  // (c) 开跑时就已达上限、却不在 done 里 —— 顶上那道闸唯一真正管得着的状态。
  //     循环里那句 `else if` 只在**本轮又抓到一页之后**才拦得住，也就是说没有这道闸，
  //     这种状态会先多买一页才停 —— 而判据写的是「达到上限之后不得再发出搜索请求」。
  //     ⚠️ 这一组是补出来的：头一版没有它，拿掉顶上那道闸的负片红在了别处（`elsewhere`），
  //     按 ADR-70 那不算抓到。一条没有夹具走到的分支就是没被验证的分支。
  {
    const first = runBoth('collect 页数上限夹具 c：先跑出一个目录',
                          [S('collect.ts'), '--config', capCfg('capc', 0.002, ['cap3'])],
                          capBase, { status: 3 })
    const dir = first.ok ? summaryOf(first.stdout).dir : undefined
    let staged = false
    if (dir !== undefined) {
      try {
        const f = join(capBase, dir, 'task.json')
        const st = JSON.parse(readFileSync(f, 'utf8'))
        st.pages = { 0: 4 }      // ← 已达上限（4 ＝ MAX_PAGES）
        st.done = []             // ← 却不在 done 里：上一版写下的、或被人手改过的状态
        writeFileSync(f, JSON.stringify(st, null, 2), 'utf8')
        staged = true
      } catch {}
    }
    if (dir !== undefined && staged) {
      const capcLedger = join(tmp, 'ledger-pagecap-atcap.tsv')
      const before = capState(dir)?.offsets?.[0]
      const again = runBoth('collect 页数上限夹具 c：已达上限的状态上续跑',
                            [S('collect.ts'), '--resume', dir, '--budget', '2'], capBase,
                            undefined, { FAKE_FETCH_LEDGER: capcLedger })
      if (again.ok) {
        const after = capState(dir)
        named('collect 开跑时已达页数上限的进度也保留完整原任务标签',
          again.stderr.split('\n').some(l => l.includes('达页数上限')
            && l.includes('任务 1 · category · tiktok · 关键词「cap3」')),
          `达上限进度实际为 ${JSON.stringify(again.stderr.split('\n').filter(l => l.includes('达页数上限')))}`)
        criterion('U8.j')
        named('开跑时就已达上限：一次关键词搜索都不发，不是「先多买一页再停」',
              searchHits(capcLedger) === 0 && after?.offsets?.[0] === before,
              `供应商收到了 ${searchHits(capcLedger)} 次关键词搜索，游标 ${before} → `
              + `${after?.offsets?.[0]} —— 判据写的是「达到上限之后不得再发出搜索请求」，`
              + '循环里那句只在又抓到一页之后才拦得住')
        named('开跑时就已达上限：补记进 done，让调度与收尾那句话对上',
              after?.done?.includes(0) === true,
              `盘上 done=${JSON.stringify(after?.done)}`)
      }
    }
  }

  criterion('D6.h')
  criterion('D6.m')
})

// ---- D6.k：IG 兜底撞上预算时，这个任务不许被烧掉 ----
group('ig-fallback-budget-keeps-task', [], () => {
  // 判据逐字点名的三样（不进 done、不以退出码 0 收尾、那句话不说「续跑不产生新的请求」）
  // **全在入口那一层**，provider 契约测试够不到（`scripts/test.ts` 那一组只调 `search()`）。
  // 造法：reels 返回条目但一条都解析不出人 → 走兜底；额度只够一次请求 → 第二次当场抛。
  const igBurn = join(tmp, 'igburn')
  mkdirSync(join(igBurn, 'memory'), { recursive: true })
  const igCfg = join(igBurn, 'ig.json')
  writeFileSync(igCfg, JSON.stringify({
    product: 'igburn', market: 'US', target_count: 9999, budget_usd: 0.003,
    tasks: [{ keyword: 'force-noparse-kw', dimension: 'scene', platform: 'instagram' }],
  }))
  const burnLedger = join(igBurn, 'attempts.tsv')
  const burnRun = runBoth('collect IG 兜底撞上预算',
                          [S('collect.ts'), '--config', igCfg], igBurn, { status: 3, soft: [0] },
                          { FAKE_FETCH_LEDGER: burnLedger, FAKE_FETCH_NO_429: '1' })
  named('IG 兜底撞上预算：按 P3 停下，不以退出码 0 收尾', burnRun.status === 3,
        `实际以退出码 ${burnRun.status} 结束 —— 0 的意思是「这个词跑完了」，`
        + '而预算其实已经见底，兜底那条唯一还能找到人的路一次都没发出去')
  if (burnRun.ok) {
    let bstate: any
    try {
      bstate = JSON.parse(readFileSync(join(igBurn, summaryOf(burnRun.stdout).dir ?? '', 'task.json'), 'utf8'))
    } catch {}
    if (bstate !== undefined) {
      named('IG 兜底只发出 0.002 的 Reels，余额 0.001 不够下一次请求',
        JSON.stringify(fetchAttempts(burnLedger)) === JSON.stringify([`200\t${IG_REELS}`])
          && bstate.requests === 1 && bstate.found?.[0] === null
          && summaryOf(burnRun.stdout).cost_estimate_usd === 0.002
          && !/已用[^\n]*100%/.test(burnRun.stderr),
        `attempts=${JSON.stringify(fetchAttempts(burnLedger))}, summary=${burnRun.stdout}`)
      named('IG 兜底撞上预算：这个任务不进 done，续跑还能再碰它',
            !bstate.done.includes(0) && bstate.answered?.[0] >= 1,
            `盘上 done=${JSON.stringify(bstate.done)}、answered=${JSON.stringify(bstate.answered)}`
            + ' —— 走了兜底的那一页不带续页令牌，把预算用尽吞成正常返回就会当场把它标记完成，'
            + '追加预算续跑时它再也不会被碰，而它是这个词唯一还能找到人的那条路')
      named('IG 兜底撞上预算：不说「续跑不产生新的请求」',
            !burnRun.stderr.includes('续跑不产生新的请求'),
            `那句话是「${burnRun.stderr.split('\n').find(l =>
                /续跑不产生新的请求|追加预算续跑|续跑会继续发请求/.test(l)) ?? '（没说）'}」`
            + ' —— 预算已经见底而工具说「不产生新的请求」，用户据此认定这个词已经跑完了')
    }
  }

  criterion('D6.s')
  criterion('D6.j')
  criterion('D6.k')
  criterion('D6.l')
})

// ---- D6.u／D6.v：IG Reels 顺着续页令牌翻页，令牌只在一次运行内用 ----
group('ig-reels-cursor-paging', [], () => {
  // **只能端到端跑**：「下一页拿什么去请求」「一次运行结束时手里的令牌怎么处置」都是入口脚本的
  // 调度，缺省那个验证者（scripts/test.ts）够不到；而 D6.v 说的正是**跨运行**的事。
  //
  // 期望值一律从需求原文与假供应商的已知行为推出来，推导写在每条断言旁边
  // （process/4-VERIFY.md「expected 不许来自运行结果」）。用到的假供应商行为（fake-fetch.ts）：
  //  · 关键词含 `force-paged` 的 Reels：不带令牌回第 1 页（作者 pager1）并给 `page-2`；
  //    带 `page-2` 回第 2 页并给 `page-3`；带 `page-3` 回第 3 页、**不再给令牌**
  //  · 其余 Reels 回罐头 `igReels`：每次同样 2 个作者、每次都给同一个令牌 `fake-token-for-selfcheck`
  //  · 账本（FAKE_FETCH_LEDGER）只记 pathname、**不带查询串** —— 令牌带没带只能从
  //    FAKE_FETCH_COST_EVENTS 那份逐次记录的 `query` 里读（同 crash-resume A 读 offset 的先例）
  // 单价（ADR-107/108）：IG Reels 0.002/次、TikTok 搜索 0.001/次、profile 0.001/次；
  // 页数上限 4（D6.h 的 `MAX_PAGES`，对外契约）。额度按「已占用 + 这一次 ≤ 上限」放行，
  // 恰好花完那一次照样放行（page-cap-across-runs 夹具 a：0.003 正好 3 次 0.001 的搜索）。
  // 每一跑都关掉第 7 次回 429 的触发器 —— IG 翻页让请求数变多，碰上它就多出一行重试。
  //
  // 旧行为（入口没接令牌：IG 每个任务只取一页、第二页起一个请求都不发）下，夹具 1、2、4
  // 各有一条会红。夹具 3 的「一次请求都不发」那一半**分不出**旧行为 —— 旧行为本来就不为
  // 第二页发请求；能分出来的是同一条里的记账那一半（没拿回页，pages 就不许动，D6.h）。
  // 请求数那一半守的是另一种错法：接上了令牌、续跑时却不带令牌退回首页重抓（D6.u 末句、D6.v）。
  const igBase = join(tmp, 'igpaging')
  const TOKEN = 'fake-token-for-selfcheck'
  const igCwd = (name: string): string => {
    const cwd = join(igBase, name)
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    return cwd
  }
  /** 目标一律 9999：罐头里的人远凑不够，达标那条路走不到，停下的理由只剩令牌、上限与预算 */
  const igCfg = (cwd: string, name: string, budget: number, tasks: unknown[]): string => {
    const f = join(cwd, `${name}.json`)
    writeFileSync(f, JSON.stringify({
      product: name, market: 'US', target_count: 9999, budget_usd: budget, tasks,
    }))
    return f
  }
  const igEnv = (ledger: string, events?: string): NodeJS.ProcessEnv => ({
    FAKE_FETCH_LEDGER: ledger, FAKE_FETCH_NO_429: '1',
    ...(events !== undefined ? { FAKE_FETCH_COST_EVENTS: events } : {}),
  })
  /** 每一次 Reels 请求带的令牌，按发出顺序；没带（缺这个参数或空串）记 null */
  const reelsTokens = (events: string): (string | null)[] => fileText(events).split('\n')
    .filter(Boolean)
    .map((line): any => { try { return JSON.parse(line) } catch { return undefined } })
    .filter(e => e?.kind === 'fetch' && e.endpoint === IG_REELS)
    .map(e => typeof e.query?.pagination_token === 'string' && e.query.pagination_token !== ''
      ? e.query.pagination_token as string : null)
  /** 账本里某个端点的 200 行数 */
  const hits = (ledger: string, endpoint: string): number =>
    fetchAttempts(ledger).filter(l => l === `200\t${endpoint}`).length
  /** 收尾那句「续跑要不要花钱」—— 两种说法认一种（同 memory 组的认法） */
  const resumeLine = (stderr: string): string | undefined =>
    stderr.split('\n').find(l => /续跑不产生新的请求|续跑会继续发请求/.test(l))
  /** 把「本地这一次没拿到令牌」说成「服务端那边已经没有了」的那一类说法（D6.u 的措辞约束） */
  const NOT_LOCAL = /没有更多|没更多|无更多|穷尽|没有下一页|无下一页|最后一页|到底了/
  const taskOf = (cwd: string, dir: unknown): any =>
    typeof dir === 'string' ? jsonFile(join(cwd, dir, 'task.json')) : undefined

  // (1) 顺着令牌翻，响应不再给令牌就停。
  //     推导：force-paged 第 1、2 页各交回一个令牌、第 3 页不交回 → 第 1 次不带、第 2 次带 page-2、
  //     第 3 次带 page-3；第 3 页「响应没有令牌」（D6.u 列的停止条件之一）→ 当页记进 done、
  //     不再发第 4 次 → 恰好 3 次 Reels、pages 记 3（三页都真的拿回了，D6.h）。
  //     预算 1 远够 3 × 0.002 + 3 个人的 profile，目标 9999 走不到达标 —— 能让它停的只有令牌。
  {
    const cwd = igCwd('chain')
    const ledger = join(cwd, 'attempts.tsv'), events = join(cwd, 'fetch-events.jsonl')
    // 每次请求出去之前把盘上的 task.json 抄一份。只看收尾那一份的话，「途中把令牌写进去、
    // 进 done 时再删掉」的写法照样干净 —— 而 D6.u 说的是令牌不写进 task.json，不是「最后删掉」。
    // 写法照 cost-resume 那个 observer：挂在假 fetch 外面一层，只读盘、不改行为。
    const outDir = join(cwd, 'output'), snaps = join(cwd, 'task-at-fetch.txt')
    const observer = join(cwd, 'observe-task-at-fetch.mjs')
    writeFileSync(observer, `import { readFileSync, readdirSync, appendFileSync } from 'node:fs'; `
      + `import { join } from 'node:path'; `
      + `const previous = globalThis.fetch; globalThis.fetch = async (...args) => { `
      + `let ds = []; try { ds = readdirSync(${JSON.stringify(outDir)}) } catch {} `
      + `for (const d of ds) { try { appendFileSync(${JSON.stringify(snaps)}, `
      + `readFileSync(join(${JSON.stringify(outDir)}, d, 'task.json'), 'utf8').replace(/\\n/g, '') + '\\n') } catch {} } `
      + `return previous(...args) };`)
    const chain = runBoth('collect IG 续页夹具 1：force-paged 的词顺着令牌翻',
      [S('collect.ts'), '--config', igCfg(cwd, 'igchain', 1,
        [{ keyword: 'force-paged-kw', dimension: 'scene', platform: 'instagram' }])],
      cwd, { status: 0 }, { ...igEnv(ledger, events),
        NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(observer).href)}` })
    if (chain.ok) {
      const dir1 = summaryOf(chain.stdout).dir
      const st = taskOf(cwd, dir1)
      const toks = reelsTokens(events)
      named('IG 续页带上一页交回的令牌：第 1 次不带，第 2、3 次依次带 page-2、page-3',
        JSON.stringify(toks) === JSON.stringify([null, 'page-2', 'page-3']),
        `Reels 请求带的令牌依次是 ${JSON.stringify(toks)} —— 只取一页的话后两页一次都没问；`
        + '不带令牌重问的话拿回的永远是第 1 页，钱花了、人一个没多')
      named('IG 响应不再给令牌就停：恰好 3 次 Reels 搜索，pages 记 3，任务进 done',
        hits(ledger, IG_REELS) === 3 && st?.pages?.[0] === 3 && st?.done?.includes(0) === true,
        `Reels ${hits(ledger, IG_REELS)} 次，盘上 pages=${JSON.stringify(st?.pages)}、`
        + `done=${JSON.stringify(st?.done)} —— 第 3 页没交回令牌，本次就没有可继续的东西了，`
        + '不记进 done 的话续跑那句话会把它算进要花钱的那一半')
      // 这一跑真的握过 page-2、page-3 两个令牌、也真的走到了「响应不再给令牌」那一页，
      // 下面两条才有东西可测；没走到的话上面两条已经红过了
      if (toks.includes('page-3')) {
        const during = fileText(snaps).split('\n').filter(Boolean)
        const final = typeof dir1 === 'string' ? fileText(join(cwd, dir1, 'task.json')) : ''
        const leaked = [...during, final].filter(t => t.includes('page-2') || t.includes('page-3'))
        // 前提：第 2、3 次 Reels 发出之前第 1 页已经落盘（D6.t），所以途中至少抄到两份
        named('IG 续页令牌只在内存里：抓取途中与收尾后的 task.json 都找不到令牌字符串',
          during.length >= 2 && final !== '' && leaked.length === 0,
          `途中抄到 ${during.length} 份、收尾那份${final === '' ? '读不出来' : '读得出来'}，`
          + `其中 ${leaked.length} 份带着 page-2／page-3 —— D6.u：令牌只在同一次运行内有效，`
          + '写进 task.json 就会被续跑拿去用，而跨运行的令牌能不能用没有任何样本（ADR-111）')
        const bad = chain.stderr.match(NOT_LOCAL)?.[0]
        named('IG 没有可继续的令牌而停时，提示说的是令牌，不说服务端已经没有更多',
          /令牌/.test(chain.stderr) && bad === undefined,
          `提示里${/令牌/.test(chain.stderr) ? '提到了令牌' : '一处「令牌」都没提'}`
          + `${bad === undefined ? '' : `，还出现了「${bad}」`}；相关行：`
          + `${JSON.stringify(chain.stderr.split('\n').filter(l =>
              l.includes('force-paged-kw') || l.includes('令牌') || NOT_LOCAL.test(l)))}`
          + ' —— D6.u：提示只说本地看到的事（本次没有可继续的令牌），服务端还有没有，我们不知道')
      }
    }
  }

  // (2) 每页都给令牌，也停在页数上限。
  //     推导：罐头 igReels 每次都交回同一个令牌、每次 2 个作者（不是 0 条、也解析得出人），
  //     D6.u 列的停止条件里只剩「累计页数达到上限」→ 第 4 页拿回后当页记进 done（D6.h 上限 4）
  //     → 恰好 4 次 Reels：第 1 次不带，第 2～4 次各带上一页交回的那个令牌。
  //     「这一页没多出新的人」不在 D6.u 的停止条件里，不能拿它提前停。
  {
    const cwd = igCwd('cap')
    const ledger = join(cwd, 'attempts.tsv'), events = join(cwd, 'fetch-events.jsonl')
    const capRun = runBoth('collect IG 续页夹具 2：每页都给令牌的词',
      [S('collect.ts'), '--config', igCfg(cwd, 'igcap', 1,
        [{ keyword: 'igcap-kw', dimension: 'scene', platform: 'instagram' }])],
      cwd, { status: 0 }, igEnv(ledger, events))
    if (capRun.ok) {
      const st = taskOf(cwd, summaryOf(capRun.stdout).dir)
      const toks = reelsTokens(events)
      named('IG 每页都给令牌也停在页数上限：恰好 4 次 Reels、第 2～4 次带令牌，pages 记 4，任务进 done',
        JSON.stringify(toks) === JSON.stringify([null, TOKEN, TOKEN, TOKEN])
          && hits(ledger, IG_REELS) === 4 && st?.pages?.[0] === 4 && st?.done?.includes(0) === true,
        `Reels ${hits(ledger, IG_REELS)} 次、带的令牌依次是 ${JSON.stringify(toks)}，`
        + `盘上 pages=${JSON.stringify(st?.pages)}、done=${JSON.stringify(st?.done)}`
        + ' —— IG 与 TikTok 同一个上限（ADR-111 第一节），有令牌不等于可以一直翻')
    }
  }

  // (3) 续跑遇到抓过页、不在 done 的 IG 任务（进程被硬杀留下的样子）。
  //     造法：先真跑一个目录 —— IG 在前、TikTok 在后，预算 0.003：IG 第 1 页 0.002 ＋ TikTok
  //     第 1 页 0.001 正好花完（F9 让每个任务先各抓一页），下一次请求放不行 → 退 3。
  //     然后手改 task.json 把 IG 从 done 里拿掉 —— 按 D6.v 这一跑收尾时它握着令牌、本该进 done；
  //     被硬杀的进程走不到收尾那一步，盘上就是「offsets 有键、pages 记 1、不在 done」。
  //     推导：令牌不跨运行，续跑手里没有它的令牌 → D6.v：记进 done、一次请求都不发
  //     → Reels 与账号名兜底（search_users）都是 0 次；没拿回页，它的 pages／offsets／
  //     answered／found 一格都不动（D6.h 只数真的拿回了的页，D6.s 只数真发出的请求）。
  //     对照：TikTok 不看令牌（D6.u、D6.v 只管 Instagram），pages 1 → 上限 4，恰好再搜 3 次。
  {
    const cwd = igCwd('stale')
    const first = runBoth('collect IG 续页夹具 3：先跑出 IG 与 TikTok 各抓了一页的目录',
      [S('collect.ts'), '--config', igCfg(cwd, 'igstale', 0.003, [
        { keyword: 'igstale-kw', dimension: 'scene', platform: 'instagram' },
        { keyword: 'ttctl-kw', dimension: 'category', platform: 'tiktok' },
      ])], cwd, { status: 3 }, igEnv(join(cwd, 'attempts-first.tsv')))
    const dir3 = first.ok ? summaryOf(first.stdout).dir : undefined
    let before: any
    if (typeof dir3 === 'string') {
      const f = join(cwd, dir3, 'task.json')
      const st = jsonFile(f)
      if (st?.pages?.[0] === 1 && st?.pages?.[1] === 1 && typeof st?.offsets?.[0] === 'number'
          && typeof st?.offsets?.[1] === 'number' && Array.isArray(st?.done) && !st.done.includes(1)) {
        st.done = st.done.filter((i: number) => i !== 0)   // ← 硬杀：收尾那一步没走到
        writeFileSync(f, JSON.stringify(st, null, 2), 'utf8')
        before = st
      } else {
        failed++
        console.error(`  ✗ IG 续页夹具 3${SELFCHECK_FIXTURE_MARK}：第一跑没留下「两个任务各抓了一页、`
          + `TikTok 不在 done」的目录（pages=${JSON.stringify(st?.pages)}、offsets=${JSON.stringify(st?.offsets)}、`
          + `done=${JSON.stringify(st?.done)}）—— 后面的续跑测不到要测的那个状态`)
      }
    }
    if (typeof dir3 === 'string' && before !== undefined) {
      const ledger = join(cwd, 'attempts-resume.tsv')
      const again = runBoth('collect IG 续页夹具 3：预算给足续跑',
        [S('collect.ts'), '--resume', dir3, '--budget', '1'], cwd, { status: 0 }, igEnv(ledger))
      if (again.ok) {
        const after = taskOf(cwd, dir3)
        const igBooks = (t: any) => JSON.stringify([t?.pages?.[0], t?.offsets?.[0], t?.answered?.[0], t?.found?.[0]])
        named('续跑遇到抓过页、不在 done、手里没令牌的 IG 任务：一次搜索请求都不发，记进 done',
          hits(ledger, IG_REELS) === 0 && hits(ledger, IG_USERS) === 0
            && after?.done?.includes(0) === true && igBooks(after) === igBooks(before),
          `续跑发了 Reels ${hits(ledger, IG_REELS)} 次、账号名搜索 ${hits(ledger, IG_USERS)} 次，`
          + `盘上 done=${JSON.stringify(after?.done)}，IG 的 [pages, offsets, answered, found] 从 `
          + `${igBooks(before)} 变成 ${igBooks(after)} —— 令牌不跨运行，不带令牌再问就是退回首页重抓，`
          + '同一页的钱再花一遍')
        named('同一次续跑里 TikTok 任务照常翻到页数上限 —— 它不看令牌',
          hits(ledger, TT_SEARCH) === 3 && after?.pages?.[1] === 4 && after?.done?.includes(1) === true,
          `TikTok 搜索 ${hits(ledger, TT_SEARCH)} 次，盘上 pages=${JSON.stringify(after?.pages)}、`
          + `done=${JSON.stringify(after?.done)} —— D6.v 只冻 Instagram，TikTok 被一起冻住就是少抓`)
        named('续跑收尾那句话不把没令牌的 IG 任务算进要抓的关键词',
          resumeLine(again.stderr) !== undefined && !/还有 \d+ 个关键词/.test(again.stderr),
          `那句话是「${resumeLine(again.stderr) ?? '（没说）'}」 —— 两个任务都该在 done 里，`
          + '说「还有关键词」就是调度不抓、那句话却把它算进要花钱的那一半（D6.g、D6.v）')
      }
    }
  }

  // (4) 一次运行以预算不足收尾时，手里还握着令牌。
  //     选预算不足这条收尾、不选达标：旧行为（只取一页）下 IG 第 1 页之后 has_more 恒 false、
  //     照样进 done，达标收尾时新旧两种行为在盘上长得一样，分不出来；预算这条分得出 ——
  //     新行为会花钱去拿第 2 页，旧行为不会。而且预算不足正是 D6.k 那条「不进 done」的邻居：
  //     兜底那一页不带令牌、撞上预算不进 done；带着令牌的那一页之后撞上预算，要进 done。
  //     推导：预算 0.004 → 第 1 页 0.002、第 2 页（带第 1 页交回的令牌）累计 0.004 正好放行，
  //     第 3 页要到 0.006 放不行 → 按 P3 退 3、stopped=budget；两页都拿回了 → pages 记 2。
  //     第 2 页照样交回了令牌、2 < 上限 4、目标 9999 没达到、不是 0 条也解析得出人 ——
  //     D6.u 列的停止条件一条都不成立，能让它进 done 的只剩 D6.v 那一句。
  //     这一跑只有这一个关键词，所以收尾那句话里不该出现「还有 N 个关键词」；
  //     两个作者都还没补 profile，那句话说要花钱是对的，这里不断言它。
  {
    const cwd = igCwd('budget')
    const ledger = join(cwd, 'attempts.tsv'), events = join(cwd, 'fetch-events.jsonl')
    // 退出码 3 是下面第一条具名断言点名的东西（旧行为这里会以 0 收尾），所以 soft 放过 0 由它判
    const budgetRun = runBoth('collect IG 续页夹具 4：预算只够两页 Reels',
      [S('collect.ts'), '--config', igCfg(cwd, 'igbudget', 0.004,
        [{ keyword: 'igbudget-kw', dimension: 'scene', platform: 'instagram' }])],
      cwd, { status: 3, soft: [0] }, igEnv(ledger, events))
    if (budgetRun.ok) {
      const sum = summaryOf(budgetRun.stdout)
      const st = taskOf(cwd, sum.dir)
      const toks = reelsTokens(events)
      named('IG 预算只够两页 Reels：带着令牌抓到第 2 页，第 3 页撞上预算按 P3 停下',
        budgetRun.status === 3 && sum.stopped === 'budget'
          && JSON.stringify(toks) === JSON.stringify([null, TOKEN]) && st?.pages?.[0] === 2,
        `退出码 ${budgetRun.status}、stopped=${sum.stopped}、Reels 带的令牌依次是 ${JSON.stringify(toks)}、`
        + `盘上 pages=${JSON.stringify(st?.pages)}、账本 ${JSON.stringify(fetchAttempts(ledger))}`)
      // 收尾那一刻手里确实握着第 2 页交回的令牌，下面三条才有东西可测；不是的话上面那条已经红过了
      if (sum.stopped === 'budget' && toks.length === 2 && st !== undefined) {
        named('预算不足收尾时手里还握着令牌的 IG 任务记进 done',
          st.done?.includes(0) === true,
          `盘上 done=${JSON.stringify(st.done)}、pages=${JSON.stringify(st.pages)} —— 令牌不跨运行，`
          + '续跑拿不到它，不记进 done 的话调度不抓、那句话却把它算进要花钱的那一半（D6.v）')
        const text = fileText(join(cwd, sum.dir, 'task.json'))
        named('预算不足收尾时握着的令牌不写进 task.json',
          text !== '' && !text.includes(TOKEN),
          `task.json ${text === '' ? '读不出来' : `里${text.includes(TOKEN) ? '有' : '没有'} ${TOKEN}`}`
          + ' —— 收尾时手里还有令牌，最容易被顺手存下来留给续跑，D6.u 逐字不许')
        named('预算不足收尾那句话不把握着令牌的 IG 任务算进要抓的关键词',
          resumeLine(budgetRun.stderr) !== undefined && !/还有 \d+ 个关键词/.test(budgetRun.stderr),
          `那句话是「${resumeLine(budgetRun.stderr) ?? '（没说）'}」 —— 目录里只有这一个关键词，`
          + '续跑不会再为它请求（D6.v），说「还有关键词」等于让用户为一个不会被抓的词追加预算')
      }
    }
  }

  criterion('D6.u')
  criterion('D6.v')
})

// ---- D16.j–m：整张任务表按原值校验，拒绝在落盘和付费之前 ----
// expected 来自D17 入口契约、D16.k/m、F3.c/d、F9 与公开输入契约。
// 复用现有进程/费用夹具；不导入配置判定，不读入口、预算或任务生产函数体。
// ---- D16.n–q：render 原样校验任务输入，在一切输出与记忆写入之前拒绝 ----
// 独立入口夹具；expected 来自 D16.a–i、render 输入契约、U8 与 ADR-108 的离线契约。
const renderInputCompleted = { tasks: 0, read: 0, good: 0 }
// 三类输入独立派跑；造输入和观察器共用，具名断言留在各自 group 回调里供清册归组。
const renderInputFixture = () => {
  type Problem = { task?: number; field?: string; value?: unknown }
  type Bad = { id: string; tasks?: unknown; problems: Problem[]; good?: number[] }
  const base = join(tmp, 'render-input'), stamp = '2026-01-01T00:00:00.000Z'
  const good = { keyword: '  render input  ', dimension: 'category', platform: 'tiktok' }
  const bad: Bad[] = [{ id: 'absent', problems: [{ field: 'tasks' }] },
    ...[null, {}, 'not-a-list', 17, false, []].map((tasks, i) => ({ id: `list-${i}`, tasks,
      problems: [{ field: 'tasks', value: tasks }] })),
    { id: 'items', tasks: [good, null, good, [], 'not-a-task', 23, false], good: [1, 3],
      problems: [null, [], 'not-a-task', 23, false].map((value, i) => ({ task: [2, 4, 5, 6, 7][i], value })) },
    { id: 'many-fields', tasks: [good, { keyword: '', dimension: 'Scene', platform: 'TikTok' }, good, {}],
      good: [1, 3], problems: ['keyword', 'dimension', 'platform'].flatMap((field, i) =>
        [{ task: 2, field, value: ['', 'Scene', 'TikTok'][i] }, { task: 4, field }]) },
    { id: 'missing-platform', tasks: [good, { keyword: '#renderinput', dimension: 'scene', ig_route: 'hashtag' }],
      good: [1], problems: [{ task: 2, field: 'platform' }] },
    { id: 'missing-dimension', tasks: [good, { keyword: 'renderinput', platform: 'tiktok' }],
      good: [1], problems: [{ task: 2, field: 'dimension' }] },
  ]
  const fields: [string, unknown[]][] = [
    ['keyword', ['', ' \t ', null, 31, false, [], { nested: ['original'] }]],
    ['dimension', ['Category', ' category', 'scene ', 'brand', null, 17, false, [], {}]],
    ['platform', ['TikTok', ' tiktok', 'instagram ', 'youtube', null, 19, false, [], {}]],
  ]
  for (const [field, values] of fields) {
    const missing: Record<string, unknown> = { ...good }; delete missing[field]
    bad.push({ id: `field-${field}`, tasks: [good, ...values.map(value => ({ ...good, [field]: value })), missing, good],
      good: [1, values.length + 3], problems: [...values.map((value, i) => ({ task: i + 2, field, value })),
        { task: values.length + 2, field }] })
  }
  const readCases = [
    { id: 'missing-file', kind: 'missing' }, { id: 'directory', kind: 'directory' },
    { id: 'json', kind: 'json', text: '{"tasks":[}' },
    ...[null, [], 'root-string', 27, true].map((value, i) => ({ id: `root-${i}`, kind: 'root', text: JSON.stringify(value) })),
  ]
  const tasks = [good, good, { keyword: 'third', dimension: 'scene', platform: 'instagram',
    ig_route: 'future-route', as_hashtag: { retained: true }, extra: ['untouched'] },
    { keyword: 'fourth', dimension: 'competitor', platform: 'tiktok' },
    { keyword: 'fifth', dimension: 'audience', platform: 'instagram' }]
  const positive = [{ id: 'unknown-zero', costs: { requests: 0 } }, { id: 'unknown-history', costs: { requests: 7 } },
    { id: 'pending', costs: knownCosts(1_000_000, [costEntry(TT_SEARCH, 1000, 1)],
      { endpoint: TT_PROFILE, price_version: COST_VERSION, unit_micro_usd: 1000, attempt_id: 2 }) }]
  // 受控目录内所有文件按字节比较，也发现原本不存在的新文件或残留；空目录不冒充文件写入。
  const tree = (dir: string): string => {
    const files: string[][] = []
    const walk = (root: string, prefix = ''): void => {
      if (!existsSync(root)) return
      for (const e of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)))
        if (e.isDirectory()) walk(join(root, e.name), `${prefix}${e.name}/`)
        else files.push([`${prefix}${e.name}`, readFileSync(join(root, e.name)).toString('base64')])
    }
    try { walk(dir); return JSON.stringify(files) } catch { return 'unreadable' }
  }
  const bytes = (path: string) => { try { return readFileSync(path).toString('base64') } catch { return undefined } }
  const make = (id: string, existing: boolean, tasks: unknown, costs: Record<string, unknown> = { requests: 7 }) => {
    const cwd = join(base, `${existing ? 'existing' : 'absent'}-${id}`), taskDir = join(cwd, 'task')
    const memory = join(cwd, 'memory'), file = join(taskDir, 'task.json'), log = join(cwd, 'fetch.jsonl')
    mkdirSync(taskDir, { recursive: true })
    const config = { product: 'renderinput', market: 'US', target_count: 1, budget_usd: 1,
      ...(tasks === undefined ? {} : { tasks }), done: [], offsets: {}, pages: {}, answered: {}, found: {},
      created_at: stamp, updated_at: stamp, memory_status: existing ? 'ok' : 'absent', ...costs }
    writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
    const people = [costPerson('tiktok', 'render_input_person', { source_keyword: good.keyword,
      source_tasks: [0], email: 'render@example.com', profile_url: 'https://www.tiktok.com/@render_input_person' })]
    writeFileSync(join(taskDir, 'creators.raw.json'), JSON.stringify(people, null, 2) + '\n')
    writeFileSync(join(taskDir, 'enrichment.json'), JSON.stringify({ version: 1, updated_at: stamp, accounts: {} }) + '\n')
    if (existing) {
      writeFileSync(join(taskDir, 'creators.json'), JSON.stringify(people, null, 2) + '\n')
      for (const name of ['kol.csv', 'kol.xlsx', 'meta.json', 'report.html'])
        writeFileSync(join(taskDir, name), Buffer.from(`existing ${name}\n\u0000\ufffd`))
      mkdirSync(memory)
      writeFileSync(join(memory, 'creators.json'), JSON.stringify({ version: 1, updated_at: stamp, creators: {} }, null, 2) + '\n')
    }
    return { cwd, taskDir, memory, file, log, people }
  }
  const runFixture = (f: ReturnType<typeof make>, label: string, status: number) => {
    const r = runBoth(label, [S('render.ts'), '--dir', f.taskDir], f.cwd,
      { status, soft: status === 2 ? [0] : [2] }, costEnv(f.log, { TIKHUB_API_KEY: undefined, FAKE_FETCH_COST_EVENTS: f.log }))
    if (!r.ok) return undefined // 启动失败、退出1或信号仍由进程记号否决，不能记成变异捕获。
    if (!r.stderr.includes('[fake-fetch] 已接管 fetch')) {
      failed++; console.error(`  ✗ render 输入假网络${SELFCHECK_FIXTURE_MARK}：预加载未安装`); return undefined
    }
    return r
  }
  const taskParts = (s: string) => {
    const marks = [...s.matchAll(/任务\s*(\d+)(?!\d)|第\s*(\d+)\s*个/g)]
    return marks.map((m, i) => ({ task: Number(m[1] ?? m[2]), text: s.slice(m.index, marks[i + 1]?.index) }))
  }
  const compact = (s: string) => (s.match(/"(?:\\.|[^"\\])*"|[^\s]/g) ?? []).join('')
  const reports = (message: string, c: Bad) => {
    const parts = taskParts(message)
    return c.problems.every(p => {
      const texts = p.task === undefined ? (parts.length ? [] : [message]) : parts.filter(t => t.task === p.task).map(t => t.text)
      return texts.some(text => {
        // 同一任务多字段时，原值须属于自己的字段段，不能借别的字段的 null 或空串过关。
        const marks = [...text.matchAll(/\b(keyword|dimension|platform|tasks)\b/g)]
        const sections = p.field ? marks.flatMap((m, i) => m[1] === p.field ? [text.slice(m.index, marks[i + 1]?.index)] : []) : [text]
        return sections.some(section => Object.hasOwn(p, 'value')
          ? compact(section).includes(JSON.stringify(p.value)!)
            && /不合规|必须|应为|应是|应取|需要|不能|非空|非法|不是|不支持|不得|至少|只能|只允许|仅允许|不属于|不在|invalid|must|expected|require/i.test(section)
          : /缺席/.test(section))
      })
    }) && (c.good ?? []).every(i => !parts.some(p => p.task === i))
  }
  return { good, bad, readCases, tasks, positive, tree, bytes, make, runFixture, reports }
}

group('render-input-tasks', [], () => {
  const { bad, tree, make, runFixture, reports } = renderInputFixture()
  const completed = renderInputCompleted
  for (const existing of [true, false]) for (const c of bad) {
    const f = make(c.id, existing, c.tasks), before = [tree(f.taskDir), tree(f.memory)]
    const r = runFixture(f, `render 输入 ${existing}/${c.id}`, 2); if (!r) continue
    const same = tree(f.taskDir) === before[0] && tree(f.memory) === before[1]
    const message = r.stderr.replaceAll(f.file, '[输入文件]'), leak = probeInputLeak(message)
    const rejected = r.status === 2 && fetchAttempts(f.log).length === 0
    const diagnosis = r.stderr.includes(f.file) && reports(message, c)
    const detail = `${existing}/${c.id}：退出=${r.status}，目录原样=${same}，stderr=${stderrTail(r.stderr)}`
    named('render 输入：坏任务整份退出2且零请求', rejected, detail)
    named('render 输入：坏任务不改任何已有文件，也不创建名单交付物或记忆', rejected && same, detail)
    named('render 输入：任务诊断报路径及每个任务每个字段原值，只指出坏项', rejected && diagnosis, detail)
    named('render 输入：任务错误不带内部异常类名或调用栈', rejected && !leak.className && !leak.frames, detail)
    if (c.id === 'missing-platform') named('render 输入：有话题路线仍点名缺平台且拒绝，不推断平台', rejected && diagnosis && same, detail)
    if (c.id === 'missing-dimension') named('render 输入：缺维度照实拒绝，不补默认维度', rejected && diagnosis && same, detail)
    completed.tasks++
  }
})

group('render-input-read', [], () => {
  const { good, readCases, tree, make, runFixture } = renderInputFixture()
  const completed = renderInputCompleted
  for (const existing of [true, false]) for (const c of readCases) {
    const f = make(c.id, existing, [good])
    if (c.kind === 'missing' || c.kind === 'directory') rmSync(f.file)
    if (c.kind === 'directory') { mkdirSync(f.file); writeFileSync(join(f.file, 'keep.txt'), 'directory sentinel\n') }
    if ('text' in c) writeFileSync(f.file, c.text!)
    const before = [tree(f.taskDir), tree(f.memory)], r = runFixture(f, `render 文件 ${existing}/${c.id}`, 2)
    if (!r) continue
    const same = tree(f.taskDir) === before[0] && tree(f.memory) === before[1]
    const message = r.stderr.replaceAll(f.file, '[输入文件]'), leak = probeInputLeak(message)
    const missing = /ENOENT|不存在|not found|no such file/i.test(message)
    const reason = c.kind === 'missing' ? missing : !missing && (c.kind === 'directory'
      ? /EISDIR|is a directory|是目录|是一个目录/.test(message) : c.kind === 'json'
        ? /Unexpected|Expected|position|line \d+|column|JSON.*(?:语法|解析)|(?:语法|解析).*JSON/i.test(message)
        : /(?:根|顶层|root|top.level).*?(?:对象|object)|(?:必须|需要|应为|不是|非).{0,12}(?:对象|object)/i.test(message))
    const rejected = r.status === 2 && fetchAttempts(f.log).length === 0
    const detail = `${existing}/${c.id}：退出=${r.status}，目录原样=${same}，stderr=${stderrTail(r.stderr)}`
    named('render 输入：读不到、坏JSON和非对象根退出2，所有原文件与缺席文件不变', rejected && same, detail)
    named('render 输入：文件诊断报task路径及实际原因，不混说成不存在', rejected && r.stderr.includes(f.file) && reason, detail)
    named('render 输入：读取解析与根形状错误不带内部异常类名或调用栈', rejected && !leak.className && !leak.frames, detail)
    completed.read++
  }
})

group('render-input-good', [], () => {
  const { tasks, positive, bytes, make, runFixture } = renderInputFixture()
  const completed = renderInputCompleted
  for (const existing of [true, false]) for (const c of positive) {
    const f = make(c.id, existing, tasks, c.costs)
    // 新交付也给真正可渲染名单；坏输入的 absent 形态另行验证名单不能凭空创建。
    if (!existing) writeFileSync(join(f.taskDir, 'creators.json'), JSON.stringify(f.people) + '\n')
    const noEnrichment = c.id === 'unknown-zero', enrichment = join(f.taskDir, 'enrichment.json')
    if (noEnrichment) rmSync(enrichment) // 真正缺少增强文件，不能只用 accounts:{} 代替此输入。
    const originalTask = jsonFile(join(f.taskDir, 'task.json'))
    const originalRawAndEnrichment = ['creators.raw.json', 'enrichment.json'].map(n => bytes(join(f.taskDir, n)))
    const r = runFixture(f, `render 合法 ${existing}/${c.id}`, 0); if (!r) continue
    const meta = jsonFile(join(f.taskDir, 'meta.json')), rows = meta?.keywords
    const people = jsonFile(join(f.taskDir, 'creators.json')), record = jsonFile(join(f.memory, 'creators.json'))?.creators?.['tiktok:render_input_person']
    const detail = `${existing}/${c.id}：退出=${r.status}，meta=${JSON.stringify(meta)}，stderr=${stderrTail(r.stderr)}`
    named('render 输入：合法重复任务与原词原顺序照常导出，无key无增强且历史未知或pending不阻止',
      r.status === 0 && fetchAttempts(f.log).length === 0 && meta?.enriched === false
        && Array.isArray(rows) && rows.length === tasks.length && rows.every((row: any, i: number) =>
          row.task_index === i && row.keyword === tasks[i].keyword && row.dimension === tasks[i].dimension && row.platform === tasks[i].platform), detail)
    named('render 输入：合法对照实际生成名单交付物并追加有效记忆', r.status === 0
      && Array.isArray(people) && people.some((p: any) => p.handle === 'render_input_person')
      && ['kol.csv', 'kol.xlsx', 'meta.json', 'report.html'].every(n => fileText(join(f.taskDir, n)).length > 0)
      && ['kol.csv', 'report.html'].every(n => fileText(join(f.taskDir, n)).includes('render_input_person'))
      && fileText(join(f.taskDir, 'kol.xlsx')).startsWith('PK')
      && Array.isArray(record?.recommendations) && record.recommendations.some((x: any) => x.product === 'renderinput')
      && meta?.memory_written === true, detail)
    const taskAfter = jsonFile(join(f.taskDir, 'task.json'))
    const withoutRunStatus = (value: any) => {
      const { memory_status: _status, updated_at: _updated, ...other } = value
      return other
    }
    named('render 输入：合法导出保留原任务配置与采集增强原件',
      taskAfter && isDeepStrictEqual(withoutRunStatus(taskAfter), withoutRunStatus(originalTask))
        && ['creators.raw.json', 'enrichment.json'].every((n, i) =>
          bytes(join(f.taskDir, n)) === originalRawAndEnrichment[i]), detail)
    if (noEnrichment) named('render 输入：增强文件缺席仍正常导出且不补建增强文件',
      r.status === 0 && meta?.enriched === false && !existsSync(enrichment), detail)
    completed.good++
  }
})

// 旧组名保留为完整入口：依赖三组跑完才可能认领 D16.n–q。
group('render-input', ['render-input-tasks', 'render-input-read', 'render-input-good'], () => {
  const { bad, readCases, positive } = renderInputFixture()
  const completed = renderInputCompleted
  // 认领放在整组末尾；有任何夹具未启动、预加载失败或案例未完成，就不认领相应判据。
  if (completed.good === positive.length * 2 && completed.tasks === bad.length * 2) criterion('D16.n', 'D16.o')
  if (completed.good === positive.length * 2 && completed.read === readCases.length * 2) criterion('D16.p', 'D16.q')
})

const configEntryModes = ['new', 'resume', 'resume-budget', 'probe'] as const
type ConfigEntryMode = typeof configEntryModes[number]
const configEntryCompleted = {
  bad: new Set<string>(), good: new Set<string>(), depth: new Set<number>(),
  badModes: new Set<ConfigEntryMode>(), goodModes: new Set<ConfigEntryMode>(),
}

// 两组共用造输入和观察器；具名断言留在各自的 group 回调里，供变异清册按语法树归组。
const configEntryFixture = () => {
  const output = resolve('output')
  mkdirSync(output, { recursive: true })
  const base = mkdtempSync(join(output, 'selfcheck-config-entry-'))
  process.on('exit', () => rmSync(base, { recursive: true, force: true }))
  type Mode = ConfigEntryMode
  type Field = 'market' | 'target_count'
  type Problem = { field: Field; value?: unknown; nonfinite?: true }
  type Case = { id: string; values?: Record<string, unknown>; missing?: Field[];
    problems?: Problem[]; mixed?: true; nonfinite?: true }
  const good = { keyword: 'config-entry-first', dimension: 'category', platform: 'tiktok' }
  const tasks = [good, { ...good, keyword: 'config-entry-second', dimension: 'scene' }]
  const badTasks = [good,
    { keyword: '', dimension: 'Scene', platform: 'instagram', ig_route: 'Hashtag' }, good,
    { keyword: 'config-entry-route', dimension: 'category', platform: 'tiktok', ig_route: 'hashtag' }]
  const fixtureImport = (cwd: string) => fixtureLoader(S('collect.ts'), env, cwd)
  const budgetModule = pathToFileURL(resolve('scripts/lib/budget.ts')).href
  const make = (mode: Mode, c: Case, positive = false) => {
    const cwd = join(base, `${mode}-${c.id}`), taskDir = join(cwd, 'task')
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    const resume = mode === 'resume' || mode === 'resume-budget'
    const file = resume ? join(taskDir, 'task.json') : join(cwd, 'config.json')
    const limit = positive ? 1 : 0.01
    const config: Record<string, unknown> = { product: 'configentry', market: 'US',
      target_count: 1, budget_usd: limit, tasks: c.mixed ? badTasks : tasks, ...c.values }
    for (const key of c.missing ?? []) delete config[key]
    if (resume) {
      mkdirSync(taskDir)
      Object.assign(config, knownCosts(positive ? 1_000_000 : 10_000, []), {
        done: [], offsets: {}, pages: {}, answered: {}, found: {},
        created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' })
      for (const name of ['creators.raw.json', 'creators.json']) writeFileSync(join(taskDir, name), '[]\n')
    }
    // JSON.stringify(Infinity) 会变 null；必须让入口真正读取原始 JSON 数字 1e400。
    if (c.nonfinite) config.target_count = 'config-entry-raw-infinity'
    const text = JSON.stringify(config, null, 2).replace('"config-entry-raw-infinity"', '1e400') + '\n'
    writeFileSync(file, text)
    const files = resume ? [file, join(taskDir, 'creators.raw.json'), join(taskDir, 'creators.json')] : [file]
    const before = files.map(path => fileText(path))
    const log = join(cwd, 'fetch.tsv'), events = join(cwd, 'events.jsonl')
    const reserves = join(cwd, 'reserves.txt'), armed = join(cwd, 'observer.txt')
    const preload = join(cwd, 'observe-reserve.mjs')
    writeFileSync(reserves, '')
    // 只记录并委托 public reserve；不替换其结果，不拦截写盘，不阻止请求。
    writeFileSync(preload, [
      `import { appendFileSync } from 'node:fs';`,
      `import { Budget } from ${JSON.stringify(budgetModule)};`,
      `const original = Budget.prototype.reserve;`,
      `Budget.prototype.reserve = function(...args) {`,
      `  appendFileSync(${JSON.stringify(reserves)}, 'reserve\\n');`,
      `  return Reflect.apply(original, this, args);`,
      `};`,
      `appendFileSync(${JSON.stringify(armed)}, 'armed\\n');`,
    ].join('\n'))
    const observation = costEnv(log, { FAKE_FETCH_COST_EVENTS: events,
      NODE_OPTIONS: `--import ${JSON.stringify(fixtureImport(cwd))} ${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}` })
    const args = resume ? [S('collect.ts'), '--resume', taskDir,
      ...(mode === 'resume-budget' ? ['--budget', positive ? '2' : '0.02'] : [])]
      : [S(mode === 'probe' ? 'probe.ts' : 'collect.ts'), '--config', file]
    return { cwd, taskDir, file, files, before, log, events, reserves, armed, observation, args }
  }
  const ready = (armed: string, stderr: string): boolean => {
    if (fetchAttempts(armed).includes('armed')) return true
    failed++
    console.error(`  ✗ 市场人数预算观测${SELFCHECK_FIXTURE_MARK}：观察器未安装\n${stderr}`)
    return false
  }
  const unchanged = (f: ReturnType<typeof make>) => f.files.every((p, i) => fileText(p) === f.before[i])
  const noDirs = (cwd: string) => !existsSync(join(cwd, 'output')) || readdirSync(join(cwd, 'output')).length === 0
  const inputReady = (f: ReturnType<typeof make>, c: Case): boolean => {
    if (!c.nonfinite || (/"target_count": 1e400/.test(fileText(f.file))
      && summaryOf(fileText(f.file)).target_count === Infinity)) return true
    failed++
    console.error(`  ✗ 市场人数溢出输入${SELFCHECK_FIXTURE_MARK}：未造出原始 1e400`)
    return false
  }
  // 每个字段只在自己的诊断片段内匹配原值，防止另一个字段或任务的值替它满足断言。
  const fieldParts = (stderr: string, field: Field): string[] => {
    const marks = [...stderr.matchAll(/\b(market|target_count)\b/g)]
    return marks.flatMap((m, i) => m[1] === field ? [stderr.slice(m.index, marks[i + 1]?.index)] : [])
  }
  // 嵌套 JSON 可带排版空白；只去掉引号外空白，不把字符串原值里的空格抹掉。
  const compactJsonText = (text: string): string => (text.match(/"(?:\\.|[^"\\])*"|[^\s]/g) ?? []).join('')
  const reports = (stderr: string, c: Case, mode: Mode): boolean => (c.problems ?? [])
    .filter(p => mode !== 'probe' || p.field === 'market').every(p => fieldParts(stderr, p.field).some(text =>
      p.nonfinite ? /Infinity|1e400|非有限/.test(text) : Object.hasOwn(p, 'value')
        ? (typeof p.value === 'object' ? compactJsonText(text) : text).includes(JSON.stringify(p.value)!)
        : /缺席/.test(text) && !/\bnull\b/.test(text)))
  const mixedReports = (stderr: string): boolean => {
    const marks = [...stderr.matchAll(/任务\s*(\d+)(?!\d)|第\s*(\d+)\s*个/g)]
    const parts = marks.map((m, i) => ({ task: Number(m[1] ?? m[2]), text: stderr.slice(m.index, marks[i + 1]?.index) }))
    return [['keyword', '""'], ['dimension', '"Scene"']].every(([field, value]) =>
      parts.some(p => p.task === 2 && p.text.includes(field) && p.text.includes(value)))
      && [2, 4].every(task => parts.some(p => p.task === task && p.text.includes('ig_route')))
  }
  return { make, ready, unchanged, noDirs, inputReady, reports, mixedReports, tasks }
}

group('config-entry-invalid', [], () => {
  const { make, ready, unchanged, noDirs, inputReady, reports, mixedReports } = configEntryFixture()
  const modes = configEntryModes
  type Mode = ConfigEntryMode
  type Field = 'market' | 'target_count'
  type Case = Parameters<typeof make>[1]
  const completed = configEntryCompleted
  const cases: { mode: Mode; c: Case }[] = []
  for (const mode of modes) {
    cases.push({ mode, c: { id: 'market-null', values: { market: null }, problems: [{ field: 'market', value: null }] } },
      { mode, c: { id: 'all-problems', mixed: true, values: { market: 31, target_count: 'not-number' },
        problems: [{ field: 'market', value: 31 }, { field: 'target_count', value: 'not-number' }] } })
    if (mode !== 'probe') cases.push(
      { mode, c: { id: 'target-null', values: { target_count: null }, problems: [{ field: 'target_count', value: null }] } },
      { mode, c: { id: 'overflow', nonfinite: true, problems: [{ field: 'target_count', nonfinite: true }] } })
    if (mode === 'resume' || mode === 'resume-budget') for (const missing of
      [['market'], ['target_count'], ['market', 'target_count']] as Field[][])
      cases.push({ mode, c: { id: `missing-${missing.join('-')}`, missing, problems: missing.map(field => ({ field })) } })
  }
  // 入口各自的空值/缺席由上面独立守；其余类型按入口轮转，不展开无意义的全笛卡尔积。
  // 嵌套值要求整个 JSON 值出现在 market 的诊断片段里，不能只凭开括号或字段名过关。
  for (const [i, value] of ['', ' \t ', false, [], { regions: ['US', { raw: false }] }].entries()) cases.push({ mode: modes[i % modes.length],
    c: { id: `market-type-${i}`, values: { market: value }, problems: [{ field: 'market', value }] } })
  for (const [i, value] of ['50', false, [], {}].entries()) cases.push({ mode: modes[i % 3],
    c: { id: `target-type-${i}`, values: { target_count: value }, problems: [{ field: 'target_count', value }] } })
  for (const { mode, c } of cases) {
    const f = make(mode, c)
    if (!inputReady(f, c)) continue
    const r = runBoth(`市场人数 ${mode}：${c.id}`, f.args, f.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, f.observation)
    if (!r.ok || !ready(f.armed, r.stderr)) continue
    const calls = fetchAttempts(f.reserves), requests = fetchAttempts(f.log)
    const rejected = r.status === 2 && requests.length === 0 && fetchAttempts(f.events).length === 0
    const same = unchanged(f), noReserve = r.status === 2 && calls.length === 0
    // 路径本身含 market-null 等场景名，先移走；它不能替诊断提供字段或原值。
    const message = r.stderr.replaceAll(f.file, '[输入文件]')
    const diagnostic = r.status === 2 && r.stderr.includes(f.file) && reports(message, c, mode)
      && (!c.mixed || mixedReports(message)) && (mode !== 'probe' || !message.includes('target_count'))
    const detail = `${mode}/${c.id}：退出=${r.status}，fetch=${JSON.stringify(requests)}，`
      + `reserve=${JSON.stringify(calls)}，文件原样=${same}，stderr=${stderrTail(r.stderr)}`
    if (mode === 'new') {
      named('市场人数：新建拒绝前从未调用预算预留', noReserve, detail)
      named('市场人数：新建坏输入退出2、零请求且不留任务目录', rejected && same && noDirs(f.cwd), detail)
      named('市场人数：新建报路径和每个原值问题，并报全部任务路线问题', diagnostic, detail)
    } else if (mode === 'resume') {
      named('市场人数：续跑拒绝前从未调用预算预留', noReserve, detail)
      named('市场人数：续跑坏输入退出2、零请求且三个任务文件逐字不变', rejected && same, detail)
      named('市场人数：续跑逐项报缺席和原值，任务路线问题不被遮住', diagnostic, detail)
    } else if (mode === 'resume-budget') {
      named('市场人数：改额续跑拒绝前从未调用预算预留', noReserve, detail)
      named('市场人数：改额续跑退出2、零请求，三个任务文件原样且新上限不落盘', rejected && same, detail)
      named('市场人数：改额续跑逐项报缺席和原值，任务路线问题不被遮住', diagnostic, detail)
    } else {
      named('市场人数：probe 拒绝前从未调用预算预留', noReserve, detail)
      named('市场人数：probe 坏市场退出2、零请求且输入不变', rejected && same, detail)
      named('市场人数：probe 报路径及全部市场任务路线问题', diagnostic, detail)
      const leak = probeInputLeak(r.stderr)
      named('市场人数：probe 输入错误不带异常类名或调用栈', r.status === 2 && !leak.className && !leak.frames, detail)
    }
    completed.bad.add(`${mode}/${c.id}`)
  }
  for (const mode of modes) if (cases.filter(row => row.mode === mode)
    .every(({ c }) => completed.bad.has(`${mode}/${c.id}`))) completed.badModes.add(mode)
})

group('config-entry-valid', [], () => {
  const { make, ready, unchanged, inputReady, tasks } = configEntryFixture()
  const modes = configEntryModes
  type Mode = ConfigEntryMode
  type Field = 'market' | 'target_count'
  type Case = Parameters<typeof make>[1]
  const completed = configEntryCompleted
  const positives: { mode: Mode; c: Case }[] = modes.map(mode => ({ mode,
    c: { id: 'original-zero', values: { market: '  uS  ', target_count: 0 } } }))
  for (const missing of [['market'], ['target_count'], ['market', 'target_count']] as Field[][])
    positives.push({ mode: 'new', c: { id: `default-${missing.join('-')}`, missing } })
  positives.push({ mode: 'probe', c: { id: 'default-market', missing: ['market'] } },
    { mode: 'new', c: { id: 'negative-target', values: { target_count: -1 } } },
    { mode: 'resume', c: { id: 'fractional-target', values: { target_count: 0.5 } } })
  for (const [i, value] of [null, '50', false, [], {}].entries()) positives.push({ mode: 'probe',
    c: { id: `ignored-target-${i}`, values: { target_count: value } } })
  positives.push({ mode: 'probe', c: { id: 'ignored-target-missing', missing: ['target_count'] } },
    { mode: 'probe', c: { id: 'ignored-target-overflow', nonfinite: true } })
  for (const { mode, c } of positives) {
    const f = make(mode, c, true)
    if (!inputReady(f, c)) continue
    const market = c.missing?.includes('market') ? 'US' : c.values?.market ?? 'US'
    const target = c.missing?.includes('target_count') ? 50 : c.values?.target_count ?? 1
    // collect 首页就够数（目标不到 50）时以达标收尾，退出码 4；缺省 50 跑完关键词才停，退出码 0（ADR-193）
    const want = mode !== 'probe' && typeof target === 'number' && target < 50 ? 4 : 0
    const r = runBoth(`市场人数 ${mode}：${c.id}`, f.args, f.cwd, { status: want, soft: [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== want) }, f.observation)
    if (!r.ok || !ready(f.armed, r.stderr)) continue
    const searches = fetchAttempts(f.events).map(summaryOf).filter(e => e.kind === 'fetch' && e.endpoint === TT_SEARCH)
    const searched = r.status === want && tasks.every(task => searches.some(e => e.query?.keyword === task.keyword))
    const detail = `${mode}/${c.id}：退出=${r.status}，搜索=${JSON.stringify(searches)}，stderr=${stderrTail(r.stderr)}`
    named('市场人数：合法入口证明预算观察器确实记录 reserve 调用',
      searched && fetchAttempts(f.reserves).includes('reserve'), detail)
    named('市场人数：合法市场未经修剪或改大小写送入搜索，缺席才用 US',
      searched && searches.every(e => e.query?.region === market), detail)
    const defaultNotices = r.stderr.replaceAll(f.file, '[输入文件]').split('\n').filter(line =>
      /默认|缺省|default/i.test(line) && /\bUS\b/.test(line) && /market|市场/i.test(line)
        && !/(?:未|不)(?:采用|使用|用)(?:默认|缺省)|(?:不是|并非)(?:默认|缺省)|not (using|the) default/i.test(line))
    if (c.missing?.includes('market')) named('市场人数：缺市场使用 US 时 stderr 明说市场未提供并采用默认',
      r.status === want && defaultNotices.some(line => /未(?:提供|指定|填写|设置|给出)|没(?:有)?(?:提供|指定|填写|设置)|缺(?:席|失|少)|不存在|不在配置|absent|missing|omitted|not (provided|specified)/i.test(line)), detail)
    else if (mode === 'new' || mode === 'probe') named('市场人数：显式合法市场不冒称采用默认US',
      r.status === want && defaultNotices.length === 0, detail)
    if (mode === 'probe') {
      const rows = summaryOf(r.stdout).results
      named('市场人数：probe 完全忽略 target_count，仍逐项搜索且输入原样',
        searched && searches.length === tasks.length && unchanged(f) && Array.isArray(rows) && rows.length === tasks.length
          && rows.every((row: any, i: number) => !row.error && row.task_index === i && row.keyword === tasks[i].keyword), detail)
    } else {
      const dir = mode === 'new' ? onlyDir(f.cwd, 'configentry') : undefined
      const state = mode === 'new' ? (dir ? jsonFile(join(f.cwd, dir, 'task.json')) : undefined) : jsonFile(f.file)
      named('市场人数：合法 collect 保留两个原值，缺席的目标人数才写50',
        searched && state?.market === market && state?.target_count === target, detail)
      if (c.id === 'original-zero') named('市场人数：目标0仍给每个任务首页，达标后不翻第二页',
        searched && tasks.every(task => searches.filter(e => e.query?.keyword === task.keyword).length === 1), detail)
    }
    completed.good.add(`${mode}/${c.id}`)
  }
  // fake-fetch 的 force-paged：每页 1 个新账号，第三页不再给令牌。因此目标1只需首页，
  // 目标50到第三页仍不足，只能随令牌取完3页。这个分岔不依赖实现或运行结果。
  for (const target of [1, 50]) {
    const f = make('new', { id: `target-depth-${target}`, missing: target === 50 ? ['target_count'] : [],
      values: { target_count: 1, tasks: [{ keyword: 'force-paged-config-target', dimension: 'category', platform: 'instagram' }] } }, true)
    const want = target === 1 ? 4 : 0
    const r = runBoth(`市场人数：实际目标 ${target}`, f.args, f.cwd, { status: want, soft: [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== want) }, f.observation)
    if (!r.ok || !ready(f.armed, r.stderr)) continue
    const queries = fetchAttempts(f.events).map(summaryOf).filter(e => e.kind === 'fetch' && e.endpoint === IG_REELS)
    const tokens = queries.map(e => e.query?.pagination_token ?? null)
    const expected = target === 1 ? [null] : [null, 'page-2', 'page-3']
    const dir = onlyDir(f.cwd, 'configentry'), state = dir ? jsonFile(join(f.cwd, dir, 'task.json')) : undefined
    named('市场人数：缺省50实际继续翻页，显式1在首页后停', r.status === want
      && state?.target_count === target && JSON.stringify(tokens) === JSON.stringify(expected)
      && fetchAttempts(f.reserves).includes('reserve'),
      `目标=${target}，盘上=${state?.target_count}，实际令牌=${JSON.stringify(tokens)}，stderr=${stderrTail(r.stderr)}`)
    completed.depth.add(target)
  }
  for (const mode of modes) if (positives.filter(row => row.mode === mode)
    .every(({ c }) => completed.good.has(`${mode}/${c.id}`))) completed.goodModes.add(mode)
})

// 原组名是兼容入口；依赖闭包保证两组真的执行后，才可能认领这一族判据。
group('config-entry', ['config-entry-invalid', 'config-entry-valid'], () => {
  const modes = configEntryModes
  const completed = configEntryCompleted
  // 完成只表示相关断言已执行；有任一断言失败，既有 claimsPublishable 仍禁止发布覆盖。
  const completedMode = (mode: ConfigEntryMode): boolean =>
    completed.badModes.has(mode) && completed.goodModes.has(mode)
  if (modes.filter(mode => mode !== 'probe').every(completedMode)) criterion('D17.h', 'D17.i')
  if (completedMode('probe')) criterion('D17.j', 'D17.k', 'D17.f', 'F3.c', 'F3.d')
  if (modes.every(completedMode)) criterion('D17.l', 'D17.m', 'D17.o', 'F9.a')
  if (modes.every(completedMode) && completed.depth.size === 2) criterion('D17.n')
})

// B4 的入口负片单列成短组：变异只选这组，不重跑 config-entry 的大矩阵。
group('brand-calibration-entry', [], () => {
  const base = mkdtempSync(join(tmpdir(), 'kol-brand-entry-'))
  process.on('exit', () => rmSync(base, { recursive: true, force: true }))
  const brand = {
    version: 'other-brand-v1',
    target_creator_types: [' home cooks '],
    tone_aesthetic: ['warm and practical'],
    natural_scenarios: ['weekday lunch'],
    negative_signals: ['unsupported promises'],
    sources: [
      { source: 'team brief p.2', kind: 'brand_preference', detail: 'voice preference' },
      { source: 'product page checked 2026-09-30', kind: 'verified_product_fact', detail: 'page claim only' },
    ],
  }
  const bad = { ...brand, version: ' ', tone_aesthetic: [7],
    sources: [{ source: ' ', kind: 'unknown_fact', detail: 4 }] }
  const tasks = [{ keyword: 'brand input fixture', dimension: 'category', platform: 'tiktok' }]
  const fixtureImport = (cwd: string) => fixtureLoader(S('collect.ts'), env, cwd)
  const budgetModule = pathToFileURL(resolve('scripts/lib/budget.ts')).href
  const preload = join(base, 'observe-reserve.mjs')
  writeFileSync(preload, [
    `import { appendFileSync } from 'node:fs';`,
    `import { Budget } from ${JSON.stringify(budgetModule)};`,
    `const original = Budget.prototype.reserve;`,
    `Budget.prototype.reserve = function(...args) {`,
    `  appendFileSync(process.env.BRAND_RESERVE_LOG, 'reserve\\n');`,
    `  return Reflect.apply(original, this, args);`,
    `};`,
    `appendFileSync(process.env.BRAND_ARMED_LOG, 'armed\\n');`,
  ].join('\n'))
  const observed = (f: { cwd: string; log: string; reserves: string; armed: string }) => costEnv(f.log, {
    BRAND_RESERVE_LOG: f.reserves, BRAND_ARMED_LOG: f.armed,
    NODE_OPTIONS: `--import ${JSON.stringify(fixtureImport(f.cwd))} ${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`,
  })
  const logs = (cwd: string) => {
    const log = join(cwd, 'attempts.tsv'), reserves = join(cwd, 'reserves.txt'), armed = join(cwd, 'armed.txt')
    writeFileSync(reserves, '')
    return { log, reserves, armed }
  }
  const newInput = (id: string, value?: unknown, include = true, budget: unknown = 1) => {
    const cwd = join(base, id), file = join(cwd, 'config.json')
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    const config = { product: 'brandcalibration', market: 'US', target_count: 0,
      budget_usd: budget, tasks, ...(include ? { brand_calibration: value } : {}) }
    writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
    return { cwd, file, ...logs(cwd) }
  }
  const taskInput = (id: string, value: unknown, withPerson = false) => {
    const f = costFixture(id, knownCosts(1_000_000, []), { target_count: 0, done: [],
      offsets: {}, pages: {}, answered: {}, found: {}, brand_calibration: value },
    withPerson ? [costPerson('tiktok', `${id}-creator`, { fit: undefined })] : [])
    return { ...f, ...logs(f.cwd) }
  }
  const original = (f: ReturnType<typeof taskInput>) => [f.task,
    join(f.taskDir, 'creators.raw.json'), join(f.taskDir, 'creators.json')].map(fileText)
  const unchanged = (f: ReturnType<typeof taskInput>, before: string[]) =>
    [f.task, join(f.taskDir, 'creators.raw.json'), join(f.taskDir, 'creators.json')]
      .every((file, i) => fileText(file) === before[i])
  const ready = (f: { armed: string }, stderr: string): boolean => {
    if (fetchAttempts(f.armed).includes('armed')) return true
    failed++
    console.error(`  ✗ 品牌校准观察器${SELFCHECK_FIXTURE_MARK}：没有安装预算预留观察器；${stderrTail(stderr)}`)
    return false
  }
  const fields = (stderr: string): boolean => [
    /brand_calibration.*\bversion\b/,
    /brand_calibration.*\btone_aesthetic\b/,
    /brand_calibration.*\bsources\b.*\bsource\b/,
    /brand_calibration.*\bsources\b.*\bkind\b/,
    /brand_calibration.*\bsources\b.*\bdetail\b/,
  ].every(path => stderr.split('\n').some(line => path.test(line)))
  const noReserveOrFetch = (f: { reserves: string; log: string }): boolean =>
    fetchAttempts(f.reserves).length === 0 && fetchAttempts(f.log).length === 0
  let saved = 0, rejected = 0

  const fresh = newInput('valid-new', brand)
  const freshRun = runBoth('品牌校准合法新建', [S('collect.ts'), '--config', fresh.file], fresh.cwd,
    { status: 4, soft: [0, 1, 2, 3, 5, 6, 7] }, observed(fresh))
  if (freshRun.ok && ready(fresh, freshRun.stderr)) {
    const dir = onlyDir(fresh.cwd, 'brandcalibration')
    const state = dir ? jsonFile(join(fresh.cwd, dir, 'task.json')) : undefined
    named('品牌校准：合法新建确实预留和请求，task.json 原样保存校准',
      freshRun.status === 4 && fetchAttempts(fresh.reserves).length > 0
        && fetchAttempts(fresh.log).length > 0 && isDeepStrictEqual(state?.brand_calibration, brand),
      `退出=${freshRun.status}，目录=${dir}，预留=${fetchAttempts(fresh.reserves).length}，`
        + `请求=${fetchAttempts(fresh.log).length}，盘上=${JSON.stringify(state?.brand_calibration)}`)
    saved++
  }
  const absent = newInput('absent-new', undefined, false)
  const absentRun = runBoth('品牌校准缺席新建', [S('collect.ts'), '--config', absent.file], absent.cwd,
    { status: 4, soft: [0, 1, 2, 3, 5, 6, 7] }, observed(absent))
  if (absentRun.ok && ready(absent, absentRun.stderr)) {
    const dir = onlyDir(absent.cwd, 'brandcalibration')
    const state = dir ? jsonFile(join(absent.cwd, dir, 'task.json')) : undefined
    named('品牌校准：缺席新建后 task.json 仍无该字段',
      absentRun.status === 4 && state !== undefined && !Object.hasOwn(state, 'brand_calibration'),
      `退出=${absentRun.status}，目录=${dir}，盘上字段=${JSON.stringify(state?.brand_calibration)}`)
    saved++
  }
  const resume = taskInput('brand-valid-resume', brand)
  for (const [mode, extra] of [['普通', []], ['改额', ['--budget', '2']]] as const) {
    const result = runBoth(`品牌校准合法${mode}续跑`, [S('collect.ts'), '--resume', resume.taskDir, ...extra],
      resume.cwd, { status: 4, soft: [0, 1, 2, 3, 5, 6, 7] }, observed(resume))
    if (!result.ok || !ready(resume, result.stderr)) continue
    const state = jsonFile(resume.task)
    const kept = result.status === 4 && isDeepStrictEqual(state?.brand_calibration, brand)
    const detail = `${mode}：退出=${result.status}，盘上=${JSON.stringify(state?.brand_calibration)}`
    if (mode === '普通') named('品牌校准：普通续跑原样保留品牌输入', kept, detail)
    else named('品牌校准：改额续跑原样保留品牌输入', kept, detail)
    saved++
  }
  if (saved === 4) criterion('D20.d')

  // 同一输入还带坏预算：预算问题不得抢在品牌诊断前把后者遮住。
  const invalidNew = newInput('invalid-new', bad, true, 'not-a-budget')
  const newBefore = fileText(invalidNew.file)
  const newRun = runBoth('品牌校准非法新建', [S('collect.ts'), '--config', invalidNew.file], invalidNew.cwd,
    { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(invalidNew))
  if (newRun.ok && ready(invalidNew, newRun.stderr)) {
    const output = join(invalidNew.cwd, 'output')
    named('品牌校准：非法新建在建目录、预留和请求前退出2',
      newRun.status === 2 && noReserveOrFetch(invalidNew) && fileText(invalidNew.file) === newBefore
        && (!existsSync(output) || readdirSync(output).length === 0),
      `退出=${newRun.status}，预留=${fetchAttempts(invalidNew.reserves).length}，请求=${fetchAttempts(invalidNew.log).length}`)
    named('品牌校准：非法新建逐字段指出校准路径',
      newRun.status === 2 && jsonFile(invalidNew.file)?.budget_usd === 'not-a-budget'
        && fields(newRun.stderr), stderrTail(newRun.stderr))
    rejected++
  }
  for (const [mode, extra] of [['普通', []], ['改额', ['--budget', '2']]] as const) {
    const f = taskInput(`brand-invalid-${mode}`, bad), before = original(f)
    const r = runBoth(`品牌校准非法${mode}续跑`, [S('collect.ts'), '--resume', f.taskDir, ...extra],
      f.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(f))
    if (!r.ok || !ready(f, r.stderr)) continue
    const stopped = r.status === 2 && noReserveOrFetch(f) && unchanged(f, before)
    const detail = `${mode}：退出=${r.status}，预留=${fetchAttempts(f.reserves).length}，请求=${fetchAttempts(f.log).length}`
    const diagnosed = r.status === 2 && fields(r.stderr)
    if (mode === '普通') {
      named('品牌校准：普通续跑坏输入在预留和请求前退出2，任务三文件原字节不变', stopped, detail)
      named('品牌校准：普通续跑逐字段指出校准路径', diagnosed, `${mode}：${stderrTail(r.stderr)}`)
    } else {
      named('品牌校准：改额续跑坏输入在预留和请求前退出2，任务三文件原字节不变', stopped, detail)
      named('品牌校准：改额续跑逐字段指出校准路径', diagnosed, `${mode}：${stderrTail(r.stderr)}`)
    }
    rejected++
  }
  for (const entry of ['enrich', 'render'] as const) {
    const f = taskInput(`brand-invalid-${entry}`, bad, true), before = original(f)
    const outputFiles = ['enrichment.json', 'kol.csv', 'kol.xlsx', 'meta.json', 'report.html']
      .map(name => join(f.taskDir, name))
    const r = runBoth(`品牌校准非法 ${entry}`, [S(`${entry}.ts`), '--dir', f.taskDir], f.cwd,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(f))
    if (!r.ok || !ready(f, r.stderr)) continue
    const stopped = r.status === 2 && noReserveOrFetch(f) && unchanged(f, before)
      && outputFiles.every(path => !existsSync(path)) && !existsSync(join(f.cwd, 'memory', 'creators.json'))
    const detail = `${entry}：退出=${r.status}，预留=${fetchAttempts(f.reserves).length}，请求=${fetchAttempts(f.log).length}`
    const diagnosed = r.status === 2 && fields(r.stderr)
    if (entry === 'enrich') {
      named('品牌校准：enrich 坏任务在预留、请求和交付写入前退出2', stopped, detail)
      named('品牌校准：enrich 逐字段指出校准路径', diagnosed, stderrTail(r.stderr))
    } else {
      named('品牌校准：render 坏任务在预留、请求和交付写入前退出2', stopped, detail)
      named('品牌校准：render 逐字段指出校准路径', diagnosed, stderrTail(r.stderr))
    }
    rejected++
  }
  // D16.o × D20.e：同一份可读任务文件里，两类坏字段都要一次报出。
  const dual = taskInput('brand-invalid-render-dual', { ...brand, version: ' ' }, true)
  writeFileSync(dual.task, JSON.stringify({ ...jsonFile(dual.task), tasks: [
    { keyword: ' ', dimension: 'Category', platform: 'TikTok' },
    { keyword: null, platform: 'instagram' },
  ] }, null, 2) + '\n')
  const dualMemory = join(dual.cwd, 'memory', 'creators.json')
  writeFileSync(join(dual.taskDir, 'enrichment.json'), '[]\n')
  writeFileSync(join(dual.taskDir, 'kol.csv'), 'existing csv\n')
  writeFileSync(join(dual.taskDir, 'report.html'), '<p>existing report</p>\n')
  writeFileSync(dualMemory, JSON.stringify({ version: 1, updated_at: '2026-01-01T00:00:00.000Z', creators: {} }) + '\n')
  const dualFiles = [dual.task, 'creators.raw.json', 'creators.json', 'enrichment.json',
    'kol.csv', 'kol.xlsx', 'meta.json', 'report.html'].map((file, i) => i === 0 ? file : join(dual.taskDir, file))
    .concat(dualMemory)
  const dualBefore = dualFiles.map(file => existsSync(file) ? readFileSync(file) : undefined)
  const dualRun = runBoth('品牌校准与任务列表同时非法 render', [S('render.ts'), '--dir', dual.taskDir],
    dual.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(dual))
  if (dualRun.ok && ready(dual, dualRun.stderr)) {
    const matches = [...dualRun.stderr.matchAll(/任务\s*(\d+)(?!\d)|第\s*(\d+)\s*个/g)]
    const parts = matches.map((match, i) => ({ task: Number(match[1] ?? match[2]),
      text: dualRun.stderr.slice(match.index, matches[i + 1]?.index) }))
    const taskProblems = [
      { task: 1, field: 'keyword', value: JSON.stringify(' ') },
      { task: 1, field: 'dimension', value: JSON.stringify('Category') },
      { task: 1, field: 'platform', value: JSON.stringify('TikTok') },
      { task: 2, field: 'keyword', value: JSON.stringify(null) },
      { task: 2, field: 'dimension', value: '缺席' },
    ].every(problem => parts.some(part => part.task === problem.task
      && part.text.includes(problem.field) && part.text.includes(problem.value)))
    const kept = dualFiles.every((file, i) => dualBefore[i] === undefined
      ? !existsSync(file) : existsSync(file) && readFileSync(file).equals(dualBefore[i]))
    named('品牌校准与任务列表：render 同文件错误一次报全且已有文件原字节不变',
      dualRun.status === 2 && dualRun.stderr.includes(dual.task) && taskProblems
        && dualRun.stderr.split('\n').some(line => /brand_calibration.*\bversion\b/.test(line))
        && !Object.values(probeInputLeak(dualRun.stderr)).some(Boolean)
        && noReserveOrFetch(dual) && kept,
      `退出=${dualRun.status}，任务诊断齐全=${taskProblems}，文件字节未动=${kept}，stderr=${stderrTail(dualRun.stderr)}`)
  }
  const budgetEnrich = taskInput('brand-invalid-enrich-budget', bad, true)
  const budgetEnrichBefore = original(budgetEnrich)
  const budgetEnrichRun = runBoth('品牌校准非法 enrich 改额',
    [S('enrich.ts'), '--dir', budgetEnrich.taskDir, '--budget', '2'], budgetEnrich.cwd,
    { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(budgetEnrich))
  if (budgetEnrichRun.ok && ready(budgetEnrich, budgetEnrichRun.stderr)) {
    const outputFiles = ['enrichment.json', 'kol.csv', 'kol.xlsx', 'meta.json', 'report.html']
      .map(name => join(budgetEnrich.taskDir, name))
    named('品牌校准：enrich 改额坏任务在预留、请求和交付写入前退出2，任务原字节不变',
      budgetEnrichRun.status === 2 && noReserveOrFetch(budgetEnrich)
        && unchanged(budgetEnrich, budgetEnrichBefore)
        && outputFiles.every(path => !existsSync(path))
        && !existsSync(join(budgetEnrich.cwd, 'memory', 'creators.json')),
      `退出=${budgetEnrichRun.status}，预留=${fetchAttempts(budgetEnrich.reserves).length}，`
        + `请求=${fetchAttempts(budgetEnrich.log).length}`)
    named('品牌校准：enrich 改额逐字段指出校准路径',
      budgetEnrichRun.status === 2 && fields(budgetEnrichRun.stderr), stderrTail(budgetEnrichRun.stderr))
    rejected++
  }
  if (rejected === 6) criterion('D20.e')
})

// 共用夹具按需创建，完整派跑仍保持 collect 坏输入 → probe 坏输入 → 合法对照的原顺序。
const createTaskListFixture = () => {
  // 独立上下文先于入口实现写成；只读需求、ADR-115 第 1–5 节及入口交点欠条、
  // 缝隙契约、类型声明与测试基础设施，没有读入口或两个校验函数的函数体。
  // expected 来自 D16.a–m、D15.j、F3.c/d：不是对象的项只指认整项；对象的三个字段
  // 各自指认；原值用 JSON 表达、缺席明说。合法任务故意在前，续跑坏任务故意在 done。
  // 四条调用路径各吃同一批坏输入，免得新建的保证被误当作续跑也已保证。
  const output = resolve('output')
  mkdirSync(output, { recursive: true })
  const base = mkdtempSync(join(output, 'selfcheck-task-list-'))
  process.on('exit', () => rmSync(base, { recursive: true, force: true }))
  // 零 fetch 不能证明此前没有进程内预留。只包裹公共 reserve 方法记录调用，原样委托，
  // 不读其函数体、不改变返回/抛错；合法入口也用同一观测作对照，防止挂错模块空报绿。
  const fixtureImport = (cwd: string) => fixtureLoader(S('collect.ts'), env, cwd)
  const budgetModule = pathToFileURL(resolve('scripts/lib/budget.ts')).href
  // unknown：认不得的字段那一类，报错只点名任务与带引号的字段名、不写读到的值（D16.r）；withheld 是那个值，断言它不在那一段里
  type Problem = { task?: number; field?: string; value?: unknown; unknown?: boolean; withheld?: string }
  type Scenario = { id: string; tasks?: unknown; problems: Problem[]; good?: number[]; routes?: number[] }
  const good = { keyword: 'task-list-good', dimension: 'category', platform: 'tiktok' }
  const scenarios: Scenario[] = [
    { id: 'absent', problems: [{ field: 'tasks' }] },
    ...[null, {}, 'not-a-list', 17, false, []].map((tasks, i) => ({
      id: `list-${i}`, tasks, problems: [{ field: 'tasks', value: tasks }],
    })),
    { id: 'items', tasks: [good, null, good, [], 'not-a-task', 23, false], good: [1, 3],
      problems: [null, [], 'not-a-task', 23, false].map((value, i) => ({
        task: [2, 4, 5, 6, 7][i], value,
      })) },
    { id: 'fields', tasks: [good,
      { keyword: ' \t ', dimension: 'Category', platform: 'TikTok' }, good,
      { keyword: null, dimension: ' scene', platform: 'instagram ' },
      { keyword: '', dimension: [], platform: false }, {},
      { keyword: 31, dimension: 'brand', platform: 'youtube' },
    ], good: [1, 3], problems: [
      { task: 2, field: 'keyword', value: ' \t ' },
      { task: 2, field: 'dimension', value: 'Category' },
      { task: 2, field: 'platform', value: 'TikTok' },
      { task: 4, field: 'keyword', value: null },
      { task: 4, field: 'dimension', value: ' scene' },
      { task: 4, field: 'platform', value: 'instagram ' },
      { task: 5, field: 'keyword', value: '' },
      { task: 5, field: 'dimension', value: [] },
      { task: 5, field: 'platform', value: false },
      { task: 6, field: 'keyword' }, { task: 6, field: 'dimension' }, { task: 6, field: 'platform' },
      { task: 7, field: 'keyword', value: 31 },
      { task: 7, field: 'dimension', value: 'brand' },
      { task: 7, field: 'platform', value: 'youtube' },
    ] },
    { id: 'routes-too', tasks: [good,
      { keyword: '', dimension: 'Scene', platform: 'instagram', ig_route: 'Hashtag' }, good,
      { keyword: 'task-list-route', dimension: 'category', platform: 'tiktok', ig_route: 'hashtag' },
      { keyword: '#', dimension: 'audience', platform: 'instagram', ig_route: 'hashtag' },
    ], good: [1, 3], routes: [2, 4, 5], problems: [
      { task: 2, field: 'keyword', value: '' }, { task: 2, field: 'dimension', value: 'Scene' },
    ] },
    // P1 交点：两个缺席各自成一份配置，不让另一处错误替先补默认值的入口挡住请求。
    { id: 'missing-platform-hashtag', tasks: [good,
      { keyword: '#tasklistmissing', dimension: 'scene', ig_route: 'hashtag' },
    ], good: [1], routes: [2], problems: [{ task: 2, field: 'platform' }] },
    { id: 'missing-dimension', tasks: [good,
      { keyword: 'task-list-dimension', platform: 'tiktok' },
    ], good: [1], problems: [{ task: 2, field: 'dimension' }] },
  ]
  const modes = ['new', 'resume', 'resume-budget', 'probe'] as const
  type Mode = typeof modes[number]
  const make = (mode: Mode, scenario: Scenario) => {
    const cwd = join(base, `${mode}-${scenario.id}`), taskDir = join(cwd, 'task')
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    const config = { product: 'tasklist', market: 'US', target_count: 1, budget_usd: 0.01,
      ...(Object.hasOwn(scenario, 'tasks') ? { tasks: scenario.tasks } : {}) }
    const resume = mode === 'resume' || mode === 'resume-budget'
    const file = resume ? join(taskDir, 'task.json') : join(cwd, 'config.json')
    if (resume) {
      mkdirSync(taskDir)
      // 合法首项未完成、坏项已经 done：只查待抓子集会漏掉它们（ADR-115 第二节）。
      const done = Array.isArray(scenario.tasks) ? scenario.tasks.map((_, i) => i)
        .filter(i => !(scenario.good ?? []).includes(i + 1)) : []
      writeFileSync(file, JSON.stringify({ ...config, ...knownCosts(10_000, []),
        done, offsets: {}, pages: {}, answered: {}, found: {},
        created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
      }, null, 2) + '\n')
      for (const f of ['creators.raw.json', 'creators.json']) writeFileSync(join(taskDir, f), '[]\n')
    } else writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
    const log = join(cwd, 'attempts.tsv'), events = join(cwd, 'events.jsonl')
    const reserves = join(cwd, 'reserve-calls.txt'), armed = join(cwd, 'reserve-observer.txt')
    const preload = join(cwd, 'observe-reserve.mjs')
    writeFileSync(reserves, '')
    writeFileSync(preload, [
      `import { appendFileSync } from 'node:fs';`,
      `import { Budget } from ${JSON.stringify(budgetModule)};`,
      `const original = Budget.prototype.reserve;`,
      `Budget.prototype.reserve = function(...args) {`,
      `  appendFileSync(${JSON.stringify(reserves)}, 'reserve\\n');`,
      `  return Reflect.apply(original, this, args);`,
      `};`,
      `appendFileSync(${JSON.stringify(armed)}, 'armed\\n');`,
    ].join('\n'))
    const observation = costEnv(log, { FAKE_FETCH_COST_EVENTS: events,
      NODE_OPTIONS: `--import ${JSON.stringify(fixtureImport(cwd))} ${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`,
    })
    const args = resume ? [S('collect.ts'), '--resume', taskDir,
      ...(mode === 'resume-budget' ? ['--budget', '0.02'] : [])]
      : [S(mode === 'probe' ? 'probe.ts' : 'collect.ts'), '--config', file]
    return { cwd, file, taskDir, log, events, reserves, armed, observation, args, before: fileText(file) }
  }
  const observerReady = (armed: string, stderr: string): boolean => {
    if (fetchAttempts(armed).includes('armed')) return true
    failed++
    console.error(`  ✗ 任务列表预算预留观测${SELFCHECK_FIXTURE_MARK}：预加载观测未成功安装\n${stderr}`)
    return false
  }
  // 同一问题须在同一任务段里同时点名字段与原值，不能由其他任务的报错凑齐。
  // 不规定一任务分几句；「任务 N」与「第 N 个」都符合一起始序号的契约。
  const taskParts = (stderr: string): { task: number; text: string }[] => {
    const matches = [...stderr.matchAll(/任务\s*(\d+)(?!\d)|第\s*(\d+)\s*个/g)]
    return matches.map((m, i) => ({ task: Number(m[1] ?? m[2]),
      text: stderr.slice(m.index, matches[i + 1]?.index) }))
  }
  const reports = (stderr: string, scenario: Scenario): boolean => {
    const parts = taskParts(stderr)
    return scenario.problems.every(p => {
      const texts = p.task === undefined ? (parts.length === 0 ? [stderr] : [])
        : parts.filter(part => part.task === p.task).map(part => part.text)
      return texts.some(text => (!p.field || text.includes(p.field))
        && (p.unknown ? /认不得/.test(text) && !text.includes(p.withheld!)
          : Object.hasOwn(p, 'value') ? text.includes(JSON.stringify(p.value)!) : /缺席/.test(text)))
    }) && (scenario.good ?? []).every(i => !parts.some(p => p.task === i))
      && (scenario.routes ?? []).every(i => parts.some(p => p.task === i && p.text.includes('ig_route')))
  }
  const taskDirs = (cwd: string): string[] => existsSync(join(cwd, 'output'))
    ? readdirSync(join(cwd, 'output')) : []
  const completed: Record<Mode, number> = { new: 0, resume: 0, 'resume-budget': 0, probe: 0 }
  const observe = (mode: Mode, scenario: Scenario) => {
    const f = make(mode, scenario)
    const r = runBoth(`任务列表 ${mode}：${scenario.id}`, f.args, f.cwd,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, f.observation)
    if (!r.ok || !observerReady(f.armed, r.stderr)) return undefined
    const requests = fetchAttempts(f.log), events = fetchAttempts(f.events)
    const reserveCalls = fetchAttempts(f.reserves)
    const rejected = r.status === 2 && requests.length === 0 && events.length === 0
    const same = fileText(f.file) === f.before
    const noPending = jsonFile(f.file)?.cost_ledger?.pending === undefined
    const detail = `${mode}/${scenario.id}，退出码 ${r.status}、请求 ${JSON.stringify(requests)}、`
      + `预留调用=${JSON.stringify(reserveCalls)}、任务文件原样=${same}、无预留=${noPending}，stderr=${stderrTail(r.stderr)}`
    const diagnosis = r.status === 2 && r.stderr.includes(f.file) && reports(r.stderr, scenario)
    return { f, r, reserveCalls, rejected, same, noPending, detail, diagnosis }
  }
  return { base, good, modes, scenarios, make, observerReady, taskDirs, completed, observe }
}
let taskListFixtureState: ReturnType<typeof createTaskListFixture> | undefined
const taskListFixture = () => {
  if (taskListFixtureState === undefined) taskListFixtureState = createTaskListFixture()
  return taskListFixtureState
}

group('task-list-collect-invalid', ['task-list-good'], () => {
  const { modes, scenarios, observe, taskDirs, completed } = taskListFixture()
  for (const mode of modes.filter(mode => mode !== 'probe')) for (const scenario of scenarios) {
    const observation = observe(mode, scenario)
    if (observation === undefined) continue
    const { f, r, reserveCalls, rejected, same, noPending, detail, diagnosis } = observation
    if (mode === 'new') {
      named('任务列表：collect 新建拒绝坏输入前从未调用预算预留',
        r.status === 2 && reserveCalls.length === 0, detail)
      named('任务列表：collect 新建拒绝整份坏输入，退出2、零请求、不建任务目录',
        rejected && taskDirs(f.cwd).length === 0 && same, detail)
      named('任务列表：collect 新建报文件及全部原值问题，路线问题一并报', diagnosis, detail)
    } else if (mode === 'resume') {
      named('任务列表：collect 续跑拒绝坏输入前从未调用预算预留',
        r.status === 2 && reserveCalls.length === 0, detail)
      named('任务列表：collect 续跑校验整表，退出2、零请求、不留预留', rejected && noPending, detail)
      named('任务列表：collect 续跑拒绝时 task.json 逐字不变', rejected && same, detail)
      named('任务列表：collect 续跑报 task.json 及全部原值问题，路线问题一并报', diagnosis, detail)
    } else if (mode === 'resume-budget') {
      named('任务列表：collect 改额续跑拒绝坏输入前从未调用预算预留',
        r.status === 2 && reserveCalls.length === 0, detail)
      named('任务列表：collect 改额续跑校验整表，退出2、零请求、不留预留', rejected && noPending, detail)
      named('任务列表：collect 改额续跑拒绝时 task.json 逐字不变，新上限不落盘', rejected && same, detail)
      named('任务列表：collect 改额续跑报 task.json 及全部原值问题，路线问题一并报', diagnosis, detail)
    }
    if (scenario.id === 'missing-platform-hashtag' || scenario.id === 'missing-dimension') {
      if (mode === 'new') {
        named('任务列表：collect 新建不按路线补平台、不补默认维度，点名缺席且零请求',
          rejected && diagnosis && taskDirs(f.cwd).length === 0, detail)
      } else {
        named('任务列表：collect 续跑不按路线补平台、不补默认维度，点名缺席且文件不变',
          rejected && diagnosis && same, detail)
      }
    }
    completed[mode]++
  }
})

group('task-list-probe-invalid', ['task-list-good'], () => {
  const { modes, scenarios, observe, completed } = taskListFixture()
  for (const mode of modes.filter(mode => mode === 'probe')) for (const scenario of scenarios) {
    const observation = observe(mode, scenario)
    if (observation === undefined) continue
    const { r, reserveCalls, rejected, same, detail, diagnosis } = observation
    named('任务列表：probe 拒绝坏输入前从未调用预算预留',
      r.status === 2 && reserveCalls.length === 0, detail)
    named('任务列表：probe 拒绝整份坏输入，退出2、零请求', rejected && same, detail)
    named('任务列表：probe 报全部原值问题，路线问题一并报', diagnosis, detail)
    const leak = probeInputLeak(r.stderr)
    named('F3.c：probe 的任务列表不合规以退出码2结束，stderr 不带异常类名与调用栈',
      r.status === 2 && !leak.className && !leak.frames, detail)
    named('F3.d：probe 的任务列表不合规以退出码2结束，stderr 写出配置路径与问题本身',
      diagnosis, detail)
    if (scenario.id === 'missing-platform-hashtag' || scenario.id === 'missing-dimension') {
      named('任务列表：probe 不按路线补平台、不补默认维度，点名缺席且零请求',
        rejected && diagnosis, detail)
    }
    completed[mode]++
  }
})

group('task-list-good', [], () => {
  const { good, modes, make, observerReady } = taskListFixture()

  // 相邻回归：任务列表合规、旧断点 done:null 的既有输入错误出口仍为 2（ADR-108）。
  // 只守这一份已知旧输入，不在这里扩展其他断点字段的规则。
  {
    const f = make('resume', { id: 'bad-done', tasks: [good], problems: [], good: [1] })
    const config = jsonFile(f.file)
    config.done = null
    writeFileSync(f.file, JSON.stringify(config, null, 2) + '\n')
    const before = fileText(f.file)
    const r = runBoth('任务列表 resume：合法任务与 done:null 旧断点', f.args, f.cwd,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, f.observation)
    if (r.ok && observerReady(f.armed, r.stderr)) {
      named('任务列表：合法任务续跑遇到 done:null 仍退出2、零请求且文件不变',
        r.status === 2 && fetchAttempts(f.log).length === 0 && fetchAttempts(f.events).length === 0
          && fileText(f.file) === before,
        `退出码 ${r.status}、请求 ${JSON.stringify(fetchAttempts(f.log))}、`
          + `文件原样=${fileText(f.file) === before}，stderr=${stderrTail(r.stderr)}`)
    }
  }

  // 不能把「全部拒绝」当成校验正确。合法非空列表含两个完全相同的任务，四个维度、
  // 双平台及 Reels/话题路线；首尾有空白但有内容的 keyword 合规且须保留（D16.c/h/i）。
  const acceptedTasks = [
    { keyword: '  task-list-positive  ', dimension: 'category', platform: 'tiktok' },
    { keyword: '#tasklistpositive', dimension: 'scene', platform: 'instagram', ig_route: 'hashtag' },
    { keyword: '  task-list-positive  ', dimension: 'category', platform: 'tiktok' },
    { keyword: 'task-list-reels', dimension: 'competitor', platform: 'instagram', as_hashtag: true },
    { keyword: 'task-list-audience', dimension: 'audience', platform: 'tiktok' },
  ]
  for (const mode of modes) {
    const f = make(mode, { id: 'accepted', tasks: acceptedTasks, problems: [], good: [1, 2, 3, 4, 5] })
    // 合法路径给足预算；坏输入的 0.01 只用来限制接线被删后负片会误发多少次。
    const config = jsonFile(f.file)
    config.budget_usd = 1
    if (mode === 'resume' || mode === 'resume-budget') Object.assign(config, knownCosts(1_000_000, []))
    writeFileSync(f.file, JSON.stringify(config))
    const args = mode === 'resume-budget' ? [...f.args.slice(0, -1), '2'] : f.args
    // collect 首页就够数，以达标收尾（退出码 4，ADR-193）；probe 跑完为 0
    const want = mode === 'probe' ? 0 : 4
    const r = runBoth(`任务列表 ${mode}：合法非空列表`, args, f.cwd,
      { status: want, soft: [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== want) }, f.observation)
    if (!r.ok || !observerReady(f.armed, r.stderr)) continue
    const requests = fetchAttempts(f.log)
    const searched = r.status === want && [TT_SEARCH, IG_REELS, '/api/v1/instagram/v2/fetch_hashtag_posts']
      .every(endpoint => requests.includes(`200\t${endpoint}`))
    const detail = `${mode}，退出码 ${r.status}、请求 ${JSON.stringify(requests)}，stderr=${stderrTail(r.stderr)}`
    named('任务列表：合法入口的预算预留观测确实记录调用',
      r.status === want && fetchAttempts(f.reserves).includes('reserve'), detail)
    if (mode === 'probe') {
      const rows = summaryOf(r.stdout).results
      named('任务列表：probe 合法非空列表照常搜索，重复任务及原关键词保留',
        searched && Array.isArray(rows) && rows.length === acceptedTasks.length
          && acceptedTasks.every((task, i) => rows[i]?.task_index === i && !rows[i]?.error
            && rows[i]?.keyword === task.keyword && rows[i]?.dimension === task.dimension
            && rows[i]?.platform === task.platform), detail)
    } else {
      const state = mode === 'new' ? jsonFile(join(f.cwd, onlyDir(f.cwd, 'tasklist') ?? '', 'task.json'))
        : jsonFile(f.file)
      named('任务列表：collect 合法非空列表照常搜索，重复任务及所有原字段落盘',
        searched && JSON.stringify(state?.tasks) === JSON.stringify(acceptedTasks), detail)
    }
  }
})

// 旧组名保留完整闭包；坏输入分组共用合法对照，子集仍不写完整入口认领。
group('task-list', ['task-list-collect-invalid', 'task-list-probe-invalid', 'task-list-good'], () => {
  const { completed, scenarios } = taskListFixture()
  if (completed.new === scenarios.length && completed.resume === scenarios.length
    && completed['resume-budget'] === scenarios.length) criterion('D16.j', 'D16.k')
  if (completed.probe === scenarios.length) criterion('D16.l', 'D16.m', 'F3.c', 'F3.d')
})

// ---- D16.r–v：任务对象上认不得的字段，collect 三条路径与 probe 整份拒绝 ----
// 独立上下文先于入口接线写成：只读 D16.r–v 的原文、签名说明、缝隙契约与测试基础设施，没有读入口或校验函数的函数体。
// 借 task-list 那一套夹具（造目录、预留观测、按任务段比对），自己带两份坏输入、每份四条路径各起一次：
// - extra-keys：三个必填字段都合规，只是多了认不得的字段 —— 只接了 D16.a–e 的入口会照常开跑；
// - extra-keys-mixed：认不得的字段与 D16.a–e 的问题同在一份里 —— 两边都得写出来，不因为先撞上一边就不说另一边。
// 字段名一律按 JSON 写法（带引号）比：句子里要是列着认得的名字，ig_route 含着 ig_rout，不带引号的子串会被它凑上。
// 合规任务故意排在前头、续跑时坏任务都已经在 done 里（夹具照 good 之外的下标写 done）：只查待抓子集的入口漏掉它们。
// 合规对照（预留观测确实接上、合规列表照常开跑）是 task-list-good，needs 边拉着它。
const unknownFieldScenarios = () => {
  const { good } = taskListFixture()
  return [
    { id: 'extra-keys', tasks: [good,
      { keyword: 'task-fields-typo', dimension: 'scene', platform: 'instagram', ig_rout: 'hashtag' }, good,
      { keyword: 'task-fields-case', dimension: 'category', platform: 'tiktok', Platform: 'instagram', ' platform': 4711 },
    ], good: [1, 3], problems: [
      { task: 2, field: '"ig_rout"', unknown: true, withheld: 'hashtag' },
      { task: 4, field: '"Platform"', unknown: true, withheld: 'instagram' },
      { task: 4, field: '" platform"', unknown: true, withheld: '4711' },
    ] },
    // 认不得的字段与别的几类问题同在：必填字段（D16.a–e）、IG 路线（D15.j）、as_hashtag（D15.n）都要一并报（D16.t、D16.v）。
    // 这一份的拒绝本来就由别的几类撑着，所以这里只断言报了什么；拒绝只在上一份断言（复核第一轮）
    { id: 'extra-keys-mixed', tasks: [good,
      // platform 拼成了 platfrom：多出一个认不得的字段（D16.r），platform 自己缺席（D16.e）
      { keyword: 'task-fields-misspelt', dimension: 'scene', platfrom: 'instagram' }, good,
      { keyword: '', dimension: 'category', platform: 'tiktok', note: null, ig_route: 'Hashtag', as_hashtag: 'yes' },
    ], good: [1, 3], routes: [4], problems: [
      { task: 2, field: '"platfrom"', unknown: true, withheld: 'instagram' },
      { task: 2, field: 'platform' },
      { task: 4, field: 'keyword', value: '' },
      { task: 4, field: '"note"', unknown: true, withheld: 'null' },
      { task: 4, field: 'as_hashtag', value: 'yes' },
    ] },
  ]
}
const unknownFieldsCompleted = { new: 0, resume: 0, 'resume-budget': 0, probe: 0 }

// 每个点名的标签每一跑只出一次结果（process/4-VERIFY.md「核对标签的运行身份」）：两份坏输入各用各的字面量标签
group('task-list-unknown-fields-collect', ['task-list-good'], () => {
  const { modes, observe, taskDirs } = taskListFixture()
  for (const mode of modes.filter(mode => mode !== 'probe')) for (const scenario of unknownFieldScenarios()) {
    const observation = observe(mode, scenario)
    if (observation === undefined) continue
    const { f, r, reserveCalls, rejected, same, noPending, detail, diagnosis } = observation
    const mixed = scenario.id === 'extra-keys-mixed'
    if (mode === 'new') {
      if (mixed) {
        named('任务字段：collect 新建把认不得的字段与必填字段、IG 路线、as_hashtag 问题一并报', diagnosis, detail)
      } else {
        named('任务字段：collect 新建拒绝认不得的字段前从未调用预算预留',
          r.status === 2 && reserveCalls.length === 0, detail)
        named('任务字段：collect 新建遇到认不得的字段整份拒绝，退出2、零请求、不建任务目录',
          rejected && taskDirs(f.cwd).length === 0 && same, detail)
        named('任务字段：collect 新建报配置文件及每个认不得的字段（第几个任务、字段名，不写读到的值）', diagnosis, detail)
      }
    } else if (mode === 'resume') {
      if (mixed) {
        named('任务字段：collect 续跑把认不得的字段与必填字段、IG 路线、as_hashtag 问题一并报', diagnosis, detail)
      } else {
        named('任务字段：collect 续跑拒绝认不得的字段前从未调用预算预留',
          r.status === 2 && reserveCalls.length === 0, detail)
        named('任务字段：collect 续跑连已在 done 的任务也查，退出2、零请求、不留预留', rejected && noPending, detail)
        named('任务字段：collect 续跑拒绝时 task.json 逐字不变', rejected && same, detail)
        named('任务字段：collect 续跑报 task.json 及每个认不得的字段（第几个任务、字段名，不写读到的值）', diagnosis, detail)
      }
    } else if (mode === 'resume-budget') {
      if (mixed) {
        named('任务字段：collect 改额续跑把认不得的字段与必填字段、IG 路线、as_hashtag 问题一并报', diagnosis, detail)
      } else {
        named('任务字段：collect 改额续跑拒绝认不得的字段前从未调用预算预留',
          r.status === 2 && reserveCalls.length === 0, detail)
        named('任务字段：collect 改额续跑连已在 done 的任务也查，退出2、零请求、不留预留', rejected && noPending, detail)
        named('任务字段：collect 改额续跑拒绝时 task.json 逐字不变，新上限不落盘', rejected && same, detail)
        named('任务字段：collect 改额续跑报 task.json 及每个认不得的字段（第几个任务、字段名，不写读到的值）', diagnosis, detail)
      }
    }
    unknownFieldsCompleted[mode]++
  }
})

group('task-list-unknown-fields-probe', ['task-list-good'], () => {
  const { modes, observe } = taskListFixture()
  for (const mode of modes.filter(mode => mode === 'probe')) for (const scenario of unknownFieldScenarios()) {
    const observation = observe(mode, scenario)
    if (observation === undefined) continue
    const { r, reserveCalls, rejected, same, detail, diagnosis } = observation
    if (scenario.id === 'extra-keys-mixed') {
      named('任务字段：probe 把认不得的字段与必填字段、IG 路线、as_hashtag 问题一并报', diagnosis, detail)
    } else {
      named('任务字段：probe 拒绝认不得的字段前从未调用预算预留',
        r.status === 2 && reserveCalls.length === 0, detail)
      named('任务字段：probe 遇到认不得的字段整份拒绝，退出2、零请求', rejected && same, detail)
      named('任务字段：probe 报配置文件及每个认不得的字段（第几个任务、字段名，不写读到的值）', diagnosis, detail)
    }
    unknownFieldsCompleted[mode]++
  }
})

// 完整入口：两组都把两份坏输入跑完才认领；子集只跑其中一组时不认领另一半。
group('task-list-unknown-fields', ['task-list-unknown-fields-collect', 'task-list-unknown-fields-probe', 'task-list-good'], () => {
  const total = unknownFieldScenarios().length
  if (unknownFieldsCompleted.new === total && unknownFieldsCompleted.resume === total
    && unknownFieldsCompleted['resume-budget'] === total) criterion('D16.s', 'D16.t')
  if (unknownFieldsCompleted.probe === total) criterion('D16.u', 'D16.v')
})

// ---- D19.d–n、D27.b、D27.c、D27.e：坏的与写重复的续跑进度（resume-progress 拆成下面十五组，ADR-144）----
// 照 ADR-131 按变异点名的用例拆：一条自检变异只在它点名的断言出结果之前付启动，组切得越贴近它实际要的用例，
// 它被迫先跑的无关前缀就越短。断言、标签、失败文案与 kills 一个字不改；旧组名 resume-progress 保留为完整入口，
// needs 拉齐十五组，D19.g、D19.l、D27.b 这三条跨组的认领在它里面。
// 模块级的只有只读的夹具与造入口的函数，外加下面这几个由一组写、另一组读的结果：renderControlOk 由 render-reject 与 dup-render 读，
// 其余由旧组名读（needs 边都在）
let writebackHeld = false, renderKeptLegal = false, renderControlOk = false
let collectDup = 0, renderDup = 0, d27MainDone = false, d27MixedRan = 0, d27BothRan = 0
const fixtureImport = (cwd: string) => fixtureLoader(S('collect.ts'), env, cwd)
const budgetModule = pathToFileURL(resolve('scripts/lib/budget.ts')).href

group('resume-progress-collect-control', [], () => {
  // A、C 两段（D19.e、D19.f、D19.g 的 collect 一半）的「零预留、零请求」以这条阳性对照为前提（ADR-144，照 ADR-131）：
  // 同一种预留观测接法、进度合规的 collect 续跑，照常预留并请求 —— 观测确实接上。拆组之前这件事只靠同一进程里碰巧后跑的 D19.l、D27 两段对照
  const f = costFixture('resume-progress-collect-control', knownCosts(1_000_000, []), { done: [] })
  const reserves = join(f.cwd, 'reserves.txt'), armed = join(f.cwd, 'armed.txt'), preload = join(f.cwd, 'observe-reserve.mjs')
  writeFileSync(reserves, '')
  writeFileSync(preload, [
    `import { appendFileSync } from 'node:fs';`,
    `import { Budget } from ${JSON.stringify(budgetModule)};`,
    `const original = Budget.prototype.reserve;`,
    `Budget.prototype.reserve = function(...args) {`,
    `  appendFileSync(${JSON.stringify(reserves)}, 'reserve\\n');`,
    `  return Reflect.apply(original, this, args);`,
    `};`,
    `appendFileSync(${JSON.stringify(armed)}, 'armed\\n');`,
  ].join('\n'))
  const r = runBoth('恢复进度阳性对照：进度合规的 collect 续跑照常预留并请求', [S('collect.ts'), '--resume', f.taskDir], f.cwd,
    { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(f.log, {
      NODE_OPTIONS: `--import ${JSON.stringify(fixtureImport(f.cwd))} ${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`,
    }))
  if (r.ok && (r.status !== 0 || !fetchAttempts(armed).includes('armed') || fetchAttempts(reserves).length === 0 || fetchAttempts(f.log).length === 0)) {
    failed++; console.error(`  ✗ 恢复进度阳性对照${SELFCHECK_FIXTURE_MARK}：进度合规的 collect 续跑没有照常预留并请求，exit=${r.status}，`
      + `reserves=${fetchAttempts(reserves).length}，attempts=${fetchAttempts(f.log).length}，stderr=${stderrTail(r.stderr)}`)
  }
})

group('resume-progress-collect-bad', ['resume-progress-collect-control'], () => {
  const invalid: [string, Record<string, unknown>, string[], [string, string, string]?][] = [
    ['done-null', { done: null }, ['done']],
    ['done-repeat', { done: [0, 0] }, ['done']],
    ['offsets-array', { offsets: [0] }, ['offsets']],
    ['answered-value', { answered: { 0: -1 } }, ['answered']],
    ['found-value', { found: { 0: '3' } }, ['found']],
    ['pages-key', { pages: { '01': 2 } }, ['pages']],
    // 原始 token 必须参与判定：JSON.parse 会把小数舍入、指数下溢或溢出。
    ['done-rounded', { tasks: [
      { keyword: 'local', dimension: 'category', platform: 'tiktok' },
      { keyword: 'other', dimension: 'category', platform: 'tiktok' },
    ], done: [0] }, ['done'],
      ['"done":[0]', '"done":[0.99999999999999999]', '0.99999999999999999']],
    ['pages-underflow', { done: [], pages: { 0: 1 } }, ['pages'],
      ['"pages":{"0":1}', '"pages":{"0":1e-325}', '1e-325']],
    ['pages-overflow', { done: [], pages: { 0: 1 } }, ['pages'],
      ['"pages":{"0":1}', '"pages":{"0":1e400}', '1e400']],
    ['all', { done: [0, 0], offsets: { '01': -1 }, answered: { 0: -1 },
      found: { 0: 'unknown' }, pages: { 9: 1 } }, ['done', 'offsets', 'answered', 'found', 'pages']],
  ]
  let checked = 0
  for (const change of [false, true]) for (const [id, over, fields, rawEdit] of invalid) {
    const f = costFixture(`bad-progress-${id}-${change}`, knownCosts(1_000_000, []),
      { budget_usd: 1, ...over })
    if (rawEdit) {
      const text = fileText(f.task)
      if (!text.includes(rawEdit[0])) {
        failed++
        console.error(`  ✗ 恢复进度原始 token 测试输入${SELFCHECK_FIXTURE_MARK}：${id}/${change}`)
        continue
      }
      writeFileSync(f.task, text.replace(rawEdit[0], rawEdit[1]))
    }
    const before = fileText(f.task)
    const reserves = join(f.cwd, 'reserves.txt'), armed = join(f.cwd, 'armed.txt')
    const preload = join(f.cwd, 'observe-reserve.mjs')
    writeFileSync(reserves, '')
    writeFileSync(preload, [
      `import { appendFileSync } from 'node:fs';`,
      `import { Budget } from ${JSON.stringify(budgetModule)};`,
      `const original = Budget.prototype.reserve;`,
      `Budget.prototype.reserve = function(...args) {`,
      `  appendFileSync(${JSON.stringify(reserves)}, 'reserve\\n');`,
      `  return Reflect.apply(original, this, args);`,
      `};`,
      `appendFileSync(${JSON.stringify(armed)}, 'armed\\n');`,
    ].join('\n'))
    const r = runBoth(`恢复坏进度 ${id}/${change}`, [S('collect.ts'), '--resume', f.taskDir,
      ...(change ? ['--budget', '2'] : [])], f.cwd,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(f.log, {
        NODE_OPTIONS: `--import ${JSON.stringify(fixtureImport(f.cwd))} ${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`,
      }))
    if (!r.ok || !fetchAttempts(armed).includes('armed')) {
      failed++
      console.error(`  ✗ 恢复进度观测${SELFCHECK_FIXTURE_MARK}：预算预留观测未安装，${id}/${change}`)
      continue
    }
    const detail = `${id}/${change}: exit=${r.status}, stderr=${stderrTail(r.stderr)}, `
      + `fileSame=${fileText(f.task) === before}, attempts=${fetchAttempts(f.log).length}, `
      + `reserves=${fetchAttempts(reserves).length}`
    named('恢复进度：坏输入在改额、预留与请求前退出2并保持 task.json 原字节',
      r.status === 2 && fileText(f.task) === before && fetchAttempts(f.log).length === 0
        && fetchAttempts(reserves).length === 0 && jsonFile(f.task)?.cost_ledger?.pending === undefined,
      detail)
    named('恢复进度：错误点名 task.json 路径与所有坏字段',
      r.status === 2 && r.stderr.includes(f.task) && fields.every(field => r.stderr.includes(field)), detail)
    if (rawEdit) named('恢复进度：原始小数及指数 token 不经舍入放行且诊断显示原文',
      r.status === 2 && r.stderr.includes(rawEdit[2]), detail)
    checked++
  }
  if (checked === invalid.length * 2) criterion('D19.e', 'D19.f')

  const good = costFixture('good-progress-legacy', knownCosts(1_000_000, []),
    { budget_usd: 1, done: [0], offsets: undefined, answered: undefined,
      found: undefined, pages: undefined })
  const original = jsonFile(good.task)
  for (const field of ['offsets', 'answered', 'found', 'pages']) delete original[field]
  writeFileSync(good.task, JSON.stringify(original))
  const r = runBoth('恢复进度：旧目录缺四张整表仍可续跑', [S('collect.ts'), '--resume', good.taskDir],
    good.cwd, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(good.log))
  if (r.ok) {
    named('恢复进度：旧目录缺表照常收尾且不回填四张表',
      r.status === 0 && ['offsets', 'answered', 'found', 'pages']
        .every(field => !Object.hasOwn(jsonFile(good.task), field)),
      `exit=${r.status}, stderr=${stderrTail(r.stderr)}`)
    criterion('D19.d')
  }
})

// D6.ac、D6.ae、D19.p：新建的目录把「还没有记录」写出来，丢一格就拒绝；没有 progress_version 的旧目录不改写（ADR-283）。
// 期望只出自判据原文与夹具里的字面值；只能端到端跑：建表、续跑写表、render 读表都在入口里
group('progress-none-yet', [], () => {
  const TABLES = ['offsets', 'answered', 'found', 'pages']
  const cwd = join(tmp, 'none-yet')
  mkdirSync(join(cwd, 'memory'), { recursive: true })
  const cfg = join(cwd, 'config.json')
  writeFileSync(cfg, JSON.stringify({ product: 'noneyet', market: 'US', target_count: 9999, budget_usd: 0,
    tasks: ['ny-first', 'ny-second'].map(keyword => ({ keyword, dimension: 'category', platform: 'tiktok' })) }))
  const first = runBoth('collect 新建目录：预算为零，一次都没搜', [S('collect.ts'), '--config', cfg], cwd,
    { status: 3 }, costEnv(join(cwd, 'first.tsv')))
  const dir = first.ok ? onlyDir(cwd, 'noneyet') : undefined
  if (first.ok && dir === undefined) { failed++; console.error(`  ✗ 新目录进度记法${SELFCHECK_FIXTURE_MARK}：找不到唯一的任务目录`) }
  if (dir !== undefined) {
    const file = join(cwd, dir, 'task.json')
    const tablesOf = () => { const t = jsonFile(file); return JSON.stringify([t?.progress_version, ...TABLES.map(f => t?.[f])]) }
    const blank = { 0: 'none_yet', 1: 'none_yet' }
    named('新建的任务目录写着进度版本 2，四张表里每个任务都明写 none_yet',
      tablesOf() === JSON.stringify([2, blank, blank, blank, blank]), `盘上是 ${tablesOf()}`)
    const shown = runBoth('render 新目录：两个词都没搜过', [S('render.ts'), '--dir', join(cwd, dir)], cwd, { status: 0 },
      costEnv(join(cwd, 'render.tsv'), { TIKHUB_API_KEY: undefined }))
    criterion('D6.ac')
    const rows = shown.ok ? jsonFile(join(cwd, dir, 'meta.json'))?.keywords?.map((k: any) => [k.status, k.found]) : undefined
    if (shown.ok) named('新目录里没搜过的词，报告的数据里是未查询、条数空着，不是 0 也不是查过',
      JSON.stringify(rows) === JSON.stringify([['unqueried', null], ['unqueried', null]]) && tablesOf() === JSON.stringify([2, blank, blank, blank, blank]),
      `keywords=${JSON.stringify(rows)}，盘上是 ${tablesOf()}`)
    // TikTok 搜索一次 0.001：给 0.001 恰好够第一个词的第一页，第二个词轮不到
    const log = join(cwd, 'second.tsv')
    const again = runBoth('collect 新目录续跑：钱只够搜第一个词', [S('collect.ts'), '--resume', join(cwd, dir), '--budget', '0.001'], cwd,
      { status: 3 }, costEnv(log))
    if (again.ok) {
      const t = jsonFile(file)
      named('续跑只把搜过的那个词换成数，没轮到的仍明写 none_yet，一格都不少',
        searchHits(log) === 1 && t?.progress_version === 2 && t.answered?.[0] === 1 && t.pages?.[0] === 1
          && t.found?.[0] > 0 && t.offsets?.[0] === t.found[0] && TABLES.every(f => t[f]?.[1] === 'none_yet' && Object.keys(t[f]).length === 2),
        `搜了 ${searchHits(log)} 次，盘上是 ${tablesOf()}`)
      // 有人整理文件时丢了一格：不许当成「没问过」再买一遍，也不许导出
      delete t.offsets['0']
      writeFileSync(file, JSON.stringify(t))
      const before = fileText(file), lostLog = join(cwd, 'lost.tsv')
      for (const [name, args] of [['collect 续跑', [S('collect.ts'), '--resume', join(cwd, dir), '--budget', '1']],
        ['render', [S('render.ts'), '--dir', join(cwd, dir)]]] as [string, string[]][]) {
        const lost = runBoth(`${name}：第 2 版进度丢了一格`, args, cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(lostLog))
        if (lost.ok) named('第 2 版进度丢了一格：退出 2、点名 offsets 的第 1 个任务，不发请求，task.json 原字节不变',
          lost.status === 2 && lost.stderr.includes(file) && /offsets 缺第 1 个任务/.test(lost.stderr)
            && fetchAttempts(lostLog).length === 0 && fileText(file) === before,
          `${name}：exit=${lost.status}，attempts=${fetchAttempts(lostLog).length}，stderr=${stderrTail(lost.stderr)}`)
      }
      criterion('D19.p')
    }
  }

  // 旧目录：表在、第二和第三个任务没有键（没问过），没有 progress_version。剩下的钱够再搜一次（F10.d：先轮到一页没抓过的
  // 第二个词），搜完写回，盘上不改成新记法，没轮到的第三个词仍没有键
  const old = costFixture('old-progress-stays', knownCosts(2000, [costEntry(TT_SEARCH, 1000, 1)]), { budget_usd: 0.002,
    tasks: ['old-a', 'old-b', 'old-c'].map(keyword => ({ keyword, dimension: 'category', platform: 'tiktok' })),
    done: [], offsets: { 0: 5 }, answered: { 0: 1 }, found: { 0: 3 }, pages: { 0: 1 } })
  const kept = runBoth('collect 续跑旧记法的目录', [S('collect.ts'), '--resume', old.taskDir], old.cwd,
    { status: 3, soft: [0, 1, 2, 4, 5, 6, 7] }, costEnv(old.log))
  if (kept.ok) {
    const t = jsonFile(old.task)
    named('旧记法的目录续跑后不补 progress_version，也不写 none_yet',
      kept.status === 3 && t !== undefined && t.updated_at !== '2026-01-01T00:00:00.000Z' && !Object.hasOwn(t, 'progress_version')
        && !fileText(old.task).includes('none_yet') && t.pages?.[0] === 1 && t.pages?.[1] === 1 && TABLES.every(f => JSON.stringify(Object.keys(t[f])) === '["0","1"]'),
      `exit=${kept.status}，盘上是 ${JSON.stringify(t)}`)
    criterion('D6.ae')
  }
})

group('resume-progress-writeback', ['resume-progress-collect-control'], () => {
  // D19.g：三个写回方（render 见下面 D19.h–j 一段）整份写回后，手改坏的进度数字与写回前盘上的原文逐字相同（不写成 null、0 或另一个数，也不改换写法），
  // collect 续跑仍按 D19.e、D19.f 拒绝。期望只取写进夹具的原文；盘上原文用 rootToken（JSON source context）读，逐字比较
  // [名, 合法原文, 坏原文, 坏 token, 位置, 根上没有 budget_usd]：舍入后才成整数、下溢成 0、溢出成无穷大；found 溢出在主干上会写成 D6.l 的 null；
  // 根预算可以缺席（D13.i 缺席仍缺席），这种任务的坏进度同样要逐字留下 —— 原文不能只在根上有预算时才照写
  const bad: [string, string, string, string, [string, string], boolean?][] = [
    ['done-rounded', '"done":[0,1]', '"done":[0,0.99999999999999999]', '0.99999999999999999', ['done', '1']],
    ['pages-underflow', '"pages":{"0":1}', '"pages":{"0":1e-325}', '1e-325', ['pages', '0']],
    ['pages-overflow', '"pages":{"0":1}', '"pages":{"0":1e400}', '1e400', ['pages', '0']],
    ['found-overflow', '"found":{"0":3}', '"found":{"0":1e400}', '1e400', ['found', '0']],
    ['found-overflow-budgetless', '"found":{"0":3}', '"found":{"0":1e400}', '1e400', ['found', '0'], true]]
  // render 不在这里：D19.h 起它见坏进度在任何写入前以 2 拒绝，坏数字到不了它的写回；它写回合法原文的那一半在下面 D19.j 一段（ADR-139）
  const writers: [string, (dir: string) => string[]][] = [
    ['enrich', d => [S('enrich.ts'), '--dir', d]], ['enrich-budget', d => [S('enrich.ts'), '--dir', d, '--budget', '2']],
    ['calibration', d => [S('calibration.ts'), 'version', '--dir', d]]]
  // 阳性对照：rootToken 读得到普通 JSON 往返后的原文，且确实与每个坏数字的原文不同，否则「写回后原文没变」分不出写回保没保原文
  const lossy = bad.every(([, , raw, token, [field, key]]) => {
    const t = rootToken(JSON.stringify(JSON.parse(`{${raw}}`)), key, [field]); return t !== undefined && t !== token })
  if (!lossy) { failed++; console.error(`  ✗ 续跑进度写回坏数字${SELFCHECK_FIXTURE_MARK}：普通 JSON 往返没有改掉某个坏数字的原文`); return }
  const armedJs = join(tmp, 'kept-progress-armed.mjs')
  writeFileSync(armedJs, `import { appendFileSync } from 'node:fs'; appendFileSync(process.env.KEPT_PROGRESS_ARMED, 'armed\\n');`)
  const lost: string[] = [], accepted: string[] = [], hidden: string[] = [], grew: string[] = []
  let kept = 0, bareKept = 0
  for (const [writer, argv] of writers) for (const [id, from, raw, token, [field, key], bare] of bad) {
    // 品牌校准合 D20.a（否则 calibration version 以 2 退出、根本不写盘）；两个任务都在 done 里，舍入后的 1 仍是合法下标
    const f = costFixture(`kept-progress-${writer}-${id}`, knownCosts(1_000_000, []), { ...(bare ? { budget_usd: undefined } : {}), done: [0, 1], tasks: [
      { keyword: 'local', dimension: 'category', platform: 'tiktok' }, { keyword: 'other', dimension: 'category', platform: 'tiktok' }],
      brand_calibration: { version: 'kept-v1', target_creator_types: [], tone_aesthetic: [], natural_scenarios: [], negative_signals: [], sources: [] } })
    const text = fileText(f.task)
    if (!text.includes(from) || (bare && text.includes('"budget_usd"'))) { failed++; console.error(`  ✗ 续跑进度写回测试输入${SELFCHECK_FIXTURE_MARK}：${writer}/${id}`); continue }
    writeFileSync(f.task, text.replace(from, raw))
    const w = runBoth(`续跑进度写回 ${writer}/${id}`, argv(f.taskDir), f.cwd, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] },
      costEnv(f.log, { TIKHUB_API_KEY: undefined }))
    if (!w.ok) continue
    if (w.status !== 0 || jsonFile(f.task)?.updated_at === '2026-01-01T00:00:00.000Z') { failed++
      console.error(`  ✗ 续跑进度写回阳性对照${SELFCHECK_FIXTURE_MARK}：${writer}/${id} 没有以 0 退出并刷新 updated_at，exit=${w.status}，stderr=${stderrTail(w.stderr)}`); continue }
    const before = fileText(f.task), saved = rootToken(before, key, [field]) ?? '缺席'
    // 阳性对照：改额确实把根预算写上盘，按字节找 "budget_usd" 认得出写回方补上的根预算
    if (bare && writer === 'enrich-budget' && !before.includes('"budget_usd"')) { failed++; console.error(`  ✗ 续跑进度写回根预算观测${SELFCHECK_FIXTURE_MARK}：${writer}/${id} 改额写回后盘上找不到 "budget_usd"`) }
    const armed = join(f.cwd, 'armed.txt'), ledger = join(f.cwd, 'resume.tsv')
    const c = runBoth(`续跑进度写回后续跑 ${writer}/${id}`, [S('collect.ts'), '--resume', f.taskDir], f.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] },
      costEnv(ledger, { KEPT_PROGRESS_ARMED: armed, NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(armedJs).href)}` }))
    if (!c.ok) continue
    if (!fetchAttempts(armed).includes('armed')) { failed++; console.error(`  ✗ 续跑进度写回请求观测${SELFCHECK_FIXTURE_MARK}：${writer}/${id}`); continue }
    const at = `${writer}/${id}：写回后 ${field}[${key}]=${saved}，续跑 exit=${c.status}，请求=${fetchAttempts(ledger).length}，stderr=${stderrTail(c.stderr)}`
    const same = saved === token
    if (!same) lost.push(at)
    if (c.status !== 2 || fileText(f.task) !== before || fetchAttempts(ledger).length !== 0) accepted.push(at)
    if (!same || !c.stderr.includes(f.task) || !c.stderr.includes(saved)) hidden.push(at)
    // 不改额的写回方没有理由给缺席的根预算补值；enrich --budget 本就写 budget_usd，不算
    if (bare && writer !== 'enrich-budget') { bareKept++; if (before.includes('"budget_usd"')) grew.push(at) }
    kept++
  }
  if (kept > 0) named('续跑进度写回：enrich、enrich 改额与 calibration version 整份写回后坏进度数字与写回前盘上的原文逐字相同，不改换写法', !lost.length, lost.join('；'))
  if (kept > 0) named('续跑进度写回：手改坏的进度经写回后 collect 续跑仍在请求前以 2 拒绝且 task.json 原字节不变', !accepted.length, accepted.join('；'))
  if (kept > 0) named('续跑进度写回：手改坏的进度经写回后 collect 续跑的 stderr 写出 task.json 路径与盘上原文', !hidden.length, hidden.join('；'))
  if (bareKept > 0) named('续跑进度写回：根上没有 budget_usd 的任务经 enrich 与 calibration version 写回后根上仍没有 budget_usd', !grew.length, grew.join('；'))
  // D19.g 的 render 一半在下面 D19.j 那段（合法而写法不规范的整数照原文写回），两半都成立才认领
  writebackHeld = kept === writers.length * bad.length && !lost.length && !accepted.length && !hidden.length && !grew.length
})

// D19.h–j：render 读入 task.json 时按 D19.a–b 判原始进度，坏的在任何写入前以 2 拒绝，不再把 1e400 印成 Infinity（ADR-139）。
// 期望只来自判据原文与写进夹具的字面值：退出码 2、任务目录与记忆目录逐字节不变、原本没有的交付物不出现；
// stderr 点名 task.json 路径、坏字段与坏 token 原文，不出现 Infinity，不带异常类名与栈帧
const snapshot = (root: string): string => {
  const files: string[][] = []
  const walk = (at: string, prefix = ''): void => {
    if (!existsSync(at)) return
    for (const e of readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)))
      if (e.isDirectory()) walk(join(at, e.name), `${prefix}${e.name}/`)
      else files.push([`${prefix}${e.name}`, readFileSync(join(at, e.name)).toString('base64')])
  }
  try { walk(root); return JSON.stringify(files) } catch { return 'unreadable' }
}
// [名, 改动（字节替换与覆盖字段）, 该点名的字段（含品牌输入）, 盘上坏 token]。夹具目录名里带着 id，
// 所以点名字段与 token 只在去掉 task.json 路径之后的 stderr 里找，不然路径本身就满足它们
const rejectCases: [string, [string, string][], Record<string, unknown>, string[], string[]][] = [
  ['found-overflow', [['"found":{"0":3}', '"found":{"0":1e400}']], {}, ['found'], ['1e400']],
  ['found-negative-overflow', [['"found":{"0":3}', '"found":{"0":-1e400}']], {}, ['found'], ['-1e400']],
  ['offsets-rounded', [['"offsets":{"0":5}', '"offsets":{"0":5.0000000000000001}']], {}, ['offsets'], ['5.0000000000000001']],
  ['pages-underflow', [['"pages":{"0":1}', '"pages":{"0":1e-325}']], {}, ['pages'], ['1e-325']],
  // 坏数字不在条目上：整张表的位置是一个溢出数、表是装着溢出数的数组 —— 照样显示原文，不印 Infinity 或 [null]
  ['pages-table-overflow', [['"pages":{"0":1}', '"pages":1e400']], {}, ['pages'], ['1e400']],
  ['found-array-overflow', [['"found":{"0":3}', '"found":[1e400]']], {}, ['found'], ['1e400']],
  // 读得进来、却深到逐层展开会栈溢出的坏容器：照样以 2 拒绝、点名字段，不带栈帧（这个深度在本机读得进来，展开到底则溢出）
  ['found-deep', [['"found":{"0":3}', `"found":${'['.repeat(2400)}1e400${']'.repeat(2400)}`]], {}, ['found'], []],
  ['answered-null', [], { answered: null }, ['answered'], []],
  ['done-repeat', [], { done: [0, 0] }, ['done'], []],
  // 「每个」：同一份文件里几处坏进度都点名；品牌输入也坏时两类一起报，不因先撞上一类就只报一类
  ['several', [['"found":{"0":3}', '"found":{"0":1e400}'], ['"pages":{"0":1}', '"pages":{"0":1e-325}']], { done: [0, 0] },
    ['done', 'found', 'pages'], ['1e400', '1e-325']],
  ['with-calibration', [['"found":{"0":3}', '"found":{"0":1e400}']], { brand_calibration: 'x' }, ['brand_calibration', 'found'], ['1e400']],
]
// 已有的交付物与记忆放哨兵；kol.csv、kol.xlsx 故意不放，用来看原本没有的会不会被创建。记忆得是读得进来的合法文件，
// 否则 render 会因为记忆坏了以 2 退出，「退出 2、原样不变」被无关的原因满足 —— 下面的阳性对照就是证这一点
const seed = (f: ReturnType<typeof costFixture>) => {
  for (const name of ['report.html', 'meta.json']) writeFileSync(join(f.taskDir, name), `sentinel ${name}\n`)
  writeFileSync(join(f.cwd, 'memory', 'creators.json'),
    JSON.stringify({ version: 1, updated_at: '2026-01-01T00:00:00.000Z', creators: {} }, null, 2) + '\n')
}

group('resume-progress-render-control', [], () => {
  const control = costFixture('render-progress-control', knownCosts(1_000_000, []), {}, [costPerson()])
  seed(control)
  const c = runBoth('render 坏进度阳性对照：同样的哨兵与记忆、进度合规', [S('render.ts'), '--dir', control.taskDir], control.cwd,
    { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(control.log, { TIKHUB_API_KEY: undefined }))
  if (c.ok && (c.status !== 0 || !existsSync(join(control.taskDir, 'kol.csv')))) {
    failed++; console.error(`  ✗ render 坏进度阳性对照${SELFCHECK_FIXTURE_MARK}：合规进度没有以 0 结束并生成 kol.csv，exit=${c.status}，stderr=${stderrTail(c.stderr)}`)
  }
  renderControlOk = c.ok && c.status === 0
})

group('resume-progress-render-reject', ['resume-progress-render-control'], () => {
  // 判「溢出没被误报成 null」只看进度那几行「这里是」之后显示的值：found 的说明本身写着「或 null」，品牌输入那一行也提到 null
  const progressLines = (text: string) => text.split('\n').filter(line => !line.trim().startsWith('brand_calibration')).join('\n')
  let refused = 0
  for (const [id, edits, over, fields, tokens] of renderControlOk ? rejectCases : []) {
    const f = costFixture(`render-progress-bad-${id}`, knownCosts(1_000_000, []), over, [costPerson()])
    const text = fileText(f.task)
    if (!edits.every(([from]) => text.includes(from))) { failed++; console.error(`  ✗ render 坏进度测试输入${SELFCHECK_FIXTURE_MARK}：${id}`); continue }
    writeFileSync(f.task, edits.reduce((t, [from, to]) => t.replace(from, to), text))
    seed(f)
    const before = [snapshot(f.taskDir), snapshot(join(f.cwd, 'memory'))]
    const r = runBoth(`render 坏进度 ${id}`, [S('render.ts'), '--dir', f.taskDir], f.cwd,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(f.log, { TIKHUB_API_KEY: undefined }))
    if (!r.ok) continue
    const same = snapshot(f.taskDir) === before[0] && snapshot(join(f.cwd, 'memory')) === before[1]
    const leak = probeInputLeak(r.stderr), message = r.stderr.replaceAll(f.task, '[任务文件]')
    const detail = `${id}：退出=${r.status}，目录原样=${same}，kol.csv=${existsSync(join(f.taskDir, 'kol.csv'))}，stderr=${stderrTail(r.stderr)}`
    named('render 坏进度：在任何写入前退出2，task.json、已有交付物与记忆原字节不变，原本没有的交付物不被创建',
      r.status === 2 && same && !existsSync(join(f.taskDir, 'kol.csv')) && !existsSync(join(f.taskDir, 'kol.xlsx')), detail)
    named('render 坏进度：stderr 点名 task.json 路径与每个坏字段，坏数字显示原文而不是 Infinity 或 null，不带异常类名与栈帧',
      r.status === 2 && r.stderr.includes(f.task) && fields.every(field => message.includes(field))
        && tokens.every(token => message.includes(token)) && !message.includes('Infinity')
        && (id === 'answered-null' || !/这里是[^\n]*null/.test(progressLines(message))) && !leak.className && !leak.frames, detail)
    refused++
  }
  if (refused === rejectCases.length) criterion('D19.h', 'D19.i')
})

group('resume-progress-render-accept', [], () => {
  // D19.j 与 D19.g 的 render 一半：合规进度照常渲染。缺整张表的旧目录（D19.d）、小数与指数写成的整数（D19.b）都以 0 结束、
  // 生成交付物；写回 task.json 时那两个合法 token 逐字留下，meta.json 里 found 是按值的 3
  const acceptCases: [string, (text: string) => string | undefined, [string, string, string][]][] = [
    ['legacy-tables', text => {
      const o = JSON.parse(text)
      for (const table of ['offsets', 'answered', 'found', 'pages']) delete o[table]
      return JSON.stringify(o)
    }, []],
    ['non-canonical', text => text.includes('"found":{"0":3}') && text.includes('"offsets":{"0":5}')
      ? text.replace('"found":{"0":3}', '"found":{"0":3.0}').replace('"offsets":{"0":5}', '"offsets":{"0":5e0}') : undefined,
      [['found', '0', '3.0'], ['offsets', '0', '5e0']]],
  ]
  let renderedGood = 0
  for (const [id, edit, kept] of acceptCases) {
    const f = costFixture(`render-progress-good-${id}`, knownCosts(1_000_000, []), {}, [costPerson()])
    const text = edit(fileText(f.task))
    if (text === undefined) { failed++; console.error(`  ✗ render 合规进度测试输入${SELFCHECK_FIXTURE_MARK}：${id}`); continue }
    writeFileSync(f.task, text)
    const r = runBoth(`render 合规进度 ${id}`, [S('render.ts'), '--dir', f.taskDir], f.cwd,
      { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(f.log, { TIKHUB_API_KEY: undefined }))
    if (!r.ok) continue
    const after = fileText(f.task), meta = jsonFile(join(f.taskDir, 'meta.json')), saved = jsonFile(f.task)
    const tokens = kept.map(([table, key]) => rootToken(after, key, [table]) ?? '缺席')
    const detail = `${id}：退出=${r.status}，盘上=${JSON.stringify(tokens)}，meta.keywords=${JSON.stringify(meta?.keywords)}，stderr=${stderrTail(r.stderr)}`
    named('render 合规进度：缺整张表的旧目录与小数或指数写成的整数照常以0结束并生成交付物',
      r.status === 0 && ['kol.csv', 'kol.xlsx', 'meta.json', 'report.html'].every(n => fileText(join(f.taskDir, n)).length > 0), detail)
    // 阳性对照：render 确实写回了 task.json（updated_at 已刷新），否则「原文没变」分不出是保住了还是根本没写
    if (kept.length) {
      renderKeptLegal = r.status === 0 && saved?.updated_at !== '2026-01-01T00:00:00.000Z'
        && tokens.every((t, i) => t === kept[i][2]) && meta?.keywords?.[0]?.found === 3
      named('render 合规进度：写回 task.json 后小数与指数写成的整数原文逐字不变，meta.json 里 found 按值是 3', renderKeptLegal, detail)
    }
    else named('render 合规进度：缺整张表的旧目录导出并写回 task.json 后仍没有那几张表，不回填成空表',
      r.status === 0 && saved?.updated_at !== '2026-01-01T00:00:00.000Z'
        && ['offsets', 'answered', 'found', 'pages'].every(table => saved !== undefined && !Object.hasOwn(saved, table)), detail)
    renderedGood++
  }
  if (renderedGood === acceptCases.length) criterion('D19.j')
})

// D19.l：进度键写了不止一次（D19.k）时，collect 续跑（含 --budget 改额）与 render 分别照 D19.e、D19.h 以 2 拒绝。
// 期望只来自判据原文与写进夹具的字面值：表里重复的最后一处 3.000 合法（D19.b 允许小数写法），根上重复的最后一处是夹具本来的合法表；
// 前几处 1e400、7.25e1、"zz-mid" 读入后不留痕迹，stderr 里按先后找得到它们才是「不只显示最后一处」。
// 阳性对照是同一份夹具只留最后一处：collect 照常预留并发出请求（观测确实接上、拒绝只能是因为重复），render 照常以 0 生成 kol.csv
// [名, 夹具里的合法原文, 改成的重复写法, 只留最后一处的写法, 重复的字段, 按文件先后的每一处原文（对象不列）]
const dupCases: [string, string, string, string, string, string[]][] = [
  ['found-table', '"found":{"0":3}', '"found":{"0":1e400,"0":3.000}', '"found":{"0":3.000}', 'found', ['1e400', '3.000']],
  ['pages-root', '"pages":{"0":1}', '"pages":7.25e1,"pages":"zz-mid","pages":{"0":1}', '"pages":{"0":1}', 'pages', ['7.25e1', 'zz-mid']],
]
// 夹具目录名里带着用例名，字段与原文只在去掉路径之后的 stderr 里按先后找
const dupListed = (stderr: string, f: ReturnType<typeof costFixture>, field: string, tokens: readonly string[]) => {
  const message = stderr.replaceAll(f.task, '[任务文件]').replaceAll(f.cwd, '[目录]')
  let at = 0
  for (const token of tokens) { const i = message.indexOf(token, at); if (i < 0) return false; at = i + token.length }
  return stderr.includes(f.task) && message.includes(field)
}

group('resume-progress-dup-collect', [], () => {
  // 起一次 collect --resume，盘上那一处换成 to；done 为空，进度合规时它一定会去搜，预留观测与上面 D19.e 一段同一种接法
  const dupCollect = (name: string, from: string, to: string, extra: string[], expect: { status: number; soft: number[] }) => {
    const f = costFixture(`dup-progress-${name}`, knownCosts(1_000_000, []), { done: [] })
    const text = fileText(f.task)
    if (!text.includes(from)) { failed++; console.error(`  ✗ 重复进度键测试输入${SELFCHECK_FIXTURE_MARK}：${name} 的夹具里找不到 ${from}`); return undefined }
    writeFileSync(f.task, text.replace(from, to))
    // 任务目录与记忆整棵比（复核发现，ADR-140 第五节）：只比 task.json 的话，拒绝前写出的别的文件看不见；预留观测的文件放在它们之外
    const dirs = () => `${snapshot(f.taskDir)}|${snapshot(join(f.cwd, 'memory'))}`
    const before = fileText(f.task), beforeDirs = dirs()
    const reserves = join(f.cwd, 'reserves.txt'), armed = join(f.cwd, 'armed.txt'), preload = join(f.cwd, 'observe-reserve.mjs')
    writeFileSync(reserves, '')
    writeFileSync(preload, [
      `import { appendFileSync } from 'node:fs';`,
      `import { Budget } from ${JSON.stringify(budgetModule)};`,
      `const original = Budget.prototype.reserve;`,
      `Budget.prototype.reserve = function(...args) {`,
      `  appendFileSync(${JSON.stringify(reserves)}, 'reserve\\n');`,
      `  return Reflect.apply(original, this, args);`,
      `};`,
      `appendFileSync(${JSON.stringify(armed)}, 'armed\\n');`,
    ].join('\n'))
    const r = runBoth(`重复进度键 collect ${name}`, [S('collect.ts'), '--resume', f.taskDir, ...extra], f.cwd, expect, costEnv(f.log, {
      NODE_OPTIONS: `--import ${JSON.stringify(fixtureImport(f.cwd))} ${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`,
    }))
    if (!r.ok) return undefined
    if (!fetchAttempts(armed).includes('armed')) { failed++; console.error(`  ✗ 重复进度键预留观测${SELFCHECK_FIXTURE_MARK}：预算预留观测未安装，${name}`); return undefined }
    return { f, r, before, same: dirs() === beforeDirs, reserves: fetchAttempts(reserves).length, attempts: fetchAttempts(f.log).length }
  }
  const collectLeaked: string[] = [], collectHidden: string[] = []
  for (const [id, from, dup, last, field, tokens] of dupCases) {
    const lastOnly = dupCollect(`${id}-control`, from, last, [], { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
    if (!lastOnly) continue
    if (lastOnly.reserves === 0 || lastOnly.attempts === 0) { failed++
      console.error(`  ✗ 重复进度键 collect 阳性对照${SELFCHECK_FIXTURE_MARK}：${id} 只留最后一处时没有照常预留并请求，exit=${lastOnly.r.status}，reserves=${lastOnly.reserves}，attempts=${lastOnly.attempts}，stderr=${stderrTail(lastOnly.r.stderr)}`); continue }
    for (const change of [false, true]) {
      const got = dupCollect(`${id}-${change ? 'budget' : 'resume'}`, from, dup, change ? ['--budget', '2'] : [], { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
      if (!got) continue
      const { f, r, before, same, reserves, attempts } = got
      const at = `${id}/${change ? '--budget 2' : '--resume'}：exit=${r.status}，fileSame=${fileText(f.task) === before}，目录原样=${same}，reserves=${reserves}，attempts=${attempts}，stderr=${stderrTail(r.stderr)}`
      if (r.status !== 2 || fileText(f.task) !== before || !same || reserves !== 0 || attempts !== 0) collectLeaked.push(at)
      if (r.status !== 2 || !dupListed(r.stderr, f, field, tokens)) collectHidden.push(at)
      collectDup++
    }
  }
  if (collectDup > 0) named('重复进度键：collect 续跑与 --budget 改额见进度键写了不止一次，在预留与请求前退出2，task.json、任务目录与记忆原字节不变', !collectLeaked.length, collectLeaked.join('；'))
  if (collectDup > 0) named('重复进度键：collect 拒绝时 stderr 写出 task.json 路径、重复的字段，并按文件先后写出每一处原文，不只最后一处', !collectHidden.length, collectHidden.join('；'))
})

group('resume-progress-dup-render', ['resume-progress-render-control'], () => {
  // render：上面那条阳性对照（同样的哨兵与记忆、进度合规以 0 生成 kol.csv）成立才跑；每个用例另跑一份只留最后一处的对照
  const renderLeaked: string[] = [], renderHidden: string[] = []
  for (const [id, from, dup, last, field, tokens] of renderControlOk ? dupCases : []) {
    const fixture = (name: string, to: string) => {
      const f = costFixture(`render-dup-progress-${name}`, knownCosts(1_000_000, []), {}, [costPerson()])
      const text = fileText(f.task)
      if (!text.includes(from)) return undefined
      writeFileSync(f.task, text.replace(from, to)); seed(f); return f
    }
    const lastOnly = fixture(`${id}-control`, last), f = fixture(id, dup)
    if (!lastOnly || !f) { failed++; console.error(`  ✗ render 重复进度键测试输入${SELFCHECK_FIXTURE_MARK}：${id} 的夹具里找不到 ${from}`); continue }
    const plain = runBoth(`render 重复进度键阳性对照 ${id}`, [S('render.ts'), '--dir', lastOnly.taskDir], lastOnly.cwd,
      { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(lastOnly.log, { TIKHUB_API_KEY: undefined }))
    if (!plain.ok) continue
    if (plain.status !== 0 || !existsSync(join(lastOnly.taskDir, 'kol.csv'))) { failed++
      console.error(`  ✗ render 重复进度键阳性对照${SELFCHECK_FIXTURE_MARK}：${id} 只留最后一处时没有以 0 结束并生成 kol.csv，exit=${plain.status}，stderr=${stderrTail(plain.stderr)}`); continue }
    const before = [snapshot(f.taskDir), snapshot(join(f.cwd, 'memory'))]
    const r = runBoth(`render 重复进度键 ${id}`, [S('render.ts'), '--dir', f.taskDir], f.cwd,
      { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, costEnv(f.log, { TIKHUB_API_KEY: undefined }))
    if (!r.ok) continue
    const same = snapshot(f.taskDir) === before[0] && snapshot(join(f.cwd, 'memory')) === before[1]
    const created = ['kol.csv', 'kol.xlsx'].filter(name => existsSync(join(f.taskDir, name)))
    const at = `${id}：exit=${r.status}，目录原样=${same}，新建=${JSON.stringify(created)}，stderr=${stderrTail(r.stderr)}`
    if (r.status !== 2 || !same || created.length) renderLeaked.push(at)
    if (r.status !== 2 || !dupListed(r.stderr, f, field, tokens)) renderHidden.push(at)
    renderDup++
  }
  if (renderDup > 0) named('重复进度键：render 见进度键写了不止一次，在任何写入前退出2，任务目录与记忆原字节不变，原本没有的交付物不被创建', !renderLeaked.length, renderLeaked.join('；'))
  if (renderDup > 0) named('重复进度键：render 拒绝时 stderr 写出 task.json 路径、重复的字段，并按文件先后写出每一处原文，不只最后一处', !renderHidden.length, renderHidden.join('；'))
})

group('resume-progress-dup-enrich', [], () => {
  // D19.m：enrich（普通与 --budget 改额）见进度键写了不止一次（D19.k）时，在改额、预留、请求与任何写入之前以 2 拒绝（ADR-141）。
  // 期望只来自判据原文与上面 dupCases 写进夹具的字面值：前几处 1e400、7.25e1、"zz-mid" 读入后不留痕迹，stderr 里按先后找得到它们
  // 才是「每一处的原文」。阳性对照是同一份夹具、同一种模式只留最后一处：enrich 照常预留、请求并写回 task.json（观测确实接上、
  // 目录与 task.json 确实会变），拒绝只能是因为重复。夹具里放一个待补的创作者，否则 enrich 本来就零预留零请求。
  // 夹具目录名（也是任务的 product）只带序号：不含 found、pages 这些字段名，路径或产品名不能替字段作证
  const enrichDup = (name: string, edits: [string, string][], over: Record<string, unknown>, extra: string[],
    expect: { status: number; soft: number[] }) => {
    const f = costFixture(`enrich-dup-${name}`, knownCosts(1_000_000, []), over, [costPerson()])
    const text = fileText(f.task)
    if (!edits.every(([from]) => text.includes(from))) {
      failed++; console.error(`  ✗ enrich 重复进度键测试输入${SELFCHECK_FIXTURE_MARK}：${name} 的夹具里找不到 ${edits.map(([from]) => from).join('、')}`); return undefined }
    writeFileSync(f.task, edits.reduce((t, [from, to]) => t.replace(from, to), text))
    seed(f)
    const dirs = () => `${snapshot(f.taskDir)}|${snapshot(join(f.cwd, 'memory'))}`
    const before = fileText(f.task), beforeDirs = dirs()
    const reserves = join(f.cwd, 'reserves.txt'), armed = join(f.cwd, 'armed.txt'), preload = join(f.cwd, 'observe-reserve.mjs')
    writeFileSync(reserves, '')
    writeFileSync(preload, [
      `import { appendFileSync } from 'node:fs';`,
      `import { Budget } from ${JSON.stringify(budgetModule)};`,
      `const original = Budget.prototype.reserve;`,
      `Budget.prototype.reserve = function(...args) {`,
      `  appendFileSync(${JSON.stringify(reserves)}, 'reserve\\n');`,
      `  return Reflect.apply(original, this, args);`,
      `};`,
      `appendFileSync(${JSON.stringify(armed)}, 'armed\\n');`,
    ].join('\n'))
    const r = runBoth(`重复进度键 enrich ${name}`, [S('enrich.ts'), '--dir', f.taskDir, ...extra], f.cwd, expect, costEnv(f.log, {
      NODE_OPTIONS: `--import ${JSON.stringify(fixtureImport(f.cwd))} ${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`,
    }))
    if (!r.ok) return undefined
    if (!fetchAttempts(armed).includes('armed')) { failed++; console.error(`  ✗ enrich 重复进度键预留观测${SELFCHECK_FIXTURE_MARK}：预算预留观测未安装，${name}`); return undefined }
    const after = fileText(f.task)
    return { f, r, before, after, same: dirs() === beforeDirs, reserves: fetchAttempts(reserves).length,
      attempts: fetchAttempts(f.log).length, refreshed: jsonFile(f.task)?.updated_at !== '2026-01-01T00:00:00.000Z' }
  }
  const enrichModes = [['plain', []], ['budget', ['--budget', '2']]] as const
  const enrichLeaked: string[] = [], enrichHidden: string[] = []
  let enrichDupRan = 0
  for (const [i, [id, from, dup, last, field, tokens]] of dupCases.entries()) for (const [mode, extra] of enrichModes) {
    const lastOnly = enrichDup(`k${i}-${mode}-control`, [[from, last]], {}, [...extra], { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
    if (!lastOnly) continue
    if (lastOnly.r.status !== 0 || lastOnly.reserves === 0 || lastOnly.attempts === 0 || lastOnly.after === lastOnly.before || !lastOnly.refreshed) { failed++
      console.error(`  ✗ enrich 重复进度键阳性对照${SELFCHECK_FIXTURE_MARK}：${id}/${mode} 只留最后一处时没有照常预留、请求并写回 task.json，exit=${lastOnly.r.status}，reserves=${lastOnly.reserves}，attempts=${lastOnly.attempts}，写回=${lastOnly.after !== lastOnly.before}，stderr=${stderrTail(lastOnly.r.stderr)}`); continue }
    const got = enrichDup(`k${i}-${mode}`, [[from, dup]], {}, [...extra], { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
    if (!got) continue
    const { f, r, before, after, same, reserves, attempts } = got
    const at = `${id}/${mode}：exit=${r.status}，fileSame=${after === before}，目录原样=${same}，reserves=${reserves}，attempts=${attempts}，stderr=${stderrTail(r.stderr)}`
    if (r.status !== 2 || after !== before || !same || reserves !== 0 || attempts !== 0) enrichLeaked.push(at)
    if (r.status !== 2 || !dupListed(r.stderr, f, field, tokens)) enrichHidden.push(at)
    enrichDupRan++
  }
  if (enrichDupRan > 0) named('重复进度键：enrich 与 --budget 改额见进度键写了不止一次，在改额、预留与请求前退出2，task.json、任务目录与记忆原字节不变', !enrichLeaked.length, enrichLeaked.join('；'))
  if (enrichDupRan > 0) named('重复进度键：enrich 拒绝时 stderr 写出 task.json 路径、重复的字段，并按文件先后写出每一处原文，不只最后一处', !enrichHidden.length, enrichHidden.join('；'))

  // 「与任务列表、品牌输入的问题同时存在时都写出」：同一份夹具另把任务列表（D16）与品牌输入（D20.a 的 version 空白）写坏。
  // 这里退出 2 本来就由另两类问题满足，所以只断言三类问题都写出；任务问题按 D16 的写法认字段名与 JSON 原值
  const mixedLost: string[] = []
  let enrichMixedRan = 0
  const [mixedId, mixedFrom, mixedDup, , mixedField, mixedTokens] = dupCases[0]
  for (const [mode, extra] of enrichModes) {
    const got = enrichDup(`mixed-${mode}`, [[mixedFrom, mixedDup]], {
      tasks: [{ keyword: ' ', dimension: 'Category', platform: 'TikTok' }],
      brand_calibration: { version: ' ', target_creator_types: [], tone_aesthetic: [], natural_scenarios: [], negative_signals: [], sources: [] },
    }, [...extra], { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
    if (!got) continue
    const { f, r } = got
    const message = r.stderr.replaceAll(f.task, '[任务文件]').replaceAll(f.cwd, '[目录]')
    const taskSaid = ['dimension', 'platform', JSON.stringify('Category'), JSON.stringify('TikTok')].every(s => message.includes(s))
    const brandSaid = message.split('\n').some(line => /brand_calibration.*\bversion\b/.test(line))
    const dupSaid = dupListed(r.stderr, f, mixedField, mixedTokens)
    if (r.status !== 2 || !taskSaid || !brandSaid || !dupSaid) mixedLost.push(`${mixedId}/${mode}：exit=${r.status}，任务列表=${taskSaid}，品牌输入=${brandSaid}，重复键=${dupSaid}，stderr=${stderrTail(r.stderr)}`)
    enrichMixedRan++
  }
  if (enrichMixedRan > 0) named('重复进度键：enrich 见进度键重复且任务列表与品牌输入也不合规时退出2，stderr 三类问题都写出，重复键按文件先后写出每一处原文', !mixedLost.length, mixedLost.join('；'))

  // D19.m 末句：enrich 只判重复、不按 D19.a–b 判进度的值。没有重复而溢出的 found 照常预留、请求、以 0 结束，并照 D19.g 原文写回
  const alone = enrichDup('alone', [['"found":{"0":3}', '"found":{"0":1e400}']], {}, [], { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
  if (alone) {
    const saved = rootToken(alone.after, '0', ['found']) ?? '缺席'
    named('重复进度键：enrich 不因此判进度的值，没有重复的坏进度（found 溢出）照常预留、请求并以0结束，写回后原文逐字不变',
      alone.r.status === 0 && alone.reserves > 0 && alone.attempts > 0 && alone.refreshed && saved === '1e400',
      `exit=${alone.r.status}，reserves=${alone.reserves}，attempts=${alone.attempts}，updated_at 刷新=${alone.refreshed}，写回后 found[0]=${saved}，stderr=${stderrTail(alone.r.stderr)}`)
  }

  // D19.k 说的是表里「同一个键」，不只是任务索引（main 审计 2026-10-12 第 3 条）：enrich 不判进度的值，表里写了两次的 "zq"
  // 只有 D19.k 拦着。阳性对照是同一份只留最后一处：enrich 照常预留、请求并写回（上一条断言里不判值的那一半）；
  // 前一处 6.25e1 读入后不留痕迹，stderr 里找得到它才是「每一处的原文」。只跑普通模式：改额那一支走同一个判定，上面已各跑过
  const nonIndexFrom = '"found":{"0":3}'
  const nonIndexControl = enrichDup('k9-control', [[nonIndexFrom, '"found":{"0":3,"zq":5}']], {}, [], { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
  let nonIndexRan = false
  if (nonIndexControl && (nonIndexControl.r.status !== 0 || nonIndexControl.reserves === 0 || nonIndexControl.attempts === 0 || nonIndexControl.after === nonIndexControl.before)) { failed++
    console.error(`  ✗ enrich 重复进度键阳性对照${SELFCHECK_FIXTURE_MARK}：表里非任务索引的键只留最后一处时没有照常预留、请求并写回 task.json，exit=${nonIndexControl.r.status}，reserves=${nonIndexControl.reserves}，attempts=${nonIndexControl.attempts}，stderr=${stderrTail(nonIndexControl.r.stderr)}`) }
  else if (nonIndexControl) {
    const got = enrichDup('k9', [[nonIndexFrom, '"found":{"0":3,"zq":6.25e1,"zq":5}']], {}, [], { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
    if (got) {
      const { f, r, before, after, same, reserves, attempts } = got
      named('重复进度键：enrich 见表里不是任务索引的键写了不止一次同样在预留与请求前退出2，task.json 与任务目录原字节不变，stderr 按文件先后写出每一处原文',
        r.status === 2 && after === before && same && reserves === 0 && attempts === 0 && dupListed(r.stderr, f, 'zq', ['6.25e1', '5']),
        `exit=${r.status}，fileSame=${after === before}，目录原样=${same}，reserves=${reserves}，attempts=${attempts}，stderr=${stderrTail(r.stderr)}`)
      nonIndexRan = true
    }
  }
  if (enrichDupRan === dupCases.length * enrichModes.length && enrichMixedRan === enrichModes.length && alone && nonIndexRan) criterion('D19.m')
})

// D19.n：`calibration version` 读入的 task.json 有 D19.k 的重复、而按 D20.q 要写盘时以 2 拒绝、不写盘；不合 D20.a 时两类问题都写出；
// 缺席（D20.m）与 version 已一致（D20.r）不写盘，有重复也照旧以 0 结束。期望只来自判据原文与夹具字面值。
// 要写盘的阳性对照：同一份夹具只留最后一处、version 是手写标签，照常以 0 写入（文件身份或修改时间确实变了）—— 「不写盘」可分辨。
// 已一致的版本按 D20.f 独立算：五组都是空数组的最小校准，除 version 外的内容按码点排好键、无空白，手写成下面这一串
const { createHash } = createRequire(import.meta.url)('node:crypto') as { createHash: (algorithm: string) =>
  { update: (data: string, encoding: 'utf8') => { digest: (encoding: 'hex') => string } } }
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const calContent = { target_creator_types: [], tone_aesthetic: [], natural_scenarios: [], negative_signals: [], sources: [] }
const calCanonical = '{"natural_scenarios":[],"negative_signals":[],"sources":[],"target_creator_types":[],"tone_aesthetic":[]}'
const calSame = `sha256:${sha256(calCanonical)}`
// task.json 修改时间拨回过去：同字节就地重写也看得出（同 calibration-version-entry 组）
const calStamp = (file: string) => { try { const s = statSync(file); return `${s.dev}:${s.ino}:${s.mtimeMs}` } catch { return 'missing' } }
const calDup = (name: string, from: string, to: string, calibration: Record<string, unknown> | undefined, expect: { status: number; soft: number[] }) => {
  const f = costFixture(`calver-dup-${name}`, knownCosts(1_000_000, []), calibration === undefined ? {} : { brand_calibration: calibration })
  const text = fileText(f.task)
  if (!text.includes(from) || (calibration === undefined && text.includes('"brand_calibration"'))) {
    failed++; console.error(`  ✗ calibration version 重复进度键测试输入${SELFCHECK_FIXTURE_MARK}：${name} 的夹具里找不到 ${from}`); return undefined }
  writeFileSync(f.task, text.replace(from, to))
  utimesSync(f.task, new Date('2001-01-01'), new Date('2001-01-01'))
  const before = fileText(f.task), stamp = calStamp(f.task)
  const r = runBoth(`重复进度键 calibration version ${name}`, [S('calibration.ts'), 'version', '--dir', f.taskDir], f.cwd, expect,
    costEnv(f.log, { TIKHUB_API_KEY: undefined }))
  if (!r.ok) return undefined
  return { f, r, kept: fileText(f.task) === before && calStamp(f.task) === stamp, out: summaryOf(r.stdout) }
}

group('resume-progress-dup-calibration', [], () => {
  // calDup 依赖的 calSame 由这条 oracle 证（手写规范化串与 SHA256 手推向量）；用到它的 task-json-duplicate-keys-calibration 组另抄一份
  if (sha256('abc') !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    || JSON.stringify(Object.fromEntries(Object.entries(calContent).sort(([a], [b]) => a < b ? -1 : 1))) !== calCanonical) {
    failed++; console.error(`  ✗ calibration version 重复进度键内容哈希 oracle${SELFCHECK_FIXTURE_MARK}：手写规范化串或 SHA256 与手推向量不符`); return
  }
  const calWrote: string[] = [], calHidden: string[] = [], calMixed: string[] = [], calAbsent: string[] = [], calUnchanged: string[] = []
  let calRan = 0
  for (const [i, [id, from, dup, last, field, tokens]] of dupCases.entries()) {
    const manualCal = { version: 'kept-v1', ...calContent }
    const control = calDup(`k${i}-control`, from, last, manualCal, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
    if (!control) continue
    if (control.r.status !== 0 || control.out?.status !== 'written' || control.kept || jsonFile(control.f.task)?.updated_at === '2026-01-01T00:00:00.000Z') { failed++
      console.error(`  ✗ calibration version 重复进度键阳性对照${SELFCHECK_FIXTURE_MARK}：${id} 只留最后一处时没有以 0 写入，exit=${control.r.status}，stdout=${JSON.stringify(control.r.stdout)}，stderr=${stderrTail(control.r.stderr)}`); continue }
    // 已一致的对照：同一份只留最后一处、version 是上面独立算出的值，以 0 报 unchanged —— oracle 与被测命令对得上
    const sameControl = calDup(`k${i}-same-control`, from, last, { version: calSame, ...calContent }, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
    if (!sameControl) continue
    if (sameControl.r.status !== 0 || sameControl.out?.status !== 'unchanged' || !sameControl.kept) { failed++
      console.error(`  ✗ calibration version 重复进度键已一致对照${SELFCHECK_FIXTURE_MARK}：${id} 只留最后一处、version=${calSame} 时没有以 0 报 unchanged，exit=${sameControl.r.status}，stdout=${JSON.stringify(sameControl.r.stdout)}，stderr=${stderrTail(sameControl.r.stderr)}`); continue }
    const w = calDup(`k${i}-write`, from, dup, manualCal, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
    const m = calDup(`k${i}-invalid`, from, dup, { ...manualCal, tone_aesthetic: [7] }, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
    const a = calDup(`k${i}-absent`, from, dup, undefined, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
    const u = calDup(`k${i}-same`, from, dup, { version: calSame, ...calContent }, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
    if (!w || !m || !a || !u) continue
    const said = (got: NonNullable<ReturnType<typeof calDup>>) => `exit=${got.r.status}，原样=${got.kept}，stdout=${JSON.stringify(got.r.stdout)}，stderr=${stderrTail(got.r.stderr)}`
    if (w.r.status !== 2 || !w.kept || w.r.stdout !== '') calWrote.push(`${id}：${said(w)}`)
    if (w.r.status !== 2 || !dupListed(w.r.stderr, w.f, field, tokens)) calHidden.push(`${id}：${said(w)}`)
    const mMessage = m.r.stderr.replaceAll(m.f.task, '[任务文件]').replaceAll(m.f.cwd, '[目录]')
    if (m.r.status !== 2 || !m.kept || m.r.stdout !== '' || !mMessage.includes('tone_aesthetic') || !dupListed(m.r.stderr, m.f, field, tokens))
      calMixed.push(`${id}：tone_aesthetic=${mMessage.includes('tone_aesthetic')}，重复键=${dupListed(m.r.stderr, m.f, field, tokens)}，${said(m)}`)
    if (a.r.status !== 0 || a.out?.status !== 'absent' || !a.kept) calAbsent.push(`${id}：${said(a)}`)
    if (u.r.status !== 0 || u.out?.status !== 'unchanged' || u.out?.version !== calSame || !u.kept) calUnchanged.push(`${id}：${said(u)}`)
    calRan++
  }
  if (calRan > 0) {
    named('重复进度键：calibration version 要写盘而进度键写了不止一次时退出2、不写盘，task.json 原字节、文件身份与修改时间不变，stdout 为空', !calWrote.length, calWrote.join('；'))
    named('重复进度键：calibration version 拒绝时 stderr 写出 task.json 路径、重复的字段，并按文件先后写出每一处原文，不只最后一处', !calHidden.length, calHidden.join('；'))
    named('重复进度键：calibration version 的 brand_calibration 同时不合 D20.a 时退出2、不写盘、stdout 为空，stderr 两类问题都写出', !calMixed.length, calMixed.join('；'))
    named('重复进度键：calibration version 的 brand_calibration 缺席时有重复也以0报 absent，不写盘，task.json 原字节、文件身份与修改时间不变', !calAbsent.length, calAbsent.join('；'))
    named('重复进度键：calibration version 的 version 已一致时有重复也以0报 unchanged，不写盘，task.json 原字节、文件身份与修改时间不变', !calUnchanged.length, calUnchanged.join('；'))
  }
  if (calRan === dupCases.length) criterion('D19.n')
})

// ---- D27.b、D27.c、D27.e 与 D27 × P3（ADR-142）：task.json 任一层写重复的键 ----
// 期望只来自 D27.a–c、D27.e、D27 × P3 原文与写进夹具的字面值，没有读 collect.ts、enrich.ts、render.ts、calibration.ts 与判据的函数体。
// 夹具是 costFixture 那一份合法任务，把某一处改写成写重复：前几处是夹具里独有的写法，最后一处就是原来那一处（found-deep 另给只留最后一处的写法）。
// 前几处读入后不留痕迹，stderr 里按先后找得到它们才是「每一处」；位置照 D27.a 写成根上的键名往下接 ["键"] 与 [下标]。
// 每种模式、每份只留最后一处的文本先跑一份阳性对照（文本相同的对照只跑一次）：collect、enrich 照常预留并请求，render 照常导出 kol.csv，
// calibration version 照常写入 —— 观测确实接上、拒绝只能是因为重复；对照不成立记夹具失败，不让一份废夹具冒充拒绝
// [名, 夹具里的合法原文, 改成的重复写法, 只留最后一处的写法, 位置, 按文件先后被丢掉的前几处原文]
type D27Case = [string, string, string, string, string, string[]]
const d27Cases: D27Case[] = [
  ['tasks-root', '"tasks":[', '"tasks":"zq-first-list","tasks":[', '"tasks":[', 'tasks', ['zq-first-list']],
  ['task-keyword', '"keyword":"local"', '"keyword":"zq\\u002dold","keyword":"local"', '"keyword":"local"', 'tasks[0]["keyword"]', ['zq\\u002dold']],
  // D27 × P3：请求计数、根预算与费用账上限写重复
  ['requests', '"requests":0', '"requests":7.5e1,"requests":"zz-mid","requests":0', '"requests":0', 'requests', ['7.5e1', 'zz-mid']],
  ['budget-root', '"budget_usd":1,', '"budget_usd":9.5e1,"budget_usd":1,', '"budget_usd":1,', 'budget_usd', ['9.5e1']],
  ['ledger-limit', '"limit_micro_usd":1000000', '"limit_micro_usd":9.5e2,"limit_micro_usd":1000000', '"limit_micro_usd":1000000',
    'cost_ledger["limit_micro_usd"]', ['9.5e2']],
]
const d27P3 = new Set(['requests', 'budget-root', 'ledger-limit'])
// 进度值里更深一层（不是 D19.k 那几处）。collect 与 render 按 D19.b 本来就拒绝对象形的进度值，只留最后一处也成立不了阳性对照，
// 所以只给不判进度值的 enrich（D19.m 末句）与 calibration version
const d27Deep: D27Case = ['found-deep', '"found":{"0":3}', '"found":{"0":{"zq":7.25e0,"zq":3}}', '"found":{"0":{"zq":3}}', 'found["0"]["zq"]', ['7.25e0']]
type D27Entry = 'collect' | 'enrich' | 'render'
// d27Run 起的夹具目录按组分开：每组拿自己的前缀与计数（ADR-144）。costFixture 撞名会静默复用目录，残留的 armed.txt 会让预留观测像是装上了
const d27Runner = (prefix: string) => {
  // 起一次入口：collect 的 done 为空（进度合规时一定会去搜）；enrich 与 render 放一个待补的创作者，再放哨兵与记忆（同上面 render 一段的 seed）。
  // 预留仍包装同树 Budget.reserve，完整环境交给既有受控观察器接线；任务与记忆整棵比，原本没有的交付物另看有没有被创建
  let d27Made = 0
  const d27Run = (entry: D27Entry, edits: [string, string][], extra: readonly string[], expect: { status: number; soft: number[] },
    over: Record<string, unknown> = {}) => {
    const name = `d27-${prefix}${entry}-${++d27Made}`
    const f = costFixture(name, knownCosts(1_000_000, []), { ...(entry === 'collect' ? { done: [] } : {}), ...over }, entry === 'collect' ? [] : [costPerson()])
    const text = fileText(f.task)
    if (!edits.every(([from]) => text.includes(from))) {
      failed++; console.error(`  ✗ 写重复的键测试输入${SELFCHECK_FIXTURE_MARK}：${name} 的夹具里找不到 ${edits.map(([from]) => from).join('、')}`); return undefined }
    writeFileSync(f.task, edits.reduce((t, [from, to]) => t.replace(from, to), text))
    if (entry !== 'collect') seed(f)
    const dirs = () => `${snapshot(f.taskDir)}|${snapshot(join(f.cwd, 'memory'))}`
    const before = fileText(f.task), beforeDirs = dirs()
    const reserves = join(f.cwd, 'reserves.txt'), armed = join(f.cwd, 'armed.txt'), preload = join(f.cwd, 'observe-reserve.mjs')
    writeFileSync(reserves, '')
    writeFileSync(preload, [
      `import { appendFileSync } from 'node:fs';`,
      `import { Budget } from ${JSON.stringify(budgetModule)};`,
      `const original = Budget.prototype.reserve;`,
      `Budget.prototype.reserve = function(...args) {`,
      `  appendFileSync(process.env.BRAND_VERSION_RESERVE_LOG, 'reserve\\n');`,
      `  return Reflect.apply(original, this, args);`,
      `};`,
      `appendFileSync(process.env.BRAND_VERSION_ARMED_LOG, 'armed\\n');`,
    ].join('\n'))
    const args = entry === 'collect' ? [S('collect.ts'), '--resume', f.taskDir] : [S(entry === 'enrich' ? 'enrich.ts' : 'render.ts'), '--dir', f.taskDir]
    const observerEnv = brandObserverEnv(args[0]!, f.cwd, { ...env, ...costEnv(f.log, {
      ...(entry === 'render' ? { TIKHUB_API_KEY: undefined } : {}),
      BRAND_VERSION_RESERVE_LOG: reserves, BRAND_VERSION_ARMED_LOG: armed,
    }) }, preload)
    const r = runBoth(`写重复的键 ${name}`, [...args, ...extra], f.cwd, expect, observerEnv)
    if (!r.ok) return undefined
    if (!fetchAttempts(armed).includes('armed')) { failed++; console.error(`  ✗ 写重复的键预留观测${SELFCHECK_FIXTURE_MARK}：预算预留观测未安装，${name}`); return undefined }
    const after = fileText(f.task)
    return { f, r, before, after, same: dirs() === beforeDirs, reserves: fetchAttempts(reserves).length, attempts: fetchAttempts(f.log).length,
      refreshed: jsonFile(f.task)?.updated_at !== '2026-01-01T00:00:00.000Z', created: ['kol.csv', 'kol.xlsx'].filter(n => existsSync(join(f.taskDir, n))) }
  }
  return d27Run
}
type D27Got = NonNullable<ReturnType<ReturnType<typeof d27Runner>>>
// 阳性对照照常进行：collect 预留并请求；enrich 预留、请求并写回 task.json；render 以 0 生成 kol.csv
const d27Normal = (entry: D27Entry, got: D27Got) => got.r.status === 0 && (entry === 'render' ? got.created.includes('kol.csv')
  : got.reserves > 0 && got.attempts > 0 && (entry === 'collect' || (got.after !== got.before && got.refreshed)))
const d27Said = (got: D27Got) => `exit=${got.r.status}，fileSame=${got.after === got.before}，目录原样=${got.same}，reserves=${got.reserves}，`
  + `attempts=${got.attempts}，新建=${JSON.stringify(got.created)}，stderr=${stderrTail(got.r.stderr)}`
const d27Modes: [string, D27Entry, string[]][] = [
  ['collect --resume', 'collect', []], ['collect --resume --budget 2', 'collect', ['--budget', '2']],
  ['enrich', 'enrich', []], ['enrich --budget 2', 'enrich', ['--budget', '2']], ['render', 'render', []],
]

group('task-json-duplicate-keys-entries', [], () => {
  const d27Run = d27Runner('')
  const d27Controls = new Map<string, boolean>()
  const d27Leaked: Record<D27Entry, string[]> = { collect: [], enrich: [], render: [] }
  const d27Hidden: Record<D27Entry, string[]> = { collect: [], enrich: [], render: [] }
  const d27RanBy: Record<D27Entry, number> = { collect: 0, enrich: 0, render: 0 }
  const d27Spent: string[] = []
  let d27Planned = 0, d27Ran = 0, d27P3Ran = 0
  for (const [mode, entry, extra] of d27Modes) for (const [id, from, dup, last, at, tokens] of entry === 'enrich' ? [...d27Cases, d27Deep] : d27Cases) {
    d27Planned++
    // 只留最后一处就是夹具原样（from 与 last 相同）的几个用例共用一份对照：文本一样，对照只跑一次
    const key = `${mode}|${from === last ? '' : `${from}→${last}`}`
    if (!d27Controls.has(key)) {
      const control = d27Run(entry, [[from, last]], extra, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
      const fine = control !== undefined && d27Normal(entry, control)
      if (control !== undefined && !fine) { failed++
        console.error(`  ✗ 写重复的键阳性对照${SELFCHECK_FIXTURE_MARK}：${mode} 只留最后一处（${id}）时没有照常${entry === 'render' ? '以 0 生成 kol.csv' : '预留并请求'}，${d27Said(control)}`) }
      d27Controls.set(key, fine)
    }
    if (!d27Controls.get(key)) continue
    const got = d27Run(entry, [[from, dup]], extra, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
    if (!got) continue
    const at2 = `${mode}/${id}：${d27Said(got)}`
    const held = got.r.status === 2 && got.after === got.before && got.same && got.reserves === 0 && got.attempts === 0 && got.created.length === 0
    if (!held) d27Leaked[entry].push(at2)
    if (d27P3.has(id) && entry !== 'render') { d27P3Ran++; if (!held) d27Spent.push(at2) }
    if (got.r.status !== 2 || !dupListed(got.r.stderr, got.f, at, tokens)) d27Hidden[entry].push(at2)
    d27RanBy[entry]++; d27Ran++
  }
  if (d27RanBy.collect > 0) named('写重复的键：collect 续跑与 --budget 改额见 task.json 任一层写重复的键，在改额、预留与请求前退出2，task.json、任务目录与记忆原字节不变', !d27Leaked.collect.length, d27Leaked.collect.join('；'))
  if (d27RanBy.collect > 0) named('写重复的键：collect 拒绝时 stderr 写出 task.json 路径与键的位置，并按文件先后写出每一处被丢掉的原文', !d27Hidden.collect.length, d27Hidden.collect.join('；'))
  if (d27RanBy.enrich > 0) named('写重复的键：enrich 与 --budget 改额见 task.json 任一层写重复的键（含进度值里更深一层），在改额、预留与请求前退出2，task.json、任务目录与记忆原字节不变', !d27Leaked.enrich.length, d27Leaked.enrich.join('；'))
  if (d27RanBy.enrich > 0) named('写重复的键：enrich 拒绝时 stderr 写出 task.json 路径与键的位置，并按文件先后写出每一处被丢掉的原文', !d27Hidden.enrich.length, d27Hidden.enrich.join('；'))
  if (d27RanBy.render > 0) named('写重复的键：render 见 task.json 任一层写重复的键，在任何写入前退出2，任务目录与记忆原字节不变，原本没有的交付物不被创建', !d27Leaked.render.length, d27Leaked.render.join('；'))
  if (d27RanBy.render > 0) named('写重复的键：render 拒绝时 stderr 写出 task.json 路径与键的位置，并按文件先后写出每一处被丢掉的原文', !d27Hidden.render.length, d27Hidden.render.join('；'))
  if (d27P3Ran > 0) named('写重复的键：requests、cost_ledger、budget_usd 写重复时 collect 与 enrich（含改额）不按最后一处花钱 —— 零改额、零预留、零请求', !d27Spent.length, d27Spent.join('；'))
  d27MainDone = d27Ran === d27Planned
})

group('task-json-duplicate-keys-mixed', ['task-json-duplicate-keys-entries'], () => {
  const d27Run = d27Runner('mixed-')
  // 指向 task-json-duplicate-keys-entries 的边不为读它的结果：下面的判定含零预留、零请求，以主循环里各入口的阳性对照先跑过为前提（ADR-131；ADR-144 复核发现 2）
  // 「与同文件的任务列表问题一起」（D27.b、ADR-142 第一节第 3 条）：tasks 写了两次、最后那份任务列表不合规 —— 任务列表按最后那份判，
  // 两类问题在同一次拒绝里都写出，不让用户先照最后那份改完任务、再撞上写重复。退出 2 本来就由任务列表的问题满足，所以要的是两类都写出；
  // 任务问题按 D16 的写法认字段名与 JSON 原值
  const d27Mixed: string[] = []
  for (const [mode, entry] of [['collect --resume', 'collect'], ['enrich', 'enrich'], ['render', 'render']] as const) {
    const got = d27Run(entry, [['"tasks":[', '"tasks":"zq-first-list","tasks":[']], [], { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] },
      { tasks: [{ keyword: 'local', dimension: 'Category', platform: 'TikTok' }] })
    if (!got) continue
    const message = got.r.stderr.replaceAll(got.f.task, '[任务文件]').replaceAll(got.f.cwd, '[目录]')
    const taskSaid = ['dimension', 'platform', JSON.stringify('Category'), JSON.stringify('TikTok')].every(s => message.includes(s))
    const dupSaid = dupListed(got.r.stderr, got.f, 'tasks', ['zq-first-list'])
    if (got.r.status !== 2 || !taskSaid || !dupSaid || got.after !== got.before || !got.same || got.reserves !== 0 || got.attempts !== 0)
      d27Mixed.push(`${mode}：任务列表=${taskSaid}，重复键=${dupSaid}，${d27Said(got)}`)
    d27MixedRan++
  }
  if (d27MixedRan > 0) named('写重复的键：tasks 写了两次且最后那份任务列表不合规时，collect、enrich 与 render 退出2，stderr 任务列表问题与 tasks 的每一处都写出', !d27Mixed.length, d27Mixed.join('；'))
})

group('task-json-duplicate-keys-twice', [], () => {
  const d27Run = d27Runner('twice-')
  // D19.k 那几处照 D19.l、D19.m 报，不重复报（D27.b 末句）：同一份里进度键 found 的 "0" 与 requests 都写了重复。
  // 三个入口两处都写出、各只列一遍 —— 去掉路径的 stderr 里 7.5e1 与 1e400 各恰好一次。collect 与 render 的进度那一道在任务列表那一道之后：
  // 任务列表有效时它照判，其余位置的重复不遮住它（复核发现 2）；坏进度值（D19.h、D19.i）同样不被遮住
  const d27Twice: string[] = []
  for (const [mode, entry] of [['collect --resume', 'collect'], ['enrich', 'enrich'], ['render', 'render']] as const) {
    const got = d27Run(entry, [['"found":{"0":3}', '"found":{"0":1e400,"0":3.000}'], ['"requests":0', '"requests":7.5e1,"requests":0']], [], { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
    if (!got) continue
    const message = got.r.stderr.replaceAll(got.f.task, '[任务文件]').replaceAll(got.f.cwd, '[目录]')
    const times = (token: string) => message.split(token).length - 1
    const fine = got.r.status === 2 && dupListed(got.r.stderr, got.f, 'requests', ['7.5e1']) && times('7.5e1') === 1 && times('1e400') === 1
      && dupListed(got.r.stderr, got.f, 'found', ['1e400', '3.000'])
    if (!fine) d27Twice.push(`${mode}：7.5e1 出现 ${times('7.5e1')} 次，1e400 出现 ${times('1e400')} 次，${d27Said(got)}`)
    d27BothRan++
    if (entry === 'enrich') continue // enrich 不判进度的值（D19.m 末句）
    const bad = d27Run(entry, [['"found":{"0":3}', '"found":{"0":-9.25e2}'], ['"requests":0', '"requests":7.5e1,"requests":0']], [], { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
    if (!bad) continue
    const badMessage = bad.r.stderr.replaceAll(bad.f.task, '[任务文件]').replaceAll(bad.f.cwd, '[目录]')
    if (bad.r.status !== 2 || !dupListed(bad.r.stderr, bad.f, 'requests', ['7.5e1']) || !badMessage.includes('-9.25e2'))
      d27Twice.push(`${mode} 坏进度：-9.25e2 写出=${badMessage.includes('-9.25e2')}，${d27Said(bad)}`)
  }
  if (d27BothRan > 0) named('写重复的键：进度键或坏进度与别处同时出问题时，三个入口都写出每一处，每一处只报一遍、不因两条判据报两遍', !d27Twice.length, d27Twice.join('；'))
})

group('task-json-duplicate-keys-same-names', [], () => {
  const d27Run = d27Runner('same-')
  // D27.e：不多拒 —— 两个一模一样的任务（不同对象里的同名键、数组里相同的元素）、费用账两项各有同名键、根上一个装着相同元素的数组，
  // collect 续跑与改额照常预留并请求，enrich 与改额照常预留、请求并写回，render 照常导出，calibration version 照常写入
  const d27SameNames = {
    tasks: [{ keyword: 'local', dimension: 'category', platform: 'tiktok' }, { keyword: 'local', dimension: 'category', platform: 'tiktok' }],
    notes: ['same', 'same', { k: 1 }, { k: 1 }], ...knownCosts(1_000_000, [costEntry(TT_SEARCH, 1000, 1), costEntry(TT_PROFILE, 1000, 1)]),
  }
  const d27Rejected: string[] = []
  let d27NormalRan = 0
  for (const [mode, entry, extra] of d27Modes) {
    const got = d27Run(entry, [], extra, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, d27SameNames)
    if (!got) continue
    if (!d27Normal(entry, got)) d27Rejected.push(`${mode}：${d27Said(got)}`)
    d27NormalRan++
  }
  const d27CalNormal = costFixture('d27-calibration-same-names', knownCosts(1_000_000, []), { ...d27SameNames, brand_calibration: { version: 'kept-v1', ...calContent } })
  const d27CalNormalRun = runBoth('写重复的键不多拒 calibration version', [S('calibration.ts'), 'version', '--dir', d27CalNormal.taskDir], d27CalNormal.cwd,
    { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(d27CalNormal.log, { TIKHUB_API_KEY: undefined }))
  if (d27CalNormalRun.ok) {
    if (d27CalNormalRun.status !== 0 || summaryOf(d27CalNormalRun.stdout)?.status !== 'written')
      d27Rejected.push(`calibration version：exit=${d27CalNormalRun.status}，stdout=${JSON.stringify(d27CalNormalRun.stdout)}，stderr=${stderrTail(d27CalNormalRun.stderr)}`)
    d27NormalRan++
  }
  if (d27NormalRan > 0) named('写重复的键不多拒：两个任务各有同名键、费用账两项各有同名键与数组里相同的元素不算重复，collect 续跑与改额、enrich 与改额、render、calibration version 照常进行', !d27Rejected.length, d27Rejected.join('；'))
  if (d27NormalRan === d27Modes.length + 1) criterion('D27.e')
})

group('task-json-duplicate-keys-calibration', [], () => {
  // calSame 的 oracle 照 dup-calibration 组再证一遍：--only 只点这一组时那一组不跑
  if (sha256('abc') !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    || JSON.stringify(Object.fromEntries(Object.entries(calContent).sort(([a], [b]) => a < b ? -1 : 1))) !== calCanonical) {
    failed++; console.error(`  ✗ calibration version 重复进度键内容哈希 oracle${SELFCHECK_FIXTURE_MARK}：手写规范化串或 SHA256 与手推向量不符`); return
  }
  // D27.c：calibration version 读入的 task.json 任一层写重复了键、而按 D20.q 要写盘时以 2 拒绝、不写盘，stdout 为空；brand_calibration 同时不合 D20.a
  // 时两类问题都写出；缺席（D20.m）与 version 已一致（D20.r）时不写盘，有重复也照旧以 0 结束。上面 D19.n 一段的 calDup、calContent、calSame 照用。
  // 每份只留最后一处的文本先跑两份对照：version 是手写标签时以 0 写入（文件确实变了），version 已一致时以 0 报 unchanged（oracle 与被测命令对得上）
  const d27CalCases: D27Case[] = [d27Cases[0], d27Cases[1], d27Cases[2], d27Deep,
    ['brand-inner', '"natural_scenarios":[]', '"natural_scenarios":"zq-first-scene","natural_scenarios":[]', '"natural_scenarios":[]',
      'brand_calibration["natural_scenarios"]', ['zq-first-scene']]]
  const d27CalControls = new Map<string, boolean>()
  const d27CalWrote: string[] = [], d27CalHidden: string[] = [], d27CalMixed: string[] = [], d27CalAbsent: string[] = [], d27CalUnchanged: string[] = []
  let d27CalRan = 0
  for (const [id, from, dup, last, at, tokens] of d27CalCases) {
    const manualCal = { version: 'kept-v1', ...calContent }, sameCal = { version: calSame, ...calContent }
    const key = from === last ? '' : `${from}→${last}`
    if (!d27CalControls.has(key)) {
      const control = calDup(`d27-${id}-control`, from, last, manualCal, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
      const same = control && calDup(`d27-${id}-same-control`, from, last, sameCal, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
      const fine = !!control && !!same && control.r.status === 0 && control.out?.status === 'written' && !control.kept
        && jsonFile(control.f.task)?.updated_at !== '2026-01-01T00:00:00.000Z' && same.r.status === 0 && same.out?.status === 'unchanged' && same.kept
      if (control && same && !fine) { failed++
        console.error(`  ✗ calibration version 写重复的键阳性对照${SELFCHECK_FIXTURE_MARK}：${id} 只留最后一处时没有以 0 写入、或 version 已一致时没有以 0 报 unchanged，`
          + `写入 exit=${control.r.status}、stdout=${JSON.stringify(control.r.stdout)}；已一致 exit=${same.r.status}、stdout=${JSON.stringify(same.r.stdout)}`) }
      d27CalControls.set(key, fine)
    }
    if (!d27CalControls.get(key)) continue
    const w = calDup(`d27-${id}-write`, from, dup, manualCal, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
    const m = calDup(`d27-${id}-invalid`, from, dup, { ...manualCal, tone_aesthetic: [7] }, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] })
    // 缺席时没有 brand_calibration，里面那一处写重复也就无从谈起：brand-inner 只跑 version 已一致的一半
    const a = id === 'brand-inner' ? null : calDup(`d27-${id}-absent`, from, dup, undefined, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
    const u = calDup(`d27-${id}-same`, from, dup, sameCal, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] })
    if (!w || !m || a === undefined || !u) continue
    const said = (got: NonNullable<ReturnType<typeof calDup>>) => `exit=${got.r.status}，原样=${got.kept}，stdout=${JSON.stringify(got.r.stdout)}，stderr=${stderrTail(got.r.stderr)}`
    if (w.r.status !== 2 || !w.kept || w.r.stdout !== '') d27CalWrote.push(`${id}：${said(w)}`)
    if (w.r.status !== 2 || !dupListed(w.r.stderr, w.f, at, tokens)) d27CalHidden.push(`${id}：${said(w)}`)
    const mMessage = m.r.stderr.replaceAll(m.f.task, '[任务文件]').replaceAll(m.f.cwd, '[目录]')
    if (m.r.status !== 2 || !m.kept || m.r.stdout !== '' || !mMessage.includes('tone_aesthetic') || !dupListed(m.r.stderr, m.f, at, tokens))
      d27CalMixed.push(`${id}：tone_aesthetic=${mMessage.includes('tone_aesthetic')}，重复键=${dupListed(m.r.stderr, m.f, at, tokens)}，${said(m)}`)
    if (a !== null && (a.r.status !== 0 || a.out?.status !== 'absent' || !a.kept)) d27CalAbsent.push(`${id}：${said(a)}`)
    if (u.r.status !== 0 || u.out?.status !== 'unchanged' || u.out?.version !== calSame || !u.kept) d27CalUnchanged.push(`${id}：${said(u)}`)
    d27CalRan++
  }
  if (d27CalRan > 0) {
    named('写重复的键：calibration version 要写盘而 task.json 任一层写重复了键时退出2、不写盘，task.json 原字节、文件身份与修改时间不变，stdout 为空', !d27CalWrote.length, d27CalWrote.join('；'))
    named('写重复的键：calibration version 拒绝时 stderr 写出 task.json 路径与键的位置，并按文件先后写出每一处被丢掉的原文', !d27CalHidden.length, d27CalHidden.join('；'))
    named('写重复的键：calibration version 的 brand_calibration 同时不合 D20.a 时退出2、不写盘、stdout 为空，stderr 两类问题都写出', !d27CalMixed.length, d27CalMixed.join('；'))
    named('写重复的键：calibration version 的 brand_calibration 缺席时任一层写重复了键也以0报 absent，不写盘，task.json 原字节、文件身份与修改时间不变', !d27CalAbsent.length, d27CalAbsent.join('；'))
    named('写重复的键：calibration version 的 version 已一致时任一层写重复了键也以0报 unchanged，不写盘，task.json 原字节、文件身份与修改时间不变', !d27CalUnchanged.length, d27CalUnchanged.join('；'))
  }
  if (d27CalRan === d27CalCases.length) criterion('D27.c')
})

// 旧组名：--only=resume-progress 照旧跑全部十五组；跨组的三条认领只在它们都跑完时在这里落下
group('resume-progress', [
  'resume-progress-collect-control', 'resume-progress-collect-bad', 'resume-progress-writeback', 'resume-progress-render-control',
  'resume-progress-render-reject', 'resume-progress-render-accept', 'resume-progress-dup-collect', 'resume-progress-dup-render',
  'resume-progress-dup-enrich', 'resume-progress-dup-calibration', 'task-json-duplicate-keys-entries', 'task-json-duplicate-keys-mixed',
  'task-json-duplicate-keys-twice', 'task-json-duplicate-keys-same-names', 'task-json-duplicate-keys-calibration',
], () => {
  if (writebackHeld && renderKeptLegal) criterion('D19.g')
  if (collectDup === dupCases.length * 2 && renderDup === dupCases.length) criterion('D19.l')
  if (d27MainDone && d27MixedRan === 3 && d27BothRan === 3) criterion('D27.b')
})

// ---- D15.j／D15.k／D6.w：IG 话题入口只由配置显式开启，校验在一切请求之前，probe 与 collect 同一处分派 ----
// Add imports.ts.txt's unique aliases. Public helpers are supplied by selfcheck.
// Five finite B pairs only: one legal false, then the frozen bad string 'false'.
type AsHashtagCliMode = 'new' | 'new-budget' | 'resume' | 'resume-budget' | 'probe';
function asHashtagCliPair(mode: AsHashtagCliMode): { reject: boolean; diagnostic: boolean; why: string } | null {
  let base = '';
  let result: { reject: boolean; diagnostic: boolean; why: string } | null = null;
  const fixtureFailure = (why: unknown) => {
    failed++;
    console.error(`  ✗ ${SELFCHECK_FIXTURE_MARK} as_hashtag ${mode}: ${why instanceof Error ? why.message : String(why)}`);
  };
  const requireFixture = (ok: unknown, why: string): void => { if (!ok) throw new Error(why); };
  try {
    const output = asHashtagCliPath.resolve('output');
    asHashtagCliFs.mkdirSync(output, { recursive: true });
    base = asHashtagCliFs.mkdtempSync(asHashtagCliPath.join(output, 'selfcheck-as-hashtag-'));
    const P = (...parts: string[]) => asHashtagCliPath.join(base, ...parts);
    const cwd = P('cwd'), log = P('attempts.tsv'), events = P('cost-events.jsonl');
    const reserves = P('reserves.txt'), armed = P('armed.txt'), preload = P('observe-reserve.mjs');
    const resume = mode.startsWith('resume'), probe = mode === 'probe';
    const script = S(probe ? 'probe.ts' : 'collect.ts');
    const input = asHashtagCliPath.join(cwd, resume ? 'task/task.json' : 'config.json');
    const write = (path: string, value: unknown) => asHashtagCliFs.writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
    const reset = (value: boolean | string) => {
      asHashtagCliFs.rmSync(cwd, { recursive: true, force: true });
      asHashtagCliFs.mkdirSync(asHashtagCliPath.join(cwd, 'memory'), { recursive: true });
      write(asHashtagCliPath.join(cwd, 'memory/creators.json'), { version: 1, updated_at: '2026-01-01T00:00:00.000Z', creators: {} });
      const tasks = [{ keyword: 'local', dimension: 'category', platform: 'tiktok', as_hashtag: value }];
      const common = { product: 'admission-local', market: 'US', target_count: 9999, budget_usd: 1, tasks };
      if (resume) {
        asHashtagCliFs.mkdirSync(asHashtagCliPath.join(cwd, 'task'));
        write(input, { ...common, done: [], offsets: {}, pages: {}, answered: {}, found: {},
          created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', requests: 0,
          cost_ledger: { schema: 1, currency: 'USD', unit: 'micro_usd', scope: 'task', limit_micro_usd: 1000000, next_attempt_id: 1, entries: [] } });
        write(asHashtagCliPath.join(cwd, 'task/creators.json'), []);
        write(asHashtagCliPath.join(cwd, 'task/creators.raw.json'), []);
      } else write(input, probe ? { market: 'US', budget_usd: 1, tasks } : common);
      for (const file of [log, events, reserves, armed]) asHashtagCliFs.writeFileSync(file, '');
    };
    // The provided existing wrapper, with only its three JSON literal slots filled.
    asHashtagCliFs.writeFileSync(preload, `import { appendFileSync } from 'node:fs';
import { Budget } from ${JSON.stringify(asHashtagCliUrl.pathToFileURL(S('lib/budget.ts')).href)};
const original = Budget.prototype.reserve;
Budget.prototype.reserve = function(...args) {
  appendFileSync(${JSON.stringify(reserves)}, 'reserve\\n');
  return Reflect.apply(original, this, args);
};
appendFileSync(${JSON.stringify(armed)}, 'armed\\n');\n`);
    reset(false);
    const initialExtra = costEnv(log, { TIKHUB_API_KEY: 'admission-dummy', FAKE_FETCH_NO_429: '1', FAKE_FETCH_COST_EVENTS: events });
    const loader = fixtureLoader(script, { ...env, ...initialExtra }, cwd);
    const urls = [loader, asHashtagCliUrl.pathToFileURL(S('check/fake-fetch.ts')).href, asHashtagCliUrl.pathToFileURL(preload).href];
    requireFixture(urls.every(url => typeof url === 'string' && !/[\s"'\\]/.test(url)), 'invalid existing preload URL');
    const extra = { ...initialExtra, NODE_OPTIONS: urls.map(url => `--import=${url}`).join(' ') };
    const kidEnv = { ...env, ...extra };
    const args = [script, resume ? '--resume' : '--config', resume ? asHashtagCliPath.join(cwd, 'task') : input,
      ...(mode.endsWith('-budget') ? ['--budget', '2'] : [])];
    // Exact code byte identity is stronger than a digest. JSON inputs are excluded.
    // Never print this identity: it is used only to compare the same fixed point.
    const codeIdentity = () => {
      const command = prebuiltCommand(args, cwd, kidEnv);
      const candidates = [script, S('lib/budget.ts'), S('check/prebuilt.ts'), S('check/fake-fetch.ts'), preload, loader, ...command[1]];
      const code: [string, string][] = [];
      for (let path of candidates) {
        try {
          if (path.startsWith('--import=')) path = path.slice('--import='.length);
          if (path.startsWith('file:')) path = asHashtagCliUrl.fileURLToPath(path);
          if (asHashtagCliPath.isAbsolute(path) && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(path) && asHashtagCliFs.statSync(path).isFile()) {
            code.push([path, asHashtagCliFs.readFileSync(path).toString('base64')]);
          }
        } catch { /* An argument need not be an independently addressable code file. */ }
      }
      requireFixture(code.some(([path]) => path === script) && code.some(([path]) => path === preload), 'missing entry/observer code identity');
      return JSON.stringify({ command, loader, cwd, kidEnv, code });
    };
    const observe = () => {
      const read = (file: string) => { requireFixture(asHashtagCliFs.existsSync(file), `missing observation file ${file}`); return asHashtagCliFs.readFileSync(file, 'utf8'); };
      const armedText = read(armed), reserveText = read(reserves), attemptText = read(log), eventText = read(events);
      requireFixture(/^(?:armed\n)+$/.test(armedText), 'need one or more valid armed lines');
      requireFixture(/^(?:reserve\n)*$/.test(reserveText), 'invalid reserve text records');
      requireFixture(!attemptText || attemptText.endsWith('\n'), 'incomplete fake HTTP text');
      const attempts = attemptText.split('\n').filter(Boolean);
      requireFixture(attempts.every(line => /^[^\t\n]+\t\/[^\n]*$/.test(line)), 'invalid fake HTTP text record');
      requireFixture(!eventText || eventText.endsWith('\n'), 'incomplete fake-fetch JSONL');
      const parsed = eventText.split('\n').filter(Boolean).map(line => JSON.parse(line) as { kind?: string });
      requireFixture(parsed.every(event => ['fetch', 'http', 'no-http-status', 'body'].includes(event.kind ?? '')), 'invalid fake-fetch event');
      return { reserve: reserveText.split('\n').filter(Boolean).length, attempts: attempts.length,
        fetch: parsed.filter(event => event.kind === 'fetch').length, http: parsed.filter(event => event.kind === 'http').length,
        noStatus: parsed.filter(event => event.kind === 'no-http-status').length };
    };
    const tree = () => {
      const dirs: string[] = [], tasks: string[] = [];
      const walk = (path: string, prefix: string) => {
        for (const item of asHashtagCliFs.readdirSync(path, { withFileTypes: true })) {
          const rel = prefix ? `${prefix}/${item.name}` : item.name;
          if (item.isDirectory()) { dirs.push(rel); walk(asHashtagCliPath.join(path, item.name), rel); }
          else if (item.isFile() && item.name === 'task.json') tasks.push(prefix || '.');
        }
      };
      walk(cwd, '');
      return { dirs, tasks };
    };
    const newTasks = (before: ReturnType<typeof tree>, after: ReturnType<typeof tree>, parents: string[]) =>
      [...new Set([...after.tasks.filter(path => !before.tasks.includes(path)), ...after.dirs.filter(path =>
        !before.dirs.includes(path) && parents.some(parent => path.startsWith(`${parent}/`) && !path.slice(parent.length + 1).includes('/')))])];
    const identity = codeIdentity(), legalBefore = tree();
    const legal = runBoth(`as_hashtag fixture legal ${mode}`, args, cwd, probe ? { status: 0 } : { status: 0, soft: [3] }, extra);
    requireFixture(legal.ok && (probe ? legal.status === 0 : [0, 3].includes(legal.status ?? -1)), 'legal CLI did not finish by an admissible exit');
    requireFixture(codeIdentity() === identity, 'legal actual factory/loader/code point changed');
    const positive = observe(), created = newTasks(legalBefore, tree(), ['output']);
    requireFixture(positive.reserve > 0 && positive.attempts > 0 && positive.fetch > 0 && positive.http > 0, 'legal actual CLI did not touch reserve and fake HTTP');
    requireFixture(!mode.startsWith('new') || created.length > 0, 'legal new collect did not create an observable task directory');
    const parents = [...new Set(created.map(path => asHashtagCliPath.dirname(path).split(asHashtagCliPath.sep).join('/')))];
    if (!parents.length) parents.push('output');
    reset('false');
    requireFixture(codeIdentity() === identity, 'bad input changed code/loader/argv/env point');
    const badBefore = tree();
    const bad = runBoth(`as_hashtag fixture bad-string ${mode}`, args, cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, extra);
    requireFixture(bad.ok, 'bad fixture failed to start or terminated by signal');
    requireFixture(codeIdentity() === identity, 'bad actual factory/loader/code point changed');
    const negative = observe(), after = tree();
    const persisted = JSON.parse(asHashtagCliFs.readFileSync(input, 'utf8')) as { tasks?: unknown };
    requireFixture(Array.isArray(persisted.tasks) && persisted.tasks.length === 1 && persisted.tasks[0] &&
      typeof persisted.tasks[0] === 'object' && !Array.isArray(persisted.tasks[0]), 'review-required: input task shape changed');
    const raw = (persisted.tasks as Record<string, unknown>[])[0];
    // Same finite v3 JSON token reader, specialized only to the frozen string.
    const diagnostic = (() => {
      if (!bad.stderr.includes('as_hashtag')) return false;
      const lines = bad.stderr.split(/\r?\n/).filter(line => line.includes('as_hashtag'));
      if (lines.length !== 1) return null;
      const number = String.raw`(\d+|[一二三四五六七八九十]+)`;
      const patterns = [new RegExp(String.raw`第\s*${number}\s*(?:个|项|号)?\s*任务`, 'gu'),
        new RegExp(String.raw`(?:任务|tasks?)\s*(?:编号|序号|#|第)?\s*[:：]?\s*\[?\s*${number}\s*\]?`, 'giu'),
        new RegExp(String.raw`\[\s*${number}\s*\]\s*[.:：-]?\s*(?=as_hashtag)`, 'gu'), new RegExp(String.raw`#\s*${number}\s*[.:：-]?\s*(?=as_hashtag)`, 'gu')];
      const chinese: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
      const mentions = patterns.flatMap(pattern => Array.from(lines[0].matchAll(pattern), match => ({
        n: /^\d+$/.test(match[1]) ? Number(match[1]) : chinese[match[1]], start: match.index!, end: match.index! + match[0].length })));
      if (!mentions.length || mentions.some(item => item.n !== 1)) return null;
      const text = lines[0].split('').map((char, index) => mentions.some(item => index >= item.start && index < item.end) ? ' ' : char).join('');
      for (let start = 0; start < text.length; start++) {
        if (!/[\[\{"\-0-9ntf]/.test(text[start])) continue;
        let longest: { value: unknown; end: number } | undefined;
        for (let end = start + 1; end <= text.length; end++) {
          try {
            const value: unknown = JSON.parse(text.slice(start, end));
            if (typeof value === 'number' || value === null || typeof value === 'boolean') {
              const adjacent = /[A-Za-z0-9_.+\-]/;
              if ((start && adjacent.test(text[start - 1])) || (end < text.length && adjacent.test(text[end]))) continue;
            }
            longest = { value, end };
          } catch { /* Prose or incomplete JSON. */ }
        }
        if (longest) { if (longest.value === 'false') return true; start = longest.end - 1; }
      }
      return null;
    })();
    requireFixture(diagnostic !== null, 'review-required: diagnostic presentation not recognized; no sentence requirement');
    const badDirs = newTasks(badBefore, after, parents);
    const rawPreserved = Object.hasOwn(raw, 'as_hashtag') && raw.as_hashtag === 'false';
    result = { reject: bad.status === 2 && negative.reserve === 0 && negative.attempts === 0 && negative.fetch === 0 &&
      negative.http === 0 && negative.noStatus === 0 && badDirs.length === 0 && rawPreserved, diagnostic: diagnostic === true,
      why: `status=${bad.status}; reserve=${negative.reserve}; HTTP=${negative.attempts}; fetch=${negative.fetch}; newDirs=${badDirs.length}; rawPreserved=${rawPreserved}; diagnostic=${diagnostic}; legal reserve=${positive.reserve}/HTTP=${positive.attempts}; stderr=${JSON.stringify(bad.stderr.slice(0, 300))}` };
  } catch (error) { fixtureFailure(error); }
  finally {
    if (base) try { asHashtagCliFs.rmSync(base, { recursive: true, force: true }); }
    catch (error) { fixtureFailure(error); result = null; }
  }
  return result;
}

group('as-hashtag-invalid-rejected-new', [], () => {
  const r = asHashtagCliPair('new'); if (!r) return;
  named('as-hashtag-cli.new.reject', r.reject, r.why);
  named('as-hashtag-cli.new.diagnostic', r.diagnostic, r.why);
  criterion('D15.n');
});
group('as-hashtag-invalid-rejected-new-budget', [], () => {
  const r = asHashtagCliPair('new-budget'); if (!r) return;
  named('as-hashtag-cli.new-budget.reject', r.reject, r.why);
  named('as-hashtag-cli.new-budget.diagnostic', r.diagnostic, r.why);
  criterion('D15.n');
});
group('as-hashtag-invalid-rejected-resume', [], () => {
  const r = asHashtagCliPair('resume'); if (!r) return;
  named('as-hashtag-cli.resume.reject', r.reject, r.why);
  named('as-hashtag-cli.resume.diagnostic', r.diagnostic, r.why);
  criterion('D15.n');
});
group('as-hashtag-invalid-rejected-resume-budget', [], () => {
  const r = asHashtagCliPair('resume-budget'); if (!r) return;
  named('as-hashtag-cli.resume-budget.reject', r.reject, r.why);
  named('as-hashtag-cli.resume-budget.diagnostic', r.diagnostic, r.why);
  criterion('D15.n');
});
group('as-hashtag-invalid-rejected-probe', [], () => {
  const r = asHashtagCliPair('probe'); if (!r) return;
  named('as-hashtag-cli.probe.reject', r.reject, r.why);
  named('as-hashtag-cli.probe.diagnostic', r.diagnostic, r.why);
  criterion('D15.n');
});

group('hashtag-route', [], () => {
  // **只能端到端跑**：「退出码 2、零请求、不建目录」「续跑也校验」「probe 与 collect 走同一条路线」
  // 「拿回首页即进 done」都在入口那一层，缺省那个验证者（scripts/test.ts）只够得到
  // `igRouteProblems` 与 `search()` 本身。独立上下文先于实现写成，没有读 collect.ts、probe.ts。
  //
  // 期望一律出自 ADR-112 第二节、D15.j、D15.k、D6.w 原文与假供应商的已知行为（fake-fetch.ts）：
  //  · 话题页回罐头 igHashtag：3 条（视频、图文、轮播），作者 hashtagreeler（两条）与 hashtagphoto，
  //    响应里带着令牌；关键词含 `hashtag-nobody` 时回 2 条、一个作者都解析不出
  //  · 其余 Reels 回罐头 igReels：作者 techwithsarah、privateaccount，每次都给令牌
  //  · 账本只记 pathname；请求参数从 FAKE_FETCH_COST_EVENTS 的逐次记录里读（同 ig-reels-cursor-paging）
  // 单价（ADR-107、#167）：话题页与 Reels 各 0.002/次；预算 1 远够，目标 9999 走不到达标。
  // 每一跑都关掉第 7 次回 429 的触发器，免得多出一行重试。
  const base = join(tmp, 'hashtag-route')
  const HT = '/api/v1/instagram/v2/fetch_hashtag_posts'
  const cwdOf = (name: string): string => {
    const cwd = join(base, name)
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    return cwd
  }
  const cfgOf = (cwd: string, product: string, tasks: unknown[]): string => {
    const f = join(cwd, `${product}.json`)
    writeFileSync(f, JSON.stringify({ product, market: 'US', target_count: 9999, budget_usd: 1, tasks }))
    return f
  }
  const htEnv = (ledger: string, events?: string): NodeJS.ProcessEnv => ({
    FAKE_FETCH_LEDGER: ledger, FAKE_FETCH_NO_429: '1',
    ...(events !== undefined ? { FAKE_FETCH_COST_EVENTS: events } : {}),
  })
  /** 某个端点每一次请求带的查询参数，按发出顺序 */
  const queries = (events: string, endpoint: string): Record<string, string>[] => fileText(events).split('\n')
    .filter(Boolean)
    .map((line): any => { try { return JSON.parse(line) } catch { return undefined } })
    .filter(e => e?.kind === 'fetch' && e.endpoint === endpoint).map(e => e.query ?? {})
  const hits = (ledger: string, endpoint: string): number =>
    fetchAttempts(ledger).filter(l => l === `200\t${endpoint}`).length
  /** 报错写明第 2 个任务（从 1 数、同任务标签「任务 N」；「第 N 个」也认），且点名 ig_route（D15.j） */
  const namesTask2 = (stderr: string): boolean => /任务\s*2(?!\d)|第\s*2\s*个/.test(stderr) && stderr.includes('ig_route')
  const taskDirs = (cwd: string, product: string): string[] => existsSync(join(cwd, 'output'))
    ? readdirSync(join(cwd, 'output')).filter(n => n.startsWith(`${product}-`)) : []
  const tail = (s: string) => JSON.stringify(s.split('\n').filter(Boolean).slice(-6))
  /** 来源投影成五元组比：不依赖落盘时对象的键顺序 */
  const sources = (c: any) => Array.isArray(c?.discovery_sources)
    ? JSON.stringify(c.discovery_sources.map((s: any) => [s?.platform, s?.handle, s?.keyword, s?.dimension, s?.endpoint]))
    : String(c?.discovery_sources)

  // (1)–(3) 不合规的配置：三个入口都在建目录、预留与请求之前以退出码 2 结束（D15.j）。
  //     第 1 个任务一律合规、坏的放第 2 个 —— 「零请求」才分得出「开跑前全部校验」与「抓到那个任务才发现」。
  //     退出码 2 是下面具名断言点名的东西，所以 soft 放过 0／1／3 由它判（同 cost-input 组）。
  {
    const cwd = cwdOf('bad-config'), ledger = join(cwd, 'attempts.tsv')
    const r = runBoth('collect 话题入口：新建时第 2 个任务的 ig_route 写成 Hashtag',
      [S('collect.ts'), '--config', cfgOf(cwd, 'htbadcfg', [
        { keyword: 'htbad-tt-kw', dimension: 'category', platform: 'tiktok' },
        { keyword: 'htbad-ig-kw', dimension: 'scene', platform: 'instagram', ig_route: 'Hashtag' },
      ])], cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, htEnv(ledger))
    if (r.ok) {
      named('IG 话题入口：collect 新建时 ig_route 不合规，以退出码 2 结束、零请求、不建任务目录',
        r.status === 2 && fetchAttempts(ledger).length === 0 && taskDirs(cwd, 'htbadcfg').length === 0,
        `退出码 ${r.status}、账本 ${JSON.stringify(fetchAttempts(ledger))}、任务目录 ${JSON.stringify(taskDirs(cwd, 'htbadcfg'))}`
        + ' —— D15.j：大小写不同也不是 "hashtag"，要在建任务目录、任何预留与请求之前停下')
      named('IG 话题入口：collect 新建时的报错写明第 2 个任务与 ig_route', r.status === 2 && namesTask2(r.stderr),
        `退出码 ${r.status}，stderr 末几行 ${tail(r.stderr)} —— D15.j：要指出是第几个任务、哪一条不合规`)
    }
  }
  {
    // 续跑：盘上 task.json 本身合规（已知空账、各表齐全），只有第 2 个任务的 ig_route 是 null（JSON 里写得出来的「出现了却不是 hashtag」）。
    // 第 1 个任务是合规的话题任务：没有这道校验时续跑照常开抓。
    const f = costFixture('htbadresume', knownCosts(1_000_000, []), { budget_usd: 1, target_count: 9999,
      tasks: [
        { keyword: '#htresume-ok', dimension: 'scene', platform: 'instagram', ig_route: 'hashtag' },
        { keyword: 'htresume-bad-kw', dimension: 'scene', platform: 'instagram', ig_route: null },
      ], done: [], offsets: {}, pages: {}, answered: {}, found: {} })
    const r = runBoth('collect 话题入口：续跑的 task.json 里第 2 个任务的 ig_route 是 null',
      [S('collect.ts'), '--resume', f.taskDir], f.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, htEnv(f.log))
    if (r.ok) {
      const st = jsonFile(f.task)
      named('IG 话题入口：collect 续跑时 task.json 的 ig_route 不合规，以退出码 2 结束、零请求、不留预留',
        r.status === 2 && fetchAttempts(f.log).length === 0 && st?.requests === 0
          && st?.cost_ledger?.pending === undefined,
        `退出码 ${r.status}、账本 ${JSON.stringify(fetchAttempts(f.log))}、盘上 requests=${st?.requests}、`
        + `pending=${JSON.stringify(st?.cost_ledger?.pending)} —— D15.j：续跑同样在任何预留与请求之前停下`)
      named('IG 话题入口：collect 续跑时的报错写明第 2 个任务与 ig_route', r.status === 2 && namesTask2(r.stderr),
        `退出码 ${r.status}，stderr 末几行 ${tail(r.stderr)}`)
    }
  }
  {
    // 续跑带 --budget：这条路径在开抓前会把新上限落盘（D13.j），只带 --resume 的上一个夹具走不到。
    // 盘上同一份 task.json（上限 $1、空账）；--budget 3 不少于当前占用，D13.j 本会接受 —— 拒绝只能来自路线校验。
    const f = costFixture('htbadresumebudget', knownCosts(1_000_000, []), { budget_usd: 1, target_count: 9999,
      tasks: [
        { keyword: '#htresume-ok', dimension: 'scene', platform: 'instagram', ig_route: 'hashtag' },
        { keyword: 'htresume-bad-kw', dimension: 'scene', platform: 'instagram', ig_route: null },
      ], done: [], offsets: {}, pages: {}, answered: {}, found: {} })
    const before = fileText(f.task)
    const r = runBoth('collect 话题入口：续跑带 --budget，task.json 里第 2 个任务的 ig_route 是 null',
      [S('collect.ts'), '--resume', f.taskDir, '--budget', '3'], f.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, htEnv(f.log))
    if (r.ok) {
      const st = jsonFile(f.task)
      named('IG 话题入口：collect 续跑带 --budget 时 ig_route 不合规，以退出码 2 结束、零请求、不留预留',
        r.status === 2 && fetchAttempts(f.log).length === 0 && st?.requests === 0
          && st?.cost_ledger?.pending === undefined,
        `退出码 ${r.status}、账本 ${JSON.stringify(fetchAttempts(f.log))}、盘上 requests=${st?.requests}、`
        + `pending=${JSON.stringify(st?.cost_ledger?.pending)} —— D15.j：续跑改额同样在任何预留与请求之前停下`)
      named('IG 话题入口：collect 续跑带 --budget 时 ig_route 不合规，盘上 task.json 原样不动',
        r.status === 2 && fileText(f.task) === before,
        `退出码 ${r.status}、盘上 budget_usd=${st?.budget_usd}、limit_micro_usd=${st?.cost_ledger?.limit_micro_usd}`
        + ' —— D15.j 把整次调用当输入问题以退出码 2 拒绝；改额是这次调用的一部分，'
        + '同 D13 的口径（有未结项时「显式改额以退出码 2 拒绝」），被拒的调用不带着新上限落盘')
    }
  }
  {
    const cwd = cwdOf('bad-probe'), ledger = join(cwd, 'attempts.tsv')
    const cfg = cfgOf(cwd, 'htbadprobe', [
      { keyword: 'htbad-probe-ig', dimension: 'scene', platform: 'instagram' },
      { keyword: 'htbad-probe-tt', dimension: 'category', platform: 'tiktok', ig_route: 'hashtag' },
    ])
    const r = runBoth('probe 话题入口：第 2 个任务把 hashtag 写在 TikTok 任务上',
      [S('probe.ts'), '--config', cfg], cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, htEnv(ledger))
    if (r.ok) {
      named('IG 话题入口：probe 的 ig_route 不合规，以退出码 2 结束、零请求',
        r.status === 2 && fetchAttempts(ledger).length === 0,
        `退出码 ${r.status}、账本 ${JSON.stringify(fetchAttempts(ledger))} —— D15.j：hashtag 只能写在 Instagram 任务上`)
      named('IG 话题入口：probe 的报错写明第 2 个任务与 ig_route', r.status === 2 && namesTask2(r.stderr),
        `退出码 ${r.status}，stderr 末几行 ${tail(r.stderr)}`)
      // F3.c／F3.d「路线不合规」那一类：问题本身认 `ig_route`（D15.j 要求点名哪一条不合规），配置路径认 --config 的实参
      const leak = probeInputLeak(r.stderr)
      named('F3.c：probe 的 ig_route 不合规以退出码 2 结束时，stderr 不带异常类名与调用栈',
        r.status === 2 && !leak.className && !leak.frames,
        `退出码 ${r.status}、带异常类名=${leak.className}、带栈帧=${leak.frames}，stderr 末几行 ${stderrTail(r.stderr)}`
        + ' —— F3.c：路线不合规是输入问题，内部异常的类名与堆栈都不该出现')
      criterion('F3.c')
      named('F3.d：probe 的 ig_route 不合规以退出码 2 结束时，stderr 写出配置路径与问题本身',
        r.status === 2 && r.stderr.includes(cfg) && r.stderr.includes('ig_route'),
        `退出码 ${r.status}、写着配置路径=${r.stderr.includes(cfg)}、写着 ig_route=${r.stderr.includes('ig_route')}，stderr 末几行 ${stderrTail(r.stderr)}`
        + ' —— F3.d：路线不合规时，stderr 要写出是哪个配置文件、哪一条 ig_route 不合规')
      criterion('F3.d')
    }
  }
  criterion('D15.j')

  // (4) 合规的 collect：两个话题任务 ＋ 一个没写 ig_route、写了 as_hashtag 的 IG 对照任务。
  {
    const cwd = cwdOf('collect'), ledger = join(cwd, 'attempts.tsv'), events = join(cwd, 'fetch-events.jsonl')
    const r = runBoth('collect 话题入口：两个话题任务与一个 Reels 对照任务',
      [S('collect.ts'), '--config', cfgOf(cwd, 'htcollect', [
        { keyword: '#htselfcare', dimension: 'scene', platform: 'instagram', ig_route: 'hashtag' },
        { keyword: '#hashtag-nobody', dimension: 'audience', platform: 'instagram', ig_route: 'hashtag' },
        { keyword: 'htplain-kw', dimension: 'category', platform: 'instagram', as_hashtag: true },
      ])], cwd, { status: 0 }, htEnv(ledger, events))
    if (r.ok) {
      const dir1 = summaryOf(r.stdout).dir
      const st = typeof dir1 === 'string' ? jsonFile(join(cwd, dir1, 'task.json')) : undefined
      const raw = typeof dir1 === 'string' ? jsonFile(join(cwd, dir1, 'creators.raw.json')) : undefined
      const people: any[] = Array.isArray(raw) ? raw : []
      const person = (h: string) => people.find(c => c?.platform === 'instagram' && c?.handle === h)
      // 推导：话题任务只请求首页、每页一次请求（D6.w）→ 恰好 2 次话题页；请求参数 keyword 去掉一个开头的 #、
      //   feed_type=top（D15.k）；不交回令牌、也不带令牌（D6.w）。任务顺序不在这里验，按关键词排序后比
      const htQ = queries(events, HT).map(q => JSON.stringify([q.keyword, q.feed_type, q.pagination_token ?? null])).sort()
      const wantQ = [['htselfcare', 'top', null], ['hashtag-nobody', 'top', null]].map(q => JSON.stringify(q)).sort()
      named('IG 话题入口：collect 每个话题任务恰好一次话题页请求，keyword 去掉开头的 #、feed_type 为 top、不带令牌',
        hits(ledger, HT) === 2 && JSON.stringify(htQ) === JSON.stringify(wantQ),
        `话题页 ${hits(ledger, HT)} 次，参数 ${JSON.stringify(htQ)}，账本 ${JSON.stringify(fetchAttempts(ledger))}`)
      // 推导：hashtag-nobody 那一页有条目却一个作者都解析不出 —— Reels 这样会改搜账号名（D6.k），话题路线不会（D6.w）；
      //   全跑唯一可能走兜底的就是它，所以账号名搜索应为 0。话题任务不走 Reels：Reels 只该出现对照任务的关键词
      const reelsQ = queries(events, IG_REELS).map(q => q.keyword)
      named('IG 话题入口：collect 话题页解析不出人也不改搜账号名，话题任务一次 Reels 都不发',
        hits(ledger, IG_USERS) === 0 && reelsQ.every(k => k === 'htplain-kw'),
        `账号名搜索 ${hits(ledger, IG_USERS)} 次，Reels 请求的关键词依次是 ${JSON.stringify(reelsQ)}`)
      // 对照：ig_route 缺席照旧走 Reels，as_hashtag 不切换路线（D15.k）
      named('IG 话题入口：collect 没写 ig_route 的 IG 任务照走 Reels，as_hashtag 不切换路线',
        reelsQ.includes('htplain-kw') && !queries(events, HT).some(q => String(q.keyword).includes('htplain')),
        `Reels 关键词 ${JSON.stringify(reelsQ)}，话题页关键词 ${JSON.stringify(queries(events, HT).map(q => q.keyword))}`)
      // 推导：拿回首页、不交回令牌（D6.w）→ 按 D6.u「响应没有令牌」当页记进 done；pages 只数真的拿回的页（D6.h）、
      //   answered 数真发出的请求（D6.s）、found 数供应商返回的条目（D6.l）：igHashtag 3 条、hashtag-nobody 2 条
      //   —— 解析不出人也照数条目，D6.w「如实记」
      const books = JSON.stringify([st?.pages?.[0], st?.pages?.[1], st?.answered?.[0], st?.answered?.[1],
        st?.found?.[0], st?.found?.[1]])
      named('IG 话题入口：collect 话题任务拿回首页即进 done，pages 与 answered 各记 1，found 记条目数',
        st?.done?.includes(0) === true && st?.done?.includes(1) === true && books === JSON.stringify([1, 1, 1, 1, 3, 2]),
        `盘上 done=${JSON.stringify(st?.done)}，两个话题任务的 [pages, pages, answered, answered, found, found]=${books}`)
      // 原词保留（ADR-112 第二节）：来源、source_keyword 照用任务关键词原样，只有请求参数去掉 #；端点是话题页（D15.a）
      const want = (h: string) => JSON.stringify([['instagram', h, '#htselfcare', 'scene', HT]])
      named('IG 话题入口：collect 话题账号的来源是话题端点与原关键词，source_keyword 照用原词',
        ['hashtagreeler', 'hashtagphoto'].every(h => sources(person(h)) === want(h) && person(h)?.source_keyword === '#htselfcare'),
        `hashtagreeler 来源 ${sources(person('hashtagreeler'))}、source_keyword ${JSON.stringify(person('hashtagreeler')?.source_keyword)}；`
        + `hashtagphoto 来源 ${sources(person('hashtagphoto'))}`)
      // 任务标签照用原关键词（D15.k、U8）：格式同 collect 组那条
      const progress = r.stderr.split('\n').filter(l => l.trimStart().startsWith('✓'))
      named('IG 话题入口：collect 话题任务的进度标签照用原关键词',
        progress.some(l => l.includes('任务 1 · scene · instagram · 关键词「#htselfcare」')),
        `搜索完成进度实际为 ${JSON.stringify(progress)}`)
      // 推导：话题首页的响应里其实带着令牌（ADR-112 第五节），是这条路线只取首页（D6.w）；提示只说本地看到的事（D6.u）
      //   —— 收尾那一行说「话题路线只取首页」，不说「本次没有可继续的续页令牌」
      const doneLine = progress.find(l => l.includes('关键词「#htselfcare」'))
      named('IG 话题入口：collect 话题任务收尾那一行说话题路线只取首页，不说没有可继续的令牌',
        doneLine !== undefined && doneLine.includes('话题路线只取首页') && !doneLine.includes('续页令牌'),
        `那一行是 ${JSON.stringify(doneLine)}`)
      // 续跑要认得出话题任务，路线就得跟着任务落盘（D15.j 说续跑也校验 task.json 里的 ig_route）
      named('IG 话题入口：task.json 原样留着每个任务的 ig_route',
        JSON.stringify((Array.isArray(st?.tasks) ? st.tasks : []).map((t: any) => t?.ig_route ?? null))
          === JSON.stringify(['hashtag', 'hashtag', null]),
        `盘上 tasks=${JSON.stringify(st?.tasks)}`)
    }
  }

  // (5) 合规的 probe：同一个 search() 分派，试探与采集走同一条路线（D15.k）。
  //     推导：probe 每个任务只试探首页（discovery 组：一个 IG 任务一次搜索请求）→ 账本恰好一行话题页
  {
    const cwd = cwdOf('probe'), ledger = join(cwd, 'attempts.tsv'), events = join(cwd, 'fetch-events.jsonl')
    const r = runBoth('probe 话题入口：一个话题任务',
      [S('probe.ts'), '--config', cfgOf(cwd, 'htprobe', [
        { keyword: '#htprobe', dimension: 'audience', platform: 'instagram', ig_route: 'hashtag' },
      ])], cwd, { status: 0 }, htEnv(ledger, events))
    if (r.ok) {
      const results = summaryOf(r.stdout).results
      const sample: any[] = Array.isArray(results?.[0]?.sample) ? results[0].sample : []
      const sent = queries(events, HT).map(q => [q.keyword, q.feed_type])
      named('IG 话题入口：probe 与 collect 同一处分派，话题任务试探也只请求一次话题页',
        JSON.stringify(fetchAttempts(ledger)) === JSON.stringify([`200\t${HT}`])
          && JSON.stringify(sent) === JSON.stringify([['htprobe', 'top']]),
        `账本 ${JSON.stringify(fetchAttempts(ledger))}，话题页参数 ${JSON.stringify(sent)}`)
      named('IG 话题入口：probe 试探出的账号来源是话题端点与原关键词',
        sample.length > 0 && sample.every(c =>
          sources(c) === JSON.stringify([['instagram', c?.handle, '#htprobe', 'audience', HT]])),
        `样本来源 ${JSON.stringify(sample.map(sources))}`)
    }
  }
  criterion('D15.k', 'D6.w', 'D15.a')

  // (6)–(8) probe 的结果行带出任务配置里的 ig_route：成功结果（D15.l）与错误结果（D15.m）。
  //     独立上下文先于实现写成：只读了 D15、U8、F3 原文，ADR-112，_interface.md 与 types.ts 的 SearchTask 类型，
  //     以及假供应商（fake-fetch.ts）；没有读 probe.ts、tikhub.ts、lib/ 下的函数体。
  //     期望只出自需求原文，没有照着实现的输出抄：
  //      · 「任务写了就原样带出」→ 那一行的 ig_route 恰好是 "hashtag"（D15.j 定死合规取值只有这一个，不合规的走不到结果行）
  //      · 「没写就不带这个字段」→ 结果对象上**没有** ig_route 这个键。用 Object.hasOwn 判，不判 `=== undefined`：
  //        JSON 里写出 `"ig_route": null` 也是带了这个字段
  //      · 「不由 as_hashtag、关键词写法、平台或返回结果推断补写」→ 各放一个诱饵任务：写了 as_hashtag 的、关键词以 # 开头的、
  //        TikTok 的，都没写 ig_route；另放一个写了 hashtag、话题页却一个人都解析不出的（返回结果里没有任何话题端点来源，
  //        照样要带出 —— ADR-112 第六节第二张欠条要的正是「话题任务 0 人时只看 stdout 分得出走的哪条路线」）
  //     结果一律按 task_index 找（U8.f／U8.g），不靠位置对齐。找不到那一行、或那一行的成败与夹具设计的不符，断言照红 ——
  //     否则「没有这个键」会被一行根本不存在的结果满足。这里不打夹具记号：行找不到也可能是 U8.f／U8.g 那几条变异弄的，
  //     打了记号会把它们的整跑判成跑不起来。
  //     错误结果用 `force-402` 造（fake-fetch.ts：URL 里带这个串就回 402，判在按路由挑罐头之前，话题页一样命中）。
  //     402 会让 probe 停在那一条（probe 组「普通错误会结束本次试探」），所以一跑只放一个、放在末尾，前面垫一个成功任务；
  //     三种错误各跑一次（写了 hashtag 的、没写的 IG 任务、TikTok 任务）。账本里那一行 402 落在哪个端点，只证明请求走了哪条路；
  //     路线字段是不是出自**这个**任务，靠垫着的成功任务故意和出错任务的路线相反来证明 —— 两个任务路线一样的话，
  //     错误行拿前一个任务的路线、或按整份配置补写，都会假绿。（这一句与第三跑、以及成功那一跑的第 6 个任务，
  //     是开 PR 前的审阅指出后补的，写在实现之后，红由 M-D15-ac／ad／ae 重演。）
  const rowsByIndex = (stdout: string): ((i: number) => any) => {
    const results = summaryOf(stdout).results
    const rows: any[] = Array.isArray(results) ? results : []
    return i => rows.find(r => r?.task_index === i)
  }
  const hasRoute = (row: any): boolean => row !== null && typeof row === 'object' && Object.hasOwn(row, 'ig_route')
  const showRow = (row: any): string => row === undefined ? '（没有这一行）'
    : JSON.stringify({ task_index: row?.task_index, keyword: row?.keyword, platform: row?.platform, error: row?.error,
        has_ig_route: hasRoute(row), ig_route: row?.ig_route,
        sample: Array.isArray(row?.sample) ? row.sample.length : String(row?.sample) })
  {
    const cwd = cwdOf('probe-route-ok'), ledger = join(cwd, 'attempts.tsv')
    const r = runBoth('probe 话题入口：结果行的 ig_route —— 七个任务混在一份配置里、全部成功',
      [S('probe.ts'), '--config', cfgOf(cwd, 'htrouteok', [
        { keyword: '#htroute-tagged', dimension: 'scene', platform: 'instagram', ig_route: 'hashtag' },
        { keyword: 'htroute-plain', dimension: 'category', platform: 'instagram' },
        { keyword: 'htroute-ashashtag', dimension: 'audience', platform: 'instagram', as_hashtag: true },
        { keyword: '#htroute-hashy', dimension: 'competitor', platform: 'instagram' },
        { keyword: 'htroute-tiktok', dimension: 'category', platform: 'tiktok' },
        { keyword: '#hashtag-nobody-htroute', dimension: 'audience', platform: 'instagram', ig_route: 'hashtag' },
        // 两样线索都占（as_hashtag 且关键词以 # 开头）而没写 ig_route：只在两样同时成立时补写的实现，上面两个单线索诱饵抓不到
        { keyword: '#htroute-both', dimension: 'scene', platform: 'instagram', as_hashtag: true },
      ])], cwd, { status: 0 }, htEnv(ledger))
    if (r.ok) {
      // ADR-193：全部任务跑完时 stopped 为 done、退出码 0
      named('probe 全部任务跑完：stdout 顶层 stopped 为 done，退出码 0',
        r.status === 0 && summaryOf(r.stdout).stopped === 'done', `退出码 ${r.status}，stopped=${JSON.stringify(summaryOf(r.stdout).stopped)}`)
      const at = rowsByIndex(r.stdout)
      const success = (i: number): boolean => at(i) !== undefined && !at(i)?.error
      named('IG 话题入口：probe 成功结果带出任务配置里写的 ig_route，写了 hashtag 的 IG 任务那一行原样是 hashtag',
        success(0) && at(0)?.ig_route === 'hashtag',
        `task_index 0 那一行 ${showRow(at(0))} —— D15.l：任务写了就原样带出`)
      named('IG 话题入口：probe 成功结果带出任务配置里写的 ig_route，话题页一个人都没解析出来也照样是 hashtag',
        success(5) && Array.isArray(at(5)?.sample) && at(5).sample.length === 0 && at(5)?.ig_route === 'hashtag',
        `task_index 5 那一行 ${showRow(at(5))} —— D15.l：照配置带出，不由返回结果推断；样本为空时也要带`)
      named('IG 话题入口：probe 成功结果里，没写 ig_route 的 IG 任务那一行没有 ig_route 这个键',
        success(1) && !hasRoute(at(1)),
        `task_index 1 那一行 ${showRow(at(1))} —— D15.l：没写就不带这个字段`)
      named('IG 话题入口：probe 成功结果不由 as_hashtag 推断 ig_route，写了 as_hashtag 而没写 ig_route 的那一行没有这个键',
        success(2) && !hasRoute(at(2)),
        `task_index 2 那一行 ${showRow(at(2))} —— D15.l：不由 as_hashtag 推断补写`)
      named('IG 话题入口：probe 成功结果不由关键词写法推断 ig_route，关键词以 # 开头而没写 ig_route 的那一行没有这个键',
        success(3) && !hasRoute(at(3)),
        `task_index 3 那一行 ${showRow(at(3))} —— D15.l：不由关键词写法推断补写`)
      named('IG 话题入口：probe 成功结果不由平台补写 ig_route，TikTok 任务那一行没有这个键',
        success(4) && !hasRoute(at(4)),
        `task_index 4 那一行 ${showRow(at(4))} —— D15.l：不由平台推断补写`)
      named('IG 话题入口：probe 成功结果不由 as_hashtag 与关键词写法合起来推断 ig_route，两样都占而没写 ig_route 的那一行没有这个键',
        success(6) && !hasRoute(at(6)),
        `task_index 6 那一行 ${showRow(at(6))} —— D15.l：两种线索合起来也不推断补写`)
      criterion('D15.l')
    }
  }
  let routeErrorRuns = 0
  {
    const cwd = cwdOf('probe-route-err-tagged'), ledger = join(cwd, 'attempts.tsv')
    const r = runBoth('probe 话题入口：话题任务的话题页请求被拒收（402），排在最后',
      [S('probe.ts'), '--config', cfgOf(cwd, 'htrouteerrtag', [
        // 垫的成功任务故意不写 ig_route（走 Reels），和出错的那个相反
        { keyword: 'htroute-err-ok', dimension: 'scene', platform: 'instagram' },
        { keyword: '#force-402-htroute', dimension: 'audience', platform: 'instagram', ig_route: 'hashtag' },
      ])], cwd, { status: 5, soft: [0, 1, 3] }, htEnv(ledger))
    if (r.ok) {
      const row = rowsByIndex(r.stdout)(1)
      // ADR-193：402 中途停下照出部分结果，stopped 写明是供应商余额不足，退出码 5（不是跑完的 0）
      criterion('F3.f')
      named('probe 遇 TikHub 402：stdout 照出部分结果，顶层 stopped 为 provider_402，退出码 5',
        r.status === 5 && summaryOf(r.stdout).stopped === 'provider_402' && rowsByIndex(r.stdout)(0) !== undefined
          && !rowsByIndex(r.stdout)(0)?.error,
        `退出码 ${r.status}，stopped=${JSON.stringify(summaryOf(r.stdout).stopped)}，task_index 0 那一行 ${showRow(rowsByIndex(r.stdout)(0))}`)
      const refused = fetchAttempts(ledger).includes(`402\t${HT}`)
      named('IG 话题入口：probe 错误结果同样带出任务配置里写的 ig_route，话题页请求失败的那一行原样是 hashtag',
        refused && row !== undefined && Boolean(row?.error) && row?.ig_route === 'hashtag',
        `话题页那次请求被拒收=${refused}（账本 ${JSON.stringify(fetchAttempts(ledger))}），task_index 1 那一行 ${showRow(row)}`
        + ' —— D15.m：错误结果同样是任务写了就原样带出')
      routeErrorRuns++
    }
  }
  {
    // 诱饵照放：没写 ig_route，但写了 as_hashtag、关键词以 # 开头 —— 两样都不该让错误行长出这个字段
    const cwd = cwdOf('probe-route-err-plain'), ledger = join(cwd, 'attempts.tsv')
    const r = runBoth('probe 话题入口：没写 ig_route 的 IG 任务的 Reels 请求被拒收（402），排在最后',
      [S('probe.ts'), '--config', cfgOf(cwd, 'htrouteerrplain', [
        // 垫的成功任务故意写了 hashtag（走话题页），和出错的那个相反
        { keyword: '#htroute-err-plain-ok', dimension: 'category', platform: 'instagram', ig_route: 'hashtag' },
        { keyword: '#force-402-htroute-plain', dimension: 'competitor', platform: 'instagram', as_hashtag: true },
      ])], cwd, { status: 5, soft: [0, 1, 3] }, htEnv(ledger))
    if (r.ok) {
      const row = rowsByIndex(r.stdout)(1)
      const refused = fetchAttempts(ledger).includes(`402\t${IG_REELS}`)
      named('IG 话题入口：probe 错误结果里，没写 ig_route 的 IG 任务请求失败的那一行没有 ig_route 这个键',
        refused && row !== undefined && Boolean(row?.error) && !hasRoute(row),
        `Reels 那次请求被拒收=${refused}（账本 ${JSON.stringify(fetchAttempts(ledger))}），task_index 1 那一行 ${showRow(row)}`
        + ' —— D15.m：没写就不带这个字段')
      routeErrorRuns++
    }
  }
  {
    // TikTok 任务不可能写 ig_route（D15.j），它的错误行同样不许长出这个字段；垫的成功任务写了 hashtag，和它相反
    const cwd = cwdOf('probe-route-err-tiktok'), ledger = join(cwd, 'attempts.tsv')
    const r = runBoth('probe 话题入口：TikTok 任务的视频搜索请求被拒收（402），排在最后',
      [S('probe.ts'), '--config', cfgOf(cwd, 'htrouteerrtt', [
        { keyword: '#htroute-err-tt-ok', dimension: 'category', platform: 'instagram', ig_route: 'hashtag' },
        { keyword: 'force-402-htroute-tt', dimension: 'scene', platform: 'tiktok' },
      ])], cwd, { status: 5, soft: [0, 1, 3] }, htEnv(ledger))
    if (r.ok) {
      const row = rowsByIndex(r.stdout)(1)
      const refused = fetchAttempts(ledger).includes(`402\t${TT_SEARCH}`)
      named('IG 话题入口：probe 错误结果不由平台补写 ig_route，TikTok 任务请求失败的那一行没有这个键',
        refused && row !== undefined && Boolean(row?.error) && !hasRoute(row),
        `TikTok 搜索那次请求被拒收=${refused}（账本 ${JSON.stringify(fetchAttempts(ledger))}），task_index 1 那一行 ${showRow(row)}`
        + ' —— D15.m：没写就不带这个字段，TikTok 任务也一样')
      routeErrorRuns++
    }
  }
  // 三跑都真跑到了断言才认领 —— 任一跑没起来已经由 runBoth 带记号记过一次失败，这一跑本来也写不下认领
  if (routeErrorRuns === 3) criterion('D15.m')
})

// ---- P5.i：一次都没查到人的平台，不得从报告上静默消失 ----
group('empty-platform-still-reported', [], () => {
  // 这一条**只能端到端跑**：`meta.platforms` 的接线在 `render.ts` 里，缺省那个验证者
  // （scripts/test.ts）够不到入口脚本。单元那一头断言的是判定本身（`taskPlatforms`、
  // `keywordRows` 的四态）与渲染（直调 `renderHtml`）。
  //
  // 造法：预算只够跑完 TikTok 那几个词，IG 那个**一次都没被查过**。
  // 从采到的人反推的话，`platforms` 里就没有 instagram —— 运营看不见它，
  // 结论是「这个品类 IG 没人」，下次预算就不投（ADR-94 第三节，这条判据的由来）。
  const ghost = join(tmp, 'ghost')
  mkdirSync(join(ghost, 'memory'), { recursive: true })
  const ghostCfg = join(ghost, 'ghost.json')
  writeFileSync(ghostCfg, JSON.stringify({
    product: 'ghost', market: 'US', target_count: 9999, budget_usd: 0.002,
    tasks: [{ keyword: 'gt0', dimension: 'category', platform: 'tiktok' },
            { keyword: 'gt1', dimension: 'category', platform: 'tiktok' },
            { keyword: 'gig', dimension: 'scene', platform: 'instagram' }],
  }))
  const ghostRun = runBoth('collect 预算只够 TikTok，IG 一次都没被查过',
                           [S('collect.ts'), '--config', ghostCfg], ghost, { status: 3 })
  if (ghostRun.ok) {
    const gdir = summaryOf(ghostRun.stdout).dir
    const rendered = run('render 出一份 IG 零命中的报告', [S('render.ts'), '--dir', gdir], ghost)
    // 产出物读不到就整段跳过，**不是让自检崩** —— 崩了那条变异会被判「跑不起来」，
    // 而它本该被别处的夹具抓到，功劳就记错了人（同本文件 `requestsOnDisk` 的先例，
    // 以及 F9.e 那条旧目录夹具踩过的同一个坑）。
    const readJson = (f: string): any => {
      try { return JSON.parse(readFileSync(join(ghost, gdir, f), 'utf8')) } catch { return undefined }
    }
    const gmeta = readJson('meta.json')
    const ghtml = (() => {
      try { return readFileSync(join(ghost, gdir, 'report.html'), 'utf8') } catch { return undefined }
    })()
    const gcreators = readJson('creators.json')
    if (rendered !== undefined && gmeta !== undefined && ghtml !== undefined
        && Array.isArray(gcreators)) {
      const igPeople = gcreators.filter((c: any) => c.platform === 'instagram').length
      if (igPeople !== 0) {
        failed++
        console.error(`  ✗ IG 幽灵平台夹具${SELFCHECK_FIXTURE_MARK}：这一跑 IG 采到了 ${igPeople} 个人`
                      + ' —— 夹具要的是「一次都没查过、所以一个人都没有」，造错了这条断言就不算测过')
      } else {
        // ⚠️ **断言要落在它说的那个东西上。** 这两条头一版写的是整页 `includes(...)`，
        // 而 `instagram` 恒命中样式表里的 `.pf.instagram{`、`未查询` 恒命中同一个提交里
        // 新写的那句说明文案 —— 关键词表整个为空时照样绿（ADR-94 第十六节乙，实测）。
        // `scripts/test.ts` 那一头我改成了切 `<tbody>`，**这一头当时没跟着改**，
        // 同一个「改了一处没改另一处」的形状。
        const kwBody = ((ghtml.split('<h2>关键词表现</h2>')[1] ?? '').split('<tbody>')[1] ?? '')
          .split('</tbody>')[0]
        const subtitle = (ghtml.split('<div class="sub">')[1] ?? '').split('</div>')[0]
        named('报告副标题与 meta.json 上，一次都没查到人的平台仍然在',
              (gmeta.platforms ?? []).includes('instagram') && subtitle.includes('instagram'),
              `meta.platforms 是 ${JSON.stringify(gmeta.platforms)}，副标题是「${subtitle}」`
              + ' —— 平台从报告上消失时，运营的结论是「这个品类这个平台没人」，下次预算就不投了')
        // ⚠️ 两个条件要落在**同一行**上。头一版写的是「表体里有一行、表体里有 gig」，
        // 两件事不要求同行 —— 今天只有 gig 是未查询所以还成立，多一个未查询的词就恒真了。
        const gigRow = kwBody.split('<tr>').find(r => r.includes('gig')) ?? ''
        named('没查过的那个关键词也在表体里，写着「未查询」',
              (gmeta.keywords ?? []).some((k: any) => k.keyword === 'gig' && k.status === 'unqueried')
              && gigRow.includes('未查询'),
              `关键词表体里 gig 那一行是「${(kwBody.split('<tr>').find(r => r.includes('gig')) ?? '（没有这一行）').trim().slice(0, 120)}」`
              + ' —— 从交付名单反推时它整行都不存在，而「没有这一行」和「查了没人」看起来一模一样')
        // 反证：把表体整段挖掉，上面那两个字就必须不再命中 —— 否则说明断言看的是
        // 说明文案或样式表，而不是行。头一版那两条就是这么恒真的。
        const withoutBody = ghtml.replace(kwBody, '')
        named('把关键词表体挖空之后「未查询」不再命中 —— 证明上一条测的是行',
              !((withoutBody.split('<h2>关键词表现</h2>')[1] ?? '').split('<tbody>')[1] ?? '')
                .split('</tbody>')[0].includes('未查询'),
              '挖空表体之后那三个字仍然命中，说明那条断言测的不是行')
      }
    }
  }

  // ⚠️ **只认这两条。** 这个夹具量的是「没查过的平台和词仍然在报告上」（P5.i）
  // 与「每个任务都有自己那一行」（U3.b）—— 它**没有**量 U3.c 说的那三列长什么样，
  // 认领它就是替 U3.c 免掉一道闸（同一轮独立复核在 D6.i 上证明过这个机制，
  // ADR-94 第十五节丙）。U3.c 的证据在 `scripts/test.ts` 里。
  criterion('P5.i')
  criterion('P5.j')
  criterion('U3.b')
})

// ---- 变异集编号重复：两个入口都命中即以退出码 1 结束（M-H7-b、M-H7-c 的入口那一半）----
group('mutation-duplicate-ids', [], () => {
  // 判定和「两种毛病同时在时先报哪一种」都由 scripts/test.ts 断言；剩下的那一半是
  // **入口真的调了它、并且以退出码 1 结束** —— 把两处调用整块删掉，那些断言和
  // M-H7-b、M-H7-c 照样全绿，因为它们跑的是缺省那个验证者 scripts/test.ts，够不到入口。
  // 一份语料喂两个入口，里面两处毛病都放：编号重复 + 记在不存在的需求名下。
  const dupTmp = join(tmp, 'dup-mut')
  mkdirSync(join(dupTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(dupTmp, 'docs'), { recursive: true })
  writeFileSync(join(dupTmp, 'docs', 'requirements.json'),
    JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }), 'utf8')
  writeFileSync(join(dupTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [
    { id: 'M-X-a', req: 'X1', why: '顶着同一个名字的第一条', file: 'a.ts', find: 'x', replace: 'y' },
    { id: 'M-X-a', req: '登记表里没有这条', why: '同名的第二条，同时还记错了名下', file: 'a.ts', find: 'x', replace: 'z' },
  ] }), 'utf8')
  // mutate：出来的必须是重复那一条 —— 先后由 attributionFault 定，这里验的是
  // 入口照着它说的印、并且真的以 1 结束
  // **不拿真值当前置条件。** 早先 `run` 在退出码对得上、stderr 却是空的时候也返回空串，
  // 写成 `dupMut &&` 的话「诊断被删光、只剩那句退出」会从这儿滑过去（评审指出）。
  // 现在 `run` 交回 `undefined` 表示没跑起来，空串就只剩「跑起来了、什么也没打」这一种意思 ——
  // 判的是 `=== undefined`，不是真值。
  const dupMut = runTool('mutate 遇到重复编号即以退出码 1 结束', 'mutate', [], dupTmp, { status: 1 })
  if (dupMut === undefined) {
    // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
  } else if (!dupMut.includes('个编号重复')) {
    failed++; console.error('  ✗ mutate 的输出里没有「编号重复」那条诊断')
  } else if (dupMut.includes('记在不存在的需求名下')) {
    failed++
    console.error('  ✗ mutate 先报的是记错名下 —— 那份报告印的也是 id，它自己也指不回表里哪一行')
  }
})

// 用户要求：非法选择要明确失败，不能过滤掉错误后执行子集或退回全跑。
// 真起自检入口；每条坏参数都附带轻量组，旧入口即使错误放行也不会跑完整自检。
group('selfcheck-selection', [], () => {
  const entry = (args: string[]) => {
    const [exe, argv] = tsxCommand([S(SELFCHECK_TOOLS.selfcheck), ...args])
    const r = spawnSync(exe, argv, {
      cwd: process.cwd(), env: { ...env, MUTATING: '1' }, encoding: 'utf8', timeout: 20_000,
    })
    if (r.error || r.status === null) {
      failed++
      console.error(`  ✗ 自检选择入口${SELFCHECK_PROCESS_MARK}：${r.error?.message ?? '没有退出码'}`)
      return undefined
    }
    return { status: r.status, stdout: r.stdout, stderr: r.stderr }
  }
  const good = entry(['--only=mutation-duplicate-ids'])
  if (good) named('自检选择：合法轻量组实际执行并正常完成',
    good.status === 0 && good.stdout.includes('[只跑 mutation-duplicate-ids]')
      && good.stdout.includes('mutate 遇到重复编号即以退出码 1 结束')
      && good.stdout.includes('点名的那几组都跑完了，一条断言都没红'),
    `退出码=${good.status}，stdout=${good.stdout}，stderr=${good.stderr}`)
  const rejectsBeforeFixtures = (args: string[]) => {
    const r = entry(args)
    if (!r) return undefined
    return {
      rejected: r.status === 1 && /--only|参数/.test(r.stderr)
        && !/SyntaxError|ReferenceError|TypeError/.test(r.stderr)
        && !/^\[只跑 |^\s*✓ /m.test(r.stdout),
      detail: `退出码=${r.status}，stdout=${r.stdout}，stderr=${r.stderr}`,
    }
  }
  const trailing = rejectsBeforeFixtures(['--only=mutation-duplicate-ids,'])
  if (trailing) named('自检选择：尾随逗号明确失败且不执行夹具', trailing.rejected, trailing.detail)
  const unknown = rejectsBeforeFixtures(['--only=mutation-duplicate-ids', '--selection-typo'])
  if (unknown) named('自检选择：未知参数明确失败且不执行夹具', unknown.rejected, unknown.detail)
  const repeatedOption = rejectsBeforeFixtures(['--only=mutation-duplicate-ids', '--only=mutation-duplicate-ids'])
  if (repeatedOption) named('自检选择：重复选择参数明确失败且不执行夹具',
    repeatedOption.rejected, repeatedOption.detail)
  const repeatedGroup = rejectsBeforeFixtures(['--only=mutation-duplicate-ids,mutation-duplicate-ids'])
  if (repeatedGroup) named('自检选择：重复组明确失败且不执行夹具',
    repeatedGroup.rejected, repeatedGroup.detail)
})

// ---- 变异锚点不唯一即以退出码 1 结束（anchorMatches 的入口那一半，ADR-99 第十二节）----
group('mutate-anchor-not-unique', [], () => {
  // 判定在 mutate-rule.ts 的 anchorMatches，由 scripts/test.ts 断言、M-H45-a／b 守着；
  // 剩下的是入口真的调了它、点名并以 1 结束。入口在自检的验证基础设施闭包里，
  // 指着它、显式写了 `by` 且不是 `test` 的变异会被「自己验自己」拒掉；不写 `by` 或写
  // `by: test` 不被拦，但当前需求测试没走到锚点不唯一的拒绝支路，所以这一半只有这条自检夹具守（ADR-70）。
  const anchorTmp = join(tmp, 'dup-anchor')
  mkdirSync(join(anchorTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(anchorTmp, 'docs'), { recursive: true })
  writeFileSync(join(anchorTmp, 'docs', 'requirements.json'),
    JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }), 'utf8')
  const anchorSource = 'const x = 1\nconst y = 2\nconst x = 1\n'
  writeFileSync(join(anchorTmp, 'a.ts'), anchorSource, 'utf8')
  writeFileSync(join(anchorTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [
    { id: 'M-X-e', req: 'X1', why: '锚点在目标文件里出现两处', file: 'a.ts', find: 'const x = 1', replace: 'const x = 2' },
  ] }), 'utf8')
  const out = runTool('mutate 遇到不唯一的锚点即以退出码 1 结束', 'mutate', [], anchorTmp, { status: 1 })
  if (out !== undefined) named('mutate 开跑前点名不唯一的锚点及其处数',
    out.includes('锚点不唯一') && out.includes('M-X-e') && out.includes('出现 2 处'), out)
  // 「开跑前」要看得见：先把变异写进目标文件、再发现不唯一就退出的写法，同样退 1、同样点名，
  // 而退出会跳过恢复那一步，目标文件就留着一处故意的违例（评审指出）
  named('mutate 拒绝时目标文件一个字没动',
    readFileSync(join(anchorTmp, 'a.ts'), 'utf8') === anchorSource,
    `a.ts 变成了 ${JSON.stringify(readFileSync(join(anchorTmp, 'a.ts'), 'utf8'))}`)
})

// ---- 清单夹带：入口开跑前用 briefLeaks 查 --brief 要打的每一段，两侧分开报（ADR-70「清单夹带（入口）」一节）----
group('mutate-brief-leak-entry', [], () => {
  // 判定是纯函数 briefLeaks，由需求测试 h-why 断言、M-H1-b..h 守着；剩下的那一半是**入口真的调了它、
  // 豁免一侧也拦、两侧分开说、`--brief` 一行清单也不打、以 1 结束**。入口在自检的验证基础设施闭包里，
  // 指名自检来验的变异会被「自己验自己」拦下；by: test 不被拦，需求测试也起真 mutate.ts（h-worker-output-contract
  // 的 --worker），可喂的目录都干净，走不到这一道拒的那一支 —— 要负片得另加一条喂夹带目录的需求测试，没加，
  // 所以今天这一半只有这条自检夹具守。
  // 两棵树。第一棵三条：一条干净的变异、一条 why 夹带的变异、一条范围夹带的豁免（why 干净），起 --brief。
  // 期望照 briefLeaks 的定义手推：变异一侧 1 处（M-X-g）、豁免一侧 1 处（X2 的范围），共 2 处。
  // 夹带的那一段只认开头：implementationLeak 交回的是正则匹配到的那一截，不一定是整个词。
  const leakTmp = join(tmp, 'brief-leak-entry')
  mkdirSync(join(leakTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(leakTmp, 'docs'), { recursive: true })
  writeFileSync(join(leakTmp, 'docs', 'requirements.json'), JSON.stringify({ requirements: [
    { id: 'X1', accept: [{ id: 'X1.a' }] }, { id: 'X2', accept: [{ id: 'X2.a' }] },
  ] }), 'utf8')
  writeFileSync(join(leakTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({
    mutations: [
      { id: 'M-X-f', req: 'X1', why: '干净的一条：用户看到的总数少一', file: 'a.ts', find: 'x', replace: 'y' },
      { id: 'M-X-g', req: 'X1', why: '夹带的一条：resumeCount 少加一', file: 'a.ts', find: 'y', replace: 'z' },
    ],
    exemptions: [
      { req: 'X2', scope: '只在 retryBudget 用完时', why: '干净的理由：这一支没有可观察的产出', mitigation: 'n/a' },
    ],
  }), 'utf8')
  const r = runToolBoth('mutate --brief 在两侧都有夹带的树上以退出码 1 结束', 'mutate', ['--brief'], leakTmp, { status: 1 })
  if (r.ok) named('mutate 开跑前两侧分开点名夹带：变异一侧报编号、豁免一侧报需求号与范围那一栏',
    r.stderr.includes('2 处夹带实现原文')
      && /变异一侧 1 处[^\n]*\n\s+M-X-g  why 夹带实现原文：resume/.test(r.stderr)
      && /豁免一侧 1 处[^\n]*\n\s+豁免 \[X2\]  范围 夹带实现原文：retry/.test(r.stderr)
      && !r.stderr.includes('M-X-f'),
    r.stderr)
  if (r.ok) named('mutate 拒绝时 --brief 的清单一行也没打', !r.stdout.includes('每条变异「违反了什么」') && !r.stdout.includes('M-X-'),
    r.stdout)
  // 第二棵只有豁免一侧夹带，而且夹带在 why（范围干净），起整跑（不带参数）：只查变异的入口在这里会放行，
  // 整跑也要经过这一道，why 那一栏的叫法与「没有的那一侧不打标题」也在这里看得见。
  // 玩具树没有锚点表，就算这一道被拿掉，整跑也会在后面别的核对上以 1 退出 —— 所以判的是那几句诊断，不只是退出码。
  const exTmp = join(tmp, 'brief-leak-entry-exemption')
  mkdirSync(join(exTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(exTmp, 'docs'), { recursive: true })
  writeFileSync(join(exTmp, 'docs', 'requirements.json'), JSON.stringify({ requirements: [
    { id: 'X1', accept: [{ id: 'X1.a' }] }, { id: 'X2', accept: [{ id: 'X2.a' }] },
  ] }), 'utf8')
  writeFileSync(join(exTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({
    mutations: [
      { id: 'M-X-h', req: 'X1', why: '干净的一条：用户看到的总数少一', file: 'a.ts', find: 'x', replace: 'y' },
    ],
    exemptions: [
      { req: 'X2', scope: '只在额度用完时', why: '夹带的理由：cacheHit 那一支没有可观察的产出', mitigation: 'n/a' },
    ],
  }), 'utf8')
  const ex = runToolBoth('mutate 整跑在只有豁免夹带的树上以退出码 1 结束', 'mutate', [], exTmp, { status: 1 })
  if (ex.ok) named('mutate 整跑开跑前也拦只在豁免 why 里的夹带，只打豁免一侧',
    ex.stderr.includes('1 处夹带实现原文')
      && /豁免一侧 1 处[^\n]*\n\s+豁免 \[X2\]  why 夹带实现原文：cache/.test(ex.stderr)
      && !ex.stderr.includes('变异一侧') && !ex.stderr.includes('M-X-h'),
    ex.stderr)
})

// ---- 整条豁免撞上名下的负片：入口开跑前用 exemptionClashes 拦下（ADR-261）----
group('mutate-exemption-clash-entry', [], () => {
  // 判定是纯函数 exemptionClashes，由需求测试 h-spec 断言、M-H70-bk..bs 与 cm、cn 守着；剩下的那一半是入口真的调了它、
  // 点名哪条豁免撞了名下哪几条变异、`--brief` 一行清单也不打、以 1 结束。入口在自检的验证基础设施闭包里，
  // 指名自检来验的变异会被「自己验自己」拦下；指名需求测试的不被拦，但没有需求测试起到这一处，所以这一半只有这条自检夹具守（ADR-261 第二节）。
  // 一棵树：X1.a 整条豁免、名下一条变异（撞）；X1.b 只豁免一部分、名下也有一条（不撞，不许点名）。
  const clashTmp = join(tmp, 'exemption-clash-entry')
  mkdirSync(join(clashTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(clashTmp, 'docs'), { recursive: true })
  writeFileSync(join(clashTmp, 'docs', 'requirements.json'), JSON.stringify({ requirements: [
    { id: 'X1', accept: [{ id: 'X1.a' }, { id: 'X1.b' }] },
  ] }), 'utf8')
  writeFileSync(join(clashTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({
    mutations: [
      { id: 'M-X-i', req: 'X1.a', why: '用户看到的总数少一', file: 'a.ts', find: 'x', replace: 'y' },
      { id: 'M-X-j', req: 'X1.b', why: '用户看到的总数多一', file: 'a.ts', find: 'y', replace: 'z' },
    ],
    exemptions: [
      { req: 'X1.a', scope: '整条（玩具判据）', why: '没有判定可以认领', mitigation: 'n/a' },
      { req: 'X1.b', scope: '只在额度用完时', why: '这一支没有可观察的产出', mitigation: 'n/a' },
    ],
  }), 'utf8')
  const r = runToolBoth('mutate --brief 在整条豁免撞上名下负片的树上以退出码 1 结束', 'mutate', ['--brief'], clashTmp, { status: 1 })
  if (r.ok) named('mutate 开跑前点名整条豁免撞上的那几条变异，只豁免一部分的不点名',
    r.stderr.includes('1 条判据整条豁免了、名下又有负片')
      && r.stderr.includes('豁免 [X1.a]  范围写的是整条，名下有 M-X-i')
      && !r.stderr.includes('X1.b') && !r.stderr.includes('M-X-j'),
    r.stderr)
  if (r.ok) named('mutate 拒绝整条豁免撞车时 --brief 的清单一行也没打', !r.stdout.includes('每条变异「违反了什么」') && !r.stdout.includes('M-X-'),
    r.stdout)
})

// ---- 变异锚点对着树：入口真的读了目录与目标文件、逐条点名并照判定退出（ADR-70「变异残留」第三片，接线证明）----
group('anchor-residue-entry', [], () => {
  // 判定是纯函数 anchorVerdict（编号重复先报、anchorFaults 的五种、连带），由需求测试 h-mutate 断言、M-H45-* 守着；
  // 剩下的那一半是**入口真的读了变异目录与每条的目标文件、调了判定、逐条点名、照它退出**。
  // 入口这一半不配负片，是选择：指名自检来验的变异会被「自己验自己」拦下；by: test 不被拦，但需求测试不起这个入口，
  // 要负片得另加一组起真 anchors.ts 的需求测试。这里用自检组证接线。期望从 anchorFaults 头上那张表手推，不照入口的输出抄：
  // 只认退出码、汇总那一行的条数、每条那一行开头的编号与文件和那一种的头几个字。
  // 每棵树路径写成字面量（组间共享的扫描只认字面量路径，ADR-134 第二节）；入口每棵起一次，别的不起进程。
  const toy = (dir: string, files: Record<string, string>, catalog?: unknown) => {
    mkdirSync(join(dir, 'scripts', 'check'), { recursive: true })
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, 'utf8')
    if (catalog !== undefined) writeFileSync(join(dir, 'scripts', 'check', 'mutations.json'), JSON.stringify(catalog), 'utf8')
  }
  const fine = { id: 'M-X-e', req: 'X1', why: '干净的一条', file: 'e.ts', find: 'ok()', replace: 'no()' }
  // 坏树：没还原一条（a.ts 里是施加之后的样子）、锚点失效两条（一条和没还原的同在 a.ts，被它连带）、不唯一一条、
  // 目标文件不在一条、分不开一条（删一段的，u.ts 里那段没了），外加干净的一条不该报
  const dirtyTmp = join(tmp, 'anchor-residue')
  toy(dirtyTmp, { 'a.ts': 'return y\n', 'b.ts': 'keep()\n', 'c.ts': 'k = 1\nk = 1\nk = 1\n', 'e.ts': 'ok()\n', 'u.ts': 'z\n' }, { mutations: [
    { id: 'M-X-a', req: 'X1', why: '没还原', file: 'a.ts', find: 'return x', replace: 'return y' },
    { id: 'M-X-f', req: 'X1', why: '被没还原的连带', file: 'a.ts', find: 'x;', replace: 'z;' },
    { id: 'M-X-b', req: 'X1', why: '锚点失效', file: 'b.ts', find: 'gone()', replace: 'went()' },
    { id: 'M-X-c', req: 'X1', why: '不唯一', file: 'c.ts', find: 'k = 1', replace: 'k = 2' },
    { id: 'M-X-d', req: 'X1', why: '目标文件不在', file: 'missing.ts', find: 'x', replace: 'y' },
    { id: 'M-X-u', req: 'X1', why: '删一段的，分不开', file: 'u.ts', find: 'del()\n', replace: '' },
    fine,
  ] })
  const dirty = runToolBoth('anchors 遇到对不上的变异即以退出码 1 结束', 'anchors', [], dirtyTmp, { status: 1 })
  if (dirty.ok) {
    const lines = dirty.stderr.split('\n')
    const said = (id: string, file: string, head: string) => lines.some(l => l.trimStart().startsWith(`${id}  ${file}：${head}`))
    // 自检给子进程预加载的假 fetch 会先往 stderr 打一行，所以认的是那一整行在不在，不认它是不是第一行
    named('anchors 那一行汇总说出对不上的条数', lines.includes('✗ 变异锚点：6 条变异对不上目标文件'), dirty.stderr)
    named('anchors 逐条点名五种对不上的：没还原、锚点失效、不唯一带处数、读不到、分不开',
      said('M-X-a', 'a.ts', '像是没还原') && said('M-X-b', 'b.ts', '锚点失效') && said('M-X-c', 'c.ts', '锚点不止一处')
        && lines.some(l => l.trimStart().startsWith('M-X-c  ') && l.includes('（3 处）'))
        && said('M-X-d', 'missing.ts', '目标文件读不到') && said('M-X-u', 'u.ts', '分不开'), dirty.stderr)
    // 没还原与分不开的都要叫人先看 git diff 再动手（第一片定下的说法）
    named('anchors 有没还原或分不开的时叫人先看 git diff、只撤那一处',
      dirty.stderr.includes('先用 git diff HEAD 看那个文件再动手') && dirty.stderr.includes('只撤那一处'), dirty.stderr)
    named('anchors 有不是被连带的锚点失效时叫人改目录', dirty.stderr.includes('锚点失效、不唯一、读不到的：改那条变异的 file 与 find'), dirty.stderr)
    // 连带的那条要叫人先撤没还原的，别去改它的 find；不在同一个文件里的那条不这么说
    const knocked = (id: string) => lines.some(l => l.trimStart().startsWith(`${id}  `) && l.includes('先撤那一处'))
    named('anchors 和没还原的同在一个文件的那条说先撤没还原的', said('M-X-f', 'a.ts', '锚点失效') && knocked('M-X-f'), dirty.stderr)
    named('anchors 别的文件里的锚点失效不说先撤', !knocked('M-X-b') && !knocked('M-X-c'), dirty.stderr)
    named('anchors 不点名对得上的那条', !dirty.stderr.includes('M-X-e') && !dirty.stdout.includes('M-X-e'), dirty.stderr)
  }
  // 好树：只有干净的那一条，以 0 退出，✓ 那一行带条数
  const cleanTmp = join(tmp, 'anchor-clean')
  toy(cleanTmp, { 'e.ts': 'ok()\n' }, { mutations: [fine] })
  const clean = runToolBoth('anchors 全对得上即以退出码 0 结束', 'anchors', [], cleanTmp)
  if (clean.ok) named('anchors 全对得上时说出条数', clean.stdout.trim().startsWith('✓ 变异锚点：1 条变异'), clean.stdout)
  // 读不到目录：不当成「没有变异、全对得上」
  const noCatalogTmp = join(tmp, 'anchor-no-catalog')
  toy(noCatalogTmp, { 'e.ts': 'ok()\n' })
  const noCatalog = runToolBoth('anchors 读不到变异目录即以退出码 1 结束', 'anchors', [], noCatalogTmp, { status: 1 })
  if (noCatalog.ok) named('anchors 读不到变异目录时说读不到', noCatalog.stderr.includes('读不到'), noCatalog.stderr)
  // 目录读得到、里面是空的一组：同样不当成「零条、全对得上」（键写岔、条目缺字段由需求测试断言判定）
  const noListTmp = join(tmp, 'anchor-no-list')
  toy(noListTmp, { 'e.ts': 'ok()\n' }, { mutations: [] })
  const noList = runToolBoth('anchors 目录里读不出一组变异即以退出码 1 结束', 'anchors', [], noListTmp, { status: 1 })
  if (noList.ok) named('anchors 目录里读不出一组变异时说读不出', noList.stderr.includes('读不出一组变异'), noList.stderr)
  // 只有锚点失效的：不叫人看 git diff（判定说不附那一句，入口照着不打）
  const staleTmp = join(tmp, 'anchor-stale-only')
  toy(staleTmp, { 'b.ts': 'keep()\n' }, { mutations: [{ id: 'M-X-b', req: 'X1', why: '锚点失效', file: 'b.ts', find: 'gone()', replace: 'went()' }] })
  const stale = runToolBoth('anchors 只有锚点失效时以退出码 1 结束', 'anchors', [], staleTmp, { status: 1 })
  if (stale.ok) named('anchors 只有锚点失效时只叫人改目录、不叫人看 git diff',
    stale.stderr.includes('改那条变异的 file 与 find') && !stale.stderr.includes('git diff'), stale.stderr)
  // 编号重复：先报这一种，锚点不往下查（干净的那条复制了一份，锚点本身对得上）
  const dupTmp = join(tmp, 'anchor-dup')
  toy(dupTmp, { 'e.ts': 'ok()\n' }, { mutations: [fine, fine] })
  const dup = runToolBoth('anchors 变异编号重复即以退出码 1 结束', 'anchors', [], dupTmp, { status: 1 })
  if (dup.ok) named('anchors 编号重复时点名那个编号', dup.stderr.includes('1 个编号重复') && dup.stderr.includes('M-X-e  出现不止一次'), dup.stderr)
})

// ---- 准入读物包：入口真的读了真树、出包或一个文件都不写（ADR-202 第六节「第二片：入口」，接线证明）----
group('admission-entry', [], () => {
  // 判定是四个纯函数 —— 需求单 requirementSheet、变异说明 briefSheet、声明扫描 declarationFindings、insideRoot ——
  // 由需求测试 h-admission 断言、M-H202-* 守着；剩下的那一半是**接线**：入口真的读了 docs/requirements.json、
  // scripts/check/mutations.json、scripts/lib/ 与 scripts/providers/ 下（含子目录）的 .ts、skill/ 下（含子目录）的 .md，
  // 先取包目录的真实路径再问 insideRoot，先全部算完、扫完，有一处不出包就一个文件都不写；出了包逐个文件一行、末行汇总，
  // 照判定退出。入口这一半不配负片，理由同 anchor-residue-entry：指名自检来验的变异会被「自己验自己」拦下；by: test 不被拦，
  // 但需求测试不起这个入口，要负片得另加一组起真 admission.ts 的需求测试。这里用自检组证接线。
  // 期望一律从 ADR-202 第二到第六节的原文手推（需求单、变异说明逐字），不照入口的输出抄。
  // 每棵树与每个包目录的路径写成字面量（组间共享的扫描只认字面量路径，ADR-134 第二节）。
  // 玩具树在 tmp 下、没有 .git；入口经 runToolBoth 起，mutationFixtureEnv 给它 GIT_ISOLATED 并把 GIT_CEILING_DIRECTORIES
  // 设成玩具树的父目录 —— 往上找不到仓库，清单要写「无从确认」。
  //
  // 玩具登记表：P1 两条判据、点到名 S2（原文）与 D3（判据），P9 不在登记表里、ADR-15 不认；交点 P1 × D3 声明在 P1、
  // S2 × P1 声明在对面、U6 × S2 与 P1 无关；S2 点到 U6 —— 只走一跳，不收；D3 作废（带一条判据，见下）。
  // 编号用 P/S/D/U：点到名只认 [PSDFU] 打头（ADR-202 第二节第 1 份第 4 条），X 打头的认不出。
  // 入口出包前先过 spec-sync 那一道登记表校验（ADR-202 第十四节第 9 条、第十六节），所以玩具登记表要是一份过得了校验的：
  // 有分类表、cat 与编号前缀一致、点了的决策记录写进 adr 并在 docs/adr 下有那一份、作废的那条也有判据
  const cats = { P: '红线', S: '规格', D: '数据', U: '体验' }
  const reqs = [
    { id: 'P1', cat: 'P', pri: 'P0', text: '用户看到的总数要对，口径与S2一致。', adr: ['ADR-15'],
      accept: [{ id: 'P1.a', text: '总数等于名单行数（P9 不算，ADR-15 也不算）' }, { id: 'P1.b', text: '重复的账号只算一次，不用 D3 的办法' }],
      tension: [{ with: 'D3', ruling: '作废的那条不再生效', adr: 'ADR-9' }] },
    { id: 'S2', cat: 'S', pri: 'P1', text: '名单按分数排，见 U6。', accept: [{ id: 'S2.a', text: '分数高的在前' }],
      tension: [{ with: 'P1', ruling: '排序不改总数' }] },
    { id: 'D3', cat: 'D', pri: 'P1', text: '按昵称去重。', accept: [{ id: 'D3.a', text: '昵称相同的只留一个' }], deprecated: { since: '2026-01-01', why: '换了办法' } },
    { id: 'U6', cat: 'U', pri: 'P2', text: '导出要带表头。', accept: [{ id: 'U6.a', text: '第一行是表头' }],
      tension: [{ with: 'S2', ruling: '表头不参与排序' }] },
  ]
  const sheetWant = [
    '# P1', '', '用户看到的总数要对，口径与S2一致。', '',
    '## 验收标准', '', '- **P1.a** 总数等于名单行数（P9 不算，ADR-15 也不算）', '- **P1.b** 重复的账号只算一次，不用 D3 的办法', '',
    '## 交点', '', '- **P1 × D3**：作废的那条不再生效', '- **S2 × P1**：排序不改总数', '',
    '## 点到名的需求', '', '只走一跳：下面这些是上面的原文里点到名的，它们自己点到的不再往下收。', '',
    '### S2', '', '名单按分数排，见 U6。', '', '- **S2.a** 分数高的在前', '',
    '### D3（已作废）', '', '按昵称去重。', '', '- **D3.a** 昵称相同的只留一个',
  ].join('\n') + '\n'
  // 变异：P10 名下的不收（D1 的包不收 D10 名下的），S2 名下的不收；豁免同理。P1 那条豁免名下有 M-P1-b（req 一字不差），
  // P1.c 那条没有、也没有 scope —— 没有括号那一段
  const mutations = [
    { id: 'M-P1-a', req: 'P1.a', why: '总数比名单行数多一', file: 'scripts/lib/calc.ts', find: 'a + 41', replace: 'a + 42' },
    { id: 'M-P10-a', req: 'P10', why: '别的需求名下的一条', file: 'scripts/lib/calc.ts', find: 'a + 41', replace: 'a + 40' },
    { id: 'M-S2-a', req: 'S2', why: '分数低的排到前面', file: 'scripts/providers/feed.ts', find: 's.trim()', replace: 's' },
    { id: 'M-P1-b', req: 'P1', why: '重复的账号算了两次', file: 'scripts/lib/calc.ts', find: 'a + 41', replace: 'a + 82' },
  ]
  const exemptions = [
    { req: 'P10', scope: '只在别处', why: '别的需求名下的豁免', mitigation: 'n/a' },
    { req: 'P1', scope: '只在名单为空时', why: '空名单这一支没有可观察的产出', mitigation: 'n/a' },
    { req: 'S2', why: '排序这一支没有可观察的产出', mitigation: 'n/a' },
    { req: 'P1.c', why: '导出编码这一支没有可观察的产出', mitigation: 'n/a' },
  ]
  const briefWant = [
    '# 变异集 · P1', '',
    'P1 与 P1.x 名下的变异「违反了什么」，与 `npm run mutate -- --brief` 同一栏；变异改哪个文件、改成什么不在这里。', '',
    '  M-P1-a  [P1.a]  总数比名单行数多一',
    '  M-P1-b  [P1]  重复的账号算了两次',
    '  ⊘     [P1]  名下有负片（只在名单为空时）：空名单这一支没有可观察的产出',
    '  ⊘     [P1.c]  名下无变异：导出编码这一支没有可观察的产出', '',
    '共 2 个变异、2 处显式豁免。',
  ].join('\n') + '\n'
  // 源：带函数体的函数与类方法、带文档注释；同目录一份 .d.ts 不收；scripts/ 顶层入口与 scripts/check/ 不收；skill/ 下的 .txt 不收
  const sources: Record<string, string> = {
    'scripts/lib/calc.ts': '/** 加四十一 */\nexport function f(a: number): number { return a + 41 }\n',
    'scripts/lib/sub/box.ts': 'export class Box {\n  constructor(private n: number) {}\n  twice(): number { return this.n * 2 }\n}\n',
    'scripts/lib/types.d.ts': 'export type T = number\n',
    'scripts/lib/README.md': '不是源码\n',
    'scripts/providers/feed.ts': 'export const LIMIT = 3\nexport function g(s: string): string { return s.trim() }\n',
    'scripts/entry.ts': 'export const entry = () => 1\n',
    'scripts/check/tool.ts': 'export const tool = () => 1\n',
    // 两个名字按码元比与按区域习惯比先后一样（S < t），免得「字典序」两种读法分出两种期望
    'skill/SKILL.md': '# 玩具技能\n\n照 P1 做。\r\n末行没有换行',
    'skill/topics/deep/guide.md': '# 深一层\n\n子目录照搬。\n',
    'skill/notes.txt': '不是 .md\n',
  }
  const toy = (dir: string, catalog: unknown, registry: unknown[] = reqs) => {
    for (const [name, text] of Object.entries(sources)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text, 'utf8')
    }
    mkdirSync(join(dir, 'docs', 'adr'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'adr', 'ADR-9-玩具交点.md'), '# ADR-9 玩具交点\n', 'utf8')
    writeFileSync(join(dir, 'docs', 'adr', 'ADR-15-玩具总数.md'), '# ADR-15 玩具总数\n', 'utf8')
    writeFileSync(join(dir, 'docs', 'requirements.json'), JSON.stringify({ categories: cats, requirements: registry }), 'utf8')
    writeFileSync(join(dir, 'scripts', 'check', 'mutations.json'), JSON.stringify(catalog), 'utf8')
  }
  // 一棵目录下的全部条目（目录带 / 结尾），用来核「一个文件都没写、一个字节都没动」
  const listing = (dir: string): string[] => {
    const out: string[] = []
    const walk = (d: string, rel: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const r = rel === '' ? e.name : `${rel}/${e.name}`
        if (e.isDirectory()) { out.push(`${r}/`); walk(join(d, e.name), r) } else out.push(r)
      }
    }
    if (existsSync(dir)) walk(dir, '')
    return out.sort()
  }
  // 「一个字节都没动」要比字节：listing 只记路径，入口改写了一个已有文件而不增删时它看不出（#484 上 CodeRabbit 第一轮）。
  // 目录条目照留，新冒出来的空目录照样看得见
  const snapshot = (dir: string): string[] => listing(dir).map(p => p.endsWith('/') ? p
    : `${p} ${readFileSync(join(dir, p)).toString('base64')}`)
  const refused = (stderr: string, phrase: string) =>
    stderr.split('\n').some(l => l.startsWith('✗ 准入读物包：') && l.includes(phrase))
  const usage = '用法：npm run admission -- <需求编号> <包目录>'

  const tree = join(tmp, 'admission-tree')
  toy(tree, { mutations, exemptions })
  // 仓库里的一个空目录：仓库外的符号链接指着它（第四例）
  mkdirSync(join(tree, 'empty-target'))
  const treeBefore = snapshot(tree)
  const treeSame = () => isDeepStrictEqual(snapshot(tree), treeBefore)

  // 好树出包
  const pkg = join(tmp, 'admission-pkg')
  const want = [
    '00-清单.md', '01-需求-P1.md',
    '02-签名/scripts/lib/calc.d.ts', '02-签名/scripts/lib/sub/box.d.ts', '02-签名/scripts/providers/feed.d.ts',
    '03-对外文档/skill/SKILL.md', '03-对外文档/skill/topics/deep/guide.md',
    '04-变异集-违反了什么.md',
  ]
  const good = runToolBoth('admission 好树出包即以退出码 0 结束', 'admission', ['P1', pkg], tree)
  if (good.ok) {
    const files = listing(pkg).filter(p => !p.endsWith('/'))
    named('admission 包里正好是清单、需求单、三份签名、两份对外文档、变异说明', isDeepStrictEqual(files, [...want].sort()), files.join('\n'))
    named('admission 出包不往玩具树里写东西', treeSame(), listing(tree).join('\n'))
    const out = good.stdout.split('\n').filter(l => l !== '')
    named('admission 按写入顺序逐个文件打一行', isDeepStrictEqual(out.filter(l => l.startsWith('  ')), want.map(f => `  ${f}`)), good.stdout)
    const tail = (abs: string) => `✓ 准入读物包 · P1 → ${abs}：共 8 个文件（清单 1 · 需求单 1 · 签名 3 · 入口 0 · 对外文档 2 · 变异说明 1）`
    named('admission 末行汇总说出包目录与各份的个数',
      out.length > 0 && (out[out.length - 1] === tail(resolve(pkg)) || (existsSync(pkg) && out[out.length - 1] === tail(realpathSync(pkg)))),
      good.stdout)
    const text = (rel: string) => existsSync(join(pkg, rel)) ? readFileSync(join(pkg, rel), 'utf8') : ''
    named('admission 需求单逐字对得上手推', text('01-需求-P1.md') === sheetWant, text('01-需求-P1.md'))
    named('admission 变异说明逐字对得上手推', text('04-变异集-违反了什么.md') === briefWant, text('04-变异集-违反了什么.md'))
    const sameBytes = (rel: string) => existsSync(join(pkg, '03-对外文档', rel))
      && readFileSync(join(pkg, '03-对外文档', rel)).equals(readFileSync(join(tree, rel)))
    named('admission 对外文档逐字节照搬、子目录照搬', sameBytes('skill/SKILL.md') && sameBytes('skill/topics/deep/guide.md'),
      listing(join(pkg, '03-对外文档')).join('\n'))
    const calc = text('02-签名/scripts/lib/calc.d.ts')
    const box = text('02-签名/scripts/lib/sub/box.d.ts')
    const feed = text('02-签名/scripts/providers/feed.d.ts')
    named('admission 签名里有声明、没有函数体',
      calc.includes('export declare function f(a: number): number;') && calc.includes('加四十一')
        && box.includes('twice(): number;') && feed.includes('export declare function g(s: string): string;')
        && ![calc, box, feed].some(s => s.includes('return') || s.includes('a + 41') || s.includes('this.n') || s.includes('s.trim()')),
      `${calc}\n---\n${box}\n---\n${feed}`)
    const manifest = text('00-清单.md')
    const rows = want.slice(1).filter(rel => {
      const sha = existsSync(join(pkg, rel)) ? sha256(readFileSync(join(pkg, rel), 'utf8')) : ''
      return !manifest.includes(`| \`${rel}\` | \`${sha}\` |`)
    })
    named('admission 清单逐个文件列路径与 SHA256、不列自己', rows.length === 0 && !manifest.includes('| `00-清单.md` |'),
      `对不上的：${rows.join('、')}\n${manifest}`)
    // 包外的接线那一段（ADR-248）：写测试的上下文据它知道哪些自己备、去哪几处找说明，少了它就回到「只能猜」
    named('admission 清单写明包外的接线自己备、去哪找说明',
      manifest.includes('**包外的接线，自己备、标出来。**') && manifest.includes('「能续跑的最小任务目录」')
        && manifest.includes('enrich 没有对外的保存失败注入'), manifest)
    const mlines = manifest.split('\n')
    named('admission 读不到 git 时清单写无从确认、不写干净',
      manifest.includes('出自提交：无从确认') && mlines.some(l => l.includes('工作区') && l.includes('无从确认'))
        && !mlines.some(l => /工作区[：:]\s*干净/.test(l)), manifest)
    named('admission 清单说机器只扫了三种、说只读这个目录',
      manifest.includes('函数体') && manifest.includes('不是声明的语句') && manifest.includes('初始值不是字面量')
        && manifest.includes('只读这个目录'), manifest)
    // 第二节第 0 份点名要有的另外三样：包里不装什么、没核的是什么、不要读仓库也不要照项目说明的路由去读（复核手改删掉这三句都存活过）
    named('admission 清单说包里不装什么、没核什么、不要读仓库',
      manifest.includes('不在包里的') && manifest.includes('测试') && manifest.includes('决策记录')
        && manifest.includes('没核的') && manifest.includes('注释') && manifest.includes('不要读仓库'), manifest)
  }

  // 参数多一个少一个：打用法，什么都不写
  const none = runToolBoth('admission 不带参数即以退出码 2 结束', 'admission', [], tree, { status: 2 })
  if (none.ok) named('admission 不带参数时打用法、不写东西', none.stderr.includes(usage) && treeSame(), none.stderr)
  const argsPkg = join(tmp, 'admission-pkg-args')
  const three = runToolBoth('admission 三个参数即以退出码 2 结束', 'admission', ['P1', argsPkg, '多一个'], tree, { status: 2 })
  if (three.ok) named('admission 三个参数时打用法、不建包目录', three.stderr.includes(usage) && !existsSync(argsPkg) && treeSame(), three.stderr)

  // 包目录在仓库里：相对路径按当前目录（玩具树根）解；等于根也算在里面（根不空，但「在仓库里」先判）
  const inner = runToolBoth('admission 包目录在仓库里即以退出码 2 结束', 'admission', ['P1', 'admission-out'], tree, { status: 2 })
  if (inner.ok) named('admission 包目录在仓库里时拒收、玩具树一个文件不多',
    refused(inner.stderr, '在仓库里') && !existsSync(join(tree, 'admission-out')) && treeSame(), inner.stderr)
  const root = runToolBoth('admission 包目录就是仓库根即以退出码 2 结束', 'admission', ['P1', '.'], tree, { status: 2 })
  if (root.ok) named('admission 包目录等于仓库根时说在仓库里', refused(root.stderr, '在仓库里') && treeSame(), root.stderr)

  // 仓库外的符号链接指着仓库里的空目录：只比字符串会当成「仓库外、已存在而且是空的」而往仓库里写 —— 要先取真实路径
  const link = join(tmp, 'admission-link')
  symlinkSync(join(tree, 'empty-target'), link)
  const linked = runToolBoth('admission 包目录是指进仓库的符号链接即以退出码 2 结束', 'admission', ['P1', link], tree, { status: 2 })
  if (linked.ok) named('admission 先解符号链接再判在不在仓库里',
    refused(linked.stderr, '在仓库里') && readdirSync(join(tree, 'empty-target')).length === 0 && treeSame(), linked.stderr)
  // 链接后面还有一段不存在的：存在的那一部分照样要解
  const below = runToolBoth('admission 包目录在指进仓库的链接下面即以退出码 2 结束', 'admission',
    ['P1', join(tmp, 'admission-link', '新包')], tree, { status: 2 })
  if (below.ok) named('admission 存在的那一部分解了符号链接再判',
    refused(below.stderr, '在仓库里') && readdirSync(join(tree, 'empty-target')).length === 0 && treeSame(), below.stderr)

  // 已存在而且不空：原有内容一个字节不动、不多一个文件
  const full = join(tmp, 'admission-full')
  mkdirSync(full)
  writeFileSync(join(full, 'old.txt'), 'old\n', 'utf8')
  const occupied = runToolBoth('admission 包目录已存在而且不空即以退出码 2 结束', 'admission', ['P1', full], tree, { status: 2 })
  if (occupied.ok) named('admission 包目录不空时拒收、原有内容不动',
    refused(occupied.stderr, '已存在而且不空') && isDeepStrictEqual(listing(full), ['old.txt'])
      && readFileSync(join(full, 'old.txt'), 'utf8') === 'old\n' && treeSame(), occupied.stderr)

  // 编号：登记表里没有、判据编号（按没有处理）、作废
  const missingPkg = join(tmp, 'admission-pkg-missing')
  const missing = runToolBoth('admission 编号不在登记表里即以退出码 2 结束', 'admission', ['P7', missingPkg], tree, { status: 2 })
  if (missing.ok) named('admission 编号不在登记表里时拒收、不建包目录',
    refused(missing.stderr, '需求登记表里没有 P7') && !existsSync(missingPkg) && treeSame(), missing.stderr)
  const criterionPkg = join(tmp, 'admission-pkg-criterion')
  const criterion = runToolBoth('admission 给判据编号即以退出码 2 结束', 'admission', ['P1.a', criterionPkg], tree, { status: 2 })
  if (criterion.ok) named('admission 判据编号按登记表里没有处理、不建包目录',
    refused(criterion.stderr, '需求登记表里没有 P1.a') && !existsSync(criterionPkg) && treeSame(), criterion.stderr)
  const deprecatedPkg = join(tmp, 'admission-pkg-deprecated')
  const gone = runToolBoth('admission 编号已作废即以退出码 2 结束', 'admission', ['D3', deprecatedPkg], tree, { status: 2 })
  if (gone.ok) named('admission 作废的编号拒收、不建包目录',
    refused(gone.stderr, 'D3 已作废') && !existsSync(deprecatedPkg) && treeSame(), gone.stderr)

  // 包目录的路上有东西不对：包目录是个文件、上级是个文件、悬空的符号链接（指进仓库里一个不存在的路径）——
  // 各以 2 退出、一行 ✗、不往哪儿写（复核找到它们原先以 1 退出、打调用栈；1 留给扫出实现）。这几例是看过实现以后加的（ADR-202 第十七节）
  const aFile = join(tmp, 'admission-a-file')
  writeFileSync(aFile, 'x\n', 'utf8')
  const isFile = runToolBoth('admission 包目录是个文件即以退出码 2 结束', 'admission', ['P1', aFile], tree, { status: 2 })
  if (isFile.ok) named('admission 包目录是个文件时拒收、那个文件不动',
    refused(isFile.stderr, '不是目录') && readFileSync(aFile, 'utf8') === 'x\n' && treeSame(), isFile.stderr)
  const underFile = runToolBoth('admission 包目录的上级是个文件即以退出码 2 结束', 'admission', ['P1', join(tmp, 'admission-a-file', 'pkg')], tree, { status: 2 })
  if (underFile.ok) named('admission 包目录的上级是个文件时拒收',
    refused(underFile.stderr, '不是目录') && readFileSync(aFile, 'utf8') === 'x\n' && treeSame(), underFile.stderr)
  const dangling = join(tmp, 'admission-dangling')
  symlinkSync(join(tree, 'not-there'), dangling)
  const hanging = runToolBoth('admission 包目录是悬空的符号链接即以退出码 2 结束', 'admission', ['P1', dangling], tree, { status: 2 })
  if (hanging.ok) named('admission 包目录是悬空的符号链接时拒收、不往链接指的地方写',
    refused(hanging.stderr, '悬空的符号链接') && !existsSync(join(tree, 'not-there')) && treeSame(), hanging.stderr)
  // 变异目录形状不对：豁免不是数组、变异里有 null —— 以 2 退出、点出哪里不对（原先抛 TypeError 以 1 退出）
  const badShapeTree = join(tmp, 'admission-bad-shape')
  toy(badShapeTree, { mutations, exemptions: {} })
  const badShapePkg = join(tmp, 'admission-pkg-bad-shape')
  const badShape = runToolBoth('admission 豁免不是数组即以退出码 2 结束', 'admission', ['P1', badShapePkg], badShapeTree, { status: 2 })
  if (badShape.ok) named('admission 豁免不是数组时拒收、点出来、不建包目录',
    refused(badShape.stderr, 'exemptions 不是数组') && !existsSync(badShapePkg), badShape.stderr)
  const nullItemTree = join(tmp, 'admission-null-item')
  toy(nullItemTree, { mutations: [...mutations, null], exemptions })
  const nullItemPkg = join(tmp, 'admission-pkg-null-item')
  const nullItem = runToolBoth('admission 变异里有 null 即以退出码 2 结束', 'admission', ['P1', nullItemPkg], nullItemTree, { status: 2 })
  if (nullItem.ok) named('admission 变异里有 null 时拒收、点出第几项、不建包目录',
    refused(nullItem.stderr, 'mutations 第 5 项') && !existsSync(nullItemPkg), nullItem.stderr)

  // 少一个输入目录（skill/）：不当成空集合出包，以 2 拒收、不建包目录（#484 上 CodeRabbit 第一轮）
  const noSkillTree = join(tmp, 'admission-no-skill')
  toy(noSkillTree, { mutations, exemptions })
  rmSync(join(noSkillTree, 'skill'), { recursive: true, force: true })
  const noSkillPkg = join(tmp, 'admission-pkg-no-skill')
  const noSkill = runToolBoth('admission 少了 skill 目录即以退出码 2 结束', 'admission', ['P1', noSkillPkg], noSkillTree, { status: 2 })
  if (noSkill.ok) named('admission 少了 skill 目录时拒收、点出来、不建包目录',
    refused(noSkill.stderr, '读不到 skill') && !existsSync(noSkillPkg), noSkill.stderr)
  // 源码引用了仓库外的 .ts：tsc 给它出的声明路径以 .. 起头，照搬会写到包目录外面 —— 以 2 拒收，包目录内外都不写
  const reachTree = join(tmp, 'admission-reach-out')
  toy(reachTree, { mutations, exemptions })
  mkdirSync(join(tmp, 'admission-outside-src'), { recursive: true })
  writeFileSync(join(tmp, 'admission-outside-src', 'far.ts'), 'export const far = 1\n', 'utf8')
  // 路径放进变量再拼：整句写成字面的话，验证者闭包把它当真 import 收进来（h-infra-rules「真闭包里没有磁盘上不存在的路径」）
  const farSpec = '../../../admission-outside-src/far.js'
  writeFileSync(join(reachTree, 'scripts', 'lib', 'near.ts'), `export { far } from '${farSpec}'\n`, 'utf8')
  const reachPkg = join(tmp, 'admission-pkg-reach-out')
  const reach = runToolBoth('admission 源码引用了仓库外的文件即以退出码 2 结束', 'admission', ['P1', reachPkg], reachTree, { status: 2 })
  if (reach.ok) named('admission 声明产出落在仓库外时拒收、包目录内外都不写',
    refused(reach.stderr, '落在仓库外') && !existsSync(reachPkg)
      && isDeepStrictEqual(listing(join(tmp, 'admission-outside-src')), ['far.ts']), reach.stderr)
  // 源码引用了仓库里、两个源目录之外的 .ts（scripts/check/ 下的）：tsc 也给它出声明，那不是签名 —— 以 2 拒收、不建包目录（#484 上 CodeRabbit 第二轮）
  const strayTree = join(tmp, 'admission-stray')
  toy(strayTree, { mutations, exemptions })
  mkdirSync(join(strayTree, 'scripts', 'check'), { recursive: true })
  writeFileSync(join(strayTree, 'scripts', 'check', 'private.ts'), 'export const secret = 1\n', 'utf8')
  // 路径放进变量再拼，理由同上一条
  const straySpec = '../check/private.js'
  writeFileSync(join(strayTree, 'scripts', 'lib', 'near.ts'), `export { secret } from '${straySpec}'\n`, 'utf8')
  const strayPkg = join(tmp, 'admission-pkg-stray')
  const strayRun = runToolBoth('admission 源码引用了源目录之外的仓库文件即以退出码 2 结束', 'admission', ['P1', strayPkg], strayTree, { status: 2 })
  if (strayRun.ok) named('admission 声明产出不在源目录里时拒收、点出那份声明、不建包目录',
    refused(strayRun.stderr, '不在源目录里') && strayRun.stderr.includes('scripts/check/private.d.ts') && !existsSync(strayPkg), strayRun.stderr)

  // 有 git 的树：清单写出 HEAD 的提交与工作区干不干净；包目录是已存在的空目录照常出包（契约是「不存在或是空的」）。
  // 复核手改把干净与不干净写反、把提交写成 HEAD~1 都存活过 —— 那时玩具树全没有 git
  const gitTree = join(tmp, 'admission-git')
  toy(gitTree, { mutations, exemptions })
  const gitOk = (...args: string[]): string | undefined => {
    const r = fixtureGit(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: gitTree })
    if (r.status === 0) return r.stdout.trim()
    failed++; console.error(`  ✗ admission 有 git 的玩具树${SELFCHECK_FIXTURE_MARK}：git ${args.join(' ')}：${r.error ?? r.stderr}`)
    return undefined
  }
  const gitHead = gitOk('init', '--quiet', '-b', 'main') !== undefined && gitOk('add', '-A') !== undefined
    && gitOk('commit', '--quiet', '-m', 'one') !== undefined && gitOk('commit', '--quiet', '--allow-empty', '-m', 'two') !== undefined
    ? gitOk('rev-parse', 'HEAD') : undefined
  if (gitHead !== undefined) {
    const emptyPkg = join(tmp, 'admission-pkg-empty')
    mkdirSync(emptyPkg)
    const clean = runToolBoth('admission 有 git、包目录是空目录时照常出包', 'admission', ['P1', emptyPkg], gitTree)
    const cleanManifest = existsSync(join(emptyPkg, '00-清单.md')) ? readFileSync(join(emptyPkg, '00-清单.md'), 'utf8') : ''
    if (clean.ok) named('admission 清单写出 HEAD 的提交、工作区干净',
      cleanManifest.includes(`出自提交：${gitHead}`) && /工作区[：:]\s*干净/.test(cleanManifest) && existsSync(join(emptyPkg, '01-需求-P1.md')),
      cleanManifest.slice(0, 300))
    writeFileSync(join(gitTree, 'skill', 'draft.txt'), '没提交\n', 'utf8')
    const dirtyPkg = join(tmp, 'admission-pkg-dirty')
    const dirty = runToolBoth('admission 有没提交的改动时照常出包', 'admission', ['P1', dirtyPkg], gitTree)
    const dirtyManifest = existsSync(join(dirtyPkg, '00-清单.md')) ? readFileSync(join(dirtyPkg, '00-清单.md'), 'utf8') : ''
    if (dirty.ok) named('admission 有没提交的改动时清单说对不上、不说干净',
      dirtyManifest.includes(`出自提交：${gitHead}`) && dirtyManifest.includes('有没提交的改动') && !/工作区[：:]\s*干净/.test(dirtyManifest),
      dirtyManifest.slice(0, 300))
    // 没提交的那份进包的文档被 .gitignore 挡着、仓库又配了不列未跟踪的：照样说对不上（#484 上 CodeRabbit 第一轮）
    rmSync(join(gitTree, 'skill', 'draft.txt'))
    writeFileSync(join(gitTree, '.git', 'info', 'exclude'), 'skill/hidden.md\n', 'utf8')
    writeFileSync(join(gitTree, 'skill', 'hidden.md'), '# 没提交、被忽略\n', 'utf8')
    if (gitOk('config', 'status.showUntrackedFiles', 'no') !== undefined) {
      const hiddenPkg = join(tmp, 'admission-pkg-hidden')
      const hidden = runToolBoth('admission 进包的文件被忽略时照常出包', 'admission', ['P1', hiddenPkg], gitTree)
      const hiddenManifest = existsSync(join(hiddenPkg, '00-清单.md')) ? readFileSync(join(hiddenPkg, '00-清单.md'), 'utf8') : ''
      if (hidden.ok) named('admission 进包的文件被忽略、仓库不列未跟踪的时清单仍说对不上',
        existsSync(join(hiddenPkg, '03-对外文档', 'skill', 'hidden.md')) && hiddenManifest.includes('有没提交的改动')
          && !/工作区[：:]\s*干净/.test(hiddenManifest), hiddenManifest.slice(0, 300))
    }
  }

  // 登记表没过校验（需求编号重复）：不出包、以 2 退出，点出是哪一处 —— 不然点到名的那条会出两块（第十四节第 9 条）
  const dupReqTree = join(tmp, 'admission-dup-req')
  toy(dupReqTree, { mutations, exemptions }, [...reqs, reqs[1]])
  const dupReqPkg = join(tmp, 'admission-pkg-dup-req')
  const dupReq = runToolBoth('admission 登记表没过校验即以退出码 2 结束', 'admission', ['P1', dupReqPkg], dupReqTree, { status: 2 })
  if (dupReq.ok) named('admission 登记表没过校验时拒收、点出问题、不建包目录',
    refused(dupReq.stderr, '登记表') && dupReq.stderr.includes('S2 编号重复') && !existsSync(dupReqPkg), dupReq.stderr)
  // 变异目录里编号重复：不出包、以 2 退出，点出那个编号（ADR-34 第 90 行那一类：读变异编号的地方都先过 duplicateIds）
  const dupMutTree = join(tmp, 'admission-dup-mut')
  toy(dupMutTree, { mutations: [...mutations, mutations[0]], exemptions })
  const dupMutPkg = join(tmp, 'admission-pkg-dup-mut')
  const dupMut = runToolBoth('admission 变异编号重复即以退出码 2 结束', 'admission', ['P1', dupMutPkg], dupMutTree, { status: 2 })
  if (dupMut.ok) named('admission 变异编号重复时拒收、点出那个编号、不建包目录',
    refused(dupMut.stderr, '编号重复') && dupMut.stderr.includes('M-P1-a') && !existsSync(dupMutPkg), dupMut.stderr)

  // 夹带：P1 名下 300 条变异的「违反了什么」都夹带运算符 —— 拒收后退出不能截断，最后一条那一行也得在；
  // S2、P10 名下夹带的不算（不收进包的不扫）。签名是干净的，所以 n 就是 300
  const leakTree = join(tmp, 'admission-leak')
  const num = (i: number) => String(i).padStart(3, '0')
  const leaky = Array.from({ length: 300 }, (_, k) =>
    ({ id: `M-P1-${num(k + 1)}`, req: 'P1', why: `第 ${k + 1} 条：总数 ?? 零`, file: 'scripts/lib/calc.ts', find: 'a + 41', replace: 'a' }))
  toy(leakTree, { mutations: [...leaky,
    { id: 'M-S2-z', req: 'S2', why: '分数 ?? 零', file: 'scripts/providers/feed.ts', find: 's.trim()', replace: 's' },
    { id: 'M-P10-z', req: 'P10', why: '别处 ?? 零', file: 'scripts/lib/calc.ts', find: 'a + 41', replace: 'a' }],
  exemptions: [] })
  const leakBefore = snapshot(leakTree)
  const leakPkg = join(tmp, 'admission-pkg-leak')
  const leak = runToolBoth('admission 变异说明夹带实现原文即以退出码 1 结束', 'admission', ['P1', leakPkg], leakTree, { status: 1 })
  const lines = leak.ok ? leak.stderr.split('\n') : []
  const head = lines.findIndex(l => l.startsWith('✗ 准入读物包：扫出 300 处实现，不出包'))
  // 以 1 退出的不只是拒收：入口起不来、崩了也是 1。汇总那一行都没有就是没走到拒收 —— 照进程失败报（带记号），
  // 下面几条不判：不然「不建包目录」「不算别处的」会对着一个没跑起来的入口空着绿
  if (leak.ok && head < 0) {
    failed++
    console.error(`  ✗ admission 变异说明夹带实现原文即以退出码 1 结束${SELFCHECK_PROCESS_MARK}：以 1 退出，却没有「扫出 300 处实现」那一行 —— `
      + `没走到拒收\n${leak.stderr.split('\n').slice(-12).join('\n')}`)
  }
  if (leak.ok && head >= 0) {
    const items = lines.slice(head + 1).filter(l => l.includes('夹带实现原文'))
    const wantItems = leaky.map(m => `  ${m.id} 的「违反了什么」夹带实现原文：??`)
    named('admission 夹带时汇总说出处数、逐处一行、一行不少', isDeepStrictEqual(items, wantItems),
      `认出 ${items.length} 行；末三行：\n${lines.slice(-3).join('\n')}`)
    named('admission 不收进包的变异夹带不算', !leak.stderr.includes('M-S2-z') && !leak.stderr.includes('M-P10-z'), leak.stderr.slice(-400))
    named('admission 夹带时不建包目录、玩具树不动', !existsSync(leakPkg) && isDeepStrictEqual(snapshot(leakTree), leakBefore),
      listing(leakPkg).join('\n'))
  }

  // 入口脚本（ADR-208）：package.json 里命令指到的 scripts/*.ts 不导出函数，包里给它一份只有 import 的签名 ——
  // 只抄指到两个源目录的 import 原文，指到别处的（检查链）不抄，函数体与别的语句一行不带。
  // import 的路径放进变量再拼：写成字面的话，验证者闭包会把它当成本文件的真引用收进去（ADR-202 第十七节）
  const entryTree = join(tmp, 'admission-entry-tree')
  toy(entryTree, { mutations, exemptions })
  const libSpec = './lib/calc.js', checkSpec = './check/tool.js'
  writeFileSync(join(entryTree, 'scripts', 'run.ts'), `import { f } from '${libSpec}'\nimport { tool } from '${checkSpec}'\n`
    + 'const answer = f(1) + tool()\nconsole.log(answer)\n', 'utf8')
  // also 那一条写成带 ./ 的形式：这种写法也要出那一份（#489 上 CodeRabbit 第一轮，接线由这里实跑验）
  writeFileSync(join(entryTree, 'package.json'), JSON.stringify({ scripts: {
    run: 'tsx scripts/run.ts', also: 'tsx ./scripts/also.ts', test: 'tsx scripts/test.ts', tool: 'tsx scripts/check/tool.ts' } }), 'utf8')
  writeFileSync(join(entryTree, 'scripts', 'also.ts'), `import { f } from '${libSpec}'\nf(2)\n`, 'utf8')
  const entryPkg = join(tmp, 'admission-pkg-entry')
  const withEntry = runToolBoth('admission 有入口脚本的树出包即以退出码 0 结束', 'admission', ['P1', entryPkg], entryTree)
  if (withEntry.ok) {
    const sheetPath = join(entryPkg, '02-签名', 'scripts', 'run.d.ts')
    const sheet = existsSync(sheetPath) ? readFileSync(sheetPath, 'utf8') : ''
    named('admission 入口那一份只抄指到源目录的 import，检查链的 import、函数调用与别的语句都不带',
      sheet.includes(`import { f } from '${libSpec}'`) && !sheet.includes(checkSpec) && !sheet.includes('answer') && !sheet.includes('console'),
      sheet || listing(entryPkg).join('\n'))
    named('admission 只给命令指到的入口出那一份：scripts/entry.ts 不在命令里、scripts/test.ts 与检查链不算',
      isDeepStrictEqual(listing(join(entryPkg, '02-签名', 'scripts')).filter(p => !p.startsWith('lib/') && !p.startsWith('providers/')), ['also.d.ts', 'run.d.ts']),
      listing(join(entryPkg, '02-签名', 'scripts')).join('\n'))
    const entryOut = withEntry.stdout.split('\n').filter(l => l !== '')
    named('admission 末行汇总里单列入口的个数', (entryOut[entryOut.length - 1] ?? '').includes('签名 3 · 入口 2 · 对外文档 2'), withEntry.stdout)
    const entryManifest = existsSync(join(entryPkg, '00-清单.md')) ? readFileSync(join(entryPkg, '00-清单.md'), 'utf8') : ''
    named('admission 清单列出入口那一份、说它只有 import', entryManifest.includes('| `02-签名/scripts/run.d.ts` |') && entryManifest.includes('| `02-签名/scripts/also.d.ts` |') && entryManifest.includes('入口脚本'),
      entryManifest)
  }
  // 命令指到不存在的入口：不出包、以 2 退出、点出是哪一个
  const ghostTree = join(tmp, 'admission-ghost-entry')
  toy(ghostTree, { mutations, exemptions })
  writeFileSync(join(ghostTree, 'package.json'), JSON.stringify({ scripts: { gone: 'tsx scripts/gone.ts' } }), 'utf8')
  const ghostPkg = join(tmp, 'admission-pkg-ghost')
  const ghost = runToolBoth('admission 命令指到不存在的入口即以退出码 2 结束', 'admission', ['P1', ghostPkg], ghostTree, { status: 2 })
  if (ghost.ok) named('admission 命令指到不存在的入口时拒收、点出是哪一个、不建包目录',
    refused(ghost.stderr, '不存在的入口') && ghost.stderr.includes('scripts/gone.ts') && !existsSync(ghostPkg), ghost.stderr)
})

// ---- 变异锚点读暂存区：入口真的读了 git 暂存区与 HEAD（ADR-70「变异残留：暂存区」第五片，接线证明）----
group('anchor-staged-entry', [], () => {
  // 判定是纯函数 stagedResidue 与 notARepo，由需求测试 h-mutate 断言、M-H45-ah…an 守着；剩下的那一半是**入口真的
  // 读了暂存区与 HEAD、交给判定、点名、照它退出，git 读不到时分得开不是仓库与坏了**。不配负片的理由同 anchor-residue-entry。
  // 夹具的 git 经 git 夹具模块起（ADR-222），入口的 git 用 GIT_ISOLATED（见 mutationFixtureEnv 上面那段）：入口经 runToolBoth 起，自动带上
  const git = (cwd: string, ...args: string[]): boolean => {
    const r = fixtureGit(args, { cwd })
    if (r.status === 0) return true
    failed++; console.error(`  ✗ 暂存区夹具${SELFCHECK_FIXTURE_MARK}：${cwd} 里 git ${args.join(' ')}：${r.error ?? r.stderr}`)
    return false
  }
  // 建一个仓库，包放在带空格与中文的子目录里（钉住入口按当前目录给路径），files 与目录都提交进 HEAD
  const repo = (root: string, pkg: string, files: Record<string, string>, catalog: unknown): boolean => {
    mkdirSync(join(pkg, 'scripts', 'check'), { recursive: true })
    for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(pkg, name)), { recursive: true }); writeFileSync(join(pkg, name), text, 'utf8') }
    writeFileSync(join(pkg, 'scripts', 'check', 'mutations.json'), JSON.stringify(catalog), 'utf8')
    return git(root, 'init', '--quiet', '-b', 'main') && git(root, 'config', 'user.name', 'Anchor fixture')
      && git(root, 'config', 'user.email', 'fixture@example.invalid') && git(root, 'add', '-A') && git(root, 'commit', '--quiet', '-m', 'fixture')
  }
  const fine = { id: 'M-X-e', req: 'X1', why: '干净的一条', file: 'e.ts', find: 'ok()', replace: 'no()' }
  const back = { id: 'M-X-s', req: 'X1', why: '暂存过的', file: '目 录/中 文.ts', find: 'return x', replace: 'return y' }
  // 变异 git add 过、工作树那一处后来按回去了：工作树对得上，暂存区里是施加之后的样子
  const stagedRoot = join(tmp, 'anchor-staged')
  const stagedPkg = join(stagedRoot, '子 包')
  const target = join(stagedPkg, '目 录', '中 文.ts')
  if (repo(stagedRoot, stagedPkg, { '目 录/中 文.ts': 'return x\n', 'e.ts': 'ok()\n' }, { mutations: [back, fine] })) {
    writeFileSync(target, 'return y\n', 'utf8')
    const ready = git(stagedRoot, 'add', '-A')
    writeFileSync(target, 'return x\n', 'utf8')
    const staged = ready ? runToolBoth('anchors 暂存区里躺着变异即以退出码 1 结束', 'anchors', [], stagedPkg, { status: 1 }) : undefined
    if (staged?.ok) {
      const lines = staged.stderr.split('\n')
      named('anchors 点名暂存区里没还原的那条', lines.some(l => l.trimStart().startsWith('M-X-s  目 录/中 文.ts：暂存区里像是没还原')), staged.stderr)
      named('anchors 暂存区那一块汇总说出条数', lines.includes('✗ 变异锚点：暂存区里 1 条变异是施加之后的样子，下一次 git commit 会把它带进去'), staged.stderr)
      named('anchors 暂存区里的叫人看 git diff --cached、只撤那一处、两边都撤',
        staged.stderr.includes('git diff --cached') && staged.stderr.includes('git restore --staged -p') && staged.stderr.includes('两边都要撤'), staged.stderr)
      named('anchors 不点名暂存区里对得上的那条', !staged.stderr.includes('M-X-e'), staged.stderr)
    }
  }
  // 改完还没 git add：暂存区与 HEAD 同是旧代码，新写的删一段的变异在那里本来就分不开 —— 不是暂存了变异
  const pendingTmp = join(tmp, 'anchor-unstaged-edit')
  if (repo(pendingTmp, pendingTmp, { 'n.ts': 'z\n', 'e.ts': 'ok()\n' }, { mutations: [fine] })) {
    writeFileSync(join(pendingTmp, 'n.ts'), 'del()\nz\n', 'utf8')
    writeFileSync(join(pendingTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [fine,
      { id: 'M-X-n', req: 'X1', why: '新写的删一段', file: 'n.ts', find: 'del()\n', replace: '' }] }), 'utf8')
    const pending = runToolBoth('anchors 改完还没 git add 时以退出码 0 结束', 'anchors', [], pendingTmp)
    if (pending.ok) named('anchors 改完还没 git add 时说暂存区也查过', pending.stdout.includes('2 条变异') && pending.stdout.includes('暂存区也查过'), pending.stdout)
  }
  // HEAD 里还没有的新文件：暂存了一版旧稿、工作树里写上那段并登记删一段的变异。暂存区里没那段 —— 是旧稿还是变异暂存了
  // 分不开：不报错（以 0 退出），也不说「暂存区也查过」，单起一行说认不准、点名、叫人看 git diff --cached（#460 上 CodeRabbit 第一轮）
  const freshTmp = join(tmp, 'anchor-new-file')
  if (repo(freshTmp, freshTmp, { 'e.ts': 'ok()\n' }, { mutations: [fine] })) {
    writeFileSync(join(freshTmp, 'n.ts'), 'z\n', 'utf8')
    const drafted = git(freshTmp, 'add', 'n.ts')
    writeFileSync(join(freshTmp, 'n.ts'), 'del()\nz\n', 'utf8')
    writeFileSync(join(freshTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [fine,
      { id: 'M-X-n', req: 'X1', why: '新文件里删一段', file: 'n.ts', find: 'del()\n', replace: '' }] }), 'utf8')
    const fresh = drafted ? runToolBoth('anchors 新文件里暂存区认不准时以退出码 0 结束', 'anchors', [], freshTmp) : undefined
    if (fresh?.ok) {
      named('anchors 新文件里认不准的单起一行点名、叫人看 git diff --cached',
        fresh.stdout.includes('⚠ 变异锚点：暂存区里 1 条在 HEAD 里还没有的新文件里认不准')
        && fresh.stdout.includes('M-X-n  n.ts：暂存区里认不准') && fresh.stdout.includes('git diff --cached'), fresh.stdout)
      named('anchors 新文件里认不准时不说暂存区也查过', !fresh.stdout.includes('✓') && !fresh.stdout.includes('暂存区也查过'), fresh.stdout)
    }
  }
  // 不是 git 仓库：暂存区那一步不做，照实说没查，以 0 退出。「不是」要真的不是：往上哪一层有 .git，那一跑读到的是别人的仓库
  const noRepoTmp = join(tmp, 'anchor-no-repo')
  mkdirSync(join(noRepoTmp, 'scripts', 'check'), { recursive: true })
  writeFileSync(join(noRepoTmp, 'e.ts'), 'ok()\n', 'utf8')
  writeFileSync(join(noRepoTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [fine] }), 'utf8')
  const outer: string[] = []
  for (let p = noRepoTmp; outer.length === 0; p = dirname(p)) {
    if (existsSync(join(p, '.git'))) outer.push(join(p, '.git'))
    if (dirname(p) === p) break
  }
  if (outer.length > 0) { failed++; console.error(`  ✗ 暂存区夹具${SELFCHECK_FIXTURE_MARK}：${noRepoTmp} 不该在任何 git 仓库里，找到了 ${outer[0]}`) } else {
    const noRepo = runToolBoth('anchors 不是 git 仓库时以退出码 0 结束', 'anchors', [], noRepoTmp)
    if (noRepo.ok) named('anchors 不是 git 仓库时说暂存区没查', noRepo.stdout.includes('不是 git 仓库，暂存区没查'), noRepo.stdout)
  }
  // git 坏了（.git 是个读不出的文件）：不当成不是仓库，以 1 退出并带出 git 的原话
  const brokenTmp = join(tmp, 'anchor-broken-git')
  mkdirSync(join(brokenTmp, 'scripts', 'check'), { recursive: true })
  writeFileSync(join(brokenTmp, 'e.ts'), 'ok()\n', 'utf8')
  writeFileSync(join(brokenTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [fine] }), 'utf8')
  writeFileSync(join(brokenTmp, '.git'), '不是 gitdir 那一行\n', 'utf8')
  const broken = runToolBoth('anchors git 读不到暂存区即以退出码 1 结束', 'anchors', [], brokenTmp, { status: 1 })
  if (broken.ok) named('anchors git 坏了时说读不到暂存区并带出 git 的原话',
    broken.stderr.includes('git 读不到暂存区') && broken.stderr.includes('fatal:') && !broken.stdout.includes('✓'), broken.stderr + broken.stdout)
  // 目标文件名里带换行：cat-file --batch 一行写不下它，不起 git、整步算读不到、以 1 退出，不打 ✓ —— 按读不到的那一个算的话，
  // 暂存区里躺着的变异会被当成不在暂存区放过（#460 上 CodeRabbit 第三轮）
  const nlTmp = join(tmp, 'anchor-newline-name')
  const nl = { id: 'M-X-l', req: 'X1', why: '文件名带换行', file: 'n\nl.ts', find: 'ok()', replace: 'no()' }
  if (repo(nlTmp, nlTmp, { 'n\nl.ts': 'ok()\n' }, { mutations: [nl] })) {
    const odd = runToolBoth('anchors 目标文件名带换行时以退出码 1 结束', 'anchors', [], nlTmp, { status: 1 })
    if (odd.ok) named('anchors 目标文件名带换行时说读不到暂存区、不打 ✓',
      odd.stderr.includes('git 读不到暂存区') && odd.stderr.includes('带换行') && !odd.stdout.includes('✓'), odd.stderr + odd.stdout)
  }
})

// ---- 变异负载闸门对着真仓库：入口真的读了清单、主干实测文件、PR 基线与提交信息（ADR-203，接线证明）----
group('shard-load-entry', [], () => {
  // 判定是纯函数（shardLoadGate、shardPlan、pileSeconds、growthWaivers、mainCostWeights），由需求测试 h-shard-load、h-jobs 断言、
  // M-H203-*、M-H254-* 守着；剩下的那一半是**入口真的读了环境变量指着的主干实测、照变异一步的路由与那份秒数算了每一份、真的从 git 读了
  // PR 基线那份清单与这条分支自己的提交信息、真的读了 check.yml 与 package.json 核接线，照判定退出**。不配负片的理由同 anchor-residue-entry。
  // 玩具仓库：四组需求测试各一条断言（CI 上分四份，ADR-262）；主干实测里没有这四组（只有别的几种配置），都按默认值（一摞 = 1 + 条数），
  // 主干上四组各 10 条 —— 四份各 11 秒。
  // 期望从这几个数手推：PR 上第 1 组加 1 条 → 12 / 11 / 11 / 11，总 45 比 44 涨 2.3%；四组各加 1 条 → 48 比 44 涨 9.1%。
  const git = (cwd: string, ...args: string[]): boolean => {
    const r = fixtureGit(args, { cwd })
    if (r.status === 0) return true
    failed++; console.error(`  ✗ 负载闸门夹具${SELFCHECK_FIXTURE_MARK}：${cwd} 里 git ${args.join(' ')}：${r.error ?? r.stderr}`)
    return false
  }
  // 接线核对把工作流与钉死的样子逐行比（workflowWiringFaults）：玩具仓库照抄这棵树的 check.yml 与 package.json 的 check 那一串，
  // 读不到就当夹具没造对。jobs 不是 '6' 时把变异那一步的 worker 数改掉，用来造「接线对不上」
  const realCheck = ((): string => { try { return String((JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: { check: unknown } }).scripts.check) } catch { return '' } })()
  const realWorkflow = ((): string => { try { return readFileSync(join('.github', 'workflows', 'check.yml'), 'utf8') } catch { return '' } })()
  if (realCheck === '' || realWorkflow === '') { failed++; console.error(`  ✗ 负载闸门夹具${SELFCHECK_FIXTURE_MARK}：读不到这棵树的 package.json 或 .github/workflows/check.yml`) }
  const check = realCheck
  const workflow = (jobs: string) => realWorkflow.replace("MUTATE_JOBS: '6'", `MUTATE_JOBS: '${jobs}'`)
  const muts = (per: readonly number[]) => ({ mutations: per.flatMap((n, g) => Array.from({ length: n }, (_unused, i) =>
    ({ id: `M-T-${g + 1}-${i}`, req: 'X', why: 'w', file: 'a.ts', find: 'a', replace: 'b', by: 'test', kills: [`甲${g + 1}`] }))) })
  // 主干实测（mainCostWeights 认的那种文件）：取自一跑分三份的主干（份数与这一跑的四份不同也照收，ADR-262），三份报告各有别的几种配置，需求测试的默认 = 一次基线 1 秒、一条 1 秒，自检的 10 与 10
  const costSha = 'a'.repeat(40)
  const costRow = (key: string, by: string, ms: number) =>
    ({ key, route: { by }, baselineTimes: { x: { samples: 1, totalMs: ms } }, mutationTimes: { x: { samples: 1, totalMs: ms } } })
  const costSeg = (rows: unknown[]) => `2026-11-28T00:00:00.0Z MUTATION_COST_JSON ${JSON.stringify({ kind: 'summary', report: { identity: { headSha: costSha, state: 'succeeded' }, complete: true, rows } })}`
  const costs = join(tmp, 'shard-load-costs.txt')
  writeFileSync(costs, [JSON.stringify({ schema: 'main-mutation-costs/v1', run: 42, headSha: costSha, shards: 3 }),
    costSeg([costRow('["test",["z1"]]', 'test', 1000)]), costSeg([costRow('["test",["z2"]]', 'test', 1000)]),
    costSeg([costRow('["test",["z3"]]', 'test', 1000), costRow('["selfcheck",["s"]]', 'selfcheck', 10000)]), ''].join('\n'), 'utf8')
  const unavailable = join(tmp, 'shard-load-costs-unavailable.txt')
  writeFileSync(unavailable, `${JSON.stringify({ schema: 'main-mutation-costs/v1', unavailable: '主干最近 20 跑里没有一跑各份变异齐了、都绿' })}\n`, 'utf8')
  // 起负载闸门：costsAt 是给 MUTATION_MAIN_COSTS 的值，undefined 就是不设（本地）
  const gate = (label: string, cwd: string, costsAt: string | undefined, expect?: { status: number }) =>
    runBoth(label, [S(SELFCHECK_TOOLS['shard-load'])], cwd, expect, { ...mutationFixtureEnv('shard-load', [], cwd), [MAIN_COSTS_ENV]: costsAt })
  const write = (dir: string, per: readonly number[], jobs = '6') => {
    mkdirSync(join(dir, 'scripts', 'check'), { recursive: true })
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(dir, 'scripts', 'test.ts'), "const GROUPS = [{ id: 'g1', needs: [] }, { id: 'g2', needs: [] }, { id: 'g3', needs: [] }, { id: 'g4', needs: [] }]\n"
      + [1, 2, 3, 4].map(g => `await group('g${g}', () => { eq('甲${g}', 1, 1) })\n`).join(''), 'utf8')
    writeFileSync(join(dir, 'scripts', 'check', 'selfcheck.ts'), "group('s1', [], () => { named('乙', true) })\n", 'utf8')
    writeFileSync(join(dir, 'scripts', 'check', 'mutations.json'), JSON.stringify(muts(per)), 'utf8')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { check } }), 'utf8')
    writeFileSync(join(dir, '.github', 'workflows', 'check.yml'), workflow(jobs), 'utf8')
  }
  const commit = (dir: string, message: string) => git(dir, 'add', '-A') && git(dir, 'commit', '--quiet', '-m', message)
  // 主干上四组各 10 条；origin/main 指着它。onBranch 为真时从这里拉一条分支（PR），否则直接在主干上往下提交
  const repo = (dir: string, onBranch: boolean): boolean => {
    write(dir, [10, 10, 10, 10])
    return git(dir, 'init', '--quiet', '-b', 'main') && git(dir, 'config', 'user.name', 'Shard fixture')
      && git(dir, 'config', 'user.email', 'fixture@example.invalid') && commit(dir, 'base')
      && git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD') && (!onBranch || git(dir, 'switch', '--quiet', '-c', 'topic'))
  }
  const report = (out: string) => out.split('\n').find(l => l.startsWith('变异负载（')) ?? ''

  // PR 上加 1 条：三道都没越线，以 0 退出，报数行按手推的数
  const greenTmp = join(tmp, 'shard-load-green')
  if (repo(greenTmp, true)) {
    write(greenTmp, [11, 10, 10, 10])
    if (commit(greenTmp, 'add one')) {
      const green = gate('shard-load PR 上没越线即以退出码 0 结束', greenTmp, costs)
      if (green.ok) {
        named('shard-load 报数行按主干实测与 PR 基线算出每份、涨幅，说出取自哪一跑',
          report(green.stdout).includes('按主干 run 42、提交 aaaaaaa 的实测') && report(green.stdout).includes('4 份 12 / 11 / 11 / 11') && report(green.stdout).includes('总 45 秒，比 PR 基线 +1 秒（+2.3%'), green.stdout)
        named('shard-load 没越线时没有一行以 ✗ 开头', !green.stdout.split('\n').some(l => l.startsWith('✗')), green.stdout)
      }
    }
  }
  // 当前树的变异目录编号重复：读取函数拒，算不出每一份的秒数，以 1 退出（ADR-242）
  const dupTmp = join(tmp, 'shard-load-dup')
  if (repo(dupTmp, true)) {
    const one = muts([1, 0, 0, 0]).mutations[0]
    writeFileSync(join(dupTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [one, one] }), 'utf8')
    if (commit(dupTmp, 'dup')) {
      const dup = gate('shard-load 变异目录编号重复即以退出码 1 结束', dupTmp, costs, { status: 1 })
      if (dup.ok) named('shard-load 变异目录编号重复时说算不出、点名那个编号',
        dup.stdout.includes('当前树算不出每一份的秒数（变异目录里编号重复：M-T-1-0）'), dup.stdout)
    }
  }
  // PR 上四组各加 1 条：涨 9.1%，红，点名那一道
  const growTmp = join(tmp, 'shard-load-grow')
  if (repo(growTmp, true)) {
    write(growTmp, [11, 11, 11, 11])
    if (commit(growTmp, 'add four')) {
      const grow = gate('shard-load PR 上涨过 5% 即以退出码 1 结束', growTmp, costs, { status: 1 })
      if (grow.ok) named('shard-load 涨过 5% 时那一行说涨了多少', grow.stdout.split('\n').some(l => l.startsWith('✗ 一次涨太多') && l.includes('9.1%')), grow.stdout)
    }
  }
  // 同一个涨法，这条分支自己的提交信息末段写了豁免：以 0 退出，记下理由原文
  const waiveTmp = join(tmp, 'shard-load-waive')
  if (repo(waiveTmp, true)) {
    write(waiveTmp, [11, 11, 11, 11])
    if (commit(waiveTmp, 'add four\n\nmutation-growth-ok: 四组各补一条负片')) {
      const waive = gate('shard-load 写了涨幅豁免即以退出码 0 结束', waiveTmp, costs)
      if (waive.ok) named('shard-load 豁免那一行带着从提交信息读出的理由', waive.stdout.includes('已豁免') && waive.stdout.includes('四组各补一条负片'), waive.stdout)
    }
  }
  // 同一个涨法直接提交在主干上（HEAD 就是 origin/main）：只报数，以 0 退出
  const trunkTmp = join(tmp, 'shard-load-trunk')
  if (repo(trunkTmp, false)) {
    write(trunkTmp, [11, 11, 11, 11])
    if (commit(trunkTmp, 'add four') && git(trunkTmp, 'update-ref', 'refs/remotes/origin/main', 'HEAD')) {
      const trunk = gate('shard-load 主干上越线只报数、以退出码 0 结束', trunkTmp, costs)
      if (trunk.ok) named('shard-load 主干上报数行说只报数、比的是上一版',
        report(trunk.stdout).includes('比上一版 +4 秒') && report(trunk.stdout).includes('主干上只报数'), trunk.stdout)
    }
  }
  // 接线对不上（变异那几份派 4 个）：主干上也红，那一行说出是哪一处
  const wiringTmp = join(tmp, 'shard-load-wiring')
  if (repo(wiringTmp, false)) {
    write(wiringTmp, [10, 10, 10, 10], '4')
    if (commit(wiringTmp, 'fewer jobs') && git(wiringTmp, 'update-ref', 'refs/remotes/origin/main', 'HEAD')) {
      const wiring = gate('shard-load 接线对不上时主干上也以退出码 1 结束', wiringTmp, costs, { status: 1 })
      if (wiring.ok) named('shard-load 接线那一行说出是 MUTATE_JOBS', wiring.stdout.split('\n').some(l => l.startsWith('✗ 变异负载：check.yml 的接线对不上') && l.includes("MUTATE_JOBS: '6'")), wiring.stdout)
    }
  }
  // 工作流读不到、package.json 里没有 check 那一串（写坏的 package.json 连 node 都起不来，造不出）：都算接线对不上，主干上也红，不当成没写错
  const noWfTmp = join(tmp, 'shard-load-no-workflow')
  if (repo(noWfTmp, false)) {
    rmSync(join(noWfTmp, '.github'), { recursive: true, force: true })
    if (commit(noWfTmp, 'no workflow') && git(noWfTmp, 'update-ref', 'refs/remotes/origin/main', 'HEAD')) {
      const noWf = gate('shard-load 读不到工作流时主干上也以退出码 1 结束', noWfTmp, costs, { status: 1 })
      if (noWf.ok) named('shard-load 读不到工作流时那一行说读不到哪个文件', noWf.stdout.split('\n').some(l => l.startsWith('✗ 变异负载：check.yml 的接线对不上') && l.includes('读不到 .github/workflows/check.yml')), noWf.stdout)
    }
  }
  const noPkgTmp = join(tmp, 'shard-load-no-package')
  if (repo(noPkgTmp, false)) {
    writeFileSync(join(noPkgTmp, 'package.json'), '{"scripts":{}}', 'utf8')
    if (commit(noPkgTmp, 'no check script') && git(noPkgTmp, 'update-ref', 'refs/remotes/origin/main', 'HEAD')) {
      const noPkg = gate('shard-load package.json 里没有 check 时主干上也以退出码 1 结束', noPkgTmp, costs, { status: 1 })
      if (noPkg.ok) named('shard-load package.json 里没有 check 时那一行说读不到 check 那一串', noPkg.stdout.includes('读不到 package.json 的 check 那一串'), noPkg.stdout)
    }
  }
  // 取不到主干实测：PR 上不当成没越线，以 1 退出、说为什么；主干上只报数；环境变量指着的文件不在也算取不到
  const noCostTmp = join(tmp, 'shard-load-no-costs')
  if (repo(noCostTmp, true)) {
    write(noCostTmp, [11, 10, 10, 10])
    if (commit(noCostTmp, 'add one')) {
      const bad = gate('shard-load PR 上取不到主干实测即以退出码 1 结束', noCostTmp, unavailable, { status: 1 })
      if (bad.ok) named('shard-load 取不到主干实测时那一行带着为什么',
        bad.stdout.split('\n').some(l => l.startsWith('✗ 变异负载：取不到主干上一跑的实测（主干最近 20 跑里没有一跑各份变异齐了、都绿）')), bad.stdout)
      const gone = gate('shard-load 主干实测文件不在即以退出码 1 结束', noCostTmp, join(tmp, 'shard-load-costs-gone.txt'), { status: 1 })
      if (gone.ok) named('shard-load 主干实测文件不在时说读不到哪个文件',
        gone.stdout.split('\n').some(l => l.startsWith('✗ 变异负载：取不到主干上一跑的实测（读不到') && l.includes('shard-load-costs-gone.txt')), gone.stdout)
    }
  }
  const noCostTrunkTmp = join(tmp, 'shard-load-no-costs-trunk')
  if (repo(noCostTrunkTmp, false)) {
    const trunk = gate('shard-load 主干上取不到主干实测只报数、以退出码 0 结束', noCostTrunkTmp, unavailable)
    if (trunk.ok) named('shard-load 主干上取不到主干实测时那一行说只报数', trunk.stdout.includes('取不到主干上一跑的实测（主干最近 20 跑里没有一跑各份变异齐了、都绿），三道线没法判 —— 主干上只报数'), trunk.stdout)
  }
  // 本地（没设那个变量）：三道线不判 —— 涨了 9.1% 也以 0 退出，说只在 CI 上判；接线照核
  const localTmp = join(tmp, 'shard-load-local')
  if (repo(localTmp, true)) {
    write(localTmp, [11, 11, 11, 11])
    if (commit(localTmp, 'add four')) {
      const local = gate('shard-load 本地没有主干实测时以退出码 0 结束', localTmp, undefined)
      if (local.ok) named('shard-load 本地没有主干实测时说三道线只在 CI 上判、没有一行以 ✗ 开头',
        local.stdout.includes('本地没有主干上一跑的实测（没设 MUTATION_MAIN_COSTS），三道线只在 CI 上判') && !local.stdout.split('\n').some(l => l.startsWith('✗')), local.stdout)
    }
  }
  const localWiringTmp = join(tmp, 'shard-load-local-wiring')
  if (repo(localWiringTmp, true)) {
    write(localWiringTmp, [10, 10, 10, 10], '4')
    if (commit(localWiringTmp, 'fewer jobs')) {
      const wiring = gate('shard-load 本地接线对不上时以退出码 1 结束', localWiringTmp, undefined, { status: 1 })
      if (wiring.ok) named('shard-load 本地也核接线，那一行说出是 MUTATE_JOBS', wiring.stdout.split('\n').some(l => l.startsWith('✗ 变异负载：check.yml 的接线对不上') && l.includes("MUTATE_JOBS: '6'")), wiring.stdout)
    }
  }
  // PR 基线那份清单读不出来（主干上那份写坏了）：不当成没涨，以 1 退出；报数行说读不出来
  const noBaseTmp = join(tmp, 'shard-load-no-base')
  if (repo(noBaseTmp, false)) {
    writeFileSync(join(noBaseTmp, 'scripts', 'check', 'mutations.json'), '{ 坏了', 'utf8')
    if (commit(noBaseTmp, 'broken list') && git(noBaseTmp, 'update-ref', 'refs/remotes/origin/main', 'HEAD') && git(noBaseTmp, 'switch', '--quiet', '-c', 'topic')) {
      write(noBaseTmp, [10, 10, 10, 10])
      if (commit(noBaseTmp, 'fixed list')) {
        const noBase = gate('shard-load PR 基线清单读不出即以退出码 1 结束', noBaseTmp, costs, { status: 1 })
        if (noBase.ok) named('shard-load PR 基线清单读不出时报数行说读不出来、另有一行 ✗',
          report(noBase.stdout).includes('比 PR 基线：读不出来') && noBase.stdout.split('\n').some(l => l.startsWith('✗ 变异负载：PR 基线那份变异清单读不出来')), noBase.stdout)
      }
    }
  }
})

// ---- 变异的验证者接线不成立即以退出码 1 结束（wiringFault 的入口那一半）----
group('mutate-verifier-wiring-invalid', [], () => {
  // 判据是 mutate-rule.ts 的 wiringFault，由 scripts/test.ts 断言、M-H14-t/u/v/w 四条负片
  // 守着；剩下的那一半是**入口真的调了它、并且以退出码 1 结束**，还把四种裁定各翻成
  // 一句人话 —— 把这一整段删掉，那四条负片和那些断言照样全绿，因为变异跑的是缺省
  // 那个验证者，够不到入口。四种写错各喂一条，诊断也逐条对。
  const wireTmp = join(tmp, 'bad-by')
  mkdirSync(join(wireTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(wireTmp, 'docs'), { recursive: true })
  writeFileSync(join(wireTmp, 'docs', 'requirements.json'),
    JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }), 'utf8')
  writeFileSync(join(wireTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [
    { id: 'M-X-b', req: 'X1', why: '指了一个不认得的验证者', file: 'a.ts', find: 'x', replace: 'y', by: '查无此人' },
    { id: 'M-X-c', req: 'X1', why: '指名了验证者却没说该红的是哪一条', file: 'a.ts', find: 'x', replace: 'z', by: 'selfcheck' },
    { id: 'M-X-d', req: 'X1', why: '点了名却没说谁来验', file: 'a.ts', find: 'x', replace: 'w', kills: ['某条夹具'] },
    // 老写法那个字符串：判定拦得住，但入口那句提示原先没人验 —— 改坏了整份检查照样绿
    // （#97 第二轮评审指出）。JSON 里就是要写成字符串，所以这里绕过类型
    { id: 'M-X-h', req: 'X1', why: 'kills 还写着老写法那个字符串', file: 'a.ts', find: 'x', replace: 'v',
      by: 'selfcheck', kills: '某条夹具' as unknown as string[] },
    // 接线本身没错、却在自己验自己的一条（改的是自检的种子文件）：接线那一道排在自己验自己之前，
    // 入口在接线那一道就以 1 结束，走不到它。两道对调的话，它先被当成自己验自己打回，
    // 上面四条接线错一条都报不出来 —— 这两道的先后由它守着（ADR-238）
    { id: 'M-X-i', req: 'X1', why: '接线没错、改的却是自检自己要用的文件', by: 'selfcheck', kills: ['某条夹具'],
      file: 'scripts/check/selfcheck.ts', find: 'x', replace: 'u' },
  ] }), 'utf8')
  const badBy = runTool('mutate 的验证者接线不成立即以退出码 1 结束', 'mutate', [], wireTmp, { status: 1 })
  if (badBy === undefined) {
    // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
  } else if (!badBy.includes('不认得')) {
    failed++; console.error('  ✗ mutate 没报出「指的验证者不认得」')
  } else if (!badBy.includes('没说该红的是哪几条夹具')) {
    failed++; console.error('  ✗ mutate 没报出「指名了验证者却漏了 kills」')
  } else if (!badBy.includes('写了 kills 却没写 by')) {
    failed++; console.error('  ✗ mutate 没报出「写了 kills 却没写 by」')
  } else if (!badBy.includes('kills 要写成一组名字')) {
    failed++; console.error('  ✗ mutate 没报出「kills 写成了老写法那个字符串」')
  }
})

// ---- 自己验自己的变异即以退出码 1 结束（隔离判据的入口那一半）----
group('self-verify', [], () => {
  // 判据在 verifier-rule.ts（抽边、收闭包、裁定），由 scripts/test.ts 断言、四条负片守着；
  // 剩下的那一半是**入口真的建了图、真的调了它、并且以退出码 1 结束**。把那一整段从
  // mutate.ts 删掉，那些断言和负片照样全绿 —— 变异跑的是缺省那个验证者，够不到入口。
  // **夹具搭成两跳，打在叶子上。** 打在种子上的话，闭包不用读任何文件就含着它 ——
  // 建图那一整段删掉照样绿（评审指出，我原先正是这么写的）。现在从种子的源码里
  // 引出一跳、再引到叶子：入口必须真的读了文件、真的顺着边递归，叶子才进得了闭包。
  const isoTmp = join(tmp, 'self-verify')
  mkdirSync(join(isoTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(isoTmp, 'docs'), { recursive: true })
  writeFileSync(join(isoTmp, 'docs', 'requirements.json'),
    JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }), 'utf8')
  // **那一句拼出来，不写成整串。** 本文件是闭包的种子，而抽边那条判据认的是源码字面里
  // 任何一处「from ＋ 相对路径」—— 写成整串的话，这两句夹具会被当成本文件真的 import，
  // 把 hop 与 leaf 收进真闭包（凭空多两个文件）。#81 的评审两轮抓过同一个形状的诱饵，
  // 我又踩了一次；`scripts/test.ts` 里那条硬退出的反例也是这么拼的。
  const importLine = (spec: string) => `import { a } from '${spec}'\n`
  writeFileSync(join(isoTmp, 'scripts', 'check', 'selfcheck.ts'), importLine('./hop.js'), 'utf8')
  writeFileSync(join(isoTmp, 'scripts', 'check', 'hop.ts'), importLine('./leaf.js'), 'utf8')
  writeFileSync(join(isoTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [
    { id: 'M-X-e', req: 'X1', why: '改的是验证者自己要用的东西', by: 'selfcheck', kills: ['某条夹具'],
      file: 'scripts/check/leaf.ts', find: 'x', replace: 'y' },
  ] }), 'utf8')
  const selfVer = runTool('mutate 遇到自己验自己即以退出码 1 结束', 'mutate', [], isoTmp, { status: 1 })
  if (selfVer === undefined) {
    // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
  } else if (!selfVer.includes('在自己验自己')) {
    failed++; console.error('  ✗ mutate 没报出「这条变异在自己验自己」')
  } else if (!selfVer.includes('M-X-e  改的 scripts/check/leaf.ts 是 selfcheck 自己要用的东西')) {
    // 标题对、底下列的却是别一道的毛病：入口把三道交给判定时交错了位置（ADR-238）
    failed++; console.error('  ✗ mutate 在「自己验自己」底下列的不是那条变异改了验证者自己要用的文件')
  } else if (!/验证基础设施闭包共 [1-9][0-9]* 个文件/.test(selfVer)) {
    failed++; console.error('  ✗ mutate 报的验证基础设施闭包文件数不是正数')
  }
})

// ---- 见齐就停：验证者不结束，mutate 照样得判它被抓到（提前退出的入口那一半）----
group('stop-if-seen', [], () => {
  // 判据在 mutate-rule.ts（allKilled 说见没见齐、judgeRun 凭点名认），由 scripts/test.ts
  // 断言、负片守着；剩下的那一半是**入口真的边收边看、真的把整组停掉**。把那一段从
  // mutate.ts 删掉，那些断言和负片照样全绿 —— 变异跑的是缺省那个验证者，够不到入口。
  //
  // 这条夹具的验证者**故意不立刻结束**：见齐就停生效时它被当场停掉，mutate 立刻判「被抓到」；
  // 坏掉的话只能等它自己退（退出码 0）——判定当场给「存活」，mutate 以 1 结束，这里就红了。
  // 用定时退出而不是永不退出：坏掉时要红，不是要把整份检查挂住。
  //
  // **停的是整组，不只是手上那一个**（ADR-70「见齐就停停的是整组」）。假验证者先起一个不 `detached` 的孩子（同在验证者那一组），
  // 孩子一起来就记下时刻，过 `childLateMs` 再写一个文件；假验证者见孩子起来了才打那一行。整组停时孩子一起停，
  // 那个文件永远不出现；退化成只给手上那一个发信号时，验证者停了（tsx 壳收到 SIGTERM 会转发），孩子活着，到点照写。
  // 定时器放在孩子身上：放在假验证者自己身上的话，只给壳发信号它也停，两种杀法分不出（ADR-70「见齐就停停的是整组」）。
  // 孩子不接管道（`stdio: 'ignore'`）：接着的话，关闭事件要等它写完才来，「停没停」就被拖成了「它自己退没退」
  const stopTmp = join(tmp, 'stop-on-kills')
  const childStarted = join(tmp, 'stop-on-kills-child-started'), childLate = join(tmp, 'stop-on-kills-child-late')
  // 另一个孩子 `detached` 起、自成一组：整组那一刀够不到它，要由入口照进程表另补一刀（ADR-270）
  const escStarted = join(tmp, 'stop-on-kills-escaped-started'), escLate = join(tmp, 'stop-on-kills-escaped-late')
  const childLateMs = 3000
  // 假验证者每一跑在它看到的临时目录里建一个目录、把路径记下来；mutate 收尾后一个都不该还在（ADR-243：被叫停的也要收）
  const leftLog = join(tmp, 'stop-on-kills-left'), cacheLog = join(tmp, 'stop-on-kills-cache')
  // tsx 的编译缓存按「临时目录/tsx-<用户号>」找；专属目录里那个名字要指回共用的那一份，删专属目录时共用那份里的东西还在
  const tsxName = `tsx-${typeof process.geteuid === 'function' ? process.geteuid() : userInfo().username}`
  const sharedCache = join(tmpdir(), tsxName)
  mkdirSync(sharedCache, { recursive: true })
  // 自检本身在变异一步里当验证者跑时，这个名字是变异一步摆的链接、指回共用那份：按解开后的真实目录判、往那里写。
  // 真实目录不是目录、或不归本用户，往里写就可能写到别人摆好的地方 —— 不写，这一跑说夹具没造对
  const realCache = realpathSync(sharedCache), cacheStat = lstatSync(realCache)
  if (!cacheStat.isDirectory() || (typeof process.geteuid === 'function' && cacheStat.uid !== process.geteuid())) {
    failed++; console.error(`  ✗ 见齐就停${SELFCHECK_FIXTURE_MARK}：共用的 tsx 编译缓存 ${realCache} 不是目录或不归本用户，不往里写`); return
  }
  const sentinel = join(realCache, `kol-stop-sentinel-${process.pid}`)
  // 只新建（wx）：同名的已经在（含指向别处的链接）就当场报错，不覆盖
  writeFileSync(sentinel, 'x', { flag: 'wx' })
  const childCode = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(childStarted)}, String(Date.now()));`
    + ` setTimeout(() => fs.writeFileSync(${JSON.stringify(childLate)}, 'alive'), ${childLateMs})`
  const escCode = childCode.replace(JSON.stringify(childStarted), JSON.stringify(escStarted)).replace(JSON.stringify(childLate), JSON.stringify(escLate))
  mkdirSync(join(stopTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(stopTmp, 'docs'), { recursive: true })
  writeFileSync(join(stopTmp, 'docs', 'requirements.json'),
    JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }), 'utf8')
  writeFileSync(join(stopTmp, 'docs', 'ARCHITECTURE.md'), ORDER_TABLE_STUB, 'utf8')
  writeFileSync(join(stopTmp, 'a.ts'), 'const x = 1\n', 'utf8')
  // 这个假验证者既要被清册扫得到（endPath 的字面量），又要真的打出那一行、然后赖着不走。
  // 孩子起不来（`error`）或没记下时刻就退了（`exit`），也照打那一行，让 mutate 当场停；孩子没起来由下面那条夹具诊断说。
  // 那一行只有一处调用：清册按名字认，同名的两处会被当成重名拦在开跑之前
  writeFileSync(join(stopTmp, 'scripts', 'check', 'selfcheck.ts'),
    ["import { spawn } from 'node:child_process'",
     "import { appendFileSync, existsSync, mkdtempSync, realpathSync } from 'node:fs'",
     "import { tmpdir } from 'node:os'",
     "import { join } from 'node:path'",
     'const endPath = (label: string, _rest: unknown[]): void => {',
     '  console.error(`  ✗ ${label}`)',
     '}',
     `appendFileSync(${JSON.stringify(leftLog)}, mkdtempSync(join(tmpdir(), 'kol-stop-left-')) + '\\n')`,
     // 专属临时目录里那个 tsx 缓存的名字，解开以后应当是共用的那一份
     // 记两样：它看到的临时目录（应当不是系统那一个）、那个名字解开后的真实路径；只记后一样的话，没给专属目录时也对得上
     `try { appendFileSync(${JSON.stringify(cacheLog)}, realpathSync(tmpdir()) + '\\t' + realpathSync(join(tmpdir(), ${JSON.stringify(tsxName)})) + '\\n') } catch { appendFileSync(${JSON.stringify(cacheLog)}, realpathSync(tmpdir()) + '\\t没有\\n') }`,
     'let said = false',
     "const say = (): void => { if (!said) { said = true; endPath('甲', []) } }",
     `const kid = spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: 'ignore' })`,
     "kid.on('error', say)",
     "kid.on('exit', say)",
     `const esc = spawn(process.execPath, ['-e', ${JSON.stringify(escCode)}], { stdio: 'ignore', detached: true })`,
     "esc.on('error', say)",
     "esc.on('exit', say)",
     `const ready = setInterval(() => { if (existsSync(${JSON.stringify(childStarted)}) && existsSync(${JSON.stringify(escStarted)})) { clearInterval(ready); say() } }, 20)`,
     'setTimeout(() => {}, 20_000)',
     ''].join('\n'), 'utf8')
  writeFileSync(join(stopTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [
    { id: 'M-X-i', req: 'X1', why: '把那个常量改掉', file: 'a.ts', find: 'const x = 1', replace: 'const x = 2',
      by: 'selfcheck', kills: ['甲'] },
  ] }), 'utf8')
  // 那句「✓ … 被抓到」打在 stdout；给了 expect 的 run 缺省交回的是 stderr（#99 自检当场抓到）
  const stopRun = runToolBoth('mutate 见齐就停（验证者不结束也不必等它）', 'mutate', [], stopTmp,
                              { status: 0 })
  const stopOut = stopRun.ok ? stopRun.stdout : undefined
  // 先记下在不在、马上删掉，再往下判：下面几处提前收手时也不在共用缓存里留东西
  const sentinelKept = existsSync(sentinel)
  rmSync(sentinel, { force: true })
  if (stopOut === undefined) {
    // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
  } else if (!/M-X-i\s+\[X1\]/.test(stopOut)) {
    // 认的是结果那一行（编号后面跟着名下）：只认编号的话，启动数那段报告里「M-X-i 是全跑变异」那行会提前满足它（ADR-145 历史文件第十九节第 9 条那张欠条，已还）
    failed++; console.error('  ✗ mutate 没报出那条变异的结果')
  } else if (!/M-X-i\s+\[X1\] 被抓到/.test(stopOut)) {
    failed++
    console.error('  ✗ 见齐了却没停 —— 验证者赖着不走，判定于是等到它自己退，'
                  + `报的不是「被抓到」：\n${stopOut.split('\n').filter(l => l.includes('M-X-i')).join('\n')}`)
  } else console.log('  ✓ 见齐就停：验证者没结束，那条变异照样判「被抓到」')
  if (stopOut === undefined) return
  const left = existsSync(leftLog) ? readFileSync(leftLog, 'utf8').split('\n').filter(l => l !== '') : []
  if (left.length === 0) { failed++; console.error(`  ✗ 见齐就停收临时目录${SELFCHECK_FIXTURE_MARK}：假验证者一次都没记下它建的临时目录 —— 夹具没造对`) }
  else named('见齐就停：被叫停的验证者建的临时目录，mutate 收尾后一个都不在了', left.every(d => !existsSync(d)),
    `还在的：${left.filter(d => existsSync(d)).join('、')}`)
  const caches = existsSync(cacheLog) ? readFileSync(cacheLog, 'utf8').split('\n').filter(l => l !== '') : []
  // 两条合起来才说得清：验证者在专属目录里（不是系统那一个），而它在那里找到的缓存解开后是共用那份 —— 所以下一条「共用那份里的东西还在」是删过链接之后的
  named('见齐就停：验证者看到的 tsx 编译缓存是共用的那一份', caches.length > 0
    && caches.every(c => { const [seen, cache] = c.split('\t'); return seen !== realpathSync(tmpdir()) && cache === realpathSync(sharedCache) }),
    `看到的（临时目录 → 缓存）：${caches.map(c => c.replace('\t', ' → ')).join('、')}`)
  named('见齐就停：删专属临时目录没删到共用的 tsx 编译缓存', sentinelKept, `${sentinel} 不在了`)
  // 负 pid 是 POSIX 的进程组语义；Windows 上 `detached` 给的是一个控制台窗口，那一刀落空（`mutate.ts` 头上记着），这里不判
  if (process.platform === 'win32') { console.log('  ⊘ 见齐就停杀整组：Windows 上没有进程组，这里没验'); return }
  // 文件在、内容还没写进去时读成空串，`Number('')` 是 0：也当孩子没起来
  const startedAt = Math.max(...[childStarted, escStarted].map(f => existsSync(f) ? Number(readFileSync(f, 'utf8')) : Number.NaN))
  if (!Number.isFinite(startedAt) || startedAt <= 0) {
    failed++
    console.error(`  ✗ 见齐就停杀整组${SELFCHECK_FIXTURE_MARK}：假验证者的两个孩子没都起来 —— 夹具没造对，停的是不是整组这一跑分不出`)
    return
  }
  // 等过孩子定的那一刻再多一秒：只杀手上那一个时，孩子此刻已经写了
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (let left = startedAt + childLateMs + 1000 - Date.now(); left > 0; left = startedAt + childLateMs + 1000 - Date.now()) {
    Atomics.wait(pause, 0, 0, left)
  }
  named('见齐就停：停的是验证者整组，它起的孩子没活到写文件', !existsSync(childLate),
    `孩子起来之后 ${childLateMs} 毫秒照样写出了 ${childLate} —— 见齐就停只停了手上那一个，验证者自己起的子进程活着跑完`)
  named('见齐就停：验证者脱离出去起的孩子也停了，没活到写文件', !existsSync(escLate),
    `那个孩子起来之后 ${childLateMs} 毫秒照样写出了 ${escLate} —— 见齐就停只停了验证者那一组，没照进程表收逃出去的`)
})

// ---- 施加变异照字面：入口真的用 applyMutation 落盘（ADR-70「施加照字面」一节，接线证明）----
group('literal-apply', [], () => {
  // 判定是纯函数 applyMutation，由需求测试 h-mutate 断言、M-H45-i/j 守着；剩下的那一半是**入口施加时真的走它**。
  // 入口这一半不配负片，是选择：指名自检来验的变异会被「自己验自己」拦下；by: test 不被拦（M-H68-a 就这样守 mutate.ts），
  // 但需求测试里只有 h-worker-output-contract 起真 worker 经过施加那一行，又不核落盘内容，要负片得给它加断言。这里用自检组证接线。
  // 玩具树里只有一条变异，替换文本是两个美元记号；假验证者见文件里有两个就红。照字面施加 → 红 → 被抓到、以 0 结束；
  // 照记号展开的话盘上只剩一个 → 验证者绿 → 存活、以 1 结束，这里就红了。
  const litTmp = join(tmp, 'literal-apply')
  mkdirSync(join(litTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(litTmp, 'docs'), { recursive: true })
  writeFileSync(join(litTmp, 'docs', 'requirements.json'),
    JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }), 'utf8')
  writeFileSync(join(litTmp, 'docs', 'ARCHITECTURE.md'), ORDER_TABLE_STUB, 'utf8')
  const litSource = "const s = 'P'\n"
  writeFileSync(join(litTmp, 'a.ts'), litSource, 'utf8')
  writeFileSync(join(litTmp, 'scripts', 'check', 'selfcheck.ts'),
    ["import { readFileSync } from 'node:fs'",
     'const endPath = (label: string, _rest: unknown[]): void => {',
     '  console.error(`  ✗ ${label}`)',
     '  process.exitCode = 1',
     '}',
     "if (readFileSync('a.ts', 'utf8').includes('$$')) endPath('甲', [])",
     ''].join('\n'), 'utf8')
  writeFileSync(join(litTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [
    { id: 'M-X-j', req: 'X1', why: '把那个字面量换成两个美元记号', file: 'a.ts', find: "'P'", replace: "'$$'",
      by: 'selfcheck', kills: ['甲'] },
  ] }), 'utf8')
  const lit = runToolBoth('mutate 照字面施加替换文本（两个美元记号不折成一个）', 'mutate', [], litTmp, { status: 0 })
  if (lit.ok) named('mutate 照字面施加的那条判被抓到', /M-X-j\s+\[X1\] 被抓到/.test(lit.stdout), lit.stdout)
  named('mutate 照字面施加之后目标文件还原',
    readFileSync(join(litTmp, 'a.ts'), 'utf8') === litSource,
    `a.ts 变成了 ${JSON.stringify(readFileSync(join(litTmp, 'a.ts'), 'utf8'))}`)
})

// ---- 每条负片红过哪些断言：入口真的记、照常跑时见齐就停、关了提前停跑到底；never-red 真的读记录出清单（ADR-240）----
group('mutation-reds-entry', [], () => {
  // 判定在 never-red-rule.ts，由需求测试 h-never-red 断言、M-H240-* 守着；剩下的那一半是入口：mutate 真的把每条负片
  // 红过哪些写进记录、照常跑时见齐就停（停下之后那一句没记上）、MUTATE_NO_EARLY_STOP=1 时跑到底（那一句记上了），
  // never-red 真的读那份记录出清单。mutate.ts 与 never-red.ts 都在验证基础设施闭包里，指名自检的变异施不上去，
  // 这一半只有这组夹具守着。
  // 玩具树里一条变异把 'P' 换成 'Q'；假验证者见了 Q 先红「甲」，停三秒再红「丙」、打汇总。「乙」从不红。
  // 「甲」「丙」在「顶」组，「顶」依赖「底」组、「乙」在「底」组：变异点名「甲」只选了「顶」，可「底」也跟着跑了 ——
  // 记录要记成跑了这两组，清单才把「乙」报成「跑到了，没红过」而不是「没有负片跑到」
  const rTmp = join(tmp, 'mutation-reds')
  mkdirSync(join(rTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(rTmp, 'docs'), { recursive: true })
  writeFileSync(join(rTmp, 'docs', 'requirements.json'),
    JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }), 'utf8')
  writeFileSync(join(rTmp, 'docs', 'ARCHITECTURE.md'), ORDER_TABLE_STUB, 'utf8')
  writeFileSync(join(rTmp, 'a.ts'), "const s = 'P'\n", 'utf8')
  writeFileSync(join(rTmp, 'scripts', 'check', 'selfcheck.ts'),
    ["import { readFileSync } from 'node:fs'",
     'const endPath = (label: string, _rest: unknown[]): void => {',
     '  console.error(`  ✗ ${label}`)',
     '  process.exitCode = 1',
     '}',
     'const named = (_label: string, _pass: boolean): void => {}',
     'const group = (_id: string, _needs: string[], fn: () => void): void => fn()',
     "group('底', [], () => { named('乙', true) })",
     "group('顶', ['底'], () => {",
     "  if (readFileSync('a.ts', 'utf8').includes('Q')) {",
     "    endPath('甲', [])",
     '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)',
     "    endPath('丙', [])",
     "    console.error('✗ 脚本自检：2 项失败')",
     '  }',
     '})',
     "if (process.argv.some(a => a.startsWith('--only=')) && !readFileSync('a.ts', 'utf8').includes('Q')) {",
     "  console.log('✓ 脚本自检（只跑 2 组）：点名的那几组都跑完了，一条断言都没红')",
     '}',
     ''].join('\n'), 'utf8')
  // never-red 两个验证者的清册都读：需求测试那一份放一条从没被跑到的
  writeFileSync(join(rTmp, 'scripts', 'test.ts'), "const ok = (_label: string, _cond: boolean): void => {}\nok('丁', true)\n", 'utf8')
  writeFileSync(join(rTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [
    { id: 'M-X-r', req: 'X1', why: '把那个字面量换掉', file: 'a.ts', find: "'P'", replace: "'Q'", by: 'selfcheck', kills: ['甲'] },
  ] }), 'utf8')
  const redsFile = join(rTmp, 'output', 'mutation-reds', 'reds.json')
  // 上一跑分份留下的一份：开跑要先删掉，不然 never-red 会把它和这一跑拼在一起
  const leftover = join(rTmp, 'output', 'mutation-reds', 'reds-2-of-3.json')
  mkdirSync(dirname(leftover), { recursive: true })
  writeFileSync(leftover, '{}', 'utf8')
  const readReds = (): { earlyStop?: unknown; records?: unknown } => {
    try { return JSON.parse(readFileSync(redsFile, 'utf8')) } catch { return {} }
  }
  const stop = runToolBoth('mutate 照常跑：每条负片红过哪些断言写进记录', 'mutate', [], rTmp, { status: 0 })
  if (stop.ok) {
    const got = readReds()
    named('记录：照常跑时见齐就停，停下之后那一句没记上',
      got.earlyStop === true && JSON.stringify(got.records) === JSON.stringify([{ id: 'M-X-r', by: 'selfcheck', only: ['底', '顶'], ran: true, stopped: true, red: ['甲'] }]),
      `记录是 ${JSON.stringify(got)}`)
    named('记录：开跑先删上一跑留下的那几份', !existsSync(leftover), `${leftover} 还在`)
  }
  const full = runBoth('mutate 关了提前停：每一条跑到底再记', [S(SELFCHECK_TOOLS.mutate)], rTmp, { status: 0 },
    { ...mutationFixtureEnv('mutate', [], rTmp), MUTATE_NO_EARLY_STOP: '1' })
  if (full.ok) {
    const got = readReds()
    named('记录：关了提前停跑到底，停下之后那一句也记上了',
      got.earlyStop === false && JSON.stringify(got.records) === JSON.stringify([{ id: 'M-X-r', by: 'selfcheck', only: ['底', '顶'], ran: true, stopped: false, red: ['丙', '甲'] }]),
      `记录是 ${JSON.stringify(got)}`)
  }
  const list = runToolBoth('never-red 读记录出清单', 'never-red', [], rTmp, { status: 0 })
  if (list.ok) {
    named('never-red：从没红过的列出来，红过的不列，跑没跑到分开，依赖组也算跑到了',
      /没有负片跑到：\n\s+· （不在任何一组） ｜ 丁/.test(list.stdout) && /跑到了，没红过：\n\s+· 底 ｜ 乙/.test(list.stdout)
        && !/｜ 甲/.test(list.stdout) && !/｜ 丙/.test(list.stdout) && list.stdout.includes('每一条负片都跑到了底')
        && !list.stdout.includes('⚠ 记录验的是'),
      list.stdout)
  }
  // 记录对不上变异目录（多了一条没记的），不出清单、以 1 结束
  writeFileSync(join(rTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [
    { id: 'M-X-r', req: 'X1', why: '把那个字面量换掉', file: 'a.ts', find: "'P'", replace: "'Q'", by: 'selfcheck', kills: ['甲'] },
    { id: 'M-X-s', req: 'X1', why: '没跑过的一条', file: 'a.ts', find: "'P'", replace: "'R'", by: 'selfcheck', kills: ['甲'] },
  ] }), 'utf8')
  const stale = runToolBoth('never-red 记录对不上变异目录即以 1 结束', 'never-red', [], rTmp, { status: 1 })
  if (stale.ok) named('never-red：记录对不上变异目录时说出缺了哪条、不出清单',
    stale.stderr.includes('M-X-s') && !stale.stdout.includes('｜ 乙'), stale.stderr)
  // 变异目录里编号重复：读取函数拒，入口照着说、不出清单（ADR-242）
  const once = { id: 'M-X-r', req: 'X1', why: '把那个字面量换掉', file: 'a.ts', find: "'P'", replace: "'Q'", by: 'selfcheck', kills: ['甲'] }
  writeFileSync(join(rTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [once, once] }), 'utf8')
  const twice = runToolBoth('never-red 变异目录编号重复即以 1 结束', 'never-red', [], rTmp, { status: 1 })
  if (twice.ok) named('never-red：变异目录编号重复时点名那个编号、不出清单',
    twice.stderr.includes('变异目录里编号重复：M-X-r') && !twice.stdout.includes('｜ 乙'), twice.stderr)
})

// ---- 点的夹具立不住即以退出码 1 结束（清册的入口那一半）----
group('mutate-kills-fixture-unresolved', [], () => {
  // 判据在 mutate-rule.ts（扫源码建清册、裁定点得着点不着），由 scripts/test.ts 断言、
  // 负片守着；剩下的那一半是**入口真的读了验证者的源码、真的建了清册、并且以退出码 1
  // 结束**。把那一整段从 mutate.ts 删掉，那些断言和负片照样全绿 —— 变异跑的是缺省
  // 那个验证者，够不到入口（与上面隔离判据那一段同一处境）。
  const labelTmp = join(tmp, 'bad-kills')
  mkdirSync(join(labelTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(labelTmp, 'docs'), { recursive: true })
  writeFileSync(join(labelTmp, 'docs', 'requirements.json'),
    JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }), 'utf8')
  // 这三行**可以**写成整串：清册按语法树数，串的内容是一个字符串字面量的值，
  // 结构上就不是调用（第一版按正则扫，那时它们真会被当成本文件自己的声明凭空进清册，
  // 与 #84 在闭包那一头抓过的是同一个诱饵）。`scripts/test.ts` 里留着一条断言盯住它 ——
  // 哪天换回按字面扫，那条当场红。
  const declLine = (name: string) => `endPath('${name}', [])\n`
  writeFileSync(join(labelTmp, 'scripts', 'check', 'selfcheck.ts'),
    declLine('甲') + declLine('乙') + declLine('乙'), 'utf8')
  writeFileSync(join(labelTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [
    // 两条的**头一项都立得住**：立不住的在后面。只查首项的入口会一声不响地放过它们，
    // 而那正是 #97 评审点出来的坏法（判定已搬进 mutate-rule.ts，这一条端到端再守一次）
    { id: 'M-X-f', req: 'X1', why: '点了一个清册里没有的名字', file: 'a.ts', find: 'x', replace: 'y',
      by: 'selfcheck', kills: ['甲', '丙'] },
    { id: 'M-X-g', req: 'X1', why: '点的那个名字有两条夹具在用', file: 'a.ts', find: 'x', replace: 'z',
      by: 'selfcheck', kills: ['甲', '乙'] },
  ] }), 'utf8')
  const badKills = runTool('mutate 的 kills 点不着夹具即以退出码 1 结束',
    'mutate', [], labelTmp, { status: 1 })
  if (badKills === undefined) {
    // 没跑起来 —— 失败已由 runBoth 带着记号报过一次，下面的诊断只会说错原因
  } else if (!badKills.includes('不在 selfcheck 的清册里')) {
    failed++; console.error('  ✗ mutate 没报出「点的夹具不在清册里」')
  } else if (!badKills.includes('不止一条夹具叫')) {
    failed++; console.error('  ✗ mutate 没报出「点的那个名字有重名」')
  } else if (!badKills.includes('条点的夹具立不住')) {
    // 底下列的对、标题却是别一道的：入口把三道交给判定时交错了位置（ADR-238）
    failed++; console.error('  ✗ mutate 把点不着夹具报在了别一道的标题底下')
  }
})

// ---- 顺序契约表与变异目录对不上即以退出码 1 结束、一条变异也不施（ADR-148 第十四节第 3 条，接线证明）----
group('order-binding-entry', [], () => {
  // 判定是纯函数，由需求测试 h-order-rule 断言、M-H58 守着；剩下的那一半是**入口真的读了表、调了判定、
  // 开跑前就以 1 退出**。指着入口的变异，由自检来验的被「自己验自己」拦下；由需求测试来验的不被拦，可今天的
  // 需求测试走不到拒的那一支（ADR-70 历史文件「追记：补两条负片」一节第六小节），这里不另加那样一组（ADR-148 第十四节第 3 条），所以这一半只有夹具、没有负片。
  // 期望全部从 ADR-148 第五节与第十四节第 1 条手推，不照入口的输出抄；
  // 只认第十四节说自检认的那几样：头一行的条数，各处那一行里的行号、编号、file，不逐字比整句。
  // 玩具树要过得了前几道体检，红才只能是这一道给的：一条不带 by 的变异走缺省验证者，锚点在目标文件里恰好一处。
  const why = '那个值被改掉，测试必须失败', source = "export const v = 'keep'\n"
  // 两棵树的路径写成字面量：组间共享的扫描只认得出字面量路径（ADR-134 第二节）
  const seed = (dir: string, marker: string, table: boolean) => {
    const target = join(dir, 'scripts', 'check', 'a.ts')
    mkdirSync(join(dir, 'scripts', 'check'), { recursive: true })
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'requirements.json'),
      JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }))
    // 行号按全文数（第二节）：1 标题、2 空行、3 开始标记、4 表头、5 分隔行、6 与 7 两行数据、8 结束标记。
    // 前面垫两行，范围里的序号（1、2）就对不上全文行号，数错了起点的入口分得出来。第 6 行点名目录里没有的
    // M-X1-b；第 7 行点名目录里那条，位置栏却只有 b.ts。编号要带数字：M-X-a 那种写法按第二节的文法只算散文
    if (table) writeFileSync(join(dir, 'docs', 'ARCHITECTURE.md'), ['# 玩具架构', '', '<!-- BEGIN:ORDER -->',
      '| 先后 | 位置 | 守它的变异 |', '|---|---|---|', '| 甲在乙前 | `scripts/check/a.ts` | M-X1-b |',
      '| 乙在丙前 | `scripts/check/b.ts` | M-X1-a |', '<!-- END:ORDER -->', ''].join('\n'))
    writeFileSync(target, source)
    // marker 在被复制的目录之外，验证者每跑一次记一笔：拒了就该一笔也没有，连正常代码那一遍都不跑
    writeFileSync(join(dir, 'scripts', 'test.ts'), ["import { appendFileSync, readFileSync } from 'node:fs'",
      `appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`,
      "if (readFileSync('scripts/check/a.ts', 'utf8').includes('keep')) console.log('\\n全部通过（执行 1 条断言；覆盖 0 条需求）\\n')",
      "else { console.log('\\n1 个失败\\n'); process.exitCode = 1 }", ''].join('\n'))
    writeFileSync(join(dir, 'scripts', 'check', 'mutations.json'), JSON.stringify({ mutations: [
      { id: 'M-X1-a', req: 'X1.a', why, file: 'scripts/check/a.ts', find: 'keep', replace: 'gone' }] }))
    return { dir, marker, target }
  }
  // 头一行是入口在 stderr 写的第一条非空行；本文件给每个子进程挂的假 fetch 预加载在入口代码跑之前就往 stderr
  // 打一行「[fake-fetch] …」，那是夹具自己的，不算。带行号的各处以「第 <行号> 行」加空格开头（第十四节第 1 条）
  const head = (stderr: string) => stderr.split('\n').find(l => l.trim() !== '' && !l.startsWith('[fake-fetch]')) ?? ''
  const at = (stderr: string, n: number, ...bits: string[]) => stderr.split('\n')
    .some(l => l.trimStart().startsWith(`第 ${n} 行 `) && bits.every(b => l.includes(b)))
  const twoPlaces = (stderr: string) => head(stderr).includes('顺序契约表有 2 处')
    && at(stderr, 6, 'M-X1-b') && at(stderr, 7, 'M-X1-a', 'scripts/check/a.ts')
  const said = (r: { status: number | null; stdout: string; stderr: string }) =>
    `退出码 ${r.status}，输出末几行：${stderrTail(`${r.stdout}\n${r.stderr}`)}`
  // soft: [0]：「以 1 退出」本身就是判据点名的东西，退 0 时交给下面的具名断言判，不打进程记号（同 mutation-baseline）
  const bad = seed(join(tmp, 'order-binding-table'), join(tmp, 'order-binding-table.calls'), true)
  const full = runToolBoth('mutate 在顺序契约表对不上的玩具树上整跑', 'mutate', ['--jobs=1'], bad.dir, { status: 1, soft: [0] })
  if (full.ok) {
    named('顺序契约表对不上时整跑以 1 退出、头一行说 2 处，两处各带行号与编号，不在位置里的那处带 file',
      full.status === 1 && twoPlaces(full.stderr), said(full))
    named('顺序契约表对不上时整跑一条变异也没施：验证者一次没跑，目标文件逐字节不变',
      fileText(bad.marker) === '' && fileText(bad.target) === source,
      `验证者调用=${JSON.stringify(fileText(bad.marker))}，目标=${JSON.stringify(fileText(bad.target))}`)
  }
  // 这一道在 --brief 那一支之前，--brief 照样拒；清单每条都打编号与「违反了什么」，拒了就一条也不该出现
  const brief = runToolBoth('mutate --brief 在顺序契约表对不上的玩具树上起跑', 'mutate', ['--brief'], bad.dir, { status: 1, soft: [0] })
  if (brief.ok) named('顺序契约表对不上时 --brief 以 1 退出、报同样两处，变异清单一行也没打',
    brief.status === 1 && twoPlaces(brief.stderr) && !brief.stdout.includes('M-X1-a') && !brief.stdout.includes(why), said(brief))
  // 读不到不能当成「没有表、没得核」放过去。入口把读不到交成 undefined 那一读，判定的断言够不到，只有这一跑守
  const gone = seed(join(tmp, 'order-binding-missing'), join(tmp, 'order-binding-missing.calls'), false)
  const miss = runToolBoth('mutate 在没有 docs/ARCHITECTURE.md 的玩具树上整跑', 'mutate', ['--jobs=1'], gone.dir, { status: 1, soft: [0] })
  if (miss.ok) named('没有 docs/ARCHITECTURE.md 时整跑以 1 退出、头一行说 1 处、说读不到，验证者一次没跑',
    miss.status === 1 && head(miss.stderr).includes('顺序契约表有 1 处') && fileText(gone.marker) === ''
      && miss.stderr.split('\n').some(l => l.includes('ARCHITECTURE.md') && l.includes('读不到')),
    `${said(miss)}，验证者调用=${JSON.stringify(fileText(gone.marker))}`)
})

// ---- Skill 结构五样：入口在玩具树上真的读了四样输入、照第十四节打出来并照它退出（ADR-156 第十四节，接线证明）----
group('skill-entry', [], () => {
  // 判定是纯函数，由需求测试 h-skill-rule 断言、M-H61 守着；剩下的那一半是**入口真的读了四样输入（skill/ 下的文档、
  // package.json 的命令、scripts/ 的清单、git 索引里的软链）、调了判定、照第十四节打、照它退出**。不配负片，理由同
  // order-binding-entry（ADR-156 第十四节末）：指着 skill.ts 的变异由自检来验会被「自己验自己」拦下；由需求测试来验不被拦，可今天的
  // 需求测试不起这个入口，要负片得另加一组起真 skill.ts 的需求测试，本条不加。
  // 期望全部从 ADR-156 第二节与第十四节手推，不照入口的输出抄；只认第十四节说自检认的那几样：退出码，第一行的开头与条数，
  // 每处问题那一行里的位置、「第几样」与点名的东西。fix 的措辞不比（第二节末），只认它原样带着点名的东西（同一处契约）。
  //
  // 好树，行号照第二节「行」的数法（按 \n 切，第一段是第 1 行）：
  //   skill/SKILL.md                         1 `---` · 2 `name: toy` · 3 description · 4 `---` · 5 标题 · 6 空行
  //                                          · 7 点名两份 reference · 8 空行 · 9 一处 npm run collect、一处 scripts/collect.ts
  //   skill/references/guide.md              3 一处 npm run check、一处 scripts/lib/a.ts
  //   skill/references/providers/tikhub.md   子目录里的 reference，SKILL.md 第 7 行点了它
  //   skill/references/notes.txt             名字不以 .md 结尾，不是文档（第十四节第 1 条）：里面那处 npm run 与 scripts/ 路径都不该核
  //   package.json                           scripts 两个键 collect、check
  //   scripts/collect.ts、scripts/lib/a.ts、scripts/lib/b.txt   一行占位文字，只当数据，从不对它们起 tsx。前两份要叫 .ts：
  //                                          第 5 样只认以 .ts 结尾的路径（第二节），文档里点了它们。b.txt 不以 .ts 结尾也算一份
  //                                          （第十四节第 3 条：不是目录的每个条目）；子目录里放两份，只列顶层的入口数不对（连目录算进去也只有 2）
  //   .claude/skills/toy、.agents/skills/toy → ../../skill，git add 进索引；不提交，入口读的是索引（第四节、第十四节第 4 条）
  // 于是 ✓ 那一行的四个数：文档 3（SKILL.md、guide.md、tikhub.md）、命令 2、scripts/ 下文件 3、软链条目 2。
  // 坏树都从好树改一处（多处那棵改六处），改的是哪一行写在各自那一段。各棵树的路径写成字面量：组间共享的扫描
  // 只认得出字面量路径（ADR-134 第二节）。
  // 启动数：入口只经 runToolBoth 起，一棵树一次，共 8 次（好树、五样各一棵、坏了六处那棵、读不到那棵）。夹具里的
  // git init / git add 是直接起的 git，启动数那一侧认得出 git、不计（launch-count.ts）；别的一律不起进程。
  const skillMd = ['---', 'name: toy', 'description: 玩具 skill，只给自检用', '---', '# 玩具', '',
    '先读 references/guide.md，平台细节见 references/providers/tikhub.md。', '',
    '采集：`npm run collect`，脚本是 `scripts/collect.ts`。', '']
  const guideMd = ['# 指南', '', '跑 `npm run check` 核一遍；工具在 scripts/lib/a.ts。', '']
  const goodPackage = JSON.stringify({ name: 'toy', private: true,
    scripts: { collect: 'tsx scripts/collect.ts', check: 'tsx scripts/lib/a.ts' } })
  /** 把第 n 行（从 1 数）换成 text，别的行原样 */
  const swap = (lines: readonly string[], n: number, text: string) => lines.map((l, i) => i === n - 1 ? text : l)
  const broken = (what: string, e: unknown) => {
    failed++; console.error(`  ✗ Skill 入口夹具${SELFCHECK_FIXTURE_MARK}：${what}：${e instanceof Error ? e.message : String(e)}`)
  }
  // 夹具的 git 不读用户与系统的配置（同 mutationFixtureEnv），也不认继承来的仓库指向（同 mutation-maintenance-entry）：
  // 环境里带着 GIT_DIR、GIT_INDEX_FILE 这几项时（比如从 git 钩子里起检查），不删的话 init 与 add 落到它们指的那个仓库，
  // 把玩具软链暂存进别人的索引。起不来或非 0 退出就是夹具没造对
  const git = (cwd: string, ...args: string[]): boolean => {
    const r = fixtureGit(args, { cwd })
    if (r.status === 0) return true
    broken(`${cwd} 里 git ${args.join(' ')}`, r.error ?? r.stderr)
    return false
  }
  // agentsIndexed：.agents/skills/toy 进索引时指着它，进完再在工作区里改回 ../../skill（不再 git add）。
  // claudeIndexed: false：.claude/skills/toy 在工作区里照建、指对了，只是不 git add。repo: false：不 git init
  const seed = (dir: string, o: { skill?: readonly string[]; guide?: readonly string[]; pkg?: string; apify?: boolean;
    agentsIndexed?: string; claudeIndexed?: boolean; repo?: boolean } = {}): boolean => {
    const agents = join(dir, '.agents', 'skills', 'toy')
    try {
      mkdirSync(join(dir, 'skill', 'references', 'providers'), { recursive: true })
      mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true })
      mkdirSync(join(dir, '.claude', 'skills'), { recursive: true })
      mkdirSync(join(dir, '.agents', 'skills'), { recursive: true })
      writeFileSync(join(dir, 'skill', 'SKILL.md'), (o.skill ?? skillMd).join('\n'))
      writeFileSync(join(dir, 'skill', 'references', 'guide.md'), (o.guide ?? guideMd).join('\n'))
      writeFileSync(join(dir, 'skill', 'references', 'providers', 'tikhub.md'), '# TikHub\n\n只读公开数据。\n')
      writeFileSync(join(dir, 'skill', 'references', 'notes.txt'), '不是 .md，不算文档：npm run nope 与 scripts/nope.ts 都不该核。\n')
      if (o.apify) writeFileSync(join(dir, 'skill', 'references', 'providers', 'apify.md'), '# Apify\n\n备用。\n')
      writeFileSync(join(dir, 'package.json'), o.pkg ?? goodPackage)
      for (const f of ['collect.ts', 'lib/a.ts', 'lib/b.txt']) writeFileSync(join(dir, 'scripts', f), '占位：只当数据，不会被执行\n')
      symlinkSync('../../skill', join(dir, '.claude', 'skills', 'toy'))
      symlinkSync(o.agentsIndexed ?? '../../skill', agents)
    } catch (e) { broken(dir, e); return false }
    if (o.repo === false) {
      // 「不是 git 仓库」要真的不是：入口的 git 继承这一跑的环境变量，环境里指着一个仓库、或者从这里往上哪一层有 .git，
      // 那一跑读到的是别人的索引。只看环境与文件系统，不为这一查另起进程
      const outer = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'].filter(k => process.env[k] !== undefined)
      for (let p = dir; outer.length === 0; p = dirname(p)) {
        if (existsSync(join(p, '.git'))) outer.push(join(p, '.git'))
        if (dirname(p) === p) break
      }
      if (outer.length === 0) return true
      broken(`${dir} 不该在任何 git 仓库里`, `找到了 ${outer.join('、')}`)
      return false
    }
    const links = [...(o.claudeIndexed === false ? [] : ['.claude/skills/toy']), '.agents/skills/toy']
    if (!git(dir, 'init', '--quiet') || !git(dir, 'add', '--', ...links)) return false
    if (o.agentsIndexed !== undefined) {
      try { unlinkSync(agents); symlinkSync('../../skill', agents) } catch (e) { broken(agents, e); return false }
    }
    return true
  }
  type Ran = { status: number | null; stdout: string; stderr: string }
  // 第一行是入口在 stderr 写的第一条非空行；本文件给每个子进程挂的假 fetch 预加载在入口代码跑之前就往 stderr
  // 打一行「[fake-fetch] …」，那是夹具自己的，不算（同 order-binding-entry）
  const head = (stderr: string) => stderr.split('\n').find(l => l.trim() !== '' && !l.startsWith('[fake-fetch]')) ?? ''
  // 每处问题一行：两个空格、位置、两个空格、哪一样、` · `、fix（第十四节）。位置后面紧跟两个空格，所以 `skill/SKILL.md:3`
  // 认不成 `skill/SKILL.md:30`，没有行号的 `skill/SKILL.md` 也认不成带行号的。点名的东西只在 ` · ` 后面那段（fix）里找：
  // 位置里本来就可能带着它（`skill/references/x.md` 里有 `references/x.md`），在整行里找会白给
  const faultLines = (stderr: string) => stderr.split('\n').filter(l => l.startsWith('  '))
  const hits = (stderr: string, place: string, item: string, subject?: string) => faultLines(stderr).filter(l =>
    l.startsWith(`  ${place}  ${item} · `) && (subject === undefined || l.slice(`  ${place}  ${item} · `.length).includes(subject))).length
  // 以 1 退出、第一行的开头与条数对得上、下面恰好那么多行，每处各恰好一行
  const each = (r: Ran, want: readonly (readonly [place: string, item: string, subject?: string])[]) =>
    r.status === 1 && head(r.stderr).startsWith(`✗ Skill 结构：${want.length} 处问题`)
      && faultLines(r.stderr).length === want.length && want.every(([p, i, s]) => hits(r.stderr, p, i, s) === 1)
  const said = (r: Ran) => `退出码 ${r.status}；stdout：${JSON.stringify(r.stdout.split('\n').filter(Boolean).slice(0, 4))}`
    + `；stderr 前几行：${JSON.stringify(r.stderr.split('\n').filter(Boolean).slice(0, 10))}`
  // soft：「以 0 退出」「以 1 退出」本身就是判据点名的东西，退出码不对时交给下面的具名断言判，不打进程记号（同 order-binding-entry）

  // 好树
  const goodDir = join(tmp, 'skill-entry-good')
  if (seed(goodDir)) {
    const r = runToolBoth('skill 在五样都成立的玩具树上跑', 'skill', [], goodDir, { status: 0, soft: [1] })
    if (r.ok) named('Skill 入口：五样都成立的玩具树上以 0 退出，✓ 那一行的四个数对得上玩具树（文档 3、命令 2、scripts/ 下文件 3、软链条目 2）',
      r.status === 0 && r.stdout.split('\n').includes('✓ Skill 结构：五样都成立（文档 3 份 · 命令 2 个 · scripts/ 下文件 3 份 · 软链条目 2 个）'),
      said(r))
  }

  // 第 1 样：SKILL.md 第 3 行 description 的值只有一对引号 → 「值是空白」，行号是键行，点名键名（第二节第 1 样第 6 条）。
  // name 照旧是 toy，第 2 样照核、照样成立
  const item1 = join(tmp, 'skill-entry-item1')
  if (seed(item1, { skill: swap(skillMd, 3, 'description: ""') })) {
    const r = runToolBoth('skill 在 description 只有一对引号的玩具树上跑', 'skill', [], item1, { status: 1, soft: [0] })
    if (r.ok) named('Skill 入口：只坏第 1 样（description 只有一对引号）时以 1 退出、第一行说 1 处，那一行是 skill/SKILL.md:3、第 1 样、点名 description',
      each(r, [['skill/SKILL.md:3', '第 1 样', 'description']]), said(r))
  }

  // 第 2 样：.agents/skills/toy 进索引时指着 ../../old-skill，之后工作区里改回 ../../skill、没再 git add。按索引判（第四节）
  // 仍是「软链指错了」，没有行号，点名目标原文 ../../old-skill；照文件系统判的入口在这棵树上报不出来。
  // 目标原文特意不是 ../../skill 的一截：第 2 样的 fix 本来就要原样带 ../../skill（第二节末），点名 ../skill 的话那一截白给
  const item2 = join(tmp, 'skill-entry-item2')
  if (seed(item2, { agentsIndexed: '../../old-skill' })) {
    const r = runToolBoth('skill 在索引里软链指错了的玩具树上跑', 'skill', [], item2, { status: 1, soft: [0] })
    if (r.ok) named('Skill 入口：只坏第 2 样（索引里的软链指着 ../../old-skill，工作区已改回）时以 1 退出、第一行说 1 处，那一行是 .agents/skills/toy、第 2 样、点名 ../../old-skill',
      each(r, [['.agents/skills/toy', '第 2 样', '../../old-skill']]), said(r))
  }

  // 第 3 样：SKILL.md 第 8 行（原是空行）点名一份不在的 references/faq.md → 「点名了但文件不在」，行号是那一行（第二节第 3 样第 3 条）
  const item3 = join(tmp, 'skill-entry-item3')
  if (seed(item3, { skill: swap(skillMd, 8, '常见问题见 references/faq.md。') })) {
    const r = runToolBoth('skill 在点名了不在的 reference 的玩具树上跑', 'skill', [], item3, { status: 1, soft: [0] })
    if (r.ok) named('Skill 入口：只坏第 3 样（点名了不在的 references/faq.md）时以 1 退出、第一行说 1 处，那一行是 skill/SKILL.md:8、第 3 样、点名 references/faq.md',
      each(r, [['skill/SKILL.md:8', '第 3 样', 'references/faq.md']]), said(r))
  }

  // 第 4 样：reference 第 3 行的命令名改成 package.json 里没有的 verify → 「没有这个命令」，文件是那份 reference（第二节第 4 样第 3 条）。
  // 坏在 SKILL.md 以外：只把 SKILL.md 的正文交给判定的入口报不出来
  const item4 = join(tmp, 'skill-entry-item4')
  if (seed(item4, { guide: swap(guideMd, 3, '跑 `npm run verify` 核一遍；工具在 scripts/lib/a.ts。') })) {
    const r = runToolBoth('skill 在 reference 里写了没有的命令的玩具树上跑', 'skill', [], item4, { status: 1, soft: [0] })
    if (r.ok) named('Skill 入口：只坏第 4 样（reference 里写了没有的 npm run verify）时以 1 退出、第一行说 1 处，那一行是 skill/references/guide.md:3、第 4 样、点名 verify',
      each(r, [['skill/references/guide.md:3', '第 4 样', 'verify']]), said(r))
  }

  // 第 5 样：SKILL.md 第 9 行的脚本路径改成不在的 scripts/gather.ts → 「脚本不在」，点名路径原文（第二节第 5 样第 2 条）
  const item5 = join(tmp, 'skill-entry-item5')
  if (seed(item5, { skill: swap(skillMd, 9, '采集：`npm run collect`，脚本是 `scripts/gather.ts`。') })) {
    const r = runToolBoth('skill 在点名了不在的脚本的玩具树上跑', 'skill', [], item5, { status: 1, soft: [0] })
    if (r.ok) named('Skill 入口：只坏第 5 样（点名了不在的 scripts/gather.ts）时以 1 退出、第一行说 1 处，那一行是 skill/SKILL.md:9、第 5 样、点名 scripts/gather.ts',
      each(r, [['skill/SKILL.md:9', '第 5 样', 'scripts/gather.ts']]), said(r))
  }

  // 几处一起：五样各坏至少一处，第 4 样坏两处，共 6 处，彼此不让哪一样不核（第二节各样的「只在…时核」都还满足）。
  //   SKILL.md 第 3 行键名拼错成 descripton → 「缺键」description，没有行号；name 照旧，第 2 样照核（第 1 样第 4 条）
  //   .claude/skills/toy 工作区里有、指对了，只是没进索引 → 「没有软链」，没有行号、没有点名（第 2 样第 3 条）
  //   多一份 skill/references/providers/apify.md、没人点它 → 「文件在但没点名」，点名 references/providers/apify.md（第 3 样第 4 条）
  //   SKILL.md 第 8 行 npm run tidy、第 9 行 npm run gather → 两处「没有这个命令」（第 4 样第 3 条）
  //   guide.md 第 3 行 scripts/lib/c.ts → 「脚本不在」（第 5 样第 2 条）
  const many = join(tmp, 'skill-entry-many')
  const manySkill = swap(swap(swap(skillMd, 3, 'descripton: 玩具 skill，只给自检用'), 8, '整理：`npm run tidy`。'),
    9, '采集：`npm run gather`，脚本是 `scripts/collect.ts`。')
  if (seed(many, { skill: manySkill, guide: swap(guideMd, 3, '跑 `npm run check` 核一遍；工具在 scripts/lib/c.ts。'),
    apify: true, claudeIndexed: false })) {
    const r = runToolBoth('skill 在坏了六处的玩具树上跑', 'skill', [], many, { status: 1, soft: [0] })
    if (r.ok) named('Skill 入口：一棵树坏了六处时以 1 退出、第一行说 6 处，六处各恰好一行，各带位置、第几样与点名的东西',
      each(r, [
        ['skill/SKILL.md', '第 1 样', 'description'],
        ['.claude/skills/toy', '第 2 样'],
        ['skill/references/providers/apify.md', '第 3 样', 'references/providers/apify.md'],
        ['skill/SKILL.md:8', '第 4 样', 'tidy'],
        ['skill/SKILL.md:9', '第 4 样', 'gather'],
        ['skill/references/guide.md:3', '第 5 样', 'scripts/lib/c.ts'],
      ]), said(r))
  }

  // 读不到（第二节第 0 类）：两样输入在同一棵树里一起读不到，各报一条，第 0 类写成「读不到」，没有点名。
  //   package.json 的 scripts 是数组 → 命令读不到（第十四节第 2 条：不是对象，不能拿数组的下标当命令名），
  //     文件记 package.json，第 4 样不核（第 0 类第 3 条）
  //   不 git init → git ls-files 以非 0 退出，软链整份读不到（第十四节第 4 条），文件记 `.claude/skills/、.agents/skills/`，
  //     第 2 样不核（第 0 类第 5 条）
  // 第 1、3、5 样照核、都成立（SKILL.md、reference、scripts/ 都与好树相同），所以恰好 2 处。
  // 这里不写成「package.json 不是 JSON」：玩具树是入口的当前目录，tsx 起来时 Node 自己就去读当前目录的 package.json，
  // 读到不是 JSON 的当场以 1 退出（ERR_INVALID_PACKAGE_CONFIG），入口一行也没跑，那一跑的红与入口无关
  const unreadable = join(tmp, 'skill-entry-unreadable')
  if (seed(unreadable, { pkg: JSON.stringify({ name: 'toy', private: true, scripts: ['collect', 'check'] }), repo: false })) {
    const r = runToolBoth('skill 在 scripts 是数组、又不是 git 仓库的玩具树上跑', 'skill', [], unreadable, { status: 1, soft: [0] })
    if (r.ok) named('Skill 入口：package.json 的命令与软链都读不到时以 1 退出、第一行说 2 处，package.json 与 .claude/skills/、.agents/skills/ 各一行读不到',
      each(r, [['package.json', '读不到'], ['.claude/skills/、.agents/skills/', '读不到']]), said(r))
  }
})

// ---- 整跑那份报告里的豁免行，也要随负片改口（入口的第二处）----
group('exempt-lead', [], () => {
  // 上面那条断言守的是 `--brief`；**同一句话在 mutate.ts 里有两处**。入口在自检的
  // 验证基础设施闭包里，指着它、显式写了 `by` 且不是 `test` 的变异会被「自己验自己」拦下；
  // 不写 `by` 或写 `by: test` 不被拦，但当前需求测试没走到整跑报告打印豁免行的这一段，
  // 所以这里只有自检夹具、没有负片。造一份最小语料真跑一遍整跑：一条会被抓到的变异 ＋ 两条豁免，
  // 一条命中、一条不命中，两支话在同一次输出里各出现一次。约 2.7 秒。
  // 前置条件问的是 `ok`,不是「输出非空」—— 跑起来了就必须断言,一个字不打也算红
  const both = runToolBoth('mutate 整跑那份报告的豁免行随负片改口', 'mutate', [], bothTmp)
  if (both.ok && !/^\s*⊘ X1\.a 名下有负片/m.test(both.stdout)) {
    failed++
    console.error('  ✗ 整跑那份报告里，名下有负片的那条没这么说 —— 又写死了')
  } else if (both.ok && !/^\s*⊘ X1\.b 名下无变异/m.test(both.stdout)) {
    failed++
    console.error('  ✗ 整跑那份报告里，名下没有变异的那条没这么说')
  }
})

group('audit-entry', [], () => {
  let ownedToyRoot: string | undefined;
  let fixtureReported = false;
  let runnerReportedFailure = false;
  let observedA: string | undefined;
  let observedB: string | undefined;
  let dupNamesRun: { status: number | null; stdout: string; stderr: string } | undefined;
  let dupIdsRun: { status: number | null; stdout: string; stderr: string } | undefined;
  // 夹具没造对只报一次、只计一次失败。`raw` 是要交给人读的那份原始报告（报告认不出那一支给）：
  // 逐行加前缀再打，免得报告里自己的 `✗ …` 行顶格打出来，被 `killsMatched` 与汇总正则当成自检的话
  const fixtureFailure = (why: string, raw?: { stdout: string; stderr: string }): void => {
    if (fixtureReported || runnerReportedFailure) return;
    fixtureReported = true;
    failed++;
    console.error(`  ✗ audit-entry${SELFCHECK_FIXTURE_MARK}：${why.replace(/[\r\n]+/g, ' ')}`);
    if (raw === undefined) return;
    const dump = (stream: string, text: string): void => {
      console.error(`    ┌ 普通审计的原始 ${stream}${text ? '' : '（空）'}`);
      if (text) console.error(text.replace(/\n$/, '').split('\n').map((line) => `    │ ${line}`).join('\n'));
    };
    dump('stdout', raw.stdout);
    if (raw.stderr) dump('stderr', raw.stderr);
  };
  const sourceText = "/** Ordinary synthetic references: X1, X1.a, X1.b. */\nexport const toyReferences = ['X1', 'X1.a', 'X1.b'] as const;\n";
  const requirements = {
    "requirements": [
      {
        "id": "X1",
        "cat": "X",
        "pri": "P2",
        "text": "Synthetic ordinary report classification example.",
        "accept": [
          {
            "id": "X1.a",
            "text": "Synthetic criterion with a declared negative case."
          },
          {
            "id": "X1.b",
            "text": "Synthetic criterion without a declared negative case."
          },
          {
            "id": "X1.c",
            "text": "Synthetic criterion claimed only by the end-to-end run."
          }
        ]
      }
    ]
  };
  const mutationData = {
    "mutations": [
      {
        "id": "toy-negative-alpha",
        "req": "X1.a",
        "why": "Synthetic data relationship for criterion A."
      },
      {
        "id": "toy-selfcheck-gamma",
        "req": "X1.c",
        "why": "Synthetic end-to-end negative for criterion C.",
        "by": "selfcheck"
      }
    ],
    "exemptions": [
      {
        "req": "X1.a",
        "why": "TOY_EXEMPT_ALPHA_7c6f: synthetic justification A."
      },
      {
        "req": "X1.b",
        "why": "TOY_EXEMPT_BETA_2d91: synthetic justification B."
      }
    ]
  };
  // 解释器只按编号与理由记号认豁免行。两条预期是照上面自造的资料关系手推的，不取自审计的运行结果：
  // `mutationData` 只有一条变异、记在 X1.a 名下，所以 X1.a 那条豁免该说「名下有负片」；X1.b 名下
  // 一条也没有，该说「名下无变异」。预期只写在文末两条 `named` 里 —— 标签是字面量，清册才看得见。
  // 推导与三种弄坏法的实测见 ADR-70「还第 790 行」那一节。
  const definitions = [
    {
      "criterion": "X1.a",
      "why": "TOY_EXEMPT_ALPHA_7c6f: synthetic justification A."
    },
    {
      "criterion": "X1.b",
      "why": "TOY_EXEMPT_BETA_2d91: synthetic justification B."
    }
  ];

  function interpretReport(stdout: string, definitions: readonly { criterion: string; why: string }[]) {
    const plain = stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r\n/g, '\n');
    const lines = plain.split('\n');
    const units = [...lines, ...plain.split(/\n[ \t]*\n/)];
    const ids = definitions.map((definition) => definition.criterion);
    const idPattern = (id: string) => new RegExp(`(?<![A-Za-z0-9_.])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_.])`);
    const idsIn = (unit: string) => ids.filter((id) => idPattern(id).test(unit));
    const hasClassification = (unit: string) => unit.includes('名下有负片') || unit.includes('名下无变异');
    const indent = (line: string) => line.match(/^[ \t]*/)![0].length;
    const records: { criterion: string; why: string; actual: string; evidence: string }[] = [];
    for (const id of ids) {
      if (lines.filter((line) => idPattern(id).test(line) && hasClassification(line)).length > 1) {
        return { qualified: false, reason: `${id} 带分类的行不止一处`, records };
      }
    }
    // 只是多认得一种排法，不是要求报告这么排：带且只带一个编号、又带分类的那一行，可以领下面紧跟着、
    // 缩进更深的理由行；碰到空行、别的编号、别的分类或同级缩进就停。
    for (let index = 0; index < lines.length; index++) {
      const header = lines[index];
      if (idsIn(header).length !== 1 || !hasClassification(header)) continue;
      const owned = [header];
      for (let next = index + 1; next < lines.length; next++) {
        const line = lines[next];
        if (!line.trim() || indent(line) <= indent(header) || idsIn(line).length || hasClassification(line)) break;
        owned.push(line);
      }
      if (owned.length > 1) units.push(owned.join('\n'));
    }
    for (const definition of definitions) {
      const reasonOccurrences = plain.split(definition.why).length - 1;
      if (reasonOccurrences !== 1) return { qualified: false, reason: `${definition.criterion} 的豁免理由在报告里不是恰好出现一次`, records };
      const candidates = units.filter((unit) => unit.includes(definition.why)
        && idPattern(definition.criterion).test(unit)
        && definitions.filter((other) => unit.includes(other.why)).length === 1
        && ids.filter((id) => idPattern(id).test(unit)).length === 1);
      // 取能独立对上的最小那一行或一段就够了。认不得的排法交人工读，从不算语义红。
      candidates.sort((a, b) => a.length - b.length);
      if (!candidates.length) return { qualified: false, reason: `${definition.criterion} 的编号与理由对不上同一行或同一段`, records };
      const unit = candidates[0];
      const classes = [
        ...(unit.includes('名下有负片') ? ['has-negative'] : []),
        ...(unit.includes('名下无变异') ? ['no-mutation'] : []),
      ];
      if (classes.length !== 1) return { qualified: false, reason: `${definition.criterion} 那一处两种说法不是恰好有一种`, records };
      records.push({ criterion: definition.criterion, why: definition.why, actual: classes[0], evidence: unit });
    }
    return { qualified: true, records };
  }

  try {
    ownedToyRoot = mkdtempSync(join(tmpdir(), 'selfcheck-audit-entry-'));
    if (CLAIMS_PATH !== '.check-cache/test-claims.json' || ENTRY_CLAIMS_PATH !== '.check-cache/selfcheck-claims.json') {
      fixtureFailure('两份覆盖记录的路径常量与本组写死的不一样');
      return;
    }
    for (const directory of ['scripts', 'scripts/check', 'docs', 'docs/adr', 'skill', '.check-cache']) {
      mkdirSync(join(ownedToyRoot, directory), { recursive: true });
    }
    const encode = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
    // 认领记录的指纹算整个仓库、要问 git（claimInputs，ADR-233）：玩具树建成一个 git 仓库，
    // 两份记录在别的文件都写好之后按玩具树现算的指纹写，树改了就重写一遍
    fixtureGitOrThrow(['init', '-q'], { cwd: ownedToyRoot });
    const toyRoot = ownedToyRoot;
    const claimsFiles = (): (readonly [string, string])[] => {
      const sourceHash = fingerprint(claimInputs(toyRoot));
      const unitClaims = { source_hash: sourceHash, covered: ['X1'], criteria: ['X1.a', 'X1.b'], tensions: [] };
      // X1.c 只由入口那份认领：审计把入口那份原样交进判定，汇总行才数得出「入口认领 1」（ADR-70「审计读入口认领那处接线没有负片」）
      const entryClaims = { source_hash: sourceHash, covered: [], criteria: ['X1.c'], tensions: [] };
      return [[CLAIMS_PATH, encode(unitClaims)], [ENTRY_CLAIMS_PATH, encode(entryClaims)]];
    };
    // 都是自造的玩具输入，不是真实产品测试的覆盖证据。
    const inputs: readonly (readonly [string, string])[] = [
      ['package.json', '{"private":true,"type":"module"}\n'],
      ['scripts/toy-reference.ts', sourceText],
      ['docs/requirements.json', encode(requirements)],
      ['scripts/check/mutations.json', encode(mutationData)],
    ];
    const writeAll = (list: readonly (readonly [string, string])[]): void => {
      for (const [relative, body] of list) {
        const filename = join(toyRoot, relative);
        mkdirSync(dirname(filename), { recursive: true });
        writeFileSync(filename, body);
      }
    };
    writeAll(inputs);
    const files = [...inputs, ...claimsFiles()];
    writeAll(files);
    if (files.some(([relative, body]) => readFileSync(join(ownedToyRoot!, relative), 'utf8') !== body)) {
      fixtureFailure('玩具树里读回的字节与写下去的不一样');
      return;
    }
    // 以 1 退出放宽成软结果、由下面那条具名断言判：审计算指纹的范围与写记录那一侧对不上时，它说「记录是旧的」、以 1 退出（ADR-233）。
    // audit.ts 在本文件的验证基础设施闭包里，指名自检的变异会被「自己验自己」拦下，所以这条断言没有配变异
    const run = runToolBoth('audit-entry 起普通审计', 'audit', [], ownedToyRoot, { status: 0, soft: [1] });
    if (!run.ok) {
      runnerReportedFailure = true;
      return; // runBoth 已经带进程记号报过、计过一次
    }
    named('审计入口：覆盖记录按整个玩具仓库现算的指纹写下，审计认它是新的、以 0 退出', run.status === 0,
      `退出码 ${run.status}；stderr 末几行：${stderrTail(run.stderr)}`);
    if (run.status !== 0) return;
    // 两份认领记录都原样交进了判定：照上面的资料手数 —— 判据三条，单元认领 X1.a、X1.b，只有入口认领的是 X1.c；
    // 玩具需求的类别是 X，不是红线，红线那三栏都是 0。入口那份交成空的、或两份交反了，这一行就变（ADR-70
    // 「审计读入口认领那处接线没有负片」）。audit.ts 在验证基础设施闭包里，这条同样配不了变异，手工改过一次核过
    named('审计入口：两份认领记录原样交进判定，验收判据那一行数出单元认领 2、入口认领 1',
      run.stdout.includes('验收判据 3 条 · 有测试认领 2 · 入口认领 1 · 其中红线 0 条（测试认领 0 · 入口认领 0 · 显式豁免 0）'),
      `输出：\n${run.stdout}`);
    // 那一行逐条手数：X1 有单元认领（测试✓），没有记在需求号名下的变异（变异·）；三条判据都有认领，
    // 判据级负片是 X1.a 与 X1.c 两条；引用只有 scripts/toy-reference.ts 一处（登记表自己不算）。
    // 变异目录或下游语料交成空的，「负片 2」或「引用 1 处」就变
    named('审计入口：变异目录与下游语料原样交进判定，X1 那一行是判据 3(负片 2)/3、引用 1 处',
      run.stdout.includes('✓ X1  X  测试✓ 变异·  判据 3(负片 2)/3  引用 1 处'),
      `输出：\n${run.stdout}`);
    if (files.some(([relative, body]) => readFileSync(join(ownedToyRoot!, relative), 'utf8') !== body)) {
      fixtureFailure('审计跑完，玩具树里的源码、资料或覆盖记录变了');
      return;
    }
    const interpretation = interpretReport(run.stdout, definitions);
    if (!interpretation.qualified) {
      // 认不出不算语义红，也不算抓到：原始报告连同 stderr 交出来待人工读，玩具树随后照常删掉
      fixtureFailure(`${interpretation.reason ?? '报告里的豁免行认不出'}，原始报告附在下面，待人工读`,
        { stdout: run.stdout, stderr: run.stderr });
      return;
    }
    observedA = interpretation.records.find((record) => record.criterion === 'X1.a')?.actual;
    observedB = interpretation.records.find((record) => record.criterion === 'X1.b')?.actual;
    if (!observedA || !observedB) {
      fixtureFailure('解释合格了，却没交回 X1.a、X1.b 两条记录');
      return;
    }
    // 改了一份 Skill 说明、不重写记录：审计要说「覆盖记录是旧的」、以 1 退出（ADR-233）。说明随后改回，记录照旧新鲜
    const skillDoc = join(toyRoot, 'skill', 'SKILL.md');
    writeFileSync(skillDoc, '# 玩具说明（改过）\n');
    const stale = runToolBoth('audit-entry 起普通审计：改了一份 Skill 说明、没重跑测试', 'audit', [], ownedToyRoot, { status: 1, soft: [0] });
    if (!stale.ok) {
      runnerReportedFailure = true;
      return;
    }
    named('审计入口：改了一份 Skill 说明、没重跑测试，审计说覆盖记录是旧的、以 1 退出',
      stale.status === 1 && stale.stderr.includes('覆盖记录是旧的'),
      `退出码 ${stale.status}；stderr 末几行：${stderrTail(stale.stderr)}`);
    rmSync(skillDoc);
    // 第二跑：玩具树里加一份决策记录，里面两张欠条同名。审计要把「短名字有错」计成硬失败、以 1 退出 ——
    // 行怎么写由需求测试守着（`ledgerGaps`），计进硬失败这一下只有真起审计才看得见（ADR-211 的欠条「两处入口接线没有测试」）
    writeFileSync(join(ownedToyRoot, 'docs', 'adr', 'ADR-1-玩具.md'),
      '# ADR-1 玩具\n\n> ⚠️ 欠条「甲」：x · 重启条件：y\n\n> ⚠️ 欠条「甲」：z · 重启条件：w\n');
    // 树里多了一份文件，两份认领记录按新的树重写 —— 不重写的话审计先说「记录是旧的」，走不到欠条那一段
    writeAll(claimsFiles());
    const dup = runToolBoth('audit-entry 起普通审计：一条记录里两张欠条同名', 'audit', [], ownedToyRoot, { status: 1, soft: [0] });
    if (!dup.ok) {
      runnerReportedFailure = true;
      return;
    }
    dupNamesRun = { status: dup.status, stdout: dup.stdout, stderr: dup.stderr };
    // 第三跑：变异目录里编号重复 —— 读取函数拒，审计不往下审，以 1 退出（ADR-242）
    writeFileSync(join(ownedToyRoot, 'scripts', 'check', 'mutations.json'),
      encode({ ...mutationData, mutations: [...mutationData.mutations, mutationData.mutations[0]] }));
    const dupIds = runToolBoth('audit-entry 起普通审计：变异目录编号重复', 'audit', [], ownedToyRoot, { status: 1, soft: [0] });
    if (!dupIds.ok) {
      runnerReportedFailure = true;
      return;
    }
    dupIdsRun = { status: dupIds.status, stdout: dupIds.stdout, stderr: dupIds.stderr };
  } catch (error) {
    fixtureFailure(error instanceof Error ? error.message : String(error));
    return;
  } finally {
    if (ownedToyRoot !== undefined) {
      try { rmSync(ownedToyRoot, { recursive: true, force: true }); }
      catch (error) { fixtureFailure(error instanceof Error ? error.message : String(error)); }
    }
  }
  if (fixtureReported || runnerReportedFailure) return;
  named('audit-exempt-X1.a-has-named-negative', observedA === 'has-negative',
    'X1.a 那条豁免（理由带 TOY_EXEMPT_ALPHA_7c6f）该说「名下有负片」');
  named('audit-exempt-X1.b-has-no-mutation', observedB === 'no-mutation',
    'X1.b 那条豁免（理由带 TOY_EXEMPT_BETA_2d91）该说「名下无变异」');
  named('审计入口：一条记录里两张欠条同名时把短名字有错计成硬失败，以 1 退出',
    dupNamesRun?.status === 1 && dupNamesRun.stdout.includes('docs/adr/ADR-1-玩具.md:5 欠条的短名字有错'),
    `退出码 ${dupNamesRun?.status}；输出：\n${dupNamesRun?.stdout}stderr 末几行：${stderrTail(dupNamesRun?.stderr ?? '')}`);
  named('审计入口：变异目录编号重复时不往下审、点名那个编号，以 1 退出',
    dupIdsRun?.status === 1 && dupIdsRun.stderr.includes('变异目录里编号重复：toy-negative-alpha') && dupIdsRun.stdout === '',
    `退出码 ${dupIdsRun?.status}；输出：\n${dupIdsRun?.stdout}stderr 末几行：${stderrTail(dupIdsRun?.stderr ?? '')}`);
});

// ---- 子集基线：先验正常代码，同一配置只验一次，未通过就不能施加变异 ----
group('mutation-baseline', [], () => {
  const seed = (name: string, badBaseline: boolean) => {
    const dir = join(tmp, name)
    const marker = join(tmp, `${name}.calls`)
    mkdirSync(join(dir, 'scripts', 'check'), { recursive: true })
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'requirements.json'),
      JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }))
    writeFileSync(join(dir, 'docs', 'ARCHITECTURE.md'), ORDER_TABLE_STUB)
    const source = "export const a = 'keepA'\nexport const b = 'keepB'\n"
    const target = join(dir, 'scripts', 'check', 'a.ts')
    writeFileSync(target, source)
    // marker 在被复制的目录之外：正常基线和后续变异各跑一次，都写进同一份记录。
    // 假验证者仍用真实的 group/eq 调用形状，清册才能把点名断言归进 only 组。
    writeFileSync(join(dir, 'scripts', 'test.ts'), [
      "import { appendFileSync, readFileSync } from 'node:fs'",
      "const source = readFileSync('scripts/check/a.ts', 'utf8')",
      "const changed = !source.includes('keepA') || !source.includes('keepB')",
      `appendFileSync(${JSON.stringify(marker)}, changed ? 'mutant\\n' : 'baseline\\n')`,
      "const eq = (label: string, cond: boolean) => {",
      "  if (!cond) { console.log('  ✗ ' + label); process.exitCode = 1 }",
      '}',
      'const group = (_id: string, _needs: string[], fn: () => void) => fn()',
      "if (!process.argv.includes('--only=only')) throw new Error('没有按 only 组选跑')",
      `group('only', [], () => { eq('甲', ${badBaseline ? 'false' : '!changed'}) })`,
      "if (process.exitCode === 1) console.log('\\n1 个失败\\n')",
      "else console.log('\\n全部通过（执行 1 条断言；覆盖 0 条需求）\\n')",
      '',
    ].join('\n'))
    const mutations = [
      { id: 'M-X-a', req: 'X1.a', why: '正常值被改坏，断言必须失败', file: 'scripts/check/a.ts',
        find: 'keepA', replace: 'goneA', by: 'test', kills: ['甲'] },
      { id: 'M-X-b', req: 'X1.a', why: '另一个正常值被改坏，断言必须失败', file: 'scripts/check/a.ts',
        find: 'keepB', replace: 'goneB', by: 'test', kills: ['甲'] },
    ]
    writeFileSync(join(dir, 'scripts', 'check', 'mutations.json'),
      JSON.stringify({ mutations: badBaseline ? mutations.slice(0, 1) : mutations }))
    return { dir, marker, target, source }
  }

  const good = seed('mutation-baseline-once', false)
  const ran = runToolBoth('mutate 同配置基线一次，随后两条变异各运行一次',
    'mutate', ['--jobs=1'], good.dir)
  if (ran.ok) {
    const calls = fileText(good.marker).split('\n').filter(Boolean)
    named('mutate 同配置只验一次正常代码，且先于两条变异',
      JSON.stringify(calls) === JSON.stringify(['baseline', 'mutant', 'mutant']),
      `实际调用顺序是 ${JSON.stringify(calls)}`)
    named('mutate 基线之后两条变异都被具名断言抓到',
      /2 个变异全部被抓到/.test(ran.stdout), ran.stdout)
  }

  const bad = seed('mutation-baseline-reject', true)
  // 上一跑留下的启动数文件：mutate 开跑先删（ADR-145 第十三节第 2 小节）；这一跑基线不绿、不写新的，跑完就不该还在
  const stale = join(bad.dir, 'output', 'mutation-launches', 'launches.json')
  mkdirSync(dirname(stale), { recursive: true }); writeFileSync(stale, JSON.stringify({ schema: 'mutation-launches/v1', findings: [] }))
  const denied = runToolBoth('mutate 正常代码的子集已失败，不施加任何变异',
    'mutate', ['--jobs=1'], bad.dir, { status: 1 })
  if (denied.ok) {
    named('mutate 拒绝失败基线且目标文件仍是原文',
      denied.stderr.includes('子集基线') && denied.stderr.includes('未施加任何变异')
        && fileText(bad.marker) === 'baseline\n' && fileText(bad.target) === bad.source,
      `输出=${denied.stderr}，调用=${JSON.stringify(fileText(bad.marker))}，目标=${JSON.stringify(fileText(bad.target))}`)
    named('mutate 子集基线失败、没写启动数时，上一跑留下的启动数文件也已删掉', !existsSync(stale), `还在：${fileText(stale)}`)
  }
  // 开跑删不掉旧的启动数文件（这里那个路径是个不空的目录）：以 1 退出、不往下跑，退出前打一行删不掉（第二十一节第 2 小节末）。
  // 措辞没逐字定，只认一行同时说到「启动数文件」与「删不掉」；玩具树本来能正常跑完，验证者的调用记录是空的 = 正常基线与变异一条都没跑
  const stuck = seed('mutation-baseline-stuck', false)
  mkdirSync(join(stuck.dir, 'output', 'mutation-launches', 'launches.json', '占位'), { recursive: true })
  const held = runToolBoth('变异一步在启动数文件的路径是个目录的玩具树上起跑', 'mutate', ['--jobs=1'], stuck.dir, { status: 1, soft: [0] })
  if (held.ok) named('变异一步开跑删不掉旧的启动数文件时以 1 退出、说删不掉，正常基线与变异一条都没跑',
    held.status === 1 && `${held.stdout}\n${held.stderr}`.split('\n').some(l => l.includes('启动数文件') && l.includes('删不掉'))
      && fileText(stuck.marker) === '',
    `退出码 ${held.status}，验证者调用=${JSON.stringify(fileText(stuck.marker))}，输出末几行：${stderrTail(`${held.stdout}\n${held.stderr}`)}`)
})

// ---- 变异入口的启动数：真起 mutate，核计数接上了、只报数不判红（ADR-145 第十三节第 4 小节）----
// 不进任何变异的路由（与 mutation-cost-entry 同一要求）。期望全部从 ADR-145 第一、九、十三节手推、写在断言旁边，没有照实现的输出抄。
group('launch-count-entry', [], () => {
  const root = join(tmp, 'launch-count-entry'), calls = join(tmp, 'launch-count-entry.calls')
  // 两个玩具验证者共用的开头：每跑一次往被复制的目录之外那份记录追加「选组:baseline|mutant」；seen 是此前同一选组跑过几次正常基线
  const head = String.raw`import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const only = process.argv.find(a => a.startsWith('--only='))?.slice(7).split(',')
const src = readFileSync('scripts/toy.ts', 'utf8'), v = (k: string) => src.includes(k + " = 'ok'")
const sel = only?.join(',') ?? '全跑', mode = src.includes("'no'") ? 'mutant' : 'baseline', rec = ${JSON.stringify(calls)}
const seen = existsSync(rec) ? readFileSync(rec, 'utf8').split('\n').filter(l => l === sel + ':baseline').length : 0
appendFileSync(rec, sel + ':' + mode + '\n')
const start = (n: number) => { for (let i = 0; i < n; i++) spawnSync('true') }
`
  // 玩具需求测试：t-pass 起 20 次 true 再起 10 次 git；t-bypass 打完成功汇总后绕过 exit 事件退出（退出码与几行输出都完整，单独实测过）；t-full 给全跑那条
  const test = String.raw`const GROUPS = [{ id: 't-pass', needs: [] }, { id: 't-bypass', needs: [] }, { id: 't-full', needs: [] }]
let n = 0, bad = 0; const ok = (label: string, pass: boolean) => { n++; if (!pass) bad++; console.log((pass ? '  ✓ ' : '  ✗ ') + label) }
function group(id: string, fn: () => void) { if (!only || only.includes(id)) fn() }
group('t-pass', () => { start(20); for (let i = 0; i < 10; i++) spawnSync('git', ['--version']); ok('线内组的五个值都没变', ['p1', 'p2', 'p3', 'p4', 'p5'].every(v)) })
group('t-bypass', () => { ok('绕过退出事件组的值没变', v('bypass')) })
group('t-full', () => { ok('全跑组的值没变', v('full')) })
if (bad) { console.log('\n' + bad + ' 个失败\n'); process.exitCode = 1 } else console.log('\n全部通过（执行 ' + n + ' 条断言；覆盖 0 条需求）\n')
if (sel === 't-bypass') (process as any).reallyExit(process.exitCode ?? 0)
`
  // 玩具自检：s-over 在点名的断言之前起 51 次、之后再起 3 次（付费按打印那一刻算，不按整跑）；
  // s-drift 每次都在断言之前起 51 次，第二次正常基线在断言之后多起 1 次 —— 整跑 51 对 52，付费两次都是 51
  const self = String.raw`let bad = 0
const named = (label: string, pass: boolean, why: string) => { if (pass) console.log('  ✓ ' + label); else { bad++; console.log('  ✗ ' + label + '：' + why) } }
const group = (id: string, _needs: string[], fn: () => void) => { if (only?.includes(id)) fn() }
group('s-over', [], () => { start(51); named('超线组的值没变', v('over'), '值被改了'); start(3) })
group('s-drift', [], () => { start(51); named('计数不稳组的值没变', v('drift'), '值被改了'); if (mode === 'baseline' && seen > 0) start(1) })
if (bad) { console.log('✗ 脚本自检：' + bad + ' 项失败'); process.exitCode = 1 } else console.log('✓ 脚本自检（只跑 ' + only!.length + ' 组）：点名的那几组都跑完了，一条断言都没红')
`
  const mut = (k: string, route: object) => ({ id: `M-L-${k}`, req: 'harness', why: '玩具验证者读的那个值被改坏，读它的断言该红',
    file: 'scripts/toy.ts', find: `${k} = 'ok'`, replace: `${k} = 'no'`, ...route })
  const mutations = [...['p1', 'p2', 'p3', 'p4', 'p5'].map(k => mut(k, { by: 'test', kills: ['线内组的五个值都没变'] })),
    mut('bypass', { by: 'test', kills: ['绕过退出事件组的值没变'] }), mut('over', { by: 'selfcheck', kills: ['超线组的值没变'] }),
    mut('drift', { by: 'selfcheck', kills: ['计数不稳组的值没变'] }),
    mut('full', { full_run: { reason: '玩具的全跑组没有点名的断言', recheck_when: '全跑组的断言有了点名' } })]
  let ran: ReturnType<typeof runToolBoth> | undefined
  try {
    for (const d of ['scripts/check', 'docs']) mkdirSync(join(root, d), { recursive: true })
    // 玩具源码每条变异的锚点各一行；依赖锁随便写一份 —— 成本报告的源码身份含它的指纹，缺了就取不到
    for (const [f, text] of [['docs/requirements.json', '{"requirements":[]}\n'], ['docs/ARCHITECTURE.md', ORDER_TABLE_STUB], ['package-lock.json', '{}\n'],
      ['scripts/toy.ts', mutations.map(m => `export const ${m.find}\n`).join('')], ['scripts/test.ts', head + test],
      ['scripts/check/selfcheck.ts', head + self], ['scripts/check/mutations.json', JSON.stringify({ mutations, exemptions: [] })]])
      writeFileSync(join(root, f), text)
    ran = runToolBoth('mutate 在启动数玩具树上照常跑完', 'mutate', ['--jobs=1'], root)
  } catch (e) { failed++; console.error(`  ✗ 启动数入口夹具${SELFCHECK_FIXTURE_MARK}：${e instanceof Error ? e.message : String(e)}`) }
  if (!ran?.ok) return   // 没跑起来：上面或 runBoth 已带记号报过，下面的断言只会说错原因
  // 玩具树按设计路由成 4 种选组配置（8 条）加 1 条全跑，才轮得到下面的断言；不然是夹具没造对，不是计数红了
  if (!ran.stdout.includes('子集选跑 8 条、4 种配置；整跑 1 条')) { failed++; console.error(`  ✗ 启动数入口玩具路由${SELFCHECK_FIXTURE_MARK}：${ran.stdout}`); return }
  const lines = ran.stdout.split('\n'), segs = (p: string) => lines.filter(l => l.startsWith(p)).map(l => summaryOf(l.slice(p.length)))
  const cost = segs('MUTATION_COST_JSON '), seg = segs('MUTATION_LAUNCHES_JSON ')
  const source = cost.length === 1 ? cost[0].report?.identity?.sourceIdentity : undefined
  const out = seg.length === 1 ? seg[0] : {}, file = jsonFile(join(root, 'output', 'mutation-launches', 'launches.json')) ?? {}
  const findings: any[] = Array.isArray(out.findings) ? out.findings : [], has = (f: object) => findings.some(g => isDeepStrictEqual(g, f))
  const said = `机器段 ${seg.length} 行，发现：${JSON.stringify(out.findings)}`
  // 配置键 = JSON.stringify([验证者, 排序后的选组])。先后（第九节）：全跑在最前，其余按配置键的字符串比较（"s" < "t"，
  // s-drift < s-over，t-bypass < t-pass）；不确定那条顶在它原来那条 paid 的位置（第十三节 settleLaunches）
  const key = (by: string, g: string) => JSON.stringify([by, [g]])
  const [DRIFT, OVER, BYPASS, PASS] = [key('selfcheck', 's-drift'), key('selfcheck', 's-over'), key('test', 't-bypass'), key('test', 't-pass')]
  const expected = [{ kind: 'full-run', id: 'M-L-full' }, { kind: 'unsteady', config: DRIFT, drift: '整跑 51 次对 52 次' },
    { kind: 'paid', config: OVER, id: 'M-L-over', paid: 51 }, { kind: 'missing', config: BYPASS, ids: ['M-L-bypass'] }]
  // 20 次 true × 5 条 = 100，等于线不报；git 算进去就是 30 × 5 = 150，会报
  const pass = (Array.isArray(out.tally) ? out.tally : []).find((t: any) => t?.config === PASS)
  named('启动数入口：需求测试配置起 20 次、落 5 条变异正好 100 不报，同组另起的 10 次 git 不计',
    pass?.launches === 20 && pass?.running === 5 && Array.isArray(out.findings) && !findings.some(f => f?.config === PASS),
    `线内那种配置的计数：${JSON.stringify(pass)}；${said}`)
  named('启动数入口：自检变异在点名的断言之前起 51 次，报超线 51', has(expected[2]), said)
  const runs: Record<string, number> = {}
  for (const l of fileText(calls).split('\n')) if (l.endsWith(':baseline')) runs[l.slice(0, -9)] = (runs[l.slice(0, -9)] ?? 0) + 1
  // 第一遍判定里 s-over、s-drift 都有 paid（51 > 50），各重跑一次；t-pass 无发现、t-bypass 缺计数，都不重跑；全跑没有正常基线
  named('启动数入口：报了超线的配置再跑一次正常基线，其余配置只跑一次',
    isDeepStrictEqual(runs, { 's-drift': 2, 's-over': 2, 't-bypass': 1, 't-pass': 1 }), `各选组的正常基线次数：${JSON.stringify(runs)}`)
  named('启动数入口：两次正常基线计数不同的配置报不确定、不报超线',
    has(expected[1]) && !findings.some(f => f?.kind === 'paid' && f?.config === DRIFT), said)
  named('启动数入口：验证者绕过 exit 事件退出的配置报缺计数', has(expected[3]), said)
  named('启动数入口：没有选组的全跑变异报全跑', has(expected[0]), said)
  named('启动数入口：这些都报出来时 mutate 照样以 0 退出、报全部被抓到', /9 个变异全部被抓到/.test(ran.stdout), lines.slice(-12).join('\n'))
  named('启动数入口：机器段与计数文件的树身份都等于同一跑成本报告的源码身份',
    typeof source === 'string' && out.schema === 'mutation-launches/v1' && out.source === source && file.source === source,
    `成本报告 ${JSON.stringify(source)}，机器段 ${JSON.stringify(out.source)}，文件 ${JSON.stringify(file.source)}`)
  named('启动数入口：机器段与计数文件的发现一致，正是手推的四条',
    isDeepStrictEqual(out.findings, expected) && isDeepStrictEqual(file.findings, expected), `${said}；文件里：${JSON.stringify(file.findings)}`)
  // 有计数的 3 种（t-bypass 缺计数，全跑没有基线）；会提前停的两条都付 51，并列取配置键在前的 s-drift；不提前停的只有 t-pass
  const tally = `启动数（只报数）：3 种配置有计数；会提前停的最多付 51 次（M-L-drift，${DRIFT}）；不提前停的启动×条数最多 100（${PASS}，20 × 5）`
  named('启动数入口：只报数那一行照格式打在 stdout 里', lines.some(l => l.trim() === tally), `应有一行：${tally}`)
  // 进程内耗时那一行（第二十七节第 2 小节、第 4 小节第二条），三句「数不出来时」按先后手推：有计数的三种配置
  // （下面 baselines 那条：t-pass 20、s-over 54、s-drift 51，git 不算）→ 第一句不成立；9 条都真起了验证者、以 0 退出报全部被抓到，
  // 经过时间都是大于 0 的实测毫秒，单位（含全跑那条在内的中位数）不是 0 → 第二句不成立；三种整跑都大于 0 次，t-bypass 缺计数、
  // 全跑没有基线都不算，组内不起进程的配置一种也没有 → 第三句。行首缩进不核，只认去掉行首空白后的全文；「结论之前」第 4 小节没要求，不核
  const inProcAt = lines.flatMap((l, i) => l.trimStart().startsWith('进程内耗时') ? [i] : [])
  const billAt = lines.findIndex(l => l.includes('按验证者记账')), IN_PROC = '进程内耗时：组内不起进程的配置没有实测的变异耗时（只报数）'
  named('启动数入口：进程内耗时恰打一行、在按验证者记账那一行之后，组内没有不起进程的配置时是数不出来的第三句',
    inProcAt.length === 1 && billAt >= 0 && inProcAt[0] > billAt && lines[inProcAt[0]].trimStart() === IN_PROC,
    `应有恰一行：${IN_PROC}；含「按验证者记账」的在第 ${billAt} 行（-1 是没有），以进程内耗时开头的在第 ${JSON.stringify(inProcAt)} 行：\n${lines.slice(Math.max(billAt, 0)).join('\n')}`)
  // 人读的那几行（第十三节第 2 小节「输出」第 2 条）：有发现时一行标题，后面是 launchReport 的每一行、各缩进四格，都在「子集选跑」
  // 那一行后面。这一跑有四条发现（上面 expected），所以标题必须在。其中 s-drift 那条不确定，照第十三节第 3 小节末的原文报两行：
  // 第一行 drift 是上面手推的「整跑 51 次对 52 次」，缩进四格；第二行原文本身以四格起头，再缩进四格就是八格，紧跟在第一行后面。
  // 全跑那条排在它前面（第九节），它的原文这里不推，只要求不确定那条不是标题下的头一行，且从标题下一行直到机器段（第 3 条，标题后那行 MUTATION_LAUNCHES_JSON）之前每行都缩进四格
  const subset = lines.findIndex(l => l.includes('子集选跑 8 条、4 种配置；整跑 1 条'))
  // 标题的措辞照第二十一节第 4 小节末改过
  const title = lines.findIndex(l => l.trim() === '检查链最后一步的启动数闸门会照下面这些判（变异一步只报数）：')
  named('启动数入口：有发现时打一行「检查链最后一步的启动数闸门会照下面这些判」，在子集选跑那一行后面', subset >= 0 && title > subset,
    `子集选跑在第 ${subset} 行，标题在第 ${title} 行（-1 是没有）：\n${lines.slice(Math.max(subset, 0)).join('\n')}`)
  const shaky1 = `    ✗ ${DRIFT} 的启动数不确定：同一棵树上两次正常基线不一样（整跑 51 次对 52 次），不按超线报`
  const shaky2 = '        启动数不再是树的函数，判红就成了按运气红（第六节）：先查这种配置两次起的进程为什么不一样'
  const at = lines.indexOf(shaky1), json = title < 0 ? -1 : lines.findIndex((l, i) => i > title && l.startsWith('MUTATION_LAUNCHES_JSON ')), body = json > title ? lines.slice(title + 1, json) : []
  named('启动数入口：标题后面是报告的每一行、各缩进四格，启动数不确定那一条的两行照原文挨着',
    title >= 0 && at > title + 1 && json > at + 1 && lines[at + 1] === shaky2 && body.every(l => l.startsWith('    ')),
    `标题在第 ${title} 行，不确定那一条的第一行在第 ${at} 行，标题后的机器段在第 ${json} 行（-1 是没有）；其间没缩进四格的：${JSON.stringify(body.filter(l => !l.startsWith('    ')))}：\n${lines.slice(Math.max(subset, 0)).join('\n')}`)
  // head 是维护比较的那个 head 提交（第十三节第 2 小节第 3 条）。玩具树由 mutationFixtureEnv 建成两个提交、把 HEAD^1 交给
  // MUTATE_BASE_SHA 当比较基线，所以 head 是玩具仓库的 HEAD（mutation-cost-entry 也把成本报告的 headSha 钉在 rev-parse HEAD 上）；
  // HEAD^1 一并取出来：写成比较基线那一个的话，两者不同，这条红
  const revs = fixtureGit(['rev-parse', 'HEAD', 'HEAD^1'], { cwd: root })
  const [toyHead, toyBase] = revs.status === 0 ? revs.stdout.trim().split('\n') : []
  if (!toyHead || !toyBase || toyHead === toyBase) { failed++; console.error(`  ✗ 启动数入口玩具仓库的提交${SELFCHECK_FIXTURE_MARK}：${revs.stderr || revs.error || revs.stdout}`) }
  else named('启动数入口：机器段与计数文件的 head 都是玩具仓库当前的 HEAD 提交，不是比较基线那一个',
    out.head === toyHead && file.head === toyHead,
    `玩具仓库 HEAD ${toyHead}、比较基线 ${toyBase}；机器段 ${JSON.stringify(out.head)}，文件 ${JSON.stringify(file.head)}`)
  // 文件比机器段多的两样（第十三节第 2 小节第 4 条），只核每种配置记下的整跑启动数，照玩具的设计手推、git 不算。
  // baselines 是每种配置第一次的计数：t-pass 20（另起的 10 次 git 不算）；s-over 断言之前 51、之后 3，整跑算全程 → 54
  // （付费 51 是打印那一刻的数，不是整跑）；s-drift 第一次断言之后不多起 → 51（错记成重跑那次就是 52）；
  // t-bypass 绕过 exit 事件、没有计数，不在里面；全跑没有正常基线，也不在
  const totals = (m: any) => m !== null && typeof m === 'object' && !Array.isArray(m)
    ? Object.fromEntries(Object.entries(m).map(([k, c]: [string, any]) => [k, c === null ? null : c?.total])) : m
  named('启动数入口：计数文件的 baselines 只有拿到计数的三种配置，各记第一次正常基线的整跑启动数',
    isDeepStrictEqual(totals(file.baselines), { [DRIFT]: 51, [OVER]: 54, [PASS]: 20 }), `文件里的 baselines：${JSON.stringify(file.baselines)}`)
  // again 是重跑的那几种：第一遍判定里有 paid 的 s-drift、s-over（同上面「再跑一次」那条），t-pass、t-bypass 不重跑、不在里面；
  // 两次重跑都拿到了计数，没有 null。s-drift 重跑那次断言之后多起 1 次 → 52；s-over 每次一样 → 54
  named('启动数入口：计数文件的 again 只有重跑过的两种配置，各记重跑那次的整跑启动数',
    isDeepStrictEqual(totals(file.again), { [DRIFT]: 52, [OVER]: 54 }), `文件里的 again：${JSON.stringify(file.again)}`)
  // 同一棵玩具树上接着起检查链最后一步的启动数闸门（第二十一节第 7 小节），期望逐字取自第 4 小节。
  // 闸门打的报告行 = 上面标题下那几行去掉四格缩进（同一个 launchReport，第 3 小节「原样、不加缩进」）；
  // again 两项都不是 null（上一条），不打「重跑那次没拿到计数」那种行。退出码就是判据，所以写 soft、由具名断言判
  const rep = body.map(l => l.slice(4)), gateOut = (r: { stdout: string }) => r.stdout.split('\n').filter(l => l.trim() !== '')
  const gitToy = (...a: string[]) => fixtureGit(a, { cwd: root })
  // 闸门那几行之前先打第七节末第二行、不缩进，读到什么都不改退出码（第三十一节第 3 小节）。下面四条读整段输出的断言跑时，
  // 玩具树上没有按族计数的文件 → 第 4 小节第 1 句打在最前；数据不过时那两行跟在它后面（同小节「这一行之后只打这两行」）
  const NO_IDLE = '有启动但没有变异的组：没有自检整跑的按族启动计数（只报数）', prGate = [...rep, '✗ 启动数闸门：4 条发现，不设豁免（ADR-145）']
  // 第七节末第二行之后、闸门那几行之前再打一行启动数摘要，不缩进（第三十五节第 4 小节）。第四十四节第 2 小节升了红：分支上（含无从判断）树内没有
  // 摘要打乙、不同打丙，tally 有一项认不得在哪都打甲，这三句红、以 1 退出，闸门绿着也一样；不红的四句照第三十五节逐字、照旧带「（只报数）」。
  // 玩具树是从空目录写起的，没有 scripts/check/launches.json（第三十五节第 3 小节「玩具树不写」；第四十四节第 3 小节第 2 条：不另写，改成期望红）：
  // 启动数文件是这棵树的、tally 每一项都认得时现算得出来，主干上打第 2 句、分支上打乙；数据不过时打第 1 句、不红，原因与闸门那两行同一句（第二十一节第 4 小节那张表）
  const SUM = '启动数摘要（只报数）：', NO_TREE = `${SUM}树内没有 scripts/check/launches.json，不比`
  const NOT_NOW = (why: string) => `${SUM}这一跑现算不出来（${why}），不比`
  const YI = '✗ 启动数摘要：树内没有 scripts/check/launches.json；在这棵树上跑过 npm run mutate 之后，跑 npm run launches -- --write 写出来'
  const JIA = '✗ 启动数摘要：这一跑现算不出来（启动数文件的 tally 里有一项认不得）'
  const MAIN_MISSING = '✗ 启动数闸门：4 条发现，其中 1 种配置没有启动计数：HEAD 就在主干上也红，计数缺了不放行（ADR-145 第五节末）'
  // 玩具没有 origin/main，主干就是 main（size-rule 的 TRUNK_CANDIDATES），HEAD 在它上面。四条发现里有一条缺计数（t-bypass 那种配置），
  // 所以主干上也红：最后一行是第 4 小节主干上缺计数那句（n=4、m=1），主干上只报数那几行都不打（第 3 小节），整段输出逐行相等即含这一点
  const onMain = runToolBoth('launches 在启动数玩具树的 main 上判', 'launches', [], root, { status: 1, soft: [0] })
  if (onMain.ok) named('启动数入口：玩具在主干上、发现里有一条缺计数时闸门以 1 退出，先打没有按族计数那句、再打树内没有启动数摘要那句，报告行原样跟着、最后一行是主干上缺计数那句',
    onMain.status === 1 && rep.length > 0 && isDeepStrictEqual(gateOut(onMain), [NO_IDLE, NO_TREE, ...rep, MAIN_MISSING]),
    `退出码 ${onMain.status}；变异一步标题下的报告行 ${rep.length} 行（0 是标题没找到）；闸门打的：\n${onMain.stdout}stderr 末几行：${stderrTail(onMain.stderr)}`)
  // 切一个分支加一个空提交（提交身份用 mutationFixtureEnv 写进玩具仓库的那份）：内容不变、源码身份照旧对得上，HEAD 不在主干上
  const co = gitToy('checkout', '--quiet', '-b', 'toy-pr'), pr = co.status === 0 ? gitToy('commit', '--quiet', '--allow-empty', '-m', 'toy pr') : co
  if (pr.status !== 0) { failed++; console.error(`  ✗ 启动数入口玩具分支${SELFCHECK_FIXTURE_MARK}：${pr.stderr || pr.error}`); return }
  const onPr = runToolBoth('launches 在启动数玩具树的分支上判', 'launches', [], root, { status: 1, soft: [0] })
  if (onPr.ok) named('启动数入口：玩具切分支加一个空提交后闸门以 1 退出，先打没有按族计数那句、再打树内没有启动数摘要的红的那句（乙），报告行原样跟着、最后一行是不设豁免那句',
    onPr.status === 1 && rep.length > 0 && isDeepStrictEqual(gateOut(onPr), [NO_IDLE, YI, ...prGate]),
    `退出码 ${onPr.status}；变异一步标题下的报告行 ${rep.length} 行；闸门打的：\n${onPr.stdout}stderr 末几行：${stderrTail(onPr.stderr)}`)
  // 还在分支上、启动数文件还在：照第三十一节第 2 小节的路径与形状写一份按族计数，source 是上面成本报告的源码身份。落到的组只认
  // by 为 selfcheck 的路由的 executes（第 4 小节）：玩具自检两条变异落到 s-over、s-drift；需求测试的路由（t-pass、t-bypass，
  // 全跑那条是三个玩具需求测试组）不算，所以 t-pass、t-full 在这里都没落到；玩具里没有的组名（idle-*）照样认，第 4 小节只认形状。逐族手推：
  // s-over 54 整族落到，不算；s-drift+t-pass 60 混合，没落到的 t-pass → K = 1；idle-c 0 不算、不列；idle-d null → J = 1；
  // 整族没落到、起过进程的 idle-b+idle-a 12（族名照文件里的先后连）、t-full 7、idle-e 7 → N = 3，M = 2 + 1 + 1 = 4，X = 26；
  // 最多的从大到小，两个 7 并列按族名、idle-e < t-full（文件里 t-full 在前，照文件先后就错）。这份文件不改后面的闸门行与退出码
  const famAt = join(root, 'output', 'selfcheck-launches', 'families.json'), famFile = (src: unknown): boolean => {
    try {
      if (typeof src !== 'string') throw new Error(`成本报告里没有源码身份：${JSON.stringify(src)}`)
      const fams = [['s-over', 54], ['idle-b', 'idle-a', 12], ['t-full', 7], ['idle-c', 0], ['s-drift', 't-pass', 60], ['idle-d', null], ['idle-e', 7]]
      mkdirSync(dirname(famAt), { recursive: true })
      writeFileSync(famAt, JSON.stringify({ schema: 'selfcheck-launches/v1', source: src,
        families: fams.map(f => ({ groups: f.slice(0, -1), launches: f[f.length - 1] })) }))
      return true
    } catch (e) { failed++; console.error(`  ✗ 启动数入口按族计数夹具${SELFCHECK_FIXTURE_MARK}：${e instanceof Error ? e.message : String(e)}`); return false }
  }
  const IDLE = '有启动但没有变异的组（自检，只报数）：整族没有变异落到、起过进程的 3 族、4 组共起 26 次，不含 git；最多的：idle-b+idle-a 12、idle-e 7、t-full 7；'
    + '与有变异的组同族、按族分不开的 1 组不在其内；整族没有变异落到、没拿到计数的 1 族不在其内'
  const counted = famFile(source) ? runToolBoth('launches 在写了按族计数的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] }) : undefined
  if (counted?.ok) named('启动数入口：玩具树上有这棵树的按族计数时闸门第一行是手推的带数那一行，第二行是树内没有启动数摘要的红的那句（乙），后面的闸门行与退出码同没有这份文件时',
    counted.status === 1 && rep.length > 0 && isDeepStrictEqual(gateOut(counted), [IDLE, YI, ...prGate]),
    `退出码 ${counted.status}；第一行应是：${IDLE}；闸门打的：\n${counted.stdout}stderr 末几行：${stderrTail(counted.stderr)}`)
  // 只把 source 换成别的字符串，文件其余照旧认得 → 第 4 小节第 2 句
  const foreign = famFile('别的树') ? runToolBoth('launches 在按族计数不是这棵树上数的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] }) : undefined
  if (foreign?.ok) named('启动数入口：按族计数的源码身份对不上这棵树时闸门第一行是不是这棵树上数的那句，第二行是树内没有启动数摘要的红的那句（乙），后面的闸门行与退出码不变',
    foreign.status === 1 && rep.length > 0 && isDeepStrictEqual(gateOut(foreign), ['有启动但没有变异的组：自检的按族启动计数不是这棵树上数的（只报数）', YI, ...prGate]),
    `退出码 ${foreign.status}；闸门打的：\n${foreign.stdout}stderr 末几行：${stderrTail(foreign.stderr)}`)
  rmSync(famAt, { force: true })   // 下面的断言要的是玩具树上没有按族计数的文件
  // 数据不过：第七节末第二行之后只打这两行、红，第一条不过的就报（第 2 小节；第三十一节第 3 小节）
  const cannot = (why: string) => [`✗ 启动数闸门：无从判断 —— ${why}`,
    '  先跑 npm run mutate：它在全部正常基线都绿了以后写 output/mutation-launches/launches.json；数的那一段出错时不写，看它输出里「启动数没数成」那一行']
  const MOVED = '启动数文件是另一棵树上写的（源码身份对不上）', GONE = '没有启动数文件，或读不出来、不是一个 JSON 对象'

  // ── 树内的启动数摘要与 --write（第三十五节第 2 到 4 小节）。下面这一段跑时：还在分支上、玩具树上没有按族计数的文件、启动数文件是这棵树上写的。
  // 全文照第 2 小节从玩具的设计手推。tally 是有计数的三种（t-bypass 缺计数、全跑没有基线，同上面只报数那一行的「3 种配置有计数」），一种一行，
  // 按配置键的字符串比较排：s-drift < s-over（"d" < "o"）< t-pass（"s" < "t"）；每行五个键按字母序、不加空白，配置键里的引号照 JSON 转义。
  //  · s-drift：会提前停的一条 M-L-drift，两次都在断言之前起 51 次 → stopping 1、maxPaid {M-L-drift, 51}、running 0；
  //  · s-over：会提前停的一条 M-L-over 付 51、整跑 54（断言之后还起 3 次）→ launches 54、stopping 1、running 0；
  //  · t-pass：需求测试选了组、不提前停，落 5 条，整跑 20 次（另起的 10 次 git 不算）→ launches 20、maxPaid null、running 5、stopping 0。
  // 每种配置只有一条会提前停的，「并列取 id 小的」玩具上走不到（h-launch-rule 有样本）。findings 是上面手推的四条，原顺序（全跑、不确定、
  // 超线、缺计数：既不按种类也不按配置键排），每条的键按字母序，drift 里的中文与空格照留。顶层三个键、缩进、逗号与末尾换行照第 2 小节「序列化」。
  // 推不出来的一处：s-drift 那一项的 launches。第 2 小节只说是「tally 那一项的 launches」，两次正常基线 51、52 汇总进 tally 时取哪一次
  // 不在本组能读的那几节里，所以只核到它是 51 或 52、且原样等于启动数文件 tally 里那一项（第 2 小节就是照抄 tally），其余逐字手推
  const recAt = join(root, 'output', 'mutation-launches', 'launches.json'), recText = fileText(recAt), treeAt = join(root, 'scripts', 'check', 'launches.json')
  const inTally: any[] = Array.isArray(file.tally) ? file.tally : [], dl = inTally.find((t: any) => t?.config === DRIFT)?.launches
  const block = (k: string, xs: readonly string[]) =>
    xs.length === 0 ? [`  "${k}": [],`] : [`  "${k}": [`, ...xs.map((x, i) => `    ${x}${i < xs.length - 1 ? ',' : ''}`), '  ],']
  // finds 缺省是 mutate 写的那四条发现；启动数文件的 findings 换成空数组时传 []，照「空数组写在键那一行上」写成 `"findings": [],`
  const FOUND = ['{"id":"M-L-full","kind":"full-run"}',
    String.raw`{"config":"[\"selfcheck\",[\"s-drift\"]]","drift":"整跑 51 次对 52 次","kind":"unsteady"}`,
    String.raw`{"config":"[\"selfcheck\",[\"s-over\"]]","id":"M-L-over","kind":"paid","paid":51}`,
    String.raw`{"config":"[\"test\",[\"t-bypass\"]]","ids":["M-L-bypass"],"kind":"missing"}`]
  const WANT = (driftLaunches: unknown, overLaunches = 54, finds: readonly string[] = FOUND) => ['{', ...block('configs', [
    String.raw`{"config":"[\"selfcheck\",[\"s-drift\"]]","launches":${driftLaunches},"maxPaid":{"id":"M-L-drift","paid":51},"running":0,"stopping":1}`,
    String.raw`{"config":"[\"selfcheck\",[\"s-over\"]]","launches":${overLaunches},"maxPaid":{"id":"M-L-over","paid":51},"running":0,"stopping":1}`,
    String.raw`{"config":"[\"test\",[\"t-pass\"]]","launches":20,"maxPaid":null,"running":5,"stopping":0}`]), ...block('findings', finds),
    '  "schema": "mutation-launch-summary/v1"', '}', ''].join('\n')
  // 第 3 小节的三种结局，都打在 stdout、只这一行；带 --write 时不打第七节末第二行与第 4 小节那一行、不判闸门
  const WROTE = '启动数摘要已写回 scripts/check/launches.json：3 种配置', NOT_WRITTEN = (why: string) => `✗ 启动数摘要没写：${why}`
  const treeNow = () => !existsSync(treeAt) ? '：没有这个文件' : statSync(treeAt).isDirectory() ? '是一个目录' : `：\n${fileText(treeAt)}`
  const summaryBlock = (): boolean => {
    const putRec = (o: object | string) => writeFileSync(recAt, typeof o === 'string' ? o : JSON.stringify(o))
    // 这棵玩具树的闸门本来是红的（四条发现），--write 以 0 退出、只打一行，也就证了它不判闸门
    const wrote = runToolBoth('launches --write 在启动数玩具树的分支上写树内的启动数摘要', 'launches', ['--write'], root, { status: 0, soft: [1] })
    if (wrote.ok) named('启动数入口：玩具树上 --write 以 0 退出、stdout 只有写回了 3 种配置那一行，写出的启动数摘要逐字是照第 2 小节从玩具手推的全文',
      wrote.status === 0 && isDeepStrictEqual(gateOut(wrote), [WROTE]) && (dl === 51 || dl === 52) && fileText(treeAt) === WANT(dl),
      `退出码 ${wrote.status}；stdout：\n${wrote.stdout}启动数文件 tally 里 s-drift 那一项的 launches 是 ${dl}（应是 51 或 52）；写出的${treeNow()}\n应是：\n${WANT(dl)}stderr 末几行：${stderrTail(wrote.stderr)}`)
    // 写回之后不带 --write 再跑：树内的与这一跑现算的逐字节相同 → 第 3 句，N 是配置种数 3；闸门那几行与退出码同没有这份文件时
    const SAME = `${SUM}树内 scripts/check/launches.json 与这一跑现算的相同，3 种配置`
    const sameRun = runToolBoth('launches 在写回了启动数摘要的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (sameRun.ok) named('启动数入口：--write 写回之后不带 --write 再跑，那一行是树内摘要与现算的相同、3 种配置，闸门那几行与退出码照旧',
      sameRun.status === 1 && rep.length > 0 && isDeepStrictEqual(gateOut(sameRun), [NO_IDLE, SAME, ...prGate]),
      `退出码 ${sameRun.status}；树内的${treeNow()}\n闸门打的：\n${sameRun.stdout}stderr 末几行：${stderrTail(sameRun.stderr)}`)
    // 树内那份换成手推全文、只把 s-over 的 launches 54 改成 55（自己写，不靠上面 --write 写没写对）：树内文件认得，按配置键对上，
    // 只有 s-over 那一项不同 → 变了 1 种、多了 0 种、少了 0 种，不足五种、不接共几种；两边的 findings 都是那四条，不接「findings 也不同」。
    // 不在主干上是丙（第四十四节第 2 小节：第 4 句换成 ✗ 起头、去掉「（只报数）」，红），在主干上是第 5 句、不红（第三十五节第 4 小节「差别」与第 5 句）
    const DIFFER = (d: string) => `✗ 启动数摘要：树内 scripts/check/launches.json 与这一跑现算的不同（${d}）；CI 上比的是与主干的合并提交，这条 PR 没改数时多半是主干已经过期：把主干合进来，在这棵树上跑过 npm run mutate 之后，跑 npm run launches -- --write 写回`
    const STALE = (d: string) => `${SUM}树内 scripts/check/launches.json 已过期（${d}），下一条 PR 须 npm run launches -- --write`
    const ONE_OVER = String.raw`变了 1 种、多了 0 种、少了 0 种：["selfcheck",["s-over"]]`, BUMPED = WANT(dl, 55)
    writeFileSync(treeAt, BUMPED)
    const differ = runToolBoth('launches 在树内启动数摘要改了一个数的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (differ.ok) named('启动数入口：树内摘要改了一种配置的一个数、不在主干上时，那一行是红的不同那句（丙）与变了的那一种，闸门那几行与退出码照旧',
      differ.status === 1 && rep.length > 0 && isDeepStrictEqual(gateOut(differ), [NO_IDLE, DIFFER(ONE_OVER), ...prGate]),
      `退出码 ${differ.status}；闸门打的：\n${differ.stdout}stderr 末几行：${stderrTail(differ.stderr)}`)
    // 参数里只有近似的：大小写不同、短写、带等号的值。第四十一节「--write 怎么认」只认一个正好是 --write 的参数、别的参数不认也不报错，
    // 所以这三个都不算 --write：照常打那几行、判闸门，与上面不带参数那一跑逐行相同、以 1 退出，树内那份照旧是 BUMPED（写了就是 WANT(dl)）
    const nearMiss = runToolBoth('launches 只带近似 --write 的参数在树内摘要改了一个数的启动数玩具树分支上判', 'launches', ['--WRITE', '-w', '--write=1'], root, { status: 1, soft: [0] })
    if (nearMiss.ok) named('启动数入口：参数只有近似 --write 的（--WRITE、-w、--write=1）时不算 --write，照常打那一行与闸门那几行、以 1 退出，树内摘要不动',
      nearMiss.status === 1 && rep.length > 0 && isDeepStrictEqual(gateOut(nearMiss), [NO_IDLE, DIFFER(ONE_OVER), ...prGate]) && fileText(treeAt) === BUMPED,
      `退出码 ${nearMiss.status}；闸门打的：\n${nearMiss.stdout}树内的${treeNow()}\nstderr 末几行：${stderrTail(nearMiss.stderr)}`)
    // 参数里有别的参数、也有一个正好是 --write：照写（第四十一节第 4 条），同只带 --write —— 以 0 退出、stdout 只有写回了 3 种配置那一行、
    // 不判闸门（这棵树的闸门是红的），树内那份从 BUMPED 换成照第 2 小节手推的全文。跑完换回 BUMPED，后面的断言照旧
    const extraArg = runToolBoth('launches --x --write 在树内摘要改了一个数的启动数玩具树分支上写', 'launches', ['--x', '--write'], root, { status: 0, soft: [1] })
    if (extraArg.ok) named('启动数入口：参数里另有别的参数、也有一个正好是 --write 时照写，同只带 --write：以 0 退出、只打写回那一行，写出的逐字是手推的全文',
      extraArg.status === 0 && isDeepStrictEqual(gateOut(extraArg), [WROTE]) && fileText(treeAt) === WANT(dl),
      `退出码 ${extraArg.status}；stdout：\n${extraArg.stdout}写出的${treeNow()}\n应是：\n${WANT(dl)}stderr 末几行：${stderrTail(extraArg.stderr)}`)
    writeFileSync(treeAt, BUMPED)
    // 无从判断在不在主干上：第二十一节第 1 小节末，在不在主干上照 resolveBaseline 判，浅克隆是它答不上来的一种（cannot-answer，交它的原因）。
    // 把玩具仓库就地变成浅克隆：往 .git 里写一份 shallow，记 HEAD^1（一个 --depth 2 的克隆就是这样，边界提交的父提交不在），先问 git 认不认、
    // 认了才跑，跑完删掉，后面切主干照旧。第 4 小节第 4 句「不在主干上，或无从判断在不在主干上（同闸门，不知道就按 PR）」→ 那一行同上面不带参数那一跑（丙）；
    // 闸门那几行照第二十一节第 4 小节：报告行原样，最后一行换成「n 条发现；无从判断 HEAD 在不在主干上（原因），按 PR 判红」，n 是 4，主干上那几行都不打。
    // 原因是 resolveBaseline 给的那句，本组能读的那几节没写它的原文，只核它是括号里不空的一句
    const shallowAt = join(root, '.git', 'shallow'), edge = gitToy('rev-parse', 'HEAD^1')
    let shallowMade = edge.status === 0
    if (shallowMade) { writeFileSync(shallowAt, edge.stdout); shallowMade = gitToy('rev-parse', '--is-shallow-repository').stdout.trim() === 'true' }
    if (!shallowMade) { rmSync(shallowAt, { force: true }); failed++; console.error(`  ✗ 启动数摘要玩具浅克隆${SELFCHECK_FIXTURE_MARK}：${edge.stderr || edge.error || '写了 .git/shallow，git 仍不认是浅克隆'}`) }
    else {
      const fog = runToolBoth('launches 在浅克隆的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
      rmSync(shallowAt, { force: true })
      const fogLines = fog.ok ? gateOut(fog) : [], fogLast = fogLines[fogLines.length - 1] ?? ''
      const UNKNOWN = /^✗ 启动数闸门：4 条发现；无从判断 HEAD 在不在主干上（.+），按 PR 判红$/
      if (fog.ok) named('启动数入口：无从判断在不在主干上（浅克隆）时那一行按不在主干上打红的不同那句（丙），闸门报告行原样、最后一行是无从判断 HEAD 在不在主干上、按 PR 判红，以 1 退出',
        fog.status === 1 && rep.length > 0 && UNKNOWN.test(fogLast) && isDeepStrictEqual(fogLines, [NO_IDLE, DIFFER(ONE_OVER), ...rep, fogLast]),
        `退出码 ${fog.status}；最后一行应形如：✗ 启动数闸门：4 条发现；无从判断 HEAD 在不在主干上（原因），按 PR 判红；闸门打的：\n${fog.stdout}stderr 末几行：${stderrTail(fog.stderr)}`)
    }
    // 切回玩具的 main（主干）再跑：第 5 句，闸门那几行是主干上缺计数那几行；跑完切回分支，后面的断言都在分支上
    const toMain = gitToy('checkout', '--quiet', 'main')
    if (toMain.status !== 0) { failed++; console.error(`  ✗ 启动数摘要玩具切回主干${SELFCHECK_FIXTURE_MARK}：${toMain.stderr || toMain.error}`) }
    else {
      const stale = runToolBoth('launches 在树内启动数摘要改了一个数的启动数玩具树 main 上判', 'launches', [], root, { status: 1, soft: [0] })
      const back = gitToy('checkout', '--quiet', 'toy-pr')
      if (back.status !== 0) { failed++; console.error(`  ✗ 启动数摘要玩具切回分支${SELFCHECK_FIXTURE_MARK}：${back.stderr || back.error}`); return false }
      if (stale.ok) named('启动数入口：树内摘要改了一种配置的一个数、在主干上时，那一行是已过期与变了的那一种，闸门那几行与退出码照旧',
        stale.status === 1 && rep.length > 0 && isDeepStrictEqual(gateOut(stale), [NO_IDLE, STALE(ONE_OVER), ...rep, MAIN_MISSING]),
        `退出码 ${stale.status}；闸门打的：\n${stale.stdout}stderr 末几行：${stderrTail(stale.stderr)}`)
    }
    // 只把启动数文件的 findings 换成空数组（schema、source、tally 照旧）：闸门是没有发现那一行、绿、以 0 退出（第二十一节第 4 小节，N 是 tally 的条数 3）。
    // 现算的 findings 跟着空了，树内那份还是四条 → 差别后面接「findings 也不同」；在分支上这一行是丙、红，闸门绿着也以 1 退出、闸门照旧打绿的那一行（第四十四节第 2 小节「退出码」）
    const CALM = '✓ 启动数闸门：3 种配置有计数，都在线内'
    putRec({ ...file, findings: [] })
    const calm = runToolBoth('launches 在没有发现、树内启动数摘要不同的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (calm.ok) named('启动数入口：闸门绿、不在主干上时树内摘要与现算的不同，这一行红（丙）、以 1 退出，闸门照旧打绿的那一行，差别后面接 findings 也不同',
      calm.status === 1 && isDeepStrictEqual(gateOut(calm), [NO_IDLE, DIFFER(`${ONE_OVER}；findings 也不同`), CALM]),
      `退出码 ${calm.status}；闸门打的：\n${calm.stdout}stderr 末几行：${stderrTail(calm.stderr)}`)
    // 闸门绿时（启动数文件的 findings 还是空的）退出码由这一行定（第四十四节第 2 小节）：不红的第 5 句、第 3 句以 0 退出，分支上的认不得、差在别处（丙）
    // 与没有文件（乙）红、以 1 退出，各走一次；
    // 闸门没有发现时只打绿的那一行，在不在主干上都一样（第二十一节第 4 小节「没有发现」，主干上那几行只换有发现时的最后一行）。
    // 先切回主干：树内还是 BUMPED → 第 5 句已过期，差别同上面 calm 那一跑；跑完切回分支
    const calmMain = gitToy('checkout', '--quiet', 'main')
    if (calmMain.status !== 0) { failed++; console.error(`  ✗ 启动数摘要玩具闸门绿时切回主干${SELFCHECK_FIXTURE_MARK}：${calmMain.stderr || calmMain.error}`) }
    else {
      const calmStale = runToolBoth('launches 在没有发现、树内启动数摘要过期的启动数玩具树 main 上判', 'launches', [], root, { status: 0, soft: [1] })
      const calmBack = gitToy('checkout', '--quiet', 'toy-pr')
      if (calmBack.status !== 0) { failed++; console.error(`  ✗ 启动数摘要玩具闸门绿时切回分支${SELFCHECK_FIXTURE_MARK}：${calmBack.stderr || calmBack.error}`); return false }
      if (calmStale.ok) named('启动数入口：闸门绿、在主干上、树内摘要过期时那一行是已过期与差别，照样以 0 退出',
        calmStale.status === 0 && isDeepStrictEqual(gateOut(calmStale), [NO_IDLE, STALE(`${ONE_OVER}；findings 也不同`), CALM]),
        `退出码 ${calmStale.status}；闸门打的：\n${calmStale.stdout}stderr 末几行：${stderrTail(calmStale.stderr)}`)
    }
    // 闸门绿、树内已有一份旧的、数不同的摘要（BUMPED：s-over 55、findings 四条）时 --write：覆盖写。写出的全文照第 2 小节从玩具手推：
    // configs 三行同上面 WANT（tally 没动，s-over 是 54），findings 空了写在键那一行上；那一行报的是 tally 的项数 3 种。再不带 --write 跑：
    // 树内的与这一跑现算的逐字节相同 → 第 3 句、3 种配置，闸门绿、以 0 退出
    const CALM_WANT = WANT(dl, 54, [])
    const overwrite = runToolBoth('launches --write 在没有发现、树内已有旧摘要的启动数玩具树分支上覆盖写', 'launches', ['--write'], root, { status: 0, soft: [1] })
    if (overwrite.ok) named('启动数入口：闸门绿、树内已有一份旧的数不同的摘要时 --write 覆盖写，以 0 退出、只打写回了 3 种配置那一行，写出的逐字是手推的全文',
      overwrite.status === 0 && isDeepStrictEqual(gateOut(overwrite), [WROTE]) && fileText(treeAt) === CALM_WANT,
      `退出码 ${overwrite.status}；stdout：\n${overwrite.stdout}写出的${treeNow()}\n应是：\n${CALM_WANT}stderr 末几行：${stderrTail(overwrite.stderr)}`)
    const calmSame = runToolBoth('launches 在没有发现、刚覆盖写过摘要的启动数玩具树分支上判', 'launches', [], root, { status: 0, soft: [1] })
    if (calmSame.ok) named('启动数入口：覆盖写之后不带 --write 再跑，那一行是树内摘要与现算的相同、3 种配置，闸门绿、以 0 退出',
      calmSame.status === 0 && isDeepStrictEqual(gateOut(calmSame), [NO_IDLE, SAME, CALM]),
      `退出码 ${calmSame.status}；树内的${treeNow()}\n闸门打的：\n${calmSame.stdout}stderr 末几行：${stderrTail(calmSame.stderr)}`)
    // 分份跑写的几份（ADR-200）：没有整份的 launches.json 时入口读目录里的 launches-k-of-n.json 拼回整份。
    // 把上面那份（findings 空）按 tally 拆成两份写进去：拼回来与整份逐字节一样 → 同 calmSame；再删掉第 2 份 → 拼不起来，先打一行 ✗、当没有文件，闸门红
    const partAt = (k: number) => join(dirname(recAt), `launches-${k}-of-2.json`)
    rmSync(recAt, { force: true })
    writeFileSync(partAt(1), JSON.stringify({ ...file, findings: [], tally: inTally.slice(0, 1), shard: { index: 1, count: 2 } }))
    writeFileSync(partAt(2), JSON.stringify({ ...file, findings: [], tally: inTally.slice(1), baselines: {}, again: {}, shard: { index: 2, count: 2 } }))
    const joined = runToolBoth('launches 在只有两份分份启动数文件的启动数玩具树分支上判', 'launches', [], root, { status: 0, soft: [1] })
    if (joined.ok) named('启动数入口：没有整份文件时拼两份分份文件，结果与整份那一跑一样（树内摘要相同、闸门绿、以 0 退出）',
      joined.status === 0 && isDeepStrictEqual(gateOut(joined), [NO_IDLE, SAME, CALM]),
      `退出码 ${joined.status}；闸门打的：\n${joined.stdout}stderr 末几行：${stderrTail(joined.stderr)}`)
    rmSync(partAt(2), { force: true })
    const halfJoined = runToolBoth('launches 在只剩第 1 份分份启动数文件的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (halfJoined.ok) named('启动数入口：分份文件少一份时先打拼不起来的那一行，闸门照没有文件红、以 1 退出',
      halfJoined.status === 1 && gateOut(halfJoined)[0] === '✗ 分份的启动数文件：launches-1-of-2.json 拼不起来：要第 1 到第 2 份各一份，拿到的是第 1 份'
        && /✗ 启动数闸门：无从判断/.test(halfJoined.stdout),
      `退出码 ${halfJoined.status}；闸门打的：\n${halfJoined.stdout}stderr 末几行：${stderrTail(halfJoined.stderr)}`)
    rmSync(partAt(1), { force: true })
    putRec({ ...file, findings: [] })
    // 入口自己怎么读树内文件：第 4 小节「照 readFileSync 的 'utf8' 读，BOM 不去」、逐字节与现算的 CALM_WANT 比，不解析成结构再比。下面五份各放一次、
    // 各跑一次，都在分支上，都不是逐字节相同 → 丙，闸门绿着也红、以 1 退出；差别照第 4 小节：带 BOM 的解析不成 JSON（第三十八节「实现定了的」第 1 条）、空文件读得出来
    // （是空串，不是没有这个文件）也解析不成 JSON → 认不得树内的文件；CRLF、每行行首多一个空格、少了末尾换行都解析得成、认得，
    // 按配置比三个数都是 0、findings 都是空的 → 差在别处
    const UNREAD = DIFFER('认不得树内的文件'), ELSEWHERE = DIFFER('配置与 findings 都一样，差在别处，不是 --write 写的')
    writeFileSync(treeAt, `\uFEFF${CALM_WANT}`)
    const bom = runToolBoth('launches 在树内摘要开头带 BOM 的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (bom.ok) named('启动数入口：树内摘要是开头带 BOM 的正确全文时 BOM 不去、不算相同，那一行是红的不同那句、认不得树内的文件，以 1 退出',
      bom.status === 1 && isDeepStrictEqual(gateOut(bom), [NO_IDLE, UNREAD, CALM]), `退出码 ${bom.status}；闸门打的：\n${bom.stdout}stderr 末几行：${stderrTail(bom.stderr)}`)
    writeFileSync(treeAt, CALM_WANT.replace(/\n/g, '\r\n'))
    const crlf = runToolBoth('launches 在树内摘要换成 CRLF 的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (crlf.ok) named('启动数入口：树内摘要是换成 CRLF 的正确全文时不算相同，那一行是红的不同那句、差在别处，以 1 退出',
      crlf.status === 1 && isDeepStrictEqual(gateOut(crlf), [NO_IDLE, ELSEWHERE, CALM]), `退出码 ${crlf.status}；闸门打的：\n${crlf.stdout}stderr 末几行：${stderrTail(crlf.stderr)}`)
    writeFileSync(treeAt, CALM_WANT.split('\n').map(l => l === '' ? l : ` ${l}`).join('\n'))
    const indented = runToolBoth('launches 在树内摘要每行行首多一个空格的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (indented.ok) named('启动数入口：树内摘要是每行行首多一个空格的正确全文时不算相同，那一行是红的不同那句、差在别处，以 1 退出',
      indented.status === 1 && isDeepStrictEqual(gateOut(indented), [NO_IDLE, ELSEWHERE, CALM]), `退出码 ${indented.status}；闸门打的：\n${indented.stdout}stderr 末几行：${stderrTail(indented.stderr)}`)
    writeFileSync(treeAt, CALM_WANT.slice(0, -1))
    const noEol = runToolBoth('launches 在树内摘要少了末尾换行的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (noEol.ok) named('启动数入口：树内摘要是少了末尾换行的正确全文时不算相同，那一行是红的不同那句、差在别处，以 1 退出',
      noEol.status === 1 && isDeepStrictEqual(gateOut(noEol), [NO_IDLE, ELSEWHERE, CALM]), `退出码 ${noEol.status}；闸门打的：\n${noEol.stdout}stderr 末几行：${stderrTail(noEol.stderr)}`)
    writeFileSync(treeAt, '')
    const empty = runToolBoth('launches 在树内摘要是空文件的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (empty.ok) named('启动数入口：树内摘要是空文件时读得出来、不算没有这个文件，那一行是红的不同那句、认不得树内的文件，以 1 退出',
      empty.status === 1 && isDeepStrictEqual(gateOut(empty), [NO_IDLE, UNREAD, CALM]), `退出码 ${empty.status}；闸门打的：\n${empty.stdout}stderr 末几行：${stderrTail(empty.stderr)}`)
    // 树内没有这个文件、在分支上 → 乙，闸门绿着也红、以 1 退出
    rmSync(treeAt, { force: true })
    const calmNone = runToolBoth('launches 在没有发现、树内没有启动数摘要的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (calmNone.ok) named('启动数入口：闸门绿、不在主干上、树内没有启动数摘要时那一行是红的那句（乙）、以 1 退出，闸门照旧打绿的那一行',
      calmNone.status === 1 && isDeepStrictEqual(gateOut(calmNone), [NO_IDLE, YI, CALM]),
      `退出码 ${calmNone.status}；闸门打的：\n${calmNone.stdout}stderr 末几行：${stderrTail(calmNone.stderr)}`)
    writeFileSync(treeAt, BUMPED)   // 下面 tally 认不得那两条要的是树内那份还是改过数的 BUMPED
    // tally 里 t-pass 那一项的 launches 换成 -1（第 3 小节「launches、running 是非负的安全整数」），别的照旧：闸门那六条都过（launchGate 只核
    // tally 是不是数组），第 3 小节核每一项那几条不过。--write 不写（树内那份还是上面改过数的 BUMPED）、以 1 退出、只打没写那一行；
    // 不带 --write 打甲、红（第四十四节第 2 小节，主干上也红），闸门不为这件事红（第三十五节第 4 小节第 1 句后半）：findings 还在时闸门那几行照旧，
    // findings 空了时闸门照样是绿的那一行，以 1 退出的是这一行
    const TALLY = '启动数文件的 tally 里有一项认不得', badTally = inTally.map((t: any) => t?.config === PASS ? { ...t, launches: -1 } : t)
    putRec({ ...file, tally: badTally })
    const badWrite = runToolBoth('launches --write 在 tally 有一项认不得的启动数玩具树分支上', 'launches', ['--write'], root, { status: 1, soft: [0] })
    if (badWrite.ok) named('启动数入口：tally 有一项认不得时 --write 不写、以 1 退出，只打没写与认不得那一行',
      badWrite.status === 1 && isDeepStrictEqual(gateOut(badWrite), [NOT_WRITTEN(TALLY)]) && fileText(treeAt) === BUMPED,
      `退出码 ${badWrite.status}；stdout：\n${badWrite.stdout}树内的${treeNow()}\nstderr 末几行：${stderrTail(badWrite.stderr)}`)
    const badRead = runToolBoth('launches 在 tally 有一项认不得的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (badRead.ok) named('启动数入口：tally 有一项认不得时不带 --write，那一行是红的现算不出来与认不得那句（甲），闸门那几行与退出码照旧',
      badRead.status === 1 && rep.length > 0 && isDeepStrictEqual(gateOut(badRead), [NO_IDLE, JIA, ...prGate]),
      `退出码 ${badRead.status}；闸门打的：\n${badRead.stdout}stderr 末几行：${stderrTail(badRead.stderr)}`)
    putRec({ ...file, tally: badTally, findings: [] })
    const badCalm = runToolBoth('launches 在 tally 有一项认不得、没有发现的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (badCalm.ok) named('启动数入口：tally 有一项认不得、没有发现时闸门不为这件事红、照旧打绿的那一行，这一行红（甲）、以 1 退出',
      badCalm.status === 1 && isDeepStrictEqual(gateOut(badCalm), [NO_IDLE, JIA, CALM]),
      `退出码 ${badCalm.status}；闸门打的：\n${badCalm.stdout}stderr 末几行：${stderrTail(badCalm.stderr)}`)
    // 主干上那一栏（第四十四节第 2 小节），闸门绿、树内没有摘要：tally 有一项认不得 → 甲，主干上也红、以 1 退出；tally 换回原样 → 第 2 句、不红、以 0 退出。
    // 树内那份先删掉：主干上「没有」不红，甲又先于它判（先后 1 先于 2），所以第一跑的红只能来自甲。跑完切回分支
    rmSync(treeAt, { force: true })
    const noneMain = gitToy('checkout', '--quiet', 'main')
    if (noneMain.status !== 0) { failed++; console.error(`  ✗ 启动数摘要玩具判主干上没有摘要时切回主干${SELFCHECK_FIXTURE_MARK}：${noneMain.stderr || noneMain.error}`) }
    else {
      const badMain = runToolBoth('launches 在 tally 有一项认不得、没有发现、树内没有启动数摘要的启动数玩具树 main 上判', 'launches', [], root, { status: 1, soft: [0] })
      putRec({ ...file, findings: [] })
      const calmMainNone = runToolBoth('launches 在没有发现、树内没有启动数摘要的启动数玩具树 main 上判', 'launches', [], root, { status: 0, soft: [1] })
      const noneBack = gitToy('checkout', '--quiet', 'toy-pr')
      if (noneBack.status !== 0) { failed++; console.error(`  ✗ 启动数摘要玩具判主干上没有摘要后切回分支${SELFCHECK_FIXTURE_MARK}：${noneBack.stderr || noneBack.error}`); return false }
      if (badMain.ok) named('启动数入口：在主干上、闸门绿、树内没有启动数摘要时 tally 有一项认不得，那一行照样是红的那句（甲）、以 1 退出，闸门照旧打绿的那一行',
        badMain.status === 1 && isDeepStrictEqual(gateOut(badMain), [NO_IDLE, JIA, CALM]), `退出码 ${badMain.status}；闸门打的：\n${badMain.stdout}stderr 末几行：${stderrTail(badMain.stderr)}`)
      if (calmMainNone.ok) named('启动数入口：在主干上、闸门绿、树内没有启动数摘要时那一行是树内没有、不比（第 2 句），不红、以 0 退出',
        calmMainNone.status === 0 && isDeepStrictEqual(gateOut(calmMainNone), [NO_IDLE, NO_TREE, CALM]),
        `退出码 ${calmMainNone.status}；闸门打的：\n${calmMainNone.stdout}stderr 末几行：${stderrTail(calmMainNone.stderr)}`)
    }
    putRec(recText)   // 启动数文件还原成 mutate 写的那份
    // 树内摘要的路径换成一个空目录：数据都过、写文件本身失败 → 以 1 退出，错误码是那个错误的 code（第 3 小节）；
    // 不带 --write 时读一个目录读不出来 → 同没有这个文件（「树内没有这个文件，或读不出来」；第四十四节「读不出来与没有同一支」），分支上打乙，闸门那几行照旧
    rmSync(treeAt, { force: true }); mkdirSync(treeAt)
    const dirWrite = runToolBoth('launches --write 在树内启动数摘要的路径是个目录的启动数玩具树分支上', 'launches', ['--write'], root, { status: 1, soft: [0] })
    if (dirWrite.ok) named('启动数入口：树内摘要的路径是个目录时 --write 以 1 退出，只打写不进与 EISDIR 那一行',
      dirWrite.status === 1 && isDeepStrictEqual(gateOut(dirWrite), [NOT_WRITTEN('写不进 scripts/check/launches.json（EISDIR）')]),
      `退出码 ${dirWrite.status}；stdout：\n${dirWrite.stdout}stderr 末几行：${stderrTail(dirWrite.stderr)}`)
    const dirRead = runToolBoth('launches 在树内启动数摘要的路径是个目录的启动数玩具树分支上判', 'launches', [], root, { status: 1, soft: [0] })
    if (dirRead.ok) named('启动数入口：树内摘要的路径是个目录时不带 --write 算读不出来，那一行是树内没有这个文件、红的那句（乙），闸门那几行与退出码照旧',
      dirRead.status === 1 && rep.length > 0 && isDeepStrictEqual(gateOut(dirRead), [NO_IDLE, YI, ...prGate]),
      `退出码 ${dirRead.status}；闸门打的：\n${dirRead.stdout}stderr 末几行：${stderrTail(dirRead.stderr)}`)
    rmSync(treeAt, { recursive: true, force: true })   // 下面要的是玩具树上没有树内摘要
    return true
  }
  // 这一段要的玩具：启动数文件是 mutate 写的那份、tally 里有 t-pass 那一项、s-drift 那一项的 launches 是个数；不是的话是夹具没造对，不是摘要红了
  if (recText === '' || typeof dl !== 'number' || !inTally.some((t: any) => t?.config === PASS)) {
    failed++; console.error(`  ✗ 启动数摘要玩具${SELFCHECK_FIXTURE_MARK}：启动数文件${recText === '' ? '读不到' : `的 tally 是 ${JSON.stringify(file.tally)}`}`)
  } else if (!summaryBlock()) return

  const toy = join(root, 'scripts', 'toy.ts'), orig = fileText(toy)
  writeFileSync(toy, orig + '// 另一棵树\n')   // scripts/ 下的文件进源码指纹
  const moved = runToolBoth('launches 在改过源码的启动数玩具树上判', 'launches', [], root, { status: 1, soft: [0] })
  // 还是这棵改过源码的树，树内放一份占位的摘要：--write 照闸门那六条核，第 5 条不过 → 不写（占位原样）、以 1 退出、只打没写与那一句原因
  const HOLD = '{"占位":"源码身份对不上时 --write 不该改这份"}\n'
  writeFileSync(treeAt, HOLD)
  const movedWrite = runToolBoth('launches --write 在改过源码的启动数玩具树上', 'launches', ['--write'], root, { status: 1, soft: [0] })
  const kept = fileText(treeAt)
  writeFileSync(toy, orig); rmSync(treeAt, { force: true })
  if (moved.ok) named('启动数入口：改了玩具的一个源码文件后闸门先打没有按族计数那句、再打现算不出来与另一棵树那句，再报另一棵树、以 1 退出',
    moved.status === 1 && isDeepStrictEqual(gateOut(moved), [NO_IDLE, NOT_NOW(MOVED), ...cannot(MOVED)]),
    `退出码 ${moved.status}；闸门打的：\n${moved.stdout}stderr 末几行：${stderrTail(moved.stderr)}`)
  if (movedWrite.ok) named('启动数入口：源码身份对不上时 --write 不写、以 1 退出，只打没写与另一棵树那一行',
    movedWrite.status === 1 && isDeepStrictEqual(gateOut(movedWrite), [NOT_WRITTEN(MOVED)]) && kept === HOLD,
    `退出码 ${movedWrite.status}；stdout：\n${movedWrite.stdout}树内那份跑完后是：${JSON.stringify(kept)}；stderr 末几行：${stderrTail(movedWrite.stderr)}`)
  rmSync(recAt, { force: true })
  const gone = runToolBoth('launches 在删掉计数文件的启动数玩具树上判', 'launches', [], root, { status: 1, soft: [0] })
  if (gone.ok) named('启动数入口：删掉计数文件后闸门先打没有按族计数那句、再打现算不出来与没有启动数文件那句，再报没有启动数文件、以 1 退出',
    gone.status === 1 && isDeepStrictEqual(gateOut(gone), [NO_IDLE, NOT_NOW(GONE), ...cannot(GONE)]),
    `退出码 ${gone.status}；闸门打的：\n${gone.stdout}stderr 末几行：${stderrTail(gone.stderr)}`)
  // 计数文件没了、树内也没有摘要：--write 不写（原来没有就仍然没有）、以 1 退出、只打没写与第 1 条原因那一行
  const goneWrite = runToolBoth('launches --write 在删掉计数文件的启动数玩具树上', 'launches', ['--write'], root, { status: 1, soft: [0] })
  if (goneWrite.ok) named('启动数入口：启动数文件没了时 --write 不写、以 1 退出，只打没写与没有启动数文件那一行',
    goneWrite.status === 1 && isDeepStrictEqual(gateOut(goneWrite), [NOT_WRITTEN(GONE)]) && !existsSync(treeAt),
    `退出码 ${goneWrite.status}；stdout：\n${goneWrite.stdout}树内的${treeNow()}；stderr 末几行：${stderrTail(goneWrite.stderr)}`)
})

// ---- 只读台账入口：新克隆上照样抽得出、孤儿照样红；`--cites` 只报数、不红（ADR-151 第二节第 1、2 条）----
// 玩具树里只有 docs/adr/：没有覆盖记录、没有登记表，正是新克隆上的样子。不进任何变异的路由：
// 入口在工具表里，指名自检来验、施在它身上的变异会被「自己验自己」那道体检拦下；需求测试今天不起这个入口，
// 由它来验的够不着。读哪些、怎么打在 `debt-rule.ts`，由需求测试的变异守着；入口里只剩打印与退出码。
// 期望照全表的格式手推（条目一行、空一行、汇总），没有照实现的输出抄。孤儿那一份放进子目录：
// 入口要走与审计共用的那份读法（含子目录），只读顶层的话这一条会少报（独立复核指出）。
group('adr-ledger-entry', [], () => {
  const adr = join(tmp, 'adr-ledger-entry', 'docs', 'adr'), root = join(tmp, 'adr-ledger-entry')
  try {
    mkdirSync(adr, { recursive: true })
    writeFileSync(join(adr, 'ADR-1-玩具.md'), '# ADR-1 玩具\n\n> ⚠️ 欠条：缺 x · 重启条件：下次碰 y 时\n')
  } catch (e) { failed++; console.error(`  ✗ 台账入口夹具${SELFCHECK_FIXTURE_MARK}：${e instanceof Error ? e.message : String(e)}`); return }
  const clean = runToolBoth('adr-ledger 在只有决策记录的玩具树上跑', 'adr-ledger', [], root)
  // 玩具树里跑完仍只有 docs/：入口说的「不写任何文件」，也就是不留下覆盖记录或产出目录
  if (clean.ok) named('台账入口：没有覆盖记录与登记表时照样列出那一条欠条、末尾是汇总，以 0 退出，不留下任何文件',
    clean.stdout === 'docs/adr/ADR-1-玩具.md:3  [重启条件]  [开着]  ⚠️ 欠条：缺 x · 重启条件：下次碰 y 时\n\n'
      + '  欠条台账 1 条 · 重启条件 1 · 重开讨论 0 · 死亡条件 0 · 重启条件里开着 1（其中续挂 0） · 已还 0 · 收尾 0 · 已重挂 0 · 配不上的状态行 0'
      + ' —— 状态照人写的状态行读，不判条件成没成立、也不判这次改动踩到了谁\n'
      && readdirSync(root).join() === 'docs' && readdirSync(join(root, 'docs')).join() === 'adr',
    `输出：\n${clean.stdout}stderr 末几行：${stderrTail(clean.stderr)}；玩具树根下：${readdirSync(root).join('、')}`)
  try { mkdirSync(join(adr, 'sub')); writeFileSync(join(adr, 'sub', 'ADR-2-孤儿.md'), '# ADR-2 孤儿\n\n> ⚠️ 欠条：缺 z，改天再说\n') }
  catch (e) { failed++; console.error(`  ✗ 台账入口孤儿夹具${SELFCHECK_FIXTURE_MARK}：${e instanceof Error ? e.message : String(e)}`); return }
  const lone = runToolBoth('adr-ledger 在多一张孤儿欠条的玩具树上跑', 'adr-ledger', [], root, { status: 1, soft: [0] })
  if (lone.ok) named('台账入口：子目录里有一张欠条没写重启条件时列出那一张、以 1 退出',
    lone.status === 1 && lone.stdout.includes('docs/adr/sub/ADR-2-孤儿.md:3  [孤儿·没写重启条件]  ⚠️ 欠条：缺 z，改天再说\n')
      && lone.stderr.includes('✗ 欠条台账：1 张欠条没写重启条件'),
    `退出码 ${lone.status}；输出：\n${lone.stdout}stderr 末几行：${stderrTail(lone.stderr)}`)
  // 被引表那个模式（ADR-151 第二节第 2 条）只报数、恒以 0 退出：上面那张孤儿欠条还在树里，这里也不红。
  // 第三份记录在正文里引 ADR-1、只在欠条块里引 ADR-2；期望照全表的格式手推（一条一行、空一行、汇总）
  try { writeFileSync(join(adr, 'ADR-3-引用.md'), '# ADR-3 引用\n\n照 ADR-1 做。\n\n> ⚠️ 欠条：等 ADR-2 · 重启条件：下次\n') }
  catch (e) { failed++; console.error(`  ✗ 台账入口被引夹具${SELFCHECK_FIXTURE_MARK}：${e instanceof Error ? e.message : String(e)}`); return }
  const cites = runToolBoth('adr-ledger --cites 在还留着孤儿欠条的玩具树上跑', 'adr-ledger', ['--cites'], root, { status: 0, soft: [1] })
  if (cites.ok) named('台账入口：--cites 列出每条记录被几条别的记录引过，树里有孤儿欠条也以 0 退出，不留下任何文件',
    cites.status === 0 && cites.stdout === 'docs/adr/ADR-1-玩具.md  被引 1 · 只在欠条块或状态行里引 0 · 无教训栏\n'
      + 'docs/adr/sub/ADR-2-孤儿.md  被引 0 · 只在欠条块或状态行里引 1 · 无教训栏\n'
      + 'docs/adr/ADR-3-引用.md  被引 0 · 只在欠条块或状态行里引 0 · 无教训栏\n\n'
      + '  被引表 3 条记录 · 被引 3 次及以上 0 · 1–2 次 1 · 0 次 2 · 有教训栏 0 · 前十条里有教训栏 0 —— 只报数，不设阈值，也不判哪几条是同一类\n'
      && readdirSync(root).join() === 'docs' && readdirSync(join(root, 'docs')).join() === 'adr',
    `退出码 ${cites.status}；输出：\n${cites.stdout}stderr 末几行：${stderrTail(cites.stderr)}；玩具树根下：${readdirSync(root).join('、')}`)
  // 欠条短名字有错（ADR-211，欠条用短名字互指那一份）与孤儿同是硬失败：入口要把第三样交给全表、跟着以 1 退出。
  // 同一条记录的两张欠条一张在主文件、一张在历史文件里，名字相同 —— 入口要走含子目录的那份读法才看得见
  // 先拿掉孤儿那份：以 1 退出要是重名自己挣来的，不是孤儿借给它的
  try {
    rmSync(join(adr, 'sub'), { recursive: true, force: true })
    mkdirSync(join(adr, '历史'))
    writeFileSync(join(adr, 'ADR-4-重名.md'), '# ADR-4 重名\n\n> ⚠️ 欠条「甲」：x · 重启条件：y\n')
    writeFileSync(join(adr, '历史', 'ADR-4-重名.md'), '# ADR-4 重名\n\n> ⚠️ 欠条「甲」：z · 重启条件：w\n')
  } catch (e) { failed++; console.error(`  ✗ 台账入口重名夹具${SELFCHECK_FIXTURE_MARK}：${e instanceof Error ? e.message : String(e)}`); return }
  const dup = runToolBoth('adr-ledger 在多两张同名欠条的玩具树上跑', 'adr-ledger', [], root, { status: 1, soft: [0] })
  if (dup.ok) named('台账入口：主文件与历史文件里两张欠条同名时列出历史文件那张、stderr 说短名字有错，以 1 退出',
    dup.status === 1 && dup.stdout.includes('docs/adr/历史/ADR-4-重名.md:3  [短名字有错]  和同一条记录里的另一张重名：⚠️ 欠条「甲」：z · 重启条件：w\n')
      && dup.stderr.includes('1 张欠条的短名字有错（重名或取不出）'),
    `退出码 ${dup.status}；输出：\n${dup.stdout}stderr 末几行：${stderrTail(dup.stderr)}`)
})

// ---- 派工那条路：真起 worker，真在隔离目录里跑 ----
group('mutate-parallel-workers', [], () => {
  // **上面那些 mutate 夹具没有一处走到派工。** 那几道体检在派几个之前就退出了，`--brief`
  // 在打完清单那一步退出，而整跑那一份只有一条变异 —— 派几个按「不超过要跑的条数」收口
  // 成 1，落回原来那条串行路。于是隔离目录、起 worker、一条一派、打断转发、跑完核账，
  // 检查链里**一行都没执行到**：把核账那一整段从入口删掉，整条链照样全绿（实测）。
  // （上句是写成时的实测；当前真实 worker 入口的覆盖见下文。）
  // 入口在自检的验证基础设施闭包里，指着它、显式写了 `by` 且不是 `test` 的变异会被
  // 「自己验自己」拦下；不写 `by` 或写 `by: test` 不被拦，但当前需求测试没走到这些
  // 协调者的接线，所以这里只有自检夹具、没有负片。
  // `h-worker-output-contract` 已验真实公开 worker 入口的输出合同，
  // 不能代替协调者的派工与核账。
  //
  // **断言认的是「跑那一遍的当前目录在哪」，不是「结论对不对」。** 结论对不对串行也能对，
  // 证不了它真的派了工；而验证者跑在 `.check-cache/mutate-jobs/` 底下这件事，
  // 只有真派工才成立 —— 那正是整套隔离的地基：改的、还的、写的，全在各自那份副本里。
  const jobsTmp = join(tmp, 'jobs'), jobsMark = join(tmp, 'jobs-cwd.txt')

  // **三条配两个 worker**（ADR-72 第 211 行）：两条配两个的话每人领一条就到头了，「收到结论之后
  // 再派下一条」那一支一次都走不到。三条里总有一个 worker 交回第一条结论后再领第三条
  seedJobs(jobsTmp, [jobMut('M-J-a', 'keep', 'gone'), jobMut('M-J-b', 'hold', 'lost'),
    jobMut('M-J-i', "v = 'keep'", "v = 'kept'")], jobsMark)
  rmSync(jobsMark, { force: true })
  const jobs = runToolBoth('mutate 派工：三条变异配两个 worker，各在自己的隔离目录里跑', 'mutate',
    ['--jobs=2'], jobsTmp)
  if (jobs.ok && !/3 个变异全部被抓到/.test(jobs.stdout)) {
    failed++
    console.error('  ✗ 派工跑完，三条的结论没有都回来')
  } else if (jobs.ok) {
    // 每一行都得落在隔离目录里。串行那条路记下的会是语料根目录，一眼分得出
    const cwds = existsSync(jobsMark)
      ? readFileSync(jobsMark, 'utf8').split('\n').filter(Boolean) : []
    const outside = cwds.filter(d => !d.includes('mutate-jobs'))
    // **还要两个目录互不相同。** 只问「都在 mutate-jobs 底下」的话，两个 worker 错误地
    // 共用同一个 w0 时这条照样绿 —— 而「一人一个隔离目录」正是整套隔离的地基，
    // 那样就等于没证（#109 第四轮评审指出）。三条跑了三遍、只落在两个目录里：有一个 worker 跑了两条
    if (cwds.length !== 3 || outside.length || new Set(cwds).size !== 2) {
      failed++
      console.error(`  ✗ 验证者没各跑在自己的隔离目录里 —— 记下的当前目录：${JSON.stringify(cwds)}`)
    }
  }

  // 派出去却没有结论回来的，是「没查过」不是通过。这里让其中一条指着一个不存在的文件，
  // 跑它的那个 worker 当场死在半路 —— 它站的是「worker 崩了／被杀了／汇报行被截断」
  // 这一整类，那几种在输出上长得一模一样。**不许把它记成通过。**
  const silentTmp = join(tmp, 'jobs-silent')
  seedJobs(silentTmp, [
    jobMut('M-J-c', 'keep', 'gone'),
    jobMut('M-J-d', '不存在', 'x', 'scripts/check/没有这个文件.ts'),
  ], jobsMark)
  const silent = runToolBoth('mutate 派工：有一条没回话，判成没有结论而不是通过', 'mutate',
    ['--jobs=2'], silentTmp, { status: 1 })
  if (silent.ok && !/M-J-d.*没有结论/.test(silent.stdout)) {
    failed++
    console.error('  ✗ 那条没回话的被放过去了 —— 报告里没有「没有结论」')
  }
})

// ---- 两跑共用一棵树：各删各的作业目录，已不在的那一跑留下的才清（ADR-74 第 237 行）----
group('mutate-jobs-per-run', [], () => {
  // 原先每一跑开头整删作业根、worker 目录又都叫 `w0`、`w1`……两跑同时开，后来的把先来的
  // 那份连号文件一起抹掉，先来的硬来时读到 ENOENT、当成「没号」放过，验证者那一组就留着了。
  // 这里在作业根底下先摆三样，再真起一跑派工：
  // - 自检自己这个进程号的一层（整跑期间都在）—— 站的是「另一跑还在用」，必须原样留着；
  // - 一个已经退出的进程号的一层 —— 站的是「被硬杀的那一跑留下的半成品」，该清；
  // - 两个名字不是规范的号的：`w0`（旧布局）与前面带 0 的那个已退出进程号 —— 不碰。后一个是
  //   承重的：入口问「在不在」时 `w0` 读成 NaN、问不出来、算在，删不到；带 0 的那个读得成号、
  //   进程又已不在，入口不先经判定认名字就会把它删掉。
  // 判定那一半（`jobsRunDir`、`staleRunDirs`）有单测和负片；**这里守的是入口派工那一半**：
  // 开工前真按判定清、正常收尾只删自己那一层、作业根不删。正常基线那一半（同样两句）
  // 这个玩具语料走不到 —— 它没有子集基线；硬来那一句收尾这里也不走 —— 这两处没有夹具，记在 ADR-74。入口在自检的验证基础设施
  // 闭包里，指名自检的变异被「自己验自己」拦下；`by: test` 不被拦，但需求测试根本不起派工，
  // 所以这一半只有自检夹具、没有负片。
  const runTmp = join(tmp, 'jobs-per-run'), runMark = join(tmp, 'jobs-per-run-cwd.txt')
  seedJobs(runTmp, [jobMut('M-J-e', 'keep', 'gone'), jobMut('M-J-f', 'hold', 'lost')], runMark)
  const root = join(runTmp, '.check-cache', 'mutate-jobs')
  const liveRun = join(root, String(process.pid))
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid
  const deadRun = join(root, String(deadPid))
  const legacy = join(root, 'w0'), padded = join(root, `0${deadPid}`)
  try {
    mkdirSync(join(liveRun, 'w0'), { recursive: true })
    writeFileSync(join(liveRun, 'w0', 'marker'), 'x')
    writeFileSync(join(liveRun, 'w0.verifier'), '1\n')
    mkdirSync(join(deadRun, 'w0'), { recursive: true })
    mkdirSync(legacy, { recursive: true })
    mkdirSync(padded, { recursive: true })
  } catch (e) {
    failed++
    console.error(`  ✗ 作业目录夹具${SELFCHECK_FIXTURE_MARK}：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  const run = runToolBoth('mutate 派工：作业根底下有另一跑还在用的一层、一跑已不在的一层', 'mutate',
    ['--jobs=2'], runTmp)
  if (!run.ok) return
  const left = existsSync(root) ? readdirSync(root).sort() : []
  named('作业目录：派工照常跑完，两条都抓到', /2 个变异全部被抓到/.test(run.stdout), run.stdout.split('\n').slice(-8).join('\n'))
  named('作业目录：另一跑还在用的那一层原样留着（隔离副本与号文件都在）',
    existsSync(join(liveRun, 'w0', 'marker')) && existsSync(join(liveRun, 'w0.verifier')), `作业根底下剩：${left.join('、')}`)
  named('作业目录：已不在的那一跑留下的层清掉了', !existsSync(deadRun), `进程 ${deadPid} 那一层还在`)
  named('作业目录：名字不是规范的号的不碰（旧布局的 w0、前面带 0 的号）', existsSync(legacy) && existsSync(padded),
    `作业根底下剩：${left.join('、')}`)
  named('作业目录：这一跑自己那一层收干净了，作业根留着',
    JSON.stringify(left) === JSON.stringify([String(process.pid), 'w0', `0${deadPid}`].sort()), `作业根底下剩：${left.join('、')}`)
})

// ---- worker 副本带哪些文件：清单由 git 说（ADR-72 第 303 行）----
group('mutate-copy-list', [], () => {
  // 判定那一半（`workerCopyList`：解析、去重、入口占着的两处、`.env` 一族、不在顶层、清单空）有单测与负片；
  // **这里守的是入口那一半**：真去问了 git、照清单一份一份建副本。玩具语料自己建 git 历史（与 `mutationFixtureEnv`
  // 建的同形：两次提交），另摆五样，每个 worker 里的验证者把它看到的记一笔：
  // - 没受跟踪、也没被忽略的 `notes/loose.txt` —— 该带（站的是 `--others`）；
  // - 写进 `.gitignore` 的 `ignored.txt` —— 不该带（站的是 `--exclude-standard`；原先的手抄表里没有这个名字，整棵复制会带上）；
  // - 没登记的 `.env.production` —— 不该带（不交给 git 的那一道）；
  // - 受跟踪、工作树里已删掉的 `gone.txt` —— 不带，也不让建副本那一步失败（`--cached` 照列它）；
  // - 受跟踪的相对符号链接 `linked` —— 建成符号链接，不跟进去复制成文件；
  // - 一份没受跟踪的嵌套仓库 `nested/`（git 列成一项、以斜杠结尾）—— 不带，也不让建副本那一步失败；
  // - 受跟踪、工作树里换成了命名管道的 `piped.txt` —— 不带：拿去复制会在打开那一下挂住，整跑停在建副本（#467 CodeRabbit 第 1 轮）。
  // 正常基线那一处（同一个建副本的函数）这个语料走不到 —— 它没有子集基线；不在仓库顶层那一种入口里没有夹具，记在 ADR-72。
  // 入口在自检的验证基础设施闭包里，指名自检的变异被「自己验自己」拦下；`by: test` 不被拦，但需求测试只起 `mutate --worker`、
  // 根本不起派工，走不到这两处 —— 所以这一半只有自检夹具、没有负片。
  const copyTmp = join(tmp, 'jobs-copy-list'), copyMark = join(tmp, 'jobs-copy-list-seen.txt')
  seedJobs(copyTmp, [jobMut('M-J-g', 'keep', 'gone'), jobMut('M-J-h', 'hold', 'lost')], copyMark)
  const q = "'"
  const git = (...args: string[]): void => {
    const r = fixtureGit(args, { cwd: copyTmp })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}：${r.stderr || r.error}`)
  }
  try {
    writeFileSync(join(copyTmp, 'scripts', 'test.ts'), [
      `import { v, w } from ${q}./check/a.js${q}`,
      `import { appendFileSync, existsSync, lstatSync } from ${q}node:fs${q}`,
      `appendFileSync(${JSON.stringify(copyMark)}, JSON.stringify({ cwd: process.cwd(), loose: existsSync(${q}notes/loose.txt${q}),`
        + ` ignored: existsSync(${q}ignored.txt${q}), env: existsSync(${q}.env.production${q}), gone: existsSync(${q}gone.txt${q}),`
        + ` link: existsSync(${q}linked${q}) && lstatSync(${q}linked${q}).isSymbolicLink(), nested: existsSync(${q}nested${q}), piped: existsSync(${q}piped.txt${q}) }) + ${q}\\n${q})`,
      `const bad = (v !== ${q}keep${q} ? 1 : 0) + (w !== ${q}hold${q} ? 1 : 0)`,
      `if (bad) { console.log(${q}\\n${q} + bad + ${q} 个失败\\n${q}); process.exitCode = 1 }`,
    ].join('\n') + '\n', 'utf8')
    writeFileSync(join(copyTmp, 'gone.txt'), 'x')
    writeFileSync(join(copyTmp, 'piped.txt'), 'x')
    symlinkSync(join('docs', 'requirements.json'), join(copyTmp, 'linked'))
    git('init', '--quiet', '-b', 'main')
    git('config', 'user.name', 'Mutation fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('add', '--', 'scripts', 'docs', 'gone.txt', 'piped.txt', 'linked')
    git('commit', '--quiet', '-m', 'fixture baseline')
    git('commit', '--quiet', '--allow-empty', '-m', 'fixture head')
    rmSync(join(copyTmp, 'gone.txt'))
    rmSync(join(copyTmp, 'piped.txt'))
    const fifo = spawnSync('mkfifo', [join(copyTmp, 'piped.txt')], { encoding: 'utf8' })
    if (fifo.status !== 0) throw new Error(`mkfifo：${fifo.stderr || fifo.error}`)
    mkdirSync(join(copyTmp, 'notes'))
    writeFileSync(join(copyTmp, 'notes', 'loose.txt'), 'x')
    writeFileSync(join(copyTmp, '.gitignore'), 'ignored.txt\n')
    writeFileSync(join(copyTmp, 'ignored.txt'), 'x')
    writeFileSync(join(copyTmp, '.env.production'), 'SECRET=x\n')
    mkdirSync(join(copyTmp, 'nested'))
    writeFileSync(join(copyTmp, 'nested', 'x.txt'), 'x')
    const inner = fixtureGit(['init', '--quiet'], { cwd: join(copyTmp, 'nested') })
    if (inner.status !== 0) throw new Error(`git init（嵌套仓库）：${inner.stderr || inner.error}`)
    rmSync(copyMark, { force: true })
  } catch (e) {
    failed++
    console.error(`  ✗ 副本清单夹具${SELFCHECK_FIXTURE_MARK}：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  // 建副本时若去打开那根命名管道，`open` 会一直等一个写端，整跑停在那里不动 —— 自检也跟着挂住、什么也不报。
  // 所以旁边起一个「疏通的」：每半秒用不阻塞的方式把管道的写端开一下再关上。没人在读时这一下直接失败、什么也不发生
  // （修复在的时候就是这样）；有人卡在读端时，读端拿到文件结尾，那份副本建成一个空文件、整跑接着走完 ——
  // 于是撤掉修复不会挂住，而是由下面「换成命名管道的没带」那条具名断言判红，派工起的子孙也都自己跑完、收干净。
  // 撤掉修复实测过：具名断言红、整跑照常结束、不留进程（#467 CodeRabbit 第 1 轮）。
  // 时限是疏通的那个自己也出了岔子时的兜底：到点只杀直接起的那一个，经 tsx 起时它底下那个真跑着的 node 会留下，
  // 所以兜底只保证自检不挂住，不保证收干净。
  const unjam = spawn(process.execPath, ['-e', [
    `const fs = require('node:fs')`,
    `const end = Date.now() + 150000`,
    `setInterval(() => {`,
    `  try { fs.closeSync(fs.openSync(process.argv[1], fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)) } catch {}`,
    `  if (Date.now() > end) process.exit(0)`,
    `}, 500)`,
  ].join('\n'), join(copyTmp, 'piped.txt')], { stdio: 'ignore' })
  const run = runToolBoth('mutate 派工：副本照 git 的清单建', 'mutate', ['--jobs=2'], copyTmp, { status: 0, timeoutMs: 120_000 })
  unjam.kill('SIGKILL')
  if (!run.ok) return
  const seen = existsSync(copyMark) ? readFileSync(copyMark, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  const shown = JSON.stringify(seen)
  named('副本清单：派工照常跑完，两条都抓到', /2 个变异全部被抓到/.test(run.stdout), run.stdout.split('\n').slice(-8).join('\n'))
  named('副本清单：两个验证者都跑在隔离目录里', seen.length === 2 && seen.every(r => r.cwd.includes('mutate-jobs')), shown)
  named('副本清单：没受跟踪、也没被忽略的带上了', seen.length === 2 && seen.every(r => r.loose === true), shown)
  named('副本清单：写进忽略规则的没带', seen.length === 2 && seen.every(r => r.ignored === false), shown)
  named('副本清单：没登记的环境文件没带', seen.length === 2 && seen.every(r => r.env === false), shown)
  named('副本清单：工作树里已删掉的没带，建副本也没失败', seen.length === 2 && seen.every(r => r.gone === false), shown)
  named('副本清单：符号链接建成符号链接', seen.length === 2 && seen.every(r => r.link === true), shown)
  named('副本清单：没受跟踪的嵌套仓库没带，建副本也没失败', seen.length === 2 && seen.every(r => r.nested === false), shown)
  named('副本清单：换成命名管道的没带，建副本也没挂住', seen.length === 2 && seen.every(r => r.piped === false), shown)
})

// ---- 分份（ADR-197、ADR-200）：CI 上几台 runner 各跑清单的一份，几份合起来是整份；写坏了一条也不施；启动数写这一份自己的文件 ----
group('mutate-shard', [], () => {
  // 判定那一半（`shardWanted`、`shardOf`）有单测和负片；**这里守的是入口接线那一半**：派工与串行两条路
  // 都只发这一份、收尾那一句按这一份说、验证者的环境里不带 MUTATE_SHARD、写坏了在施变之前就退出。
  // 入口在自检的验证基础设施闭包里，指名自检的变异被「自己验自己」拦下，需求测试又不起入口，
  // 所以同 mutate-jobs-per-run，这一半只有自检夹具、没有负片（ADR-197 第五节）。
  // 四条变异各改一处：清单第 1、3 条改 v，第 2、4 条改 w —— 验证者每跑一遍记下它看见的两个值，
  // 哪一份跑了哪几条就看得出来
  const shardTmp = join(tmp, 'mutate-shard'), shardMark = join(tmp, 'mutate-shard-seen.txt')
  const shardCosts = join(tmp, 'mutate-shard-costs.txt'), shardNoCosts = join(tmp, 'mutate-shard-no-costs.txt')
  try {
    seedJobs(shardTmp, [jobMut('M-S-a', 'keep', 'gone'), jobMut('M-S-b', 'hold', 'lost'),
      jobMut('M-S-c', `${q}keep${q}`, `${q}kept${q}`), jobMut('M-S-d', `${q}hold${q}`, `${q}held${q}`)], shardMark)
    writeFileSync(join(shardTmp, 'scripts', 'test.ts'), [
      `import { v, w } from ${q}./check/a.js${q}`,
      `import { appendFileSync } from ${q}node:fs${q}`,
      `appendFileSync(${JSON.stringify(shardMark)}, v + ${q},${q} + w + ${q},${q} + (process.env.MUTATE_SHARD ?? ${q}-${q}) + ${q},${q} + (process.env.${MAIN_COSTS_ENV} ?? ${q}-${q}) + ${q},${q} + (process.env.NODE_COMPILE_CACHE ?? ${q}-${q}) + ${q}\\n${q})`,
      `const bad = (v !== ${q}keep${q} ? 1 : 0) + (w !== ${q}hold${q} ? 1 : 0)`,
      `if (bad) { console.log(${q}\\n${q} + bad + ${q} 个失败\\n${q}); process.exitCode = 1 }`,
    ].join('\n') + '\n', 'utf8')
    // 分份时变异一步要读主干上一跑的实测（ADR-254）。四条都是整跑的、同一个验证者，称出来一样重，落点与按条数分相同；
    // 称出来的重量不同：整跑的一条按那个验证者各配置基线之和算 —— 需求测试两种配置基线 3 秒、4 秒，一条 7 秒（按条数称是 1）。
    // 每份两条，打出来该是「这一份约 14 验证者秒（各份 14 / 14）」；称法换回按条数就成了 2 / 2
    const sha = 'b'.repeat(40)
    const seg = (key: string, by: string, ms: number) => `MUTATION_COST_JSON ${JSON.stringify({ kind: 'summary', report: { identity: { headSha: sha, state: 'succeeded' }, complete: true,
      rows: [{ key, route: { by }, baselineTimes: { x: { samples: 1, totalMs: ms } }, mutationTimes: { x: { samples: 1, totalMs: 1000 } } }] } })}`
    writeFileSync(shardCosts, [JSON.stringify({ schema: 'main-mutation-costs/v1', run: 7, headSha: sha, shards: 3 }),
      seg('["test",["z1"]]', 'test', 3000), seg('["test",["z2"]]', 'test', 4000), seg('["selfcheck",["s"]]', 'selfcheck', 1000), ''].join('\n'), 'utf8')
    writeFileSync(shardNoCosts, `${JSON.stringify({ schema: 'main-mutation-costs/v1', unavailable: '列不出主干上的运行记录' })}\n`, 'utf8')
  } catch (e) {
    failed++
    console.error(`  ✗ 分份夹具${SELFCHECK_FIXTURE_MARK}：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  const seen = (): string[] => {
    const lines = existsSync(shardMark) ? readFileSync(shardMark, 'utf8').split('\n').filter(Boolean) : []
    rmSync(shardMark, { force: true })
    return lines
  }
  // costs 是给 MUTATION_MAIN_COSTS 的值，null 就是不设（不用 undefined：传 undefined 会落到默认值上）
  const shardRun = (label: string, shard: string, jobs: string, status: number, costs: string | null = shardCosts) =>
    runBoth(label, [S(SELFCHECK_TOOLS.mutate), jobs], shardTmp, { status },
      { ...mutationFixtureEnv('mutate', [jobs], shardTmp), MUTATE_SHARD: shard, [MAIN_COSTS_ENV]: costs ?? undefined, NODE_COMPILE_CACHE: undefined })
  // 第 1 份走派工那条路（两个 worker），第 2 份走串行那条路
  // 分份时启动数写这一份自己的文件（ADR-200），开跑先删上一跑留下的整份文件与各份文件
  const launchDir = join(shardTmp, 'output', 'mutation-launches')
  const launchFiles = (): string[] => existsSync(launchDir) ? readdirSync(launchDir).filter(n => n.startsWith('launches')).sort() : []
  mkdirSync(launchDir, { recursive: true })
  writeFileSync(join(launchDir, 'launches.json'), '{}\n')
  const first = shardRun('mutate 分份：第 1/2 份，派工', '1/2', '--jobs=2', 0)
  const firstFiles = launchFiles()
  const firstSeen = seen()
  const second = shardRun('mutate 分份：第 2/2 份，串行', '2/2', '--jobs=1', 0)
  const secondFiles = launchFiles()
  const secondSeen = seen()
  const bad = shardRun('mutate 分份：写成 3/2', '3/2', '--jobs=1', 1)
  const badSeen = seen()
  // 没设主干实测那个变量：接线错了，在施变之前退出
  const noEnv = shardRun('mutate 分份：没设主干实测那个变量', '1/2', '--jobs=1', 1, null)
  const noEnvSeen = seen()
  // 设了但取不到：按条数分，照样只跑这一份
  const noCosts = shardRun('mutate 分份：取不到主干实测', '1/2', '--jobs=1', 0, shardNoCosts)
  const noCostsSeen = seen()
  const mutated = (lines: string[]) => lines.map(l => l.split(',').slice(0, 2).join(',')).filter(l => l !== 'keep,hold').sort()
  named('分份：第 1 份派工只跑了清单第 1、3 条', first.ok && JSON.stringify(mutated(firstSeen)) === JSON.stringify(['gone,hold', 'kept,hold']), firstSeen.join(' | '))
  named('分份：第 2 份串行只跑了清单第 2、4 条', second.ok && JSON.stringify(mutated(secondSeen)) === JSON.stringify(['keep,held', 'keep,lost']), secondSeen.join(' | '))
  named('分份：收尾那一句按这一份说', /第 1\/2 份 2 个变异全部被抓到（整份 4 个/.test(first.stdout) && /第 2\/2 份 2 个变异全部被抓到（整份 4 个/.test(second.stdout),
    [first.stdout, second.stdout].map(o => o.split('\n').slice(-3).join(' / ')).join(' ‖ '))
  named('分份：验证者的环境里不带 MUTATE_SHARD', [...firstSeen, ...secondSeen].length > 0 && [...firstSeen, ...secondSeen].every(l => l.split(',')[2] === '-'), [...firstSeen, ...secondSeen].join(' | '))
  named('分份：验证者的环境里不带主干实测那个变量', [...firstSeen, ...secondSeen].length > 0 && [...firstSeen, ...secondSeen].every(l => l.split(',')[3] === '-'), [...firstSeen, ...secondSeen].join(' | '))
  // 验证者那一处 env 带着编译缓存的目录（ADR-72 第 708 行那张的验证者一半）：起 mutate 时不给这个变量，验证者那里有，只能是变异一步自己补的。
  // 起 worker 那一处看不出来 —— worker 没拿到也会自己补同一个默认值
  const cacheAt = join(shardTmp, '.check-cache', 'compile-cache')
  named('分份：验证者的环境里带着变异一步补上的编译缓存目录', [...firstSeen, ...secondSeen].length > 0 && [...firstSeen, ...secondSeen].every(l => l.split(',')[4] === cacheAt), [...firstSeen, ...secondSeen].join(' | '))
  named('分份：按主干实测分时说出取自哪一跑、按实测秒数称出每份多重', /按主干 run 7、提交 bbbbbbb 的实测秒数分份：这一份约 14 验证者秒（各份 14 \/ 14）/.test(first.stdout)
    && /按主干 run 7、提交 bbbbbbb 的实测秒数分份：这一份约 14 验证者秒（各份 14 \/ 14）/.test(second.stdout),
    [first.stdout, second.stdout].map(o => o.split('\n').slice(0, 3).join(' / ')).join(' ‖ '))
  named('分份：启动数写这一份自己的文件，上一跑的整份文件删了', JSON.stringify(firstFiles) === JSON.stringify(['launches-1-of-2.json']), firstFiles.join(' | '))
  named('分份：上一份留下的分份文件也删了', JSON.stringify(secondFiles) === JSON.stringify(['launches-2-of-2.json']), secondFiles.join(' | '))
  named('分份：没设主干实测那个变量以 1 退出、一条也没施、说出是哪个变量', noEnv.ok && mutated(noEnvSeen).length === 0
    && /要分份却没设 MUTATION_MAIN_COSTS/.test(noEnv.stdout + noEnv.stderr), `${noEnvSeen.join(' | ')} ‖ ${(noEnv.stdout + noEnv.stderr).split('\n').slice(-3).join(' / ')}`)
  named('分份：取不到主干实测时按条数分、照样只跑这一份、说为什么', noCosts.ok && JSON.stringify(mutated(noCostsSeen)) === JSON.stringify(['gone,hold', 'kept,hold'])
    && /取不到主干上一跑的实测（列不出主干上的运行记录），这一跑按条数分份/.test(noCosts.stdout), `${noCostsSeen.join(' | ')} ‖ ${noCosts.stdout.split('\n').slice(0, 3).join(' / ')}`)
  named('分份：写成 3/2 以 1 退出、一条也没施', bad.ok && mutated(badSeen).length === 0 && /说不清这一跑是第几份/.test(bad.stdout + bad.stderr), `${badSeen.join(' | ')} ‖ ${(bad.stdout + bad.stderr).split('\n').slice(-3).join(' / ')}`)
})

// ---- 起 worker 时资源不够：报出来的原因要指向资源，不要指向派工代码 ----
group('jobs-resource', [], () => {
  // 打开的文件数到顶时，`spawn` **既不同步抛、也来不及发 `error`**：Node 在装管道之前
  // 就返回，交回来的对象上 `stdin` 压根不存在。入口不先问这一句的话，紧跟着那句给 stdin
  // 装监听器会同步抛「读不到 undefined 上的属性」—— 闸门照样非零退出、目录照样收干净，
  // 但人看到的原因是派工代码有 bug，于是去翻派工代码，而该做的是调高 `ulimit -n`。
  //
  // 判定那一半（`noStdio`）有单测和负片守着；**这里守的是入口那一半** ——
  // 问得够不够早（在碰 stdin 之前）、说的是不是资源、以及走完硬来之后目录收没收干净。
  // 那三件都在 `mutate.ts` 里。入口在自检的验证基础设施闭包里，指着它、显式写了 `by`
  // 且不是 `test` 的变异会被「自己验自己」拦下；不写 `by` 或写 `by: test` 不被拦，
  // 但当前需求测试没走到这里的资源拒绝与收尾，所以这一半只有自检夹具、没有负片。
  //
  // 低文件数上限不能决定耗尽位置：macOS / Node 24 曾先在复制首个 worker 时撞 EMFILE，
  // 没到这条分支（ADR-104）。保留派工语料，给复制留空间，再由临时预加载在真实
  // worker spawn 前打开描述符直到 EMFILE；不构造假的子进程，也不把复制失败当成验到了。
  //
  // **这条路上压根没有验证者可漏**，虽然它每次都走硬来（硬来现在会按组收掉各 worker 底下的
  // 验证者，见 ADR-74；这里说的不是那一刀，是这条路走到时一个验证者都还没起来）。
  // 理由是结构上的，不是运气：派工那一段从建副本到 `spawn` 到
  // 派第一个编号，整个是**一遍同步**跑完的，中间事件循环一次都没转 —— 而 worker 要先把
  // tsx 启起来、读到 stdin，才谈得上起验证者。硬来那一句 `process.exit` 就发生在同一拍里。
  // 本夹具在第一趟真实 spawn 前耗尽描述符，spawn 返回后释放；它只验启动失败后的清理
  // 接线，不承诺清理时仍无可用描述符。持续耗尽时清理失败的边界仍见 ADR-72。
  // ⚠️ Windows 没验过，与打断那几条同一处境（ADR-72 记着）。
  const fdTmp = join(tmp, 'jobs-fd')
  seedJobs(fdTmp, Array.from({ length: 40 }, (_unused, i) =>
    jobMut(`M-J-fd${i}`, `k${i} = 'keep'`, `k${i} = 'gone'`)), join(tmp, 'jobs-fd-cwd.txt'))
  writeFileSync(join(fdTmp, 'scripts', 'check', 'a.ts'),
    Array.from({ length: 40 }, (_unused, i) => `export const k${i} = 'keep'`).join('\n') + '\n', 'utf8')
  // 引号拼出来，不写成字面量 —— 闭包那一步按**源码文本**扫 import（「注释里的也收，
  // 宁可偏大不可偏小」），写死的话它会从本文件收到一条磁盘上不存在的路径
  // `scripts/check/check/a.ts`，「真闭包里没有磁盘上不存在的路径」当场红。
  // `seedJobs` 里那个 `q` 是同一个理由，我头一版没照做，检查当场拦下
  const fdQ = "'"
  writeFileSync(join(fdTmp, 'scripts', 'test.ts'), [
    `import * as a from ${fdQ}./check/a.js${fdQ}`,
    `const bad = Object.values(a).filter(v => v !== ${fdQ}keep${fdQ}).length`,
    `if (bad) { console.log(${fdQ}\\n${fdQ} + bad + ${fdQ} 个失败\\n${fdQ}); process.exitCode = 1 }`,
  ].join('\n') + '\n', 'utf8')
  const fdPreload = join(tmp, 'fd-at-worker-spawn.mjs')
  const exhaustedMark = '[selfcheck fd] EMFILE before real worker spawn'
  writeFileSync(fdPreload, [
    "import childProcess from 'node:child_process'",
    "import { openSync, closeSync, writeSync } from 'node:fs'",
    "import { syncBuiltinESMExports } from 'node:module'",
    'const originalSpawn = childProcess.spawn',
    'childProcess.spawn = function (...args) {',
    "  if (!Array.isArray(args[1]) || !args[1].includes('--worker')) return Reflect.apply(originalSpawn, this, args)",
    '  const held = []',
    '  try {',
    '    for (;;) {',
    "      try { held.push(openSync('/dev/null', 'r')) }",
    "      catch (error) { if (error.code !== 'EMFILE') throw error; break }",
    '    }',
    `    writeSync(2, ${JSON.stringify(exhaustedMark + '\n')})`,
    '    return Reflect.apply(originalSpawn, this, args)',
    '  } finally { for (const fd of held) closeSync(fd) }',
    '}',
    'syncBuiltinESMExports()',
  ].join('\n') + '\n', 'utf8')
  const [fdExe, fdArgv] = tsxCommand([S(SELFCHECK_TOOLS.mutate), '--jobs=32'])
  const shQuote = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`
  const r = spawnSync('/bin/sh',
    ['-c', `ulimit -n 128; exec ${[fdExe, ...fdArgv].map(shQuote).join(' ')}`],
    { env: { ...env, ...mutationFixtureEnv('mutate', [], fdTmp),
        NODE_OPTIONS: `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(fdPreload).href)}` },
      cwd: fdTmp, encoding: 'utf8' })
  if (r.error !== undefined) {
    // shell 起不来时没有验证任何断言，沿用显式未验证报告，不拿空输出记通过。
    console.log('  ⊘ 起 worker 时资源不够：这台机器上没跑 —— 压低「允许打开的文件数」'
                + '要 POSIX shell（`/bin/sh`），这里起不来')
  } else {
    const out = (r.stdout ?? '') + (r.stderr ?? '')   // P1 例外：拿不到就是空输出，这是子进程的两股流
    // 作业根本身留着（ADR-74 末节）；收干净 = 根底下一层都不剩
    const jobsRoot = join(fdTmp, '.check-cache', 'mutate-jobs')
    const left = existsSync(jobsRoot) && readdirSync(jobsRoot).length > 0
    rmSync(join(fdTmp, '.check-cache'), { recursive: true, force: true })
    const tail = out.split('\n').slice(-6).join('\n')
    named('起 worker 时资源不够：真实派工前实际耗尽了文件描述符',
      out.split('\n').includes(exhaustedMark),
      `没有真实耗尽的运行记录 —— 这条夹具什么也没验到：\n${tail}`)
    named('起 worker 时资源不够：没有生抛出来的读属性错',
      !/Cannot read properties of undefined/.test(out),
      `报出来的是一句指向派工代码的读属性错，而不是资源不够：\n${tail}`)
    named('起 worker 时资源不够：真实命中管道未装好的分支', /连管道都没装上/.test(out),
      `没到目标分支，不能把其他失败算作验到了：\n${tail}`)
    // 钉死在 1 上，不写「非零」：`spawnSync` 在**被信号杀掉**时交回的 `status` 是 `null`，
    // 而 `null !== 0` 为真 —— 写成「非零」的话，一次被杀也会被记成「闸门正常关上了」。
    // 本仓库别处逐字分着这两件事（`Ran.status` 的契约就写着这一句），这里不能松。
    // 硬来那一步拿 1 当退出码（`hardStop` 末尾那一句），外壳用 `exec` 不吃掉它，
    // 所以 1 是确定的那个数。（这句话不能把那个退出调用原样写出来 —— 判「验证者硬退出」
    // 的那条检查按**源码文本**扫，注释也算，写了当场红。头一版就是这么红的）
    named('起 worker 时资源不够：以退出码 1 收场', r.status === 1,
      `拿到的是 ${String(r.status)} —— null 表示它是被信号杀掉的，那根本不是「退出」`)
    named('起 worker 时资源不够：说的是调高允许打开的文件数或者少派几个',
      /ulimit -n/.test(out) && /--jobs=/.test(out),
      `那句话没给出路：\n${tail}`)
    named('起 worker 时资源不够：隔离目录收干净了', !left,
      '硬来之后 `.check-cache/mutate-jobs` 底下还有东西 —— 半成品副本留在盘上了')
  }

  // mutate 的 --brief 只在「写测试的上下文」里用，检查链平时走的是不带参数那条路。
  // 一条写进文档、却从没被执行过的命令，等于没有 —— 在这里跑一次，证明它还活着。
  //
  // **还要断言它说了什么，不能只看它退出码是 0。** 那条豁免行的措辞是判定出的
  // （`exemptionLead`），而入口把它换回写死的字符串这种坏法，单元测试与变异集都够不到
  // —— 判定那一层守得很密，入口那一层原先是整个空的（#91 评审指出）。
  // **认的是豁免那一行的形状，不是那句话在输出里出现过。** 头一版写成
  // `brief.includes('名下有负片')`，反向验当场露馅：`--brief` 会把每条变异的 `why` 也打出来，
  // 而其中一条负片的 `why` 里正好有这四个字 —— 接线退回写死，那句断言照样绿。
  // 现在只认「⊘ ＋ 方括号里的编号 ＋ 这句话」的行首形状，与哪一条豁免命中无关。
  //
  // ⚠️ **跑的是上面那份合成语料，不是真仓库**（落地 4 改）。原先跑真仓库，靠的是
  // 「仓库里总有一条名下有负片的豁免」—— 而落地 4 撤掉 P3.b 与 D6.f 之后就只剩 P2.a，
  // 它名下无变异，这条断言当场失去对象。**一条断言的成立不该取决于登记表今天恰好长什么样**：
  // 那不是这条夹具要守的东西，而且它会在一个与它无关的改动里红。
  // 指到语料上之后两支话都在，于是两支都断言 —— 与整跑那一处对齐。
})

// ---- 派工那一侧硬来时，真的按组收掉各 worker 底下的验证者（ADR-74 第 198 行）----
group('jobs-hard-stop', [], () => {
  // 判定 `hardStopPlan` 有单测守着；**这里守的是入口那一半** —— 硬来时真的给每个读得出号的验证者组发那一刀。
  // 那一句从 `mutate.ts` 删掉，单测与变异照样全绿（ADR-74 那张欠条，#116 第二轮评审核过）。入口在验证基础设施闭包里，
  // 而需求测试走不到派工的硬来，所以这里只有夹具、没有负片（同 `jobs-resource`）。
  //
  // 形状照 ADR-74 第 174–191 行：两条变异、`--jobs=2`，每个验证者分出一个孙子不停写心跳，自己挂住不退。
  // 驱动等两份号文件与两份心跳都有了，从号文件所在那一层的名字里拿到派工进程的号（ADR-74 第 237 行之后号文件在 `<派工进程号>/w<i>.verifier`），读 `/proc/<派工>/task/<派工>/children`
  // 拿到两个 worker 壳和壳底下真跑的 worker：先把真 worker 冻住（SIGSTOP），再把壳全部 SIGKILL —— 真 worker 收不到转发来的 SIGTERM，
  // 管道没关，`close` 不来，宽限期到点走硬来 —— 再给派工发 SIGTERM，等它退出，看心跳停没停、隔离目录收没收。
  // 不先杀壳的话，SIGTERM 经壳转发给 worker，worker 自己就把验证者那一组收了，硬来那一刀删掉也照样绿。
  // 不冻住真 worker 的话，它看见验证者没了会去抹号、还原副本，正赶上硬来删隔离目录，删会抛、目录留下：整跑的负载下撞上过一次（ADR-74 第 122–127 行那张欠条的残量）。
  // 心跳一个孙子一份、名字带它自己的号，而 tmp 是这一跑新建的：复用旧心跳时，上一轮留下的孤儿会把这一轮读红（ADR-74 第 188 行）。
  // 读不到 `/proc/<pid>/task/<pid>/children`（Linux 之外、或内核没开）时明着降级、不判：开跑之前先探本进程的那一份，
  // 探不到就不起派工 —— 起了才发现的话，驱动拿不到壳与 worker，Windows 上负 pid 又落空，孙子要活到自己的上限。
  // 起了之后才读不到的，驱动照样降级。
  // 收尾由驱动兜底：不论绿红，最后都给记下的验证者组补一刀 SIGKILL、把冻住的真 worker 杀掉，红的那一跑也不留孤儿
  if (!existsSync(`/proc/${process.pid}/task/${process.pid}/children`)) {
    console.log('  ⊘ 派工硬停按组收验证者：这台机器上没验 —— 读不到子进程表，那是 Linux 才有的'); return
  }
  const hardTmp = join(tmp, 'jobs-hard-stop'), beat = join(tmp, 'jobs-hard-stop-beat')
  // 每个验证者另 `detached` 分出一个孙子，自成一组、心跳写另一份：整组那一刀够不到它，要照进程表另补一刀（ADR-270）
  const escBeat = join(tmp, 'jobs-hard-stop-escaped')
  const hardDriver = join(tmp, 'jobs-hard-stop-driver.cjs'), hardLog = join(tmp, 'jobs-hard-stop.log')
  // 记当前目录的那份文件用不上：`scripts/test.ts` 紧接着整份换掉
  seedJobs(hardTmp, [jobMut('M-J-h0', 'keep', 'gone'), jobMut('M-J-h1', 'hold', 'lost')], join(tmp, 'jobs-hard-stop-cwd.txt'))
  const beatCode = `const fs = require('node:fs'); const at = ${JSON.stringify(beat)} + '-' + process.pid;`
    + ' const t = setInterval(() => fs.appendFileSync(at, "."), 50); setTimeout(() => clearInterval(t), 150000)'
  writeFileSync(join(hardTmp, 'scripts', 'test.ts'), [
    "import { spawn } from 'node:child_process'",
    `spawn(process.execPath, ['-e', ${JSON.stringify(beatCode)}], { stdio: 'ignore' })`,
    `spawn(process.execPath, ['-e', ${JSON.stringify(beatCode.replace(JSON.stringify(beat), JSON.stringify(escBeat)))}], { stdio: 'ignore', detached: true })`,
    'setTimeout(() => {}, 150000)',
  ].join('\n') + '\n', 'utf8')
  writeFileSync(hardDriver, String.raw`
const { spawn } = require('node:child_process'), fs = require('node:fs'), path = require('node:path');
const [exe, argvJson, cwd, beat, logPath, escBeat] = process.argv.slice(2), env = JSON.parse(fs.readFileSync(0, 'utf8'));
const jobsDir = path.join(cwd, '.check-cache', 'mutate-jobs'), log = fs.openSync(logPath, 'w');
const kid = spawn(exe, JSON.parse(argvJson), { cwd, env, stdio: ['ignore', log, log] });
let ended; kid.on('exit', (code, signal) => { ended = { code, signal }; }); kid.on('error', e => { ended = { error: String(e) }; });
const sleep = ms => new Promise(done => setTimeout(done, ms)), say = row => process.stdout.write(JSON.stringify(row) + '\n');
const beatsOrThrow = (at = beat) => { const dir = path.dirname(at), stem = path.basename(at) + '-';
  return fs.readdirSync(dir).filter(n => n.startsWith(stem)).map(n => fs.statSync(path.join(dir, n)).size); };
const beats = (at = beat) => { try { return beatsOrThrow(at); } catch { return []; } }, sum = sizes => sizes.reduce((a, b) => a + b, 0);
// 逃出去的孙子的号写在它那份心跳的名字里：收尾时按号补刀，红的那一跑也不留孤儿
const escPids = () => { try { const stem = path.basename(escBeat) + '-'; return fs.readdirSync(path.dirname(escBeat)).filter(n => n.startsWith(stem)).map(n => n.slice(stem.length)).filter(s => /^[1-9]\d*$/.test(s)).map(Number); } catch { return []; } };
const numbered = name => { try { const t = fs.readFileSync(path.join(jobsDir, name), 'utf8'); return /^[1-9]\d*\n$/.test(t) ? Number(t) : undefined; } catch { return undefined; } };
const childrenOf = pid => fs.readFileSync('/proc/' + pid + '/task/' + pid + '/children', 'utf8').split(/\s+/).filter(Boolean).map(Number);
const descendants = pid => { const out = [], walk = p => { let kids = []; try { kids = childrenOf(p); } catch {} for (const k of kids) { out.push(k); walk(k); } }; walk(pid); return out; };
// 记下的验证者组里还活着的进程数：按 /proc/<pid>/stat 的组号认，僵尸（Z、X）不算 —— 被杀的验证者父进程是冻住的 worker，收不了尸。
// 读的时候进程刚好没了（ENOENT、ESRCH）才跳过；别的读错照抛，按没量成报，不当它退了（CodeRabbit 指出）
const groupLeft = () => { let n = 0; for (const d of fs.readdirSync('/proc')) { if (!/^\d+$/.test(d)) continue;
  let s; try { s = fs.readFileSync('/proc/' + d + '/stat', 'utf8'); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ESRCH') continue; throw e; }
  const f = s.slice(s.lastIndexOf(')') + 2).split(' '); if (f[0] !== 'Z' && f[0] !== 'X' && seen.has(Number(f[2]))) n++; } return n; };
let dispatcher, foundAt;
const seen = new Set(), frozen = [];
const cleanup = () => {
  for (const v of seen) if (v > 1) { try { process.kill(-v, 'SIGKILL'); } catch {} }
  for (const w of frozen) { try { process.kill(w, 'SIGKILL'); } catch {} }
  for (const e of escPids()) { try { process.kill(e, 'SIGKILL'); } catch {} }
  if (ended !== undefined) return;
  for (const p of descendants(kid.pid).reverse()) { try { process.kill(p, 'SIGKILL'); } catch {} }
  if (dispatcher !== undefined) { try { process.kill(dispatcher, 'SIGKILL'); } catch {} }
  try { kid.kill('SIGKILL'); } catch {}
};
(async () => {
  for (const began = Date.now(); Date.now() - began < 60000 && ended === undefined; await sleep(50)) {
    // 号文件在这一跑自己那一层底下（作业根/<派工进程号>/w<i>.verifier，ADR-74 第 237 行），层名就是派工进程的号
    let names = []; try { names = fs.readdirSync(jobsDir).filter(d => /^\d+$/.test(d)).flatMap(d => fs.readdirSync(path.join(jobsDir, d)).map(n => d + '/' + n)); } catch {}
    const hits = names.map(n => /^(\d+)\/w\d+\.verifier$/.exec(n)).filter(Boolean), pids = hits.map(m => numbered(m[0])), b = beats(), e = beats(escBeat);
    for (const p of pids) if (p !== undefined) seen.add(p);
    if (hits.length === 2 && pids.every(p => p !== undefined) && b.length === 2 && b.every(s => s > 0) && e.length === 2 && e.every(s => s > 0)) { dispatcher = Number(hits[0][1]); foundAt = Date.now(); break; }
  }
  if (dispatcher === undefined) { cleanup(); say({ setup: false, ended }); return; }
  let shells, workers = [];
  try { shells = childrenOf(dispatcher); for (const s of shells) workers.push(...childrenOf(s)); }
  catch (e) { cleanup(); say({ degraded: e.message }); return; }
  for (const w of workers) { frozen.push(w); try { process.kill(w, 'SIGSTOP'); } catch {} }
  for (const s of shells) { try { process.kill(s, 'SIGKILL'); } catch {} }
  try { process.kill(dispatcher, 'SIGTERM'); } catch {}
  for (const began = Date.now(); Date.now() - began < 30000 && ended === undefined; ) await sleep(50);
  await sleep(200);
  // 量的这两次读不到就算没量成，不退回空表：两次都读成 0 的话「心跳停了」会白白成立
  let first, second, before, after, left, escFirst, escSecond;
  try { first = beatsOrThrow(); escFirst = beatsOrThrow(escBeat); before = sum(first); await sleep(1000); second = beatsOrThrow(); escSecond = beatsOrThrow(escBeat); after = sum(second); left = groupLeft(); }
  catch (e) { cleanup(); say({ setup: false, measure: e.message, ended }); return; }
  const dirLeft = fs.existsSync(jobsDir) && fs.readdirSync(jobsDir).length > 0, slow = Date.now() - foundAt > 60000;
  cleanup(); say({ setup: true, shells: shells.length, workers: workers.length, ended, beatFiles: first.length, beatFilesAfter: second.length, before, after, groupLeft: left, dirLeft, slow,
    escFiles: escFirst.length, escFilesAfter: escSecond.length, escBefore: sum(escFirst), escAfter: sum(escSecond) });
})();
`, 'utf8')
  const hardEnv = { ...env, ...mutationFixtureEnv('mutate', ['--jobs=2'], hardTmp) }
  const [hardExe, hardArgv] = prebuiltCommand([S(SELFCHECK_TOOLS.mutate), '--jobs=2'], hardTmp, hardEnv)
  // 环境从标准输入交给驱动，不放进命令行：命令行谁都列得出来，环境里有继承来的令牌（CodeRabbit 指出）。
  // 也不用 `env` 选项给驱动本身：那份环境的 NODE_OPTIONS 要预加载 .ts 的假 fetch，是给被测入口的，裸 node 起的驱动不该加载
  const r = spawnSync(process.execPath, [hardDriver, hardExe, JSON.stringify(hardArgv), hardTmp, beat, hardLog, escBeat],
    { encoding: 'utf8', timeout: 120_000, input: JSON.stringify(hardEnv) })
  const logTail = (): string => existsSync(hardLog) ? readFileSync(hardLog, 'utf8').split('\n').slice(-8).join('\n') : '（没有日志）'
  // 入口删不动目录时那句话打在退出之前，后面还跟着成本摘要那几行，末几行里看不见它，单独捞出来
  const logAbout = (word: string): string => existsSync(hardLog) ? readFileSync(hardLog, 'utf8').split('\n').filter(l => l.includes(word)).join('\n') : ''
  let got: { setup?: boolean; degraded?: string; shells?: number; workers?: number; ended?: { code?: number | null; signal?: string | null; error?: string };
    beatFiles?: number; beatFilesAfter?: number; before?: number; after?: number; groupLeft?: number; dirLeft?: boolean; slow?: boolean
    escFiles?: number; escFilesAfter?: number; escBefore?: number; escAfter?: number } | undefined
  try { got = JSON.parse((r.stdout ?? '').trim().split('\n').pop() ?? '') } catch { got = undefined }
  if (got?.degraded !== undefined) {
    console.log(`  ⊘ 派工硬停按组收验证者：这台机器上没验 —— 读不到派工进程的子进程表（${got.degraded}），那是 Linux 才有的`)
  } else if (got?.setup !== true || got.shells !== 2 || got.workers !== 2 || got.slow !== false || got.beatFiles !== 2 || got.beatFilesAfter !== 2 || !((got.before ?? 0) > 0)
    || got.escFiles !== 2 || got.escFilesAfter !== 2 || !((got.escBefore ?? 0) > 0)) {
    // 慢到超过一分钟的那一跑也不判：孙子的心跳有上限，量的时候它可能已经自己停了，删掉那一刀也照绿。
    // 量的时候不是两份心跳、或一个字节也没有，同样不判：两次都量成 0 也是「没长」。
    // 两次各数一遍份数：第二次少了一份、另一份正好长出这么多的话，总数不变也会读成「停了」（CodeRabbit 指出）
    failed++
    console.error(`  ✗ 派工硬停${SELFCHECK_FIXTURE_MARK}：夹具没造对 —— 两个验证者、两份心跳与两份逃出去的心跳没都起来，派工底下不是恰好两个 worker 壳、各带一个真 worker，`
      + `量心跳的两次里有一次读不到那两份，或从心跳齐了到量完拖过了一分钟，硬来那一刀这一跑验不着：${JSON.stringify(got) ?? r.error ?? r.stderr}\n${logTail()}`)
  } else {
    // 两样都看：心跳只说孙子停了，验证者那几组自己有没有收干净，按组号数一遍才知道（CodeRabbit 指出）
    named('派工硬停：验证者那一组被收掉，孙子的心跳停了', got.groupLeft === 0 && got.before === got.after,
      `派工退出之后验证者那几组还剩 ${String(got.groupLeft)} 个活着的进程，心跳 ${got.before} → ${got.after}`
      + ' —— 硬来没给验证者那一组发那一刀，孤儿照样跑被改过的源码')
    named('派工硬停：验证者脱离出去起的孙子也收掉了，它的心跳停了', got.escBefore === got.escAfter,
      `逃出去的孙子心跳 ${got.escBefore} → ${got.escAfter} —— 硬来只收了验证者那一组，没照进程表收逃出去的`)
    named('派工硬停：隔离目录收干净了', got.dirLeft === false, `硬来之后 .check-cache/mutate-jobs 底下还有东西：\n${logAbout('隔离目录') || logTail()}`)
    named('派工硬停：以退出码 1 收场', got.ended?.code === 1,
      `派工那一跑的结局是 ${JSON.stringify(got.ended)} —— 硬来那一步以 1 退出，这里不是：\n${logTail()}`)
  }
})

// ---- 判 `crashed` 那一档要留下现场（入口的第三处）----
group('mutate-crash-keeps-verifier-output', [], () => {
  // 判定说「跑不起来」时，原先一个字都不留下验证者说过什么 —— 而那是唯一能分辨
  // 「真崩了」与「这一次不巧」的证据（ADR-70：它在落地 4 那一片里咬了两次才补上）。
  // 这段输出在 `mutate.ts` 入口里。入口在自检的验证基础设施闭包里，指着它、显式写了
  // `by` 且不是 `test` 的变异会被「自己验自己」拦下；不写 `by` 或写 `by: test` 不被拦，
  // 但当前需求测试没走到判 `crashed` 后留下现场的输出段，所以这里只有自检夹具、没有负片。
  // 删掉那几行打印，这条断言必须红。
  //
  // 单独一份语料，两条变异各造一种 `crashed`（口径见下面那段）。⚠️ 不能塞进上面那份 ——
  // 一条 crashed 会让整跑非零退出，上面两条断言的前置条件 `both.ok` 当场为假，
  // 它们就被静默跳过了。
  const crashTmp = join(tmp, 'crash-scene')
  mkdirSync(join(crashTmp, 'scripts', 'check'), { recursive: true })
  mkdirSync(join(crashTmp, 'docs'), { recursive: true })
  writeFileSync(join(crashTmp, 'docs', 'requirements.json'),
    JSON.stringify({ requirements: [{ id: 'X2', accept: [{ id: 'X2.a' }] }] }), 'utf8')
  writeFileSync(join(crashTmp, 'docs', 'ARCHITECTURE.md'), ORDER_TABLE_STUB, 'utf8')
  writeFileSync(join(crashTmp, 'scripts', 'check', 'a.ts'),
    "export const v = 'keep'\nexport const w = 'ok'\n", 'utf8')
  // 这份语料造**两种 crashed**，两支分开守（#105 第一、四轮评审各指出一支）：
  //   `M-X-c` 验证者**打 18 条失败行、再以非零退出**（不打汇总）→ 成形的失败行那一支。
  //           打 18 条是因为封顶是 15 —— 只打两条的话 `omitted` 恒为 0，
  //           「另有 N 行未显示」那一支从没跑到，整行删掉照样绿（第三轮评审指出）。
  //   `M-X-r` 把另一处改成**语法错误** → 验证者打的是栈、一行成形的失败行都没有，
  //           走「原始输出的尾巴」那一支。⚠️ **那才是真崩的样子**，而这段现场存在的
  //           唯一理由就是诊断它；头一版只有这一种，于是反过来把上面那一支漏空了。
  // 用 `exitCode` 而不是那个硬退出的写法：`exitRace` 原先扫**源码字面**，把那一串原样
  // 写进这里，本文件自己就被判成「打完汇总立刻退出」（断言 `selfcheck 这个验证者不硬退出` 当场红过）。
  // 现在它按语法树认，串里写全了的不算（ADR-70「硬退出收口」一节）；语料照旧用 `exitCode`，
  // 也是因为它本来就不该硬退出。
  writeFileSync(join(crashTmp, 'scripts', 'test.ts'),
    `import { v } from ${q}./check/a.js${q}\n`
    + `if (v !== ${q}keep${q}) {\n`
    + `  for (let i = 1; i <= 18; i++) console.log(\`  ✗ 假失败 \${i}\`)\n`
    + `  process.exitCode = 1\n`
    + `}\n`, 'utf8')
  writeFileSync(join(crashTmp, 'scripts', 'check', 'mutations.json'), JSON.stringify({
    mutations: [
      { id: 'M-X-c', req: 'X2.a', why: '把那个值改掉，验证者打一串失败行之后以非零退出',
        file: 'scripts/check/a.ts', find: 'keep', replace: 'gone' },
      { id: 'M-X-r', req: 'X2.a', why: '把另一处改成语法错误，验证者起不来、打的是栈',
        file: 'scripts/check/a.ts', find: "'ok'", replace: "'ok" },
    ],
    exemptions: [],
  }), 'utf8')
  const crash = runToolBoth('mutate 判「跑不起来」时留下现场', 'mutate', [], crashTmp,
                            { status: 1 })
  if (crash.ok && !/跑不起来/.test(crash.stdout)) {
    failed++
    console.error('  ✗ 那条变异没被判成「跑不起来」—— '
                  + '这份语料造的是「验证者红过、却没打汇总」，那一档判的就是跑不起来')
  // 认的是**逐字那一句**，不是「有个点号隔开的两截」—— 后者措辞怎么退化都能过
  } else if (crash.ok && !/^\s+退出码 1 · 未因见齐点名而主动停$/m.test(crash.stdout)) {
    failed++
    console.error('  ✗ 判「跑不起来」那一行的退出码或停法不对 —— 现场丢了，或者措辞退化了')
  } else if (crash.ok && !/^\s+│ ✗ 假失败 1$/m.test(crash.stdout)) {
    failed++
    console.error('  ✗ 判「跑不起来」却没把验证者的失败行逐条留下来 —— 分不出是真崩了还是这一次不巧')
  } else if (crash.ok && !/^\s+│ ✗ 假失败 15$/m.test(crash.stdout)) {
    failed++
    console.error('  ✗ 只留了头几条失败行 —— 封顶之内的也被丢了')
  } else if (crash.ok && /^\s+│ ✗ 假失败 16$/m.test(crash.stdout)) {
    failed++
    console.error('  ✗ 留的行数超过封顶 —— 一次吵的运行会把整份输出淹掉')
  } else if (crash.ok && !/^\s+（另有 3 行未显示）$/m.test(crash.stdout)) {
    failed++
    console.error('  ✗ 截掉了 3 行却没报出来 —— 被截过的现场和本来就这么短的现场长得一样')
  // ⚠️ 真崩那一支：验证者打的是栈，一行成形的失败行都没有。只认成形的失败行的话，
  // 现场恰恰在最需要它的那一档是空的 —— 而这段代码存在的唯一理由就是诊断那一次。
  } else if (crash.ok && !/^\s+没有成形的失败行，下面是它最后几行输出：$/m.test(crash.stdout)) {
    failed++
    console.error('  ✗ 真崩的那一次没说「下面是原始输出」—— 两种现场混在一起，读的人分不出')
  } else if (crash.ok && !/^\s+┆ .*Transform failed/m.test(crash.stdout)) {
    failed++
    console.error('  ✗ 真崩的那一次把栈丢了 —— 现场在最需要它的那一档是空的')
  }
})

// 依据：D18、ADR-102 §9、ADR-112 §2 与 providers/_interface.md 的公开视频信号契约。
// 不读取或调用视频判定 helper；从真实 TikHub.search 观察播放字段资格。
group('ig-search-plays', [], () => {
  type Sample = {
    id: string; handle: string; desc: string; media: Record<string, unknown>;
    plays?: number | null; likes?: number | null; confirmed: boolean;
  }
  // 五个信号分别单独成立；其余字段留空，防止只认其中一个信号也通过。
  // 这些是公开输入契约，不是从生产 helper 复制的 oracle。
  const signals: Array<[string, Record<string, unknown>]> = [
    ['is-video', { is_video: true }],
    ['media-type', { media_type: 2 }],
    ['media-format', { media_format: 'video' }],
    ['media-name', { media_name: 'reel' }],
    ['product-type', { product_type: 'clips' }],
  ]
  const unconfirmed: Array<[string, Record<string, unknown>]> = [
    ['photo', { is_video: false, media_type: 1, product_type: 'feed' }],
    ['carousel', { is_video: false, media_type: 8, product_type: 'carousel_container' }],
    ['no-signals', {}],
    ['lookalike-values', { is_video: 'true', media_type: '2', media_format: 'VIDEO',
      media_name: 'REEL', product_type: 'CLIPS' }],
    ['truthy-and-other-enums', { is_video: 1, media_type: 55, media_format: 'reels',
      media_name: 'video', product_type: 'video' }],
  ]
  const samples: Sample[] = []
  for (const [name, media] of signals) for (const plays of [0, 765432]) samples.push({
    id: `${name}-${plays}`, handle: 'mixedwriter', desc: `confirmed ${name}: ${plays}`,
    media, plays, likes: plays === 0 ? 0 : 17, confirmed: true,
  })
  for (const [name, media] of unconfirmed) for (const plays of [0, 765432]) samples.push({
    id: `${name}-${plays}`, handle: name === 'photo' ? 'photowriter' : 'mixedwriter',
    desc: name === 'photo' && plays === 0 ? '' : `evidence ${name}: ${plays}`,
    media, plays, likes: plays === 0 ? 0 : null, confirmed: false,
  })
  // 任一正信号就足够，负信号不能覆盖它；五种已有判定不扩展枚举。
  samples.push({ id: 'positive-with-negative', handle: 'mixedwriter', desc: 'one positive remains enough',
    media: { is_video: false, media_type: 1, product_type: 'clips' }, plays: 765432,
    likes: 19, confirmed: true })
  // 视频资格不会给缺失数值补零；null 与字段缺席都没有可保留的播放测量值。
  samples.push({ id: 'video-missing-play', handle: 'mixedwriter', desc: 'missing video count',
    media: { is_video: true }, confirmed: true })
  samples.push({ id: 'video-null-play', handle: 'mixedwriter', desc: 'null video count',
    media: { media_type: 2 }, plays: null, likes: null, confirmed: true })

  const routes = [
    { key: 'reels', endpoint: IG_REELS,
      task: { platform: 'instagram', keyword: '#SearchEvidence', dimension: 'scene', as_hashtag: true } },
    { key: 'hashtag', endpoint: '/api/v1/instagram/v2/fetch_hashtag_posts',
      task: { platform: 'instagram', keyword: '#SearchEvidence', dimension: 'scene', ig_route: 'hashtag' } },
  ]
  const fixtures = routes.map(route => ({ ...route, response: {
    data: { pagination_token: 'local-token', data: { items: [
      ...samples.map(sample => ({
        id: sample.id,
        user: { username: sample.handle, full_name: `Author ${sample.handle}`, id: 'decoy-user-id' },
        ...sample.media,
        // 给另一条路线的文案字段放诱饵，原文案必须仍从本路线已核字段读取。
        ...(route.key === 'reels'
          ? { caption: { text: sample.desc, id: 'decoy-caption-id' }, caption_text: 'wrong route caption' }
          : { caption_text: sample.desc, caption: { text: 'wrong route caption', id: 'decoy-caption-id' } }),
        ...(sample.plays === undefined ? {} : { play_count: sample.plays }),
        ...(sample.likes === undefined ? {} : { like_count: sample.likes }),
      })),
      // 原始条目计数不是作者数，也不是有播放数的作品数。没作者的条目仍在 raw_count 里。
      { id: 'orphan-item', caption: { text: 'no author' }, caption_text: 'no author',
        media_type: 1, play_count: 765432, like_count: 3 },
    ] } },
  } }))
  const ttTask = { platform: 'tiktok', keyword: 'tt-search-evidence', dimension: 'category' }
  const ttResponse = { data: { aweme_list: [], has_more: 0, search_item_list: [
    ...[0, 765432].map(plays => ({ aweme_info: {
      aweme_id: `tt-${plays}`, desc: `TT evidence ${plays}`,
      statistics: { play_count: plays, digg_count: 11 },
      author: { unique_id: 'ttwriter', nickname: 'TT Author', follower_count: 10000 },
    } })),
  ] } }
  const runner = join(tmp, 'ig-search-plays.mjs')
  // 子进程只 import 公开入口；这里不新建生产解析器，也不改通用 fake-fetch 的既有罐头。
  // 路径用 resolve 而非 S：被 import 的供应商/库不是新增的脚本入口覆盖认领。
  writeFileSync(runner, `
    import { TikHub } from ${JSON.stringify(pathToFileURL(resolve('scripts/providers/tikhub.ts')).href)};
    import { startBudget } from ${JSON.stringify(pathToFileURL(resolve('scripts/lib/budget.ts')).href)};
    const fixtures = ${JSON.stringify(fixtures)};
    const ttTask = ${JSON.stringify(ttTask)};
    const ttResponse = ${JSON.stringify(ttResponse)};
    const attempts = [];
    let active;
    globalThis.fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!active || url.pathname !== active.endpoint) {
        throw new Error('unexpected fake endpoint: ' + url.pathname);
      }
      attempts.push({ endpoint: url.pathname, query: Object.fromEntries(url.searchParams) });
      return new Response(JSON.stringify(active.response), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    };
    const costs = ${JSON.stringify(knownCosts(1000000, []))};
    costs.cost_ledger.scope = 'process';
    const hub = new TikHub('fake-key-for-ig-search-plays', startBudget(costs, 1000000, 'process'));
    const pages = {};
    for (const fixture of fixtures) {
      active = fixture;
      pages[fixture.key] = await hub.search(fixture.task, 'US', 0);
    }
    active = { endpoint: ${JSON.stringify(TT_SEARCH)}, response: ttResponse };
    pages.tiktok = await hub.search(ttTask, 'US', 0);
    console.log(JSON.stringify({ pages, attempts }));
  `)
  // 当前目录是只归本组的空目录：原先是 `tmp` 本身，子进程按相对路径碰得到别族放在 `tmp` 下的任何东西（ADR-212）
  const runnerCwd = join(tmp, 'ig-search-plays-cwd')
  mkdirSync(runnerCwd, { recursive: true })
  const r = runBoth('IG 搜索播放资格：真实 search 与仅内存假响应', [runner], runnerCwd)
  if (!r.ok) return
  let result: any
  try { result = JSON.parse(r.stdout) }
  catch (error) {
    failed++
    console.error(`  ✗ IG 搜索播放资格${SELFCHECK_FIXTURE_MARK}：子进程未交回可读 JSON：${String(error)}`)
    return
  }
  const rows = (page: any): any[] => !Array.isArray(page?.creators) ? []
    : page.creators.flatMap((creator: any) => !Array.isArray(creator?.recent_posts) ? []
      : creator.recent_posts.map((post: any) => ({ creator, post })))
  const checkCases = (page: any, selected: Sample[], check: (row: any, sample: Sample) => boolean) =>
    selected.every(sample => {
      const found = rows(page).filter(row => row.post?.id === `instagram:${sample.id}`)
      // 避免「整条作品丢了，因此 plays 也没了」满足缺失播放数的断言。
      return found.length === 1 && check(found[0], sample)
    })
  const noPlays = (page: any) => checkCases(page, samples.filter(s => !s.confirmed),
    row => row.post.plays === undefined)
  const confirmedPlays = (page: any, n: number) => checkCases(page,
    samples.filter(s => s.confirmed && s.plays === n), row => row.post.plays === n)
  const missingPlays = (page: any) => checkCases(page,
    samples.filter(s => s.confirmed && (s.plays === undefined || s.plays === null)),
    row => row.post.plays === undefined)
  const metadata = (page: any, route: typeof routes[number]) =>
    rows(page).length === samples.length && checkCases(page, samples, (row, sample) => {
      const creator = row.creator, post = row.post, sources = creator.discovery_sources
      return creator.platform === 'instagram' && creator.handle === sample.handle
        // 来源给的空文案存成 null（P1.t，ADR-289）
        && post.desc === (sample.desc === '' ? null : sample.desc)
        && post.likes === (typeof sample.likes === 'number' ? sample.likes : undefined)
        && Array.isArray(sources) && sources.length === 1
        && sources[0].platform === 'instagram' && sources[0].handle === sample.handle
        && sources[0].keyword === route.task.keyword && sources[0].dimension === route.task.dimension
        && sources[0].endpoint === route.endpoint
    })
  const reels = result?.pages?.reels, hashtag = result?.pages?.hashtag, tt = result?.pages?.tiktok
  const why = JSON.stringify(result)
  named('IG Reels 未确认视频的作品保留证据但不带播放数，源零与大数均不例外', noPlays(reels), why)
  criterion('D18.a')
  named('IG Reels 五种单独视频信号都保留真实零播放', confirmedPlays(reels, 0), why)
  named('IG Reels 五种单独视频信号及混合信号都保留真实正播放', confirmedPlays(reels, 765432), why)
  named('IG Reels 已确认视频仍不为缺失或null播放数补零', missingPlays(reels), why)
  criterion('D18.c')
  named('IG Reels 门控不丢作品id文案点赞与作者来源，纯图文作者仍保留', metadata(reels, routes[0]), why)
  named('IG 话题 未确认视频的作品保留证据但不带播放数，源零与大数均不例外', noPlays(hashtag), why)
  criterion('D18.b')
  named('IG 话题 五种单独视频信号都保留真实零播放', confirmedPlays(hashtag, 0), why)
  named('IG 话题 五种单独视频信号及混合信号都保留真实正播放', confirmedPlays(hashtag, 765432), why)
  named('IG 话题 已确认视频仍不为缺失或null播放数补零', missingPlays(hashtag), why)
  criterion('D18.d')
  named('IG 话题 门控不丢作品id文案点赞与作者来源，纯图文作者仍保留', metadata(hashtag, routes[1]), why)
  named('IG 搜索播放门控不改变原始条目数与两条路线的续页口径',
    reels?.raw_count === samples.length + 1 && hashtag?.raw_count === samples.length + 1
      && reels?.next_token === 'local-token' && hashtag?.next_token === undefined, why)
  const attempts = result?.attempts
  named('IG 搜索播放门控不增加请求，as_hashtag不切路且话题请求保留固定参数',
    Array.isArray(attempts) && attempts.length === 3
      && attempts[0].endpoint === IG_REELS && attempts[0].query.keyword === '#SearchEvidence'
      && attempts[1].endpoint === routes[1].endpoint && attempts[1].query.keyword === 'SearchEvidence'
      && attempts[1].query.feed_type === 'top' && attempts[1].query.pagination_token === undefined
      && attempts[2].endpoint === TT_SEARCH, why)
  named('IG 搜索播放门控不改变 TikTok 无IG媒体信号条目的真实零与正播放',
    tt?.raw_count === 2 && rows(tt).length === 2 && [0, 765432].every(plays => {
      const found = rows(tt).filter(row => row.post?.id === `tiktok:tt-${plays}`)
      return found.length === 1 && found[0].creator.platform === 'tiktok'
        && found[0].creator.handle === 'ttwriter' && found[0].post.desc === `TT evidence ${plays}`
        && found[0].post.plays === plays && found[0].post.likes === 11
    }), why)
})

// ADR-102 §9：从公开入口跑适配器、缓存命中和直接交付；全程假网络。
group('ig-homepage-mixed', [], () => {
  // 本组直接用 Node 的 --import：自检在受限环境也不依赖 tsx CLI 的 IPC socket。
  // 不给当前目录的那几跑在只归本组的空目录里起：原先缺省是 `tmp` 本身，子进程按相对路径碰得到别族放在
  // `tmp` 下的任何东西（ADR-212）
  const igCwd = join(tmp, 'ig-homepage-mixed-cwd')
  mkdirSync(igCwd, { recursive: true })
  const runIg = (label: string, args: string[], cwd = igCwd, extra: NodeJS.ProcessEnv = {}) => {
    const kidEnv = { ...env, ...extra }
    kidEnv.NODE_OPTIONS = `--import ${JSON.stringify(fixtureLoader(args[0], kidEnv, cwd))} ${kidEnv.NODE_OPTIONS ?? ''}`
    const r = spawnSync(process.execPath, args,
      { cwd, env: kidEnv, encoding: 'utf8', timeout: 20_000 })
    const ok = !r.error && r.status === 0
    if (!ok) { failed++; console.error(`  ✗ ${label}${SELFCHECK_PROCESS_MARK}：${
      r.error?.message ?? `退出码 ${r.status}`}\n${(r.stderr ?? '').split('\n').slice(-12).join('\n')}`) }
    else console.log(`  ✓ ${label}`)
    return { ok, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  }
  const source = { kind: 'public_api', provider: 'tikhub',
    endpoint: '/api/v1/instagram/v2/fetch_user_posts' }
  const at = '2026-09-15T00:00:00.000Z'
  const raw = Array.from({ length: 14 }, (_, i) => {
    const video = i % 2 === 1 || i >= 12, rank = Math.floor(i / 2) + 1
    const signal = i >= 12 ? { is_video: true } : i % 2 === 0
      ? (i === 10 ? {} : { is_video: false, media_type: i === 4 ? 8 : 1 })
      : [{ is_video: true }, { media_type: 2 }, { media_format: 'video' },
        { media_name: 'reel' }, { product_type: 'clips' }, { is_video: true }][rank - 1]
    return { id: `ig-${i}`, ...signal,
      play_count: video ? (i >= 12 ? 9_000_000 : rank === 1 ? 0 : rank * 100)
        : i % 4 === 0 ? 0 : 900_000,
      ig_play_count: i === 1 ? 123 : undefined,
      like_count: video ? rank * 10 : 1000 + rank - 1,
      comment_count: video ? rank : 20,
      taken_at: (Date.parse(at) - (i + 1) * 86_400_000) / 1000, is_pinned: false }
  })
  const adapter = join(tmp, 'ig-homepage-adapter.mjs')
  writeFileSync(adapter, `
    import { TikHub } from ${JSON.stringify(pathToFileURL(resolve('scripts/providers/tikhub.ts')).href)};
    import { startBudget } from ${JSON.stringify(pathToFileURL(resolve('scripts/lib/budget.ts')).href)};
    const raw = ${JSON.stringify(raw)}, attempts = [];
    globalThis.fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      attempts.push({ path: url.pathname, username: url.searchParams.get('username') });
      if (url.pathname !== ${JSON.stringify(source.endpoint)}) throw Error('unlisted fake endpoint');
      return new Response(JSON.stringify({ data: { data: { count: 14,
        user: { follower_count: 1000, following_count: 10 }, items: raw } } }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const costs = ${JSON.stringify(knownCosts(1_000_000, []))};
    costs.cost_ledger.scope = 'process';
    const fetched = await new TikHub('fake-key', startBudget(costs, 1_000_000, 'process'))
      .recentPosts('mixed_creator', 'instagram');
    console.log(JSON.stringify({ fetched, attempts }));
  `)
  const adapterRun = runIg('IG 主页适配器仅内存假响应', [adapter])
  if (adapterRun.ok) {
    let result: any
    try { result = JSON.parse(adapterRun.stdout) }
    catch { failed++; console.error(`  ✗ IG 主页适配器${SELFCHECK_FIXTURE_MARK}：无法读取 JSON`) }
    if (result) {
      const posts: any[] = result.fetched?.posts ?? []
      const why = JSON.stringify({ ids: posts.map(p => p.id), views: posts.map(p => p.views),
        evidence: posts.map(p => p.video_confirmed), attempts: result.attempts })
      named('IG 主页先保留本次返回前十二条作品，无旧视频补位',
        JSON.stringify(posts.map(p => p.id)) === JSON.stringify(raw.slice(0, 12).map(p => p.id)), why)
      named('IG 主页五类肯定视频信号逐条保留，其他项目未确认而非已证图文',
        JSON.stringify(posts.map(p => p.video_confirmed)) ===
          JSON.stringify(Array.from({ length: 12 }, (_, i) => i % 2 === 1)), why)
      named('IG 主页非视频假零与假大数都无播放，确认视频真实零不被备用字段覆盖',
        JSON.stringify(posts.map(p => p.views)) ===
          JSON.stringify([undefined, 0, undefined, 200, undefined, 300,
            undefined, 400, undefined, 500, undefined, 600]), why)
      named('IG 主页未确认视频作品仍交付真实赞评时间置顶',
        posts[0]?.likes === 1000 && posts[0]?.comments === 20
          && posts[0]?.published_at === '2026-09-14T00:00:00.000Z'
          && posts[0]?.is_pinned === false, why)
      named('IG 主页仅向已列出的端点发一次请求且保留账号值与来源',
        JSON.stringify(result.attempts) === JSON.stringify([{ path: source.endpoint,
          username: 'mixed_creator' }]) && result.fetched?.followers === 1000
          && result.fetched?.following === 10
          && JSON.stringify(result.fetched?.source) === JSON.stringify(source), why)
      criterion('D8.e', 'D8.f', 'D8.g')
    }
  }
  const scratch = join(tmp, 'ig-homepage-delivery')
  mkdirSync(scratch, { recursive: true })
  const guard = join(scratch, 'deny.mjs')
  writeFileSync(guard, `
    import fs, { appendFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const log = process.env.IG_HOMEPAGE_ATTEMPTS_LOG;
    const record = (kind, input) => appendFileSync(log, JSON.stringify({kind,input:String(input)})+'\\n');
    const protect = input => { if (!/^(?:\\.env)(?:\\.|$)/.test(String(input).split(/[\\\\/]/).pop())) return;
      record('env-read', input); throw Error('forbidden .env read'); };
    for (const name of ['readFileSync','openSync','createReadStream','statSync','accessSync',
      'existsSync','readFile','open','stat','access']) {
      const prior = fs[name].bind(fs);
      fs[name] = (input,...rest) => { protect(input); return prior(input,...rest); };
    }
    for (const name of ['readFile','open','stat','access']) {
      const prior = fs.promises[name].bind(fs.promises);
      fs.promises[name] = (input,...rest) => { protect(input); return prior(input,...rest); };
    }
    if (process.loadEnvFile) process.loadEnvFile = input => {
      protect(input ?? '.env'); throw Error('forbidden env load'); };
    syncBuiltinESMExports();
    globalThis.fetch = async (...args) => {
      record('fetch', args[0]?.url ?? args[0]); throw Error('forbidden fetch'); };
    console.error('[ig-homepage-guard] installed');
  `)
  const guardedEnv = (log: string) => ({ NODE_OPTIONS: `--import ${JSON.stringify(pathToFileURL(guard).href)}`,
    IG_HOMEPAGE_ATTEMPTS_LOG: log, TIKHUB_API_KEY: '' })
  const events = (log: string): {kind: string; input: string}[] => existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s)) : []
  const probe = join(scratch, 'probe.mjs'), probeLog = join(scratch, 'probe.jsonl')
  writeFileSync(probe, `import { readFileSync } from 'node:fs';
    try { await fetch('data:text/plain,probe') } catch {}
    try { readFileSync('.env') } catch {}`)
  const probeRun = runIg('IG 主页零网络保护探针', [probe], scratch, guardedEnv(probeLog))
  named('IG 主页保护器确实拦截 fetch 与 .env 读取', probeRun.ok
    && JSON.stringify(events(probeLog).map(e => e.kind)) === JSON.stringify(['fetch','env-read']),
  JSON.stringify(events(probeLog)))
  const oldBasis = 'up to 12 latest short-form profile posts; '
    + 'pinned included for recency and excluded from aggregates'
  const oldPosts = Array.from({ length: 6 }, (_, i) => ({ id: `old-reel-${i}`,
    views: 100 + i * 100, likes: 10 + i, comments: 1,
    published_at: new Date(Date.parse(at) - (i + 1) * 86_400_000).toISOString(),
    is_pinned: false }))
  const measuredField = (value: unknown) => ({ status: 'measured', value, source,
    observed_at: at, sample_size: 6, basis: 'old saved metric' })
  const oldMetrics = {
    median_views: measuredField(350), median_engagements: measuredField(13.5),
    engagement_rate_followers: measuredField(0.0135), engagement_rate_views: measuredField(0.04),
    view_rate: measuredField(0.35), following_ratio: measuredField(0.01),
    reach_consistency: measuredField(0.64), median_post_gap_days: measuredField(1),
    latest_post_at: measuredField('2026-09-14T00:00:00.000Z'),
    days_since_last_post: measuredField(1), activity_status: measuredField('active'),
    audience_quality_risk: { status: 'unavailable', reason: 'insufficient_peer_group',
      source, observed_at: at, sample_size: 6 },
  }
  const make = (kind: string, mode: string) => {
    const cwd = join(scratch, `${kind}-${mode}`), dir = join(cwd, 'task')
    const handle = `ig_${kind}_${mode}`
    mkdirSync(dir, { recursive: true }); mkdirSync(join(cwd, 'memory'), { recursive: true })
    const task = { product: 'test', market: 'US', target_count: 1, budget_usd: 1,
      tasks: [{ keyword: 'journaling', dimension: 'category', platform: 'instagram' }],
      done: [0], offsets: { 0: 6 }, pages: { 0: 1 }, answered: { 0: 1 }, found: { 0: 1 },
      requests: 0, memory_status: 'ok', created_at: at, updated_at: at }
    const creator = { platform: 'instagram', handle, nickname: handle, followers: 1000,
      following: 10, post_count: 30, bio: 'Journaling', bio_links: [], verified: false,
      profile_url: `https://www.instagram.com/${handle}/`, source_keyword: 'journaling',
      source_dimension: 'category', source_tasks: [0], fit: '✅', fit_reason: 'fixture',
      score: 60, outreach_draft: 'Hello' }
    const basis = kind === 'legacy' ? oldBasis : kind === 'new'
      ? 'provider returned first 12 profile posts' : 'media type was not recorded'
    const sample = { status: 'measured', value: kind === 'new'
      ? oldPosts.map(p => ({ ...p, video_confirmed: true })) : oldPosts,
      source, observed_at: at, sample_size: 6, basis,
      ...(kind === 'new' ? { media_scope: 'provider_returned_first12' } : {}) }
    const assessment = { platform: 'instagram', handle, followers: 1000, following: 10,
      sample, metrics: oldMetrics, collaboration_quote: { status: 'measured',
        source: { kind: 'manual', provider: 'operator' }, observed_at: at,
        sample_size: 1, basis: 'creator Reel quote', value: { amount: 770, currency: 'USD',
          platform: 'instagram', format: 'instagram_reel', quantity: 1,
          source: 'creator_quote', observed_at: at } } }
    for (const [file, content] of Object.entries({ 'task.json': task,
      'creators.raw.json': [creator], 'creators.json': [creator],
      'enrichment.json': { version: 1, updated_at: at,
        accounts: { [`instagram:${handle}`]: assessment } } }))
      writeFileSync(join(dir, file), JSON.stringify(content, null, 2) + '\n')
    return { cwd, dir, handle, log: join(cwd, 'attempts.jsonl'), ids: oldPosts.map(p => p.id) }
  }
  const csvRows = (content: string): string[][] => {
    const rows: string[][] = [], row: string[] = []; let cell = '', quoted = false
    const add = () => { row.push(cell); cell = '' }
    for (let i = 0; i < content.length; i++) {
      const c = content[i]
      if (quoted) { if (c === '"' && content[i + 1] === '"') { cell += '"'; i++ }
        else if (c === '"') quoted = false; else cell += c }
      else if (c === '"') quoted = true
      else if (c === ',') add()
      else if (c === '\n') { add(); rows.push([...row]); row.length = 0 }
      else if (c !== '\r') cell += c
    }
    if (quoted) throw Error('unclosed CSV quote')
    if (cell || row.length) { add(); rows.push([...row]) }
    return rows
  }
  const card = (html: string, handle: string) => {
    const marker = html.indexOf(`@${handle}`)
    if (marker < 0) return ''
    const starts = [...html.slice(0, marker).matchAll(/<div\b[^>]*\bclass=(['"])[^'"]*\bcard\b[^'"]*\1[^>]*>/gi)]
    const start = starts.at(-1)?.index
    if (start === undefined) return ''
    const tags = /<\/?div\b[^>]*>/gi; tags.lastIndex = start
    let depth = 0, match: RegExpExecArray | null
    while ((match = tags.exec(html))) { depth += /^<\/div/i.test(match[0]) ? -1 : 1
      if (depth === 0) return html.slice(start, tags.lastIndex) }
    return ''
  }
  const scopeShown = (kind: string, content: string) => kind === 'legacy'
    ? /历史.{0,12}(?:仅视频|Reel)|short.form|video.only|historical.{0,100}video/i.test(content)
    : kind === 'unknown' ? /范围未知|媒体范围未知|media.{0,15}unknown/i.test(content)
      : /本次端点返回.{0,15}12|(?:first|up to).{0,20}12.{0,80}(?:returned|provider)|(?:returned|provider).{0,80}(?:first|up to).{0,20}12/i.test(content)
  const noFullClaim = (s: string) => !/all (?:profile )?(?:posts|media)|所有作品/i.test(s)
  for (const kind of ['new', 'legacy', 'unknown']) {
    const cached = make(kind, 'cache'), direct = make(kind, 'direct')
    const e = runIg(`IG ${kind} 缓存重算子进程`, [S('enrich.ts'), '--dir', cached.dir],
      cached.cwd, guardedEnv(cached.log))
    if (!e.ok) continue
    const saved = JSON.parse(readFileSync(join(cached.dir, 'enrichment.json'), 'utf8'))
      .accounts[`instagram:${cached.handle}`]
    const task = JSON.parse(readFileSync(join(cached.dir, 'task.json'), 'utf8'))
    let summary: any
    try { summary = JSON.parse(e.stdout) } catch { summary = undefined }
    named(`IG ${kind} 缓存命中零请求且不补造作品`,
      events(cached.log).length === 0 && summary?.newly_queried === 0 && task.requests === 0
      && JSON.stringify(saved?.sample?.value?.map((p: any) => p.id)) === JSON.stringify(cached.ids),
      JSON.stringify({ events: events(cached.log), summary }))
    named(`IG ${kind} 缓存保持来源与时间并标明媒体范围`,
      saved?.sample?.observed_at === at && JSON.stringify(saved?.sample?.source) === JSON.stringify(source)
      && saved?.sample?.media_scope === (kind === 'new' ? 'provider_returned_first12'
        : kind === 'legacy' ? 'legacy_video_filtered_first12' : 'unknown')
      && noFullClaim(saved?.sample?.basis ?? ''), JSON.stringify(saved?.sample))
    if (kind === 'legacy') named('IG 旧缓存重算不得改写采样时间和来源',
      saved?.sample?.observed_at === at && JSON.stringify(saved?.sample?.source) === JSON.stringify(source),
      JSON.stringify(saved?.sample))
    named(`IG ${kind} 缓存绩效与活跃资格不越过样本范围`,
      (kind === 'unknown' ? saved?.metrics?.median_views?.status === 'unavailable'
        : saved?.metrics?.median_views?.status === 'measured')
      && (kind === 'new' ? saved?.metrics?.activity_status?.status === 'measured'
        : saved?.metrics?.activity_status?.status === 'unavailable'),
      JSON.stringify({ views: saved?.metrics?.median_views, activity: saved?.metrics?.activity_status }))
    const before = readFileSync(join(direct.dir, 'enrichment.json'))
    const r = runIg(`IG ${kind} 旧 enrichment 直接 render`,
      [S('render.ts'), '--dir', direct.dir], direct.cwd, guardedEnv(direct.log))
    if (!r.ok) continue
    named(`IG ${kind} 直接 render 不请求也不改旧 enrichment`,
      events(direct.log).length === 0
      && before.equals(readFileSync(join(direct.dir, 'enrichment.json'))),
      JSON.stringify(events(direct.log)))
    const delivered = JSON.parse(readFileSync(join(direct.dir, 'creators.json'), 'utf8'))[0]
    const account = delivered?.account_assessment
    const basis = account?.sample?.basis ?? ''
    const jsonScopeOk = account?.sample?.media_scope === (kind === 'new' ? 'provider_returned_first12'
        : kind === 'legacy' ? 'legacy_video_filtered_first12' : 'unknown')
      && scopeShown(kind, basis) && noFullClaim(basis)
      && (kind !== 'unknown' || (account?.metrics?.median_views?.status === 'unavailable'
        && account?.quote_efficiency?.implied_ecpm?.status === 'unavailable'
        && account?.quote_efficiency?.implied_ecpe?.status === 'unavailable'))
    const jsonWhy = JSON.stringify({ sample: account?.sample, views: account?.metrics?.median_views,
      quote: account?.quote_efficiency })
    if (kind === 'unknown') named('IG unknown JSON 摘要显示真实范围与状态', jsonScopeOk, jsonWhy)
    else named(`IG ${kind} JSON 摘要显示真实范围与状态`, jsonScopeOk, jsonWhy)
    const table = csvRows(readFileSync(join(direct.dir, 'kol.csv'), 'utf8'))
    const handleIndex = table[0]?.indexOf('handle') ?? -1
    const rows = table.slice(1).filter(row => row[handleIndex] === direct.handle)
    const scopeIndex = table[0]?.indexOf('metrics_sample_scope') ?? -1
    named(`IG ${kind} CSV 单行显示对应账号的媒体范围`,
      rows.length === 1 && scopeIndex >= 0 && scopeShown(kind, rows[0][scopeIndex] ?? '')
      && noFullClaim(rows[0][scopeIndex] ?? ''), JSON.stringify(rows))
    const html = readFileSync(join(direct.dir, 'report.html'), 'utf8')
    const accountCard = card(html, direct.handle)
    const cardText = accountCard.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')
    const scopeText = /<div class="scope">([\s\S]*?)<\/div>/.exec(accountCard)?.[1]
      ?.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') ?? ''
    named(`IG ${kind} HTML 账号卡片显示媒体范围`,
      cardText.includes(direct.handle) && scopeShown(kind, scopeText) && noFullClaim(scopeText),
      JSON.stringify({ scope: scopeText, card: cardText.slice(0, 400) }))
    if (kind === 'legacy') named('IG 历史样本 CSV 与 HTML 都显示仅视频范围',
      rows.length === 1 && scopeIndex >= 0 && scopeShown(kind, rows[0][scopeIndex] ?? '')
        && cardText.includes(direct.handle) && scopeShown(kind, scopeText) && noFullClaim(scopeText),
      JSON.stringify({ csv: rows[0]?.[scopeIndex], scope: scopeText }))
  }
  criterion('D8.o', 'D8.p', 'D8.q', 'D8.r', 'D8.s', 'D10.g', 'U7.e', 'U7.f', 'U7.g')
})
// Independent real-entry contract fixture moved mechanically to selfcheck.
group('mutation-maintenance-entry', [], () => {
  const entryRequire = entrySelfcheckCreateRequire(import.meta.url);
  const { mkdtempSync: entryTemp, mkdirSync: entryMkdir, writeFileSync: entryWrite, readFileSync: entryRead, existsSync: entryExists, rmSync: entryRemove } = entryRequire('node:fs') as typeof import('node:fs');
  const { join: entryJoin } = entryRequire('node:path') as typeof import('node:path');
  const { tmpdir: entryTmpdir } = entryRequire('node:os') as typeof import('node:os');
  const { fileURLToPath: entryUrlPath } = entryRequire('node:url') as typeof import('node:url');
  const entrySpawn = spawnSync;
  const entryTsx = tsxCommand;
  const entryEnvironment = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...extra };
    for (const key of Object.keys(extra)) if (extra[key] === undefined) delete childEnv[key];
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR']) delete childEnv[key];
    return childEnv;
  };
  const entryRoot = entryTemp(entryJoin(entryTmpdir(), 'kol-maintenance-entry-'));
  const entryPath = entryUrlPath(new URL('./mutate.ts', import.meta.url));
  const entryMutation = { id: 'M-X-a', req: 'X1.a', why: '已确认的安全值不得被删除', file: 'scripts/lib/fixture.ts', find: 'keep', replace: 'gone' };
  const entryReason = { reason: 'This fixture must observe every verifier group.', recheck_when: 'When its complete behavior is selectable.' };
  const entryVerifier = `
import { appendFileSync, readFileSync } from 'node:fs';
const GROUPS: readonly { id: string; needs: readonly string[] }[] = [{ id: 'a', needs: [] }, { id: 'b', needs: [] }];
const value = () => readFileSync('scripts/lib/fixture.ts', 'utf8').trim();
let failed = 0;
function eq(label: string, actual: unknown, expected: unknown) {
  if (actual === expected) console.log('✓ ' + label);
  else { failed++; console.log('✗ ' + label); process.exitCode = 1; }
}
async function group(id: string, run: () => void) {
  appendFileSync(process.env.KOL_MAINTENANCE_ENTRY_MARKER!, id + ':' + value() + '\\n');
  run();
}
await group('a', () => { eq('夹具第一组保留已确认值', value(), 'keep'); });
await group('b', () => { eq('夹具第二组保留已确认值', value(), 'keep'); });
console.log(failed ? '\\n' + failed + ' 个失败\\n' : '\\n全部通过（执行 2 条断言；覆盖 0 条需求）\\n');
`;
  const entryGit = (cwd: string, ...args: string[]) => {
    const result = fixtureGit(args, { cwd });
    if (result.status !== 0) throw new Error('[fixture-error] Entry Git fixture failed: ' + String(result.stderr));
    return result.stdout.trim();
  };
  const entryCatalog = (cwd: string, mutations: readonly unknown[]) => entryWrite(entryJoin(cwd, 'scripts/check/mutations.json'), JSON.stringify({ mutations, exemptions: [] }));
  const entryCommit = (cwd: string, message: string) => { entryGit(cwd, 'add', '.'); entryGit(cwd, 'commit', '--quiet', '-m', message); return entryGit(cwd, 'rev-parse', 'HEAD'); };
  const entryRun = (cwd: string, base: string, script = entryPath, extraEnv: Record<string, string | undefined> = {}) => {
    const [exe, args] = entryTsx(script === entryPath ? [script, '--jobs=1'] : [script]);
    const env = entryEnvironment({ MUTATE_BASE_SHA: base, MUTATE_JOBS: '1', KOL_MAINTENANCE_ENTRY_MARKER: entryJoin(cwd, 'verifier.marker'), NODE_COMPILE_CACHE: entryJoin(entryRoot, 'compile-cache'), ...extraEnv });
    return entrySpawn(exe, args, { cwd, encoding: 'utf8', timeout: 45000, maxBuffer: 1024 * 1024, env });
  };
  const entrySetup = (name: string, missingCatalog = false) => {
    const cwd = entryJoin(entryRoot, name);
    for (const dir of ['scripts/check', 'scripts/lib', 'docs']) entryMkdir(entryJoin(cwd, dir), { recursive: true });
    entryWrite(entryJoin(cwd, 'package.json'), '{"type":"module"}');
    entryWrite(entryJoin(cwd, '.gitignore'), '.check-cache/\nverifier.marker\n');
    entryWrite(entryJoin(cwd, 'scripts/test.ts'), entryVerifier);
    entryWrite(entryJoin(cwd, 'scripts/lib/fixture.ts'), 'keep\n');
    entryWrite(entryJoin(cwd, 'docs/requirements.json'), JSON.stringify({ requirements: [{ id: 'X1', accept: [{ id: 'X1.a' }] }] }));
    entryWrite(entryJoin(cwd, 'docs/ARCHITECTURE.md'), ORDER_TABLE_STUB);
    if (!missingCatalog) entryCatalog(cwd, []);
    entryGit(cwd, 'init', '--quiet', '-b', 'main'); entryGit(cwd, 'config', 'user.name', 'Entry fixture'); entryGit(cwd, 'config', 'user.email', 'entry@example.invalid');
    const base = entryCommit(cwd, 'trusted baseline');
    const normal = entryRun(cwd, base, entryJoin(cwd, 'scripts/test.ts'));
    if (normal.status !== 0 || !entryExists(entryJoin(cwd, 'verifier.marker'))) throw new Error('[fixture-error] Entry normal verifier fixture failed: ' + normal.stdout + normal.stderr);
    const normalCalls = entryRead(entryJoin(cwd, 'verifier.marker'), 'utf8').split('\n').filter(Boolean);
    entryRemove(entryJoin(cwd, 'verifier.marker'));
    return { cwd, base, normalCalls, marker: entryJoin(cwd, 'verifier.marker'), target: entryJoin(cwd, 'scripts/lib/fixture.ts') };
  };
  const entryRefusal = (label: string, result: ReturnType<typeof entryRun>) => {
    named(label + '退出1', (result.status) === (1), '实际值必须与既定期望完全相同');
    named(label + '明确维护拒绝原因', /维护比较|维护基线/.test(String(result.stdout) + String(result.stderr)), '公开合同要求该条件成立');
  };
  try {
    const fixture = entrySetup('complete');
    named('维护入口-正常验证者执行全部组', (JSON.stringify(fixture.normalCalls)) === (JSON.stringify(['a:keep', 'b:keep'])), '实际值必须与既定期望完全相同');
    entryCatalog(fixture.cwd, [entryMutation]); entryCommit(fixture.cwd, 'added full without explanation');
    entryRefusal('维护入口-新增全量无解释', entryRun(fixture.cwd, fixture.base));
    named('维护入口-拒绝前没有启动正常验证者', !entryExists(fixture.marker), '公开合同要求该条件成立');
    named('维护入口-拒绝前没有改写目标', (entryRead(fixture.target, 'utf8')) === ('keep\n'), '实际值必须与既定期望完全相同');
    entryCatalog(fixture.cwd, [{ ...entryMutation, full_run: entryReason }]);
    const head = entryCommit(fixture.cwd, 'explained full');
    entryMkdir(entryJoin(fixture.cwd, '.check-cache'), { recursive: true });
    const claimPath = entryJoin(fixture.cwd, '.check-cache/test-claims.json');
    const claimSentinel = '{"sentinel":"preexisting claims"}\n'; entryWrite(claimPath, claimSentinel);
    const accepted = entryRun(fixture.cwd, fixture.base);
    named('维护入口-合法解释真实施变通过', (accepted.status) === (0), '实际值必须与既定期望完全相同');
    // 报告正文由入口交给规则模块拼、再逐行打（ADR-120「报告按新增、删除、改配置分组」）：这里只核入口把基线、现状和
    // 全跑解释按对的方向接进去 —— 两侧传反时这条变异会落进「删除」、前后路由颠倒。期望手写。
    named('维护入口-报告按新增删除改配置分段且方向与解释接对', String(accepted.stdout).includes([
      '  新增 1 条，删除 0 条，改配置 0 条；其中路由/正文 1 条（新增全跑 1，选跑退回全跑 0，旧全跑正文改变 0），执行配置 0 条；验证者布局 1 份',
      '  新增（完整清单，1 条）：',
      '    M-X-a 新增全跑：不存在 → test 全跑（执行 a,b）',
      '      全跑原因：This fixture must observe every verifier group.；重评条件：When its complete behavior is selectable.',
      '  删除（完整清单，0 条）：', '    无', '  改配置（完整清单，0 条）：', '    无',
      // 基线目录还是空的，那时没有任何验证者布局可比，所以布局那一行的改前是 undefined。
      '  test 分组依赖/顺序变化：undefined → [{"id":"a","needs":[]},{"id":"b","needs":[]}]',
    ].join('\n') + '\n'), '维护报告正文与手写期望不同：' + JSON.stringify(String(accepted.stdout).slice(0, 900)));
    const observed = entryExists(fixture.marker) ? entryRead(fixture.marker, 'utf8').split('\n').filter(Boolean) : [];
    named('维护入口-施变仅按顺序执行全部目标组', (JSON.stringify(observed)) === (JSON.stringify(['a:gone', 'b:gone'])), '实际值必须与既定期望完全相同');
    named('维护入口-施变后恢复目标', (entryRead(fixture.target, 'utf8')) === ('keep\n'), '实际值必须与既定期望完全相同');
    named('维护入口-全量施变保护已有认领', (entryRead(claimPath, 'utf8')) === (claimSentinel), '实际值必须与既定期望完全相同');
// Insert inside the existing entry group's try block after its successful full mutation run.
{
  const { realpathSync: entryGitRealpath } = entryRequire('node:fs') as typeof import('node:fs');
  const entryGitExpectedRoot = entryGitRealpath(fixture.cwd);
  const entryGitLocationKeys = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR'] as const;
  const entryGitOriginalEnvironment = new Map(entryGitLocationKeys.map(key => [key, process.env[key]] as const));
  try {
    for (const key of entryGitLocationKeys) process.env[key] = entryJoin(entryRoot, 'nonexistent-isolation-' + key);
    const entryGitObserved = (() => { try { return entryGit(fixture.cwd, 'rev-parse', '--show-toplevel'); } catch (error) { return { kind: 'command-error', errorType: error instanceof Error ? error.name : typeof error }; } })();
    named('维护入口-Git子进程隔离继承定位变量', typeof entryGitObserved === 'string' && (() => { try { return entryGitRealpath(entryGitObserved) === entryGitExpectedRoot; } catch { return false; } })(), '期望夹具根路径；实际观察：' + JSON.stringify(entryGitObserved));
    entryRemove(fixture.marker, { force: true });
    const entryIsolatedRun = (() => { try { return entryRun(fixture.cwd, fixture.base); } catch (error) { return { status: null, errorType: error instanceof Error ? error.name : typeof error }; } })();
    named('维护入口-施变子进程隔离继承定位变量', entryIsolatedRun.status === 0, '期望退出0；实际退出：' + String(entryIsolatedRun.status));
    const entryIsolatedCalls = entryExists(fixture.marker) ? entryRead(fixture.marker, 'utf8') : '未执行';
    named('维护入口-环境污染下仍完整执行全部组', entryIsolatedCalls === 'a:gone\nb:gone\n', '必须新执行且仅按顺序执行两个施变组');
    named('维护入口-环境污染下施变后恢复目标', entryRead(fixture.target, 'utf8') === 'keep\n', '目标须恢复为原先已确认值');
  } finally {
    for (const key of entryGitLocationKeys) {
      const original = entryGitOriginalEnvironment.get(key);
      if (original === undefined) delete process.env[key]; else process.env[key] = original;
    }
  }
  named('维护入口-六个定位变量原样恢复', entryGitLocationKeys.every(key => process.env[key] === entryGitOriginalEnvironment.get(key)), '六个环境变量的值与缺席状态均须原样恢复');
}

    const eventPath = entryJoin(entryRoot, 'github-event.json');
    for (const [name, payload] of [['pull_request', { pull_request: { base: { sha: fixture.base } } }], ['push', { before: fixture.base }]] as const) {
      entryWrite(eventPath, JSON.stringify(payload)); entryRemove(fixture.marker, { force: true });
      const eventRun = entryRun(fixture.cwd, fixture.base, entryPath, { GITHUB_ACTIONS: 'true', MUTATE_BASE_SHA: undefined, GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: eventPath });
      named('维护入口-事件真实通过 ' + name, (eventRun.status) === (0), '实际值必须与既定期望完全相同');
      named('维护入口-事件确实完整施变 ' + name, (entryExists(fixture.marker) ? entryRead(fixture.marker, 'utf8') : '未执行') === ('a:gone\nb:gone\n'), '实际值必须与既定期望完全相同');
      named('维护入口-事件施变恢复目标 ' + name, (entryRead(fixture.target, 'utf8')) === ('keep\n'), '实际值必须与既定期望完全相同');
    }
    for (const [kind, contents, path, explicitBase] of [['缺路径', '{}', undefined, undefined], ['坏JSON', '{', eventPath, undefined], ['错事件字段', JSON.stringify({ before: fixture.base }), eventPath, undefined], ['显式空串优先', JSON.stringify({ pull_request: { base: { sha: fixture.base } } }), eventPath, '']] as const) {
      entryWrite(eventPath, contents); entryWrite(fixture.marker, 'sentinel\n');
      entryRefusal('维护入口-事件拒绝 ' + kind, entryRun(fixture.cwd, fixture.base, entryPath, { GITHUB_ACTIONS: 'true', MUTATE_BASE_SHA: explicitBase, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: path }));
      named('维护入口-事件拒绝零验证者执行 ' + kind, (entryRead(fixture.marker, 'utf8')) === ('sentinel\n'), '实际值必须与既定期望完全相同');
      named('维护入口-事件拒绝未施变 ' + kind, (entryRead(fixture.target, 'utf8')) === ('keep\n'), '实际值必须与既定期望完全相同');
    }
    // 标签写固定的名字，不拼玩具仓库这一跑的提交号：同一配置两次正常基线的打印要逐字相同（ADR-145 第一节「限定」第 3 条）
    for (const [name, base] of [['等于HEAD', head], ['invalid-base', 'invalid-base']]) {
      entryWrite(fixture.marker, 'sentinel\n');
      entryRefusal('维护入口-显式基线拒绝 ' + name, entryRun(fixture.cwd, base));
      named('维护入口-坏基线未新增验证者执行 ' + name, (entryRead(fixture.marker, 'utf8')) === ('sentinel\n'), '实际值必须与既定期望完全相同');
    }
    const missing = entrySetup('missing-baseline-catalog', true);
    entryCatalog(missing.cwd, [{ ...entryMutation, full_run: entryReason }]); entryCommit(missing.cwd, 'current catalog exists');
    entryRefusal('维护入口-基线目录缺失', entryRun(missing.cwd, missing.base));
    named('维护入口-基线目录缺失不能当空目录启动', !entryExists(missing.marker), '公开合同要求该条件成立');
  } finally { entryRemove(entryRoot, { recursive: true, force: true }); }
});

// Independent raw-byte restoration entry cases, mechanically integrated without changing expectations.
group('claims-restoration-entry', [], () => {
  const fixtureRequire = createRequire(import.meta.url);
  const { realpathSync, statSync, symlinkSync } = fixtureRequire('node:fs') as typeof import('node:fs');
  const { createHash } = fixtureRequire('node:crypto') as typeof import('node:crypto');
  type RestoreFixture = { repo: string; trace: string; preload: string; base: string; head: string };
  const sourceRoot = realpathSync(process.cwd()), homes: string[] = [];
  const fixtureEnv = (): NodeJS.ProcessEnv => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR']) delete childEnv[key];
    return childEnv;
  };
  const prepareRestoreFixture = (): RestoreFixture => {
    const home = mkdtempSync(join(tmpdir(), 'kol-claims-restoration-entry-'));
    homes.push(home); // Register ownership before any copying or subprocess can fail.
    const repo = join(home, 'repo');
    // Production modules remain opaque fixture inputs; expectations are frozen separately.
    for (const entry of ['scripts', 'docs', 'process', 'package.json', 'package-lock.json', '.gitignore'])
      cpSync(join(sourceRoot, entry), join(repo, entry), { recursive: true });
    symlinkSync(join(sourceRoot, 'node_modules'), join(repo, 'node_modules'), 'dir');
    writeFileSync(join(repo, 'docs/requirements.json'), JSON.stringify({ requirements: [] }) + '\n');
    // 真的 docs/ 里那张表点名的变异，玩具目录里一条也没有：换成最小的那份（ADR-148 第十四节第 2 条）
    writeFileSync(join(repo, 'docs/ARCHITECTURE.md'), ORDER_TABLE_STUB);
    fixtureGitOrThrow(['init', '-q'], { cwd: repo });
    const trace = join(home, 'trace.jsonl'), preload = join(home, 'preload.cjs');
    writeFileSync(trace, ''); writeFileSync(preload, '');
    return { repo, trace, preload, base: '', head: '' };
  };
  const ownedProcessObserver = String.raw`
;(() => {
  const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path');
  const { syncBuiltinESMExports } = require('node:module');
  const append = fs.appendFileSync, trace = process.env.KOL_CLI_TRACE;
  const note = row => append(trace, JSON.stringify({ pid: process.pid, ...row }) + '\n');
  let entry = ''; try { entry = fs.realpathSync(path.resolve(process.argv[1] || '.')); } catch {}
  note({ kind: 'owned-node', ppid: process.ppid, cwd: fs.realpathSync(process.cwd()), entry,
    command: [process.execPath, ...process.execArgv, ...process.argv.slice(1)] });
  process.on('exit', code => note({ kind: 'owned-exit', code }));
  process.on('uncaughtExceptionMonitor', () => note({ kind: 'owned-uncaught' }));
  for (const name of ['spawn', 'fork', 'execFile']) {
    const original = cp[name];
    cp[name] = function(...args) {
      const child = original.apply(this, args);
      if (child && Number.isInteger(child.pid)) {
        const childPid = child.pid;
        note({ kind: 'owned-child', childPid, api: name });
        child.once('spawn', () => note({ kind: 'owned-spawn', childPid, api: name }));
        child.once('exit', (code, signal) => note({ kind: 'owned-child-exit', childPid, code, signal }));
      }
      return child;
    };
  }
  syncBuiltinESMExports();
})();
`;
  type OwnedEvent = { kind: string; pid?: number; ppid?: number; childPid?: number; cwd?: string;
    entry?: string; command?: string[]; code?: number; signal?: string; [key: string]: unknown };
  function descendsFrom(events: OwnedEvent[], pid: number, ancestor: number) {
    const parents = new Map<number, number>();
    for (const row of events) {
      if (row.kind === 'owned-node' && Number.isInteger(row.pid) && Number.isInteger(row.ppid)) parents.set(row.pid!, row.ppid!);
      if (row.kind === 'owned-child' && Number.isInteger(row.pid) && Number.isInteger(row.childPid)) parents.set(row.childPid!, row.pid!);
    }
    const visited = new Set<number>();
    while (parents.has(pid) && !visited.has(pid)) {
      visited.add(pid); pid = parents.get(pid)!; if (pid === ancestor) return true;
    }
    return false;
  }
  function ended(pid: number) {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  }
  type Ending = 'normal' | 'interrupted';
  type Case = { id: string; before: string | null; action: 'unchanged' | 'delete' | 'replace'; replacement?: string };
  const original = '{"fixture":"only","n":1}\n', target = 'scripts/claim-restore-value.ts';
  const scalar = 'export const restoreValue = 7;\n';
  const cases: Case[] = [
    { id: '相同原字节', before: original, action: 'unchanged' },
    { id: '原件被删除', before: original, action: 'delete' },
    { id: '同长度改写', before: original, action: 'replace', replacement: '{"fixture":"only","n":2}\n' },
    { id: '同语义不同字节', before: original, action: 'replace', replacement: '{\n  "n": 1,\n  "fixture": "only"\n}\n' },
    { id: '空原件被改写', before: '', action: 'replace', replacement: 'fixture-created-content\n' },
    { id: '原本缺席后出现', before: null, action: 'replace', replacement: original },
    { id: '两头均缺席', before: null, action: 'unchanged' },
  ];
  const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  function snapshot(file: string) {
    if (!existsSync(file)) return { exists: false as const };
    const value = statSync(file, { bigint: true });
    return { exists: true as const, hex: readFileSync(file).toString('hex'), dev: String(value.dev), ino: String(value.ino),
      nlink: String(value.nlink), mode: String(value.mode), uid: String(value.uid), gid: String(value.gid), size: String(value.size),
      mtimeNs: String(value.mtimeNs), ctimeNs: String(value.ctimeNs), birthtimeNs: String(value.birthtimeNs) };
  }
  function trace(file: string): OwnedEvent[] { return lines(traceText(file)); }
  function traceText(file: string): string {
    try { return readFileSync(file, 'utf8'); } catch { return fault('owned claim restoration trace unavailable or malformed'); }
  }
  // 只认写完的整行：别的进程正往轨迹里追加时，读到的最后一截可能还没写完，那一截不算坏（ADR-155）；
  // 进程都结束了它还在，才算坏，由 `call` 判
  function lines(text: string): OwnedEvent[] {
    try { return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch { return fault('owned claim restoration trace unavailable or malformed'); }
  }
  function fault(reason: string): never { throw new Error('[fixture-error] ' + reason); }
  /** ADR123 / ARCHITECTURE raw-byte boundary fixture. Its prefilled
   * bytes are synthetic fixture data, NOT a fresh complete npm-test claim.
   * One owned repository is reused; each case runs one tiny normal verifier and
   * one owned mutation. Seven byte cases use normal exit; owned interruption
   * covers keep, restore (empty original) and remove without repeating all seven. No production body, old test, mutation body or result supplied expected.
   * This group owns home/repo cleanup after auditing its PID/resource ledger.
   * Product isolation directories must already be gone, and all observed owned
   * PIDs must already have ended. An unreadable ledger or live process retains
   * the owned home and reports a fixture failure. This proves final cleanup, not
   * the ordering of every interruption step; existing ordering guards remain.
   * Metadata excludes atime: fixture/entry reads can update access time without
   * writing content; inode/mode/mtime/ctime/birthtime and other write metadata are
   * preserved when bytes are unchanged. No elapsed-time or cost assertion here.
   */
  const fileObserver = String.raw`
;(() => {
  const fs = require('node:fs'), path = require('node:path'), { fileURLToPath } = require('node:url');
  const { syncBuiltinESMExports } = require('node:module');
  const append = fs.appendFileSync, watch = process.env.KOL_RESTORE_WATCH, trace = process.env.KOL_CLI_TRACE;
  const cwd = fs.realpathSync(process.cwd()), descriptors = new Map();
  const note = row => append(trace, JSON.stringify({ pid: process.pid, ...row }) + '\n');
  function location(value) {
    if (typeof value === 'number') return descriptors.get(value);
    if (value instanceof URL) value = fileURLToPath(value);
    if (Buffer.isBuffer(value)) value = value.toString('utf8');
    if (typeof value !== 'string') return;
    let absolute = path.resolve(cwd, value), parent = path.dirname(absolute), tail = [path.basename(absolute)];
    while (!fs.existsSync(parent)) { const next = path.dirname(parent); if (next === parent) return absolute;
      tail.unshift(path.basename(parent)); parent = next; }
    try { return path.join(fs.realpathSync(parent), ...tail); } catch { return absolute; }
  }
  function completed(api, paths, tree = false) {
    if (paths.some(file => file === watch || tree && watch.startsWith(file + path.sep)))
      note({ kind: 'claim-operation', api, paths });
  }
  for (const [base, indexes, tree] of [
    ['writeFile',[0],false],['appendFile',[0],false],['truncate',[0],false],['unlink',[0],false],
    ['rm',[0],true],['rmdir',[0],true],['rename',[0,1],true],['copyFile',[1],false],['cp',[1],true],
    ['link',[1],false],['symlink',[1],false],['chmod',[0],false],['chown',[0],false],['utimes',[0],false],
    ['lchown',[0],false],['lutimes',[0],false],['write',[0],false],['writev',[0],false],['ftruncate',[0],false],
    ['fchmod',[0],false],['fchown',[0],false],['futimes',[0],false],
  ]) for (const owner of [fs, fs.promises]) for (const name of owner === fs ? [base, base + 'Sync'] : [base]) {
    const original = owner[name]; if (typeof original !== 'function') continue;
    owner[name] = function(...args) {
      const paths = indexes.map(index => location(args[index])).filter(Boolean), api = (owner === fs ? 'fs.' : 'fs.promises.') + name;
      if (owner === fs && !name.endsWith('Sync') && typeof args.at(-1) === 'function') {
        const callback = args.at(-1); args[args.length - 1] = function(error, ...rest) {
          if (!error) completed(api, paths, tree); return callback.call(this, error, ...rest);
        };
      }
      const result = original.apply(this, args);
      if (owner === fs.promises) return result.then(value => { completed(api, paths, tree); return value; });
      if (name.endsWith('Sync')) completed(api, paths, tree);
      return result;
    };
  }
  const creates = (file, flags) => typeof flags === 'string' ? /^w/.test(flags) || !fs.existsSync(file) && /^[ax]/.test(flags)
    : typeof flags === 'number' && (!!(flags & fs.constants.O_TRUNC) || !fs.existsSync(file) && !!(flags & fs.constants.O_CREAT));
  const openSync = fs.openSync;
  fs.openSync = function(file, flags, ...rest) { const name = location(file), changes = creates(file, flags);
    const fd = openSync.call(this, file, flags, ...rest); descriptors.set(fd, name);
    if (changes) completed('fs.openSync', [name]); return fd; };
  const open = fs.open;
  fs.open = function(file, flags, ...rest) { const name = location(file), changes = creates(file, flags), callback = rest.at(-1);
    if (typeof callback === 'function') rest[rest.length - 1] = function(error, fd) {
      if (!error) { descriptors.set(fd, name); if (changes) completed('fs.open', [name]); }
      return callback.call(this, error, fd);
    }; return open.call(this, file, flags, ...rest); };
  const promiseOpen = fs.promises.open;
  fs.promises.open = function(file, flags, ...rest) { const name = location(file), changes = creates(file, flags);
    return promiseOpen.call(this, file, flags, ...rest).then(handle => {
      descriptors.set(handle.fd, name); if (changes) completed('fs.promises.open', [name]);
      for (const method of ['write','writev','writeFile','appendFile','truncate','chmod','chown','utimes']) {
        const original = handle[method]; if (typeof original !== 'function') continue;
        handle[method] = function(...args) { return original.apply(this, args).then(value => {
          completed('FileHandle.' + method, [name]); return value;
        }); };
      }
      const close = handle.close, fd = handle.fd; handle.close = function(...args) {
        return close.apply(this, args).then(value => { descriptors.delete(fd); return value; });
      }; return handle;
    }); };
  for (const method of ['closeSync','close']) { const original = fs[method];
    fs[method] = function(fd, ...rest) {
      if (method === 'close' && typeof rest.at(-1) === 'function') { const callback = rest.at(-1);
        rest[rest.length - 1] = function(error) { if (!error) descriptors.delete(fd); return callback.call(this, error); }; }
      const result = original.call(this, fd, ...rest); if (method === 'closeSync') descriptors.delete(fd); return result;
    }; }
  const stream = fs.createWriteStream;
  fs.createWriteStream = function(file, ...rest) { const options = rest[0] || {}, suppliedFD = typeof options.fd === 'number';
    const name = location(suppliedFD ? options.fd : file), changes = !suppliedFD && creates(file, options.flags || 'w');
    const result = stream.call(this, file, ...rest); let hasData = false;
    const nonempty = chunk => typeof chunk === 'string' ? Buffer.byteLength(chunk) > 0
      : ArrayBuffer.isView(chunk) && chunk.byteLength > 0;
    for (const method of ['write', 'end']) { const original = result[method]; result[method] = function(...args) {
      if (nonempty(args[0])) hasData = true; return original.apply(this, args);
    }; }
    result.once('open', () => { if (changes) completed('fs.createWriteStream.open', [name]); });
    result.once('finish', () => { if (hasData) completed('fs.createWriteStream', [name]); }); return result; };
  syncBuiltinESMExports();
})();
`;
  const entryObserver = String.raw`
;(() => {
  const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
  const root=fs.realpathSync(process.env.KOL_CLI_OWNED_ROOT); let entry='';
  try { entry=fs.realpathSync(path.resolve(process.argv[1]||'.')); } catch {}
  if(entry===path.join(root,'scripts/check/mutate.ts')&&!process.argv.includes('--worker'))
    fs.appendFileSync(process.env.KOL_CLI_TRACE,JSON.stringify({kind:'coordinator-node',pid:process.pid,
      command:[process.execPath,...process.execArgv,...process.argv.slice(1)],
      moduleSha:createHash('sha256').update(fs.readFileSync(entry)).digest('hex')})+'\n');
})();
`;
  const verifier = String.raw`
import { appendFileSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
const GROUPS: readonly { id: string; needs: readonly string[] }[] = [
  { id: 'setup', needs: [] }, { id: 'alpha', needs: ['setup'] },
];
const onlyArg = process.argv.find(arg => arg.startsWith('--only=')), only = onlyArg ? onlyArg.slice(7).split(',') : null;
const selected = new Set<string>();
function select(id: string) { const group = GROUPS.find(row => row.id === id); if (!group) throw new Error('[fixture-error] unknown own group');
  if (selected.has(id)) return; group.needs.forEach(select); selected.add(id); }
(only ?? GROUPS.map(row => row.id)).forEach(select);
const owner = JSON.parse(readFileSync(process.env.KOL_RESTORE_OWNER!, 'utf8'));
const trace = (row: object) => appendFileSync(process.env.KOL_CLI_TRACE!, JSON.stringify({ pid: process.pid, ...row }) + '\n');
const source = readFileSync('scripts/claim-restore-value.ts', 'utf8'), match = /^export const restoreValue = (\d+);\n$/.exec(source);
const value = match ? Number(match[1]) : NaN;
if (owner.kind !== 'claim-restore-cli-fixture/v1' || owner.root !== realpathSync(process.env.KOL_CLI_OWNED_ROOT!)
  || ![7, 8].includes(value)
  || createHash('sha256').update(readFileSync('scripts/test.ts')).digest('hex') !== owner.verifierSha)
  throw new Error('[fixture-error] owned verifier/cwd/source inputs not qualified');
trace({ kind: 'restore-verifier-start', value, only, cwd: realpathSync(process.cwd()), entry: realpathSync(process.argv[1]),
  entrySha: createHash('sha256').update(readFileSync(realpathSync(process.argv[1]))).digest('hex') });
const state = () => existsSync(owner.claim) ? { exists: true, hex: readFileSync(owner.claim).toString('hex') } : { exists: false };
if (value === 8) {
  trace({ kind: 'restore-damage-before', state: state() });
  if (owner.action === 'delete') rmSync(owner.claim, { force: true });
  else if (owner.action === 'replace') writeFileSync(owner.claim, owner.replacement);
  else if (owner.action !== 'unchanged') throw new Error('[fixture-error] unknown declared damage');
  trace({ kind: 'restore-damage-after', action: owner.action, state: state() });
  if (owner.ending === 'interrupted') {
    const actor = spawn(process.execPath, [owner.controller, process.env.KOL_RESTORE_OWNER!, String(process.pid)],
      { cwd: process.cwd(), env: process.env, detached: true, stdio: 'ignore' });
    actor.on('error', () => trace({ kind: 'fixture-fault', reason: 'owned actor spawn failed' })); actor.unref();
    trace({ kind: 'restore-actor-spawn', childPid: actor.pid, detached: true, stdio: 'ignore', unref: true });
    await new Promise(done => setTimeout(done, 3000));
    trace({ kind: 'fixture-fault', reason: 'owned interruption window expired' });
    throw new Error('[fixture-error] owned coordinator interruption not established');
  }
}
let assertions = 0; const failed: string[] = [], lines: string[] = [];
function ok(name: string, pass: boolean) { assertions++; if (!pass) failed.push(name);
  trace({ kind: 'restore-assertion', name, pass, value }); lines.push((pass ? '✓ ' : '✗ ') + name); }
async function group(id: string, body: () => void) { if (selected.has(id)) body(); }
await group('setup', () => { ok('认领恢复夹具值可读取', [7, 8].includes(value)); });
await group('alpha', () => { ok('认领恢复夹具声明值保持原值', value === 7); });
trace({ kind: 'restore-verifier-end', value, only, failed }); console.log(lines.join('\n'));
if (failed.length === 0) console.log('全部通过（执行 ' + assertions + ' 条断言；覆盖 0 条需求）');
else { console.log(failed.length + ' 个失败'); process.exitCode = 1; }
`;
  const controller = String.raw`
const fs = require('node:fs'), path = require('node:path');
const owner = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), verifierPid = Number(process.argv[3]);
const note = row => fs.appendFileSync(owner.trace, JSON.stringify({ pid: process.pid, ...row }) + '\n');
function fault(reason) { note({ kind: 'fixture-fault', reason }); throw new Error('[fixture-error] ' + reason); }
// 只认写完的整行：别的进程正往里追加时，读到的最后一截可能还没写完（ADR-155）
function rows() { try { const text = fs.readFileSync(owner.trace, 'utf8');
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line)); }
  catch { return fault('owned interruption trace malformed'); } }
const gone = pid => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };
if (process.platform === 'win32' || owner.kind !== 'claim-restore-cli-fixture/v1' || owner.ending !== 'interrupted'
  || process.ppid !== verifierPid || fs.realpathSync(process.argv[1]) !== owner.controller) fault('detached actor ownership unavailable');
note({ kind: 'restore-actor-start', verifierPid, ppid: process.ppid });
let coordinator; const began = Date.now(), pause = new Int32Array(new SharedArrayBuffer(4));
while (Date.now() - began < 2000) {
  const events = rows(), candidates = events.filter(row => row.kind === 'coordinator-node');
  const ownSpawn = events.some(row => row.kind === 'restore-actor-spawn' && row.pid === verifierPid && row.childPid === process.pid
    && row.detached === true && row.stdio === 'ignore' && row.unref === true);
  const realSpawn = events.some(row => row.kind === 'owned-spawn' && row.pid === verifierPid && row.childPid === process.pid);
  const parents = new Map(); for (const row of events) {
    if (row.kind === 'owned-node') parents.set(row.pid, row.ppid);
    if (row.kind === 'owned-child') parents.set(row.childPid, row.pid);
  }
  let at = verifierPid; const seen = new Set();
  while (parents.has(at) && !seen.has(at)) { seen.add(at); at = parents.get(at); if (candidates.length === 1 && at === candidates[0].pid) break; }
  const native = candidates.length === 1 && events.find(row => row.kind === 'owned-node' && row.pid === candidates[0].pid);
  if (ownSpawn && realSpawn && native && at === native.pid && native.cwd === owner.root
    && native.entry === path.join(owner.root, 'scripts/check/mutate.ts') && !native.command.includes('--worker')
    && !events.some(row => row.kind === 'restore-assertion' && row.pid === verifierPid)) { coordinator = native; break; }
  Atomics.wait(pause, 0, 0, 10);
}
if (!coordinator || gone(coordinator.pid)) fault('unique live owned coordinator/ancestry unavailable');
// 先记再发：入口挨了这一刀会连本进程一起收（本进程是验证者 detached 分出去的，ADR-270），发完就未必来得及记
note({ kind: 'restore-coordinator-signal', targetPid: coordinator.pid, verifierPid, signal: 'SIGTERM' });
try { process.kill(coordinator.pid, 'SIGTERM'); } catch { fault('owned coordinator signal delivery failed'); }
const finish = Date.now(); while ((!gone(coordinator.pid) || !gone(verifierPid)) && Date.now() - finish < 4000) Atomics.wait(pause, 0, 0, 10);
const events = rows(); if (!gone(coordinator.pid) || !gone(verifierPid)
  || !events.some(row => row.kind === 'owned-exit' && row.pid === coordinator.pid)
  || events.some(row => row.kind === 'owned-uncaught' && row.pid === coordinator.pid)) fault('coordinator did not establish catchable exit/cleanup');
note({ kind: 'restore-actor-done', targetPid: coordinator.pid, verifierPid });
`;

  let fixture: RestoreFixture | undefined;
  let probeQualified = false;
  const prepare = () => {
    if (fixture) return fixture;
    fixture = prepareRestoreFixture();
    const root = realpathSync(fixture.repo), home = dirname(root), claim = join(root, '.check-cache/test-claims.json');
    mkdirSync(dirname(claim), { recursive: true }); writeFileSync(join(root, target), scalar); writeFileSync(join(root, 'scripts/test.ts'), verifier);
    writeFileSync(join(root, 'scripts/check/mutations.json'), JSON.stringify({ mutations: [{ id: 'M-CLAIM-RESTORE', req: 'harness',
      why: '自有声明值变坏时点名断言应红', file: target, find: 'restoreValue = 7', replace: 'restoreValue = 8', by: 'test',
      kills: ['认领恢复夹具声明值保持原值'] }], exemptions: [] }) + '\n');
    writeFileSync(fixture.preload, entryObserver + ownedProcessObserver + fileObserver);
    const git = (...args: string[]) => fixtureGitOrThrow(args, { cwd: root });
    git('add', '-f', 'scripts', 'docs', 'process', 'package.json', 'package-lock.json', '.gitignore');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','claim restore B');
    fixture.base = git('rev-parse','HEAD'); writeFileSync(join(root,'fixture-head.txt'),'claim restore H\n'); git('add','fixture-head.txt');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','claim restore H'); fixture.head = git('rev-parse','HEAD');
    writeFileSync(join(home,'restore-controller.cjs'),controller);
    writeFileSync(join(home,'evidence-owner.json'),JSON.stringify({ kind:'claim-restore-cli-evidence/v1', home, root, claim,
      fixtureOnly:true, cleanup:'selfcheck group: audit observed PID/cwd ledger; then remove only this owned home', cases:cases.map(row=>row.id) },null,2)+'\n');
    return fixture;
  };
  function call(f: RestoreFixture, id: string, owner: string, args: string[]) {
    const root = realpathSync(f.repo), home = dirname(root); writeFileSync(f.trace,'');
    const result = spawnSync(process.execPath,args,{cwd:root,encoding:'utf8',timeout:45000,maxBuffer:8*1024*1024,
      env:{...fixtureEnv(),MUTATE_BASE_SHA:f.base,KOL_CLI_OWNED_ROOT:root,KOL_CLI_TRACE:f.trace,KOL_CLI_MODE:'none',
        KOL_CLI_ACK:f.trace+'.ack',KOL_CLI_RESTORE_TARGET:target,KOL_RESTORE_OWNER:owner,KOL_RESTORE_WATCH:join(root,'.check-cache/test-claims.json'),
        NODE_OPTIONS:((process.env.NODE_OPTIONS||'')+' --require='+f.preload).trim()}});
    writeFileSync(join(home,id+'.stdout.txt'),result.stdout||''); writeFileSync(join(home,id+'.stderr.txt'),result.stderr||'');
    writeFileSync(join(home,id+'.exit.json'),JSON.stringify({pid:result.pid,status:result.status,signal:result.signal,error:result.error?.message})+'\n');
    let events = trace(f.trace); const began = Date.now(), pause = new Int32Array(new SharedArrayBuffer(4));
    while (Date.now()-began<4500 && ![...new Set(events.flatMap(row=>[row.pid,row.childPid]).filter((pid):pid is number=>Number.isInteger(pid)&&pid!>0))].every(ended)) {
      Atomics.wait(pause,0,0,10); events=trace(f.trace);
    }
    // 等完再读一遍，判与留档都用这一份：等的时候跳过的半截这时该写完了（ADR-155）
    const raw=readFileSync(f.trace), text=raw.toString('utf8'); events=lines(text);
    writeFileSync(join(home,id+'.trace.jsonl'),raw);
    const pids=[...new Set(events.flatMap(row=>[row.pid,row.childPid]).filter((pid):pid is number=>Number.isInteger(pid)&&pid!>0))];
    writeFileSync(join(home,id+'.resources.json'),JSON.stringify({pids,allEnded:pids.every(ended),
      observedCwds:[...new Set(events.filter(row=>row.kind==='owned-node').map(row=>row.cwd))]},null,2)+'\n');
    const living=pids.filter(pid=>!ended(pid)), torn=living.length===0 && !text.endsWith('\n') && text.length>0;
    if (result.error || pids.length===0 || living.length>0 || torn || events.some(row=>row.kind==='fixture-fault')) {
      // 哪一支没过、判成没结束的是哪几个进程及其 /proc/<pid>/stat 原文，都写进这一句：夹具目录收尾时删掉，CI 上留下的只有它
      // （ADR-132 第十节；ADR-133 第 73 行那张欠条要的就是这份 stat）。stat 在判完之后读，恰好在这中间被收走的写「读不到」
      const stat=(pid:number)=>{ try { return readFileSync('/proc/'+pid+'/stat','utf8').trim(); }
        catch (error) { return '读不到（'+String((error as NodeJS.ErrnoException).code)+'）'; } };
      fault(id+' command/observer/PID qualification failed：'+[
        ...(result.error?['命令：'+result.error.message]:[]), ...(pids.length===0?['没观察到进程']:[]),
        ...living.map(pid=>'没结束 '+pid+' '+stat(pid)), ...(torn?['进程都已结束，轨迹末尾还有一截没写完']:[]),
        ...events.filter(row=>row.kind==='fixture-fault').map(row=>'夹具记下 '+String(row.reason)),
      ].join('；'));
    }
    return {result,events};
  }
  try {
    const f=prepare(),root=realpathSync(f.repo),home=dirname(root),claim=join(root,'.check-cache/test-claims.json');
    if (!probeQualified) {
      const probe=join(home,'file-observer-probe.cjs'); writeFileSync(claim,'probe-before\n'); const before=snapshot(claim);
      writeFileSync(probe,"const fs=require('node:fs'),p=process.env.KOL_RESTORE_WATCH;fs.writeFileSync(p,'probe-before\\n');fs.unlinkSync(p);fs.writeFileSync(p,'probe-after\\n');\n");
      const check=call(f,'observer-probe','',[probe]);
      if (check.result.status!==0 || !['fs.writeFileSync','fs.unlinkSync'].every(api=>check.events.some(row=>row.kind==='claim-operation'&&row.api===api))
        || readFileSync(claim,'utf8')!=='probe-after\n' || JSON.stringify(snapshot(claim))===JSON.stringify(before)) fault('successful same-byte-write/delete observer self-proof unavailable');
      probeQualified=true;
    }
    const results = new Map<string, { restored: boolean; kept: boolean; resources: boolean; nonzero: boolean }>();
    for (const ending of ['normal','interrupted'] as const) for (const row of ending === 'normal' ? cases
      : cases.filter(row => ['相同原字节','空原件被改写','原本缺席后出现'].includes(row.id))) {
      const id=ending+'-'+row.id,owner=join(home,id+'.owner.json'),actor=realpathSync(join(home,'restore-controller.cjs'));
      mkdirSync(dirname(claim),{recursive:true}); rmSync(claim,{force:true}); if (row.before!==null) writeFileSync(claim,row.before);
      const sentinel=join(dirname(claim),'claim-fixture-sentinel.bin'); writeFileSync(sentinel,'owned adjacent fixture\n');
      const before=snapshot(claim), sentinelBefore=snapshot(sentinel);
      writeFileSync(owner,JSON.stringify({kind:'claim-restore-cli-fixture/v1',fixtureOnly:true,root,trace:f.trace,claim,controller:actor,
        ending,action:row.action,replacement:row.replacement,before:row.before,verifierSha:sha(readFileSync(join(root,'scripts/test.ts')))},null,2)+'\n');
      const entrySha=sha(readFileSync(join(root,'scripts/check/mutate.ts')));
      const [, tsxArgv] = tsxCommand(['scripts/check/mutate.ts', '--jobs=1']);
      const run=call(f,id,owner,tsxArgv);
      const events=run.events,coordinator=events.filter(item=>item.kind==='coordinator-node');
      const normal=events.filter(item=>item.kind==='restore-verifier-start'&&item.value===7),changed=events.filter(item=>item.kind==='restore-verifier-start'&&item.value===8);
      const afterDamage=events.filter(item=>item.kind==='restore-damage-after'),normalEnd=events.filter(item=>item.kind==='restore-verifier-end'&&item.value===7);
      const native=events.filter(item=>item.kind==='owned-node'),copies=[...new Set([...normal,...changed].map(item=>item.cwd as string))]
        .filter(copy=>copy!==root);
      const owned=coordinator.length===1&&coordinator[0].moduleSha===entrySha
        && native.some(item=>item.pid===coordinator[0].pid&&item.entry===join(root,'scripts/check/mutate.ts')&&item.cwd===root)
        && normal.length===1&&changed.length===1&&normalEnd.length===1&&Array.isArray(normalEnd[0].failed)&&normalEnd[0].failed.length===0
        && afterDamage.length===1&&afterDamage[0].pid===changed[0].pid&&afterDamage[0].action===row.action
        && [...normal,...changed].every(item=>JSON.stringify(item.only)==='["alpha"]'
          && item.entrySha===sha(readFileSync(join(root,'scripts/test.ts'))) && descendsFrom(events,item.pid!,coordinator[0].pid!)
          && native.some(node=>node.pid===item.pid&&node.entry===item.entry
            && [join(root,'scripts/test.ts'),join(item.cwd as string,'scripts/test.ts')].includes(node.entry!)));
      const expectedDamage=row.action==='delete'?{exists:false}:row.action==='replace'?{exists:true,hex:Buffer.from(row.replacement!).toString('hex')}:undefined;
      if (!owned || expectedDamage && JSON.stringify(afterDamage[0].state)!==JSON.stringify(expectedDamage)) fault(id+' original CLI/baseline/mutation/damage ownership unavailable');
      if (ending==='normal') {
        if (!events.some(item=>item.kind==='restore-verifier-end'&&item.pid===changed[0].pid
          && JSON.stringify(item.failed)==='["认领恢复夹具声明值保持原值"]')) fault(id+' corresponding owned named assertion was not witnessed red');
      } else {
        // 不再要求发刀的那个进程自己收尾、退 0：它是验证者 detached 分出去的，入口挨刀后会连它一起收（ADR-270）
        const actors=events.filter(item=>item.kind==='restore-actor-start'),signals=events.filter(item=>item.kind==='restore-coordinator-signal');
        if (actors.length!==1||signals.length!==1||signals[0].pid!==actors[0].pid||signals[0].targetPid!==coordinator[0].pid||signals[0].verifierPid!==changed[0].pid||signals[0].signal!=='SIGTERM'
          || !events.some(item=>item.kind==='restore-actor-spawn'&&item.pid===changed[0].pid&&item.childPid===actors[0].pid
            && item.detached===true&&item.stdio==='ignore'&&item.unref===true)
          || !events.some(item=>item.kind==='owned-spawn'&&item.pid===changed[0].pid&&item.childPid===actors[0].pid)
          || !native.some(item=>item.pid===actors[0].pid&&item.entry===actor)
          || !events.some(item=>item.kind==='owned-exit'&&item.pid===coordinator[0].pid)
          || events.some(item=>item.kind==='owned-uncaught'&&(item.pid===actors[0].pid||item.pid===coordinator[0].pid)
            || item.kind==='restore-assertion'&&item.pid===changed[0].pid)) fault(id+' detached actor/signal/catchable exit ownership unavailable');
      }
      const after=snapshot(claim),restored=row.before===null?!after.exists:after.exists&&after.hex===Buffer.from(row.before).toString('hex');
      const operations=events.filter(item=>item.kind==='claim-operation');
      results.set(id,{restored:restored&&(ending!=='normal'||run.result.status===0),
        kept:operations.length===0&&JSON.stringify(before)===JSON.stringify(after),
        nonzero:run.result.status!==null&&run.result.status!==0&&events.some(item=>item.kind==='owned-exit'
          && item.pid===coordinator[0].pid&&Number.isInteger(item.code)&&item.code!==0),
        resources:readFileSync(join(root,target),'utf8')===scalar&&copies.every(copy=>!existsSync(copy))
          && JSON.stringify(snapshot(sentinel))===JSON.stringify(sentinelBefore)});
    }
    const value=(ending:Ending,id:string)=>{const result=results.get(ending+'-'+id);if(!result)fault('declared scenario result missing');return result;};
    named('认领恢复入口正常同字节不写不删且保留原件元数据',value('normal','相同原字节').restored&&value('normal','相同原字节').kept, '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口正常原件缺失恢复事前字节',value('normal','原件被删除').restored, '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口正常同长度改写仍恢复事前字节',value('normal','同长度改写').restored, '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口正常同语义不同字节仍恢复原件',value('normal','同语义不同字节').restored, '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口正常空原件仍恢复为存在且零字节',value('normal','空原件被改写').restored, '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口正常原本缺席后出现只删新文件',value('normal','原本缺席后出现').restored, '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口正常两头缺席不作文件操作',value('normal','两头均缺席').restored&&value('normal','两头均缺席').kept, '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口自有中断同字节不写不删且保留原件元数据',value('interrupted','相同原字节').restored&&value('interrupted','相同原字节').kept, '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口自有中断空原件仍恢复为存在且零字节',value('interrupted','空原件被改写').restored, '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口自有中断原本缺席后出现只删新文件',value('interrupted','原本缺席后出现').restored, '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口自有中断收尾明确非零退出',['相同原字节','空原件被改写','原本缺席后出现'].every(id=>value('interrupted',id).nonzero), '必须满足事前声明的原字节、文件操作或资源收尾契约');
    named('认领恢复入口全部场景保留源码原字节清掉隔离目录且保留相邻文件',[...results.values()].every(result=>result.resources), '必须满足事前声明的原字节、文件操作或资源收尾契约');
  } catch (error) {
    named('认领恢复入口夹具' + SELFCHECK_FIXTURE_MARK, false, error instanceof Error ? error.message : String(error));
  } finally {
    for (const home of homes) {
      try {
        const observed = new Set<number>();
        const remember = (pid: unknown) => { if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) observed.add(pid); };
        for (const name of readdirSync(home)) {
          const file = join(home, name);
          if (name === 'trace.jsonl' || name.endsWith('.trace.jsonl')) {
            // 收尾时写的人该都结束了：末尾还有一截没写完就不跳过，照旧算坏、留下目录（ADR-155）
            const text = traceText(file);
            if (text.length > 0 && !text.endsWith('\n')) fault('owned claim restoration trace unavailable or malformed');
            for (const event of lines(text)) { remember(event.pid); remember(event.childPid); }
          } else if (name.endsWith('.exit.json')) {
            const result = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown };
            remember(result.pid);
          } else if (name.endsWith('.resources.json')) {
            const resource = JSON.parse(readFileSync(file, 'utf8')) as { pids?: unknown };
            if (!Array.isArray(resource.pids)) fault('owned cleanup resource ledger malformed');
            resource.pids.forEach(remember);
          }
        }
        const live = [...observed].filter(pid => !ended(pid));
        if (live.length !== 0) fault('owned processes have not ended; retaining ' + home + ': ' + live.join(','));
        rmSync(home, { recursive: true, force: true });
      } catch (error) {
        named('认领恢复入口资源收尾' + SELFCHECK_FIXTURE_MARK, false,
          '保留自有夹具目录 ' + home + '：' + (error instanceof Error ? error.message : String(error)));
      }
    }
  }
});

group('mutation-cost-entry', [], () => {
  const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
  const path = process.getBuiltinModule('node:path') as typeof import('node:path');
  const os = process.getBuiltinModule('node:os') as typeof import('node:os');
  const crypto = process.getBuiltinModule('node:crypto') as typeof import('node:crypto');
  const mod = process.getBuiltinModule('node:module') as typeof import('node:module');
  let outer: string | undefined, unknownTree = false;
  const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) if (k.startsWith('GIT_') || k.startsWith('GITHUB_') || k === 'CI' || k === 'NODE_OPTIONS') delete cleanEnv[k];
  type Obj = Record<string, any>;
  const readLines = (file: string): Obj[] => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
  // 先读状态、后发 0 号信号：反过来的话，信号送达之后、读状态之前被回收的僵尸会读不到正文，被判成「不算结束」。
  // 读不到就不带正文，交给判定按不算结束处理；判在 processEnded（ADR-133）。
  const probe = (pid: number): ProcessProbe & { pid: number; statError?: string } => { let stat: string | undefined, statError: string | undefined;
    try { stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); } catch (e) { statError = String((e as NodeJS.ErrnoException).code); }
    let signal0 = 'delivered'; try { process.kill(pid, 0); } catch (e) { signal0 = String((e as NodeJS.ErrnoException).code); }
    return { pid, signal0, ...(stat === undefined ? { statError } : { stat }) }; };
  const productJSON = (s: string): Obj => { try { const v = JSON.parse(s); return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : { malformed: true }; } catch { return { malformed: true }; } };
  const owned = new Set<number>();
  try {
  const source = process.cwd();outer = fs.mkdtempSync(path.join(os.tmpdir(), 'kol-cost-entry-'));
  const workspace = outer, cli = mod.createRequire(path.join(source, 'package.json')).resolve('tsx/cli');
  const observer = path.join(workspace, 'observer.cjs'), driver = path.join(workspace, 'driver.cjs');
  fs.writeFileSync(observer, String.raw`
const fs = require('node:fs'), cp = require('node:child_process'), mod = require('node:module');
const log = process.env.COST_OBSERVER_LOG, fault = process.env.COST_OBSERVER_FAULT;
function put(o) { try { fs.appendFileSync(log, JSON.stringify({ pid:process.pid, ppid:process.ppid, t:Date.now(), ...o })+'\n'); }
  catch(e) { try { fs.writeFileSync(fault, String(e)); } catch {} process.stderr.write('（夹具）observer I/O: '+String(e)+'\n'); throw e; } }
function state(kind) { put({kind,cwd:process.cwd(),command:[process.execPath,...process.execArgv,...process.argv.slice(1)],
  nodeVersion:process.version,platform:process.platform,arch:process.arch,workersEnv:process.env.MUTATE_JOBS}); }
state('boot'); process.on('exit',()=>state('exit'));
const spawn = cp.spawn;
cp.spawn = function(exe,args,opts) { const call=Date.now(); let kid;
  // Make time before actual spawn distinguishable from verifier time.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);
  try { kid=spawn.apply(this,arguments); } catch(e) { put({kind:'spawn-error',exe,args,call,error:String(e)}); throw e; }
  kid.once('spawn',()=>put({kind:'spawn',child:kid.pid,exe,args,cwd:opts&&opts.cwd||process.cwd(),call}));
  kid.once('close',(status,signal)=>put({kind:'close',child:kid.pid,status,signal,exe,args,call}));
  return kid; };
mod.syncBuiltinESMExports();
`);
  fs.writeFileSync(driver, String.raw`
const fs=require('node:fs'),cp=require('node:child_process');
const cfg=JSON.parse(fs.readFileSync(process.argv[2],'utf8')), out=fs.openSync(cfg.out,'w'), err=fs.openSync(cfg.err,'w');
const seen=()=>fs.existsSync(cfg.obs)?fs.readFileSync(cfg.obs,'utf8').split('\n').filter(Boolean).map(s=>JSON.parse(s)):[];
const probe=p=>{let stat,statError;try{stat=fs.readFileSync('/proc/'+p+'/stat','utf8');}catch(e){statError=e.code;}
  let signal0='delivered';try{process.kill(p,0);}catch(e){signal0=e.code;}return stat===undefined?{pid:p,signal0,statError}:{pid:p,signal0,stat};};
const kill=p=>{try{process.kill(-p,'SIGKILL');}catch{} try{process.kill(p,'SIGKILL');}catch{}};
const kid=cp.spawn(cfg.node,cfg.args,{cwd:cfg.cwd,env:cfg.env,detached:true,stdio:['pipe',out,err]});
fs.writeFileSync(cfg.started,JSON.stringify({pid:kid.pid}));
let timedOut=false, errored; const timer=setTimeout(()=>{timedOut=true;kill(kid.pid);},25000);
kid.once('error',e=>{errored=String(e);}); kid.stdin.end(cfg.input||'');
kid.once('close',async(status,signal)=>{clearTimeout(timer);fs.closeSync(out);fs.closeSync(err);
  let pids; try{pids=[...new Set([kid.pid,...seen().flatMap(r=>[r.pid,r.child]).filter(Number.isInteger)])];}
  catch(e){fs.writeFileSync(cfg.fault,'driver observer parse: '+String(e));pids=[kid.pid];}
  const atClose=pids.map(probe); for(const r of atClose)if(r.signal0!=='ESRCH')kill(r.pid);
  let afterKill=pids.map(probe); for(let i=0;i<50&&afterKill.some(r=>r.signal0!=='ESRCH');i++){await new Promise(r=>setTimeout(r,20));afterKill=pids.map(probe);}
  fs.writeFileSync(cfg.result,JSON.stringify({pid:kid.pid,status,signal,timedOut,errored,pids,atClose,afterKill}));
  process.exitCode=timedOut||errored?86:0;
});
`);
  const toy = 'export const x = 7;\nexport const y = 11;\nexport const z = 13;\n';
  const verifier = String.raw`
import { readFileSync, appendFileSync, writeFileSync, mkdirSync } from 'node:fs';
const GROUPS = [{id:'setup',needs:[]},{id:'leaf',needs:['setup']},{id:'full',needs:[]}];
const onlyArg=process.argv.slice(2).find(x=>x.startsWith('--only=')), only=onlyArg?onlyArg.slice(7).split(','):undefined;
if(process.argv.slice(2).some(x=>!x.startsWith('--only='))||only&&only.some(x=>x!=='leaf'))throw Error('（夹具）unknown toy selection');
const source=readFileSync('scripts/toy.ts','utf8');
const values=['x','y','z'].map(k=>{const m=source.match(new RegExp('const '+k+' = (\\d+)'));if(!m)throw Error('（夹具）toy missing '+k);return Number(m[1]);});
const trace=(o:object)=>appendFileSync(process.env.COST_TOY_TRACE!,JSON.stringify({pid:process.pid,cwd:process.cwd(),t:Date.now(),...o})+'\n');
trace({event:'verifier',only:only||null,values});
let count=0,failed=0;const enabled=only?new Set(['setup',...only]):new Set(GROUPS.map(g=>g.id));
function eq(label:string,actual:unknown,expected:unknown){count++;const pass=actual===expected;trace({event:'assert',label,actual,expected,pass});if(!pass){failed++;console.log('✗ '+label+'：toy contract');}}
function ok(label:string,pass:boolean){eq(label,pass,true);}
async function group(id:string,fn:()=>Promise<void>){if(enabled.has(id)){trace({event:'group',id});await fn();}}
await group('setup',async()=>{ok('toy setup readable',values.length===3);await new Promise(r=>setTimeout(r,70));});
await group('leaf',async()=>{eq('toy leaf x',values[0],7);eq('toy leaf y',values[1],11);});
await group('full',async()=>{eq('toy full z',values[2],13);mkdirSync('.check-cache',{recursive:true});writeFileSync('.check-cache/test-claims.json','toy deliberately rewrote full claim\n');});
await new Promise(r=>setTimeout(r,50));trace({event:'verifier-end',count,failed});
if(failed){console.log(failed+' 个失败');process.exitCode=1;}
else console.log('全部通过（执行 '+count+' 条断言；覆盖 0 条需求）');
`;
  const catalog = { mutations: [
    {id:'toy-x',req:'harness',why:'toy x violates its declared value',file:'scripts/toy.ts',find:'x = 7',replace:'x = 8',by:'test',kills:['toy leaf x']},
    {id:'toy-y',req:'harness',why:'toy y violates its declared value',file:'scripts/toy.ts',find:'y = 11',replace:'y = 12',by:'test',kills:['toy leaf y']},
    {id:'toy-full',req:'harness',why:'toy z violates its declared value',file:'scripts/toy.ts',find:'z = 13',replace:'z = 14',full_run:{reason:'whole toy contract is exercised',recheck_when:'toy full assertion receives a named route'}},
  ], exemptions: [] };
  function make(name: string) {
    const root=path.join(workspace,name);fs.mkdirSync(root,{recursive:true});
    // Opaque copying only: no source/body parsing or old expectation extraction.
    fs.cpSync(path.join(source,'scripts'),path.join(root,'scripts'),{recursive:true});
    fs.cpSync(path.join(source,'package-lock.json'),path.join(root,'package-lock.json'));
    fs.writeFileSync(path.join(root,'package.json'),' {"type":"module"}\n');
    fs.writeFileSync(path.join(root,'scripts/test.ts'),verifier);
    fs.writeFileSync(path.join(root,'scripts/check/selfcheck.ts'),"function group(id:string,needs:string[],fn:()=>void){fn()}\nfunction named(label:string,pass:boolean,why:string){if(!pass)throw Error(why)}\ngroup('stub',[],()=>{named('toy stub',true,'stub')});\n");
    fs.writeFileSync(path.join(root,'scripts/toy.ts'),toy);
    fs.writeFileSync(path.join(root,'scripts/check/mutations.json'),JSON.stringify(catalog,null,2)+'\n');
    fs.mkdirSync(path.join(root,'docs'),{recursive:true});fs.writeFileSync(path.join(root,'docs/requirements.json'),'{"requirements":[]}\n');
    fs.writeFileSync(path.join(root,'docs/ARCHITECTURE.md'),ORDER_TABLE_STUB);
    fs.writeFileSync(path.join(root,'.gitignore'),'node_modules/\n.check-cache/\noutput/\n');
    fs.symlinkSync(path.join(source,'node_modules'),path.join(root,'node_modules'),'dir');
    const git=(args:string[])=>fixtureGitOrThrow(args,{cwd:root});
    git(['init','-q']);git(['config','user.name','Independent Toy']);git(['config','user.email','toy@example.invalid']);
    git(['add','.']);git(['commit','-qm','toy public baseline']);const base=git(['rev-parse','HEAD']);
    fs.writeFileSync(path.join(root,'fixture-head.txt'),'different descendant\n');git(['add','fixture-head.txt']);git(['commit','-qm','toy head']);
    const head=git(['rev-parse','HEAD']);fs.appendFileSync(path.join(root,'scripts/toy.ts'),'// uncommitted fixture source identity\n');
    fs.mkdirSync(path.join(root,'.check-cache'),{recursive:true});
    fs.writeFileSync(path.join(root,'.check-cache/test-claims.json'),' \n{"fixture":"\\u0061"}\r\n ');
    fs.writeFileSync(path.join(root,'scripts/toy-neighbor.bin'),Buffer.from([0,255,10,3,13,7]));
    return {root,base,head};
  }
  function bytes(root:string) {
    const files:string[]=[];const walk=(dir:string)=>{for(const e of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())walk(p);else files.push(p);}};walk('scripts');
    files.push('package-lock.json','.check-cache/test-claims.json');return new Map(files.map(p=>[p,sha(fs.readFileSync(path.join(root,p)))]));
  }
  function identity(root:string) {
    const names:string[]=[];const walk=(dir:string)=>{for(const e of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())walk(p);else if(p.endsWith('.ts'))names.push(p);}};walk('scripts');
    names.sort((a,b)=>a<b?-1:a>b?1:0);const h=crypto.createHash('sha256');
    for(const p of names)h.update(p+'\0'+fs.readFileSync(path.join(root,p),'utf8')+'\0','utf8');
    return JSON.stringify(['mutation-cost-source/v1',h.digest('hex').slice(0,12),'sha256:'+sha(fs.readFileSync(path.join(root,'scripts/check/mutations.json'))),'sha256:'+sha(fs.readFileSync(path.join(root,'package-lock.json')))]);
  }
  function run(f:ReturnType<typeof make>,name:string,args:string[],input='',base=f.base) {
    const prefix=path.join(workspace,name),cfg={node:process.execPath,args:[cli,...args],cwd:f.root,input,
      out:prefix+'.out',err:prefix+'.err',obs:prefix+'.obs',fault:prefix+'.fault',result:prefix+'.result',
      started:prefix+'.started',
      env:{...cleanEnv,MUTATE_BASE_SHA:base,MUTATE_JOBS:'3',COST_OBSERVER_LOG:prefix+'.obs',COST_OBSERVER_FAULT:prefix+'.fault',COST_TOY_TRACE:prefix+'.toy',NODE_OPTIONS:'--require='+observer}};
    fs.writeFileSync(prefix+'.config',JSON.stringify(cfg));const d=spawnSync(process.execPath,[driver,prefix+'.config'],{cwd:f.root,env:cleanEnv,encoding:'utf8',timeout:30000});
    if(d.pid)owned.add(d.pid);
    if(fs.existsSync(cfg.started)){const started=JSON.parse(fs.readFileSync(cfg.started,'utf8'));if(Number.isInteger(started.pid))owned.add(started.pid);}
    if(!fs.existsSync(cfg.result)) {
      unknownTree=true;for(const o of readLines(cfg.obs)){owned.add(o.pid);if(Number.isInteger(o.child))owned.add(o.child);}
      throw Error('（夹具）driver did not close its process tree: '+String(d.error||d.stderr));
    }
    const end=JSON.parse(fs.readFileSync(cfg.result,'utf8'));for(const pid of end.pids)owned.add(pid);
    if(fs.existsSync(cfg.fault))unknownTree=true;
    const unexpected=end.atClose.some((r:ProcessProbe)=>!processEnded(r)),living=end.afterKill.filter((r:ProcessProbe)=>!processEnded(r));
    if(d.error||d.status!==0||end.timedOut||end.errored||living.length||unexpected||fs.existsSync(cfg.fault))throw Error('（夹具）driver/observer/tree qualification: '+JSON.stringify(end));
    const obs=readLines(cfg.obs),trace=readLines(prefix+'.toy'),out=fs.readFileSync(cfg.out,'utf8'),err=fs.readFileSync(cfg.err,'utf8');
    if(!obs.some(r=>r.kind==='boot'&&r.pid===end.pid)&&!obs.some(r=>r.kind==='boot'&&r.ppid===end.pid))throw Error('（夹具）entry boot was not observed');
    return {end,obs,trace,out,err,segments:(out+'\n'+err).split('\n').filter(l=>l.startsWith('MUTATION_COST_JSON ')).map(l=>productJSON(l.slice('MUTATION_COST_JSON '.length)))};
  }
  const unchanged=(f:ReturnType<typeof make>,before:Map<string,string>)=>{const after=bytes(f.root);return before.size===after.size&&[...before].every(([p,h])=>after.get(p)===h);};
  const verifiers=(r:ReturnType<typeof run>)=>r.trace.filter(t=>t.event==='verifier');
  const groups=(r:ReturnType<typeof run>,pid:number)=>r.trace.filter(t=>t.pid===pid&&t.event==='group').map(t=>t.id);
  const assertion=(r:ReturnType<typeof run>,pid:number,label:string)=>r.trace.find(t=>t.pid===pid&&t.event==='assert'&&t.label===label);
  function timerBounds(r:ReturnType<typeof run>,runs:Obj[]) {
    return runs.map(v=>{const ancestors=new Set<number>();let pid=v.pid;
      for(let i=0;i<30&&Number.isInteger(pid)&&!ancestors.has(pid);i++){ancestors.add(pid);pid=r.obs.find(o=>o.pid===pid&&o.kind==='boot')?.ppid??r.obs.find(o=>o.kind==='spawn'&&o.child===pid)?.pid;}
      const edge=r.obs.filter(o=>o.kind==='spawn'&&ancestors.has(o.child)&&(o.args||[]).some((a:string)=>a.endsWith('scripts/test.ts'))).sort((a,b)=>a.call-b.call)[0];
      const close=r.obs.find(o=>o.kind==='close'&&o.child===edge?.child);
      if(!edge||!close||close.t<edge.t)throw Error('（夹具）verifier spawn/close timing absent');
      return {low:Math.max(0,close.t-edge.t-30),high:close.t-edge.t+30};});
  }
  const within=(ms:unknown,b:{low:number;high:number}[])=>typeof ms==='number'&&Number.isFinite(ms)&&ms>=b.reduce((s,x)=>s+x.low,0)&&ms<=b.reduce((s,x)=>s+x.high,0);
    const short=make('short'),shortBefore=bytes(short.root);
    const brief=run(short,'brief',['scripts/check/mutate.ts','--brief']);
    named('成本入口 brief 必须正常完成且没有成本段',brief.end.status===0&&!brief.end.signal&&brief.segments.length===0&&catalog.mutations.every(m=>brief.out.includes(m.id))&&verifiers(brief).length===0,'brief 输出与真实进程资格须同时成立');
    const pre=run(short,'worker-normal',['scripts/test.ts','--only=leaf']);const pv=verifiers(pre);
    const preEnd=pre.trace.find(t=>t.event==='verifier-end');
    if(pre.end.status!==0||pv.length!==1||JSON.stringify(pv[0].values)!=='[7,11,13]'||JSON.stringify(groups(pre,pv[0].pid))!=='["setup","leaf"]'||preEnd?.count!==3||preEnd?.failed!==0||!pre.out.includes('全部通过（执行 3 条断言；覆盖 0 条需求）'))throw Error('（夹具）worker normal subset not qualified');
    const worker=run(short,'worker',['scripts/check/mutate.ts','--worker'],'toy-x\n');
    const returns=worker.out.split('\n').filter(l=>l.startsWith('⟦结论⟧ ')).map(l=>productJSON(l.slice('⟦结论⟧ '.length))),wv=verifiers(worker);
    named('成本入口合法 worker 真实处理自有 ID 且没有成本段',worker.end.status===0&&!worker.end.signal&&worker.segments.length===0&&returns.length===1&&returns[0].id==='toy-x'&&returns[0].outcome==='caught'&&returns[0].started===true&&wv.length===1&&JSON.stringify(wv[0].values)==='[8,11,13]'&&JSON.stringify(groups(worker,wv[0].pid))==='["setup","leaf"]'&&assertion(worker,wv[0].pid,'toy leaf x')?.pass===false,'结论必须对应真实 toy 断言与启动');
    const bad=run(short,'invalid-base',['scripts/check/mutate.ts','--jobs=1'],'','not-a-commit');
    named('成本入口显式非法基线被拒绝且不启动验证者',bad.end.status!==0&&!bad.end.signal&&bad.segments.length===1&&bad.segments[0].schema==='mutation-cost/v1'&&bad.segments[0].kind==='unavailable'&&typeof bad.segments[0].reason==='string'&&bad.segments[0].reason.length>0&&verifiers(bad).length===0&&!bad.obs.some(o=>o.kind==='spawn'&&(o.args||[]).some((a:string)=>a.endsWith('scripts/test.ts'))),'可捕获拒绝只留下 unknown 原料');
    named('成本入口短路径保留原源码相邻文件与认领',unchanged(short,shortBefore),'worker 施变和拒绝路径均须恢复原字节');
    const checks:Obj[]=[];
    for(const jobs of [1,2]) {
      const f=make('jobs-'+jobs),before=bytes(f.root),frozen=identity(f.root),r=run(f,'coordinator-'+jobs,['scripts/check/mutate.ts','--jobs='+jobs]);
      const jobsDir=path.join(f.root,'.check-cache/mutate-jobs');
      const c:Obj={envelope:!!(r.end.status===0&&!r.end.signal&&r.segments.length===1&&r.segments[0].schema==='mutation-cost/v1'&&r.segments[0].kind==='summary'&&Array.isArray(r.segments[0].report?.rows)&&r.segments[0].report?.identity&&typeof r.segments[0].report.identity==='object'),restored:unchanged(f,before)&&(!fs.existsSync(jobsDir)||fs.readdirSync(jobsDir).length===0)};
      const vs=verifiers(r),normal=vs.filter(v=>JSON.stringify(v.values)==='[7,11,13]'),mutated=vs.filter(v=>JSON.stringify(v.values)!=='[7,11,13]');
      const n=normal[0],x=mutated.find(v=>JSON.stringify(v.values)==='[8,11,13]'),y=mutated.find(v=>JSON.stringify(v.values)==='[7,12,13]'),z=mutated.find(v=>JSON.stringify(v.values)==='[7,11,14]');
      const scope=normal.length===1&&mutated.length===3&&x&&y&&z;
      if(scope){const ends=r.trace.filter(t=>t.event==='verifier-end'&&t.pid===n.pid),normalExit=r.obs.find(o=>o.kind==='exit'&&o.pid===n.pid);
        c.baseline=!!(ends.length===1&&ends[0].count===3&&ends[0].failed===0&&JSON.stringify(groups(r,n.pid))==='["setup","leaf"]'&&normalExit&&mutated.every(v=>v.t>=normalExit.t));
        c.execution=JSON.stringify(groups(r,x.pid))==='["setup","leaf"]'&&JSON.stringify(groups(r,y.pid))==='["setup","leaf"]'&&JSON.stringify(groups(r,z.pid))==='["setup","leaf","full"]'&&assertion(r,x.pid,'toy leaf x')?.pass===false&&assertion(r,y.pid,'toy leaf x')?.pass===true&&assertion(r,y.pid,'toy leaf y')?.pass===false&&assertion(r,z.pid,'toy leaf x')?.pass===true&&assertion(r,z.pid,'toy leaf y')?.pass===true&&assertion(r,z.pid,'toy full z')?.pass===false;
      }else{c.baseline=false;c.execution=false;}
      const bounds=scope?{normal:timerBounds(r,[n]),leaf:timerBounds(r,[x,y]),full:timerBounds(r,[z])}:undefined;
      const entryExit=r.obs.find(o=>o.kind==='exit'&&o.command.some((a:string)=>a.endsWith('scripts/check/mutate.ts'))&&!o.command.includes('--worker')&&o.command.includes('--jobs='+jobs));
      if(!c.envelope){checks.push(c);continue;}
      // Bad product payloads fail product assertions; observer/driver faults stay outside this catch.
      try {
      const report=r.segments[0].report,rows=report.rows,leaf=rows.find((q:Obj)=>JSON.stringify(q.route?.only)==='["leaf"]'),full=rows.find((q:Obj)=>q.route?.only===undefined);
      c.rows=rows.length===2&&leaf?.route.by==='test'&&JSON.stringify(leaf.route.executes)==='["setup","leaf"]'&&leaf.configuredIds.length===2&&leaf.configuredIds.includes('toy-x')&&leaf.configuredIds.includes('toy-y')&&leaf.actualUsers===2&&leaf.baselineStarted===1&&leaf.baselineSucceeded===1&&leaf.extraReuse===1&&leaf.observedReuse===1&&leaf.outsideBaseline===false&&leaf.observedIds.length===2&&leaf.missingIds.length===0&&leaf.notStartedIds.length===0&&full?.route.by==='test'&&JSON.stringify(full.route.executes)==='["setup","leaf","full"]'&&JSON.stringify(full.configuredIds)==='["toy-full"]'&&full.actualUsers===1&&full.baselineStarted===undefined&&full.baselineSucceeded===undefined&&full.extraReuse===undefined&&full.outsideBaseline===true;
      c.qualification=report.identity.state==='succeeded'&&report.complete===false;
      c.identity=report.identity.headSha===f.head&&report.identity.comparisonBaseSha===f.base&&report.identity.sourceIdentity===frozen&&report.identity.workers===jobs&&entryExit&&JSON.stringify(report.identity.command)===JSON.stringify(entryExit.command)&&report.identity.nodeVersion===entryExit.nodeVersion&&report.identity.platform===entryExit.platform&&report.identity.arch===entryExit.arch&&entryExit.workersEnv==='3';
      if(bounds){const {normal:nb,leaf:lb,full:fb}=bounds;
        c.times=leaf?.baselineTimes.succeeded.samples===1&&within(leaf.baselineTimes.succeeded.totalMs,nb)&&leaf.baselineTimes.failed.samples===0&&leaf.baselineTimes.incomplete.samples===0&&leaf.mutationTimes.caught.samples===2&&within(leaf.mutationTimes.caught.totalMs,lb)&&full?.mutationTimes.caught.samples===1&&within(full.mutationTimes.caught.totalMs,fb)&&['elsewhere','crashed','survived','incomplete'].every(k=>leaf.mutationTimes[k].samples===0&&full.mutationTimes[k].samples===0);
      }else c.times=false;
      } catch { c.envelope=false; }
      checks.push(c);
    }
    named('成本入口串行与双 worker 都保留完整 summary 外壳',checks.length===2&&checks.every(c=>c.envelope),'不能以缺段或异常完成代替报告');
    named('成本入口正常叶组基线实际完整全绿且先于施变',checks.every(c=>c.baseline===true),'独立 trace 核对依赖顺序断言数量与结束时点');
    named('成本入口指定失败归因与全量执行保持真实契约',checks.every(c=>c.execution===true),'所有 toy 值与指定断言结果来自验证者实际执行');
    named('成本入口组合实际使用成功基线复用与外层未知可分',checks.every(c=>c.rows===true),'自有目录手算：两叶条目复用一次正常基线，全量保持单列与未知');
    named('成本入口运行完整成功与成本观测不完整分别声明',checks.every(c=>c.qualification===true),'外层未观测不能使完整 caught 运行变失败');
    named('成本入口源码 Git 命令环境与生效并行身份独立核实',checks.every(c=>c.identity===true),'身份须含首次基线前未提交源字节且 command 对应真实 Node 进程');
    named('成本入口正常与施变计时分别落在独立启动结束范围',checks.every(c=>c.times===true),'启动证据来自 observer，不来自报告时间或 started');
    named('成本入口完整运行恢复原件并回收 worker 目录',checks.every(c=>c.restored===true),'源码相邻文件完整认领原件与 worker 收尾均须成立');
  } catch(e) {
    named('成本入口独立夹具资格',false,'（夹具）'+String(e));
  } finally {
    const living=[...owned].map(probe).filter(r=>!processEnded(r));
    for(const {pid} of living){try{process.kill(-pid,'SIGKILL');}catch{}try{process.kill(pid,'SIGKILL');}catch{}}
    const still=[...owned].map(probe).filter(r=>!processEnded(r));
    named('成本入口自有进程全部结束后才删除夹具',still.length===0&&!unknownTree,'（夹具）存活或未知进程树：'+JSON.stringify(still));
    if(still.length===0&&!unknownTree&&outer)fs.rmSync(outer,{recursive:true,force:true});
  }
});

// U9.j 入口按变异实际点名的用例拆组：零事件类断言所在的组依赖阳性组，读它真实跑出的结果；
// 造夹具和观察器共用，具名断言留在各自 group 回调里供清册归组（ADR-131）。
const reviewCliEntryCompleted = { positive: false, reject: false, collect: false, enrich: false, exit: false, render: false }
// 阳性组没跑或没跑完时保持 undefined；依赖它的组只认 true，不能把缺席当成已证明接线。
const reviewCliEntryPositive: { value?: boolean } = {}
const reviewCliEntryFixture = () => {
  const base = join(tmp, 'review-cli-entry')
  mkdirSync(base, { recursive: true })
  const clock = '2026-01-01T00:00:00.000Z'
  const manualName = 'manual-feedback.csv'
  const agentName = 'agent-review.json'
  const manualHeaders = 'round_id,platform,handle,manual_eligible,manual_adopted,manual_content_fit,manual_engagement,manual_comment_authenticity,manual_reject_reason,manual_note'
  const oldHeaders = ('tier,score,fit,fit_reason,platform,handle,nickname,followers,post_count,bio,email,email_verified,audience_geo_top,' +
    'metrics_account_followers,metrics_account_following,engagement_rate_followers,engagement_rate_views,median_views,median_engagements,view_rate,following_ratio,reach_consistency,median_post_gap_days,latest_post_at,days_since_last_post,activity_status,audience_quality_risk,audience_quality_reasons,tier_adjustments,collaboration_quote,implied_ecpm,implied_ecpe,metrics_observed_at,' +
    'cross_platform,linked_handle,profile_url,source_keyword,source_dimension,best_post_desc,outreach_draft,previously_recommended,discovery_sources,metrics_sample_scope').split(',')
  const addedHeaders = ('effective_priority,effective_priority_account_key,eligibility,adoption_priority,observed_content,work_evidence,natural_integration,mismatch_risk,brand_calibration_version,review_status,' +
    'manual_eligible,manual_adopted,manual_content_fit,manual_engagement,manual_comment_authenticity,manual_reject_reason,manual_note,manual_reviewed,manual_round_id,linked_agent_review,manual_feedback_accounts,outreach_subject').split(',')
  const calibration = (version = 'v1') => ({ version, target_creator_types: [], tone_aesthetic: [],
    natural_scenarios: [], negative_signals: [], sources: [] })
  const person = (handle: string, over: Record<string, unknown> = {}) => costPerson('tiktok', handle,
    { user_id: handle, email: null, source_tasks: [0], profile_url: `https://example.com/${handle}`, ...over })
  const review = (key: string, over: Record<string, unknown> = {}) => ({ account_keys: [key],
    eligibility: '合格', adoption_priority: '备选', observed_content: `内容 ${key}`,
    work_evidence: `作品 ${key}`, natural_integration: `植入 ${key}`, mismatch_risk: `风险 ${key}`,
    fit: '✅', fit_reason: `理由 ${key}`, brand_calibration_version: 'v1', reviewed_at: clock, ...over })
  const document = (reviews: Record<string, unknown> = {}, keys: string[] = []) => ({ version: 1,
    updated_at: clock, reviews, rounds: [{ round_id: 'frozen', created_at: clock, source: 'task.json',
      candidates: keys.map(account_key => ({ account_key, source_tasks: null })) }] })
  const put = (f: { taskDir: string }, name: string, value: unknown) =>
    writeFileSync(join(f.taskDir, name), typeof value === 'string' ? value : JSON.stringify(value))
  const manual = (...rows: unknown[][]) => manualHeaders + '\n' + rows.map(row => row.map(value =>
    `"${String(value).replaceAll('"', '""')}"`).join(',')).join('\n') + '\n'
  const row = (handle: string, adopted = '', over: Record<number, string> = {}) =>
    ['frozen', 'tiktok', handle, '', adopted, '', '', '', '', ''].map((v, i) => over[i] ?? v)
  const fixture = (name: string, people: any[] = [], taskOver: Record<string, unknown> = {}) => {
    const f = costFixture(`review-${name}`, knownCosts(1_000_000, []),
      { brand_calibration: calibration(), ...taskOver }, people)
    return { ...f, reserves: join(f.cwd, 'reserve.log'), armed: join(f.cwd, 'armed.log') }
  }
  const files = ['task.json', 'creators.json', 'creators.raw.json', agentName, manualName,
    'enrichment.json', 'kol.csv', 'kol.xlsx', 'meta.json', 'report.html']
  const snapshot = (f: { taskDir: string; cwd: string }) => [...files.map(name => join(f.taskDir, name)),
    join(f.cwd, 'memory', 'creators.json')].map(path => [path,
    existsSync(path) ? (statSync(path).isDirectory() ? 'directory' : readFileSync(path).toString('base64')) : null] as const)
  const unchanged = (before: ReturnType<typeof snapshot>) => before.every(([path, bytes]) =>
    bytes === (existsSync(path) ? (statSync(path).isDirectory() ? 'directory' : readFileSync(path).toString('base64')) : null))
  const stamp = (path: string): { bytes: string; mtime: number } | undefined => {
    try { return { bytes: readFileSync(path).toString('base64'), mtime: statSync(path).mtimeMs } } catch { return undefined }
  }
  const sameStamp = (path: string, before: ReturnType<typeof stamp>) => before !== undefined && isDeepStrictEqual(stamp(path), before)
  const budgetModule = pathToFileURL(resolve('scripts/lib/budget.ts')).href
  const fixtureImport = (cwd: string) => fixtureLoader(S('collect.ts'), env, cwd)
  const preload = join(base, 'observe-reserve.mjs')
  writeFileSync(preload, ["import { appendFileSync } from 'node:fs';",
    `import { Budget } from ${JSON.stringify(budgetModule)};`, 'const original = Budget.prototype.reserve;',
    'Budget.prototype.reserve = function(...args) {',
    "appendFileSync(process.env.REVIEW_RESERVE_LOG, 'reserve\\n'); return Reflect.apply(original, this, args); };",
    "appendFileSync(process.env.REVIEW_ARMED_LOG, 'armed\\n');"].join('\n'))
  const observed = (f: ReturnType<typeof fixture>) => costEnv(f.log, {
    REVIEW_RESERVE_LOG: f.reserves, REVIEW_ARMED_LOG: f.armed,
    NODE_OPTIONS: `--import ${JSON.stringify(fixtureImport(f.cwd))} ${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(preload).href)}`,
  })
  const noPaid = (f: ReturnType<typeof fixture>) => fileText(f.armed).includes('armed') &&
    fetchAttempts(f.log).length === 0 && fileText(f.reserves) === ''
  const entry = (command: string, f: ReturnType<typeof fixture>, budget = false) => [S(`${command}.ts`),
    command === 'collect' ? '--resume' : '--dir', f.taskDir, ...(budget ? ['--budget', '2'] : [])]
  return { base, clock, manualName, agentName, oldHeaders, addedHeaders, person, review, document, put, manual, row,
    fixture, snapshot, unchanged, stamp, sameStamp, observed, noPaid, entry }
}

group('review-cli-entry-positive', [], () => {
  const { agentName, person, review, document, put, fixture, observed, entry } = reviewCliEntryFixture()
  // Shared positive controls prove both interception points before any zero-event claim.
  const paidCollect = fixture('paid-collect', [], { target_count: 0, done: [], offsets: {}, pages: {}, answered: {}, found: {} })
  const pc = runBoth('评审入口 collect 阳性请求', entry('collect', paidCollect), paidCollect.cwd, { status: 4 }, observed(paidCollect))
  const paidEnrich = fixture('paid-enrich', [person('paid')])
  put(paidEnrich, agentName, document({ 'tiktok:paid': review('tiktok:paid') }, ['tiktok:paid']))
  const pe = runBoth('评审入口 enrich 阳性请求', entry('enrich', paidEnrich), paidEnrich.cwd, undefined, observed(paidEnrich))
  const positive = pc.ok && pe.ok && [paidCollect, paidEnrich].every(f =>
    fileText(f.armed).includes('armed') && fileText(f.reserves).includes('reserve') && fetchAttempts(f.log).length > 0)
  named('CLI 评审零费用观察器同接线阳性', positive, '未实际记录 reserve/fetch，阴性不能据此认领')
  reviewCliEntryPositive.value = positive
  reviewCliEntryCompleted.positive = true
})

group('review-cli-entry-reject', ['review-cli-entry-positive'], () => {
  const { manualName, agentName, person, review, document, put, manual, row, fixture, snapshot, unchanged, observed, noPaid, entry } = reviewCliEntryFixture()
  const positive = reviewCliEntryPositive.value === true
  // Cases are aggregated once: named tags do not execute repeatedly inside the matrix.
  const rejects: Array<{ command: string; kind: string; ok: boolean }> = []
  for (const command of ['collect', 'enrich', 'render']) {
    for (const kind of ['authority', 'snapshot', 'manual', 'future-authorized', 'conflict', 'read-error', 'raw-error', 'brand-task']) {
      const p = person('first', { linked_handle: 'instagram:second', followers: 1 })
      const f = fixture(`${command}-${kind}`, [p])
      const d: any = document({ 'tiktok:first': review('tiktok:first') }, ['tiktok:first', 'instagram:second'])
      let badFile = join(f.taskDir, agentName), diagnostic = 'eligibility'
      if (kind === 'authority') d.reviews['tiktok:first'].eligibility = 'invented'
      if (kind === 'snapshot') {
        d.rounds[0].candidates[0].source_tasks = [{ task_index: 0, keyword: 'changed', dimension: 'category', platform: 'tiktok' }]
        diagnostic = 'frozen'
      }
      put(f, agentName, d)
      if (kind === 'manual') { put(f, manualName, manual(row('outsider', 'yes'))); badFile = join(f.taskDir, manualName); diagnostic = 'outsider' }
      if (kind === 'future-authorized') { d.rounds[0].candidates = []; put(f, agentName, d); put(f, manualName, manual(row('first', 'yes'))); badFile = join(f.taskDir, manualName); diagnostic = 'first' }
      if (kind === 'conflict') {
        put(f, 'creators.json', [person('first', { followers: 1 })]) // Relationship is present only in intact raw evidence.
        put(f, manualName, manual(row('first', 'yes'), ['frozen', 'instagram', 'second', '', 'no', '', '', '', '', '']))
        badFile = join(f.taskDir, manualName); diagnostic = 'second'
      }
      if (kind === 'read-error') { mkdirSync(join(f.taskDir, manualName)); badFile = join(f.taskDir, manualName); diagnostic = '' }
      if (kind === 'raw-error') { put(f, 'creators.raw.json', '{'); badFile = join(f.taskDir, 'creators.raw.json'); diagnostic = '' }
      if (kind === 'brand-task') {
        put(f, 'task.json', { ...jsonFile(f.task), tasks: [{ keyword: '', dimension: 'category', platform: 'tiktok' }], brand_calibration: { version: 1 } })
        badFile = f.task; diagnostic = 'brand_calibration'
      }
      for (const name of ['kol.csv', 'kol.xlsx', 'meta.json', 'report.html']) put(f, name, `old-${name}`)
      const before = snapshot(f)
      const result = runBoth(`评审拒绝 ${command}/${kind}`, entry(command, f, command !== 'render'), f.cwd,
        { status: 2, soft: [0] }, observed(f))
      rejects.push({ command, kind, ok: result.ok && result.status === 2 && result.stderr.includes(badFile) &&
        result.stderr.includes(diagnostic) && (kind !== 'brand-task' || result.stderr.includes('keyword')) &&
        unchanged(before) && positive && noPaid(f) })
    }
  }
  named('CLI 三入口坏评审与人工先拒绝且零改额零写入', rejects.every(r => r.ok), JSON.stringify(rejects.filter(r => !r.ok)))

  const newBad = fixture('new-invalid')
  put(newBad, 'task.json', { ...jsonFile(newBad.task), tasks: [], brand_calibration: { version: 1 } })
  const newBefore = snapshot(newBad)
  const nb = runBoth('评审新任务输入拒绝', [resolve('scripts/collect.ts'), '--config', newBad.task], newBad.cwd,
    { status: 2, soft: [0] }, observed(newBad))
  named('CLI collect 新任务与品牌问题并报且不建输出', nb.ok && nb.status === 2 && nb.stderr.includes(newBad.task) &&
    nb.stderr.includes('tasks') && nb.stderr.includes('brand_calibration') && !existsSync(join(newBad.cwd, 'output')) &&
    unchanged(newBefore) && positive && noPaid(newBad), '漏报输入或新建副作用')

  const progress = fixture('bad-progress', [person('old')], { done: [0, 0], found: { 0: -1 } })
  const progressBefore = snapshot(progress)
  const pr = runBoth('评审入口坏断点', entry('collect', progress, true), progress.cwd, { status: 2, soft: [0] }, observed(progress))
  named('CLI collect 坏断点不被评审接线推迟', pr.ok && pr.status === 2 && pr.stderr.includes(progress.task) &&
    pr.stderr.includes('done') && pr.stderr.includes('found') && unchanged(progressBefore) && positive && noPaid(progress), '断点问题、费用或字节发生变化')
  reviewCliEntryCompleted.reject = true
})

group('review-cli-entry-collect', [], () => {
  const { agentName, person, fixture, put, document, stamp, sameStamp, observed, entry } = reviewCliEntryFixture()
  const legacyDraft = 'Hello {commission}\nold'
  const old = person('old', { source_tasks: undefined, fit: '⚠️', fit_reason: '旧理由', outreach_draft: legacyDraft })
  const grown = fixture('grow', [old])
  put(grown, 'creators.raw.json', [person('old'), person('new')])
  const rawBefore = jsonFile(join(grown.taskDir, 'creators.raw.json'))
  const gr = runBoth('评审续跑保全旧判断', entry('collect', grown), grown.cwd, undefined, observed(grown))
  const gd = jsonFile(join(grown.taskDir, agentName)), gp = jsonFile(join(grown.taskDir, 'creators.json'))
  named('CLI collect 旧兼容判断入正本且旧池新候选分轮', gr.ok && gd?.reviews?.['tiktok:old']?.fit === '⚠️' &&
    gd.reviews['tiktok:old'].outreach_draft === legacyDraft && gd.rounds?.length === 2 &&
    gd.rounds?.[0]?.candidates?.length === 1 && gd.rounds?.[0]?.candidates?.[0]?.account_key === 'tiktok:old' &&
    gd.rounds?.[0]?.candidates?.[0]?.source_tasks === null && gd.rounds?.[1]?.candidates?.[0]?.account_key === 'tiktok:new' &&
    gd.rounds?.[1]?.candidates?.[0]?.source_tasks?.[0]?.keyword === 'local' && Array.isArray(gp) && gp.find((p: any) => p.handle === 'old')?.fit === '⚠️' &&
    isDeepStrictEqual(jsonFile(join(grown.taskDir, 'creators.raw.json')), rawBefore), '旧评审丢失、历史来源回填、轮次合并或已有raw被清洗')
  const stable = stamp(join(grown.taskDir, agentName))
  const again = runBoth('评审续跑重复', entry('collect', grown), grown.cwd, undefined, observed(grown))
  named('CLI 正本无变化重复运行不改字节时间', again.ok && sameStamp(join(grown.taskDir, agentName), stable),
    stable ? '重复运行重写了正本' : '上一条未生成 agent-review.json，没有可比较的正本')

  const seed = fixture('missing-raw', [person('seed', { eligibility: '不合格', manual_adopted: 'yes',
    effective_priority: '优先联系', score: 99, tier: 'A', account_assessment: { stale: true }, fit_reason: 'stale projected reason' }),
    person('legacy', { fit_reason: 'genuine legacy reason', outreach_draft: 'Hello {commission}' })])
  unlinkSync(join(seed.taskDir, 'creators.raw.json'))
  const sr = runBoth('评审旧目录建立raw seed', entry('collect', seed), seed.cwd, undefined, observed(seed))
  const seeded = jsonFile(join(seed.taskDir, 'creators.raw.json'))?.[0]
  named('CLI 缺raw旧目录只清seed派生字段且保全旧判断', sr.ok && seeded?.handle === 'seed' && seeded?.email === null &&
    seeded?.source_tasks?.[0] === 0 && ['fit', 'fit_reason', 'eligibility', 'manual_adopted', 'effective_priority', 'score', 'tier', 'account_assessment'].every(k => !(k in seeded)) &&
    jsonFile(join(seed.taskDir, agentName))?.reviews?.['tiktok:legacy']?.fit_reason === 'genuine legacy reason' &&
    !jsonFile(join(seed.taskDir, agentName))?.reviews?.['tiktok:seed'], '身份原件丢失、派生值仍留raw或新投影冒充legacy')
  // 上面三条：续跑经累加器重建名单后，旧兼容判断与已存正本都不丢（ADR-130「两条入口认领欠条的去向」那一节）。
  criterion('D21.b')

  const authority = fixture('authority-removal', [person('deleted', { fit: '✅', fit_reason: 'stale', outreach_draft: 'stale',
    eligibility: '合格', adoption_priority: '优先联系', manual_adopted: 'yes', effective_priority: '优先联系' })])
  put(authority, agentName, document({}, ['tiktok:deleted']))
  const ar = runBoth('评审删除正本判断后续跑', entry('collect', authority), authority.cwd, undefined, observed(authority))
  const ap = jsonFile(join(authority.taskDir, 'creators.json'))?.[0]
  named('CLI 正本空reviews与人工删除不复活旧投影', ar.ok && ap?.review_status === '未评' && ap?.effective_priority === '待核实' &&
    ['fit', 'fit_reason', 'outreach_draft', 'eligibility', 'adoption_priority', 'manual_adopted'].every(k => !(k in ap)) &&
    Object.keys(jsonFile(join(authority.taskDir, agentName))?.reviews ?? {}).length === 0, '旧投影被迁回当前判断')
  criterion('D21.c')
  reviewCliEntryCompleted.collect = true
})

group('review-cli-entry-enrich', [], () => {
  const { manualName, agentName, person, review, document, put, manual, row, fixture, snapshot, unchanged, observed, entry } = reviewCliEntryFixture()
  const selected = fixture('enrich-selection', [person('wanted', { fit: '❌', linked_handle: 'INSTAGRAM:@other ' }),
    person('denied', { fit: '✅' }), person('stale', { fit: '❌', linked_handle: 'tiktok:denied' })])
  put(selected, agentName, document({ 'tiktok:wanted': review('tiktok:wanted'),
    'tiktok:denied': review('tiktok:denied', { fit: '❌' }),
    'tiktok:stale': review('tiktok:stale', { fit: '⚠️', brand_calibration_version: 'old' }) },
    ['tiktok:wanted', 'instagram:other', 'tiktok:denied', 'tiktok:stale']))
  put(selected, manualName, manual(row('denied', 'yes'), row('wanted', 'no')))
  const selectBefore = snapshot(selected).filter(([path]) => ![selected.task, join(selected.taskDir, 'enrichment.json')].includes(path))
  const selectEvents = join(selected.cwd, 'events.jsonl')
  const se = runBoth('评审选择公开样本请求', entry('enrich', selected), selected.cwd, undefined, {
    ...observed(selected), FAKE_FETCH_COST_EVENTS: selectEvents, FAKE_FETCH_COST_TASK: selected.task })
  const accounts = Object.keys(jsonFile(join(selected.taskDir, 'enrichment.json'))?.accounts ?? {}).sort()
  const queries = fileText(selectEvents).split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(e => e.kind === 'fetch')
  named('CLI enrich 正本fit与合法关联决定付费范围', se.ok && isDeepStrictEqual(accounts,
    ['instagram:other', 'tiktok:stale', 'tiktok:wanted']) && queries.some(e => e.query.unique_id === 'wanted') &&
    queries.some(e => e.query.unique_id === 'stale') && queries.some(e => e.query.username === 'other') &&
    !queries.some(e => e.query.unique_id === 'denied') && unchanged(selectBefore), '采用反馈改变付费范围或enrich写越界文件')
  reviewCliEntryCompleted.enrich = true
})

group('review-cli-entry-collect-exit', ['review-cli-entry-positive'], () => {
  const { clock, manualName, agentName, person, document, put, manual, row, fixture, snapshot, unchanged, observed, noPaid, entry } = reviewCliEntryFixture()
  const positive = reviewCliEntryPositive.value === true
  const late = fixture('late-relation', [person('future_sarah', { bio: undefined, email: undefined }),
    person('techwithsarah', { platform: 'instagram', bio: 'Profile already queried', email: null, bio_links: [] })])
  put(late, 'creators.raw.json', [...jsonFile(join(late.taskDir, 'creators.raw.json')), person('late_new')])
  put(late, agentName, document({}, ['tiktok:future_sarah', 'instagram:techwithsarah']))
  put(late, manualName, manual(row('future_sarah', 'yes'), ['frozen', 'instagram', 'techwithsarah', '', 'no', '', '', '', '', '']))
  const lateList = fileText(join(late.taskDir, 'creators.json')), lateManual = fileText(join(late.taskDir, manualName))
  const lateAgent = fileText(join(late.taskDir, agentName)), lateRounds = jsonFile(join(late.taskDir, agentName)).rounds
  const lr = runBoth('评审请求后发现关联冲突', entry('collect', late), late.cwd, { status: 2, soft: [0] }, observed(late))
  named('CLI 新发现关联冲突保留费用原件且不交付', lr.ok && lr.status === 2 && lr.stderr.includes(manualName) &&
    fetchAttempts(late.log).length > 0 && fileText(late.reserves).includes('reserve') && jsonFile(late.task)?.requests > 0 &&
    jsonFile(join(late.taskDir, 'creators.raw.json'))?.some((p: any) => p.bio?.includes('sarahbiz@example.com')) &&
    fileText(join(late.taskDir, 'creators.json')) === lateList && fileText(join(late.taskDir, manualName)) === lateManual &&
    fileText(join(late.taskDir, agentName)) === lateAgent && isDeepStrictEqual(jsonFile(join(late.taskDir, agentName))?.rounds, lateRounds) &&
    !existsSync(join(late.taskDir, 'kol.csv')) && !existsSync(join(late.cwd, 'memory', 'creators.json')), '已付费证据丢失或冲突仍交付')
  // 402 收尾修复第 2 项：收尾投影抛评审输入错误（退 2）时，stdout 不出汇总（ADR-193 第一节）
  named('collect 收尾投影发现评审输入冲突以退出码 2 结束，stdout 不出汇总',
    lr.ok && lr.status === 2 && lr.stdout.trim() === '', `退出=${lr.status}，stdout=${lr.stdout.slice(0, 200)}`)

  const save = fixture('save-failure', [person('old')])
  put(save, agentName, { version: 1, updated_at: clock, reviews: {}, rounds: [] })
  const saveBefore = snapshot(save)
  chmodSync(join(save.taskDir, agentName), 0o444)
  let sf: ReturnType<typeof runBoth>
  try { sf = runBoth('评审正本真实只读保存失败', entry('collect', save), save.cwd, { status: 6, soft: [0, 1, 2, 3, 4, 7] }, observed(save)) }
  finally { chmodSync(join(save.taskDir, agentName), 0o644) }
  named('CLI 正本保存失败退出6且不提前覆盖名单', sf!.ok && sf!.status === 6 && sf!.stderr.includes(agentName) &&
    !/断点.*已保存|已保存.*断点|已存好|预算不足|不够付下一次/.test(sf!.stderr) && unchanged(saveBefore) && positive && noPaid(save), '保存失败伪装输入、预算或成功')
  const stop = fixture('budget-stop', [], { budget_usd: 0, ...knownCosts(0, []), done: [], offsets: {}, answered: {}, found: {}, pages: {} })
  const bs = runBoth('评审入口预算不足断点', entry('collect', stop), stop.cwd, { status: 3, soft: [0, 1, 2, 4, 5, 6, 7] }, observed(stop))
  named('CLI 预算不足仍退出3保存真实断点', bs.ok && bs.status === 3 && bs.stderr.includes('✅ 进度已存好') && jsonFile(stop.task)?.done?.length === 0 &&
    jsonFile(stop.task)?.requests === 0 && fetchAttempts(stop.log).length === 0 && fileText(stop.armed).includes('armed') && positive,
    '预算状态被输入或保存错误掩盖、或请求提前发出')
  reviewCliEntryCompleted.exit = true
  collectWrapUpDone.reviewExit = true
})

// 402 收尾修复第 2 项：收尾那一路（冻结候选、投影、保存评审正本、写名单）抛出时不出汇总，退出码按评审输入 2、
// 保存失败 6 分（ADR-193 第一节）。上一组的只读正本在开跑前那次保存就失败；这里让开跑前没有可存的变化
// （正本已冻着名单里的人），只有收尾冻结累加器里多出来的那人时才真去写，失败才落在收尾。
group('review-cli-entry-collect-wrapup', ['review-cli-entry-positive'], () => {
  const { agentName, person, document, put, fixture, observed, entry } = reviewCliEntryFixture()
  const positive = reviewCliEntryPositive.value === true
  const noSummary = (r: ReturnType<typeof runBoth>) => r.stdout.trim() === ''
  const staged = (name: string) => {
    const f = fixture(name, [person('kept')])
    put(f, 'creators.raw.json', [person('kept'), person('wrapup_new')])
    put(f, agentName, document({}, ['tiktok:kept']))
    return f
  }

  const review = staged('wrapup-review-save')
  const reviewAgent = fileText(join(review.taskDir, agentName)), reviewList = fileText(join(review.taskDir, 'creators.json'))
  chmodSync(join(review.taskDir, agentName), 0o444)
  let rs: ReturnType<typeof runBoth>
  try { rs = runBoth('收尾保存评审正本失败', entry('collect', review), review.cwd, { status: 6, soft: [0, 1, 2, 3, 4, 5, 7] }, observed(review)) }
  finally { chmodSync(join(review.taskDir, agentName), 0o644) }
  named('collect 收尾保存评审正本失败以退出码 6 结束（不是其余错误的 1），stdout 不出汇总',
    rs!.ok && rs!.status === 6 && noSummary(rs!) && rs!.stderr.includes(agentName) && positive,
    `退出=${rs!.status}，stdout=${rs!.stdout.slice(0, 200)}`)
  // 开跑前那次保存若失败，同样退 6、点名正本、两份文件不变；能分开两次的是「续跑 … 已完成」那句 ——
  // collect 只在开跑前那次保存成功之后才打它。
  named('收尾保存评审正本失败的夹具确实走到收尾：开跑前那次保存已过（打出续跑那句），正本与名单都没被改',
    rs!.ok && /续跑 .* —— 已完成 /.test(rs!.stderr) && fileText(join(review.taskDir, agentName)) === reviewAgent &&
    fileText(join(review.taskDir, 'creators.json')) === reviewList, '正本或名单被改，或失败不在收尾那次保存')

  const list = staged('wrapup-list-save')
  const listAgent = fileText(join(list.taskDir, agentName)), listList = fileText(join(list.taskDir, 'creators.json'))
  chmodSync(join(list.taskDir, 'creators.json'), 0o444)
  let ls: ReturnType<typeof runBoth>
  try { ls = runBoth('收尾写名单失败', entry('collect', list), list.cwd, { status: 6, soft: [0, 1, 2, 3, 4, 5, 7] }, observed(list)) }
  finally { chmodSync(join(list.taskDir, 'creators.json'), 0o644) }
  named('collect 收尾写名单失败以退出码 6 结束（不是其余错误的 1），stdout 不出汇总',
    ls!.ok && ls!.status === 6 && noSummary(ls!) && ls!.stderr.includes('creators.json') && positive,
    `退出=${ls!.status}，stdout=${ls!.stdout.slice(0, 200)}`)
  named('收尾写名单失败的夹具确实走到写名单：收尾那次正本已存下新人，名单原样',
    ls!.ok && fileText(join(list.taskDir, agentName)) !== listAgent &&
    fileText(join(list.taskDir, agentName)).includes('tiktok:wrapup_new') &&
    fileText(join(list.taskDir, 'creators.json')) === listList, '失败不在写名单那一步')

  collectWrapUpDone.reviewWrapup = true
})

group('review-cli-entry-render', [], () => {
  const { base, clock, manualName, agentName, oldHeaders, addedHeaders, person, review, document, put, manual, row, fixture, stamp, sameStamp, observed, entry } = reviewCliEntryFixture()
  // Independent readers consume actual files; none import production rows, parsers or writers.
  const csvRead = (text: string): string[][] | undefined => {
    const result: string[][] = [], fields: string[] = []; let cell = '', quoted = false
    for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
      const c = text[i]
      if (c === '"') { if (quoted && text[i + 1] === '"') { cell += '"'; i++ } else quoted = !quoted }
      else if (!quoted && (c === ',' || c === '\n')) { fields.push(cell); cell = ''; if (c === '\n') { result.push(fields.splice(0)); } }
      else if (!quoted && c === '\r' && text[i + 1] === '\n') continue
      else cell += c
    }
    if (quoted) return undefined
    if (cell || fields.length) { fields.push(cell); result.push(fields) }
    return result
  }
  const decode = (value: string) => value.replace(/&#(x[0-9a-f]+|\d+);|&(amp|lt|gt|quot|apos);/gi, (_, n, entity) =>
    n ? String.fromCodePoint(n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : Number(n)) : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as any)[entity])
  const xlsxRead = (path: string, width = oldHeaders.length + addedHeaders.length) => {
    try {
      const bytes = readFileSync(path), entries: Record<string, string> = {}; let offset = 0
      while (bytes.readUInt32LE(offset) === 0x04034b50) {
        const method = bytes.readUInt16LE(offset + 8), size = bytes.readUInt32LE(offset + 18)
        const nameLen = bytes.readUInt16LE(offset + 26), extra = bytes.readUInt16LE(offset + 28), start = offset + 30 + nameLen + extra
        const name = bytes.subarray(offset + 30, offset + 30 + nameLen).toString(), data = bytes.subarray(start, start + size)
        if (method !== 0 && method !== 8) return undefined
        entries[name] = (method === 8 ? inflateRawSync(data) : data).toString(); offset = start + size
      }
      const texts = (xml: string) => [...xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(m => decode(m[1])).join('')
      const shared = [...(entries['xl/sharedStrings.xml'] ?? '').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(m => texts(m[1]))
      const names = [...entries['xl/workbook.xml'].matchAll(/<sheet\b[^>]*\bname="([^"]+)"/g)].map(m => decode(m[1]))
      return names.map((name, i) => ({ name, rows: [...entries[`xl/worksheets/sheet${i + 1}.xml`].matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map(r => {
        const cells = Array<string>(width).fill(''); let nextColumn = 0
        for (const c of r[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
          const reference = c[1].match(/\br=(["'])([A-Z]+)\d+\1/i)?.[2]
          const column = reference ? [...reference.toUpperCase()].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1 : nextColumn
          nextColumn = column + 1
          const v = c[2].match(/<v\b[^>]*>([\s\S]*?)<\/v>/)?.[1]
          const type = c[1].match(/\bt=(["'])(.*?)\1/)?.[2]
          cells[column] = type === 'inlineStr' ? texts(c[2]) : type === 's' ? shared[Number(v)] :
            type === 'b' ? (v === '1' ? 'true' : v === '0' ? 'false' : decode(v ?? '')) : decode(v ?? '')
        }
        return cells
      }) }))
    } catch { return undefined }
  }
  const htmlRead = (html: string) => {
    const scopes: Array<{ kind: string; key: string; priority?: string; fields: Record<string, string> }> = []
    const stack: Array<{ tag: string; scope?: typeof scopes[number]; field?: string }> = []
    for (const token of html.match(/<[^>]*>|[^<]+/g) ?? []) {
      if (token.startsWith('</')) { const tag = token.slice(2).match(/^\w+/)?.[0]; while (stack.length) if (stack.pop()?.tag === tag) break }
      else if (token.startsWith('<')) {
        const tag = token.slice(1).match(/^\w+/)?.[0]; if (!tag) continue
        const attrs = Object.fromEntries([...token.matchAll(/([\w-]+)="([^"]*)"/g)].map(m => [m[1], decode(m[2])]))
        let scope: typeof scopes[number] | undefined
        if (attrs['data-review-kind']) { scope = { kind: attrs['data-review-kind'], key: attrs['data-account-key'], priority: attrs['data-priority-account-key'], fields: {} }; scopes.push(scope) }
        stack.push({ tag, scope, field: attrs['data-review-field'] })
      } else {
        const scope = [...stack].reverse().find(s => s.scope)?.scope, field = [...stack].reverse().find(s => s.field)?.field
        if (scope && field) scope.fields[field] = (scope.fields[field] ?? '') + decode(token)
      }
    }
    return scopes
  }
  if (!isDeepStrictEqual(csvRead('a,b\r\n"x""y","z\nq"\r\n'), [['a', 'b'], ['x"y', 'z\nq']])) {
    failed++; console.error(`  ✗ 评审独立CSV读回器${SELFCHECK_FIXTURE_MARK}：机械控制失败`); return
  }
  const readerZip = join(base, 'reader-control.zip'), chunks: Buffer[] = []
  for (const [name, text] of [['xl/workbook.xml', '<workbook><sheet name="one"/></workbook>'],
    ['xl/worksheets/sheet1.xml', '<worksheet><row><c r="A1" t="inlineStr"><is><t>x&amp;y</t></is></c><c r="C1"><v>0</v></c><c r="D1" t="b"><v>0</v></c><c r="E1" t="b"><v>1</v></c></row></worksheet>']]) {
    const h = Buffer.alloc(30), n = Buffer.from(name), data = Buffer.from(text)
    h.writeUInt32LE(0x04034b50); h.writeUInt32LE(data.length, 18); h.writeUInt16LE(n.length, 26); chunks.push(h, n, data)
  }
  writeFileSync(readerZip, Buffer.concat([...chunks, Buffer.alloc(4)]))
  if (!isDeepStrictEqual(xlsxRead(readerZip, 6), [{ name: 'one', rows: [['x&y', '', '0', 'false', 'true', '']] }])) {
    failed++; console.error(`  ✗ 评审独立ZIP读回器${SELFCHECK_FIXTURE_MARK}：机械控制失败`); return
  }

  const note = ' ,"人工 <script>danger</script>"\n原文 ', evidence = '作品,"证据"\n<b>不可执行</b>'
  const draft = 'Hello {creator_name},\nPlease confirm {commission} & {warranty}.'
  const rendered = fixture('formats', [person('main', { linked_handle: 'InStAgRaM: @LiNkEd ', fit: '✅', email: 'main@example.com' }),
    person('alpha', { email: 'alpha@example.com' }), person('stale', { email: 'stale@example.com' }),
    person('excluded', { audience_geo: { US: 0.1 } }),
    person('negative', { email: 'negative@example.com' }), person('contacted'), person('linked_blocked', { linked_handle: 'INSTAGRAM:@blocked ' })])
  const keys = ['main', 'alpha', 'stale', 'excluded', 'negative', 'contacted', 'linked_blocked'].map(h => `tiktok:${h}`).concat('instagram:linked', 'instagram:blocked')
  put(rendered, agentName, document({ 'tiktok:alpha': review('tiktok:alpha', { work_evidence: evidence, outreach_draft: draft }),
    'tiktok:stale': review('tiktok:stale', { fit: '❌', brand_calibration_version: 'old', adoption_priority: '优先联系' }),
    'tiktok:excluded': review('tiktok:excluded', { brand_calibration_version: 'old' }),
    'tiktok:negative': review('tiktok:negative', { fit: '❌', adoption_priority: '暂不采用' }),
    'instagram:linked': review('instagram:linked', { work_evidence: evidence }) }, keys))
  put(rendered, manualName, manual(row('main', '', { 9: ' ' }), ['frozen', 'instagram', 'linked', 'unknown', 'yes', '', '', '', '', note],
    row('contacted', 'yes'), row('linked_blocked', 'yes')))
  const memory = (platform: string, handle: string, over: Record<string, unknown> = {}) => ({ platform, handle, nickname: handle, followers: 10000,
    first_seen: clock, recommendations: [], contacted: false, replied: false, blocked: false, note: '', ...over })
  writeFileSync(join(rendered.cwd, 'memory', 'creators.json'), JSON.stringify({ version: 1, updated_at: clock, creators: {
    'tiktok:contacted': memory('tiktok', 'contacted', { contacted: true }), 'instagram:blocked': memory('instagram', 'blocked', { blocked: true }),
    'tiktok:alpha': memory('tiktok', 'alpha', { recommendations: [{ date: clock, product: jsonFile(rendered.task).product, keyword: 'local', task: 'task' }] }),
  } }))
  const authoritative = stamp(join(rendered.taskDir, agentName)), rawRender = stamp(join(rendered.taskDir, 'creators.raw.json'))
  const manualRender = stamp(join(rendered.taskDir, manualName))
  const rr = runBoth('评审真实三格式交付', entry('render', rendered), rendered.cwd, undefined, observed(rendered))
  const listRead = jsonFile(join(rendered.taskDir, 'creators.json'))
  const delivered: any[] = Array.isArray(listRead) && listRead.every(p => p && typeof p === 'object') ? listRead : [], by = Object.fromEntries(delivered.map(p => [p.handle, p]))
named('CLI render 阳性合法关联字段按账号契约规范化', rr.ok && by.main?.linked_handle === 'instagram:linked',
  '当前合法异平台关联 InStAgRaM: @LiNkEd 必须输出 instagram:linked；无联系阳性不得遗漏关联或保留原拼写')
  named('CLI render 当前memory不能被人工采用恢复', rr.ok && !by.contacted && !by.linked_blocked && !!by.alpha &&
    jsonFile(join(rendered.taskDir, 'meta.json'))?.memory_status === 'ok', '主或关联联系状态未复核、或同任务推荐被误删')
  named('CLI render 待重评基础B仍经过地域排除', rr.ok && by.stale?.tier === 'B' && !by.excluded &&
    by.negative?.tier === 'C' && by.main?.tier === 'B' && by.alpha?.tier === 'A', '基础分层或最终地域处理被重新分层覆盖')
  const csv = csvRead(fileText(join(rendered.taskDir, 'kol.csv'))), book = xlsxRead(join(rendered.taskDir, 'kol.xlsx'))
  const html = fileText(join(rendered.taskDir, 'report.html')), scopes = htmlRead(html), headers = [...oldHeaders, ...addedHeaders]
  const reportText = decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ')
  const csvRows = csv?.slice(1).map(row => Object.fromEntries(headers.map((h, i) => [h, row[i]]))) ?? []
  const csvBy = Object.fromEntries(csvRows.map(row => [row.handle, row]))
  const cellJson = (value: string | undefined) => { try { return JSON.parse(value ?? 'null') } catch { return undefined } }
  const { account_keys: aliases, reviewed_at: reviewedAt, brand_calibration_version: calibrationVersion, ...linkedValues } = review('instagram:linked', { work_evidence: evidence })
  const linkedExpected = { account_key: 'instagram:linked', review_status: '已评', ...linkedValues }
  const manualExpected = [{ round_id: 'frozen', platform: 'tiktok', handle: 'main', account_key: 'tiktok:main', line_number: 2, manual_note: ' ' },
    { round_id: 'frozen', platform: 'instagram', handle: 'linked', account_key: 'instagram:linked', line_number: 3,
      manual_eligible: 'unknown', manual_adopted: 'yes', manual_note: note }]
  const expectedOrder = ['main', 'alpha', 'stale', 'negative']
  named('CLI 新CSV与HTML按当前有效建议再按最终层级排序', rr.ok && isDeepStrictEqual(csvRows.map(r => r.handle), expectedOrder) &&
    isDeepStrictEqual(scopes.filter(s => s.kind === 'effective').map(s => s.key), expectedOrder.map(h => `tiktok:${h}`)), '排序采用过期判断或HTML仍按旧层级优先')
  named('CLI 实际XLSX仅三层表且与CSV原值一致', rr.ok && book?.length === 3 && book.every((s, i) => s.name.startsWith(`${'ABC'[i]}级`) &&
    isDeepStrictEqual(s.rows[0], headers) && isDeepStrictEqual(s.rows.slice(1), csv?.slice(1).filter(r => r[0] === 'ABC'[i]))) &&
    isDeepStrictEqual(csv?.[0], headers) && Array.isArray(csv) && csv.every(r => r.length === headers.length) &&
    fileText(join(rendered.taskDir, 'kol.csv')).charCodeAt(0) === 0xfeff, '完整旧前缀、新22列（U9 的 21 列与主题列）、层内排序或独立读回内容不一致')
  const field = (kind: string, key: string, name: string) => scopes.find(s => s.kind === kind && s.key === key)?.fields[name]
  named('CLI 三格式主关联评审与空白unknown保持各自身份', rr.ok && csvBy.main?.review_status === '未评' &&
    csvBy.main?.work_evidence === '' && csvBy.main?.manual_eligible === '' && csvBy.main?.manual_reviewed === 'false' &&
    csvBy.main?.effective_priority === '优先联系' && csvBy.main?.effective_priority_account_key === 'instagram:linked' &&
    isDeepStrictEqual(cellJson(csvBy.main?.linked_agent_review), linkedExpected) &&
    isDeepStrictEqual(cellJson(csvBy.main?.manual_feedback_accounts), manualExpected) &&
    by.main?.manual_feedback_accounts?.[1]?.manual_eligible === 'unknown' && by.main?.manual_feedback_accounts?.[1]?.manual_note === note &&
    field('agent', 'tiktok:main', 'work_evidence') === '未填写' && field('agent', 'instagram:linked', 'work_evidence') === evidence &&
    field('manual', 'tiktok:main', 'manual_eligible') === '未填写' && field('manual', 'instagram:linked', 'manual_eligible') === 'unknown' &&
    scopes.find(s => s.kind === 'effective' && s.key === 'tiktok:main')?.priority === 'instagram:linked', '跨平台补造主结论或人工原值丢失')
  named('CLI 三格式转义占位符历史建议及数据边界保留', rr.ok && csvBy.alpha?.work_evidence === evidence && csvBy.alpha?.outreach_draft === draft &&
    field('agent', 'tiktok:alpha', 'work_evidence') === evidence && !html.includes('<script>danger</script>') && decode(html).includes(draft) &&
    csvBy.stale?.review_status === '待重评' && csvBy.stale?.adoption_priority === '优先联系' && csvBy.stale?.effective_priority === '待核实' &&
    html.includes('历史建议（待重评，仅展示）') && /邮箱.*未.*验证/.test(html) && /无法确认.*粉丝/.test(html) &&
    csvBy.alpha?.median_views === '未查询' && jsonFile(join(rendered.taskDir, 'meta.json'))?.capabilities?.public_post_sample?.measured === 0 && /估算/.test(reportText) &&
    /(?:不是|并非|不代表|不等于|不能视为)[^。！？]{0,40}(?:实际|真实)[^。！？]{0,16}账单/.test(reportText) && jsonFile(join(rendered.taskDir, 'meta.json'))?.enriched === false &&
    sameStamp(join(rendered.taskDir, agentName), authoritative) && sameStamp(join(rendered.taskDir, manualName), manualRender) &&
    sameStamp(join(rendered.taskDir, 'creators.raw.json'), rawRender), '文本损坏、过期建议冒充当前或边界/磁盘所有权丢失')
  // 重复交付：旧名单里的过期 fit 不定层级，正本已存的证据与草稿照样交付（ADR-130「两条入口认领欠条的去向」那一节）。
  criterion('D21.c')

  const empty = fixture('empty-tiers', [person('only', { email: 'only@example.com' })])
  put(empty, agentName, document({ 'tiktok:only': review('tiktok:only') }, ['tiktok:only']))
  const er = runBoth('评审空层仍真实写表', entry('render', empty), empty.cwd, undefined, observed(empty))
  const eb = xlsxRead(join(empty.taskDir, 'kol.xlsx'))
  named('CLI 新XLSX仍保留两个空层', er.ok && eb?.length === 3 && eb[0].rows.length === 2 &&
    eb.slice(1).every(s => s.name.endsWith('(0)') && s.rows.length === 1 && isDeepStrictEqual(s.rows[0], headers)), '空层消失或增加全部表')

  // Hand oracle: eight comparable peers have view_rate=.1 and follower engagement=.01;
  // risk has .0001 and 0 respectively, so both are below P10 and high must demote stale base B to C.
  const riskPeople = ['risk', ...Array.from({ length: 8 }, (_, i) => `peer${i}`)].map(h => person(h, { following: 100, fit: '❌' }))
  const risk = fixture('stale-risk', riskPeople)
  put(risk, agentName, document(Object.fromEntries(riskPeople.map(p => [`tiktok:${p.handle}`, review(`tiktok:${p.handle}`,
    p.handle === 'risk' ? { fit: '⚠️', brand_calibration_version: 'old' } : { fit: '✅' })])), riskPeople.map(p => `tiktok:${p.handle}`)))
  put(risk, 'enrichment.json', { version: 1, updated_at: clock, accounts: Object.fromEntries(riskPeople.map(p => [`tiktok:${p.handle}`,
    { platform: 'tiktok', handle: p.handle, followers: 10000, following: 100, sample: { status: 'measured',
      source: { kind: 'public_api', provider: 'TikHub', endpoint: TT_POSTS }, observed_at: clock, sample_size: 12, basis: '独立公开作品夹具',
      value: Array.from({ length: 12 }, (_, i) => ({ id: `tiktok:${p.handle}-${i}`, views: p.handle === 'risk' ? 1 : 1000,
        likes: p.handle === 'risk' ? 0 : 100, comments: 0, shares: 0, published_at: `2025-12-${String(20 + i).padStart(2, '0')}T00:00:00.000Z` })) } }])) })
  const rk = runBoth('评审待重评风险顺序', entry('render', risk), risk.cwd, undefined, observed(risk))
  const riskRead = jsonFile(join(risk.taskDir, 'creators.json'))
  const riskResult = Array.isArray(riskRead) ? riskRead.find((p: any) => p?.handle === 'risk') : undefined
  const riskReportText = decode(fileText(join(risk.taskDir, 'report.html')).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ')
  const deniesFakeRate = /(?:不是|并非|不代表|不等于|不能(?:视为|当作|证明|确认)|无法(?:证明|确认))[^。！？；]{0,40}假粉(?:率|比例)|假粉(?:率|比例)[^。！？；]{0,24}(?:未(?:核实|验证)|不可(?:测|确认)|无法(?:证明|确认))/.test(riskReportText)
  const deniesSales = /(?:不是|并非|不代表|不等于|不能(?:代表|证明|确认)|无法(?:证明|确认))[^。！？；]{0,40}带货效果|带货效果[^。！？；]{0,24}(?:未(?:核实|验证)|无法(?:证明|确认))/.test(riskReportText)
  const assertsFakeRate = /(?:已核(?:实)?|已确认|已验证)[^。！？；]{0,12}假粉(?:率|比例)/.test(riskReportText)
  named('CLI 待重评基础B后公开高风险仍降C保留候选', rk.ok && riskResult?.review_status === '待重评' &&
    riskResult?.fit === '⚠️' && riskResult?.tier === 'C' && riskResult?.account_assessment?.metrics?.audience_quality_risk?.value?.level === 'high' &&
    deniesFakeRate && deniesSales && !assertsFakeRate, '新导出或评审路径恢复基础B、高风险误删候选，或公开风险边界丢失')
  reviewCliEntryCompleted.render = true
})

// 旧组名保留为完整入口：依赖六组全部跑完才认领 U9.j；读回器机械控制失败提前返回的组不算跑完。
group('review-cli-entry', ['review-cli-entry-positive', 'review-cli-entry-reject', 'review-cli-entry-collect',
  'review-cli-entry-enrich', 'review-cli-entry-collect-exit', 'review-cli-entry-render'], () => {
  if (Object.values(reviewCliEntryCompleted).every(Boolean)) criterion('U9.j')
})

// D6.aa 整条映射：一种收尾一跑的那组，加上收尾时评审文件有问题（退 2）、收尾保存评审正本或名单失败（退 6）那两组，
// 都跑完才认领（ADR-259）。负片 by: selfcheck 的 M-D6-bo 起那几条点着这三组里的具名断言
group('collect-wrap-up-claim', ['collect-wrap-up-mapping', 'review-cli-entry-collect-exit', 'review-cli-entry-collect-wrapup'], () => {
  if (Object.values(collectWrapUpDone).every(Boolean)) criterion('D6.aa')
})

group('render-raw-memory', [], () => {
  const xmlText = (s: string) => s.replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (_, n: string) =>
    String.fromCodePoint(n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : Number(n)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, n: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[n as 'amp'])
  const csvRows = (source: string): string[][] => {
    const rows: string[][] = []; let row: string[] = [], cell = '', quoted = false
    for (let i = source.charCodeAt(0) === 0xfeff ? 1 : 0; i < source.length; i++) {
      const c = source[i]
      if (c === '"') { if (quoted && source[i + 1] === '"') { cell += '"'; i++ } else quoted = !quoted }
      else if (!quoted && (c === ',' || c === '\n' || c === '\r')) {
        row.push(cell); cell = ''
        if (c !== ',') { rows.push(row); row = []; if (c === '\r' && source[i + 1] === '\n') i++ }
      } else cell += c
    }
    if (quoted) throw new Error('independent CSV readback: unclosed quote')
    if (cell || row.length) { row.push(cell); rows.push(row) }
    return rows
  }
  const unzip = (bytes: Buffer): Map<string, string> => {
    const entries = new Map<string, string>(), lower = Math.max(0, bytes.length - 65557); let end = bytes.length - 22
    while (end >= lower && bytes.readUInt32LE(end) !== 0x06054b50) end--
    if (end < lower) throw new Error('independent XLSX readback: missing ZIP directory')
    let at = bytes.readUInt32LE(end + 16)
    for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
      if (bytes.readUInt32LE(at) !== 0x02014b50) throw new Error('invalid ZIP directory entry')
      const method = bytes.readUInt16LE(at + 10), size = bytes.readUInt32LE(at + 20)
      const nameLen = bytes.readUInt16LE(at + 28), extraLen = bytes.readUInt16LE(at + 30), commentLen = bytes.readUInt16LE(at + 32)
      const local = bytes.readUInt32LE(at + 42), name = bytes.subarray(at + 46, at + 46 + nameLen).toString('utf8')
      if (bytes.readUInt32LE(local) !== 0x04034b50) throw new Error('invalid ZIP local entry')
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
      const data = bytes.subarray(start, start + size)
      if (method !== 0 && method !== 8) throw new Error('unsupported ZIP compression')
      entries.set(name, (method === 8 ? inflateRawSync(data) : data).toString('utf8'))
      at += 46 + nameLen + extraLen + commentLen
    }
    return entries
  }
  const cellsText = (s: string) => Array.from(s.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g), m => xmlText(m[1])).join('')
  const xlsxRows = (path: string): string[][][] => {
    const entries = unzip(readFileSync(path)), shared = Array.from((entries.get('xl/sharedStrings.xml') ?? '').matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g), m => cellsText(m[1]))
    return Array.from(entries).filter(([name]) => /^xl\/worksheets\/sheet[0-9]+\.xml$/.test(name)).map(([, xml]) =>
      Array.from(xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g), m => {
        const row: string[] = []
        for (const c of m[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
          const ref = /\br="([A-Z]+)[0-9]+"/.exec(c[1]); if (!ref) throw new Error('XLSX cell has no position')
          const col = Array.from(ref[1]).reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1
          const value = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(c[2])
          row[col] = /\bt="s"/.test(c[1]) ? shared[Number(value?.[1])] : /\bt="inlineStr"/.test(c[1]) ? cellsText(c[2]) : value ? xmlText(value[1]) : ''
        }
        return row
      }))
  }
  const key = (p: { platform: string; handle: string }) => `${p.platform.toLowerCase()}:${p.handle.trim().replace(/^@/, '').toLowerCase()}`
  const fromRows = (rows: string[][]) => rows.slice(1).map(row => Object.fromEntries(rows[0].map((h, i) => [h, row[i]])))
  const exported = (dir: string) => {
    const csv = fromRows(csvRows(readFileSync(join(dir, 'kol.csv'), 'utf8'))), xlsx = xlsxRows(join(dir, 'kol.xlsx')).flatMap(fromRows)
    const html = readFileSync(join(dir, 'report.html'), 'utf8')
    const htmlKeys = Array.from(html.matchAll(/<[^>]*\bdata-review-kind="effective"[^>]*>/g), m => {
      const account = /\bdata-account-key="([^"]+)"/.exec(m[0]); if (!account) throw new Error('HTML effective block has no account')
      return xmlText(account[1])
    })
    return { json: jsonFile(join(dir, 'creators.json')), csv, xlsx, html, htmlKeys }
  }
  const exact = (actual: string[], wanted: string[]) => isDeepStrictEqual([...actual].sort(), [...wanted].sort())
  const identities = (out: ReturnType<typeof exported>, wanted: string[]) => Array.isArray(out.json)
    && exact(out.json.map(key), wanted) && exact(out.csv.map(p => key(p as { platform: string; handle: string })), wanted)
    && exact(out.xlsx.map(p => key(p as { platform: string; handle: string })), wanted) && exact(out.htmlKeys, wanted)
  const person = (platform: string, handle: string, over: Record<string, unknown> = {}) => costPerson(platform, handle, { bio_links: [], followers: 12000, ...over })
  const memoryEntry = (platform: string, handle: string, over: Record<string, unknown> = {}) => ({
    platform, handle, nickname: handle, followers: 12000, first_seen: '2026-01-01', recommendations: [], contacted: false, replied: false, blocked: false, note: '', ...over,
  })
  const make = (name: string, people: ReturnType<typeof person>[], raw: ReturnType<typeof person>[], memory: Record<string, unknown> | string, manualYes = false) => {
    const f = costFixture(name, knownCosts(1000000, []), { memory_status: 'ok' }, people)
    writeFileSync(join(f.taskDir, 'creators.raw.json'), JSON.stringify(raw, null, 2) + '\n')
    const accounts = Array.from(new Map([...people, ...raw].map(p => [key(p), p])).keys())
    const reviews = Object.fromEntries(accounts.map(k => [k, { account_keys: [k], eligibility: '合格', adoption_priority: '优先联系',
      observed_content: `observed ${k}`, work_evidence: `work ${k}`, natural_integration: `integration ${k}`, mismatch_risk: `risk ${k}`, fit: '✅' }]))
    if (name === 'raw-memory-guards') reviews['tiktok:alias_only'].account_keys.push('tiktok:alias_marker')
    writeFileSync(join(f.taskDir, 'agent-review.json'), JSON.stringify({ version: 1, updated_at: '2026-01-01', reviews,
      rounds: [{ round_id: 'r1', created_at: '2026-01-01', source: 'task.json', candidates: accounts.map(account_key => ({ account_key, source_tasks: null })) }] }, null, 2) + '\n')
    writeFileSync(join(f.taskDir, 'manual-feedback.csv'), 'round_id,platform,handle,manual_eligible,manual_adopted,manual_content_fit,manual_engagement,manual_comment_authenticity,manual_reject_reason,manual_note\n'
      + (manualYes ? people.map(p => `r1,${p.platform},${p.handle},yes,yes,,,,,operator yes\n`).join('') : ''))
    writeFileSync(join(f.cwd, 'memory', 'creators.json'), typeof memory === 'string' ? memory : JSON.stringify({ version: 1, updated_at: '2026-01-01', creators: memory }))
    const originals = ['creators.raw.json', 'agent-review.json', 'manual-feedback.csv'].map(n => [n, readFileSync(join(f.taskDir, n), 'utf8')] as const)
    return { ...f, originals }
  }
  const preserved = (f: ReturnType<typeof make>) => f.originals.every(([n, bytes]) => readFileSync(join(f.taskDir, n), 'utf8') === bytes)
  const forwardPeople = ['forward_contacted', 'forward_blocked', 'forward_positive'].map(h => person('tiktok', h))
  const forward = make('raw-memory-forward', forwardPeople, [
    person('tiktok', 'forward_contacted', { linked_handle: 'InStAgRaM: @FORWARD_SEEN ' }), person('tiktok', 'forward_blocked', { linked_handle: 'instagram:forward_ban' }),
    forwardPeople[2], person('instagram', 'forward_seen'), person('instagram', 'forward_ban')], {
    'INSTAGRAM:FoRwArD_SeEn': memoryEntry('instagram', 'forward_seen', { contacted: true }), 'instagram:forward_ban': memoryEntry('instagram', 'forward_ban', { blocked: true }) }, true)
  runBoth('raw 原件正向关联联系保护实际 render', [S('render.ts'), '--dir', forward.taskDir], forward.cwd)
  const forwardOut = exported(forward.taskDir)
  named('raw 正向 contacted 与 blocked 不因人工优先联系进入四种交付', identities(forwardOut, ['tiktok:forward_positive']), '须仅保留阳性主账号；raw 关联账号不得补进任何交付')
  named('raw 正向关系按大小写首个 @ 和 handle 空白核对当前记忆', jsonFile(join(forward.taskDir, 'meta.json'))?.memory_status === 'ok' && forwardOut.json.every((p: any) => !['forward_contacted', 'forward_blocked'].includes(p.handle)), 'ok 声明必须伴随实际联系过滤')
  const reversePeople = ['reverse_contacted', 'reverse_blocked', 'reverse_positive'].map(h => person('instagram', h))
  const reverse = make('raw-memory-reverse', reversePeople, [...reversePeople,
    person('tiktok', 'reverse_source_seen', { linked_handle: 'InStAgRaM: @REVERSE_CONTACTED ' }), person('tiktok', 'reverse_source_ban', { linked_handle: 'instagram:reverse_blocked' })], {
    'TIKTOK:REVERSE_SOURCE_SEEN': memoryEntry('tiktok', 'reverse_source_seen', { contacted: true }), 'tiktok:reverse_source_ban': memoryEntry('tiktok', 'reverse_source_ban', { blocked: true }) }, true)
  runBoth('raw 原件反向关联联系保护实际 render', [S('render.ts'), '--dir', reverse.taskDir], reverse.cwd)
  named('raw 另一账号直接指回时 contacted 与 blocked 同样排除主账号', identities(exported(reverse.taskDir), ['instagram:reverse_positive']), '反向直接关系同样须保护联系且保留无关系阳性')
  const guardHandles = ['no_link', 'bare_link', 'invalid_link', 'same_platform', 'unblocked', 'alias_only', 'chain_start']
  const guardPeople = guardHandles.map(h => person('tiktok', h)), guardRaw = guardPeople.map(p => ({ ...p }))
  Object.assign(guardRaw[1], { linked_handle: 'bare_marker' }); Object.assign(guardRaw[2], { linked_handle: 'instagram :invalid_marker' })
  Object.assign(guardRaw[3], { linked_handle: 'tiktok:same_marker' }); Object.assign(guardRaw[4], { linked_handle: 'instagram:open_marker', followers: 99000, email: 'raw-only@invalid.example' })
  Object.assign(guardRaw[6], { linked_handle: 'instagram:chain_middle' })
  guardRaw.push(person('instagram', 'open_marker', { followers: 88000 }), person('instagram', 'chain_middle', { linked_handle: 'tiktok:chain_end' }), person('tiktok', 'chain_end'))
  const guardMemory = Object.fromEntries([['instagram', 'no_link'], ['instagram', 'bare_marker'], ['instagram', 'invalid_marker'], ['tiktok', 'same_marker'], ['tiktok', 'alias_marker'], ['tiktok', 'chain_end']]
    .map(([platform, handle]) => [`${platform}:${handle}`, memoryEntry(platform, handle, { contacted: true })]))
  guardMemory['instagram:open_marker'] = memoryEntry('instagram', 'open_marker')
  const guards = make('raw-memory-guards', guardPeople, guardRaw, guardMemory)
  runBoth('raw 直接关系边界实际 render', [S('render.ts'), '--dir', guards.taskDir], guards.cwd)
  const guardOut = exported(guards.taskDir), open = guardOut.json.find((p: any) => p.handle === 'unblocked')
  named('raw 联系核对不制造裸非法同平台同名别名或传递关系', identities(guardOut, guardHandles.map(h => `tiktok:${h}`)), '合法无阻止关系与无直接关系候选均应保留')
  named('raw 联系核对不补进原件账号粉丝或缺失采集字段', open?.followers === 12000 && !('email' in open)
    && [...guardOut.csv, ...guardOut.xlsx].filter(p => p.handle === 'unblocked').every(p => p.followers === '12000') && !guardOut.html.includes('raw-only@invalid.example'), '交付候选保留当前采集值，不能用 raw 关联视图补指标或字段')
  const resumePeople = ['same_task', 'other_task', 'other_product'].map(h => person('tiktok', h))
  const resumeRaw = resumePeople.map((p, i) => ({ ...p, linked_handle: `instagram:resume_marker_${i}` }))
  const resumeMemory = Object.fromEntries(resumePeople.map((p, i) => [`instagram:resume_marker_${i}`, memoryEntry('instagram', `resume_marker_${i}`, {
    recommendations: [{ date: '2026-01-01', product: i === 2 ? 'different-product' : 'raw-memory-resume', keyword: 'local', task: i === 0 ? 'task' : 'previous-task' }],
  })]))
  const resume = make('raw-memory-resume', resumePeople, [...resumeRaw, ...resumePeople.map((p, i) => person('instagram', `resume_marker_${i}`))], resumeMemory)
  runBoth('raw 关联推荐记录实际 render', [S('render.ts'), '--dir', resume.taskDir], resume.cwd)
  named('raw 关联仅本任务推荐可重导出且保留别产品阳性', identities(exported(resume.taskDir), ['tiktok:same_task', 'tiktok:other_product']), '仅同产品别任务推荐须排除，不能把推荐状态升级成已联系')
  const broken = '{"creators":', ignored = make('raw-memory-ignored', [person('tiktok', 'ignore_positive')], [person('tiktok', 'ignore_positive', { linked_handle: 'instagram:ignore_marker' }), person('instagram', 'ignore_marker')], broken)
  const before = readFileSync(join(ignored.taskDir, 'creators.json'), 'utf8')
  runBoth('raw 坏记忆默认拒绝实际 render', [S('render.ts'), '--dir', ignored.taskDir], ignored.cwd, { status: 7 })
  named('raw 当前记忆读不出默认不产出名单', readFileSync(join(ignored.taskDir, 'creators.json'), 'utf8') === before
    && ['kol.csv', 'kol.xlsx', 'meta.json', 'report.html'].every(n => !existsSync(join(ignored.taskDir, n))) && preserved(ignored), '坏记忆须拒绝且不覆盖原名单或输入正本')
  runBoth('raw 显式忽略坏记忆实际 render', [S('render.ts'), '--dir', ignored.taskDir, '--ignore-memory'], ignored.cwd)
  const ignoredOut = exported(ignored.taskDir), ignoredMeta = jsonFile(join(ignored.taskDir, 'meta.json'))
  named('raw 显式忽略坏记忆保留候选并声明未做联系去重', identities(ignoredOut, ['tiktok:ignore_positive']) && ignoredMeta?.memory_status === 'unreadable_ignored'
    && ignoredMeta?.memory_written === false && /(?:没有做|未做|没做|跳过)[^。]{0,120}已联系|已联系[^。]{0,120}(?:没有做|未做|没做|跳过)/.test(xmlText(ignoredOut.html.replace(/<[^>]*>/g, '')))
    && readFileSync(join(ignored.cwd, 'memory', 'creators.json'), 'utf8') === broken, '显式跳过须真实声明，坏记忆原字节不得覆盖')
  named('raw 联系保护不改采集原件 Agent 判断或人工原作答', [forward, reverse, guards, resume, ignored].every(preserved), '所有原件及已完整冻结正本应逐字节保留')
})

// Independent expected: D26 + D21/D22/D23/D24 only; no production oracle imported.
group('feedback-template', [], () => {
  const entry = S('feedback-template.ts'), baseInput = join(tmp, 'feedback-template-blind'); mkdirSync(baseInput, { recursive: true }); const base = realpathSync(baseInput);
  const header = 'round_id,platform,handle,manual_eligible,manual_adopted,manual_content_fit,manual_engagement,manual_comment_authenticity,manual_reject_reason,manual_note';
  const roundId = 'round,"one"\n原值', quotedRound = '"round,""one""\n原值"';
  const blank = ',,,,,,,\n', fresh = Buffer.from('\ufeff' + header + '\n' + quotedRound + ',tiktok,alpha' + blank + quotedRound + ',instagram,alpha' + blank + 'second,tiktok,later' + blank);
  const old = Buffer.from(header + '\r\n' + quotedRound + ', TIKTOK , @ALPHA ,yes,yes,high,medium,low,其他,"前半 ""引号"",\r\n后半"');
  const appended = Buffer.concat([old, Buffer.from('\n' + quotedRound + ',instagram,alpha' + blank + 'second,tiktok,later' + blank)]);
  const source = { task_index: 0, keyword: 'saved', dimension: 'category', platform: 'tiktok' };
  const document = { version: 1, updated_at: '2026-10-01T00:00:00Z', reviews: { 'tiktok:alpha': {
    account_keys: ['tiktok:alpha', 'tiktok:alias'], eligibility: '合格', adoption_priority: '优先联系', observed_content: '已读内容',
    work_evidence: '取得作品', natural_integration: '真实场景', mismatch_risk: '未核问题', fit: '✅', outreach_draft: 'Saved {fact}' } }, rounds: [
    { round_id: roundId, created_at: '2026-09-29T00:00:00Z', source: 'task.json', candidates: [
      { account_key: 'tiktok:alpha', source_tasks: [source] }, { account_key: 'instagram:alpha', source_tasks: null } ] },
    { round_id: 'second', created_at: '2026-10-01T00:00:00Z', source: 'task.json', candidates: [{ account_key: 'tiktok:later', source_tasks: null }] } ] };
  const names = ['task.json', 'agent-review.json', 'creators.json', 'creators.raw.json', 'kol.csv', 'kol.xlsx', 'meta.json', 'report.html', 'enrichment.json', 'memory/creators.json'];
  const repoMemory = resolve(entry, '../../memory/creators.json');
  const json = (dir: string, name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + '\n');
  const read = (file: string): Buffer | undefined => { try { return readFileSync(file); } catch { return undefined; } };
  const symbolic = (file: string) => { try { return lstatSync(file).isSymbolicLink(); } catch { return false; } };
  const equal = (a: Buffer | undefined, b: Buffer | undefined) => a === undefined ? b === undefined : b !== undefined && a.equals(b);
  const capture = (dir: string) => [...names.map(n => join(dir, n)), repoMemory].map(file => ({ file, bytes: read(file), present: existsSync(file) }));
  const untouched = (before: ReturnType<typeof capture>) => before.every(x => existsSync(x.file) === x.present && equal(read(x.file), x.bytes));
  const allSourceChecks: { label: string; ok: boolean }[] = [], allRequestChecks: { label: string; ok: boolean }[] = [], allConnections: boolean[] = [];
  const fixture = (name: string, review: unknown = document) => {
    const dir = join(base, name); mkdirSync(join(dir, 'memory'), { recursive: true });
    json(dir, 'task.json', { tasks: [{ keyword: 'saved', dimension: 'category', platform: 'tiktok' }], cost_ledger: { version: 'unusable' }, budget_usd: 'unusable', requests: null });
    json(dir, 'agent-review.json', review); json(dir, 'creators.json', [{ platform: 'tiktok', handle: 'outside', bio_links: [], fit: '❌' }]);
    for (const name of names.slice(4)) writeFileSync(join(dir, name), Buffer.from('untouched:' + name + '\n'));
    return realpathSync(dir);
  };
  const parseJson = (s: string): any => { try { return JSON.parse(s); } catch { return undefined; } };
  const protocol = (r: ReturnType<typeof runBoth>, dir: string, status: string, count: number) => {
    const v = parseJson(r.stdout); return r.status === 0 && v && v.file === join(dir, 'manual-feedback.csv') && v.status === status && v.added_accounts === count;
  };
  const line = (s: string, n: number) => new RegExp('(?:[:：]\\s*' + n + '(?:\\D|$)|(?:第|line\\s*)\\s*' + n + '\\s*行?)').test(s);
  const inputError = (r: ReturnType<typeof runBoth>, dir: string, file: string, tokens: string[] = []) => r.status === 2 && !r.stdout.trim() && r.stderr.includes(join(dir, file)) && tokens.every(x => r.stderr.includes(x));
  const observer = join(base, 'observer.cjs');
  writeFileSync(observer, `const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),https=require('node:https'),net=require('node:net');
const append=fs.appendFileSync.bind(fs),log=process.env.KOL_TEMPLATE_TRACE,root=process.env.KOL_TEMPLATE_ROOT;
function record(type,data){if(log)append(log,JSON.stringify({type,...data})+'\\n');}
process.on('uncaughtExceptionMonitor',(error,origin)=>record('crash',{name:error&&error.name,message:String(error&&error.message),origin}));
function touch(value,type='write'){if(typeof value!=='string'&&!Buffer.isBuffer(value)&&!(value instanceof URL))return;const file=path.resolve(value instanceof URL?decodeURIComponent(value.pathname):String(value));if(file.startsWith(root+path.sep)||/[/\\\\]memory[/\\\\]creators\\.json$/.test(file))record(type,{file});}
for(const obj of [fs,fs.promises])for(const name of ['readFile','readFileSync','writeFile','appendFile','rename','copyFile','link','unlink','truncate','writeFileSync','appendFileSync','renameSync','copyFileSync','linkSync','unlinkSync','truncateSync','createWriteStream','open','openSync']){const original=obj[name];if(typeof original!=='function')continue;obj[name]=function(...args){if(name==='open'||name==='openSync'){const flag=args[1],writing=typeof flag==='string'?/[wa+]/.test(flag):typeof flag==='number'&&!!(flag&(fs.constants.O_WRONLY|fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_APPEND));touch(args[0],writing?'write':'read');}else{touch(args[0],name.startsWith('read')?'read':'write');if(/rename|copyFile|link/i.test(name))touch(args[1]);}return original.apply(this,args);};}
function block(kind){return function(){record('request',{kind});throw Error('Controlled request interception');};}
globalThis.fetch=async function(){record('request',{kind:'fetch'});return new Response('controlled',{status:200});};
for(const [name,obj]of [['http',http],['https',https]])for(const method of ['request','get'])obj[method]=block(name+'.'+method);
const connect=net.Socket.prototype.connect;net.Socket.prototype.connect=function(...args){let value=args[0];if(Array.isArray(value))value=value[0];if(typeof value==='number'||value&&typeof value==='object'&&value.port!==undefined)return block('tcp')();return connect.apply(this,args);};
require('node:module').syncBuiltinESMExports();record('loaded',{argv:process.argv});
`);
  const trace = (file: string): any[] | undefined => { const b = read(file); if (!b) return undefined; try { return b.toString().trim().split('\n').filter(Boolean).map(s => JSON.parse(s)); } catch { return undefined; } };
  const extra = (dir: string, log: string) => ({ TIKHUB_API_KEY: '', NODE_OPTIONS: '--require ' + JSON.stringify(observer), KOL_TEMPLATE_TRACE: log, KOL_TEMPLATE_ROOT: dir });
  const invoke = (label: string, dir: string, args: string[], status = 0): ReturnType<typeof runBoth> & { events?: any[]; connected?: boolean } => {
    const before = capture(dir), log = join(base, label + '.ndjson');
    if (before.some(x => x.present && x.bytes === undefined)) { named('模板入口-源文件观察资格失败', false, SELFCHECK_FIXTURE_MARK + ' 现存来源无法读出原字节'); return { ok: false, stdout: '', stderr: '', status: null }; }
    const r = runBoth(label, [entry, ...args], dir, { status, soft: [0, 1, 2].filter(x => x !== status) }, extra(dir, log));
    if (!r.ok) return r;
    const events = trace(log), connected = !!events?.some(e => e.type === 'loaded' && Array.isArray(e.argv) && e.argv.includes(entry));
    if (events?.some(e => e.type === 'crash')) { named('模板入口-未处理异常拒绝', false, SELFCHECK_PROCESS_MARK + ' 实际入口记录了未处理异常'); return { ...r, ok: false }; }
    if (!connected) { named('模板入口-接线资格失败', false, SELFCHECK_FIXTURE_MARK + ' 实际入口没有合法事件接线'); return { ...r, ok: false }; }
    allConnections.push(connected); allSourceChecks.push({ label, ok: untouched(before) }); allRequestChecks.push({ label, ok: !events!.some(e => e.type === 'request') });
    return Object.assign(r, { events, connected });
  };
  const controlDir = fixture('observer-positive'), control = join(base, 'observer-positive.mjs'), controlLog = join(base, 'observer-positive.ndjson');
  writeFileSync(control, `import fs from 'node:fs';import http from 'node:http';import https from 'node:https';import net from 'node:net';
fs.writeFileSync(process.env.KOL_TEMPLATE_ROOT+'/memory/creators.json','controlled');fs.readFileSync(process.env.KOL_TEMPLATE_ROOT+'/memory/creators.json');await fetch('https://example.invalid/');for(const f of [()=>http.request('http://example.invalid/'),()=>https.request('https://example.invalid/'),()=>net.connect({host:'127.0.0.1',port:9})])try{f();}catch{}
`);
  const controlBefore = capture(controlDir), cr = runBoth('模板观察器合法阳性运行', [control], controlDir, { status: 0 }, extra(controlDir, controlLog)); if (!cr.ok) return;
  const ce = trace(controlLog), observationReady = !untouched(controlBefore) && !!ce?.some(e => e.type === 'loaded' && e.argv.includes(control)) && ['fetch', 'http.request', 'https.request', 'tcp'].every(k => ce!.some(e => e.type === 'request' && e.kind === k)) && ['read', 'write'].every(type => ce!.some(e => e.type === type && e.file === join(controlDir, 'memory/creators.json')));
  named('模板入口-观察器合法阳性', observationReady, SELFCHECK_FIXTURE_MARK + ' 请求及文件读写事件阳性未实际记录'); if (!observationReady) return;
  const crashControl = join(base, 'uncaught-positive.ts'), crashLog = join(base, 'uncaught-positive.ndjson'); writeFileSync(crashControl, "throw new Error('Controlled unhandled exception positive');\n");
  const cp = runBoth('模板未处理异常阳性运行', [crashControl], controlDir, { status: 1, soft: [0] }, extra(controlDir, crashLog)); if (!cp.ok) return;
  const crashes = trace(crashLog), crashReady = cp.status === 1 && !!crashes?.some(e => e.type === 'loaded' && e.argv.includes(crashControl)) && !!crashes?.some(e => e.type === 'crash' && e.name === 'Error' && e.message === 'Controlled unhandled exception positive');
  named('模板入口-未处理异常合法阳性', crashReady, SELFCHECK_FIXTURE_MARK + ' 相同Node/tsx与NODE_OPTIONS接线未记录真实未处理异常'); if (!crashReady) return;
  const create = fixture('create'), c = invoke('模板真实创建运行', create, ['--dir', '.', '--append']); if (!c.ok) return;
  named('模板入口-create字节', equal(read(join(create, 'manual-feedback.csv')), fresh), 'D26.j: BOM/转义/冻结顺序/原轮次/七个人工空格'); criterion('D26.j');
  named('模板入口-create成功协议', !!protocol(c, create, 'create', 3), 'D26.n: 实际保存后的绝对路径/create/三平台账号'); criterion('D26.n');
  named('模板入口-缺key坏费用仍可创建', c.status === 0 && !!c.connected, 'D26.q: 合法本地创建不能要求付费资格');
  const empty = fixture('empty', { version: 1, updated_at: 'saved', reviews: {}, rounds: [] }); json(empty, 'creators.json', []);
  const e = invoke('模板空池创建运行', empty, ['--dir', empty]); if (!e.ok) return;
  named('模板入口-空池真实创建', equal(read(join(empty, 'manual-feedback.csv')), Buffer.from('\ufeff' + header + '\n')) && !!protocol(e, empty, 'create', 0), 'D26.c/j/n: 合法空池保存表头，绝非正本缺席');
  const append = fixture('append'); writeFileSync(join(append, 'manual-feedback.csv'), old); json(append, 'creators.raw.json', []);
  const a = invoke('模板真实追加运行', append, ['--dir', append, '--append']); if (!a.ok) return;
  named('模板入口-append字节', equal(read(join(append, 'manual-feedback.csv')), appended), 'D26.l: 完整原Buffer前缀、一个LF、仅缺席账号及七空格'); criterion('D26.l');
  named('模板入口-append成功协议', !!protocol(a, append, 'append', 2), 'D26.n: 追加实际新增两个平台账号');
  named('模板入口-缺key坏费用仍可追加', a.status === 0 && !!a.connected, 'D26.q: 合法本地追加不能要求付费资格');
  const overwritten = read(join(create, 'manual-feedback.csv')), o = invoke('模板默认防覆盖运行', create, ['--dir', create], 2); if (!o.ok) return;
  named('模板入口-默认拒绝已有', inputError(o, create, 'manual-feedback.csv') && equal(read(join(create, 'manual-feedback.csv')), overwritten), 'D26.i: 未授权追加不得覆盖已有人工表'); criterion('D26.i');
  const argsDir = fixture('args');
  const p0 = invoke('模板参数缺dir运行', argsDir, [], 2); if (!p0.ok) return;
  named('模板入口-参数缺dir', p0.status === 2 && !p0.stdout.trim() && /--dir/.test(p0.stderr), 'D26.a: 缺必填参数须给用法');
  const p1 = invoke('模板参数缺值运行', argsDir, ['--dir'], 2); if (!p1.ok) return;
  named('模板入口-参数缺值', p1.status === 2 && !p1.stdout.trim() && /--dir/.test(p1.stderr), 'D26.a: 不能读默认任务');
  const p2 = invoke('模板参数空路径运行', argsDir, ['--dir', '  '], 2); if (!p2.ok) return;
  named('模板入口-参数空路径', p2.status === 2 && !p2.stdout.trim() && /--dir/.test(p2.stderr), 'D26.a: 空白不是合法路径');
  const p3 = invoke('模板未知参数运行', argsDir, ['--dir', argsDir, '--wat'], 2); if (!p3.ok) return;
  named('模板入口-参数未知', p3.status === 2 && !p3.stdout.trim() && /--dir/.test(p3.stderr), 'D26.a: 不忽略未知参数');
  const p4 = invoke('模板重复dir运行', argsDir, ['--dir', argsDir, '--dir', argsDir], 2); if (!p4.ok) return;
  named('模板入口-参数重复dir', p4.status === 2 && !p4.stdout.trim() && /--dir/.test(p4.stderr), 'D26.a: dir只能一次');
  const p5 = invoke('模板重复append运行', argsDir, ['--dir', argsDir, '--append', '--append'], 2); if (!p5.ok) return;
  named('模板入口-参数重复append', p5.status === 2 && !p5.stdout.trim() && /--dir/.test(p5.stderr), 'D26.a: append至多一次');
  const p6 = invoke('模板位置参数运行', argsDir, ['--dir', argsDir, 'extra'], 2); if (!p6.ok) return;
  named('模板入口-参数位置', p6.status === 2 && !p6.stdout.trim() && /--dir/.test(p6.stderr) && !existsSync(join(argsDir, 'manual-feedback.csv')), 'D26.a: 位置参数拒绝且不写目标');
  named('模板入口-参数在读任务前拒绝', [p0, p1, p2, p3, p4, p5, p6].every(r => !r.events!.some(e => e.type === 'read' && names.some(n => e.file === join(argsDir, n)))), 'D26.a: 已有合法读取阳性，非法参数不能先读任何任务文件'); criterion('D26.a');
  const missingDir = join(base, 'not-created'), md = invoke('模板缺任务目录运行', argsDir, ['--dir', missingDir], 2); if (!md.ok) return;
  named('模板入口-不创建任务目录', md.status === 2 && md.stderr.includes(join(missingDir, 'task.json')) && !existsSync(missingDir), 'D26.a/b: 必須只读既有任务');
  const badTask = fixture('task'); json(badTask, 'task.json', { tasks: null, brand_calibration: { version: 'v1', target_creator_types: [], tone_aesthetic: [], natural_scenarios: [], negative_signals: [], sources: [{ source: 'source', kind: 'invented', detail: 'detail' }] } });
  const t = invoke('模板坏任务运行', badTask, ['--dir', badTask], 2); if (!t.ok) return;
  named('模板入口-任务品牌同时拒绝', inputError(t, badTask, 'task.json', ['tasks', 'brand_calibration']) && !existsSync(join(badTask, 'manual-feedback.csv')), 'D26.b: tasks和品牌问题同时报告'); criterion('D26.b');
  const absent = fixture('absent'); unlinkSync(join(absent, 'agent-review.json')); json(absent, 'creators.json', [{ platform: 'tiktok', handle: 'legacy', bio_links: [], fit: '✅', fit_reason: 'saved', outreach_draft: 'saved' }]);
  const r0 = invoke('模板正本缺席运行', absent, ['--dir', absent], 2); if (!r0.ok) return;
  named('模板入口-正本缺席拒绝', inputError(r0, absent, 'agent-review.json') && /collect|render|生产|保存|轮次/.test(r0.stderr) && !existsSync(join(absent, 'agent-review.json')) && !existsSync(join(absent, 'manual-feedback.csv')), 'D26.c: 不迁移legacy、不冻结、不创建正本');
  const corrupt = fixture('corrupt', {}), r1 = invoke('模板坏正本运行', corrupt, ['--dir', corrupt], 2); if (!r1.ok) return;
  named('模板入口-正本损坏拒绝', inputError(r1, corrupt, 'agent-review.json') && !existsSync(join(corrupt, 'manual-feedback.csv')), 'D26.c: 已存在坏正本不能当缺席'); criterion('D26.c');
  const sourced = fixture('source', { version: 1, updated_at: 'saved', reviews: {}, rounds: [{ round_id: 'sourced', created_at: 'saved', source: 'task.json', candidates: [{ account_key: 'tiktok:alpha', source_tasks: [{ ...source, keyword: 'changed' }] }] }] });
  const s = invoke('模板错来源运行', sourced, ['--dir', sourced], 2); if (!s.ok) return;
  named('模板入口-冻结来源核对', inputError(s, sourced, 'agent-review.json', ['sourced']) && /source_tasks|来源/.test(s.stderr) && !existsSync(join(sourced, 'manual-feedback.csv')), 'D26.d: 合法快照仍须核当前同下标来源'); criterion('D26.d');
  const list = fixture('list'); unlinkSync(join(list, 'creators.json')); json(list, 'creators.raw.json', []);
  const l0 = invoke('模板名单缺席运行', list, ['--dir', list], 2); if (!l0.ok) return;
  named('模板入口-creators必须存在', inputError(l0, list, 'creators.json') && !existsSync(join(list, 'manual-feedback.csv')), 'D26.e: raw不能顶替缺席creators');
  json(list, 'creators.json', {}); const l1 = invoke('模板坏名单运行', list, ['--dir', list], 2); if (!l1.ok) return;
  named('模板入口-creators必须为列表', inputError(l1, list, 'creators.json') && !existsSync(join(list, 'manual-feedback.csv')), 'D26.e: 不把非列表压成空列表'); criterion('D26.e');
  const raw = fixture('raw'); json(raw, 'creators.raw.json', {});
  const f0 = invoke('模板坏原件运行', raw, ['--dir', raw], 2); if (!f0.ok) return;
  named('模板入口-raw坏原件拒绝', inputError(f0, raw, 'creators.raw.json') && !existsSync(join(raw, 'manual-feedback.csv')), 'D26.f: 存在非列表不回退');
  unlinkSync(join(raw, 'creators.raw.json')); symlinkSync(join(raw, 'raw-missing'), join(raw, 'creators.raw.json'));
  const f1 = invoke('模板悬空原件运行', raw, ['--dir', raw], 2); if (!f1.ok) return;
  named('模板入口-raw悬空不是缺席', inputError(f1, raw, 'creators.raw.json') && symbolic(join(raw, 'creators.raw.json')), 'D26.f: existsSync假值不能证明路径缺席'); criterion('D26.f');
  const manual = fixture('manual'); symlinkSync(join(manual, 'manual-missing'), join(manual, 'manual-feedback.csv'));
  const h = invoke('模板悬空人工运行', manual, ['--dir', manual, '--append'], 2); if (!h.ok) return;
  named('模板入口-人工已存在不可读', inputError(h, manual, 'manual-feedback.csv') && /ENOENT|不存在|no such/i.test(h.stderr) && symbolic(join(manual, 'manual-feedback.csv')), 'D26.h: 不替换悬空目标'); criterion('D26.h');
  // 悬空软链现在在拿锁那一步就被拒（D4.ak），走不到读人工表；「已有但读不了」改用读不了的普通文件来核（需以普通用户跑）
  const locked = fixture('manual-locked'), lockedCsv = join(locked, 'manual-feedback.csv'); writeFileSync(lockedCsv, old); json(locked, 'creators.raw.json', []); chmodSync(lockedCsv, 0o000);
  let hu: ReturnType<typeof invoke>; try { hu = invoke('模板不可读人工运行', locked, ['--dir', locked, '--append'], 2); } finally { chmodSync(lockedCsv, 0o644); } if (!hu.ok) return;
  named('模板入口-人工读不了拒绝', inputError(hu, locked, 'manual-feedback.csv') && /EACCES|permission/i.test(hu.stderr) && equal(read(lockedCsv), old), 'D26.h: 已有但读不了不当缺席，不换成新文件');
  const one = { version: 1, updated_at: 'saved', reviews: {}, rounds: [{ round_id: 'one', created_at: 'saved', source: 'task.json', candidates: [{ account_key: 'tiktok:alpha', source_tasks: null }] }] };
  const invalid = fixture('invalid', one), invalidCsv = Buffer.from(header + '\n' + 'one,tiktok,alpha,Yes,,,,,,\n'); writeFileSync(join(invalid, 'manual-feedback.csv'), invalidCsv);
  const v = invoke('模板旧表校验运行', invalid, ['--dir', invalid, '--append'], 2); if (!v.ok) return;
  named('模板入口-append先完整校验', inputError(v, invalid, 'manual-feedback.csv') && line(v.stderr, 2) && equal(read(join(invalid, 'manual-feedback.csv')), invalidCsv), 'D26.k: 全池覆盖也拒绝非法旧枚举，定位第2物理行'); criterion('D26.k');
  const paired = { version: 1, updated_at: 'saved', reviews: {}, rounds: [{ round_id: 'pair', created_at: 'saved', source: 'task.json', candidates: [{ account_key: 'tiktok:alpha', source_tasks: null }, { account_key: 'instagram:beta', source_tasks: null }] }] };
  const conflictCsv = Buffer.from(header + '\n' + 'pair,tiktok,alpha,yes,yes,,,,,\n' + 'pair,instagram,beta,yes,no,,,,,\n');
  const rawPair = fixture('raw-pair', paired); json(rawPair, 'creators.json', []); json(rawPair, 'creators.raw.json', [{ platform: 'tiktok', handle: 'alpha', bio_links: [], linked_handle: 'instagram:beta', fit: '❌', tier: 'C' }]); writeFileSync(join(rawPair, 'manual-feedback.csv'), conflictCsv);
  const j0 = invoke('模板完整raw关系运行', rawPair, ['--dir', rawPair, '--append'], 2); if (!j0.ok) return;
  named('模板入口-完整raw直接关系', inputError(j0, rawPair, 'manual-feedback.csv', ['tiktok:alpha', 'instagram:beta']) && line(j0.stderr, 2) && line(j0.stderr, 3) && equal(read(join(rawPair, 'manual-feedback.csv')), conflictCsv), 'D26.g/k: 仅raw单向关联也拒绝跨平台yes/no冲突');
  const oldPair = fixture('old-pair', paired); json(oldPair, 'creators.json', [{ platform: 'tiktok', handle: 'alpha', bio_links: [], linked_handle: 'instagram:beta' }]); writeFileSync(join(oldPair, 'manual-feedback.csv'), conflictCsv);
  const j1 = invoke('模板旧名单关系运行', oldPair, ['--dir', oldPair, '--append'], 2); if (!j1.ok) return;
  named('模板入口-raw真缺席关系回退', inputError(j1, oldPair, 'manual-feedback.csv', ['tiktok:alpha', 'instagram:beta']) && equal(read(join(oldPair, 'manual-feedback.csv')), conflictCsv), 'D26.f/g: 真缺席仍校验完整旧名单直接关系'); criterion('D26.g');
  json(oldPair, 'creators.raw.json', []); const j1present = invoke('模板现存raw联合旧名单运行', oldPair, ['--dir', oldPair, '--append'], 2); if (!j1present.ok) return;
  named('模板入口-完整旧名单与现存raw联合关系', inputError(j1present, oldPair, 'manual-feedback.csv', ['tiktok:alpha', 'instagram:beta']) && line(j1present.stderr, 2) && line(j1present.stderr, 3) && equal(read(join(oldPair, 'manual-feedback.csv')), conflictCsv), 'D26.g/k: raw已存在但为空也不能丢旧名单合法直接关系');
  const direct = fixture('direct-only', { version: 1, updated_at: 'saved', reviews: { 'tiktok:alpha': { account_keys: ['tiktok:alpha', 'tiktok:gamma'], fit: '✅' } }, rounds: [{ round_id: 'direct', created_at: 'saved', source: 'task.json', candidates: ['tiktok:alpha', 'instagram:alpha', 'instagram:beta', 'tiktok:gamma'].map(account_key => ({ account_key, source_tasks: null })) }] });
  json(direct, 'creators.raw.json', [{ platform: 'tiktok', handle: 'alpha', bio_links: [], linked_handle: 'instagram:beta' }, { platform: 'instagram', handle: 'beta', bio_links: [], linked_handle: 'tiktok:gamma' }]);
  const directCsv = Buffer.from(header + '\n' + 'direct,tiktok,alpha,yes,yes,,,,,\n' + 'direct,instagram,alpha,yes,no,,,,,\n' + 'direct,instagram,beta,yes,unknown,,,,,\n' + 'direct,tiktok,gamma,yes,no,,,,,\n'); writeFileSync(join(direct, 'manual-feedback.csv'), directCsv);
  const j2 = invoke('模板不补造关系运行', direct, ['--dir', direct, '--append']); if (!j2.ok) return;
  named('模板入口-不补造关联', !!protocol(j2, direct, 'unchanged', 0) && equal(read(join(direct, 'manual-feedback.csv')), directCsv), 'D26.g: 同名异平台/Agent别名/传递链均不制造人工采用冲突');
  // D27.d（ADR-142）：task.json 任一层写重复了键（含 D19.k 那几处）时，与 D26.b 的任务列表、品牌输入问题一起以 2 拒绝，stderr 写出 task.json 路径与每一处重复；
  // manual-feedback.csv 不被创建或改动，task.json 与其余文件原字节（invoke 记进 D26.p 那份清单，这里另按用例核），stdout 为空。
  // 期望只来自 D27.a、D27.d、D27.e 原文与夹具字面值，没有读 feedback-template.ts 与判据的函数体；前几处读入后不留痕迹，stderr 里按先后找得到才是「每一处」。
  // 每个用例先跑一份只留最后一处的阳性对照，照常创建（追加那一例照常追加）—— 拒绝只能是因为重复；对照不成立记夹具失败，不跑那一例。
  // 这一段不在失败时 return：后面 D26.m、D26.o 那几条与它无关，照常跑
  const d27Base = '{"tasks":[{"keyword":"saved","dimension":"category","platform":"tiktok"}],"cost_ledger":{"version":"unusable"},"budget_usd":"unusable","requests":null}';
  // [名, 写重复的改法, 只留最后一处的改法, 位置（D19.k 那一处只认字段名）, 按文件先后被丢掉的前几处原文, 带着旧人工表追加]
  const d27Cases: [string, [string, string], [string, string], string, string[], boolean][] = [
    ['tasks-root', ['"tasks":[', '"tasks":"zq-first-list","tasks":['], ['"tasks":[', '"tasks":['], 'tasks', ['zq-first-list'], false],
    ['task-keyword', ['"keyword":"saved"', '"keyword":"zq\\u002dold","keyword":"saved"'], ['"keyword":"saved"', '"keyword":"saved"'], 'tasks[0]["keyword"]', ['zq\\u002dold'], false],
    ['progress-key', ['"requests":null', '"requests":null,"found":{"0":1e400,"0":3}'], ['"requests":null', '"requests":null,"found":{"0":3}'], 'found', ['1e400'], false],
    ['progress-deep', ['"requests":null', '"requests":null,"found":{"0":{"zq":7.25e0,"zq":3}}'], ['"requests":null', '"requests":null,"found":{"0":{"zq":3}}'], 'found["0"]["zq"]', ['7.25e0'], false],
    ['requests-append', ['"requests":null', '"requests":7.5e1,"requests":"zz-mid","requests":null'], ['"requests":null', '"requests":null'], 'requests', ['7.5e1', 'zz-mid'], true],
  ];
  const d27Edit = (edit: [string, string]) => d27Base.includes(edit[0]) ? d27Base.replace(edit[0], edit[1]) : undefined;
  const d27Fixture = (name: string, text: string, append: boolean) => {
    const dir = fixture(name); writeFileSync(join(dir, 'task.json'), text + '\n');
    if (append) { writeFileSync(join(dir, 'manual-feedback.csv'), old); json(dir, 'creators.raw.json', []); }
    return dir;
  };
  const d27InOrder = (said: string, tokens: readonly string[]) => { let i = 0; for (const token of tokens) { const j = said.indexOf(token, i); if (j < 0) return false; i = j + token.length; } return true; };
  // 对照只核照常保存（退出码、status、保存路径），不核 added_accounts：那一项归 D26.n 的断言，核了它 M-D26-n 就落进对照、带夹具记号，记不上功
  const d27Saved = (r: ReturnType<typeof runBoth>, dir: string, status: string) => { const v = parseJson(r.stdout); return r.status === 0 && v?.status === status && v?.file === join(dir, 'manual-feedback.csv') && existsSync(join(dir, 'manual-feedback.csv')); };
  const d27Bad: string[] = [], d27Refused: string[] = [], d27Hidden: string[] = [];
  let d27Ran = 0;
  for (const [id, dup, last, at, tokens, append] of d27Cases) {
    const lastText = d27Edit(last), dupText = d27Edit(dup), args = (dir: string) => ['--dir', dir, ...(append ? ['--append'] : [])];
    if (lastText === undefined || dupText === undefined) { d27Bad.push(`${id}: 夹具里找不到要改的原文`); continue; }
    const controlDir = d27Fixture(`d27-${id}-control`, lastText, append), c = invoke(`模板写重复键对照运行-${id}`, controlDir, args(controlDir));
    if (!c.ok) continue;
    if (!d27Saved(c, controlDir, append ? 'append' : 'create')) { d27Bad.push(`${id}: 只留最后一处时 exit=${c.status} stdout=${JSON.stringify(c.stdout)} stderr=${stderrTail(c.stderr)}`); continue; }
    const dir = d27Fixture(`d27-${id}`, dupText, append), csvBefore = read(join(dir, 'manual-feedback.csv')), label = `模板写重复键运行-${id}`;
    const r = invoke(label, dir, args(dir), 2);
    if (!r.ok) continue;
    const kept = allSourceChecks.find(x => x.label === label)?.ok === true, csvSame = equal(read(join(dir, 'manual-feedback.csv')), csvBefore);
    const message = r.stderr.split(dir).join('[目录]'), detail = `${id}: exit=${r.status} 源文件原字节=${kept} 人工表不变=${csvSame} stdout=${JSON.stringify(r.stdout)} stderr=${stderrTail(r.stderr)}`;
    if (!(inputError(r, dir, 'task.json') && kept && csvSame)) d27Refused.push(detail);
    if (!(r.status === 2 && r.stderr.includes(join(dir, 'task.json')) && message.includes(at) && d27InOrder(message, tokens))) d27Hidden.push(detail);
    d27Ran++;
  }
  named('模板入口-写重复键对照照常保存', !d27Bad.length, SELFCHECK_FIXTURE_MARK + ' 只留最后一处的同一份任务没有照常创建或追加：' + d27Bad.join('；'));
  if (d27Ran > 0) named('模板入口-写重复的键拒绝且不动人工表', !d27Refused.length, 'D27.d: 任一层写重复（含进度键）须以2拒绝、stdout为空、人工表不建不改、源文件原字节；' + d27Refused.join('；'));
  if (d27Ran > 0) named('模板入口-写重复的键列出每一处', !d27Hidden.length, 'D27.d: stderr须写出task.json路径、键的位置与按先后被丢掉的每一处原文；' + d27Hidden.join('；'));
  // 「与 D26.b 的任务列表、品牌输入问题一起」：tasks 写了两次、最后那份任务列表不合规，品牌来源的性质也不合规。
  // 对照是同一份去掉第一处 tasks：照 D26.b 以 2 拒绝、写出 "Category"、"TikTok" 与 brand_calibration —— 任务与品牌问题的写法取自这一份，不靠猜
  const d27MixedText = (dupTasks: boolean) => `{${dupTasks ? '"tasks":"zq-first-list",' : ''}"tasks":[{"keyword":"saved","dimension":"Category","platform":"TikTok"}],`
    + '"brand_calibration":{"version":"v1","target_creator_types":[],"tone_aesthetic":[],"natural_scenarios":[],"negative_signals":[],"sources":[{"source":"source","kind":"invented","detail":"detail"}]}}';
  const d27MixedControl = fixture('d27-mixed-control'), d27MixedDir = fixture('d27-mixed');
  writeFileSync(join(d27MixedControl, 'task.json'), d27MixedText(false) + '\n'); writeFileSync(join(d27MixedDir, 'task.json'), d27MixedText(true) + '\n');
  const mc = invoke('模板写重复键同报对照运行', d27MixedControl, ['--dir', d27MixedControl], 2);
  const mixedReady = mc.ok && inputError(mc, d27MixedControl, 'task.json', ['"Category"', '"TikTok"', 'brand_calibration']);
  named('模板入口-写重复同报对照照D26拒绝', mixedReady, SELFCHECK_FIXTURE_MARK + ' 不合规的任务与品牌输入没有照 D26.b 以2拒绝并写出两类问题：' + stderrTail(mc.stderr));
  let d27MixedRan = 0;
  if (mixedReady) {
    const mx = invoke('模板写重复键同报运行', d27MixedDir, ['--dir', d27MixedDir], 2);
    if (mx.ok) {
      const message = mx.stderr.split(d27MixedDir).join('[目录]');
      named('模板入口-写重复的键与任务品牌问题同报', inputError(mx, d27MixedDir, 'task.json', ['"Category"', '"TikTok"', 'brand_calibration']) && message.includes('tasks')
        && d27InOrder(message, ['zq-first-list']) && !existsSync(join(d27MixedDir, 'manual-feedback.csv')), 'D27.d/D26.b: 写重复的键须与任务列表、品牌输入问题同一次写出；' + stderrTail(mx.stderr));
      d27MixedRan++;
    }
  }
  if (d27Ran === d27Cases.length && d27MixedRan === 1) criterion('D27.d');
  // D27.e：不多拒 —— 两个一模一样的任务（不同对象里的同名键、数组里相同的元素）与根上装着相同元素的数组，照常创建
  const d27Same = fixture('d27-same-names');
  json(d27Same, 'task.json', { tasks: [0, 1].map(() => ({ keyword: 'saved', dimension: 'category', platform: 'tiktok' })), cost_ledger: { version: 'unusable' }, budget_usd: 'unusable', requests: null, notes: ['same', 'same', { k: 1 }, { k: 1 }] });
  const sn = invoke('模板写重复键不多拒运行', d27Same, ['--dir', d27Same]);
  if (sn.ok) { named('模板入口-写重复判据不多拒', !!protocol(sn, d27Same, 'create', 3), 'D27.e: 不同对象里的同名键与数组里相同的元素照常创建；' + stderrTail(sn.stderr)); criterion('D27.e'); }
  const failureCreate = fixture('failure-create'), failureAppend = fixture('failure-append'), unchanged = fixture('unchanged');
  writeFileSync(join(failureAppend, 'manual-feedback.csv'), old); writeFileSync(join(unchanged, 'manual-feedback.csv'), fresh); utimesSync(join(unchanged, 'manual-feedback.csv'), new Date('2000-01-01'), new Date('2000-01-01'));
  const barrier = join(base, 'barrier.mjs'); writeFileSync(barrier, `import fs from 'node:fs';try{fs.writeFileSync(process.env.KOL_TEMPLATE_TARGET,'probe',{flag:process.env.KOL_TEMPLATE_APPEND?'a':'wx'});console.log(JSON.stringify({blocked:false}));}catch(e){console.log(JSON.stringify({blocked:true,code:e.code}));}`);
  for (const dir of [failureCreate, failureAppend, unchanged]) { if (existsSync(join(dir, 'manual-feedback.csv'))) chmodSync(join(dir, 'manual-feedback.csv'), 0o444); chmodSync(dir, 0o555); }
  try {
    const bc = runBoth('模板创建保存屏障阳性运行', [barrier], failureCreate, { status: 0 }, { KOL_TEMPLATE_TARGET: join(failureCreate, 'manual-feedback.csv') }); if (!bc.ok) return;
    const ba = runBoth('模板追加保存屏障阳性运行', [barrier], failureAppend, { status: 0 }, { KOL_TEMPLATE_TARGET: join(failureAppend, 'manual-feedback.csv'), KOL_TEMPLATE_APPEND: 'yes' }); if (!ba.ok) return;
    const barrierReady = [bc, ba].every(r => { const b = parseJson(r.stdout); return b?.blocked === true && /EACCES|EPERM|EROFS/.test(b.code); });
    named('模板入口-保存屏障合法阳性', barrierReady, SELFCHECK_FIXTURE_MARK + ' 真实文件权限屏障未阻止创建/追加'); if (!barrierReady) return;
    const fc = invoke('模板创建保存失败运行', failureCreate, ['--dir', failureCreate], 1); if (!fc.ok) return;
    named('模板入口-create保存失败', fc.status === 1 && !fc.stdout.trim() && fc.stderr.includes(join(failureCreate, 'manual-feedback.csv')) && /EACCES|EPERM|EROFS/.test(fc.stderr) && !existsSync(join(failureCreate, 'manual-feedback.csv')), 'D26.o: 合法需创建输入的真实保存失败为1且目标仍缺席');
    const fa = invoke('模板追加保存失败运行', failureAppend, ['--dir', failureAppend, '--append'], 1); if (!fa.ok) return;
    named('模板入口-append保存失败', fa.status === 1 && !fa.stdout.trim() && fa.stderr.includes(join(failureAppend, 'manual-feedback.csv')) && /EACCES|EPERM|EROFS/.test(fa.stderr) && equal(read(join(failureAppend, 'manual-feedback.csv')), old), 'D26.o: 合法需追加输入保存失败为1且旧表完整'); criterion('D26.o');
    const before = statSync(join(unchanged, 'manual-feedback.csv')), u = invoke('模板无变化运行', unchanged, ['--dir', unchanged, '--append']); if (!u.ok) return;
    const after = statSync(join(unchanged, 'manual-feedback.csv'));
    named('模板入口-unchanged零写', u.status === 0 && equal(read(join(unchanged, 'manual-feedback.csv')), fresh) && before.ino === after.ino && before.dev === after.dev && before.mtimeMs === after.mtimeMs && !!u.connected && !u.events!.some((e: any) => e.type === 'write' && e.file === join(unchanged, 'manual-feedback.csv')), 'D26.m: 有效保存屏障下保持字节/文件身份/mtime且目标零保存'); criterion('D26.m');
    named('模板入口-unchanged成功协议', !!protocol(u, unchanged, 'unchanged', 0), 'D26.n: 合法无变化的单份JSON');
  } finally { for (const dir of [failureCreate, failureAppend, unchanged]) { chmodSync(dir, 0o755); if (existsSync(join(dir, 'manual-feedback.csv'))) chmodSync(join(dir, 'manual-feedback.csv'), 0o644); } }
  // D4.ak（ADR-264）：拿锁碰到「拒绝」，只有确认在这个目录底下什么也写不进去才不拿锁往下走。
  // 两种不算：目录可写、只是现有的锁读不了；目录只读、但里面有软链（写会跟着软链写到别处）。两种都照拿不到锁以 1 结束、不建人工表
  const lockUnreadable = fixture('lock-unreadable'), roLinked = fixture('ro-linked')
  writeFileSync(join(lockUnreadable, '.kol-lock.json'), '{}\n'); chmodSync(join(lockUnreadable, '.kol-lock.json'), 0o000)
  symlinkSync(join(base, 'elsewhere.csv'), join(roLinked, 'linked')); chmodSync(roLinked, 0o555)
  try {
    const lu = invoke('模板锁读不了运行', lockUnreadable, ['--dir', lockUnreadable], 1)
    if (lu.ok) named('模板入口-锁读不了不当目录只读', lu.status === 1 && !lu.stdout.trim() && lu.stderr.includes('拿不了任务目录的锁') && !existsSync(join(lockUnreadable, 'manual-feedback.csv')),
      'D4.ak: 目录可写、现有的锁读不了时照拿不到锁以1结束、不往下写；' + stderrTail(lu.stderr))
    const rl = invoke('模板只读带软链运行', roLinked, ['--dir', roLinked], 1)
    if (rl.ok) named('模板入口-只读目录带软链照样拿锁', rl.status === 1 && !rl.stdout.trim() && rl.stderr.includes('拿不了任务目录的锁') && !existsSync(join(roLinked, 'manual-feedback.csv')),
      'D4.ak: 只读目录里有软链时照拿不到锁以1结束；' + stderrTail(rl.stderr))
  } finally { chmodSync(join(lockUnreadable, '.kol-lock.json'), 0o644); chmodSync(roLinked, 0o755) }
  named('模板入口-观察接线有效', allConnections.length > 0 && allConnections.every(Boolean), SELFCHECK_FIXTURE_MARK + ' 实际模板入口未加载独立事件观察器'); if (!allConnections.every(Boolean)) return;
  named('模板入口-所有源文件原字节', allSourceChecks.length > 0 && allSourceChecks.every(x => x.ok), 'D26.p: 源文件发生变化的案例=' + allSourceChecks.filter(x => !x.ok).map(x => x.label).join(',')); criterion('D26.p');
  named('模板入口-零外部请求', allRequestChecks.length > 0 && allRequestChecks.every(x => x.ok), 'D26.q: 真实请求记录的案例=' + allRequestChecks.filter(x => !x.ok).map(x => x.label).join(',')); criterion('D26.q');
});

// D20.g–D20.j：内容哈希版本的入口复算。期望只出自 D20.f–D20.j、ADR-136（含 2026-10-10 追加块）与入口契约；
// 版本值由本组手写的规范化 JSON 加 node:crypto 独立算出，不调用被测的内容哈希实现。
group('brand-content-version-entry', [], () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'kol-brand-version-')))
  process.on('exit', () => rmSync(base, { recursive: true, force: true }))
  // 只借内建模块、不加新的模块引用：被自检引用的仓库模块会变成变异碰不到的基础设施
  const { createHash } = createRequire(import.meta.url)('node:crypto') as { createHash: (algorithm: string) =>
    { update: (data: string, encoding: 'utf8') => { digest: (encoding: 'hex') => string } } }
  const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
  // 键按 Unicode 码点比较；默认 sort 比的是 UTF-16 码元，U+1F600 会排到 U+FF5E 前面
  const byCodePoint = (a: string, b: string): number => {
    const x = [...a].map(c => c.codePointAt(0)!), y = [...b].map(c => c.codePointAt(0)!)
    for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return x[i] - y[i]
    return x.length - y.length
  }
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>
      return `{${Object.keys(record).sort(byCodePoint)
        .map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
    }
    return JSON.stringify(value)
  }
  const versionOf = (calibration: Record<string, unknown>): string => {
    const { version: _version, ...content } = calibration
    return `sha256:${sha256(canonical(content))}`
  }
  // 手推的规范化串与公开的 SHA256 向量，与上面的 oracle 互证；对不上是夹具自己坏了，不记成入口红
  const oracleReady = canonical({ '\u{1f600}': 1, '～': 2, a: [2, 1], b: { y: '中', x: null } })
      === '{"a":[2,1],"b":{"x":null,"y":"中"},"～":2,"\u{1f600}":1}'
    && sha256('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  if (!oracleReady) {
    failed++
    console.error(`  ✗ 内容哈希 oracle${SELFCHECK_FIXTURE_MARK}：手写规范化或 SHA256 与手推向量不符`)
    return
  }
  // 合 D20.a 的校准，另带 D20.a 未列出的键：码点序与码元序相反的一对、嵌套对象、中文值，键也不按序写
  const content: Record<string, unknown> = {
    tone_aesthetic: ['warm and practical'],
    target_creator_types: ['家庭厨师', 'home cooks'],
    '\u{1f600}': { z: 'last', a: ['b', 'a'] },
    natural_scenarios: ['weekday lunch', '周末野餐'],
    negative_signals: ['unsupported promises'],
    '～': '全角波浪号',
    sources: [{ source: 'team brief p.2', kind: 'brand_preference', detail: '语气偏好' }],
  }
  const good = { version: versionOf(content), ...content }
  // 内容改了而版本没换：只动一个数组元素
  const stale = { ...good, natural_scenarios: ['weekday lunch', '周末露营'] }
  const recomputed = versionOf(stale)
  const hex = good.version.slice('sha256:'.length)
  const tasks = [{ keyword: 'brand version fixture', dimension: 'category', platform: 'tiktok' }]
  const budgetModule = pathToFileURL(resolve('scripts/lib/budget.ts')).href
  const preload = join(base, 'observe-reserve.mjs')
  writeFileSync(preload, [
    `import { appendFileSync } from 'node:fs';`,
    `import { Budget } from ${JSON.stringify(budgetModule)};`,
    `const original = Budget.prototype.reserve;`,
    `Budget.prototype.reserve = function(...args) {`,
    `  appendFileSync(process.env.BRAND_VERSION_RESERVE_LOG, 'reserve\\n');`,
    `  return Reflect.apply(original, this, args);`,
    `};`,
    `appendFileSync(process.env.BRAND_VERSION_ARMED_LOG, 'armed\\n');`,
  ].join('\n'))
  const observed = (f: { cwd: string; log: string; reserves: string; armed: string }, script: string) =>
    brandObserverEnv(script, f.cwd, { ...env, ...costEnv(f.log, {
      BRAND_VERSION_RESERVE_LOG: f.reserves, BRAND_VERSION_ARMED_LOG: f.armed,
    }) }, preload)
  const logs = (cwd: string) => {
    const log = join(cwd, 'attempts.tsv'), reserves = join(cwd, 'reserves.txt'), armed = join(cwd, 'armed.txt')
    writeFileSync(reserves, '')
    return { log, reserves, armed }
  }
  const newInput = (id: string, value: unknown) => {
    const cwd = join(base, id), file = join(cwd, 'config.json')
    mkdirSync(join(cwd, 'memory'), { recursive: true })
    writeFileSync(file, JSON.stringify({ product: 'brandversion', market: 'US', target_count: 0,
      budget_usd: 1, tasks, brand_calibration: value }, null, 2) + '\n')
    return { cwd, file, ...logs(cwd) }
  }
  // 每一跑一份新夹具：预留与请求记录不跨跑累计
  const taskInput = (id: string, value: unknown, withPerson = false) => {
    const f = costFixture(`brand-version-${id}`, knownCosts(1_000_000, []), { target_count: 0, done: [],
      offsets: {}, pages: {}, answered: {}, found: {}, brand_calibration: value },
    withPerson ? [costPerson('tiktok', `brand_version_${id.replaceAll('-', '_')}`)] : [])
    return { ...f, ...logs(f.cwd) }
  }
  type Fixture = ReturnType<typeof taskInput>
  const taskFiles = (f: Fixture) => [f.task, join(f.taskDir, 'creators.raw.json'), join(f.taskDir, 'creators.json')]
  const original = (f: Fixture) => taskFiles(f).map(fileText)
  const unchanged = (f: Fixture, before: string[]) => taskFiles(f).every((file, i) => fileText(file) === before[i])
  const deliveries = (f: Fixture) => ['enrichment.json', 'kol.csv', 'kol.xlsx', 'meta.json', 'report.html']
    .map(name => join(f.taskDir, name)).concat(join(f.cwd, 'memory', 'creators.json'))
  const ready = (f: { armed: string }, stderr: string): boolean => {
    if (fetchAttempts(f.armed).includes('armed')) return true
    failed++
    console.error(`  ✗ 内容哈希版本观察器${SELFCHECK_FIXTURE_MARK}：没有安装预算预留观察器；${stderrTail(stderr)}`)
    return false
  }
  const noReserveOrFetch = (f: { reserves: string; log: string }): boolean =>
    fetchAttempts(f.reserves).length === 0 && fetchAttempts(f.log).length === 0
  const namesVersion = (stderr: string): boolean =>
    stderr.split('\n').some(line => /brand_calibration.*\bversion\b/.test(line))
  const events = (f: { reserves: string; log: string }) =>
    `预留=${fetchAttempts(f.reserves).length}，请求=${fetchAttempts(f.log).length}`
  const delivered = (f: Fixture): boolean => ['kol.csv', 'kol.xlsx', 'meta.json', 'report.html']
    .every(name => fileText(join(f.taskDir, name)).length > 0)
  const keptCalibration = (f: Fixture, value: unknown): boolean =>
    isDeepStrictEqual(jsonFile(f.task)?.brand_calibration, value)
  let passed = 0, refused = 0, structural = 0, template = 0

  // D20.h：版本与内容一致时照常运行。collect 新建同时是下面零预留、零请求断言的阳性对照
  const fresh = newInput('match-new', good)
  const freshRun = runBoth('内容哈希版本一致新建', [S('collect.ts'), '--config', fresh.file], fresh.cwd,
    { status: 4, soft: [0, 1, 2, 3, 5, 6, 7] }, observed(fresh, S('collect.ts')))
  if (freshRun.ok && ready(fresh, freshRun.stderr)) {
    const dir = onlyDir(fresh.cwd, 'brandversion')
    const state = dir ? jsonFile(join(fresh.cwd, dir, 'task.json')) : undefined
    named('内容哈希版本一致：collect 新建确实预留和请求，task.json 原样保存校准',
      freshRun.status === 4 && fetchAttempts(fresh.reserves).length > 0 && fetchAttempts(fresh.log).length > 0
        && isDeepStrictEqual(state?.brand_calibration, good),
      `退出=${freshRun.status}，目录=${dir}，${events(fresh)}，stderr=${stderrTail(freshRun.stderr)}`)
    passed++
  }
  const matchEnrich = taskInput('match-enrich', good, true)
  const matchEnrichRun = runBoth('内容哈希版本一致 enrich', [S('enrich.ts'), '--dir', matchEnrich.taskDir],
    matchEnrich.cwd, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, observed(matchEnrich, S('enrich.ts')))
  if (matchEnrichRun.ok && ready(matchEnrich, matchEnrichRun.stderr)) {
    named('内容哈希版本一致：enrich 确实预留和请求，不因版本拒绝，不改写校准',
      matchEnrichRun.status === 0 && fetchAttempts(matchEnrich.reserves).length > 0
        && fetchAttempts(matchEnrich.log).length > 0 && !namesVersion(matchEnrichRun.stderr)
        && keptCalibration(matchEnrich, good),
      `退出=${matchEnrichRun.status}，${events(matchEnrich)}，stderr=${stderrTail(matchEnrichRun.stderr)}`)
    passed++
  }
  // 续跑、改额续跑与 enrich 改额各有一条一致对照：下面这几条路径上的「退出2、零预留零请求」要归到版本上，
  // 而不是复算本身算错（例如把 version 也算进哈希）或者 --budget 改额让它停下。同一种任务夹具，也是零事件断言的阳性对照
  const matchEnrichBudget = taskInput('match-enrich-budget', good, true)
  const matchEnrichBudgetRun = runBoth('内容哈希版本一致 enrich 改额',
    [S('enrich.ts'), '--dir', matchEnrichBudget.taskDir, '--budget', '2'],
    matchEnrichBudget.cwd, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, observed(matchEnrichBudget, S('enrich.ts')))
  if (matchEnrichBudgetRun.ok && ready(matchEnrichBudget, matchEnrichBudgetRun.stderr)) {
    named('内容哈希版本一致：enrich 改额确实预留和请求，不因版本拒绝，不改写校准',
      matchEnrichBudgetRun.status === 0 && fetchAttempts(matchEnrichBudget.reserves).length > 0
        && fetchAttempts(matchEnrichBudget.log).length > 0 && !namesVersion(matchEnrichBudgetRun.stderr)
        && keptCalibration(matchEnrichBudget, good),
      `退出=${matchEnrichBudgetRun.status}，${events(matchEnrichBudget)}，stderr=${stderrTail(matchEnrichBudgetRun.stderr)}`)
    passed++
  }
  for (const [mode, extra] of [['普通', []], ['改额', ['--budget', '2']]] as const) {
    const f = taskInput(mode === '普通' ? 'match-resume' : 'match-resume-budget', good)
    const r = runBoth(`内容哈希版本一致${mode}续跑`, [S('collect.ts'), '--resume', f.taskDir, ...extra],
      f.cwd, { status: 4, soft: [0, 1, 2, 3, 5, 6, 7] }, observed(f, S('collect.ts')))
    if (!r.ok || !ready(f, r.stderr)) continue
    const ok = r.status === 4 && fetchAttempts(f.reserves).length > 0 && fetchAttempts(f.log).length > 0
      && !namesVersion(r.stderr) && keptCalibration(f, good)
    const detail = `${mode}：退出=${r.status}，${events(f)}，stderr=${stderrTail(r.stderr)}`
    if (mode === '普通') named('内容哈希版本一致：collect 普通续跑确实预留和请求，不因版本拒绝，不改写校准', ok, detail)
    else named('内容哈希版本一致：collect 改额续跑确实预留和请求，不因版本拒绝，不改写校准', ok, detail)
    passed++
  }
  const matchRender = taskInput('match-render', good, true)
  const matchRenderRun = runBoth('内容哈希版本一致 render', [S('render.ts'), '--dir', matchRender.taskDir],
    matchRender.cwd, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, observed(matchRender, S('render.ts')))
  if (matchRenderRun.ok && ready(matchRender, matchRenderRun.stderr)) {
    named('内容哈希版本一致：render 照常交付名单并写记忆，不改写校准',
      matchRenderRun.status === 0 && delivered(matchRender) && keptCalibration(matchRender, good)
        && fileText(join(matchRender.cwd, 'memory', 'creators.json')).length > 0,
      `退出=${matchRenderRun.status}，stderr=${stderrTail(matchRenderRun.stderr)}`)
    passed++
  }
  if (passed === 6) criterion('D20.h')

  // D20.g：版本与内容不一致时，三个入口在预留、请求和写入前以 2 拒绝
  const staleNew = newInput('stale-new', stale)
  const staleNewRun = runBoth('内容哈希版本不一致新建', [S('collect.ts'), '--config', staleNew.file], staleNew.cwd,
    { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(staleNew, S('collect.ts')))
  if (staleNewRun.ok && ready(staleNew, staleNewRun.stderr)) {
    // 照常运行的新建会在 output/ 下建 brandversion-* 任务目录；拒绝时一个都不能有
    const output = join(staleNew.cwd, 'output')
    const made = existsSync(output) ? readdirSync(output) : []
    named('内容哈希版本不一致：collect 新建在建目录、预留和请求前退出2',
      staleNewRun.status === 2 && noReserveOrFetch(staleNew) && made.length === 0,
      `退出=${staleNewRun.status}，${events(staleNew)}，output=${JSON.stringify(made)}`)
    named('内容哈希版本不一致：collect 新建指出 brand_calibration.version',
      staleNewRun.status === 2 && namesVersion(staleNewRun.stderr), stderrTail(staleNewRun.stderr))
    named('内容哈希版本不一致：collect 新建的提示给出按当前内容复算的版本值',
      staleNewRun.status === 2 && staleNewRun.stderr.includes(recomputed),
      `复算值=${recomputed}，stderr=${stderrTail(staleNewRun.stderr)}`)
    refused++
  }
  for (const [mode, extra] of [['普通', []], ['改额', ['--budget', '2']]] as const) {
    const f = taskInput(mode === '普通' ? 'stale-resume' : 'stale-resume-budget', stale), before = original(f)
    const r = runBoth(`内容哈希版本不一致${mode}续跑`, [S('collect.ts'), '--resume', f.taskDir, ...extra],
      f.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(f, S('collect.ts')))
    if (!r.ok || !ready(f, r.stderr)) continue
    const stopped = r.status === 2 && noReserveOrFetch(f) && unchanged(f, before)
    const detail = `${mode}：退出=${r.status}，${events(f)}，三文件原字节=${unchanged(f, before)}`
    const diagnosed = r.status === 2 && namesVersion(r.stderr) && r.stderr.includes(recomputed)
    const said = `复算值=${recomputed}，stderr=${stderrTail(r.stderr)}`
    if (mode === '普通') {
      named('内容哈希版本不一致：collect 普通续跑在预留和请求前退出2，任务三文件原字节不变', stopped, detail)
      named('内容哈希版本不一致：collect 普通续跑指出 brand_calibration.version 并给出复算值', diagnosed, said)
    } else {
      named('内容哈希版本不一致：collect 改额续跑在预留和请求前退出2，任务三文件原字节不变', stopped, detail)
      named('内容哈希版本不一致：collect 改额续跑指出 brand_calibration.version 并给出复算值', diagnosed, said)
    }
    refused++
  }
  for (const [mode, extra] of [['普通', []], ['改额', ['--budget', '2']]] as const) {
    const f = taskInput(mode === '普通' ? 'stale-enrich' : 'stale-enrich-budget', stale, true), before = original(f)
    const r = runBoth(`内容哈希版本不一致 enrich ${mode}`, [S('enrich.ts'), '--dir', f.taskDir, ...extra],
      f.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(f, S('enrich.ts')))
    if (!r.ok || !ready(f, r.stderr)) continue
    const stopped = r.status === 2 && noReserveOrFetch(f) && unchanged(f, before)
      && deliveries(f).every(path => !existsSync(path))
    const detail = `${mode}：退出=${r.status}，${events(f)}，三文件原字节=${unchanged(f, before)}`
    const diagnosed = r.status === 2 && namesVersion(r.stderr) && r.stderr.includes(recomputed)
    const said = `复算值=${recomputed}，stderr=${stderrTail(r.stderr)}`
    if (mode === '普通') {
      named('内容哈希版本不一致：enrich 在预留、请求和交付写入前退出2，任务原字节不变', stopped, detail)
      named('内容哈希版本不一致：enrich 指出 brand_calibration.version 并给出复算值', diagnosed, said)
    } else {
      named('内容哈希版本不一致：enrich 改额在预留、请求和交付写入前退出2，任务原字节不变', stopped, detail)
      named('内容哈希版本不一致：enrich 改额指出 brand_calibration.version 并给出复算值', diagnosed, said)
    }
    refused++
  }
  const staleRender = taskInput('stale-render', stale, true), staleRenderBefore = original(staleRender)
  const staleRenderRun = runBoth('内容哈希版本不一致 render', [S('render.ts'), '--dir', staleRender.taskDir],
    staleRender.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(staleRender, S('render.ts')))
  if (staleRenderRun.ok && ready(staleRender, staleRenderRun.stderr)) {
    named('内容哈希版本不一致：render 在预留、请求和交付写入前退出2，不写记忆',
      staleRenderRun.status === 2 && noReserveOrFetch(staleRender) && unchanged(staleRender, staleRenderBefore)
        && deliveries(staleRender).every(path => !existsSync(path)),
      `退出=${staleRenderRun.status}，${events(staleRender)}，三文件原字节=${unchanged(staleRender, staleRenderBefore)}，`
        + `交付物与记忆未写=${deliveries(staleRender).every(path => !existsSync(path))}`)
    named('内容哈希版本不一致：render 指出 brand_calibration.version 并给出复算值',
      staleRenderRun.status === 2 && namesVersion(staleRenderRun.stderr) && staleRenderRun.stderr.includes(recomputed),
      `复算值=${recomputed}，stderr=${stderrTail(staleRenderRun.stderr)}`)
    refused++
  }
  // 同一份任务文件里任务列表也坏：版本问题与任务问题都要报出来（enrich、render 各一次）。
  // 照 brand-calibration-entry 组的同文件检查按任务切开 stderr：每个字段的问题要落在它那条任务的诊断里
  const dualInput = (id: string) => {
    const f = taskInput(id, stale, true)
    writeFileSync(f.task, JSON.stringify({ ...jsonFile(f.task),
      tasks: [{ keyword: ' ', dimension: 'Category', platform: 'TikTok' }] }, null, 2) + '\n')
    return f
  }
  const taskProblemsReported = (stderr: string): boolean => {
    const matches = [...stderr.matchAll(/任务\s*(\d+)(?!\d)|第\s*(\d+)\s*个/g)]
    const parts = matches.map((match, i) => ({ task: Number(match[1] ?? match[2]),
      text: stderr.slice(match.index, matches[i + 1]?.index) }))
    return [
      { field: 'keyword', value: JSON.stringify(' ') },
      { field: 'dimension', value: JSON.stringify('Category') },
      { field: 'platform', value: JSON.stringify('TikTok') },
    ].every(problem => parts.some(part => part.task === 1
      && part.text.includes(problem.field) && part.text.includes(problem.value)))
  }
  const dual = dualInput('stale-render-dual'), dualBefore = original(dual)
  const dualRun = runBoth('内容哈希版本不一致且任务列表非法 render', [S('render.ts'), '--dir', dual.taskDir],
    dual.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(dual, S('render.ts')))
  if (dualRun.ok && ready(dual, dualRun.stderr)) {
    const taskProblems = taskProblemsReported(dualRun.stderr)
    named('内容哈希版本不一致且任务列表也坏：render 两类问题都报且给出复算值，零预留零请求，文件原字节不变',
      dualRun.status === 2 && dualRun.stderr.includes(dual.task) && taskProblems && namesVersion(dualRun.stderr)
        && dualRun.stderr.includes(recomputed)
        && noReserveOrFetch(dual) && unchanged(dual, dualBefore) && deliveries(dual).every(path => !existsSync(path)),
      `退出=${dualRun.status}，任务诊断齐全=${taskProblems}，复算值=${recomputed}，${events(dual)}，`
        + `stderr=${stderrTail(dualRun.stderr)}`)
    refused++
  }
  const dualEnrich = dualInput('stale-enrich-dual'), dualEnrichBefore = original(dualEnrich)
  const dualEnrichRun = runBoth('内容哈希版本不一致且任务列表非法 enrich', [S('enrich.ts'), '--dir', dualEnrich.taskDir],
    dualEnrich.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(dualEnrich, S('enrich.ts')))
  if (dualEnrichRun.ok && ready(dualEnrich, dualEnrichRun.stderr)) {
    const taskProblems = taskProblemsReported(dualEnrichRun.stderr)
    named('内容哈希版本不一致且任务列表也坏：enrich 两类问题都报且给出复算值，零预留零请求，文件原字节不变',
      dualEnrichRun.status === 2 && dualEnrichRun.stderr.includes(dualEnrich.task) && taskProblems
        && namesVersion(dualEnrichRun.stderr) && dualEnrichRun.stderr.includes(recomputed)
        && noReserveOrFetch(dualEnrich) && unchanged(dualEnrich, dualEnrichBefore)
        && deliveries(dualEnrich).every(path => !existsSync(path)),
      `退出=${dualEnrichRun.status}，任务诊断齐全=${taskProblems}，复算值=${recomputed}，${events(dualEnrich)}，`
        + `stderr=${stderrTail(dualEnrichRun.stderr)}`)
    refused++
  }
  // D20.g 的前提是「合 D20.a」：结构不合时只报结构问题、不另算哈希（D20 × P1 的入口一侧），
  // 即使版本是哈希格式且与内容不一致。stderr 里有结构问题，没有版本问题，也没有任何复算值
  const broken = { ...stale, tone_aesthetic: [7] }
  const brokenRecomputed = versionOf(broken)
  const structureFirst = taskInput('stale-render-structure', broken, true), structureBefore = original(structureFirst)
  const structureRun = runBoth('内容哈希版本不一致且结构非法 render', [S('render.ts'), '--dir', structureFirst.taskDir],
    structureFirst.cwd, { status: 2, soft: [0, 1, 3, 4, 5, 6, 7] }, observed(structureFirst, S('render.ts')))
  if (structureRun.ok && ready(structureFirst, structureRun.stderr)) {
    named('内容哈希版本不一致而结构不合 D20.a：render 只报结构问题，不另算哈希，零预留零请求',
      structureRun.status === 2
        && structureRun.stderr.split('\n').some(line => /brand_calibration.*\btone_aesthetic\b/.test(line))
        && !namesVersion(structureRun.stderr)
        && !structureRun.stderr.includes(brokenRecomputed) && !structureRun.stderr.includes(recomputed)
        && noReserveOrFetch(structureFirst) && unchanged(structureFirst, structureBefore)
        && deliveries(structureFirst).every(path => !existsSync(path)),
      `退出=${structureRun.status}，按当前内容的复算值=${brokenRecomputed}，${events(structureFirst)}，`
        + `stderr=${stderrTail(structureRun.stderr)}`)
    refused++
  }
  if (refused === 9) criterion('D20.g')

  // D20.i：不是内容哈希格式的版本只校验结构；内容改了版本没换也照常运行，版本不被改写
  const loose = [
    ['手写标签', 'brand-v1'],
    ['大写前缀与十六进制', `SHA256:${hex.toUpperCase()}`],
    ['大写十六进制', `sha256:${hex.toUpperCase()}`],
    ['63位十六进制', `sha256:${hex.slice(0, 63)}`],
  ] as const
  for (const [kind, version] of loose) {
    const value = { ...stale, version }
    const id = loose.findIndex(([k]) => k === kind)
    const resume = taskInput(`loose-${id}-resume`, value)
    const resumeRun = runBoth(`非哈希版本${kind}续跑`, [S('collect.ts'), '--resume', resume.taskDir], resume.cwd,
      { status: 4, soft: [0, 1, 2, 3, 5, 6, 7] }, costEnv(resume.log))
    if (!resumeRun.ok) continue
    const render = taskInput(`loose-${id}-render`, value, true)
    const renderRun = runBoth(`非哈希版本${kind} render`, [S('render.ts'), '--dir', render.taskDir], render.cwd,
      { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(render.log))
    if (!renderRun.ok) continue
    const ok = resumeRun.status === 4 && keptCalibration(resume, value)
      && renderRun.status === 0 && delivered(render) && keptCalibration(render, value)
    const detail = `${version}：续跑退出=${resumeRun.status}，render 退出=${renderRun.status}，`
      + `续跑 stderr=${stderrTail(resumeRun.stderr)}，render stderr=${stderrTail(renderRun.stderr)}`
    if (kind === '手写标签') named('手写标签版本内容改了：collect 续跑与 render 照常运行，版本不被改写', ok, detail)
    else if (kind === '大写前缀与十六进制') named('大写 SHA256 前缀版本内容改了：collect 续跑与 render 照常运行，版本不被改写', ok, detail)
    else if (kind === '大写十六进制') named('大写十六进制的 sha256 版本内容改了：collect 续跑与 render 照常运行，版本不被改写', ok, detail)
    else named('位数不符的 sha256 版本内容改了：collect 续跑与 render 照常运行，版本不被改写', ok, detail)
    structural++
  }
  // enrich 也只校验结构：取最像哈希的一种（只差在大小写），大小写不敏感地认哈希的实现会在这里复算并拒绝
  const looseEnrichValue = { ...stale, version: `sha256:${hex.toUpperCase()}` }
  const looseEnrich = taskInput('loose-enrich', looseEnrichValue, true)
  const looseEnrichRun = runBoth('非哈希版本大写十六进制 enrich', [S('enrich.ts'), '--dir', looseEnrich.taskDir],
    looseEnrich.cwd, { status: 0, soft: [1, 2, 3, 4, 5, 6, 7] }, costEnv(looseEnrich.log))
  if (looseEnrichRun.ok) {
    named('大写十六进制的 sha256 版本内容改了：enrich 照常运行，版本不被改写',
      looseEnrichRun.status === 0 && !namesVersion(looseEnrichRun.stderr) && keptCalibration(looseEnrich, looseEnrichValue),
      `${looseEnrichValue.version}：退出=${looseEnrichRun.status}，stderr=${stderrTail(looseEnrichRun.stderr)}`)
    structural++
  }
  if (structural === loose.length + 1) criterion('D20.i')

  // D20.j：人工反馈模板命令只按 D20.a 校验，不复算。夹具形状照 feedback-template 组：已保存冻结轮次与完整名单
  const templateFixture = (id: string, calibration: unknown) => {
    const dir = join(base, `template-${id}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'task.json'), JSON.stringify({ tasks: [{ keyword: 'saved', dimension: 'category',
      platform: 'tiktok' }], brand_calibration: calibration }, null, 2) + '\n')
    writeFileSync(join(dir, 'agent-review.json'), JSON.stringify({ version: 1, updated_at: '2026-10-01T00:00:00Z',
      reviews: {}, rounds: [{ round_id: 'brand-version', created_at: '2026-10-01T00:00:00Z', source: 'task.json',
        candidates: [{ account_key: 'tiktok:alpha', source_tasks: null }] }] }, null, 2) + '\n')
    writeFileSync(join(dir, 'creators.json'), '[]\n')
    return dir
  }
  const templateDir = templateFixture('stale', stale), templateTask = fileText(join(templateDir, 'task.json'))
  const templateRun = runBoth('内容哈希版本不一致人工反馈模板', [S('feedback-template.ts'), '--dir', templateDir],
    templateDir, { status: 0, soft: [1, 2] })
  if (templateRun.ok) {
    const csv = fileText(join(templateDir, 'manual-feedback.csv'))
    const reply = summaryOf(templateRun.stdout)
    named('内容哈希版本不一致：人工反馈模板不复算，照常创建模板并以 0 退出',
      templateRun.status === 0 && csv.startsWith('\uFEFFround_id,platform,handle,') && csv.includes('brand-version,tiktok,alpha')
        && reply.status === 'create' && reply.file === join(templateDir, 'manual-feedback.csv')
        && fileText(join(templateDir, 'task.json')) === templateTask,
      `退出=${templateRun.status}，stdout=${templateRun.stdout.trim()}，stderr=${stderrTail(templateRun.stderr)}`)
    template++
  }
  // 对照：同一夹具的品牌输入结构不合 D20.a 时照旧拒绝 —— 上面放行不是因为模板命令根本不读品牌输入
  const badDir = templateFixture('bad-structure', { ...stale, version: ' ' })
  const badRun = runBoth('品牌输入结构非法人工反馈模板', [S('feedback-template.ts'), '--dir', badDir],
    badDir, { status: 2, soft: [0, 1] })
  if (badRun.ok) {
    named('人工反馈模板对照：品牌输入结构不合 D20.a 时照旧以 2 拒绝且不建模板',
      badRun.status === 2 && namesVersion(badRun.stderr) && !existsSync(join(badDir, 'manual-feedback.csv')),
      `退出=${badRun.status}，stderr=${stderrTail(badRun.stderr)}`)
    template++
  }
  if (template === 2) criterion('D20.j')
})

// D20.k–D20.u：`calibration version` 的真入口。期望只出自 D20.a、D20.f、D20.k–D20.u、ADR-136、D26 的先例与入口契约，
// 没有读被测函数体；版本值由本组手写的规范化 JSON 加 node:crypto 独立算出，不调用被测实现。
group('calibration-version-entry', [], () => {
  const entry = S('calibration.ts')
  // 前缀与夹具名里不含 version、sha256、brand_calibration、--dir、json：下面按这些词认 stderr，路径不能替它们作证
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'kol-calver-')))
  process.on('exit', () => rmSync(base, { recursive: true, force: true }))
  // 只借内建模块、不加新的模块引用（同 brand-content-version-entry 组）
  const { createHash } = createRequire(import.meta.url)('node:crypto') as { createHash: (algorithm: string) =>
    { update: (data: string, encoding: 'utf8') => { digest: (encoding: 'hex') => string } } }
  const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
  // 对象键逐码点比较（默认 sort 比 UTF-16 码元），数组保持原顺序，无空白，标量照 JSON.stringify
  const byCodePoint = (a: string, b: string): number => {
    const x = [...a].map(c => c.codePointAt(0)!), y = [...b].map(c => c.codePointAt(0)!), i = x.findIndex((v, j) => v !== y[j])
    return i < 0 ? x.length - y.length : i >= y.length ? 1 : x[i] - y[i]
  }
  const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : value !== null && typeof value === 'object' ? `{${Object.entries(value).sort(([a], [b]) => byCodePoint(a, b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
    : JSON.stringify(value)
  // 只去掉顶层 version：嵌套对象里叫 version 的键照样算入（D20.o）
  const versionOf = ({ version: _version, ...content }: Record<string, unknown>) => `sha256:${sha256(canonical(content))}`
  if (canonical({ '\u{1f600}': 1, '～': 2, a: [2, 1], ab: 0, b: { y: '中', x: null } })
      !== '{"a":[2,1],"ab":0,"b":{"x":null,"y":"中"},"～":2,"\u{1f600}":1}'
    || sha256('abc') !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') {
    failed++; console.error(`  ✗ calibration version 内容哈希 oracle${SELFCHECK_FIXTURE_MARK}：手写规范化或 SHA256 与手推向量不符`); return
  }
  // 合 D20.a，另挂 D20.a 未列出的键（码点序与码元序相反的一对，里面嵌一个 version）；各数组都不按字典序
  const content = { target_creator_types: ['home cooks', 'busy parents'], tone_aesthetic: ['warm', 'calm'],
    natural_scenarios: ['周末野餐', 'weekday lunch'], negative_signals: [], '\u{1f600}': { z: [3, 1, 2], version: 'nested, still hashed' },
    sources: [{ source: 'brief p.2', kind: 'verified_product_fact', detail: '容量 600ml' },
      { source: 'call notes', kind: 'brand_preference', detail: '语气偏好' }], '～': '全角波浪号' }
  const manual = { version: 'brand-v1', ...content }, expected = versionOf(manual), same = { ...content, version: expected }
  // 任务列表、费用字段（预算写成 JSON.stringify 写不出的原文 token）、续跑进度与其他顶层字段
  const top = { product: 'calver', market: 'US', target_count: 7, budget_usd: '<budget>',
    ...knownCosts(1_500_000, [costEntry(TT_SEARCH, 1000, 1)]),
    tasks: [{ keyword: 'calver fixture', dimension: 'category', platform: 'tiktok' }], done: [0], offsets: { 0: 5 },
    pages: { 0: 1 }, operator_note: '未列出的顶层字段', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' }
  // 任务目录 <cwd>/output/<名>，跨任务记忆 <cwd>/memory（同 brand-content-version-entry 组 render 写记忆处）；task.json 修改时间拨回过去，同字节就地重写也看得出
  const fixture = (name: string, over: Record<string, unknown>) => {
    const cwd = join(base, name), dir = join(cwd, 'output', name), task = join(dir, 'task.json')
    mkdirSync(dir, { recursive: true }); mkdirSync(join(cwd, 'memory')); writeFileSync(join(cwd, 'memory', 'creators.json'), '[]\n')
    for (const file of ['creators.json', 'creators.raw.json', 'agent-review.json', 'kol.csv']) writeFileSync(join(dir, file), `untouched ${file}\n`)
    writeFileSync(task, JSON.stringify({ ...top, ...over }, null, 2).replace('"<budget>"', '1.50') + '\n')
    utimesSync(task, new Date('2001-01-01'), new Date('2001-01-01'))
    return { cwd, dir, task }
  }
  type Fixture = ReturnType<typeof fixture>
  const stamp = (file: string) => { try { const s = statSync(file); return `${s.dev}:${s.ino}:${s.mtimeMs}` } catch { return 'missing' } }
  // 任务目录与跨任务记忆里除 task.json 外的每个文件及其字节（D20.u）
  const others = (f: Fixture): string => [f.dir, join(f.cwd, 'memory')]
    .flatMap(d => existsSync(d) ? readdirSync(d, { recursive: true, withFileTypes: true }) : [])
    .map(e => join(e.parentPath, e.name)).filter(p => p !== f.task && statSync(p).isFile())
    .map(p => `${p}=${readFileSync(p).toString('hex')}`).sort().join('\n')
  // 被测进程装上这份预加载就记下自己的 argv：账本零行之前，先证明这一跑确实在 fake-fetch 的接线下
  const armedPreload = join(base, 'armed.mjs')
  writeFileSync(armedPreload, `import { appendFileSync } from 'node:fs'; appendFileSync(process.env.CALVER_ARMED, JSON.stringify(process.argv) + '\\n');`)
  const wiring = `${env.NODE_OPTIONS} --import ${JSON.stringify(pathToFileURL(armedPreload).href)}`
  const requests: number[] = [], quiet: boolean[] = []
  let runs = 0
  // 每一跑各自的请求账本与接线记录；环境里不给 TIKHUB_API_KEY（同 cost-save-errors 组）
  const call = (label: string, script: string, args: string[], cwd: string, status: number, preload = '') => {
    const ledger = join(base, `run-${++runs}.tsv`), armed = join(base, `run-${runs}.armed`)
    const r = runBoth(label, [script, ...args], cwd, { status, soft: [0, 1, 2, 3].filter(x => x !== status) },
      { TIKHUB_API_KEY: undefined, FAKE_FETCH_LEDGER: ledger, CALVER_ARMED: armed, NODE_OPTIONS: `${wiring} ${preload}` })
    if (r.ok && !fetchAttempts(armed).some(line => summaryOf(line)?.[1] === script)) {
      failed++; console.error(`  ✗ ${label}${SELFCHECK_FIXTURE_MARK}：被测进程没有装上请求观察器；${stderrTail(r.stderr)}`)
      return { ...r, ok: false, requests: NaN }
    }
    if (r.ok && script === entry) { requests.push(fetchAttempts(ledger).length); if (r.status !== 0) quiet.push(r.stdout === '') }
    return { ...r, requests: fetchAttempts(ledger).length }
  }
  type Run = ReturnType<typeof call>
  const parsed = (text: string): Record<string, any> => { const v = summaryOf(text); return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {} }
  const out = (r: Run) => parsed(r.stdout)
  const why = (r: Run) => `退出=${r.status}，stdout=${JSON.stringify(r.stdout)}，stderr=${stderrTail(r.stderr)}`
  // 假供应商只答 TikHub（ADR-279），对照脚本也连 TikHub 那个主机
  const control = join(base, 'control.mjs'); writeFileSync(control, `await fetch('https://api.tikhub.io/calver-control')\n`)
  const c = call('calibration version 请求观察器对照运行', control, [], base, 0)
  if (c.ok) named('calibration version 请求观察器阳性：同一接线下对照脚本的一次 fetch 确实记进账本', c.requests === 1,
    `${SELFCHECK_FIXTURE_MARK} 账本 ${c.requests} 行；${stderrTail(c.stderr)}`)
  if (!c.ok || c.requests !== 1) return

  // D20.k：参数在读写任务前以 2 拒绝并给出用法；每跑各用一个不存在的路径（#），指向真任务的几条逐跑比原字节（吞掉坏参数照常写盘的在这里红）
  const args = fixture('args', { brand_calibration: manual })
  const k = [['--dir', '#'], ['bogus', '--dir', '#'], ['version'], ['version', '--dir'], ['version', '--dir', '  '],
    ['version', '--dir', args.dir, '--dir', args.dir], ['version', '--dir', args.dir, '--wat'], ['version', '--dir', args.dir, 'extra'],
    ['--dir', args.dir], ['bogus', '--dir', args.dir]]
    .map((argv, i) => { const missing = join(base, `never-made-${i}`), before = fileText(args.task)
      const r = call(`calibration 参数拒绝第 ${i} 种运行`, entry, argv.map(a => a === '#' ? missing : a), base, 2)
      return { ...r, kept: fileText(args.task) === before && !existsSync(missing) } })
  const refused = (r: typeof k[number]) => r.status === 2 && r.stdout === '' && /用法|usage/i.test(r.stderr) && /version/.test(r.stderr) && /--dir/.test(r.stderr) && r.kept
  if (k[0].ok && k[8].ok) named('calibration version 缺子命令：以 2 拒绝并给出用法，stdout 为空，不建任务目录', refused(k[0]) && refused(k[8]), why(k[0]) + why(k[8]))
  if (k[1].ok && k[9].ok) named('calibration version 子命令不认识：以 2 拒绝并给出用法，stdout 为空，不建任务目录', refused(k[1]) && refused(k[9]), why(k[1]) + why(k[9]))
  if (k[2].ok) named('calibration version 缺 --dir：以 2 拒绝并给出用法，stdout 为空', refused(k[2]), why(k[2]))
  if (k[3].ok) named('calibration version --dir 缺值：以 2 拒绝并给出用法，stdout 为空', refused(k[3]), why(k[3]))
  if (k[4].ok) named('calibration version --dir 为空白：以 2 拒绝并给出用法，stdout 为空，不建那个空白目录', refused(k[4]) && !existsSync(join(base, '  ')), why(k[4]))
  if (k[5].ok) named('calibration version 重复 --dir：以 2 拒绝并给出用法，stdout 为空，任务原字节不变', refused(k[5]), why(k[5]))
  if (k[6].ok) named('calibration version 未知参数：以 2 拒绝并给出用法，stdout 为空，任务原字节不变', refused(k[6]), why(k[6]))
  if (k[7].ok) named('calibration version 多余位置参数：以 2 拒绝并给出用法，stdout 为空，任务原字节不变', refused(k[7]), why(k[7]))
  const rel = fixture('relative', { brand_calibration: manual, budget_usd: 'unusable', cost_ledger: { version: 'unusable' }, requests: null }), kr = call('calibration version 相对 --dir 运行', entry, ['version', '--dir', join('output', 'relative')], rel.cwd, 0)
  if (kr.ok) named('calibration version 相对 --dir 按调用 cwd 解析：以 0 写入那个任务，file 为其绝对路径',
    kr.status === 0 && out(kr).file === rel.task && parsed(fileText(rel.task)).brand_calibration?.version === expected, why(kr))
  criterion('D20.k')

  // D20.l：目录或 task.json 不存在、坏 JSON、根不是对象、task.json 是目录（无法读取）各以 2 拒绝；去掉路径后的说法互不相同，后三种不说成不存在
  const told = (r: Run, task: string) => r.stderr.split(task).join('<T>').split(dirname(task)).join('<D>').replace(/(?<!_)calibration version/g, '<C>')
  const unreadable = (r: Run, task: string) => r.status === 2 && r.stdout === '' && r.stderr.includes(task)
    && !probeInputLeak(r.stderr).className && !probeInputLeak(r.stderr).frames
  const notFound = /ENOENT|不存在|no such file|找不到/i
  const gone = join(base, 'gone'), [noFile, garbled, listRoot, dirTask] = ['no-file', 'garbled', 'list-root', 'dir-task'].map(name => fixture(name, {}))
  unlinkSync(noFile.task); writeFileSync(garbled.task, '{"tasks": ['); writeFileSync(listRoot.task, '[]\n'); unlinkSync(dirTask.task); mkdirSync(dirTask.task)
  const lTasks = [join(gone, 'task.json'), noFile.task, garbled.task, listRoot.task, dirTask.task], lBytes = lTasks.map(fileText)
  const l = lTasks.map((task, i) => call(`calibration version 读不到任务第 ${i} 种运行`, entry, ['version', '--dir', dirname(task)], base, 2))
  const said = l.map((r, i) => told(r, lTasks[i]))
  if (l[0].ok) named('calibration version 任务目录不存在：以 2 拒绝，stderr 写出 task.json 路径与不存在，不建目录，无异常类名与堆栈',
    unreadable(l[0], lTasks[0]) && notFound.test(said[0]) && !existsSync(gone), why(l[0]))
  if (l[1].ok) named('calibration version task.json 不存在：以 2 拒绝，stderr 写出路径与不存在，不建 task.json，无异常类名与堆栈',
    unreadable(l[1], lTasks[1]) && notFound.test(said[1]) && !existsSync(noFile.task), why(l[1]))
  if (l[2].ok) named('calibration version task.json 不是合法 JSON：以 2 拒绝，stderr 写出路径与解析问题而不说成不存在，原字节不变',
    unreadable(l[2], lTasks[2]) && /JSON|解析|pars/i.test(said[2]) && !notFound.test(said[2]) && fileText(garbled.task) === lBytes[2], why(l[2]))
  if (l[1].ok && l[2].ok && l[3].ok) named('calibration version task.json 根是数组：以 2 拒绝，stderr 写出路径与根不是对象，三种原因的说法互不相同',
    unreadable(l[3], lTasks[3]) && /对象|object/i.test(said[3]) && !notFound.test(said[3]) && fileText(listRoot.task) === lBytes[3]
      && new Set(said.slice(1, 4)).size === 3, why(l[3]))
  if (l[4].ok) named('calibration version task.json 是目录（无法读取）：以 2 拒绝，stderr 写出路径与读取问题而不说成不存在，无异常类名与堆栈，那个目录原样留着',
    unreadable(l[4], lTasks[4]) && !notFound.test(said[4]) && statSync(dirTask.task).isDirectory(), why(l[4]))
  // 实际原因由内建模块在本进程里对同一份文本、同一个目录给出（同 D20.s 认注入错误的原文或错误码）；内建不抛时得到 stderr 不会含的 \0
  const cause = (f: () => unknown, key: 'message' | 'code') => { try { f(); return '\0' } catch (e) { return String((e as Record<string, unknown>)[key]) } }
  const parseCause = cause(() => JSON.parse(lBytes[2]), 'message'), readCause = cause(() => readFileSync(dirTask.task), 'code')
  if (l.slice(1).every(r => r.ok)) named('calibration version 读不到任务的四种原因（task.json 不存在、坏 JSON、根是数组、task.json 是目录）说法两两不同，坏 JSON 写出实际的解析错误，目录写出实际的读取错误码',
    new Set(said.slice(1, 5)).size === 4 && said[2].includes(parseCause) && said[4].includes(readCause),
    `解析错误=${JSON.stringify(parseCause)}，读取错误码=${JSON.stringify(readCause)}，去掉路径后：${JSON.stringify(said.slice(1, 5))}`)
  criterion('D20.l')

  // D20.m：没有 brand_calibration 键 —— 不生成、不写盘，以 0 报 absent
  const absent = fixture('absent', {}), absentBytes = fileText(absent.task), absentStamp = stamp(absent.task), absentOthers = others(absent)
  const m = call('calibration version 无品牌校准运行', entry, ['version', '--dir', absent.dir], absent.cwd, 0)
  if (m.ok) named('calibration version 无 brand_calibration：以 0 报 absent 且不带 version，stderr 说明没有品牌校准，task.json 原字节、身份与修改时间不变',
    m.status === 0 && out(m).status === 'absent' && !Object.hasOwn(out(m), 'version') && /brand_calibration|品牌校准/.test(m.stderr)
      && fileText(absent.task) === absentBytes && stamp(absent.task) === absentStamp, why(m))
  criterion('D20.m')

  // D20.n：不合 D20.a（null、version 缺席或空白、缺必填字段，以及两处同时不合）以 2 拒绝、不写盘；stderr 点名问题，不给任何哈希
  const { version: _manualVersion, ...noVersion } = manual, { negative_signals: _negative, ...noNegative } = manual
  const bad = [null, noVersion, { ...manual, version: '  ' }, noNegative, { ...noNegative, tone_aesthetic: [7] }].map((value, i) => fixture(`invalid-${i}`, { brand_calibration: value }))
    .map((f, i) => ({ f, before: fileText(f.task), r: call(`calibration version 不合 D20.a 第 ${i} 种运行`, entry, ['version', '--dir', f.dir], base, 2) }))
  const invalid = ({ f, before, r }: typeof bad[number], field: string) => r.status === 2 && r.stdout === ''
    && r.stderr.includes(f.task) && told(r, f.task).includes(field) && !/sha256:|[0-9a-f]{64}/.test(r.stderr) && fileText(f.task) === before
  if (bad[0].r.ok) named('calibration version brand_calibration 为 null：以 2 拒绝，stderr 写出 task.json 路径与 brand_calibration，不给哈希，原字节不变', invalid(bad[0], 'brand_calibration'), why(bad[0].r))
  if (bad[1].r.ok) named('calibration version 校准缺 version：以 2 拒绝，stderr 写出 task.json 路径与 version，不给哈希，原字节不变', invalid(bad[1], 'version'), why(bad[1].r))
  if (bad[2].r.ok) named('calibration version 校准的 version 为空白：以 2 拒绝，stderr 写出 task.json 路径与 version，不给哈希，原字节不变', invalid(bad[2], 'version'), why(bad[2].r))
  if (bad[3].r.ok) named('calibration version 校准缺必填的 negative_signals：以 2 拒绝，stderr 写出 task.json 路径与该字段，不给哈希，原字节不变', invalid(bad[3], 'negative_signals'), why(bad[3].r))
  if (bad[4].r.ok) named('calibration version 校准缺 negative_signals 且 tone_aesthetic 含非字符串：以 2 拒绝，stderr 两处都写出，不给哈希，原字节不变',
    invalid(bad[4], 'negative_signals') && told(bad[4].r, bad[4].f.task).includes('tone_aesthetic'), why(bad[4].r))
  // 「每一处不合规」也意味着没有的不报成有：上一条两处都点名是这里的阳性对照
  const [onlyVersion, onlyNegative] = [bad[1], bad[3]].map(({ f, r }) => told(r, f.task))
  if (bad[1].r.ok && bad[3].r.ok) named('calibration version 不合 D20.a 时只点名实际的不合规：只缺 negative_signals 不提其余三组数组，只缺 version 不提 negative_signals 与 tone_aesthetic',
    onlyNegative.includes('negative_signals') && !/tone_aesthetic|target_creator_types|natural_scenarios/.test(onlyNegative)
      && onlyVersion.includes('version') && !/negative_signals|tone_aesthetic/.test(onlyVersion), why(bad[3].r) + why(bad[1].r))
  criterion('D20.n')

  // D20.o（只断言盘上的值，由 test.ts 认领）与 D20.q：手写版本换成内容哈希版本，其余按规范化 JSON 不变
  const rest = (text: string): string => { const { updated_at: _updated, brand_calibration: calibration, ...state } = parsed(text)
    const { version: _old, ...kept } = parsed(JSON.stringify(calibration ?? null)); return canonical({ ...state, brand_calibration: kept }) }
  const w = fixture('write', { brand_calibration: manual }), wBefore = fileText(w.task), wStamp = stamp(w.task), wOthers = others(w)
  named('calibration version 文件快照阳性：写入那一跑的快照里确实有跨任务记忆与任务目录里的交付物', [join(w.cwd, 'memory', 'creators.json'), join(w.dir, 'kol.csv')]
    .every(p => wOthers.includes(`${p}=`)), `${SELFCHECK_FIXTURE_MARK} 快照里的文件：${JSON.stringify(wOthers.replace(/=[0-9a-f]*/g, ''))}`)
  const wr = call('calibration version 手写版本写入运行', entry, ['version', '--dir', w.dir], w.cwd, 0)
  const wText = fileText(w.task), wDisk = parsed(wText), wrote = wr.ok && wr.status === 0 && stamp(w.task) !== wStamp
  if (wr.ok) {
    named('calibration version 合 D20.a 时写盘：brand_calibration.version 等于按除顶层 version 外全部内容独立算出的内容哈希版本',
      wr.status === 0 && wDisk.brand_calibration?.version === expected, `期望=${expected}，盘上=${wDisk.brand_calibration?.version}，${why(wr)}`)
    named('calibration version 写盘只换 version 与 updated_at：其余按规范化 JSON 与运行前相同，预算原文 token 保留，updated_at 已刷新，文件确实重写',
      wrote && rest(wText) === rest(wBefore) && rootToken(wText, 'budget_usd') === '1.50' && typeof wDisk.updated_at === 'string'
        && wDisk.updated_at !== top.updated_at && !Number.isNaN(Date.parse(wDisk.updated_at)),
      `其余相同=${rest(wText) === rest(wBefore)}，预算 token=${rootToken(wText, 'budget_usd')}，updated_at=${wDisk.updated_at}，重写=${wrote}，${why(wr)}`)
  }
  criterion('D20.q')

  // D20.r：版本已一致时零写入；上一条确实重写了文件（身份或修改时间变了）是这里「没变」的阳性对照。费用账另设成不可用（D20.u）
  const u = fixture('same', { brand_calibration: same, budget_usd: 'unusable', cost_ledger: { version: 'unusable' }, requests: null })
  const uBefore = fileText(u.task), uStamp = stamp(u.task), uOthers = others(u)
  const ur = call('calibration version 版本已一致运行', entry, ['version', '--dir', u.dir], u.cwd, 0)
  if (wr.ok && ur.ok) named('calibration version 版本已等于内容哈希：以 0 报 unchanged 与该版本，task.json 原字节、文件身份与修改时间不变',
    wrote && ur.status === 0 && out(ur).status === 'unchanged' && out(ur).version === expected
      && fileText(u.task) === uBefore && stamp(u.task) === uStamp, `写入对照重写了文件=${wrote}，${why(ur)}`)
  criterion('D20.r')

  // D20.p（入口一侧）：原 version 是与内容不一致的哈希、大写或少一位的 sha256 串时不按 D20.g 拒绝，照样以 0 写入按内容算出的值
  const drift = ['sha256:' + '0'.repeat(64), 'sha256:' + expected.slice(7).toUpperCase(), expected.slice(0, -1)].map((version, i) => fixture(`stale-${i}`, { brand_calibration: { ...manual, version } }))
    .map((f, i) => ({ f, r: call(`calibration version 原版本与内容不一致第 ${i} 种运行`, entry, ['version', '--dir', f.dir], f.cwd, 0) }))
  if (drift.every(({ r }) => r.ok)) named('calibration version 原 version 是与内容不一致的哈希、大写或位数不符的 sha256 串：都以 0 写入按内容算出的值，不拒绝',
    drift.every(({ f, r }) => r.status === 0 && out(r).status === 'written' && parsed(fileText(f.task)).brand_calibration?.version === expected), drift.map(({ r }) => why(r)).join('；'))
  // 以 2 拒绝的原因只有参数、读不到任务、校准不合 D20.a（D20.k–D20.n）；任务列表是 D20.q 保留的内容，不合规也不拦写入
  const junk = fixture('junk-tasks', { brand_calibration: manual, tasks: 'junk', market: undefined }), junkBefore = fileText(junk.task)
  const jr = call('calibration version 任务列表不合规运行', entry, ['version', '--dir', junk.dir], junk.cwd, 0), junkText = fileText(junk.task)
  if (jr.ok) named('calibration version 校准合 D20.a 而任务其余部分不合规（tasks 不是数组、缺 market）：照样以 0 写入按内容算出的版本，任务列表与其余内容按规范化 JSON 原样保留',
    jr.status === 0 && out(jr).status === 'written' && parsed(junkText).brand_calibration?.version === expected && rest(junkText) === rest(junkBefore)
      && parsed(junkText).tasks === 'junk', `盘上=${parsed(junkText).brand_calibration?.version}，其余相同=${rest(junkText) === rest(junkBefore)}，${why(jr)}`)
  criterion('D20.p')

  // D20.s：需要写盘而保存失败。预加载让改名到 task.json 失败：armed 证明装上了，injected 证明确实触发
  const s = fixture('save-fails', { brand_calibration: manual }), sBefore = fileText(s.task), sOthers = others(s)
  const mark = join(base, 'save-fault.txt'), inject = join(base, 'fail-save.mjs')
  writeFileSync(inject, `import fs from 'node:fs'; import { resolve } from 'node:path'; import { syncBuiltinESMExports } from 'node:module'; const original = fs.renameSync; fs.renameSync = function (src, dest) { if (resolve(String(dest)) === ${JSON.stringify(s.task)}) { fs.appendFileSync(${JSON.stringify(mark)}, 'injected\\n'); throw Object.assign(new Error('calver task save denied'), { code: 'EIO' }); } return original(src, dest); }; syncBuiltinESMExports(); fs.appendFileSync(${JSON.stringify(mark)}, 'armed\\n');`)
  const sr = call('calibration version 保存失败运行', entry, ['version', '--dir', s.dir], s.cwd, 1, `--import ${JSON.stringify(pathToFileURL(inject).href)}`)
  if (sr.ok && !fileText(mark).includes('armed')) {
    failed++; console.error(`  ✗ calibration version 保存故障注入${SELFCHECK_FIXTURE_MARK}：预加载夹具未安装；${stderrTail(sr.stderr)}`)
  } else if (sr.ok) named('calibration version 需要写盘而保存失败：以 1 退出，stderr 含 task.json 路径与实际原因，stdout 为空，盘上原字节不变',
    fileText(mark).includes('injected') && sr.status === 1 && sr.stdout === '' && sr.stderr.includes(s.task)
      && /calver task save denied|EIO/.test(sr.stderr) && fileText(s.task) === sBefore, `注入记录=${JSON.stringify(fileText(mark))}，${why(sr)}`)
  if (sr.ok && fileText(mark).includes('armed')) named('calibration version 保存失败后，任务目录与跨任务记忆里除 task.json 外的文件不多不改（不留临时文件）',
    fileText(mark).includes('injected') && others(s) === sOthers, `注入记录=${JSON.stringify(fileText(mark))}，此刻的文件：${JSON.stringify(others(s).replace(/=[0-9a-f]*/g, ''))}`)
  criterion('D20.s')

  // D20.t：0 退出时 stdout 恰好一份 JSON；1、2 退出时 stdout 为空（上面每一跑都记了）
  const shaped = (r: Run, f: Fixture, status: string) => r.status === 0 && out(r).file === f.task && out(r).status === status
    && (status === 'absent' ? !Object.hasOwn(out(r), 'version') : typeof out(r).version === 'string'
      && out(r).version === parsed(fileText(f.task)).brand_calibration?.version)
  if (wr.ok && ur.ok && m.ok) named('calibration version 0 退出时 stdout 是一份 JSON：file 为 task.json 绝对路径，written 与 unchanged 带盘上此刻的 version，absent 不带；1、2 退出时 stdout 为空',
    shaped(wr, w, 'written') && shaped(ur, u, 'unchanged') && shaped(m, absent, 'absent') && quiet.length > 0 && quiet.every(Boolean),
    `written=${wr.stdout.trim()}，unchanged=${ur.stdout.trim()}，absent=${m.stdout.trim()}，1／2 退出时 stdout 为空=${quiet.join(',')}`)
  criterion('D20.t')

  // D20.u：纯本地 —— 不给 key，每一跑零请求（观察器阳性在组首）；除 task.json 外任务目录与记忆里的文件不多不改
  if (wr.ok && ur.ok && m.ok) {
    named('calibration version 纯本地：不给 TIKHUB_API_KEY、费用账不可用也以 0 完成，每一跑请求账本零行',
      [wr, ur, m, kr].every(r => r.status === 0) && requests.length > 0 && requests.every(n => n === 0), `各跑请求数=${requests.join(',')}`)
    named('calibration version 写入、unchanged、absent 后，任务目录与跨任务记忆里除 task.json 外的文件不多不改',
      [wr, ur, m].every(r => r.status === 0) && others(w) === wOthers && others(u) === uOthers && others(absent) === absentOthers,
      `写入=${others(w) === wOthers}，unchanged=${others(u) === uOthers}，absent=${others(absent) === absentOthers}`)
  }
  criterion('D20.u')
})

// D30.h：`sender` 的真入口契约（参数、stdout、保存失败）。期望只出自 D30.h 原文与本组手写的夹具；D30.g 的写进与拒绝由 scripts/test.ts 的 d30-set 组判。
group('sender-entry', [], () => {
  const entry = S('sender.ts')
  // 前缀与夹具名里不含「用法」、sender_name、replaced：下面按这些词认输出，路径不能替它们作证
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'kol-sndr-')))
  process.on('exit', () => rmSync(base, { recursive: true, force: true }))
  const TEXT = '{"product":"sndr","market":"US","budget_usd":2.50,"done":[0],"sender_name":5,"updated_at":"2026-01-01T00:00:00Z"}\n'
  let n = 0
  const fixture = (text: string | undefined) => {
    const dir = join(base, `t${n++}`), file = join(dir, 'task.json')
    mkdirSync(dir)
    if (text !== undefined) writeFileSync(file, text)
    return { dir, file }
  }
  const bytes = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : undefined
  // 用法错误：每种各起一个带 task.json 的目录；越过参数判定的变异会把姓名写进去，原字节就不在了
  const USAGE: [string, (d: string) => string[]][] = [
    ['一个参数都没有', () => []], ['缺 --name', d => ['--dir', d]], ['缺 --dir', () => ['--name', 'Eric']],
    ['--dir 写了两次', d => ['--dir', d, '--dir', d, '--name', 'Eric']], ['--name 写了两次', d => ['--dir', d, '--name', 'Eric', '--name', 'Eve']],
    ['未知参数', d => ['--dir', d, '--name', 'Eric', '--force']], ['多余的位置参数', d => ['--dir', d, '--name', 'Eric', 'extra']],
    ['--name=值 的写法', d => ['--dir', d, '--name=Eric']], ['--name 的值以 -- 开头', d => ['--dir', d, '--name', '--Eric']],
    ['--dir 的值只有空白', () => ['--dir', ' ', '--name', 'Eric']], ['--name 缺值', d => ['--dir', d, '--name']]]
  const usage = USAGE.map(([what, argv]) => {
    const f = fixture(TEXT)
    const r = runBoth(`sender 用法错误：${what}`, [entry, ...argv(f.dir)], base, { status: 2, soft: [0, 1] })
    return { what, ok: r.ok, pass: r.status === 2 && r.stdout === '' && r.stderr.includes('用法') && bytes(f.file) === TEXT }
  })
  // 用法错误时目录里本没有 task.json 的，跑完仍没有
  const empty = fixture(undefined)
  const emptyRun = runBoth('sender 用法错误：缺 --name，目录里没有 task.json', [entry, '--dir', empty.dir], base, { status: 2, soft: [0, 1] })
  if (usage.every(u => u.ok) && emptyRun.ok) {
    named('sender 缺参、重复、未知或多余参数、值缺失或以 -- 开头、--dir 只有空白时以 2 拒绝并给出用法，stdout 为空，task.json 原字节、没有的不创建',
      usage.every(u => u.pass) && emptyRun.status === 2 && emptyRun.stderr.includes('用法') && !existsSync(empty.file),
      `不合的：${usage.filter(u => !u.pass).map(u => u.what).join('、') || '无'}；空目录 退出=${emptyRun.status}，task.json ${existsSync(empty.file) ? '被创建' : '没有'}`)
  }
  // 写进：旧值是 5 时 replaced 照印 5；没有旧值时不带 replaced
  const had = fixture(TEXT), none = fixture(TEXT.replace(',"sender_name":5', ''))
  const hadRun = runBoth('sender 写进：已有旧值', [entry, '--dir', had.dir, '--name', 'Eric'], base, { status: 0, soft: [1, 2] })
  const noneRun = runBoth('sender 写进：没有旧值', [entry, '--dir', none.dir, '--name', 'Eve'], base, { status: 0, soft: [1, 2] })
  const line = (s: string): unknown => { const ls = s.split('\n').filter(Boolean); try { return ls.length === 1 ? JSON.parse(ls[0]) : undefined } catch { return undefined } }
  if (hadRun.ok && noneRun.ok) {
    named('sender 写进时 stdout 是一行 JSON：task 为 task.json 路径、sender_name 为写进的值，已有旧值时另带 replaced 为旧值',
      hadRun.status === 0 && noneRun.status === 0
        && isDeepStrictEqual(line(hadRun.stdout), { task: had.file, sender_name: 'Eric', replaced: 5 })
        && isDeepStrictEqual(line(noneRun.stdout), { task: none.file, sender_name: 'Eve' }),
      `已有=${JSON.stringify(hadRun.stdout)}，没有=${JSON.stringify(noneRun.stdout)}`)
  }
  // 以 2 拒绝（姓名只有空白）时 stdout 为空
  const blank = fixture(TEXT)
  const blankRun = runBoth('sender 姓名只有空白', [entry, '--dir', blank.dir, '--name', '  '], base, { status: 2, soft: [0, 1] })
  if (blankRun.ok) named('sender 以 2 拒绝姓名时 stdout 为空', blankRun.status === 2 && blankRun.stdout === '' && bytes(blank.file) === TEXT,
    `退出=${blankRun.status}，stdout=${JSON.stringify(blankRun.stdout)}`)
  // 保存失败：task.json 只读（root 跑也拒，见 lib/atomic.ts 的权限位那一问）
  const ro = fixture(TEXT)
  chmodSync(ro.file, 0o444)
  const roRun = runBoth('sender 保存失败：task.json 只读', [entry, '--dir', ro.dir, '--name', 'Eric'], base, { status: 1, soft: [0, 2] })
  if (roRun.ok) named('sender task.json 存在但保存失败时以 1 结束，task.json 原字节，stderr 写出 task.json 路径',
    roRun.status === 1 && bytes(ro.file) === TEXT && roRun.stderr.includes(ro.file), `退出=${roRun.status}，stderr=${stderrTail(roRun.stderr)}`)
  criterion('D30.h')
})

// D31（ADR-230）：`lessons` 的真入口契约（参数用法、stdout 只有一行 JSON 或一份 JSON、保存失败以 6 结束）。
// 写什么、读什么由 scripts/test.ts 的 d31-lessons-write、d31-lessons-read、d31-lessons-broken 三组判；这里只管入口自己那一层
group('lessons-entry', [], () => {
  const entry = S('lessons.ts')
  // 前缀与夹具名里不含「用法」「保存失败」：下面按这些词认输出，路径不能替它们作证
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'kol-lsn-')))
  process.on('exit', () => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, 'cwd'), task = join(base, 'task')
  mkdirSync(join(cwd, 'skill'), { recursive: true }); mkdirSync(join(cwd, 'memory', 'lessons'), { recursive: true }); mkdirSync(task)
  writeFileSync(join(cwd, 'skill', 'SKILL.md'), '# r\n')
  writeFileSync(join(task, 'task.json'), '{"product":"p","market":"US","target_count":1,"tasks":[],"done":[],"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}\n')
  const STORE = '{\n  "version": 1,\n  "lessons": []\n}\n', store = join(cwd, 'memory', 'lessons', 'kx.json')
  writeFileSync(store, STORE)
  const draft = join(base, 'draft.json')
  writeFileSync(draft, JSON.stringify({ situation: 's', lesson: 'l', attribution: '混杂',
    evidence: { task: 't', platform: 'tiktok', handle: 'h', round_id: 'r', manual: 'm', agent: 'a' } }))
  const bytes = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : undefined
  const USAGE: [string, string[]][] = [
    ['一个参数都没有', []], ['子命令不认识', ['nope']], ['list 多带 --dir', ['list', '--dir', task]],
    ['add 开关写了两次', ['add', '--category', 'kx', '--entry', draft, '--confirmed-by-user', '--confirmed-by-user']],
    ['add 多带 --dir', ['add', '--category', 'kx', '--entry', draft, '--confirmed-by-user', '--dir', task]],
    ['read --dir 写了两次', ['read', '--dir', task, '--dir', task, '--category', 'kx']], ['read 缺 --category', ['read', '--dir', task]],
    ['read 多带开关', ['read', '--dir', task, '--category', 'kx', '--confirmed-by-user']], ['--entry 缺值', ['add', '--category', 'kx', '--entry', '--confirmed-by-user']],
    ['多余的位置参数', ['list', 'extra']]]
  const usage = USAGE.map(([what, argv]) => {
    const r = runBoth(`lessons 用法错误：${what}`, [entry, ...argv], cwd, { status: 2, soft: [0, 1, 6] })
    return { what, ok: r.ok, pass: r.status === 2 && r.stdout === '' && r.stderr.includes('用法') && bytes(store) === STORE && !existsSync(join(task, 'lessons-read.json')) }
  })
  if (usage.every(u => u.ok)) {
    named('lessons 子命令不认识、缺参数、参数重复、多出来或缺值时以 2 拒绝并给出用法，stdout 为空，经验库原字节，不写读取记录',
      usage.every(u => u.pass), `不合的：${usage.filter(u => !u.pass).map(u => u.what).join('、') || '无'}`)
  }
  // 成功时 stdout 能整份解析成 JSON
  const list = runBoth('lessons list', [entry, 'list'], cwd, { status: 0, soft: [1, 2] })
  const parse = (s: string): unknown => { try { return JSON.parse(s) } catch { return undefined } }
  if (list.ok) named('lessons list 以 0 结束，stdout 是一份 JSON：categories 列出已有品类名',
    list.status === 0 && isDeepStrictEqual(parse(list.stdout), { categories: ['kx'] }), `退出=${list.status}，stdout=${JSON.stringify(list.stdout)}`)
  // 读取记录保存失败：上一次留下的读取记录设成只读（root 跑也拒，见 lib/atomic.ts 的权限位那一问），
  // 它记的是别的品类 —— 留着的话 render 会当成这一次读的
  const recordFile = join(task, 'lessons-read.json')
  writeFileSync(recordFile, '{"category":"旧品类","status":"ok","lessons":[]}\n'); chmodSync(recordFile, 0o444)
  const rr = runBoth('lessons read 保存失败：旧读取记录只读', [entry, 'read', '--dir', task, '--category', 'kx'], cwd, { status: 6, soft: [0, 1, 2] })
  if (rr.ok) named('lessons read 读取记录保存失败时以 6 结束，stdout 为空，删掉上一次留下的读取记录，stderr 写出「保存失败」与「没有读经验库」',
    rr.status === 6 && rr.stdout === '' && !existsSync(recordFile) && rr.stderr.includes('保存失败') && rr.stderr.includes('没有读经验库'),
    `退出=${rr.status}，记录还在=${existsSync(recordFile)}，stderr=${stderrTail(rr.stderr)}`)
  // 保存失败：经验库文件只读（root 跑也拒，见 lib/atomic.ts 的权限位那一问）
  chmodSync(store, 0o444)
  const ro = runBoth('lessons add 保存失败：经验库只读', [entry, 'add', '--category', 'kx', '--entry', draft, '--confirmed-by-user'], cwd, { status: 6, soft: [0, 1, 2] })
  if (ro.ok) named('lessons add 经验库存在但保存失败时以 6 结束，stdout 为空，经验库原字节，stderr 写出经验库路径与「保存失败」',
    ro.status === 6 && ro.stdout === '' && bytes(store) === STORE && ro.stderr.includes(join('memory', 'lessons', 'kx.json')) && ro.stderr.includes('保存失败'),
    `退出=${ro.status}，stderr=${stderrTail(ro.stderr)}`)
})

// ---- 零请求观察器的认证入口（ADR-70「零请求观察器与外层断网」）----
// 在临时目录里真起一遍认证入口，验的是接线：跑得完，汇总与退出码对得上，列出的证据都在、SHA256 对得上。这一跑**不是认证**。
// 断网起不起得来随机器：拿入口用的那一整套（同一份 bwrap 布局、套着 strace）空跑一次问一句，起得来就要认证成立、逐项成立；起不来就要认证不成立、
// 一个入口也不起、以 1 退出 —— 两种都判，不跳过。期望的项数照认证入口的设计手数：断网 1、四个入口各两条、设施故障 13
// （ADR-70「修复轮 1」从 6 加到 10：入口起线程、绕过 Worker 那一道起线程、起子进程、直连并吞掉失败；
// ADR-280 再加 3：经内部绑定直连由 strace 记下、直连后去改记录改不着、请求去了 TikHub 以外的别家）。ADR-280 起认证还要 strace，没装 strace 算起不来
group('observer-cert-entry', [], () => {
  const out = join(tmp, 'observer-cert')
  const r = runToolBoth('observer-cert 在临时目录里跑一遍（接线，不是认证）', 'observer-cert', ['--out', out], process.cwd(), { status: 0, soft: [1] })
  if (!r.ok) return
  const summary = jsonFile(join(out, 'summary.json'))
  if (summary?.schema !== 'kol21-observer-cert/v1' || !Array.isArray(summary.items) || !Array.isArray(summary.evidence)) {
    failed++; console.error(`  ✗ observer-cert 汇总${SELFCHECK_FIXTURE_MARK}：summary.json 读不出或形状不对；${stderrTail(r.stderr)}`); return
  }
  // 问的是入口用的那一整套（同一份 bwrap 布局、套着 strace），不是缩水的一句 bwrap（ADR-280 还上 ADR-222 那张「探针与认证用的沙箱参数不同」）
  const netns = sandboxWorks()
  const items: { id: string; ok: boolean }[] = summary.items
  const ran = readdirSync(out).filter(n => /-(positive|zero)$|^fault-/.test(n))
  console.log(`  · 本机${netns ? '起得来' : '起不来'} bwrap 断网加 strace；认证入口这一跑在临时目录里，不是认证`)
  named('观察器认证入口：断网认证的结论与本机起不起得来 bwrap 断网一致，成立时四个入口的阳性、零记录与十三条设施故障对照逐项成立，不成立时一个入口也不起',
    netns ? summary.isolation?.certified === true && items.length === 22 && items.every(i => i.ok) && ran.length === 21
      : summary.isolation?.certified === false && items.length === 1 && ran.length === 0 && r.status === 1,
    `bwrap 断网加 strace ${netns ? '起得来' : '起不来'}，认证=${summary.isolation?.certified}，不成立的项：${items.filter(i => !i.ok).map(i => i.id).join('；') || '无'}，起过的对照目录 ${ran.length} 个`)
  const head = askGit('rev-parse', 'HEAD')
  // 按字节算（证据里有 xlsx 这样的二进制文件）；不动本文件的 import 那几行
  const bytes = createRequire(import.meta.url)('node:crypto') as typeof import('node:crypto')
  const digest = (f: string) => bytes.createHash('sha256').update(readFileSync(f)).digest('hex')
  named('观察器认证入口：退出码与汇总的结论一致，汇总记着被测提交，列出的每份证据都在、SHA256 对得上',
    (summary.result === 'certified') === (r.status === 0) && summary.exit === r.status
      && summary.provenance?.head === (head ?? '') && summary.evidence.length > 0
      && summary.evidence.every((e: { path: string; sha256: string }) => existsSync(join(out, e.path)) && digest(join(out, e.path)) === e.sha256),
    `result=${summary.result}，退出码 ${r.status}，汇总里的提交 ${summary.provenance?.head}，证据 ${summary.evidence.length} 份`)
})

// ---- 独立黑盒测试包（ADR-183 第 95 行 T 那一片）：冻结的用例经接线跑真实入口与观察器 ----
// 用例在 `scripts/independent-blackbox-tests/`：独立上下文只照冻结规格单写成、不 import 任何实现，整合方嵌回原字节。接线在
// `scripts/independent-blackbox-tests-wiring.ts`（当被测对象起，不进工具表，理由在它的文件头）。这一组起它一次、读回冻结套件自己写的
// 报告，**不重判任何一条**，每例照报告里的结论分开报：
//   pass → ✓；red → 不带记号的 ✗（断言红了）；fixture、facility → 带夹具记号的 ✗（这一例什么也没测到，与本文件别处
//   「阳性对照没成立是夹具失格」同一种处理，见了整次判跑不起来）；review-pending、not-judged、not-covered → 一行「·」写明是哪一种，
//   不算过、也不计失败（`process/4-VERIFY.md`「推论」：没测量与测量结果是零是两个值）。哪一例整例未判红、里面却有断言不成立
//   （资格待定或 GAP-25 待定时冻结套件把红压成待定），那一行另说出有几项，不藏。
// 整套是一组：冻结套件的依赖跨它自己的分组连成一片（G2-00、G1-02、G3-02 当基线，三个阳性每跑都起），拆开的话每组都得重跑这几跑。
// 本文件直接起的只有接线那一个进程（ADR-145 的计数单位只数这一层），接线在沙箱里起的八十几跑入口不进那个数 —— 一条指着这里的
// 变异实际要花整套一跑的时间，照实写在这里。
// 具名断言只给交给本片认领的判据，每条一句（D6.aa 接替 D6.y：ADR-183 第 95、196 行、ADR-193；D13.v、D13.u：ADR-184 第 193、272 行），各断言
// 「所涉各例没有一例判红、设施故障或夹具失格」；所涉各例按冻结用例（连同它调到的公共判据）在依据里引了哪条判据来列，冻结单的
// 认领对照没有交到本片手上。认领另要那几例全部 pass、而且没有一项不判 —— 附条件子断言、复核没做、GAP 或 E 前提没补齐的，
// 一条都认不下来。交点 U9×P1 不在这里认领（由需求测试 `u9-p1-independent-claim` 起接线认领，接线模块头写着），自检的入口认领记录本来也不收交点。
// D4.s 也不在这里认领：需求测试 `d4s-independent-claim` 起接线只点 G3-15，读回退出码与字节比那两项认领（ADR-185 末尾）。
// D4.t 同样不在这里：需求测试 `d4t-independent-claim` 起接线只点 G3-19、G3-19N，各读回退出码、MEM-READ 与字节比三项认领（ADR-185 末尾）。
// 唯一的例外是 G3-14c（ADR-186 末尾「第二片」，需求所有者选的处置）：接上 E-2 之后，GAP-24b 登为保存失败后不读记忆，冻结套件照冻结单
// 判它夹具失格。只有「G3-14c 前提」那一项失格、「E-2 命中」那一项判过、别的项没有红与设施故障时，读作预期结果：一行「·」写明，
// 不计失败，D6.aa 那条具名断言也不因它不成立；它不是 pass，照旧认领不下。别的样子的失格照常算失败。
group('independent-blackbox-tests', [], () => {
  const root = join(tmp, 'independent-blackbox-tests'), work = join(root, 'work'), report = join(root, 'report.json')
  mkdirSync(work, { recursive: true })
  const r = runBoth('独立黑盒测试包经接线跑真实入口与观察器', [S('independent-blackbox-tests-wiring.ts'), '--work', work, '--report', report], root, { status: 0 })
  if (!r.ok) return
  // 接线读到不合契约的测试观察记录时，冻结套件那几例只报得出「命中记录 []」「就绪标记缺席」；不合在哪只写在接线 stdout 的汇总里，照抄出来。
  // 只是让人看得见原因：那几例的夹具失格照常算失败
  let wired: { records?: unknown } | undefined
  try { wired = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') } catch { wired = undefined }
  for (const p of Array.isArray(wired?.records) ? wired.records as { evidenceDir?: unknown; problems?: unknown }[] : [])
    console.log(`  · 接线读到不合契约的测试观察记录（${String(p?.evidenceDir)}）：${Array.isArray(p?.problems) ? p.problems.join('；') : String(p?.problems)}`)
  type PackItem = { label: string; status: string; detail?: string }
  type PackCase = { id: string; verdict: string; items: PackItem[]; notes: string[] }
  const rep = jsonFile(report)
  const cases: PackCase[] = Array.isArray(rep?.cases) ? rep.cases : []
  const byId = new Map(cases.map(c => [c?.id, c]))
  const expectedFixture = (c: PackCase | undefined) => c?.id === 'G3-14c' && c.verdict === 'fixture'
    && c.items.filter(i => i.status === 'fixture').map(i => i.label).join('、') === 'G3-14c 前提'
    && c.items.some(i => i.label === 'E-2 命中' && i.status === 'pass') && !c.items.some(i => i.status === 'red' || i.status === 'facility')
  // 冻结单的用例数照各组文件头：G1 35、G2 30、G3 29、G4 8、G5 3、G6 3
  if (cases.length !== 108 || byId.size !== 108
    || cases.some(c => typeof c?.id !== 'string' || typeof c.verdict !== 'string' || !Array.isArray(c.items) || !Array.isArray(c.notes))) {
    failed++
    console.error(`  ✗ 独立黑盒测试包的报告${SELFCHECK_FIXTURE_MARK}：${report} 读不出、形状不对或不是冻结单的 108 例（读到 ${cases.length} 例）；${stderrTail(r.stderr)}`)
    return
  }
  const tally = new Map<string, number>()
  for (const c of cases) {
    tally.set(c.verdict, (tally.get(c.verdict) ?? 0) + 1)
    const own = c.items.filter(i => i.status === c.verdict).slice(0, 3).map(i => `${i.label}：${i.detail ?? ''}`).join('；') || c.notes.join('；')
    if (c.verdict === 'pass') console.log(`  ✓ 独立用例 ${c.id}`)
    else if (c.verdict === 'red') { failed++; console.error(`  ✗ 独立用例 ${c.id}（判红）：${own}`) }
    else if (expectedFixture(c)) console.log(`  · 独立用例 ${c.id} 夹具失格是预期结果（ADR-186 末尾「第二片」），不算过也不算红：${own}`)
    else if (c.verdict === 'fixture' || c.verdict === 'facility') {
      failed++
      console.error(`  ✗ 独立用例 ${c.id}${SELFCHECK_FIXTURE_MARK}：${c.verdict === 'fixture' ? '夹具失格' : '设施故障'}，这一例什么也没测到 —— ${own}`)
    } else if (c.verdict === 'review-pending' || c.verdict === 'not-judged' || c.verdict === 'not-covered') {
      const count = (s: string) => c.items.filter(i => i.status === s).length
      const kinds: [string, number][] = [['复核或资格待定', count('review-pending')], ['不判', count('not-judged')], ['断言不成立、整例红暂不定', count('red')]]
      const parts = kinds.filter(([, n]) => n > 0).map(([what, n]) => `${what} ${n} 项`)
      console.log(`  · 独立用例 ${c.id} 未决（${c.verdict}），不算过也不算红：${parts.length ? parts.join('、') : c.notes.join('；').slice(0, 160)}`)
    } else { failed++; console.error(`  ✗ 独立用例 ${c.id}${SELFCHECK_FIXTURE_MARK}：报告里的结论 ${JSON.stringify(c.verdict)} 认不得`) }
  }
  console.log(`  · 独立测试包 ${cases.length} 例：${['pass', 'red', 'fixture', 'facility', 'review-pending', 'not-judged', 'not-covered']
    .map(v => `${v} ${tally.get(v) ?? 0}`).join(' · ')}（未决三种不算过；冻结单状态对账在报告的 frozen 里）`)
  for (const q of Array.isArray(rep.questions) ? rep.questions : []) console.log(`  · 冻结套件报给需求方的疑问：${q}`)

  // 各判据所涉的用例：冻结用例在依据里引了这条判据的那几例（D13.u 只有 G1-02U）
  const D6Y = ['G1-02', 'G1-02B', 'G1-02C', 'G1-02P', 'G1-02U', 'G1-02W', 'G1-02X', 'G1-03C', 'G1-04', 'G1-06', 'G1-08', 'G1-10', 'G1-12',
    'G1-14', 'G1-16', 'G1-18', 'G1-20', 'G1-21', 'G1-22', 'G1-23', 'G2-00', 'G2-01', 'G2-13', 'G2-13Z', 'G2-14', 'G2-15', 'G2-15C', 'G2-16',
    'G2-16P', 'G2-23a', 'G2-23b', 'G3-01', 'G3-02', 'G3-03', 'G3-04', 'G3-04R', 'G3-05', 'G3-06', 'G3-07', 'G3-07T', 'G3-08', 'G3-09',
    'G3-10', 'G3-11', 'G3-11B', 'G3-11N', 'G3-13', 'G3-14a', 'G3-14b', 'G3-14c', 'G3-14d', 'G3-14e', 'G3-14f', 'G3-15']
  const D13V = ['G1-02', 'G1-02A', 'G1-02B', 'G1-02C', 'G1-02P', 'G2-13Z', 'G2-24', 'G3-11', 'G3-11B', 'G3-11N', 'G3-13']
  const D13U = ['G1-02U']
  // 报告里找不到的用例号读作 undefined：不算干净、也认领不下，不让这里抛
  const clean = (ids: readonly string[]) => ids.every(id => ['pass', 'review-pending', 'not-judged'].includes(byId.get(id)?.verdict ?? '缺') || expectedFixture(byId.get(id)))
  const dirty = (ids: readonly string[]) => ids.filter(id => !clean([id])).map(id => `${id}=${byId.get(id)?.verdict ?? '缺'}`).join(' ')
  const settled = (ids: readonly string[]) => ids.every(id => byId.get(id)?.verdict === 'pass' && byId.get(id)!.items.every(i => i.status === 'pass'))
  named('独立黑盒测试包 D6.aa：collect 各种收尾的标签与退出码所涉各例，没有一例判红、设施故障或夹具失格',
    clean(D6Y), `不成立的：${dirty(D6Y)}`)
  named('独立黑盒测试包 D13.v：新建缺预算按 $2 落盘、不合规预算与其余前置检查拒绝、续跑不借默认、不回写配置所涉各例，没有一例判红、设施故障或夹具失格',
    clean(D13V), `不成立的：${dirty(D13V)}`)
  named('独立黑盒测试包 D13.u：新建给了合规 --budget 时根 budget_usd 与费用账上限都取该金额（G1-02U），不判红、不是设施故障或夹具失格',
    clean(D13U), `不成立的：${dirty(D13U)}`)
  if (settled(D6Y)) criterion('D6.aa')
  if (settled(D13V)) criterion('D13.v')
  if (settled(D13U)) criterion('D13.u')
  const unsettled = ([['D6.aa', D6Y], ['D13.v', D13V], ['D13.u', D13U]] as const).filter(([, ids]) => !settled(ids))
    .map(([id, ids]) => `${id}（${ids.filter(c => !settled([c])).length}/${ids.length} 例没有全数判过）`)
  if (unsettled.length) console.log(`  · 本组这一跑认领不下：${unsettled.join('、')} —— 这三条另有自检组 collect-wrap-up-claim、cost-input 与需求测试 d13-default-budget-entry 认领，这里只是独立测试包这一路没认上`)
})

// 拆不拆、拆几个是判定（`shardJobs`）：只有完整、非变异的整跑才拆；`SELFCHECK_JOBS=1` 照旧单进程。
const shardCount = shardJobs({ subset, mutating, env: process.env.SELFCHECK_JOBS,
  cpus: availableParallelism(), families: families(REGISTERED).length })
let ranOnly: Set<string> | undefined
if (shardCount === undefined) {
  // 不硬退出（`exitRace`）：记一处失败、一组不跑，经同一句汇总以非零结束，也不写入口认领
  failed++
  console.error(`  ✗ SELFCHECK_JOBS=${process.env.SELFCHECK_JOBS} 说不清要拆几个进程（要正整数），这一跑一组也没跑`)
  ranOnly = new Set()
} else if (shardCount > 1) await runShards(shardCount)
else ranOnly = runGroups()

const briefLead = /^\s*⊘\s+\[[^\]]+\]\s+名下有负片/m
const briefNone = /^\s*⊘\s+\[[^\]]+\]\s+名下无变异/m
// 拆进程跑时这一条只由父进程跑一次（它不属于任何一组，各子进程都跑就是重复几十遍）
if (shardReportPath === undefined) {
  const brief = runToolBoth('mutate --brief（变异清单，不跑变异）', 'mutate', ['--brief'], bothTmp)
  if (brief.ok && !briefLead.test(brief.stdout)) {
    failed++
    console.error('  ✗ --brief 的豁免行没有随负片改口 —— 那句写死的「无变异」又回来了')
  } else if (brief.ok && !briefNone.test(brief.stdout)) {
    failed++
    console.error('  ✗ --brief 里名下没有变异的那条没这么说')
  }
}

// 各组子进程的当前目录与别族碰到的 `tmp` 路径对照（ADR-212，记法见文件头上 `cwds` 那一段）。
// 只在完整跑判：子集跑里没跑的组一笔也没记，判下去会漏；拆进程跑的子进程只交回、由父进程合并后判
if (shardChild) {
  // 父进程判
} else if (ranOnly !== undefined) {
  console.log(`  · 这一跑没验「各组子进程的当前目录不与别族碰到的 tmp 路径重叠」—— 只跑了 ${ranOnly.size} 组`)
} else {
  // 阳性对照：collect 那一组的子进程在 `pipeCwd` 里起，这一笔要记得下来。记账没接上（换函数没换成、
  // 跑组时没标是哪一组、拆进程跑的回报没带回来）时一笔都记不下，下面的对照就是空转、照样绿
  const said = cwdFindings(cwds, { group: 'collect', dir: cwdUnder(tmp, pipeCwd, realpathSync) }, merged => {
    const scan = scanShares(readFileSync(resolve('scripts/check/selfcheck.ts'), 'utf8'))
    return { problems: scan.problems, faults: judgeCwds(scan.groups, scan.effects, merged).faults }
  })
  // 不用 `named`：组外的具名标签翻不出组（`test.ts` 的「清册里的每条标签都翻得出组」），与收尾判孤儿同一个写法
  if (said.length === 0) console.log('  ✓ 各组子进程的当前目录不与别族碰到的 tmp 路径重叠')
  else {
    failed += said.length
    console.error(`\n  ✗ 各组子进程的当前目录不与别族碰到的 tmp 路径重叠：${said.length} 处不成立\n`)
    for (const x of said) console.error(`  · ${x}`)
    console.error('\n  给报出来的组各分一个只归它用的目录当当前目录，不要补假依赖（share-rule.ts 头注）。')
  }
}

rmSync(tmp, { recursive: true, force: true })
if (taskListFixtureState !== undefined) rmSync(taskListFixtureState.base, { recursive: true, force: true })

// 拆进程跑时只由父进程打一遍：各子进程都打，转回来就是几十遍，两种跑法对照比出来的结果行对不上（ADR-265）
if (!shardChild) for (const [f, e] of Object.entries(EXEMPT)) console.log(`  ⊘ ${f} 豁免：${e.why}`)

/**
 * **把「所有可执行文件」这句话变成可查的。**
 *
 * 这一句原来是直接打印的:上面跑一张手写的清单,末尾宣布「所有可执行文件均被
 * 从头执行到尾」,中间没有任何东西把两者对上。于是新增一个可执行文件、忘了接进来,
 * 检查照样全绿,而那句话已经不成立了 —— 这正是本仓库反对的
 * **「一条声称做到、其实没做到的规则」**,而它就长在检查链自己身上。
 *
 * 枚举 —— 带 shebang 的就是可执行文件,每一个要么在上面跑过,要么在检查链里
 * 作为自己那一步跑过,要么写进 `EXEMPT` 说明理由。
 *
 * **但这两条路买到的东西不一样,末尾那句话必须分开说。** 单独跑
 * `npm run selfcheck` 时,检查链里那几步一步都没跑过 —— 合起来宣布
 * 「全都从头执行到尾」在那次调用里就是假的。这一条是评审指出来的,
 * 而它正是我上一版要修的那个毛病的**另一个形态**:
 * 我把一句过头的话换成了另一句过头的话。
 *
 * 所以这里查的是**接线**(每个可执行文件都有出处),不是**执行**
 * (这一次调用里它们都跑了)。两者的区别写进输出,不留给读的人猜。
 */
const shebang = (f: string) => readFileSync(f, 'utf8').startsWith('#!')
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap(e => e.isDirectory() ? walk(join(dir, e.name))
    : e.name.endsWith('.ts') && shebang(join(dir, e.name)) ? [join(dir, e.name)] : [])

const chain: string = JSON.parse(readFileSync('package.json', 'utf8')).scripts.check
const steps: Record<string, string> = JSON.parse(readFileSync('package.json', 'utf8')).scripts
const byChain = new Set(
  chain.split('&&').map(s => s.trim().replace(/^npm run /, '').replace(/^npm /, ''))
    .flatMap(name => (steps[name] ?? '').match(/scripts\/[\w/.-]+\.ts/) ?? []))

// 孤儿也计进 failed，不再自带汇总、也不再自己退出：原先那句形状与末尾那句汇总不同，
// 而判定认的是末尾那一句，于是踩红它的变异会被判成「跑不起来」（评审指出）。
const orphans = walk('scripts')
  .filter(f => !covered.has(f) && !byChain.has(f) && !(f in EXEMPT))
// 用不上的豁免（ADR-277）：文件不在了、不再是可执行文件、这一跑已经起过、或已经是检查链里的一步 —— 与孤儿同一个时机判
const stale = staleExemptions(Object.keys(EXEMPT), { executables: new Set(walk('scripts')), covered, byChain })
if (shardChild) {
  // 出处归父进程判（拿各子进程交回的并集）。这里再说「没验」，日志里就是每族一句「没验」、后面跟着父进程那句「都有出处」
} else if (ranOnly !== undefined) {
  // **子集跑一律不判这一条，也不计 failed。** `covered` 只装这一跑真执行过的脚本，
  // 没跑的组自然一个都不在里面 —— 判下去必然误报。而误报的代价不是「多一条红」：
  // `failed` 一涨退出码就非零，`judgeRun` 第一句 `exitCode === 0` 走不到，
  // **`survived` 这一态对每一条负片都不可达**，于是「这条变异没人抓得住」这个
  // 最要紧的信号被静默换成 `elsewhere`。
  //
  // 照 `noShell` 的先例：缩了就照实说出来，不假装它被守住（ADR-77）。
  console.log(`  · 这一跑没验「每个可执行文件都有出处」—— 只跑了 ${ranOnly.size} 组，`
    + `谁都没跑过的那份清单在子集里不成立`)
} else if (orphans.length) {
  failed += orphans.length
  console.error(`\n  ✗ ${orphans.length} 个可执行文件谁都没跑过\n`)
  for (const f of orphans) console.error(`  · ${f}`)
  console.error('\n  接进本文件、接进 `npm run check`，或写进 exemption-reasons-rule.ts 的具名豁免：说明理由，并写出由哪个需求测试组起（launchedBy）或守（guardedBy）。')
  console.error('  不接也不写的话，末尾那句「都有出处」就是假的。')
}
if (!shardChild && ranOnly === undefined && stale.length) {
  failed += stale.length
  console.error(`\n  ✗ ${stale.length} 条具名豁免用不上了（ADR-277）\n`)
  for (const line of stale) console.error(`  · ${line}`)
  console.error('\n  把它从 exemption-reasons-rule.ts 的具名豁免里删掉。')
}

// **设退出码，不硬退出**：汇总是最后打的，紧跟着硬退出会在管道上把它截掉
// （实测 stderr 积压 400 行时 40 次丢 18 次）。由 `exitRace` 守着（`mutate-rule.ts`）。
if (shardChild) {
  // 红的绿的都不打：父进程合并之后打唯一那一句，这里再打，红了的那一族会让同形的失败汇总出现两次
  if (failed) process.exitCode = 1
} else if (failed) {
  console.error(`\n${selfcheckSummary(failed)}`)
  process.exitCode = 1
} else if (ranOnly !== undefined && ranOnly.size === 0) {
  // **零组跑完不许打绿。** `--only=` 等号后面空着时 24 组一组没跑，而这一支原本
  // 打的那句话形状与一次合法的子集全绿一模一样（只有括号里的数字不同），退出码也是 0。
  // 屏幕上那两行人看得见，但真正的触发路径是 `--only=$IDS` 而 IDS 没设 —— 那时
  // 没人在看屏幕，看的是退出码。`group-rule.ts` 开头写着「什么也不验、还以退出码 0
  // 结束，那正是本仓库反复栽的那种假绿」，那条原则对空集一样成立。
  console.error('\n✗ 脚本自检：`--only=` 点了零个组 —— 这一跑一条断言都没验')
  console.error('  要整跑就别写 `--only`；要点名就至少给一个组 id。')
  process.exitCode = 1
} else if (ranOnly !== undefined) {
  console.log(`\n✓ 脚本自检（只跑 ${ranOnly.size} 组）：点名的那几组都跑完了，一条断言都没红`)
} else {
  const all = walk('scripts')
  const here = all.filter(f => covered.has(f)).length
  const inChain = all.filter(f => !covered.has(f) && byChain.has(f)).length
  console.log(`\n✓ 脚本自检：${all.length} 个可执行文件都有出处 ——`
    + ` 本文件从头跑到尾 ${here} 个，检查链里各自成一步 ${inChain} 个`
    + `，具名豁免 ${Object.keys(EXEMPT).length} 个`)
}

// 写在最后：`failed` 要数完，指纹要在跑完之后再算一次。中途改过源码的话，拿跑完
// 那一刻的指纹写进去，审计会认为这份记录新鲜 —— 而断言跑的是改之前那棵树。所以
// 写进去的是**开跑那一刻**的，两头对不上就一个字也不写（`claimsPublishable`）。
// `covered`／`tensions` 恒空：自检不认领需求级与交点级，那两栏留着只是为了与单元
// 那份**同形**，同一套 `claimsWellFormed` 守两份。
if (ownsEntryClaims && claimsPublishable(mutating, failed, startHash, fingerprint(claimInputs()))) {
  mkdirSync(dirname(ENTRY_CLAIMS_PATH), { recursive: true })
  writeFileAtomic(ENTRY_CLAIMS_PATH, `${JSON.stringify({
    source_hash: startHash,
    covered: [],
    criteria: [...claimed].sort(),
    tensions: [],
  }, null, 2)}\n`)
}

// 拆进程跑的子进程：把这一跑交回给父进程（ADR-132）。只在子集跑里写 —— 子进程拿到的总是 `--only`。
// 写在最后，失败数已经数完；崩在半路就写不出来，父进程据此按「没交回结果」算。
if (shardReportPath !== undefined && ranOnly !== undefined) {
  writeFileAtomic(shardReportPath, JSON.stringify({
    groups: [...ranOnly], failed, claimed: [...claimed].sort(), covered: [...covered].sort(),
    cwds: Object.fromEntries([...cwds].map(([id, dirs]) => [id, [...dirs].sort()])),
  }))
}

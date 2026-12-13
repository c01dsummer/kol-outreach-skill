/**
 * 变异跑到一半被打断时,把动过的源文件还回去。
 *
 * `mutate.ts` 每应用一个变异就**改写一份真实源文件**,跑完测试再由 `finally` 改回来。
 * **信号杀进来时 `finally` 不跑** —— Ctrl-C、被杀掉、CI 超时、终端关掉,哪一种都不跑。挂在退出上的
 * 清理也不能当成保证:没人接管这几个信号时,裸 node 起的进程(ADR-158)按默认动作当场结束,退出钩子
 * 一个都不跑;经 tsx 起的,`SIGINT`／`SIGTERM` 落在真进程上、它没卡在同步等里、也没摘过处理时,
 * tsx 预加载的处理替它调 `process.exit`,退出钩子照跑,而 `SIGHUP`、卡在同步等里时壳补的 `SIGKILL`、
 * 摘过处理,这几种照样不跑(ADR-132 第九节「复核发现五」,ADR-158 第四节那张表)。那一刻留在
 * 工作区里的,是一处**故意违反某条需求的改动**,而没有任何东西说过它在那儿。
 *
 * 它原先有多难被发现:下一次 `npm run check` 报的是「锚点失效,未能应用」——
 * 一句指着变异集的话,而错的是上一次没跑完。中间要是把工作区整个提交上去,
 * 进去的就是那处改动。现在检查链第一步(`anchors.ts`)对着变异集查,报的是「像是没还原」
 * 或「分不开」,并叫人先看差异、只撤那一处(ADR-70「变异残留」第三片)。
 *
 * **挡不住硬杀和断电** —— 那时没有任何代码跑得起来。和落盘那边「先写临时文件
 * 再改名」同一个形状:能挡的是「被打断」,不是「被硬杀」,差额明写在这里,不假装。
 *
 * 抽成模块而不是写在入口里:什么时候该写回、什么时候不该,是判定,
 * 而判定写在入口脚本里就永远测不到(`docs/CONVENTIONS.md` 第 10 条)。
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { ChildProcess } from 'node:child_process'
import { escapedShots, ownGroup, statRow, stillOurs, type ProcRow } from './jobs-rule.js'
import { writeAllSync } from './sync-write.js'
import { createRequire } from 'node:module'
import type * as Ts from 'typescript'

/**
 * 完整需求测试认领的原字节恢复动作。相同原件保留；原件缺失或字节被改写才恢复；
 * 原本缺席而后来出现则删除，两头缺席不操作。空字节串是存在的原件。
 * 此接口的判定独立验证；入口读取当前字节并按动作执行恢复。
 */
export function claimsRestoreAction(original: Uint8Array | undefined, current: Uint8Array | undefined):
  'keep' | 'restore' | 'remove' {
  if (original === undefined) return current === undefined ? 'keep' : 'remove'
  if (current === undefined) return 'restore'
  if (original.length !== current.length) return 'restore'
  return original.every((byte, index) => byte === current[index]) ? 'keep' : 'restore'
}

/** 正被改写的那个源文件和它的原文。没有变异在跑的时候是 undefined */
let inFlight: { file: string; orig: string } | undefined

/** 信号接管过了没有 */
let armed = false

/**
 * 要开始改这个文件了 —— 记下现场,好让被打断的时候有东西可还。
 *
 * **接管信号也在这一步。** 「记下现场」和「从这一刻起被打断要还回去」是同一件事,
 * 拆成两次调用,入口少写一行就是一整轮变异没人接管信号地跑完,而模块这边每条断言
 * 照样全绿 —— 评审指出的正是这个缺口。合成一次之后,那一行不存在了,也就忘不掉。
 */
export function beginMutation(file: string, orig: string): void {
  restoreOnInterrupt()
  inFlight = { file, orig }
}

/**
 * 把现场还回去。跑完一个变异走这里,被信号打断也走这里 —— **只此一条还原路径**;
 * 两边各写一份的话,总有一边会在下一次改动之后被忘掉。
 *
 * 没有现场就什么都不写。**打断的时机完全可能落在还没开始应用变异的那一段**
 * (读登记表、查变异集记在谁名下),那时盘上本来就是干净的;而照着一个不存在的
 * 现场去写,只会在信号处理里当场抛 —— 还原没做成,退出也没走成,覆盖记录跟着
 * 一起留在盘上,而人看到的是一堆栈,像是变异集自己坏了。
 *
 * 写之前先把现场清掉:还原过的就没有什么可还的了,再调一次不该再写一遍。
 */
export function restoreMutation(): void {
  const cur = inFlight
  if (cur === undefined) return
  inFlight = undefined
  writeFileSync(cur.file, cur.orig, 'utf8')
}

/**
 * 正在跑的那一轮测试子进程。**没有测试在跑的时候必须是 undefined。**
 *
 * 这不是一句描述,是那一刀的前提:组号只在那个组还在的时候才指得着它。
 * 一轮跑完之后不抹掉的话,从这一轮结束到下一轮记上之间那段空档里,它拿着的是一个
 * 已经散了的组号 —— 而组号是系统会重新发给别人的。这时候被打断,那一刀就落到
 * 一个不相干的进程身上,而落到谁身上是不响的(评审指出)。信号处理是整轮都装着的,
 * 所以这段空档整轮都在。
 */
let running: ChildProcess | undefined

/**
 * 这一轮的测试子进程交给这里看着 —— 被打断时要连它一起结束。
 *
 * **父进程退掉不会把它带走。** 它会被过继出去接着跑:实测父进程退出之后八百毫秒,
 * 它照样往盘上写了一次。而变异跑的正是被改过的源码,它那一次写下的东西谁也没审过 ——
 * 覆盖记录那一份**方向要说准**(评审指出,后来实测纠正):入口把它的还原挂在退出上,
 * 而按**当前这套变异集**,还原之后子进程只可能把它再**清掉**一次,写不回一份新的 ——
 * 动 `claimsOwnedBy` 的只有 M-H14-e 一条,而它自己会被断言抓到、`fail` 不为零,
 * 写盘资格那一半仍要求 `fail === 0`;另外两条(M-H14-d、M-H14-k)只削弱写盘资格,
 * `claimsOwnedBy(true)` 照样是 false。所以坏法是**假的「没测过」**(审计报「先跑
 * npm test」),不是一份被审计当真的假证据 —— 前者是响的,后者才是静默的。
 *
 * 上一版同步等子进程的时候没有这个窗口 —— 那时子进程跑完了才轮到父进程往下走。
 * **是换成异步等之后才有的**,所以补在这里。
 *
 * **结束了要抹掉,而且抹的时候要认人。** 不抹,空档里留下的是一个散了的组号;
 * 不认人,上一轮迟到的那次结束会把下一轮刚记上的抹没,那一刀又落空 —— 两头都是
 * 不响的(评审指出)。
 */
export function trackTest(kid: ChildProcess): void {
  running = kid
  kid.on('close', () => { if (running === kid) running = undefined })
}

/**
 * 现在还有没有一轮测试被看着。
 *
 * **只为了「结束了要抹掉」这件事能被看见才导出的**,别处不用它。不导出的话,
 * 上面那句「没有测试在跑的时候必须是 undefined」就只是一句注释:抹掉那一行删了,
 * 没有任何一条断言会红。
 */
export function testRunning(): boolean {
  return running !== undefined
}

/**
 * 结束正在跑的那一轮测试。**杀的是整个进程组,不是手上那一个。**
 *
 * 只杀手上那一个不够:拿到的往往只是层壳,真正跑脚本的是壳再分出去的那个进程。
 * 实测过 —— 杀掉壳,里面那个照样把三秒之后那一次写盘做完,而「杀掉了吗」这个
 * 返回值还是真。所以入口那边让它自成一组,这里连组一起杀。
 *
 * **这两半必须一起在。** 入口那边少了「自成一组」,这个组号就没有对应的组,
 * 那一刀落空 —— 而落空是不响的。如实说明:没有任何东西会提醒。
 *
 * 组早就散了会报「查无此组」,那正是想要的状态,所以吞掉。
 *
 * **这一刀发出去就走,不等那一组真停下。** 硬杀拦不住,但从发出去到真停下还有一小段,
 * 那一刻已经交给内核的那一次写盘照样会落在盘上。**等不到**:孙子那一层不是这个进程
 * 生的,它咽气的消息送不到这里;而拿号码轮询「还在不在」在这个环境里不作数 ——
 * 被杀掉的进程会一直挂在表里(实测)。何况真去等,「挨刀的那一刻当场就停」那条判据
 * 就不成立了,而硬杀升上来的时候工作区里留着的正是被改过的源码。
 * 所以如实记下这一条:**留在盘上的至多是一次已经在路上的写,不是八百毫秒的自由活动**
 * (评审指出,已答复)。
 */
function killTest(): void {
  const pid = running?.pid
  if (pid === undefined) return
  shootTree(-pid, 'SIGKILL', true)
}

/**
 * 整张进程表，读不到（非 Linux、procfs 没挂、打开的文件数到顶）就 undefined。读到一半进程没了的那一行跳过，
 * 认不出的那一行也跳过（`statRow` 交 undefined）—— 少一行只是少收一个，不会多打一个。
 */
export function readProcTable(): ProcRow[] | undefined {
  let names: string[]
  try { names = readdirSync('/proc') } catch { return undefined }
  const out: ProcRow[] = []
  for (const name of names) {
    if (!/^[1-9]\d*$/.test(name)) continue
    const row = readProcRow(Number(name))
    if (row !== undefined && row !== 'gone') out.push(row)
  }
  return out
}

/**
 * 一个号此刻在进程表里的那一行。确知没有这个进程（文件不存在）是 `'gone'`；
 * 别的读不出（打开的文件数到顶之类）、认不出都是 undefined —— 说不清是谁，和「没了」分开（stillOurs）
 */
function readProcRow(pid: number): ProcRow | 'gone' | undefined {
  let stat: string
  try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8') } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : undefined
  }
  return statRow(pid, stat)
}

/**
 * 给一个验证者组（`shot`，负数）发一刀，**连它子孙里逃出这一组的一起**（判定在 `escapedShots`，ADR-270）。
 * 先拍进程表、后开枪：先打的话，被打死的验证者底下那些进程过继给别人，父子关系断了，就再也认不出来。
 * 读不到进程表时只打这一组；`warn` 为真时说一句，那时逃出去的收不到，不假装收到了。见齐就停那一刀每条变异都可能发，
 * 在非 Linux 上句句都说会把真出事的话淹掉，所以只有强行结束的那几刀说（ADR-270）。
 * 交回这一组那一刀发没发出去（组早散了算没发出去），逃出去的那几刀发不出去不影响它。
 */
export function shootTree(shot: number, signal: NodeJS.Signals, warn: boolean): boolean {
  const table = readProcTable()
  let pgid: number | undefined
  try { pgid = ownGroup(readFileSync('/proc/self/stat', 'utf8')) } catch { pgid = undefined }
  const extra = table === undefined ? [] : escapedShots(table, shot, { pid: process.pid, pgid })
  let hit = true
  try { process.kill(shot, signal) } catch { hit = false }
  const was = new Map((table ?? []).map(r => [r.pid, r]))
  for (const s of extra) {
    // 拍表到这里，号可能已被回收给不相干的进程：开枪前重读一遍，起始时刻对得上才打（stillOurs，ADR-270）
    if (!stillOurs(s, was.get(Math.abs(s)), readProcRow(Math.abs(s)))) continue
    try { process.kill(s, signal) } catch { /* 早没了 */ }
  }
  if (table === undefined && warn) {
    // 紧跟着就是硬退出：走同步写满，不排队（ADR-70「硬退出收口」）；写不出去不抛，说不出也要收完
    writeAllSync(2, `\n  ⚠️ 读不到进程表（非 Linux、procfs 没挂，或打开的文件数到顶）：验证者若再脱离出去起了进程，这一刀收不到它\n`)
  }
  return hit
}

/**
 * 被打断时该做的:先停掉那一轮测试,再还原,最后退出。
 *
 * **顺序是定死的。** 反过来先还原的话,从还原完到进程真退掉之间那一小段里,
 * 它还醒着、还在跑被改过的源码,还能再往盘上写一遍 —— 还原就白做了。
 *
 * 退出码非零 —— 这一次检查没跑完,不能算过。
 * 走 `process.exit` 而不是就地结束,是因为入口还把覆盖记录的还原挂在退出上:
 * 那一份原先也只在正常跑完时才还得回去,这一步顺带把它接上。
 */
export function onInterrupt(): never {
  killTest()
  restoreMutation()
  process.exit(1)
}

/**
 * 要接管的那几种打断。**三种都要装**:Ctrl-C 是一种,被杀掉和 CI 超时是另一种,
 * 终端关掉是第三种 —— 只接管其中一种,另外两条路照样把改动留在工作区里。
 *
 * 单拎出来是因为**派工那一侧要接管同一批**:各写一份的话,给自己那份加了一种、
 * 忘了给对面那份加,症状是「换个跑法就漏一种」,而漏掉的那种不响。
 */
export const INTERRUPTS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

/**
 * 装上信号处理。
 *
 * **装过就不再装。** 每个变异都要记一次现场,两百个变异装两百遍的话,同一个信号上
 * 挂满处理函数,Node 开始刷告警 —— 而那时被盖住的,正是人来看的那份变异结果。
 */
export function restoreOnInterrupt(): void {
  if (armed) return
  armed = true
  for (const sig of INTERRUPTS) process.on(sig, onInterrupt)
}

/**
 * 派工那一侧被打断时该做的:**先请每个 worker 自己收摊,都收完了再走。**
 *
 * 派工那一侧自己不改任何源文件(改的是各个 worker 目录里的副本),所以它没有现场可还;
 * 它欠的是另一样东西 —— 那几个 worker 各自手上都攥着一处改写和一个正在跑的验证者,
 * 而**它们自成一组、收不到打在派工进程上的那一刀**。派工进程直接退掉的话,
 * 那几组会被过继出去接着跑:跑的是被改过的源码,谁也没在看着。
 *
 * 所以这里只做一件事:把那一刀转发过去,然后**等它们说自己停了**。收到之后各个 worker
 * 走的是上面那条 `onInterrupt` —— 停掉手上的验证者、还原、非零退出,一条路径不分岔。
 *
 * **宽限期到了还没收完就硬来。** 等不到的那种(worker 自己卡死)不能变成派工进程
 * 陪着一起挂 —— 那时人看到的是「Ctrl-C 按了没反应」,比留下几个进程更难查。
 * 计时器由调用方注入:等多久是判定,而怎么计时是 I/O。
 *
 * `hard` **至多跑一次**。两条路都会走到它(都收完了、或者宽限期到了),
 * 而它那一步是删目录加退出 —— 跑两遍的话,第二遍删的是别人刚建的东西。
 */
export function stopJobs(
  live: readonly ChildProcess[], hard: () => void, graceMs: number,
  later: (fn: () => void, ms: number) => void,
): void {
  let done = false
  const once = () => { if (done) return; done = true; hard() }
  if (live.length === 0) { once(); return }
  let left = live.length
  for (const kid of live) {
    kid.on('close', () => { if (--left === 0) once() })
    kid.kill('SIGTERM')
  }
  later(once, graceMs)
}

/**
 * 同步等子进程的那几个写法。**名字后面要跟着左括号** —— 文字里提到它们不算,
 * 只有真的调用才算,否则连解释这条规矩的那段注释都会把自己判红。
 */
const BLOCKING_WAIT = /\b(execSync|execFileSync|spawnSync)\s*\(/

/**
 * 接管了信号的那个入口,有没有同步等子进程。撞上了返回那个名字,没撞上返回 undefined。
 *
 * **接管信号和同步等子进程不能同时存在。** 信号处理是排在事件循环上的,同步等会把
 * 循环整个挡住;挡住的那段时间里,接管过的信号一次也派发不出去。而变异跑起来之后
 * 几乎所有时间都在等子进程 —— 挡住的正是要接管的那一段。
 *
 * 更糟的是接管本身把默认动作压住了:没接管时 Ctrl-C 当场就结束进程;接管之后默认动作
 * 不作数,而处理函数又轮不上,那一刀于是被整个吞掉,循环把剩下两百个变异跑完,还以零
 * 退出 —— 一次没跑完的检查报成过了。**所以这是接管顺手带来的回归,不是它没管到的
 * 地方**,判据也就跟着接管一起放在这里(评审指出)。
 *
 * 判的是源文件的字面形状,和 `quoted.ts` 同一路数:不剥注释、不解析,逐行逐字地找。
 * 会不会误伤一段正好这么写的注释?会 —— 那时改注释,不改判据。
 */
export function blockingWait(src: string): string | undefined {
  const hit = BLOCKING_WAIT.exec(src)
  return hit === null ? undefined : hit[1]
}

let compiler: typeof Ts | undefined
/**
 * 接管了信号的那个入口从 git 入口引了哪些不该引的名字（ADR-221）。git 入口只有 `runGitAsync` 是异步等的，
 * 其余几个（`runGit`、`gitText`、`gitOrThrow`、`askGit`）都同步等子进程 —— 上面那条按字面找
 * `spawnSync(` 的判据看不穿这一层。读的是编译器的语法树：说明符最后一段是 `git-entry`（带不带 `.js`、`.ts`、`.mjs`
 * 这类后缀、带不带查询串，前面是哪一级目录都算，宁可多报）的静态导入里，除 `runGitAsync` 以外的每个名字原样交回；整份导入（`* as`、缺省导入）交回 `*`，因为认不出用了哪个。
 * 纯类型导入不算。认不出的：动态 `import()` 与经别的文件转手。
 */
export function syncGitImports(src: string): string[] {
  const ts = compiler ??= createRequire(import.meta.url)('typescript') as typeof Ts
  const file = ts.createSourceFile('entry.ts', src, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
  const out: string[] = []
  for (const st of file.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue
    if (!/(^|\/)git-entry(\.[cm]?[jt]s)?(\?.*)?$/.test(st.moduleSpecifier.text)) continue
    const clause = st.importClause
    if (clause === undefined || clause.isTypeOnly) continue
    if (clause.name !== undefined) out.push('*')
    const named = clause.namedBindings
    if (named === undefined) continue
    if (ts.isNamespaceImport(named)) { out.push('*'); continue }
    for (const el of named.elements) {
      if (el.isTypeOnly) continue
      const name = (el.propertyName ?? el.name).text
      if (name !== 'runGitAsync') out.push(name)
    }
  }
  return out
}

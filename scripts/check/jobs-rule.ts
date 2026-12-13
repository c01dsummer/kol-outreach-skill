/**
 * 变异跑的**派工**判定 —— 派几个、结论怎么带回来、派出去却没回话的怎么算。
 *
 * 变异跑起来之后几乎所有时间都在等验证者（实测一次完整 `npm run mutate` 里，
 * 每条变异各起一次验证者，占整条 `npm run check` 的大头）。要压这段时间只有两条路：
 * 让每一次跑得更快，或者同时跑几条。这个模块管后者的判定那一半。
 *
 * ## 为什么必须一人一个目录
 *
 * 一条变异是**真的改写一份源文件**，跑完再还回去。两条变异同时改同一棵树的话，
 * 验证者跑的是「两处改动叠在一起」那棵树 —— 而报告仍按条归因。那不是变慢，
 * 是**每一条的绿或红都不算数**。所以并行的单位是目录，不是进程：
 * 一个 worker 一份自己的源码树，改的、还的、写的覆盖记录全在自己那份里。
 *
 * ## 为什么是一条一派，不是先切好再发
 *
 * 先按条数切成 N 份最省事，但**切不平**：指名了验证者的那几条跑的是另一个验证者，
 * 代价与缺省那个不可比 —— 自检一次要几十秒，需求测试一次一两秒。原型上量过：
 * 静态切成几份轮流发，带自检那几份明显落在后面，剩下的空转等它 —— 那段空转
 * 正是那两条自检的代价（当时的条数与秒数钉在 ADR-72）。要靠静态切法摊平，就得先知道每条要跑多久。
 * 那个数如今每跑一次都量（`Ran.ms`，收尾按验证者记账，ADR-99 第十四节），可拿上一跑的数去切下一跑仍是猜，
 * 而猜一个写进代码就是把「不知道」伪装成「知道」。
 *
 * 一条一派不需要那个数：谁先空出来谁接下一条。代价是每条要回一句话，
 * 也就是下面这个格式。
 *
 * ## 派出去却没回话的，算「没查过」，不算通过
 *
 * worker 崩了、被杀了、汇报行被截断 —— 这几种在输出上长得都一样：**那一条没有结论**。
 * 把它当成「跑过了、没事」是 `process/README.md` 总纲里那个头号事故（把第三档压进
 * 「是」）。所以派出去的编号要逐个核回来，少一个就是硬失败。
 *
 * ## 不属派工的一格
 *
 * `processEnded` 是自检夹具判「观察到的进程收完了没有」的判定（ADR-133），不是派工。它住这里，
 * 是因为它与 `ownGroup` 读同一种 `/proc/<pid>/stat` 正文、用同一种切法；自检本身在验证基础设施
 * 闭包里，这条判定只有放在规则模块里才有变异守着。
 */

import type { RunVerdict } from './mutate-rule.js'

/** 一条变异跑完的结论。四种来自 `judgeRun`，外加「锚点失效，压根没应用上」 */
export type Outcome = RunVerdict | 'not-applied'

const OUTCOMES: readonly string[] = ['caught', 'elsewhere', 'crashed', 'survived', 'not-applied']

/**
 * 汇报行的记号。**写的一方和读的一方只此一份** —— 两边各写一个字面量的话，
 * 改一边不改另一边的症状是「每一条都没回话」，而那时报的是一整跑全军覆没，
 * 人会去翻变异集，不会去翻这个记号。
 *
 * 挑一个正常输出里不会出现的字符：worker 那一侧只往 stdout 写这一种行，
 * 但验证者的输出万一漏出来一行，也不能被认成结论。
 */
const MARK = '⟦结论⟧'

/**
 * 跑一条变异得到的东西：结论，外加判「跑不起来」那一档要摆出来的现场。
 *
 * **现场必须跟着结论走。** 派工跑的时候「跑」在 worker 进程里、「报」在派工进程里，
 * 现场留在 worker 的局部变量里过不了那道边界 —— 报告就只剩一句「跑不起来」而没有
 * 为什么，而那正是这一档唯一的用处（分辨「真崩了」与「这一次不巧」）。
 */
export interface Ran {
  outcome: Outcome
  /** 验证者的退出码。被信号杀掉时是 `null` —— 和「退出码 0」不是一回事 */
  status: number | null
  /** 是不是因为点名的那些都红了而被主动停掉 */
  stopped: boolean
  /** 验证者说过的话。**只有判 `crashed` 那一档才带回来**，理由在 `reportLine` 上 */
  output: string
  /**
   * 跑验证者花了多少毫秒（墙钟，从起验证者到它退出；锚点失效没跑的是 0）。
   * 点名的都红了、被主动停掉的那几条，量到停下为止。
   * **必须是有限、非负的数**：0 合法（锚点失效那一档写的就是 0），带小数也合法；
   * 读回来时不是这样的一行认不出（`parseReport`），不替它转换、不兜底成 0。
   *
   * 有了它才打得出那个乘法（ADR-99 第八节、第十三节）：每个验证者被几条变异用 × 每条跑多久。
   * **派工跑的时候它要穿过 worker 的进程边界**，所以和别的字段一样写进汇报行、由 `parseReport` 逐字段验。
   */
  ms: number
  /**
   * 验证者实际启动的观测；缺席为旧回报没有观测，不从结论或 ms 补出。
   * 只供成本取数，不改变原结论；实际 spawn 观察由后续入口接线提供。
   */
  started?: boolean
  /**
   * 这一次红过的有名字的断言（`never-red-rule.ts` 的 `creditedReds`，ADR-240）。缺席是旧回报没记，
   * 不当成「什么都没红」。派工跑时要穿过 worker 的进程边界，同别的字段一样写进汇报行、由 `parseReport` 逐项验
   */
  red?: string[]
}

/**
 * 一条变异的结论怎么写成一行。
 *
 * **整份编码成 JSON**，不是用空格拼：现场是多行的，而这条线是按行读的 ——
 * 拼出来的话第一个换行就把一行劈成两行，后半截成了「认不出的那种」。
 * `JSON.stringify` 会把换行转义掉，一行还是一行。
 *
 * **只有 `crashed` 那一档带现场。** 另外四档的结论自己就够清楚，而整跑那一大批各带一份
 * 完整输出要从管道里挤过去，白花钱。这不是省事，是那一档之外没人读它。
 */
export const reportLine = (id: string, ran: Ran): string =>
  `${MARK} ${JSON.stringify({ ...ran, id, output: ran.outcome === 'crashed' ? ran.output : '' })}`

/**
 * 这一行是不是在**试图**汇报结论 —— 认得记号就算，哪怕后面读不出来。
 *
 * `parseReport` 把「不是汇报行」和「是汇报行但读不出来」都交回 undefined，对读的人是
 * 同一件事；**对派工那一侧不是**。前者是验证者漏出来的一句闲话，跳过就行；后者意味着
 * 那一条从此不会有结论了，而 worker 正等着下一个编号 —— 不收摊的话它永远等下去，
 * 整跑挂住。而挂住比硬失败更坏：模块头上承诺的是「少一个就是硬失败」，挂住连核账
 * 那一步都走不到。
 */
export const looksLikeReport = (line: string): boolean => line.startsWith(`${MARK} `)

/**
 * 一行汇报读回来。**认不出就是 undefined，不猜。**
 *
 * 认不出的有好几种（不是这个记号开头的、不是合法 JSON、少字段、字段类型不对、
 * 结论那个词不在表里），但对调用方是同一件事：这一行不带结论。真正要紧的是
 * **不许把认不出的当成「跑过了」** —— 一个把未知词兜底成 `caught` 的读法，
 * 会让一条崩掉的变异安静地记成被抓到。
 *
 * **每一个字段都要验，不是只验结论那个词。** 只验到「是个对象」为止的话，
 * 一份 `status` 是字符串、`output` 缺失的行会通过这一关，然后在报告里被当成现场去印 ——
 * 该说「这一行读不出来」的地方变成一句不知所云的诊断（`claims.ts` 的
 * `claimsWellFormed` 是同一条道理，那边也栽过）。
 */
export function parseReport(line: string): ({ id: string } & Ran) | undefined {
  if (!line.startsWith(`${MARK} `)) return undefined
  let raw: unknown
  try { raw = JSON.parse(line.slice(MARK.length + 1)) } catch { return undefined }
  if (raw === null || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const { id, outcome, status, stopped, output, ms, started } = r
  if (typeof id !== 'string' || id === '') return undefined
  if (typeof outcome !== 'string' || !OUTCOMES.includes(outcome)) return undefined
  if (status !== null && typeof status !== 'number') return undefined
  if (typeof stopped !== 'boolean' || typeof output !== 'string') return undefined
  // 计时同样逐字段验（契约在 `Ran.ms`）。写的一侧交了 NaN／Infinity 时线上是 null，手写的 1e999 读回来是 Infinity，都认不出
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined
  const hasStarted = Object.hasOwn(r, 'started')
  if (hasStarted && typeof started !== 'boolean') return undefined
  // 红过的断言一项一项验：混进一个不是名字的东西，清单上就会多出或少掉一条，而看不出是这一行坏了
  const red = r.red
  const hasRed = Object.hasOwn(r, 'red')
  if (hasRed && !(Array.isArray(red) && red.every(x => typeof x === 'string'))) return undefined
  return { id, outcome: outcome as Outcome, status, stopped, output, ms,
    ...(hasStarted ? { started: started as boolean } : {}),
    ...(hasRed ? { red: [...red as string[]] } : {}) }
}

/** 派给一个 worker 的下一步：一个编号，或者关掉它的输入 —— 它收完手上那条就退出 */
export type Hand = { send: string } | { end: true }

/**
 * 「一条一派」的那一步（ADR-72 第 211 行那张欠条）：worker 起来时调一次，每交回一条结论再调一次。
 * **从共用的队列里取走**那一条 —— 只看不取的话，下一个来要的领到同一条，同一条跑两遍、
 * 末尾那条没人跑。队列空了交回关输入：不关的话 worker 一直等下一个编号，`close` 永远不来。
 *
 * 这是判定不是 I/O（`docs/CONVENTIONS.md` 第 10 条）：顺序错了会漏跑或者挂住。入口只留
 * 起进程、写管道、关输入。
 */
export function handNext(queue: string[]): Hand {
  const id = queue.shift()
  return id === undefined ? { end: true } : { send: id }
}

/** worker 交回的一行，派工那一侧怎么接 */
export type WorkerLine = { report: { id: string } & Ran } | { skip: true } | { end: true }

/**
 * 读得出是结论：交回结论，入口记账、再派下一条。没有记号的是验证者漏出来的闲话：跳过。
 * **带着记号却读不出来**：让这个 worker 收摊 —— 理由见 `looksLikeReport`，剩下的编号由别的
 * worker 领，没领到的由核账报出来。
 */
export function workerLine(line: string): WorkerLine {
  const r = parseReport(line)
  if (r !== undefined) return { report: r }
  return looksLikeReport(line) ? { end: true } : { skip: true }
}

/** 一个验证者在这一跑里的账：用了几条、实测花了多久 */
export interface BillRow {
  /** 验证者的名字（`VERIFIERS` 的键，缺省那个是 `test`） */
  verifier: string
  /** 这一跑里由它来验、而且真跑了的变异条数 */
  count: number
  /**
   * 这些条的墙钟逐条相加（毫秒）。**不是串着跑要花多久的估计**：派工并行时各条可能互相抢核
   * （验证者自己还会起子进程），单条可能比串着跑慢，也可能不慢。整跑的墙钟也不一定比这个和短：
   * 这个和只量起验证者到它退出那一段（同 `Ran.ms`，从进程报 `spawn` 起），进程起来之后的启动、
   * 装模块的时间都在里面；开跑前的体检、子集基线、复制隔离目录、起 worker、写变异与还原、
   * 调 `spawn` 到进程报 `spawn` 那一小段、收尾都不在里面。派了 worker、各条时间段互相重叠时，
   * 整跑可以比它短。串着跑时各条时间段不重叠，整跑比这个和长靠的是这些不计时的开销，**不是保证**：
   * 每条 `ms` 在 `mutate.ts` 里取整到毫秒、这里直接相加，每条最多多记半毫秒，没有哪条规矩保证
   * 不计时的开销大过累计的取整误差（ADR-99 里 PR #174 第三轮评审登记的那一条）。
   * 单跑一次的样本，不是区间。
   */
  totalMs: number
  /** 平均每条（毫秒）= totalMs / count */
  meanMs: number
}

/**
 * 按验证者记账 —— 那个一直没打的乘法（ADR-99 第八节欠条）。
 *
 * 输入是这一跑里**真跑了**的每一条（锚点失效没跑的由调用方先剔掉）：用的哪个验证者、跑了多少毫秒。
 * 按验证者分组，交回每组的条数、合计、平均。**合计大的排前面**（同样大时按名字），
 * 人一眼先看到钱花在哪。没有输入就交回空数组。
 *
 * 这只是一个参考数：没有任何检查拿它做判断，规矩也不按秒数拦改动（ADR-97）。
 * 它回答的是「给这个验证者加一秒，整跑要乘以多少条」—— 答案就是 `count`。
 */
export function verifierBill(timed: readonly { verifier: string; ms: number }[]): BillRow[] {
  const by = new Map<string, { count: number; totalMs: number }>()
  for (const { verifier, ms } of timed) {
    const row = by.get(verifier) ?? { count: 0, totalMs: 0 }
    row.count += 1
    row.totalMs += ms
    by.set(verifier, row)
  }
  return [...by].map(([verifier, { count, totalMs }]) => ({ verifier, count, totalMs, meanMs: totalMs / count }))
    .sort((a, b) => b.totalMs - a.totalMs || (a.verifier < b.verifier ? -1 : a.verifier > b.verifier ? 1 : 0))
}

/**
 * 账单怎么印：每个验证者一行，写出名字、条数、平均每条几秒（保留一位小数）、
 * 逐条合计几秒（四舍五入到整秒）与约几分钟（保留一位小数），
 * 以及那个乘法 ——「它每慢 1 秒，整跑串行多 <条数> 秒」。没有行就交回空数组（什么都不印）。
 *
 * **不写成等式。** 平均和合计各自取整，「条数 × 平均」与合计常差零点几秒（7 条、平均 1.3 秒，
 * 合计却是 9 秒）；写成「× … = …」就是一句自己对不上的算式。
 * 合计叫「逐条合计」不叫「串行合计」，理由在 `BillRow.totalMs`。
 */
export function billLines(rows: readonly BillRow[]): string[] {
  return rows.map(r =>
    `  ${r.verifier}：${r.count} 条，平均每条 ${(r.meanMs / 1000).toFixed(1)} 秒，逐条合计 `
    + `${Math.round(r.totalMs / 1000)} 秒（约 ${(r.totalMs / 60000).toFixed(1)} 分钟）`
    + ` —— 它每慢 1 秒，整跑串行多 ${r.count} 秒`)
}

/**
 * 这一跑派几个 worker。**说不清要几个就交回 undefined**，由入口当场拒绝 ——
 * `MUTATE_JOBS=abc` 悄悄按机器核数跑，是把一个写错的配置当成没写。
 *
 * 命令行压环境变量：临时改一次不该要求先改环境。都没写就按机器核数。
 * 再按要跑的条数收口 —— 派出去的 worker 比变异还多，多出来那几个只是白起一遍进程。
 *
 * **旗标本身写坏了当场抛**：这两种写错与 `group-rule.ts` 的 `parseOnlyStrict` 同等待遇（ADR-99「2026-11-14：`--jobs=` 也照 `--only=` 的读法」一节；它还拒不认识的参数，这里不管）：
 * 写了两次只认头一个、空格写法 `--jobs 3` 当成没写，都是把写的人以为自己给的那个数换成了另一个，
 * 不是「说不清要几个」那一种。
 */
export function jobsWanted(
  argv: readonly string[], env: string | undefined, cpus: number, total: number,
): number | undefined {
  if (argv.includes('--jobs')) throw new Error('--jobs 要写成 --jobs=<个数>，不认空格写法')
  if (argv.filter(a => a.startsWith('--jobs=')).length > 1) throw new Error('变异测试只能写一次 --jobs=')
  const flag = argv.find(a => a.startsWith('--jobs='))
  const asked = flag === undefined ? env : flag.slice('--jobs='.length)
  if (asked === undefined) return Math.max(1, Math.min(cpus, total))
  const n = Number(asked)
  if (!Number.isInteger(n) || n < 1) return undefined
  return Math.max(1, Math.min(n, total))
}

/**
 * 这一跑只跑变异清单的第几份（ADR-197）。`MUTATE_SHARD=k/n`：清单按子集配置成摞、按实测秒数分成 n 份（ADR-200、ADR-203，见 `shardPlan`），这一跑跑第 k 份；
 * 没写（或写空）就是整份，也就是 1/1。**说不清是哪一份就交回 undefined**，由入口当场拒绝 ——
 * 写错的分法悄悄按整份跑，CI 上几台 runner 会各跑一遍全量，人以为分了、其实没分；
 * 悄悄按 1/1 以外的哪一份跑更坏：有几份谁也没跑，却没有一处会红。
 *
 * 只在 CI 上用（`.github/workflows/check.yml` 的变异那几个 job）：本地 `npm run check` 不写它，照旧整份。
 */
export function shardWanted(env: string | undefined): { index: number; count: number } | undefined {
  if (env === undefined || env.trim() === '') return { index: 1, count: 1 }
  const m = /^(\d+)\/(\d+)$/.exec(env.trim())
  if (m === null) return undefined
  const index = Number(m[1]), count = Number(m[2])
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count)) return undefined
  if (index < 1 || index > count) return undefined
  return { index, count }
}

/**
 * 分份时一条变异归哪一摞（ADR-200）：验证者（没写的是需求测试）与它选跑的那几组（排好序）。整跑的（`only` 是 undefined）没有子集基线，交回 undefined，各自成一摞。
 * 变异一步分份、负载闸门（`shard-load.ts`）与主干实测（`mainCostWeights`）都用这一个键，与成本报告的配置键（`configurationKey`）同形 —— 各写一份的话，闸门量的就不是实际的分法。
 */
export function shardKey(by: string | undefined, only: readonly string[] | undefined): string | undefined {
  return only === undefined ? undefined : JSON.stringify([by === undefined ? 'test' : by, [...only].sort()])
}

/**
 * 整份清单怎么分成 count 份（ADR-200、ADR-203）：**同一种子集配置的整摞落在同一份里**，那种配置的正常基线就只在那一份跑一次。
 * `keyOf` 交回这一条的配置键（`shardKey`）；交回 undefined 的各自成一摞。`weigh` 交回一摞有多重（入口用 `shard-load-rule.ts` 的 `pileSeconds`：
 * 这种配置一次基线加摞里条数条变异的实测秒数），拿到的是这一摞的键与摞里的条目（照清单原顺序）。
 * 摞从重到轻排（一样重的按在清单里第一次出现的先后），逐摞发给眼下最轻的那一份（一样轻的给编号小的）。
 * 交回 `shardAt`（第 i 条落在第几份，从 0 数）与 `loads`（每一份的重量）。
 *
 * 按实测秒数配而不按条数配（ADR-203 第二节）：按条数分时三份条数一样多，实测秒数差到最重一份比平均高三成 ——
 * 各种配置每条变异的代价差几十倍。用的是主干上一跑量的数（ADR-254）、不是这一跑量的数：这一跑的各份读同一份，分得一样。
 * 不再轮流发：轮流发时每一份都碰到约八成的配置，每种配置的基线三份各跑一遍（ADR-197 第五节那张欠条）。
 */
export function shardPlan<T>(items: readonly T[], keyOf: (item: T) => string | undefined, weigh: (key: string | undefined, pile: readonly T[]) => number, count: number):
  { shardAt: number[]; loads: number[] } {
  const piles: { key: string | undefined; pile: number[] }[] = []
  const byKey = new Map<string, number[]>()
  items.forEach((item, i) => {
    const key = keyOf(item)
    const known = key === undefined ? undefined : byKey.get(key)
    if (known !== undefined) { known.push(i); return }
    const pile = [i]
    piles.push({ key, pile })
    if (key !== undefined) byKey.set(key, pile)
  })
  const order = piles.map(({ key, pile }, at) => ({ pile, at, weight: weigh(key, pile.map(i => items[i])) })).sort((a, b) => b.weight - a.weight || a.at - b.at)
  const loads: number[] = Array.from({ length: count }, () => 0)
  const shardAt: number[] = items.map(() => -1)
  for (const { pile, weight } of order) {
    let to = 0
    for (let s = 1; s < count; s++) if (loads[s] < loads[to]) to = s
    loads[to] += weight
    for (const i of pile) shardAt[i] = to
  }
  return { shardAt, loads }
}

/**
 * 第 index 份（从 1 数）是哪几条：`shardPlan` 那个分法里落在这一份的，照清单原顺序交回。
 * 每一条恰好落在一份里，几份合起来就是整份清单；每一份各自算，算出来的分法一样。
 */
export function shardOf<T>(items: readonly T[], keyOf: (item: T) => string | undefined, weigh: (key: string | undefined, pile: readonly T[]) => number, index: number, count: number): T[] {
  const { shardAt } = shardPlan(items, keyOf, weigh, count)
  return items.filter((_unused, i) => shardAt[i] === index - 1)
}

/**
 * 派出去了、却没有结论回来的那些编号。**顺序按派出去的顺序**，报告里才指得回表里那一行。
 *
 * 不做「多回来的」那一半：一个编号被答错成另一个，缺的那头照样在这里露出来，
 * 而多一条判据就多一处要维护的说法。
 */
export function missingVerdicts(handed: readonly string[], reported: ReadonlySet<string>): string[] {
  return handed.filter(id => !reported.has(id))
}

/**
 * worker 的那份副本**带哪些文件**：清单由 git 说（`git ls-files -z --cached --others --exclude-standard`，
 * 受跟踪的加上没被忽略的），这里只做解析与两道不交给 git 的挡（ADR-72 第 303 行）。
 *
 * 为什么这是判定而不是 I/O：`docs/CONVENTIONS.md` 第 10 条把「跳过哪些目录、
 * 哪些文件算数」明写在判定那一层 —— 它决定 worker 看得见什么。这里错一格的后果
 * 不是跑得慢：**一份装着密钥的 `.env.local` 会被复制进每个 worker 目录**，
 * 正常跑完会删，被硬杀就留在盘上。
 *
 * 原先这里是两张手抄的跳过表（逐字比一张、按前缀一张），合起来是 `.gitignore` 的**手抄本**，
 * 而手抄本会漂：实测漂过一次，`.gitignore` 里写着 `.env.local`，表里只有 `.env`。改成问 git 之后，
 * 要记的只剩 `.gitignore` 那一份，漏登记的东西会出现在 `git status` 里。没登记进去的密钥文件仍会被带进副本
 * （它没受跟踪、也没被忽略）—— 所以下面 `.env` 那一道挡留着；带斜杠的那几行只挡目录，根上同名的符号链接
 * git 照列（ADR-72 末节已知边界）。
 *
 * 以 `/` 结尾的一项不带：那是 git 认出来的一整个没受跟踪的嵌套仓库（比如树里的一份 worktree、一份克隆），
 * 不是这棵树的文件，照文件复制会当场 `EISDIR`。
 *
 * 不交给 git 的两道：
 * - `mutate` 自己占着的两处：作业目录在 `.check-cache` 底下（带进去就是把自己复制进自己），
 *   `node_modules` 换成一条符号链接。一棵没写 `.gitignore` 的树（自检的玩具语料就是）里它们是
 *   「没被忽略的」，git 会列出来。
 * - 路径里哪一节以 `.env` 开头的一律不带：worker 不需要任何 `.env`，它继承派工进程的环境变量；
 *   `.gitignore` 里只写了 `.env` 与 `.env.local`，一份没登记的 `.env.production` git 会照列。
 *   跟着被挡掉的还有受跟踪的 `.env.example`，是有意的：没有任何代码从盘上读它。
 *
 * 不开工的两种（交回 `fault`，入口照原话报、以 1 退出）：当前目录不是仓库顶层（`prefix` 是
 * `git rev-parse --show-prefix` 的那一行，顶层时为空 —— 不在顶层时 git 只列这一层底下的，
 * 带出去的是半棵树）；清单是空的（一个文件都不带，验证者跑的是一棵空树）。
 */
const OWNED = ['.check-cache', 'node_modules']
export type CopyList = { files: string[] } | { fault: string }
export function workerCopyList(prefix: string, listing: string): CopyList {
  if (prefix.trim() !== '') return { fault: `当前目录不是仓库顶层（git 说这里在仓库的 ${prefix.trim()} 底下）` }
  const files = [...new Set(listing.split('\0'))].filter(p => p !== '' && !p.endsWith('/'))
    .filter(p => !OWNED.includes(p.split('/')[0]) && !p.split('/').some(part => part.startsWith('.env')))
  if (files.length === 0) return { fault: 'git 列出来要带进副本的文件一个也没有' }
  return { files }
}

/**
 * `spawn` 交回来的这个对象**根本没起来** —— 起进程时资源不够（打开的文件数到顶）时，
 * Node 在装管道之前就返回：`stdin`、`stdout`、`pid` 全是 undefined，而且不同步抛，
 * 真正的 errno 要等 `error` 事件才送到。
 *
 * 不先问这一句的后果**不是崩**，是**报错指错了地方**：紧跟着那句给 stdin 装监听器
 * 是同步的，会先一步抛「读不到 undefined 上的属性」，被外层接住打印出来 ——
 * 闸门那一侧照样非零退出、目录照样收干净，但人看到的原因是派工代码有 bug，
 * 于是去翻派工代码，而该做的是调高允许打开的文件数、或者少派几个。
 */
export function noStdio(kid: { stdin?: unknown }): boolean {
  return kid.stdin === null || kid.stdin === undefined
}

/**
 * 这个对象**根本没起来**，所以不许对它发信号。
 *
 * `spawn` 因为资源不够没起来时交回的对象上 `pid` 是 undefined，而对它调 `kill`
 * 打出去的**不是「那个子进程」** —— 实测那一刀落在**调用者自己这个进程组**上：
 * 进程当场 137（SIGKILL，不是未捕获异常的 1），紧跟在后面的收尾一句也走不到，
 * 半成品连同被改过的源码留在盘上。在终端里跑的话，挨刀的还包括人的那个前台组。
 *
 * 这条判定在别处已经有一份（`mutate-restore.ts` 停测试那一步的 `pid === undefined`
 * 就返回），而硬来那一步漏了 —— 同一个坑的第二处。抽在这里是为了第三处不要再漏，
 * 也为了它能被变异守住：`mutate.ts` 在自检的验证基础设施闭包里，指着它、显式写了
 * `by` 且不是 `test` 的变异会被「自己验自己」拦下；不写 `by` 或写 `by: test` 不被拦，
 * 但当前需求测试没走到硬来时跳过未启动对象的那段接线，留在入口里就只有自检夹具守这一半。
 */
export function neverStarted(kid: { pid?: number }): boolean {
  return kid.pid === undefined
}

/**
 * 硬来那一步**该对谁发信号** —— 起来了的都要，没起来的一个都不要。
 *
 * 为什么是一整个筛子、而不是在入口里写一句 `if (没起来) continue`：
 * **入口里的接线缺省那个验证者够不到**（`process/4-VERIFY.md`：改在那儿的变异只会
 * 「存活」）。守卫留在入口里的话，把那一句删掉，`neverStarted` 的单测和负片照样全绿 ——
 * 判定被守住了，而「入口到底有没有调它」没人守。整个筛子搬进来之后，入口只剩
 * 「遍历它交回来的那些」，而**筛错了谁**是这里的事，有单测也有负片。
 * （#112 第二轮机器评审指出，那一轮 0 条讨论串、两条都在汇总的「抑制」里。）
 */
export function signalTargets<T extends { pid?: number }>(kids: Iterable<T>): T[] {
  return [...kids].filter(kid => !neverStarted(kid))
}

/**
 * 硬来那一步要收掉的**验证者那一组**,它的号怎么从 worker 传到派工进程。
 *
 * ## 为什么非传不可
 *
 * 拓扑是两层,而且两层的组不一样(`mutate.ts` 两处 `spawn` 实测):
 * worker 起的时候没有 `detached`,跟派工进程同一组;验证者起的时候 **有** `detached`,
 * 自成一组。验证者那个 `detached` 去不掉 —— 「见齐就停」靠 `process.kill(-验证者pid)`
 * 连验证者自己起的(没再自成一组的)子进程一起收(那一刀是 SIGTERM,tsx 壳会转发给底下那个真正跑脚本的
 * 进程,再往下一层它够不到);硬来和被打断时那一刀是 SIGKILL,壳转发不了,连底下那个
 * 也要靠这个负号。不自成一组就没有那个负号可用(实跑见 ADR-70 历史文件「追记：补两条负片」一节第六小节那块)。
 *
 * 于是派工进程手上没有任何一个号能打到验证者那一组:杀 worker 那一组会打到自己,
 * 杀 worker 自己够不到孙子。**只剩把号传上来这一条。**
 *
 * ## 为什么走文件,不走已经有的那根 stdout 管子
 *
 * **硬来那一步是同步的,而管道不是。** 它从三个地方进来 —— `error` 事件、`noStdio`、
 * 建目录那一圈的外层 catch —— 其中后两条发生在派工进程**一次事件循环都还没转过**的时候
 * (建副本 → `spawn` → 第一次 `hand()` 是一整趟同步)。那时管道里就算躺着一行号,
 * 也还没变成「派工进程知道」。文件不挑这个:`readFileSync` 当场就读得到。
 *
 * 代价诚实写在这里:**fd 到顶那一次硬来,号一个都读不出来**,那几组验证者照旧漏掉。
 * 挡住的是「不吭声」——读不动要出一句 `warn`(见 `hardStopPlan`),不是静默退化成空操作。
 *
 * ## 为什么经命令行参数告诉 worker,不经环境变量
 *
 * 环境变量会**继承下去**:worker 起验证者时 `env: { ...process.env }` 原样带过去,
 * 验证者又可能是另一个 `mutate`(自检把它当工具起)。那样每一层都要「记得掐掉」,
 * 而漏掉一层的症状是一份号文件被两个进程抢着写,读回来的号指向别人。
 * 命令行参数天生不继承 —— 验证者是 `tsxCommand([verifier.script])` 起的,argv 是新的,
 * 看不见这个参数。**没有一处要记得掐,也就没有一处会漏。**
 */
export const BEACON_FLAG = '--beacon='

/**
 * 这一跑的作业目录：作业根底下、按**派工进程的号**分开的一层（ADR-74 第 237 行）。
 *
 * 原先所有跑共用作业根，worker 目录叫 `w0`、`w1`……开头那句整删又删的是整个根 ——
 * 两跑同时开，后来的那个把先来的那份连同号文件一起抹掉，先来的那个硬来时读到 ENOENT、
 * 当成「没号」一声不响放过，它底下的验证者那一组就留着了（实测，记在 ADR-74）。
 * 分开之后每一跑只在自己这一层里建；根底下别的跑留下的层，由 `staleRunDirs` 判谁能清（进程已不在的）。
 */
export function jobsRunDir(jobsRoot: string, dispatcherPid: number): string {
  return `${jobsRoot}/${dispatcherPid}`
}

/**
 * 第 `i` 个 worker 的号文件搁哪。**派工进程算一次**,既记在自己表里、又拼进 argv 交给 worker。
 *
 * **是 `w<i>/` 的兄弟,不是它的孩子。** 那个目录是照 git 清单建出来的源码树,
 * 也是验证者的 cwd,还是收尾那句 `rmSync` 的目标。号文件落进去会跟着被复制、
 * 被检查链看见、被当成树的一部分。放在外面、仍在这一跑的作业目录底下,收尾顺手收掉。
 *
 * 两跑不会读到对方的号,靠的是 `runDir` 本身已经按派工进程分开(`jobsRunDir`);
 * 原先名字里带派工进程的号挡的就是这一头,而它挡不住别人把我们这份删掉 —— 那一格现在由
 * 「各删各的那一层」堵上。**号被系统回收**给别人这一格照旧没堵。
 */
export function beaconPathOf(runDir: string, i: number): string {
  return `${runDir}/w${i}.verifier`
}

/**
 * 作业根底下哪几层可以清掉：名字是一个正整数(派工进程的号),而那个进程**已经不在了**。
 *
 * 原先「下一跑开头整删」顺带收掉了上一跑被 SIGKILL 留下的半成品；各删各的之后这件事要另判,
 * 否则被硬杀的那一跑留下的副本永远没人收。两头都不许错：
 * - 进程还在的不清 —— 那正是本条要堵的「后来的抹掉先来的」。问不出来(没权限发信号)也算在。
 * - 名字不是号的不碰 —— 旧布局(`w0`、`baseline-0`、号文件)或别的东西,不知道是谁的,不猜。
 *
 * ⚠️ 号被回收给一个不相干的进程时,那一层会一直留着(只占盘,不误删);
 * 共用同一棵树、却不在同一个进程号空间里的两跑(比如一跑在容器里)会把对方当成已不在 —— 记在 ADR-74。
 */
export function staleRunDirs(names: readonly string[], alive: (pid: number) => boolean): string[] {
  return names.filter(n => /^[1-9][0-9]*$/.test(n) && !alive(Number(n)))
}

/**
 * 这一跑有没有人收号,收在哪。**没有就是 undefined,不猜一个默认路径。**
 *
 * 三种「没有」都要认出来:串行那条路(压根不派工)、被当工具起的 `mutate`、`--brief`。
 * 空值那一种尤其要挡 —— `--beacon=` 后面什么都没有时若当成合法路径,worker 会去写一个
 * 空路径,抛在 `close` 监听器里,那一轮的还原整个不跑,被改过的源文件留在工作区。
 */
export function beaconFrom(argv: readonly string[]): string | undefined {
  const flag = argv.find(a => a.startsWith(BEACON_FLAG))
  if (flag === undefined) return undefined
  const path = flag.slice(BEACON_FLAG.length)
  return path === '' ? undefined : path
}

/**
 * worker 这一侧**整个筛子**:这一轮该不该留号、留在哪、留什么。
 *
 * 为什么是一整个筛子而不是在入口里写一句 `if`:**入口里的接线缺省那个验证者够不到**
 * (`process/4-VERIFY.md`:改在那儿的变异只会「存活」)。守卫留在入口里的话,把那一句
 * 删掉,这里的单测和负片照样全绿 —— 判定被守住了,而「入口到底有没有调它」没人守。
 * 和 `signalTargets` 同一个路数。
 *
 * 两道拒:**没人收**(串行路)不留;**验证者压根没起来**(`pid` 是 undefined,
 * 复用 `neverStarted` 那条判据)也不留 —— 留了也只是一行 `undefined` 字样,
 * 读回来就是「该杀谁不知道」,而那比没有号更糟:它看起来像有。
 *
 * 正文末尾那个换行**是格式的一部分**,不是排版:读的那一半据此认「这一份写完了没有」。
 * 少了它,一次写到一半的 `12345` 会被读成 `1234` —— 那是对着一整组不相干的进程开刀。
 */
export function beaconNote(
  beacon: string | undefined, pid: number | undefined,
): { path: string; text: string } | undefined {
  if (beacon === undefined) return undefined
  if (neverStarted({ pid })) return undefined
  return { path: beacon, text: `${pid as number}\n` }
}

/**
 * 该抹哪一份号,没有就 undefined。
 *
 * **抹号和留号一样是判定,必须成对住在这里。** 留在入口里写成一句裸的
 * `rmSync(beacon, …)` 的话,串行那条路上 `beacon` 是 undefined,当场
 * `ERR_INVALID_ARG_TYPE` —— 而它抛在验证者的 `close` 监听器里,于是那个 promise
 * 永不落地、`runOne` 的 `finally` 不跑、**被改过的源文件留在工作区**。
 * 成对搬进来之后,入口只剩「它给了就抹」,写不出那种坏法。
 */
export function beaconGone(beacon: string | undefined): string | undefined {
  return beacon
}

/**
 * 从 `/proc/self/stat` 的正文里取**这个进程自己那一组的号**。
 *
 * 为什么要读 procfs:`'getpgrp' in process` 实测是 `false` —— Node 没有把它露出来,
 * 而自保守卫必须比**组号**。比 pid 是一道假守卫:实测 shell 底下
 * `pgid(27794) ≠ pid(27795)`,那一条永远不命中,配它的负片也就是一条假负片。
 *
 * 切法要讲究:**从最后一个 `)` 之后切,取第 3 段**(state、ppid、pgrp)。
 * 按空格整行切再取第 5 段的写法,遇到 comm 里带空格或右括号的进程就取到别的数上 ——
 * 而那个数会被当成「我自己这一组」拿去比对,比错了等于没有守卫,且不响。
 *
 * 读不出来交回 undefined。**那时这一格就是没守**,不假装守住了 —— 非 Linux、
 * procfs 没挂的时候都是这样,如实记在 ADR-74。
 */
export function ownGroup(stat: string): number | undefined {
  const tail = stat.slice(stat.lastIndexOf(')') + 1).trim()
  if (tail === '') return undefined
  const pgrp = tail.split(/\s+/)[2]
  if (pgrp === undefined) return undefined
  const n = Number(pgrp)
  return Number.isSafeInteger(n) && String(n) === pgrp ? n : undefined
}

/**
 * 对一个进程的一次观察：`/proc/<pid>/stat` 的正文（读得到时），以及随后发 0 号信号的结局
 * （`'delivered'` 或 errno 码）。只装事实，判在 `processEnded`。先读状态、后发信号是接线那边的事，
 * 理由写在那里。
 */
export type ProcessProbe = { signal0: string; stat?: string }

/**
 * 观察到的这个进程**还会不会再执行任何代码**。自检夹具据此判「进程树收完了没有」（ADR-133）。
 *
 * 0 号信号对僵尸照样送达。僵尸只差父进程回收；收养孤儿的进程回收得慢时，只看信号就把
 * 「已经结束」判成「还活着」，夹具在被测入口正常收尾时也判红。所以送达了还要看状态。
 *
 * 但**状态 `Z` 不等于整个进程不再执行**：线程组的头线程先退出、别的线程还在跑时，`stat`
 * 那一格同样是 `Z`。所以还要看同一行里的线程数（第 20 段，从最后一个 `)` 之后数是下标 17）：
 * 只剩它自己那一个，才是真的僵尸。
 *
 * 切法与 `ownGroup` 同一条理由：从**最后一个** `)` 之后切 —— comm 里可以带空格和右括号。
 * 没有正文（非 Linux、procfs 没挂）、认不出形状都**不算结束**：那一侧是照旧报红，响的；
 * 反过来把认不出当成结束，是把一个还会执行的进程放过去，不响。
 */
export function processEnded(probe: ProcessProbe): boolean {
  if (probe.signal0 === 'ESRCH') return true
  if (probe.stat === undefined) return false
  const close = probe.stat.lastIndexOf(')')
  if (close < 0) return false
  const after = probe.stat.slice(close + 1).trim().split(/\s+/)
  return after[0] === 'Z' && after[17] === '1'
}

/**
 * 读一份留下来的号,交回**可以原样交给 `process.kill` 的那个负数**。认不出就 undefined,不猜。
 *
 * 这是整条改动里最危险的一格 —— 它算出来的东西会被当成信号的目标。逐条写明每一拒挡的是什么:
 *
 * | 拒 | 挡的坏法 |
 * |---|---|
 * | 没有正文 / 空 | 没有号可用,这一次就当没有 |
 * | **末尾没有换行** | 写到一半的 `12345` 被截成 `1234` —— 杀错一整组,而且不响 |
 * | **往返核对** `String(n) === 主体` | `Number` 认 `0x10`／`1e3`／`007`／`''`,实测分别是 16／1000／7／0,每一个都能悄悄变成一个号 |
 * | 不是安全整数 | 同上,越界之后比较与还原都不作数 |
 * | **`n <= 1`** | `0` 在 POSIX 里打的是**调用者自己这一组**(而 JS 里 `-0 === 0`);`1` 更狠 —— `kill(-1, …)` 不是「1 号那一组」,是**发给发得出的每一个进程** |
 * | `n === self.pid` | 便宜,挡住一份写坏的号正好撞上自己 |
 * | **`n === self.pgid`** | 真正的自杀向量。拿不到组号时这一拒不成立,见 `ownGroup` |
 *
 * **负号加在这一层。** 入口一处算术都不做 —— 少了负号只杀 tsx 壳,里面那个照样把
 * 后面那次写盘做完(`mutate-restore.ts` 的 `killTest` 上记着实测),而那是不响的。
 *
 * **没有「超过 PID_MAX 就拒」那一条**,而且是有意不加:实测本机 `pid_max` 是 32768,
 * 而 systemd 常把它设成 4194304 —— 写死哪个都错。写小了把合法的大号判成认不出,
 * 那一刀干脆不发,不响;写大了等于没这一拒。越界的号发出去只会拿到 ESRCH,
 * 而那一支本来就被吞掉。
 */
export function groupShot(
  text: string | undefined, self: { pid: number; pgid?: number },
): number | undefined {
  if (text === undefined || !text.endsWith('\n')) return undefined
  const body = text.slice(0, -1)
  const n = Number(body)
  if (!Number.isSafeInteger(n) || String(n) !== body) return undefined
  if (n <= 1 || n === self.pid || n === self.pgid) return undefined
  return -n
}

/**
 * 进程表里的一行：号、父进程的号、组号，以及**起始时刻**（开机后第几个时钟滴答起的）。
 * 号会被回收、再发给不相干的新进程；号加起始时刻才认得出「还是拍表时那一个」（同 psutil 发信号前的核对）。
 * 只装事实，从哪读、读不读得到是入口的事
 */
export interface ProcRow { pid: number; ppid: number; pgid: number; start: number }

/**
 * 从 `/proc/<pid>/stat` 的正文里切出父进程号、组号与起始时刻。认不出就 undefined，不猜。
 * 切法与 `ownGroup` 同一条理由：从**最后一个** `)` 之后切，comm 里可以带空格和右括号；
 * 之后依次是状态、父进程号、组号……起始时刻是 `)` 之后第 20 段（proc(5) 的第 22 个字段）。
 * 三个数都要过往返核对，理由见 `groupShot` 那张表。
 */
export function statRow(pid: number, stat: string): ProcRow | undefined {
  const close = stat.lastIndexOf(')')
  if (close < 0) return undefined
  const parts = stat.slice(close + 1).trim().split(/\s+/)
  const [, ppidText, pgidText] = parts
  const startText = parts[19]
  const ppid = Number(ppidText), pgid = Number(pgidText), start = Number(startText)
  if (!Number.isSafeInteger(ppid) || String(ppid) !== ppidText) return undefined
  if (!Number.isSafeInteger(pgid) || String(pgid) !== pgidText) return undefined
  if (!Number.isSafeInteger(start) || String(start) !== startText) return undefined
  return { pid, ppid, pgid, start }
}

/**
 * 拍表之后、真开枪之前，`escapedShots` 交回的一刀（`target`）还该不该发：号对得上的，还是不是拍表时那一个进程。
 * `was` 是快照里 `|target|` 那一行；`now` 是开枪前那一刻重读的同一个号：读到的那一行，
 * 确知已经没了（`'gone'`：`/proc/<号>` 不存在），或读不出、认不出（undefined，比如打开的文件数到顶）。
 *
 * - 快照里没有它：不发（交回它的判定不该这样，宁可漏收也不乱打）；
 * - 确知没了：打单个进程的不发（号空着，发了要么落空，要么正好落到刚拿到这个号的新进程上）；
 *   打整组的照发 —— 组长退了组还在时，内核不会把这个号再发出去，这一组只可能是原来那一组的剩余成员；
 * - 读不出、认不出：说不清现在这个号是谁，单个、整组都不发；
 * - 读得到：起始时刻相同才发。不同即号已被回收给了别的进程，整组打的话那个新进程恰好又当了组长，一样不发。
 *
 * 剩下核完到真发之间那一小段仍可能被回收：Node 没有 pidfd，堵不死，ADR-270 记着。
 */
export function stillOurs(target: number, was: ProcRow | undefined, now: ProcRow | 'gone' | undefined): boolean {
  if (was === undefined) return false
  if (now === 'gone') return target < 0
  return now !== undefined && now.start === was.start
}

/**
 * 一刀打向一个验证者组（`shot`，负数）时，**这一组的子孙里逃出这一组的那些**也该挨的刀。
 *
 * 验证者自己那一组一刀就收掉；可它（或它的孩子）若 `detached` 再分出去一个进程，那个进程自成一组，
 * 负 pid 那一刀够不到它，验证者死了它照样跑（ADR-74 第 203 行那张欠条）。这里照父子关系从这一组的每个成员
 * 往下走，凡组号不是这一组的，都交回一刀：
 *
 * - **它自己那一组的组长也在这棵树里**（`detached`、`setsid` 起的就是自己当组长）→ 整组一刀，负数；
 * - **组长不在这棵树里**（挪进了别人已有的一组）→ 只打它自己，正数。整组打的话，打到的是别人的组。
 *
 * 守卫与 `groupShot` 同一套：号 `<= 1`、是自己、是自己那一组的，都不交。交回的已去重。
 *
 * **表是一张快照。** 拍完之后才分出去的进程不在表里，这一刀收不到 —— 入口先拍表、后开枪，
 * 剩下的只是拍表到开枪之间那一小段里新分出去的，如实记在 ADR-270。
 */
export function escapedShots(
  table: readonly ProcRow[], shot: number, self: { pid: number; pgid?: number },
): number[] {
  const root = -shot
  const kids = new Map<number, number[]>()
  for (const r of table) {
    const list = kids.get(r.ppid)
    if (list === undefined) kids.set(r.ppid, [r.pid])
    else list.push(r.pid)
  }
  const tree = new Set<number>()
  const todo = table.filter(r => r.pgid === root).map(r => r.pid)
  for (let p = todo.pop(); p !== undefined; p = todo.pop()) {
    if (tree.has(p)) continue
    tree.add(p)
    todo.push(...(kids.get(p) ?? []))
  }
  const out = new Set<number>()
  for (const r of table) {
    if (!tree.has(r.pid) || r.pgid === root) continue
    const lead = tree.has(r.pgid)
    const n = lead ? r.pgid : r.pid
    if (n <= 1 || n === self.pid || n === self.pgid) continue
    out.add(lead ? -n : n)
  }
  return [...out]
}

/** 硬来那一步的一记动作。`shot` 已经是负数,入口照发即可 */
export type HardStep<T> =
  | { do: 'kid'; kid: T }
  | { do: 'group'; shot: number }
  | { do: 'warn'; text: string }
  | { do: 'sweep' }

/**
 * 硬来那一步**打哪几刀、按什么顺序、读不出来说不说话** —— 一整个筛子。
 *
 * 整段搬进来而不是留在入口,有两个各自独立的理由:
 *
 * 1. 和 `signalTargets` 同一条:入口里的接线缺省那个验证者够不到,留在那儿的顺序
 *    改掉也不会红。
 * 2. **顺序契约登记不了。** 留在 `mutate.ts` 的话,契约位置只能写那个文件,而指着它的
 *    变异不写 `by` 只会「存活」,写了 `by: "selfcheck"` 又被 `selfVerifying` 当场拦下
 *    (`mutate.ts` 是自检的工具种子)。搬到这里之后,守它的是两条缺省验证者的变异。
 *
 * 次序定死,而**承重的只有一段**:
 *
 * ```
 * ① 每个还活着的 worker 壳一刀(signalTargets 筛过)
 * ② 每个读得出号的验证者组一刀(已取负、已去重)
 * ③ 号读不动的各出一句 warn
 * ④ 删隔离目录
 * ```
 *
 * **② 必须在 ④ 之前,这是唯一真正承重的一段。** 验证者的 cwd 就是那个 worker 目录:
 * 先删后杀的话,刀落下之前它还能往一棵已经被删掉的树里写,盘上重新长出半成品,
 * 而删那一句已经成功返回、诊断根本不打 —— **静默**。倒过来至多剩下「一次已经交给内核的写」,
 * 撞上时删会抛 `ENOTEMPTY`,被现成那个 catch 接住打诊断 —— **响**的。
 *
 * **③ 在 ④ 之前**:那句「隔离目录没收干净」是给人指路的,号读不动这件事得排在它前面
 * 一起被看见,不能被盖掉。
 *
 * **① 与 ② 的先后买不到任何东西** —— 这一句要写明,不许写成「先杀 worker 就冻住了集合」。
 * 实测:那一刀落在 tsx 壳上,壳底下真正的 worker 进程**活着**(tsx 转发 SIGTERM,但
 * SIGKILL 转发不了)。真正让集合近似冻住的是派工协议本身:`hand()` 一条一派,
 * 任何时刻一个 worker 手上至多一个没消化的编号;派工进程一进硬来就不再转事件循环,
 * 也就不会再有新编号出去。
 *
 * **三种状态,三条路,一条都不许压掉。** ENOENT = 没起验证者,那是「量出来是零」,不吭声;
 * 读不动(别的 errno)是「没量成」,出一句话;**号在却认不得**(写了一半、不是个号)是
 * 「量到了但读不懂」—— 确实起过一个验证者而我们不知道该收谁,也要出一句话。
 * 把后两种压进第一种,每一次都安安静静地漏掉一组;把第一种压进后两种,每一次正常的硬来
 * 都刷一堆吓人的话,真出事那次淹在里面。
 *
 * **这一刀收的是验证者自己那一组。** 验证者若再 `detached` 分出去孙子,孙子逃出这一组 ——
 * 入口照每一记 `group` 发刀时连它们一起收(`escapedShots`,ADR-270),计划里不另列。
 */
export function hardStopPlan<T extends { pid?: number }>(
  slots: Iterable<{ kid: T; beacon: string }>,
  read: (path: string) => { text?: string; error?: string },
  self: { pid: number; pgid?: number },
): HardStep<T>[] {
  const all = [...slots]
  const steps: HardStep<T>[] = signalTargets(all.map(s => s.kid)).map(kid => ({ do: 'kid', kid }))
  const shots: number[] = []
  const warns: HardStep<T>[] = []
  for (const s of all) {
    const got = read(s.beacon)
    if (got.error !== undefined) {
      warns.push({ do: 'warn', text: `\n  ⚠️ 验证者的号读不出来(${got.error})：${s.beacon}`
                                     + ` —— 那一组没收掉,可能还在跑被改过的源码\n` })
      continue
    }
    // **号在、却认不得**，和「压根没有号」是两回事：前者意味着确实起过一个验证者，
    // 而我们不知道该收谁 —— 那一组会被静默过继出去，同时这边照样删目录、照样报「收干净了」。
    // 压成一个值正是本文件上面那句「两种状态不许压成一个值」骂的那件事，而头一版就是那么写的
    // （#116 第一轮评审指出）。
    if (got.text === undefined) continue
    const shot = groupShot(got.text, self)
    if (shot === undefined) {
      warns.push({ do: 'warn', text: `\n  ⚠️ 验证者的号不能拿去发刀（写了一半、不是个号，`
                                     + `或者指向不许打的目标）：${s.beacon}`
                                     + ` —— 那一组没收掉，可能还在跑被改过的源码\n` })
      continue
    }
    shots.push(shot)
  }
  // **去重**：两个 worker 报了同一个号时只挨一刀。第二刀落下时那一组多半已经散了,
  // 拿到 ESRCH 被吞掉 —— 除非那个号正好已经被系统回收给了别人
  for (const shot of new Set(shots)) steps.push({ do: 'group', shot })
  steps.push(...warns)
  steps.push({ do: 'sweep' })
  return steps
}

// ADR-121: pure cost evidence; production observation is delivered separately.
export interface CostRoute {
  by: string; only?: readonly string[]; executes: readonly string[]
}
export interface CostCombination {
  key: string; route: CostRoute; mutationIds: readonly string[]
}
export type ElapsedEvidence =
  | { kind: 'measured'; ms: number }
  | { kind: 'unavailable'; reason: string }
export type CostBaseline = { id: string; key: string } & (
  | { state: 'not-started' | 'start-failed'; reason: string }
  | { state: 'succeeded'; elapsed: ElapsedEvidence }
  | { state: 'failed' | 'incomplete'; elapsed: ElapsedEvidence; reason: string }
)
export type CostMutation = { id: string; key: string } & (
  | { state: 'not-started' | 'start-failed' | 'unknown'; reason: string }
  | { state: 'reported'; baselineId?: string;
      result: Omit<Ran & { started?: boolean }, 'outcome' | 'ms'> & { outcome: RunVerdict }; elapsed: ElapsedEvidence }
  | { state: 'incomplete'; baselineId?: string; elapsed: ElapsedEvidence; reason: string }
)
export interface CostIdentity {
  headSha: string; comparisonBaseSha: string
  /** Live source/catalog/lock identity; unavailable is explicit. */
  sourceIdentity?: string; identityFault?: string
  command: readonly string[]; nodeVersion: string; platform: string; arch: string
  workers: number; state: 'succeeded' | 'failed' | 'incomplete' | 'unknown'; reason?: string
}
export interface CostInput {
  identity: CostIdentity; combinations: readonly CostCombination[]
  /** undefined means unavailable, [] is an observed empty collection. */
  baselines?: readonly CostBaseline[]; mutations?: readonly CostMutation[]
}
export interface CostTime {
  samples: number; totalMs: number; missing: string[]
}
export interface CostRow {
  key: string; route: CostRoute; configuredIds: readonly string[]
  observedIds: string[]; missingIds: string[]; notStartedIds: string[]
  /** undefined is unknown; observedIds remains a qualified partial scope. */
  actualUsers?: number; baselineStarted?: number; baselineSucceeded?: number
  extraReuse?: number; observedReuse: number
  baselineTimes: Record<'succeeded' | 'failed' | 'incomplete', CostTime>
  mutationTimes: Record<RunVerdict | 'incomplete', CostTime>
  outsideBaseline: boolean; issues: string[]
}
export interface CostSummary {
  identity: CostIdentity; rows: CostRow[]; issues: string[]
  /** Cost observations complete; distinct from command success. */
  complete: boolean
}
/** Existing baseline reuse key; execution order belongs to the frozen snapshot. */
export function configurationKey(route: CostRoute): string {
  return JSON.stringify([route.by, route.only === undefined ? null : [...route.only].sort()])
}
/** Optional start evidence affects cost only, never the legacy verdict. */
export function costObservation(id: string, key: string, ran: Ran & { started?: boolean }, baselineId?: string): CostMutation {
  if (ran.started === undefined) return { id, key, state: 'unknown', reason: '旧回报没有实际启动观测' }
  if (ran.outcome === 'not-applied') return { id, key, state: 'not-started', reason: '变异没有施加，未启动验证者' }
  if (!ran.started) return { id, key, state: 'start-failed', reason: '验证者没有实际启动' }
  const { outcome, ms, ...result } = ran
  const elapsed: ElapsedEvidence = Number.isFinite(ms) && ms >= 0
    ? { kind: 'measured', ms } : { kind: 'unavailable', reason: '经过时间不是有限非负实测值' }
  return { id, key, state: 'reported', baselineId, result: { ...result, outcome }, elapsed }
}

/** Index all identities, retaining duplicate evidence instead of silently choosing one. */
function costIndex<T>(all: readonly T[], id: (item: T) => string): Map<string, T[]> {
  const index = new Map<string, T[]>()
  for (const item of all) { const key = id(item); index.set(key, [...(index.get(key) ?? []), item]) }
  return index
}
const costTime = (): CostTime => ({ samples: 0, totalMs: 0, missing: [] })

/** Pure accounting from observations; no execution, attribution or exit-code decision. */
export function configurationCost(input: CostInput): CostSummary {
  const issues: string[] = []
  if (input.baselines === undefined) issues.push('正常基线活动观测表未取得')
  if (input.mutations === undefined) issues.push('变异活动观测表未取得')
  const combos = costIndex(input.combinations, c => c.key)
  const planned = costIndex(input.combinations.flatMap(c => c.mutationIds.map(id => ({ id, key: c.key }))), m => m.id)
  const bases = costIndex(input.baselines ?? [], b => b.id)
  const mutations = costIndex(input.mutations ?? [], m => m.id)
  if (!input.identity.sourceIdentity || input.identity.identityFault !== undefined) issues.push(input.identity.identityFault ?? '实际源码身份未观测')
  if (!input.identity.headSha || !input.identity.comparisonBaseSha || !input.identity.nodeVersion || !input.identity.platform || !input.identity.arch || input.identity.command.length === 0 || !Number.isInteger(input.identity.workers) || input.identity.workers < 1) issues.push('运行身份或生效并行配置不完整')
  const alienMutations = (input.mutations ?? []).filter(m => !planned.has(m.id) || !combos.has(m.key))
  const alienBaselines = (input.baselines ?? []).filter(b => !combos.has(b.key))
  for (const m of alienMutations) issues.push(`变异观测身份或组合不在配置中：${m.id} / ${m.key}`)
  for (const b of alienBaselines) issues.push(`基线观测组合不在配置中：${b.id} / ${b.key}`)
  const rows = input.combinations.map(c => {
    const row: CostRow = {
      key: c.key, route: c.route, configuredIds: c.mutationIds, observedIds: [], missingIds: [], notStartedIds: [], observedReuse: 0,
      baselineTimes: { succeeded: costTime(), failed: costTime(), incomplete: costTime() },
      mutationTimes: { caught: costTime(), elsewhere: costTime(), crashed: costTime(), survived: costTime(), incomplete: costTime() },
      outsideBaseline: c.route.only === undefined, issues: [],
    }
    const fault = (why: string) => { row.issues.push(why) }
    const invalidRoute = configurationKey(c.route) !== c.key || combos.get(c.key)!.length !== 1 || c.mutationIds.some(id => planned.get(id)!.length !== 1)
    if (invalidRoute) fault('配置身份重复、与路由不一致或变异身份重复；无法确认该组合')
    const addTime = (target: CostTime, id: string, elapsed: ElapsedEvidence) => {
      if (elapsed.kind === 'measured' && Number.isFinite(elapsed.ms) && elapsed.ms >= 0) {
        target.samples += 1
        target.totalMs += elapsed.ms
      } else {
        target.missing.push(id)
        fault(`${id} 经过时间未观测：${elapsed.kind === 'unavailable' ? elapsed.reason : '不是有限非负实测值'}`)
      }
    }
    const matchingBases = (input.baselines ?? []).filter(b => b.key === c.key)
    const knownBases = input.baselines !== undefined && !invalidRoute && alienBaselines.length === 0 && matchingBases.every(b => bases.get(b.id)!.length === 1)
    if (row.outsideBaseline) {
      fault('全量正常基线在本命令外，启动、成功、复用和时间未观测')
    } else if (!knownBases) {
      fault('正常基线观测缺失或身份重复，启动、成功与复用无从确认')
    } else {
      row.baselineStarted = 0
      row.baselineSucceeded = 0
      for (const b of matchingBases) {
        if (!('elapsed' in b)) continue
        row.baselineStarted += 1
        if (b.state === 'succeeded') row.baselineSucceeded += 1
        addTime(row.baselineTimes[b.state], b.id, b.elapsed)
      }
    }
    const uses = new Map<string, number>()
    let reuseKnown = knownBases && !invalidRoute && input.mutations !== undefined && alienMutations.length === 0
    for (const id of c.mutationIds) {
      const observed = mutations.get(id)
      const m = observed?.length === 1 ? observed[0] : undefined
      if (invalidRoute || m === undefined || m.key !== c.key || m.state === 'unknown' || (m.state === 'reported' && m.result.started === undefined)) {
        row.missingIds.push(id)
        fault(`${id} 启动观测无从确认：${m?.state === 'unknown' ? m.reason : '缺记录、重复记录或组合不一致'}`)
        reuseKnown = false
        continue
      }
      if (m.state === 'reported' && m.result.started === false) {
        row.notStartedIds.push(id)
        fault(`${id} 回报明确未启动，不将结果标签或经过时间当作启动证据`)
        continue
      }
      if (!('elapsed' in m)) { row.notStartedIds.push(id); continue }
      row.observedIds.push(id)
      addTime(row.mutationTimes[m.state === 'incomplete' ? 'incomplete' : m.result.outcome], id, m.elapsed)
      if (row.outsideBaseline) continue
      const linked = m.baselineId === undefined ? undefined : bases.get(m.baselineId)
      const b = linked?.length === 1 ? linked[0] : undefined
      if (b === undefined || b.key !== c.key || b.state !== 'succeeded') {
        reuseKnown = false
        fault(`${id} 成功基线关联无从确认：${m.baselineId ?? '没有关联身份'}`)
      } else {
        uses.set(b.id, (uses.get(b.id) ?? 0) + 1)
      }
    }
    if (!invalidRoute && input.mutations !== undefined && row.missingIds.length === 0 && alienMutations.length === 0) row.actualUsers = row.observedIds.length
    for (const users of uses.values()) row.observedReuse += Math.max(0, users - 1)
    if (!row.outsideBaseline && reuseKnown) row.extraReuse = row.observedReuse
    return row
  })
  return { identity: input.identity, rows, issues, complete: issues.length === 0 && rows.every(row => row.issues.length === 0) }
}

/** Full evidence, including zero-use/unknown rows; sums are never job or CPU time. */
export function configurationCostLines(summary: CostSummary): string[] {
  const known = (n: number | undefined): number | string => n === undefined ? '未观测／无从确认' : n
  const times = (table: Record<string, CostTime>) => JSON.stringify(Object.fromEntries(Object.entries(table).map(([state, t]) => [state, {
    实测次数: t.samples, 经过毫秒之和: t.samples === 0 ? '无实测样本' : t.totalMs, 缺失身份: t.missing,
  }])))
  const lines = ['配置成本观测（纯汇总；秒数不决定检查通过，启动数另由检查链最后一步判）',
    `运行完整性：${summary.identity.state}；成本观测完整：${summary.complete ? '是' : '否'}`,
    `运行身份：${JSON.stringify(summary.identity)}`,
    '以下时间为逐次验证者经过时间之和；正常基线与变异分开。不是 job、CPU、串行估计或完整检查耗时。',
    ...summary.issues.map(why => `无从确认：${why}`)]
  for (const row of summary.rows) {
    lines.push(`[配置 ${row.key}] ${row.route.by} ${row.outsideBaseline ? '全量' : `选组 ${JSON.stringify(row.route.only)}`}；实际执行顺序 ${JSON.stringify(row.route.executes)}`,
      `配置 ${row.configuredIds.length} 条，身份 ${JSON.stringify(row.configuredIds)}；实际使用 ${known(row.actualUsers)}（已观测 ${JSON.stringify(row.observedIds)}，未启动 ${JSON.stringify(row.notStartedIds)}，缺失 ${JSON.stringify(row.missingIds)}）；基线启动 ${known(row.baselineStarted)}，成功 ${known(row.baselineSucceeded)}；额外复用 ${known(row.extraReuse)}（${row.outsideBaseline ? '本命令外未观测' : `已观测部分 ${row.observedReuse}`}）`,
      `正常基线逐次时间：${row.outsideBaseline ? '本命令外未观测' : times(row.baselineTimes)}；变异逐次时间：${times(row.mutationTimes)}`,
      ...row.issues.map(why => `  无从确认：${why}`))
  }
  return lines
}

/**
 * 拆进程跑与单进程跑的自检结果对照（ADR-265，还 ADR-222「其余看不见的通道与记当前目录的回调仍没有守着」；
 * 还法是 ADR-134 第三节丙的「两种跑法对照」）。纯判定：不读文件、不起进程，两份输出由入口读好交进来。
 *
 * 为什么要对照：自检组之间经扫描看不见的通道共享东西（拼出来的路径、交出去再被改的对象、`process.env`、
 * 顶层收尾段、组外起的子进程……，ADR-134 第二节），完整跑拆成几个进程时，读方可能拿不到写方那一份，
 * 结果就和单进程跑不一样。这些通道源码里看不出，但后果看得出：**同一棵树，两种跑法打出来的结果行不一样**。
 *
 * 结果行 = 去掉行首空白后以 ✓、✗、⊘ 开头的行（自检每条断言、每处豁免、收尾的每句结论都打成这样的一行）。
 * 拆进程跑时各子进程的输出整段转回父进程，先后与单进程跑不同，所以按「每一行出现几次」比，不按先后比。
 * 行尾空白不算。别的行（`·` 开头的说明、子进程的进度、空行）不比：里面有份数、组数这类本来就随跑法变的数。
 *
 * 一份没跑完也要报：没有那句顶格的、以「脚本自检：」开头的总结（✓ 或 ✗）—— 半截的输出比下去只会报一大堆「少了」，
 * 看不出是没跑完；也防两边都是空文件时比出「一致」。只认顶格那一句：夹具里起的子进程转出来的同样一句带缩进，不算。
 *
 * 拆进程那一份要真的拆了：有那句顶格的「[拆成 N 个子进程」，N 至少是 2。只有一个核的机器上拆进程跑会退回单进程，
 * 两份比下来必然一致，等于没比。
 */

/** 总结那一句：顶格的 `✓ 脚本自检：…` 或 `✗ 脚本自检：…`，有它才算跑完 */
const SUMMARY = /^[✓✗] 脚本自检：/m
/** 拆进程跑开头那一句（`selfcheck.ts` 打的），顶格 */
const SPLIT = /^\[拆成 (\d+) 个子进程/m

/** 一份输出里的结果行（去掉行首空白与行尾空白），按出现的先后 */
export function resultLines(log: string): string[] {
  return log.split('\n').map(l => l.trim()).filter(l => /^[✓✗⊘]/.test(l))
}

export interface RunComparison {
  /** 没跑完的那一份（`split`、`single`），一份都没有时为空 */
  unfinished: ('split' | 'single')[]
  /** 拆进程那一份其实没拆（没有「[拆成 N 个子进程」，或 N 小于 2） */
  notSplit: boolean
  /** 拆进程跑多出来的结果行（出现几次就列几次） */
  onlySplit: string[]
  /** 单进程跑多出来的结果行 */
  onlySingle: string[]
}

/** 两份比下来是否一致：都跑完、结果行逐条对得上 */
export const sameRuns = (c: RunComparison): boolean =>
  c.unfinished.length === 0 && !c.notSplit && c.onlySplit.length === 0 && c.onlySingle.length === 0

/** `x` 里比 `y` 多出来的行：同一行 `x` 里出现几次、`y` 里出现几次，多出几次就列几次，按 `x` 里的先后 */
function extra(x: readonly string[], y: readonly string[]): string[] {
  const left = new Map<string, number>()
  for (const l of y) left.set(l, (left.get(l) ?? 0) + 1)
  const out: string[] = []
  for (const l of x) {
    const n = left.get(l) ?? 0
    if (n > 0) left.set(l, n - 1)
    else out.push(l)
  }
  return out
}

/** 比两份自检输出：`split` 是拆进程跑的，`single` 是 `SELFCHECK_JOBS=1` 单进程跑的 */
export function compareRuns(split: string, single: string): RunComparison {
  const a = resultLines(split), b = resultLines(single)
  const shards = SPLIT.exec(split)
  const result: RunComparison = {
    unfinished: ([['split', split], ['single', single]] as const).filter(([, log]) => !SUMMARY.test(log)).map(([k]) => k),
    notSplit: shards === null || Number(shards[1]) < 2,
    onlySplit: extra(a, b),
    onlySingle: extra(b, a),
  }
  return result
}

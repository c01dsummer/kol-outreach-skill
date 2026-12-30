/**
 * 具名豁免的理由里能核的那一件，交给机器核（ADR-277，还 ADR-251 第四节那张欠条）。
 *
 * 三张豁免表的理由原先都是写给人看的一句话：「由需求测试组 X 在玩具仓库上真起」「判定由 X 守着」「另一半由 P2.c 认领」。
 * 理由说的那件事变了（组删了、改名了、不再起那个入口、另一半的判据撤了），表照样绿。
 * 这里把每条理由里**能核的那一件**写成结构化的一栏，各交给手上有那件事实的一方去核：
 *
 * | 表 | 理由里能核的那一件 | 事实从哪来 | 谁来核 |
 * |---|---|---|---|
 * | 自检的具名豁免（本文件的 `SELFCHECK_EXEMPT`） | `launchedBy`：这几个需求测试组各自真起过这个入口 | 需求测试跑的时候，通用启动函数报来的每一次真起成了的进程（`start-process.ts` 的 `watchLaunches`），入口由 `launchedEntry` 认 | 需求测试组 `h-exemption-reasons` |
 * | 自检的具名豁免 | `guardedBy`：这个组守着入口背后的判定 —— 目录里至少一条改那个文件的变异，要红的断言全在这个组里 | 需求测试跑的时候每条断言落在哪一组；变异目录 | `h-exemption-reasons`；那条变异真会红，由变异一步证明 |
 * | 自检的具名豁免 | 豁免还压着东西：文件还是可执行文件、自检没起过、不是检查链里的一步 | 自检整跑时自己记下的 | 自检（`staleExemptions`） |
 * | 审计「不算判定模块」那张表 | 那个文件就是自检塞进每个子进程的假响应 | `verifier-rule.ts` 的 `SELFCHECK_PRELOAD` | `h-exemption-reasons`，直接比 |
 * | 变异目录里验收判据的显式豁免 | 整条豁免的判据没有认领；`covered_by` 点名接手另一半的判据都还在、各有认领、各有负片 | 两份覆盖记录；变异目录；需求登记表 | 审计（`auditBook` 的 `exemptionFaults`） |
 *
 * **核不了的那一半照旧给人读**：「这条判据为什么写不出负片」「这一段发生在对话里」是判断，
 * 机器能接住的只是它的一个后果 —— 一旦有测试认领了整条豁免的判据，或者名下有了负片（后者变异一步开跑前就拦，ADR-261），
 * 两句话就不能都真。
 *
 * 这里不起进程、不读文件（账本带着「当前在跑哪一组」这一样状态，其余是纯函数）；事实由需求测试与审计各自交进来。
 */
import { isAbsolute, relative, sep } from 'node:path'
import { wholeScope } from './attribution-rule.js'

/** 自检一条具名豁免：理由给人读，`launchedBy` / `guardedBy` 给机器核，两样至少写一样 */
export interface SelfcheckExemption {
  /** 写给人看的理由，打进自检报告 */
  readonly why: string
  /** 这几个需求测试组，每一个都真起过这个入口（`npm test` 跑的时候用 tsx 把它当入口起成了，入口写的是绝对路径，见 `launchedEntry`） */
  readonly launchedBy?: readonly string[]
  /** 这个需求测试组守着入口背后的判定：`module` 是判定所在的文件（可以就是入口自己） */
  readonly guardedBy?: { readonly group: string; readonly module: string }
}

/**
 * 自检的具名豁免：这几个可执行文件这一跑没走到、也不是检查链里的一步，照样不算孤儿。
 * 每条都要写出由谁起、由谁守 —— 需求测试组 `h-exemption-reasons` 照这两栏核（ADR-277）。
 */
export const SELFCHECK_EXEMPT: Readonly<Record<string, SelfcheckExemption>> = {
  // 只提醒、恒以 0 退出的入口，不在检查链里（CI 单列一步）。在玩具 git 仓库上真起：改被点名的文件列出、改别的不列、改名、CI 输出、无从比较，每次都以 0 退出（ADR-196）
  'scripts/check/debt-touch.ts': {
    why: '欠条点名提醒入口：需求测试组 h-iou-file-reminder-entry 在玩具仓库上真起',
    launchedBy: ['h-iou-file-reminder-entry'],
  },
  // 生词提示同一类：只提醒、恒以 0 退出，CI 单列一步（ADR-237）
  'scripts/check/jargon.ts': {
    why: '生词提示入口：需求测试组 h-jargon-entry 在玩具仓库上真起',
    launchedBy: ['h-jargon-entry'],
  },
  'scripts/check/conditions.ts': {
    why: '条件探针的入口：需求测试组 h-conditions-entry 在玩具仓库上真起（登记表核不过以 1 退出、日子写错以 2 退出，换一份登记表打出越线的、换的不对以 2 退出）',
    launchedBy: ['h-conditions-entry'],
  },
  'scripts/check/revisit-due.ts': {
    why: '周回访到期清单、死亡条件轮换与只起草一条的入口：需求测试组 h-revisit-entry 在玩具仓库上真起 --list、--deaths 与 --born，h-revisit-conditions-entry 换一份登记表真起 --list、--deaths 拿掉越线的',
    launchedBy: ['h-revisit-entry', 'h-revisit-conditions-entry'],
  },
  'scripts/check/revisit-raw.ts': {
    why: '周回访取原料与 (a)、(d)、(e) 三段的入口：需求测试组 h-revisit-raw-entry 在玩具仓库上真起 --gather、--top、--slow、--never-red-pick 与 --never-red，h-revisit-raw-log-entry 拿形状不对的日志真起 --never-red',
    launchedBy: ['h-revisit-raw-entry', 'h-revisit-raw-log-entry'],
  },
  // 形状快照的命令行入口不在检查链里：它只比对、回写一个文件，判定由需求测试调同一个生成与比较函数做（ADR-246）
  'scripts/check/data-shapes.ts': {
    why: '存下来的数据的形状快照的检查与回写入口（npm run data-shapes）：只读写一个文件；判定「快照与按类型现生成的一样」由需求测试组 h-data-shapes 调同一个生成与比较函数守（ADR-246）',
    guardedBy: { group: 'h-data-shapes', module: 'scripts/check/data-shapes-rule.ts' },
  },
  // 生成函数就写在入口里，需求测试直接 import 它（ADR-232）
  'scripts/check/enrichment-schema.ts': {
    why: '增强结果格式说明的生成与回写入口（npm run enrichment-schema）：只读写一个文件；判定「入库那份与按类型现生成的逐字相同」由需求测试组 d21w-enrichment-schema 调同一个生成函数守（ADR-232）',
    guardedBy: { group: 'd21w-enrichment-schema', module: 'scripts/check/enrichment-schema.ts' },
  },
  // 要这条 PR 的评审意见与只读令牌，只在 GitHub 的工作流里跑。入口自己那几样（缺环境变量、翻页、退出码）没有东西起它，写在 ADR-225 第四节
  'scripts/check/same-spot.ts': {
    why: '同一处连着两轮的取数入口：只在 GitHub 工作流 same-spot.yml 里跑（要评审意见与令牌）；判定由需求测试组 h-same-spot 守',
    guardedBy: { group: 'h-same-spot', module: 'scripts/check/same-spot-rule.ts' },
  },
  // 要 GitHub 上的运行记录、job 日志与能写 PR 评论的令牌，只在 check-verdicts.yml 里跑（ADR-276）
  'scripts/check/check-verdicts.ts': {
    why: '检查结论留档的取数与写评论入口：只在 GitHub 工作流 check-verdicts.yml 里跑（要运行日志与写评论的令牌）；判定由需求测试组 h-check-verdicts 守；入口自己列运行、翻页、写评论、额度到线就停、退出码没有东西起它（ADR-276 第五节）',
    guardedBy: { group: 'h-check-verdicts', module: 'scripts/check/check-verdicts-rule.ts' },
  },
  // 抽查要一份核对会话交回的结果，只在定期抽查时由人跑（ADR-290 第六节、docs/REGRESSION.md「产品说法核对抽查」）
  'scripts/check/product-check-eval.ts': {
    why: '产品说法核对抽查的入口（npm run product-check-eval）：要一份核对会话交回的结果，只在定期抽查时由人跑；打分、给核对一方的那份不带答案，由需求测试组 p2-draft-sources 调同一个模块的函数守（ADR-290）',
    guardedBy: { group: 'p2-draft-sources', module: 'scripts/check/product-check-eval.ts' },
  },
  // 只在作者往追问记录里记一行时由人跑；入口没有测试起它是没做，判定都在模块里（ADR-295）
  'scripts/check/two-questions-row.ts': {
    why: '两句话追问记录印一行的入口（npm run two-questions-row）：只在作者往 docs/两句话追问记录.md 记一行时由人跑；入口只读文件、追加、出错以 1 退出，没有测试起它是没做（答文件造得出来）；拆答、拼行、推「结果」、追加前核表与命令行参数都在模块里，由需求测试组 h-two-questions-row 调同一个模块的函数守（ADR-295）',
    guardedBy: { group: 'h-two-questions-row', module: 'scripts/check/two-questions-row.ts' },
  },
  // 要同一棵树上两种跑法的自检输出，单进程整跑一遍十几分钟，只在 CI 上接（ADR-265）
  'scripts/check/selfcheck-compare.ts': {
    why: '拆进程跑与单进程跑的自检结果对照入口：只在 CI 上跑（要两种跑法各一份输出）；需求测试组 h-selfcheck-compare-entry 拿两份写好的输出真起',
    launchedBy: ['h-selfcheck-compare-entry'],
  },
}

/** 自检具名豁免里点到的全部需求测试组，照表里的先后、不重复 —— 核它们那一组要把这些组排在前面跑完 */
export function exemptionGroups(table: Readonly<Record<string, SelfcheckExemption>>): string[] {
  const out: string[] = []
  for (const e of Object.values(table)) {
    for (const g of [...(e.launchedBy ?? []), ...(e.guardedBy === undefined ? [] : [e.guardedBy.group])]) {
      if (!out.includes(g)) out.push(g)
    }
  }
  return out
}

/**
 * 一次起成了的进程，Node 当入口跑的是仓库里哪个文件（相对仓库根，`/` 分隔）；认不出就交回 undefined。
 *
 * **只认本仓库起 tsx 的那一种写法**（`tsx-cmd.ts` 的 `tsxCommand`）：程序就是 Node 本身，第一个参数是 tsx 的命令行，
 * 第二个参数是 tsx 要跑的那个文件 —— tsx 的用法就是「tsx 文件 参数…」，第一个不以 `-` 开头的位置参数是入口。
 * 别的写法（`node -e …`、`node --import … 文件`、经别的程序转一手）一律不认：从命令行里别处出现的路径推「跑了它」是猜，
 * 漏认往红那边错（核查报「没起过」），不会把没跑的记成跑了。
 * **入口只认绝对路径**：相对路径落在哪个目录，要从子进程的工作目录、发起那一刻的当前目录一路推算，推错了就把别处的同名文件
 * 记成仓库里那个（复核连着三轮落在这里，ADR-277 第二节）。相对路径一律不认，漏认往红那边错；需求测试起入口本来都写绝对路径。
 */
export function launchedEntry(launch: {
  /** 仓库根（绝对路径），测试开跑时取一次 */
  readonly root: string
  readonly execPath: string
  /** tsx 命令行那个文件的绝对路径 */
  readonly tsxCli: string
  readonly file: string
  readonly args: readonly string[]
}): string | undefined {
  const { root, execPath, tsxCli, file, args } = launch
  if (file !== execPath || args[0] !== tsxCli) return undefined
  const entry = args[1]
  // 选项（`--tsconfig` 之类）也不是绝对路径，一并不认
  if (entry === undefined || !isAbsolute(entry)) return undefined
  const rel = relative(root, entry)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return rel.split(sep).join('/')
}

/**
 * 需求测试这一跑的账本（ADR-277）：每一组真起过哪个入口、每条断言落在哪几组。需求测试只做三件事：
 * 一组开跑、跑完时告诉它（`enter`、`leave`），每条断言告诉它（`asserted`），把 `watcher` 交给通用启动函数的旁听。
 * 记账全在这里、有负片；需求测试那一侧只剩接线。
 *
 * - 起进程：发起那一刻在跑哪一组、起的是哪个入口（`launchedEntry`），当场定下；进程真起成了（通用启动函数叫回调）才记到那一组名下。
 *   不在任何一组里发起的、认不出入口的，不记。
 * - 断言：只记到当时在跑的那一组名下；不在任何一组里的不记。
 * - 上一组没说跑完就又说开跑，当场抛错：接线漏了「跑完」那一下，后面起的进程、做的断言会记到上一组名下，宁可整跑红。
 */
export interface RunLedger {
  enter(group: string): void
  leave(): void
  asserted(label: string): void
  /** 交给 `start-process.ts` 的 `watchLaunches` */
  readonly watcher: (file: string, args: readonly string[]) => () => void
  readonly launched: ReadonlyMap<string, ReadonlySet<string>>
  readonly labelGroups: ReadonlyMap<string, ReadonlySet<string>>
}

export function runLedger(env: {
  readonly root: string
  readonly execPath: string
  readonly tsxCli: string
}): RunLedger {
  let current: string | undefined
  const launched = new Map<string, Set<string>>()
  const labelGroups = new Map<string, Set<string>>()
  const add = (m: Map<string, Set<string>>, k: string, v: string): void => {
    const set = m.get(k) ?? new Set<string>()
    set.add(v)
    m.set(k, set)
  }
  return {
    enter: group => {
      if (current !== undefined) throw new Error(`账本：${current} 还没说跑完，${group} 就开跑了 —— 需求测试的接线漏了「跑完」那一下`)
      current = group
    },
    leave: () => { current = undefined },
    asserted: label => { if (current !== undefined) add(labelGroups, label, current) },
    watcher: (file, args) => {
      const group = current
      const entry = group === undefined ? undefined
        : launchedEntry({ root: env.root, execPath: env.execPath, tsxCli: env.tsxCli, file, args })
      return () => { if (group !== undefined && entry !== undefined) add(launched, group, entry) }
    },
    launched,
    labelGroups,
  }
}

/**
 * 自检具名豁免里已经不压着任何东西的（「用不上的豁免」，同 TypeScript 用不上的 `@ts-expect-error` 自己报错）：
 * 豁免的文件已经不是可执行文件（删了、或第一行不再是 `#!`），这一跑自检已经起过它，或它已经是检查链里的一步。
 * 只在自检整跑时问：子集跑里「这一跑起过」不全。
 */
export function staleExemptions(exempt: readonly string[], facts: {
  /** `scripts/` 下全部带 shebang 的文件 */
  readonly executables: ReadonlySet<string>
  /** 这一跑自检真走到的脚本 */
  readonly covered: ReadonlySet<string>
  /** 检查链里各自成一步的脚本 */
  readonly byChain: ReadonlySet<string>
}): string[] {
  return exempt.flatMap(f => !facts.executables.has(f) ? [`${f}：豁免的文件已经不是可执行文件（删了，或第一行不再是 #!），这条豁免不压着任何东西`]
    : facts.covered.has(f) ? [`${f}：这一跑自检已经起过它，豁免用不上了`]
    : facts.byChain.has(f) ? [`${f}：它已经是检查链里的一步，豁免用不上了`] : [])
}

/** 需求测试跑完以后交进来的事实 */
export interface TestFacts {
  /** 登记过的全部需求测试组 */
  readonly groups: ReadonlySet<string>
  /** 每一组真起过的文件（相对仓库根，`/` 分隔） */
  readonly launched: ReadonlyMap<string, ReadonlySet<string>>
  /** 每条断言的说法落在哪几组里 */
  readonly labelGroups: ReadonlyMap<string, ReadonlySet<string>>
  /** 变异目录里的全部变异，原样 */
  readonly mutations: readonly { readonly id: string; readonly file: string; readonly by?: string; readonly kills?: readonly string[] }[]
}

/**
 * 自检具名豁免里核不过的，每条一句白话；全过了交回空数组。
 *
 * - 一栏都没写：理由里没有能核的一件事，等于回到只给人读。
 * - `launchedBy` 里的组没登记，或登记了、这一跑没起过这个入口。
 * - `guardedBy` 的组没登记；或目录里找不到一条改 `module`、由需求测试来红、要红的断言全在这个组里的变异。
 *   「要红的断言全在这个组里」看的是这一跑每条断言落在哪组 —— 那条变异真的会红，由变异一步证明。
 */
export function selfcheckExemptionFaults(table: Readonly<Record<string, SelfcheckExemption>>, facts: TestFacts): string[] {
  const faults: string[] = []
  for (const [file, e] of Object.entries(table)) {
    const launchedBy = e.launchedBy ?? []
    if (launchedBy.length === 0 && e.guardedBy === undefined) {
      faults.push(`${file}：豁免只写了理由，没写由哪个组起（launchedBy）或由哪个组守（guardedBy），机器没有可核的`)
    }
    for (const g of launchedBy) {
      if (!facts.groups.has(g)) faults.push(`${file}：豁免说需求测试组 ${g} 真起它，可没有这个组`)
      else if (!(facts.launched.get(g)?.has(file) ?? false)) faults.push(`${file}：豁免说需求测试组 ${g} 真起它，这一跑 ${g} 没起过它`)
    }
    const guard = e.guardedBy
    if (guard === undefined) continue
    if (!facts.groups.has(guard.group)) {
      faults.push(`${file}：豁免说判定由需求测试组 ${guard.group} 守，可没有这个组`)
      continue
    }
    const held = facts.mutations.some(m => m.file === guard.module && (m.by ?? 'test') === 'test'
      && (m.kills ?? []).length > 0
      && (m.kills ?? []).every(k => facts.labelGroups.get(k)?.has(guard.group) ?? false))
    if (!held) {
      faults.push(`${file}：豁免说判定由需求测试组 ${guard.group} 守，可变异目录里没有一条改 ${guard.module}、要红的断言全在这个组里的变异`)
    }
  }
  return faults
}

/** 变异目录里一条验收判据的显式豁免，这里用得到的几栏 */
export interface CatalogExemption {
  readonly req: string
  readonly scope?: unknown
  /** 理由里说接手另一半的判据：每一条都要还在、有认领、名下有负片 */
  readonly covered_by?: unknown
}

/**
 * 变异目录里验收判据的显式豁免核不过的，每条一句白话；全过了交回空数组。
 *
 * - 整条豁免的判据被认领了（「整条」的认法与变异一步开跑前那道拦同一个，`wholeScope`，ADR-261）（单元或自检那份覆盖记录里有它）：豁免说没有判定能认领，记录说有，两句不能都真。
 * - `covered_by` 写了、但不是一组非空的编号。
 * - `covered_by` 点的判据：不在现行的需求登记表里（没有、或已作废）；没有认领；名下没有一条变异（编号逐字相同，同 `exemptionCovered`）。
 */
export function catalogExemptionFaults(
  exemptions: readonly CatalogExemption[],
  facts: {
    /** 现行判据的编号（作废的不在里面；只有判据号，没有需求号 —— `covered_by` 点的是判据） */
    readonly liveCriteria: ReadonlySet<string>
    /** 两份覆盖记录里认领过的需求号与判据号：整条豁免的判据被认领了没有，按需求号认领的也算 */
    readonly claimed: ReadonlySet<string>
    /** 只算按判据号认领的：接手另一半的判据要有它自己的认领，按需求号的整条认领不算 */
    readonly criterionClaimed: ReadonlySet<string>
    /** 变异目录里全部变异记在谁名下 */
    readonly mutations: readonly { readonly req: string }[]
  },
): string[] {
  const faults: string[] = []
  for (const e of exemptions) {
    if (typeof e.scope === 'string' && wholeScope(e.scope) && facts.claimed.has(e.req)) {
      faults.push(`${e.req}：豁免说整条没有判定能认领，可这一跑有测试认领了它 —— 撤掉豁免，或撤掉那条认领`)
    }
    if (e.covered_by === undefined) continue
    if (!Array.isArray(e.covered_by) || e.covered_by.length === 0 || !e.covered_by.every(id => typeof id === 'string')) {
      faults.push(`${e.req}：covered_by 要写成一组判据编号`)
      continue
    }
    for (const id of e.covered_by as string[]) {
      if (!facts.liveCriteria.has(id)) faults.push(`${e.req}：豁免说另一半由 ${id} 接手，可需求登记表里没有这一条判据（已作废，或写成了需求号）`)
      else {
        if (!facts.criterionClaimed.has(id)) faults.push(`${e.req}：豁免说另一半由 ${id} 接手，可这一跑没有测试认领 ${id}`)
        if (!facts.mutations.some(m => m.req === id)) faults.push(`${e.req}：豁免说另一半由 ${id} 接手，可 ${id} 名下没有一条变异`)
      }
    }
  }
  return faults
}

/**
 * 链路审计里能被测的那些判定 —— 抽出来的理由同 `size-rule.ts`:留在入口里就永远测不到
 * (`docs/CONVENTIONS.md` 第 10 条)。三半,各管各的:
 *
 * 1. **检查链自己**算不算数:哪些文件是判定模块、哪些没有变异守着
 *    (`judgmentModules` / `unguarded`)。下面这一整段讲的都是这一半。
 * 2. **计量输入怎么分**:现行的参与计量、作废的只参与展示
 *    (`ledger` / `deprecatedBlock`)。理由写在 `ledger` 自己头上,不在这里重复。
 * 3. **报告上那几个数怎么数**:哪些变异是判据级的、验收判据那一行三份名单各数各的
 *    (`criterionMutations` / `selfcheckCriterionMutations` / `coverageSummary`)。
 *    理由各写在它们自己头上。
 *
 * 这一半守的是 `process/4-VERIFY.md` 那句「检查链自己也在这张清单里」:一条没有测试、也没有
 * 变异守着的检查,和没有检查之间的差别只有心理作用。审计原先只对产品红线强制
 * 「有测试 + 有变异」,闸门自己的需求不在登记表里 —— 于是 PR #7 那套判定的第三拍
 * 是评审看见的,不是检查看见的(ADR-59 里的欠条,ADR-62 还上)。
 *
 * ## 什么算「判定模块」
 *
 * `scripts/check/` 下**不带 shebang** 的 `.ts`。带 shebang 的是入口(走文件树、跑 git、
 * 打印、退出码),按 `docs/CONVENTIONS.md` 第 10 条它们不该装判定,也就没有可变异的东西;
 * 其余每一个文件的存在理由都是「有一段判定要能被测」—— 那它就得有变异证明那些测试
 * 真的会红。
 *
 * **不按文件名后缀(`*-rule.ts`)认**:`trailer.ts`、`quoted.ts` 都是判定,不叫 rule。
 * 一条靠命名约定成立的检查,换个名字就绕过去了。
 *
 * 显式豁免要写理由。理由里能核的那一件（放的是自检塞进每个子进程的假响应）由需求测试 `h-exemption-reasons` 那一组核（ADR-277）。
 *
 * ## 只要求「有变异」,不另查「有测试」
 *
 * `npm run mutate` 要求每个变异被抓到,而它只把「断言红了」算抓到 —— 测试进程崩掉不算
 * (`mutate-rule.ts`)。所以有变异被抓到,就有一条真的红过的测试。
 * 反过来「有测试」自己证明不了什么(`4-VERIFY.md`:绿不证明这条测试还能失败),所以不单列。
 *
 * 这个文件自己也在名单上 —— 谁守着它,跑一次 `npm run audit` 会逐条印出来。
 * 少了这一步,这条检查就是它自己要拦的那种东西。
 *
 * 死亡条件记在 ADR-85:关系钩那两节各一条;红线覆盖那两节判过,不该有。其中「可执行入口 ↔ 自检执行」那一节
 * 已在 ADR-251 撤了(它是读源码猜跑没跑,自检的孤儿检查跑着答同一个问题),剩判定模块那一条。
 * 判定模块那一条的退路(ADR-81 改写过的那一版)照字面满了,已退成只报数:没人守的照样列、照样数,
 * 审计不再因它以 1 结束(ADR-256)。
 */

import { REDLINE_CAT, active, type Evidence, type Req } from './spec-rule.js'
import { exemptionCovered, exemptionLead } from './mutate-rule.js'
import { catalogExemptionFaults } from './exemption-reasons-rule.js'

export const JUDGMENT_EXEMPT: Record<string, string> = {
  'scripts/check/fake-fetch.ts': '自检用的假响应,不是判定 —— 它决定自检能走多深,由 selfcheck 自己的断言守着',
}

export interface CheckFile { path: string; entry: boolean }

/** 判定模块 = 检查目录下不是入口、也没有豁免的文件。 */
export function judgmentModules(files: CheckFile[]): string[] {
  return files.filter(f => !f.entry && !(f.path in JUDGMENT_EXEMPT)).map(f => f.path).sort()
}

/**
 * 没人守的判定模块在审计报告里怎么说：每个一行进待办，**只报数、不挡合并**（ADR-256：ADR-81 改写过的那条退路照字面满了，
 * 需求所有者 2026-11-30 接受）。入口不再为它们加硬失败；这两句放在这里，是为了「只报数」与总结那句说不说真话有测试够得着。
 */
export function judgmentGaps(naked: readonly string[]): string[] {
  return naked.map(f => `${f} 是判定模块但没有变异守着 —— 它的测试没被证明过会红（process/4-VERIFY.md 的第三拍）；只报数，不挡合并（ADR-256）`)
}

/** 审计通过时总结那句里讲判定模块的那半句：有没人守的就说出几个，不再写死「全部有变异守着」。 */
export function judgmentSummary(naked: readonly string[]): string {
  return naked.length ? `检查链有 ${naked.length} 个判定模块没有变异守着（只报数，ADR-256）` : '检查链的判定模块全部有变异守着'
}

/** 没有任何变异指向它的判定模块。 */
export function unguarded(modules: string[], mutations: { file: string }[]): string[] {
  const guarded = new Set(mutations.map(m => m.file))
  return modules.filter(m => !guarded.has(m))
}

/**
 * 变异里**记在判据名下**的那些编号。
 *
 * `req` 这一栏两种编号混着写 —— 带点的是判据号、不带点的是需求号(分法就是下面那句
 * `id.includes('.')`) —— 而审计的「变异」那一列只拿需求号去查。判据号那几条因此
 * **对报告完全不可见**,一个字都没露过。是哪几条、各有多少种,不写在这儿(会漂,
 * 而且没有任何检查看着这段注释),命令见 ADR-82。
 *
 * 分开的判据是**带不带点**(`docs/requirements.json` 里判据号就长 `P5.f` 这样)。
 * 两种编号都由 `attributionFault` 对着登记表校过,写岔了跑不起来 ——
 * 所以这里只管分类,不管真假。
 *
 * 留在 `audit.ts` 里的话没有任何一条测试够得着(评审指出):把这个条件反过来、
 * 或者干脆交个空集合,单元测试与那十一条新变异**照样全绿**,而报告悄悄退回
 * 「判据级的负片一个字都没有」——**实测过**,不是推测。`docs/CONVENTIONS.md` 第 10 条。
 */
export function criterionMutations(mutations: { req: string }[]): Set<string> {
  return new Set(mutations.map(m => m.req).filter(id => id.includes('.')))
}

/**
 * 判据级的负片里,**改跑自检**的那些 —— 落地 4 那条硬失败问的就是这个集合。
 *
 * 只由自检认领的判据(单元断言一条都没认、全靠端到端夹具跑到)有个特殊处境:
 * 缺省那个验证者够不到它,所以指着它的变异**必须**写 `by: "selfcheck"`,否则那条变异
 * 只会「存活」,对这条判据什么也证不了。**认领与负片要来自同一头** —— 认领是自检发的,
 * 负片也得是自检验的,配不上就是一条只有夹具、没有第三拍的判据(`process/4-VERIFY.md`)。
 *
 * 与 `criterionMutations` **分开两个函数、不是加一个参数**:那一个回答「报告上『负片 K』
 * 数几条」,这一个回答「硬失败该不该响」。合成一个带开关的,两处的口径以后会互相拖着变。
 */
export function selfcheckCriterionMutations(
  mutations: { req: string; by?: string }[],
): Set<string> {
  return new Set(mutations.filter(m => m.by === 'selfcheck').map(m => m.req)
    .filter(id => id.includes('.')))
}

/**
 * 审计的计量输入。**现行的参与计量,作废的只参与展示。**
 *
 * 抽出来的理由和上面两个一样,而且更硬:作废的需求算进覆盖率的分母,
 * 「还差多少」就变成一个虚报的数,人会去补一条已经不做的事的测试。
 * 这是判定,不是打印 —— 按 `docs/CONVENTIONS.md` 第 10 条它不该待在 `audit.ts` 里。
 *
 * **两半一起给,不分两次算**:只过滤不展示,作废的需求就从审计里彻底消失了,
 * 「这条为什么不见了」查不到出处;两边各自 filter 一遍,迟早出现两种口径。
 */
export interface Ledger {
  /** 参与计量:覆盖率、红线统计都只数这些 */
  live: Req[]
  /** 只参与展示:编号保留,不回收复用 */
  deprecated: Req[]
}

export function ledger(all: Req[]): Ledger {
  return { live: active(all), deprecated: all.filter(r => r.deprecated) }
}

/**
 * 「已作废」那一段的正文。空数组 = 这一段不印。
 *
 * 取代者是可选的 —— 作废不等于一定有继任,没有就只印作废于哪一版。
 */
export function deprecatedBlock(dead: Req[]): string[] {
  return dead.map(r => `~~${r.id}~~ ${r.deprecated!.since}` +
                       `${r.deprecated!.superseded_by ? ` → ${r.deprecated!.superseded_by}` : ''}`)
}

/** 认领名单:`Set` 与 `Map` 都算 —— 这里只问「在不在里面」。 */
interface Claimed { has(id: string): boolean }

/**
 * 验收判据那一行汇总。**数错了报告上看得见、审计照样全绿。**
 *
 * 三栏分开报,而且**互不重叠**(优先级:测试认领 > 只有自检认领 > 只剩豁免)。
 * 分开是因为豁免是显式缺口、不是测试证据,而一条单元断言与一条端到端夹具证的
 * 也不是同一件事;合起来报「认领 N」,一份审计的两个数(逐条与汇总)会对不上,
 * 而且把缺口装成了证据(今天 P2.a 就是这种:一条运行时认领也没有)。
 * 互不重叠是因为**逐条那一头只把一条判据算一次** —— 各数各的会把同时占两栏的
 * 判据数两遍,红线那三栏加出**比红线判据总数还大**的值(落地 3 第二片实测撞见:
 * P3.b 拿到入口认领之后被「入口认领」和「显式豁免」各数了一遍)。总数每次
 * `npm run audit` 自己会印,不写在这儿。
 *
 * 留在 `audit.ts` 里的话没有任何一条测试够得着(`criterionMutations` 那条记录的同一个形状):
 * 把入口认领那个数改成从单元那份名单里数、或者把红线那半数成全体,报告上的数字当场变了,
 * 而单元测试与全部变异照样全绿。`docs/CONVENTIONS.md` 第 10 条。
 *
 * ⚠️ 它守的是**数得对不对**,不是**喂得对不对**:交进来的名单由下面的 `auditBook` 挑,
 * 挑得对不对由 `h-audit-feed` 那组断言守(ADR-70 历史文件 2026-11-25 那一节)。
 */
export function coverageSummary(
  all: readonly { id: string }[], redline: readonly { id: string }[],
  tested: Claimed, entry: Claimed, exempt: Claimed,
): string {
  const n = (crit: readonly { id: string }[], pick: (id: string) => boolean): number =>
    crit.filter(c => pick(c.id)).length
  // 三栏**互不重叠**,加起来不超过总数:同一条判据两边都认领时算在测试那一栏,
  // 豁免只数那些两边都没认领的。原先三栏各问各的,P3.b 拿到入口认领之后
  // 「入口认领 1 · 显式豁免 2」把它数了两遍,红线那三栏加出比总数还大的值 ——
  // 而逐条那一头已经把它算成认领了,一份报告两种说法(落地 3 第二片)。
  const entryOnly = (id: string): boolean => entry.has(id) && !tested.has(id)
  const gapOnly = (id: string): boolean =>
    exempt.has(id) && !tested.has(id) && !entry.has(id)
  return `验收判据 ${all.length} 条 · 有测试认领 ${n(all, id => tested.has(id))}`
       + ` · 入口认领 ${n(all, entryOnly)}`
       + ` · 其中红线 ${redline.length} 条（测试认领 ${n(redline, id => tested.has(id))}`
       + ` · 入口认领 ${n(redline, entryOnly)}`
       + ` · 显式豁免 ${n(redline, gapOnly)}）`
}

/**
 * 审计入口喂给各个判定的那几份名单，都从这里出 —— 入口只把读到的原料交进来。
 *
 * 原先 `audit.ts` 自己挑：拿哪份变异表去分判据级负片、拿哪份去查判定模块有没有人守、
 * 一条需求的证据由哪几样拼成。判定那边有断言有负片，**挑错了却没人看得见** ——
 * 把交进去的变异表换成空数组，判定的断言与负片照样全绿，而报告上判据级负片一条不剩
 *（ADR-70 历史文件「入口把什么喂给判定，仍然没人守着」那张欠条）。挪到这里之后，
 * 「从原料到名单」这一段由 `h-audit-feed` 那组断言直接测，每一处喂数各有一条负片。
 *
 * 入口剩下的只有「把读到的原料原样交进来」，这一段与 `launch-rule.ts` 的 `launchEntry` 同一个做法。
 */
export interface AuditSources {
  /** 变异目录里的全部变异，原样 */
  readonly mutations: readonly { readonly req: string; readonly file: string; readonly by?: string }[]
  /** 变异目录里的显式豁免，原样 */
  readonly exemptions: readonly { readonly req: string; readonly why: string; readonly scope?: unknown; readonly covered_by?: unknown }[]
  /** 单元那份覆盖记录：认领的需求号、认领的判据号 */
  readonly covered: readonly string[]
  readonly criteria: readonly string[]
  /** 自检那份覆盖记录认领的判据号 */
  readonly entryCriteria: readonly string[]
  /** 下游语料：文件路径 → 全文（决策记录不在里面，由入口挑） */
  readonly corpus: ReadonlyMap<string, string>
}

/** 架构文档也是合法的下游引用，但它只是一份文档：只在锚点表里被提过的需求不算落到实处 */
const ARCH_DOC = 'docs/ARCHITECTURE.md'
/** 需求自己的两份登记表不算下游引用 */
const SPEC_FILES: ReadonlySet<string> = new Set(['docs/requirements.json', 'docs/SPEC.md'])

export interface AuditBook {
  /** 一条需求的全部证据，交给 `requirementVerdict` */
  readonly evidence: (r: Req) => Evidence
  /** 引用了这条需求的下游文件（含架构文档） */
  readonly refs: (id: string) => string[]
  /** 判定模块里没有变异守着的 */
  readonly naked: (modules: string[]) => string[]
  /** 报告里每条豁免那一行 */
  readonly exemptionLines: () => string[]
  /**
   * 豁免理由里能核的那一件核不过的，每条一句（ADR-277）：整条豁免的判据被认领了；`covered_by` 点的判据不在、没认领、没负片。
   * `reqs` 是需求登记表里现行的需求，由入口原样交进来；`covered_by` 能点的只取其中的判据号（需求号不算）。
   * 「整条豁免的判据被认领了」认领取两份覆盖记录的并集；「接手另一半的判据有认领」只算按判据号的
   */
  readonly exemptionFaults: (reqs: readonly { readonly id: string; readonly accept: readonly { readonly id: string }[] }[]) => string[]
  /** 验收判据那一行汇总 */
  readonly coverageLine: (all: readonly { id: string }[], redline: readonly { id: string }[]) => string
  /** 红线那一行汇总：几条、有测试、有变异、显式豁免各几条 */
  readonly redlineLine: (reqs: readonly Req[]) => string
  /** 需求那一行汇总：几条、被测试覆盖几条，有作废的再说作废几条 */
  readonly requirementLine: (reqs: readonly Req[], deprecated: number) => string
}

export function auditBook(s: AuditSources): AuditBook {
  const testedIds = new Set(s.covered)
  const testedCriteria = new Set(s.criteria)
  const entryCriteria = new Set(s.entryCriteria)
  const mutatedIds = new Set(s.mutations.map(m => m.req))
  const mutatedCriteria = criterionMutations([...s.mutations])
  const selfcheckMutatedCriteria = selfcheckCriterionMutations([...s.mutations])
  const exemptIds = new Map(s.exemptions.map(e => [e.req, e.why]))
  const refs = (id: string): string[] => [...s.corpus.entries()]
    .filter(([f, c]) => !SPEC_FILES.has(f) && new RegExp(`\\b${id}\\b`).test(c))
    .map(([f]) => f)
  const evidence = (r: Req): Evidence => {
    const all = refs(r.id)
    return {
      tested: testedIds.has(r.id), mutated: mutatedIds.has(r.id), exempt: exemptIds.has(r.id),
      impl: all.filter(f => f !== ARCH_DOC).length, refs: all.length,
      claimedCriteria: testedCriteria, entryCriteria,
      exemptIds: new Set(exemptIds.keys()),
      mutatedCriteria, selfcheckMutatedCriteria,
    }
  }
  const count = (reqs: readonly Req[], pick: (id: string) => boolean): number => reqs.filter(r => pick(r.id)).length
  return {
    evidence, refs,
    naked: modules => unguarded(modules, [...s.mutations]),
    exemptionFaults: reqs => catalogExemptionFaults(s.exemptions, {
      liveCriteria: new Set(reqs.flatMap(r => r.accept.map(c => c.id))), claimed: new Set([...s.covered, ...s.criteria, ...s.entryCriteria]),
      criterionClaimed: new Set([...s.criteria, ...s.entryCriteria]), mutations: s.mutations,
    }),
    exemptionLines: () => [...exemptIds].map(([id, why]) =>
      `⊘ ${id} 部分豁免（显式缺口，不消灭）· ${exemptionLead(exemptionCovered(id, s.mutations))}：\n     ${why}`),
    coverageLine: (all, redline) => coverageSummary(all, redline, testedCriteria, entryCriteria, exemptIds),
    redlineLine: reqs => {
      const red = reqs.filter(r => r.cat === REDLINE_CAT)
      return `红线 ${red.length} 条 · 有测试 ${count(red, id => testedIds.has(id))} · `
           + `有变异 ${count(red, id => mutatedIds.has(id))} · 显式豁免 ${count(red, id => exemptIds.has(id))}`
    },
    requirementLine: (reqs, deprecated) => `需求 ${reqs.length} 条 · 被测试覆盖 ${count(reqs, id => testedIds.has(id))}`
      + (deprecated ? ` · 已作废 ${deprecated} 条（不计入）` : ''),
  }
}

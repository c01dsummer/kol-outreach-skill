/**
 * P2：开发信里说产品的话，由 Agent 对照已证实的产品事实逐句核一遍，把找不到依据的记下来，报告照列给人看（ADR-290）。
 *
 * 以前这里是一套字面规则：只认数字和一张承诺词表，去产品资料里逐字找（ADR-199、ADR-209）。拿两批答案已知的信比过，
 * 换说法的夸大、编出来的小功能、悄悄去掉的条件、用了另一个型号的数字，字面规则几乎都看不出，报酬、折扣码这类不是产品说法的数字却每封误报好几条；
 * 让模型逐句对照资料判明显更好（对比与折扣见 ADR-290 第一节）。需求所有者 2026-12-29 选了换。
 *
 * 判断哪句没依据是 Agent 的事，机器判断不了（P2.a 靠自觉的那一半）。这里只做两件确定的事：
 * 1. 读入时核形状：`product_check` 是对象，只有 `unsupported` 一个键；那是数组，每项只有 `draft`、`why` 两个非空字符串（P2.i）。
 * 2. 报告要列的东西：没核、核过没找到、找到的逐条，记下的那段在信里还在不在（改了信没重核就不在了）；字由报告拼（P2.i）。
 * **只标不拦**：结果只进评审 HTML，草稿一个字节不改（P2.b），也不让导出失败。
 */
import { normalizeText } from './draft-sources.js'

/** 一条找不到依据的产品说法：信里那段的原文，和为什么在已证实的产品事实里找不到依据。 */
export interface UnsupportedClaim { draft: string; why: string }

/** Agent 写完草稿后逐句核对的结果。`unsupported` 是空数组 = 核过、没找到。 */
export interface ProductCheck { unsupported: UnsupportedClaim[] }

const nonblank = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 正本校验用：一条评审的 `product_check` 的形状问题，没问题返回空数组。`at` 是它在正本里的位置。 */
export function productCheckProblems(value: unknown, at: string): string[] {
  if (!isRecord(value)) return [`${at} 必须是对象`]
  const problems: string[] = []
  for (const key of Object.keys(value)) {
    if (key !== 'unsupported') problems.push(`${at}.${key} 不认得（只有 unsupported）`)
  }
  const list = value.unsupported
  if (!Array.isArray(list)) return [...problems, `${at}.unsupported 必须是数组（核过、没找到时写空数组）`]
  list.forEach((entry, index) => {
    const here = `${at}.unsupported[${index}]`
    if (!isRecord(entry)) { problems.push(`${here} 必须是对象`); return }
    for (const key of Object.keys(entry)) {
      if (key !== 'draft' && key !== 'why') problems.push(`${here}.${key} 不认得（只有 draft、why）`)
    }
    if (!nonblank(entry.draft)) problems.push(`${here}.draft 必须是非空字符串（信里那段的原文）`)
    if (!nonblank(entry.why)) problems.push(`${here}.why 必须是非空字符串（为什么找不到依据）`)
  })
  return problems
}

/** 名单可能被手改坏：形状对的才当核过，别的一律当没核（P2.i），不让 render 失败。 */
function readable(value: unknown): ProductCheck | undefined {
  return productCheckProblems(value, 'product_check').length === 0 ? value as ProductCheck : undefined
}

/** 任务里一条已证实的产品事实都没有时的说明：说产品的话都没有可对的依据。 */
export const NO_FACTS = '任务里没有已证实的产品事实可对'
/** 评审没带核对结果。 */
export const NOT_CHECKED = '没核'
/** 核过、没找到。 */
export const NONE_FOUND = '无'
/** 记下的那段在信里已经找不到：多半是改了信没重核。 */
export const GONE = '信里已经没有这段'

/** 报告那一行要列的一条：记下的那段、理由，和那段在信里还在不在。 */
export interface ProductCheckEntry { draft: string; why: string; inLetter: boolean }

/**
 * 「产品说法核对：」那一行要列什么。没有草稿或草稿全是空白 → undefined（不出这一行）；没核 → `NOT_CHECKED`；
 * 核过 → 逐条（空数组 = 核过、没找到）。字由报告用 `html` 拼（ADR-231：报告不引用别处拼好的文字）。
 * 记下的那段在不在信里，比对口径同「逐行出处」（P2.f）：NFKC、弯直引号、长短破折号、大小写、空白合并都不计。
 */
export function productCheckEntries(draft: string | undefined, check: unknown): typeof NOT_CHECKED | ProductCheckEntry[] | undefined {
  if (draft === undefined || draft.trim() === '') return undefined
  const read = readable(check)
  if (read === undefined) return NOT_CHECKED
  const letter = normalizeText(draft)
  return read.unsupported.map(({ draft: piece, why }) => ({ draft: piece, why, inLetter: letter.includes(normalizeText(piece)) }))
}

/** 任务里已证实的产品事实原文。校准缺席或一条都没有时是空数组。 */
export function verifiedFacts(calibration: { sources?: ReadonlyArray<{ kind: string; detail: string }> } | undefined): string[] {
  return (calibration?.sources ?? []).filter(s => s.kind === 'verified_product_fact').map(s => s.detail)
}

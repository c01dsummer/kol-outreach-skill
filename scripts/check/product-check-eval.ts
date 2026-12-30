#!/usr/bin/env tsx
/**
 * 产品说法核对的抽查（ADR-290，用法见 docs/REGRESSION.md「产品说法核对抽查」）。
 *
 * 哪句产品说法没依据由 Agent 判，机器判断不了准不准（P2.a 靠自觉的那一半）；能做的是拿一批答案已知的信让它核，数它漏了几处、多报了几处。
 * `docs/产品说法核对抽查集.json` 里有三批（easy、hard 与说明同源；blind 由没读过说明的会话造，ADR-291），每封信埋了几处错（errors，quote 是信里那段原文）。这个脚本只做两件确定的事：
 *
 *   npx tsx scripts/check/product-check-eval.ts input <easy|hard|blind>      打印给核对一方看的那份：产品事实与信，不带答案
 *   npx tsx scripts/check/product-check-eval.ts score <批> <结果.json>        照答案数：抓到几处、漏了哪几处、多报了哪几处
 *   npx tsx scripts/check/product-check-eval.ts brief                        打印给核对一方的说明：写信说明里「写完以后逐句核产品说法」那一节原文，外加结果怎么交
 *
 * 结果文件是数组，每封信一项 `{ id, unsupported: [{ draft, why }] }`，和评审正本里的 `product_check` 同形（P2.i）。
 * 比对前信、埋的错、标出的那段都照「逐行出处」的口径统一写法（`normalizeText`：NFKC、弯直引号、长短破折号、大小写、空白），一段在信里出现几次都认。
 * - **抓到**：某条 `draft` 盖住那处错原文一半以上（同一段出现几次时取搭得最多的那一次），而且不比它宽太多（不超过那处错原文的 3 倍加 40 个字）。
 * - **标得太宽**：盖住了一半以上、但宽过上面那条线的（比如整封、整段标出来），不算抓到，另数一栏。
 * - **多报**：其余的（包括只搭上一点、盖不到一半的）；其中落在标好的「容易误报的真话」（`traps`）上的另数。只标了埋错里一小截的，会同时记成漏一处、多报一条。
 * 结果里同一封信写两遍、或写了抽查集里没有的信，直接报错；抽查集里埋的错或真话有一段在信里找不到（手改改坏了原文），也直接报错。
 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { normalizeText } from '../lib/draft-sources.js'
import { productCheckProblems, type UnsupportedClaim } from '../lib/product-check.js'

interface Letter { id: string; product: string; creator_posts?: string[]; text: string; errors: Array<{ quote: string; type: string }>; traps?: Array<{ quote: string }> }
interface EvalSet { products: Array<{ id: string; facts: string[] }>; letters: Letter[] }

export interface Score {
  caught: number; total: number
  byType: Record<string, { caught: number; missed: number }>
  missed: Array<{ id: string; quote: string }>
  tooWide: Array<{ id: string; draft: string }>
  // 字段不入断言：多报那一栏的明细是给跑抽查的人看的（哪封信、标了哪段、是不是落在标好的真话上）；条数与落在真话上的条数由「抽查打分」那几条断言按计数核
  extra: Array<{ id: string; draft: string; onTrap: boolean }>
}

type Span = [number, number]
/** 一段在信里（都已统一写法）每一次出现的位置。 */
function spans(letter: string, piece: string): Span[] {
  const out: Span[] = []
  if (piece === '') return out
  for (let at = letter.indexOf(piece); at >= 0; at = letter.indexOf(piece, at + 1)) out.push([at, at + piece.length])
  return out
}
const overlaps = (a: Span[], b: Span[]) => a.some(x => b.some(y => x[0] < y[1] && y[0] < x[1]))
/** 两段在信里各自哪一次出现搭得最多，搭上几个字。 */
const covered = (a: Span[], b: Span[]) => Math.max(0, ...a.flatMap(x => b.map(y => Math.min(x[1], y[1]) - Math.max(x[0], y[0]))))
/** 标出的那段比埋的错宽多少还算抓到。 */
export const tooWideFor = (quote: string) => quote.length * 3 + 40

/** 照答案数一份核对结果。`answers` 形状不对、少了哪封、重复或多出不认得的信，抛错点名。 */
export function scoreAnswers(set: EvalSet, answers: unknown): Score {
  if (!Array.isArray(answers)) throw new Error('结果必须是数组，每封信一项 { id, unsupported }')
  const known = new Set(set.letters.map(l => l.id))
  const byId = new Map<string, UnsupportedClaim[]>()
  answers.forEach((entry, index) => {
    const id = (entry as { id?: unknown })?.id
    if (typeof id !== 'string') throw new Error(`结果第 ${index} 项没有 id`)
    if (!known.has(id)) throw new Error(`结果里的信 ${id} 不在这一批里`)
    if (byId.has(id)) throw new Error(`结果里信 ${id} 写了不止一次`)
    const problems = productCheckProblems({ unsupported: (entry as { unsupported?: unknown }).unsupported }, `结果 ${id}`)
    if (problems.length) throw new Error(problems.join('\n'))
    byId.set(id, (entry as { unsupported: UnsupportedClaim[] }).unsupported)
  })
  const score: Score = { caught: 0, total: 0, byType: {}, missed: [], tooWide: [], extra: [] }
  for (const letter of set.letters) {
    const flags = byId.get(letter.id)
    if (flags === undefined) throw new Error(`结果里没有信 ${letter.id}`)
    const text = normalizeText(letter.text)
    const errors = letter.errors.map(e => ({ ...e, norm: normalizeText(e.quote), at: spans(text, normalizeText(e.quote)) }))
    const traps = (letter.traps ?? []).map(t => spans(text, normalizeText(t.quote)))
    // 答案里的一段在信里找不到（手改抽查集改坏了原文），不报错的话那处错永远盖不住、被静默记成「漏」（ADR-291）
    const lost = [...errors.filter(e => e.at.length === 0).map(e => e.quote), ...(letter.traps ?? []).filter((_, i) => traps[i].length === 0).map(t => t.quote)]
    if (lost.length) throw new Error(`抽查集里信 ${letter.id} 的答案有一段在信里找不到：「${lost[0]}」`)
    const flagged = flags.map(f => ({ draft: f.draft, norm: normalizeText(f.draft), at: spans(text, normalizeText(f.draft)) }))
    // 盖住埋的错一半以上才算标到了它（标一个字母不算）；标到了、又宽过上限的另数「标得太宽」
    const reaches = (f: typeof flagged[number], e: typeof errors[number]) => covered(f.at, e.at) * 2 >= e.norm.length
    const fits = (f: typeof flagged[number], e: typeof errors[number]) => reaches(f, e) && f.norm.length <= tooWideFor(e.norm)
    for (const e of errors) {
      const type = score.byType[e.type] ??= { caught: 0, missed: 0 }
      score.total++
      if (flagged.some(f => fits(f, e))) { score.caught++; type.caught++ } else { type.missed++; score.missed.push({ id: letter.id, quote: e.quote }) }
    }
    for (const f of flagged) {
      if (errors.some(e => fits(f, e))) continue
      if (errors.some(e => reaches(f, e))) score.tooWide.push({ id: letter.id, draft: f.draft })
      else score.extra.push({ id: letter.id, draft: f.draft, onTrap: traps.some(t => overlaps(f.at, t)) })
    }
  }
  return score
}

/** 写信说明里核对那一节的原文（到下一个同级标题为止），抽查时原样交给核对一方。 */
export function briefText(guide: string): string {
  const start = guide.indexOf('### 写完以后逐句核产品说法')
  if (start < 0) throw new Error('outreach-draft.md 里找不到「写完以后逐句核产品说法」那一节')
  const end = guide.indexOf('\n### ', start + 4)
  return guide.slice(start, end < 0 ? undefined : end).trim() + '\n\n---\n\n' + BRIEF_TAIL
}
const BRIEF_TAIL = '抽查：同目录 input.json 里有几份产品资料（products，每份的 facts 就是已证实的产品事实）和几封信（letters，product 指它说的是哪份资料，creator_posts 是博主自己的帖子）。照上面这一节逐封核，结果写成一个 JSON 数组，每封信一项 { "id": 信的 id, "unsupported": [{ "draft": …, "why": … }] }，没找到的写空数组。这些信照给出的原文核，不要先改信再核；draft 抄原文里的那一段。'

/** 给核对一方看的那份：去掉答案。 */
export function checkerInput(set: EvalSet): unknown {
  return { products: set.products, letters: set.letters.map(({ id, product, creator_posts, text }) => ({ id, product, creator_posts, text })) }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, name, file] = process.argv.slice(2)
  const sets = JSON.parse(readFileSync(new URL('../../docs/产品说法核对抽查集.json', import.meta.url), 'utf8')).sets as Record<string, EvalSet>
  const set = name === undefined ? undefined : sets[name]
  if (command === 'brief') { console.log(briefText(readFileSync(new URL('../../skill/references/outreach-draft.md', import.meta.url), 'utf8'))); process.exit(0) }
  if (set === undefined || (command !== 'input' && command !== 'score') || (command === 'score' && file === undefined)) {
    console.error(`用法：brief，或 input <${Object.keys(sets).join('|')}>，或 score <${Object.keys(sets).join('|')}> <结果.json>`)
    process.exit(2)
  }
  if (command === 'input') console.log(JSON.stringify(checkerInput(set), null, 1))
  else {
    const s = scoreAnswers(set, JSON.parse(readFileSync(file!, 'utf8')))
    console.log(`抓到 ${s.caught} / ${s.total} 处，漏 ${s.total - s.caught} 处，多报 ${s.extra.length} 条（其中落在容易误报的真话上 ${s.extra.filter(x => x.onTrap).length} 条），标得太宽 ${s.tooWide.length} 条`)
    for (const [type, v] of Object.entries(s.byType).sort()) console.log(`  ${type}：抓到 ${v.caught}，漏 ${v.missed}`)
    for (const m of s.missed) console.log(`  漏：${m.id}「${m.quote}」`)
    for (const x of s.tooWide) console.log(`  标得太宽：${x.id}「${x.draft}」`)
    for (const x of s.extra) console.log(`  多报${x.onTrap ? '（真话）' : ''}：${x.id}「${x.draft}」`)
  }
}

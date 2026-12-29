#!/usr/bin/env tsx
/**
 * 产品说法核对的抽查（ADR-290，用法见 docs/REGRESSION.md「产品说法核对抽查」）。
 *
 * 哪句产品说法没依据由 Agent 判，机器判断不了准不准（P2.a 靠自觉的那一半）；能做的是拿一批答案已知的信让它核，数它漏了几处、多报了几处。
 * `docs/产品说法核对抽查集.json` 里每封信埋了几处错（errors，quote 是信里那段原文）。这个脚本只做两件确定的事：
 *
 *   npx tsx scripts/product-check-eval.ts input <easy|hard>            打印给核对一方看的那份：产品事实与信，不带答案
 *   npx tsx scripts/product-check-eval.ts score <easy|hard> <结果.json> 照答案数：抓到几处、漏了哪几处、多报了哪几处
 *
 * 结果文件是数组，每封信一项 `{ id, unsupported: [{ draft, why }] }`，和评审正本里的 `product_check` 同形（P2.h）。
 * 一处埋的错算抓到：某条 `draft` 在信里的位置和那处错的原文有重叠。没和任何一处错重叠的算多报。
 */
import { readFileSync } from 'node:fs'
import { productCheckProblems, type UnsupportedClaim } from './lib/product-check.js'

interface Letter { id: string; product: string; creator_posts?: string[]; text: string; errors: Array<{ quote: string; type: string }> }
interface EvalSet { products: Array<{ id: string; facts: string[] }>; letters: Letter[] }

export interface Score {
  caught: number; total: number
  byType: Record<string, { caught: number; missed: number }>
  missed: Array<{ id: string; quote: string }>
  extra: Array<{ id: string; draft: string }>
}

/** 一段在信里的位置（不分大小写）；找不到返回 undefined。 */
function span(text: string, piece: string): [number, number] | undefined {
  const at = text.toLowerCase().indexOf(piece.toLowerCase())
  return at < 0 || piece === '' ? undefined : [at, at + piece.length]
}
const overlaps = (a: [number, number], b: [number, number]) => a[0] < b[1] && b[0] < a[1]

/** 照答案数一份核对结果。`answers` 少了哪封信、形状不对，抛错点名。 */
export function scoreAnswers(set: EvalSet, answers: unknown): Score {
  if (!Array.isArray(answers)) throw new Error('结果必须是数组，每封信一项 { id, unsupported }')
  const byId = new Map<string, UnsupportedClaim[]>()
  answers.forEach((entry, index) => {
    const id = (entry as { id?: unknown })?.id
    if (typeof id !== 'string') throw new Error(`结果第 ${index} 项没有 id`)
    const problems = productCheckProblems({ unsupported: (entry as { unsupported?: unknown }).unsupported }, `结果 ${id}`)
    if (problems.length) throw new Error(problems.join('\n'))
    byId.set(id, (entry as { unsupported: UnsupportedClaim[] }).unsupported)
  })
  const score: Score = { caught: 0, total: 0, byType: {}, missed: [], extra: [] }
  for (const letter of set.letters) {
    const flags = byId.get(letter.id)
    if (flags === undefined) throw new Error(`结果里没有信 ${letter.id}`)
    const errors = letter.errors.map(e => ({ ...e, at: span(letter.text, e.quote) }))
    const flagged = flags.map(f => ({ draft: f.draft, at: span(letter.text, f.draft) }))
    for (const e of errors) {
      const hit = e.at !== undefined && flagged.some(f => f.at !== undefined && overlaps(f.at, e.at!))
      const type = score.byType[e.type] ??= { caught: 0, missed: 0 }
      score.total++
      if (hit) { score.caught++; type.caught++ } else { type.missed++; score.missed.push({ id: letter.id, quote: e.quote }) }
    }
    for (const f of flagged) {
      if (f.at === undefined || !errors.some(e => e.at !== undefined && overlaps(f.at!, e.at))) score.extra.push({ id: letter.id, draft: f.draft })
    }
  }
  return score
}

/** 给核对一方看的那份：去掉答案。 */
export function checkerInput(set: EvalSet): unknown {
  return { products: set.products, letters: set.letters.map(({ id, product, creator_posts, text }) => ({ id, product, creator_posts, text })) }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [command, name, file] = process.argv.slice(2)
  const sets = JSON.parse(readFileSync(new URL('../docs/产品说法核对抽查集.json', import.meta.url), 'utf8')).sets as Record<string, EvalSet>
  const set = name === undefined ? undefined : sets[name]
  if (set === undefined || (command !== 'input' && command !== 'score') || (command === 'score' && file === undefined)) {
    console.error(`用法：input <${Object.keys(sets).join('|')}>，或 score <${Object.keys(sets).join('|')}> <结果.json>`)
    process.exit(2)
  }
  if (command === 'input') console.log(JSON.stringify(checkerInput(set), null, 1))
  else {
    const s = scoreAnswers(set, JSON.parse(readFileSync(file!, 'utf8')))
    console.log(`抓到 ${s.caught} / ${s.total} 处，漏 ${s.total - s.caught} 处，多报 ${s.extra.length} 条`)
    for (const [type, v] of Object.entries(s.byType).sort()) console.log(`  ${type}：抓到 ${v.caught}，漏 ${v.missed}`)
    for (const m of s.missed) console.log(`  漏：${m.id}「${m.quote}」`)
    for (const x of s.extra) console.log(`  多报：${x.id}「${x.draft}」`)
  }
}

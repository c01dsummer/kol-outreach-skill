/**
 * 快车道形状检查的判定（ADR-268）。入口是 `fast-lane.ts`，接在检查链里。
 *
 * 「快车道」是流程里说「直接合」的那几种改动（`process/6-INTEGRATE.md`「什么不走这套」，`docs/GLOSSARY.md`「快车道」）：
 * 它们不开草稿、不等评审，靠的是「这条改动只做了那一点」。这里核的就是那一点，按改动前后两棵树逐字比，不猜：
 *
 * - **回访**（分支名以 `claude/revisit-` 起头，`docs/REVISIT.md`「一天只开一条」定的）：只改回访台账 ADR-152 的主文件，
 *   改法是在末尾追加（改动前的全文原样是改动后的开头），追加的正好一块：第一行是块标题 `## <日期> · 本跑 <提交>`，块里没有别的二级标题。
 * - **候选句**（分支名以 `claude/candidate-` 起头，`docs/REVISIT.md`「候选句」定的）：只新开一条记录，索引（`docs/adr/README.md`）
 *   与白话目录各只多一行、点的是这条记录，别的一个字没动。
 * - **欠条**（这条分支自己的提交里有 trailer `Fast-lane: 欠条`，`process/6-INTEGRATE.md`「登记怎么做」第 3 条那种 PR）：
 *   在已有记录的主文件里一处整行插进一段，插进去的每一段都是一整块 `⚠️`：没拆过的只许接在末尾（插在中间会挪动后面每一行的行号），
 *   拆过的（`docs/adr/历史/` 下有同名文件）只许插在主文件里装开着的欠条的那一节（那一节里已有 `⚠️ 欠条「` 起头的块）；
 *   或者新开一条只装欠条的记录（开头那几栏、事实那一节的表或「不列：」之外，每一段都是一整块 `⚠️`，至少一块），连同索引、白话目录各一行。两样可以同在一条改动里，新记录至多一条。
 *
 *   欠条多了或关了一张，白话目录里那条记录「还欠什么」那一格的张数就要跟着改（`npm run adr` 核，ADR-281），所以这一格也许改：
 *   只许改这条改动动到的那几条记录、以及新加的状态行指到的那几条记录的行（关一张欠条的状态行可以写在别的记录里），
 *   只许改最后一格，编号、定了什么、对用户有什么影响不动。
 *
 * 没声明的不核，只报一行；声明了两种、trailer 的值认不得，都红。主干上只报数（合进来了，拦不回去），与体量闸门一样。
 * 只看提交了的（改动前那个提交到 HEAD），工作区里没提交的不算。
 */

import { rowCells, rowNumber } from './adr-plain-index.js'
import { statusLines } from './debt-rule.js'
import { trailerLines } from './trailer.js'

/** 声明走欠条快车道的 trailer：键与值都写死 */
export const LANE_TRAILER = 'Fast-lane'
export const IOU_VALUE = '欠条'

export type Lane = '回访' | '候选句' | '欠条'

/** 改动前后两棵树之间的一个文件：`status` 是 git 的一个字母（A 新加、M 改了、D 删了、T 换了类型） */
export interface Change { status: string; path: string }

export interface LaneInput {
  /** 这条改动的分支名；取不到时 undefined */
  branch: string | undefined
  /** 这条分支自己的提交里 `Fast-lane` trailer 的每一个值（去掉首尾空白），没有就是空数组 */
  declared: readonly string[]
  /** 改动前那个提交到 HEAD 之间改到的文件 */
  changes: readonly Change[]
  /** 改动前的全文；新加的文件交回 undefined */
  before: (path: string) => string | undefined
  /** 改动后的全文；删掉的文件交回 undefined */
  after: (path: string) => string | undefined
  /** 是不是在主干上跑 */
  trunk: boolean
}

const ADR_MAIN = /^docs\/adr\/ADR-(\d+)-[^/]+\.md$/
const LEDGER_MAIN = /^docs\/adr\/ADR-152-[^/]+\.md$/
export const INDEX_PATH = 'docs/adr/README.md'
export const PLAIN_PATH = 'docs/adr/白话目录.md'
/** 回访台账一块的块标题（`docs/REVISIT.md`「一块怎么写」、ADR-152 第一节定死的头一行） */
export const BLOCK_HEAD = /^## \d{4}-\d{2}-\d{2} · 本跑 \S+/
const FACT_HEAD = /^## (?:[一二三四五六七八九十]+、)?要用到的事实，各找谁要/

const lines = (t: string) => t.split(/\r?\n/)
/** 按行切，文件末尾那一个换行不算多出一行空行（`甲\n` 与 `甲` 都是一行「甲」） */
const body = (t: string) => {
  const l = lines(t)
  if (l.length > 1 && l[l.length - 1] === '') l.pop()
  return l
}
/** 段里这一行起头是标题、表格或围栏：这几样都不算一段话的续行 */
const STRUCTURE = /^\s*(?:#|\||```|~~~)/

/** 改动后的全文是不是改动前的全文原样接上一段；是就交回接上的那一段，不是交回 undefined */
export function appended(before: string, after: string): string | undefined {
  return after.length > before.length && after.startsWith(before) ? after.slice(before.length) : undefined
}

/**
 * 改动后是不是改动前在一处整行插进了一段、别的一字不差；是就交回插在改动前第几行之前（`at`，从 0 数）与插进去的那几行。
 * 已拆过的记录，欠条加在主文件里装开着的欠条的那一节（`process/6-INTEGRATE.md`「登记怎么做」第 3 条），那一节不一定在末尾
 */
export function inserted(before: string, after: string): { at: number; text: string } | undefined {
  const b = body(before), a = body(after)
  if (a.length <= b.length) return undefined
  let i = 0
  while (i < b.length && a[i] === b[i]) i++
  const n = a.length - b.length
  return a.slice(i + n).every((l, k) => l === b[i + k]) ? { at: i, text: a.slice(i, i + n).join('\n') } : undefined
}

/** 二级标题：CommonMark 允许 `##` 前至多三个空格，`##` 后接空格、制表符或行尾 */
export const H2 = /^ {0,3}##(?:[ \t]|$)/

/** 已拆过的记录的历史文件路径（`docs/adr/历史/` 下与主文件同名） */
export const historyOf = (path: string) => path.replace(/^docs\/adr\//, 'docs/adr/历史/')

/**
 * 插在改动前第 `at` 行之前的那一处，落在哪一节（往上找最近的二级标题，到下一个二级标题为止）；
 * 那一节里有没有开着的欠条块（以 `⚠️ 欠条「` 起头的行，引用块里的也算）
 */
export function inOpenIouSection(before: string, at: number): boolean {
  const b = lines(before)
  let start = at - 1
  while (start >= 0 && !H2.test(b[start])) start--
  if (start < 0) return false
  let end = start + 1
  while (end < b.length && !H2.test(b[end])) end++
  return b.slice(start + 1, end).some(l => /^(?:>\s*)?⚠️ 欠条「/.test(l))
}

/** 按空行切成段，每段去掉首尾空白，空段不要 */
export function paragraphs(text: string): string[] {
  return text.split(/\r?\n[ \t]*(?:\r?\n|$)/).map(p => p.trim()).filter(p => p !== '')
}

/**
 * 一段是不是一整块 `⚠️`：头一行以 `⚠️` 起头（引用块 `> ⚠️` 也算）；引用块起头的，每一行都要带 `>`；
 * 不是引用块的，段里不许有标题、表格、围栏行 —— 只看头一行的话，欠条下面不空行接一节正文也会混过去
 */
export function isWarning(p: string): boolean {
  const ls = lines(p)
  if (!/^(?:>\s*)?⚠️/.test(ls[0])) return false
  return ls[0].startsWith('>') ? ls.every(l => l.startsWith('>')) : !ls.some(l => STRUCTURE.test(l))
}

/** 改动后比改动前正好多一行、别的一行不差；是就交回多出来的那一行 */
export function oneLineAdded(before: string, after: string): string | undefined {
  const b = lines(before), a = lines(after)
  if (a.length !== b.length + 1) return undefined
  let i = 0
  while (i < b.length && a[i] === b[i]) i++
  return a.slice(i + 1).every((l, k) => l === b[i + k]) ? a[i] : undefined
}

/** 目录一行换上新的最后一格（「还欠什么」），别的字一个不动；最后一格是空的行换不出来，原样接在行尾（形状不合） */
const withOwe = (row: string, owe: string): string => {
  const was = rowCells(row)[3] ?? ''
  const at = row.lastIndexOf(was)
  return row.slice(0, at) + owe + row.slice(at + was.length)
}

/**
 * 欠条快车道改白话目录：除了新记录多出来的那一行（`added`，没新开记录时 undefined），别的行只许改「还欠什么」（最后一格），
 * 而且只许改 `nums` 里那几条记录的行。交回不合的那几行（改动后的写法）；行数对不上、多出来的那一行找不到，交回那句话。
 * 新记录那一行写成什么样、放在哪由目录检查（`plainIndexFaults`）核，这里只看有没有。
 *
 * 怎么算「只改了那一格」：把改动后的那一格填回改动前的那一行，要与改动后的那一行一字不差。不拆成格逐格比 ——
 * 拆格会抹掉写法上的差别（开头的竖线、格边的空格），抹掉一样就多一个洞（ADR-281 第七节）。
 * 行也按 `\n` 原样切，不用 `lines`：它把 `\r` 去掉，换行写法变了就看不出来
 */
export function oweCellFaults(before: string, after: string, nums: ReadonlySet<number>, added: number | undefined): string[] {
  const b = before.split('\n'), a = after.split('\n')
  if (added !== undefined) {
    const at = a.findIndex(l => rowNumber(l) === added)
    if (at < 0) return [`少了 ADR-${added} 那一行`]
    a.splice(at, 1)
  }
  if (a.length !== b.length) return ['多了或少了别的行']
  return a.filter((l, i) => {
    if (l === b[i]) return false
    const num = rowNumber(b[i])
    const owe = rowCells(l)[3] ?? ''
    // 格里夹一个单独的 \r，页面上是另起一行：不是这一格的字
    return num === undefined || !nums.has(num) || owe.includes('\r') || withOwe(b[i], owe) !== l
  })
}

/** 改动后的全文里新加的状态行（已还、收尾、已重挂、续挂）各指到哪几条记录：它们的「还欠什么」那一格可能要跟着改（续挂的张数不变） */
export function statusTargets(before: string, after: string): number[] {
  const read = (t: string) => statusLines(new Map([['', t]]))
  const was = new Set(read(before).map(s => s.text))
  return read(after).filter(s => !was.has(s.text)).map(s => Number(/^ADR-(\d+)/.exec(s.key)?.[1]))
}

/**
 * 一份新记录是不是只装欠条：开头那几栏只许是 `- ` 起头的栏（缩进的续行也算）；「要用到的事实，各找谁要」一节只许是那张表
 * 或一段以「不列：」起头的话；其余每一段都要是一整块 `⚠️`，而且至少一块。不是就交回第一处不合的那一行
 */
export function iouOnlyRecord(text: string): string | undefined {
  const ls = lines(text)
  let i = 1
  while (i < ls.length && ls[i].trim() === '') i++
  // 缩进的续行也算，但缩进不到四格、以 # 起头的是标题（CommonMark），不算续行
  for (; i < ls.length && ls[i].trim() !== ''; i++) if (!/^(?:- |\s)/.test(ls[i]) || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(ls[i])) return ls[i]
  const kept: string[] = []
  let inFacts = false
  for (; i < ls.length; i++) {
    if (/^#{1,2} /.test(ls[i])) { inFacts = FACT_HEAD.test(ls[i]); if (inFacts) continue }
    if (!inFacts) { kept.push(ls[i]); continue }
    // 事实那一节里：表的行、「不列：」那一段、空行放过，别的照样要是 ⚠️ 块（交给下面逐段核）
    if (ls[i].trim() === '') { kept.push(''); continue }
    if (ls[i].startsWith('|')) continue
    // 「不列：」那一段的续行放过，但续行碰到标题、表格、围栏就停：那些交给下面逐段核，夹不进来
    if (ls[i].startsWith('不列：')) { while (i + 1 < ls.length && ls[i + 1].trim() !== '' && !STRUCTURE.test(ls[i + 1])) i++; continue }
    kept.push(ls[i])
  }
  const paras = paragraphs(kept.join('\n'))
  const bad = paras.find(p => !isWarning(p))
  if (bad !== undefined) return lines(bad)[0]
  return paras.length === 0 ? '（一块 ⚠️ 都没有）' : undefined
}

/**
 * 一组提交说明里 `Fast-lane` trailer 的值：只认 git 意义上的 trailer 块（`trailer.ts`，最后一段整段都是 `键: 值`），
 * 正文里举例的不算；键不分大小写（git 自己就不分）
 */
export function declaredIn(messages: readonly string[]): string[] {
  const key = new RegExp(`^${LANE_TRAILER}:\\s*(.*)$`, 'i')
  return messages.flatMap(m => trailerLines(m).flatMap(l => { const v = key.exec(l)?.[1]; return v === undefined ? [] : [v.trim()] }))
}

/** 这条改动声明走哪一条快车道；声明了两种或 trailer 的值认不得时交回 `{ error }` */
export function laneOf(branch: string | undefined, declared: readonly string[]): Lane | undefined | { error: string } {
  const lanes = new Set<Lane>()
  if (branch?.startsWith('claude/revisit-')) lanes.add('回访')
  if (branch?.startsWith('claude/candidate-')) lanes.add('候选句')
  for (const v of declared) {
    if (v === IOU_VALUE) lanes.add('欠条')
    else return { error: `提交里的 \`${LANE_TRAILER}: ${v}\` 认不得：只认 \`${LANE_TRAILER}: ${IOU_VALUE}\`（回访、候选句按分支名认，不用写）` }
  }
  if (lanes.size > 1) return { error: `同时声明了 ${[...lanes].join('、')} 两种快车道，只能走一种` }
  return [...lanes][0]
}

/** 新开一条记录，连同索引与白话目录各一行；交回不合的地方，空数组就是合 */
function newRecordFaults(input: LaneInput, added: Change, iouOnly: boolean): string[] {
  const num = Number(ADR_MAIN.exec(added.path)?.[1])
  const faults: string[] = []
  const tag = `ADR-${String(num).padStart(2, '0')}`
  const row = (path: string, ok: (l: string) => boolean, what: string) => {
    const c = input.changes.find(x => x.path === path)
    const b = input.before(path), a = input.after(path)
    const line = c?.status === 'M' && b !== undefined && a !== undefined ? oneLineAdded(b, a) : undefined
    if (line === undefined || !ok(line)) faults.push(`${path} 要正好多一行${what}、别的一个字不动`)
  }
  row(INDEX_PATH, l => l.includes(`**${tag}**`), `（${tag} 的索引行，由 \`npm run adr -- --write\` 写）`)
  // 欠条快车道的白话目录另由 `oweCellFaults` 核：那里除了这一行，还许改别的记录「还欠什么」那一格
  if (!iouOnly) row(PLAIN_PATH, l => l.startsWith(`| ${tag} |`), `（${tag} 的白话那一行）`)
  if (iouOnly) {
    const text = input.after(added.path) ?? ''
    const bad = iouOnlyRecord(text)
    if (bad !== undefined) faults.push(`${added.path} 不是只装欠条的记录：「${bad.slice(0, 40)}」这一处不是开头那几栏、事实那一节的表或「不列：」，也不是一整块 ⚠️`)
  }
  return faults
}

/** 按声明的那一条快车道逐字核改动；交回不合的地方 */
export function shapeFaults(lane: Lane, input: LaneInput): string[] {
  const ch = input.changes
  if (ch.length === 0) return ['这条改动一个文件都没改（只看提交了的，工作区里没提交的不算：先提交）']
  const faults: string[] = []
  if (lane === '回访') {
    const c = ch[0]
    if (ch.length !== 1 || c.status !== 'M' || !LEDGER_MAIN.test(c.path)) {
      return [`回访只改回访台账 ADR-152 的主文件；这条改了：${ch.map(x => `${x.status} ${x.path}`).join('、')}`]
    }
    const add = appended(input.before(c.path) ?? '', input.after(c.path) ?? '')
    if (add === undefined) return [`${c.path} 不是只在末尾追加：改动前的全文要原样留在开头`]
    const heads = lines(add).filter(l => H2.test(l))
    const first = lines(add).find(l => l.trim() !== '') ?? ''
    if (heads.length !== 1 || !BLOCK_HEAD.test(first)) {
      faults.push(`${c.path} 追加的要正好一块：第一行是「## <日期> · 本跑 <提交>」，块里没有别的二级标题（这次追加了 ${heads.length} 个二级标题）`)
    }
    return faults
  }
  const adds = ch.filter(c => c.status === 'A' && ADR_MAIN.test(c.path))
  if (lane === '候选句') {
    if (adds.length !== 1 || ch.length !== 3) {
      return [`候选句只新开一条记录、索引与白话目录各加一行；这条改了：${ch.map(x => `${x.status} ${x.path}`).join('、')}`]
    }
    return newRecordFaults(input, adds[0], false)
  }
  // 欠条
  if (adds.length > 1) faults.push(`新开了 ${adds.length} 条记录；只装欠条的记录同一条改动里至多一条（流程：多条合在一条里）`)
  for (const c of ch) {
    if (adds.includes(c) || (adds.length === 1 && c.path === INDEX_PATH)) continue
    if (c.path === PLAIN_PATH && c.status === 'M') continue
    if (c.status !== 'M' || !ADR_MAIN.test(c.path)) { faults.push(`${c.status} ${c.path}：欠条快车道只许在记录主文件里插进 ⚠️ 块，或新开一条只装欠条的记录，连同白话目录里它们「还欠什么」那一格（拆过的记录关欠条要把块挪进历史文件、重钉指纹，走普通 PR）`); continue }
    const was = input.before(c.path) ?? ''
    const ins = inserted(was, input.after(c.path) ?? '')
    if (ins === undefined) { faults.push(`${c.path} 不是只在一处整行插进一段：改动前的每一行都要原样留着（不改既有内容）`); continue }
    // 没拆过的只许接在末尾（插在中间会挪动后面每一行的行号）；拆过的只许插在主文件里装开着的欠条的那一节
    if (input.before(historyOf(c.path)) === undefined) {
      if (!lines(was).slice(ins.at).every(l => l.trim() === '')) { faults.push(`${c.path} 没拆过，欠条只许接在末尾；这次插在了第 ${ins.at + 1} 行前面`); continue }
    } else if (!inOpenIouSection(was, ins.at)) {
      faults.push(`${c.path} 拆过，欠条只许插在主文件里装开着的欠条的那一节（那一节里已有「⚠️ 欠条「」起头的块）；这次插在了第 ${ins.at + 1} 行前面，那一节里没有开着的欠条`); continue
    }
    const add = ins.text
    const bad = paragraphs(add).find(p => !isWarning(p))
    if (bad !== undefined) faults.push(`${c.path} 加进去的「${lines(bad)[0].slice(0, 40)}」这一段不是一整块 ⚠️：欠条快车道只加 ⚠️ 块（块里不夹标题、表格、代码块）`)
  }
  if (adds.length === 1) faults.push(...newRecordFaults(input, adds[0], true))
  if (adds.length === 1 || ch.some(c => c.path === PLAIN_PATH && c.status === 'M')) {
    const numOf = (c: Change) => Number(ADR_MAIN.exec(c.path)?.[1])
    const touched = new Set(ch.filter(c => ADR_MAIN.test(c.path)).flatMap(c => [numOf(c), ...statusTargets(input.before(c.path) ?? '', input.after(c.path) ?? '')]))
    const bad = oweCellFaults(input.before(PLAIN_PATH) ?? '', input.after(PLAIN_PATH) ?? '', touched, adds.length === 1 ? numOf(adds[0]) : undefined)
    if (bad.length > 0) faults.push(`${PLAIN_PATH} 只许改这条改动动到的、或新加的状态行指到的记录「还欠什么」那一格（新开的记录多它那一行），别的格、别的行不动；不合的：${bad.map(l => `「${l.slice(0, 40)}」`).join('、')}`)
  }
  return faults
}

/** 判定：红不红，与要打的几行。红时第一行以「✗ 」起头 */
export function fastLane(input: LaneInput): { red: boolean; lines: string[] } {
  const lane = laneOf(input.branch, input.declared)
  const name = '快车道形状'
  if (lane !== undefined && typeof lane === 'object') {
    return input.trunk ? { red: false, lines: [`${name}（只报数）：主干上不拦；${lane.error}`] } : { red: true, lines: [`✗ ${name}：${lane.error}`] }
  }
  if (lane === undefined) {
    return { red: false, lines: [`${name}（只报数）：没声明走快车道（分支不是回访、候选句的，提交里也没有 \`${LANE_TRAILER}: ${IOU_VALUE}\`），不核`] }
  }
  const faults = shapeFaults(lane, input)
  if (faults.length === 0) return { red: false, lines: [`✓ ${name}：声明走「${lane}」，改了 ${input.changes.length} 个文件，形状对得上`] }
  if (input.trunk) return { red: false, lines: [`${name}（只报数）：主干上不拦；声明走「${lane}」，有 ${faults.length} 处不合`, ...faults.map(f => `  ${f}`)] }
  return {
    red: true,
    lines: [
      `✗ ${name}：声明走「${lane}」，有 ${faults.length} 处不合 —— 快车道不开草稿、不等评审，只许改那一点：`,
      ...faults.map(f => `  ${f}`),
      '  要么拆出去另开普通 PR（开草稿、经评审），要么去掉声明按普通 PR 走',
    ],
  }
}

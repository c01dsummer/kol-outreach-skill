#!/usr/bin/env tsx
/**
 * 两句话追问记录的一行，照答文件原样印出来（ADR-295）。
 *
 * `docs/两句话追问记录.md` 那张表（ADR-272）八格里六格是机械的：两格答照复核者、作者落下的那两份答文件原样抄
 * （只去掉每句前面的问话和破折号，两句用「；」连），「结果」只看「作者怎么接」里有没有以「改在」开头的那一句。
 * 以前一律手抄、手推，抄就缩、推就推错（ADR-295「触发它的事实」）。这里把拼法和推法写成纯函数，入口只读文件、印一行，
 * 给 `--append` 才追加到表末尾。人只写「作者怎么接」那两句。
 *
 * 用法：
 *   npm run -s two-questions-row -- --date 2026-12-30 --change '#630 第 1 轮' --who 'Claude 独立复核（Fable 5.2）' \
 *     --step 代码写完 --reviewer <复核者的答文件> --author <作者答文件> --reply '—' --reply '改在 #630 第 1 轮后' [--append]
 *   需求所有者自己问、没有复核者的那种行，不给 --reviewer，复核者答那一格印「—」。
 *
 * 认不准就拒绝、不猜：答文件只认一种写法（两行「问话 —— 答」，见 parseAnswers），别的写法一律拒绝；
 * 「作者怎么接」两句的写法要和答对得上（两边都没触到的那一句只能是「—」，有触到的那一句不能是「—」，
 * 不是「—」的要以「改在」或五档里的一档开头）。
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { marked, type Tokens } from 'marked'

export const LOG_FILE = 'docs/两句话追问记录.md'
export const QUESTIONS = ['我们还在原则上吗？', '这一条违反原则吗？'] as const
/** 没修的那一句照 `process/6-INTEGRATE.md`「五档路由」原样写档和去向；这里只认句首是不是其中一档 */
export const TIERS = ['本改动', '扩范围', '既有缺陷', '登记', '驳回'] as const
export const STEPS = ['设计稿', '代码写完'] as const

export interface Answers {
  /** 第一句问话之前写的东西，如「（读过回报后答）」；没有是空串 */
  lead: string
  /** 两句各自的答：那一行破折号后面的字，一个不动 */
  each: [string, string]
}

/**
 * 答文件只认一种写法（ADR-295 第二版，ADR-272 末尾那块更正）：
 *
 *   （读过回报后答）                ← 只有作者答、而且答之前读过另外两份时才有这一行；整行是一对全角括号
 *   我们还在原则上吗？ —— <答>
 *   这一条违反原则吗？ —— <答>
 *
 * 问话照原文（问号全角半角都认），「——」恰好两个、两边的空格或制表符可有可无，答以「触到：」开头，或以「没触到」开头、后面是行尾或 `NOT_TOUCHED_NEXT` 里那几个标点。
 * 最上面那一行只许出现在作者答里（复核者那一份有就拒绝）。空行不算一行；每行两头的空白（含 Windows 换行留下的回车、文件头的字节序记号）去掉。
 * 别的写法（标题、编号、加粗、问话后面加括号写对着哪一处、问话和答分两行、答分几行）一律拒绝：命令不替人认哪些字是排版，
 * 也就不删任何字 —— 表里那一格就是这一行破折号后面的字。
 */
/** 「没触到」后面可以跟的标点：全角句号、分号、冒号、逗号，半角冒号、逗号 */
export const NOT_TOUCHED_NEXT = '。；：:，,'
const ANSWER = new RegExp(`^(没触到([${NOT_TOUCHED_NEXT}].*)?|触到：.+)$`)
const LEAD = /^（[^（）]*）$/

export function parseAnswers(text: string, who: string, role: 'reviewer' | 'author'): Answers {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l !== '')
  const fail = (why: string): never => { throw new Error(`${who}：${why}（答文件要写成两行「问话 —— 答」，见 ADR-272 末尾那块更正）`) }
  let lead = ''
  if (lines.length === 3 && LEAD.test(lines[0])) {
    if (role === 'reviewer') fail(`复核者的答里不写最上面那一行「（…）」，那一行只给作者标「读过回报后答」：${lines[0]}`)
    lead = lines.shift()!
  }
  if (lines.length !== 2) fail(`除空行${lead === '' ? '和最上面那一行「（…）」' : ''}外要恰好两行，实际 ${lines.length} 行`)
  const each = QUESTIONS.map((q, i) => {
    const line = lines[i]
    const form = [q, q.replace('？', '?')].find(f => line.startsWith(f))
    if (form === undefined) return fail(`第 ${i + 1} 行要以「${q}」开头：${line}`)
    const m = /^[ \t]*——[ \t]*(.*)$/.exec(line.slice(form.length))
    if (m === null) return fail(`「${q}」后面要紧跟「——」：${line}`)
    if (!ANSWER.test(m[1])) return fail(`「${q}」的答要以「触到：」开头，或以「没触到」开头、后面是行尾或这几个标点之一（${NOT_TOUCHED_NEXT}）：${m[1]}`)
    return m[1]
  }) as [string, string]
  return { lead, each }
}

const touched = (answer: string): boolean => !answer.startsWith('没触到')

/** 「结果」那一格：只认「作者怎么接」各句句首（ADR-272 第二节栏目表） */
export function resultOf(replies: readonly string[], sides: readonly Answers[]): '改了' | '没改' | '没触到' {
  if (replies.some(r => r.startsWith('改在'))) return '改了'
  if (sides.some(s => s.each.some(touched))) return '没改'
  return '没触到'
}

export interface RowInput {
  date: string
  change: string
  who: string
  step: string
  /** 需求所有者自己问、没有复核者时不给 */
  reviewer?: Answers
  author: Answers
  replies: readonly string[]
}

/**
 * 表里一格：竖线转成反斜杠加竖线（页面上仍是竖线，表不断）。换行、回车与几种会被当成断行的字符一律拒绝。
 * 本来就写着反斜杠紧跟竖线的也拒绝：转写后成了两个反斜杠加竖线，两个反斜杠自己配成一对，竖线又成了分格的线，
 * 放在反引号里时 Markdown 没有一种写法能既不断表又原样显示它，命令又不认哪些字在反引号里，所以不猜一种转法，请写的人换个说法。
 */
const escapePipes = (s: string): string => s.replaceAll('|', '\\|')
const cell = (s: string, name: string): string => {
  if (/[\r\n\u0085\u2028\u2029]/.test(s)) throw new Error(`${name}不止一行（带换行、回车或断行符）`)
  if (s.includes('\\|')) throw new Error(`${name}里有反斜杠紧跟竖线，印进表会把这一格拆开；换个说法（比如用字写「反斜杠加竖线」）再印`)
  return escapePipes(s)
}

export function formatRow(input: RowInput): string {
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.date)
  if (ymd === null) throw new Error(`日期要写成年-月-日：${input.date}`)
  const day = new Date(Date.UTC(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3])))
  if (day.toISOString().slice(0, 10) !== input.date) throw new Error(`日期不是日历上有的那一天：${input.date}`)
  if (!(STEPS as readonly string[]).includes(input.step)) throw new Error(`问在哪一步只能是「设计稿」或「代码写完」：${input.step}`)
  for (const [v, name] of [[input.change, '改动'], [input.who, '谁问']] as const) {
    if (v.trim() === '') throw new Error(`${name}是空的`)
    if (v !== v.trim()) throw new Error(`${name}两头有空白，核「已经记过」时会对不上`)
  }
  if (input.replies.length !== 2) throw new Error(`作者怎么接要恰好两句（每句问话一句），实际 ${input.replies.length} 句`)
  const sides = input.reviewer === undefined ? [input.author] : [input.reviewer, input.author]
  input.replies.forEach((r, i) => {
    if (r !== r.trim()) throw new Error(`第 ${i + 1} 句作者怎么接两头有空白，追加时会和表里的写法对不上：「${r}」`)
    if (r.includes('；')) throw new Error(`第 ${i + 1} 句作者怎么接里有「；」，这一格按「；」分句，读起来会多出一句：${r}`)
    const any = sides.some(s => touched(s.each[i]))
    if (!any && r !== '—') throw new Error(`第 ${i + 1} 句两边都没触到，作者怎么接只能写「—」：${r}`)
    if (any && r === '—') throw new Error(`第 ${i + 1} 句有触到，作者怎么接不能写「—」`)
    if (any && !r.startsWith('改在') && !TIERS.some(t => r.startsWith(t))) {
      throw new Error(`第 ${i + 1} 句作者怎么接要以「改在」或五档里的一档（${TIERS.join('、')}）开头：${r}`)
    }
  })
  const joined = (a: Answers) => a.lead + a.each.join('；')
  const cells = [
    input.date, input.change, input.who, input.step,
    input.reviewer === undefined ? '—' : joined(input.reviewer),
    joined(input.author), input.replies.join('；'), resultOf(input.replies, sides),
  ]
  return `| ${cells.map((c, i) => cell(c, `第 ${i + 1} 格`)).join(' | ')} |`
}

/**
 * 追加前核表文件（改设计后，见 ADR-295）：整份文件交给 Markdown 解析器（GitHub 风格表格）读一次，
 * 「是不是表里的行」「表到哪结束」「改动那一格写的什么」都从这一次解析结果里答，不另写切分规则。
 * 解析器会把格数不够的行补成空格、把紧跟着表的一行字也收成一行，所以再加一条：表里每一行都要和
 * 「照解析出的各格拼回去（竖线照本命令的写法转回 `\|`）」逐字相同 —— 本命令印的行总是这个样子，格数不对、行首少空格、混进说明的都对不上。
 */
export function checkAppend(table: string, row: string): void {
  if (!table.endsWith('\n')) throw new Error(`${LOG_FILE} 末尾没有换行，先补上再追加`)
  const canon = (cells: Tokens.TableCell[]) => `| ${cells.map(c => escapePipes(c.text)).join(' | ')} |`
  // 整份只装一张表（ADR-272 第二节）：除空白外恰好一张表；表头与每一行都照拼回去的样子写
  const only = (text: string): Tokens.Table | undefined => {
    const blocks = marked.lexer(text).filter(t => t.type !== 'space')
    if (blocks.length !== 1 || blocks[0]!.type !== 'table') return undefined
    const t = blocks[0] as Tokens.Table, lines = t.raw.replace(/\n+$/, '').split('\n')
    return [t.header, ...t.rows].every((cells, i) => canon(cells) === lines[i === 0 ? 0 : i + 1]) ? t : undefined
  }
  const before = only(table)
  if (!before) throw new Error(`${LOG_FILE} 不是只装一张照规矩写的表（表前表后另有一段、空了一行又接着写、有一行格数或写法不对之类），追加的那一行会落在表外`)
  // 接上这一行再读一次：仍是同一张表、恰好多了这一行
  const after = only(table + row + '\n')
  if (!after || after.rows.length !== before.rows.length + 1) throw new Error(`${LOG_FILE} 接上这一行后不再是原来那张表多一行（表末尾多了空行、格数和表头不一样之类）`)
  // 查重：解析出来的每一行「改动」那一格（第 2 格）
  const mine = after.rows.at(-1)![1]!.text
  if (before.rows.some(r => r[1]!.text === mine)) throw new Error(`${LOG_FILE} 里已经有「${mine}」那一行`)
}

/** 命令行参数：--reply 可给多次，别的各给一次 */
export function parseArgs(argv: readonly string[]): { opts: Map<string, string>, replies: string[], append: boolean } {
  const opts = new Map<string, string>(), replies: string[] = []
  let append = false
  const known = ['--date', '--change', '--who', '--step', '--reviewer', '--author']
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--append') { append = true; continue }
    if (k !== '--reply' && !known.includes(k)) throw new Error(`不认得的参数：${k}`)
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new Error(`${k} 后面没给值`)
    i++
    if (k === '--reply') { replies.push(v); continue }
    if (opts.has(k)) throw new Error(`${k} 给了不止一次`)
    opts.set(k, v)
  }
  for (const k of known.filter(k => k !== '--reviewer')) if (!opts.has(k)) throw new Error(`少了 ${k}`)
  return { opts, replies, append }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { opts, replies, append } = parseArgs(process.argv.slice(2))
    const read = (k: string, who: string) => parseAnswers(readFileSync(opts.get(k)!, 'utf8'), who, k === '--reviewer' ? 'reviewer' : 'author')
    const row = formatRow({
      date: opts.get('--date')!, change: opts.get('--change')!, who: opts.get('--who')!, step: opts.get('--step')!,
      reviewer: opts.has('--reviewer') ? read('--reviewer', '复核者的答') : undefined,
      author: read('--author', '作者答'), replies,
    })
    if (append) {
      checkAppend(readFileSync(LOG_FILE, 'utf8'), row)
      appendFileSync(LOG_FILE, row + '\n')
    }
    console.log(row)
  } catch (e) {
    console.error(`✗ ${(e as Error).message}`)
    process.exit(1)
  }
}

/**
 * 两句话追问记录的一行，照答文件原样印出来（ADR-295）。
 *
 * `docs/两句话追问记录.md` 那张表（ADR-272）八格里六格是机械的：两格答照复核者、作者落下的那两份答文件原样抄
 * （只去掉每句前面的问话标签和加粗记号，两句用「；」连），「结果」只看「作者怎么接」里有没有以「改在」开头的那一句。
 * 以前一律手抄、手推，抄就缩、推就推错（ADR-295「触发它的事实」）。这里把拼法和推法写成纯函数，入口只读文件、印一行，
 * 给 `--append` 才追加到表末尾。人只写「作者怎么接」那两句。
 *
 * 用法：
 *   npm run -s two-questions-row -- --date 2026-12-30 --change '#630 第 1 轮' --who 'Claude 独立复核（Fable 5.2）' \
 *     --step 代码写完 --reviewer <复核者的答文件> --author <作者答文件> --reply '—' --reply '改在 #630 第 1 轮后' [--append]
 *   需求所有者自己问、没有复核者的那种行，不给 --reviewer，复核者答那一格印「—」。
 *
 * 认不准就拒绝、不猜：答文件里两句问话各要恰好出现一次、先后对、后面跟「——」或换行；一句的答不止一行拒绝；
 * 「作者怎么接」两句的写法要和答对得上（两边都没触到的那一句只能是「—」，有触到的那一句不能是「—」，
 * 不是「—」的要以「改在」或五档里的一档开头）。
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const LOG_FILE = 'docs/两句话追问记录.md'
export const QUESTIONS = ['我们还在原则上吗？', '这一条违反原则吗？'] as const
/** 没修的那一句照 `process/6-INTEGRATE.md`「五档路由」原样写档和去向；这里只认句首是不是其中一档 */
export const TIERS = ['本改动', '扩范围', '既有缺陷', '登记', '驳回'] as const
export const STEPS = ['设计稿', '代码写完'] as const

export interface Answers {
  /** 第一句问话之前写的东西，如「（读过回报后答）」；没有是空串 */
  lead: string
  /** 两句各自的答，已去掉问话标签与加粗记号 */
  each: [string, string]
}

/** 问话两种写法都认：全角问号与半角问号（ADR-272「问号全角半角不论」） */
const questionAt = (text: string, q: string, from: number): number[] => {
  const hits: number[] = []
  for (const form of [q, q.replace('？', '?')]) {
    let i = text.indexOf(form, from)
    while (i !== -1) { hits.push(i); i = text.indexOf(form, i + 1) }
  }
  return hits.sort((a, b) => a - b)
}

/** 编号列表的记号，如问话前面的「1. 」「2、」：是排版，不是答的一部分 */
const LIST_MARK = /(^|\n)[ \t]*\d+[.、][ \t]*$/

/**
 * 一份答文件拆成两句的答。who 只用在报错里。
 *
 * 认三种落法（仓库里的答文件都是这几种）：「问话 —— 答」同一行；「问话（对着哪一处）—— 答」；问话单占一行（常加粗）、答在下一行。
 * 问话前面的编号记号与 Markdown 标题行去掉；第一句问话前面剩下的字（如「（读过回报后答）」）照原样放在这一格开头。
 */
export function parseAnswers(text: string, who: string): Answers {
  const clean = text.replace(/\r\n/g, '\n').replaceAll('**', '')
  const at = QUESTIONS.map(q => questionAt(clean, q, 0))
  QUESTIONS.forEach((q, i) => {
    if (at[i].length !== 1) throw new Error(`${who}：「${q}」要恰好出现一次，实际 ${at[i].length} 次`)
  })
  const [a, b] = [at[0][0], at[1][0]]
  if (a > b) throw new Error(`${who}：两句问话先后反了`)
  const body = (start: number, end: number, q: string): string => {
    const piece = clean.slice(start + q.length, end).replace(LIST_MARK, '')
    // 问话后面只许跟括号里写的「对着哪一处」，再是「——」或换行
    const m = /^[ \t]*([（(][^\n]*[）)])?[ \t]*(——|\n)/.exec(piece)
    if (m === null) throw new Error(`${who}：「${q}」后面既没有「——」也没换行，分不出哪里是答`)
    const answer = piece.slice(m[0].length).trim()
    if (answer === '') throw new Error(`${who}：「${q}」的答是空的`)
    if (answer.includes('\n')) throw new Error(`${who}：「${q}」的答不止一行，表里一格装不下，先把答文件改成一行`)
    return answer
  }
  const lead = clean.slice(0, a).replace(LIST_MARK, '').split('\n').filter(l => !/^\s*#/.test(l)).join('\n').trim()
  if (lead.includes('\n')) throw new Error(`${who}：第一句问话前面的字不止一行`)
  return { lead, each: [body(a, b, QUESTIONS[0]), body(b, clean.length, QUESTIONS[1])] }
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

/** 表里一格不许带竖线以外的结构字符：竖线转成 `\|`（渲染出来仍是竖线），换行一律拒绝 */
const cell = (s: string, name: string): string => {
  if (s.includes('\n')) throw new Error(`${name}不止一行`)
  return s.replaceAll('|', '\\|')
}

export function formatRow(input: RowInput): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new Error(`日期要写成年-月-日：${input.date}`)
  if (!(STEPS as readonly string[]).includes(input.step)) throw new Error(`问在哪一步只能是「设计稿」或「代码写完」：${input.step}`)
  for (const [v, name] of [[input.change, '改动'], [input.who, '谁问']] as const) if (v.trim() === '') throw new Error(`${name}是空的`)
  if (input.replies.length !== 2) throw new Error(`作者怎么接要恰好两句（每句问话一句），实际 ${input.replies.length} 句`)
  const sides = input.reviewer === undefined ? [input.author] : [input.reviewer, input.author]
  input.replies.forEach((r, i) => {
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
    if (v === undefined) throw new Error(`${k} 后面没给值`)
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
    const read = (k: string, who: string) => parseAnswers(readFileSync(opts.get(k)!, 'utf8'), who)
    const row = formatRow({
      date: opts.get('--date')!, change: opts.get('--change')!, who: opts.get('--who')!, step: opts.get('--step')!,
      reviewer: opts.has('--reviewer') ? read('--reviewer', '复核者的答') : undefined,
      author: read('--author', '作者答'), replies,
    })
    if (append) {
      const old = readFileSync(LOG_FILE, 'utf8')
      if (!old.endsWith('\n')) throw new Error(`${LOG_FILE} 末尾没有换行，先补上再追加`)
      appendFileSync(LOG_FILE, row + '\n')
    }
    console.log(row)
  } catch (e) {
    console.error(`✗ ${(e as Error).message}`)
    process.exit(1)
  }
}

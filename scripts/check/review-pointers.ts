/**
 * 给评审者的开工须知（`REVIEW.md`）里点名的东西都还在（ADR-271，还 ADR-83「`REVIEW.md` 里的指针没有任何东西核」）。
 *
 * `REVIEW.md` 只做转发：它的每一句都指向别处。被指的那份改了名、那一节删了，这里就指空了，而读的人不会知道。
 * 这道检查把它点名的东西逐个对到树上，认法只有下面几种写死的写法，不从散文里猜哪句话「像」指针：
 *
 * - 反引号里的每一段都是仓库里的路径：以 `/` 结尾的要是目录，别的要是文件。命令和参数不是路径，
 *   一律列在 `NOT_PATHS` 里；反引号里写了不在这张表、树上又没有的东西，就红 —— 不在表里的不悄悄跳过。
 * - 正文里的每个 `ADR-<编号>` 都要有那份决策记录（`docs/adr/` 下的主文件）。
 * - 指一节：书名号紧跟在反引号里的文件名后面（`文件`「标题开头」），那份文件里要正好有一个标题以这几个字开头；
 *   整段只有一段加粗的小标题也算标题。书名号后面再跟「第 N、M 条」的，那一节下面的编号列表里要有这几条。
 * - 指一条：反引号里的文件名后面跟「第 N 条」，那份文件里要正好有一个标题以「N.」开头。
 * - 不紧跟文件名的书名号是引的话，不是指针，一律列在 `NOT_SECTIONS` 里；不在表里的就红 ——
 *   指一节却没照上面那样写的，这样才拦得下来，不会悄悄不核。
 *
 * 哪段是反引号、哪行是标题、哪几条是编号列表，交给 Markdown 解析器 `marked`（GFM）定，与 `adr-plain-index.ts` 同一个做法：
 * 读的人在页面上看到的是什么，检查核的就是什么。围栏代码块与 HTML 注释里的不算（解析器不把它们当正文）。
 *
 * 拦不住的：决策记录里的某一节（如「ADR-99 第一节」）只核编号、不核那一节；被指的那一节内容改了意思而标题没改，
 * 这里看不出来。这些仍靠评审读。
 */
import { marked, type Token, type Tokens } from 'marked'

/** 被核的文件 */
export const REVIEW_FILE = 'REVIEW.md'

/** 反引号里不是路径的几段：命令与参数。加一段命令就在这里加一行 */
export const NOT_PATHS: readonly string[] = ['-c core.quotePath=false', 'git ls-files', 'git log', 'npm run adr', 'npm run check', 'test', 'mutate']

/** 不紧跟文件名的书名号：引的话，不指哪一节。加一句引的话就在这里加一行 */
export const NOT_SECTIONS: readonly string[] = ['通用最佳实践', '换个项目还成立吗', '我不知道']

/** 核的时候要问树的三样：路径是文件、目录还是不在；读一份文件（读不到交 `undefined`）；有哪些决策记录编号 */
export interface ReviewTree {
  kind(path: string): 'file' | 'dir' | undefined
  read(path: string): string | undefined
  adrNums: ReadonlySet<number>
}

/** 紧跟在反引号后面的那段字：书名号里的标题开头，可再跟「第 N、M 条」；或者只有「第 N 条」 */
const SECTION_AFTER = /^「([^」]+)」(?:\s*第\s*(\d+(?:\s*、\s*\d+)*)\s*条)?/
const ITEM_AFTER = /^\s*第\s*(\d+)\s*条/
const QUOTE = /「([^」]+)」/g
const ADR = /ADR-(\d+)/g

/** 一串行内记号在页面上显示的字：套着的记号（加粗、链接）只算里面的字，反引号里的照字算 */
const plain = (tokens: readonly Token[]): string =>
  tokens.map(t => 'tokens' in t && Array.isArray(t.tokens) ? plain(t.tokens as Token[]) : t.type === 'codespan' ? (t as Tokens.Codespan).text : t.raw).join('')

/** 一个记号下面直接挂着的几串子记号（正文、列表各项、表头与表格每一格） */
function childRuns(t: Token): Token[][] {
  if (t.type === 'code' || t.type === 'html') return []
  const runs: Token[][] = []
  if ('tokens' in t && Array.isArray(t.tokens)) runs.push(t.tokens as Token[])
  if (t.type === 'list') for (const item of (t as Tokens.List).items) runs.push(item.tokens)
  if (t.type === 'table') {
    const table = t as Tokens.Table
    for (const cell of [...table.header, ...table.rows.flat()]) runs.push(cell.tokens)
  }
  return runs
}

/** 全文里每一串同级的记号（顶层那一串也算），深度优先 */
function allRuns(top: Token[]): Token[][] {
  const out: Token[][] = []
  const visit = (run: Token[]): void => { out.push(run); for (const t of run) for (const r of childRuns(t)) visit(r) }
  visit(top)
  return out
}

/** 一份文件里的标题：真标题（带层级，用来划一节的范围）与整段只有一段加粗的小标题（没有层级） */
interface Heading { text: string; depth?: number; index: number }
function headingsOf(top: Token[]): Heading[] {
  const out: Heading[] = []
  top.forEach((t, index) => {
    if (t.type === 'heading') out.push({ text: plain((t as Tokens.Heading).tokens).trim(), depth: (t as Tokens.Heading).depth, index })
    else if (t.type === 'paragraph') {
      const inner = (t as Tokens.Paragraph).tokens
      if (inner.length === 1 && inner[0].type === 'strong') out.push({ text: plain(inner).trim(), index })
    }
  })
  return out
}

/** 一节（从标题起、到下一个同级或更高的标题为止）里编号列表的各条编号 */
function itemNumbers(top: Token[], h: Heading): Set<number> {
  const nums = new Set<number>()
  for (let i = h.index + 1; i < top.length; i++) {
    const t = top[i]
    if (t.type === 'heading' && (t as Tokens.Heading).depth <= h.depth!) break
    if (t.type === 'list' && (t as Tokens.List).ordered) {
      const list = t as Tokens.List
      const start = typeof list.start === 'number' ? list.start : 1
      list.items.forEach((_, k) => nums.add(start + k))
    }
  }
  return nums
}

/**
 * 核 `REVIEW.md`：`text` 是它的全文（读不到交 `undefined`），`tree` 回答树上的事。
 * 返回每一处问题一句话；点名的都在时返回空数组。
 */
export function reviewPointerFaults(text: string | undefined, tree: ReviewTree): string[] {
  if (text === undefined) return [`${REVIEW_FILE} 读不到：它点名的文件、记录与小节无从核起（ADR-271）`]
  const faults: string[] = []
  const lexed = new Map<string, Token[] | undefined>()
  const lex = (path: string): Token[] | undefined => {
    if (!lexed.has(path)) { const t = tree.read(path); lexed.set(path, t === undefined ? undefined : marked.lexer(t, { gfm: true })) }
    return lexed.get(path)
  }
  /** 在 `path` 里找正好一个以 `start` 开头的标题；找不到或不止一个时记一处问题 */
  const oneHeading = (path: string, start: string, what: string): { top: Token[], h: Heading } | undefined => {
    const top = lex(path)
    if (top === undefined) { faults.push(`${REVIEW_FILE} 指 \`${path}\` 的${what}，那份文件读不到`); return undefined }
    const hits = headingsOf(top).filter(h => h.text.startsWith(start))
    if (hits.length === 1) return { top, h: hits[0] }
    faults.push(hits.length === 0
      ? `${REVIEW_FILE} 指 \`${path}\` 的${what}，那份文件里没有以「${start}」开头的标题 —— 那一节改了名或删了，这里要跟着改`
      : `${REVIEW_FILE} 指 \`${path}\` 的${what}，那份文件里以「${start}」开头的标题有 ${hits.length} 个，指不准是哪一个 —— 多写几个字`)
    return undefined
  }

  for (const run of allRuns(marked.lexer(text, { gfm: true }))) {
    /** 这一串里紧跟反引号、开头的书名号当作指一节核过了的那几个文字记号 */
    const used = new Set<Token>()
    run.forEach((t, i) => {
      if (t.type !== 'codespan') return
      const path = (t as Tokens.Codespan).text
      if (NOT_PATHS.includes(path)) return
      // 紧跟的书名号先认下来：文件不在时只报文件那一处，不再把书名号另报成「没紧跟」
      const next = run[i + 1]
      const section = next?.type === 'text' ? SECTION_AFTER.exec(next.raw) : null
      if (section) used.add(next)
      if (path.startsWith('/') || path.split('/').includes('..')) { faults.push(`${REVIEW_FILE} 里的 \`${path}\` 不是仓库里的相对路径（命令或参数要加进 NOT_PATHS）`); return }
      const want = path.endsWith('/') ? 'dir' : 'file'
      const got = tree.kind(path.endsWith('/') ? path.slice(0, -1) : path)
      if (got !== want) {
        faults.push(`${REVIEW_FILE} 点名的 \`${path}\` ${got === undefined ? '不在' : want === 'dir' ? '不是目录' : '不是文件'}` +
          ' —— 改了名或删了，这里要跟着改；它若是命令或参数，加进 NOT_PATHS')
        return
      }
      if (next?.type !== 'text') return
      if (section) {
        if (want !== 'file') { faults.push(`${REVIEW_FILE} 里的 \`${path}\`「${section[1]}」：书名号紧跟的是目录，指不了哪一节 —— 指一节要紧跟文件名`); return }
        const found = oneHeading(path, section[1], `「${section[1]}」那一节`)
        if (found === undefined || section[2] === undefined) return
        if (found.h.depth === undefined) { faults.push(`${REVIEW_FILE} 指 \`${path}\`「${section[1]}」下的第 ${section[2]} 条，可那是一行加粗的小标题，划不出一节的范围 —— 指它下面的条目要指真标题`); return }
        const have = itemNumbers(found.top, found.h)
        for (const n of section[2].split('、').map(s => Number(s.trim()))) {
          if (!have.has(n)) faults.push(`${REVIEW_FILE} 指 \`${path}\`「${section[1]}」第 ${n} 条，那一节的编号列表里没有第 ${n} 条`)
        }
        return
      }
      const item = ITEM_AFTER.exec(next.raw)
      if (item && want === 'file') oneHeading(path, `${item[1]}.`, `第 ${item[1]} 条`)
    })
    for (const t of run) {
      if (t.type !== 'text' && t.type !== 'escape') continue
      // 列表项里那种套着行内记号的文字块：它的原文含着反引号，里面的字由下一层那一串核，这里再核就重了
      if ('tokens' in t && Array.isArray(t.tokens) && t.tokens.length > 0) continue
      for (const m of t.raw.matchAll(ADR)) {
        if (!tree.adrNums.has(Number(m[1]))) faults.push(`${REVIEW_FILE} 点名的 ADR-${m[1]} 在 docs/adr/ 下没有这份决策记录`)
      }
      for (const m of t.raw.matchAll(QUOTE)) {
        // 紧跟反引号、当作指一节核过的那个书名号（这段字的开头）不再算引的话
        if (m.index === 0 && used.has(t)) continue
        if (!NOT_SECTIONS.includes(m[1])) {
          faults.push(`${REVIEW_FILE} 里的「${m[1]}」没紧跟在反引号里的文件名后面，核不了它指哪一节 —— 指一节就写成反引号里的文件名紧跟书名号；它若只是引一句话，加进 NOT_SECTIONS`)
        }
      }
    }
  }
  return faults
}


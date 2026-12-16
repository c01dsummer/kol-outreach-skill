/**
 * 给评审者的开工须知（`REVIEW.md`）里点名的东西都还在（ADR-271，还 ADR-83「`REVIEW.md` 里的指针没有任何东西核」）。
 *
 * `REVIEW.md` 只做转发：它的每一句都指向别处。被指的那份改了名、那一节删了，这里就指空了，而读的人不会知道。
 * 这道检查把它点名的东西逐个对到树上，认法只有下面几种写死的写法，不从散文里猜哪句话「像」指针：
 *
 * - 反引号里的每一段都是仓库里的路径：以 `/` 结尾的要是目录，别的要是文件。命令和参数不是路径，
 *   一律列在 `NOT_PATHS` 里；反引号里写了不在这张表、树上又没有的东西，就红。
 * - 正文里的每个 `ADR-<编号>` 都要有那份决策记录（`docs/adr/` 下的主文件）。
 * - 指一节：书名号紧跟在反引号里的文件名后面（`文件`「标题开头」），那份文件里要正好有一个标题以这几个字开头；
 *   整段只有一段加粗的小标题也算标题。书名号后面再跟「第 N 条」「第 N、M 条」的，那一节下面的编号列表里要有这几条。
 * - 指一条：反引号里的文件名后面跟「第 N 条」或「第 N、M 条」，那份文件里每个编号都要正好有一个标题以「N.」开头。
 *
 * 认不得的一律红、不悄悄跳过（独立评审第一轮实跑出几种「写法稍一变就不核」的，改成这样）：
 * - 不紧跟文件名的书名号，只许是 `NOT_SECTIONS` 里列着的引的话；
 * - 没被上面两种写法用掉的「第…条」「第…节」；
 * - 链接、图片、HTML（注释除外）、代码块、引用式链接的定义：这些里的路径与编号这里不核，干脆不许写。
 *
 * 一段话先拼成页面上看得见的一串字再认（加粗、斜体里的字照样拼进去，反引号那一段占一个占位字），
 * 所以书名号里夹着加粗、「第几条」隔在加粗外面，都还是同一串字。哪段是反引号、哪行是标题、
 * 哪几条是编号列表，交给 Markdown 解析器 `marked`（GFM）定，与 `adr-plain-index.ts` 同一个做法。
 *
 * 拦不住的：被指的那一节内容改了意思而标题没改；路径在不在问的是磁盘，不是 git 索引（没提交的文件本地算在）。
 * 这些仍靠评审读，见 ADR-271「拦不住的」。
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

/** 反引号那一段在拼好的一串字里占的位子（私用区的一个字，正文里不会有） */
const SPAN = ''
/** 紧跟在反引号后面：书名号里的标题开头，可再跟「第 N、M 条」 */
const SECTION_AFTER = /^「([^」]+)」(?:\s*第\s*(\d+(?:\s*、\s*\d+)*)\s*条)?/
/** 紧跟在反引号后面：只有「第 N 条」或「第 N、M 条」 */
const ITEM_AFTER = /^\s*第\s*(\d+(?:\s*、\s*\d+)*)\s*条/
const QUOTE = /「([^」]*)」/g
const ORDINAL = /第[^第条节\n]{0,12}?[条节]/g
const ADR = /ADR-(\d+)/g
const numbers = (s: string): number[] => s.split('、').map(n => Number(n.trim()))
const isComment = (raw: string): boolean => /^<!--[\s\S]*-->$/.test(raw.trim())

/** 一段话在页面上看得见的一串字，与其中每段反引号的原文；认不得的行内写法记进 `bad` */
interface Flat { text: string; spans: string[]; bad: string[] }
function flatten(tokens: readonly Token[], out: Flat = { text: '', spans: [], bad: [] }): Flat {
  for (const t of tokens) {
    if (t.type === 'codespan') { out.spans.push((t as Tokens.Codespan).text); out.text += SPAN }
    else if (t.type === 'text') out.text += t.raw
    else if (t.type === 'escape') out.text += t.raw.slice(1)
    else if (t.type === 'strong' || t.type === 'em' || t.type === 'del') flatten((t as Tokens.Strong).tokens, out)
    else if (t.type === 'br') out.text += '\n'
    else if (t.type === 'html' && isComment(t.raw)) continue
    else out.bad.push(`${t.type}：${JSON.stringify(t.raw.slice(0, 40))}`)
  }
  return out
}

/** 一串块里每一段要核的话（段落、标题、表格每一格、列表每一项），认不得的块记进 `bad` */
function paragraphs(blocks: readonly Token[], bad: string[]): Flat[] {
  const out: Flat[] = []
  for (const t of blocks) {
    if (t.type === 'space' || t.type === 'hr') continue
    if (t.type === 'html' && isComment(t.raw)) continue
    if (t.type === 'paragraph' || t.type === 'heading' || t.type === 'text') out.push(flatten('tokens' in t && Array.isArray(t.tokens) ? t.tokens as Token[] : [t]))
    else if (t.type === 'blockquote') out.push(...paragraphs((t as Tokens.Blockquote).tokens, bad))
    else if (t.type === 'list') for (const item of (t as Tokens.List).items) out.push(...paragraphs(item.tokens, bad))
    else if (t.type === 'table') {
      const table = t as Tokens.Table
      for (const cell of [...table.header, ...table.rows.flat()]) out.push(flatten(cell.tokens))
    } else bad.push(`${t.type}：${JSON.stringify(t.raw.slice(0, 40))}`)
  }
  return out
}

/** 一串行内记号在页面上显示的字：套着的记号（加粗、链接）只算里面的字，反引号里的照字算 */
const plain = (tokens: readonly Token[]): string =>
  tokens.map(t => 'tokens' in t && Array.isArray(t.tokens) ? plain(t.tokens as Token[]) : t.type === 'codespan' ? (t as Tokens.Codespan).text : t.raw).join('')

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
  /** 在 `path` 里找正好一个文字合 `match` 的标题；找不到或不止一个时记一处问题 */
  const oneHeading = (path: string, match: (h: string) => boolean, what: string, like: string): { top: Token[], h: Heading } | undefined => {
    const top = lex(path)
    if (top === undefined) { faults.push(`${REVIEW_FILE} 指 \`${path}\` 的${what}，那份文件读不到`); return undefined }
    const hits = headingsOf(top).filter(h => match(h.text))
    if (hits.length === 1) return { top, h: hits[0] }
    faults.push(hits.length === 0
      ? `${REVIEW_FILE} 指 \`${path}\` 的${what}，那份文件里没有${like}的标题 —— 那一节改了名或删了，这里要跟着改`
      : `${REVIEW_FILE} 指 \`${path}\` 的${what}，那份文件里${like}的标题有 ${hits.length} 个，指不准是哪一个 —— 多写几个字`)
    return undefined
  }
  const unreadable = (b: string): string => `${REVIEW_FILE} 里有这里核不了的写法（${b}）—— 链接、图片、HTML、代码块里的路径与编号不核，改写成反引号里的路径`

  const bad: string[] = []
  const flats = paragraphs(marked.lexer(text, { gfm: true }), bad)
  faults.push(...bad.map(unreadable))
  for (const flat of flats) {
    faults.push(...flat.bad.map(unreadable))
    /** 被指一节、指一条的写法用掉了的字：[起, 止) */
    const used: [number, number][] = []
    let at = -1
    for (const path of flat.spans) {
      at = flat.text.indexOf(SPAN, at + 1)
      const after = flat.text.slice(at + 1)
      const section = SECTION_AFTER.exec(after)
      const item = section ? null : ITEM_AFTER.exec(after)
      const hit = section ?? item
      // 紧跟的写法先认下来：文件不在时只报文件那一处，不再把书名号、第几条另报成「没紧跟」
      if (hit) used.push([at + 1, at + 1 + hit[0].length])
      if (NOT_PATHS.includes(path)) continue
      if (path.startsWith('/') || path.split('/').includes('..')) { faults.push(`${REVIEW_FILE} 里的 \`${path}\` 不是仓库里的相对路径（命令或参数要加进 NOT_PATHS）`); continue }
      const want = path.endsWith('/') ? 'dir' : 'file'
      const got = tree.kind(path.endsWith('/') ? path.slice(0, -1) : path)
      if (got !== want) {
        faults.push(`${REVIEW_FILE} 点名的 \`${path}\` ${got === undefined ? '不在' : want === 'dir' ? '不是目录' : '不是文件'}` +
          ' —— 改了名或删了，这里要跟着改；它若是命令或参数，加进 NOT_PATHS')
        continue
      }
      if (hit && want !== 'file') { faults.push(`${REVIEW_FILE} 里的 \`${path}\`${hit[0].trim()}：紧跟的是目录，指不了哪一节、哪一条 —— 要紧跟文件名`); continue }
      if (section) {
        const found = oneHeading(path, h => h.startsWith(section[1]), `「${section[1]}」那一节`, `以「${section[1]}」开头`)
        if (found === undefined || section[2] === undefined) continue
        if (found.h.depth === undefined) { faults.push(`${REVIEW_FILE} 指 \`${path}\`「${section[1]}」下的第 ${section[2]} 条，可那是一行加粗的小标题，划不出一节的范围 —— 指它下面的条目要指真标题`); continue }
        const have = itemNumbers(found.top, found.h)
        for (const n of numbers(section[2])) {
          if (!have.has(n)) faults.push(`${REVIEW_FILE} 指 \`${path}\`「${section[1]}」第 ${n} 条，那一节的编号列表里没有第 ${n} 条`)
        }
      } else if (item) {
        for (const n of numbers(item[1])) oneHeading(path, h => new RegExp(`^${n}\\.(\\s|$)`).test(h), `第 ${n} 条`, `以「${n}.」开头`)
      }
    }
    const free = (i: number): boolean => !used.some(([s, e]) => i >= s && i < e)
    for (const m of flat.text.matchAll(ADR)) {
      if (!tree.adrNums.has(Number(m[1]))) faults.push(`${REVIEW_FILE} 点名的 ADR-${m[1]} 在 docs/adr/ 下没有这份决策记录`)
    }
    for (const m of flat.text.matchAll(QUOTE)) {
      if (free(m.index!) && !NOT_SECTIONS.includes(m[1])) {
        faults.push(`${REVIEW_FILE} 里的「${m[1]}」没紧跟在反引号里的文件名后面，核不了它指哪一节 —— 指一节就写成反引号里的文件名紧跟书名号；它若只是引一句话，加进 NOT_SECTIONS`)
      }
    }
    for (const m of flat.text.matchAll(ORDINAL)) {
      if (free(m.index!)) faults.push(`${REVIEW_FILE} 里的「${m[0]}」没紧跟在反引号里的文件名或它后面的书名号后面，核不了它指哪一条 —— 照 ADR-271 的写法写`)
    }
  }
  return faults
}

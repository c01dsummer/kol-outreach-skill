/**
 * 架构说明里那张模块锚点表（`docs/ARCHITECTURE.md`「模块锚点表」一节）两头都在（ADR-292，还 ADR-148「锚点表覆盖不建」那一半）。
 *
 * 只核两件确切的事：
 * 1. `scripts/` 下每一个 `.ts` 文件，表里都有一行管着它 —— 第一格写的就是它的路径，或者是一个以「/」结尾、包住它的目录；
 * 2. 表里每一行第一格写的路径，磁盘上都在 —— 写的是文件就得是文件，以「/」结尾的就得是目录。
 * 不核说明那一列写得对不对：ADR-78 撤掉旧检查，正是因为漂的一直是说明列、机器核不了；那一列仍靠改的人和评审读。
 * 不在 `.ts` 之外要求登记（`.json`、`.sh` 写了一行就核它在，没写不报）：ADR-148 那张欠条说的是代码模块。
 *
 * 哪一张是锚点表交给 Markdown 解析器（`marked`，GFM）定，不自己认写法：标题正好是「模块锚点表」的二级标题之后、
 * 下一个二级标题之前的第一张表。第一格要正好是一段反引号括起来的路径（`` `scripts/x.ts` ``），不是的报红、不悄悄跳过。
 * 同一个路径写了两行也报红。
 *
 * 由 `adr-sync.ts` 入口调（`npm run adr`，同 `REVIEW.md` 的链接检查）；判定在需求测试里对玩具目录直接调。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { marked, type Token, type Tokens } from 'marked'

/** 表所在的文件（相对仓库根） */
export const ARCH_FILE = 'docs/ARCHITECTURE.md'
/** 表所在那一节的标题（二级标题，一字不差） */
export const TABLE_HEADING = '模块锚点表'
/** 要求每个代码文件都有一行的那个目录 */
const CODE_ROOT = 'scripts'

/** 一格的路径：正好是一段反引号括起来的、不带空白的字；不是交回 undefined */
const PATH_RE = /^`([^`\s]+)`$/

/** 锚点表那一节里第一张表；没有那一节或那一节里没有表，交回 undefined（区分两种，好说人话） */
function findTable(tokens: readonly Token[]): { heading: boolean, table: Tokens.Table | undefined } {
  let inSection = false
  for (const t of tokens) {
    if (t.type === 'heading') {
      const h = t as Tokens.Heading
      if (h.depth === 2) {
        if (inSection) break
        inSection = h.text.trim() === TABLE_HEADING
      }
      continue
    }
    if (inSection && t.type === 'table') return { heading: true, table: t as Tokens.Table }
  }
  return { heading: inSection, table: undefined }
}

/**
 * `dir`（相对 `root`）下全部 `.ts` 文件，相对 `root`、用「/」分隔，排好序。读不到的目录记进 `unreadable`，
 * 不当成「里面没有 `.ts`」。只认真文件、真目录：符号链接不跟（今天 `scripts/` 下没有，ADR-292「拦不住的」）。
 */
function tsFiles(root: string, dir: string, unreadable: string[]): string[] {
  let entries
  try { entries = readdirSync(join(root, dir), { withFileTypes: true }) } catch { unreadable.push(dir); return [] }
  return entries.flatMap(e => {
    const rel = `${dir}/${e.name}`
    if (e.isDirectory()) return tsFiles(root, rel, unreadable)
    return e.isFile() && e.name.endsWith('.ts') ? [rel] : []
  }).sort()
}

/** 磁盘上那个路径是什么：文件、目录，或不在 */
function kindOf(root: string, rel: string): 'file' | 'dir' | 'none' {
  try {
    const s = statSync(join(root, rel))
    return s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'none'
  } catch { return 'none' }
}

/**
 * 核 `root` 下的模块锚点表：返回每一处问题一句话；两头都对得上时返回空数组。
 * 架构说明读不到、找不到那一节或那张表，都算问题（不当成「没有问题」）。
 */
export function moduleTableFaults(root: string): string[] {
  let text: string
  try { text = readFileSync(join(root, ARCH_FILE), 'utf8') } catch {
    return [`${ARCH_FILE} 读不到：模块锚点表无从核起（ADR-292）`]
  }
  const { heading, table } = findTable(marked.lexer(text, { gfm: true }))
  if (!heading) return [`${ARCH_FILE} 里没有标题正好是「${TABLE_HEADING}」的二级标题（ADR-292）`]
  if (table === undefined) return [`${ARCH_FILE}「${TABLE_HEADING}」那一节里没有表（ADR-292）`]

  const faults: string[] = []
  const files = new Set<string>(), dirs = new Set<string>()
  for (const row of table.rows) {
    const cell = (row[0]?.text ?? '').trim()
    const m = PATH_RE.exec(cell)
    if (!m) { faults.push(`${ARCH_FILE}「${TABLE_HEADING}」里有一行第一格不是一段反引号括起来的路径：${cell === '' ? '（空）' : cell}`); continue }
    const path = m[1]
    const isDir = path.endsWith('/')
    // 同一路径只认一种写法：从仓库根起、不带「./」「..」、开头的「/」或连着的「//」，否则覆盖检查会和磁盘检查认得不一样
    const segs = (isDir ? path.slice(0, -1) : path).split('/')
    if (segs.some(s => s === '' || s === '.' || s === '..')) { faults.push(`${ARCH_FILE}「${TABLE_HEADING}」里 ${path} 要写成从仓库根起的路径，不带「./」「..」、开头的「/」或连着的「//」`); continue }
    const key = isDir ? path.slice(0, -1) : path
    const seen = isDir ? dirs : files
    if (seen.has(key)) { faults.push(`${ARCH_FILE}「${TABLE_HEADING}」里 ${path} 写了不止一行`); continue }
    seen.add(key)
    const kind = kindOf(root, key)
    if (kind === 'none') faults.push(`${ARCH_FILE}「${TABLE_HEADING}」里 ${path} 那一行，磁盘上没有这个${isDir ? '目录' : '文件'} —— 删了或挪了模块，同一条改动里改这一行`)
    else if (isDir && kind !== 'dir') faults.push(`${ARCH_FILE}「${TABLE_HEADING}」里 ${path} 以「/」结尾，磁盘上却不是目录`)
    else if (!isDir && kind !== 'file') faults.push(`${ARCH_FILE}「${TABLE_HEADING}」里 ${path} 磁盘上是目录：写成目录要以「/」结尾`)
  }
  const covered = (f: string): boolean => {
    if (files.has(f)) return true
    for (let i = f.lastIndexOf('/'); i > 0; i = f.lastIndexOf('/', i - 1)) if (dirs.has(f.slice(0, i))) return true
    return false
  }
  const unreadable: string[] = []
  const code = tsFiles(root, CODE_ROOT, unreadable)
  for (const d of unreadable) faults.push(`${d}/ 读不到：它下面有没有没登记的 .ts 无从核起（ADR-292）`)
  for (const f of code) {
    if (!covered(f)) faults.push(`${f} 在 ${ARCH_FILE}「${TABLE_HEADING}」里没有一行 —— 新加模块时同一条改动里补上（写它自己，或写包住它的目录、以「/」结尾）`)
  }
  return faults
}

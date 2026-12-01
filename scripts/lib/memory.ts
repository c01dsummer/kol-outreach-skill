import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isAbsence, mkdirDurable, writeFileAtomic, writeTarget } from './atomic.js'
import { PLATFORMS, creatorKey, textProblem, type Creator, type MemoryStatus } from './types.js'
import { normalizedAccountKey } from './review.js'
import type { MemoryPass } from './write-lease.js'

/** D4：本地单文件，不做多人共享。团队场景需另行设计。 */
const DEFAULT_FILE = 'memory/creators.json'

/** 可注入路径 —— 否则这套规则只能靠「看起来对」，测不了 */
let FILE = DEFAULT_FILE
export function useMemoryFile(path: string): void { FILE = path }
/** 记忆文件此刻在哪（`write-lease.ts` 拿它所在目录的锁） */
export const memoryFile = (): string => FILE

export type { MemoryStatus }

export interface MemoryEntry {
  platform: string
  handle: string
  nickname: string
  followers: number
  first_seen: string
  linked_to?: string
  recommendations: Array<{
    date: string
    product: string
    keyword: string
    /** 产出目录名 —— 用来区分「同一任务的续跑」与「另一次任务」，见 filterByMemory */
    task?: string
    tier?: string
    fit_reason?: string
  }>
  contacted: boolean
  replied: boolean
  blocked: boolean
  note: string
}

/** 跨任务记忆整份文件的形状（形状快照按它生成，见 `scripts/check/data-shapes.ts`） */
export interface MemoryFile {
  version: number
  updated_at: string
  creators: Record<string, MemoryEntry>
}

/**
 * handle 允许的字符 —— `PLATFORMS` 里两家的用户名都只允许字母、数字、下划线、点，
 * 与 `identity.ts` 从 URL 里抠 handle 用的是同一套。连字符不留：两家平台都没有它，
 * 测试里那个带连字符的用例是改名而不是为它放宽规则（ADR-37）。推导见 `normalizeKeys`。
 */
const HANDLE = /^[a-z0-9._]+$/

/** D1：身份是 platform 与 handle 的组合，整体大小写不敏感。规则在 types.ts，只此一份 */
const key = creatorKey

/**
 * 记忆读不出来。**不是「记忆里没有人」** —— 见 ADR-15。
 *
 * 抛而不是退化，因为**名单没有第三态**：CSV 里的每一行就是「这个人可以发信」，
 * 没有地方写「我不确定该不该发」。这里能表达「我没有资格回答」的唯一方式，
 * 是不产出名单。
 */
export class MemoryUnreadable extends Error {
  constructor(readonly file: string, readonly detail: string) {
    // **不说是哪一步坏的。** 这个状态含三类：读不到（权限、路径不是目录、IO）、
    // 解析不了、结构不对。写死成「解析失败」，权限出问题的人会去查一份
    // 完好的 JSON。真实原因在 detail 里，它自己会说（ADR-44）。
    super(`记忆文件 ${file} 不可用：${detail}`)
    this.name = 'MemoryUnreadable'
  }
}

type ReadResult =
  | { status: 'ok' | 'absent'; mem: MemoryFile }
  | { status: 'unreadable'; detail: string }

const empty = (): MemoryFile => ({ version: 1, updated_at: '', creators: {} })

/**
 * **解析成功不等于形状对。** 这个文件是产品明确要求运营手改的（S3），
 * 而手改很容易改出一份**合法 JSON、错误结构**的记忆 —— 最典型的是把
 * `creators` 的花括号改成方括号。那样字符串取键在数组上一个都取不到，
 * 于是打扰过的人全部重新进名单，而状态报的是「读到了」（ADR-19）。
 *
 * 只校验过滤真正会读的那几个字段，不做全量 schema：多出来的自定义字段
 * （比如运营自己加的备注）不该被判成损坏。返回哪里不对，因为**修它的是人**。
 */
function shapeProblem(v: unknown): string | undefined {
  const obj = (x: unknown) => x !== null && typeof x === 'object' && !Array.isArray(x)
  if (!obj(v)) return '顶层不是对象'
  const creators = (v as Record<string, unknown>).creators
  if (!obj(creators)) {
    return `creators 不是以 platform:handle 为键的对象${Array.isArray(creators) ? '（是数组）' : ''}`
  }
  for (const [k, e] of Object.entries(creators as Record<string, unknown>)) {
    if (!obj(e)) return `${k} 的记录不是对象`
    const r = e as Record<string, unknown>
    if (r.linked_to !== undefined) {
      const badLink = linkedKeyProblem(r.linked_to)
      if (badLink) return `${k} 的 linked_to ${badLink}`
    }
    // contacted 与 blocked 决定 P4；recommendations 决定跨任务去重。
    // 缺一个就没法回答「这个人能不能联系」，而**答不上来时不许猜**。
    if (typeof r.contacted !== 'boolean') return `${k} 的 contacted 不是 true 或 false`
    if (typeof r.blocked !== 'boolean') return `${k} 的 blocked 不是 true 或 false`
    if (!Array.isArray(r.recommendations)) return `${k} 的 recommendations 不是数组`
    // 容器对了不等于里面的东西对。过滤会逐条读 task / product / date ——
    // `[{}]` 会让「已推荐过」这件事悄悄消失，还在名单上留下一个
    // 「undefined @ undefined」；`[null]` 直接抛 TypeError，绕开
    // 「读不出来」那条明确的报错路（ADR-21）。
    for (const [i, rec] of (r.recommendations as unknown[]).entries()) {
      const at = `${k} 的第 ${i + 1} 条推荐记录`
      if (!obj(rec)) return `${at}不是对象`
      const rr = rec as Record<string, unknown>
      // 类型对不等于能用：product 用来匹配「这个人是不是已经为这个产品推过了」，
      // date 用来渲染「上次推的是什么、什么时候」。空字符串两件事都做不了 ——
      // 一条空 product 的记录永远匹配不上任何产品，等于这条去重记录不存在（ADR-37）。
      // task 不在此列：空字符串与缺省在过滤里行为完全一致，不是坏数据。
      // 判据本身在 types.ts，只此一份 —— 写回前问的是同一个函数（ADR-46 追记二）。
      const badProduct = textProblem(rr.product)
      if (badProduct) return `${at}的 product ${badProduct}`
      const badDate = textProblem(rr.date)
      if (badDate) return `${at}的 date ${badDate}`
      if (rr.task !== undefined && typeof rr.task !== 'string') return `${at}的 task 不是字符串`
    }
  }
  return undefined
}

/**
 * 同一个对象里出现两次的键。**必须在文本上查，解析之后就晚了** ——
 * `JSON.parse` 遇到重复键静默保留**最后一个**，重复在解析完成的那一刻
 * 就已经不存在了，解析之后再严的校验也看不到它。
 *
 * 手改时把同一个人又贴一遍是最容易犯的错，而后贴的那条通常是
 * 「还没联系过」—— 于是一条 contacted 的记录被静默顶掉，人重新进名单，
 * 状态照报「读到了」（ADR-36）。
 *
 * 只在已经解析成功的文本上跑，所以不必处理非法 JSON。
 */
function duplicateKey(raw: string): string | undefined {
  // 每进一层对象压一个 Set；数组层压 null（数组没有键）
  const levels: (Set<string> | null)[] = []
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (c === '{') { levels.push(new Set()); continue }
    if (c === '[') { levels.push(null); continue }
    if (c === '}' || c === ']') { levels.pop(); continue }
    if (c !== '"') continue
    let j = i + 1
    while (j < raw.length && raw[j] !== '"') j += raw[j] === '\\' ? 2 : 1
    let k = j + 1
    while (k < raw.length && ' \t\n\r'.includes(raw[k])) k++
    const here = levels[levels.length - 1]
    // 字符串后面跟冒号才是键，跟别的就是值
    if (raw[k] === ':' && here) {
      // 借 JSON.parse 还原转义 —— 手写反转义会把 \u0062 和 b 看成两个键
      const name = JSON.parse(raw.slice(i, j + 1)) as string
      if (here.has(name)) return name
      here.add(name)
    }
    i = j
  }
  return undefined
}

/**
 * 键的规范化。
 *
 * D1 说身份是 platform 与 handle 的组合、**大小写不敏感**，而查询侧一直在
 * 小写化、存储侧没有 —— 于是手改出来的 `tiktok:Alice` 永远查不到：
 * 已联系的人照进名单，而状态报的是「读到了」（ADR-22）。
 *
 * 两类键不规范化，直接判读不出来：
 *
 * - **不是 `platform:handle` 形状** —— 少冒号、多冒号（`tiktok:alice:old`）、
 *   两边任一为空、或平台不是支持的那几个（`tikok:alice` 这种拼错）。
 *   它永远匹配不到任何人，是个静默的黑洞。**「有个冒号」远不够** ——
 *   查询侧生成的键是什么形状，这里就得要求什么形状（ADR-25）
 * - **handle 不是 handle 的形状** —— `tiktok:@alice`、`tiktok:alice/`、
 *   `tiktok:ali%63e` 每一关都过得去：两边非空、平台也对、也没有空白，
 *   而查询侧生成的是 `tiktok:alice`。空白只是这一类里最显眼的那个
 *   （ADR-32 只堵了空白，ADR-37 补上其余）
 * - **两个键规范化后撞在一起** —— 该用哪一条无从判断，而**答不上来时不许猜**
 *
 * handle 的形状**是从这个仓库里推出来的，不是拍的**：
 *
 * - `report.ts` 渲染的是 `@${handle}` —— handle 自己带 `@` 的话会显示成 `@@alice`
 * - `profile_url` 拼的是 `.../@${handle}` 与 `.../${handle}/` —— handle 是个
 *   **裸的 URL 路径段**，带 `/ ? # %` 拼出来就是另一个地址
 *
 * 所以取两家平台用户名都允许的字符集。仍然绑在 `PLATFORMS` 上 ——
 * **平台集合变了，这条得跟着重看**。可能失之过严，所以选了错得起的那边：
 * 误判会大声中止，漏判是静默地破 P4。
 */
/**
 * 这个 platform / handle 组合能不能当键用。
 *
 * **两边共用**：读进来的键要过它，写出去之前生成的键也要过它。
 * 只在读的那一侧校验，写的那一侧就能造出一个自己下次读不出来的文件 ——
 * 一次写回把一份好好的记忆变成读不出来的，此后每次采集都被挡住。
 * 与 ADR-46 的产品名是同一条规矩，只是这次轮到了键。
 *
 * 收 `unknown` 而不是 `string`：写出去那一侧的两个值直接来自
 * `JSON.parse(creators.json)`，**类型标注在运行时一个值都不拦**。
 * 标成 `string` 时第一句 `toLowerCase` 就抛，而抛出去会绕开
 * 「报为未写回、照常完成交付」那条路 —— `recordRecommendations` 的契约
 * 是**绝不抛**（ADR-56）。
 */
function keyProblem(platform: unknown, handle: unknown): string | undefined {
  // 先确认它们是文字，判据用的还是那一份（types.ts）
  const badPlatform = textProblem(platform)
  if (badPlatform) return `平台${badPlatform} —— 它永远匹配不到任何人`
  const badHandle = textProblem(handle)
  if (badHandle) return `handle ${badHandle} —— 它永远匹配不到任何人`
  const p = (platform as string).toLowerCase()
  const h = (handle as string).toLowerCase()
  if (!(PLATFORMS as readonly string[]).includes(p)) {
    return `平台「${platform}」不是支持的平台（${PLATFORMS.join(' / ')}）—— 它永远匹配不到任何人`
  }
  if (!HANDLE.test(h)) {
    return `handle「${handle}」不是 handle 的形状（只允许字母、数字、下划线、点）—— 展示时前面才加 @，链接里它是一个裸的路径段 —— 支持的平台都不允许用户名出现别的字符，所以这样的键只可能来自手改，而它永远匹配不到任何人`
  }
  return undefined
}

/** linked_to is used for P4 lookup, so an unusable alias makes memory unreadable. */
function linkedKeyProblem(value: unknown): string | undefined {
  if (typeof value !== 'string') return `不是 platform:handle 字符串（${typeof value}）`
  const parts = value.split(':')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return '不是 platform:handle 的形式'
  return keyProblem(parts[0], parts[1])
}

function normalizeKeys(creators: Record<string, MemoryEntry>):
  { ok: true; creators: Record<string, MemoryEntry> } | { ok: false; why: string } {
  const out: Record<string, MemoryEntry> = {}
  const seen = new Map<string, string>()
  for (const [raw, entry] of Object.entries(creators)) {
    const parts = raw.split(':')
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { ok: false, why: `键「${raw}」不是 platform:handle 的形式（分隔符必须恰好一个，两边都不能空）—— 它永远匹配不到任何人` }
    }
    const [rawPlatform, rawHandle] = parts
    const bad = keyProblem(rawPlatform, rawHandle)
    if (bad) return { ok: false, why: `键「${raw}」的${bad}` }
    // **用查询侧那个函数本人算**，不要在这里再写一遍同样的表达式。
    // D1 要求两侧一致 —— 各写一份时那只是巧合，同一个函数才是保证（ADR-22 追记）。
    const norm = key({ platform: rawPlatform, handle: rawHandle })
    const prev = seen.get(norm)
    if (prev !== undefined) {
      return { ok: false, why: `键「${prev}」与「${raw}」指的是同一个人，但各有一条记录 —— 该用哪一条无从判断` }
    }
    seen.set(norm, raw)
    out[norm] = entry
  }
  return { ok: true, creators: out }
}

/** 唯一读盘的地方。**它不做决定** —— 读不出来时怎么办由各个调用方自己回答。 */
function readMemory(): ReadResult {
  let raw: string
  try {
    raw = readFileSync(FILE, 'utf8')
  } catch (e) {
    // **只有「文件不存在」才是 absent。** 权限不足、父路径不是目录、IO 错误
    // 都是「没查到」—— 而 existsSync 对它们**统统返回 false**，拿它分档
    // 等于把刚拆开的三档又压回两档：名单照出，还报「记忆里确实没人」（ADR-26）。
    if (isAbsence(e)) return { status: 'absent', mem: empty() }
    return { status: 'unreadable', detail: e instanceof Error ? e.message : String(e) }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    return { status: 'unreadable', detail: e instanceof Error ? e.message : String(e) }
  }
  // 重复键要在**文本**上查：解析已经把它吃掉了（ADR-36）
  const dup = duplicateKey(raw)
  if (dup !== undefined) {
    return { status: 'unreadable',
             detail: `键「${dup}」在同一层出现了两次 —— 解析只会留下最后一条，` +
                     `另一条说了什么无从得知，而它们可能正好相反` }
  }
  const bad = shapeProblem(parsed)
  if (bad) return { status: 'unreadable', detail: `结构不对 —— ${bad}` }
  const mem = parsed as MemoryFile
  // 规范化之后写回去的也是规范形式 —— 手改出来的大小写会被就地纠正，
  // 而纠正不了的（形状错、撞键）当读不出来处理。
  const norm = normalizeKeys(mem.creators)
  if (!norm.ok) return { status: 'unreadable', detail: `结构不对 —— ${norm.why}` }
  return { status: 'ok', mem: { ...mem, creators: norm.creators } }
}

/** 读不出来就抛。要在读不出来时继续的调用方，走 filterByMemory 的显式开关。 */
export function loadMemory(): MemoryFile {
  const r = readMemory()
  if (r.status === 'unreadable') throw new MemoryUnreadable(FILE, r.detail)
  return r.mem
}

export function saveMemory(mem: MemoryFile): void {
  // 建的也得是写的那个地方 —— 目标是软链时临时文件落在终点旁边，
  // 建链接那一侧的目录对它一点用没有（ADR-46 追记四）。
  mkdirDurable(dirname(writeTarget(FILE)))
  mem.updated_at = new Date().toISOString()
  // 先写临时文件再改名。直接盖原文件是非原子的，中途被打断会留下一份截断的
  // JSON —— 而这个文件装着「谁联系过」，是唯一一份副本（memory/ 不进 git），
  // 坏了就再也重建不了（ADR-15）。整体替换只有一份实现，任务目录那边用的也是它。
  writeFileAtomic(FILE, JSON.stringify(mem, null, 2))
}

/**
 * memory_status 区分「没查到」与「查过、确实没人」—— 两者的 filtered_contacted 都是 0，能分开它们的只有它。
 * unreadable_detail 在类型上跟着 unreadable_ignored 走：那一支必带这一次读不出来的原因原文，别的状态不带。
 * 同一次运行的写回把它原样交给 recordRecommendations 的 prior_unreadable —— 首次读不出，写回就不再读、
 * 不写（D4.t）。将来多一处 unreadable_ignored 返回点而漏带原因，tsc 就过不去。
 */
export type FilterResult = { kept: Creator[]; filtered_recommended: number; filtered_contacted: number } & (
  | { memory_status: 'unreadable_ignored'; unreadable_detail: string }
  | { memory_status: Exclude<MemoryStatus, 'unknown' | 'unreadable_ignored'>; unreadable_detail?: undefined }
)

/** Persisted links are undirected person evidence, including links to unsaved accounts. */
function linkedGraph(mem: MemoryFile): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>()
  const add = (from: string, to: string) => {
    if (!graph.has(from)) graph.set(from, new Set())
    graph.get(from)!.add(to)
  }
  for (const [storedKey, entry] of Object.entries(mem.creators)) {
    if (!entry.linked_to) continue
    const target = entry.linked_to.toLowerCase()
    add(storedKey, target)
    add(target, storedKey)
  }
  return graph
}

/** P4：当前完整原件只补合法双向直接关系，不扩大人物图或改写候选。 */
function knownDirectLinks(relations: readonly Creator[]): Map<string, Set<string>> {
  const direct = new Map<string, Set<string>>()
  const connect = (from: string, to: string) => {
    if (!direct.has(from)) direct.set(from, new Set())
    direct.get(from)!.add(to)
  }
  for (const c of relations) {
    const parts = typeof c.linked_handle === 'string' ? c.linked_handle.split(':') : []
    if (parts.length !== 2) continue
    try {
      const primary = normalizedAccountKey(c.platform, c.handle)
      const linked = normalizedAccountKey(parts[0], parts[1])
      if (primary.split(':')[0] === linked.split(':')[0]) continue
      connect(primary, linked)
      connect(linked, primary)
    } catch { /* 非法关系不建立身份；不改变记忆读取的失败判定。 */ }
  }
  return direct
}

/** A current candidate may have no link field, yet old memory knows its component. */
function accountKeys(c: Creator, graph: Map<string, Set<string>>, direct: Map<string, Set<string>>): string[] {
  const keys = new Set([key(c)])
  const linked = c.linked_handle?.split(':')
  if (linked?.length === 2 && !keyProblem(linked[0], linked[1])) {
    keys.add(creatorKey({ platform: linked[0], handle: linked[1] }))
  }
  // 固定初始主／关联键，只加各自直接邻居；新邻居不反过来遍历采集关系。
  for (const seed of [...keys]) {
    for (const other of direct.get(seed) ?? []) keys.add(other)
  }
  const pending = [...keys]
  while (pending.length) {
    const current = pending.pop()!
    for (const other of graph.get(current) ?? []) {
      if (keys.has(other)) continue
      keys.add(other)
      pending.push(other)
    }
  }
  return [...keys]
}

/**
 * 按记忆过滤。
 *
 * - contacted / blocked → 一律排除（P4）
 * - 同一产品在**别的任务**里推荐过 → 排除
 * - 同一任务自己写下的推荐 → **不参与过滤**。续跑要推荐的就是这批人；
 *   把他们滤掉，会让 render 之后的每一次 --resume 都产出一份空名单。
 * - 换了产品 → 保留但标注，让用户自己判断
 *
 * 记忆读不出来时**默认抛**（P4 无法保证就不产出名单）。`ignoreUnreadable` 是调用方
 * 显式打出来的逃生口：它不让这件事消失，只是把「接受重复打扰的风险」从一个
 * 静默默认变成一次显式决定，代价随 memory_status 原样带出去（ADR-15）。
 *
 * `knownRelations`：本任务已知的跨平台同一人关系，只认每条的 `linked_handle`（`"<平台>:<账号>"`，
 * 冒号恰好一个）连同这条自己的 `platform`、`handle`：两边是同一个人，记忆里任一边被联系过、拉黑过都算到另一边。
 * 两边同一平台、写法不合法的那条不建立关系，也不报错。不传时，名单里每条自己带的 `linked_handle` 照样认，再加上记忆里已有的关系。
 */
export function filterByMemory(
  creators: Creator[], product: string, task?: string,
  opts: { ignoreUnreadable?: boolean; knownRelations?: readonly Creator[] } = {},
): FilterResult {
  const want = product.trim()
  const r = readMemory()
  // This is a projection of the current memory, not an enduring creator fact.
  for (const c of creators) delete c.previously_recommended
  if (r.status === 'unreadable') {
    if (!opts.ignoreUnreadable) throw new MemoryUnreadable(FILE, r.detail)
    // 一个人都不滤，并把「没滤」原样带出去。**不得在这里返回空记忆了事** ——
    // 那样 filtered_contacted 的 0 就和「确实没人联系过」再次变成同一个值。
    return {
      kept: [...creators], filtered_recommended: 0, filtered_contacted: 0,
      memory_status: 'unreadable_ignored',
      unreadable_detail: r.detail,
    }
  }
  const mem = r.mem
  const graph = linkedGraph(mem)
  const direct = knownDirectLinks(opts.knownRelations ?? [])
  const kept: Creator[] = []
  let rec = 0, con = 0

  for (const c of creators) {
    const entries = accountKeys(c, graph, direct).flatMap(k => {
      const entry = mem.creators[k]
      return entry ? [entry] : []
    })
    if (!entries.length) { kept.push(c); continue }
    if (entries.some(e => e.contacted || e.blocked)) { con++; continue }

    // 本任务自己留下的记录不算数 —— 否则续跑会把自己上一轮的产出判成「已推荐过」
    const others = entries.flatMap(e => e.recommendations.filter(r => !(task && r.task === task)))
    // 比较两侧都去掉首尾空白。**不判成损坏** —— product 来自用户的任务配置，
    // 配置里多一个空格就把我们自己写下的记忆判成读不出来，那是自伤。
    // 首尾空白对「是不是同一个产品」没有意义，和键的大小写是同一类（ADR-40）。
    if (others.some(r => r.product.trim() === want)) { rec++; continue }

    const prior = others.filter(r => r.product.trim() !== want)
    if (prior.length) {
      const last = prior[prior.length - 1]
      c.previously_recommended = `${last.product} @ ${last.date}`
    }
    kept.push(c)
  }
  return { kept, filtered_recommended: rec, filtered_contacted: con, memory_status: r.status }
}

/**
 * 写回的结果。**不写回也是一种结果，必须让调用方看得见** ——
 * 这里可以退化返回值而名单那边不行，因为写回的调用方有地方把「没写回」
 * 说出去，名单上没有。
 */
export type WriteBackResult =
  | { written: true }
  | { written: false; reason: string }

/**
 * 任务结束后写回。只记录进入名单的人。
 *
 * **记忆读不出来时绝不写回。** 旧实现在这里退化成空记忆再存盘，等于把一份
 * 读不出来的记忆替换成一份「谁都没联系过」的合法记忆 —— contacted 与 blocked
 * 被永久抹掉，而它们只有用户自己知道，没有任何地方能重建（ADR-15）。
 * 一个坏掉的文件还能手工修，被盖掉的就没有了。
 *
 * **同一次运行首次读不出来，这里也不再读。** `prior_unreadable` 是首次读的原因原文
 * （`filterByMemory` 的 `unreadable_detail`）：带了就不读、不写，原样报它。自己再读一次的话，
 * 首次只是暂时性 I/O 错误时第二次读得出，就会改写用户要手修的那一份（D4.t，ADR-185 第 173 行）；
 * 两次都读不出时报的也是首次那一句 —— 跳过写回的原因就是它。只认带没带，不按内容另判：
 * 带进来的是空白也算首次读不出。不带时照旧这一次自己读、自己报。
 */
export function recordRecommendations(
  pass: MemoryPass | { unavailable: string }, creators: Creator[], product: string, task?: string,
  opts?: { prior_unreadable: string },
): WriteBackResult {
  if (opts?.prior_unreadable !== undefined) return { written: false, reason: opts.prior_unreadable }
  // 记忆的锁没拿到（目录建不出来、写不进去）：同样只是「没写回」，交付照常（D4.n，ADR-264）
  if ('unavailable' in pass) return { written: false, reason: pass.unavailable }
  // **写入侧不许写出读取侧会拒绝的东西。** 任务配置里的 product 是空白时，
  // 这里会存下一条 product 为空的推荐记录，而下一次读盘 shapeProblem 正是
  // 按「product 必须是非空字符串」判它损坏 —— 一次写回就把一份好好的记忆
  // 变成读不出来的，此后每一次采集都被挡住，直到有人手工去修（ADR-46）。
  //
  // 判据是**读取侧实际会拒绝什么**，不是「这个值看起来合不合理」。
  const badProduct = textProblem(product)
  if (badProduct) {
    return { written: false, reason: `任务的产品名${badProduct} —— 记不下来，因为记下的这条下次会被判成损坏` }
  }
  const want = product.trim()
  // 生成出去的键也要过同一道校验。只校验读进来的那一侧，写出去的这一侧
  // 就能造出一个自己下次读不出来的文件（ADR-46 的规矩，这次轮到键）。
  for (const c of creators) {
    const bad = keyProblem(c.platform, c.handle)
    if (bad) return { written: false, reason: `${c.platform}:${c.handle} 记不下来 —— ${bad}` }
    if (c.linked_handle !== undefined) {
      const badLink = linkedKeyProblem(c.linked_handle)
      if (badLink) return { written: false, reason: `${c.platform}:${c.handle} 的关联账号记不下来 —— ${badLink}` }
    }
  }
  const r = readMemory()
  if (r.status === 'unreadable') return { written: false, reason: r.detail }
  const mem = r.mem
  const date = new Date().toISOString().slice(0, 10)

  for (const c of creators) {
    const k = key(c)
    const e = mem.creators[k] ?? {
      platform: c.platform, handle: c.handle, nickname: c.nickname,
      followers: c.followers, first_seen: date,
      recommendations: [], contacted: false, replied: false, blocked: false, note: '',
    }
    e.nickname = c.nickname || e.nickname
    e.followers = c.followers || e.followers
    if (c.linked_handle) e.linked_to = c.linked_handle
    // 同一任务重复 render 不该堆出多条记录 —— 覆盖而不是追加
    e.recommendations = e.recommendations.filter(r => !(task && r.task === task))
    e.recommendations.push({
      date, product: want, keyword: c.source_keyword, task,
      tier: c.tier, fit_reason: c.fit_reason,
    })
    mem.creators[k] = e
  }
  try {
    saveMemory(mem)
  } catch (e) {
    // 写不进去（目录只读、磁盘满、路径被占）同样是**「没写回」，不是「交付失败」**。
    // 这一步跑在报告之前，让它抛会把已经算好的名单连同报告一起丢掉 ——
    // 而原文件仍然完好，真实损失只有这一轮的推荐记录（ADR-19）。
    return { written: false, reason: e instanceof Error ? e.message : String(e) }
  }
  return { written: true }
}

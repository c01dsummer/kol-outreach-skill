/**
 * 同一个任务目录（与跨任务记忆所在的目录）同时只许一个命令写（ADR-260，需求所有者 2026-11-30 选「甲」）。
 *
 * 写任务目录的命令都是「读进来 → 改 → 整份写回」：两个命令交错，后写的会把先写的静默盖掉（ADR-55、ADR-66）。
 * 「写回前比对一下」堵不上：比对与替换之间有一道缝，文件系统没有一步完成的比对并替换。所以照 git 的
 * `index.lock` 那种做法：开跑先拿锁，拿到了才读写，退出时放掉；拿不到就直接拒绝，说清是谁拿着。
 *
 * **拿锁是一步完成的。** 先把自己的身份写进一个只有自己用的临时文件，再硬链接成锁文件名：链接要么成了
 * （锁文件一出现就带着完整内容），要么因为已经有人拿着而失败，没有「两个都以为拿到了」的时候。
 *
 * **陈旧锁**（拿锁的命令被杀掉、没来得及放）按「进程号 + 启动时间」判：进程不在了，或者进程号已被别的进程
 * 复用（启动时间对不上），或者锁是重启之前留下的（开机编号不同），才算陈旧。Linux 上启动时间取 `/proc`
 * （连同开机编号与进程号空间），读得到才比；同一次开机里进程号空间不同（另一个容器拿的），或者只有一边读得到
 * （说不清是不是同一个进程号空间），这边判不了，当有人拿着；两边都读不到（比如 macOS）只看进程在不在 —— 进程号碰巧被复用时会把陈旧锁当成有人拿着，照样拒绝，
 * 并说清锁文件在哪、确认没有命令在跑就删掉它。方向是宁可多拒一次，不抢一把活着的锁。
 *
 * **接手陈旧锁也要排他**：先一步完成地建「接手中」那个文件，建成了的才去删旧锁、建新锁；接手中的文件只活
 * 几个系统调用的工夫，它的主人死了（极少见）不自动清，同样拒绝并说清删哪个文件 —— 自动清它就又要一层接手。
 *
 * 只管同一台机器上的进程：任务目录与记忆本来就不做多人共享（D4）。判定都是纯函数，进程在不在、启动时间
 * 与当前时间由调用方交进来（`LockEnv`），缺省取本机；测试换成假的。
 */
import { closeSync, linkSync, openSync, readFileSync, readlinkSync, unlinkSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

/** 锁文件名：任务目录与记忆目录里都叫这个 */
export const LOCK_NAME = '.kol-lock.json'
const TAKEOVER_SUFFIX = '.takeover'
/** 锁文件的格式标记：认不得的格式（以后改了形状的、别的工具写的）照认不出拒绝 */
export const LOCK_FORMAT = 'kol-lock/1'

/** 拿着锁的是谁：写进锁文件的就是这几样 */
export interface Holder {
  pid: number
  /** 启动时间的记法：`linux:<开机编号>:<进程号空间>:<启动时刻>`；读不到的系统写 `unknown` */
  started: string
  /** 哪个命令拿的（collect、render……），只给人看 */
  command: string
  /** 什么时候拿的（ISO 时间），只给人看 */
  since: string
}

export interface LockEnv {
  pid: number
  /** 这个进程在不在。ESRCH 才算不在；没权限发信号（别的用户的进程）算在 */
  alive(pid: number): boolean
  /** 这个进程的启动时间记法，读不到交回 null（不是 Linux、`/proc` 不可读、进程已不在） */
  startOf(pid: number): string | null
  now(): string
}

export type LockOutcome =
  | { ok: true; release: () => void; tookOver?: Holder }
  | { ok: false; why: 'held'; holder: Holder; file: string }
  | { ok: false; why: 'taking-over'; holder: Holder | null; file: string; stale: boolean }
  | { ok: false; why: 'unreadable'; file: string; detail: string }

/** 读出来的锁文件内容认不认得：格式标记是这一版、四样都在、类型都对才认 */
export function parseHolder(text: string): Holder | null {
  let v: unknown
  try { v = JSON.parse(text) } catch { return null }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const h = v as Record<string, unknown>
  if (h.format !== LOCK_FORMAT) return null
  if (!Number.isSafeInteger(h.pid) || (h.pid as number) <= 0) return null
  if (typeof h.started !== 'string' || typeof h.command !== 'string' || typeof h.since !== 'string') return null
  return { pid: h.pid as number, started: h.started, command: h.command, since: h.since }
}

// 启动时间记法里「在哪儿」那一截：开机编号与进程号空间（最后一个冒号之前）
const place = (started: string) => started.slice(0, started.lastIndexOf(':'))
const bootOf = (started: string) => started.split(':')[1]

/**
 * 拿着锁的那个进程还算不算在。只有一边读得到启动时间（比如一个容器里读不到 `/proc`、写了 unknown，另一个容器读得到）：
 * 说不清两边是不是同一个进程号空间，这边看那个进程号不在说明不了什么，判不了，当有人拿着。
 * 两边都读得到时先看「在哪儿」：开机编号不同，锁是重启之前留下的，算陈旧；开机编号相同而进程号空间不同
 * （比如同一台机器上的另一个容器），判不了，当有人拿着。同一个地方：进程不在了算陈旧；在，而启动时间对不上，
 * 是进程号被复用了，也算陈旧。两边都读不到（比如 macOS）只看进程在不在；此刻读不到那个进程的启动时间也只看在不在（宁可多拒一次）。
 */
export function holderLive(h: Holder, env: Pick<LockEnv, 'pid' | 'alive' | 'startOf'>): boolean {
  const here = env.startOf(env.pid)
  if ((here === null) !== (h.started === 'unknown')) return true
  if (here !== null && place(here) !== place(h.started)) return bootOf(here) === bootOf(h.started)
  if (!env.alive(h.pid)) return false
  if (h.started === 'unknown') return true
  const now = env.startOf(h.pid)
  return now === null || now === h.started
}

/** 拿不到锁时给人看的那一段：谁拿着、从什么时候、该怎么办 */
export function busyLines(o: Exclude<LockOutcome, { ok: true }>, what: string): string[] {
  if (o.why === 'held') {
    return [`✗ ${what}正被另一个命令用着：${o.holder.command}（进程 ${o.holder.pid}，${o.holder.since} 开始）`,
      '  等它结束再跑这一条；两个命令同时写会把对方写的盖掉。',
      `  确认那个命令已经不在跑了还是这样，删掉 ${o.file} 再跑。`]
  }
  if (o.why === 'taking-over') {
    return [`✗ ${what}的锁正被另一个命令接手${o.holder ? `：${o.holder.command}（进程 ${o.holder.pid}）` : ''}`,
      o.stale ? `  接手的那个命令已经不在了，确认没有命令在跑，删掉 ${o.file} 再跑。`
        : `  等一会儿再跑这一条；一直这样的话，确认没有命令在跑，删掉 ${o.file} 再跑。`]
  }
  return [`✗ ${what}的锁文件 ${o.file} 认不出来（${o.detail}）`,
    '  确认没有命令在跑，删掉它再跑。']
}

const readHolder = (file: string): { holder: Holder | null; text: string } | 'absent' => {
  let text: string
  try { text = readFileSync(file, 'utf8') }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'; throw e }
  return { holder: parseHolder(text), text }
}

/** 一步完成地建 `file`、内容是 `text`：建成交回 true，已经有了交回 false，别的错照原样抛 */
function createWith(file: string, text: string): boolean {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  const fd = openSync(tmp, 'wx', 0o644)
  try { writeSync(fd, text) } finally { closeSync(fd) }
  try { linkSync(tmp, file); return true }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; throw e }
  finally { try { unlinkSync(tmp) } catch { /* 临时文件删不掉不影响锁；它不叫锁文件的名字 */ } }
}

/** 文件内容还是 `text` 才删：放锁与清接手文件都只删自己写的那一份 */
function removeIfSame(file: string, text: string): void {
  let now: string
  try { now = readFileSync(file, 'utf8') } catch { return }
  if (now === text) { try { unlinkSync(file) } catch { /* 已经不在了 */ } }
}

/**
 * 在 `dir` 里拿锁。拿到了交回 `release`（只删内容还是自己写的那一份锁）；拿不到交回为什么、谁拿着、锁文件在哪。
 * 目录不存在、写不进去等别的文件错误照原样抛 —— 那不是「有人在用」，由调用方按原来的错误处理。
 */
export function acquireLock(dir: string, command: string, env: LockEnv): LockOutcome {
  const file = join(dir, LOCK_NAME)
  const mine: Holder = { pid: env.pid, started: env.startOf(env.pid) ?? 'unknown', command, since: env.now() }
  // 每次拿锁带一个随机标记：同一进程、同一命令、同一毫秒先后拿两次，锁文件内容也不一样，旧的放锁删不到新的
  const text = `${JSON.stringify({ format: LOCK_FORMAT, ...mine, nonce: randomBytes(8).toString('hex') })}\n`
  const release = () => removeIfSame(file, text)
  if (createWith(file, text)) return { ok: true, release }
  const seen = readHolder(file)
  if (seen === 'absent') return createWith(file, text) ? { ok: true, release } : again(file, env)
  if (seen.holder === null) return { ok: false, why: 'unreadable', file, detail: '不是这个工具写的锁' }
  if (holderLive(seen.holder, env)) return { ok: false, why: 'held', holder: seen.holder, file }
  // 陈旧锁：先拿「接手中」，拿到了再核一遍锁文件还是刚才判陈旧的那一份，才删旧建新
  const guard = `${file}${TAKEOVER_SUFFIX}`
  if (!createWith(guard, text)) {
    const g = readHolder(guard)
    const gh = g === 'absent' ? null : g.holder
    return { ok: false, why: 'taking-over', holder: gh, file: guard, stale: gh !== null && !holderLive(gh, env) }
  }
  try {
    const still = readHolder(file)
    if (still !== 'absent' && still.text !== seen.text) return still.holder === null
      ? { ok: false, why: 'unreadable', file, detail: '不是这个工具写的锁' }
      : { ok: false, why: 'held', holder: still.holder, file }
    if (still !== 'absent') unlinkSync(file)
    if (!createWith(file, text)) return again(file, env)
    return { ok: true, release, tookOver: seen.holder }
  } finally { removeIfSame(guard, text) }
}

// 删掉陈旧锁之后、自己建之前，另一个命令抢先建成了：那就是它拿着
function again(file: string, env: LockEnv): LockOutcome {
  const seen = readHolder(file)
  if (seen === 'absent' || seen.holder === null) return { ok: false, why: 'unreadable', file, detail: '刚建成就变了' }
  return { ok: false, why: 'held', holder: seen.holder, file }
}

/**
 * 从一棵 `/proc` 那样的目录读进程的启动时间：`<根>/<进程号>/stat` 第 22 项，连同 `<根>/sys/kernel/random/boot_id`
 * 与 `<根>/<进程号>/ns/pid` 那个链接里的进程号空间编号，读不到交回 null。根由调用方给：本机是 `/proc`，测试给一棵假的（没有 `/proc` 的系统上也测得到怎么读）。
 */
export const procStartOf = (root: string) => (pid: number): string | null => {
  try {
    const boot = readFileSync(join(root, 'sys/kernel/random/boot_id'), 'utf8').trim()
    const ns = /^pid:\[(\d+)\]$/.exec(readlinkSync(join(root, String(pid), 'ns', 'pid')))?.[1]
    const stat = readFileSync(join(root, String(pid), 'stat'), 'utf8')
    // 第二项是带括号的程序名，里面可能有空格与括号：从最后一个右括号之后数，那里是第 3 项
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const start = rest[19]
    return boot && ns && start && /^\d+$/.test(start) ? `linux:${boot}:${ns}:${start}` : null
  } catch { return null }
}

/** 本机的 `LockEnv`：启动时间从 `/proc` 读（Linux），读不到的系统交回 null */
export const hostLockEnv = (): LockEnv => ({
  pid: process.pid,
  alive: pid => {
    try { process.kill(pid, 0); return true }
    catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
  },
  startOf: procStartOf('/proc'),
  now: () => new Date().toISOString(),
})

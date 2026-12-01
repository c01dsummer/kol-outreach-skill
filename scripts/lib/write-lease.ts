/**
 * 写任务目录、跨任务记忆、经验库的唯一入口（ADR-264，需求所有者 2026-12-01 问「能不能收归到一处」）。
 *
 * 锁要从「读进来之前」一直拿到「写完之后」：命令都是「读 → 改 → 整份写回」，只在写那一下加锁，两个命令照样会
 * 读到同一份旧内容、后写的盖掉先写的（ADR-55、ADR-66）。所以锁跟着一次命令走，开跑时拿、结束时放，
 * 不放进 `saveTask` 那一层。
 *
 * **只有这里发通行证**：读写任务目录的函数（`task.ts` 等）要一个 `TaskDir`，写记忆的要一个 `MemoryPass`，
 * 写经验库的要一个 `LessonsPass`；这三样只有拿到锁以后才有（`lockTaskDir` 之后传进去的目录在类型上变成
 * `TaskDir`，`lockMemory`、`lockLessons` 交回后两样）。哪个命令忘了拿锁，
 * 类型检查当场报红，不靠人记、也不靠评审去猜。
 *
 * 一个命令要拿几把锁时，先后固定：任务目录 → 记忆 → 经验库。两个命令各拿一半、互相等的情况就不会有
 * （排队是一直等的，ADR-263）。Ctrl-C、被 SIGTERM／SIGHUP 叫停时先放锁，再照原来的信号结束，
 * 退出状态与没接锁时一样。
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { mkdirDurable, writeTarget } from './atomic.js'
import { memoryFile } from './memory.js'
import { lessonsDir } from './lessons.js'
import { holdLock, hostLockEnv, type LockEnv } from './task-lock.js'

declare const taskBrand: unique symbol
declare const memoryBrand: unique symbol
declare const lessonsBrand: unique symbol
/** 拿着锁的任务目录：`task.ts` 里读写任务目录的函数只收这个 */
export type TaskDir = string & { readonly [taskBrand]: true }
/** 拿着跨任务记忆（`memory/creators.json` 所在目录）的锁 */
export type MemoryPass = { readonly [memoryBrand]: true }
/** 拿着经验库目录的锁 */
export type LessonsPass = { readonly [lessonsBrand]: true }

/** 放锁要做的事，按拿的反序放 */
const releases: Array<() => void> = []
/** 已经拿到第几道：任务目录 0、记忆 1、经验库 2。后拿的不许排在先拿的前面 */
let reached = -1
let reachedDir = ''
/** 已经拿着锁的目录（按真实路径）：记忆目录与任务目录换个写法是同一个时，再排就是排在自己后面 */
const heldReal = new Set<string>()
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
const listening = new Map<NodeJS.Signals, () => void>()
/**
 * 拿着锁时被 Ctrl-C、SIGTERM、SIGHUP 叫停：先放锁，再拿掉自己的接收、照原来的信号结束（退出状态和没接锁时一样）。
 * 排队等的时候不接：等是原地停着（`Atomics.wait`），接了也轮不到它跑，信号就被吞了、命令叫不停。
 * 所以等的那一段把接收拿掉，信号照默认当场结束进程；它的排队条与已经拿着的锁不再有心跳，一分钟后不再挡人（D4.aj、D4.ag）
 */
function listen(on: boolean): void {
  for (const sig of SIGNALS) {
    const had = listening.get(sig)
    if (had !== undefined) { process.removeListener(sig, had); listening.delete(sig) }
    if (!on) continue
    const handler = () => {
      while (releases.length) releases.pop()!()
      process.removeListener(sig, handler); listening.delete(sig)
      process.kill(process.pid, sig)
    }
    listening.set(sig, handler)
    process.on(sig, handler)
  }
}

const ORDER = ['任务目录', '跨任务记忆', '经验库'] as const
/**
 * 按先后拿一把：顺序不对（先拿了记忆又来拿任务目录）当场报错 —— 那样两个命令可能各拿一半、互相等下去。
 * `onError` 为 throw 时，建目录、拿锁出的错抛给调用方，不结束进程
 */
function take(step: 0 | 1 | 2, dir: string, create: boolean, command: string, env: LockEnv, onError: 'exit' | 'throw' = 'exit'): boolean {
  // 同一把再要一次（collect 续跑时读之前拿过，后面又按目录拿）：已经拿着，不再排队
  if (step === reached && dir === reachedDir) return true
  if (step <= reached) throw new Error(`拿锁的先后不对：已经拿了${ORDER[reached]}的锁，又来拿${ORDER[step]}的（先后固定是 ${ORDER.join(' → ')}）`)
  if (create) mkdirDurable(dir)
  // 目录不在、又不新建：不拿锁，也不算拿过，交回 false 由调用方处理
  if (!existsSync(dir)) return false
  const real = realpathSync(dir)
  // 这一道要的目录已经以别的身份拿着了（比如记忆文件就放在任务目录里）：已经独占着，不再排在自己后面
  if (heldReal.has(real)) { reached = step; reachedDir = dir; return true }
  listen(false)
  try { releases.push(holdLock(dir, ORDER[step], command, env, onError)) }
  finally { listen(releases.length > 0) }
  heldReal.add(real)
  reached = step; reachedDir = dir
  return true
}

/**
 * 开跑时、读任务目录之前调：拿 `dir` 的锁（拿不到就排队等），之后 `dir` 在类型上就是 `TaskDir`，可以交给
 * `task.ts` 里的读写函数。锁在进程结束时放（正常结束、`process.exit`、没接住的异常、Ctrl-C／SIGTERM／SIGHUP）。
 *
 * 新建任务的 collect 传 `{ create: true }`：先建目录再拿锁。其余命令传 `missing`：目录不存在时不拿锁、不建目录，
 * 把真去读 task.json 得到的那个错误交给它，由它照原来读不到任务那样报错退出，一个字节都不写。
 * 判「不在」到真去读之间别人刚把目录建好（新建任务的 collect）：读得到、或者目录已经在了，就回头去排队拿锁，
 * 不在没拿锁时往下读（ADR-264）。
 */
export function lockTaskDir(command: string, dir: string, opts: { create: true } | { missing: (e: unknown) => never },
  env: LockEnv = hostLockEnv()): asserts dir is TaskDir {
  while (!take(0, dir, 'create' in opts, command, env)) {
    try { readFileSync(join(dir, 'task.json')) }
    catch (e) { if (!existsSync(dir) && 'missing' in opts) opts.missing(e) }
  }
}

/**
 * 拿跨任务记忆（`memory/creators.json` 所在目录）的锁，交回写记忆要的通行证；要在任务目录之后拿。
 * 拿不到（目录建不出来、写不进去、盘不支持硬链接）不结束进程，交回原因：写回记忆失败只算「没写回」，交付照常（D4.n）
 */
export function lockMemory(command: string, env: LockEnv = hostLockEnv()): MemoryPass | { unavailable: string } {
  try { take(1, dirname(writeTarget(memoryFile())), true, command, env, 'throw') }
  catch (e) { return { unavailable: e instanceof Error ? e.message : String(e) } }
  return {} as MemoryPass
}

/**
 * 拿经验库目录的锁，交回写经验库要的通行证；要在任务目录、记忆之后拿。拿不到照原样抛：
 * `lessons add` 在草稿校验过了、真要写的那一刻才调它，抛出的按保存失败报
 */
export function lockLessons(command: string, env: LockEnv = hostLockEnv()): LessonsPass {
  take(2, lessonsDir(), true, command, env, 'throw')
  return {} as LessonsPass
}

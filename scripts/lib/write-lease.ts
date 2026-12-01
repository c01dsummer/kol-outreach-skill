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
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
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
let signalsHooked = false
/** 被 Ctrl-C、SIGTERM、SIGHUP 叫停：先放锁，再拿掉自己的接收、照原来的信号结束（退出状态和没接锁时一样） */
function hookSignals(): void {
  if (signalsHooked) return
  signalsHooked = true
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const on = () => {
      while (releases.length) releases.pop()!()
      process.removeListener(sig, on)
      process.kill(process.pid, sig)
    }
    process.on(sig, on)
  }
}

const ORDER = ['任务目录', '跨任务记忆', '经验库'] as const
/** 按先后拿一把：顺序不对（先拿了记忆又来拿任务目录）当场报错 —— 那样两个命令可能各拿一半、互相等下去 */
function take(step: 0 | 1 | 2, dir: string, create: boolean, command: string, env: LockEnv): void {
  // 同一把再要一次（collect 续跑时读之前拿过，后面又按目录拿）：已经拿着，不再排队
  if (step === reached && dir === reachedDir) return
  if (step <= reached) throw new Error(`拿锁的先后不对：已经拿了${ORDER[reached]}的锁，又来拿${ORDER[step]}的（先后固定是 ${ORDER.join(' → ')}）`)
  reached = step; reachedDir = dir
  hookSignals()
  if (create) mkdirDurable(dir)
  if (!existsSync(dir)) return
  releases.push(holdLock(dir, ORDER[step], command, env))
}

/**
 * 开跑时、读任务目录之前调：拿 `dir` 的锁（拿不到就排队等），之后 `dir` 在类型上就是 `TaskDir`，可以交给
 * `task.ts` 里的读写函数。锁在进程结束时放（正常结束、`process.exit`、没接住的异常、Ctrl-C／SIGTERM／SIGHUP）。
 *
 * 目录不存在、又不要新建（`create`）时不拿锁、照常往下走：这几个命令读不到 task.json 自会照原来那样报错，
 * 一个字节都不写。
 */
export function lockTaskDir(command: string, dir: string, opts: { create?: boolean } = {}, env: LockEnv = hostLockEnv()): asserts dir is TaskDir {
  take(0, dir, opts.create === true, command, env)
}

/** 拿跨任务记忆（`memory/creators.json` 所在目录）的锁，交回写记忆要的通行证；要在任务目录之后拿 */
export function lockMemory(command: string, env: LockEnv = hostLockEnv()): MemoryPass {
  take(1, dirname(writeTarget(memoryFile())), true, command, env)
  return {} as MemoryPass
}

/** 拿经验库目录的锁，交回写经验库要的通行证；要在任务目录、记忆之后拿 */
export function lockLessons(command: string, env: LockEnv = hostLockEnv()): LessonsPass {
  take(2, lessonsDir(), true, command, env)
  return {} as LessonsPass
}

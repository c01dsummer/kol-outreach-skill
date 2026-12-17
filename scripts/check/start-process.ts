/**
 * 通用启动函数（ADR-219）：已挪过来的文件起进程都经这里（还没挪的见登记表），不直接碰 `node:child_process`（ADR-217 的闸门管着）。
 *
 * 只认一种写法：（程序, 参数数组, 选项?）。下面三种当场抛错，过了的参数原样交给 Node，一个字不改：
 * 1. 要起的程序末段是 `git`、`git.exe` —— 调 git 只许经 git 入口；看的是真要起的那个程序名，不猜。
 * 2. 选项要经 shell（`shell` 是真值，Node 自己就照真值判）—— 经 shell 起，命令串里起什么要读懂那串才知道，这里不读。
 * 3. 写法不是上面那一种（参数数组省了、选项挪到第二个位置、选项不是对象、多出第四个参数）。
 *    不替调用方把别的写法改成这一种：改写就得照 Node 每个函数各自怎么分参数去模仿，模仿不全就出错。
 *
 * 包的是 `spawn`、`spawnSync`、`execFileSync` 三个；`exec`、`execSync`、`fork`、`execFile` 不包（本仓库要挪的文件用不到，
 * 前两个只能经 shell）。函数是在调用时从模块上取的，计数预加载与观察器预加载换掉模块上的函数后照样数得到、拦得住。
 */
import cp from 'node:child_process'
import { EventEmitter } from 'node:events'
export type { ChildProcess, SpawnOptions, SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process'

import type { Readable, Writable } from 'node:stream'

import { isGitProgram } from './launch-count.js'

const SHAPE = '通用启动函数只认（程序, 参数数组, 选项）一种写法：参数数组不能省（没有就写 []），选项放第三个位置、是对象（ADR-219）'

function checked(file: unknown, rest: readonly unknown[]): readonly unknown[] {
  // 程序名不是字符串的原样交给 Node：Node 起进程前一定验程序名，不是字符串就报错、进程起不来；同时错了几个参数时先报哪个由 Node 定
  if (typeof file !== 'string') return rest
  if (isGitProgram(file)) throw new Error(`通用启动函数不起 git（${file}）：调 git 走 git 入口（ADR-219）`)
  const [args, options] = rest
  if (rest.length > 2 || !Array.isArray(args)) throw new Error(SHAPE)
  if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) throw new Error(SHAPE)
  if ((options as { shell?: unknown } | undefined)?.shell) throw new Error('通用启动函数不经 shell 起进程：去掉 shell 选项，程序与参数分开传（ADR-219）')
  return rest
}

// 类型只留带参数数组的那几种写法：省掉参数数组、选项挪到第二个位置的，编译时就报，不等跑到那一句才抛。返回类型照 Node 自己的签名
type In<T> = T extends cp.StdioPipe ? Writable : null
type Out<T> = T extends cp.StdioPipe ? Readable : null
type Std = cp.StdioNull | cp.StdioPipe
interface Spawn {
  (command: string, args: readonly string[], options?: cp.SpawnOptionsWithoutStdio): cp.ChildProcessWithoutNullStreams
  <I extends Std, O extends Std, E extends Std>(command: string, args: readonly string[], options: cp.SpawnOptionsWithStdioTuple<I, O, E>): cp.ChildProcessByStdio<In<I>, Out<O>, Out<E>>
  (command: string, args: readonly string[], options: cp.SpawnOptions): cp.ChildProcess
}
interface SpawnSync {
  (command: string, args: readonly string[]): cp.SpawnSyncReturns<NonSharedBuffer>
  (command: string, args: readonly string[], options: cp.SpawnSyncOptionsWithStringEncoding): cp.SpawnSyncReturns<string>
  (command: string, args: readonly string[], options: cp.SpawnSyncOptionsWithBufferEncoding): cp.SpawnSyncReturns<NonSharedBuffer>
  (command: string, args: readonly string[], options?: cp.SpawnSyncOptions): cp.SpawnSyncReturns<string | NonSharedBuffer>
}
interface ExecFileSync {
  (file: string, args: readonly string[]): NonSharedBuffer
  (file: string, args: readonly string[], options: cp.ExecFileSyncOptionsWithStringEncoding): string
  (file: string, args: readonly string[], options: cp.ExecFileSyncOptionsWithBufferEncoding): NonSharedBuffer
  (file: string, args: readonly string[], options?: cp.ExecFileSyncOptions): string | NonSharedBuffer
}

/**
 * 起进程的旁听（ADR-277）：需求测试拿它记下「这一组真起过哪个脚本」，核自检具名豁免里「由哪个测试组真起」那一句。
 *
 * 旁听者在**发起的那一刻**被叫一次（拿到程序与参数），交回一个「起成了」的回调；进程真起成了才叫那个回调：
 * `spawnSync` 看 Node 还回的结果上的 `pid` 是不是大于 0（Node 起不来时给 0）；`execFileSync` 正常返回就是起成了跑完了，
 * 抛错时看错误上的 `pid`；`spawn` 等 Node 发出 `spawn` 事件。
 * 分两步是为了让发起时的上下文（比如当时在跑哪一组）不被异步的那一下带到别处去。
 * 被上面三条拦下的、程序名不是字符串的，都起不成，回调不会被叫。
 * 旁听者自己出错不改调用方拿到的结果、不挡别的旁听者：各自接住，留到这一下之后再抛（`later`）。
 */
export type LaunchWatcher = (file: string, args: readonly string[]) => () => void
const watchers = new Set<LaunchWatcher>()
/** 开始旁听，交回停止旁听的函数 */
export function watchLaunches(watcher: LaunchWatcher): () => void {
  watchers.add(watcher)
  return () => { watchers.delete(watcher) }
}
// 发起时叫一遍旁听者，交回起成了要叫的那几个回调。写法不对的参数随后由 `checked` 拦下、起不成，这里只照原样转述
function announce(file: unknown, rest: readonly unknown[]): (() => void)[] {
  if (typeof file !== 'string' || watchers.size === 0) return []
  const [args] = rest
  const argv = Array.isArray(args) ? args.filter((a): a is string => typeof a === 'string') : []
  return [...watchers].flatMap(w => {
    try { return [w(file, argv)] } catch (e) { later(e); return [] }
  })
}
// 旁听者出的错不许改掉调用方拿到的东西（结果、抛出的错），也不许挡住别的旁听者：各自接住，留到这一下之后再抛 —— 不吞，测试照样整跑红
const later = (e: unknown): void => { queueMicrotask(() => { throw e }) }
/** 起成了没有：Node 还回的结果（或抛出的错误）上带着大于 0 的 `pid` */
const started = (r: unknown): boolean => {
  const pid = typeof r === 'object' && r !== null ? (r as { pid?: unknown }).pid : undefined
  return typeof pid === 'number' && pid > 0
}
const tell = (done: readonly (() => void)[]): void => {
  for (const d of done) { try { d() } catch (e) { later(e) } }
}

export const spawn: Spawn = ((file: unknown, ...rest: unknown[]) => {
  const done = announce(file, rest)
  const child = (cp.spawn as (...a: unknown[]) => cp.ChildProcess)(file, ...checked(file, rest))
  // 替身（测试里换掉的 `cp.spawn`）还回的不一定是会发事件的东西，那就当没起成
  if (done.length > 0 && child instanceof EventEmitter) child.once('spawn', () => tell(done))
  return child
}) as Spawn

export const spawnSync: SpawnSync = ((file: unknown, ...rest: unknown[]) => {
  const done = announce(file, rest)
  const result = (cp.spawnSync as (...a: unknown[]) => unknown)(file, ...checked(file, rest))
  if (started(result)) tell(done)
  return result
}) as SpawnSync

export const execFileSync: ExecFileSync = ((file: unknown, ...rest: unknown[]) => {
  const done = announce(file, rest)
  try {
    const out = (cp.execFileSync as (...a: unknown[]) => unknown)(file, ...checked(file, rest))
    tell(done)
    return out
  } catch (e) {
    // 以非 0 退出也抛：那时进程起成了，错误上带着它的 pid；起不来时 pid 是 0
    if (started(e)) tell(done)
    throw e
  }
}) as ExecFileSync

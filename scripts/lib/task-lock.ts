/**
 * 同一个任务目录（与跨任务记忆所在的目录）同时只许一个命令写；后来的排队等，轮到了照常写完
 * （ADR-260 立锁，ADR-263 需求所有者 2026-11-30 改选「排队一直等，心跳判活」）。
 *
 * 写任务目录的命令都是「读进来 → 改 → 整份写回」：两个命令交错，后写的会把先写的静默盖掉（ADR-55、ADR-66）。
 * 「写回前比对一下」堵不上：比对与替换之间有一道缝。所以照 git 的 `index.lock` 那种做法开跑先拿锁，
 * 拿到了才读写，结束时放掉。
 *
 * **拿锁是一步完成的。** 先把自己是谁写进一个只有自己用的临时文件，再硬链接成锁文件名：链接要么成了
 * （锁文件一出现就带着完整内容），要么因为已经有人拿着而失败，没有「两个都以为拿到了」的时候。
 *
 * **拿不到就排队**：在同一个目录里放一张排队条（名字里带到达时刻），按名字先后轮到；轮到了、锁空了才去拿。
 *
 * **在不在只看心跳，不看进程号**（npm 的 proper-lockfile、Kubernetes 的租约都是这个做法）：拿着锁的命令
 * 每隔几秒碰一下锁文件的修改时间，排队的命令也这样碰自己的排队条。别人只看它「有没有在动」：自己盯着它，
 * 一分钟都没动过才当它已经不在（拿锁的命令被杀、崩溃、所在容器没了）。比的是自己这边的钟表上过了多久，
 * 不拿对方写的时刻跟自己的钟比，两边的钟差多少不影响判在不在；也不读进程号与 `/proc`，别的容器（共用本机
 * 硬盘上的同一个目录）拿的锁一样判。心跳在一个单独的线程里跳：命令主线正忙着算东西、甚至在等锁时，心跳照样跳。
 *
 * **接手陈旧锁也要排他**：先一步完成地建「接手中」那个文件，建成了的再核一遍锁文件还是刚才判陈旧的那一份，
 * 才删旧建新。
 *
 * **锁被接手了的那一方要自己停下**：拿锁的命令被暂停（比如 Ctrl-Z）超过一分钟，别人会接手；它继续时，
 * 心跳线程一发现锁文件已经不是自己写的那一份，就在 stderr 说一句、把自己这个进程结束掉，不再写。
 *
 * 时间、睡眠、心跳与说话都由调用方交进来（`LockEnv`），缺省取本机；测试换成假的，或者把一分钟缩短。
 */
import { closeSync, existsSync, linkSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { EXIT } from './exit-codes.js'

/** 锁文件名：任务目录与记忆目录里都叫这个 */
export const LOCK_NAME = '.kol-lock.json'
/** 「接手中」那个文件：接手陈旧锁的那几个系统调用期间才在 */
export const TAKEOVER_NAME = `${LOCK_NAME}.takeover`
/** 排队条的名字前缀；后面接到达时刻（补齐到同样位数，按名字排就是按先后）与一段随机串 */
export const TICKET_PREFIX = `${LOCK_NAME}.queue.`
/** 锁文件的格式标记。只给人看谁拿着时用；认不出来的锁照样按心跳判，不靠它 */
export const LOCK_FORMAT = 'kol-lock/2'

/** 拿着锁（或排着队）的是谁：只给人看 */
export interface Holder {
  /** 哪个命令（collect、render……） */
  command: string
  /** 哪台机器、哪个容器（主机名） */
  host: string
  pid: number
  /** 什么时候开始拿、开始排的（ISO 时间） */
  since: string
}

export interface LockTiming {
  /** 心跳隔多久跳一次 */
  beatMs: number
  /** 盯着一个锁或排队条这么久都没动，才当它已经不在 */
  staleMs: number
  /** 排队时隔多久看一次 */
  pollMs: number
}

/** 本机用的时长：每 5 秒跳一次，一分钟没动才算不在，排队时每半秒看一次 */
export const HOST_TIMING: LockTiming = { beatMs: 5_000, staleMs: 60_000, pollMs: 500 }

/** 心跳：替登记过的文件每隔一会儿碰一下修改时间 */
export interface Beater {
  /** 开始替 `file` 跳。`kind` 是 lock 时，文件内容一旦不是 `text` 就说 `lost` 那句、结束本进程；是 ticket 时，文件不见了就照 `text` 补回去 */
  watch(file: string, text: string, kind: 'lock' | 'ticket', lost: string): void
  drop(file: string): void
}

export interface LockEnv {
  who: Omit<Holder, 'since' | 'command'>
  /** 给人看的当前时刻 */
  now(): string
  /** 只往前走的钟（毫秒），只拿来量「盯了多久」 */
  clock(): number
  /** 原地等这么久（主线停在这里，心跳在另一个线程照跳） */
  sleep(ms: number): void
  timing: LockTiming
  beat: Beater
  /** 给人看的一行（stderr） */
  say(line: string): void
}

/** 读出来的锁文件内容认不认得：格式标记是这一版、四样都在、类型都对才认；认不出只影响给人看的那句 */
export function parseHolder(text: string): Holder | null {
  let v: unknown
  try { v = JSON.parse(text) } catch { return null }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const h = v as Record<string, unknown>
  if (h.format !== LOCK_FORMAT) return null
  if (!Number.isSafeInteger(h.pid) || (h.pid as number) <= 0) return null
  if (typeof h.command !== 'string' || typeof h.host !== 'string' || typeof h.since !== 'string') return null
  return { command: h.command, host: h.host, pid: h.pid as number, since: h.since }
}

/** 给人看的「谁」：认得出说命令、主机、进程、从什么时候；认不出照实说 */
export function describe(h: Holder | null): string {
  return h === null ? '认不出是谁（锁文件不是这一版写的）' : `${h.command}（${h.host} 上的进程 ${h.pid}，${h.since} 开始）`
}

/** 一个文件此刻的样子：内容连同修改时间。两次看到的一样，就是这中间它没动过 */
interface Stamp { key: string; text: string }
function stampOf(file: string): Stamp | 'absent' {
  try {
    const text = readFileSync(file, 'utf8')
    return { key: `${statSync(file).mtimeMs}\n${text}`, text }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
    throw e
  }
}

/** 盯着几个文件：内容或修改时间一变就重新计时；按自己的钟盯满 `staleMs` 都没变，才算不在了 */
export class Watch {
  private seen = new Map<string, { key: string; since: number }>()
  private last: number | undefined
  constructor(private env: LockEnv) {}
  look(file: string): { state: 'absent' } | { state: 'live' | 'stale'; stamp: Stamp } {
    const t = this.env.clock()
    // 自己隔了半条陈旧线以上才又来看（自己被暂停过、整台机器或容器被冻住过）：这段时间对方的心跳线程多半也一起停着，
    // 量出来的「没动」不作数，全部从头盯
    if (this.last !== undefined && t - this.last > this.env.timing.staleMs / 2) this.seen.clear()
    this.last = t
    const stamp = stampOf(file)
    if (stamp === 'absent') { this.seen.delete(file); return { state: 'absent' } }
    const was = this.seen.get(file)
    if (was === undefined || was.key !== stamp.key) { this.seen.set(file, { key: stamp.key, since: t }); return { state: 'live', stamp } }
    return { state: t - was.since >= this.env.timing.staleMs ? 'stale' : 'live', stamp }
  }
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

/** 文件还是 `key` 那个样子才删：清死掉的排队条、陈旧的接手中文件，都只删自己判过的那一份 */
function removeIfStamp(file: string, key: string): void {
  const now = stampOf(file)
  if (now !== 'absent' && now.key === key) { try { unlinkSync(file) } catch { /* 已经不在了 */ } }
}

/** 文件内容还是 `text` 才删：放锁、撤排队条、清接手中文件，都只删自己写的那一份 */
function removeIfSame(file: string, text: string): void {
  let now: string
  try { now = readFileSync(file, 'utf8') } catch { return }
  if (now === text) { try { unlinkSync(file) } catch { /* 已经不在了 */ } }
}

/** 这个进程此刻拿着的锁：锁文件路径 → 自己写的那一份内容 */
const mine = new Map<string, string>()

export interface Held {
  release(): void
  /** 接手了一把陈旧锁时，那把锁原来是谁的（认不出是 null）；不是接手来的没有这一项 */
  tookOver?: Holder | null
}

/**
 * 在 `dir` 里拿锁；拿不到就排队等，轮到了才交回。拿到了交回 `release`（只删内容还是自己写的那一份锁）。
 * 目录不存在、写不进去等文件错误照原样抛 —— 那不是「有人在用」，由调用方按原来的错误处理。
 */
export function acquireLock(dir: string, command: string, env: LockEnv): Held {
  const file = join(dir, LOCK_NAME), guard = join(dir, TAKEOVER_NAME)
  // 同一个进程再拿一次自己拿着的锁，会排在自己后面永远等下去（心跳一直在跳，谁也不接手）：当场报错
  if (mine.has(file)) throw new Error(`这个进程已经拿着 ${file}，又来拿一次`)
  // 锁文件内容在拿到的那一刻现写，「从什么时候」就是拿到的时刻；每份带一个随机标记：同一进程同一时刻先后拿两次，
  // 内容也不一样，旧的那次放锁删不到新拿的那一把
  const mint = () => `${JSON.stringify({ format: LOCK_FORMAT, ...env.who, command, since: env.now(), nonce: randomBytes(8).toString('hex') })}\n`
  const quiet = spell(env.timing.staleMs)
  const lost = `✗ ${dir} 的锁被别的命令接手了：这个命令停了${quiet}以上没有心跳（比如被暂停过）。为了不和接手的那个同时写，这个命令现在停下。\n`
  const held = (text: string, tookOver?: Holder | null): Held => {
    env.beat.watch(file, text, 'lock', lost)
    mine.set(file, text)
    // 只放这一次拿到的那一把：已经放过、或者这个进程后来又拿了一把新的，这一次的放锁什么都不做（不停新那把的心跳）
    const release = () => { if (mine.get(file) !== text) return; mine.delete(file); env.beat.drop(file); removeIfSame(file, text) }
    return tookOver === undefined ? { release } : { release, tookOver }
  }
  const tickets = () => readdirSync(dir).filter(n => n.startsWith(TICKET_PREFIX)).sort()
  // 没人排队就直接试一次；有人排着就去后面排，不插队
  const first = mint()
  if (tickets().length === 0 && createWith(file, first)) return held(first)

  const ticketName = `${TICKET_PREFIX}${String(Date.now()).padStart(15, '0')}-${randomBytes(6).toString('hex')}`
  const ticket = join(dir, ticketName)
  if (!createWith(ticket, first)) throw new Error(`排队条 ${ticket} 已经有了`)
  env.beat.watch(ticket, first, 'ticket', '')
  const watch = new Watch(env)
  let said = ''
  try {
    for (;;) {
      // 排在自己前面、还在动的那些；死掉的排队条（主人被杀了）顺手清掉，不挡后面的人
      let ahead = 0
      for (const n of tickets()) {
        if (n >= ticketName) break
        const o = watch.look(join(dir, n))
        if (o.state === 'stale') removeIfStamp(join(dir, n), o.stamp.key)
        else if (o.state === 'live') ahead++
      }
      const lock = watch.look(file)
      if (ahead === 0) {
        const text = mint()
        if (lock.state === 'absent' && createWith(file, text)) return held(text)
        if (lock.state === 'stale') {
          const was = parseHolder(lock.stamp.text)
          if (takeOver(file, guard, lock.stamp.key, text, watch)) return held(text, was)
        }
      }
      const line = lock.state === 'absent'
        ? `⏳ ${dir} 前面还有 ${ahead} 个命令在排，排队等。`
        : `⏳ ${dir} 正被另一个命令用着：${describe(parseHolder(lock.stamp.text))}；排队等${ahead > 0 ? `，前面还有 ${ahead} 个在排` : ''}。它${quiet}没有心跳（被杀、崩溃）就自动接手。`
      if (line !== said) { env.say(line); said = line }
      env.sleep(env.timing.pollMs)
    }
  } finally {
    env.beat.drop(ticket)
    removeIfSame(ticket, first)
  }
}

/** 给人看的时长：整分钟说「N 分钟」，其余说「N 秒」 */
export const spell = (ms: number) => ms >= 60_000 && ms % 60_000 === 0 ? (ms === 60_000 ? '一分钟' : `${ms / 60_000} 分钟`) : `${Math.round(ms / 1000)} 秒`

/**
 * 接手判了陈旧的锁：先一步完成地建接手中文件，建成了再核一遍锁文件还是判陈旧的那一份，才删旧建新。
 * 接手中文件已经在了（别人在接手）就这次不接；它也一分钟没动（接手的那个死在半路），清掉它，下一轮再来。
 */
export function takeOver(file: string, guard: string, staleKey: string, text: string, watch: Watch): boolean {
  if (!createWith(guard, text)) {
    const g = watch.look(guard)
    if (g.state === 'stale') removeIfStamp(guard, g.stamp.key)
    return false
  }
  try {
    const now = stampOf(file)
    if (now !== 'absent' && now.key !== staleKey) return false
    // 判陈旧到这里之间锁的主人可能自己放了（它只是被暂停过）：文件已经不在不算错，照常去建
    if (now !== 'absent') { try { unlinkSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e } }
    return createWith(file, text)
  } finally { removeIfSame(guard, text) }
}

// 心跳线程：只用 Node 自带的模块、不经 tsx，以一段代码直接起。主线停在等锁、忙着算东西时它照跳。
const BEAT_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')
const watched = new Map()
parentPort.on('message', m => { if (m.drop !== undefined) watched.delete(m.drop); else watched.set(m.file, { ...m, off: new Int32Array(m.off) }) })
// 主线放锁、撤排队条时先在共享的那一格里记下「不跳了」，再删文件
const dropped = w => Atomics.load(w.off, 0) === 1
setInterval(() => {
  for (const [file, w] of watched) {
    // 记下了就不当成被人接手、也不补回去
    if (dropped(w)) { watched.delete(file); continue }
    let now = null
    // 只有「文件不在」算没了；别的读错（文件句柄用完、盘一时出错）这一跳先不判，下一跳再看
    try { now = fs.readFileSync(file, 'utf8') } catch (e) { if (e.code !== 'ENOENT') continue }
    if (now !== w.text) {
      // 读之前主线可能刚记下「不跳了」、删了文件：读完再看一眼那一格，记下了就是自己放的，不是被人接手、也不补
      if (dropped(w)) { watched.delete(file); continue }
      if (w.kind === 'lock') { try { fs.writeSync(2, w.lost) } catch {} process.kill(process.pid, 'SIGKILL') }
      if (now === null) {
        try { fs.writeFileSync(file, w.text, { flag: 'wx' }) } catch {}
        // 补的那一刻主线可能正好撤了排队条：补完再看一眼，撤了就把刚补的删掉，不留下一张没人跳的排队条
        if (dropped(w)) { try { if (fs.readFileSync(file, 'utf8') === w.text) fs.unlinkSync(file) } catch {} watched.delete(file) }
      }
      continue
    }
    try { const t = new Date(); fs.utimesSync(file, t, t) } catch {}
  }
}, workerData.beatMs)
`

/** 本机的心跳：第一次登记时起那个线程；线程不拖住进程退出 */
export function threadBeater(beatMs: number): Beater {
  let worker: Worker | undefined
  // 每个登记的文件一格共享内存：drop 时同步写 1，线程下一跳之前就看得到（消息要等线程空下来才收到，赶不上）
  const off = new Map<string, Int32Array>()
  return {
    watch: (file, text, kind, lost) => {
      if (worker === undefined) {
        // 不继承主线的启动参数（`--import tsx`、`--input-type=module` 之类会让这段代码按别的方式加载）
        worker = new Worker(BEAT_SOURCE, { eval: true, execArgv: [], workerData: { beatMs } })
        worker.unref()
        // 心跳线程死了，锁就会被别人当成没人用、接手：宁可现在停下，也不在没有心跳的锁下接着写
        worker.on('error', e => { console.error(`✗ 锁的心跳线程出错，停下不再写：${e instanceof Error ? e.message : String(e)}`); process.exit(EXIT.runtime) })
      }
      const flag = new Int32Array(new SharedArrayBuffer(4))
      off.set(file, flag)
      worker.postMessage({ file, text, kind, lost, off: flag.buffer })
    },
    drop: file => {
      const flag = off.get(file)
      if (flag === undefined) return
      Atomics.store(flag, 0, 1)
      off.delete(file)
    },
  }
}

/** 本机的 `LockEnv`；`timing` 只有测试才换 */
export const hostLockEnv = (timing: LockTiming = HOST_TIMING): LockEnv => {
  const pause = new Int32Array(new SharedArrayBuffer(4))
  return {
    who: { host: hostname(), pid: process.pid },
    now: () => new Date().toISOString(),
    clock: () => performance.now(),
    sleep: ms => { Atomics.wait(pause, 0, 0, ms) },
    timing,
    beat: threadBeater(timing.beatMs),
    say: line => console.error(line),
  }
}

/**
 * 入口用：开跑先拿 `dir` 的锁（拿不到就排队等），拿到了才读写；进程结束时（正常结束、`process.exit`、
 * 没接住的异常）放掉。接手了陈旧锁，在 stderr 说一句接手的是谁留下的。
 *
 * `dir` 不存在时不拿锁、照常往下走：这几个命令都只改已经建好的任务，读不到 task.json 自会照原来那样报；
 * 要新建目录的先建目录再调这里。别的文件错误（目录写不进去、所在的盘不支持硬链接）说成人话、
 * 以 `EXIT.runtime` 结束 —— 那时还没读写任何东西。被信号杀掉时放不了锁，留下的锁一分钟没心跳就由下一个接手。
 */
export function holdLock(dir: string, what: string, command: string, env: LockEnv = hostLockEnv()): void {
  if (!existsSync(dir)) return
  let h: Held
  try { h = acquireLock(dir, command, env) }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    const hint = code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP'
      ? '这个目录所在的盘可能不支持硬链接（有些 U 盘、网络盘）；锁要靠硬链接一步建成。' : '没有读写任何文件。'
    env.say(`✗ 拿不了${what}的锁（${join(dir, LOCK_NAME)}）：${e instanceof Error ? e.message : String(e)}\n  ${hint}`)
    process.exit(EXIT.runtime)
  }
  if (h.tookOver !== undefined) env.say(`ℹ ${what}留着一把${spell(env.timing.staleMs)}没有心跳的锁（${describe(h.tookOver)}），当它已经不在，这次接手了。`)
  process.on('exit', h.release)
}

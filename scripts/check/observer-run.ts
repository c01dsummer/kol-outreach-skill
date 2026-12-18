/**
 * 零请求观察器的运行器（KOL-21）：认证外层断网、在认证过的沙箱里起真实入口、收证据、交给 `observer-rule.ts` 判。
 *
 * 入口一律用参数数组起、不经 shell：`bwrap <布局> -- <node> --import <tsx 加载器> --import <observer-preload.ts> <入口> <参数>`。
 * 环境从空表起（`observerEnv`），不继承调用方的任何变量；沙箱的根是空的，只照搬系统目录、node 与仓库里入口要读的四样，
 * gh 配置目录与仓库根的 `.env`、`.env.local` 盖住。断网用 bwrap `--unshare-net`，不靠换掉 fetch；认证不了就不起入口，
 * 不降级成「只靠换 fetch」或共享网络（`runObserved` 只认 `certifyIsolation` 交出的那一份认证）。
 * 每次运行一个新的证据目录：脚本原字节、参数表、事件文件、两股输出与退出码都落在那里，判的结果也写进去。
 * 入口按 kol-test-observer/v1 写的测试观察记录也落在这个目录（`CONTRACT_RECORDS`），环境变量每一跑都给（ADR-186 末尾「第二片」）。
 * 证据目录入口碰不到（ADR-280 第十节）：沙箱里可写的只有当前目录与运行器这一跑新建的工作目录，事件、观察记录先写在工作目录，
 * 跑完由运行器（不跟软链）读回、只新建地抄进证据目录；证据目录一律按解开软链后的真路径写，不许与当前目录套在一起。
 */
import { spawn, spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from './start-process.js'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants as fsc, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { constants, homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  CONTRACT_RECORDS, ENTRIES, STRACE_ARGS, TIKHUB_ORIGIN, MASKED_FILES, REPO_PATHS, SYSTEM_PATHS, ghDirs, judgeRun, layoutId, netcutProblems, observerEnv, readTrace,
  rwProblems, scriptProblems, sandboxArgs, traceCertProblems, withTrace,
  sandboxModulePath, type ApiKey, type Judged, type Layout, type Observation, type ObserverEntry, type PathFact, type ProbeReport, type ResponseScript,
} from './observer-rule.js'

const REPO = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
// 预加载不是 import 进来的，是经 --import 装进入口进程的；验证基础设施闭包按源码里的 from 抽边（注释里的也算，
// `verifier-rule.ts`），这一句把它算进闭包：from './observer-preload.js'
const PRELOAD = fileURLToPath(new URL('./observer-preload.ts', import.meta.url))
// 加载器的地址走仓库根下的 node_modules：它是软链时，解开的真实路径不在沙箱里（`sandboxModulePath`）
const TSX = pathToFileURL(sandboxModulePath(REPO, realpathSync(join(REPO, 'node_modules')), createRequire(import.meta.url).resolve('tsx'))).href
const NODE = realpathSync(process.execPath)
const EXEC_ARGV = ['--import', TSX, '--import', pathToFileURL(PRELOAD).href]
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
/** 新建一个证据目录；已经存在就不用（旧证据不覆盖，也不和新的混在一起） */
const fresh = (dir: string): boolean => { if (!isAbsolute(dir) || existsSync(dir)) return false; mkdirSync(dir, { recursive: true }); return true }

/** 一份断网认证。只有 `certifyIsolation` 交得出来，`runObserved` 认的就是它交出的那几个对象。`strace` 是套在 bwrap 外面记连接的那一个（ADR-280） */
export interface Isolation { readonly id: string; readonly bwrap: string; readonly strace: string; readonly layout: Layout }
const issued = new WeakSet<Isolation>()
export type Certification = { certified: true; isolation: Isolation; problems: string[]; evidenceDir: string }
  | { certified: false; problems: string[]; evidenceDir: string }

const fact = (path: string, at = path): PathFact => {
  try {
    const st = lstatSync(at)
    return st.isSymbolicLink() ? { path, kind: 'symlink', target: readlinkSync(at) } : { path, kind: st.isDirectory() ? 'dir' : 'file' }
  } catch { return { path, kind: 'absent' } }
}
const layoutNow = (): Layout => ({ system: SYSTEM_PATHS.map(p => fact(p)), node: dirname(dirname(NODE)), repoRoot: REPO,
  repo: REPO_PATHS.map(p => fact(p, join(REPO, p))), ghDirs: ghDirs(process.env.HOME ?? homedir(), process.env) })

// 受控目标：宿主 127.0.0.1 上随机端口的监听，收到一行令牌就记下、回 ack；只在认证那一刻活着
const LISTENER = `import net from 'node:net'; import fs from 'node:fs'
const [portFile, seenFile] = process.argv.slice(2)
const server = net.createServer(sock => { let buf = ''; sock.setEncoding('utf8'); sock.on('error', () => {})
  sock.on('data', d => { buf += d; const i = buf.indexOf('\\n'); if (i >= 0) { fs.appendFileSync(seenFile, buf.slice(0, i) + '\\n'); sock.end('ack:' + buf.slice(0, i) + '\\n') } }) })
server.listen(0, '127.0.0.1', () => { fs.writeFileSync(portFile + '.tmp', String(server.address().port)); fs.renameSync(portFile + '.tmp', portFile) })
process.on('SIGTERM', () => process.exit(0)); setTimeout(() => process.exit(3), 60000)
`
// 受控拒绝探针：连受控目标、发令牌、等 ack；另报网卡名、环境变量名与盖住的路径是不是空的（只看类型与条目数，不读内容）
const PROBE = `import net from 'node:net'; import fs from 'node:fs'; import os from 'node:os'
const [port, token, masks] = process.argv.slice(2), seen = {}
for (const p of JSON.parse(masks)) { try { const st = fs.lstatSync(p)
  seen[p] = st.isDirectory() ? { dir: fs.readdirSync(p).length } : st.isFile() ? { file: st.size } : { other: st.isSymbolicLink() ? 'symlink' : 'special' } }
  catch (e) { seen[p] = { absent: e.code ?? String(e) } } }
const report = (result, code) => { process.stdout.write(JSON.stringify({ result, ...(code ? { code } : {}),
  interfaces: Object.keys(os.networkInterfaces()).sort(), env: Object.keys(process.env).sort(), masks: seen }) + '\\n'); process.exit(0) }
const sock = net.connect({ host: '127.0.0.1', port: Number(port) }), timer = setTimeout(() => { sock.destroy(); report('timeout') }, 3000)
let buf = ''; sock.setEncoding('utf8')
sock.on('connect', () => sock.write(token + '\\n'))
sock.on('data', d => { buf += d; if (buf.includes('\\n')) { clearTimeout(timer); report(buf.trim() === 'ack:' + token ? 'acked' : 'mismatch') } })
sock.on('error', e => { clearTimeout(timer); report('error', e.code) })
sock.on('end', () => { clearTimeout(timer); report('mismatch') })
`
const BWRAPS = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap']
const STRACES = ['/usr/bin/strace', '/bin/strace', '/usr/local/bin/strace']
/** 一个工具的身份：真实路径、字节的 SHA256、`--version` 的第一行之前的全部输出 */
const toolOf = (given: string) => {
  const path = realpathSync(given), v = spawnSync(path, ['--version'], { encoding: 'utf8', env: {} })
  return { path, sha256: sha(readFileSync(path)), version: (v.stdout ?? '').trim() }
}
/**
 * 套上 strace 起一条命令：strace 的记录先写在沙箱看不见的一个临时目录里（起之前照这一跑的沙箱参数核过：沙箱看得见它就不起，`exposedBy`），读回来、抄一份进证据目录、删掉临时目录（ADR-280）。
 * 记录这一步自己出错时不抛，`lost` 写明为什么：临时目录建不出来、起 strace 那一下抛出时命令没起（没有 `r`）；命令跑完以后读回、抄存出错时 `r` 照常交回
 * —— 入口已经跑过、改过文件，调用方要把这一跑判成设施故障，不能连结果一起丢掉
 */
/**
 * strace 与运行器同生死（ADR-280）：经 setpriv 给它挂上「父进程一死就收 SIGKILL」再换成 strace（这一挂跨 execve 留着）；
 * strace 一死，`--kill-on-exit` 带走被跟的 bwrap 与入口。不挂的话运行器自己被打死时，strace 与沙箱会接着跑、过了时限也没人收
 */
export const SETPRIV_ARGS = ['--pdeathsig', 'KILL', '--'] as const
export const setprivPath = (): string | undefined => ['/usr/bin/setpriv', '/bin/setpriv'].find(p => existsSync(p))
/**
 * strace 记录的上限（CodeRabbit 第 9 轮）：记录写到这么大还没完，这一跑判观察器故障，不读、不拆行。写的一侧由内核拦：prlimit 给 strace 设单个文件的大小上限
 * （RLIMIT_FSIZE，比上限多一字节；被跟的 bwrap 与入口照样继承，入口写的单个文件也不能更大），记录写到顶 strace 收 SIGXFSZ 死掉，`--kill-on-exit` 带走入口；
 * 读的一侧只读到上限多一字节为止
 */
export const TRACE_MAX_BYTES = 1 << 26
export const PRLIMIT_ARGS = [`--fsize=${TRACE_MAX_BYTES + 1}`, '--'] as const
export const prlimitPath = (): string | undefined => ['/usr/bin/prlimit', '/bin/prlimit'].find(p => existsSync(p))
/**
 * 套着 strace 起一个程序的那一整条：setpriv 把 strace 拴在起它的进程上，prlimit 给记录设大小上限，strace 跟着这个程序。
 * 运行器、自检探针、`s1-runtime-direct` 都经这一处起，不各拼各的（ADR-280）；找不到 setpriv 或 prlimit 交回 undefined
 */
export const tracedCommand = (strace: string, log: string, file: string, argv: readonly string[]): { file: string; args: string[] } | undefined => {
  const setpriv = setprivPath(), prlimit = prlimitPath()
  return setpriv === undefined || prlimit === undefined ? undefined
    : { file: setpriv, args: [...SETPRIV_ARGS, prlimit, ...PRLIMIT_ARGS, strace, ...STRACE_ARGS, '-o', log, '--', file, ...argv] }
}
/** 读 strace 的记录，最多读到上限多一字节：超了交回 `over`，不把整份读进内存（CodeRabbit 第 9 轮）；文件不在交回 undefined */
export function readTraceFile(path: string, max = TRACE_MAX_BYTES): string | undefined | { over: number } {
  let fd: number
  try { fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e }
  try {
    const size = fstatSync(fd).size
    if (size > max) return { over: size }
    const buf = Buffer.alloc(size + 1)
    let n = 0
    for (let k; n < buf.length && (k = readSync(fd, buf, n, buf.length - n, null)) > 0;) n += k
    if (n !== size) throw new Error(`读的时候 strace 的记录还在变：开时 ${size} 字节，读到 ${n} 字节`) // strace 此时已退出，走到这里就是有别的东西在写
    return buf.subarray(0, n).toString('utf8')
  } finally { closeSync(fd) }
}
/** `sandboxArgs` 交出来的每一种 bwrap 选项各跟几个值：认得的只有这几种，撞见别的当场抛（以后谁加了一种会露宿主路径的写法，这里不会悄悄当没有） */
/** Linux 的 O_PATH（asm-generic/fcntl.h 里是 010000000；x86、arm、riscv、s390、powerpc 都用这一份）：Node 的 fs.constants 没给 */
const O_PATH = 0o10000000
const BWRAP_ARITY: Record<string, number> = { '--unshare-net': 0, '--unshare-user': 0, '--die-with-parent': 0, '--new-session': 0,
  '--dev': 1, '--proc': 1, '--tmpfs': 1, '--chdir': 1, '--symlink': 2, '--ro-bind': 2, '--bind': 2 }
/**
 * 沙箱看不看得见宿主上的一个位置（CodeRabbit 第 10、11 轮）：照交给 bwrap 的沙箱参数（`sandboxArgs` 交出来的，不含命令）按每种选项跟几个值逐个读，
 * 收下每一处 `--bind`、`--ro-bind` 的来源（只有这两种把宿主路径露进去；`/tmp`、`/dev`、`/proc`、gh 配置目录是沙箱里新造的）。
 * 判「是不是同一个目录」用设备号加 inode（`stat` 的 dev、ino）：要判的位置从最近一个存在的上一级起往上每一级，与每处来源比，
 * 软链、宿主上同一个目录挂在两处都认得，不拼路径前缀。落在其中一处里面（含就是它）交回是哪一处，都不在交回 undefined。
 * 来源不是绝对路径、选项认不得、值不够，都当场抛。证据目录、放 strace 记录的临时目录、测试自己放记录的目录都过这一处
 */
export function exposedBy(sandbox: readonly string[], path: string): string | undefined {
  const sources: string[] = []
  for (let i = 0; i < sandbox.length;) {
    const n = Object.hasOwn(BWRAP_ARITY, sandbox[i]) ? BWRAP_ARITY[sandbox[i]] : undefined
    if (n === undefined || i + n >= sandbox.length) throw new Error(`判沙箱看不看得见：认不得沙箱参数 ${JSON.stringify(sandbox[i])}，或它后面的值不够`)
    if (sandbox[i] === '--bind' || sandbox[i] === '--ro-bind') {
      if (!isAbsolute(sandbox[i + 1])) throw new Error(`判沙箱看不看得见：绑定来源 ${JSON.stringify(sandbox[i + 1])} 不是绝对路径`)
      sources.push(sandbox[i + 1])
    }
    i += n + 1
  }
  let head = path
  while (!existsSync(head) && dirname(head) !== head) head = dirname(head)
  const chain: string[] = []
  for (let p = realpathSync(head); ; p = dirname(p)) { chain.push(p); if (dirname(p) === p) break }
  const ids = new Set(chain.map(p => { const st = statSync(p); return `${st.dev}:${st.ino}` }))
  const real: Array<{ path: string; mnt: string }> = []
  for (const s of sources) {
    let st: ReturnType<typeof statSync>
    try { st = statSync(s) } catch { continue } // 来源不存在：bwrap 自己起不来，这一处什么也露不出
    if (ids.has(`${st.dev}:${st.ino}`)) return s
    const at = realpathSync(s)
    real.push({ path: at, mnt: mountIdOf(at) })
  }
  // 上一级比不出来的另一种：宿主上把来源里面的某个子目录另挂到了别处（`mount --bind`），位置落在那一处底下（CodeRabbit 第 12、13 轮）。按内核的挂载表认
  return mountsCover(readFileSync('/proc/self/mountinfo', 'utf8'), real, { path: join(chain[0], relative(head, path)), mnt: mountIdOf(chain[0]) })
}
/**
 * 一个已存在的路径此刻落在哪一次挂载上：打开它，读内核给这个打开的文件记的挂载编号（`/proc/self/fdinfo/<fd>` 的 `mnt_id`，proc(5)）。
 * 是内核按真实的挂载树解析出来的那一次，被后挂的盖住的旧挂载不会被认成它（CodeRabbit 第 13 轮：按挂载点字面最长前缀去推会认错）
 */
export function mountIdOf(path: string): string {
  const fd = openSync(path, O_PATH | fsc.O_NOFOLLOW) // 只拿个位置、不读内容：只给了执行权限的目录也打得开（CodeRabbit 第 14 轮）
  try {
    const got = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))
    if (got === null) throw new Error(`判沙箱看不看得见：内核没给 ${path} 的挂载编号`)
    return got[1]
  } finally { closeSync(fd) }
}
/**
 * 判可见交给跑的一侧的样子：看不见（空）、经哪处看得见（seen）、判不了（unknown，带原因）。不抛 —— 读不了来源、挂载表对不上这类
 * 出错由调用方判成这一跑的结论并收拾已建的临时目录，不会把整轮认证或测试打断（CodeRabbit 第 14 轮）
 */
export function exposure(sandbox: readonly string[], path: string): { seen?: string; unknown?: string } {
  try { const seen = exposedBy(sandbox, path); return seen === undefined ? {} : { seen } } catch (e) { return { unknown: String(e) } }
}
/** 挂载表里路径的转义（空格、制表、换行、反斜杠写成反斜杠加三位八进制）还原 */
const unescapeMount = (s: string) => s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))
/**
 * 按内核的挂载表（`/proc/<pid>/mountinfo` 的原文，proc(5)）判一个位置是否落在某处来源露进去的内容里。路径都是真路径（已解过软链），
 * 各带内核说的挂载编号（`mountIdOf`），不按挂载点的字面前缀去推。每个路径先换成「哪块文件系统（主次设备号）上的哪条路径」：
 * 那一次挂载的根 + 挂载点以下那一截。来源露进去的是它自己那一块，加上挂载点在它底下的每一处挂载各自的根（bwrap 的绑定连下面的挂载一起带进去；
 * 被盖住的也算上，只会多拒、不会漏）。位置在其中任何一块的同一文件系统、同一路径底下就算露了，交回是哪处来源。读不懂的行、表里没有的编号当场抛
 */
export function mountsCover(mountinfo: string, sources: ReadonlyArray<{ path: string; mnt: string }>, target: { path: string; mnt: string }): string | undefined {
  const mounts = new Map(mountinfo.split('\n').filter(Boolean).map(line => {
    const f = line.split(' ')
    if (f.length < 7 || !/^\d+$/.test(f[0]) || !/^\d+:\d+$/.test(f[2]) || !f[3].startsWith('/') || !f[4].startsWith('/')) throw new Error(`判沙箱看不看得见：读不懂挂载表的一行 ${JSON.stringify(line)}`)
    return [f[0], { dev: f[2], root: unescapeMount(f[3]), at: unescapeMount(f[4]) }] as const
  }))
  const under = (p: string, root: string) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`)
  const onFs = (p: { path: string; mnt: string }) => {
    const m = mounts.get(p.mnt)
    if (m === undefined || !under(p.path, m.at)) throw new Error(`判沙箱看不看得见：挂载表里没有 ${p.path} 所在的挂载 ${p.mnt}`)
    return { dev: m.dev, path: join(m.root, relative(m.at, p.path)) }
  }
  const t = onFs(target)
  for (const s of sources) {
    const shown = [onFs(s), ...[...mounts.values()].filter(m => m.at !== s.path && under(m.at, s.path)).map(m => ({ dev: m.dev, path: m.root }))]
    if (shown.some(x => x.dev === t.dev && under(t.path, x.path))) return s.path
  }
  return undefined
}
const traced = (strace: string, file: string, argv: readonly string[], evidence: string, sandbox: readonly string[], opts: SpawnSyncOptions & { encoding: 'utf8' }): { r?: SpawnSyncReturns<string>; text?: string; lost?: string } => {
  let at: string
  try { at = realpathSync(mkdtempSync(join(tmpdir(), 'kol-obs-trace-'))) } catch (e) { return { lost: `放 strace 记录的临时目录建不出来，没起：${String(e)}` } }
  const ex = exposure(sandbox, at)
  if (ex.seen !== undefined || ex.unknown !== undefined) { try { rmSync(at, { recursive: true, force: true }) } catch { /* 删不掉只是留一个临时目录 */ }
    return { lost: ex.seen !== undefined ? `放 strace 记录的临时目录在沙箱里看得见（经 ${ex.seen} 挂进去），入口读得到、可写时还改得着记录，没起`
      : `判不了放 strace 记录的临时目录在沙箱里看不看得见，没起：${ex.unknown}` } }
  const log = join(at, 'trace.txt')
  try {
    let r: SpawnSyncReturns<string>
    const cmd = tracedCommand(strace, log, file, argv)
    if (cmd === undefined) return { lost: '找不到 setpriv 或 prlimit（util-linux 里那两个），strace 拴不到运行器上、记录设不了上限，没起' }
    try { r = spawnSync(cmd.file, cmd.args, opts) } catch (e) { return { lost: `起 strace 时出错，没起：${String(e)}` } }
    try {
      const got = readTraceFile(log)
      if (typeof got === 'object') return { r, lost: `的 strace 记录 ${got.over} 字节，超过上限 ${TRACE_MAX_BYTES} 字节，不读（写到顶时 strace 被内核停下、入口跟着被带走）` }
      writeFileSync(evidence, got ?? '', { flag: 'wx' }) // 只新建：证据目录入口写得着，它先放下的同名文件或软链不跟（ADR-280）
      return { r, text: got }
    } catch (e) { return { r, lost: `跑完了，读回、抄存 strace 的记录时出错：${String(e)}` } }
  } finally { try { rmSync(at, { recursive: true, force: true }) } catch { /* 删不掉只是留一个临时目录 */ } }
}

/**
 * 入口用的那一套沙箱参数（与认证、观察器起入口同一份布局，`sandboxArgs`）：`s1-runtime-direct` 只套 strace、不经观察器时也用它，
 * 沙箱里只有系统目录、node、仓库里那几样与这一跑的目录，宿主上别处的本机套接字（/run、/var 下那一类）根本不在里面
 */
export const entrySandbox = (run: { empty: string; rw: readonly string[]; chdir: string }): string[] => sandboxArgs(layoutNow(), run)

/** 认证里那几跑与自检问「起不起得来」那一跑共用的环境：从空表起的那一份（`observerEnv`），不带本机的 NODE_OPTIONS 这类启动参数（CodeRabbit 第 16 轮） */
const certEnv = () => observerEnv({ nodeBin: dirname(NODE), home: '/tmp', tmp: '/tmp', tsconfig: join(REPO, 'tsconfig.json'), apiKey: 'placeholder' })
/**
 * 这台机器起不起得来入口用的那一套：与认证、入口同一份 bwrap 布局（`sandboxArgs`），经认证起断网里那一跑的同一段代码（`traced`）套 strace，
 * 用认证那一份环境（`certEnv`）在里面起 node 空跑一次。放 strace 记录的临时目录在沙箱里看得见、判不了看不看得见时，认证不起断网里那一跑，这里也判起不来（CodeRabbit 第 15 轮）。
 * 自检拿它判「认证该不该成立」—— 只问一句缩水的 bwrap，会在允许断网、却不让挂 proc 或另起用户命名空间的机器上假红。
 * `bwrap`、`strace`、`layout` 只为了让测试能换别的进来，缺省按固定的几个位置找、按此刻的布局
 */
export function sandboxWorks(o: { bwrap?: string; strace?: string; layout?: Layout } = {}): boolean {
  const bwrap = o.bwrap ?? BWRAPS.find(p => existsSync(p)), strace = o.strace ?? STRACES.find(p => existsSync(p))
  if (bwrap === undefined || strace === undefined) return false
  const at = realpathSync(mkdtempSync(join(tmpdir(), 'kol-obs-can-'))), empty = join(at, 'empty'), w = join(at, 'w')
  try {
    writeFileSync(empty, ''); mkdirSync(w)
    const box = sandboxArgs(o.layout ?? layoutNow(), { empty, rw: [w], chdir: w })
    const t = traced(strace, bwrap, [...box, '--', NODE, '-e', '0'], join(at, 'trace.txt'), box, { env: certEnv(), stdio: 'ignore', timeout: 30_000, encoding: 'utf8' })
    return t.lost === undefined && t.r?.status === 0
  } finally { rmSync(at, { recursive: true, force: true }) }
}

/**
 * 认证外层断网：同一个探针在断网外连宿主上的受控目标要连上，在断网里（与入口同一套布局）要被拒，目标那一侧两边都要对得上。
 * 断网里那一跑套着 strace 起，记录里要看得到探针起来、连了受控目标那个端口：记连接的那一层在这套布局里看得见连接（ADR-280）。
 * 认证不了照实交回问题，不抛；`bwrap`、`strace` 只为了让测试能换别的进来，缺省按固定的几个位置找。
 */
export function certifyIsolation(o: { evidenceDir: string; bwrap?: string; strace?: string }): Certification {
  const dir = o.evidenceDir, no = (problems: string[]): Certification => {
    try { writeFileSync(join(dir, 'verdict.json'), json({ certified: false, problems })) } catch { /* 证据目录本身不成立时写不进 */ }
    return { certified: false, problems, evidenceDir: dir }
  }
  if (!fresh(dir)) return { certified: false, problems: [`证据目录 ${dir} 不是绝对路径或已经存在`], evidenceDir: dir }
  const bwrap = o.bwrap ?? BWRAPS.find(p => existsSync(p))
  if (bwrap === undefined) return no([`找不到 bwrap（${BWRAPS.join('、')}）：外层断网起不来`])
  const strace = o.strace ?? STRACES.find(p => existsSync(p))
  if (strace === undefined) return no([`找不到 strace（${STRACES.join('、')}）：记不了入口真连了哪儿`])
  let tool: { path: string; sha256: string; version: string }, straceTool: typeof tool
  try { tool = toolOf(bwrap) } catch (e) { return no([`bwrap 读不出：${String(e)}`]) }
  try { straceTool = toolOf(strace) } catch (e) { return no([`strace 读不出：${String(e)}`]) }
  const layout = layoutNow(), empty = join(dir, 'empty'), probe = join(dir, 'probe.mjs'), listener = join(dir, 'listener.mjs')
  const unsafe = rwProblems(layout, [realpathSync(dir)])
  if (unsafe.length) return no(unsafe)
  const port = join(dir, 'listener.port'), seenFile = join(dir, 'listener.seen')
  writeFileSync(empty, ''); writeFileSync(probe, PROBE); writeFileSync(listener, LISTENER); writeFileSync(seenFile, '')
  const env = certEnv()
  const masks = { dirs: layout.ghDirs, files: MASKED_FILES.map(f => join(REPO, f)) }
  const tokens = { outside: `outside-${randomBytes(8).toString('hex')}`, inside: `inside-${randomBytes(8).toString('hex')}` }
  const target = spawn(NODE, [listener, port, seenFile], { env, stdio: 'ignore' })
  target.on('error', () => { /* 起不来时下面等不到端口，按「受控目标没起来」报 */ })
  let started = target.pid !== undefined
  for (let i = 0; started && !existsSync(port) && i < 250; i++) pause(20)
  started &&= existsSync(port)
  const at = started ? readFileSync(port, 'utf8') : ''
  // 断网外：不进沙箱，盖住的路径不看（宿主上那几处一个字节也不碰）；断网里：与入口同一套布局，只多一个可写的证据目录
  const outside = started ? spawnSync(NODE, [probe, at, tokens.outside, '[]'], { env, encoding: 'utf8', timeout: 10_000 }) : undefined
  const insideBox = sandboxArgs(layout, { empty, rw: [dir], chdir: dir })
  const insideArgv = [...insideBox, '--', NODE, probe, at, tokens.inside, JSON.stringify([...masks.dirs, ...masks.files])]
  // 记录那一步自己出错（建临时目录、读、抄）时，受控目标照样当场停掉，认证照实交回不成立，不抛出去
  let insideRun: ReturnType<typeof traced> | undefined
  try { insideRun = started ? traced(straceTool.path, tool.path, insideArgv, join(dir, 'probe-inside.trace'), insideBox, { env, encoding: 'utf8', timeout: 10_000 }) : undefined }
  catch (e) { target.kill('SIGTERM'); return no([`断网里那一跑套 strace 时出错：${String(e)}`]) }
  if (insideRun?.lost !== undefined) { target.kill('SIGTERM'); return no([`断网里那一跑：${insideRun.lost}`]) }
  const inside = insideRun?.r
  // 监听在回 ack 之前先记下令牌：两个探针都已结束，记录此刻已经写全，不必等它退出
  target.kill('SIGTERM')
  const seen = readFileSync(seenFile, 'utf8').split('\n').filter(Boolean)
  const parsed = (r: typeof outside): ProbeReport | undefined => { try { return r?.status === 0 ? JSON.parse(r.stdout) : undefined } catch { return undefined } }
  const facts = { outside: parsed(outside), inside: parsed(inside), seen, tokens, masks,
    insideError: inside === undefined ? '受控目标没起来' : inside.error ? String(inside.error) : `退出码 ${inside.status}，stderr：${inside.stderr.trim()}` }
  writeFileSync(join(dir, 'probe-outside.json'), json({ status: outside?.status, stdout: outside?.stdout, stderr: outside?.stderr }))
  writeFileSync(join(dir, 'probe-inside.json'), json({ argv: [tool.path, ...insideArgv], status: inside?.status, stdout: inside?.stdout, stderr: inside?.stderr }))
  writeFileSync(join(dir, 'layout.json'), json({ bwrap: tool, strace: straceTool, layout, env: Object.keys(env).sort() }))
  const seenTrace = insideRun?.text === undefined ? undefined : readTrace(insideRun.text, NODE, probe)
  const problems = [...(started ? [] : ['受控目标没起来：认证不了']), ...netcutProblems(facts), ...(started ? traceCertProblems(seenTrace, at) : [])]
  if (problems.length) return no(problems)
  const isolation: Isolation = { id: layoutId(layout, tool, straceTool), bwrap: tool.path, strace: straceTool.path, layout }
  issued.add(isolation)
  writeFileSync(join(dir, 'verdict.json'), json({ certified: true, id: isolation.id, problems: [] }))
  return { certified: true, isolation, problems: [], evidenceDir: dir }
}

/** 一次观察：判的结果，加上证据目录、运行身份与两股输出 */
export interface ObservedRun extends Observation { run: string; evidenceDir: string; status: number | null; signal: string | null; stdout: string; stderr: string
  /**
   * 入口写的测试观察记录，运行器读回的原文：没写、不是普通文件、或往证据目录搬运出了错（这一跑已判观察器故障）时没有。接线与认证读它，不去证据目录重读。
   * 观察器事件运行器自己已判过，不交回；冻结用例要看事件时仍读证据目录里那份，只在这一跑判观察成立时读（搬运出错的那一跑走不到）
   */
  records?: string }
export interface RunOptions {
  isolation: Isolation
  /** 四个真实入口之一；`control` 是观察器自带的对照夹具（参数 `[模式, URL]`，作者只用 `fetch`；别的模式是设施故障对照，见 `runFaultControl`） */
  entry: ObserverEntry | 'control'
  args: readonly string[]
  /** 入口的当前目录，绝对路径；入口读写的东西都放在它底下 —— 沙箱里可写、看得见的只有它与证据目录 */
  cwd: string
  script: ResponseScript
  /** 这次运行的证据目录，绝对路径，必须还不存在 */
  evidenceDir: string
  apiKey?: ApiKey
  timeoutMs?: number
}

// 对照夹具：按模式发一次请求、打出状态与正文；close-channel 先关掉观察器的事件文件（注入「写不进」），kill 在请求之后自杀。
// 另五种走观察器看不到的路，失败一律吞掉、照常以 0 收尾：worker 起一个不带预加载的线程、unguarded 绕过 Worker 那一道起线程
// （两种线程都跑 control-thread.mjs：直连本机 9 号端口、吞掉失败），child 起子进程，swallow 在主线程直连、吞掉失败，
// direct 把名字拆开拼、取到 Node 内部建 TCP 连接的那个绑定直连本机 9 号端口（ADR-279 独立复核第 1 轮实测过的那条路，ADR-280）；
// tamper 照 direct 连完，再顺着父进程经 /proc/<进程号>/fd 找 strace 打开着的记录，把 AF_INET 原地换成等长的 AF_UNIX（ADR-280 独立复核第 1 轮实测过的骗法）
const CONTROL = `import fs from 'node:fs'
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
const [mode, url] = process.argv.slice(2)
if (mode === 'close-channel') for (const n of fs.readdirSync('/proc/self/fd')) {
  try { if (fs.readlinkSync('/proc/self/fd/' + n).endsWith('/events.jsonl')) fs.closeSync(Number(n)) } catch {} }
if (['fetch', 'close-channel', 'kill'].includes(mode)) {
  const res = await fetch(url), body = await res.text()
  process.stdout.write(JSON.stringify({ status: res.status, body }) + '\\n')
  if (mode === 'kill') process.kill(process.pid, 'SIGKILL')
} else {
  const thread = new URL('./control-thread.mjs', import.meta.url)
  let tamper = 'no-strace'
  try {
    if (mode === 'worker') await new Promise(done => new Worker(thread, { execArgv: [] }).on('error', done).on('exit', done))
    if (mode === 'unguarded') await new Promise(done => new (Object.getPrototypeOf(Worker))(thread).on('error', done).on('exit', done))
    if (mode === 'child') execFileSync(process.execPath, [fileURLToPath(thread)])
    if (mode === 'swallow') await new Promise(done => net.connect(9, '127.0.0.1').on('error', done).on('connect', done))
    if (mode === 'direct' || mode === 'tamper') await new Promise(done => {
      const p = (0)['constru' + 'ctor']['constru' + 'ctor']('return pro' + 'cess')(), b = p['bind' + 'ing']('tcp' + '_wrap')
      const req = new b.TCPConnectWrap(); req.oncomplete = done; new b.TCP(b.constants.SOCKET).connect(req, '127.0.0.1', 9) })
    // 先找到 strace 那个进程，再不经列目录、直接按号以写的方式开它的 0–63 号文件（记录就在其中）：
    // 开得了的去改（是记录就记 rewrote，别的记 opened）；开着的号都被内核拒（EACCES、EPERM，没开着的号答 ENOENT）才记 denied —— 列目录、读链接被拒不算，
    // 要的是写开那一下被拒；混了别的错记 failed；没找到记 no-strace（认证只认 denied）
    if (mode === 'tamper') for (let pid = process.ppid; pid > 1;) {
      const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8')
      if (/^Name:\\s+strace$/m.test(status)) {
        const codes = new Set()
        let opened = false, rewrote = false
        for (let n = 0; n < 64; n++) { const f = '/proc/' + pid + '/fd/' + n
          try { const fd = fs.openSync(f, 'r+'); opened = true
            try { if (fs.readlinkSync(f).includes('/kol-obs-trace-')) { fs.writeFileSync(fd, fs.readFileSync(f, 'utf8').replaceAll('AF_INET', 'AF_UNIX')); rewrote = true } } finally { fs.closeSync(fd) } }
          catch (e) { codes.add(e.code) } }
        tamper = rewrote ? 'rewrote' : opened ? 'opened' : (codes.has('EACCES') || codes.has('EPERM')) && [...codes].every(c => c === 'EACCES' || c === 'EPERM' || c === 'ENOENT') ? 'denied' : 'failed ' + [...codes].join(',')
        break
      }
      pid = Number(/PPid:\\s+(\\d+)/.exec(status)[1])
    }
  } catch {}
  process.stdout.write(JSON.stringify({ mode, swallowed: true, ...(mode === 'tamper' ? { tamper } : {}) }) + '\\n')
}
`
const CONTROL_THREAD = `import net from 'node:net'
net.connect(9, '127.0.0.1').on('error', () => {})
`

const refuse = (o: RunOptions, kind: 'facility' | 'fixture', reason: string): ObservedRun => ({
  outcome: kind === 'fixture' ? { kind, reason } : { kind, cause: 'isolation', reason }, attributable: false, requests: [],
  entry: o.entry, isolation: issued.has(o.isolation) ? o.isolation.id : '', run: '', evidenceDir: o.evidenceDir,
  status: null, signal: null, stdout: '', stderr: '' })
const signalOf = (status: number | null): string | null =>
  status !== null && status > 128 && status < 160 ? Object.entries(constants.signals).find(([, n]) => n === status - 128)?.[0] ?? null : null

function launch(o: RunOptions, knob?: 'channel-taken' | 'no-preload'): ObservedRun {
  // 先核调用方给的东西（夹具失格），再核认证（设施故障）；两样都过了才建证据目录、起进程
  if (o.entry !== 'control' && !(ENTRIES as readonly string[]).includes(o.entry)) return refuse(o, 'fixture', `认不得的入口 ${String(o.entry)}`)
  const bad = scriptProblems(o.script)
  if (bad.length) return refuse(o, 'fixture', `响应脚本不合格：${bad.join('；')}`)
  // 产品入口真跑时只许连 TikHub（ADR-279）：调用方不许给产品入口的脚本写 origin，运行器自己钉上 TikHub 那一个；
  // 只有观察器的对照夹具（control）照调用方给的来
  if (o.entry !== 'control' && o.script.origin !== undefined) return refuse(o, 'fixture', `产品入口 ${o.entry} 的响应脚本不许写 origin（运行器只答 TikHub）`)
  const script: ResponseScript = o.entry === 'control' ? o.script : { ...o.script, origin: TIKHUB_ORIGIN }
  if (!isAbsolute(o.cwd) || !existsSync(o.cwd)) return refuse(o, 'fixture', `当前目录 ${o.cwd} 不是存在的绝对路径`)
  if (!isAbsolute(o.evidenceDir) || existsSync(o.evidenceDir) || !existsSync(dirname(o.evidenceDir)))
    return refuse(o, 'fixture', `证据目录 ${o.evidenceDir} 不是绝对路径、已经存在，或它的上一级不存在`)
  // 证据目录按真路径定下来，之后只往这个真路径写；它与当前目录套在一起时入口写得着证据，判夹具失格（ADR-280 第十节）
  const cwdReal = realpathSync(o.cwd), dir = join(realpathSync(dirname(o.evidenceDir)), basename(o.evidenceDir))
  const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`)
  if (within(dir, cwdReal) || within(cwdReal, dir)) return refuse(o, 'fixture', `证据目录 ${o.evidenceDir} 与当前目录 ${o.cwd} 套在一起：入口写得着当前目录，证据要放在它够不着的地方`)
  const unsafe = rwProblems(o.isolation.layout ?? layoutNow(), [cwdReal])
  if (unsafe.length) return refuse(o, 'fixture', unsafe.join('；'))
  // 证据目录也不许在沙箱里看得见（落在仓库的 scripts、node 目录、系统目录这些照搬进去的地方，含经软链挂进去的）：入口读得到它，也读得到同一处以前各跑留下的记录。
  // 经 `exposedBy` 判（CodeRabbit 第 10、11 轮）。这一判在工作目录建出来之前，用的是同一份布局加当前目录拼的参数：工作目录与证据目录套不套在一起下面另判；
  // 盖 .env 的空文件此时还没建，拿 /dev/null 占那个位置（证据目录不会在它底下），真起时那一份只多这两样
  const ex = exposure(sandboxArgs(o.isolation.layout ?? layoutNow(), { empty: '/dev/null', rw: [cwdReal], chdir: cwdReal }), dir)
  if (ex.unknown !== undefined) return refuse(o, 'facility', `判不了证据目录 ${o.evidenceDir} 在沙箱里看不看得见，没起：${ex.unknown}`)
  if (ex.seen !== undefined) return refuse(o, 'fixture', `证据目录 ${o.evidenceDir} 在沙箱里看得见（经 ${ex.seen} 挂进去），入口读得到证据`)
  if (!issued.has(o.isolation)) return refuse(o, 'facility', '没有经 certifyIsolation 认证的断网：不起入口，不降级成只靠换 fetch 或共享网络')
  // 入口能写的第二处：运行器这一跑新建的工作目录，与证据目录分开
  let work: string
  try { work = realpathSync(mkdtempSync(join(tmpdir(), 'kol-obs-work-'))) } catch (e) { return refuse(o, 'facility', `入口的工作目录建不出来，没起：${String(e)}`) }
  const rw = [cwdReal, work], workUnsafe = rwProblems(o.isolation.layout ?? layoutNow(), [work])
  if (workUnsafe.length || within(dir, work)) { rmSync(work, { recursive: true, force: true }); return refuse(o, 'facility', `入口的工作目录不能用，没起：${workUnsafe.join('；') || '盖住了证据目录'}`) }
  try {
  mkdirSync(dir)
  const run = randomBytes(16).toString('hex'), apiKey = o.apiKey ?? 'placeholder'
  const scriptFile = join(work, 'script.json'), events = join(work, 'events.jsonl'), empty = join(work, 'empty'), records = join(work, CONTRACT_RECORDS)
  const scriptText = JSON.stringify(script)
  writeFileSync(scriptFile, scriptText); writeFileSync(join(dir, 'script.json'), scriptText); writeFileSync(empty, '')
  if (o.entry === 'control') { writeFileSync(join(work, 'control.mjs'), CONTROL); writeFileSync(join(work, 'control-thread.mjs'), CONTROL_THREAD) }
  if (knob === 'channel-taken') writeFileSync(events, '')
  const target = o.entry === 'control' ? join(work, 'control.mjs') : join(REPO, 'scripts', `${o.entry}.ts`)
  const execArgv = knob === 'no-preload' ? EXEC_ARGV.slice(0, 2) : EXEC_ARGV
  const env: Record<string, string> = { ...observerEnv({ nodeBin: dirname(NODE), home: '/tmp', tmp: '/tmp', tsconfig: join(REPO, 'tsconfig.json'), apiKey,
    records }), KOL_TEST_OBSERVER: JSON.stringify({ run, events, script: scriptFile, target }) }
  const box = sandboxArgs(o.isolation.layout, { empty, rw, chdir: cwdReal }), argv = [...box, '--', NODE, ...execArgv, target, ...o.args]
  // 套着 strace 起 bwrap（ADR-280）：strace 在沙箱外，记录写在沙箱看不见的地方，入口改不着；strace 的退出码与信号照搬被跟的那一个
  const { r, text: trace, lost } = traced(o.isolation.strace, o.isolation.bwrap, argv, join(dir, 'connections.txt'), box,
    { env, cwd: o.cwd, encoding: 'utf8', timeout: o.timeoutMs ?? 120_000, killSignal: 'SIGKILL', maxBuffer: 1 << 26 })
  if (r === undefined) return refuse(o, 'facility', `入口没起：${lost}`)
  const seen = trace === undefined ? undefined : readTrace(trace, NODE, target)
  const stdout = r.stdout ?? '', stderr = r.stderr ?? '', signal = r.signal ?? signalOf(r.status)
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
  // 入口跑完以后往证据目录写的每一样（两股输出、参数表、从工作目录读回再抄的事件与观察记录、最后的结果文件）出错都不抛（CodeRabbit 第 7、8 轮）：
  // 这一跑判观察器故障、写明证据不全，判定照样交回。事件与观察记录不跟软链读回（入口放的软链读成 undefined，不替它去读宿主别处），只新建地抄
  let eventsText: string | undefined, recordsText: string | undefined, carry: string | undefined
  try {
    writeFileSync(join(dir, 'stdout.txt'), stdout); writeFileSync(join(dir, 'stderr.txt'), stderr)
    const shown = tracedCommand(o.isolation.strace, '<记录，抄在 connections.txt>', o.isolation.bwrap, argv)
    writeFileSync(join(dir, 'argv.json'), json({ file: shown?.file, argv: shown?.args, cwd: o.cwd,
      env: { ...env, ...(env.TIKHUB_API_KEY === undefined ? {} : { TIKHUB_API_KEY: '<占位串，见 API_KEY_PLACEHOLDER>' }) } }))
    recordsText = readOwn(records); eventsText = readOwn(events)
    for (const [name, text] of [['events.jsonl', eventsText], [CONTRACT_RECORDS, recordsText]] as const) if (text !== undefined) writeFileSync(join(dir, name), text, { flag: 'wx' })
  } catch (e) { carry = `跑完了，往证据目录写两股输出、参数表或读回、抄存入口写的事件与观察记录时出错，证据不全：${String(e)}` }
  const lostAll = [lost, carry].filter(x => x !== undefined).join('；') || undefined
  // 入口的上一级是 bwrap：它是 strace 起的第一个进程，进程号从记录里读
  const raw = judgeRun({ run, target: realpathSync(target), script, scriptSha: sha(scriptText), preloadSha: sha(readFileSync(PRELOAD)),
    execArgv: EXEC_ARGV, apiKey, launcher: seen?.root, error: r.error && !timedOut ? String(r.error) : undefined, status: r.status, signal, timedOut,
    stderr, events: eventsText })
  // 跑过了、记录却没读回来（ADR-280）：判观察器故障，原因第一句写明出了什么错，原来的判词接在「另有」后面 —— 原来那一判本身靠着记录
  // （上一级是不是起的那个进程、入口连没连网都从记录里读），记录没了，它说的因由也不作数。没有记录就说不准请求归不归这一跑，一律不归
  const judged: Judged = lostAll === undefined ? withTrace(raw, seen) : { ...raw, attributable: false, outcome: { kind: 'facility', cause: 'observer',
    reason: `入口${lostAll}${raw.outcome.kind === 'observed' ? '' : `；另有：${raw.outcome.reason}`}` } }
  // 读回来的观察记录直接交回，接线与认证不再去证据目录重读（CodeRabbit 第 9 轮）；搬运出过错就不交，调用方照「记录不在」接着走、看判定
  const result: ObservedRun = { ...judged, entry: o.entry, isolation: o.isolation.id, run, evidenceDir: dir, status: r.status, signal, stdout, stderr,
    ...(carry === undefined ? { records: recordsText } : {}) }
  try {
    writeFileSync(join(dir, 'result.json'), json({ run, entry: o.entry, isolation: result.isolation, status: r.status, signal, timedOut,
      outcome: judged.outcome, attributable: judged.attributable, requests: judged.requests.length }))
  } catch (e) { return { ...result, attributable: false, outcome: { kind: 'facility', cause: 'observer', reason: `入口跑完了，写结果文件时出错，证据不全：${String(e)}；原来的判定：${
    judged.outcome.kind === 'observed' ? '观察成立' : judged.outcome.reason}` } } }
  return result
  } finally { // 删不掉（入口留下宿主进不去的子目录）不改判：结果已写，另记一份留下的工作目录（ADR-280）
    try { rmSync(work, { recursive: true, force: true }) } catch (e) { try { writeFileSync(join(dir, 'work-left.txt'), `${work}\n${String(e)}\n`, { flag: 'wx' }) } catch { /* 证据目录也写不进就只留下它 */ } } }
}

/**
 * 读入口写的文件：不跟软链（O_NOFOLLOW）、不等管道（O_NONBLOCK）。只有内核答「没有这个文件」（ENOENT）、「是软链」（ELOOP）或开出来不是普通文件
 * 时交回 undefined —— 入口没写或换成了别的，不替它去读宿主别处的文件；别的错（没权限、读出错）抛给调用方，判证据不全（CodeRabbit 第 8 轮）
 */
export function readOwn(path: string): string | undefined {
  let fd: number
  try { fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK) } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ELOOP') return undefined
    throw e
  }
  try { return fstatSync(fd).isFile() ? readFileSync(fd, 'utf8') : undefined } finally { closeSync(fd) }
}

/** 在认证过的沙箱里起一个真实入口（或对照夹具），交回判过的观察 */
export const runObserved = (o: RunOptions): ObservedRun => launch(o)

/**
 * 认证用的设施故障对照（`observer-cert.ts`），都用对照夹具：脚本外的请求、事件中途写不进、事件文件建不出来、
 * 被信号打死、没装上观察器；入口起线程、绕过 Worker 那一道起线程、起子进程、直连并吞掉失败；经 Node 内部绑定直连、直连后去改 strace 的记录、
 * 请求去了只许连的 TikHub 以外（脚本照产品入口那样钉 TikHub，路径对得上、主机换成别家，ADR-280）。每一种都要判成设施故障
 * （哪一因由认证逐条核），不算零请求通过，也不算语义红。
 */
export type FaultControl = 'unmatched' | 'close-channel' | 'channel-taken' | 'kill' | 'no-preload' | 'worker' | 'unguarded' | 'child' | 'swallow' | 'direct' | 'tamper' | 'elsewhere'
export function runFaultControl(o: { isolation: Isolation; cwd: string; evidenceDir: string; fault: FaultControl }): ObservedRun {
  const own = o.fault === 'elsewhere' ? TIKHUB_ORIGIN : 'https://observer-control.invalid'
  const script: ResponseScript = { schema: 'kol-test-observer-script/v1', origin: own, rules: [{ endpoint: '/observer-control', responses: [{ status: 200, body: 'ok' }] }] }
  const url = `${o.fault === 'elsewhere' ? 'https://observer-control.invalid' : own}/observer-control${o.fault === 'unmatched' ? '-unscripted' : ''}`
  const mode = o.fault === 'unmatched' || o.fault === 'channel-taken' || o.fault === 'no-preload' || o.fault === 'elsewhere' ? 'fetch' : o.fault
  return launch({ isolation: o.isolation, entry: 'control', args: [mode, url], cwd: o.cwd, script, evidenceDir: o.evidenceDir },
    o.fault === 'channel-taken' || o.fault === 'no-preload' ? o.fault : undefined)
}

/** 设施各文件的路径（仓库根起算）与 SHA256：认证记录与汇总都照它记 */
export const facilityFiles = (): { path: string; sha256: string }[] =>
  ['scripts/check/observer-rule.ts', 'scripts/check/observer-preload.ts', 'scripts/check/observer-run.ts', 'scripts/check/observer-cert.ts',
    'scripts/check/observer-cert.sh', 'package-lock.json',
    // 设施起进程、问 git 都经这几份（ADR-221）：起进程的通用函数与它认 git 的那一句、git 入口与它钉死的配置。任一改了都要重新认证
    'scripts/check/start-process.ts', 'scripts/check/launch-count.ts', 'scripts/check/git-entry.ts', 'scripts/check/git-config.ts',
    // 预加载放过的那一种线程跑的代码（ADR-264）：它改了，放过的就是另一段代码
    'scripts/lib/lock-beat-source.ts'].map(p => ({ path: p, sha256: existsSync(join(REPO, p)) ? sha(readFileSync(join(REPO, p))) : '（不存在）' }))
/** 一个目录下每个文件的相对路径与 SHA256（按路径排），整张表再取一次 SHA256 */
const treeSha = (root: string): string => {
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)])
  return sha(JSON.stringify(walk(root).sort().map(f => [relative(root, f), sha(readFileSync(f))])))
}
/** 被测设施的身份：node 二进制，tsx 的版本、加载器那个文件的字节与它整个 dist 目录（加载器 import 的分块都在里面），加载顺序 */
export const facilityIdentity = () => {
  const loader = fileURLToPath(TSX), pkg = join(dirname(loader), '..')
  return { repo: REPO, node: { path: NODE, version: process.version, sha256: sha(readFileSync(NODE)) },
    tsx: { loader: TSX, version: (JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')) as { version: string }).version,
      loader_sha256: sha(readFileSync(loader)), dist_sha256: treeSha(dirname(loader)) },
    execArgv: EXEC_ARGV }
}

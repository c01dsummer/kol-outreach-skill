/**
 * 零请求观察器的判定（KOL-21，ADR-70 末尾「KOL-21 零请求观察器与外层断网」一节）：响应脚本的格式与应答、
 * 事件文件读回、一次观察归到哪一档、零请求断言的四档结论、外层断网探针的认证、入口进程只拿的白名单环境、
 * 沙箱布局与它的参数；另有测试观察的记录文件（契约 kol-test-observer/v1）读回（ADR-186 末尾「第二片」）。
 *
 * **纯函数**：不起进程、不读写文件。起进程与落盘在 `observer-run.ts`，入口进程里装钩子、写事件的那一半在
 * `observer-preload.ts`。判据一律偏向「我不知道」：读不全、对不上、缺一项，都不判零请求通过（`process/README.md`
 * 总纲）；设施故障既不算零请求通过，也不算语义红（`process/4-VERIFY.md`「推论」第三条）。
 */
import { createHash } from 'node:crypto'
import { posix } from 'node:path'

export const SCRIPT_SCHEMA = 'kol-test-observer-script/v1'
/** 观察器自己叫停入口时的退出码：脚本外的请求、事件写不进、钩子被换或绕过 */
export const OBSERVER_EXIT = 97
/** 观察器叫停时打到 stderr 的那一行的开头 */
export const OBSERVER_MARK = '[kol-test-observer]'
export const ENTRIES = ['probe', 'collect', 'enrich', 'render'] as const
export type ObserverEntry = typeof ENTRIES[number]
/** 按契约不发请求的入口：阳性对照可以用观察器自带的对照夹具（同一拦截点），入口自己的 armed 仍逐次核 */
export const FIXTURE_POSITIVE: readonly ObserverEntry[] = ['render']

export type ScriptResponse =
  | { status: number; headers?: Record<string, string>; body?: string; body_base64?: string; body_read?: 'fail' }
  | { connect: 'fail' }
export interface ScriptRule { method?: string; endpoint: string; query?: Record<string, string>; responses: ScriptResponse[] }
/**
 * 产品入口真跑时只许连的那一个 origin（ADR-279，S1.a 运行时那一半）。脚本写了 `origin`，别的 origin 的请求一律当脚本外的请求叫停；
 * 没写的不限（观察器自己的对照夹具用）。产品入口的脚本由运行器钉上这一个，调用方自己写了就当夹具失格不起（`observer-run.ts`）
 */
export const TIKHUB_ORIGIN = 'https://api.tikhub.io'
// 加载这一刻的 URL 与它取 origin 的读取器（ADR-280）：预加载在入口代码之前加载本文件，入口后来换掉全局的 URL 或改它原型上的 origin，
// 这里比的仍是原装的那一份 —— 同 Node 自己内部用的 primordials 做法
const PristineURL = URL, apply = Reflect.apply, originGetter = Object.getOwnPropertyDescriptor(URL.prototype, 'origin')!.get!
/** 一个地址的 origin，用加载这一刻原装的 URL 算；解不出就抛，同 `new URL` */
export const originOf = (href: string): string => apply(originGetter, new PristineURL(href), []) as string
export interface ResponseScript { schema: typeof SCRIPT_SCHEMA; origin?: string; rules: ScriptRule[] }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const strMap = (v: unknown): boolean => isObj(v) && Object.values(v).every(x => typeof x === 'string')
const extra = (v: Record<string, unknown>, keys: readonly string[], at: string): string[] =>
  Object.keys(v).filter(k => !keys.includes(k)).map(k => `${at} 多出的键 ${k}`)
const NULL_BODY = [204, 205, 304]
const methodOf = (r: { method?: unknown }): string => typeof r.method === 'string' ? r.method : 'GET'

function responseProblems(r: unknown, at: string): string[] {
  if (!isObj(r)) return [`${at} 不是对象`]
  if ('connect' in r) return r.connect === 'fail' && Object.keys(r).length === 1 ? [] : [`${at} 连接失败只写 {"connect":"fail"}`]
  const out = extra(r, ['status', 'headers', 'body', 'body_base64', 'body_read'], at)
  const status = r.status
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 599) out.push(`${at}.status 要是 200–599 的整数`)
  if (r.headers !== undefined && !strMap(r.headers)) out.push(`${at}.headers 的值要是字符串`)
  if (r.body !== undefined && typeof r.body !== 'string') out.push(`${at}.body 要是字符串`)
  if (r.body_base64 !== undefined && (typeof r.body_base64 !== 'string' || r.body_base64.length % 4 !== 0
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(r.body_base64))) out.push(`${at}.body_base64 不是 base64`)
  if (r.body !== undefined && r.body_base64 !== undefined) out.push(`${at} 的 body 与 body_base64 只能写一个`)
  if (NULL_BODY.includes(status as number) && (r.body !== undefined || r.body_base64 !== undefined || r.body_read !== undefined))
    out.push(`${at} 状态 ${String(status)} 不带正文`)
  if (r.body_read !== undefined && r.body_read !== 'fail') out.push(`${at}.body_read 只能是 "fail"`)
  return out
}

/** 两条规则能不能命中同一个请求：方法、端点相同，查询条件里没有一个键要的值互斥 */
function overlap(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (methodOf(a) !== methodOf(b) || a.endpoint !== b.endpoint) return false
  const qa = isObj(a.query) ? a.query : {}, qb = isObj(b.query) ? b.query : {}
  return Object.keys(qa).every(k => !(k in qb) || qa[k] === qb[k])
}

/** 一份响应脚本哪里不合格，空数组才能用。歧义（两条规则能命中同一个请求）在这里就拦下，运行时不会有 */
export function scriptProblems(value: unknown): string[] {
  if (!isObj(value)) return ['脚本不是对象']
  const out = extra(value, ['schema', 'origin', 'rules'], '脚本')
  if (value.origin !== undefined && (typeof value.origin !== 'string' || !URL.canParse(value.origin) || new URL(value.origin).origin !== value.origin))
    out.push('origin 要写成一个 origin（协议加主机，不带路径）')
  if (value.schema !== SCRIPT_SCHEMA) out.push(`schema 不是 ${SCRIPT_SCHEMA}`)
  if (!Array.isArray(value.rules)) return [...out, 'rules 不是数组']
  const rules = value.rules as unknown[]
  rules.forEach((rule, i) => {
    const at = `rules[${i}]`
    if (!isObj(rule)) { out.push(`${at} 不是对象`); return }
    out.push(...extra(rule, ['method', 'endpoint', 'query', 'responses'], at))
    if (rule.method !== undefined && (typeof rule.method !== 'string' || !/^[A-Z]+$/.test(rule.method))) out.push(`${at}.method 要写大写的方法名`)
    if (typeof rule.endpoint !== 'string' || !rule.endpoint.startsWith('/') || /[?#]/.test(rule.endpoint)) out.push(`${at}.endpoint 要以 / 开头、不带查询`)
    if (rule.query !== undefined && !strMap(rule.query)) out.push(`${at}.query 的值要是字符串`)
    if (!Array.isArray(rule.responses) || rule.responses.length === 0) out.push(`${at}.responses 要是非空数组`)
    else rule.responses.forEach((r, j) => out.push(...responseProblems(r, `${at}.responses[${j}]`)))
  })
  for (let i = 0; i < rules.length; i++) for (let j = i + 1; j < rules.length; j++) {
    const a = rules[i], b = rules[j]
    if (isObj(a) && isObj(b) && overlap(a, b)) out.push(`rules[${i}] 与 rules[${j}] 能命中同一个请求`)
  }
  return out
}

export type Refusal = 'unmatched' | 'exhausted' | 'ambiguous'
export type Answer = { rule: number; index: number; response: ScriptResponse } | { refused: Refusal; rule: number | null }

/** 一个请求由脚本里哪一条、第几个响应来答。`used` 是每条规则已答过几次，由调用方保管、答了才加一 */
export function answer(script: ResponseScript, used: readonly number[], method: string, url: string): Answer {
  const u = new URL(url)
  // 脚本写了 origin，别的 origin 的请求路径对得上也不答（ADR-279）：和没有规则命中一样，观察器叫停
  if (script.origin !== undefined && originOf(url) !== script.origin) return { refused: 'unmatched', rule: null }
  const hits = script.rules.flatMap((r, i) => methodOf(r) === method.toUpperCase() && r.endpoint === u.pathname
    && Object.entries(r.query ?? {}).every(([k, v]) => u.searchParams.get(k) === v) ? [i] : [])
  if (hits.length === 0) return { refused: 'unmatched', rule: null }
  if (hits.length > 1) return { refused: 'ambiguous', rule: null }
  const index = used[hits[0]] ?? 0
  const response = script.rules[hits[0]].responses[index]
  return response === undefined ? { refused: 'exhausted', rule: hits[0] } : { rule: hits[0], index, response }
}

// ── 事件 ──────────────────────────────────────────────────────────────

/**
 * 入口进程里只该有的环境变量名（值由运行器定，见 `observerEnv`）；观察配置那一个由预加载删掉、不在里面。
 * `PWD` 不是运行器给的：bwrap 的 `--chdir` 自己设它，值就是那个当前目录。`KOL_TEST_OBSERVER_EVENTS` 是测试观察的记录文件
 * （契约 kol-test-observer/v1），起入口时每一跑都设，值是那一跑证据目录里的 `CONTRACT_RECORDS`。断网认证的探针也照这张核
 * （`netcutProblems`）：探针那一跑不给这个变量，有了也不算多
 */
export const ALLOWED_ENV = ['HOME', 'KOL_TEST_OBSERVER_EVENTS', 'LANG', 'PATH', 'PWD', 'TIKHUB_API_KEY', 'TMPDIR', 'TSX_TSCONFIG_PATH', 'TZ'] as const
/** 入口要有 key 才走到请求那一步；给的是这个占位串，不是任何真密钥 */
export const API_KEY_PLACEHOLDER = 'kol-test-observer-placeholder-not-a-key'
export type ApiKey = 'placeholder' | 'absent'

export interface Armed { kind: 'armed'; run: string; pid: number; ppid: number; entry: string; script_sha256: string;
  preload_sha256: string; exec_argv: string[]; node: string; env_names: string[]; api_key: ApiKey | 'other'; net: string[] }
export type RequestOutcome = { status: number } | { connect: 'fail' } | { refused: Refusal }
export interface RequestEvent { kind: 'request'; run: string; pid: number; seq: number; method: string; origin: string;
  endpoint: string; query_keys: string[]; rule: number | null; index: number | null; outcome: RequestOutcome }
export interface BodyEvent { kind: 'body'; run: string; pid: number; seq: number; read: string; ok: boolean }
export interface FaultEvent { kind: 'fault'; run: string; pid: number; reason: string }
export interface CloseEvent { kind: 'close'; run: string; pid: number; requests: number; code: number | null }
export type ObserverEvent = Armed | RequestEvent | BodyEvent | FaultEvent | CloseEvent

const SHAPES: Record<ObserverEvent['kind'], Record<string, string>> = {
  armed: { ppid: 'number', entry: 'string', script_sha256: 'string', preload_sha256: 'string', exec_argv: 'array', node: 'string',
    env_names: 'array', api_key: 'string', net: 'array' },
  request: { seq: 'number', method: 'string', origin: 'string', endpoint: 'string', query_keys: 'array', outcome: 'object' },
  body: { seq: 'number', read: 'string', ok: 'boolean' },
  fault: { reason: 'string' },
  close: { requests: 'number' },
}
const typeOf = (v: unknown): string => Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v

/** 读回事件文件：每行一个对象，最后一行要写完（以换行结尾）。认不得的行、没写完的尾巴都报，不当成没有 */
export function readEvents(text: string): { events: ObserverEvent[]; problems: string[] } {
  if (text === '') return { events: [], problems: ['事件文件是空的'] }
  const problems: string[] = []
  if (!text.endsWith('\n')) problems.push('事件文件最后一行没写完')
  const events: ObserverEvent[] = []
  text.split('\n').slice(0, -1).forEach((line, i) => {
    let e: unknown
    try { e = JSON.parse(line) } catch { problems.push(`第 ${i + 1} 行不是 JSON`); return }
    const shape = isObj(e) && typeof e.kind === 'string' && Object.hasOwn(SHAPES, e.kind) ? SHAPES[e.kind as ObserverEvent['kind']] : undefined
    if (!isObj(e) || shape === undefined || typeof e.run !== 'string' || !Number.isInteger(e.pid)
      || Object.entries(shape).some(([k, t]) => typeOf(e[k]) !== t)) { problems.push(`第 ${i + 1} 行认不得`); return }
    events.push(e as unknown as ObserverEvent)
  })
  return { events, problems }
}

export type FacilityCause = 'launch' | 'loader' | 'observer' | 'isolation' | 'signal'
export type Outcome =
  | { kind: 'observed' }
  | { kind: 'facility'; cause: FacilityCause; reason: string }
  | { kind: 'fixture'; reason: string }

/** 判一次观察要的全部事实，由运行器收齐 */
export interface RunFacts {
  run: string; target: string; script: ResponseScript; scriptSha: string; preloadSha: string; execArgv: string[]; apiKey: ApiKey
  /** 起的那个进程（bwrap）：入口是它的子进程 */
  launcher: number | undefined
  error?: string; status: number | null; signal: string | null; timedOut: boolean; stderr: string
  /** 事件文件全文；`undefined` 是文件不存在 */
  events: string | undefined
}
/** `attributable`：armed 核过了（本次运行、目标入口、这一份脚本与预加载、断网与白名单），下面的请求事件归得到这次运行 */
export interface Judged { outcome: Outcome; attributable: boolean; armed?: Armed; requests: RequestEvent[] }

const fault = (cause: FacilityCause, reason: string, rest: Partial<Judged> = {}): Judged =>
  ({ outcome: { kind: 'facility', cause, reason }, attributable: false, requests: [], ...rest })
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])

/** 请求事件记的结局与脚本在那一条、那一个位置上写的对不对得上 */
function scripted(script: ResponseScript, e: RequestEvent): boolean {
  // 事件里记的去向也对一遍脚本（ADR-280，还 ADR-279「判的一侧不再核一遍事件里的 origin」）：去了只许连的那一处以外，只能是拒答
  if (script.origin !== undefined && e.origin !== script.origin && !('refused' in e.outcome && e.outcome.refused === 'unmatched')) return false
  if ('refused' in e.outcome) return e.index === null && (e.outcome.refused === 'exhausted' ? e.rule !== null : e.rule === null)
  const r = e.rule === null || e.index === null ? undefined : script.rules[e.rule]?.responses[e.index]
  if (r === undefined) return false
  return 'connect' in r ? 'connect' in e.outcome : 'status' in e.outcome && e.outcome.status === r.status
}

/**
 * 一次观察归到哪一档。完整 = 恰好一条属于本次运行、由目标入口进程写的 armed 打头，请求序号连续、结局与脚本对得上，
 * 恰好一条 close 收尾且数目对得上。脚本外的请求是观察器故障（观察器叫停了入口），但那些请求事件照样归得到这次运行。
 */
export function judgeRun(f: RunFacts): Judged {
  if (f.error !== undefined) return fault('launch', `起不来：${f.error}`)
  if (f.timedOut) return fault('signal', '超时被杀')
  // 观察器叫停时自己说的那一句，附在观察器故障的原因后面
  const mark = f.stderr.split('\n').find(l => l.startsWith(OBSERVER_MARK))
  const said = mark === undefined ? '' : `（${mark}）`
  if (f.events === undefined) {
    if (f.signal !== null) return fault('signal', `没写事件就被 ${f.signal} 打死`)
    if (/^bwrap: /m.test(f.stderr)) return fault('isolation', '沙箱没起来')
    if (mark !== undefined) return fault('observer', `观察器没接上${said}`)
    return fault('loader', '入口进程没写 armed：加载器或预加载没起来')
  }
  const { events, problems } = readEvents(f.events)
  if (problems.length) return fault(f.signal !== null ? 'signal' : 'observer', `${problems.join('；')}${said}`)
  const [armed] = events
  if (armed?.kind !== 'armed' || events.filter(e => e.kind === 'armed').length !== 1) return fault('observer', 'armed 不是恰好一条、打头')
  if (armed.entry !== f.target || armed.ppid !== f.launcher) return fault('observer', 'armed 对不上目标入口或起的那个进程', { armed })
  if (armed.script_sha256 !== f.scriptSha || armed.preload_sha256 !== f.preloadSha || !same(armed.exec_argv, f.execArgv))
    return fault('observer', '入口进程装的脚本、预加载或加载顺序不是这一份', { armed })
  if (!same(armed.net, ['lo'])) return fault('isolation', `入口进程看得见的网卡不是只有 lo：${armed.net.join(',')}`, { armed })
  if (armed.env_names.some(n => !(ALLOWED_ENV as readonly string[]).includes(n)) || armed.api_key !== f.apiKey)
    return fault('isolation', `入口进程的环境不是白名单：${armed.env_names.join(',')}，key=${armed.api_key}`, { armed })
  // 运行身份在这里核：每一行（armed 在内）都要带本次运行的 id、由 armed 那个进程写
  if (events.some(e => e.run !== f.run || e.pid !== armed.pid)) return fault('observer', '有事件不属于本次运行（运行 id 对不上）或不是入口进程写的', { armed })
  const requests = events.filter((e): e is RequestEvent => e.kind === 'request')
  if (requests.some((e, i) => e.seq !== i + 1 || !scripted(f.script, e))) return fault('observer', '请求序号不连续，或记下的结局与脚本对不上', { armed })
  const seen = { attributable: true, armed, requests }
  const faults = events.filter((e): e is FaultEvent => e.kind === 'fault')
  if (faults.length) return fault('observer', faults.map(e => e.reason).join('；'), seen)
  const refused = requests.filter(e => 'refused' in e.outcome)
  // 去了脚本只许连的那一家以外：原因第一句写明去了哪儿（ADR-280），读的人看得出是连错了地方，不只是「脚本外」
  const elsewhere = [...new Set(refused.filter(e => f.script.origin !== undefined && e.origin !== f.script.origin).map(e => e.origin))]
  if (elsewhere.length) return fault('observer', `请求去了只许连的 ${f.script.origin} 以外的地方：${elsewhere.join('、')}，观察器叫停了入口（脚本外的请求 ${refused.length} 次）`, seen)
  if (refused.length) return fault('observer', `脚本外的请求 ${refused.length} 次，观察器叫停了入口`, seen)
  if (f.signal !== null) return fault('signal', `入口被 ${f.signal} 打死`, seen)
  const closes = events.filter((e): e is CloseEvent => e.kind === 'close')
  if (closes.length !== 1 || events.at(-1)?.kind !== 'close' || closes[0].requests !== requests.length)
    return fault('observer', `close 不是恰好一条、收尾，或数目与请求对不上${said}`, seen)
  if (f.status === OBSERVER_EXIT || mark !== undefined) return fault('observer', `观察器叫停了入口${said}`, seen)
  return { outcome: { kind: 'observed' }, ...seen }
}

/** 零请求断言用得上的那几样：一次观察的结果，加它在哪次断网认证下、由哪个入口跑的 */
export interface Observation extends Judged { entry: ObserverEntry | 'control'; isolation: string }
export type Zero = { verdict: 'pass' } | { verdict: 'red'; requests: number }
  | { verdict: 'facility'; side: 'target' | 'positive'; cause: FacilityCause; reason: string } | { verdict: 'fixture'; reason: string }

/**
 * 零请求断言的四档（ADR-70 那一节「对作者公开的协议」第 6 条，「修复轮 1」那一块改了先后）。先判资格：目标那一跑与同一认证下
 * 那条阳性，哪一跑是设施故障就判设施故障（带上是哪一跑、哪一因），夹具失格、没有阳性或阳性不合格判夹具失格；资格都在了才看请求 ——
 * 观察成立的目标那一跑有请求判红，没有才判通过。设施故障那一跑记下的请求（观察器叫停的脚本外请求、请求之后被信号打死）不判红：
 * 那一跑本身不成立（草案第 8 条，`process/4-VERIFY.md`「推论」第三条）。判通过要四样都在：目标入口进程自己的 armed、
 * 同一认证下同一入口（按契约不发请求的入口可用对照夹具）观察到请求的阳性、事件通道完整（观察成立）、外层断网认证。
 */
export function zeroVerdict(target: Observation, positive: Observation | undefined): Zero {
  if (target.outcome.kind === 'facility') return { verdict: 'facility', side: 'target', cause: target.outcome.cause, reason: `目标：${target.outcome.reason}` }
  if (target.outcome.kind === 'fixture') return { verdict: 'fixture', reason: `目标：${target.outcome.reason}` }
  if (positive === undefined) return { verdict: 'fixture', reason: '没有阳性对照' }
  if (positive.outcome.kind === 'facility') return { verdict: 'facility', side: 'positive', cause: positive.outcome.cause, reason: `阳性：${positive.outcome.reason}` }
  if (positive.outcome.kind === 'fixture') return { verdict: 'fixture', reason: `阳性：${positive.outcome.reason}` }
  if (positive.isolation !== target.isolation) return { verdict: 'fixture', reason: '阳性与目标不在同一份断网认证下' }
  if (positive.entry !== target.entry && !(positive.entry === 'control' && target.entry !== 'control' && FIXTURE_POSITIVE.includes(target.entry)))
    return { verdict: 'fixture', reason: `阳性跑的是 ${positive.entry}，不是 ${target.entry}` }
  if (positive.requests.length === 0) return { verdict: 'fixture', reason: '阳性一次请求也没观察到' }
  if (positive.armed?.preload_sha256 !== target.armed?.preload_sha256) return { verdict: 'fixture', reason: '阳性与目标装的不是同一份预加载' }
  if (target.requests.length > 0) return { verdict: 'red', requests: target.requests.length }
  return { verdict: 'pass' }
}

// ── 外层断网 ──────────────────────────────────────────────────────────

export type MaskSeen = { dir: number } | { file: number } | { absent: string } | { other: string }
export interface ProbeReport { result: 'acked' | 'error' | 'timeout' | 'mismatch'; code?: string; interfaces: string[]; env: string[];
  masks: Record<string, MaskSeen> }
export interface NetcutFacts { outside?: ProbeReport; inside?: ProbeReport; insideError?: string; seen: string[];
  tokens: { outside: string; inside: string }; masks: { dirs: string[]; files: string[] } }
const REFUSED = ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH']

/**
 * 受控拒绝探针认不认证得了断网。同一个探针在断网外连本机受控目标要连上（目标收到并回了这一次的令牌），
 * 在断网里要被拒、目标一次也没收到里面那个令牌；两边都观察到，探针才算有效。断网里另核网卡只有 lo、
 * gh 配置目录与仓库根的 `.env` 那几个盖住的路径是空的、环境只有白名单 —— 都在盖住之后的那一侧看，不读内容。
 */
export function netcutProblems(f: NetcutFacts): string[] {
  const out: string[] = []
  if (f.outside === undefined) out.push('断网外的探针没交回结果')
  else if (f.outside.result !== 'acked' || !f.seen.includes(f.tokens.outside)) out.push(`断网外连不上受控目标（${f.outside.result} ${f.outside.code ?? ''}）：探针无效`)
  if (f.inside === undefined) return [...out, `断网里的探针没跑起来：${f.insideError ?? '没有输出'}`]
  if (f.inside.result === 'acked' || f.seen.includes(f.tokens.inside)) out.push('断网里连上了受控目标：断网不成立')
  else if (f.inside.result !== 'error' || !REFUSED.includes(f.inside.code ?? '')) out.push(`断网里不是被拒（${f.inside.result} ${f.inside.code ?? ''}）`)
  if (!same(f.inside.interfaces, ['lo'])) out.push(`断网里看得见的网卡不是只有 lo：${f.inside.interfaces.join(',')}`)
  for (const d of f.masks.dirs) if (JSON.stringify(f.inside.masks[d]) !== '{"dir":0}') out.push(`${d} 在隔离里不是空目录`)
  for (const p of f.masks.files) if (JSON.stringify(f.inside.masks[p]) !== '{"file":0}') out.push(`${p} 在隔离里不是空文件`)
  const stray = f.inside.env.filter(n => !(ALLOWED_ENV as readonly string[]).includes(n))
  if (stray.length) out.push(`隔离里的环境多了 ${stray.join(',')}`)
  return out
}

/**
 * 入口进程的环境：从空表起，只放这几样（等于 env -i 加最小集），继承来的一个都不带。`records` 是测试观察的记录文件：
 * 起入口时每一跑都给；断网认证的探针不是入口，不给
 */
export function observerEnv(o: { nodeBin: string; home: string; tmp: string; tsconfig: string; apiKey: ApiKey; records?: string }): Record<string, string> {
  return { PATH: `${o.nodeBin}:/usr/bin:/bin`, HOME: o.home, TMPDIR: o.tmp, LANG: 'C.UTF-8', TZ: 'UTC', TSX_TSCONFIG_PATH: o.tsconfig,
    ...(o.apiKey === 'placeholder' ? { TIKHUB_API_KEY: API_KEY_PLACEHOLDER } : {}), ...(o.records === undefined ? {} : { KOL_TEST_OBSERVER_EVENTS: o.records }) }
}

// ── 测试观察的记录文件（契约 kol-test-observer/v1）────────────────────

/** 起入口时，每一跑证据目录里的这个文件经 `KOL_TEST_OBSERVER_EVENTS` 交给入口；接线的 E-2、E-3 适配器从这里读 */
export const CONTRACT_RECORDS = 'contract-records.jsonl'
export const RECORD_CONTRACT = 'kol-test-observer/v1'
const SAVE_POINTS: readonly unknown[] = ['SP-R', 'SP-200', 'SP-N200', 'SP-NS', 'SP-BUD']
const REASONS: readonly unknown[] = ['budget', 'ledger-unavailable', 'pending', 'root-conflict', 'save-failed']
export type ContractRecord =
  | { kind: 'ready'; contract: string; entry: string }
  | { kind: 'reserve'; contract: string; entry: string; scope: 'task' | 'process'; endpoint: string; unit_micro_usd: number
      result: 'reserved' | 'rejected'; attempt_id?: number; reason?: string }
  | { kind: 'save-fault'; contract: string; entry: string; point: string; occurrence: number; attempt_id?: number; endpoint?: string; not_written: true }
  | { kind: 'save-fault-miss'; contract: string; entry: string; point: string | null; occurrence: number | null; seen: number | null
      why: 'not-reached' | 'invalid-file' }
const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const natInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const urlPath = (v: unknown): boolean => typeof v === 'string' && v.startsWith('/') && !/[?#]/.test(v)

/** 一条记录的字段合不合原文（`skill/references/output-format.md` 末节）：键不多不少，每个键的取值照原文 */
function recordProblems(r: Record<string, unknown>, at: string): string[] {
  const out: string[] = []
  const keys = (need: readonly string[], may: readonly string[] = []) => {
    out.push(...Object.keys(r).filter(k => !need.includes(k) && !may.includes(k)).map(k => `${at} 多出的键 ${k}`))
    out.push(...need.filter(k => !Object.hasOwn(r, k)).map(k => `${at} 缺 ${k}`))
  }
  if (r.kind === 'ready') keys(['kind', 'contract', 'entry'])
  else if (r.kind === 'reserve') {
    keys(['kind', 'contract', 'entry', 'scope', 'endpoint', 'unit_micro_usd', 'result'], ['attempt_id', 'reason'])
    if (!urlPath(r.endpoint)) out.push(`${at}.endpoint 不是不带查询的 URL 路径`)
    if (!natInt(r.unit_micro_usd)) out.push(`${at}.unit_micro_usd 不是非负整数`)
    // scope、result 认不得时，尝试序号与原因该不该有说不清，只报认不得的那一处
    if (r.scope !== 'task' && r.scope !== 'process') out.push(`${at}.scope 不是 task 或 process`)
    else if (r.result !== 'reserved' && r.result !== 'rejected') out.push(`${at}.result 不是 reserved 或 rejected`)
    else {
      if (r.scope === 'task' && r.result === 'reserved' ? !posInt(r.attempt_id) : Object.hasOwn(r, 'attempt_id'))
        out.push(`${at}.attempt_id 只在任务账的成功预留上有，是正整数`)
      if (r.result === 'rejected' ? !REASONS.includes(r.reason) : Object.hasOwn(r, 'reason'))
        out.push(`${at}.reason 只在被拒时有，取 ${REASONS.join('、')} 之一`)
    }
  } else if (r.kind === 'save-fault') {
    keys(['kind', 'contract', 'entry', 'point', 'occurrence', 'not_written'], ['attempt_id', 'endpoint'])
    if (!SAVE_POINTS.includes(r.point)) out.push(`${at}.point 不在 ${SAVE_POINTS.join('、')} 里`)
    else if (r.point === 'SP-BUD' ? Object.hasOwn(r, 'attempt_id') || Object.hasOwn(r, 'endpoint') : !posInt(r.attempt_id) || !urlPath(r.endpoint))
      out.push(`${at} 的 attempt_id 与 endpoint 只在 SP-BUD 以外的保存点上有（正整数与 URL 路径）`)
    if (!posInt(r.occurrence)) out.push(`${at}.occurrence 不是正整数`)
    if (r.not_written !== true) out.push(`${at}.not_written 不是 true`)
  } else if (r.kind === 'save-fault-miss') {
    keys(['kind', 'contract', 'entry', 'point', 'occurrence', 'seen', 'why'])
    if (r.why === 'not-reached') {
      // 文件合格：保存点与次数都读得出；没到第 k 次，seen 小于 k
      if (!SAVE_POINTS.includes(r.point) || !posInt(r.occurrence) || !natInt(r.seen) || r.seen >= r.occurrence)
        out.push(`${at} 说没到第 k 次：保存点与次数要写出，seen 是小于次数的非负整数`)
    } else if (r.why === 'invalid-file') {
      // 文件不合格：读不出的字段写 null；没有保存点时数不出它出现了几次
      if (!(r.point === null || SAVE_POINTS.includes(r.point)) || !(r.occurrence === null || posInt(r.occurrence))
        || !(r.seen === null ? r.point === null : natInt(r.seen)))
        out.push(`${at} 说文件不合格：保存点、次数照原样或写 null，seen 在有保存点时是非负整数`)
    } else out.push(`${at}.why 不是 not-reached 或 invalid-file`)
  } else out.push(`${at} 认不得的种类`)
  return out
}

/**
 * 读回一跑的记录文件（起的入口是 `entry`）。每行一个对象、最后一行要写完；每条的 `contract`、`entry` 与字段照原文，
 * 就绪恰好一条、打头，保存失败注入的记录只有 collect 写、一跑最多一条（命中与未命中不并存）。哪一处不合都报，
 * 读的一侧见了问题就当没有记录，不挑能读的那几行用
 */
export function readContractRecords(text: string, entry: string): { records: ContractRecord[]; problems: string[] } {
  if (text === '') return { records: [], problems: ['记录文件是空的'] }
  if (!text.endsWith('\n')) return { records: [], problems: ['记录文件最后一行没写完'] }
  const problems: string[] = [], records: ContractRecord[] = []
  text.split('\n').slice(0, -1).forEach((line, i) => {
    const at = `第 ${i + 1} 行`
    let r: unknown
    try { r = JSON.parse(line) } catch { problems.push(`${at}不是 JSON`); return }
    if (!isObj(r)) { problems.push(`${at}不是对象`); return }
    const own = recordProblems(r, at)
    if (own.length === 0 && r.contract !== RECORD_CONTRACT) own.push(`${at}.contract 不是 ${RECORD_CONTRACT}`)
    if (own.length === 0 && r.entry !== entry) own.push(`${at}.entry 不是起的入口 ${entry}`)
    if (own.length === 0 && (r.kind === 'save-fault' || r.kind === 'save-fault-miss') && entry !== 'collect') own.push(`${at}：保存失败注入只对 collect 生效`)
    if (own.length === 0 && r.kind === 'reserve' && r.scope !== (entry === 'probe' ? 'process' : 'task')) own.push(`${at}.scope 与入口对不上：collect、enrich 是 task，probe 是 process`)
    problems.push(...own)
    records.push(r as unknown as ContractRecord)
  })
  if (records[0]?.kind !== 'ready' || records.filter(r => r.kind === 'ready').length !== 1) problems.push('就绪记录不是恰好一条、打头')
  if (records.filter(r => r.kind === 'save-fault' || r.kind === 'save-fault-miss').length > 1) problems.push('保存失败注入的记录一跑多于一条')
  return { records, problems }
}

/**
 * 认证对照用（`observer-cert.ts`）：一跑的记录合契约，预留记录条条成功、条数等于观察器记下的请求数 —— 原文第一节说每一次真实的
 * HTTP 尝试恰好对应一条 `reserved`，对照夹具又都是不该被拒的输入。`text` 是记录文件的内容，文件不在给 `undefined`。
 * 交回不成立的地方，空表就是成立
 */
export function recordsAgainstRequests(text: string | undefined, entry: string, requests: number): string[] {
  if (text === undefined) return ['记录文件不在']
  const { records, problems } = readContractRecords(text, entry)
  if (problems.length) return problems
  const reserve = records.flatMap(r => r.kind === 'reserve' ? [r.result] : [])
  const out: string[] = []
  if (reserve.some(x => x !== 'reserved')) out.push('有被拒的预留记录')
  if (reserve.length !== requests) out.push(`预留记录 ${reserve.length} 条，观察器记下的请求 ${requests} 次`)
  return out
}

// ── 沙箱布局 ──────────────────────────────────────────────────────────

export interface PathFact { path: string; kind: 'dir' | 'file' | 'symlink' | 'absent'; target?: string }
/** 沙箱照搬的宿主路径：系统目录、node 的安装目录、仓库里入口要读的四样；另有要盖住的 gh 配置目录 */
export interface Layout { system: PathFact[]; node: string; repoRoot: string; repo: PathFact[]; ghDirs: string[] }
export const SYSTEM_PATHS = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32']
export const REPO_PATHS = ['scripts', 'node_modules', 'package.json', 'tsconfig.json']
export const MASKED_FILES = ['.env', '.env.local']

/** 要用空 tmpfs 盖住的 gh 配置目录：宿主 HOME 下那一处，加上宿主环境里显式指过的（只取路径，不读里面的东西） */
export function ghDirs(home: string, env: { GH_CONFIG_DIR?: string; XDG_CONFIG_HOME?: string }): string[] {
  return [...new Set([posix.join(home, '.config', 'gh'), ...(env.XDG_CONFIG_HOME ? [posix.join(env.XDG_CONFIG_HOME, 'gh')] : []),
    ...(env.GH_CONFIG_DIR ? [env.GH_CONFIG_DIR] : [])].filter(p => posix.isAbsolute(p)))]
}

/**
 * 宿主上解析出的模块文件（tsx 加载器）在沙箱里的地址。`require.resolve` 交回的是解开软链的真实路径；仓库的 `node_modules`
 * 是指向别处的软链时（worktree、变异的 worker 目录都这样建），那个真实位置不在沙箱里 —— 沙箱只在仓库根下照搬 `node_modules`
 * 这一项（`sandboxArgs`），不另绑软链的目标。所以落在 `node_modules` 真实目录里的，换回仓库根下 `node_modules` 那条路；
 * 落在外面的照原样交回：沙箱里加载不到、判加载故障，不为它多绑宿主上的别处
 */
export function sandboxModulePath(repoRoot: string, modulesReal: string, resolved: string): string {
  const base = `${modulesReal}/`
  return resolved.startsWith(base) ? posix.join(repoRoot, 'node_modules', resolved.slice(base.length)) : resolved
}

/**
 * bwrap 的参数（不经 shell，命令由调用方接在 `--` 后面）。根是空的：只照搬系统目录、node 与仓库里的 scripts、node_modules、
 * 两份配置，仓库根本身、`.git`、output、memory 都不在里面；gh 配置目录用空 tmpfs 盖住，`.env`、`.env.local` 用空文件盖住。
 * 可写的只有 `rw` 那几个目录；`--tmpfs /tmp` 排在仓库与它们前面，落在 /tmp 底下的也照样挂得上。
 */
export function sandboxArgs(l: Layout, run: { empty: string; rw: readonly string[]; chdir: string }): string[] {
  return ['--unshare-net', '--unshare-user', '--die-with-parent', '--new-session',
    ...l.system.flatMap(p => p.kind === 'symlink' ? ['--symlink', p.target!, p.path] : p.kind === 'dir' ? ['--ro-bind', p.path, p.path] : []),
    '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--ro-bind', l.node, l.node,
    ...l.repo.flatMap(p => p.kind === 'absent' ? [] : ['--ro-bind', posix.join(l.repoRoot, p.path), posix.join(l.repoRoot, p.path)]),
    ...l.ghDirs.flatMap(d => ['--tmpfs', d]),
    ...MASKED_FILES.flatMap(f => ['--ro-bind', run.empty, posix.join(l.repoRoot, f)]),
    ...run.rw.flatMap(d => ['--bind', d, d]), '--chdir', run.chdir]
}

/**
 * 可写目录哪里不行。可写的绑在最后，会盖住前面的一切：它要是仓库根、gh 配置目录、系统目录或 node 的祖先（含自己），
 * 真 `.env`、真凭据就跟着露出来；落在只读照搬的那几样里面，入口就能改真源码。两种都拦下，交回问题，不起入口
 */
export function rwProblems(l: Layout, rw: readonly string[]): string[] {
  const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`)
  const guarded = [l.repoRoot, l.node, ...l.ghDirs, ...l.system.filter(p => p.kind !== 'absent').map(p => p.path)]
  const inside = [l.node, ...l.ghDirs, ...l.system.filter(p => p.kind !== 'absent').map(p => p.path),
    ...[...REPO_PATHS, '.git', ...MASKED_FILES].map(p => posix.join(l.repoRoot, p))]
  return rw.flatMap(d => !posix.isAbsolute(d) ? [`可写目录 ${d} 不是绝对路径`]
    : guarded.some(g => within(g, d)) ? [`可写目录 ${d} 盖住了 ${guarded.find(g => within(g, d))}`]
      : inside.some(g => within(d, g)) ? [`可写目录 ${d} 落在只读照搬或盖住的 ${inside.find(g => within(d, g))} 里`] : [])
}

/** 布局的身份：认证时算一次，每次运行用的就是那一份。看布局、bwrap 与记连接的 strace 本身，不看每次运行自己的可写目录 */
export const layoutId = (l: Layout, bwrap: { path: string; sha256: string; version: string }, strace?: { path: string; sha256: string; version: string }): string =>
  createHash('sha256').update(JSON.stringify([bwrap, l, MASKED_FILES, ...(strace === undefined ? [] : [strace])])).digest('hex')

// ── 操作系统那一层记下的连接（ADR-280）────────────────────────────────

/**
 * 起入口时套在 bwrap 外面的 strace 的参数（输出文件 `-o` 由运行器接在后面）。strace 是 Linux 上看进程系统调用的标准工具：
 * 内核在每一次建套接字、连接、发包时停下来交给它记，入口怎么拿到连网的办法（fetch、`net`、Node 内部绑定、拆开拼的名字）都一样记得到。
 * 跟哪些调用用 strace 自己维护的那一类 `%network`（所有网络相关的系统调用，不在这里手写一张名单），外加起进程的 `execve`。
 * `-f` 连入口起的线程与子进程一起跟；`--seccomp-bpf` 只在这几类调用上停，不拖慢别的；`--kill-on-exit` 让 strace 被打死时
 * 被跟的进程一起死，入口杀掉它也只会把这一跑变成信号故障；`-s` 放长字符串，入口路径不被截断。
 * `-xx` 让 strace 把每一个字符串（路径、发的数据、起进程的参数）都按字节印成 `\xNN`：入口能决定的字节里印不出引号、花括号、括号、等号，
 * 伪造不了记录的结构（一段假地址、一句假返回值、一个让地址认不出来的 `{`），读的一侧不必再猜哪些是结构、哪些是数据。
 * 另有一条路不经网络那一类调用：io_uring（内核的批量提交接口）能把连接交给内核代办，strace 看不见那一次连接。
 * 所以 `io_uring_setup` 一律由 strace 当场拒掉（`inject`，让它返回「没有这个调用」），记录里也留一行
 */
export const STRACE_ARGS = ['-f', '-q', '--seccomp-bpf', '--kill-on-exit', '-xx', '-s', '4096', '-e', 'signal=none',
  '-e', 'inject=io_uring_setup:error=ENOSYS', '-e', 'trace=execve,%network,io_uring_setup'] as const
/**
 * 不算连网的两种套接字：本机进程之间的（AF_UNIX）与问内核网卡的（AF_NETLINK）。bwrap 建沙箱、观察器查网卡用的就是这两种。
 * AF_UNIX 往有名字的路径连、发时另看内核怎么回（`noSuchSocket`）：不看路径在哪儿
 */
export const LOCAL_FAMILIES: readonly string[] = ['AF_UNIX', 'AF_NETLINK']
const QUOTED = /"((?:[^"\\]|\\.)*)"/g
/** 一个地址结构：照 `-xx` 印出来的，里面的字符串只有 `\xNN`，花括号只能是结构本身的 */
const ADDRESS = /\{sa_family=([^,{}]+)([^{}]*)\}/g
/** strace 打的字符串字面量还原成原文：它把不可打印的与非 ASCII 的字节写成 `\NNN`、`\xNN`，引号与反斜杠前面加反斜杠 */
export function straceString(s: string): string {
  const bytes: number[] = []
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c !== '\\') { bytes.push(...Buffer.from(c, 'utf8')); continue }
    const n = s[++i]
    const oct = /^[0-7]{1,3}/.exec(s.slice(i)), hex = n === 'x' ? /^[0-9a-fA-F]{2}/.exec(s.slice(i + 1)) : null
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += oct[0].length - 1 }
    else if (hex) { bytes.push(parseInt(hex[0], 16)); i += 2 }
    else bytes.push(({ n: 10, t: 9, r: 13, v: 11, f: 12 } as Record<string, number>)[n] ?? n.charCodeAt(0))
  }
  return Buffer.from(bytes).toString('utf8')
}
/** strace 记录里一个地址结构写成人读得懂的那一串：IPv4、IPv6 带端口，别的写族名 */
const where = (addr: string): string => {
  const unix = /sun_path=(@?)"((?:[^"\\]|\\.)*)"/.exec(addr)
  if (unix) return `本机套接字 ${unix[1]}${straceString(unix[2])}`
  const v4 = /sin_port=htons\((\d+)\), sin_addr=inet_addr\("([^"]+)"\)/.exec(addr)
  const v6 = /sin6_port=htons\((\d+)\).*?inet_pton\(AF_INET6, "([^"]+)"/.exec(addr)
  return v4 ? `${straceString(v4[2])}:${v4[1]}` : v6 ? `[${straceString(v6[2])}]:${v6[1]}` : addr.split(',')[0].replace('sa_family=', '')
}
export interface Traced {
  /** 第一个起的进程（套在 strace 里的那一个，即 bwrap）的进程号；记录里没有就是 `undefined` */
  root: number | undefined
  /** 记录里有没有成功起过这一份 node、参数里带着这个入口：没有就说明这一跑没被跟上，什么连接也不能算没有 */
  entry: boolean
  /**
   * 连网的那几次：建了 AF_UNIX、AF_NETLINK 以外的套接字，或往这两种以外的地址连、发，或往有路径的本机套接字连、发而内核没答「没有这个文件」。
   * 写成「连 127.0.0.1:9」这样的一句，去重
   */
  direct: string[]
}
/**
 * 往有路径的 AF_UNIX 地址连、发，算不算碰到了别的进程：不看路径在哪儿（路径照入口给的原文记，`..`、软链、
 * 挂进沙箱的宿主目录里的套接字都解不出来），只看内核这一次怎么回。答「没有这个文件」（`ENOENT`）就是那条路径上
 * 什么也没有、谁也没碰到；别的结果（连上了、发出去了、拒绝、没权限……）都当碰到了沙箱外可能替入口连网的服务。
 * 匿名的（没有路径）与抽象地址（`@` 开头，跟着网络命名空间走，断网的沙箱里只有自己的）不看结果，算本机。
 * 判的是这一行末尾 strace 写的返回值：入口给的字节都印成 `\xNN`，印不出括号与等号，伪造不了这一句
 */
export const noSuchSocket = (result: string): boolean => /\) = -1 ENOENT \([^()"]*\)$/.test(result)
/**
 * 读 strace 的记录（参数照 `STRACE_ARGS`，字符串都是 `\xNN`）。每行开头是线程号，后面是一次系统调用；被别的线程打断时一次调用分成两半：
 * 前半（`<unfinished ...>`）带进调用时的参数，后半（`<... resumed>`）带返回时才解的参数（`sendmmsg` 的地址就在这里）与返回值，两半里的地址都看。
 * 判的只是 strace 自己解出来的字面：套接字的族、地址里的 `sa_family`、行尾的返回值，不按主机名、路径猜。
 * 兜底的是建套接字那一行（要往外连先得建一个非本机的套接字）；连、发那几行写明连到了哪儿。认不出来的一律算碰到了
 */
export function readTrace(log: string, node: string, target: string): Traced {
  let root: number | undefined, entry = false
  const direct = new Set<string>(), waiting = new Map<string, string[]>()
  // 连、发的一行（整行、被打断的前半、接上的后半）里的地址：非本机的直接算；有路径的本机套接字交回，等返回值再判。
  // 认不出来的一律算碰到了：写了 sa_family 却对不上地址的形状，或连接那一行（整行、前半）一个地址也没有
  const scan = (verb: string, text: string, needsAddress: boolean): string[] => {
    const named: string[] = []
    const found = [...text.matchAll(ADDRESS)]
    for (const a of found) {
      const said = `${verb} ${where(a[0].slice(1))}`
      if (!LOCAL_FAMILIES.includes(a[1])) direct.add(said)
      else if (a[1] === 'AF_UNIX' && /sun_path="/.test(a[2])) named.push(said)
    }
    if (found.length !== text.split('sa_family=').length - 1 || (needsAddress && found.length === 0))
      direct.add(`${verb} 认不出的地址：${text.slice(0, 300)}`)
    return named
  }
  const settle = (named: string[], result: string) => { if (!noSuchSocket(result)) for (const d of named) direct.add(d) }
  const hang = (pid: string, named: string[]) => {
    // 同一个线程上一次还悬着又来一次：上一次的返回值永远等不到了，算碰到了
    for (const d of waiting.get(pid) ?? []) direct.add(d)
    waiting.set(pid, named)
  }
  for (const line of log.split('\n')) {
    const resumed = /^(\d+) +<\.\.\. (connect|sendto|sendmsg|sendmmsg) resumed>(.*)$/.exec(line)
    if (resumed) {
      const [, pid, call, rest] = resumed, verb = call === 'connect' ? '连' : '发往'
      const named = [...(waiting.get(pid) ?? []), ...scan(verb, rest, false)]
      waiting.delete(pid)
      // 接上的那半行自己又被打断（`<... resumed> <unfinished ...>`）：还没有返回值，接着等
      if (/<unfinished \.\.\.>$/.test(rest)) hang(pid, named)
      else settle(named, rest)
      continue
    }
    const m = /^(\d+) +(execve|socket|connect|sendto|sendmsg|sendmmsg)\((.*)$/.exec(line)
    if (!m) continue
    const [, pid, call, rest] = m
    if (call === 'execve') {
      root ??= Number(pid)
      const strings = [...rest.matchAll(QUOTED)].map(q => straceString(q[1]))
      if (/\) = 0$/.test(rest) && strings[0] === node && strings.slice(2).includes(target)) entry = true
    } else if (call === 'socket') {
      const family = rest.split(',')[0].trim()
      if (!LOCAL_FAMILIES.includes(family)) direct.add(`建了 ${family} 套接字`)
    } else {
      const named = scan(call === 'connect' ? '连' : '发往', rest, call === 'connect')
      if (/<unfinished \.\.\.>$/.test(rest)) hang(pid, named)
      else settle(named, rest)
    }
  }
  for (const named of waiting.values()) for (const d of named) direct.add(d)
  return { root, entry, direct: [...direct] }
}

/**
 * 认证时断网里那个探针的 strace 记录该有的样子（ADR-280）：记录在、看得到探针起来、记下了它连受控目标那个端口的那一次。
 * 少一样就是记连接的那一层在这套布局里看不见连接，认证不了。交回问题，空表就是成立
 */
export function traceCertProblems(t: Traced | undefined, port: string): string[] {
  if (t === undefined) return ['strace 没交出断网里那个探针的记录：记连接的那一层没起来']
  const out: string[] = []
  if (!t.entry) out.push('strace 的记录里没有断网里那个探针起来的那一行')
  if (!t.direct.includes(`连 127.0.0.1:${port}`)) out.push(`strace 没记下断网里那个探针连受控目标（127.0.0.1:${port}）的那一次：记连接的那一层看不见连接`)
  return out
}

/**
 * 把 strace 记下的那一份叠到一次观察上（ADR-280）。`t` 是 `undefined` 时这一跑没有记录（strace 没起来或没写出）。
 * 入口真连了网：不管事件里怎么说，都判观察器故障，原因第一句写明连到了哪儿 —— 读的人一眼看得出是连了不该连的地方，
 * 不是脚本或设施的毛病。原来已是设施故障的，保留原来那一因，连到了哪儿补在原因后面；原来是夹具不成立的，原来那句接在后面。
 * 没有记录或记录里没有入口起来的那一行：原来判成立的也不算，判观察器故障（这一跑连没连网说不清）；原来已是故障的照旧
 */
export function withTrace(j: Judged, t: Traced | undefined): Judged {
  const before = j.outcome.kind === 'observed' ? '' : `；另有：${j.outcome.reason}`
  // 原来已是故障的（没装上观察器、被信号打死……），最早坏的那一样仍是那一因；操作系统那一层记下的连接只补进原因
  if (t !== undefined && t.direct.length && j.outcome.kind === 'facility')
    return { ...j, outcome: { ...j.outcome, reason: `${j.outcome.reason}；操作系统那一层另记下：${t.direct.join('，')}` } }
  if (t !== undefined && t.direct.length)
    return { ...j, outcome: { kind: 'facility', cause: 'observer', reason: `入口绕过观察器连了网络（操作系统那一层记下的）：${t.direct.join('，')}${before}` } }
  if (j.outcome.kind !== 'observed' || (t !== undefined && t.entry)) return j
  return { ...j, outcome: { kind: 'facility', cause: 'observer', reason: t === undefined ? '记连接的那一层没有交出记录' : '记连接的那一层没看到入口进程起来' } }
}

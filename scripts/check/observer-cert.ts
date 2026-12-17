#!/usr/bin/env tsx
/**
 * 零请求观察器与外层断网的认证入口（KOL-21）。冻结的命令行在 `observer-cert.sh`，由整合方在 PR head 的干净克隆里照跑；
 * 自检组 `observer-cert-entry` 把它当工具起在临时目录里，验的是接线，那一跑不算认证。
 *
 *   tsx scripts/check/observer-cert.ts --out <证据目录>
 *
 * 依次做：外层断网认证（受控拒绝探针）→ 每个入口各一条阳性、一条零记录资格对照 → 设施故障对照 → 汇总。
 * 断网认证不了就停在那一步、不起任何入口。证据全部写进 `--out`（必须还不存在）：每一步一个子目录，`input/` 是输入原件
 * （不进沙箱、运行后不变），`work/` 是同样的一份、当入口的当前目录，`state.json` 记 `work/` 运行前后每个文件的 SHA256，
 * `run/` 装着脚本、参数表、事件文件、入口写的测试观察记录、两股输出与退出码；`summary.json` 最后写，记被测提交、设施各文件与每份证据的 SHA256、
 * 每一项的结论。全部成立才以 0 退出，否则 1；用法错 2。不访问外网，expected 全写在下面，不拿目标输出补。
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { runGit } from './git-entry.js'
import { certifyIsolation, facilityFiles, facilityIdentity, runFaultControl, runObserved, type FaultControl, type Isolation, type ObservedRun } from './observer-run.js'
import { CONTRACT_RECORDS, SCRIPT_SCHEMA, recordsAgainstRequests, zeroVerdict, type FacilityCause, type ObserverEntry, type ResponseScript, type ScriptResponse } from './observer-rule.js'

const at = process.argv.indexOf('--out'), given = process.argv[at + 1]
if (at < 0 || !given || given.startsWith('--') || process.argv.length !== 4 || existsSync(resolve(given))) {
  console.error('用法: tsx scripts/check/observer-cert.ts --out <还不存在的证据目录>')
  process.exit(2)
}
const out = resolve(given)
mkdirSync(out, { recursive: true })
const say = (line: string) => { console.log(line); appendFileSync(join(out, 'console.txt'), `${line}\n`) }
type Item = { id: string; kind: 'isolation' | 'positive' | 'zero' | 'fault'; ok: boolean; got: unknown }
const items: Item[] = []
const item = (id: string, kind: Item['kind'], ok: boolean, got: unknown) => { items.push({ id, kind, ok, got }); say(`${ok ? '✓' : '✗'} ${id}：${JSON.stringify(got)}`) }

// 被测的是哪一棵树：40 位提交、工作区干不干净、Node 主版本
// 经 git 入口问（ADR-221）：两问都在它的表里
const git = (...args: string[]) => runGit(args, { cwd: facilityIdentity().repo })
const head = git('rev-parse', 'HEAD').stdout.toString('utf8').trim(), dirty = git('status', '--porcelain')
const provenance = { head, clean: dirty.error === undefined && dirty.status === 0 && dirty.stdout.length === 0, node: process.version, problems: [] as string[] }
if (!/^[0-9a-f]{40}$/.test(head)) provenance.problems.push('取不到被测提交（不是 git 检出）')
if (!provenance.clean) provenance.problems.push('工作区不干净：被测的不是那个提交原样的树')
if (!process.version.startsWith('v22.')) provenance.problems.push(`Node 是 ${process.version}，不是 22`)
for (const p of provenance.problems) say(`✗ 被测树：${p}`)

const cert = certifyIsolation({ evidenceDir: join(out, 'isolation') })
item('外层断网：断网外连得上受控目标、断网里被拒，盖住的路径为空、环境只有白名单', 'isolation', cert.certified, cert.problems)

const json200 = (body: unknown): ScriptResponse => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const script = (rules: ResponseScript['rules']): ResponseScript => ({ schema: SCRIPT_SCHEMA, rules })
const SEARCH = '/api/v1/tiktok/app/v3/fetch_video_search_result', POSTS = '/api/v1/tiktok/app/v3/fetch_user_post_videos_v3'
const tasks = [{ keyword: 'observer-cert', dimension: 'category', platform: 'tiktok' }]
const parsed = (s: string): any => { try { return JSON.parse(s) } catch { return undefined } }
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex')
const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)])
const snapshot = (d: string) => files(d).sort().map(f => ({ path: relative(d, f), sha256: sha(f) }))
/**
 * 一步：输入原件写进 `<步>/input/`，同样一份写进 `<步>/work/` 当入口的当前目录（沙箱里看得见、写得了的只有它与证据目录，
 * `input/` 不在里面）；`work/` 运行前后各记一次（`<步>/state.json`）
 */
const step = (name: string, inputs: Record<string, unknown>, go: (cwd: string) => ObservedRun): ObservedRun => {
  const cwd = join(out, name, 'work')
  for (const root of [join(out, name, 'input'), cwd]) {
    for (const [f, v] of Object.entries(inputs)) { mkdirSync(join(root, f, '..'), { recursive: true }); writeFileSync(join(root, f), typeof v === 'string' ? v : JSON.stringify(v)) }
    mkdirSync(root, { recursive: true })
  }
  const before = snapshot(cwd), r = go(cwd)
  writeFileSync(join(out, name, 'state.json'), `${JSON.stringify({ before, after: snapshot(cwd) }, null, 2)}\n`)
  return r
}
const taskDir = () => {
  const person = [{ platform: 'tiktok', handle: 'observer_cert', nickname: 'Observer cert', followers: 10000, post_count: 50, bio: null,
    bio_links: ['https://example.com'], verified: false, profile_url: '', source_keyword: 'observer-cert', source_dimension: 'category', fit: '✅' }]
  return { 'task/task.json': { product: 'observer-cert', market: 'US', target_count: 1, budget_usd: 1, tasks, done: [0], offsets: { 0: 5 },
    pages: { 0: 1 }, answered: { 0: 1 }, found: { 0: 1 }, requests: 0, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    cost_ledger: { schema: 1, currency: 'USD', unit: 'micro_usd', scope: 'task', limit_micro_usd: 1_000_000, next_attempt_id: 1, entries: [] } },
    'task/creators.json': person, 'task/creators.raw.json': person }
}
const outcomes = (r: ObservedRun) => r.requests.map(q => q.outcome)
const brief = (r: ObservedRun) => ({ outcome: r.outcome, status: r.status, signal: r.signal, requests: r.requests.map(q => [q.endpoint, q.outcome]) })

/**
 * 每个入口两条资格对照。阳性：已知会发请求的合法输入，脚本给的响应要原样回到入口的输出里（事件、响应与运行身份对得上）；
 * render 按契约不发请求，阳性用对照夹具（同一启动形状、同一预加载、同一认证），它自己的 armed 在零记录那一跑里核。
 * 零记录：已知不发请求的路径；零请求断言要四样都在（`zeroVerdict`）。
 * probe、collect、enrich 的阳性与零记录对照都另核入口按 kol-test-observer/v1 写的记录（ADR-186 末尾「第二片」，`recordsAgainstRequests`）：
 * 合契约，预留记录条条成功、条数等于观察器记下的请求数 —— 阳性每次请求恰一条，零记录只有就绪那一条。render 与对照夹具不写记录，不核。
 */
interface Control { args: (cwd: string) => string[]; files?: Record<string, unknown>; script: ResponseScript; exit: number;
  requests: unknown[]; stdout?: (v: any) => boolean }
const CONTROLS: Record<ObserverEntry, { positive: Control & { entry?: 'control' }; zero: Control }> = {
  probe: {
    positive: { files: { 'probe.json': { market: 'US', budget_usd: 0.5, tasks: [...tasks, ...tasks] } }, args: cwd => ['--config', join(cwd, 'probe.json')],
      script: script([{ endpoint: SEARCH, responses: [json200({ data: { search_item_list: [] } }), { status: 402, body: 'payment required' }] }]),
      exit: 5, requests: [{ status: 200 }, { status: 402 }], stdout: v => v?.stopped === 'provider_402' && v.results?.length === 2 && v.results[0].found === 0 && typeof v.results[1].error === 'string' },
    zero: { files: { 'probe.json': { market: 'US', budget_usd: 0.5, tasks: [] } }, args: cwd => ['--config', join(cwd, 'probe.json')], script: script([]), exit: 2, requests: [] },
  },
  collect: {
    positive: { files: { 'collect.json': { product: 'observer-cert', market: 'US', target_count: 1, budget_usd: 1, tasks } }, args: cwd => ['--config', join(cwd, 'collect.json')],
      script: script([{ endpoint: SEARCH, responses: [json200({ data: { search_item_list: [] } })] }]), exit: 0, requests: [{ status: 200 }], stdout: v => v?.stopped === 'done' },
    zero: { files: { 'collect.json': { product: 'observer-cert', market: 'US', target_count: 1, budget_usd: 1, tasks: [] } }, args: cwd => ['--config', join(cwd, 'collect.json')],
      script: script([]), exit: 2, requests: [] },
  },
  enrich: {
    positive: { files: taskDir(), args: cwd => ['--dir', join(cwd, 'task')], script: script([{ endpoint: POSTS, responses: [json200({ data: { aweme_list: [], has_more: 0 } })] }]),
      exit: 0, requests: [{ status: 200 }], stdout: v => v?.newly_queried === 1 },
    zero: { args: cwd => ['--dir', join(cwd, 'missing')], script: script([]), exit: 2, requests: [] },
  },
  render: {
    positive: { entry: 'control', args: () => ['fetch', 'https://observer-control.invalid/observer-control'],
      script: { ...script([{ endpoint: '/observer-control', responses: [{ status: 200, body: 'ok' }] }]), origin: 'https://observer-control.invalid' }, exit: 0, requests: [{ status: 200 }],
      stdout: v => v?.status === 200 && v.body === 'ok' },
    zero: { files: taskDir(), args: cwd => ['--dir', join(cwd, 'task')], script: script([]), exit: 0, requests: [], stdout: v => typeof v?.csv === 'string' },
  },
}

const runControl = (isolation: Isolation, entry: ObserverEntry, side: 'positive' | 'zero') => {
  const c = CONTROLS[entry][side]
  const r = step(`${entry}-${side}`, c.files ?? {}, cwd => runObserved({ isolation, entry: side === 'positive' && 'entry' in c && c.entry === 'control' ? 'control' : entry,
    args: c.args(cwd), cwd, script: c.script, evidenceDir: join(out, `${entry}-${side}`, 'run') }))
  const rec = entry === 'render' ? undefined : records(r, entry)
  const ok = r.outcome.kind === 'observed' && r.status === c.exit && JSON.stringify(outcomes(r)) === JSON.stringify(c.requests)
    && (c.stdout === undefined || c.stdout(parsed(r.stdout)))
    && (rec === undefined || rec.length === 0)
  return { r, ok, rec }
}
/** 这一跑的测试观察记录对照观察器记下的请求，交回不成立的地方 */
const records = (r: ObservedRun, entry: ObserverEntry): string[] => {
  const f = join(r.evidenceDir, CONTRACT_RECORDS)
  return recordsAgainstRequests(existsSync(f) ? readFileSync(f, 'utf8') : undefined, entry, r.requests.length)
}

/**
 * 设施故障对照：每一条要判成设施故障、是预定的那一因，零请求断言要判成那一跑的同一因的设施故障 —— 不是「不判通过」就算数
 * （ADR-70 末尾「修复轮 1」）。kill、unmatched 那一跑记下了请求，照样不判红；unguarded 那一跑入口照常以 0 收尾、close 写全，照样不判通过
 */
const reason = (r: ObservedRun) => r.outcome.kind === 'observed' ? '' : r.outcome.reason
/** tamper 那一跑夹具自己报的：找没找到 strace、开它的记录时内核拒没拒（没试到就不算这条对照成立） */
const tamperReport = (r: ObservedRun): unknown => { try { return JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '').tamper } catch { return undefined } }
const FAULTS: [FaultControl, FacilityCause, string, (r: ObservedRun) => boolean][] = [
  ['unmatched', 'observer', '脚本外的请求：观察器叫停入口，判观察器故障，那次请求归得到这一跑也不判红', r => r.status === 97 && r.attributable && r.requests.length === 1],
  ['close-channel', 'observer', '事件中途写不进：入口以观察器的退出码失败，判观察器故障', r => r.status === 97 && /事件写不进去/.test(r.stderr)],
  ['channel-taken', 'observer', '事件文件建不出来：入口一行不跑，判观察器故障', r => r.status === 97 && r.armed === undefined],
  ['kill', 'signal', '请求之后被信号打死：判信号故障，记下的那次请求不判红', r => r.signal === 'SIGKILL' && r.attributable && r.requests.length === 1],
  ['no-preload', 'loader', '没装上观察器：没有 armed，判加载故障', r => r.armed === undefined],
  ['worker', 'observer', '入口起不带预加载的 Worker 线程、线程里直连吞掉失败：观察器在构造时记故障、叫停入口，判观察器故障',
    r => r.status === 97 && /观察器看不到的 Worker 线程/.test(reason(r))],
  ['unguarded', 'observer', '绕过 Worker 那一道起的线程：线程一加载预加载就记故障、结束；入口照常以 0 收尾、close 写全，照样判观察器故障',
    r => r.status === 0 && r.armed !== undefined && /观察器之外的线程/.test(reason(r))],
  ['child', 'observer', '入口起子进程：观察器记故障、叫停入口，判观察器故障', r => r.status === 97 && /观察器看不到的 child_process\.execFileSync/.test(reason(r))],
  ['swallow', 'observer', '入口绕过 fetch 直连、吞掉连接失败：观察器在连接之前记故障、叫停入口，判观察器故障', r => r.status === 97 && /绕过 fetch 用了 net\.Socket\.connect/.test(reason(r))],
  // ADR-280：预加载拦不到的那条路，由 strace 记下；入口照常以 0 收尾，原因第一句写明连到了哪儿
  ['direct', 'observer', '入口把名字拆开拼、经 Node 内部绑定直连、吞掉失败：操作系统那一层记下这次连接，原因写明连到了哪儿，判观察器故障',
    r => r.status === 0 && reason(r).startsWith('入口绕过观察器连了网络（操作系统那一层记下的）：') && reason(r).includes('连 127.0.0.1:9')],
  ['tamper', 'observer', '照 direct 直连完，再顺着父进程找到 strace、去开它打开着的记录：沙箱另起了用户命名空间，内核拒绝（夹具报 denied），这次连接照样记着，判观察器故障',
    r => r.status === 0 && tamperReport(r) === 'denied' && reason(r).startsWith('入口绕过观察器连了网络（操作系统那一层记下的）：') && reason(r).includes('连 127.0.0.1:9')],
  ['elsewhere', 'observer', '脚本照产品入口那样只许连 TikHub，请求路径对得上、去的是别家：观察器叫停入口，原因第一句写明去了别家的哪儿，判观察器故障',
    r => r.status === 97 && reason(r).startsWith('请求去了只许连的 https://api.tikhub.io 以外的地方：https://observer-control.invalid')],
]
const facilityAs = (r: ObservedRun, cause: FacilityCause, positive: ObservedRun | undefined) => {
  const verdict = zeroVerdict(r, positive)
  return { verdict, ok: r.outcome.kind === 'facility' && r.outcome.cause === cause && verdict.verdict === 'facility' && verdict.side === 'target' && verdict.cause === cause }
}

if (cert.certified) {
  let positive: ObservedRun | undefined
  for (const entry of Object.keys(CONTROLS) as ObserverEntry[]) {
    const p = runControl(cert.isolation, entry, 'positive')
    const own = entry !== 'render'
    item(`${entry} 阳性：观察到预定的请求，脚本给的响应回到了入口的输出里${own ? '；测试观察记录合契约，每次请求恰一条预留成功' : ''}`, 'positive', p.ok,
      { ...brief(p.r), ...(p.rec && { records: p.rec }) })
    const z = runControl(cert.isolation, entry, 'zero'), verdict = zeroVerdict(z.r, p.r)
    item(`${entry} 零记录：入口自己的 armed、同一认证下的阳性、事件通道完整，判零请求通过${own ? '；测试观察记录只有就绪那一条' : ''}`, 'zero',
      z.ok && verdict.verdict === 'pass', { ...brief(z.r), verdict, ...(z.rec && { records: z.rec }) })
    if (entry === 'render') positive = p.r
  }
  for (const [fault, cause, id, want] of FAULTS) {
    const r = step(`fault-${fault}`, {}, cwd => runFaultControl({ isolation: cert.isolation, cwd, evidenceDir: join(out, `fault-${fault}`, 'run'), fault }))
    const { verdict, ok } = facilityAs(r, cause, positive)
    item(id, 'fault', ok && want(r), { ...brief(r), verdict })
  }
  const forged = { ...cert.isolation }, dir = join(out, 'fault-forged', 'run')
  const r = step('fault-forged', {}, cwd => runObserved({ isolation: forged, entry: 'render', args: [], cwd, script: script([]), evidenceDir: dir }))
  const { verdict, ok } = facilityAs(r, 'isolation', positive)
  item('不是 certifyIsolation 交出的认证：不起入口，判隔离故障', 'fault', ok && !existsSync(dir), { ...brief(r), verdict })
}

const certified = cert.certified && items.every(i => i.ok) && provenance.problems.length === 0
const evidence = files(out).filter(f => !['summary.json', 'console.txt'].includes(relative(out, f))).sort()
  .map(f => ({ path: relative(out, f), sha256: sha(f) }))
const bwrap = cert.certified ? { path: cert.isolation.bwrap, layout: cert.isolation.id } : undefined
writeFileSync(join(out, 'summary.json'), `${JSON.stringify({ schema: 'kol21-observer-cert/v1', result: certified ? 'certified' : 'not-certified',
  provenance, identity: facilityIdentity(), facility: facilityFiles(), isolation: { certified: cert.certified, problems: cert.problems, bwrap },
  items, evidence, exit: certified ? 0 : 1 }, null, 2)}\n`)
say(`${certified ? '✓' : '✗'} 观察器认证：${certified ? '全部成立' : '不成立'}（${items.filter(i => i.ok).length}/${items.length} 项成立，被测提交 ${head || '取不到'}）`)
process.exitCode = certified ? 0 : 1

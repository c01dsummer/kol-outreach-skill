#!/usr/bin/env tsx
/**
 * 每一跑 CI 结束后，把三道检查的结论留进那条 PR 的一条留档评论（ADR-276）：取数与写评论的入口，判定在 `check-verdicts-rule.ts`。
 *
 * 只在 GitHub 上跑（`.github/workflows/check-verdicts.yml`）：`check` 或 `same-spot` 每跑完一次触发一次，另外每天定时扫一遍。
 * 那份工作流跑的是主干上的这份脚本、读的是那几跑的记录与日志，不检出、不执行 PR 的代码；令牌能写 PR 评论。
 *
 * 要的环境变量：`GITHUB_REPOSITORY`（主人/仓库）、`GITHUB_TOKEN`。刚跑完一跑触发时再给 `VERDICTS_RUN_ID`（那一跑）与
 * `VERDICTS_RUN_ATTEMPT`（第几次尝试）；不给就是定时扫：从 `VERDICTS_SWEEP_DAYS` 天前（默认 7）到 `VERDICTS_SWEEP_UNTIL_DAYS` 天前（默认 0，即今天）建的 PR 上的全部运行，留档里还没有的补上。
 * 设了 `VERDICTS_DRY_RUN=1` 就只打出要追加的行，不写评论（本地拿真实的几跑试读用）。
 *
 * 一跑是哪条 PR 的，只认 GitHub 的 PR 记录（`prOfRun`）：头分支、头仓库对得上、这一跑建起来时开着的恰好一条；不论哪种触发，
 * 头提交又是一条先关掉的 PR 的头提交，认不出。不读日志里写的号。
 * 每次只追加留档里还没有确定结论的键（运行 + 第几次尝试 + 哪道检查），记过「无从确认」的读到了别的结论再追加一行；不改旧行。
 * 取不到、对不上的一律写「无从确认」，不写成没红。认不出是哪条 PR 的：检查链或判拦那一步一步都没起（排着队、检出时就被取消）的只打 warning，
 * 那几道检查本来就没跑到；那一步起过却认不出的打 error —— 留档漏了它，又分不清漏了还是没跑过，要当天就看得见。
 * 日志只在判一跑时取，判完就扔，不攒在内存里。
 * 一跑取数出错、写评论出错都打一条 error，别的照常做完，最后以 1 退出（Actions 页上红）；漏下的由下一次触发或每天那一扫补上。
 */
import fs from 'node:fs'

import {
  CHECKS, type CheckVerdict, type Verdict, type JobRecord, MARKER, type PullRecord, type RunInfo,
  attemptsOf, chainVerdict, checksOf, commentWrites, isChainJob, isChainStep, isPrRun, isSameSpotJob, isSameSpotRun, isSameSpotStep, keysIn,
  needsLook, prOfRun, rowKey, rowOf, sameSpotVerdict, shouldAppend, stepStarted, stripStamp,
} from './check-verdicts-rule.js'

function need(name: string): string {
  const v = process.env[name]
  if (!v) { console.error(`✗ 检查结论留档：缺环境变量 ${name}（ADR-276）`); process.exit(1) }
  return v
}

const repo = need('GITHUB_REPOSITORY'), token = need('GITHUB_TOKEN')
const dryRun = process.env.VERDICTS_DRY_RUN === '1'
const pkg = (JSON.parse(fs.readFileSync('package.json', 'utf8')) as { name: string }).name
const BOT = 'github-actions[bot]'
const WORKFLOWS = ['check.yml', 'same-spot.yml']

const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }

/**
 * 工作流令牌按仓库每小时只有 1000 次请求（GitHub 文档「Rate limits for the REST API」），`check`、`same-spot` 也用同一份。
 * 每次回应都带剩余次数（`x-ratelimit-remaining`）；每发一次读请求之前看一眼，剩到 `RESERVE` 以下就不再读（`QuotaStop`），留给那两份工作流，
 * 攒下的照写（最多 `FLUSH_EVERY` 跑的行，写之前各重读一次那条评论），打一条 error 说下一次从哪天起（`main`）。
 */
const RESERVE = 300
let remaining = Number.POSITIVE_INFINITY
/** 写攒下的行时不拦：那几次读写是把已经判出来的行落下来，拦了就白判了 */
let writing = false
class QuotaStop extends Error {}
function guard(): void {
  if (!writing && remaining < RESERVE) throw new QuotaStop(`请求额度只剩 ${remaining} 次`)
}
function note(res: Response): void {
  const left = Number(res.headers.get('x-ratelimit-remaining'))
  if (res.headers.get('x-ratelimit-remaining') !== null && Number.isFinite(left)) remaining = left
}

async function api<T>(path: string, init?: { method: string; body: unknown }): Promise<T> {
  guard()
  const res = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
    method: init?.method ?? 'GET', headers, body: init === undefined ? undefined : JSON.stringify(init.body),
  })
  note(res)
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path}：HTTP ${res.status}`)
  return await res.json() as T
}

/** 按页取完（GitHub 的列表接口一页最多 100 条） */
async function pages<T>(path: string, pick: (page: unknown) => T[]): Promise<T[]> {
  const all: T[] = []
  for (let page = 1; ; page++) {
    const batch = pick(await api<unknown>(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`))
    all.push(...batch)
    if (batch.length < 100) return all
  }
}

/** job 日志原文按行（已去时间戳），按 job 记下来不重取。取不到交回 undefined —— 判定那边记「无从确认」，下一次还会再读 */
const logs = new Map<number, string[] | undefined>()
async function logOf(jobId: number): Promise<string[] | undefined> {
  if (!logs.has(jobId)) {
    guard()
    const res = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${jobId}/logs`, { headers })
    note(res)
    logs.set(jobId, res.ok ? (await res.text()).split(/\r?\n/).map(stripStamp) : undefined)
  }
  return logs.get(jobId)
}

interface Run {
  id: number; run_attempt: number; event: string; status: string; path: string; head_branch: string; head_sha: string
  html_url: string; updated_at: string; run_started_at: string; created_at: string
  head_repository: { full_name: string; owner: { login: string } } | null
}
type Todo = { run: Run; attempt: number }

/** 一条分支上开过的全部 PR（开着的、关了的），按头仓库主人与分支名取一次 */
const pullsByHead = new Map<string, PullRecord[]>()
async function pullsOf(owner: string, branch: string): Promise<PullRecord[]> {
  const k = `${owner}:${branch}`
  if (!pullsByHead.has(k)) pullsByHead.set(k, await pages<PullRecord>(`pulls?state=all&head=${encodeURIComponent(k)}`, p => p as PullRecord[]))
  return pullsByHead.get(k)!
}

/** 每条 PR 的留档评论与已记的键，读一次 */
type Ledger = { older: string[]; last?: { id: number; body: string }; have: Map<string, string>; fresh: Array<{ when: string; row: string }> }
const ledgers = new Map<number, Ledger>()
async function ledgerOf(pr: number): Promise<Ledger> {
  if (!ledgers.has(pr)) {
    const comments = (await pages<{ id: number; body: string; user: { login: string } }>(`issues/${pr}/comments`, p => p as never))
      .filter(c => c.user.login === BOT && c.body.startsWith(MARKER))
    ledgers.set(pr, { older: comments.slice(0, -1).map(c => c.body), last: comments.at(-1), have: keysIn(comments.map(c => c.body)), fresh: [] })
  }
  return ledgers.get(pr)!
}

let failed = 0

/** 一跑的一次尝试：认出是哪条 PR 的、判出几道检查，该记的行挂到那条 PR 的待写里 */
async function look({ run, attempt }: Todo): Promise<void> {
  const keys = checksOf(run).map(c => rowKey(run.id, attempt, c))
  const got = run.head_repository === null ? prOfRun(run, []) : prOfRun(run, await pullsOf(run.head_repository.owner.login, run.head_branch))
  const ledger = 'pr' in got ? await ledgerOf(got.pr) : undefined
  if (ledger !== undefined && !keys.some(k => needsLook(ledger.have, k))) return

  const a = await api<Run>(`actions/runs/${run.id}/attempts/${attempt}`)
  const jobs = await pages<JobRecord>(`actions/runs/${run.id}/attempts/${attempt}/jobs`, p => (p as { jobs: JobRecord[] }).jobs)
  const one = (isJob: (j: JobRecord) => boolean) => { const js = jobs.filter(isJob); return js.length === 1 ? js[0] : undefined }
  if (ledger === undefined) {
    const why = 'why' in got ? got.why : ''
    const ran = isSameSpotRun(run) ? stepStarted(one(isSameSpotJob), isSameSpotStep, true) : stepStarted(one(isChainJob), isChainStep, true)
    if (ran) {
      failed++
      console.log(`::error title=检查结论留档::运行 ${run.id} 第 ${attempt} 次：检查跑过，却认不出是哪条 PR 的（${why}），这次没留档（ADR-276）`)
    } else {
      console.log(`::warning title=检查结论留档::运行 ${run.id} 第 ${attempt} 次：检查一步都没起，认不出是哪条 PR 的（${why}），不留档`)
    }
    return
  }
  const info: RunInfo = { id: run.id, attempt, url: `${run.html_url}/attempts/${attempt}`, event: a.event, headSha: a.head_sha, completedAt: a.updated_at }
  let verdicts: Array<{ v: CheckVerdict; at: string | null }>
  if (isSameSpotRun(run)) {
    const job = one(isSameSpotJob)
    const log = stepStarted(job, isSameSpotStep, false) ? await logOf(job.id) : undefined
    verdicts = [{ v: sameSpotVerdict(jobs, a.run_started_at, log), at: job?.completed_at ?? null }]
  } else {
    const job = one(isChainJob)
    const log = stepStarted(job, isChainStep, true) ? await logOf(job.id) : undefined
    verdicts = ([[CHECKS.adr, 'adr'], [CHECKS.audit, 'audit']] as const)
      .map(([c, step]) => ({ v: chainVerdict(c, step, jobs, a.run_started_at, log, pkg), at: job?.completed_at ?? null }))
  }
  for (const { v, at } of verdicts) {
    const key = rowKey(run.id, attempt, v.check)
    if (!shouldAppend(ledger.have, key, v.verdict)) continue
    ledger.have.set(key, v.verdict)
    ledger.fresh.push({ when: at ?? info.completedAt, row: rowOf(info, v, at) })
  }
}

const todosOf = (r: Run): Todo[] => attemptsOf(r).map(attempt => ({ run: r, attempt }))

/**
 * 要看的几跑。
 * - 有 `VERDICTS_RUN_ID`（刚跑完一跑触发的）：那一跑那一次，加上同一分支上两份工作流已跑完的最近各 100 跑。
 * - 没有（每天定时、手动那一跑）：两份工作流从几天前到几天前（默认最近 7 天）每一天建的、已跑完的全部运行。
 *   刚跑完触发的那一跑排不上队被顶掉、写评论出错、或分支后来再没跑过 CI，都由它在日志还在的时候补上。
 * 只看 PR 上触发的（推送、评审）。推到主干的不留档：主干上的提交事后重跑就是当时的结论。
 */
async function todos(): Promise<Todo[]> {
  const idText = process.env.VERDICTS_RUN_ID ?? ''
  const prOnly = (rs: readonly Run[]) => rs.filter(isPrRun)
  if (idText !== '') {
    const run = await api<Run>(`actions/runs/${Number(idText)}`)
    sweepStart = run.created_at.slice(0, 10)
    if (!isPrRun(run)) { console.log(`这一跑是 ${run.event} 触发的，不是 PR 上的，不留档（ADR-276）`); return [] }
    const list: Todo[] = [{ run, attempt: Number(need('VERDICTS_RUN_ATTEMPT')) }]
    for (const wf of WORKFLOWS) {
      const got = await api<{ workflow_runs: Run[] }>(`actions/workflows/${wf}/runs?branch=${encodeURIComponent(run.head_branch)}&status=completed&per_page=100`)
      list.push(...prOnly(got.workflow_runs).flatMap(todosOf))
    }
    return list
  }
  const from = Number(process.env.VERDICTS_SWEEP_DAYS || '7'), until = Number(process.env.VERDICTS_SWEEP_UNTIL_DAYS || '0')
  if (![from, until].every(n => Number.isInteger(n) && n >= 0 && n <= 90) || until >= from) {
    console.error(`✗ 检查结论留档：扫的是「几天前」到「几天前」，要写 0 到 90 的整数、前一个大于后一个，读到的是「${process.env.VERDICTS_SWEEP_DAYS}」「${process.env.VERDICTS_SWEEP_UNTIL_DAYS}」（ADR-276）`)
    process.exit(1)
  }
  // 一天一天地列：GitHub 按日期筛的列表一次最多交回 1000 条，整段一起列会悄悄少掉最老的
  const list: Todo[] = []
  // 「今天」开跑时取一次：列到一半跨过 UTC 零点时每次现取，会一下跳两天、漏掉一天
  const now = Date.now()
  const dayOf = (d: number) => new Date(now - d * 86400_000).toISOString().slice(0, 10)
  sweepStart = dayOf(from)
  for (let d = from; d >= until; d--) {
    const day = dayOf(d)
    for (const wf of WORKFLOWS) {
      const got = await pages<Run>(`actions/workflows/${wf}/runs?status=completed&created=${day}`, p => (p as { workflow_runs: Run[] }).workflow_runs)
      if (got.length >= 1000) throw new Error(`${wf} 在 ${day} 一天就有 1000 跑以上，列不全`)
      list.push(...prOnly(got).flatMap(todosOf))
    }
  }
  return list
}

/** 那一扫从哪天扫起：列运行时额度就不够了，一跑都还没看，下一次仍从这一天起 */
let sweepStart: string | undefined

/** 把攒下的行写进各条 PR 的留档评论，写完清空；扫很多跑时每看完一批就写一次，中途被杀也留得下已写的 */
async function flush(): Promise<void> {
  for (const [pr, ledger] of ledgers) {
    if (ledger.fresh.length === 0) continue
    // 按完成时间排；同一时刻的（沿用前一次结果的 job 完成时间相同）按行本身排，第 1 次在第 2 次前面
    const rows = ledger.fresh.sort((x, y) => (x.when < y.when ? -1 : x.when > y.when ? 1 : x.row < y.row ? -1 : x.row > y.row ? 1 : 0)).map(f => f.row)
    ledger.fresh = []
    console.log(`检查结论留档：PR #${pr}，新记 ${rows.length} 行`)
    for (const row of rows) console.log(row)
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `PR #${pr}：新记 ${rows.length} 行\n\n${rows.join('\n')}\n\n`)
    if (dryRun) continue
    writing = true
    try {
      // 写之前重读那条评论再接上去：另一份同时在跑的（跑完一跑触发的与那一扫各在各的并发组）可能刚往里写过，拿开头读的那份去盖会把它写的冲掉。
      // 读与写之间那一下仍可能被插进来，见 ADR-276 第五节
      // 重读到的若已有这个键的确定结论（另一份刚写的），这边算出的「无从确认」就不再追加，照 `shouldAppend` 按键判
      const last = ledger.last === undefined ? undefined : await api<{ id: number; body: string }>(`issues/comments/${ledger.last.id}`)
      const there = keysIn([...ledger.older, ...(last === undefined ? [] : [last.body])])
      const keep = rows.filter(r => {
        const [[key, verdict]] = [...keysIn([r])]
        if (!shouldAppend(there, key, verdict as Verdict)) return false
        there.set(key, verdict)
        return true
      })
      if (keep.length === 0) continue
      for (const w of commentWrites(last === undefined ? undefined : { id: last.id, body: last.body }, keep)) {
        const got = w.id === undefined
          ? await api<{ id: number }>(`issues/${pr}/comments`, { method: 'POST', body: { body: w.body } })
          : await api<{ id: number }>(`issues/comments/${w.id}`, { method: 'PATCH', body: { body: w.body } })
        ledger.last = { id: got.id, body: w.body }
      }
    } catch (e) {
      failed++
      console.log(`::error title=检查结论留档::PR #${pr}：${(e as Error).message}`)
      ledgers.delete(pr) // 下次用到时重读评论，没写进去的键由下一次触发或那一扫补上
    } finally { writing = false }
  }
}

/** 额度不够了：写完攒下的，说下一次从哪天起，以 1 退出 */
async function stopAt(day: string | undefined): Promise<never> {
  await flush()
  console.log(`::error title=检查结论留档::请求额度只剩 ${remaining} 次，留给 check 与 same-spot，停在 ${day ?? '还没列出的'}（UTC）建的运行；手动补扫的，一小时后从那天扫起，填「从几天前扫起」时按 UTC 日期换算；跑完一跑触发的，漏下的由下一次触发或每天那一扫补上（ADR-276）`)
  process.exit(1)
}

const FLUSH_EVERY = 50

async function main(): Promise<void> {
  const seen = new Set<string>()
  let list: Todo[]
  try { list = await todos() } catch (e) { if (e instanceof QuotaStop) return await stopAt(sweepStart); throw e }
  for (const t of list) {
    const k = `${t.run.id}/${t.attempt}`
    if (seen.has(k)) continue
    if (remaining < RESERVE) await stopAt(t.run.created_at.slice(0, 10))
    seen.add(k)
    // 一跑出错不拖累别的：记下来，别的照常算、照常写，最后以 1 退出；额度不够是停下，不算这一跑出错
    try { await look(t) } catch (e) {
      if (e instanceof QuotaStop) await stopAt(t.run.created_at.slice(0, 10))
      failed++; console.log(`::error title=检查结论留档::运行 ${t.run.id} 第 ${t.attempt} 次：${(e as Error).message}`)
    } finally { logs.clear() }
    if (seen.size % FLUSH_EVERY === 0) await flush()
  }
  await flush()
  if (failed > 0) process.exit(1)
}

await main()

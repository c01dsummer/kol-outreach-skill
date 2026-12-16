#!/usr/bin/env tsx
/**
 * 每一跑 CI 结束后，把三道检查的结论留进那条 PR 的一条留档评论（ADR-276）：取数与写评论的入口，判定在 `check-verdicts-rule.ts`。
 *
 * 只在 GitHub 上跑（`.github/workflows/check-verdicts.yml`）：`check` 或 `same-spot` 每跑完一次触发一次，另外每天定时扫一遍。
 * 那份工作流跑的是主干上的这份脚本、读的是那几跑的记录与日志，不检出、不执行 PR 的代码；令牌能写 PR 评论。
 *
 * 要的环境变量：`GITHUB_REPOSITORY`（主人/仓库）、`GITHUB_TOKEN`。刚跑完一跑触发时再给 `VERDICTS_RUN_ID`（那一跑）与
 * `VERDICTS_RUN_ATTEMPT`（第几次尝试）；不给就是定时扫：最近 `VERDICTS_SWEEP_DAYS` 天（默认 7）里 PR 上的全部运行，留档里还没有的补上。
 * 设了 `VERDICTS_DRY_RUN=1` 就只打出要追加的行，不写评论（本地拿真实的几跑试读用）。
 *
 * 一跑是哪条 PR 的，只从日志里 PR 的代码起跑之前那一处读 runner 与检出那一步自己写的那一行（`prFromLog`）；运行记录里挂的 PR 与「头提交在哪几条 PR 上」只拿来先找留档评论、
 * 省得每跑都取日志 —— 找到的那条留档里这一跑的键都已有确定结论，就不再取；否则取日志、按日志里的号记。
 * 每次只追加留档里还没有确定结论的键（运行 + 第几次尝试 + 哪道检查），记过「无从确认」的读到了别的结论再追加一行；不改旧行。
 * 取不到、对不上的一律写「无从确认」，不写成没红。认不出是哪条 PR 的：检查链或判拦那一步一步都没起（排着队、检出时就被取消）的只打 warning，
 * 那几道检查本来就没跑到；那一步起过却认不出的打 error —— 留档漏了它，又分不清漏了还是没跑过，要当天就看得见。
 * 一跑取数出错、写评论出错都打一条 error，别的照常做完，最后以 1 退出（Actions 页上红）；漏下的由下一次触发或每天那一扫补上。
 */
import fs from 'node:fs'

import {
  CHECKS, type CheckVerdict, type JobRecord, MARKER, type RunInfo,
  chainVerdict, commentWrites, isChainJob, isChainStep, isSameSpotJob, isSameSpotStep, keysIn, needsLook, prFromLog, rowKey, rowOf,
  sameSpotVerdict, shouldAppend, stripStamp,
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
const PR_EVENTS = new Set(['pull_request', 'pull_request_review'])
const WORKFLOWS = ['check.yml', 'same-spot.yml']

const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }

async function api<T>(path: string, init?: { method: string; body: unknown }): Promise<T> {
  const res = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
    method: init?.method ?? 'GET', headers, body: init === undefined ? undefined : JSON.stringify(init.body),
  })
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
    const res = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${jobId}/logs`, { headers })
    logs.set(jobId, res.ok ? (await res.text()).split(/\r?\n/).map(stripStamp) : undefined)
  }
  return logs.get(jobId)
}

interface Run {
  id: number; run_attempt: number; event: string; status: string; path: string; head_branch: string; head_sha: string
  html_url: string; updated_at: string; run_started_at: string; pull_requests: Array<{ number: number }>
}
type Todo = { run: Run; attempt: number }

const isSameSpotRun = (r: Run) => r.path.endsWith('/same-spot.yml')
const checksOf = (r: Run) => (isSameSpotRun(r) ? [CHECKS.sameSpot] : [CHECKS.adr, CHECKS.audit])

/** 先去哪条 PR 的留档里看：运行记录里挂着的恰好一条，没挂就问头提交在哪几条 PR 上、分支名对得上的恰好一条。只用来找评论，不用来记 */
const guesses = new Map<string, number | undefined>()
async function lookupPr(run: Run): Promise<number | undefined> {
  const nums = [...new Set(run.pull_requests.map(p => p.number))]
  if (nums.length === 1) return nums[0]
  const k = `${run.head_sha}/${run.head_branch}`
  if (!guesses.has(k)) {
    const prs = await api<Array<{ number: number; head: { ref: string } }>>(`commits/${run.head_sha}/pulls`)
    const hit = prs.filter(p => p.head.ref === run.head_branch)
    guesses.set(k, hit.length === 1 ? hit[0].number : undefined)
  }
  return guesses.get(k)
}

/** 每条 PR 的留档评论与已记的键，读一次 */
type Ledger = { last?: { id: number; body: string }; have: Map<string, string>; fresh: Array<{ when: string; row: string }> }
const ledgers = new Map<number, Ledger>()
async function ledgerOf(pr: number): Promise<Ledger> {
  if (!ledgers.has(pr)) {
    const comments = (await pages<{ id: number; body: string; user: { login: string } }>(`issues/${pr}/comments`, p => p as never))
      .filter(c => c.user.login === BOT && c.body.startsWith(MARKER))
    ledgers.set(pr, { last: comments.at(-1), have: keysIn(comments.map(c => c.body)), fresh: [] })
  }
  return ledgers.get(pr)!
}

/** 一跑是哪条 PR 的：从这一次尝试里真起过的 job 的日志里读，读到为止；同一跑各次尝试是同一条 PR，按运行记下来 */
const prOfRun = new Map<number, number>()
async function prFromJobs(run: Run, jobs: readonly JobRecord[]): Promise<number | undefined> {
  const known = prOfRun.get(run.id)
  if (known !== undefined) return known
  const started = (j: JobRecord) => (j.steps ?? []).some(s => s.name !== 'Set up job' && s.conclusion !== null && s.conclusion !== 'skipped')
  // 检查链与「同一处」那个 job 排前面：判定反正要它的日志
  const order = [...jobs.filter(j => isChainJob(j) || isSameSpotJob(j)), ...jobs.filter(j => !isChainJob(j) && !isSameSpotJob(j))]
  for (const j of order.filter(started)) {
    const pr = prFromLog((await logOf(j.id)) ?? [], isSameSpotRun(run) ? 'sameSpot' : 'check')
    if (pr !== undefined) { prOfRun.set(run.id, pr); return pr }
  }
  return undefined
}

let failed = 0

/** 一跑的一次尝试：认出是哪条 PR 的、判出几道检查，该记的行挂到那条 PR 的待写里 */
async function look({ run, attempt }: Todo): Promise<void> {
  const keys = checksOf(run).map(c => rowKey(run.id, attempt, c))
  const guess = await lookupPr(run)
  if (guess !== undefined) {
    const g = await ledgerOf(guess)
    if (!keys.some(k => needsLook(g.have, k))) return
  }

  const a = await api<Run>(`actions/runs/${run.id}/attempts/${attempt}`)
  const jobs = await pages<JobRecord>(`actions/runs/${run.id}/attempts/${attempt}/jobs`, p => (p as { jobs: JobRecord[] }).jobs)
  const pr = await prFromJobs(run, jobs)
  const one = (isJob: (j: JobRecord) => boolean) => { const js = jobs.filter(isJob); return js.length === 1 ? js[0] : undefined }
  // 那一步真起过才取日志；「同一处」成功了不用看日志
  const stepStarted = (j: JobRecord | undefined, isStep: typeof isChainStep, needOnSuccess: boolean): j is JobRecord =>
    j !== undefined && (j.steps ?? []).some(s => isStep(s) && s.conclusion !== null && s.conclusion !== 'skipped' && (needOnSuccess || s.conclusion !== 'success'))
  if (pr === undefined) {
    const ran = isSameSpotRun(run) ? stepStarted(one(isSameSpotJob), isSameSpotStep, true) : stepStarted(one(isChainJob), isChainStep, true)
    if (ran) {
      failed++
      console.log(`::error title=检查结论留档::运行 ${run.id} 第 ${attempt} 次：检查跑过，日志里却认不出是哪条 PR 的（检出那一行或 SAME_SPOT_PR 那一行的写法变了、日志取不到，或日志里多出了假的一段），这次没留档（ADR-276）`)
    } else {
      console.log(`::warning title=检查结论留档::运行 ${run.id} 第 ${attempt} 次：检查一步都没起，认不出是哪条 PR 的，不留档`)
    }
    return
  }
  const ledger = await ledgerOf(pr)
  if (!keys.some(k => needsLook(ledger.have, k))) return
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

/** 一跑的每一次尝试（重跑过的，第 1 次到最后一次各算一次） */
const attemptsOf = (r: Run): Todo[] => Array.from({ length: r.run_attempt }, (_u, i) => ({ run: r, attempt: i + 1 }))

/**
 * 要看的几跑。
 * - 有 `VERDICTS_RUN_ID`（刚跑完一跑触发的）：那一跑那一次，加上同一分支上两份工作流已跑完的最近各 100 跑。
 * - 没有（每天定时那一跑）：两份工作流最近 `VERDICTS_SWEEP_DAYS` 天（默认 7）里建的、已跑完的全部运行。
 *   刚跑完触发的那一跑排不上队被顶掉、写评论出错、或分支后来再没跑过 CI，都由它在日志还在的时候补上。
 * 只看 PR 上触发的（推送、评审）。推到主干的不留档：主干上的提交事后重跑就是当时的结论。
 */
async function todos(): Promise<Todo[]> {
  const idText = process.env.VERDICTS_RUN_ID ?? ''
  const prOnly = (rs: readonly Run[]) => rs.filter(r => PR_EVENTS.has(r.event))
  if (idText !== '') {
    const run = await api<Run>(`actions/runs/${Number(idText)}`)
    if (!PR_EVENTS.has(run.event)) { console.log(`这一跑是 ${run.event} 触发的，不是 PR 上的，不留档（ADR-276）`); return [] }
    const list: Todo[] = [{ run, attempt: Number(need('VERDICTS_RUN_ATTEMPT')) }]
    for (const wf of WORKFLOWS) {
      const got = await api<{ workflow_runs: Run[] }>(`actions/workflows/${wf}/runs?branch=${encodeURIComponent(run.head_branch)}&status=completed&per_page=100`)
      list.push(...prOnly(got.workflow_runs).flatMap(attemptsOf))
    }
    return list
  }
  const days = Number(process.env.VERDICTS_SWEEP_DAYS ?? '7')
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10)
  const list: Todo[] = []
  for (const wf of WORKFLOWS) {
    list.push(...prOnly(await pages<Run>(`actions/workflows/${wf}/runs?status=completed&created=%3E%3D${since}`, p => (p as { workflow_runs: Run[] }).workflow_runs)).flatMap(attemptsOf))
  }
  return list
}

async function main(): Promise<void> {
  const seen = new Set<string>()
  for (const t of await todos()) {
    const k = `${t.run.id}/${t.attempt}`
    if (seen.has(k)) continue
    seen.add(k)
    // 一跑出错不拖累别的：记下来，别的照常算、照常写，最后以 1 退出
    try { await look(t) } catch (e) { failed++; console.log(`::error title=检查结论留档::运行 ${t.run.id} 第 ${t.attempt} 次：${(e as Error).message}`) }
  }
  for (const [pr, ledger] of ledgers) {
    if (ledger.fresh.length === 0) continue
    // 按完成时间排；同一时刻的（沿用前一次结果的 job 完成时间相同）按行本身排，第 1 次在第 2 次前面
    const rows = ledger.fresh.sort((x, y) => (x.when < y.when ? -1 : x.when > y.when ? 1 : x.row < y.row ? -1 : x.row > y.row ? 1 : 0)).map(f => f.row)
    console.log(`检查结论留档：PR #${pr}，新记 ${rows.length} 行`)
    for (const row of rows) console.log(row)
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `PR #${pr}：新记 ${rows.length} 行\n\n${rows.join('\n')}\n\n`)
    if (dryRun) continue
    try {
      for (const w of commentWrites(ledger.last, rows)) {
        if (w.id === undefined) await api(`issues/${pr}/comments`, { method: 'POST', body: { body: w.body } })
        else await api(`issues/comments/${w.id}`, { method: 'PATCH', body: { body: w.body } })
      }
    } catch (e) { failed++; console.log(`::error title=检查结论留档::PR #${pr}：${(e as Error).message}`) }
  }
  if (failed > 0) process.exit(1)
}

await main()

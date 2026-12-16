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
 * 每次都只补留档里还没有的键（运行 + 第几次尝试 + 哪道检查），所以重复跑、几种触发叠在一起都不会记重；只追加，不改旧行。
 * 取不到、对不上的一律写「无从确认」，不写成没红；认不出是哪条 PR、写评论出错就打一条 warning 或 error，
 * 以 1 退出（Actions 页上看得见），漏下的由下一次触发或每天那一扫补上。
 */
import fs from 'node:fs'

import {
  CHAIN_JOB, CHAIN_STEP_NAME, CHECKS, COMMENT_HEAD, COMMENT_LIMIT, MARKER, type CheckVerdict, type JobRecord, type RunInfo,
  SAME_SPOT_STEP, chainVerdict, keysIn, rowKey, rowOf, sameSpotVerdict, stripStamp,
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

/** job 日志原文按行（已去时间戳）。取不到交回 undefined —— 判定那边记「无从确认」，不当成没红 */
async function logOf(jobId: number): Promise<string[] | undefined> {
  const res = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${jobId}/logs`, { headers })
  if (!res.ok) return undefined
  return (await res.text()).split(/\r?\n/).map(stripStamp)
}

interface Run {
  id: number; run_attempt: number; event: string; status: string; path: string; head_branch: string; head_sha: string
  html_url: string; updated_at: string; pull_requests: Array<{ number: number }>
}

/** 一跑的一次尝试：哪份工作流就判哪几道 */
async function verdictsOf(run: Run, attempt: number): Promise<{ info: RunInfo; rows: Array<{ v: CheckVerdict; at: string | null }> }> {
  const a = await api<Run>(`actions/runs/${run.id}/attempts/${attempt}`)
  const jobs = await pages<JobRecord>(`actions/runs/${run.id}/attempts/${attempt}/jobs`, p => (p as { jobs: JobRecord[] }).jobs)
  const info: RunInfo = { id: run.id, attempt, url: `${run.html_url}/attempts/${attempt}`, event: a.event, headSha: a.head_sha, completedAt: a.updated_at }
  // 日志只在那一步真起过、又不是 success 就够判的时候才取（检查链那一步 success 也要取：得看这一跑的检查链里有没有这两步）
  const startedJob = (isJob: (j: JobRecord) => boolean, isStep: (name: string) => boolean, needOnSuccess: boolean) => {
    const js = jobs.filter(isJob)
    if (js.length !== 1) return undefined
    const st = (js[0].steps ?? []).filter(x => isStep(x.name))
    if (st.length !== 1 || st[0].conclusion === null || st[0].conclusion === 'skipped') return undefined
    return st[0].conclusion === 'success' && !needOnSuccess ? undefined : js[0]
  }
  const at = (isJob: (j: JobRecord) => boolean) => { const js = jobs.filter(isJob); return js.length === 1 ? js[0].completed_at : null }
  if (run.path.endsWith('/same-spot.yml')) {
    const isJob = (j: JobRecord) => j.name === CHECKS.sameSpot
    const job = startedJob(isJob, n => n === SAME_SPOT_STEP, false)
    return { info, rows: [{ v: sameSpotVerdict(jobs, job === undefined ? undefined : await logOf(job.id)), at: at(isJob) }] }
  }
  const isJob = (j: JobRecord) => j.name.startsWith(CHAIN_JOB)
  const job = startedJob(isJob, n => n.startsWith(CHAIN_STEP_NAME), true)
  const log = job === undefined ? undefined : await logOf(job.id)
  return { info, rows: ([[CHECKS.adr, 'adr'], [CHECKS.audit, 'audit']] as const).map(([c, step]) => ({ v: chainVerdict(c, step, jobs, log, pkg), at: at(isJob) })) }
}

/** 这一跑是哪条 PR 的：运行记录里挂着恰好一条就是它；没挂（PR 合了或关了以后，运行记录里这一栏会空）就问这个头提交在哪几条 PR 上，分支名也对得上的恰好一条才认 */
async function prOf(run: Run): Promise<number | undefined> {
  const nums = [...new Set(run.pull_requests.map(p => p.number))]
  if (nums.length === 1) return nums[0]
  if (nums.length > 1) { console.log(`::warning title=检查结论留档::运行 ${run.id} 记在不止一条 PR 名下（${nums.join('、')}），没留档`); return undefined }
  const prs = await api<Array<{ number: number; head: { ref: string } }>>(`commits/${run.head_sha}/pulls`)
  const hit = prs.filter(p => p.head.ref === run.head_branch)
  if (hit.length === 1) return hit[0].number
  console.log(`::warning title=检查结论留档::认不出运行 ${run.id} 是哪条 PR 的（头提交 ${run.head_sha.slice(0, 7)}、分支 ${run.head_branch} 对上 ${hit.length} 条），没留档`)
  return undefined
}

const WORKFLOWS = ['check.yml', 'same-spot.yml']
type Todo = { run: Run; attempt: number }

/** 一次尝试的每一次（重跑过的，第 1 次到最后一次都算，各是一行） */
function attemptsOf(r: Run): Todo[] { return Array.from({ length: r.run_attempt }, (_u, i) => ({ run: r, attempt: i + 1 })) }

/**
 * 要看的几跑，按 PR 分好。
 * - 有 `VERDICTS_RUN_ID`（刚跑完一跑触发的）：那一跑，加上同一分支上同一条 PR 名下已跑完的最近 100 跑（两份工作流各 100）。
 * - 没有（每天定时那一跑）：两份工作流最近 `VERDICTS_SWEEP_DAYS` 天（默认 7）里建的、PR 上触发、已跑完的全部运行。
 *   刚跑完触发的那一跑排不上队被顶掉、写评论出错、或分支后来再没跑过 CI，都由它在日志还在的时候补上。
 */
async function todoByPr(): Promise<Map<number, Todo[]>> {
  const byPr = new Map<number, Todo[]>()
  const add = (pr: number, items: Todo[]) => byPr.set(pr, [...(byPr.get(pr) ?? []), ...items])
  const idText = process.env.VERDICTS_RUN_ID ?? ''
  if (idText !== '') {
    const run = await api<Run>(`actions/runs/${Number(idText)}`)
    if (!PR_EVENTS.has(run.event)) { console.log(`这一跑是 ${run.event} 触发的，不是 PR 上的，不留档（主干上的提交事后重跑就是当时的结论，ADR-276）`); return byPr }
    const pr = await prOf(run)
    if (pr === undefined) process.exit(1)
    add(pr, [{ run, attempt: Number(need('VERDICTS_RUN_ATTEMPT')) }])
    for (const wf of WORKFLOWS) {
      const list = await api<{ workflow_runs: Run[] }>(`actions/workflows/${wf}/runs?branch=${encodeURIComponent(run.head_branch)}&status=completed&per_page=100`)
      add(pr, list.workflow_runs.filter(r => PR_EVENTS.has(r.event) && r.pull_requests.some(p => p.number === pr)).flatMap(attemptsOf))
    }
    return byPr
  }
  const days = Number(process.env.VERDICTS_SWEEP_DAYS ?? '7')
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10)
  for (const wf of WORKFLOWS) {
    const runs = await pages<Run>(`actions/workflows/${wf}/runs?status=completed&created=%3E%3D${since}`, p => (p as { workflow_runs: Run[] }).workflow_runs)
    for (const r of runs.filter(x => PR_EVENTS.has(x.event))) {
      const pr = await prOf(r)
      if (pr !== undefined) add(pr, attemptsOf(r))
    }
  }
  return byPr
}

/** 一条 PR：读出留档里已有的键，把还没有的那几行按完成时间排好追加上 */
async function recordPr(pr: number, todo: readonly Todo[]): Promise<number> {
  const comments = (await pages<{ id: number; body: string; user: { login: string } }>(`issues/${pr}/comments`, p => p as never))
    .filter(c => c.user.login === BOT && c.body.startsWith(MARKER))
  const have = new Set(comments.flatMap(c => [...keysIn(c.body)]))
  const fresh: Array<{ when: string; row: string }> = []
  const seen = new Set<string>()
  for (const { run: r, attempt } of todo) {
    if (seen.has(`${r.id}/${attempt}`)) continue
    seen.add(`${r.id}/${attempt}`)
    const expected = r.path.endsWith('/same-spot.yml') ? [CHECKS.sameSpot] : [CHECKS.adr, CHECKS.audit]
    if (expected.every(c => have.has(rowKey(r.id, attempt, c)))) continue
    const got = await verdictsOf(r, attempt)
    for (const { v, at } of got.rows) {
      if (have.has(rowKey(r.id, attempt, v.check))) continue
      fresh.push({ when: at ?? got.info.completedAt, row: rowOf(got.info, v, at) })
    }
  }
  fresh.sort((x, y) => (x.when < y.when ? -1 : x.when > y.when ? 1 : 0))
  const rows = fresh.map(f => f.row)
  console.log(`检查结论留档：PR #${pr}，新记 ${rows.length} 行（已有 ${have.size} 行）`)
  for (const row of rows) console.log(row)
  if (process.env.GITHUB_STEP_SUMMARY && rows.length > 0) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `PR #${pr}：新记 ${rows.length} 行\n\n${COMMENT_HEAD.slice(-2).join('\n')}\n${rows.join('\n')}\n\n`)
  if (rows.length === 0 || dryRun) return rows.length

  // 追加到最后一条留档评论；装不下就另起一条（同样的开头）
  let last = comments.at(-1)
  let body = last?.body ?? COMMENT_HEAD.join('\n')
  for (const row of rows) {
    if (`${body}\n${row}`.length > COMMENT_LIMIT) {
      await write(pr, last?.id, body)
      last = undefined; body = COMMENT_HEAD.join('\n')
    }
    body = `${body}\n${row}`
  }
  await write(pr, last?.id, body)
  return rows.length
}

async function main(): Promise<void> {
  let failed = 0
  for (const [pr, todo] of await todoByPr()) {
    try { await recordPr(pr, todo) } catch (e) { failed++; console.log(`::error title=检查结论留档::PR #${pr}：${(e as Error).message}`) }
  }
  if (failed > 0) process.exit(1)
}

async function write(pr: number, id: number | undefined, body: string): Promise<void> {
  if (id === undefined) await api(`issues/${pr}/comments`, { method: 'POST', body: { body } })
  else await api(`issues/comments/${id}`, { method: 'PATCH', body: { body } })
}

await main()

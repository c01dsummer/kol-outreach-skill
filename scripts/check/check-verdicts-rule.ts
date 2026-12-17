/**
 * 每一跑 CI 结束后，把三道检查的结论留进那条 PR 的一条留档评论（ADR-276）：这里只放判定，全是纯函数；
 * 取数（GitHub 的运行记录、job 记录、job 日志、PR 评论）与写评论在 `check-verdicts.ts`。
 *
 * 三道检查：「同一处连着两轮」（`same-spot.yml` 那个 job）、决策记录那一步 `npm run adr`（历史文件配对在里面）、
 * 链路审计那一步 `npm run audit`（台账短名字在里面）。后两道在 `check.yml` 检查链那一步的一串 `&&` 里。
 *
 * 结论只有四种，认法都落在确切的记录上（job 与步骤的结论和起跑时间、runner 与检查自己打的那几行），对不上就记「无从确认」，不猜：
 * - **没跑到**：job 或那一步这一次没起来（被跳过、整跑在它之前被取消、只重跑别的 job 时沿用了前一次的结果），或检查链在它之前就红了停了。
 * - **红** / **没红**：见 `chainVerdict`、`sameSpotVerdict`。
 * - **无从确认**：日志取不到、日志与 job 记录对不上、跑到一半被取消、「同一处」只是入口出错（缺环境变量、取不到评审意见）。
 */

import { SHORT_NAME_FAULT } from './debt-rule.js'

export const VERDICTS = ['红', '没红', '没跑到', '无从确认'] as const
export type Verdict = typeof VERDICTS[number]

/** 留档里三道检查的名字：评论表格「检查」那一栏，也是一行的键的一部分 */
export const CHECKS = { sameSpot: '同一处连着两轮', adr: 'npm run adr', audit: 'npm run audit' } as const
export type CheckName = typeof CHECKS[keyof typeof CHECKS]

/** 一道检查在一跑的一次尝试里的结论。`lines` 是从日志里原样抄下的几行（只抄、不判），日志过期后靠它知道红在哪 */
export interface CheckVerdict { check: CheckName; verdict: Verdict; why: string; lines: string[] }

/** job 记录里判定要用的几样，字段名照 GitHub REST `actions/runs/{id}/attempts/{n}/jobs` 的原名 */
export interface JobStep { name: string; conclusion: string | null }
export interface JobRecord {
  id: number; name: string; status: string; conclusion: string | null
  started_at: string | null; completed_at: string | null; steps?: JobStep[]
}

/** 检查链那一步：`check.yml` 里那行 `run:` 的开头。GitHub 把没起名字的步骤叫「Run 」加命令的第一行 */
export const CHAIN_STEP_PREFIX = "Run bash scripts/check/cpu-time.sh 检查链 bash -c '"
/** job 记录里认检查链那一步用的开头：GitHub 给步骤起的名字可能截短，只比到「检查链」为止 */
export const CHAIN_STEP_NAME = 'Run bash scripts/check/cpu-time.sh 检查链 '
/** 检查链那个 job 名字的开头（`check.yml` 里 chain 那个 job 的 name） */
export const CHAIN_JOB = '检查链'
/** 「同一处连着两轮」那一步 */
export const SAME_SPOT_STEP = 'Run npm run same-spot'
/** `same-spot.ts` 判拦时打的那一行的开头（见那份文件 `✗ 拦` 那一句） */
export const SAME_SPOT_BLOCK = '✗ 拦  '
/** GitHub 自己给每个 job 加的头尾两步：只有它们起过，就是这个 job 里一步正事都没起 */
const FRAME_STEPS = new Set(['Set up job', 'Complete job'])

/** 抄进留档的行数与每行长度上限：够看出红在哪，又不把评论撑过 GitHub 的 65 536 字 */
export const MAX_LINES = 8
export const MAX_LINE_CHARS = 300
/**
 * 检查链里 `npm run adr`、`npm run audit` 红了时整段照抄的字数上限。那两步一红，同一步里还混着别的检查（比指纹表、核条件登记表、审计别的几节），
 * 配对错、短名字错的细节写在 `✗` 那一行下面几行，只抄 `✗` 那几行分不出是不是这两类；所以红的那一段整段抄，日志过期后还读得出红在哪一类。
 * 一跑的审计平常两百行上下，两万字够装下；装不下的照样写一行说还有几行没抄。
 */
export const RED_CHARS = 20000

/**
 * job 日志一行去掉 GitHub 加在行首的时间戳（`2026-12-16T14:10:51.3354070Z `）。没有时间戳的行原样交回。
 * 日志开头可能带 UTF-8 BOM，一并去掉。
 */
export function stripStamp(line: string): string {
  return line.replace(/^\uFEFF/, '').replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z /, '')
}

/** GitHub 的一条 PR 记录里要用到的几格（`GET …/pulls?state=all&head=主人:分支`） */
export interface PullRecord { number: number; created_at: string; closed_at: string | null; head: { ref: string; sha: string; repo: { full_name: string } | null } }
/** 一跑的运行记录里要用到的几格 */
export interface RunHead { head_branch: string; head_sha: string; event: string; head_repository: { full_name: string } | null; created_at: string }

/**
 * 这一跑是哪条 PR 的。只认 GitHub 自己的记录，不读日志：推送触发的运行只为开着的 PR 起（GitHub 文档：`pull_request` 的开、推、重开与草稿转正式），
 * 起它的那条 PR 的头分支、头仓库就是这一跑的，这一跑建起来的那一刻它开着。所以候选是：头分支与头仓库都对得上、
 * 那一刻开着（建于它之前或同一刻、没关或关于它之后）的那几条 PR —— 恰好一条就是它；一条都没有、或同时开着不止一条，
 * 交回认不出的原因，不挑一条。评审触发的运行，GitHub 没写关掉的 PR 上交评审起不起，当它会起；运行记录建起来的时刻也可能比
 * 触发它的那件事晚几十秒，那件事发生时前一条还开着。所以不论哪种触发，同一条分支上有一条在这一跑之前就关了的 PR，
 * 头提交正是这一跑的头提交，就分不出是它还是开着的那条，也交回认不出。运行记录里挂的 `pull_requests` 不用：那一格是 GitHub 现按分支配的，PR 关了就空，不带时间。
 * 日志里写的号（检出那一行、`SAME_SPOT_PR`）也不用：日志是 PR 的代码能写的。
 */
export function prOfRun(run: RunHead, pulls: readonly PullRecord[]): { pr: number } | { why: string } {
  if (run.head_repository === null) return { why: '这一跑的头仓库已经没了，对不上 PR' }
  const at = Date.parse(run.created_at)
  const open = pulls.filter(p => p.head.ref === run.head_branch && p.head.repo?.full_name === run.head_repository?.full_name &&
    Date.parse(p.created_at) <= at && (p.closed_at === null || Date.parse(p.closed_at) >= at))
  const closedSame = pulls.filter(p => p.head.ref === run.head_branch && p.head.repo?.full_name === run.head_repository?.full_name &&
    p.closed_at !== null && Date.parse(p.closed_at) < at && p.head.sha === run.head_sha)
  if (closedSame.length > 0) return { why: `这一跑的头提交是已关的 ${closedSame.map(p => `#${p.number}`).join('、')} 的头提交，可能是为那条起的，分不出是哪条的` }
  if (open.length === 1) return { pr: open[0].number }
  if (open.length === 0) return { why: '这一跑建起来时，这条分支上没有开着的 PR' }
  return { why: `这一跑建起来时，这条分支上同时开着 ${open.length} 条 PR（${open.map(p => `#${p.number}`).join('、')}），分不出是哪条的` }
}

/**
 * 日志里某一步的那一段：从 `##[group]Run …` 那一行（`header` 是去掉 `##[group]` 的部分，按开头比）起，
 * 到下一个 `##[group]Run ` 或收尾那一段（`Post job cleanup.`，被取消时后面没有下一步）之前。行已去掉时间戳，不含那一行本身。
 * 交回 `undefined`：找不到，或开头对得上的不止一处（不猜是哪一处）。
 */
export function stepSection(lines: readonly string[], header: string): { header: string; body: string[] } | undefined {
  const starts = lines.flatMap((l, i) => (l.startsWith(`##[group]${header}`) ? [i] : []))
  if (starts.length !== 1) return undefined
  const from = starts[0]
  let to = from + 1
  while (to < lines.length && !lines[to].startsWith('##[group]Run ') && lines[to] !== 'Post job cleanup.') to++
  return { header: lines[from].slice('##[group]'.length), body: lines.slice(from + 1, to) }
}

/**
 * 检查链那一行里各步的名字，按先后：`npm run X` 是 X，`npm test` 是 test（npm 打的横幅里就是这两个名字）。
 * 那一行不是「几步 npm 命令用 ` && ` 连起来、外面一对单引号」的样子就交回 `undefined`。
 */
export function chainSteps(header: string): string[] | undefined {
  if (!header.startsWith(CHAIN_STEP_PREFIX) || !header.endsWith("'")) return undefined
  const inner = header.slice(CHAIN_STEP_PREFIX.length, -1)
  const steps: string[] = []
  for (const part of inner.split(' && ')) {
    const m = /^npm (?:test|run ([a-z][\w:-]*))$/.exec(part)
    if (m === null) return undefined
    steps.push(m[1] ?? 'test')
  }
  return steps
}

/** npm 每跑一步打的横幅 `> 包名@版本 步名`：只认这个包自己的，别的包（玩具仓库里起的 npm）不算 */
export function bannerOf(line: string, pkg: string): string | undefined {
  // 不用正则：日志是 PR 的代码写的，一行可以很长，按空格切开比，用时只随行长线性涨
  if (!line.startsWith('> ')) return undefined
  const parts = line.slice(2).split(' ')
  if (parts.length !== 2) return undefined
  const at = parts[0].lastIndexOf('@')
  return at > 0 && at < parts[0].length - 1 && parts[0].slice(0, at) === pkg && parts[1] !== '' ? parts[1] : undefined
}

/** 一步失败时 runner 在那一步那一段末尾写的那一行：见到它才认这一步以非零退出码结束、日志取到了那一步的末尾 */
export function exitedNonZero(body: readonly string[]): boolean {
  return body.some(l => /^##\[error\]Process completed with exit code [1-9]\d*\.$/.test(l))
}

/**
 * 从一段日志里抄几行：以 `✗` 起头（去掉行首空白后）的行；一行都没有就抄最后几行非空的（`##[` 开头的 GitHub 自己的行不抄）。
 * 多过 `MAX_LINES` 行时只抄那几行，再加一行说还有几行没抄 —— 读的人分得出「红在别处」和「没抄全」。
 */
export function excerpt(body: readonly string[]): string[] {
  const clip = (l: string) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…` : l)
  const marked = body.filter(l => l.trimStart().startsWith('✗'))
  const pool = marked.length > 0 ? marked : body.filter(l => l.trim() !== '' && !l.startsWith('##['))
  const pick = marked.length > 0 ? pool.slice(0, MAX_LINES) : pool.slice(-MAX_LINES)
  const out = pick.map(l => clip(l.trim()))
  if (pool.length > pick.length) out.push(`（另有 ${pool.length - pick.length} 行没抄）`)
  return out
}

/**
 * 检查链 `npm run adr`、`npm run audit` 红了时抄的行：那一段整段照抄（空行与 `##[` 开头的 GitHub 自己的行不抄），每行截到 `MAX_LINE_CHARS`，
 * 按写进评论后的长度（包成行内代码、加上行间的 `<br>`）合起来到 `RED_CHARS` 字为止，再多就加一行说还有几行没抄。
 * `pinned` 认出的行先占字数（审计里短名字有错那几行打在两百行表格之后，先抄别的会把它们挤掉），其余的再按先后填；抄出来的仍照日志里的先后排。
 */
export function redExcerpt(body: readonly string[], pinned: (line: string) => boolean = () => false): string[] {
  const pool = body.filter(l => l.trim() !== '' && !l.startsWith('##[')).map(l => l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…` : l)
  const take = new Set<number>()
  let used = 0
  // 先占 `pinned` 的，再按先后填其余的；装不下的这一轮就停，不跳过它去装后面短的（抄的是开头连着的一截）
  for (const first of [true, false]) {
    for (let i = 0; i < pool.length; i++) {
      if (take.has(i) || pinned(pool[i]) !== first) continue
      // 按写进评论后的长度算：每行包成行内代码（`codeCell`），行与行之间隔一个 `<br>`
      const shown = codeCell(pool[i]).length + '<br>'.length
      if (used + shown > RED_CHARS) break
      take.add(i); used += shown
    }
  }
  const out = pool.filter((_, i) => take.has(i))
  if (pool.length > out.length) out.push(`（另有 ${pool.length - out.length} 行没抄）`)
  return out
}

/**
 * `npm run audit` 红了时另记的一句：整段里有几行是短名字有错（按 `SHORT_NAME_FAULT` 那个说法认，数的是整段，不受抄多少的限）。
 * ADR-211 短名字那道的半年条件要分出红是不是红在这一类；抄的那一段装不下时，这一句仍说得准。
 */
export function shortNameNote(body: readonly string[]): string {
  return `其中「${SHORT_NAME_FAULT}」${body.filter(l => l.includes(SHORT_NAME_FAULT)).length} 行`
}

function unknown(check: CheckName, why: string, lines: string[] = []): CheckVerdict { return { check, verdict: '无从确认', why, lines } }
function notRun(check: CheckName, why: string): CheckVerdict { return { check, verdict: '没跑到', why, lines: [] } }

/**
 * 在一次尝试的全部 job 里找那一个 job、再在它里面找那一步，交回 job 与那一步的 conclusion；找不准就交回一条结论。
 * 「没跑到」只认确切的记录：这次尝试一个 job 都没有（还没起 job 就被取消）；那个 job 被跳过，或除了 GitHub 自己的头尾两步一步都没起；
 * 那个 job 的起跑时间早于这一次尝试的起跑时间（只重跑别的 job 时，GitHub 把没重跑的 job 原样带进新的一次，结果是前一次的）；那一步被跳过。
 * 有 job、有步骤却认不出是哪一个（名字对不上、不止一个），是「无从确认」—— 可能是工作流改过名字，不当成没跑。
 * `attemptStartedAt` 是这一次尝试的 `run_started_at`。
 */
export function stepOf(check: CheckName, jobs: readonly JobRecord[], attemptStartedAt: string, isJob: (j: JobRecord) => boolean,
  isStep: (s: JobStep) => boolean, what: string): { job: JobRecord; conclusion: string } | CheckVerdict {
  if (jobs.length === 0) return notRun(check, '这一跑一个 job 都没起')
  const hits = jobs.filter(isJob)
  if (hits.length !== 1) return unknown(check, hits.length === 0 ? `认不出${what}那个 job` : `像${what}的 job 不止一个`)
  const job = hits[0]
  const steps = job.steps ?? []
  if (job.conclusion === 'skipped' || steps.every(s => FRAME_STEPS.has(s.name) || s.conclusion === 'skipped' || s.conclusion === null)) {
    return notRun(check, `${what}那个 job 没起来`)
  }
  if (job.started_at !== null && Date.parse(job.started_at) < Date.parse(attemptStartedAt)) {
    return notRun(check, '这一次没重跑这个 job，沿用的是前一次的结果')
  }
  const mine = steps.filter(isStep)
  if (mine.length !== 1) return unknown(check, mine.length === 0 ? `认不出${what}那一步` : `像${what}的步骤不止一个`)
  const c = mine[0].conclusion
  if (c === 'skipped') return notRun(check, `${what}那一步没起来`)
  if (c === null) return unknown(check, `${what}那一步没有结论`)
  return { job, conclusion: c }
}

/** 检查链与「同一处」的 job、步骤在 job 记录里怎么认 —— 判定与取数入口（决定取哪个 job 的日志）用同一份 */
export const isChainJob = (j: JobRecord): boolean => j.name.startsWith(CHAIN_JOB)
export const isChainStep = (s: JobStep): boolean => s.name.startsWith(CHAIN_STEP_NAME)
export const isSameSpotJob = (j: JobRecord): boolean => j.name === CHECKS.sameSpot
export const isSameSpotStep = (s: JobStep): boolean => s.name === SAME_SPOT_STEP

// ---------------------------------------------------------------- 看哪几跑、哪几道

/** 一跑的运行记录里认是哪份工作流、什么触发、重跑过几次要用的几格 */
export interface RunKind { path: string; event: string; run_attempt: number }
/** 留档只看 PR 上触发的（推送、评审）；推到主干的不留档：主干上的提交事后重跑就是当时的结论 */
export const PR_EVENTS: ReadonlySet<string> = new Set(['pull_request', 'pull_request_review'])
export const isPrRun = (r: Pick<RunKind, 'event'>): boolean => PR_EVENTS.has(r.event)
export const isSameSpotRun = (r: Pick<RunKind, 'path'>): boolean => r.path.endsWith('/same-spot.yml')
/** 一跑要记哪几道：「同一处」那份工作流记一道，检查链那份记配对与短名字两道 */
export const checksOf = (r: Pick<RunKind, 'path'>): CheckName[] => (isSameSpotRun(r) ? [CHECKS.sameSpot] : [CHECKS.adr, CHECKS.audit])
/** 一跑的每一次尝试（重跑过的，第 1 次到最后一次各算一次） */
export const attemptsOf = (r: Pick<RunKind, 'run_attempt'>): number[] => Array.from({ length: r.run_attempt }, (_u, i) => i + 1)

/**
 * 那个 job 里那一步真起过没有（有结论、不是被跳过）。`needOnSuccess` 为 false 时成功了也当没起 ——「同一处」成功了不用看日志。
 * 取数入口拿它决定取不取日志，也拿它决定认不出 PR 时报 error（起过）还是 warning（一步都没起）。
 */
export function stepStarted(j: JobRecord | undefined, isStep: (s: JobStep) => boolean, needOnSuccess: boolean): j is JobRecord {
  return j !== undefined && (j.steps ?? []).some(s => isStep(s) && s.conclusion !== null && s.conclusion !== 'skipped' && (needOnSuccess || s.conclusion !== 'success'))
}

/**
 * 检查链里 `step`（`adr` 或 `audit`）这一跑的结论。
 *
 * 依据：检查链是一串 `&&`，前一步红了后面的就不起；npm 每起一步先打一行横幅。所以日志里这个包的横幅必须恰好是检查链各步按先后的一个前缀
 * （一步一次、不多不乱），对不上就「无从确认」。对得上时：
 * - 这一步不在检查链里，或横幅没到它 —— 没跑到（那一步的 conclusion 是 success 却没跑到它，是自相矛盾，无从确认）；
 * - 它后面还有横幅 —— 它退出码是 0，没红；
 * - 横幅没到它：那一步 failure 且那一段末尾有 runner 写的退出码那一行，是前面某一步红了停下，没跑到；跑到前面某一步时被取消，也是没跑到；
 *   failure 却没有退出码那一行（日志可能没取全），无从确认 —— 不凭「没见到横幅」就下结论；
 * - 它是最后一个横幅：那一步 failure、有退出码那一行，就是它红（`cpu-time.sh` 以那一串的退出码退出）；
 *   success 且它是检查链最后一步也没红；cancelled 是跑到一半被取消，无从确认；success 却不是最后一步，自相矛盾，无从确认。
 */
export function chainVerdict(check: CheckName, step: string, jobs: readonly JobRecord[], attemptStartedAt: string,
  log: readonly string[] | undefined, pkg: string): CheckVerdict {
  const got = stepOf(check, jobs, attemptStartedAt, isChainJob, isChainStep, '检查链')
  if ('verdict' in got) return got
  const conclusion = got.conclusion
  if (log === undefined) return unknown(check, '取不到这个 job 的日志')
  const section = stepSection(log, CHAIN_STEP_PREFIX)
  if (section === undefined) return unknown(check, '日志里找不到检查链那一步，或不止一处')
  const steps = chainSteps(section.header)
  if (steps === undefined) return unknown(check, '检查链那一行不是「npm 命令用 && 连起来」的样子')
  const banners: Array<{ name: string; at: number }> = []
  section.body.forEach((l, at) => { const name = bannerOf(l, pkg); if (name !== undefined) banners.push({ name, at }) })
  if (banners.length > steps.length || banners.some((b, i) => b.name !== steps[i])) {
    return unknown(check, '日志里各步的横幅与检查链对不上（多了、少了中间一步或先后不对）')
  }
  const idx = steps.indexOf(step)
  if (idx === -1) return notRun(check, '这一跑的检查链里没有这一步')
  if (idx >= banners.length) {
    if (conclusion === 'success') return unknown(check, '检查链那一步是成功的，日志里却没跑到这一步')
    if (conclusion === 'failure' && !exitedNonZero(section.body)) return unknown(check, '检查链那一步失败了，日志里却没有退出码那一行，可能没取全')
    if (conclusion === 'cancelled') return notRun(check, `跑到 ${banners.at(-1)?.name ?? '第一步之前'} 时被取消`)
    if (conclusion !== 'failure') return unknown(check, `检查链那一步的结论是 ${conclusion}，与日志对不上`)
    return notRun(check, `检查链停在 ${banners.at(-1)?.name ?? '第一步之前'}`)
  }
  // 横幅下面紧跟的那一行是 npm 回显的命令（`> tsx scripts/check/…`），不抄
  const from = banners[idx].at + (section.body[banners[idx].at + 1]?.startsWith('> ') === true ? 2 : 1)
  const body = section.body.slice(from, idx + 1 < banners.length ? banners[idx + 1].at : undefined)
  if (idx < banners.length - 1) return { check, verdict: '没红', why: '', lines: [] }
  if (conclusion === 'failure') {
    if (!exitedNonZero(section.body)) return unknown(check, '检查链那一步失败了，日志里却没有退出码那一行，可能没取全', excerpt(body))
    if (step !== 'audit') return { check, verdict: '红', why: '', lines: redExcerpt(body) }
    return { check, verdict: '红', why: shortNameNote(body), lines: redExcerpt(body, l => l.includes(SHORT_NAME_FAULT)) }
  }
  if (conclusion === 'success' && idx === steps.length - 1) return { check, verdict: '没红', why: '', lines: [] }
  if (conclusion === 'cancelled') return unknown(check, '跑到这一步时被取消', excerpt(body))
  return unknown(check, `检查链那一步的结论是 ${conclusion}，与日志对不上`)
}

/**
 * 「同一处连着两轮」这一跑的结论。那一步 success 就是没红；failure 时那一步的日志里有 `✗ 拦` 那一行才是红，
 * 只有别的 `✗`（缺环境变量、取不到评审意见、解除表格式错）是入口出错，无从确认（ADR-275「现行的 16 条，逐条」里同样不算它）。
 */
export function sameSpotVerdict(jobs: readonly JobRecord[], attemptStartedAt: string, log: readonly string[] | undefined): CheckVerdict {
  const check = CHECKS.sameSpot
  const got = stepOf(check, jobs, attemptStartedAt, isSameSpotJob, isSameSpotStep, '判拦不拦')
  if ('verdict' in got) return got
  const conclusion = got.conclusion
  if (conclusion === 'success') return { check, verdict: '没红', why: '', lines: [] }
  if (log === undefined) return unknown(check, '取不到这个 job 的日志')
  const section = stepSection(log, SAME_SPOT_STEP)
  if (section === undefined) return unknown(check, '日志里找不到判拦不拦那一步，或不止一处')
  if (conclusion === 'failure') {
    if (section.body.some(l => l.startsWith(SAME_SPOT_BLOCK))) return { check, verdict: '红', why: '', lines: excerpt(section.body) }
    return unknown(check, '入口出错，没判出拦不拦', excerpt(section.body))
  }
  return unknown(check, conclusion === 'cancelled' ? '跑到这一步时被取消' : `那一步的结论是 ${conclusion}`, excerpt(section.body))
}

// ---------------------------------------------------------------- 留档评论

/** 留档评论的第一行：认评论只认它（作者还得是 GitHub Actions 的机器人，见 `check-verdicts.ts`） */
export const MARKER = '<!-- 检查结论留档 ADR-276 -->'
/** 一条评论写到多长就另起一条（GitHub 上限 65 536 字，留出余量） */
export const COMMENT_LIMIT = 60000

export const COMMENT_HEAD = [
  MARKER,
  '### 检查结论留档',
  '',
  '每一跑 CI 结束后由「检查结论留档」那份工作流自动追加：「同一处连着两轮」、`npm run adr`（历史文件配对在里面）、`npm run audit`（台账短名字在里面）三道检查各一行。',
  'GitHub 上的运行日志 90 天后就删，这里不删；只追加，不改旧行。结论四种：红、没红、没跑到（检查链在它之前就停了，或那一步这一次没起来）、无从确认（后面写着为什么）。',
  '同一跑同一次同一道检查记过「无从确认」的，后来读到了会再追加一行；数的时候每个键有一行是确定结论（红、没红、没跑到）就以它为准，只有「无从确认」的才算无从确认，不看哪行在前。认法见 ADR-276。',
  '',
  '| 运行 | 检查 | 结论 | 完成时间（UTC） | 头提交 | 触发 | 说明与日志原文 |',
  '|---|---|---|---|---|---|---|',
]

/** 一行的键：哪一跑、第几次尝试、哪道检查 */
export function rowKey(runId: number, attempt: number, check: string): string { return `${runId}/${attempt}/${check}` }

/**
 * 从留档评论里读出已经记过的键与结论。只认 `rowOf` 写出的行首。
 * 一个键有一行是确定结论（红、没红、没跑到），就以确定的为准，后面再有「无从确认」也不盖它 —— 不看哪行在前：
 * 两份同时在写（跑完触发的与那一扫），一份取到了日志、一份没取到，两行谁先落下不由我们定；确定结论出自不会变的记录，同一个键只会从「无从确认」变成确定。
 * 同一个键两行确定结论不同（只会是判定改过一版），取后写的那一行。
 */
export function keysIn(bodies: readonly string[]): Map<string, string> {
  const keys = new Map<string, string>()
  for (const body of bodies) {
    for (const line of body.split('\n')) {
      const m = /^\| \[(\d+) 第 (\d+) 次\]\([^)\s]*\) \| ([^|]+?) \| ([^|]+?) \| /.exec(line)
      if (m === null) continue
      const key = rowKey(Number(m[1]), Number(m[2]), m[3])
      if (m[4] === '无从确认' && keys.has(key)) continue
      keys.set(key, m[4])
    }
  }
  return keys
}

/** 这个键还要不要判：没记过，或读回的结论是「无从确认」（日志一时取不到、限流，下一次可能就读到了） */
export function needsLook(have: ReadonlyMap<string, string>, key: string): boolean {
  const last = have.get(key)
  return last === undefined || last === '无从确认'
}

/** 判出来的这一行要不要追加：没记过；或读回的结论是「无从确认」、这次读出了别的结论。记过确定结论的不再碰，「无从确认」不重复记 */
export function shouldAppend(have: ReadonlyMap<string, string>, key: string, verdict: Verdict): boolean {
  const last = have.get(key)
  return last === undefined || (last === '无从确认' && verdict !== '无从确认')
}

/** 我们自己写的说明文字放进单元格：换行换成空格，竖线转义，尖括号与 `&` 写成实体 */
export function cell(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '\\|')
}

/**
 * 从日志里抄的一行放进单元格：包成行内代码，照原样显示 —— 代码里不认 `@某人` 提醒、`#编号` 引用、网址与别的 Markdown，
 * 日志是 PR 的代码打的，不能让它借写评论的令牌去提醒人。围栏用比行里最长的一串反引号多一个的反引号；竖线照表格的规矩写成 `\|`。
 */
export function codeCell(line: string): string {
  const text = line.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|')
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map(r => r.length))
  const fence = '`'.repeat(longest + 1)
  return `${fence} ${text} ${fence}`
}

export interface RunInfo { id: number; attempt: number; url: string; event: string; headSha: string; completedAt: string }

const EVENTS: Record<string, string> = { pull_request: '推送', pull_request_review: '评审' }

/** 一行留档。完成时间取那个 job 的完成时间，没有就取这一跑的 */
export function rowOf(run: RunInfo, v: CheckVerdict, jobCompletedAt: string | null | undefined): string {
  const when = (jobCompletedAt ?? run.completedAt).replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, '')
  const note = [...(v.why === '' ? [] : [cell(v.why)]), ...v.lines.map(codeCell)].join('<br>')
  return `| [${run.id} 第 ${run.attempt} 次](${run.url}) | ${v.check} | ${v.verdict} | ${cell(when)} | ${run.headSha.slice(0, 7)} | ${EVENTS[run.event] ?? cell(run.event)} | ${note} |`
}

/**
 * 把新行接到已有的留档评论上：接在最后一条后面，接上去超过 `COMMENT_LIMIT` 就另起一条（同样的表头）。
 * 交回要写的几条：带 `id` 的是改那条已有的评论，不带的是新发一条。`last` 是已有的最后一条留档评论，没有就交 undefined。
 */
export function commentWrites(last: { id: number; body: string } | undefined, rows: readonly string[]): Array<{ id?: number; body: string }> {
  const writes: Array<{ id?: number; body: string }> = []
  let cur: { id?: number; body: string } = last === undefined ? { body: COMMENT_HEAD.join('\n') } : { ...last }
  let dirty = false
  for (const row of rows) {
    if (`${cur.body}\n${row}`.length > COMMENT_LIMIT && (dirty || cur.id !== undefined)) {
      if (dirty) writes.push(cur)
      cur = { body: COMMENT_HEAD.join('\n') }; dirty = false
    }
    cur = { ...cur, body: `${cur.body}\n${row}` }; dirty = true
  }
  if (dirty) writes.push(cur)
  return writes
}

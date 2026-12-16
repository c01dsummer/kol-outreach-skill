/**
 * 每一跑 CI 结束后，把三道检查的结论留进那条 PR 的一条留档评论（ADR-276）：这里只放判定，全是纯函数；
 * 取数（GitHub 的运行记录、job 记录、job 日志、PR 评论）与写评论在 `check-verdicts.ts`。
 *
 * 三道检查：「同一处连着两轮」（`same-spot.yml` 那个 job）、决策记录那一步 `npm run adr`（历史文件配对在里面）、
 * 链路审计那一步 `npm run audit`（台账短名字在里面）。后两道在 `check.yml` 检查链那一步的一串 `&&` 里。
 *
 * 结论只有四种，认法都落在确切的记录上（ADR-275 第二节数法 3、4），对不上就记「无从确认」，不猜：
 * - **没跑到**：job 或那一步没起来（被跳过、整跑在它之前被取消），或检查链在它之前就红了停了。
 * - **红** / **没红**：见 `chainVerdict`、`sameSpotVerdict`。
 * - **无从确认**：日志取不到、日志与 job 记录对不上、跑到一半被取消、「同一处」只是入口出错（缺环境变量、取不到评审意见）。
 */

export const VERDICTS = ['红', '没红', '没跑到', '无从确认'] as const
export type Verdict = typeof VERDICTS[number]

/** 留档里三道检查的名字：评论表格「检查」那一栏，也是一行的键的一部分 */
export const CHECKS = { sameSpot: '同一处连着两轮', adr: 'npm run adr', audit: 'npm run audit' } as const
export type CheckName = typeof CHECKS[keyof typeof CHECKS]

/** 一道检查在一跑的一次尝试里的结论。`lines` 是从日志里原样抄下的几行（只抄、不判），日志过期后靠它知道红在哪 */
export interface CheckVerdict { check: CheckName; verdict: Verdict; why: string; lines: string[] }

/** job 记录里判定要用的几样，字段名照 GitHub REST `actions/runs/{id}/attempts/{n}/jobs` 的原名 */
export interface JobStep { name: string; conclusion: string | null }
export interface JobRecord { id: number; name: string; status: string; conclusion: string | null; completed_at: string | null; steps?: JobStep[] }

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

/** 抄进留档的行数与每行长度上限：够看出红在哪，又不把评论撑过 GitHub 的 65 536 字 */
export const MAX_LINES = 8
export const MAX_LINE_CHARS = 300

/**
 * job 日志一行去掉 GitHub 加在行首的时间戳（`2026-12-16T14:10:51.3354070Z `）。没有时间戳的行原样交回。
 * 日志开头可能带 UTF-8 BOM，一并去掉。
 */
export function stripStamp(line: string): string {
  return line.replace(/^\uFEFF/, '').replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z /, '')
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
  const m = /^> (\S+)@\S+ (\S+)$/.exec(line)
  return m !== null && m[1] === pkg ? m[2] : undefined
}

/** 从一段日志里抄几行：以 `✗` 起头（去掉行首空白后）的行；一行都没有就抄最后几行非空的（`##[` 开头的 GitHub 自己的行不抄） */
export function excerpt(body: readonly string[]): string[] {
  const clip = (l: string) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…` : l)
  const marked = body.filter(l => l.trimStart().startsWith('✗'))
  const pick = marked.length > 0 ? marked.slice(0, MAX_LINES) : body.filter(l => l.trim() !== '' && !l.startsWith('##[')).slice(-MAX_LINES)
  return pick.map(l => clip(l.trim()))
}

function unknown(check: CheckName, why: string, lines: string[] = []): CheckVerdict { return { check, verdict: '无从确认', why, lines } }

/**
 * 在一次尝试的全部 job 里找那一个 job、再在它里面找那一步，交回那一步的 conclusion；找不准就交回一条结论。
 * 「没跑到」只认确切的记录：这次尝试一个 job 都没有（还没起 job 就被取消）、那个 job 被跳过或一步都没起、那一步被跳过（前面的步骤红了或被取消）。
 * 有 job、有步骤却认不出是哪一个（名字对不上、不止一个），是「无从确认」—— 可能是工作流改过名字，不当成没跑。
 */
export function stepOf(check: CheckName, jobs: readonly JobRecord[], isJob: (j: JobRecord) => boolean, isStep: (s: JobStep) => boolean, what: string):
  { job: JobRecord; conclusion: string } | CheckVerdict {
  if (jobs.length === 0) return { check, verdict: '没跑到', why: '这一跑一个 job 都没起', lines: [] }
  const hits = jobs.filter(isJob)
  if (hits.length !== 1) return unknown(check, hits.length === 0 ? `认不出${what}那个 job` : `像${what}的 job 不止一个`)
  const job = hits[0]
  const steps = job.steps ?? []
  if (job.conclusion === 'skipped' || steps.length === 0) return { check, verdict: '没跑到', why: `${what}那个 job 没起来`, lines: [] }
  const mine = steps.filter(isStep)
  if (mine.length !== 1) return unknown(check, mine.length === 0 ? `认不出${what}那一步` : `像${what}的步骤不止一个`)
  const c = mine[0].conclusion
  if (c === 'skipped') return { check, verdict: '没跑到', why: `${what}那一步没起来`, lines: [] }
  if (c === null) return unknown(check, `${what}那一步还没有结论`)
  return { job, conclusion: c }
}

/**
 * 检查链里 `step`（`adr` 或 `audit`）这一跑的结论。
 *
 * 依据：检查链是一串 `&&`，前一步红了后面的就不起；npm 每起一步先打一行横幅。所以日志里这个包的横幅必须恰好是检查链各步按先后的一个前缀
 * （一步一次、不多不乱），对不上就「无从确认」。对得上时：
 * - 这一步不在检查链里，或横幅没到它 —— 没跑到（那一步的 conclusion 是 success 却没跑到它，是自相矛盾，无从确认）；
 * - 它后面还有横幅 —— 它退出码是 0，没红；
 * - 它是最后一个横幅：那一步 failure 就是它红（`cpu-time.sh` 以那一串的退出码退出）；
 *   success 且它是检查链最后一步也没红；cancelled 是跑到一半被取消，无从确认。
 */
export function chainVerdict(check: CheckName, step: string, jobs: readonly JobRecord[], log: readonly string[] | undefined, pkg: string): CheckVerdict {
  const got = stepOf(check, jobs, j => j.name.startsWith(CHAIN_JOB), s => s.name.startsWith(CHAIN_STEP_NAME), '检查链')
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
  if (idx === -1) return { check, verdict: '没跑到', why: '这一跑的检查链里没有这一步', lines: [] }
  if (idx >= banners.length) {
    if (conclusion === 'success') return unknown(check, '检查链那一步是成功的，日志里却没跑到这一步')
    return { check, verdict: '没跑到', why: `检查链停在 ${banners.at(-1)?.name ?? '第一步之前'}`, lines: [] }
  }
  // 横幅下面紧跟的那一行是 npm 回显的命令（`> tsx scripts/check/…`），不抄
  const from = banners[idx].at + (section.body[banners[idx].at + 1]?.startsWith('> ') === true ? 2 : 1)
  const body = section.body.slice(from, idx + 1 < banners.length ? banners[idx + 1].at : undefined)
  if (idx < banners.length - 1) return { check, verdict: '没红', why: '', lines: [] }
  if (conclusion === 'failure') return { check, verdict: '红', why: '', lines: excerpt(body) }
  if (conclusion === 'success' && idx === steps.length - 1) return { check, verdict: '没红', why: '', lines: [] }
  if (conclusion === 'cancelled') return unknown(check, '跑到这一步时被取消', excerpt(body))
  return unknown(check, `检查链那一步的结论是 ${conclusion}，与日志对不上`)
}

/**
 * 「同一处连着两轮」这一跑的结论。那一步 success 就是没红；failure 时日志里有 `✗ 拦` 那一行才是红，
 * 只有别的 `✗`（缺环境变量、取不到评审意见、解除表格式错）是入口出错，无从确认（ADR-275 第三节同样不算它）。
 */
export function sameSpotVerdict(jobs: readonly JobRecord[], log: readonly string[] | undefined): CheckVerdict {
  const check = CHECKS.sameSpot
  const got = stepOf(check, jobs, j => j.name === CHECKS.sameSpot, s => s.name === SAME_SPOT_STEP, '判拦不拦')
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
  'GitHub 上的运行日志 90 天后就删，这里不删；只追加，不改旧行。结论四种：红、没红、没跑到（检查链在它之前就停了，或那一步没起来）、无从确认（后面写着为什么）。认法见 ADR-276。',
  '',
  '| 运行 | 检查 | 结论 | 完成时间（UTC） | 头提交 | 触发 | 说明与日志原文 |',
  '|---|---|---|---|---|---|---|',
]

/** 一行的键：哪一跑、第几次尝试、哪道检查 */
export function rowKey(runId: number, attempt: number, check: string): string { return `${runId}/${attempt}/${check}` }

/** 从留档评论里读出已经记过的键。只认本函数配对的 `rowOf` 写出的行首 */
export function keysIn(body: string): Set<string> {
  const keys = new Set<string>()
  for (const line of body.split('\n')) {
    const m = /^\| \[(\d+) 第 (\d+) 次\]\([^)\s]*\) \| ([^|]+?) \| /.exec(line)
    if (m !== null) keys.add(rowKey(Number(m[1]), Number(m[2]), m[3]))
  }
  return keys
}

/**
 * 表格单元格里放进去的文字，照原样显示：换行换成空格；`&`、`<`、`>` 写成实体，免得被当成 HTML；
 * `|` 与几个 Markdown 记号（`\\`、反引号、`*`、`_`、`[`、`]`）前面加反斜杠，免得撑破表格或变成加粗、链接。
 */
export function cell(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\`*_[\]|]/g, c => `\\${c}`)
}

export interface RunInfo { id: number; attempt: number; url: string; event: string; headSha: string; completedAt: string }

const EVENTS: Record<string, string> = { pull_request: '推送', pull_request_review: '评审' }

/** 一行留档。完成时间取那个 job 的完成时间，没有就取这一跑的 */
export function rowOf(run: RunInfo, v: CheckVerdict, jobCompletedAt: string | null | undefined): string {
  const when = (jobCompletedAt ?? run.completedAt).replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, '')
  const note = [v.why, ...v.lines].filter(x => x !== '').map(cell).join('<br>')
  return `| [${run.id} 第 ${run.attempt} 次](${run.url}) | ${v.check} | ${v.verdict} | ${cell(when)} | ${run.headSha.slice(0, 7)} | ${EVENTS[run.event] ?? cell(run.event)} | ${note} |`
}

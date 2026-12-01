#!/usr/bin/env tsx
/**
 * D8/F8 —— 在语义筛选之后，用主页近期作品计算公开绩效指标与受众质量风险。
 *
 * 用法：
 *   tsx scripts/enrich.ts --dir output/xxx
 *   tsx scripts/enrich.ts --dir output/xxx --budget 3
 *   tsx scripts/enrich.ts --dir output/xxx --refresh
 *
 * 默认跳过 enrichment.json 里已经查询过的账号；--refresh 才会重新花费请求。
 *
 * 退出码见 lib/exit-codes.ts（ADR-193）：跑完 0、预算不足以支付下一请求且已保存 3、供应商余额不足（402）5、
 * 保存失败 6、输入问题 2、其他运行错误 1。
 */
import { existsSync } from 'node:fs'
import {
  INSTAGRAM_POSTS_ENDPOINT,
  TIKTOK_POSTS_ENDPOINT,
  TikHub,
  TikHubError,
} from './providers/tikhub.js'
import {
  Budget, BudgetInputError, budgetStopLines, shellArg,
} from './lib/budget.js'
import { CostError, parseUsdMicros } from './lib/cost-ledger.js'
import { sourceDuplicateKeys, sourceDuplicates, stringifyCostJson } from './lib/cost-json.js'
import { duplicateKeyProblems } from './lib/duplicate-keys.js'
import { brandCalibrationProblems, calibrationVersionProblems } from './lib/brand-calibration.js'
import { taskListProblems } from './lib/search-tasks.js'
import { duplicateProgressProblems } from './lib/resume-progress.js'
import { canonicalReviewLinks, reviewRelations } from './lib/pipeline.js'
import { prepareTaskReviews } from './lib/task-reviews.js'
import {
  accountKey,
  assignAudienceRisks,
  calculatePublicMetrics,
  publicPostSample,
  recomputeCachedAssessment,
  unavailable,
} from './lib/assessment.js'
import {
  loadReviewCreatorInputs,
  loadEnrichment,
  loadTask,
  saveEnrichment,
  saveCostCheckpoint,
  saveTask,
  taskFile,
} from './lib/task.js'
import type {
  AccountAssessment,
  Creator,
  EnrichmentState,
  MetricSource,
  Platform,
  TaskState,
} from './lib/types.js'
import { obsReady } from './lib/obs.js'
import { EXIT, isSaveFailure, saving } from './lib/exit-codes.js'
import { lockTaskDir } from './lib/write-lease.js'

// kol-test-observer/v1（`skill/references/output-format.md`）：就绪记录在读任何输入之前，平时关着
obsReady('enrich')

const argv = process.argv
const arg = (name: string) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined
}

const dir: string = arg('--dir') ?? ''   // 缺席记成空串，下一行照样以 2 拒收；续跑命令拼它时才有确定的类型
const usage = () => {
  console.error('用法: tsx scripts/enrich.ts --dir <output/xxx> [--budget N] [--refresh]')
  process.exit(2)
}
if (!dir) usage()
// 先拿任务目录的锁再看 task.json 在不在、再读：别的命令正写着（包括新建任务的 collect 还没写下 task.json）就排队等它写完，
// 读到的是它写完的那一份；目录不存在时不拿锁，照下一行以 2 拒收（ADR-264）
lockTaskDir('enrich', dir, { missing: usage })
if (!existsSync(taskFile(dir))) usage()

let task: TaskState
let inputs: ReturnType<typeof loadReviewCreatorInputs>
let creators: Creator[]
let budget: Budget
let state: EnrichmentState
const newBudget = arg('--budget')
try {
  task = loadTask(dir)
  const calibrationProblems = brandCalibrationProblems(task)
  calibrationProblems.push(...calibrationVersionProblems(task))
  const taskProblems = taskListProblems(task.tasks)
  // D27.b：其余位置写重复的键同样在改额、预留与任何写入之前拦下，跟任务列表一起报
  taskProblems.push(...duplicateKeyProblems(sourceDuplicates(task), true))
  // D19.m：写重复的进度键整份写回就只剩最后一处，要在改额、预留与任何写入之前拦下；进度的值照旧不判（ADR-138）
  const progressProblems = duplicateProgressProblems(sourceDuplicateKeys(task))
  if (calibrationProblems.length || taskProblems.length || progressProblems.length) {
    throw new Error(`${taskFile(dir)} 里的任务、品牌输入或续跑进度不合规：\n  ${[...taskProblems, ...calibrationProblems, ...progressProblems].join('\n  ')}`)
  }
  inputs = loadReviewCreatorInputs(dir)
  // D21.w：增强结果整份对照格式说明，在改额、写任何文件与发请求之前；不合格式时下面统一以 2 退出
  state = loadEnrichment(dir) ?? { version: 1, updated_at: '', accounts: {} }
  const relations = reviewRelations(inputs.previous, inputs.raw)
  const reviews = prepareTaskReviews(dir, task, inputs.previous, new Date().toISOString(), relations)
  creators = canonicalReviewLinks(reviews.project(inputs.previous, relations, task.brand_calibration?.version))
  budget = new Budget(task, (pct, view) => {
    console.error(`\n💰 已用 ${(pct * 100).toFixed(0)}% —— 估算占用 $${view.cost_estimate_usd} / $${view.budget_usd}\n`)
  }, snapshot => saveCostCheckpoint(dir, snapshot))
  if (argv.includes('--budget')) {
    if (newBudget === undefined) throw new Error('--budget 缺少金额')
    let limit: number
    try { limit = parseUsdMicros(newBudget) }
    catch (e) { throw new Error(`--budget ${newBudget}：${String(e)}`) }
    budget.setLimit(limit)
  }
} catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(2) }
if (newBudget !== undefined) {
  try { saveTask(dir, task) }
  catch (e) { console.error(`保存费用失败：${String(e)}`); process.exit(EXIT.save) }
}
const refresh = argv.includes('--refresh')
const api = new TikHub(process.env.TIKHUB_API_KEY, budget)
const rawByKey = new Map(inputs.raw.map(c => [accountKey(c.platform, c.handle), c]))

interface AccountRef {
  platform: Platform
  handle: string
  followers?: number
  following?: number
  is_private?: boolean
}

const refs = new Map<string, AccountRef>()

/**
 * D21.x（ADR-232）：名单里的粉丝数、关注数抄进增强结果之前，不是有限数字的一律当没给。
 * 关注数在名单读入时不查（ADR-227），原样抄过去会在增强结果里留下文字、算出 NaN，下次读入又被整份对照拒收。
 */
const finiteCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const addRef = (platform: Platform, handle: string, fallback?: Creator) => {
  const k = accountKey(platform, handle)
  if (refs.has(k)) return
  const raw = rawByKey.get(k)
  const src = raw ?? fallback
  const followers = finiteCount(src?.followers)
  const following = finiteCount(src?.following)
  refs.set(k, {
    platform,
    handle,
    ...(followers === undefined ? {} : { followers }),
    ...(following === undefined ? {} : { following }),
    ...(src?.is_private === undefined ? {} : { is_private: src.is_private }),
  })
}

for (const c of creators) {
  if (c.fit !== '✅' && c.fit !== '⚠️') continue
  addRef(c.platform, c.handle, c.cross_platform ? undefined : c)
  if (!c.linked_handle) continue
  const split = c.linked_handle.indexOf(':')
  const platform = c.linked_handle.slice(0, split)
  const handle = c.linked_handle.slice(split + 1)
  if ((platform === 'tiktok' || platform === 'instagram') && handle) addRef(platform, handle)
}

const sourceFor = (platform: Platform): MetricSource => ({
  kind: 'public_api',
  provider: 'tikhub',
  endpoint: platform === 'tiktok' ? TIKTOK_POSTS_ENDPOINT : INSTAGRAM_POSTS_ENDPOINT,
})

// 这里抛的都算保存失败，收尾以 EXIT.save 退出（ADR-193）
const persist = () => saving(() => {
  saveTask(dir, task)
  saveEnrichment(dir, state)
})

let newlyQueried = 0
let locallyRecomputed = 0
let stopped: 'done' | 'budget' | 'error' = 'done'
let errorMessage = ''
let errorExit: number = EXIT.runtime

async function assess(ref: AccountRef): Promise<void> {
  const k = accountKey(ref.platform, ref.handle)
  const existing = state.accounts[k]
  if (!refresh && existing?.sample) {
    // 缓存命中不重抓，但**每次都按当前口径重算**（零请求）。要不要重算的判定在
    // lib/assessment.ts —— 那里能被测、能被变异守住；这里只回填与照实计数。
    if (existing.followers === undefined && ref.followers !== undefined) {
      existing.followers = ref.followers
    }
    if (existing.following === undefined && ref.following !== undefined) {
      existing.following = ref.following
    }
    const { sample, metrics, changed } = recomputeCachedAssessment(
      existing.sample, existing.followers, existing.following, existing.metrics, ref.platform)
    existing.sample = sample
    existing.metrics = metrics
    if (changed) locallyRecomputed++
    return
  }

  let next: AccountAssessment

  if (ref.is_private) {
    const observedAt = new Date().toISOString()
    const sample = unavailable<never[]>('private_account', sourceFor(ref.platform), observedAt)
    next = {
      ...existing,
      platform: ref.platform,
      handle: ref.handle,
      ...(ref.followers === undefined ? {} : { followers: ref.followers }),
      ...(ref.following === undefined ? {} : { following: ref.following }),
      sample,
      metrics: calculatePublicMetrics(sample, ref.followers, ref.following, ref.platform),
    }
  } else {
    const fetched = await api.recentPosts(ref.handle, ref.platform)
    // 采样时间记在响应到达后，避免刚发布的帖子因为请求耗时显得“来自未来”。
    const observedAt = new Date().toISOString()
    const followers = fetched.followers === undefined ? ref.followers : fetched.followers
    const following = fetched.following === undefined ? ref.following : fetched.following
    const sample = publicPostSample(fetched.posts, fetched.source, observedAt, fetched.media_scope)
    next = {
      ...existing,
      platform: ref.platform,
      handle: ref.handle,
      ...(followers === undefined ? {} : { followers }),
      ...(following === undefined ? {} : { following }),
      sample,
      metrics: calculatePublicMetrics(sample, followers, following, ref.platform),
    }
  }

  state.accounts[k] = next
  newlyQueried++
  persist()
}

async function main() {
  let done = 0
  const list = [...refs.values()]
  console.error(`公开指标：${list.length} 个平台账号${refresh ? '（强制刷新）' : ''}`)

  try {
    for (const ref of list) {
      try {
        await assess(ref)
      } catch (e) {
        if (e instanceof CostError || e instanceof BudgetInputError) throw e
        if (e instanceof TikHubError && e.status === 404) {
          const observedAt = new Date().toISOString()
          const sample = unavailable<never[]>(
            'account_unavailable', sourceFor(ref.platform), observedAt)
          const k = accountKey(ref.platform, ref.handle)
          state.accounts[k] = {
            ...state.accounts[k], platform: ref.platform, handle: ref.handle, sample,
            metrics: calculatePublicMetrics(sample, ref.followers, ref.following, ref.platform),
          }
          newlyQueried++
          persist()
        } else {
          throw e
        }
      }
      done++
      if (done % 10 === 0) console.error(`  ${done}/${list.length}`)
    }
  } catch (e) {
    // 保存失败（费用检查点或结果文件）不出汇总：试着再存一次，然后照原样抛出，以 EXIT.save 退出
    if ((e instanceof CostError && e.code === 'persistence-failed') || isSaveFailure(e)) {
      try { persist() }
      catch (cleanupError) { console.error(`收尾保存也失败：${String(cleanupError)}`) }
      throw e
    }
    if (e instanceof CostError && e.code === 'budget-exceeded') {
      stopped = 'budget'
    } else {
      stopped = 'error'
      errorMessage = e instanceof Error ? e.message : String(e)
      errorExit = e instanceof BudgetInputError ? EXIT.input
        : e instanceof TikHubError && e.status === 402 ? EXIT.provider402
        : EXIT.runtime
    }
  }

  // 同行百分位只用本次仍在 fit=✅/⚠️ 名单里的账号。enrichment.json 可能保留
  // 以前查询过、后来被判 ❌ 的账号；让它们继续影响当前阈值会形成隐蔽的陈旧基线。
  const selectedKeys = new Set([...refs.keys()])
  const selectedAccounts = Object.fromEntries(
    [...selectedKeys].flatMap(k => state.accounts[k] ? [[k, state.accounts[k]]] : []),
  )
  assignAudienceRisks(selectedAccounts)
  persist()

  const selected = Object.entries(state.accounts)
    .filter(([k]) => selectedKeys.has(k))
    .map(([, a]) => a)
  const sampleMeasured = selected.filter(a => a.sample?.status === 'measured').length
  const sampleUnavailable = selected.filter(a => a.sample?.status === 'unavailable').length
  const riskMeasured = selected.filter(a => a.metrics?.audience_quality_risk.status === 'measured').length
  const activityMeasured = selected.filter(a => a.metrics?.activity_status?.status === 'measured').length
  const activityUnavailable = selected.filter(a => a.metrics?.activity_status?.status === 'unavailable').length
  const highRisk = selected.filter(a =>
    a.metrics?.audience_quality_risk.status === 'measured' &&
    a.metrics.audience_quality_risk.value.level === 'high').length

  console.log(stringifyCostJson({
    dir,
    stopped,
    ...(errorMessage ? { error: errorMessage } : {}),
    accounts_selected: selected.length,
    newly_queried: newlyQueried,
    locally_recomputed: locallyRecomputed,
    samples_measured: sampleMeasured,
    samples_unavailable: sampleUnavailable,
    activity_measured: activityMeasured,
    activity_unavailable: activityUnavailable,
    risks_measured: riskMeasured,
    high_risk: highRisk,
  }, budget.view()))

  if (stopped === 'budget') {
    // 走到这里，上面的 persist() 都成功了（失败的那一路以 6 退出），所以第二行「进度已存好」说得起（P3.d）
    // --refresh 那一跑接不上进度：照抄带 --refresh 的命令会从头重查，第二行得照实说（ADR-213 第一节）
    const saved = refresh
      ? `这次刷新了 ${newlyQueried} 个达人账号的数据（共 ${refs.size} 个要刷新），刷新接不上上次的进度，再刷会从头重查`
      // 「已查好」只数有样本的：enrichment.json 里没有样本的旧条目续跑照样会查（assess 只跳过有样本的）
      : `已查好 ${selected.filter(a => a.sample).length} 个达人账号的数据（共 ${refs.size} 个要查），已经拿到的下次不会再花钱重抓`
    console.error('\n' + budgetStopLines(budget.view(), saved,
      `npm run enrich -- --dir ${shellArg(dir)}${refresh ? ' --refresh' : ''} --budget <新总上限>`).join('\n'))
    // 设 exitCode、自然退出：上面的汇总 JSON 走的是 stdout，管道下 process.exit 可能截断它（ADR-193、ADR-213）
    process.exitCode = EXIT.budget
  }
  if (stopped === 'error') {
    console.error(errorMessage)
    process.exitCode = errorExit
  }
}

// 走到这里的都没有汇总 JSON：保存失败 6、其余 1（ADR-193）
main().catch(e => {
  console.error(e)
  process.exit(isSaveFailure(e) || (e instanceof CostError && e.code === 'persistence-failed') ? EXIT.save : EXIT.runtime)
})

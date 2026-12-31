import type {
  AccountAssessmentSummary, AudienceRiskFlag, Creator, ManualMeasurement, Measurement,
} from './types.js'
import { taskOrdinal } from './task-label.js'
import { GONE, NO_FACTS, NONE_FOUND, NOT_CHECKED, productCheckEntries } from './product-check.js'
import { draftSourceLine } from './draft-sources.js'
import { formatDiscoverySources } from './discovery.js'
import { draftSubject, sampleScopeText, sortForReviewOutput, type ReviewOutputOptions } from './rows.js'
import { normalizedAccountKey } from './review.js'
import type { CostView } from './budget.js'
import type { FeedbackSummary } from './manual-feedback-summary.js'
import { lessonsBoundaryNote, type LessonsSeen } from './lessons.js'
import type { ReviewRound } from './review.js'
import type { KeywordRow } from './pipeline.js'
import type { CapabilityCounts } from './capability-counts.js'
import type { MemoryStatus, Platform } from './types.js'
import { forAccount, html, joinHtml, need, type SafeHtml } from './safe-html.js'

// U12（ADR-228）：页面一律用 `html` 模板拼，插值默认转义，只有 `html`／`joinHtml` 拼出的片段原样插入。
// P1（ADR-231）：插值缺了（undefined、null）时 `html` 不写成空，整份报告不出、点名那一格。
// 所以可能缺的格先在这里写明缺了显示什么（未查询、未知、无从确认……），本该总有的格过 `need`。
// 本文件里拼文字一律走 `html`／`joinHtml`：不写不带 `html` 的模板字符串、不调 `String(…)`、不用 `+` 连字、
// 不用 `.join(…)`、不写 `?? 0`／`?? ''`／`|| 0`／`|| ''` —— 这几样都会绕过缺值那一抛，由测试读本文件的语法树核（ADR-231）。

/**
 * P1.m：名单上的粉丝数、作品数分三态显示 —— 有值写缩写的数，供应商给了怪值写 `未知`，没查到写 `未查询`。
 * 原先没查到也写「未知」，与怪值那一态就分不开了。
 */
const creatorCountText = (c: Creator, field: 'followers' | 'post_count'): string | SafeHtml =>
  c[field] !== undefined ? fmt(c[field]) : c.invalid_from_provider?.includes(field) ? '未知' : '未查询'

/** P1：未知显示成「未知」，绝不显示成 0 —— 那是把没测量说成测量结果是零 */
const fmt = (n?: number): string | SafeHtml =>
  n === undefined ? '未知'
  : n >= 1e6 ? html`${(n / 1e6).toFixed(1)}M`
  : n >= 1e3 ? html`${(n / 1e3).toFixed(1)}K`
  : html`${n}`

const REASON: Record<string, string> = {
  private_account: '私密账号',
  insufficient_posts: '有效近期作品不足 6 条',
  missing_post_dates: '近期作品缺少发布时间',
  invalid_post_date: '近期作品发布时间异常',
  missing_followers: '粉丝数缺失',
  missing_following: '关注数缺失',
  zero_denominator: '分母为零',
  insufficient_peer_group: '可比较同行不足 8 个',
  insufficient_comparable_metrics: '可比较指标不足',
  unsupported_content: '报价或内容形式不可比',
  account_unavailable: '账号不可访问',
  unknown_sample_scope: '旧样本媒体范围未知',
  legacy_video_only_sample: '旧版仅视频窗口，无法判断最近发布或全作品发帖间隔',
}

/**
 * 已测时先过 `need` 再格式化：取值缺了在格式化之前就拒绝、点名账号与那一格（P1.n，ADR-231）。
 * 不先查的话，缺值进了乘法、`toFixed` 之后成了 0.00% 或 NaN%，`html` 那一下看不出它缺过。
 */
/** 不可用原因的白话：只认表里自己的键。报价的原因是手写的一句话，碰巧写成 `constructor` 这类词时不能查到对象原型上去（ADR-232） */
const reasonText = (reason: string): string | undefined =>
  Object.hasOwn(REASON, reason) ? (REASON as Record<string, string>)[reason] : undefined

const metricText = <T>(m: ManualMeasurement<T> | undefined, who: string, name: string,
  format: (value: T) => string | SafeHtml): string | SafeHtml => {
  if (!m) return '未查询'
  if (m.status === 'unavailable') return html`不可用 · ${reasonText(m.reason) ?? need(m.reason, `增强结果里账号 ${who} 的${name}不可用的原因`)}`
  return format(need(m.value, `增强结果里账号 ${who} 的${name}`))
}

const pct = (n: number) => html`${(n * 100).toFixed(2)}%`
const riskFlagText = (flag: AudienceRiskFlag): SafeHtml => {
  const name = {
    engagement_rate_followers: '粉丝互动率',
    view_rate: '播粉比',
    following_ratio: '关注/粉丝比',
  }[flag.metric]
  return html`${need(name, '受众风险依据里的指标名')}${flag.direction === 'low' ? '偏低' : '偏高'}`
}

const renderAssessment = (a: AccountAssessmentSummary | undefined, label: string): SafeHtml => {
  if (!a) return html`<div class="assessment"><div class="at">${label} · 公开指标未查询</div></div>`
  const who = need(a.handle, `增强结果里${label}那一行的账号`)
  const m = a.metrics
  const risk = m?.audience_quality_risk
  const activity = m?.activity_status
  const riskLevel = metricText(risk, who, '受众风险', value => value.level.toUpperCase())
  const flags = risk?.status === 'measured' && risk.value.flags.length
    ? html`<div class="flags">依据：${joinHtml(risk.value.flags.map(riskFlagText), html` · `)}</div>`
    : ''
  const quote = a.collaboration_quote
  // 已测却没有 value：先点名，不让下面读字段时以 TypeError 崩掉（CodeRabbit 第一轮）
  if (quote?.status === 'measured') need(quote.value, `增强结果里账号 ${who} 的合作报价内容`)
  const quoteText = !quote ? '未查询'
    : quote.status === 'unavailable'
      ? html`不可用 · ${reasonText(quote.reason) ?? need(quote.reason, `增强结果里账号 ${who} 的合作报价不可用的原因`)}`
      : html`${need(quote.value.currency, `增强结果里账号 ${who} 的合作报价币种`)} ${need(quote.value.amount, `增强结果里账号 ${who} 的合作报价金额`)} / ${need(quote.value.quantity, `增强结果里账号 ${who} 的合作报价数量`)} ${need(quote.value.format, `增强结果里账号 ${who} 的合作报价形式`)} · ${need(quote.value.source, `增强结果里账号 ${who} 的合作报价来源`)} · ${need(quote.value.observed_at, `增强结果里账号 ${who} 的合作报价日期`).slice(0, 10)}`
  // 报价已测时金额前带币种；报价没测时只写数（报价那一格自己说未查询或不可用）
  const money = (value: number) =>
    quote?.status === 'measured' ? html`${quote.value.currency} ${value.toFixed(2)}` : html`${value.toFixed(2)}`
  const ecpm = metricText(a.quote_efficiency?.implied_ecpm, who, '隐含 eCPM', money)
  const ecpe = metricText(a.quote_efficiency?.implied_ecpe, who, '隐含 eCPE', money)
  const reelQuote = quote?.status === 'measured' && quote.value.format === 'instagram_reel'
  const ecpeEvidence = reelQuote && a.quote_efficiency?.implied_ecpe?.status === 'measured'
    ? html`（确认视频互动样本 ${a.quote_efficiency.implied_ecpe.sample_size} 条；${a.quote_efficiency.implied_ecpe.basis}）`
    : reelQuote && a.quote_efficiency?.implied_ecpe?.status === 'unavailable' &&
      a.quote_efficiency.implied_ecpe.sample_size !== undefined
      ? html`（视频互动有效样本 ${a.quote_efficiency.implied_ecpe.sample_size} 条）` : ''
  const sample = a.sample?.status === 'measured'
    ? html`${a.sample.value} 条 · ${need(a.sample.source?.provider, `增强结果里账号 ${who} 的作品样本来源`)} · ${need(a.sample.observed_at, `增强结果里账号 ${who} 的作品样本日期`).slice(0, 10)}`
    : metricText(a.sample, who, '作品样本', (value: number) => html`${value} 条`)
  const activityLabel = metricText(activity, who, '活跃状态', value => ({
    active: '活跃', cooling: '降温', dormant: '停更',
  })[value])

  return html`<div class="assessment">
    <div class="at">${label} · @${who} · ${fmt(a.followers)} 粉丝 ·
      关注 ${fmt(a.following)} · 样本 ${sample}</div>
    ${a.sample?.status === 'measured' ? html`<div class="scope">样本范围：${sampleScopeText(a)}</div>` : ''}
    <div class="metrics">
      <span>粉丝互动率 <b>${metricText(m?.engagement_rate_followers, who, '粉丝互动率', pct)}</b></span>
      <span>播放互动率 <b>${metricText(m?.engagement_rate_views, who, '播放互动率', pct)}</b></span>
      <span>中位播放 <b>${metricText(m?.median_views, who, '中位播放', v => fmt(v))}</b></span>
      <span>播粉比 <b>${metricText(m?.view_rate, who, '播粉比', pct)}</b></span>
      <span>稳定度 <b>${metricText(m?.reach_consistency, who, '稳定度', pct)}</b></span>
      <span>发帖间隔 <b>${metricText(m?.median_post_gap_days, who, '发帖间隔', v => html`${v.toFixed(1)} 天`)}</b></span>
      <span>最后发布 <b>${metricText(m?.latest_post_at, who, '最后发布', v => v.slice(0, 10))}</b></span>
      <span>距采样 <b>${metricText(m?.days_since_last_post, who, '距采样', v => html`${v.toFixed(1)} 天`)}</b></span>
      <span>活跃状态 <b class="activity ${activity?.status === 'measured' ? activity.value : 'unknown'}">${activityLabel}</b></span>
      <span>受众风险 <b class="risk ${risk?.status === 'measured' ? risk.value.level : 'unknown'}">${riskLevel}</b></span>
    </div>${flags}
    <div class="commercial">合作报价 ${quoteText} · 隐含 eCPM ${ecpm} · 隐含 eCPE ${ecpe}${ecpeEvidence}</div>
  </div>`
}

/**
 * meta.json 的 enriched：这次交付跑没跑过邮箱/地域增强。P5.h 只要求「未配置增强层时
 * 为 false」那一头 —— true 那一头有已知缺陷，见 ADR-67 的就地更正（#51）。
 *
 * 兼容旧消费者的布尔：公开帖子指标不能把「邮箱/受众增强」伪装成已完成。
 * `email_verified` 不看：外部邮箱验证一家都没接（`skill/references/providers/external-enrichment.md`），
 * 名单上带着的这个值（盘上名单原样带进来的，true、false 都一样）不是这次交付配了增强层的证据 ——
 * 拿「字段在不在」当「配没配」的替身，没配增强层也会报 true（P5.h，ADR-150）。
 * 接邮箱验证那一天，在这里按那一层配没配重判。
 * 这个**判定**放在这里而不是 render 里，是因为它能被测（CONVENTIONS 第 10 条）。
 *
 * 负片分工：M-P5-j 守 P5.h（未增强却报 true）；M-P5-y 守「名单带着 email_verified 也不算跑过」，
 * 点的是 test.ts 里认领 P5.h 的那两条；M-P5-h（恒 false）守 test.ts 里 true 那一头剩下的
 * 一条（地域），它不认领任何判据。selfcheck 另起真 render 端到端核「人人带着也仍为 false」，
 * 这几条变异只跑 test.ts，够不着它。
 */
/** 有人工与 Agent 分歧时，报告在分歧那一节下面加的一句（D31.p）：草稿由 Agent 交付报告时在对话里附上（D31.x），用户确认后才进库 */
export const LESSON_DRAFT_HINT = '这些分歧可以沉淀成复评经验：Agent 会在对话里按分歧附上经验草稿，你确认收下以后才会写进这一品类的经验库，下一个同品类任务在语义筛选前会先读它。'

export const enrichedFlag = (creators: Creator[]): boolean =>
  creators.some(c => c.audience_geo !== undefined)

/** D13.r / P5：金额文本原样展示；未知金额不能变成 $0 或 $null。 */
const renderCost = (view: CostView): SafeHtml => {
  const money = (value: string | null): string | SafeHtml => value === null || value === undefined ? '无从确认' : html`$${value}`
  const status = {
    known: '已核费用账',
    'unknown-history': '历史费用未知',
    'unavailable-evidence': '费用依据不可用',
    'invalid-ledger': '费用账无效',
  }[view.cost_status]
  const scope = view.cost_scope === 'task' ? '任务总额度'
    : view.cost_scope === 'process' ? '本次进程额度' : '额度范围无从确认'
  const problems = joinHtml(view.cost_problems.map(p =>
    html`<div>${p.path}：${p.reason}</div>`))
  return html`<div class="sub">预算占用估算 ${money(view.cost_estimate_usd)} · 总上限 ${money(view.budget_usd)} · ${status} · ${scope}</div>
<div class="sub">HTTP 200 估算 ${money(view.cost_http_200_usd)} · 结果不明保守留存 ${money(view.cost_unknown_result_usd)} · 未结预留 ${money(view.cost_pending_usd)}</div>
<div class="sub">${view.cost_basis}${problems}</div>`
}

/** U9：各平台原判断与人工作答并列；展示不补判断、不重算优先级。 */
const renderReviewDetails = (c: Creator): SafeHtml => {
  let main: string | undefined
  try { main = normalizedAccountKey(c.platform, c.handle) } catch { /* 无法规范化的身份不补键 */ }
  const identity = (key: string | undefined) => key === undefined ? '' : html` data-account-key="${key}"`
  const provided = (value: {} | undefined) => value === undefined ? '未提供' : value
  const answer = (value: {} | undefined) => value === undefined ? '未填写'
    : typeof value === 'string' && !value.trim() ? html`未填写<span>${value}</span>` : value
  const fieldValue = (field: string, value: {} | undefined) => html`<span data-review-field="${field}">${answer(value)}</span>`
  const agentFields = [
    ['observed_content', '观察内容'], ['work_evidence', '作品证据'],
    ['natural_integration', '自然植入'], ['mismatch_risk', '风险或未核问题'],
  ] as const
  const manualFields = [
    ['manual_eligible', '人工合格性'], ['manual_adopted', '人工采用'],
    ['manual_content_fit', '内容匹配'], ['manual_engagement', '互动'],
    ['manual_comment_authenticity', '评论真实性'], ['manual_reject_reason', '拒绝原因'],
    ['manual_note', '人工备注'],
  ] as const
  const agent = (key: string | undefined, review: Partial<Creator>) => {
    const status = review.review_status === undefined ? '未评' : review.review_status
    const suggestion = status === '待重评' ? '历史建议（待重评，仅展示）' : 'Agent 原采用建议'
    return html`<div class="assessment" data-review-kind="agent"${identity(key)}>
      <div class="at">Agent · ${key === undefined ? '账号无从确认' : key} · ${status}</div>
      <div class="bio">合格性：${fieldValue('eligibility', review.eligibility)}</div>
      <div class="bio">${suggestion}：${fieldValue('adoption_priority', review.adoption_priority)}</div>
      <div class="bio">兼容内容判断：${fieldValue('fit', review.fit)} · ${fieldValue('fit_reason', review.fit_reason)}</div>
      ${joinHtml(agentFields.map(([field, label]) => html`<div class="bio">${label}：${fieldValue(field, review[field])}</div>`))}
    </div>`
  }
  const manual = (key: string | undefined, row: Partial<Creator> | undefined,
    round: string | undefined, reviewed?: boolean) => html`<div class="assessment" data-review-kind="manual"${identity(key)}>
      <div class="at">人工 · ${key === undefined ? '账号无从确认' : key} · 轮次 ${provided(round)}</div>
      ${reviewed === undefined ? '' : html`<div class="bio">主账号人工已填写：${reviewed}</div>`}
      ${joinHtml(manualFields.map(([field, label]) => html`<div class="bio">${label}：${fieldValue(field, row?.[field])}</div>`))}
    </div>`
  const linked = c.linked_agent_review
  let linkedKey = linked?.account_key
  if (linkedKey === undefined && main !== undefined && c.linked_handle !== undefined) {
    const parts = c.linked_handle.split(':')
    if (parts.length === 2) try {
      const key = normalizedAccountKey(parts[0], parts[1])
      if (key.split(':')[0] !== main.split(':')[0]) linkedKey = key
    } catch { /* 没有合法显式关联，不从人工或其他账号推断 */ }
  }
  const linkedRows = c.manual_feedback_accounts?.filter(row => row.account_key !== main)
  const linkedRow = linkedRows?.find(row => row.account_key === linkedKey)
  const source = c.effective_priority_account_key
  return joinHtml([html`<div class="assessment" data-review-kind="effective"${identity(main)}${source === undefined ? '' : html` data-priority-account-key="${source}"`}>
      <div class="at">有效展示建议：${provided(c.effective_priority)}</div>
      ${source === undefined ? '' : html`<div class="bio">人工来源账号：${source}</div>`}
    </div>`, agent(main, c), manual(main, c, c.manual_round_id, c.manual_reviewed),
    ...(linkedKey === undefined ? [] : [agent(linkedKey, linked === undefined ? {} : linked), manual(linkedKey, linkedRow, linkedRow?.round_id)]),
    ...(linkedRows?.filter(row => row.account_key !== linkedKey)
      .map(row => manual(row.account_key, row, row.round_id)) ?? [])])
}

/** U11：只格式化调用方提供的汇总与冻结来源；不由当前卡片重算，也不改筛选。 */
const renderFeedbackSummary = (summary: FeedbackSummary | undefined, rounds: readonly ReviewRound[] | undefined): SafeHtml => {
  const heading = html`<section id="feedback-summary"><h2>人工审核汇总</h2>`
  if (summary === undefined || summary === null) {
    return html`${heading}<p class="sub">人工审核统计未提供</p></section>`
  }
  const known = (value: {} | undefined | null) => value === undefined || value === null ? '无从确认' : value
  const snapshots = new Map((rounds === undefined || rounds === null ? [] : rounds).map(round => [round.round_id, round]))
  const roundRows = summary.rounds?.map(round => html`<tr data-round-id="${round.round_id}">
    <td>${round.round_id}</td><td>${known(round.candidates)}</td><td>${known(round.reviewed)}</td>
    <td>${known(round.unreviewed)}</td><td>${known(snapshots.get(round.round_id)?.created_at)}</td></tr>`)
  const tallyRow = (field: 'eligible' | 'adopted', label: string): SafeHtml => {
    const part = summary[field]
    const rate = part?.rate === undefined ? '无从确认' : part.rate === null ? '不可计算'
      : part.rate === 0 ? '0%' : html`${(part.rate * 100).toFixed(2)}%`
    return html`<tr data-manual-field="${field}"><td>${label}</td><td>${known(part?.yes)}</td><td>${known(part?.no)}</td>
      <td>${known(part?.unknown)}</td><td>${known(part?.unreviewed)}</td><td>${known(part?.denominator)}</td><td>${rate}</td></tr>`
  }
  const sources = rounds === undefined || rounds === null ? html`<p class="sub">冻结账号与来源无从确认</p>`
    : joinHtml(rounds.map(round => {
      const rows = round.candidates?.map(candidate => html`<tr data-account-key="${candidate.account_key}">
        <td>${candidate.account_key}</td><td>${candidate.source_tasks === null || candidate.source_tasks === undefined || !candidate.source_tasks.length
          ? '来源无从确认' : joinHtml(candidate.source_tasks.map(source =>
            html`task_index=${known(source.task_index)} · ${known(source.dimension)} · ${known(source.platform)} · ${known(source.keyword)}`), html`；`)}</td></tr>`)
      return html`<details class="assessment" open><summary>${known(round.round_id)} · 冻结账号与来源（历史池）</summary>
        ${rows === undefined ? html`<p class="sub">冻结账号与来源无从确认</p>` : html`<table><thead><tr><th>平台账号</th><th>原任务来源</th></tr></thead>
          <tbody>${rows.length ? joinHtml(rows) : html`<tr><td colspan="2">0 个冻结平台账号（空池）</td></tr>`}</tbody></table>`}</details>`
    }))
  const reasons = summary.reject_reasons.map(item => html`<li>${item.reason}：${item.count} 个平台账号</li>`)
  return html`${heading}<p class="sub">任务所有冻结轮次，单位为平台账号，不是独立人数或本次可联系卡片。历史池不随联系过滤或候选筛选缩减。</p>
    <table><thead><tr><th>轮次</th><th>冻结账号</th><th>已审核</th><th>未审核</th><th>冻结时间</th></tr></thead>
    <tbody>${roundRows === undefined ? html`<tr><td colspan="5">审核轮次无从确认</td></tr>`
      : roundRows.length ? joinHtml(roundRows) : html`<tr><td colspan="5">0 个冻结平台账号（空池）</td></tr>`}</tbody></table>
    <h2>明确结论与分母</h2><p class="sub">任一人工原字段实际填写即已审核；空白是未评，unknown 是已看但无法判断。两个比率各只用自身明确 yes/no 作分母。</p>
    <table><thead><tr><th>人工判断</th><th>yes</th><th>no</th><th>unknown</th><th>未作答</th><th>明确分母（yes + no）</th><th>比率</th></tr></thead>
    <tbody>${tallyRow('eligible', '合格性')}${tallyRow('adopted', '是否采用')}</tbody></table>
    <h2>拒绝原因（账号数）</h2>${reasons.length ? html`<ul>${joinHtml(reasons)}</ul>` : html`<p>尚无人工拒绝原因</p>`}
    <h2>Agent 原记录与人工分歧</h2><p>${summary.disagreements.length
      ? joinHtml(summary.disagreements, html`、`) : '尚无可列的分歧账号'}</p>
    ${summary.disagreements.length ? html`<p>${LESSON_DRAFT_HINT}</p>` : ''}
    <p class="sub">仅比较完整 Agent 原判断与本平台明确人工答案，可能含历史判断；缺记录不能比较，不代表 Agent 准确率、采用改善或真实发信效果。</p>
    <h2>冻结账号与原任务来源</h2>${sources}</section>`
}

/** `facts`：任务里已证实的产品事实原文；缺席或空数组都是「没有可对的」：「逐行出处」里登记成产品事实的一律对不上（P2.f），「产品说法核对」前面写明没有可对的（P2.j）。 */
export interface HtmlOutputOptions extends ReviewOutputOptions { filters?: 'dual'; facts?: readonly string[] }

/**
 * 报告从 meta 读的每一项都要写在 `ReportMeta` 里：读一项没写的，编译器不让过（报告里的小函数参数要写成具体类型，写成 `any` 就绕过去了）；render 拼的那一份由编译器核
 * 对得上它（`satisfies ReportMeta`）；U12 的夹具按 `Complete<ReportMeta>` 写，新加一项不补进夹具也不让过（ADR-293）。
 * 参数本身收 `unknown`：测试要拿缺项、坏值的 meta 去试「缺了就拒」，进来以后一律按 `ReportMeta` 读。
 */
export interface ReportMeta extends CostView {
  product: string
  market: string
  platforms: Platform[]
  keywords: KeywordRow[]
  feedback_summary?: FeedbackSummary
  review_rounds?: readonly ReviewRound[]
  total: number
  tiers: { A: number; B: number; C: number }
  email_count: number
  cross_platform_count: number
  high_risk_count?: number
  enriched: boolean
  memory_status: MemoryStatus
  /** 旧版 render 写的 meta 没有这一项，报告就不说读了哪几条经验 */
  lessons?: LessonsSeen
  memory_written: boolean
  /** 只在没写回时有 */
  memory_write_error?: string
  /** 旧版 render 写的 meta 没有这一项，报告退回看 enriched */
  capabilities?: CapabilityCounts
}

/**
 * 单文件、内联样式、不依赖网络 —— 运营要发给同事、要存档
 *
 * `metaIn` 是 render 写的 meta.json 那一份（业务字段见 output-format.md「meta.json」）。
 * 除业务字段外**必须带费用那几个字段**：`cost_status`、`cost_scope`、`cost_problems`（数组）、`cost_basis`、
 * `cost_estimate_usd`、`budget_usd`、`cost_http_200_usd`、`cost_unknown_result_usd`、`cost_pending_usd`，
 * 各字段的类型同 `budget.ts` 的 `CostView` 里同名的那一项（报告只读这九个）；缺了 `cost_problems` 会抛。
 *
 * 参数收 `unknown`，进来按 `ReportMeta` 读（见上）。
 */
export function renderHtml(creators: Creator[], metaIn: unknown, options: HtmlOutputOptions = {}): string {
  const meta = metaIn as ReportMeta
  const displayed = options.mode === 'review' ? sortForReviewOutput(creators) : creators
  const dual = options.mode === 'review' && options.filters === 'dual'
  // 公共旧视图保留第一个非空分层；新视图从完整交付名单开始。
  // 产品名、目标市场在页面上缺了也会被 `html` 拒绝；先在这里过一遍，只为报错里写白话格名
  need(meta.product, '交付信息里的产品名')
  need(meta.market, '交付信息里的目标市场')
  // 三层人数是 render 自己数的，本该总有；缺了不当 0（P1.b），整份不出、点名那一层
  const tiers = need(meta.tiers, '交付信息里的三层人数')
  const tierCount = (t: 'A' | 'B' | 'C'): number => need(tiers[t], `交付信息里 ${t} 级人数`)
  const def: 'A' | 'B' | 'C' =
    (['A', 'B', 'C'] as const).find(t => tierCount(t) > 0) ?? 'A'

  // P2：信里每一行对它登记的出处（博主资料、已证实的产品事实、发件人自己的话），并排给人看；没登记的也列出来。
  // 只在评审模式出（U9.a），只标不拦，草稿原文不动（P2.b，ADR-210、ADR-215）。
  // 逐行出处里缺值时报错补上是哪个账号（ADR-294）
  const sourcesLine = (c: Creator) => forAccount(c.handle, () => {
    const line = options.mode === 'review'
      ? draftSourceLine(c.outreach_draft, c.draft_sources, {
        bio: c.bio, posts: c.recent_posts?.map(p => p.desc), nickname: c.nickname, facts: options.facts,
      }) : undefined
    return line === undefined ? '' : html`
    <div class="bio" data-draft-sources="lines">逐行出处：${line}（改写得准不准请对照原文自己看）</div>`
  })
  // U13.c：只在评审模式、草稿拆得出三态里「有草稿」那两档时出这一行；默认模式一个字节都不加（U9.a）。
  const subjectLine = (c: Creator) => {
    const subject = options.mode === 'review' ? draftSubject(c.outreach_draft) : undefined
    return subject === undefined ? '' : html`
    <div class="bio" data-draft-subject="outreach_subject">主题：${subject}</div>`
  }
  // P2.j：Agent 对照已证实的产品事实逐句核草稿，找不到依据的产品说法照列；没核的写明没核（ADR-290）。
  // 只在评审模式出（U9.a），只标不拦，草稿原文不动（P2.b）。
  const checkLine = (c: Creator) => {
    const entries = options.mode === 'review' ? productCheckEntries(c.outreach_draft, c.product_check) : undefined
    if (entries === undefined) return ''
    const prefix = options.facts?.length ? '' : html`${NO_FACTS}：`
    const body = entries === NOT_CHECKED ? html`${NOT_CHECKED}`
      : entries.length === 0 ? html`${NONE_FOUND}`
      : joinHtml(entries.map(e => html`「${e.draft}」（${e.why}）${e.inLetter ? '' : html`（${GONE}）`}`), html`；`)
    // 行尾那句只说真有的事：没核不说「核的」，没有产品事实不说「对照」（ADR-290 第二节第 4 条）
    const tail = entries === NOT_CHECKED ? '（这封信没有核对记录，说产品的话请自己逐句看）'
      : options.facts?.length ? '（助手对照已证实的产品事实逐句核的，准不准请自己看）' : '（说产品的话都没有可对的依据，请自己看）'
    return html`
      <div class="bio"><span data-product-check="lines">产品说法核对：${prefix}${body}</span>${tail}</div>`
  }
  const card = (c: Creator) => {
    // 分层是排序后才有的，本该总有（ADR-231）；平台、账号、昵称、主页链接缺了由 `html` 点名
    const tier = need(c.tier, `卡片上的分层（账号 ${c.handle}）`)
    // 下面三格在卡片模板里缺了也会被 `html` 拒绝；先在这里过一遍，只为报错里写白话格名，不写那一格前后的标记
    need(c.handle, '卡片上的账号')
    need(c.nickname, `卡片上的昵称（账号 ${c.handle}）`)
    need(c.profile_url, `卡片上的主页链接（账号 ${c.handle}）`)
    return html`
${dual ? html`<div class="card ${tier}" data-tier="${tier}"${c.effective_priority === undefined ? '' : html` data-priority="${c.effective_priority}"`}>`
  : html`<div class="card ${tier}" data-tier="${tier}"${tier === def ? '' : html` style="display:none"`}>`}
  <div class="hd">
    <span class="tier ${tier}">${tier}</span>
    <span class="pf ${c.platform}">${c.platform === 'tiktok' ? '♪ TikTok' : '◉ Instagram'}</span>
    ${c.cross_platform ? html`<span class="xp" title="也在 ${c.linked_handle === undefined ? '关联账号无从确认' : c.linked_handle}">⇄ 双平台</span>` : ''}
    ${c.is_private ? html`<span class="priv">🔒 私密号</span>` : ''}
    <span class="sc">${c.score === undefined ? '未知' : c.score}</span>
  </div>
  <div class="handle"><a href="${c.profile_url}" target="_blank" rel="noopener">@${c.handle}</a></div>
  <div class="nm">${c.nickname}</div>
  <div class="st">
    <span>${creatorCountText(c, 'followers')} 粉丝</span><span>${creatorCountText(c, 'post_count')} 作品</span>
    ${c.email === undefined ? html`<span class="no">邮箱未查询</span>`
      : c.email === null || c.email === '' ? html`<span class="no">无邮箱</span>` : html`<span class="em">${c.email}</span>`}
  </div>
  ${options.mode === 'review' ? renderReviewDetails(c)
    : c.fit_reason ? html`<div class="fit">${c.fit === undefined ? '未评' : c.fit} ${c.fit_reason}</div>` : ''}
  ${c.tier_adjustments?.length ? html`<div class="adjust">${joinHtml(c.tier_adjustments.map(a =>
    html`${a.from}→${a.to} ${a.reason}`), html`<br>`)}</div>` : ''}
  ${c.bio === undefined ? html`<div class="bio">简介未查询</div>`
    : c.bio === null ? '' : html`<div class="bio">${c.bio}</div>`}
  <div class="bio">已观察发现来源：${forAccount(c.handle, () => formatDiscoverySources(c.discovery_sources))}</div>
  ${renderAssessment(c.account_assessment, c.platform === 'tiktok' ? 'TikTok' : 'Instagram')}
  ${c.linked_handle ? renderAssessment(c.linked_account_assessment,
    c.linked_handle.startsWith('tiktok:') ? 'TikTok（关联）' : 'Instagram（关联）') : ''}
  ${c.previously_recommended ? html`<div class="prev">曾推荐：${c.previously_recommended}</div>` : ''}
  ${c.outreach_draft ? html`<details class="dr"><summary>开发信草稿</summary>${subjectLine(c)}${checkLine(c)}${sourcesLine(c)}
    <pre>${c.outreach_draft}</pre>
    <button onclick="cp(this)">复制</button></details>` : ''}
</div>`
  }

  const button = (group: string, value: string, label: string) =>
    html`<button type="button" class="tab${value === 'all' ? html` on` : ''}" data-filter="${group}" data-value="${value}" aria-pressed="${value === 'all'}">${label}</button>`
  const filters = dual ? html`<div class="tabs dual">
    <div class="hd"><span>有效建议</span>${joinHtml([['all', '全部'], ['优先联系', '优先联系'], ['备选', '备选'], ['待核实', '待核实'], ['暂不采用', '暂不采用'], ['missing', '未提供']]
      .map(([value, label]) => button('priority', value, label)))}</div>
    <div class="hd"><span>层级</span>${joinHtml(['all', 'A', 'B', 'C'].map(value => button('tier', value, value === 'all' ? '全部' : value)))}</div>
    <div class="empty" id="none" style="display:${displayed.length ? 'none' : ''}">当前筛选下没有候选</div>
  </div>` : html`<div class="tabs">
  <button class="tab A${def === 'A' ? html` on` : ''}" data-f="A">A级 直接发信<span class="n">${tierCount('A')}</span></button>
  <button class="tab B${def === 'B' ? html` on` : ''}" data-f="B">B级 先互动<span class="n">${tierCount('B')}</span></button>
  <button class="tab C${def === 'C' ? html` on` : ''}" data-f="C">C级 观察池<span class="n">${tierCount('C')}</span></button>
</div>`

  // U3.b：关键词表现是下次调整策略的依据，**一个任务一行** —— 0 命中的与一次都没查过的
  // 也要在表上。P5.i：四态各说各的话，没查过的那一行不许带出一个看起来像测量值的数。
  const foundText = (k: KeywordRow): {} =>
    k.status === 'unknown' ? '无从确认'
    : k.status === 'unqueried' ? '未查询'
    // 问过、但那一次的条数没记下来（抛在记录之前）—— 仍然不写 0
    : k.found === null || k.found === undefined ? '未知'
    : k.found
  /** 入围／语义通过：`null` 是无从确认，照 P5.i、U3.b 原文印「无从确认」；**不印 0** —— 那是把没测量说成零（ADR-218） */
  const countText = (n: {} | null | undefined): {} => n === null || n === undefined ? '无从确认' : n
  // U11.m：旧调用未提供、来源未知和已查真零分别呈现。
  const manualCountText = (n: {} | null | undefined): {} =>
    n === undefined ? '未提供' : n === null ? '无从确认' : n
  // 关键词表从任务列表出发，一个任务一行（U3.b），本该总有；缺了不当空表
  const kwRows = joinHtml(need(meta.keywords, '交付信息里的关键词表').map(k => html`
    <tr><td>${taskOrdinal(k.task_index)}</td><td>${k.keyword}</td>
        <td>${k.platform ?? '未知'}</td><td>${k.dimension}</td>
        <td>${foundText(k)}</td><td>${countText(k.shortlisted)}</td>
        <td>${countText(k.fit_pass)}</td><td>${manualCountText(k.manual_reviewed)}</td></tr>`))

  const notes: Array<string | SafeHtml> = []
  const missingEmailVerification = meta.capabilities
    ? meta.capabilities.email_verification.total === 0 ||
      meta.capabilities.email_verification.measured < meta.capabilities.email_verification.total
    : !meta.enriched
  const missingAudienceGeo = meta.capabilities
    ? meta.capabilities.audience_geo.total === 0 ||
      meta.capabilities.audience_geo.measured < meta.capabilities.audience_geo.total
    : !meta.enriched
  // D31（ADR-230）：这次语义筛选前读了复评经验库的哪几条，或者为什么没读到。meta 里没有这一项的（旧版 render 写的）不说
  const lessonsNote = meta.lessons === undefined ? undefined : lessonsBoundaryNote(meta.lessons)
  // P4/P5（ADR-15）：去重没跑，用户必须在发信之前知道。这一条排在最前面 ——
  // 其余几条是「数据可能不全」，这一条是「这份名单可能让你二次打扰同一个人」。
  if (meta.memory_status === 'unreadable_ignored') {
    notes.push('本次名单未做「已联系 / 已推荐」去重（记忆文件读不出来，运行时显式跳过）—— 名单里可能包含你已经联系过、甚至已经拉黑的人。发信前请自行核对。')
  } else if (meta.memory_status === 'unknown') {
    // 说「不知道」，不说「没问题」。**也不说是为什么不知道** —— unknown 有两个
    // 来源（早期采集、名单与状态没能一起落成），事后分不出是哪一个，
    // 而写死一个就是给用户一个编造的诊断（ADR-22 的老规矩：不许替下一步打包票；
    // 这一次是不许替上一步编原因）。措辞与来源无关（ADR-43）。
    notes.push('本次名单的「已联系 / 已推荐」去重状态无从确认 —— 名单里可能包含你已经联系过的人。重跑一次采集即可得到确定答案。')
  }
  if (meta.memory_written === false) {
    // 不替用户断定原因：读不出来要去修 JSON，写不进去要去看权限或磁盘。
    // 写死成前者，会让磁盘满的人对着一份没坏的文件较劲（ADR-20）。
    notes.push(html`本次推荐未记入跨任务记忆（原文件未被改动）—— 原因：${meta.memory_write_error ?? '未记录'}。在解决之前，下一批名单可能重复推荐这批人。`)
  }
  if (missingEmailVerification) {
    notes.push('邮箱来自 bio 提取，未做有效性验证，建议首轮小批量试发观察退信率。')
  }
  if (missingAudienceGeo) {
    notes.push('未配置增强层，无法确认这批人的粉丝是否在目标市场。')
  }
  if (lessonsNote !== undefined) notes.push(lessonsNote)
  const publicCapability = meta.capabilities?.public_post_sample
  if (publicCapability?.measured || publicCapability?.unavailable) {
    notes.push('受众质量风险只依据近期公开互动异常，不是假粉率，也不能代表实际带货效果。')
  }
  if (publicCapability?.unqueried || publicCapability?.unavailable) {
    notes.push(html`公开指标边界：${publicCapability.unqueried} 个账号未查询，${publicCapability.unavailable} 个账号不可用。`)
  }

  return html`<!DOCTYPE html><html lang="zh"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>KOL 建联名单 · ${meta.product}</title><style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0b0f19;color:#e2e8f0;font:14px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:24px}
.wrap{max-width:1100px;margin:0 auto}
h1{font-size:22px;margin-bottom:4px}
.sub{color:#64748b;font-size:13px;margin-bottom:20px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:10px;margin-bottom:20px}
.stat{background:#111827;border:1px solid #1e293b;border-radius:8px;padding:12px;text-align:center}
.stat .v{font-size:20px;font-weight:700;color:#38bdf8}
.stat .l{color:#64748b;font-size:11px;margin-top:2px}
h2{font-size:15px;margin:22px 0 10px;color:#94a3b8}
table{width:100%;border-collapse:collapse;font-size:13px;background:#111827;border-radius:8px;overflow:hidden}
th,td{padding:8px 12px;text-align:left;border-bottom:1px solid #1e293b}
th{color:#64748b;font-weight:600;font-size:12px}
.keyword-table{max-width:100%;overflow-x:auto}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:12px}
.card{background:#111827;border:1px solid #1e293b;border-radius:10px;padding:14px}
.card.A{border-left:3px solid #22c55e}.card.B{border-left:3px solid #f59e0b}.card.C{border-left:3px solid #475569}
.hd{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.tier{font-size:11px;font-weight:700;padding:1px 7px;border-radius:4px}
.tier.A{background:rgba(34,197,94,.15);color:#22c55e}
.tier.B{background:rgba(245,158,11,.15);color:#f59e0b}
.tier.C{background:rgba(71,85,105,.2);color:#94a3b8}
.pf{font-size:11px;font-weight:700;border-radius:5px;padding:2px 8px;letter-spacing:.02em}
.pf.tiktok{background:#25f4ee1f;color:#25f4ee;border:1px solid #25f4ee55}
.pf.instagram{background:linear-gradient(90deg,#f5843733,#dd2a7b33,#8134af33);color:#f09433;border:1px solid #dd2a7b55}
.xp{font-size:11px;font-weight:600;color:#a78bfa;background:#a78bfa1a;border:1px solid #a78bfa55;border-radius:5px;padding:2px 7px}
.priv{font-size:11px;color:#f59e0b;background:#f59e0b1a;border:1px solid #f59e0b44;border-radius:5px;padding:2px 7px}
.handle{margin-top:7px}
.handle a{color:#38bdf8;text-decoration:none;font-weight:700;font-size:15px}
.handle a:hover{text-decoration:underline}
.tabs{display:flex;gap:6px;margin:10px 0 14px;flex-wrap:wrap;position:sticky;top:0;background:#0b0f19;padding:10px 0;z-index:10;border-bottom:1px solid #1e293b}
.tab{background:#111827;border:1px solid #1e293b;border-radius:7px;padding:7px 14px;color:#94a3b8;font-size:13px;cursor:pointer;font-family:inherit;transition:all .15s}
.tab:hover{border-color:#334155;color:#e2e8f0}
.tab.on{background:#1e293b;color:#f8fafc;border-color:#38bdf8}
.tab .n{opacity:.6;margin-left:5px;font-size:12px}
${dual ? html`.tabs.dual{flex-direction:column}body{overflow-anchor:none}` : ''}
.tab.A.on{border-color:#22c55e}.tab.B.on{border-color:#f59e0b}.tab.C.on{border-color:#64748b}
.empty{color:#475569;text-align:center;padding:40px;font-size:14px}
.sc{margin-left:auto;color:#64748b;font-size:12px}
.nm{color:#94a3b8;font-size:13px;margin-top:3px}
.st{display:flex;gap:10px;flex-wrap:wrap;font-size:12px;color:#64748b;margin-top:6px}
.st .em{color:#22c55e}.st .no{color:#ef4444}
.fit{margin-top:8px;font-size:13px;color:#e2e8f0;background:#0f172a;padding:7px 9px;border-radius:6px}
.adjust{margin-top:7px;font-size:12px;color:#fbbf24;background:#3f2b0a;padding:7px 9px;border-radius:6px}
.bio{margin-top:6px;font-size:12px;color:#64748b;white-space:pre-wrap;word-break:break-word}
.assessment{margin-top:9px;background:#0f172a;border:1px solid #1e293b;border-radius:7px;padding:9px}
.at{font-size:11px;color:#64748b;margin-bottom:5px}.scope{font-size:11px;color:#94a3b8;margin-bottom:5px}.metrics{display:flex;gap:8px 12px;flex-wrap:wrap;font-size:11px;color:#94a3b8}
.metrics b{color:#e2e8f0;font-weight:600}.risk.high{color:#ef4444}.risk.medium{color:#f59e0b}.risk.low{color:#22c55e}.risk.unknown{color:#64748b}
.activity.active{color:#22c55e}.activity.cooling{color:#f59e0b}.activity.dormant{color:#ef4444}.activity.unknown{color:#64748b}
.flags{font-size:11px;color:#f59e0b;margin-top:5px}.commercial{font-size:11px;color:#94a3b8;margin-top:5px}
.prev{margin-top:6px;font-size:11px;color:#f59e0b}
.dr{margin-top:9px}
.dr summary{cursor:pointer;font-size:12px;color:#38bdf8}
.dr pre{white-space:pre-wrap;background:#0f172a;padding:10px;border-radius:6px;margin-top:6px;font-size:12px;color:#cbd5e1;font-family:ui-monospace,SFMono-Regular,monospace}
.dr button{margin-top:6px;background:#1e293b;border:1px solid #334155;color:#94a3b8;border-radius:5px;padding:4px 10px;font-size:12px;cursor:pointer}
.dr button:hover{background:#334155;color:#e2e8f0}
.notes{background:rgba(245,158,11,.08);border:1px solid rgba(245,158,11,.25);border-radius:8px;padding:12px;margin:20px 0;font-size:13px;color:#fbbf24}
.notes div{margin:3px 0}
</style></head><body><div class="wrap">
<h1>KOL 建联名单 · ${meta.product}</h1>
<div class="sub">目标市场 ${meta.market} · ${joinHtml(need(meta.platforms, '交付信息里的平台列表'), html` + `)}</div>
${renderCost(meta)}

<div class="stats">
  <div class="stat"><div class="v">${meta.total}</div><div class="l">总人数</div></div>
  <div class="stat"><div class="v" style="color:#22c55e">${tierCount('A')}</div><div class="l">A 级</div></div>
  <div class="stat"><div class="v" style="color:#f59e0b">${tierCount('B')}</div><div class="l">B 级</div></div>
  <div class="stat"><div class="v" style="color:#94a3b8">${tierCount('C')}</div><div class="l">C 级</div></div>
  <div class="stat"><div class="v">${meta.email_count}</div><div class="l">有邮箱</div></div>
  <div class="stat"><div class="v" style="color:#a78bfa">${meta.cross_platform_count}</div><div class="l">跨平台</div></div>
  <div class="stat"><div class="v">${meta.capabilities?.public_post_sample?.measured ?? '未知'}</div><div class="l">公开指标已测账号</div></div>
  <div class="stat"><div class="v" style="color:#ef4444">${meta.high_risk_count ?? '未知'}</div><div class="l">高风险复核</div></div>
</div>

${notes.length ? html`<div class="notes">${joinHtml(notes.map(n => html`<div>⚠️ ${n}</div>`))}</div>` : ''}

<h2>关键词表现</h2>
<p class="sub">「找到」是供应商返回条目；「入围」是当前交付人数，「语义通过」是入围中的原记录已标注通过数（生产按对应平台判断）；
「人工已审」是全部冻结轮次的平台账号。多来源账号在各任务行分别计入，<strong>各行合计不是独立人数，条目与人数也不该相除</strong>。
语义通过不是准确率或最新合格性。一次都没查过的词照样在表上，写着「未查询」。</p>
<div class="keyword-table"><table><thead><tr><th>任务</th><th>关键词</th><th>平台</th><th>维度</th><th>找到</th><th>入围</th><th>语义通过</th><th>人工已审（冻结账号）</th></tr></thead>
<tbody>${kwRows}</tbody></table></div>

${renderFeedbackSummary(meta.feedback_summary, meta.review_rounds)}

<h2>名单</h2>
${dual ? html`<div class="candidate-list">` : ''}
${filters}
<div class="cards" id="cards">${joinHtml(displayed.map(card))}</div>
${dual ? html`</div>` : ''}
<p class="sub">仅含已记录的账号发现来源，可能不含完整历史；不对应具体作品或请求次数。</p>
${dual ? '' : html`<div class="empty" id="none" style="display:${tierCount(def) ? 'none' : ''}">这一层没有人</div>`}
</div>
<script>
function cp(b){const t=b.previousElementSibling.textContent;
navigator.clipboard.writeText(t).then(()=>{b.textContent='已复制';setTimeout(()=>b.textContent='复制',1500)})}

const cards=[...document.querySelectorAll('#cards .card')];
${dual ? html`const list=document.getElementById('cards');
const selected={priority:'all',tier:'all'};
const buttons=[...document.querySelectorAll('button.tab')];
buttons.forEach(tab=>tab.addEventListener('click',()=>{
  // 先保留列表高度，避免短名单或空集使浏览器夹回页面底部。
  list.style.minHeight=list.getBoundingClientRect().height+'px';
  const group=tab.dataset.filter;
  selected[group]=tab.dataset.value;
  for(const button of buttons){
    const on=button.dataset.value===selected[button.dataset.filter];
    button.classList.toggle('on',on);
    button.setAttribute('aria-pressed',String(on));
  }
  let shown=0;
  for(const c of cards){
    const priority=selected.priority;
    const hit=(selected.tier==='all'||c.dataset.tier===selected.tier)&&
      (priority==='all'||(priority==='missing'?c.dataset.priority===undefined:c.dataset.priority===priority));
    c.style.display=hit?'':'none';
    if(hit) shown++;
  }
  document.getElementById('none').style.display=shown?'none':'';
}));` : html`document.querySelectorAll('.tab').forEach(tab=>tab.addEventListener('click',()=>{
  document.querySelectorAll('.tab').forEach(t=>t.classList.remove('on'));
  tab.classList.add('on');
  const f=tab.dataset.f;
  let shown=0;
  for(const c of cards){
    const hit = c.dataset.tier===f;
    c.style.display = hit ? '' : 'none';
    if(hit) shown++;
  }
  document.getElementById('none').style.display = shown ? 'none' : '';
}));`}
</script></body></html>`.html
}

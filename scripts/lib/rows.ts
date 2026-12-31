import type { AccountAssessmentSummary, AudienceRiskFlag, Creator, ManualMeasurement } from './types.js'
import { captionState } from './post-caption.js'
import { formatDiscoverySources } from './discovery.js'
import { need } from './safe-html.js'

/** U1：列定义固定，顺序即 CSV 表头 */
export const HEADERS = [
  'tier', 'score', 'fit', 'fit_reason', 'platform', 'handle', 'nickname',
  'followers', 'post_count', 'bio', 'email', 'email_verified', 'audience_geo_top',
  'metrics_account_followers', 'metrics_account_following',
  'engagement_rate_followers', 'engagement_rate_views', 'median_views', 'median_engagements', 'view_rate',
  'following_ratio', 'reach_consistency', 'median_post_gap_days',
  'latest_post_at', 'days_since_last_post', 'activity_status',
  'audience_quality_risk', 'audience_quality_reasons', 'tier_adjustments',
  'collaboration_quote', 'implied_ecpm', 'implied_ecpe', 'metrics_observed_at',
  'cross_platform', 'linked_handle', 'profile_url', 'source_keyword',
  'source_dimension', 'best_post_desc', 'outreach_draft', 'previously_recommended',
  'discovery_sources', 'metrics_sample_scope',
] as const

/** U9：评审列追加在完整旧前缀之后；原记录的 JSON 由写出器转义。 */
const REVIEW_FIELDS = [
  'effective_priority', 'effective_priority_account_key', 'eligibility', 'adoption_priority',
  'observed_content', 'work_evidence', 'natural_integration', 'mismatch_risk',
  'brand_calibration_version', 'review_status', 'manual_eligible', 'manual_adopted',
  'manual_content_fit', 'manual_engagement', 'manual_comment_authenticity',
  'manual_reject_reason', 'manual_note', 'manual_reviewed', 'manual_round_id',
  'linked_agent_review', 'manual_feedback_accounts',
] as const
/** U13：主题列只在评审表里，追加在 U9 那 21 列之后；默认模式的旧表头不动（U9.a）。 */
export const REVIEW_HEADERS = [...HEADERS, ...REVIEW_FIELDS, 'outreach_subject']

/** U13：拆不出主题时写的字面；和没有草稿时的空白不是一个意思（P1）。 */
export const NO_SUBJECT = '拆不出主题'

/**
 * U13：从草稿第一个非空行拆主题。那一行是 `Subject: …`（不分大小写，冒号半角全角都认）
 * 才拆，冒号后面去掉首尾空白就是主题，里面的 {…} 原样留着（P2.b）。
 * 没有草稿或草稿全是空白 → undefined（由调用方写成空白）；有草稿但第一个非空行不是
 * `Subject:`、或冒号后面是空的 → NO_SUBJECT。草稿本身一个字节都不改。
 */
export function draftSubject(draft: string | undefined): string | undefined {
  if (draft === undefined) return undefined
  const first = draft.split(/\r\n|\r|\n|\u2028|\u2029/).find(line => line.trim() !== '')
  if (first === undefined) return undefined
  const m = /^\s*subject\s*[:：](.*)$/i.exec(first)
  const subject = m?.[1].trim()
  return subject ? subject : NO_SUBJECT
}
export interface ReviewOutputOptions { mode?: 'review' }

/**
 * P1：CSV 必须区分三档。
 *   undefined → 「未查询」   null/'' → 空白（查过，没有）   有值 → 值
 * 都写成空白就是把「没测量」说成「测量结果是零」。
 */
export const cell = (v: unknown): string =>
  v === undefined ? '未查询' : v === null ? '' : String(v)

/** P1.m：粉丝数、作品数多一态 —— 供应商给了怪值的那一项写 `未知`，与 `未查询`、`0` 分得开 */
export const countCell = (c: Creator, field: 'followers' | 'post_count'): string =>
  c[field] === undefined && c.invalid_from_provider?.includes(field) ? '未知' : cell(c[field])

const topGeo = (c: Creator): string => {
  if (!c.audience_geo) return ''
  const [k, v] = Object.entries(c.audience_geo).sort((a, b) => b[1] - a[1])[0] ?? []   // P1 例外：上一行已守 audience_geo 存在，此处仅防空对象
  return k ? `${k} ${Math.round((v as number) * 100)}%` : ''
}

/**
 * P1.e：没问过作品 →「未查询」；挑出的那条作品，来源说它没写文案（`null`）→ 空白，
 * 文案没取到（缺席）、旧名单里分不清的空串、写坏了的 →「未知」，有文案 → 文案（P1.u；文案是哪一种只问 `captionState`，ADR-289）。
 *
 * 不走 `cell()`：空数组也得落到「未查询」。盘上的旧数据里空数组全是 IG 按账号名搜人那条
 * 兜底路径凭空写的，意思是没问过（见 `Creator.recent_posts`、ADR-102）。
 *
 * 没有「无作品」这一态：说得出这句话需要可靠的主页全量证据；主页端点返回窗口
 * 即使测出来是零，也不代表对方没发过帖（ADR-102）。
 */
const bestPost = (c: Creator): string => {
  const posts = c.recent_posts
  if (!posts?.length) return '未查询'
  // 挑播放最高的那条；只用于展示，不写回数据。没查到播放数的排在所有有数字的后面
  // （真实 0 也在它前面）—— 不知道不等于 0（P1）。「没查到」按值认，不按类型认：
  // 供应商原样透传的 null、算坏了的 NaN 都不是一个播放数。同档之间保留原顺序（sort 是稳定的）
  const known = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
  const desc: unknown = [...posts].sort((a, b) => {
    if (!known(a.plays) || !known(b.plays)) {
      return (known(a.plays) ? 0 : 1) - (known(b.plays) ? 0 : 1)
    }
    return b.plays - a.plays
  })[0].desc
  const state = captionState(desc)
  return state.kind === 'text' ? state.text : state.kind === 'not_written' ? '' : '未知'
}

const metricCell = <T>(m: ManualMeasurement<T> | undefined, format: (value: T) => unknown): unknown => {
  if (!m) return '未查询'
  if (m.status === 'unavailable') return `不可用:${m.reason}`
  return format(m.value)
}

const pct = (value: number): string => `${(value * 100).toFixed(2)}%`
/** 账号级样本范围：旧视频窗口与本次端点返回窗口不能在交付表里混成一类。 */
export const sampleScopeText = (a: AccountAssessmentSummary | undefined): string => {
  const sample = a?.sample
  if (!sample) return '未查询'
  if (sample.status === 'unavailable') return `不可用:${need(sample.reason, '样本范围里不可用的原因')}`
  if (a.platform === 'tiktok') return 'TikTok 视频端点返回的近期作品'
  switch (sample.media_scope) {
    case 'provider_returned_first12':
      return '本次端点返回前 12 条作品；播放类仅确认视频，粉丝互动、间隔与活跃取窗口内可用作品'
    case 'legacy_video_filtered_first12':
      return '历史仅视频窗口；不能据此判断账号最近发布或全作品互动'
    case 'unknown':
    case undefined:
      return '旧样本媒体范围未知；作品指标不可用'
  }
}

const riskFlag = (flag: AudienceRiskFlag): string => {
  const name = {
    engagement_rate_followers: '粉丝互动率',
    view_rate: '播粉比',
    following_ratio: '关注/粉丝比',
  }[flag.metric]
  return `${name}${flag.direction === 'low' ? '偏低' : '偏高'}（同行 ${flag.peer_size}）`
}

const quoteCell = (c: Creator): string => {
  const quote = c.account_assessment?.collaboration_quote
  if (!quote) return '未查询'
  if (quote.status === 'unavailable') return `不可用:${quote.reason}`
  const q = quote.value
  return `${q.currency} ${q.amount} / ${q.quantity} ${q.format} (${q.source})`
}

const efficiencyCell = (c: Creator, field: 'implied_ecpm' | 'implied_ecpe'): string => {
  const value = c.account_assessment?.quote_efficiency?.[field]
  if (!value) return '未查询'
  const quote = c.account_assessment?.collaboration_quote
  const reel = field === 'implied_ecpe' && quote?.status === 'measured' &&
    quote.value.format === 'instagram_reel'
  if (value.status === 'unavailable') return `不可用:${value.reason}` +
    (reel && value.sample_size !== undefined ? `（视频互动有效样本 ${value.sample_size} 条）` : '')
  const currency = quote?.status === 'measured' ? quote.value.currency : ''
  const amount = `${currency} ${value.value.toFixed(2)}`.trim()
  return reel ? `${amount}（确认视频互动样本 ${value.sample_size} 条；${value.basis}）` : amount
}

/**
 * 构造一行 CSV。
 *
 * P2：`outreach_draft` **原样输出** —— 不得删除、替换或「补全」草稿里的 {…}。
 * 抹掉占位符，运营就看不到还有待填项，会把半成品直接发出去。
 */
export function toRow(c: Creator): unknown[] {
  const assessment = c.account_assessment
  const metrics = assessment?.metrics
  const risk = metrics?.audience_quality_risk
  return [
    // score 单独留在这一行。原因是当年那条按**行**匹配的纪律 lint 会把它和下面两个
    // 把空串当缺省的表达式判成「score 上有兜底」(实际那两处落在 fit / fit_reason 上)。
    // 闸门 2026-09-18 撤了(ADR-77),这一行照旧分开 —— 分行本来就更好读,
    // 缺席只展示「未查询」，不补数值；已计算评分仍保留 number 类型。
    c.tier, c.score === undefined ? '未查询' : c.score,
    c.fit ?? '', c.fit_reason ?? '', c.platform, c.handle, c.nickname,
    countCell(c, 'followers'), countCell(c, 'post_count'), cell(c.bio), cell(c.email), cell(c.email_verified),
    topGeo(c), cell(assessment?.followers), cell(assessment?.following),
    metricCell(metrics?.engagement_rate_followers, pct),
    metricCell(metrics?.engagement_rate_views, pct),
    metricCell(metrics?.median_views, v => v),
    metricCell(metrics?.median_engagements, v => v),
    metricCell(metrics?.view_rate, pct),
    metricCell(metrics?.following_ratio, pct),
    metricCell(metrics?.reach_consistency, pct),
    metricCell(metrics?.median_post_gap_days, v => v.toFixed(1)),
    metricCell(metrics?.latest_post_at, v => v),
    metricCell(metrics?.days_since_last_post, v => v.toFixed(1)),
    metricCell(metrics?.activity_status, v => v),
    metricCell(risk, v => v.level),
    risk?.status === 'measured' ? risk.value.flags.map(riskFlag).join('；') :
      risk?.status === 'unavailable' ? `不可用:${risk.reason}` : '未查询',
    c.tier_adjustments?.map(a => `${a.from}→${a.to}: ${a.reason}`).join('；') ?? '',
    quoteCell(c), efficiencyCell(c, 'implied_ecpm'), efficiencyCell(c, 'implied_ecpe'),
    assessment?.sample?.observed_at ?? '未查询',
    c.cross_platform ?? false, c.linked_handle ?? '', c.profile_url, c.source_keyword,
    c.source_dimension, bestPost(c), c.outreach_draft ?? '', c.previously_recommended ?? '',
    formatDiscoverySources(c.discovery_sources), sampleScopeText(assessment),
  ]
}

/** U9：只读当前投影；人工空白不补判断，明确 false/unknown 原样保留。 */
export function toReviewRow(c: Creator): unknown[] {
  const row = toRow(c)
  if (c.score === undefined) row[1] = '未查询'
  return [...row, ...REVIEW_FIELDS.map(field => {
    const value = c[field]
    if (value === undefined) return field === 'review_status' ? '未评' : ''
    return field === 'linked_agent_review' || field === 'manual_feedback_accounts'
      ? JSON.stringify(value) : value
  }), draftSubject(c.outreach_draft) ?? '']
}

/** U1：tier 升序，同层 score 降序 */
export function sortForOutput(creators: Creator[]): Creator[] {
  const order = { A: 0, B: 1, C: 2 }
  // 未分层的排末位。写 order[c.tier!] 会在 tier 缺失时得到 NaN 比较器，
  // 而 NaN 是 falsy —— sort 会静默退化成「只按分数排」，且没有任何迹象。
  const rank = (c: Creator) => (c.tier ? order[c.tier] : 3)
  // 「还没算过分」不是「0 分」—— 与上面 tier 缺失同一处理:排本层末位,且与 0 分
  // 分得开。原来是把两边的 score 缺省成零再相减,两者被压成同一个值(P1.b)。
  // 不用哨兵值相减:两个都没分时会得到 NaN,正是上面那段注释警告过的比较器。
  const byScore = (a: Creator, b: Creator): number => {
    if (a.score === undefined && b.score === undefined) return 0
    if (a.score === undefined) return 1
    if (b.score === undefined) return -1
    return b.score - a.score
  }
  /**
   * P1.h：同层同分时，粉丝数分三档 —— **已查到且不是 0 → 未查询 → 确实是 0**。
   *
   * 「未查询」只压得过一个确认为 0 的人，压不过任何一个真查到了数的人：
   * 查到了数的那位有据可依；未查询的那位只是**可能**够，凭一个还没量过的可能
   * 越过量过的人，是拿不知道当成了本钱。而确实是 0 的那位已经量过、就是 0，
   * 「不知道」比他多一分指望，所以在他前面。
   *
   * **只改先后，不改分也不改层** —— 给「不知道」加分等于替他编一个他可能没有的
   * 实力，那会把他推进他不该进的档（需求所有者 2026-09-19 裁决，ADR-92）。
   */
  const followerRank = (c: Creator) =>
    c.followers === undefined ? 1 : c.followers === 0 ? 2 : 0
  const byFollowers = (a: Creator, b: Creator): number =>
    followerRank(a) - followerRank(b)
  return [...creators].sort((a, b) =>
    rank(a) - rank(b) || byScore(a, b) || byFollowers(a, b))
}

/** U9 / P1：先保持旧层级与分数三态，再稳定按有效建议排序；不制造建议。 */
export function sortForReviewOutput(creators: Creator[]): Creator[] {
  const priority = { '优先联系': 0, '备选': 1, '待核实': 2, '暂不采用': 3 }
  const rank = (c: Creator) => c.effective_priority === undefined ? 2 : priority[c.effective_priority]
  return sortForOutput(creators).sort((a, b) => rank(a) - rank(b))
}

const TIER_LABEL = { A: 'A级 直接发信', B: 'B级 先互动', C: 'C级 观察池' } as const

/**
 * U5：按分层切成多个 sheet。
 *
 * **空分层也建 sheet**，名称里标出 `(0)` —— 「这一层一个人都没有」本身是信息。
 * 隐藏掉会让运营以为是数据漏了，而不是这一层真的没人。
 */
export function buildSheets(creators: Creator[], options: ReviewOutputOptions = {}): Array<{ name: string; headers: string[]; rows: unknown[][] }> {
  const sorted = sortForOutput(creators)
  const out: Array<{ name: string; headers: string[]; rows: unknown[][] }> = []
  for (const t of ['A', 'B', 'C'] as const) {
    const rows = sorted.filter(c => c.tier === t)
    if (options.mode === 'review') {
      out.push({ name: `${TIER_LABEL[t]} (${rows.length})`, headers: [...REVIEW_HEADERS],
        rows: sortForReviewOutput(rows).map(toReviewRow) })
    } else {
      out.push({ name: `${TIER_LABEL[t]} (${rows.length})`, headers: [...HEADERS], rows: rows.map(toRow) })
    }
  }
  return out
}

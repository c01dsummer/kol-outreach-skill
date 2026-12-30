import type { ProductCheck } from './product-check.js'
import type { ManualFeedbackRow, ManualLevel, ManualVerdict } from './manual-feedback.js'
import type { ProgressTable } from './progress-format.js'

/** S4：只做出海平台。抖音/小红书/快手不在范围内 —— 账号体系与合规完全不同。 */
/**
 * 支持的平台。**运行时列表与类型从同一处派生** —— 手写两份迟早会分叉，
 * 而分叉的后果是校验放行一个查询侧永远匹配不到的值（ADR-25）。
 */
export const PLATFORMS = ['tiktok', 'instagram'] as const
export type Platform = typeof PLATFORMS[number]

/**
 * 一个必填的文字字段能不能用：**是字符串，而且去掉首尾空白之后还剩东西**。
 *
 * 判据来自读取侧 —— 记忆里一条产品名为空白的推荐记录，永远匹配不上任何产品，
 * 等于这条去重记录不存在。所以读进来、写出去，问的必须是同一个函数。
 *
 * 曾经各写各的：结构校验里两份、写回前一份 —— 判据本身没错，
 * 错在它得靠人记得在每条新路径上抄一遍（ADR-46 追记二）。
 */
export const textProblem = (v: unknown): string | undefined =>
  typeof v !== 'string' ? `不是字符串（${typeof v}）`
    : !v.trim() ? '是空的'
      : undefined

/**
 * 创作者的身份键 —— **D1 说的「同一个人」就是这个函数说了算。**
 *
 * 放在这里而不是某个用它的模块里，是因为**去重、记忆查询两侧必须是同一个规则**，
 * 而各写一份表达式时「一致」只是巧合：`collect` 原先只小写 handle、
 * `memory` 两个都小写，今天平台名恒为小写所以看不出来，改天就不是了（ADR-22 追记）。
 * 这个仓库为「同一段逻辑有几份副本」栽过不止一次（ADR-46）。
 */
export const creatorKey = (c: { platform: string; handle: string }): string =>
  `${c.platform.toLowerCase()}:${c.handle.toLowerCase()}`

/**
 * 跨任务记忆这一次的可用状态。**四档，不是两档**（D4）：
 *
 * - `ok`                 —— 读到了
 * - `absent`             —— 文件不存在。第一次跑，记忆里**确实**没有人
 * - `unreadable_ignored` —— 读不出来，但用户显式 `--ignore-memory` 要求继续
 * - `unknown`            —— **无从确认**。两个来源：ADR-15 之前产出的任务目录，
 *                           以及名单与状态尚未一起落成的目录（ADR-41）
 *
 * 中间两档在旧实现里是同一个值（都退化成空记忆），而它们的含义相反：前者是
 * 「查过，是空的」，后者是「没查到」。压成一个值之后，交付物上的
 * filtered_contacted 为 0 同时代表这两件事，而用户两个都看得到（ADR-15）。
 *
 * `unknown` 是第四档，由 ADR-18 补上：旧任务目录没有这个字段，而**当时记忆
 * 读不出来正是会被静默当成空记忆的** —— 所以「字段缺失」不能读成「去重跑过了」，
 * 它就是字面意思上的不知道。把它并进 `ok` 等于替一批无从确认的名单打包票。
 */
export const MEMORY_STATUSES = ['ok', 'absent', 'unreadable_ignored', 'unknown'] as const
export type MemoryStatus = typeof MEMORY_STATUSES[number]

/**
 * 认不出的一律读作 `unknown`。
 *
 * `task.json` 是 `JSON.parse` 出来的，类型在运行时一个值都不拦：`null`、拼错的字符串、
 * 新版本写下的新取值，都会被原样抄进交付物。而报告只对 `unreadable_ignored`
 * 与 `unknown` 两个**精确字符串**发警告 —— 于是一个认不出的值会**压掉警告**，
 * 把一份没验证过的名单当成正常的交出去（ADR-47）。
 *
 * 白名单，不是黑名单：黑名单要求我列全「坏的取值」，而坏的取值是列不全的。
 */
export const asMemoryStatus = (v: unknown): MemoryStatus =>
  (MEMORY_STATUSES as readonly unknown[]).includes(v) ? v as MemoryStatus : 'unknown'
/**
 * F2：关键词的四个维度。竞品词权重最高（评分见 score.ts）。
 * **运行时列表与类型从同一处派生**，理由同 `PLATFORMS`：任务列表校验（D16.d）问的就是这一份。
 */
export const DIMENSIONS = ['category', 'scene', 'competitor', 'audience'] as const
export type Dimension = typeof DIMENSIONS[number]
export type Tier = 'A' | 'B' | 'C'
export type Fit = '✅' | '⚠️' | '❌'
export type ReviewStatus = '未评' | '已评' | '待重评'
export const ELIGIBILITIES = ['合格', '不合格', '待核实'] as const
export type Eligibility = typeof ELIGIBILITIES[number]
export const ADOPTION_PRIORITIES = ['优先联系', '备选', '待核实', '暂不采用'] as const
export type AdoptionPriority = typeof ADOPTION_PRIORITIES[number]

/** D20：任务原样保存的项目校准输入；来源性质不等同于产品事实验证。 */
export interface BrandCalibration {
  version: string
  target_creator_types: string[]
  tone_aesthetic: string[]
  natural_scenarios: string[]
  negative_signals: string[]
  sources: Array<{
    source: string
    kind: 'brand_preference' | 'verified_product_fact'
    detail: string
  }>
}

export type DiscoveryEndpoint =
  | '/api/v1/tiktok/app/v3/fetch_video_search_result'
  | '/api/v1/instagram/v2/search_reels'
  | '/api/v1/instagram/v2/search_users'
  /** 话题页：只有 `ig_route: "hashtag"` 的 IG 任务会请求它（D15.k，ADR-112）。 */
  | '/api/v1/instagram/v2/fetch_hashtag_posts'

/** D15：实际返回该账号的搜索快照，不是完整历史或作品来源。 */
export interface DiscoverySource {
  platform: Platform
  handle: string
  keyword: string
  dimension: Dimension
  endpoint: DiscoveryEndpoint
}

export interface RecentPost {
  /** D11：平台:原始作品 id；来源未给可用标识时缺失，不用用户或文案 id 代替。 */
  id?: string
  /**
   * 文案（P1.t，ADR-289）：缺席 = 来源没给文案（没取到）；`null` = 来源给了空文案（这条没写）；
   * 非空字符串 = 文案。空字符串只会出现在旧版本写的（或手改过的）名单里，那时没取到和没写都存成空串，读的时候当成分不清。
   */
  desc?: string | null
  plays?: number
  likes?: number
  comments?: number
  shares?: number
  published_at?: string
  is_pinned?: boolean
}

/** D8：所有会进入决策的派生指标都保留来源与测量状态。 */
export interface MetricSource {
  kind: 'public_api' | 'manual' | 'third_party'
  provider: string
  endpoint?: string
}

export type MetricUnavailableReason =
  | 'private_account'
  | 'insufficient_posts'
  | 'missing_post_dates'
  | 'invalid_post_date'
  | 'missing_followers'
  | 'missing_following'
  | 'zero_denominator'
  | 'insufficient_peer_group'
  | 'insufficient_comparable_metrics'
  | 'unsupported_content'
  | 'account_unavailable'
  | 'unknown_sample_scope'
  | 'legacy_video_only_sample'

/**
 * 三态里的两态：已测或不可用（未查询是整格缺席）。`@discriminator status` 让生成的格式说明按 status 分支，
 * 报错只说那一支缺了什么（生成的格式说明在 `scripts/lib/enrichment-schema.ts`，ADR-232）。
 * @discriminator status
 */
export type Measurement<T> =
  | {
      status: 'measured'
      value: T
      source: MetricSource
      observed_at: string
      sample_size: number
      basis: string
    }
  | {
      status: 'unavailable'
      reason: MetricUnavailableReason
      source: MetricSource
      observed_at: string
      sample_size?: number
    }

/**
 * 手写那几格的三态包装：合作报价（D9），以及 render 从报价算出的隐含效率（不可用时沿用报价的原因）。
 * 与指标那份只差在不可用时的原因：报价是用户或 Agent 手写的，文档教的是「报价查不到就写成不可用并写明原因」，
 * 原因是一句话（例如「创作者未回复报价」），不限于指标那几个词；但不能是空的（ADR-232）。
 * @discriminator status
 */
export type ManualMeasurement<T> =
  | {
      status: 'measured'
      value: T
      source: MetricSource
      observed_at: string
      sample_size: number
      basis: string
    }
  | {
      status: 'unavailable'
      /** @minLength 1 */
      reason: string
      source: MetricSource
      observed_at: string
      sample_size?: number
    }

/** 增强结果里存的合作报价 */
export type QuoteMeasurement = ManualMeasurement<CollaborationQuote>

/** 主页样本实际保存的媒体范围；unknown 不代表确认图文或确认视频。 */
export type ProfileSampleScope =
  | 'provider_returned_first12'
  | 'legacy_video_filtered_first12'
  | 'unknown'

/** @discriminator status */
export type PublicPostMeasurement<T> = Measurement<T> & {
  media_scope?: ProfileSampleScope
}

/**
 * 增强结果里存的主页作品样本。单起名字是为了生成的格式说明里定义名稳定：
 * 泛型参数直接写成数组时，生成器给的定义名里带源码位置，类型文件挪一行就变。
 */
export type ProfileSample = PublicPostMeasurement<NormalizedPublicPosts>
export type NormalizedPublicPosts = NormalizedPublicPost[]

/** D8：关键词搜索命中的帖子有选择偏差，公开指标使用单独抓取的主页近期样本。 */
export interface NormalizedPublicPost {
  id: string
  /** 仅肯定的视频证据为 true；false 只表示未见到肯定信号。 */
  video_confirmed?: boolean
  views?: number
  likes?: number
  comments?: number
  shares?: number
  published_at?: string
  is_pinned?: boolean
}

export type AudienceRiskLevel = 'low' | 'medium' | 'high'
export type AudienceRiskMetric = 'engagement_rate_followers' | 'view_rate' | 'following_ratio'
export type ActivityStatus = 'active' | 'cooling' | 'dormant'

export interface AudienceRiskFlag {
  metric: AudienceRiskMetric
  direction: 'low' | 'high'
  value: number
  threshold: number
  peer_size: number
}

export interface AudienceRiskAssessment {
  level: AudienceRiskLevel
  flags: AudienceRiskFlag[]
  peer_size: number
}

export interface PublicMetrics {
  median_views: Measurement<number>
  median_engagements: Measurement<number>
  engagement_rate_followers: Measurement<number>
  engagement_rate_views: Measurement<number>
  view_rate: Measurement<number>
  following_ratio: Measurement<number>
  reach_consistency: Measurement<number>
  median_post_gap_days: Measurement<number>
  /*
   * 下面三格是后加的活跃度。最早一版 enrich（还没有活跃度）写的增强结果里没有这三格，读入时照样认（D21.w 不误拒老文件）：
   * 有样本的账号读入后按样本重算、补上这三格；没有样本的账号下次 enrich 会重查。所以这三格写成可有可无。
   */
  latest_post_at?: Measurement<string>
  days_since_last_post?: Measurement<number>
  activity_status?: Measurement<ActivityStatus>
  audience_quality_risk: Measurement<AudienceRiskAssessment>
}

/** D9：报价必须带交付口径；混合套餐不得硬算成单条效率。 */
export interface CollaborationQuote {
  amount: number
  currency: string
  platform: Platform
  format: 'tiktok_video' | 'instagram_reel' | 'instagram_post' | 'mixed_bundle'
  quantity: number
  source: 'creator_quote' | 'public_rate_card'
  observed_at: string
}

export interface QuoteEfficiency {
  implied_ecpm?: ManualMeasurement<number>
  implied_ecpe?: ManualMeasurement<number>
}

export interface AccountAssessment {
  platform: Platform
  handle: string
  followers?: number
  following?: number
  sample?: ProfileSample
  metrics?: PublicMetrics
  collaboration_quote?: QuoteMeasurement
}

export interface AccountAssessmentSummary {
  platform: Platform
  handle: string
  followers?: number
  following?: number
  sample?: PublicPostMeasurement<number>
  metrics?: PublicMetrics
  collaboration_quote?: QuoteMeasurement
  quote_efficiency?: QuoteEfficiency
}

export interface EnrichmentState {
  version: 1
  updated_at: string
  accounts: Record<string, AccountAssessment>
}

export interface TierAdjustment {
  kind: 'audience_geo' | 'audience_quality_risk'
  from: Tier
  to: Tier
  reason: string
}

export interface Creator {
  platform: Platform
  handle: string
  user_id?: string
  nickname: string
  /**
   * P1：这些字段可能是 undefined —— 那表示**没查到**，不是「值为 0/空」。
   * 不许用 ?? 0 / ?? '' 兜底：记成 0 会让人被粉丝下限过滤掉，
   * 记成 '' 会让「没取到 bio」被当成「bio 里没有邮箱」。
   */
  followers?: number
  following?: number
  post_count?: number
  /**
   * P1.m：供应商给了、却不是有限非负整数的那几项（「已查询但未取得有效值」）。列在这里的项本身缺席，
   * 打分与粉丝数闸门照未查询处理，交付物显示 `未知` 而不是 `未查询`。没有这种项时整个字段缺席。
   */
  invalid_from_provider?: Array<'followers' | 'post_count'>
  /**
   * **三态，和 `email` 同一个模型**（P1.a）：`undefined` 是没查过，`null` 是
   * 查过、对方没写简介，字符串是查过且写了。
   *
   * 搜索结果那一侧只给得出「没查过」那一态（`signature` 常常压根不在返回里），
   * 所以那边写 `undefined` 是对的；**profile 补全那一侧不一样** —— 请求已经
   * 发出去、人也查回来了，`signature`／`biography` 是空只说明对方没写。
   * 记成 `undefined` 有两笔账：这个人每次续跑都会被当成「还没查过」再查一遍
   * （`needsProfile`），而 `email` 会跟着记成「未查询」，下游读成「我们没看过
   * 他的简介」—— 而我们看过了。
   */
  bio?: string | null
  bio_links: string[]
  verified: boolean
  /** IG 私密账号 —— 建联方式受限，值得在名单里标出来 */
  is_private?: boolean
  avatar?: string
  profile_url: string

  source_keyword: string
  source_dimension: Dimension
  /**
   * U3.b：这个人是被**哪几个任务**搜到的（`task.json` 里的下标）。creator 与 task
   * 多对多，而 `source_keyword` 只记第一个搜到他的词（去重先到先得）—— 拿它归人时，
   * 后面那些词会被报成「找到 N 条、一个都没入围」（ADR-94 第十六节甲）。
   *
   * ⚠️ `source_keyword` 保留不动（CSV 的一列、记忆里的字段），这里只补一份归因用的。
   * 可选：本条之前采的人没有它，那种目录的关键词表本来就判无从确认。
   */
  source_tasks?: number[]
  /** D15：只含已观察来源；缺席或空数组均为来源未知，不由配置倒推。 */
  discovery_sources?: DiscoverySource[]

  /**
   * **搜索命中的**那几条作品（不是主页样本 —— 那在 `account_assessment.sample`，D8）。
   *
   * `undefined` 是**没问过**：IG 按账号名搜人的那条兜底路径，响应里根本没有作品。
   * 有值时恒非空 —— 两条搜索路径都是先见到一条作品才建人记录。
   *
   * ⚠️ **空数组在今天的代码里没有生产者。** 盘上的旧 `creators.raw.json`／`creators.json`
   * 里还躺着一批，全是上面那条兜底路径以前凭空写的，**意思是没问过，不是没作品**。
   * 所以读它的地方一律把空数组和 `undefined` 当成同一态（P1.e、ADR-102）。
   *
   * 「他确实没作品」今天说不出来：主页端点只交回有限窗口，没返回作品也不能证明
   * 账号没有作品；旧 IG 缓存还可能只保存筛过的视频（ADR-102）。
   */
  recent_posts?: RecentPost[]

  // 采集后填充
  /** bio 里的全部邮箱，按出现先后用 ', ' 连成一个值（D7.d）；三态见 P1.a */
  email?: string | null
  /**
   * **邮箱有效性验证的结果**（ADR-149）：`undefined` 是没验证过（含没有地址可验），
   * `true` 是验证过、通过，`false` 是验证过、没通过。
   * 「查过，没有邮箱」不是这个字段 —— bio 里没有是 `email: null`（P1.a）。
   *
   * ⚠️ **照这个意思写，布尔这个形状装不下。** 一个 `email` 里可以有几个地址（D7.d），
   * 一个布尔说不清验的是哪一个：第一条要给它写值的改动开工之前，先按 ADR-149
   * 换成三态 `Measurement`（`kind='third_party'`）。`capabilities.email_verification`
   * 的分母今天是全部人数，没有地址的人记作 `unqueried` —— 那是这个形状的限制，
   * 不是判断（ADR-149 第三节第 2 小节第 5 条），换形状时一并改。
   *
   * 今天的代码不给它产值；盘上名单带着的原样带过去，交付表那一列照印。名单带着它
   * 不等于这次交付配了验证层：`enriched` 不看它，邮箱验证的 measured 也不数它（ADR-150）。
   */
  email_verified?: boolean
  audience_geo?: Record<string, number>
  /** @deprecated 没有可信供应商，保留只为兼容旧任务；分层逻辑明确忽略它。 */
  fake_follower_score?: number

  // 跨平台同人
  cross_platform?: boolean
  linked_handle?: string
  /** 被合并进另一条记录时填其 key，该条不进名单 */
  merged_into?: string

  // Agent 在 Phase 04 填充
  score?: number
  fit?: Fit
  fit_reason?: string
  tier?: Tier
  outreach_draft?: string
  /** P2：由正本投影；草稿里每一句依据的出处：博主资料、已证实的产品事实或发件人自己的话（ADR-210、ADR-215）。 */
  draft_sources?: Array<{ draft: string; from: 'bio' | 'post' | 'nickname' | 'product' | 'self'; quote?: string; purpose?: 'schedule' | 'contact' }>
  /** P2：由正本投影；Agent 对照已证实的产品事实逐句核草稿，找不到依据的产品说法（ADR-290）。 */
  product_check?: ProductCheck
  /** D21：由任务级 Agent 正本投影；不是采集原件字段。 */
  eligibility?: Eligibility
  adoption_priority?: AdoptionPriority
  observed_content?: string
  work_evidence?: string
  natural_integration?: string
  mismatch_risk?: string
  brand_calibration_version?: string
  review_status?: ReviewStatus
  linked_agent_review?: {
    account_key: string
    eligibility?: Eligibility
    adoption_priority?: AdoptionPriority
    review_status: ReviewStatus
    observed_content?: string
    work_evidence?: string
    natural_integration?: string
    mismatch_risk?: string
    fit?: Fit
    fit_reason?: string
  }

  /** D25：人工与有效展示由人工投影拥有，不能写回 Agent 正本或采集原件。 */
  manual_eligible?: ManualVerdict
  manual_adopted?: ManualVerdict
  manual_content_fit?: ManualLevel
  manual_engagement?: ManualLevel
  manual_comment_authenticity?: ManualLevel
  manual_reject_reason?: string
  manual_note?: string
  manual_reviewed?: boolean
  manual_round_id?: string
  manual_feedback_accounts?: ManualFeedbackRow[]
  effective_priority?: AdoptionPriority
  effective_priority_account_key?: string

  // render 从 enrichment.json 关联的公开指标摘要；原始样本仍只存 enrichment.json
  account_assessment?: AccountAssessmentSummary
  linked_account_assessment?: AccountAssessmentSummary
  tier_adjustments?: TierAdjustment[]

  // 记忆命中
  previously_recommended?: string
}

/** 一个待执行的搜索任务：关键词 × 平台 */
export interface SearchTask {
  keyword: string
  dimension: Dimension
  platform: Platform
  /** 配置元数据；当前 TikHub 不据此切换端点，不证明实际发现路径。 */
  as_hashtag?: boolean
  /**
   * IG 发现路线（D15.j、D15.k，ADR-112）：只由运营在任务配置里显式写 `"hashtag"` 开启话题搜索；
   * 缺席时走 Reels。只认这一个取值、只能写在 Instagram 任务上 —— 校验见 `igRouteProblems`。
   */
  ig_route?: 'hashtag'
}

export interface TaskState {
  product: string
  market: string          // ISO 3166-1 alpha-2，如 US
  target_count: number
  brand_calibration?: BrandCalibration
  /** D30：可选的发件人姓名，给 Agent 写开发信署名用；collect 原样存、原样留，缺席不补，脚本不拿它填任何输出。 */
  sender_name?: string
  /** D13：旧输入可能缺失或不可解释；须经费用边界核验，不能直接计算。 */
  budget_usd?: unknown
  cost_ledger?: unknown

  tasks: SearchTask[]
  /** 已完成（耗尽或已达标收尾）的 task 索引 */
  done: number[]

  /**
   * D6.ac、D19.o–r：下面四张进度表是哪一版记法。`2` ＝ 每个任务每张表都有一格，还没有记录的写 `"none_yet"`；
   * 缺席 ＝ 这个字段加进来之前建的目录，照旧记法读（键在不在），collect 续跑也不给它补（ADR-283）。
   * 两种记法怎么写、怎么读只在 `lib/progress-format.ts`。
   */
  progress_version?: 2

  /**
   * D6：每个 task 下一页的 offset。
   * 只记 done 不够 —— 预算在某个关键词跑到一半时用尽，续跑必须从那一页接上，
   * 否则会把已经付过费的几页重新抓一遍。
   *
   * **它同时是「这个任务抓过第一页没有」的记录（F9）**，所以三态都有意义：
   * 整张表缺失 = 无从确认（F9 落地之前的旧任务目录）；
   * 这一格写着 `"none_yet"`（旧记法里是没有这个键）= 这个任务一页都没抓过；
   * 有数（含 0）= 抓过，0 是「抓了但一条没返回」。
   * **可选不是手滑** —— 旧目录里真的没有这张表，而把「没有表」读成「都没查过」
   * 会把已经付过费的词重抓一遍。
   *
   * ⚠️ **它只回答「下一页从哪儿接」**。一度拿它兼职回答「查过没有」与「查到几条」，
   * 独立复核推翻了那个设计（ADR-94 第十五节甲，含两处实测反例）。那两件事各有自己的表
   * （`answered` 与 `found`）。
   */
  offsets?: ProgressTable<number>

  /**
   * D6.s：这个任务的搜索净次数（HTTP 200 与未取得状态的尝试）。
   * 「从未发出过搜索请求」只能由它回答 —— `offsets` 答不了，那一格只在 `search()`
   * 正常返回之后才写成数，而钱在那之前就扣了。
   *
   * ⚠️ **非 200 不计入**：费用账撤销本次预留，续跑会重试它 ——
   * 读作「还没问过」既如实也可行动。这是取舍，不是 bug。
   *
   * ⚠️ **整张表缺失＝无从确认**，而且它**只在任务目录新建时建**（D6.j）。缺表的是
   * 上一版留下的目录 —— 那种目录此后也不长出这两张表，一直说「无从确认」。
   * 凭空建一张空表就是把「无从确认」抹成「一个都没问过」，不可逆。
   */
  answered?: ProgressTable<number>

  /**
   * D6.l：这个任务累计拿回来多少**条**（供应商返回的条目，不是人数）。
   *
   * **值可以是 `null` ＝「这个数注定不全」**：付了钱、却在记下条数之前抛了（供应商换了
   * 响应结构、兜底撞上预算），那一次的条数永远补不回来。不记 `null` 的话，下一页成功时
   * 它会从 0 重新数起，凑出一个偏小、却和真测量值印在同一列的数 —— 读的人拿它当分母。
   * **所以一旦不全就永远是 `null`。**
   *
   * 三态与建表时机同 `answered`。
   */
  found?: ProgressTable<number | null>

  /**
   * D6.h：这个任务**累计真的拿回了几页** —— 跨运行累加，页数上限据它判。
   *
   * 与旁边那两张表都答不了同一个问题：`answered` 记的是**发出过几次付费请求**，
   * Instagram 兜底一页要发两次（D6.k），拿它当页数会把 IG 的配额腰斩；`found` 记的是
   * **条数**，而每页多少条本来就不固定。所以这个数只能单独记。
   *
   * **只在真的拿回了一页时 +1**（与 `offsets` 同一处落笔、同一份证据：请求正常返回）。
   * 付了钱却没拿回页的那几次由 `answered` 记、不占页数配额 —— 记进去的话，一个供应商
   * 换了响应结构的词会被「重试次数」耗光配额，而它一个人都没采到。
   *
   * ⚠️ 值**不需要** `null` 那一态（`found` 需要，因为它要被印进关键词表当测量值给人看）。
   * 这个数一个字都不进交付物，它只喂一道闸，少记一页的后果是**多给一页** ——
   * 方向已知、有界，不会伪装成测量值。
   *
   * ⚠️ **整张表缺失＝无从确认**，建表时机与缺表读法在 D6.m，判定只此一份：
   * `pagesFetched`（`lib/pipeline.ts`）。
   */
  pages?: ProgressTable<number>

  /** D13：费用账终态净次数；旧输入未知，不把缺席补成零。 */
  requests?: unknown

  /**
   * 这一批名单有没有做过「已联系 / 已推荐」去重（ADR-15）。
   *
   * `collect` 写，`render` 读了在交付物上声明。**字段缺失读作 `unknown`，
   * 不读作 `ok`** —— 缺失只可能来自 ADR-15 之前的 collect，而那一版遇到读不出来
   * 的记忆会静默当成空记忆，所以「过滤这一步跑过」并不等于「过滤真的生效了」。
   * 最初写成按 `ok` 处理，是把一个查不到的事实当成了肯定答案（ADR-18）。
   */
  memory_status?: MemoryStatus

  created_at: string
  updated_at: string
}

/**
 * 一页搜索结果。
 *
 * 必须带回 `raw_count` 和 `has_more` —— 调用方不能假设每页固定 20 条：
 * 按固定步长递增 offset，遇到返回不足的一页就会**跳过数据**。
 */
export interface SearchPage {
  creators: Partial<Creator>[]
  /** API 本页实际返回的条数（去重前），offset 按它递增 */
  raw_count: number
  /** API 自己说还有没有下一页。比「本页新增 0 人」准，也省一次请求 */
  has_more: boolean
  /**
   * IG 续页令牌：Reels 响应里与 `data.data` 同级的 `data.pagination_token`，是字符串就原样交回。
   * 缺席 = 这次响应没给。与 `offsets`（分页游标）不是一回事；能不能拿它再翻不在这里判（ADR-111）。
   */
  next_token?: string
}

/**
 * 「每一项都填了」的写法，要做到的是：可选的变成必填、可以是 null 的不许是 null、数组至少一个元素，一层层往里都这样（核着的只有下面说的那几种）。
 * 数组只要求第一个元素每一项都填了，后面的照原类型写，好放缺值、未知那几种状态。
 * 只给测试夹具用（U12 那份夹具按它写，ADR-293）：类型里新加一项、报告读了它，夹具不补上编译器就不让过 ——
 * 不靠人记得补。可以是几种形状之一的（比如测到了／不可用），夹具只需写其中一种。
 * 保证的只有 u12-report-escape 里那条断言拿编译器实跑核着的那几种；别的写法、别的形状不保证（ADR-293「拦不住的」）。
 */
export type Complete<T> =
  T extends readonly (infer E)[] ? [Complete<E>, ...E[]]
  : T extends object ? { [K in keyof T]-?: Complete<NonNullable<T[K]>> }
  : T

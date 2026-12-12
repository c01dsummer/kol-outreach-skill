#!/usr/bin/env tsx
/**
 * Phase 06 —— 交付
 *
 * 从任务级 Agent 正本及人工表重建 creators.json 的当前投影，
 * 算分、分层、写评审 CSV/XLSX/HTML + meta.json 与存邮箱用的逐封清单，并写回跨任务记忆。
 *
 * 用法: tsx scripts/render.ts --dir output/anker-powerbank-202608251430
 *
 * 退出码（ADR-193，与 collect、enrich、probe 共用一套数）：
 *   0  成功；2  输入问题；7  跨任务记忆读不出来（没加 --ignore-memory）
 *   6  名单、交付物或评审正本保存失败（不得声称已交付）；1  其余意外异常
 * 记忆写回失败不中断交付：照常退 0，meta 的 memory_written／memory_write_error 写明（ADR-15、ADR-20）。
 */
import { writeFileAtomic } from './lib/atomic.js'
import { join } from 'node:path'
import { ReviewInputError } from './lib/review.js'
import { taskFile, taskId, loadTask, loadReviewCreatorInputs, loadEnrichment, persistListAndStatus } from './lib/task.js'
import { taskListProblems } from './lib/search-tasks.js'
import { brandCalibrationProblems, calibrationVersionProblems } from './lib/brand-calibration.js'
import { linkCrossPlatform, mergeCrossPlatform } from './lib/identity.js'
import { canonicalReviewLinks, rankCreators, keywordRows, reviewRelations, taskPlatforms, tierCounts } from './lib/pipeline.js'
import { prepareTaskReviews, type TaskReviews } from './lib/task-reviews.js'
import { feedbackSummary } from './lib/manual-feedback-summary.js'
import { filterByMemory, MemoryUnreadable, recordRecommendations } from './lib/memory.js'
import { writeCsv } from './lib/csv.js'
import { REVIEW_HEADERS, toReviewRow, sortForReviewOutput, buildSheets } from './lib/rows.js'
import { writeXlsx, type Sheet } from './lib/xlsx.js'
import { mailboxDrafts } from './lib/mailbox-drafts.js'
import { enrichedFlag, renderHtml } from './lib/report.js'
import { MissingValueError } from './lib/safe-html.js'
import { verifiedFacts } from './lib/draft-claims.js'
import { readLessonsSeen } from './lib/lessons.js'
import { accountKey, attachAssessments, currentEnrichmentView } from './lib/assessment.js'
import { costView } from './lib/budget.js'
import { sourceDuplicateKeys, sourceDuplicates, sourceNumberToken, stringifyCostJson } from './lib/cost-json.js'
import { duplicateKeyProblems } from './lib/duplicate-keys.js'
import { resumeProgressProblems } from './lib/resume-progress.js'
import { asMemoryStatus } from './lib/types.js'
import type { Creator, ManualMeasurement, TaskState } from './lib/types.js'
import { EXIT } from './lib/exit-codes.js'
import { lockMemory, lockTaskDir } from './lib/write-lease.js'

/** 名单与交付物写不进去：原样打出错误，以保存失败（6）退出，不往下写别的（ADR-193） */
const saveFailed = (e: unknown): never => { console.error(e); process.exit(EXIT.save) }

const i = process.argv.indexOf('--dir')
const dir = i >= 0 ? process.argv[i + 1] : undefined
if (!dir) { console.error('用法: tsx scripts/render.ts --dir <output/xxx>'); process.exit(2) }
const ignoreMemory = process.argv.includes('--ignore-memory')
// 先拿任务目录的锁再读：别的命令正写着就排队等它写完，读到的是它写完的那一份（ADR-264）
// D16.n–q：只把任务读取错误当作输入错误；校验先于名单、交付物和记忆写入。
const unreadable: (e: unknown) => never = e => {
  console.error(`${taskFile(dir)} 无法读入任务：${e instanceof Error ? e.message : String(e)}`)
  process.exit(2)
}
lockTaskDir('render', dir, { missing: unreadable })
let state: TaskState
try { state = loadTask(dir) }
catch (e) { unreadable(e) }
const badTasks = taskListProblems(state.tasks)
// D27.b：写重复的键先写出，在读名单与任何写入之前；任务列表有效时进度那一道照判，D19.k 那几处与坏进度在那里一起报
const badDuplicates = duplicateKeyProblems(sourceDuplicates(state), true)
if (badDuplicates.length) console.error(`${taskFile(dir)} 里写重复的键：\n  ${badDuplicates.join('\n  ')}`)
const badCalibration = brandCalibrationProblems(state)
badCalibration.push(...calibrationVersionProblems(state))
if (badCalibration.length) {
  console.error(`${taskFile(dir)} 里的品牌输入不合规：\n  ${badCalibration.join('\n  ')}`)
}
if (badTasks.length) {
  console.error(`${taskFile(dir)} 里的任务配置不合规：\n  ${badTasks.join('\n  ')}`)
  process.exit(2)
}
// D19.h–i：进度只在任务列表有效后才能按索引解释。按原文判，坏断点在任何写入前拒绝 ——
// 放过去的话，溢出的 found 会在报告里印成 Infinity、在 meta.json 里写成 null（ADR-139）。
const badProgress = resumeProgressProblems(state, state.tasks.length,
  (holder, key) => sourceNumberToken(state, holder, key), sourceDuplicateKeys(state))
if (badProgress.length) {
  console.error(`${taskFile(dir)} 里的搜索进度不合规：\n  ${badProgress.join('\n  ')}`)
}
if (badCalibration.length || badProgress.length) process.exit(2)
if (badDuplicates.length) process.exit(2)
let creators: Creator[]
let reviews: TaskReviews
let relations: Creator[]
let storedEnrichment: ReturnType<typeof loadEnrichment>
try {
  // D21.v：增强结果里手改坏的活跃状态、风险等级与名单的坏记录同一步拒收、一起报，都在写任何文件之前
  const problems: string[] = []
  const collect = <T>(read: () => T): T | undefined => {
    try { return read() } catch (e) { if (!(e instanceof ReviewInputError)) throw e; problems.push(...e.problems) }
  }
  const read = collect(() => loadReviewCreatorInputs(dir))
  storedEnrichment = collect(() => loadEnrichment(dir))
  if (problems.length || !read) throw new ReviewInputError(problems)
  const inputs = read
  relations = reviewRelations(inputs.previous, inputs.raw)
  reviews = prepareTaskReviews(dir, state, inputs.previous, new Date().toISOString(), relations)
  // 同人识别和当前判断均从独立克隆重建，原件只用作完整关系证据。
  creators = canonicalReviewLinks(structuredClone(inputs.previous))
  linkCrossPlatform(creators)
  creators = reviews.project(mergeCrossPlatform(creators), relations, state.brand_calibration?.version)
} catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(2) }

// The last delivery may predate a manual contacted/blocked edit. Recheck both
// account identities before changing any task output or recommendation memory.
const unsieved = creators
const sieve = () => {
  try {
    return filterByMemory(unsieved, state.product, taskId(dir), { ignoreUnreadable: ignoreMemory, knownRelations: relations })
  } catch (e) {
    if (e instanceof MemoryUnreadable) {
      console.error(`${e.message}\n修复记忆后重跑；只有明确接受不去重风险时才加 --ignore-memory。`)
      process.exit(EXIT.memory)
    }
    throw e
  }
}
let current = sieve()
// 记忆读得出才拿它的锁（在任务目录之后拿，先后固定，ADR-264）：别的任务的 render 正写着记忆就在这里排队等，
// 拿到以后照锁里读到的那一份再筛一遍 —— 排队时别人刚记下的「已联系」「已推荐」也筛得掉；交付物一件还没写。
// 首次就读不出来时不写回，也就不拿锁、不在记忆目录里写任何东西（D4.s、D4.t）；拿不到锁只算「没写回」，原因照样带进交付物（D4.n）
let memoryLock: ReturnType<typeof lockMemory> | undefined
if (current.unreadable_detail === undefined) { memoryLock = lockMemory('render'); current = sieve() }
creators = current.kept
const memoryStatus = current.memory_status
const firstUnreadable = current.unreadable_detail
// 首次读得出时不带第四参 —— 第四参只有「带着首次那一句」一种形状。
const options = firstUnreadable === undefined ? undefined : { prior_unreadable: firstUnreadable }
// 读得出（options 缺席）时上面已经拿了记忆的锁
const memoryPass = options !== undefined ? { unavailable: options.prior_unreadable } : memoryLock!

const accountKeysFor = (list: Creator[]): Set<string> => {
  const keys = new Set<string>()
  for (const c of list) {
    keys.add(accountKey(c.platform, c.handle))
    if (!c.linked_handle) continue
    const split = c.linked_handle.indexOf(':')
    const platform = c.linked_handle.slice(0, split)
    const handle = c.linked_handle.slice(split + 1)
    if ((platform === 'tiktok' || platform === 'instagram') && handle) {
      keys.add(accountKey(platform, handle))
    }
  }
  return keys
}

// D8/U7：直接导出也先在内存重核旧样本；不改 enrichment.json、不发请求。
const riskPeers = accountKeysFor(creators.filter(c => c.fit === '✅' || c.fit === '⚠️'))
const enrichment = currentEnrichmentView(storedEnrichment, riskPeers)
attachAssessments(creators, enrichment)

// 算分 → 分层 → 受众降权 → 排序。管线在 lib/pipeline.ts
creators = rankCreators(creators, state.market)
creators = sortForReviewOutput(creators)
try { reviews.save(new Date().toISOString()) }
catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(EXIT.save) }
try {
persistListAndStatus(dir, state, creators, memoryStatus)
} catch (e) { saveFailed(e) }
const accountKeys = accountKeysFor(creators)

// ---------- CSV（单表，供脚本与其他工具消费）----------
const csvPath = join(dir, 'kol.csv')
try {
writeCsv(csvPath, [...REVIEW_HEADERS], creators.map(toReviewRow))
} catch (e) { saveFailed(e) }

// ---------- XLSX（分 sheet，供人快速切换）----------
// CSV 规范里没有「工作表」这个概念，多 sheet 只能走 xlsx。两个文件各司其职：
// CSV 给机器读，xlsx 给人看。CSV 里可能被当成公式的文字格多一个 '（D5.c），要逐字原值的读 xlsx。
const xlsxPath = join(dir, 'kol.xlsx')
try {
writeXlsx(xlsxPath, buildSheets(creators, { mode: 'review' }) as Sheet[])
} catch (e) { saveFailed(e) }

// ---------- 存进邮箱用的逐封清单（U14，ADR-266）----------
// 收件人、主题、正文和该怎么办在这里算好，Agent 照抄进用户自己的邮箱工具，不自己判那几格的状态。
// 和名单同一份、同一个顺序：已联系、已屏蔽的人上面已经滤掉了。
// 先算好再写：只有写盘那一下失败才算保存失败
const mailboxPath = join(dir, 'mailbox-drafts.json')
const mailboxText = JSON.stringify(mailboxDrafts(creators), null, 2) + '\n'
try {
writeFileAtomic(mailboxPath, mailboxText)
} catch (e) { saveFailed(e) }

// ---------- HTML + meta ----------
const countMeasurements = <T>(total: number, values: Array<ManualMeasurement<T> | undefined>) => ({
  total,
  measured: values.filter(v => v?.status === 'measured').length,
  unavailable: values.filter(v => v?.status === 'unavailable').length,
  unqueried: total - values.filter(Boolean).length,
})

const assessedAccounts = [...accountKeys].map(k => enrichment?.accounts[k])
// P5.f：外部邮箱验证一家都没接。名单上带着的 email_verified（盘上原样带进来的，true、false 都一样）
// 不是验证结果，不记 measured —— 记了，人人带着时那句「未做有效性验证」就不印了（ADR-150）。
// 接邮箱验证那一天，在这里改成数它写下的结果。
const emailVerified = 0
const audienceGeo = creators.filter(c => c.audience_geo !== undefined).length

// ---------- 写回记忆 ----------
// 在 meta 之前 —— 报告要声明写回的结果，就得先拿到结果。
// 记忆读不出来时不写回（绝不拿一份「谁都没联系过」去盖掉它，ADR-15），
// 损失的是下一轮的「已推荐过」去重，属于覆盖；写回则会毁掉 contacted 与
// blocked，属于可信。覆盖能补，可信补不回来。
// 读不读得出以上面那一次为准：上面只把它原样交下来，写不写由 recordRecommendations 判（D4.t）。
const writeBack = recordRecommendations(memoryPass, creators, state.product, taskId(dir), options)
if (!writeBack.written) {
  // 原因有两类：读不出来（去修 JSON）和写不进去（去看权限/磁盘）。
  // **不要替用户断定是哪一类** —— 让他拿着真实原因去修对的地方（ADR-20）。
  console.error(`\n⚠️  记忆未写回：${writeBack.reason}`)
  console.error(`   原文件保持不动（盖掉它会永久抹掉「谁联系过」）。`)
  console.error(`   解决之前，这一批人不会被记进跨任务记忆。`)
}

// D13.q/r：JSON 和 HTML 共用只读投影，不从请求数推算或修复历史费用。
const cost = costView(state)
const reviewDocument = reviews.document
const reviewFeedback = reviews.feedback
const meta = {
  product: state.product,
  market: state.market,
  // P5.i：平台与关键词表都**从任务列表出发** —— 从采到的人反推的话，
  // 一次都没查到人的平台、一次都没查过的词会整个消失，而报告里「查了没人」
  // 和「一次都没查」长得一模一样，运营据此不再投这个方向（ADR-94）。
  platforms: taskPlatforms(state),
  keywords: keywordRows(state, creators, { document: reviewDocument, feedback: reviewFeedback }),
  feedback_summary: feedbackSummary(reviewDocument, reviewFeedback),
  review_rounds: reviewDocument.rounds,
  total: creators.length,
  tiers: tierCounts(creators),
  email_count: creators.filter(c => c.email).length,
  cross_platform_count: creators.filter(c => c.cross_platform).length,
  high_risk_count: creators.filter(c => {
    const risk = c.account_assessment?.metrics?.audience_quality_risk
    return risk?.status === 'measured' && risk.value.level === 'high'
  }).length,
  ...cost,
  // P5.h：兼容旧消费者；公开帖子指标不能把“邮箱/受众增强”伪装成已完成。
  // 判定在 report.ts（enrichedFlag），这里只接线。
  enriched: enrichedFlag(creators),
  // P4/P5（ADR-15）：这一批有没有去重、这一批有没有被记下。两件事分开报，
  // 因为它们坏掉的后果不同：前者是这次可能重复打扰，后者是下次可能重复推荐。
  //
  // 字段缺失读作 unknown，**不读作 ok**：缺失来自 ADR-15 之前的 collect，
  // 而那一版遇到读不出来的记忆会静默当成空记忆 —— 「过滤跑过了」不等于
  // 「过滤生效了」。当成 ok 就是替一批无从确认的名单打包票（ADR-18）。
  // unknown 另有一个来源：名单与状态没能一起落成（ADR-41）。两者事后分不出，
  // 所以报告里的措辞与来源无关，不替用户编一个原因（ADR-43）。
  // 缺失、null、拼错、新版本写下的新取值 —— 认不出的一律 unknown（ADR-47）
  memory_status: asMemoryStatus(memoryStatus),
  // D31（ADR-230）：这次语义筛选前读了复评经验库的什么。来源是 `lessons read` 记在任务目录里的读取记录；
  // 没有记录就是没读过，不写成「没有经验」（P1）
  lessons: readLessonsSeen(dir),
  memory_written: writeBack.written,
  // 只在真的没写回时出现。原因有两类（读不出来 / 写不进去），
  // 报告要把原文带给用户，否则他会去修一份根本没坏的 JSON（ADR-20）。
  ...(writeBack.written ? {} : { memory_write_error: writeBack.reason }),
  capabilities: {
    email_verification: {
      total: creators.length, measured: emailVerified, unavailable: 0,
      unqueried: creators.length - emailVerified,
    },
    audience_geo: {
      total: creators.length, measured: audienceGeo, unavailable: 0,
      unqueried: creators.length - audienceGeo,
    },
    public_post_sample: countMeasurements(
      accountKeys.size, assessedAccounts.map(a => a?.sample)),
    audience_quality_risk: countMeasurements(
      accountKeys.size, assessedAccounts.map(a => a?.metrics?.audience_quality_risk)),
    creator_activity: countMeasurements(
      accountKeys.size, assessedAccounts.map(a => a?.metrics?.activity_status)),
    collaboration_quote: countMeasurements(
      accountKeys.size, assessedAccounts.map(a => a?.collaboration_quote)),
  },
}
// P2.c：草稿里的数字与承诺词拿任务里已证实的产品事实对，对不上的在报告里标出，不拦（ADR-199）
const facts = verifiedFacts(state.brand_calibration)
// 报告先拼好再写：哪一格本该有值却缺了，报告不出、退 2、点名那一格，meta.json 与 report.html 都不动（P1.n，ADR-231）
let page: string
try { page = renderHtml(creators, meta, { mode: 'review', filters: 'dual', facts }) }
catch (e) {
  if (!(e instanceof MissingValueError)) throw e
  console.error(e.message)
  console.error('上一份 meta.json 与 report.html（如果有）原样留着；先查名单（creators.json）、任务文件（task.json）、增强结果（enrichment.json）里这一项为什么缺。')
  process.exit(EXIT.input)
}
// 交付物也走整体替换：render 被打断时，上一份完整的 meta.json / report.html 还在（D4）
try {
writeFileAtomic(join(dir, 'meta.json'), stringifyCostJson(meta, cost))
writeFileAtomic(join(dir, 'report.html'), page)
} catch (e) { saveFailed(e) }

console.log(stringifyCostJson({
  csv: csvPath,
  xlsx: xlsxPath,
  mailbox_drafts: mailboxPath,
  html: join(dir, 'report.html'),
  ...meta,
}, cost))

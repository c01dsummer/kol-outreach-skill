import type { Creator } from './types.js'
import { draftSubject, NO_SUBJECT } from './rows.js'
import { EMAIL_SEP } from './email.js'

/**
 * U14：存进用户自己邮箱草稿箱时，每一封的收件人、主题、正文和该怎么办，由这里算好，
 * render 写成任务目录里的 `mailbox-drafts.json`；Agent 照抄进邮箱工具，不自己判这几格的状态（ADR-266）。
 *
 * 原先这几种状态（邮箱未查询、查过没有、有几个地址、拆不出主题、草稿是空的）只靠 Skill 文字约定，
 * Agent 读错一次就可能把「未查询」当地址、把「拆不出主题」当主题存进去，没有任何东西会红。
 *
 * 几条原因同时有就都列出，邮箱的在前、草稿的在后；有「跳过」一类就跳过，否则有「先问」一类就先问，否则可以给用户过目。
 * 取值一律原样：不修剪、不补占位符，也不加 CSV 防公式的单引号（D5.c 只管 CSV）。
 */
export type MailboxReason =
  | 'email_unqueried'   // 邮箱没查过（P1：不是「没有」）—— 跳过
  | 'email_none'        // 查过，没有邮箱 —— 跳过
  | 'email_unreadable'  // 那一格不是字符串（名单被手改坏了）—— 跳过，不当地址传
  | 'email_multiple'    // 不止一个地址 —— 先问用户挑哪一个
  | 'draft_empty'       // 草稿缺席或只有空白 —— 跳过
  | 'no_subject'        // 有草稿，拆不出主题（同 U13.a）—— 先问
  | 'body_empty'        // 拆出主题后正文只剩空白 —— 跳过，不存空邮件

const SKIP: readonly MailboxReason[] = ['email_unqueried', 'email_none', 'email_unreadable', 'draft_empty', 'body_empty']

export interface MailboxDraft {
  platform: string
  handle: string
  action: 'ready' | 'ask' | 'skip'
  reasons: MailboxReason[]
  /** 只有一个地址时才有 */
  to?: string
  /** 不止一个地址时按原顺序列出，不替用户挑 */
  to_choices?: string[]
  /** 拆得出主题时才有 */
  subject?: string
  /** 拆得出主题时才有：草稿去掉主题那一行（连同它前面的空行）和紧跟着的空行之后的其余原文 */
  body?: string
  /** 拆不出主题时给整篇原文，让用户指认哪一行是主题、还是整篇都是正文 */
  draft?: string
}

/** 换行同 U13.a：回车换行、回车、换行、U+2028、U+2029 */
const LINE = /\r\n|\r|\n|\u2028|\u2029/g

/**
 * 去掉第一个非空行（以及它前面只有空白的行）和紧跟着的只有空白的行，余下的原样返回。
 * 只在 draftSubject 拆得出主题时调用，那时第一个非空行一定存在。
 */
export function draftBody(draft: string): string {
  let start = 0
  let seenSubject = false
  for (;;) {
    LINE.lastIndex = start
    const m = LINE.exec(draft)
    const end = m ? m.index : draft.length
    const next = m ? m.index + m[0].length : draft.length
    const blank = draft.slice(start, end).trim() === ''
    if (seenSubject && !blank) return draft.slice(start)
    if (!blank) seenSubject = true
    if (!m) return ''
    start = next
  }
}

export function mailboxDraft(c: Creator): MailboxDraft {
  const reasons: MailboxReason[] = []
  const out: MailboxDraft = { platform: c.platform, handle: c.handle, action: 'ready', reasons }
  // 类型说是字符串或 null，但名单是盘上读进来的、可能被手改过：不是字符串的不调字符串方法，免得 render 半路崩
  const email: unknown = c.email
  if (email === undefined) reasons.push('email_unqueried')
  else if (email === null || (typeof email === 'string' && email.trim() === '')) reasons.push('email_none')
  else if (typeof email !== 'string') reasons.push('email_unreadable')
  else {
    // D7.d：几个地址按出现先后用同一个分隔符连成一格
    const all = email.split(EMAIL_SEP)
    if (all.length > 1) { reasons.push('email_multiple'); out.to_choices = all }
    else out.to = email
  }
  const draft = c.outreach_draft
  const subject = draftSubject(draft)
  if (draft === undefined || subject === undefined) reasons.push('draft_empty')
  else if (subject === NO_SUBJECT) { reasons.push('no_subject'); out.draft = draft }
  else {
    const body = draftBody(draft)
    if (body.trim() === '') reasons.push('body_empty')
    else { out.subject = subject; out.body = body }
  }
  out.action = reasons.some(r => SKIP.includes(r)) ? 'skip' : reasons.length ? 'ask' : 'ready'
  return out
}

/** 交付名单里每人一条，按交付顺序 */
export const mailboxDrafts = (creators: Creator[]): MailboxDraft[] => creators.map(mailboxDraft)

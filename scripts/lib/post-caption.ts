/**
 * 一条作品的文案是哪一种（P1.t，ADR-289）。读作品文案的地方都只问这一处，不各写各的判断。
 * 加一种时，类型检查只逼评审报告逐行出处那张表（`draft-sources.ts` 的 `POST_QUERIED`）表态；
 * 交付表、小样试探、数字核对是「有字 / 没写 / 其余」三选一，新的一种落进「未知」、不当原文那一边。
 *
 * - `text`：有字的文案。
 * - `not_written`：`null`，来源给了空文案，说这条没写。
 * - `not_fetched`：缺席，来源没给文案（没取到）。
 * - `unclear`：空字符串。今天的采集不写它（`postDesc`），名单里的只可能是旧版本写的或手改进去的，
 *   那时没取到和没写都存成空串，分不清。
 * - `broken`：别的值（数字、对象……），名单被手改坏了。
 *
 * 名单可能被手改，所以收 `unknown`，不信类型。
 */
export type CaptionState =
  | { kind: 'text'; text: string }
  | { kind: 'not_written' }
  | { kind: 'not_fetched' }
  | { kind: 'unclear' }
  | { kind: 'broken' }

export function captionState(desc: unknown): CaptionState {
  if (desc === undefined) return { kind: 'not_fetched' }
  if (desc === null) return { kind: 'not_written' }
  if (typeof desc !== 'string') return { kind: 'broken' }
  return desc === '' ? { kind: 'unclear' } : { kind: 'text', text: desc }
}

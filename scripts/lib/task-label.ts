import type { SearchTask } from './types.js'
import { need } from './safe-html.js'

/** U8：身份来自原任务列表；旧行缺失或非法下标不能由显示位置猜补。 */
export function taskOrdinal(index: unknown): string {
  return typeof index === 'number' && Number.isSafeInteger(index)
    && index >= 0 && index < Number.MAX_SAFE_INTEGER
    ? String(index + 1) : '无从确认'
}

/** as_hashtag 是配置意图，不证明实际发现路径。原词（包括自带的 #）照留。 */
export function taskLabel(task: SearchTask, index: number): string {
  // 缺了就拒绝、点名是哪一项，不印成 undefined（ADR-294）；任务列表读进来时这几项本该已核过
  const at = (what: string) => `任务 ${taskOrdinal(index)} 的${what}`
  return `任务 ${taskOrdinal(index)} · ${need(task.dimension, at('维度'))} · ${need(task.platform, at('平台'))} · 关键词「${need(task.keyword, at('关键词'))}」`
}

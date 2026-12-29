import { DIMENSIONS, PLATFORMS, textProblem } from './types.js'
import type { SearchTask } from './types.js'
import { taskOrdinal } from './task-label.js'

// 读到的值按 JSON 写法写出；字段缺席时写「缺席」，不写成 undefined 或空白
const seen = (v: unknown): string => v === undefined ? '缺席' : `是 ${JSON.stringify(v)}`
const quoted = (values: readonly string[]) => values.map(v => JSON.stringify(v)).join('、')

/**
 * 搜索任务列表合不合规（D16.a–i，ADR-115）。**合规时交回空数组。**
 *
 * `tasks` 是从任务配置或 task.json 里读出来的原样值，所以收 `unknown`。只判列表本身与三个必填字段
 * （keyword、dimension、platform）；`ig_route` 由 `igRouteProblems` 判（D15.j），别的字段不在这里判。
 * **不改动传入的值**（D16.i）。
 *
 * 交回的每一句写明是哪一处，以及读到的值（按 JSON 写法，字符串带引号；缺席写「缺席」）：
 * - `tasks` 缺席、不是数组或是空数组：只交回一句，点名 `tasks`，不点名任何「任务 N」；
 * - 某一项不是对象（null、数组、字符串、数字、布尔）：这一项一句，写明「任务 N」（从 1 数，同任务标签）；
 * - 某一项是对象：keyword、dimension、platform 每个不合规的字段各一句，写明「任务 N」与字段名。
 *   keyword 用 `textProblem` 的口径；dimension 只认 `DIMENSIONS`、platform 只认 `PLATFORMS`，按原值比较。
 * 每个不合规的任务都报；合规的任务（包括与别的任务完全相同的）一个都不点名。
 */
export function taskListProblems(tasks: unknown): string[] {
  // 列表本身不合规时只报这一句：没有可数的任务，不点名任何「任务 N」。空列表也在这里（ADR-115 第二节）
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return [`tasks 必须是至少有一个任务的数组，这里${seen(tasks)}`]
  }
  const out: string[] = []
  // 按下标走，不用 forEach：稀疏数组的空位也要当成一项报出来
  for (let i = 0; i < tasks.length; i++) {
    const t: unknown = tasks[i]
    const at = `任务 ${taskOrdinal(i)}`
    if (t === null || typeof t !== 'object' || Array.isArray(t)) {
      out.push(`${at} 不是一个任务对象，这里${seen(t)}`)
      continue
    }
    // 三个字段互相独立，坏几个报几个（D16.g）；只读不写（D16.i）
    const { keyword, dimension, platform } = t as Record<string, unknown>
    if (textProblem(keyword) !== undefined) {
      out.push(`${at} 的 keyword 必须是去掉首尾空白后仍有内容的字符串，这里${seen(keyword)}`)
    }
    if (!(DIMENSIONS as readonly unknown[]).includes(dimension)) {
      out.push(`${at} 的 dimension 只能是 ${quoted(DIMENSIONS)} 之一（区分大小写），这里${seen(dimension)}`)
    }
    if (!(PLATFORMS as readonly unknown[]).includes(platform)) {
      out.push(`${at} 的 platform 只能是 ${quoted(PLATFORMS)} 之一（区分大小写），这里${seen(platform)}`)
    }
  }
  return out
}

/**
 * 任务对象上认得的字段（D16.r，ADR-288）：三个必填字段与两个可选的路线字段，和类型 `SearchTask` 的字段是同一批。
 * 下面那行类型断言让两边由编译器核：`SearchTask` 加了字段而这里没加，或这里多写了一个类型里没有的，类型检查就红。
 */
export const TASK_FIELDS = ['keyword', 'dimension', 'platform', 'ig_route', 'as_hashtag'] as const
type SameFields<A, B> = [A] extends [B] ? [B] extends [A] ? true : false : false
const taskFieldsMatchType: SameFields<typeof TASK_FIELDS[number], keyof SearchTask> = true
void taskFieldsMatchType

/**
 * 任务对象上有哪些认不得的字段（D16.r，ADR-288）。**合规时交回空数组。**
 *
 * `tasks` 是从任务配置或 task.json 里读出来的原样值，所以收 `unknown`。列表本身不是数组、某一项不是对象，
 * 不在这里判（交回空数组或跳过那一项，交给 `taskListProblems`）。
 *
 * 对每个对象项的每个自有键，不在 `TASK_FIELDS` 里的各交回一句：写明「任务 N」（从 1 数，同任务标签）、
 * 键名与读到的值，键名与值都按 JSON 写法（字符串带引号）。按原键名比较：区分大小写、不修剪空白；
 * 不按相近程度猜成哪个合法字段。**不改动传入的值。**
 *
 * 调用方是 collect（新建与续跑）与 probe：与 `taskListProblems`、`igRouteProblems`、`asHashtagProblems`
 * 的问题一起报，同一道退出码 2，在建目录、预留与请求之前。render、enrich 不调它（ADR-288 第二节）。
 */
/** 读到的值按 JSON 写法；嵌得太深、写出来就栈溢出的不让它带着调用栈崩掉入口（配置问题退 2），照实说写不出 */
const NOT_FINITE = Symbol('不是有限的数')
// 配置里写 1e400 这种超出范围的数，读进来是 Infinity，JSON 写出来却是 null —— 与真写了 null 分不开，所以也照实说写不出
const finiteOnly = (_key: string, v: unknown): unknown => {
  if (typeof v === 'number' && !Number.isFinite(v)) throw NOT_FINITE
  return v
}
const writtenValue = (value: unknown): string => {
  try { return JSON.stringify(value, finiteOnly) } catch (e) {
    if (e === NOT_FINITE) return '含超出范围的数（比如 1e400），按 JSON 写不出来'
    if (e instanceof RangeError) return '嵌得太深，写不出来'
    throw e
  }
}

export function unknownTaskFieldProblems(tasks: unknown): string[] {
  if (!Array.isArray(tasks)) return []
  // 用数组的 includes 比，不拿对象当查找表：`__proto__`、`toString` 这类原型链上的名字在查找表里会被当成认得的
  const known: readonly string[] = TASK_FIELDS
  const out: string[] = []
  // entries() 连稀疏数组的空位也走到（读成 undefined，不是对象，跳过），序号不会错位
  for (const [index, item] of tasks.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    for (const key of Object.keys(item)) {
      if (known.includes(key)) continue
      const value = writtenValue((item as Record<string, unknown>)[key])
      // 一句只说这一处，不带合法字段的名单：每句重复一遍名单，probe 把各句连成一行时更难读（合法的五个写在 README 与 SKILL.md）
      out.push(`任务 ${taskOrdinal(index)} 有认不得的字段 ${JSON.stringify(key)}（读到的值是 ${value}）`
        + '，拼错了就改成认得的字段名，本不该有的就删掉')
    }
  }
  return out
}

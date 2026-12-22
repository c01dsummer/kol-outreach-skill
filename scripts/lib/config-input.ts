import { textProblem } from './types.js'

export type ConfigInputRole = 'new' | 'resume' | 'probe'

// JSON 会把非有限数写成 null；直接调用还可能给到 JSON 没有的类型。
const seen = (value: unknown): string => {
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  if (typeof value === 'bigint') return `${value}n`
  if (Array.isArray(value)) return `[${value.map(seen).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}:${seen(item)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? String(value)
}

/**
 * 原始配置的市场、目标人数与发件人姓名问题（D17，ADR-116；D30，ADR-190）；合规时返回空数组。
 * 只认自有字段：存在的 market 必须是非空白字符串；collect 的 target_count 必须是有限数；
 * collect（new 与 resume）的 sender_name 可以缺席，出现就必须是非空白字符串，probe 不看它（D30.f）。
 * new 允许二者缺席，resume 二者必填；probe 允许 market 缺席且不检查 target_count。
 * 每个问题写明字段与原值，缺席、显式 undefined、null 和非有限数可区分。
 * 不修改输入、不套默认、不转换类型；市场原空白/大小写、人数 0/负数/小数均不另加限制。
 * 根对象由读取边界负责，本函数不定义根数组/null 的配置语义。
 */
export function configFieldProblems(
  raw: Readonly<{ market?: unknown; target_count?: unknown; sender_name?: unknown }>,
  role: ConfigInputRole,
): string[] {
  const out: string[] = []
  const fields = role === 'probe' ? ['market'] as const : ['market', 'target_count'] as const
  for (const field of fields) {
    if (!Object.hasOwn(raw, field)) {
      if (role === 'resume') out.push(`${field} 缺席，续跑必须保留原配置`)
      continue
    }
    const value = raw[field]
    const valid = field === 'market' ? textProblem(value) === undefined
      : typeof value === 'number' && Number.isFinite(value)
    if (!valid) {
      const expected = field === 'market' ? '非空白字符串' : '有限数值'
      out.push(`${field} 必须是${expected}，这里是 ${seen(value)}`)
    }
  }
  // D30.b/c：发件人姓名可以缺席；出现就必须是非空白字符串，新建与续跑同一道（probe 不读它）
  if (role !== 'probe' && Object.hasOwn(raw, 'sender_name') && textProblem(raw.sender_name) !== undefined) {
    out.push(`sender_name 必须是非空白字符串（不写就是没有发件人姓名），这里是 ${seen(raw.sender_name)}`)
  }
  return out
}

/**
 * `--target` 的实参（F10.b）：续跑时目标人数的**新总数**，不是再加几个 —— 与 `--budget` 同一种读法。
 * 只认十进制正整数；`Number('')` 是 0、`Number('0x50')` 是 80，所以按原文认，不先转换。
 */
export function parseTargetArg(text: string | undefined, resuming: boolean): number {
  if (!resuming) throw new Error('--target 只用于 --resume 续跑；新建任务的目标人数写在配置的 target_count 里')
  if (text === undefined) throw new Error('--target 缺少人数')
  const target = /^[1-9]\d*$/.test(text) ? Number(text) : NaN
  if (!Number.isSafeInteger(target)) throw new Error(`--target 必须是正整数（调高后一共要多少人），这里是 ${text}`)
  return target
}

/**
 * 能不能把目标人数调到 `target`（F10.b）；可以时返回 undefined。`qualified` 是达标判断数的那个数。
 * 与现目标相同、但人还没找够时放行：预算停下之后，原样再跑同一条命令不该被拒。
 * 已经够了却照跑，会一次搜索都不发、照样说达标 —— 用户以为又找过一遍了，所以当场拒绝并报出现有人数。
 */
export function raiseTargetProblem(target: number, current: number, qualified: number): string | undefined {
  if (target < current) return `--target ${target} 比现在的目标人数 ${current} 还少；它只用来调高，不想再找就直接用已有名单`
  if (target <= qualified) {
    return `--target ${target} 不会多找到人：已经采到 ${qualified} 位粉丝数合格的（含粉丝数还没查到的）。`
      + `要再多找，给一个比 ${qualified} 大的总数；只想把没补完的资料补完，去掉 --target 再续跑`
  }
  return undefined
}

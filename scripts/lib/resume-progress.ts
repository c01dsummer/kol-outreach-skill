/**
 * task.json 的原始进度字段问题（collect 续跑与 render 导出前共用，D19.e、D19.h；重复键 D19.k，enrich 与 `calibration version` 写回前也判，D19.m–n）。只读，不修复旧任务，也不从别的表推算。
 * 任务列表须先经 taskListProblems 校验；它的长度定义唯一合法的索引范围。
 */
import type { SourceDuplicate } from './cost-json.js'
import { NONE_YET, PROGRESS_VERSION } from './progress-format.js'

const maxSafe = BigInt(Number.MAX_SAFE_INTEGER)

/** JSON 数字可以用小数或指数写成整数；按十进制原文计算，绝不先用 Number 舍入。 */
function exactProgressInteger(token: string): bigint | null {
  const parts = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token)
  if (!parts) return null
  const fraction = parts[3] ?? ''
  let digits = `${parts[2]}${fraction}`.replace(/^0+/, '')
  if (!digits) return 0n
  if (parts[1] === '-') return null
  const shift = BigInt(parts[4] ?? '0') - BigInt(fraction.length)
  if (shift < 0n) {
    const cut = -shift
    if (cut > BigInt(digits.length)) return null
    if (!digits.endsWith('0'.repeat(Number(cut)))) return null
    digits = digits.slice(0, digits.length - Number(cut))
  } else {
    if (shift > BigInt(16 - digits.length)) return null
    digits += '0'.repeat(Number(shift))
  }
  const value = BigInt(digits)
  return value <= maxSafe ? value : null
}

export function resumeProgressProblems(raw: Readonly<{
  progress_version?: unknown; done?: unknown; offsets?: unknown; answered?: unknown; found?: unknown; pages?: unknown
}>, taskCount: number,
sourceToken?: (holder: object, key: string) => string | undefined,
duplicates?: readonly SourceDuplicate[] | null): string[] {
  const out: string[] = []
  // 显示读到的值：每个数字（含整张表位置上的、装在坏容器里的）都按原文 token 写，溢出不显示成 Infinity 或 null（D19.f、D19.i）。
  // 坏容器只展开几层：再深的不是要人改的那一处，也不该为显示它递归到栈溢出（ADR-136 记过深键）
  const shown = (value: unknown, holder?: object, key?: string, depth = 0): string => {
    if (typeof value === 'number') {
      const token = holder && key !== undefined ? sourceToken?.(holder, key) : undefined
      if (token !== undefined) return token
      return Number.isFinite(value) ? JSON.stringify(value) : String(value)
    }
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value)
    if (depth >= 4) return Array.isArray(value) ? '[…]' : '{…}'
    if (Array.isArray(value)) return `[${value.map((item, i) => shown(item, value, String(i), depth + 1)).join(',')}]`
    return `{${Object.entries(value).map(([k, item]) => `${JSON.stringify(k)}:${shown(item, value, k, depth + 1)}`).join(',')}}`
  }
  const nonnegative = (value: unknown, holder: object, key: string): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    && (sourceToken === undefined || exactProgressInteger(sourceToken(holder, key) ?? '') === BigInt(value))
  const index = (value: unknown, holder: object, key: string): value is number =>
    nonnegative(value, holder, key) && value < taskCount

  if (!Array.isArray(raw.done)) {
    out.push(`done 必须是任务索引数组，这里${Object.hasOwn(raw, 'done') ? `是 ${shown(raw.done, raw, 'done')}` : '缺席'}`)
  } else {
    const seen = new Set<number>()
    for (let position = 0; position < raw.done.length; position++) {
      const value: unknown = raw.done[position]
      if (!index(value, raw.done, String(position)))
        out.push(`done[${position}] 必须是 0 到 ${taskCount - 1} 的安全整数，这里是 ${shown(value, raw.done, String(position))}`)
      else if (seen.has(value)) out.push(`done[${position}] 的任务索引 ${value} 重复`)
      else seen.add(value)
    }
  }

  // D19.o、D19.p：有 progress_version 的目录按它说的那一版判，不认得的版本不猜四张表该长什么样；没有的是旧记法，照 D19.b 判
  const explicit = Object.hasOwn(raw, 'progress_version')
  const known = !explicit || (nonnegative(raw.progress_version, raw, 'progress_version') && raw.progress_version === PROGRESS_VERSION)
  if (!known) out.push(`progress_version 只认 ${PROGRESS_VERSION}，这里是 ${shown(raw.progress_version, raw, 'progress_version')}`
    + (Number.isSafeInteger(raw.progress_version) && Number(raw.progress_version) > PROGRESS_VERSION
      ? ' —— 可能是更新的版本写的，换那一版来跑' : ' —— 这个字段被改坏了，只把它改回原来的值（本版只写过 2），不要整份换回旧文件，那会丢掉后来花的钱')
    + '；四张进度表按哪种记法读无从确认，没有往下判')
  for (const field of known ? ['offsets', 'answered', 'found', 'pages'] as const : []) {
    if (!Object.hasOwn(raw, field)) {
      // 旧目录缺整张表＝无从确认；绝不补空表。第 2 版每张表都写，缺了就是丢了
      if (explicit) out.push(`${field} 整张表缺席 —— progress_version 是 ${PROGRESS_VERSION} 的目录四张进度表都在，缺了是这份文件被改坏了，从备份找回这张表，不要自己编`)
      continue
    }
    const table = raw[field]
    if (table === null || typeof table !== 'object' || Array.isArray(table)) {
      out.push(`${field} 必须是按任务索引记录的对象，这里是 ${shown(table, raw, field)}`)
      continue
    }
    for (const [key, value] of Object.entries(table)) {
      if (!/^(0|[1-9]\d*)$/.test(key) || !Number.isSafeInteger(Number(key))
        || Number(key) >= taskCount) {
        out.push(`${field}[${JSON.stringify(key)}] 不是 0 到 ${taskCount - 1} 的标准十进制任务索引`)
      }
      if (!(field === 'found' && value === null) && !(explicit && value === NONE_YET)
        && !nonnegative(value, table, key)) {
        out.push(`${field}[${JSON.stringify(key)}] 必须是非负安全整数${field === 'found' ? '或 null' : ''}${explicit ? `，还没有记录时写 "${NONE_YET}"` : ''}，这里是 ${shown(value, table, key)}`
          // D19.q：照字面把它改成 0，没搜过就成了「查过、0 条」（P1）
          + (value === NONE_YET ? `；这是 progress_version ${PROGRESS_VERSION} 的写法，多半是根上的 progress_version 丢了，补回 "progress_version": ${PROGRESS_VERSION}，不要把这一格改成数` : ''))
      }
    }
    // 少一格不当成「没问过」：丢了的记录和真没问过在这里长得一样，猜错就把付过钱的再买一遍
    if (explicit) for (let i = 0; i < taskCount; i++) if (!Object.hasOwn(table, i))
      out.push(`${field} 缺第 ${i + 1} 个任务的那一格（键 "${i}"）；这个任务确实一次没搜过（比如刚加进 tasks）就在四张表里都写 "${NONE_YET}"，不是就从备份找回原来的数`)
  }

  // D19.k：调用方传了读入时扫出的重复才判；没传（只判值的调用）就不判
  if (duplicates !== undefined) out.push(...duplicateProgressProblems(duplicates))
  return out
}

/** D19.k 的那一半：根上五个进度键与四张表里写重复的键各报一条，按文件里的先后列出每一处原文；找不到读入时的原文（null）报无从核对。
 * collect 续跑与 render 经 resumeProgressProblems 一并判；enrich 与 `calibration version` 写回前只判这一项，不判进度的值（D19.m、D19.n）。 */
export function duplicateProgressProblems(duplicates: readonly SourceDuplicate[] | null): string[] {
  // 重复的进度键读进来的只有最后一处，前面的在整份写回时会消失；哪一处是真的只有人知道，不按留下的那处放行
  if (duplicates === null) return ['找不到这份任务读入时的原文，无从核对进度键有没有写重复']
  return duplicates.flatMap(({ parent, key, values }) => {
    const at = parent === undefined
      ? (['done', 'offsets', 'answered', 'found', 'pages'].includes(key) ? key : undefined)
      : (['offsets', 'answered', 'found', 'pages'].includes(parent) ? `${parent}[${JSON.stringify(key)}]` : undefined)
    return at === undefined ? [] : [`${at} 在文件里写了 ${values.length} 次，依次是 ${values.join('、')}；读入只留最后一处，哪一处是真的要人来定`]
  })
}

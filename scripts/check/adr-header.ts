/**
 * 新的决策记录开头那几栏（ADR-267，`process/2-CHANGE.md`「决策记录格式」那张模板）。
 *
 * 模板写死了开头几栏的名字和先后：日期、类型、触发它的事实、冲击的需求、结论、理由、连带改动，教训可选；
 * 「新内容加在哪」又说这几栏整块紧跟标题、中间不许插东西，结论只有三种（采纳、驳回、接受为已知缺口）。
 * 这些都是写死的格式，能逐字核：机器只管「在不在、只有一个、填没填、先后对不对、结论是不是三种之一」。
 * 每一栏写得对不对（触发它的是不是事实、理由站不站得住）仍靠复核和评审读。
 *
 * 认法：标题下空一行，从第三行起到第一个空行为止是开头那一块；每一栏以 `- ` 起头，缩进的行接在上一栏后面。
 * 第一栏是 `- 日期 · <年-月-日>`：模板那一行写的是「- 日期 · 在哪个环节发现的」，「日期」可读成栏名也可读成占位，
 * 本仓库从 ADR-82 前后起一律带栏名，这里定带栏名（写成冒号的也认，两种都有），别的栏是 `- <栏名>：<内容>`（冒号全角半角都认）。
 * 模板以外的栏（本仓库常写的「决定人与时间」「同类」）放在哪都行，不算插进来的东西；不是 `- 栏名：内容` 样子的行才算。
 *
 * 只管编号不小于 `HEADER_FROM` 的记录：旧记录不回头改（「新内容加在哪」最后一段）。起算号以下没有空号可钻：
 * 224 以下的旧空号已由 `adr-fact-table.ts` 的 `oldNumberFaults` 拦着（它现在只为这道检查挡着，这道退成只报数或撤掉时一并退，ADR-285 第二节），224 到起算号之间没有空号（需求测试照 `docs/adr/` 目录实数钉着）。
 */

/** 从这一号起的决策记录要照模板写开头那几栏（266 在本条之前分给了另一条改动，一并要照） */
export const HEADER_FROM = 266

/** 模板里日期之后必有的几栏，照模板的先后 */
export const REQUIRED_FIELDS = ['类型', '触发它的事实', '冲击的需求', '结论', '理由', '连带改动'] as const

/** 结论只有三种（`process/2-CHANGE.md`「第四步」） */
export const VERDICTS = ['采纳', '驳回', '接受为已知缺口'] as const

/** 第一栏：`- 日期 · 2026-12-12`（模板的写法），写成冒号的也认；日期后面可接别的话 */
export const DATE_RE = /^- 日期\s*(?:·|：|:)\s*\d{4}-\d{2}-\d{2}(?:\D|$)/
/** 别的栏：`- 栏名：内容`，栏名里不含冒号 */
const FIELD_RE = /^- ([^：:\s][^：:]*?)\s*[：:](.*)$/

interface Field { name: string; value: string; line: number }

/** 这份记录开头那几栏缺什么；空数组就是齐了。编号小于起算号的不查 */
export function headerFaults(file: string, num: number, text: string): string[] {
  if (num < HEADER_FROM) return []
  // Windows 换行也按行切：本地编辑器写出 `\r\n`、还没提交时不误报
  const lines = text.split(/\r?\n/)
  const where = `${file}（ADR-${num} 不小于 ${HEADER_FROM}，开头那几栏要照 \`process/2-CHANGE.md\` 的模板写）`
  if (lines.length < 3 || lines[1].trim() !== '' || !lines[2].startsWith('- ')) {
    return [`${where}：标题下面空一行，接着就是开头那几栏（每栏以「- 」起头）`]
  }
  const faults: string[] = []
  const fields: Field[] = []
  for (let i = 2; i < lines.length && lines[i].trim() !== ''; i++) {
    const l = lines[i]
    if (/^\s/.test(l)) {
      // 缩进的行接在上一栏后面
      const last = fields[fields.length - 1]
      if (last) last.value = (last.value + ' ' + l.trim()).trim()
      continue
    }
    if (i === 2) {
      if (DATE_RE.test(l)) { fields.push({ name: '日期', value: l, line: i + 1 }); continue }
      // 不是日期的第一行照常当一栏读，别的栏不因此报缺
      faults.push(`${where}：第一栏要是「- 日期 · 年-月-日」，第 3 行是 ${JSON.stringify(l.slice(0, 40))}`)
    }
    const m = FIELD_RE.exec(l)
    if (!m && i === 2) continue
    if (!m) { faults.push(`${where}：第 ${i + 1} 行不是「- 栏名：内容」的样子 —— 开头那几栏中间不插别的话`); continue }
    fields.push({ name: m[1], value: m[2].trim(), line: i + 1 })
  }
  if (fields.filter(f => f.name === '日期').length > 1) faults.push(`${where}：日期那一栏写了不止一次`)

  // 日期永远在第三行，先后只在模板那六栏之间比
  let prev: Field | undefined
  let prevName = ''
  for (const name of REQUIRED_FIELDS) {
    const hits = fields.filter(f => f.name === name)
    if (hits.length === 0) { faults.push(`${where}：缺「${name}」那一栏（没有要写的也写一句，比如「无」）`); continue }
    if (hits.length > 1) faults.push(`${where}：「${name}」那一栏写了 ${hits.length} 次（第 ${hits.map(h => h.line).join('、')} 行），只许一次`)
    const f = hits[0]
    if (f.value === '') faults.push(`${where}：第 ${f.line} 行「${name}」那一栏是空的`)
    if (prev && f.line < prev.line) faults.push(`${where}：「${name}」（第 ${f.line} 行）要排在「${prevName}」（第 ${prev.line} 行）后面，照模板的先后`)
    else { prev = f; prevName = name }
  }
  const verdict = fields.find(f => f.name === '结论')
  if (verdict && verdict.value !== '' && !VERDICTS.some(v => verdict.value.replace(/^\*\*/, '').startsWith(v))) {
    faults.push(`${where}：第 ${verdict.line} 行结论要以「${VERDICTS.join('」「')}」三种之一开头，后面再写定了什么`)
  }
  return faults
}

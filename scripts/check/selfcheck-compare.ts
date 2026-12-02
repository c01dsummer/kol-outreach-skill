#!/usr/bin/env tsx
/**
 * 拆进程跑与单进程跑的自检结果对照（ADR-265）：取数的入口，判定在 `selfcheck-compare-rule.ts`。
 *
 * 用法：`npm run -s selfcheck-compare -- <拆进程跑的输出> <单进程跑的输出>`。两份是同一棵树上
 * `npm run selfcheck` 与 `SELFCHECK_JOBS=1 npm run selfcheck` 两股合在一起的输出（`2>&1`）。
 * 只在 CI 上接进检查链：单进程整跑一遍要十几分钟，本地 `npm run check` 不跑它；要在本地核，两种各跑一遍、存下输出再交给它。
 *
 * 退出码：0 两份一致；1 不一致或有一份没跑完（打出多出、少了的结果行）；2 用法不对或读不到文件。
 */
import { readFileSync } from 'node:fs'
import { compareRuns, sameRuns } from './selfcheck-compare-rule.js'

const args = process.argv.slice(2)
if (args.length !== 2) {
  console.error('用法：selfcheck-compare <拆进程跑的输出> <单进程跑的输出>')
  process.exit(2)
}
const read = (file: string): string => {
  try { return readFileSync(file, 'utf8') } catch (e) {
    console.error(`✗ 两种跑法对照：读不到 ${file}（${e instanceof Error ? e.message : String(e)}）`)
    process.exit(2)
  }
}
const [splitFile, singleFile] = args
const c = compareRuns(read(splitFile), read(singleFile))
if (sameRuns(c)) {
  console.log('✓ 两种跑法对照：拆进程跑与单进程跑的自检结果行逐条对得上')
  process.exit(0)
}
console.error('✗ 两种跑法对照：拆进程跑与单进程跑的自检结果不一样（ADR-265）')
const name = { split: `拆进程跑（${splitFile}）`, single: `单进程跑（${singleFile}）` }
for (const k of c.unfinished) console.error(`  · ${name[k]} 没跑完：没有「脚本自检：」那句总结`)
if (c.notSplit) console.error(`  · ${name.split} 其实没拆：没有「[拆成 N 个子进程」那句、或 N 小于 2，两份比下来等于没比`)
const show = (title: string, lines: string[]) => {
  if (lines.length === 0) return
  console.error(`\n  只在${title}里有的 ${lines.length} 行：`)
  for (const l of lines.slice(0, 40)) console.error(`    ${l}`)
  if (lines.length > 40) console.error(`    ……另有 ${lines.length - 40} 行`)
}
show(name.split, c.onlySplit)
show(name.single, c.onlySingle)
console.error('\n  多半是有自检组经扫描看不见的通道共享了东西（ADR-134 第二节）：给读方那一组自己的路径或状态，不要补假依赖。')
process.exit(1)

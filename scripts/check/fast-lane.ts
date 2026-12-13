#!/usr/bin/env tsx
/**
 * 快车道形状检查的入口（`npm run fast-lane`，检查链里的一步，ADR-268）：声明走快车道的改动，是不是真的只改了那一点。
 * 判定全在 `fast-lane-rule.ts`，这里只问 git、打印、设退出码（`docs/CONVENTIONS.md` 第 10 条）。
 *
 * 从哪个提交量起、哪些提交算这条分支自己的，与体量闸门同一个判定（`size-rule.ts` 的 `resolveBaseline`），
 * 叠在别的 PR 上、CI 给了 base（`SIZE_PR_BASE`）时从 base 量起。改动后读的是 HEAD，工作区里没提交的不算。
 * 分支名：CI 上看这条 PR 的分支（`GITHUB_HEAD_REF`），本地看当前分支 —— 与新登记闸门认回访 PR 同一个办法。
 *
 * 量不了（浅克隆、找不到主干、问不出改了哪些文件）以 1 退出并说怎么办：没得比不是比过了。
 */
import { askGit, gitText } from './git-entry.js'
import { type Change, declaredIn, fastLane } from './fast-lane-rule.js'
import { prBaseFrom, resolveBaseline } from './size-rule.js'

function main(): number {
  const baseline = resolveBaseline(askGit, prBaseFrom(process.env.SIZE_PR_BASE))
  if (baseline.kind === 'cannot-answer') {
    console.log(`✗ 快车道形状：无从比较 —— ${baseline.why}`)
    console.log(`  怎么办：${baseline.how}`)
    return 1
  }
  if (baseline.kind === 'not-applicable') {
    console.log(`快车道形状（只报数）：HEAD 就是 ${baseline.trunk} 且没有父提交，没有改动前可比`)
    return 0
  }
  const status = gitText(['diff', '--name-status', '--no-renames', '-z', baseline.base, baseline.head])
  if (status === null) {
    console.log(`✗ 快车道形状：问不出 ${baseline.base.slice(0, 7)}..${baseline.head.slice(0, 7)} 改了哪些文件`)
    return 1
  }
  const parts = status.split('\0')
  const changes: Change[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) changes.push({ status: parts[i], path: parts[i + 1] })
  const messages = baseline.commits.map(sha => {
    const message = askGit('log', '-1', '--format=%B', sha)
    if (message === null) throw new Error(`读不出提交 ${sha.slice(0, 7)} 的说明`)
    return message
  })
  const show = (rev: string) => (path: string) => gitText(['show', `${rev}:${path}`]) ?? undefined
  const before = show(baseline.base), after = show(baseline.head)
  // 不是新加的要读得出改动前、不是删掉的要读得出改动后：读不出来当成空文件，比出来的就不是真形状
  for (const c of changes) {
    if (c.status !== 'A' && before(c.path) === undefined) throw new Error(`读不出 ${baseline.base.slice(0, 7)} 上的 ${c.path}`)
    if (c.status !== 'D' && after(c.path) === undefined) throw new Error(`读不出 ${baseline.head.slice(0, 7)} 上的 ${c.path}`)
  }
  const branch = process.env.GITHUB_HEAD_REF || (askGit('rev-parse', '--abbrev-ref', 'HEAD') ?? undefined)
  const verdict = fastLane({ branch, declared: declaredIn(messages), changes, before, after, trunk: baseline.onTrunk })
  for (const line of verdict.lines) console.log(line)
  return verdict.red ? 1 : 0
}

try {
  process.exitCode = main()
} catch (error) {
  console.log(`✗ 快车道形状：${(error as Error).message.split('\n')[0]}`)
  process.exitCode = 1
}

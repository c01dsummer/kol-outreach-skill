/**
 * task.json 四张进度表（`offsets`、`answered`、`found`、`pages`）的两种记法，写和读都只此一份（ADR-283）。
 *
 * - **第 2 版**（根上有 `progress_version: 2`）：建目录时就给任务列表里的每个任务在四张表里各写一格，还没有记录的写
 *   `"none_yet"`。少一张表、少一格都是坏数据，由 `resumeProgressProblems` 拒绝（D19.o），不当成「没问过」。
 * - **旧记法**（没有 `progress_version`，之前建的目录）：整张表不在＝无从确认，表在、没有这一格＝还没有记录。
 *   这种目录不换成第 2 版：该留白的地方是事实丢了，补上什么都是编的（D6.j、D6.m）。
 *
 * 用这几张表的地方一律经 `hasRecord` 与 `countSoFar` 看一格，**不要自己写 `i in 表` 或 `表[i] ?? 0`** ——
 * 前一种在第 2 版上把「还没有」读成「有」，后一种把字符串拿去做加法。
 */
export const PROGRESS_VERSION = 2
export const NONE_YET = 'none_yet'

/** 一张进度表：键是任务下标。旧记法里还没有记录的任务没有键，第 2 版里写 `"none_yet"`。
 * 写成索引签名而不是 `Record<number, …>`：两者对 TypeScript 是同一个类型，但值可以为空时形状快照用的生成器把后者错写成数组（ADR-246）。 */
export type ProgressTable<V> = { [index: number]: V | typeof NONE_YET }

/** 新建任务的四张表：每个任务一格，都写明「还没有记录」（D6.ac） */
export function freshProgress(taskCount: number) {
  const table = (): ProgressTable<number> =>
    Object.fromEntries(Array.from({ length: taskCount }, (_, i) => [i, NONE_YET]))
  return { progress_version: PROGRESS_VERSION, offsets: table(), answered: table(), found: table(), pages: table() } as const
}

/** 这个任务在这张表里有没有记录。表整张不在时该怎么读由调用方先判，这里不替它答。 */
export const hasRecord = (table: ProgressTable<unknown>, i: number): boolean =>
  i in table && table[i] !== NONE_YET

/** 接着往上加时的起点：还没有记录的从 0 数起。`found` 的 `null`（注定不全）不能走这里，调用方先判（D6.l）。 */
export const countSoFar = (cell: number | typeof NONE_YET | null | undefined): number =>
  typeof cell === 'number' ? cell : 0

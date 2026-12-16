/**
 * 给评审者的开工须知（`REVIEW.md`）里的链接都指得到（ADR-271，还 ADR-83「`REVIEW.md` 里的指针没有任何东西核」）。
 *
 * `REVIEW.md` 只做转发：它点名的文件、小节、决策记录都写成 Markdown 链接，文件后面带标题锚点的指一节。
 * 链接指不指得到，交给现成的本地链接检查 `remark-validate-links`（remark 生态的插件，GitHub 同一套标题锚点规则）：
 * 文件不在、锚点在那份文件里找不到对应的标题，它都报。这里不自己认写法、不从散文里猜哪句话是指针。
 *
 * 经 `unified-engine`（remark 命令行用的同一个引擎）跑：插件在引擎里会把被指到的 Markdown 文件自己加进来读标题；
 * 单拿 `remark().process()` 跑一份就没有这一步，只核得了文件在不在（需求测试钉着）。
 * 报出来的问题只取 `REVIEW.md` 自己的那几条（被指文件里的链接不归这道检查管）。
 *
 * 拦不住的：没写成链接的点名（散文里的文件名、反引号里的路径、书名号里的节名）不核；被指的那一节内容改了意思而标题没改。
 * 这些仍靠评审读，见 ADR-271「拦不住的」。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { remark } from 'remark'
import remarkValidateLinks from 'remark-validate-links'
import { engine, type Context } from 'unified-engine'

/** 被核的文件 */
export const REVIEW_FILE = 'REVIEW.md'

/**
 * 核 `root` 下的 `REVIEW.md`：返回每一处问题一句话；链接都指得到时返回空数组。
 * `REVIEW.md` 读不到、检查工具没处理到它，都算问题（不当成「没有问题」）；工具自己抛错就照样抛出去。
 */
export async function reviewLinkFaults(root: string): Promise<string[]> {
  const reviewPath = resolve(root, REVIEW_FILE)
  try { readFileSync(reviewPath, 'utf8') } catch {
    return [`${REVIEW_FILE} 读不到：它点名的文件、记录与小节无从核起（ADR-271）`]
  }
  const vfiles = await new Promise<Context['files']>((done, fail) => {
    engine({
      processor: remark(), cwd: root, files: [REVIEW_FILE], extensions: ['md'], detectConfig: false, detectIgnore: false,
      // 插件的参数类型与引擎声明的通用插件类型对不上（两边各自的类型包），运行时就是它要的那一对
      plugins: [[remarkValidateLinks as never, { repository: false }]], out: false, output: false, silent: true, color: false,
      // 不往终端写：问题收齐后交给调用方打印
      reporter: () => '', streamError: { write: () => true } as unknown as NodeJS.WritableStream,
    }, (err, _code, context) => err ? fail(err) : done(context?.files ?? []))
  })
  const review = vfiles.find(f => resolve(f.cwd, f.path) === reviewPath)
  if (review === undefined) return [`${REVIEW_FILE} 没被链接检查处理到（ADR-271）`]
  return review.messages.map(m => `${REVIEW_FILE} 第 ${m.line ?? '?'} 行的链接指不到：${m.reason}`)
}

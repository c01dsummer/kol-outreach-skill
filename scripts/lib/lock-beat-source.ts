/**
 * 任务目录锁的心跳线程跑的那一段代码（ADR-263、ADR-264）。单放一份、不 import 任何东西：
 * `task-lock.ts` 拿它起线程；观察器（`scripts/check/observer-preload.ts`）拿它逐字比对、只放过这一种线程 ——
 * 它只读写、碰锁文件与排队条，不连网；观察器的设施清单（`observer-run.ts` 的 `facilityFiles`）记着这一份的 SHA256。
 */
// 心跳线程：只用 Node 自带的模块、不经 tsx，以一段代码直接起。主线停在等锁、忙着算东西时它照跳。
export const BEAT_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')
const watched = new Map()
parentPort.on('message', m => { if (m.drop !== undefined) watched.delete(m.drop); else watched.set(m.file, { ...m, off: new Int32Array(m.off) }) })
// 主线放锁、撤排队条时先在共享的那一格里记下「不跳了」，再删文件
const dropped = w => Atomics.load(w.off, 0) === 1
setInterval(() => {
  for (const [file, w] of watched) {
    // 记下了就不当成被人接手、也不补回去
    if (dropped(w)) { watched.delete(file); continue }
    let now = null
    // 只有「文件不在」算没了；别的读错（文件句柄用完、盘一时出错）这一跳先不判，下一跳再看
    try { now = fs.readFileSync(file, 'utf8') } catch (e) { if (e.code !== 'ENOENT') continue }
    if (now !== w.text) {
      // 读之前主线可能刚记下「不跳了」、删了文件：读完再看一眼那一格，记下了就是自己放的，不是被人接手、也不补
      if (dropped(w)) { watched.delete(file); continue }
      if (w.kind === 'lock') { try { fs.writeSync(2, w.lost) } catch {} process.kill(process.pid, 'SIGKILL') }
      if (now === null) {
        try { fs.writeFileSync(file, w.text, { flag: 'wx' }) } catch {}
        // 补的那一刻主线可能正好撤了排队条：补完再看一眼，撤了就把刚补的删掉，不留下一张没人跳的排队条
        if (dropped(w)) { try { if (fs.readFileSync(file, 'utf8') === w.text) fs.unlinkSync(file) } catch {} watched.delete(file) }
      }
      continue
    }
    try { const t = new Date(); fs.utimesSync(file, t, t) } catch {}
  }
}, workerData.beatMs)
`

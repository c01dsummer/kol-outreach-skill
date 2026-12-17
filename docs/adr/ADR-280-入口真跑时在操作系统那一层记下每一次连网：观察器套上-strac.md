# ADR-280 入口真跑时在操作系统那一层记下每一次连网：观察器套上 strace

- 日期 · 2026-12-17 · 还 ADR-279 第五节三张欠条：「绕开 fetch 与观察器接口的直连运行时看不见」（扩范围）、「产品入口连了别家时报错看不出是连了别家、认证里也没有这一种对照」（扩范围）、「判的一侧不再核一遍事件里的 origin」（登记，本条碰到了它的重启条件）
- 类型：测试补缺（产品行为不变：没有改产品代码，只让观察器与假供应商多看几样、多一组需求测试）
- 触发它的事实：ADR-279 那条 PR（#610）合入后，需求所有者 2026-12-17 17:18（UTC）在决策卡「现在就另开一条，做『在操作系统那一层看连接』吗？」上选「现在开」
- 冲击的需求：S1「不发送邮件」（其中 S1.a「代码里没有发信调用」多一组运行时的认领与负片；字面不变）
- 决定人与时间：需求所有者，2026-12-17 17:18（UTC）
- 结论：**采纳**。零请求观察器起入口时在 bwrap 外面套一层 strace（Linux 上看进程系统调用的标准工具），入口进程树每一次建套接字、连接、发包都由内核停下来交给它记；记录里有本机进程间（AF_UNIX：匿名的、抽象地址，以及往有路径的地址连、发而内核答「没有这个文件」的）与问网卡（AF_NETLINK）以外的套接字或地址，这一跑判观察器故障，原因第一句写「入口绕过观察器连了网络（操作系统那一层记下的）：连 127.0.0.1:9」这样连到了哪儿。沙箱另起用户命名空间，入口碰不着 strace 打开着的记录；strace 当场拒掉 `io_uring_setup`，绕开网络调用的那条路走不通。认证时断网里那个探针也套着 strace 跑，记录里要看得到它连受控目标那一次，不然认证不成立。零请求观察器那四个以外的五个入口（与 render）在需求测试新组 `s1-runtime-direct` 里各套着 strace、在同一种断网沙箱里真跑一次。观察器与假供应商比 origin、写 stderr、退出进程，都改用加载那一刻抓住的原装函数，入口后来改 `URL` 原型、换 `process.exit` 骗不过去。脚本只许连一处时请求去了别处，原因第一句写明去了哪儿；判的一侧也拿事件里记的去向再对一遍脚本
- 同类：ADR-279（经 `fetch` 的那一半，本条补它第二节说看不见的那几样）；ADR-278（语法树那一半）；ADR-70（零请求观察器；本条只在它外面多套一层记录、沙箱多一个用户命名空间、认证多三条对照，叫停的路不变）
- 理由：观察器换掉的是 `fetch`、`net`、`dgram`、`dns` 这几个 JS 接口，入口不经它们（把名字拆开拼、取到 Node 内部建 TCP 的绑定）就看不见；在 JS 里再多拦几处，总还有下一处。系统调用是所有连网办法最后都要经过的那一道，内核在那里记下的就是真发生的，不靠猜写法。业界同样的做法：strace 记网络调用（`-e trace=%network`，本条照用这一类，不手写调用名）是查程序连了哪儿的常规办法；构建系统查「构建里有没有偷偷联网」也在这一层看。不加 npm 依赖，CI 多装一个系统包 strace
- 连带改动：`scripts/check/observer-rule.ts`（`STRACE_ARGS`、`LOCAL_FAMILIES`、`noSuchSocket`、`readTrace`、`straceString`、`traceCertProblems`、`withTrace`、`originOf`；`sandboxArgs` 加 `--unshare-user`；`answer` 比 origin 改用 `originOf`；`judgeRun` 写明去了别处；`scripted` 核事件里的去向）；`scripts/check/observer-run.ts`（认证找 strace、记它的身份、探针套着跑；起入口套着跑，记录写在沙箱外的临时目录、抄一份 `connections.txt` 进证据目录；对照夹具多 `direct`、`tamper`、`elsewhere` 三种；`sandboxWorks` 给自检问「入口那一整套起不起得来」；`entrySandbox` 把入口那一套布局交给 `s1-runtime-direct`）；`scripts/check/observer-preload.ts`（地址只取一次、用原装的 Request 读取器、origin 用原装的算、去了别处时叫停那句写明；叫停用原装的退出函数）；`scripts/check/observer-cert.ts`（三条新对照）；`scripts/check/selfcheck.ts`（`observer-cert-entry` 改问 `sandboxWorks`、项数随认证改）；`scripts/check/fake-fetch.ts`（原装的 URL、stderr、退出）；`.github/workflows/check.yml` 三个 job 各加「装 strace」一步、`scripts/check/shard-load-rule.ts` 钉死的那份同改；`scripts/test.ts`（新组 `h-observer-trace`、`s1-runtime-direct`；`h-observer-rule`、`h-observer-preload`、`h-observer-spawn-cert`、`h-observer-spawn-run`、`s1-runtime-origin` 加断言；假 bwrap 旁多一个假 strace）；`scripts/check/mutations.json` 新加的负片编号 M-H280、M-S1-bk 起，几条旧负片跟着改锚点与点名的断言名；`docs/requirements.json` S1 的 `adr` 加本条；ADR-279 末尾三行已还；ADR-222 末尾一行已还；白话目录加一行、改 ADR-279 那一行；`docs/SYNC.md`、`docs/ARCHITECTURE.md` 各改一行；`scripts/check/launches.json` 重写；观察器重新认证（第八节）

## 要用到的事实，各找谁要

| 要用到的事实 | 找谁要 | 给机器读的还是给人看的 |
|---|---|---|
| 入口进程树建了哪些套接字、连了哪儿、往哪儿发了包 | 内核：strace 6.8 照 `STRACE_ARGS` 跟着 bwrap 与它起的全部进程、线程，记哪些调用见下一行；判的是 strace 自己解出来的套接字族与地址里的 `sa_family`，不按主机名猜 | 机器 |
| 跟哪些调用 | strace 自己维护的 `%network` 一类（所有网络相关的系统调用）加 `execve`；`io_uring_setup` 由 strace 注入「没有这个调用」拒掉 | 机器 |
| 哪几种套接字不算连网 | 本机实测（2026-12-17，Linux 6.18，bwrap 0.9、node 22.23.5、tsx 4.23.12）：bwrap 建沙箱时用 AF_UNIX、AF_NETLINK；观察器查网卡用 AF_NETLINK；tsx 加载器连 `/tmp/tsx-0/` 下自己的 AF_UNIX 管道。断网沙箱里抽象地址随网络命名空间隔开、`/tmp` 是这一跑新挂的空目录；有路径的 AF_UNIX 地址不看路径在哪儿，看内核这一次怎么回（strace 写在行尾的返回值）：答「没有这个文件」（`ENOENT`）就是那条路径上什么也没有；连上了、发出去了、被拒、没权限都算碰到了沙箱外可能替入口连网的服务（解析域名的缓存这一类），算连网。被打断的那一次等接上那半行的返回值，到记录末尾也没接上的算连网。实测里有路径的那几次（tsx 的管道、`/var/run/nscd/socket`）都是「没有这个文件」 | 机器 |
| 入口够不够得着 strace 的记录 | 内核：独立复核第 1 轮实测，以 root 跑、沙箱不另起用户命名空间时，入口经 `/proc/<strace 的进程号>/fd/<号>` 改得着记录；另起用户命名空间以后内核拒绝（认证 `tamper` 对照、`s1-runtime-direct` 的改记录玩具每跑一次就问一次） | 机器 |
| 这一跑真被跟上了 | 记录里有 node 成功起来、参数里带着这个入口的那一行 `execve` | 机器 |
| strace 在这套布局里真看得见连接 | 认证时断网里那个探针套着同一份参数跑，记录里要有它连受控目标那个端口的 `connect` | 机器 |

## 一、观察器那一侧

**套在哪儿。** strace 在沙箱外面、bwrap 前面：`strace <参数> -o <临时文件> -- bwrap <布局> -- node … <入口>`。记录先写在沙箱外的临时目录里（沙箱的 `/tmp` 是新的空 tmpfs，只绑入口的当前目录与证据目录），读回来再抄一份进证据目录的 `connections.txt`。挂载上看不见还不够：沙箱挂了 `/proc`、没隔开进程号，入口能顺着父进程经 `/proc/<进程号>/fd` 打开 strace 正写着的记录（独立复核第 1 轮以 root 跑实测改成过「观察成立」）。所以沙箱另起用户命名空间（`--unshare-user`），内核不让里面的进程碰外面进程打开着的文件；认证多一条 `tamper` 对照，每次认证都实跑一次这个骗法：夹具顺着父进程找到 strace、去开它打开着的文件，自己报找没找到、内核拒没拒，认证只认「拒了」（没找到、没试到都不算这条成立）。对照只做经 `/proc/<进程号>/fd` 改写这一种手法：挡住它的是用户命名空间这道通用的内核检查（里面名义上的 root 在宿主上没有真权限），独立复核第 2 轮另以 root 试了卸掉盖在记录目录上的那层、把宿主根绑进沙箱再读，同样被拒。不是 root 时 bwrap 本来就另起用户命名空间，这条对照去掉参数也不会红，那一半由参数断言守。strace 的退出码与信号照搬被跟的那一个，原来按退出码、信号判的路不变；`--kill-on-exit` 让入口杀掉 strace 时自己也跟着死，这一跑变成信号故障，不会悄悄脱离跟踪。入口的上一级是 bwrap，它是 strace 起的第一个进程，进程号从记录的第一行 `execve` 读（原来是 `spawnSync` 交回的那个，现在那是 strace 自己）。

**怎么判。** 原来的判定照旧走完，再叠一层（`withTrace`）：记录里有连网的，原来判成立的改判观察器故障，原因第一句写明连到了哪儿；原来已是设施故障的（没装上观察器、被信号打死……）保留原来那一因，连到了哪儿补在原因后面（最早坏的是哪一样，因由就是哪一样：没装上观察器时请求本就没人拦，夹具里真 `fetch` 去解析域名会建一个 AF_INET 套接字）；没有记录、或记录里没看到入口起来，原来判成立的也不算。冻结的独立黑盒测试包照旧把它报成设施故障，原因那一句就是这里写的。

**记录没读回来。** 放记录的临时目录建不出来时入口不起，判隔离那一层的设施故障；入口跑完了、读回或抄存记录时出错，这一跑判观察器故障，原因第一句写明出了什么错 —— 两种都交回判过的结果，不把异常抛给调用方、连已经跑过的那一跑一起丢掉。

**认证。** 找不到 strace 就认证不成立（「记不了入口真连了哪儿」）。strace 的路径、字节的 SHA256 与版本进认证的身份。断网里那个探针套着 strace 跑，记录里要看得到探针起来、连受控目标那个端口的那一次（`traceCertProblems`）。整份认证（`observer-cert.ts`）多三条设施故障对照：`direct` —— 对照夹具把名字拆开拼、经 Node 内部绑定直连本机 9 号端口、吞掉失败、照常以 0 收尾（ADR-279 独立复核第 1 轮实测的那条路），要判观察器故障、原因写明「连 127.0.0.1:9」；`tamper` —— 照 `direct` 连完，再顺着父进程去改 strace 打开着的记录，要改不着、照样判观察器故障；`elsewhere` —— 脚本照产品入口那样只许连 TikHub，请求路径对得上、主机换成别家，要判观察器故障、原因第一句写明只许连 TikHub、去了别家的哪儿。

**去了别处的那一句。** 脚本写了只许连的那一处、请求去了别处时，判定的原因写「请求去了只许连的 https://api.tikhub.io 以外的地方：<去的那一家>，观察器叫停了入口」；预加载叫停那一行同样写明。去的是那一处、只是路径不在脚本里的，照旧说脚本外。判的一侧另拿事件里记的去向对一遍脚本：去了别处却被答了（预加载比错了），判观察器故障。

## 二、另外五个入口

翻页探针、人工反馈模板、发件人、校准版本、经验库不在观察器那四个里，平时只在脚本自检的假供应商下跑，假供应商只换 `fetch`。需求测试新组 `s1-runtime-direct` 在真 strace 下、入口用的那一套沙箱里（与观察器同一份布局，`entrySandbox`；放记录的目录不在里面）各真跑一次（render 先跑，人工反馈模板要读它存下的候选轮次），假供应商接着 `fetch`，判记录里一次连网也没有、入口都照常收尾。要跑哪几个入口是手写的一张，另一条断言拿它加上观察器那四个去对 `package.json` 里用户会跑的全部入口，多一个就红。同一组先跑五个玩具，确认这一套真的记得到、骗不过：经内部绑定直连；连完找到 strace 去改记录（要内核拒绝）；在子进程里连；经子进程调 `io_uring_setup`（要拿到「没有这个调用」）；顺着父进程杀掉 strace（被跟的入口一起死）。这一组要真 strace 与 bwrap：机器上没有就红在第一条（不跳过、不当通过）。

## 三、先动内建对象

观察器的判定文件与假供应商都由预加载在入口代码之前加载。它们在加载那一刻把 `URL`、`URL` 原型上读 origin 的那个函数、`Request` 读地址的那个函数、写 stderr 的函数、`process.exit` 与 `process.reallyExit` 抓下来，后面比 origin、叫停、退出都用抓下来的那一份（观察器叫停先走原装的 `exit`，退出时写 close 的回调照常跑；被换掉的 `reallyExit` 返回了，再直接调原装的那一个） —— Node 自己内部防用户代码改内建对象也是这么做的（primordials）。入口后来改了原型、换了全局的 `URL`、`console.error` 或 `process.exit`，骗不过这几处。

## 四、还看不见什么

- **只核跑到的路。** 同 ADR-279：没有哪个用例走到的分支，往哪儿连都没人看见。`s1-runtime-direct` 每个入口只跑一条最平常的路。
- **不经网络调用的连接。** 经 io_uring 提交的连接（Linux 的异步接口）不走网络那一类系统调用，strace 看不见那一次连接。入口不必带原生扩展也调得到它（独立复核第 1 轮实测：沙箱里有 python3 就行），所以不记、直接拒：strace 把 `io_uring_setup` 一律拒掉，拿不到 io_uring 就走不了这条路（`s1-runtime-direct` 实跑；node 22 默认不用 io_uring 读写文件，拒掉以后六个入口与认证都照常）。
- **Linux 以外。** strace 只在 Linux 上有。观察器本来就要 bwrap（只在 Linux 上），`s1-runtime-direct` 同样只能在 Linux 上过；Mac 上跑需求测试这一组是红的。
- **对照夹具与冻结套件里的对照用例不限 origin**（同 ADR-279），心跳线程里在做什么（ADR-264 那张）本条没有动。

## 五、死亡条件

> **什么条件下整个改写**：观察器换掉 bwrap、或不再只跑在 Linux 上（strace 套不上了，要换成那个平台上看系统调用的办法）；或 Linux 加了一种 strace 的 `%network` 不包括、又能建网络连接的系统调用（照 io_uring 的办法拒掉它，或换整个做法）。

> **什么条件下整个撤掉**：S1「不发送邮件」从需求里删掉，或取数改成不经网络。

## 六、欠条

本条不新挂欠条。初稿挂过一张「经 io_uring 或原生扩展发起的连接 strace 看不见」，独立复核第 1 轮实测它的两句前提不对（不要原生扩展也调得到；strace 自己就能拒掉），合入前已照第四节改成拒掉，那张撤了。

## 七、这条 PR 上响了的欠条

照三路欠条清点（`npm run -s adr-ledger` 全部条目分三段）与独立复核第 1 轮，见 PR 上的清点文件；按字面响了的：

- ADR-279「绕开 fetch 与观察器接口的直连运行时看不见」：还上。欠条原话的四样 —— 经内部绑定直连（第一节，认证 `direct` 对照）、先换 `process.exit`、改 `URL` 原型（第三节）、另外五个入口经 `net` 连（第二节）—— 都补上了，ADR-279 末尾写已还行。只核跑到的路那一条是 ADR-279 第二节另说的局限，不在这张欠条里。
- ADR-279「产品入口连了别家时报错看不出是连了别家、认证里也没有这一种对照」：还上（第一节「去了别处的那一句」与认证 `elsewhere` 对照）。冻结套件那一侧照旧报设施故障，原因那一句就写明了，冻结套件本身不改。
- ADR-279「判的一侧不再核一遍事件里的 origin」：本条改了 `observer-preload.ts` 答请求那一段，碰到了重启条件；顺手还上（`scripted` 核事件里的去向，负片 M-H280-l）。
- ADR-222「观察器认证探针与认证用的沙箱参数不同」（碰到 `observer-cert-entry` 组或 `sandboxArgs` 就响）：还上。自检那一组不再另问一句缩水的 bwrap，改问 `sandboxWorks` —— 与认证、入口同一份布局、套着同一套 strace，里面空跑一次 node。ADR-222 末尾写已还行。
- ADR-222「observer-cert-entry 在那台机器上为什么红」（碰到 `observer-cert.ts`、`certifyIsolation`、`sandboxArgs` 就响）：响了，这是第二次（ADR-279 那条已续挂过一次）。照 `process/6-INTEGRATE.md` 第 5 条只剩还上或交需求所有者收尾；那台机器上的事本条查不了，交需求所有者定（PR 正文「合入前要你知道的几件」）。本条把认证起不起得来改成问入口那一整套，正好堵上「探针与认证参数不同」那一条假红的路，但那台机器当时红在哪没人核过，不算还上。
- ADR-193 重挂的「记录里同时写着机制和与机制矛盾的结论」：不响。独立复核指出初稿同时写着「沙箱挂了 `/proc`、没隔开进程」与「入口改不着记录」，合入前已照机制改了（第一节），没有合入一份自相矛盾的记录（同 ADR-251 的先例）。
- ADR-278「要守的一整类名字落成手写清单」：不响。本条初稿有两张手写清单（`s1-runtime-direct` 跑哪几个入口、strace 跟哪几个调用），合入前都改掉了：入口那张由断言拿 `package.json` 对，多一个就红；调用那张改用 strace 自己维护的 `%network`。
- ADR-89「变异盖不住全部行为，没有东西在数」：字面响（本条加了负片）。ADR-278 已记它判了收尾、收尾行由别的改动写，本条不还不续挂。
- ADR-187 那张已还的「认证的指纹对不上时结论不能当认证过的」：本条改了认证过的设施文件，照 ADR-221 第三节重新认证（第八节）。

## 八、观察器重新认证

本条改了设施清单里的 `observer-rule.ts`、`observer-preload.ts`、`observer-run.ts`、`observer-cert.ts`，照 ADR-221 第三节在最后一个碰设施文件的提交的全新干净克隆里原样跑冻结命令。结果与新的设施文件表见下，替代 ADR-279 第七节那张。

在 `2371aa93` 的全新干净克隆里（CodeRabbit 第 2 轮后改了设施文件，见第九节，这是最后一个碰它们的提交）原样跑两条：`npm ci --prefer-offline --no-audit` 以 0 退出；`sh scripts/check/observer-cert.sh` 以 0 退出，22/22 项成立，被测提交 `2371aa93b4e55c0a831aebe191b6decc122fe927`、工作区干净。环境：Linux 6.18、Node v22.23.5（node 二进制 SHA256 `561c10bc8802df97ae95a19be97def3e3abfca249b755c34b93244622d06d4d2`）、tsx 4.23.12、bubblewrap 0.9.0（SHA256 `e318903862396f96de3df57264e0158682b952fd3fb53ac23d876413e7b30f71`）、strace 6.8（SHA256 `28f957c227012de0b18d1bd7fff2d396cb693ea60ed8013be68de071e84b5001`），以 root 跑。证据写在那台容器的克隆里（`/var/tmp/recert280/repo/output/kol21-observer-cert/`，容器回收后不在），`summary.json` 的 SHA256 `f53a1b1b4f16659c1557b4716a4c84117556b1c1d637c338a74d37ecb8364dc6`。

设施各文件（`2371aa93` 的树）：

| 文件 | SHA256 |
|---|---|
| `scripts/check/observer-rule.ts` | `451f5fe13bbdfdf2d7700316970606f3b0a0b5238dff08dbd9b591655e7022aa`（本条改） |
| `scripts/check/observer-preload.ts` | `ccc3e77fea8cfa6ba314996b9eced13b9ef92ef833b19eeb46c24a9f2be6e629`（本条改） |
| `scripts/check/observer-run.ts` | `738fc37aed0b17f0b1c660f026a82ff6a621d9f0ae7b8ce450b0d71d770a2400`（本条改） |
| `scripts/check/observer-cert.ts` | `49416d364b21c1e694239366dee179d368cb7379e52ca242838e6b4d6f6b91bd`（本条改） |
| `scripts/check/observer-cert.sh` | `fff95dc7a5a72d209ac6f4a204aa4b66a6319a30494154b92a262388b7ce027f` |
| `package-lock.json` | `e8de70294be99fdbb498a5582096db6954738c529232d42d3781d49ffcfa461f` |
| `scripts/check/start-process.ts` | `f7584a7729275d2f143c9faf96d0b9e3f4b3494c091903f36e175bb63b2fe64d` |
| `scripts/check/launch-count.ts` | `6b69560f583c364b3b3f10a8c602f3a08225f4753da443bca7caa610eab32b31` |
| `scripts/check/git-entry.ts` | `d114da5aeb5c181658edeefedaecf98e712698f384fb2f72b38ca1a7bfe028f9` |
| `scripts/check/git-config.ts` | `1a61c2eadcd745d969f3568faf809ece9d8585194b2d857b493a1862281c32f2` |
| `scripts/lib/lock-beat-source.ts` | `d270eba042df6c5e0b54c380488e9bc9fb2b44164bd51e052ff1457056121fc0` |

合入前若又改了清单里的文件，在最终 head 的干净克隆里重跑，并更新这张表。

## 九、CodeRabbit 第 2 轮：本机套接字改按内核回话判

第 1 轮与第 2 轮都打在同一处：有路径的本机套接字算不算连网，原来按路径前缀猜（沙箱自己 `/tmp` 底下的算本机，带 `..` 的不算）。第 2 轮指出宿主的仓库、node 挂在 `/tmp` 底下时，挂进来的目录里的套接字也落在 `/tmp` 前缀里。照同一处连着被打就重做的规矩，不再补前缀，改成看内核这一次怎么回（`noSuchSocket`）：只有答「没有这个文件」的不算，路径在哪儿、怎么拼都不看。`..`、软链、挂进来的宿主目录这几种原来要逐个补的，都不用再管。代价：沙箱自己 `/tmp` 里真有一个套接字、入口连上了，现在也算连网 —— 实测六个入口与认证里都没有这样的连接（有路径的那几次全是「没有这个文件」），以后有了，看到的是一条写明套接字路径的红，不是漏看。


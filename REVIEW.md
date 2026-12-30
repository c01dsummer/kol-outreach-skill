# 给评审者的开工须知

> **只做转发，不装规则。** 规则在 `process/`（通用）与 `docs/`（业务）——
> 往这里抄一份就多一份会漂的副本，这个仓库刚清掉 47 处（[ADR-82](docs/adr/ADR-82-可算的数不写输出：全仓扫出-47-处，36-处已经在说假话.md)）。
>
> 两处转发都指到这里：CodeRabbit 读 [`.coderabbit.yaml`](.coderabbit.yaml)，Claude 读 [`AGENTS.md` 的路由表](AGENTS.md#开工前按顺序读)。**改规矩只改被指的那几份。** 这里点名的文件、小节与记录都写成链接，`npm run adr` 用现成的链接检查核指不指得到（[ADR-271](docs/adr/ADR-271-评审须知里的点名写成链接，npm-run-adr-用现成的链接检.md)）；没写成链接的点名不核。

| 要评的 | 读 |
|---|---|
| 发现怎么分档、何时只登记不修、合并者核什么 | [`process/6-INTEGRATE.md`](process/6-INTEGRATE.md) |
| 一条测试算不算数（红→绿→变异；expected 不许来自运行结果） | [`process/4-VERIFY.md`](process/4-VERIFY.md) |
| 需求与判据能不能这么改（编号不改含义、不回收复用）；新加或改了的判据是不是只说一件事、该不该拆（[「拆到多细」那一问](process/1-REQUIREMENTS.md#验收标准是一组判据不是一段话)） | [`process/1-REQUIREMENTS.md`](process/1-REQUIREMENTS.md) |
| 这里哪些「通用最佳实践」是错的 | [`docs/CONVENTIONS.md`](docs/CONVENTIONS.md) |
| 模块边界与契约 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) —— **人维护；只有[顺序契约表](docs/ARCHITECTURE.md#顺序契约)点名的变异（[ADR-148](docs/adr/ADR-148-顺序契约表的字面绑定接进变异一步：点名的变异要在，file-要在.md)）与[模块锚点表](docs/ARCHITECTURE.md#模块锚点表)的路径两头（[ADR-292](docs/adr/ADR-292-架构说明的模块锚点表由-npm-run-adr-核路径两头都在，.md)）有机器核，别的当索引读别当证据读** |
| 某个决定为什么长这样；PR 新增了决策记录时，要不要提同类候选、怎么提 | [`docs/adr/`](docs/adr/) 与它的 [`README.md`](docs/adr/README.md)（索引；[「同类」一节](docs/adr/README.md#同类)） |

**这里特别在意的几条**：可算的数不许写进散文和注释，要么钉一棵不会再动的树、
要么只写命令不写输出（[ADR-73](docs/adr/ADR-73-一条讲写数要核正本的提交，自己带了个没核过的数.md)、[ADR-82](docs/adr/ADR-82-可算的数不写输出：全仓扫出-47-处，36-处已经在说假话.md)）—— 但**时间数不是树的函数**，钉了树也复现
不出来（[ADR-99 第一节](docs/adr/ADR-99-自检夹具成组选跑：省下四分之一，两条依赖边-tsc-看不见.md#一计时怎么报给-cpu给区间或者只写命令)：同一棵树的全链墙钟跑出过 603 s 和 788 s），计时要给抗抢占的
量（CPU 时间）与多次的区间；一句承诺往往有多份副本，改一处要点名逐个过、
不要 grep（[`docs/SYNC.md`](docs/SYNC.md)）；改 `process/` 的，逐句问「换个项目还成立吗」（同一份的[「一条判别规则」](docs/SYNC.md#一条判别规则)）；新写的文字，编号要紧跟白话、不写行号、新造的词进术语表（[`AGENTS.md`「汇报纪律」](AGENTS.md#汇报纪律)第 4、5 条、[`docs/GLOSSARY.md`](docs/GLOSSARY.md)）。每处要用到的事实问一句：**是不是自己从给人看的文字（名字、注释、排好版的输出）里推出来的，其实能直接问工具要确切答案**（[`process/3-BUILD.md` 第 8 条](process/3-BUILD.md#8-要用到的事实先写清楚找谁要能问权威的不从给人看的文字里推)，本仓库的权威见 [`docs/CONVENTIONS.md` 第 13 条](docs/CONVENTIONS.md#13-从给人看的文字里推事实--本仓库的权威各是谁)）；同一处连着两轮挑出毛病的，指出来，让作者改设计而不是再补（[`process/6-INTEGRATE.md`「同一处连着两轮」](process/6-INTEGRATE.md#同一处连着两轮被挑出毛病停手改设计)）。另外，没参与写的 Claude 做独立复核时，照原文提[第三层那两句话](process/README.md#第三层--只能靠自觉的部分--会因工具而异要承认)（[`process/README.md`](process/README.md)）；怎么问、作者怎么答、怎么记见 [ADR-272](docs/adr/ADR-272-第三层那两句话由独立复核照问，每问一次记一行，满二十行交需求所有.md)。

**四个坑**：中文文件名要 `-c core.quotePath=false`，否则 `git ls-files` 一个 ADR 都取不到；
可能是浅克隆而 `git log` 不会说它被截断；换个说法就躲过检索（搜关键词别搜整句，
搜全仓别只搜 `docs/`）；`npm run check` / `test` / `mutate` 会写覆盖记录文件，
核事实时它们不是只读命令。

> **看不见 diff 之外的东西时，说「我不知道」，不要补全。**
> 一条基于猜测的发现比没有发现更贵 —— 它要人花时间证伪。

# kol-outreach-skill

面向海外市场的 KOL 搜索与建联 Agent Skill，支持 TikTok 和 Instagram。

运营只需说明产品、目标市场、API 预算和目标人数，Agent 就能完成从产品理解到可发信名单的全过程，交付带语义匹配理由和个性化英文开发信草稿的分层名单。

**当前状态：历史真实调用曾跑通当时采用的 TikTok + Instagram 发现、资料补全与主页作品链路；其他端点、字段覆盖与媒体类型仍按各自证据说明。**

> 参与开发前请先读 [AGENTS.md](AGENTS.md)，它是本仓库约定的正本。

## 项目定位

这不是一个单纯的采集工具，也不是 KOL SaaS 的命令行版本。它解决的是运营真正需要判断的三个问题：

1. 应该找谁？
2. 为什么这个创作者适合当前产品？
3. 第一封建联邮件应该怎么写？

仓库的设计原则是：

> 护城河是判断力，不是数据获取能力。

API 负责提供候选数据，Agent 负责读懂产品、推导搜索策略、判断创作者内容是否匹配，以及写出有针对性的第一封邮件。

## 能做什么

- 根据产品描述或产品页理解品类和卖点
- 从品类、使用场景、竞品、目标人群四个方向生成搜索词
- 在放量前先采集小样，由用户确认搜索方向
- 从 TikTok 和 Instagram 搜索并补全创作者资料
- 根据 bio 和近期内容进行语义匹配，并输出可读的判断理由
- 结合硬指标与语义判断生成 A/B/C 分层名单
- 基于主页近期作品计算公开指标：Instagram 按端点返回的前最多 12 条作品取互动与活跃，播放类指标仅取确认视频；TikTok 仍按现有视频口径
- 用带同行依据的“受众质量风险”标记异常账号；高风险只降级复核，不自动删除
- 记录明确的合作报价并计算隐含 eCPM/eCPE；没有报价时不自动估价
- 为合适且有公开邮箱的 A 级创作者生成个性化英文开发信草稿
- 记录跨任务创作者状态，排除已联系或已屏蔽的人
- 输出 HTML、XLSX、CSV 和 JSON，支持断点续跑和预算控制
- 本地人工复评模板命令：基于已保存冻结池创建空表，显式追加保留已有作答
- 本地校准版本命令：按内容算出任务品牌校准的版本；校准改了而版本没换时，collect、enrich、render 会拒绝
- 展示人工审核覆盖、明确结论分母、拒绝原因及与 Agent 原判断的分歧

缺语义判断或评审所用品牌版本已过期的候选先进入基础 B。三个命令按任务级 Agent 评审正本和人工反馈重建当前判断；后续受众地域与公开风险规则仍可降级，地域规则仍可剔除。人工反馈与 Agent 原判断分别保留，人工采用不豁免已联系或已屏蔽过滤。

render 导出的 CSV/HTML 先按有效采用建议，再按原分层与分数排序；XLSX 保留 A/B/C 三表，各表内先按建议排序。旧列后追加评审字段，Agent 与人工分平台展示，来源和待重评状态可辨。

生产 HTML 默认显示全部交付候选，支持有效采用建议与 A/B/C 层级的交集筛选；缺席建议单列「未提供」，空集有提示，切换保留阅读位置与平台专属标签。全部仅指联系过滤后的交付名单。公共 `renderHtml` 只有同时选择 `{ mode: 'review', filters: 'dual' }` 才启用新视图；省略、空选项或仅 `review` 继续保留原单层视图（U9.a）。输出契约见 [输出说明](skill/references/output-format.md#html-报告)。

人工审核汇总按全部冻结的平台账号统计，保留原轮次与来源，位于 HTML 候选筛选之外；平台账号数不是独立人数，也不是本次可联系卡片数。`meta.json` 交付 `feedback_summary` 与完整 `review_rounds`，人工合格率和采用率分别只用自身明确 yes/no 为分母，未评与 unknown 分开，零分母不可计算。原因按账号去重计数，分歧对照 Agent 原判断，可能含历史判断；这不是准确率或真实效果改善结论。关键词表按原任务与平台另列全部冻结池的人工已审账号数，未知不补零。详见 [人工审核汇总](skill/references/output-format.md#人工审核汇总u11)。

完整工作路径如下：

```text
产品理解
  → 四维关键词策略
  → 小样试探与方向确认
  → 批量采集
  → 语义匹配与理由
  → 可选的主页公开指标与风险复核
  → A/B/C 分层与英文开发信草稿
  → 报告、表格和本地记忆
```

## 不做什么

- 不实际发送邮件，只生成草稿；用户自己接了邮箱工具并明说要放时，Agent 可以把草稿存进他邮箱的草稿箱，仍不发送（ADR-190）
- 不做 CRM 跟进、付款、寄样物流或投放效果归因
- 不主动索取发信结果；联系、回复和屏蔽状态由外部手动维护
- 不支持抖音、小红书、快手等中国大陆平台
- 不生成多语言开发信，目前仅支持英语

## 架构

仓库把“需要判断的工作”和“机械执行的工作”分开：

| 位置 | 职责 | 执行者 |
|---|---|---|
| `skill/` | 产品理解、关键词策略、语义筛选、分层判断、开发信写法 | Agent |
| `scripts/` | API 调用、分页、去重、预算、断点、计分和文件生成 | Node.js |

```text
skill/
├── SKILL.md
└── references/
    ├── product-intake.md        产品理解与信息收集
    ├── keyword-strategy.md      四维关键词与小样判读
    ├── semantic-fit.md          语义匹配、理由与分层约束
    ├── public-metrics.md        公开指标、风险与报价口径
    ├── outreach-draft.md        个性化英文开发信写法
    ├── memory.md                跨任务记忆与跨平台同人识别
    ├── output-format.md         交付物格式
    └── providers/
        ├── _interface.md        数据源适配契约
        ├── tikhub.md            默认数据源
        └── external-enrichment.md 第三方增强准入（当前无接入）

scripts/
├── probe.ts                     小样采集
├── collect.ts                   批量采集与断点续跑
├── enrich.ts                    主页公开指标与可续跑风险评估
├── render.ts                    计分、分层和交付物生成
├── feedback-template.ts         已保存冻结池的人工复评模板创建／追加
├── calibration.ts               任务品牌校准的内容哈希版本（calibration version）
├── sender.ts                    任务建好后补发件人姓名（sender_name）
├── lessons.ts                   复评经验库：列品类名、语义筛选前读、用户确认后写入（lessons）
├── lib/                         预算、邮箱、身份、记忆、CSV/XLSX 等
├── providers/                   数据源实现
└── check/                       纪律检查、变异测试、自检和审计
```

判断口径主要集中在 `semantic-fit.md`、`public-metrics.md` 和 `outreach-draft.md`。仓库已经定义数据源适配契约；当前执行入口只接入 TikHub，新增供应商仍需实现适配器并接入入口，但不需要改写下游判断和输出结构。

模块边界、哪几步的顺序有语义、Agent 与脚本之间的交接契约（退出码、字段归属、两个 creators 文件的分工）见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 数据源与数据边界

- **默认数据源：TikHub**，负责 TikTok 和 Instagram 的发现与资料补全
- **公开指标仍由 TikHub 提供**，只对语义筛选后的候选抓主页近期作品，不需要第二个 key
- **当前不接入任何外部增强供应商**；已评估的候选要么要求企业信息，要么缺少足够的主体、历史和方法验证
- 报告会明确标注邮箱未经验证、受众市场无法确认；公开风险不是假粉率，也不能代表实际带货效果
- TikHub 响应结构通过探测式解析兼容版本变化；识别失败时会暴露响应顶层字段，而不是猜测数据结构

## 五条不可突破的边界

1. 缺失数据不能用默认值伪造；“未查询”和“查询结果为空”必须可区分。
2. 开发信不能包含未经产品页证实的信息；未知内容必须保留占位符。
3. 未经用户确认不能超过 API 预算上限。
4. 已联系或已屏蔽的创作者不能再次进入名单。
5. 交付时必须明确说明哪些字段未经验证、哪些数据缺失。

详细定义和验收标准见 [docs/SPEC.md](docs/SPEC.md)。

## 快速开始

```bash
npm install
cp .env.example .env
```

在 `.env` 中配置：

```dotenv
TIKHUB_API_KEY=your_key
```

先运行不消耗 API 的完整检查：

```bash
npm run check
```

机械执行入口如下；正常情况下由读过 `skill/SKILL.md` 的 Agent 编排调用：

```bash
# 每个关键词、每个平台采集一页小样
npm run probe -- --config probe.json

# 方向确认后批量采集
npm run collect -- --config task.json

# 用户确认新的总预算后续跑，已完成关键词跳过
npm run collect -- --resume output/xxx --budget 3

# 人不够、要再多找：把目标人数调高到一共 80 人，接着往下搜（不加预算）
npm run collect -- --resume output/xxx --target 80

# 新任务建好后、Agent 评审之前：把品牌校准的手写版本换成内容哈希（不请求 API；没有品牌校准的任务不需要）
npm run --silent calibration -- version --dir output/xxx

# Agent 评审之前：看已有品类名，读同品类的复评经验（不请求 API；没有也照常往下做）
npm run --silent lessons -- list
npm run --silent lessons -- read --dir output/xxx --category 护肤

# 用户在对话里明确收下一条经验草稿后才写入（草稿是一个 JSON 文件）
npm run --silent lessons -- add --category 护肤 --entry draft.json --confirmed-by-user

# Agent 将语义判断保存至 agent-review.json 后，可选抓取主页近期公开指标
npm run enrich -- --dir output/xxx

# 公开指标预算用尽后，提高的是同一任务的总预算
npm run enrich -- --dir output/xxx --budget 3

# Agent 将判断和草稿保存至 agent-review.json 后，生成最终交付物并写回本地记忆
npm run render -- --dir output/xxx

# 本次改动开放：为已保存冻结轮次创建人工复评空表（不请求 API）
npm run --silent feedback-template -- --dir output/xxx

# 保留已有人工作答，只追加冻结池中缺席的平台账号
npm run --silent feedback-template -- --dir output/xxx --append

# 任务建好后才给的发件人姓名，补进 task.json（不请求 API）
npm run --silent sender -- --dir output/xxx --name "Eric"
```

各脚本将结构化结果写入 `stdout`、进度或诊断写入 `stderr`；机械消费使用 `npm run --silent` 去掉 npm 自身 banner。每次请求按固定端点价检查剩余额度；`--budget 3` 是总上限 $3。`--target 80` 是调高后的目标总人数，只用于 collect 续跑；不写人数、写法不对、比现在的目标小、已有的人已经够了、没有能接着搜的关键词或用在新建任务上时退出 `2`、不花钱不改任务，stderr 说明原因（不写人数时说出现在的目标、已采到的人数和还能接着搜的关键词个数，F10）。collect/enrich 额度不足且保存成功才退出 `3`；初始费用/输入问题退出 `2`，保存失败退出 `6`，供应商余额不足（402）退出 `5`，collect 达标停下退出 `4`，跨任务记忆读不出来退出 `7`，其他运行错误退出 `1`（四个入口共用一套，见 [ADR-193](docs/adr/ADR-193-四个入口的退出码按调用方该做的事分号.md)）。旧费用未知仍可导出及做零请求本地处理，不能靠增加上限补造历史账。费用契约见 [ADR-108](docs/adr/ADR-108-生产请求与输出统一使用逐端点费用账.md)。

自动化测试另有一套观察用的开关（契约 kol-test-observer/v1）：设了 `KOL_TEST_OBSERVER_EVENTS`（值是一个文件路径），collect、probe、enrich 会把观察用的记录写进那个文件，`stdout` 和 `stderr` 都不因此多写（只有那个文件打不开或写不进时，入口在 `stderr` 说明原因、以 1 退出）；这时当前目录里放了 `.kol-save-fault.json`，collect 会照它指定的保存点和次数，试着让那一次保存故意失败：注入了就在那个文件里写一条命中记录；到退出都没注入（没走到那一次，或控制文件不合格）就写一条未命中记录。平时不用设、也不应该放这个文件；格式与规则见[输出说明](skill/references/output-format.md#测试观察用的记录文件与保存失败注入契约-kol-test-observerv1)。

probe 与 collect 要求 `tasks` 至少包含一个任务，每项明确写出非空白 `keyword`、四维之一的 `dimension` 和 `tiktok`/`instagram` 的 `platform`。坏任务与 IG 路线问题会带文件路径一起报告，退出 `2`，不请求或写任务文件；`as_hashtag` 只能缺席或为布尔，非布尔同样前置拒绝并报告原任务序号、字段与 JSON 原值（D15.n）；任务对象上只认 `keyword`、`dimension`、`platform`、`ig_route`、`as_hashtag`，别的键（包括拼错的）同样前置拒绝并报告任务序号与字段名（不写读到的值），旧任务目录续跑时也一样，改 `task.json` 里那些键即可（D16.r–v，任务对象上认不得的字段）；旧任务续跑（含 `--budget`）同样整表检查，不补默认字段、不跳过坏项（D16）。

`market` 须为非空白字符串，collect 的 `target_count` 须为有限数；合规原值保留，不另加国家或人数范围限制。新 collect / probe 仅在市场缺席时用 US，并在 stderr 说明默认；新 collect 仅在人数缺席时用 50，probe 不校验人数。显式 null 不算缺席，旧任务缺任一字段直接拒绝。字段问题按输入路径与任务、路线问题一起报告（collect 的 CLI 预算及新建预算须合规），退出 `2`，不建任务目录、不写任务、不预留、不请求；改额续跑也保留原 task.json（D17）。配置文件里同一个对象把同一个键写了不止一次（`budget_usd` 写了两个数、某个任务里 `keyword` 写了两次）时读入只留最后一处，collect --config 与 probe 把它与上面这些问题一起报告，按先后列出每一处原文，同样退出 `2`、不开账不请求（D28）。配置根上可选的 `sender_name`（发件人姓名，给 Agent 写开发信署名用）出现时须为非空白字符串，collect 新建时原值存进 `task.json`、续跑原样保留，缺席不补；任务建好后才给的用 `npm run sender -- --dir <dir> --name <姓名>` 补进，只换这一个键（保存时 `updated_at` 照例刷新；不要与同一任务的 collect、enrich、render、`calibration version` 或另一条 sender 同时运行，后写的会盖掉先写的，D30.g、D30.h）；不合规同样退出 `2`、不开账不请求（D30）。

collect 续跑还会先检查 `task.json` 的已完成索引和分页统计；损坏时指出文件及字段，退出 `2`，不改写原文件或发请求。旧目录缺少整张统计表可继续，缺失仍保留为历史未知（D19）；带 `progress_version: 2` 的新目录给每个任务都写一格，没搜过写 `"none_yet"`，缺表缺格都算损坏（D19.p）。同一个进度键（已完成索引或某张统计表里的同一项）在文件里写了不止一次也算损坏，stderr 按先后列出每一处原文（数字与字符串照原文，对象与数组只标出 `{…}`、`[…]`，那几处要到 `task.json` 里看；D19.k–l）；enrich 与要写盘的 `calibration version` 遇到同样的重复也退出 `2`、不写回（D19.m–n）。进度以外的位置写重复也一样：`task.json` 任一层同一个对象里同一个键写了不止一次（`tasks` 写了两遍、`requests` 写了两个数、某个任务里 `keyword` 写了两次），collect 续跑、enrich、render 与 `feedback-template` 都在任何写入与请求之前退出 `2`，要写盘的 `calibration version` 同样退出 `2`，按先后列出每一处原文（D27）。render 导出前也检查已完成索引和分页统计（与上面 collect 续跑同一判据，含进度键写重复），损坏时同样退出 `2`，不写名单、交付物与跨任务记忆，报告里不会出现由坏统计印出的 `Infinity`（D19.h–j）。

collect、enrich、render 在改预算、预留、请求或交付写入前校验 Agent 正本、冻结来源及已有人工反馈。读取失败、坏 JSON、游离账号或冲突人工行会指出实际文件和位置，以退出码 `2` 拒绝；正本真实保存失败退出 `6`。只确认 `creators.raw.json` 路径缺席时才使用旧名单的采集证据，已有坏原件不能当作缺席；enrich 和 render 不改写采集原件或人工表。

`feedback-template` 只接受必填一次 `--dir` 和可选一次 `--append`，相对目录按调用 cwd 解析。只读校验任务（task.json 里有写重复的键也退出 `2`，D27.d）、已保存正本及冻结来源，要求完整 `creators.json` 数组；raw 仅真缺席时回退，合法直接关联由完整旧名单及 raw 提供。正本缺席时先由既有生产命令保存真实轮次，模板不迁移或冻结。默认已有人工文件均退出 `2` 防覆盖；显式追加先校验完整原表，保留旧字节，新账号七个人工字段全空，同账号不重复加行。合法无新增返回 `unchanged` 且实际不保存；其他输入问题退出 `2`，实际保存失败退出 `1` 并保原件，均无成功 JSON。成功 JSON 的 `file` 为绝对路径、`status` 为 create/append/unchanged、`added_accounts` 为新增平台账号行数。命令只保存人工目标，不改任务、名单、正本、raw、报告、memory 或费用账，不要求 key 或可付费账。填写与追加边界见[输出说明](skill/references/output-format.md#人工反馈模板d23d24d26)；生产 HTML 的默认全部与双筛选按 U10 启用，人工审核汇总及关键词按原任务、平台分列的冻结人工已审人数见同页 U11 说明。

`calibration version` 只接受子命令 `version` 和必填一次 `--dir`，相对目录按调用 cwd 解析，只读写 `task.json` 的 `brand_calibration`：先按 D20.a 校验结构，合规时对除 version 外的全部内容按规范化 JSON 算 SHA256，只把 `version` 换成 `sha256:` 加 64 位小写十六进制再保存（`updated_at` 照例刷新），原 version 是手写标签或与内容不一致都照换（task.json 里有写重复的键时除外，见下）。已一致返回 `unchanged` 且实际不保存；任务没有品牌校准返回 `absent`，不生成校准或版本、不写盘。成功 JSON 的 `file` 为绝对路径、`status` 为 written/unchanged/absent，前两种带 `version`。参数不对、读不到任务、结构不合规，或要写盘而 task.json 里有写重复的键（D19.n、D27.c）退出 `2` 并指出问题，保存失败退出 `1` 并保原件，均无成功 JSON。保存经同一条任务写盘路径：按规范化 JSON 比较其余内容不变、数组顺序保留（D20.q）；费用字段以外、读入后没被改动的数字今天照原文写回，`1e400` 这类读不出精确值的不再写成 `null`（[ADR-138](docs/adr/ADR-138-整份写回-taskjson-时读入后没改动的数字照原文写回，坏断.md)；判据只担保续跑进度五张表，见 D19.g —— 校准里的这类数字只靠实现，D20.q 不保证）；对象键的先后不保证。命令不请求、不要求 key 或可付费账，不加锁，不要与同一任务的 collect、enrich、render 同时运行；已有评审的旧任务换成哈希版本后内容没变也会全部待重评，所以只在新任务评审前、或原地改完校准后运行（D20.k–D20.u、[ADR-136](docs/adr/ADR-136-校准版本改由命令按内容算出，原地改校准的流程保留.md)）。

render 导出同样要求 `task.json` 至少保留一项合规搜索任务。任务文件读不到、JSON/根对象形状不合规或任务列表不合规时，报告路径和具体问题并退出 `2`，不改写或创建名单、交付物与跨任务记忆（D16.n–q）。`done` 与分页统计损坏时同样如此（D19.h–j）。需按原搜索配置恢复或修正真实任务记录，不能任意添加关键词冒充搜索范围。

`memory/creators.json` 读不出来时（多半是手改 `contacted` 时改坏了），`collect.ts` 以退出码 `7` 结束且**不产出名单** —— 那个文件记着谁已经联系过，读不出来就无法保证不重复打扰。采集结果与预算状态完好，**已经抓到的不会重抓**；但续跑要不要花钱取决于活干完没有 —— 关键词全跑完、profile 也全补完才是零请求；有待查项还须费用状态允许付费，`stderr` 会说明剩余量及阻止原因（**别把它简化成「续跑免费」**）。确实需要在这种状态下拿名单，显式加 `--ignore-memory`，`meta.json` 与报告会声明本次未做去重（见 `docs/adr/` 的 ADR-15、ADR-25）。

`render.ts` 每次重导出也会按当前记忆复核主账号及历史关联的账号；本次候选没有带关联字段时，仍沿记忆中的同人关系查已联系状态。记忆不可用时默认退出 `7`，保留旧交付；只有明确接受未去重风险时才在 render 命令上加 `--ignore-memory`，并在任务状态、`meta.json` 和报告中声明。

## 交付物

每次任务生成一个独立目录：

```text
output/{product}-{timestamp}/
├── report.html        单文件可读报告，支持分层切换和草稿复制
├── kol.xlsx           A/B/C 分 Sheet 的 Excel 名单
├── kol.csv            适合脚本和其他工具读取的完整单表（可能被当成公式的文字格多一个 '，逐字原值读 xlsx）
├── mailbox-drafts.json 存进用户自己邮箱用的逐封清单：收件人、主题、正文和该怎么办（U14）
├── creators.json      最终筛选后的结构化名单与当前评审投影
├── creators.raw.json  原始采集累加器，断点续跑时只增不减
├── agent-review.json  Agent 判断、平台账号别名与冻结候选轮次的正本
├── manual-feedback.csv 人工反馈原作答（模板命令创建／显式追加，报告只读）
├── enrichment.json    分平台公开样本、指标、报价和查询状态（运行 enrich 后）
├── lessons-read.json  语义筛选前读了哪份复评经验、读到哪几条（运行 lessons read 后）
├── task.json          采集状态、费用账、请求数和断点信息
└── meta.json          平台、费用、分能力状态、人工审核汇总与冻结轮次、数据边界
```

其中：

- HTML 报告完全内联，不依赖外部样式或脚本
- CSV 使用 UTF-8 BOM 并正确处理逗号、引号和换行；可能被表格软件当成公式的文字格前加一个 `'`
- XLSX 始终包含 A/B/C 三个 Sheet，包括空分层
- A 级候选附带可复制的英文开发信草稿
- 公开指标按平台显示；跨平台创作者不会把两边粉丝和播放量混算
- 活跃标签按采样时最后一次发布分为 active / cooling / dormant，仅提示、不改变分层
- `meta.json` 分别统计各能力的 measured / unavailable / unqueried

## 质量保证

需求的机器可读正本是 `docs/requirements.json`，`docs/SPEC.md` 中的表格由它生成。有多少条需求、其中几条是红线，跑 `npm run audit` 会打印 —— 这里不写数，写下来就是一份没人核的副本。

```bash
npm run check
```

完整检查有哪几步，正本是 `package.json` 的 `check` 脚本（人话版在 `AGENTS.md` 的「检查命令」那一行）。这里不抄 —— 抄一份就是一份会漂的副本，而它已经漂过一次：ADR-77 撤掉纪律 lint 之后，这句话在主干上说了一段时间的假话。CI 跑的是同一组步骤，只是变异那一步分到几台 runner 上（份数见 ADR-262），与其余各步并行跑、不再排在自检之前（ADR-197）—— 推到 `main` 时，以及每个 pull request 上（`.github/workflows/check.yml`；**既不在 `main`、也没开 PR 的分支不跑**，代价与理由记在 ADR-97）。

## 当前已知边界

当时采用的双平台路径曾跑通，接口覆盖与最终名单、开发信的效果仍有待验证：

- collect/enrich 请求前保存费用预留；强制中断留下未结项会阻止付费与改额。费用终态已存但业务响应未存时仍可能重查，不保证断电或多个写者，见 [ADR-109](docs/adr/ADR-109-任务请求前持久保存费用预留.md)
- 首轮 Reels 小样本的 Instagram 入围人数较少；跨品类质量、其他发现路径与分页收益仍未充分验证
- 跨平台同人识别的真实样本仍然不足
- 单关键词采集四页是否足够，还缺少衰减数据
- 语义筛选相比静态评分能提升多少，尚未完成盲评
- 开发信草稿的实际可用率和回复率，需要真实发信数据验证
- 公开信号风险逻辑已经实现，但识别真实受众质量的准确率尚未用已知样本盲评
- 竞品关键词容易带来品牌官方号、经销商和已签约创作者，当前权重可能偏高

这些问题保留在 [docs/SPEC.md](docs/SPEC.md) 的“尚未确定的”部分，不会被实现层用默认答案掩盖。

## 关键文档

| 文档 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | 仓库约定正本与开工路由 |
| [skill/SKILL.md](skill/SKILL.md) | Agent 的触发条件和完整执行方式 |
| [docs/SPEC.md](docs/SPEC.md) | 需求唯一来源、红线和验收标准 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 模块边界、顺序契约和 Agent 与脚本的交接契约 |
| [docs/CONVENTIONS.md](docs/CONVENTIONS.md) | 本项目中特别容易违反红线的实现习惯 |
| [docs/business-requirements.md](docs/business-requirements.md) | 用户痛点、目标与业务论证 |
| [docs/data-source-strategy.md](docs/data-source-strategy.md) | 数据源比较和选型依据 |
| [docs/adr/](docs/adr/) | 架构与产品决策记录，一条一个文件 |
| [docs/SYNC.md](docs/SYNC.md) | 需求变动时需要同步的文档和实现 |

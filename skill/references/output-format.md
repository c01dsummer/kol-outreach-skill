# 输出格式

> 相关需求：**U9.a** 公共格式默认兼容 · **U2** HTML 单文件不依赖网络 · **U3** 关键词表现 · **U4** A 级附草稿 · **U5** xlsx 分 sheet · **U10** HTML 默认全量与双筛选（原 U6 由 U9.a 兼容） · **U7** 公开指标与报价 · **U8** 任务展示身份 · **U9** 显式评审三格式输出 · **U11** 人工审核汇总 · **U12** 报告取值在输出处转义 · **U13** 评审表与评审 HTML 单列草稿主题 · **U14** 存进邮箱用的逐封清单 · **D5** BOM 与转义 · **D8–D10** 指标口径 · **D21/D23/D25** 平台独立评审及人工投影 · **D24/D26** 人工模板及真实本地入口 · **P5** 数据边界声明

Phase 06 用。

导出前，render 要求 `task.json` 是可读取的 JSON 对象，且 `tasks` 是非空列表，每项满足既有 keyword、dimension、platform 规则（D16）。读取失败或列表不合规时退出 2，stderr 指出文件路径、实际读取问题或全部任务问题，不带内部异常类名与堆栈；拒绝先于文件和跨任务记忆写入，旧文件不变，原本不存在的文件不创建。按原搜索配置修正，不以空列表或推测任务代替缺失记录。此检查不要求 API key 或可付费费用账。任务列表有效后，render 还按 collect 续跑的同一判据检查 `done` 与四张统计表（D19.h–j）：损坏时同样退出 2、在任何写入前，stderr 点名文件、坏字段与原文数字，不把读不出精确值的条数印成 `Infinity`、`null` 或另一个数；同一个进度键（已完成索引或某张统计表里的同一项）写了不止一次也算损坏，按先后列出每一处：数字与字符串照原文，对象与数组只标出 `{…}`、`[…]`（D19.k–l）；enrich 与要写盘的 `calibration version` 遇到同样的重复也退出 2、不写回（D19.m–n）；其余位置写重复的键（`tasks` 写了两遍、某个任务里 `keyword` 写了两次等）同样退出 2，跟任务问题一起报（D27）；缺整张表的旧目录照常导出。

## 文件

```
output/{product}-{YYYYMMDDHHmm}/
├── kol.csv        单表名单 —— 给脚本和其他工具读（可能被当成公式的文字格多一个 '，见「防公式」）
├── kol.xlsx       分层名单 —— 给人看，按分层分 sheet
├── report.html    可读报告
├── mailbox-drafts.json 存进用户邮箱用的逐封清单：收件人、主题、正文和该跳过／先问／可以给用户过目（U14，见 outreach-draft.md「放进用户自己的邮箱」）
├── creators.json  交付物 —— 过滤后的名单及当前评审投影
├── creators.raw.json  采集累加器 —— 只增不减，--resume 读它
├── agent-review.json Agent 判断与冻结轮次正本 —— Agent 在此保存判断和草稿
├── manual-feedback.csv 人工原作答 —— 模板命令创建／显式追加，报告只读
├── enrichment.json    分平台公开样本、指标、报价与查询状态（运行 enrich 后）
├── lessons-read.json 语义筛选前读了哪份复评经验、读到哪几条（运行 lessons read 后）
├── task.json      采集状态（断点续跑用）
└── meta.json      本次任务元数据
```

**为什么 CSV 和 xlsx 都要**：CSV 规范里没有「工作表」这个概念，多 sheet 只能走 xlsx。
但 CSV 是通用交换格式，脚本、导入工具、其他系统都读它。**两个文件各司其职，不能只留一个** ——
只留 xlsx 会让机器消费变麻烦，只留 CSV 就没法分层切换。要逐字原值的机器读者读 xlsx（见下文「防公式」）。

新建任务的命令与配置文件长这样（`--config` 的路径按仓库根目录、也就是 `package.json` 所在的目录解析：`npm run` 总在那里起脚本，不管你在哪个子目录里敲命令）：

```bash
npm run collect -- --config product.json
npm run collect -- --config product.json --budget 3      # 给了 --budget 就以它为总上限
npm run collect -- --config product.json --ignore-memory # 只在用户明确接受不去重时加，见 references/memory.md
```

```json
{
  "product": "anker-powerbank",
  "market": "US",
  "target_count": 50,
  "budget_usd": 2,
  "tasks": [
    { "keyword": "power bank review", "dimension": "category", "platform": "tiktok" },
    { "keyword": "travel gadgets", "dimension": "scene", "platform": "instagram" }
  ]
}
```

`market`、`target_count`、`budget_usd` 可以不写（分别按 US、50、$2；`market` 与预算用了默认值时 stderr 会说一句，`target_count` 不说）；`sender_name`、`brand_calibration` 可选，见 SKILL.md。
任务目录 `output/…` 与跨任务记忆 `memory/creators.json` 也都相对于仓库根目录（理由同上），不相对于配置文件所在的目录。

`{product}` 用短横线小写，如 `anker-powerbank`。它不能含 `/`、`\` 或 NUL：任务目录由它拼成，含这几个字符时 collect 新建任务以 2 拒绝、不建目录（D29）。

### 导出（render）读哪几个文件

```bash
npm run render -- --dir output/{task}
npm run render -- --dir output/{task} --ignore-memory   # 只在用户明确接受不去重时加
```

- **名单从任务目录的 `creators.json` 来**，也就是 collect 保存的当前名单。`creators.raw.json`（采集原件）只用来认关联账号，不往名单里加人；它不在时拿 `creators.json` 顶上。`creators.json` 不在时导出一份空名单，照常以 0 结束。
- **判断从 `agent-review.json` 来**。这份不在时，render 把 `creators.json` 旧行里带的判断（`fit`、`fit_reason`、草稿等）迁成正本存下，再照正本出名单。
- `enrichment.json` 可以没有，没有就是公开指标全部未查询。
- `lessons-read.json` 可以没有，没有就是这次没读复评经验库，数据边界照这样说；它不改名单、分层与评分（见 `references/semantic-fit.md`「复评经验」）。
- 跨任务记忆 `memory/creators.json` 与 collect 一样，按 render 进程的当前目录找（用 `npm run` 时就是仓库根目录）。文件还不存在时 `memory_status` 是 `absent`，render 会新建它、记下这批推荐。

能导出的最小任务目录长这样：render 以 0 结束，写出 `kol.csv`、`kol.xlsx`、`report.html`、`meta.json`，并存下 `agent-review.json`。照着试的时候，先用 `cp -r` 把整个仓库（连同 `node_modules`）复制一份一次性的副本，把这两个文件放进副本里的 `output/demo/`，在副本根目录跑 `npm run render -- --dir output/demo`。这样 `memory/creators.json` 和 `output/` 都落在副本里，用完整份删掉；直接在仓库根目录跑，这个示例里的人会被记进真的跨任务记忆。`--ignore-memory` 不起隔离作用：它只让读不出的记忆不拦导出，读得出时照常去重、照常写回。

```
task.json      {"product":"demo","market":"US","target_count":1,
                "tasks":[{"keyword":"portable charger","dimension":"category","platform":"tiktok"},
                         {"keyword":"power bank","dimension":"category","platform":"instagram"}],
                "done":[0],"answered":{"0":1},"found":{"0":1},"offsets":{"0":0},"pages":{"0":1},
                "created_at":"2026-10-01T00:00:00Z","updated_at":"2026-10-01T00:00:00Z"}
creators.json  [{"platform":"tiktok","handle":"alice","nickname":"Alice","followers":80000,"bio":"Tech reviews",
                 "bio_links":[],"verified":false,"profile_url":"https://www.tiktok.com/@alice",
                 "source_keyword":"portable charger","source_dimension":"category","source_tasks":[0],
                 "fit":"✅","fit_reason":"测评充电宝"}]
```

关键词表那一列（`meta.json` 的 `keywords[].status` 与 `found`，HTML 的「找到」）从 `task.json` 里两张表读出来：

| `task.json` 里 | `status` | `found` | HTML「找到」那格 |
|---|---|---|---|
| 整张 `answered` 表没有（旧目录） | `unknown` | `null` | 无从确认 |
| `answered` 里这个任务写着 `"none_yet"`（旧目录里是没有这个下标） | `unqueried` | `null` | 未查询 |
| `answered` 里有数、`found` 里是 `null` 或 `"none_yet"`（旧目录里是没有这个下标） | `queried` | `null` | 未知 |
| `answered` 里有、`found` 里是 0 | `queried` | `0` | 0 |
| `answered` 里有、`found` 里是 N | `queried` | N | N |

`answered` 写成 `null` 或别的不是对象的值，不算「没有表」，算进度损坏：render 以 2 拒收，stderr 写「answered 必须是按任务索引记录的对象」，什么都不写。

`task.json` 根上有 `"progress_version":2` 的是新记法：四张进度表给每个任务各写一格，还没有记录的写 `"none_yet"`，少一格也算进度损坏。上面那个最小目录没有这个字段，按旧记法读，所以第二个词没有下标就是没搜过（D19.o–q）。

上面那个最小目录导出后，第一行是找到 1、入围 1、语义通过 1，第二行（Instagram 那个词）是未查询；入围、语义通过两格在没查过的行印「无从确认」，不印 0（P5.i）。

### 能续跑的最小任务目录（collect --resume）

`task.json` 里的费用账不要手写：让 collect 自己建一个一次请求都不发的任务目录，再拿它续跑。
同样先复制一份一次性的仓库副本，在副本根目录写一份 `budget_usd` 为 0 的配置：

```
c.json  {"product":"demo","market":"US","target_count":1,"budget_usd":0,
         "tasks":[{"keyword":"power bank","dimension":"category","platform":"tiktok"}]}
```

`TIKHUB_API_KEY` 设成任意非空值跑 `npm run collect -- --config c.json`：不发请求，以 3 停下，stdout 汇总的 `dir`
就是建好的目录（`output/demo-<年月日时分>`），费用账、进度表都由脚本写好，`creators.json` 是空名单。
之后 `npm run collect -- --resume <那个目录> --budget <新总上限>` 就是一次正常的续跑。

要让续跑跳过某些人的主页补全：往这个目录的 `creators.raw.json`（数组，每条同 `creators.json` 的记录）里放人，
`bio` 有这个键（`null` 也算）而且 `bio_links` 至少有一条的人算资料补完，续跑不再为他请求主页；
`bio` 缺席或 `bio_links` 为空的人续跑会去补：TikTok 每人一次请求；Instagram 先请求一个主页接口，它失败（不是 402）时再换另一个，所以一人可能两次。

## 人工反馈模板（D23、D24、D26）

本次改动开放的本地入口只为已保存冻结池创建或追加空白人工表：

```bash
npm run --silent feedback-template -- --dir output/{task}
npm run --silent feedback-template -- --dir output/{task} --append
```

必填一次非空白 `--dir`，可选一次 `--append`；相对目录按调用 cwd 解析。缺值、未知／重复参数或位置参数退出 2，给出用法且不建任务目录。`task.json` 须是可读 JSON 对象，原样任务与存在时的品牌输入均合规；同时有问题时两类均报。正本 `agent-review.json` 必须已保存且通过结构、冻结来源与当前同下标任务核验；缺席时先由既有生产命令保存真实轮次，不在模板入口迁移或冻结。完整 `creators.json` 必须存在且为可读 JSON 数组；只有 raw 路径真缺席才回退旧名单，坏 JSON、非数组、读取错误或悬空软链均退出 2。

追加校验消费完整旧名单及 raw 中已保存的合法直接 `linked_handle`，包括 raw-only 关系；不先过滤，也不通过新识别、评审别名、人工答案、同名或传递关系补造关联。人工目标同样只在路径真缺席时创建；已有不可读或悬空软链拒绝。未显式追加时任何已有文件都拒绝覆盖，包括零字节和只有表头。显式追加先严格校验完整旧 CSV、账号轮次与跨平台采用冲突，坏表不修成空表，即使没有新账号也照常校验；诊断点名实际文件及物理行。

新表使用单个 UTF-8 BOM、以下固定十列表头、正确 CSV 转义、LF 并以 LF 结束。各行按冻结轮次及候选顺序保留原 `round_id` 和规范化平台账号；空池仍保存合法表头。

```csv
round_id,platform,handle,manual_eligible,manual_adopted,manual_content_fit,manual_engagement,manual_comment_authenticity,manual_reject_reason,manual_note
```

七个人工字段全空表示未评，不由 Agent、历史投影或关联平台代填。人工合格性及采用只接受 `yes/no/unknown` 或空白；内容匹配、互动、评论真实性只接受 `high/medium/low/unknown` 或空白。空白与 `unknown` 分开。原因只接受商家号、内容不匹配、过度商业化、植入生硬、语气不符、审美不符、互动弱、账号或数据错配、其他；多项用中文或英文分号分隔，备注保留原文。同账号重复复评的纵向语义尚未确定，当前每个平台账号仅一行，追加只补缺席账号。

合法追加保留完整原 Buffer 前缀、原 BOM／CRLF／引号／备注／尾部空行及轮次，新行只用 LF；旧末尾没有 LF 时仅补一个 LF 分隔，不重写旧行或重复表头、BOM。合法文件已覆盖全池时为 `unchanged`，实际零保存，保留内容、文件身份与修改时间。

退出 0 时 stdout 仅一份机械 JSON：`{file,status,added_accounts}`，`file` 是人工目标绝对路径，`status` 为 `create/append/unchanged`，`added_accounts` 是实际新增平台账号行数，不能称为独立人数；无变化为 0。上述 `--silent` 消除 npm 自身 banner。输入拒绝退出 2，实际保存失败退出 1；两者诊断进 stderr、无成功 JSON。保存失败保留旧目标完整字节，首次创建失败最终目标仍缺席。该命令只可保存人工目标，任务、正本、名单、raw、交付物、memory 和费用账均保原字节；不请求、不要求 key 或可付费账，不建立或修复费用。

## CSV

**UTF-8 with BOM** —— 没有 BOM 的话 Excel/Numbers 打开中文会乱码。这是实测踩过的坑。

| 列 | 说明 |
|---|---|
| `tier` | A / B / C |
| `score` | 硬指标得分；未计算显示「未查询」，真实零分为 0；XLSX 已计算评分保留数值单元格 |
| `fit` | ✅ / ⚠️ / ❌ |
| `fit_reason` | ★ 语义判断理由，一句话 |
| `platform` | tiktok / instagram |
| `handle` | |
| `nickname` | |
| `followers` | 跨平台合并后为两平台之和（任一侧没有值，合并结果也没有值）；`未查询` = 没查到，`未知` = 供应商给了、却不是有效的数（P1.m），两者都不参与打分与粉丝数筛选 |
| `post_count` | 同 `followers`：`未查询` 与 `未知` 分开写 |
| `bio` | |
| `email` | bio 里的全部邮箱，按出现先后用 `, ` 连起来，人来挑联系哪个；未查询显示「未查询」 |
| `email_verified` | 邮箱有效性验证的结果：`true` 验证过、通过，`false` 验证过、没通过；没验证过（含没有地址可验）显示「未查询」。名单上已有的值照印，不证明这次交付配了验证层 |
| `audience_geo_top` | 如 `US 62%`，无增强层留空 |
| `metrics_account_followers` / `metrics_account_following` | 当前平台计算公开指标时使用的账号规模；不使用跨平台合计值 |
| `engagement_rate_followers` | 主页近期作品的粉丝互动率；Instagram 新样本用窗口内全部返回作品；未查询/不可用显式显示 |
| `engagement_rate_views` | 播放互动率 |
| `median_views` | 中位播放量 |
| `median_engagements` | 中位互动量；Instagram 新样本用全部返回作品，Reels 隐含 eCPE 另用确认视频的互动分母 |
| `view_rate` | 播粉比 |
| `following_ratio` | 关注/粉丝比 |
| `reach_consistency` | `P25(views) / median(views)` |
| `median_post_gap_days` | 发帖间隔中位天数 |
| `latest_post_at` | 截至采样时的最后发布时间；包含置顶作品 |
| `days_since_last_post` | 最后发布距采样时间的天数 |
| `activity_status` | active / cooling / dormant；只提示，不影响分层 |
| `audience_quality_risk` | low / medium / high；不是假粉率 |
| `audience_quality_reasons` | 触发的同行异常信号与同行数 |
| `tier_adjustments` | 地域/风险导致的分层变化及理由 |
| `collaboration_quote` | 人工录入的明确报价与交付口径；不自动估价 |
| `implied_ecpm` / `implied_ecpe` | 报价与近期中位表现形成的隐含效率 |
| `metrics_observed_at` | 公开样本采集时间 |
| `cross_platform` | true / false |
| `linked_handle` | 跨平台同人的另一个账号，写成 `平台:handle`（如 `instagram:jane`）；只写 handle、没带平台的不算关联 |
| `profile_url` | |
| `source_keyword` | |
| `source_dimension` | category / scene / competitor / audience |
| `best_post_desc` | 搜索命中的作品里播放最高那条的文案；没查到播放数的作品排在有数字的后面（播放 0 的也在它前面）。`未查询` = 没问过他的作品（IG 按账号名搜到的人）；空白 = 平台对所选作品给的文案就是空的（这条没写文案）；`未知` = 平台没给所选作品的文案，或是旧名单里分不清没写还是没取到的那种（P1.u） |
| `outreach_draft` | ★ 仅 A 级填写 |
| `previously_recommended` | 曾推荐过则填「{product} @ {date}」 |
| `discovery_sources` | 已观察发现来源，每项为「路线 · 平台:@账号 · 关键词 · 维度」，以 `；` 分隔；缺席或空数组显示「来源未知」 |
| `metrics_sample_scope` | 旧表头最后一列；Instagram 公开指标的主页样本范围：本次端点返回前最多 12 条／旧版仅视频窗口／旧范围未知。未查询保持未查询；不能把后两者显示为未标记的新窗口数字 |

实际来源也在 HTML 账号卡片展示，原始集合保留在名单 JSON 及 probe 样本中。只含已记录的账号发现来源，可能不含完整历史；不对应具体作品、请求次数或费用。路线不能由 `source_keyword`、任务标签或 `as_hashtag` 推断（D15）。

`enrichment.json` 与 `creators.json` 保留 Instagram 公开样本的 `media_scope`：
`provider_returned_first12` 表示新取的提供方返回窗口，`legacy_video_filtered_first12`
表示可核实的旧视频筛后窗口，`unknown` 表示旧范围无法确认。已测量指标仍保留来源、
样本数和 `basis`；旧范围未知的作品依赖指标不可用。旧视频窗口的可用表现和 Reels 报价
只作历史范围展示，不能解释成当前全媒体窗口；旧窗口的当前活跃不可用。

**转义**：字段含逗号、引号或换行时用双引号包裹，内部双引号写成两个。`outreach_draft` 一定有换行，务必正确转义。

**防公式**：表格软件会把以 `=`、`+`、`-`、`@`、制表符或回车开头的格子当成公式算，所以 `kol.csv` 里这样开头的文字格先在格首加一个 `'`，再照上一段转义（D5.c，ADR-161）。数和纯数字的文字（如 `-0.5`、`+3`）不加（D5.d、D5.e）。格内其余的字不改；要逐字原值的读 `kol.xlsx`，那里不加。人工反馈模板 `manual-feedback.csv` 也不加（D5.f）。Excel 以外的表格软件可能把这个 `'` 显示出来（没有实测）。

公共格式默认模式（U9.a）保留原排序：先按 `tier`（A→B→C），同层按 `score` 降序；生产 render 按下文 U9 先排有效建议，再使用原排序及同分规则。**同层同分时按粉丝数分三档 ——
「已查到且不是 0」→「未查询」→「确实是 0」**（P1.h）。「不知道」压得过确认为 0 的人，
压不过任何真查到了数的人。同一有效建议、同一层里还没算过分的人（`score` 显示「未查询」）排在这一组最后，在 0 分的人之后（U9.l）。

## XLSX（U5）

按分层分 sheet，方便运营在 Excel/Numbers 里快速切换：

```
A级 直接发信 (15)
B级 先互动 (30)
C级 观察池 (3)
```

**不设「全部」sheet** —— 完整单表已经由 `kol.csv` 承担，再来一份是冗余，
还会让人在两个「全部」之间犹豫用哪个。

- 首行冻结 + 自动筛选
- **空分层也建 sheet**，名称里标出 `(0)` —— 「这一层一个人都没有」本身是信息，
  隐藏掉会让人以为漏了数据
- 列定义与 CSV 完全一致

实现在 `scripts/lib/xlsx.ts`，手写的最小 XLSX 写出器（零依赖）。

## 评审输出（U9）

collect、enrich、render 统一消费已经完成 D21/D23/D25 校验及投影的名单，不从磁盘旧派生字段重算判断；只由 render 生成 CSV、XLSX 与 HTML。完整旧 CSV/XLSX 表头及列序作为前缀保留，旧指标口径、公开指标三态、草稿占位符和 HTML 数据边界继续保留。collect 保存采集与当前名单，enrich 保存公开指标及任务状态，均不自动生成这三个交付文件。

生产入口消费关联账号之前，只在当前名单副本上将已有合法异平台 `linked_handle` 规范化为平台账号键：平台大小写等价，handle 去首个 `@` 与两端空白；非法、裸账号及同平台关联不建立关系。旧 `linked_handle` 列展示当前合法关系的规范化键，原拼写保留在采集 raw，人工原作答和 Agent 判断不因此改写。此消费不从评审别名、其他候选或人工采用补造关联；公共默认 formatter 保留传入值的原格式化合同，不自行规范化关联，也不改变旧表头、列序与默认排序。

HTML 报告上每一格缺值时，要么写明是哪一种缺（未查询、未知、无从确认、未填写、未提供），要么整份报告不出、render 退出 2 并点名那一格；不显示成空白、0 或 `undefined`（P1.n）。卡片上邮箱没查过写「邮箱未查询」、查过没有写「无邮箱」，简介没查过写「简介未查询」、查过对方没写不出那一行（P1.q）。

默认与新评审输出都区分未计算评分和真实零分：表格缺席显示「未查询」、HTML 缺席显示「未知」，真零仍显示 0；已计算评分在 XLSX 中保留数值单元格。HTML 卡片里的粉丝数、作品数另分三态：有值显示数，没查到显示「未查询」，供应商给了却不是有效的数显示「未知」（P1.m）。

生产 render 写的评审表（`kol.csv`、`kol.xlsx`）就是这种：前面是上面「CSV」一节的全部旧列，所以 `followers`、`post_count` 两列也在，取值写法同那一节。

CSV/XLSX 的完整旧表头保持前缀，依次追加以下 22 列（U9 的 21 列，末尾再加 U13 的主题列），两种格式列定义及值一致（只有一处例外：CSV 里以 `=`、`+`、`-`、`@`、制表符或回车开头的文字格格首多一个 `'`，见「防公式」）：

| 追加列 | 取值 |
|---|---|
| `effective_priority` | 已投影的有效建议；缺席为空白，不由导出补成待核实 |
| `effective_priority_account_key` | 人工影响建议时的来源账号；没有来源键为空白 |
| `eligibility` | 主平台 Agent 原合格性 |
| `adoption_priority` | 主平台 Agent 原采用建议 |
| `observed_content` | 主平台实际观察内容 |
| `work_evidence` | 主平台作品证据原文，不拿发现来源或另一平台证据代填 |
| `natural_integration` | 主平台自然植入原文 |
| `mismatch_risk` | 主平台风险或未核问题原文 |
| `brand_calibration_version` | 主平台评审所用校准版本；缺席为空白 |
| `review_status` | 已评／未评／待重评；缺席显示未评，不改写输入 |
| `manual_eligible` | 主平台人工 yes／no／unknown；缺席为空白 |
| `manual_adopted` | 主平台人工 yes／no／unknown；缺席为空白 |
| `manual_content_fit` | 主平台人工 high／medium／low／unknown；缺席为空白 |
| `manual_engagement` | 主平台人工 high／medium／low／unknown；缺席为空白 |
| `manual_comment_authenticity` | 主平台人工 high／medium／low／unknown；缺席为空白 |
| `manual_reject_reason` | 主平台人工原因原文；缺席为空白 |
| `manual_note` | 主平台人工备注原文，包括空串、空白、引号和换行；缺席为空白 |
| `manual_reviewed` | 缺席为空白，明确 false／true 分别输出 false／true，不从关联平台补值 |
| `manual_round_id` | 主平台冻结轮次原值；缺席为空白，不从另一平台猜补 |
| `linked_agent_review` | 存在时为该对象的 JSON，保留账号、状态、原判断及四项证据；缺席为空白 |
| `manual_feedback_accounts` | 存在时为完整原数组的 JSON，保留各账号、轮次、物理行及人工原值，空数组为 `[]`；缺席为空白 |
| `outreach_subject` | 草稿的主题（U13）：`outreach_draft` 第一个非空行以 `Subject` 加冒号开头（不分大小写，冒号半角全角都算）时，取冒号后去掉首尾空白的那段，`{…}` 原样保留；没有草稿或草稿只有空白时为空白；有草稿但拆不出时为字面 `拆不出主题`。`outreach_draft` 那一格照旧是整封草稿（CSV 里只按「防公式」可能在格首多一个 `'`）、一个字都不改，主题行仍在里面 |

其余新增 Agent/人工字段缺席也为空白。JSON 单元格仍由真实 CSV/XLSX writer 转义，不能另造关联平台镜像结论。作品证据、已观察发现来源、冻结任务来源和有效建议的人工账号是不同出处，不互相代填。

CSV/HTML 排序为优先联系→备选→待核实→暂不采用，再按 A/B/C、原分数与同分规则。缺席的有效建议只在排序上落在待核实位置，输入及输出字段仍缺席。XLSX 保留且仅保留三层表，空层也保留；各表内先排有效建议，再按原分数及同分规则，不添加全部表。排序不修改输入名单、判断、层级或分数。

HTML 在原卡片中按主平台、关联平台分别展示 Agent 原判断、四项证据、状态及人工原作答，来源账号明示。Agent/人工缺席字段标未填写，人工 `unknown` 原样展示，不把空白当作 unknown 或 no；有效建议缺席标未提供。待重评的原采用建议标“历史建议（待重评，仅展示）”，不冒充当前建议。生产 HTML 的默认全量与双筛选由 U10 接替；旧公共单层视图由 U9.a 保留，具体可见性合同见下文。

评审模式 HTML 的草稿块在草稿上方单列一行「主题：」，带 `data-draft-subject="outreach_subject"`，取值同上表 `outreach_subject`，在输出处转义；默认模式 HTML 不出这一行（U13.c）。

评审模式 HTML（`mode:'review'`，带不带 `filters:'dual'` 都算）的草稿块在「主题：」之后再单列一行「出处对不上：…（只查数字和承诺词，其余说法仍要自己看）」，带 `data-draft-claims="unsourced"`：列出草稿里带数字的说法、几种数量写法和承诺词中，任务已证实的产品事实里找不到的那些，每条照抄草稿写法、括号里带上它前后几个词（认证类那一条是整句，不带括号），条与条之间用「；」隔开；都找得到写「无」；任务里没有已证实的产品事实时开头写明「任务里没有已证实的产品事实可对」；产品资料含中日韩文字时开头写明「产品资料不是英文，承诺词和单位可能比不上，请自己核」；草稿里有没配对的花括号时末尾写明「草稿里有没配对的花括号」。其中只在该账号作品文字里找得到的不列在这一行，另起一行「只在博主作品里有：…（确认是在引用博主，不是在说产品）」，带 `data-draft-claims="posts-only"`，没有这类时不出。整段落在评审正本里标成约时间、联系方式的登记（`draft_sources` 里 `from` 为 `self`、带 `purpose` 的）那几段字里的日期、钟点、电话三类也不列在这一行（只认这条标注，不看数字后面跟的字；没带 `purpose` 的 `self` 登记里的一个都不挪），另起一行「只在发件人自己的话里：…（确认是约时间、联系方式这类，不是产品说法）」，带 `data-draft-claims="sender-only"`，没有这类时不出；这一条先于上面「只在博主作品里有」那条判，够格的日期、钟点、电话只进这一行，作品文字里也有也不再列进那一行，不够格的仍照上面那条判；其余各类（带不带单位的普通数字、价钱、百分比、承诺词、认证那句、数量写法、型号串）标了也照列在「出处对不上」；「只在发件人自己的话里」那一行同一写法每一处都列、各带前后文。没有草稿或草稿只有空白时这几行都不出，默认模式不出；评审 CSV/XLSX 没有这几列（P2.c，ADR-199、ADR-209、ADR-215）。

草稿块里另起一行「逐行出处：…（改写得准不准请对照原文自己看）」，带 `data-draft-sources="lines"`：按评审正本里那条评审的 `draft_sources`，把信里每一行（回车换行、回车、换行、U+2028、U+2029 都算换行；不切句；第一个非空行以 `Subject:` 开头时去掉这个标签再核）与它登记的原文（博主的简介、作品文案、昵称，或任务里已证实的产品事实）逐行对账，分三段、要看的在前，段内按在信里出现的先后：「要看：」列原文对不上的、资料没查过对不了的（写「对不了，没查过」；名单里简介、作品文案、昵称不是文字的也算没查过；简介与作品文案是 `null` 不在此列，那是查过、他没写，标原文对不上；作品文案是空串（旧名单里分不清的那种）也算查过）、一行里只登记了一部分的（整行印出并列出没登记的部分）、一个字都没登记的行（同一行出现几处列几处）、登记了但信里已经没有的；「对得上：」并排写「信里这段 ← 原文」；「发件人自己的话（…）：」列登记成 `self` 的，带 `purpose` 的后面注明「（约时间）」或「（联系方式）」；「要看」一段空着时开头写「要看：无」，三段都空写「无」。段与段用「　｜　」隔开。没有草稿或草稿只有空白不出，默认模式不出；评审 CSV/XLSX 没有这一列（P2，ADR-210、ADR-215）。

评审模式 HTML 的平台区块提供账号定界：Agent／人工区块分别带 `data-review-kind="agent"`／`"manual"`，其 `data-account-key` 为各自规范化平台账号键；有效建议区块带 `data-review-kind="effective"`，`data-account-key` 为主账号键。仅在人工来源键实际存在时，有效建议区块再带 `data-priority-account-key` 原来源键。属性在输出处转义，不能把关联平台标签贴在主平台内容上；旧公共视图的卡片开头、主页链接及默认模式 markup 保持原样。

每个 Agent／人工字段值另有 `data-review-field` 节点，属性值为原字段名，节点文本只含该字段原值或缺席标识，人读标签位于同一行；主平台和关联平台的“人工合格性”“人工采用”以及四项证据各自对应其字段原值。

调用方显式选择公开模块 API：`buildSheets` 使用 `ReviewOutputOptions={mode?:'review'}`；`renderHtml(creators, meta, options?)` 第三参数为 `HtmlOutputOptions extends ReviewOutputOptions { filters?:'dual' }`。HTML 仅在同时选择 `mode:'review'` 与 `filters:'dual'` 时启用 U10；省略、空选项或仅 `mode:'review'` 保留 U9.a 的原单层视图。生产 render 使用以下组合：

```ts
writeCsv(path, REVIEW_HEADERS, sortForReviewOutput(creators).map(toReviewRow))
writeXlsx(path, buildSheets(creators, { mode: 'review' }))
renderHtml(creators, meta, { mode: 'review', filters: 'dual' })
```

双筛选视图的公开 DOM：`#cards .card` 的 `data-tier` 为原 A/B/C，`data-priority` 仅在有效建议存在时输出并转义，缺席不提供属性。两组 `button.tab` 分别带 `data-filter="priority"`／`"tier"`；`data-value` 为 `all`、四个中文建议或 `missing`，以及 `all`、A/B/C。每组一个选项的 `on` 与 `aria-pressed=true` 同步，初始均选 `all`。

`#none` 文案为「当前筛选下没有候选」，空集时可见，命中时 `display:none`；控件与当前选择始终保留。切换不缩短名单占用的最小布局高度，也不启动滚动或使用锚点；长名单筛成短名单或空集时仍保留实际阅读位置。

以上 formatter 只消费已投影列表及调用方提供的元数据，不读写评审正本、人工 CSV、采集原件或 memory，也不请求、不补模板；HTML 只格式化调用方提供的人工汇总及轮次快照，不自行计算统计。生产 render 负责先只读校验任务、正本、冻结来源与人工表，利用采集原件及旧名单的完整直接关联重验人工，再从正本重建投影，随后复核当前 memory、分层和公开风险，最后选择三个评审 formatter。正本保存成功才覆盖配对名单；真实保存失败退出 6（ADR-193），不能当作输入失败或预算不足。render 不改人工表或采集原件，仍按原契约写回推荐记忆并声明结果。

## 人工审核汇总（U11）

纯汇总模块只读已经校验的评审正本及各平台人工原行；既有的原冻结池授权与完整关系复核仍先于当前投影和生产统计。render 将汇总及完整轮次快照交付到 `meta.json`，HTML 消费同一结果，在候选筛选之外展示，不随建议或层级筛选变化。

| 字段 | 口径 |
|---|---|
| `feedback_summary.rounds` | 依原轮次顺序列 `round_id`、`candidates`、`reviewed`、`unreviewed`；单位均为冻结平台账号 |
| `feedback_summary.eligible` / `adopted` | 各自合计全部冻结轮次的 `yes`、`no`、`unknown`、`unreviewed`、`denominator`、`rate`；不互借字段或关联平台答案 |
| `feedback_summary.reject_reasons` | `{reason,count}`；`count` 是填写该原因的冻结平台账号数 |
| `feedback_summary.disagreements` | 依冻结池顺序列分歧平台账号，每账号一次 |
| `review_rounds` | 完整冻结轮次快照，保留 `round_id`、`created_at`、候选及 `source_tasks` 原值和顺序 |

固定池按平台账号计，不是独立人数或当前可联系卡片数；当前名单缩减或联系过滤不改变历史候选与分母，也不能借历史展示恢复名单成员。来源 `source_tasks=null` 显示“来源无从确认”，不从当前任务、名单或发现路径补造。

轮次已审核只按账号自身七个人工原字段：五项判断或非空拒绝原因出现，或备注非空白，任一成立即已审核；显式 unknown 属已审核。无行、七字段全空或只有空白备注均未评。合格与采用字段各自缺席记为 `unreviewed`，不是 no 或 unknown；仅备注已填写不使合格或采用字段变成已回答。

两个比率各用自身 `denominator=yes+no`，`rate=yes/denominator`；HTML 展示比率、明确 yes/no 分母及 unknown／未评数。零分母为 `rate=null` 并显示“不可计算”，真实零比率显示 0%；空池为零账号，但两个比率仍不可计算。不从 Agent、有效建议或 fit 推断人工答案。

原因按原格拆中文或英文分号、去片段首尾空白；同账号同原因只计一次。按账号数降序，相同数量保持冻结池中的首次出现顺序；无原因显示“尚无人工拒绝原因”，不改人工原文或补理由。

分歧只与同平台同时含 `eligibility` 与 `adoption_priority` 的 Agent 原记录对照，允许已有合法同平台别名。人工 adopted=yes 对 Agent 非优先联系，adopted=no 或 eligible=no 对 Agent 非暂不采用，或 eligible 的明确 yes/no 与 Agent 的不合格/合格相反，均列分歧。空白和 unknown 不构成明确人工反对；缺完整新判断不借 legacy fit、关联账号或有效建议补造分歧。原记录可能含历史判断，报告须明示此对照不是 Agent 准确率、采用改善或真实发信效果。

汇总与轮次快照独立拥有输出，不修改 Agent、人工原行、当前投影、冻结池、raw 或 memory，不请求或生成模板。formatter 不读盘、不写人工或 memory、不计算统计；HTML 只在输出处转义和展示。无论旧公共单层视图还是新双筛选视图，只要提供统计就展示，不由 `mode` 或 `filters` 开关决定。公共报告未提供统计时明示“人工审核统计未提供”，不能印出貌似已测的零。

### 关键词人工归因（U11.c/k–m）

`keywords[].manual_reviewed` 是该来源任务的人工已审冻结平台账号数，按原 `task_index` 和平台匹配冻结 `source_tasks`，覆盖全部冻结轮次。不同任务下标即使词、平台、维度相同也不合并；多来源账号各行分别计一次，各行合计不是独立人数。计数使用 U11.e 的七个人工原字段，不读取投影、关联平台或 Agent 答案，联系过滤和当前名单缩小不改变历史池。

本平台任一冻结来源为 null 时，该平台各任务人工人数均为 null，其他平台仍可确定；当前来源未知只影响原入围/语义通过，不抹掉来源完整的人工归因。未查询或状态未知的任务人工数为 null；已查询且本平台冻结来源完整才可给真零。HTML 单独列“人工已审（冻结账号）”，缺字段为“未提供”、null 为“无从确认”、真零为“0”，位于候选筛选之外。

生产 `fit_pass` 读取当前入围中对应平台账号 Agent 原 `fit=✅`，可查合法同平台别名，不能把主平台判断借给关联平台，也不能从人工、新合格性或有效建议补 fit。这是原记录已标注通过数，不是最新合格性或准确率。`keywordRows` 第三参 `{document,feedback}` 必须是既有完整校验后的评审上下文；两参公共调用保留旧形状与兼容计数，不新增人工字段。

供应商“找到”仍为条目数，入围/语义通过是当前交付，人工已审是历史冻结平台账号；人数可能不同，不相除。仅处理单个任务目录，不将不同目录的裸 task_index 混用。归因只读原输入，HTML 不读盘重算；既有汇总和完整轮次保持。

## HTML 报告

单文件，内联所有样式，不依赖网络 —— 运营要发给同事、要存档。生产 `report.html` 按 U10 默认显示全部交付候选；原 U6 合同退役后，旧公共视图仍由 U9.a 保留 A/B/C 单层 tab、默认第一个非空层、初始渲染可见性及不滚动行为。

需要包含：

- 顶部统计：总人数、A/B/C 分布、有邮箱比例、跨平台人数；费用显示预算占用估算、总上限与分项（按固定公开基础价估算，不是实际账单），费用不可用时说明原因
  公开指标已测账号数与高风险人数未提供或为 null 时明确标示未知状态，真实零显示 `0`；两种 HTML 视图一致，动态值仍在输出处转义一次（P1、U12）。
  这两格读 `meta.json` 的哪个字段：「公开指标已测账号」读 `capabilities.public_post_sample.measured`，「高风险复核」读 `high_risk_count`；缺席或 null 时那一格写「未知」。
  费用那几格（预算占用估算、总上限、HTTP 200 估算、结果不明保守留存、未结预留）金额是 null 时写「无从确认」，有值时写 `$` 加原样的金额文字；
  费用状态写「已核费用账」「历史费用未知」「费用依据不可用」「费用账无效」之一，额度范围写「任务总额度」「本次进程额度」或「额度范围无从确认」；
  `cost_problems` 每一条另起一行写「<字段>：<原因>」。
- 关键词表现：**关键词×平台一行，任务里的每一个都在表上**，包括 0 命中的和一次都没查过的（U3.b）。
  每行先列任务序号（原 task_index 加一）；缺失或非法下标显示「无从确认」，不按显示位置猜补。
  序号不是查询或命中数；as_hashtag 不渲染成实际路径声明（U8）。
  每行列「找到」（供应商返回的**条目数**）、「入围」（过完粉丝闸门与去重之后还在名单上的**人数**）、
  「语义通过」及历史池的「人工已审（冻结账号）」。**「找到」与「入围」不是一个数、也不相除** —— 单位不同，所以没有「命中率」这一列。
  「找到」那一格四态可分：`N` / `0`（量出来的零）/ `未查询`（从未发出过搜索请求）/
  `无从确认`（旧目录，连记录都没有）；另有 `未知` ＝问过、而那一次的条数没记下来。
  **没查过的行不带任何看起来像测量值的数**（P5.i）—— **这是下次调整策略的依据**
- 人工审核汇总（U11）：完整冻结轮次与来源、审核覆盖、两个独立明确分母、拒绝原因及历史判断对照，见上文；位于候选筛选之外
- **双筛选**（U10）：有效建议为全部／优先联系／备选／待核实／暂不采用／未提供；层级为全部／A／B／C。
  两组初始均选全部，完整交付名单在渲染结果中可见，不依赖 JS 初始化；全部只指当前评审、分层及联系过滤后的名单。
  可见候选精确满足两个当前条件的交集，改一个条件保留另一个，反复切换或反向操作后结果一致；恢复全部后成员与 U9.b 顺序恢复。
  建议只取已投影 `effective_priority`，缺席仅归未提供；不借 Agent／人工字段、fit、score 或 tier 补造，不改输入判断。
  初始空名单或筛选为空都显示空状态，再次命中后隐藏；不自动放宽筛选，切换保留实际阅读位置。
- 名单卡片：**平台标签用平台专属配色**（TikTok 青、Instagram 橙粉渐变），
  与「双平台」「私密号」等次要标签区分开 —— 运营扫一眼就要知道这人在哪个平台，
  因为两个平台的建联方式完全不同
- A 级卡片展开显示开发信草稿并**可一键复制**
- 主账号与关联账号分平台展示近期公开指标、样本时间、活跃标签、风险依据和报价效率；
  每个 Instagram 账号卡片分别写明其主页样本范围，新返回窗口、旧版仅视频与旧范围未知可辨
- 数据边界说明（见下）；筛选只控制交付卡片可见性，命中卡片保留自身未评／待重评／历史建议标识；费用、增强层、公开样本和记忆边界位于筛选外且始终保留；人工审核汇总也位于筛选外

## meta.json

下例展示部分业务字段；新增人工汇总与完整冻结轮次字段见上文 U11，实际费用字段完整契约见 [ADR-108](../../docs/adr/ADR-108-生产请求与输出统一使用逐端点费用账.md)。费用以脚本输出为准，不按请求数重算。`cost_estimate_usd` 是预算占用，含保守留存和 pending；四态 `cost_status` 与 `cost_problems` 决定金额是否可用，未知不显示零或百分比。根预算冲突整体不可用；HTML 同样说明原因，render 不修复任务费用。

费用检查点失败以 stderr 和退出码 6 报错，可能没有本轮结果 JSON；不能拿上一次产物当本轮成功。持久 pending 不代表已发请求或已扣款，恢复时按脚本拒绝原因处理（ADR-109）。

```json
{
  "product": "anker-powerbank",
  "timestamp": "202608251430",
  "market": "US",
  "platforms": ["tiktok", "instagram"],
  "keywords": [
    { "task_index": 0, "keyword": "anker power bank", "dimension": "competitor", "platform": "tiktok",
      "status": "queried", "found": 42, "shortlisted": 12, "fit_pass": 9, "manual_reviewed": 8 },
    { "task_index": 1, "keyword": "portable charger", "dimension": "category", "platform": "instagram",
      "status": "unqueried", "found": null, "shortlisted": null, "fit_pass": null, "manual_reviewed": null }
  ],
  "total": 187,
  "tiers": { "A": 23, "B": 61, "C": 103 },
  "email_count": 86,
  "cross_platform_count": 14,
  "requests": 412,
  "enriched": false,
  "memory_status": "ok",
  "memory_written": true,
  "capabilities": {
    "email_verification": { "total": 187, "measured": 0, "unavailable": 0, "unqueried": 187 },
    "audience_geo": { "total": 187, "measured": 0, "unavailable": 0, "unqueried": 187 },
    "public_post_sample": { "total": 201, "measured": 170, "unavailable": 4, "unqueried": 27 },
    "audience_quality_risk": { "total": 201, "measured": 145, "unavailable": 29, "unqueried": 27 },
    "creator_activity": { "total": 201, "measured": 168, "unavailable": 6, "unqueried": 27 },
    "collaboration_quote": { "total": 201, "measured": 8, "unavailable": 0, "unqueried": 193 }
  }
}
```

`keywords[].fit_pass` 记对应平台原记录已标注通过数，人工已审另列；这些计数不能单独证明某维度有效。

`enriched` 是兼容旧消费者的字段，只代表外部邮箱/受众增强；运行公开指标后仍为 false。
新代码应读取 `capabilities`，不要再用一个布尔推断所有数据能力。

`memory_status` 与 `memory_written` 是记忆的两个状态，**坏掉的后果不同，不要合起来报**：

| 字段 | 值 | 意味着 |
|---|---|---|
| `memory_status` | `ok` / `absent` | 这一批做过「已联系 / 已推荐」去重 |
| | `unreadable_ignored` | **没做去重** —— 名单里可能有他联系过甚至拉黑的人 |
| | `unknown` | **不知道有没有去重** —— 说不知道，别说没问题，也别替它编原因（两个来源事后分不出）；重跑一次采集就有确定答案 |
| `memory_written` | `true` | 这一批已记入记忆 |
| | `false` | **没记进去** —— 下一批可能重复推荐这批人（原文件未被改动）。真实原因在 `memory_write_error` |
| `memory_write_error` | 只在没记进去时出现 | 原因原文。**有两类，别替用户猜**：读不出来要去修 JSON，写不进去（权限、磁盘满）要去看环境 |

两条都会同时出现在 HTML 报告的数据边界里。见 `references/memory.md` 与 ADR-15。

`lessons` 是这次语义筛选前读复评经验库的情况，取自任务目录里 `lessons read` 留下的 `lessons-read.json`：`status` 为 `not_read`（没有这份记录，没读过）、`record_unreadable`（记录本身读不出来，带 `detail`）、`absent`（没有这一品类的经验库）、`unreadable`（那一份读不出来，带 `detail`）或 `ok`（`lessons` 里逐条列 `index`、`state`、`situation`，可以为空）。读没读、读到什么都不改名单、分层与评分。见 `references/semantic-fit.md`「复评经验」。

### HTML 报告里数据边界的原句

报告上方统计数字下面那一块黄色提醒就是数据边界，每句单独一行、前面带「⚠️ 」。按下面的顺序出现，条件不满足的那句不出；去重那两句之一出现时排在最前面。

| 什么时候出 | 原句 |
|---|---|
| `memory_status` 是 `unreadable_ignored` | 本次名单未做「已联系 / 已推荐」去重（记忆文件读不出来，运行时显式跳过）—— 名单里可能包含你已经联系过、甚至已经拉黑的人。发信前请自行核对。 |
| `memory_status` 是 `unknown` | 本次名单的「已联系 / 已推荐」去重状态无从确认 —— 名单里可能包含你已经联系过的人。重跑一次采集即可得到确定答案。 |
| `memory_written` 是 `false` | 本次推荐未记入跨任务记忆（原文件未被改动）—— 原因：`memory_write_error` 的原文（没有时写「未记录」）。在解决之前，下一批名单可能重复推荐这批人。 |
| `capabilities.email_verification` 的 `total` 是 0，或 `measured` 小于 `total`（没有 `capabilities` 时看 `enriched` 是 `false`） | 邮箱来自 bio 提取，未做有效性验证，建议首轮小批量试发观察退信率。 |
| `capabilities.audience_geo` 同上 | 未配置增强层，无法确认这批人的粉丝是否在目标市场。 |
| `lessons.status` 是 `not_read`（任务目录里没有 `lessons-read.json`） | 本次没有读复评经验库（任务目录里没有读取记录），语义筛选没有参考以前确认过的经验。 |
| `lessons.status` 是 `absent` | 还没有「{category}」这一品类的复评经验库，本次没有可参考的经验。 |
| `lessons.status` 是 `ok`、`lessons.lessons` 为空 | 复评经验库「{category}」里还没有一条经验，本次没有可参考的经验。 |
| `lessons.status` 是 `ok`、有经验 | 本次语义筛选前读了复评经验库「{category}」的 {n} 条经验：第 1 条「{situation}」（{state}）；…。其中 {k} 条不是按现行规则写的（写于规则改动之前或版本未知），照常参考。（「其中」那半句只在 k 不是 0 时出） |
| `lessons.status` 是 `unreadable` | 复评经验库「{category}」读不出来，本次没有参考经验（原文件没有改动）：{detail} |
| `lessons.status` 是 `record_unreadable` | 复评经验库的读取记录读不出来（{detail}），本次参考了哪些经验无从确认。 |
| `capabilities.public_post_sample` 的 `measured` 或 `unavailable` 不是 0 | 受众质量风险只依据近期公开互动异常，不是假粉率，也不能代表实际带货效果。 |
| `capabilities.public_post_sample` 的 `unqueried` 或 `unavailable` 不是 0 | 公开指标边界：{unqueried} 个账号未查询，{unavailable} 个账号不可用。 |

报告副标题写「目标市场 {market} · {platforms 用 ` + ` 连起来}」；`meta.json` 的 `platforms` 按 `task.json` 任务列表里出现过的平台列，哪怕那个平台一个人都没采到（上面的最小目录就是这样：名单里只有 TikTok 的人，`platforms` 仍是 `["tiktok","instagram"]`）。

## 收尾输出

交付时给一段话，不要只丢文件路径：

```
找到 187 人，A 级 23 个（有邮箱且内容强相关），已附英文开发信草稿。
过滤掉 23 个此前推荐过的。

关键词表现：竞品词「anker power bank」最好（返回 42 条、入围 12 人、其中 9 人语义通过），
品类词「power bank review」商家号偏多（返回 40 条只入围 3 人），下次可以少用。
Instagram 的「portable charger」这次一次都没查到 —— 预算停在了它前面，不是这个方向没人。

预算占用估算与总上限按本次输出填写，并单独说明保守留存或未结金额。
历史费用无法确认时直接说明原因；固定公开基础价估算不是实际账单，也不是未来价格保证。

⚠️ 邮箱来自 bio 提取，未做有效性验证，建议首轮小批量试发观察退信率。
⚠️ 未配置增强层，无法确认这批人的粉丝是否在美国市场。
⚠️ 受众质量风险只依据近期公开互动异常，不是假粉率，也不能代表实际带货效果。
```

**数据边界必须说。** 让用户知道名单的局限在哪，比让他以为数据很完整强 —— 后者会导致他把预算压在错误的假设上。

`memory_status` 不是 `ok` / `absent` 时，**这句要排在最前面**，
而且不能说成「0 人此前推荐过已过滤」——那个 0 和「确实没人需要过滤」长得一模一样。

**两种状态两句话，不要合并。** 它们的确定程度不同：

`unreadable_ignored` —— 知道没去重，也知道为什么：

```
⚠️ 这一批没有做「已联系」去重（记忆文件读不出来，你让我跳过了）——
   名单里可能有你联系过、甚至已经拉黑的人，发信前请自己核对。
```

`unknown` —— **不知道有没有去重，也不知道为什么**：

```
⚠️ 这一批有没有做过「已联系」去重，我确认不了 ——
   名单里可能有你联系过的人。重跑一次采集就有确定答案。
```

套用上面那句去说 `unknown`，等于替它编了一个诊断（「读不出来、你让我跳过了」），
而 `unknown` 有两个来源、事后分不出是哪一个。措辞的规矩在
[`memory.md`](memory.md) 里，**以那份为准** —— 这里只是把它排进输出顺序。

### collect 两种停下时 stderr 的原句

转述时照这几行说，不要自己改口径。尖括号里的按当次填，方括号里的那一行只在括号里说的情形出现；
`<任务目录>` 按 shell 转义成一个参数（只含字母、数字和 `_-./:@%+=,` 时原样，否则加单引号，里面的单引号写成 `'\''`）。
这几行之前，stderr 可能还有本轮别的提示（补全失败几人之类）。

**钱不够付下一次请求、进度已存好（退 3）。** stdout 先出汇总 JSON，stderr 末尾先空一行，再是这三行：

```
⛔ 剩下的钱不够付下一次请求了（最多已花 $<已花> / 上限 $<上限>），已停下。
✅ 进度已存好：已找到 <名单人数> 位达人，已经拿到的搜索结果和已补完资料的达人下次不会再花钱重抓。
👉 想继续：把命令里的 <新总上限> 换成新的总上限（美元数字）再跑：npm run collect -- --resume <任务目录> --budget <新总上限>
```

这一跑带了 `--ignore-memory` 时，最后一行的命令在 `--budget` 前面多一个 `--ignore-memory`。
花了多少算不出来时，第一行括号里换成「花了多少无从确认：<哪个字段>: <为什么>」（几处之间用 `; ` 隔开）。

**读不出记忆文件（退 7，不出名单）。** 每一段前面空一行：

```
⛔ 记忆文件 memory/creators.json 不可用：<读不出的原因>
   这个文件记着谁已经联系过 —— 读不出来就无法保证不重复打扰，
   所以本次不产出名单。

   [本轮采集因出错没跑完时] ⚠️ 本轮采集也没跑完：<错误>
   [本轮也因钱不够停下时] ⚠️ 本轮剩下的钱也不够付下一次请求了，续跑时要用 --budget 给新的总上限

   <续跑要不要花钱那一句，见 SKILL.md「续跑」一段>

   修好它再跑: npm run collect -- --resume <任务目录>
   或明知重复打扰的风险仍要出名单: 上面那条命令加 --ignore-memory
```

本轮也因钱不够停下时，「修好它再跑」那条命令末尾多一个 ` --budget <新总上限>`。

### 名单文件被改坏时的报错原句（D21.t（记录形状不对时拒收）、D21.u（粉丝数与作品数写法不对时拒收）、D21.z（简介写成空字符串时拒收））

`creators.json` 或 `creators.raw.json` 里有记录不合规时，collect、enrich、render 与人工反馈模板以退出码 2 停下，
stderr 每处一行，有几处出几行，两个文件各自查完一起报。`<文件>` 是任务目录接上文件名，`<第几条>` 从 1 数；
`<平台账号>` 只在这条的 `platform` 与 `handle` 都是字符串时出现，写作「（platform "tiktok"，handle "abc"）」；
读到的值按 JSON 写法，长过 80 个字符截成前 77 个字符加「…」，嵌套深到印不出时写「一个嵌套太深、印不出来的值」。

```
<文件> 第 <第几条> 条不是一条记录（读到 <值>），应是一个对象；改正或删掉这条后再跑
<文件> 第 <第几条> 条<平台账号>的 <字段> 缺席，应是<应是什么>；改正这条后再跑
<文件> 第 <第几条> 条<平台账号>的 <字段> 是 <值>，应是<应是什么>；改正这条后再跑
<文件> 第 <第几条> 条<平台账号>的 invalid_from_provider 列了 <字段>，可 <字段> 又写了 <值>；取到了有效值就从 invalid_from_provider 里删掉它，没取到就删掉 <字段>；改正这条后再跑
```

各字段的「应是什么」：

| 字段 | 应是 |
|---|---|
| `platform`、`handle` | 字符串 |
| `bio_links` | 字符串数组（没有外链时写 []） |
| `recent_posts` | 作品对象的数组（未查询时删掉这个字段） |
| `discovery_sources` | 来源对象的数组（来源未知时删掉这个字段） |
| `followers`、`post_count` | 非负整数（未查询时删掉这个字段；旧版本可能把供应商给的怪值原样存了进来，不知道真值就删掉这个字段，再在 invalid_from_provider 里写上它的名字，报告就显示未知） |
| `invalid_from_provider` | 只含 "followers"、"post_count" 且不重复的数组（都取到了有效值时删掉这个字段） |
| `bio` | 非空字符串（查过、对方没写简介时写 null；没查过或拿不准时删掉这个字段；旧版本可能把供应商回的空字符串原样存了进来） |

文件整个读不进来（不是 JSON、不是数组）时只出一行：`<文件> 无法读入名单：<原因>`。

### 测试观察用的记录文件与保存失败注入（契约 kol-test-observer/v1）

这一节只给自动化测试用，平时用不到。它整个由环境变量 `KOL_TEST_OBSERVER_EVENTS` 打开：没设这个变量、或者值为空时，collect、probe、enrich 的行为、输出和落盘，与没有这一节时完全相同，当前目录里放着 `.kol-save-fault.json` 也一样。

**记录文件。** `KOL_TEST_OBSERVER_EVENTS` 的值是一个文件的路径。测试观察器每一跑都设它，平时使用不用设。设了时，入口一启动就打开这个文件：不存在就新建，已存在就接着往后写，不清空。每条记录占一整行，是一个单行 JSON 对象，以换行结束；每个对象都有 `kind`（记录种类）和 `contract`（固定为 `"kol-test-observer/v1"`）。记录只写进这个文件：stdout 和 stderr 一行都不因此多写，除了这个文件也不因此写任何别的文件。这个文件打不开或写不进去时，入口在 stderr 说明原因，以 1 退出：启动时就打不开的，什么输入都不读；中途写不进去的，就停在那里，还没发出的请求都不再发。

**一、预留事件。** 设了 `KOL_TEST_OBSERVER_EVENTS` 时，collect、probe、enrich 写两种记录。

就绪记录：入口一启动、读取任何输入（命令行参数、配置、`task.json`）之前写一条，每一跑恰好一条。`entry` 取 `collect`、`probe` 或 `enrich`。

```
{"kind":"ready","contract":"kol-test-observer/v1","entry":"collect"}
```

预留记录：每一次预算预留尝试写一条，成没成都写。

```
{"kind":"reserve","contract":"kol-test-observer/v1","entry":"collect","scope":"task","endpoint":"/api/v1/tiktok/app/v3/fetch_video_search_result","unit_micro_usd":1000,"result":"reserved","attempt_id":3}
```

- `scope`：`task` 是写进 `task.json` 的任务账（collect、enrich）；`process` 是只在本进程里的账（probe）。
- `endpoint`：这次请求的 URL 路径，不含主机和查询串。
- `unit_micro_usd`：这一路的单价，单位是百万分之一美元。
- `result`：`reserved` 是预留成功，`rejected` 是被拒。
- `attempt_id`：只在 `scope` 为 `task` 且 `result` 为 `reserved` 时有，是这次尝试在任务账里的序号。
- `reason`：只在 `rejected` 时有，取五个之一。`budget`：已知额度不够付这一次。`ledger-unavailable`：费用账缺席、损坏或版本认不得。`pending`：账上有没结的预留。`root-conflict`：根预算与账上的上限冲突。`save-failed`：这次预留没能存进任务账，或本跑早先已有一次保存失败。

`reserved` 记录在这次预留已经存好（任务账）之后、真正发出这次 HTTP 请求之前写出。每一次真实的 HTTP 尝试（包括重试和换路）前面都有恰好一条 `reserved` 记录；被拒的预留不写 `reserved`。反过来不成立：进程在写出 `reserved` 之后、发出请求之前被杀掉时，会留下一条 `reserved` 却没有发出的请求。`rejected` 记录在被拒的那一刻写出，这次请求不发。

**二、让某一次保存故意失败。** 只对 collect 生效，也只在设了 `KOL_TEST_OBSERVER_EVENTS` 时生效。这时当前目录下有 `.kol-save-fault.json` 的话，collect 启动时读它一次，只读，不改也不删。

```
{"schema":"kol-save-fault/v1","point":"SP-R","occurrence":1}
```

`point` 是保存点，取五个之一：

- `SP-R`：每次真实 HTTP 尝试之前，把这次预留写进 `task.json` 的那次保存。
- `SP-200`：收到 HTTP 200 之后，把费用终态写进 `task.json` 的那次保存。
- `SP-N200`：收到非 200 的 HTTP 状态之后，把撤销终态写进 `task.json` 的那次保存。
- `SP-NS`：没拿到 HTTP 状态（例如连不上）之后，把保守留存的终态写进 `task.json` 的那次保存。
- `SP-BUD`：已知额度不足、停下时的断点保存；注入时作者文件和 `task.json` 都不写。

`occurrence` 是正整数 k。本跑里这个保存点第 k 次出现时，那一次保存不写盘，collect 照真实的保存失败收尾，和磁盘写失败走同一条路：stderr 报保存失败，原因写明是 `.kol-save-fault.json` 注入的。同一跑里这个保存点的其余各次和别的保存点都照常写。注入不改变请求的端点、价目、调度和重试次数。

生效的那一刻，记录文件里写一条命中记录，一跑最多一条。`attempt_id` 和 `endpoint` 只在 `SP-R`、`SP-200`、`SP-N200`、`SP-NS` 时有。

```
{"kind":"save-fault","contract":"kol-test-observer/v1","entry":"collect","point":"SP-R","occurrence":1,"attempt_id":3,"endpoint":"/api/v1/tiktok/app/v3/fetch_video_search_result","not_written":true}
```

退出时如果注入一直没生效，记录文件里写一条未命中记录。`seen` 是本跑里这个保存点实际出现的次数。`why` 是 `not-reached`（没到第 k 次）或 `invalid-file`（文件不是合格的 JSON、`schema` 不对、`point` 不在上面五个里，或 `occurrence` 不是正整数）；文件不合格时不注入、其余照常，读不出的字段写 `null`。

```
{"kind":"save-fault-miss","contract":"kol-test-observer/v1","entry":"collect","point":"SP-R","occurrence":1,"seen":0,"why":"not-reached"}
```

平时使用不需要、也不应该放这个文件。

**三、测试里怎么保证入口不发请求、怎么数发了几次。** 入口没有可替换的请求层，真起入口时：

- 不设 `TIKHUB_API_KEY`（或设成空）：第一次要发请求时就停下（collect 汇总的 `stopped` 为 `error`、退 2），不连网，也不写预留记录。只想走不发请求的那几条路（输入校验、读不出记忆之类）时这样起。
- 总上限给 0（配置里 `budget_usd` 为 0，或在一分钱还没花的目录上续跑带 `--budget 0`）：每一次预留都被拒（`rejected`，`reason` 为 `budget`），请求不发，按钱不够停下。目录里已经花过钱时，`--budget 0` 低于已占用金额，入口以 2 拒收（`总上限不能低于已占用金额`），也不写预留记录。
- 数请求：记录文件里 `result` 为 `reserved` 的记录，一条对应一次发请求之前的预留。一条都没有，就一个请求都没发；有的话是「最多发了这么多次」，进程在预留之后、发出之前被杀掉时，记了预留却没发。要数真发出去几次，得在请求那一侧看，入口本身不给这个数。

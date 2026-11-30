#!/usr/bin/env bash
# 取主干上一跑各份变异的成本报告（ADR-254）：CI 上变异分份与变异负载闸门都按它称每一摞有多重。
#
# 用法：bash scripts/check/main-costs.sh <输出文件>
# 要 GITHUB_REPOSITORY 与 GH_TOKEN；GITHUB_RUN_ID 是这一跑，跳过它自己。GITHUB_API_URL 不设就是 https://api.github.com。
#
# 挑哪一跑：主干上 push 触发、已经跑完的 check.yml 运行记录，从新到旧最多看 20 跑，取第一跑「各份变异齐了、都绿」的：
# 名字以『变异（第』起头的 job 恰好是 `变异（第 1/n 份）` 到 `变异（第 n/n 份）` 这 n 个、一个不多一个不少，结论都是 success。
# 份数 n 从那一跑的 job 名字读，不跟这一跑要分几份比：每种配置几秒与那一跑分了几份无关，改份数的那条 PR 与合入后的第一跑
# 才取得到改之前那几跑的数（ADR-262）。从那几个 job 的日志里摘出带 `MUTATION_COST_JSON ` 的行，原样写在输出文件第一行之后；
# 日志按文本摘（`grep -a`）：日志里夹一个 NUL 字节时 grep 会当它是二进制文件、不吐原行，却仍以 0 退出。
# 第一行是一行 JSON：{"schema":"main-mutation-costs/v1","run":<运行编号>,"headSha":"<提交>","shards":<那一跑分了几份>}。
# 取不到（列不出运行记录、20 跑里没有一跑各份都绿、某份日志取不下来或摘不出那一行）时第一行写
# {"schema":"main-mutation-costs/v1","unavailable":"<为什么>"}，后面什么都不写，照样以 0 退出 ——
# 取不到算不算红、分份怎么办，由读它的 `shard-load-rule.ts` 的 `mainCostWeights` 与两个入口定，这里不判。
# 这里只挑、只摘：报告的形状、几份是不是同一个提交、份与份有没有重叠，都由 `mainCostWeights` 核。
# 用法错（少参数、缺环境变量、没有 curl 或 jq）以 2 退出，这一跑红在这一步。
set -uo pipefail

out=${1:-}
if [ -z "$out" ] || [ "$#" -ne 1 ]; then
  echo "用法：bash scripts/check/main-costs.sh <输出文件>" >&2; exit 2
fi
if [ -z "${GITHUB_REPOSITORY:-}" ]; then echo "要 GITHUB_REPOSITORY（形如 owner/name）" >&2; exit 2; fi
for tool in curl jq grep; do command -v "$tool" > /dev/null || { echo "找不到 $tool" >&2; exit 2; }; done
repo=$GITHUB_REPOSITORY
self=${GITHUB_RUN_ID:-}
api=${GITHUB_API_URL:-https://api.github.com}
# 问 GitHub 一律经 ask：curl 带令牌（跳到存储那边取日志时 curl 不带过去）。不用 gh：日志里有终端控制字符，新版 gh 见了就不吐、以 1 退出。
# 限时：从开跑起一共 MAIN_COSTS_BUDGET 秒（默认 200，job 的超时是 5 分钟），每一问最多 30 秒、且不超过剩下的；
# 到点了或卡住的那一问照样走到「取不到」、写出文件 —— 等 job 超时被杀就什么都不写，下游全跳过，连按条数分都没有
deadline=$((SECONDS + ${MAIN_COSTS_BUDGET:-200}))
ask() {
  local left=$((deadline - SECONDS))
  [ "$left" -gt 0 ] || { echo "过了 ${MAIN_COSTS_BUDGET:-200} 秒的限时，不再问" >&2; return 1; }
  [ "$left" -le 30 ] || left=30
  curl -fsSL --max-time "$left" -H "Authorization: Bearer ${GH_TOKEN:-}" -H 'Accept: application/vnd.github+json' "$api/$1"
}
mkdir -p "$(dirname "$out")" || exit 2

none() {
  jq -nc --arg why "$1" '{schema: "main-mutation-costs/v1", unavailable: $why}' > "$out" || exit 2
  echo "::warning title=主干实测::取不到主干上一跑的变异实测（$1）"
  exit 0
}

runs=$(ask "repos/$repo/actions/workflows/check.yml/runs?branch=main&event=push&status=completed&per_page=20" \
         | jq -r '.workflow_runs[] | "\(.id) \(.head_sha)"') || none "列不出主干上的运行记录"
body=$(mktemp) || exit 2
while read -r id sha; do
  [ -n "$id" ] && [ "$id" != "$self" ] || continue
  # 齐了、都绿才交回那几个 job 的编号，否则交回空行：名字排好序恰好是第 1/n 到第 n/n 份（n 就是变异 job 的个数），结论都是 success；
  # 一个变异 job 都没有时也交回空行（下面份数是 0 就跳过）
  jobs=$(ask "repos/$repo/actions/runs/$id/jobs?per_page=100" \
           | jq -r '[.jobs[] | select(.name | startswith("变异（第"))] as $m | ($m | length) as $n
                    | if all($m[]; .conclusion == "success")
                         and ($m | map(.name) | sort) == ([range(1; $n + 1) | "变异（第 \(.)/\($n) 份）"] | sort)
                      then $m | map(.id | tostring) | join(" ") else "" end') \
    || none "读不出 run $id 的 job 列表"
  read -r -a ids <<< "$jobs"
  shards=${#ids[@]}
  [ "$shards" -gt 0 ] || continue
  : > "$body"
  for job in "${ids[@]}"; do
    ask "repos/$repo/actions/jobs/$job/logs" | grep -aF 'MUTATION_COST_JSON ' >> "$body" \
      || none "run $id 的 job $job：日志取不下来，或里面没有成本报告那一行"
  done
  { jq -nc --argjson run "$id" --arg sha "$sha" --argjson shards "$shards" '{schema: "main-mutation-costs/v1", run: $run, headSha: $sha, shards: $shards}' && cat "$body"; } > "$out" || exit 2
  echo "主干实测：取自 run $id（提交 ${sha:0:7}）的 $shards 份变异"
  exit 0
done <<< "$runs"
none "主干最近 20 跑里没有一跑各份变异齐了、都绿"

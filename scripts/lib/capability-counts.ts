/**
 * meta.json 里「每一样能力，有几个已测、几个不可用、几个没查过」那张表（U7.d）。
 *
 * 原先长在 render.ts 里，只有自检一条跑通的路径验到它，别的输入组合没人验过（ADR-90 第七节那张欠条）；
 * 挪到这里，由需求测试按输入组合逐个验（ADR-273）。render 只接线。
 *
 * 三个桶各数各的（P1）：「没查过」是那一格整个缺席，「不可用」是查了、写明测不出来。
 * 把前者并进后者，三项之和照样等于总数，平账的那条一声不吭（ADR-90 第三节），所以三个桶要分别断言。
 */
import { accountKey } from './assessment.js'
import type { AccountAssessment, Creator, ManualMeasurement } from './types.js'

export interface CapabilityCount {
  total: number
  measured: number
  unavailable: number
  unqueried: number
}

export interface CapabilityCounts {
  email_verification: CapabilityCount
  audience_geo: CapabilityCount
  public_post_sample: CapabilityCount
  audience_quality_risk: CapabilityCount
  creator_activity: CapabilityCount
  collaboration_quote: CapabilityCount
}

/** 名单上出现的全部账号：每人的主账号，加上他关联的另一平台账号（`linked_handle` 写成 `平台:账号名`）。同一账号只算一次 */
export const accountKeysFor = (list: Creator[]): Set<string> => {
  const keys = new Set<string>()
  for (const c of list) {
    keys.add(accountKey(c.platform, c.handle))
    if (!c.linked_handle) continue
    const split = c.linked_handle.indexOf(':')
    const platform = c.linked_handle.slice(0, split)
    const handle = c.linked_handle.slice(split + 1)
    if ((platform === 'tiktok' || platform === 'instagram') && handle) {
      keys.add(accountKey(platform, handle))
    }
  }
  return keys
}

/** 一样按账号算的能力：那一格缺席的记没查过，写着 unavailable 的记不可用，写着 measured 的记已测 */
export const countMeasurements = <T>(total: number, values: Array<ManualMeasurement<T> | undefined>): CapabilityCount => ({
  total,
  measured: values.filter(v => v?.status === 'measured').length,
  unavailable: values.filter(v => v?.status === 'unavailable').length,
  unqueried: total - values.filter(Boolean).length,
})

/**
 * 六样能力各自的计数。邮箱验证与受众地域按人数，其余四样按名单上的账号数（主账号加关联账号）；
 * 增强结果里有、名单上没有的账号不算。`accounts` 缺席（没有增强结果）时，按账号算的四样整份记没查过。
 */
export function capabilityCounts(
  creators: Creator[],
  accounts: Record<string, AccountAssessment> | undefined,
): CapabilityCounts {
  const accountKeys = accountKeysFor(creators)
  const assessedAccounts = [...accountKeys].map(k => accounts?.[k])
  // P5.f：外部邮箱验证一家都没接。名单上带着的 email_verified（盘上原样带进来的，true、false 都一样）
  // 不是验证结果，不记 measured —— 记了，人人带着时那句「未做有效性验证」就不印了（ADR-150）。
  // 接邮箱验证那一天，在这里改成数它写下的结果。
  const emailVerified = 0
  const audienceGeo = creators.filter(c => c.audience_geo !== undefined).length
  return {
    email_verification: {
      total: creators.length, measured: emailVerified, unavailable: 0,
      unqueried: creators.length - emailVerified,
    },
    audience_geo: {
      total: creators.length, measured: audienceGeo, unavailable: 0,
      unqueried: creators.length - audienceGeo,
    },
    public_post_sample: countMeasurements(
      accountKeys.size, assessedAccounts.map(a => a?.sample)),
    audience_quality_risk: countMeasurements(
      accountKeys.size, assessedAccounts.map(a => a?.metrics?.audience_quality_risk)),
    creator_activity: countMeasurements(
      accountKeys.size, assessedAccounts.map(a => a?.metrics?.activity_status)),
    collaboration_quote: countMeasurements(
      accountKeys.size, assessedAccounts.map(a => a?.collaboration_quote)),
  }
}

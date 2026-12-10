import type { FishingStatsAccount } from '@/components/FishingReportPanel';

function parseUpdatedAt(value?: string | null): number {
  if (!value) return Number.MIN_SAFE_INTEGER;
  const ts = Date.parse(value);
  return Number.isNaN(ts) ? Number.MIN_SAFE_INTEGER : ts;
}

/** 按最近更新时间降序排列统计账号，同时间下将已识别 UID 排在「默认记录」之前。 */
export function sortFishingAccounts(accounts: readonly FishingStatsAccount[]): FishingStatsAccount[] {
  return [...accounts].sort((a, b) => {
    const timeDiff = parseUpdatedAt(b.updated_at) - parseUpdatedAt(a.updated_at);
    if (timeDiff !== 0) return timeDiff;
    const aIsDefault = a.key === 'default' ? 1 : 0;
    const bIsDefault = b.key === 'default' ? 1 : 0;
    if (aIsDefault !== bIsDefault) return aIsDefault - bIsDefault;
    return a.key.localeCompare(b.key);
  });
}

/** 解析统计页应当展示的账号键：优先保留用户当前选择，其次选择最近活跃账号。 */
export function resolvePreferredAccountKey(
  accounts: readonly FishingStatsAccount[],
  currentKey: string | null,
  backendSelectedKey?: string | null,
): string {
  if (currentKey && accounts.some((acc) => acc.key === currentKey)) {
    return currentKey;
  }
  const sorted = sortFishingAccounts(accounts);
  if (sorted.length > 0) {
    return sorted[0].key;
  }
  return backendSelectedKey || 'default';
}

/** 构造局域网 Web 接口请求路径，与 Rust `FishingStatsQuery` 的 `accountKey` 字段对齐。 */
export function buildFishingStatsApiPath(
  basePath: '/fishing-stats' | '/fishing-stats/clear',
  accountKey?: string | null,
): string {
  const key = accountKey?.trim();
  if (!key) return basePath;
  return `${basePath}?accountKey=${encodeURIComponent(key)}`;
}

/** 格式化账号下拉选项文案。 */
export function formatFishingAccountOption(account: FishingStatsAccount): string {
  if (account.days_count > 0) {
    return `${account.label}（${account.days_count} 天）`;
  }
  return account.label;
}

/** 生成按账号区分的导出文件名。 */
export function buildFishingStatsExportFilename(
  accountKey: string | undefined | null,
  todayKey: string,
): string {
  const key = accountKey?.trim();
  if (key && key !== 'default') {
    const safe = key.replace(/[^A-Za-z0-9_-]/g, '-');
    return `maapetit-fishing-stats-${safe}-${todayKey}.json`;
  }
  return `maapetit-fishing-stats-${todayKey}.json`;
}

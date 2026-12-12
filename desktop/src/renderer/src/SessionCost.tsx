import { useMemo } from "react";
import type { AuthMode, ChatItem } from "../../shared/types";
import { cacheStats, cacheTtlMs } from "./cache-stats";
import { Icon } from "./Icon";
import { cacheHitRate, hitRateText } from "./presentation";

/** Issue #63: what the dollar figure means depends on how the server signs in to Claude. */
const COST_LABEL: Record<AuthMode | "unknown", { title: string; note: string }> = {
  "claude-login": { title: "本会话等价 API 费用（估算）", note: "用 Claude 登录时没有按 token 计的账单：这是 Claude Code 按标价算的等价 API 费用，实际消耗的是订阅额度。" },
  "api-key": { title: "本会话费用（估算）", note: "费用是 Claude Code 按自带标价算的估算值；经中转使用 API key 时，按中转自己的价格扣费，金额可能不同。" },
  unknown: { title: "本会话费用（估算）", note: "费用按 Claude Code 返回的美元估算值累计，实际收费以服务商账单为准。" },
};

export function SessionCost({ items, authMode, cache = cacheStats(items, cacheTtlMs(authMode)) }: { items: ChatItem[]; authMode?: AuthMode; cache?: ReturnType<typeof cacheStats> }) {
  const sums = useMemo(() => {
    const totals = { cost: 0, prices: 0, unknown: 0, turns: 0, reports: 0, mainOnly: false, input: 0, output: 0, read: 0, write: 0 };
    for (const item of items) {
      if (item.kind !== "turn") continue;
      totals.turns++;
      if (item.costUsd != null) { totals.cost += item.costUsd; totals.prices++; }
      if (item.costUnknown) totals.unknown++;
      if (!item.usage) continue;
      totals.reports++;
      totals.mainOnly ||= !!item.usage.mainOnly;
      totals.input += item.usage.inputTokens;
      totals.output += item.usage.outputTokens;
      totals.read += item.usage.cacheReadTokens;
      totals.write += item.usage.cacheWriteTokens;
    }
    return totals;
  }, [items]);
  const label = COST_LABEL[authMode ?? "unknown"] ?? COST_LABEL.unknown;
  // Issue #63: the same cache hit rate as each turn's line, over the whole session; and all tokens together.
  const rate = cacheHitRate({ inputTokens: sums.input, outputTokens: sums.output, cacheReadTokens: sums.read, cacheWriteTokens: sums.write });
  const total = sums.input + sums.output + sums.read + sums.write;
  return <div className="session-cost">
    {label.title}：{sums.turns && !sums.prices ? "暂无数据" : "$" + sums.cost.toFixed(2)}{sums.unknown > 0 && sums.prices > 0 ? "+" : ""}
    <button popoverTarget="session-cost-details" title="查看费用和 token 明细" aria-label="查看费用和 token 明细"><Icon name="info" size={14} /></button>
    <div popover="auto" id="session-cost-details" className="cost-details">
      <strong>本会话用量</strong>
      <dl>{([["输入", sums.input], ["输出", sums.output], ["缓存读取", sums.read], ["缓存写入", sums.write]] as const).map(([label, value]) =>
        <div key={label}><dt>{label}</dt><dd>{sums.reports ? value.toLocaleString() : "—"}</dd></div>)}
        <div data-testid="session-tokens-total" title="输入 + 输出 + 缓存读取 + 缓存写入"><dt>合计</dt><dd>{sums.reports ? total.toLocaleString() : "—"}</dd></div>
        <div data-testid="session-cache-rate" title="缓存命中率 = 缓存读 ÷（输入 + 缓存读 + 缓存写），按本会话累计值计算"><dt>缓存命中</dt><dd>{sums.reports && rate !== undefined ? hitRateText(rate) : "—"}</dd></div>
      </dl>
      <div className={cache.losses.size ? "cache-loss-summary" : undefined} data-testid="cache-loss-summary"
        title="轮前上下文至少 2 万 token，本轮缓存写入减去本轮新增的上下文后仍达其一半，且自上一轮结束后没有压缩记录时，估为丢缓存（旧内容被重新写了一遍）。缺少轮前上下文的旧记录会跳过。保温和旁路快问不单独计次，也可能刷新缓存；旁路用量可能并入主轮。">{cache.summary}</div>
      <p>{label.note}</p>
      <small>共 {sums.turns} 轮，收到 {sums.prices} 轮费用和 {sums.reports} 轮 token 数据。{sums.mainOnly && "部分轮次仅统计主对话。"}{sums.unknown > 0 && `${sums.unknown} 轮是会话接续或分叉后的第一轮，Claude Code 报的是含之前各轮的累计值，这几轮的费用未计入。`}合计 = 输入 + 输出 + 缓存读取 + 缓存写入。</small>
    </div>
  </div>;
}

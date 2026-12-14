import type { ArticleCandidate } from "@orca-newsroom/contracts";
import { sha256Hex } from "./edition.js";

export interface BreakingWhitelistRuleConfig {
  /** 允许触发快讯的官方状态页/安全通告/权威媒体域名白名单 */
  allowedHosts: string[];
  /** 允许触发快讯的受信任 sourceId 前缀 */
  allowedSourcePrefixes: string[];
}

export const DEFAULT_BREAKING_WHITELIST: BreakingWhitelistRuleConfig = {
  allowedHosts: [
    "githubstatus.com",
    "status.openai.com",
    "status.anthropic.com",
    "status.cloud.google.com",
    "cloudflarestatus.com",
    "health.aws.amazon.com",
    "status.npmjs.org",
    "cve.org",
    "nvd.nist.gov",
    "cisa.gov",
    "cac.gov.cn",
    "miit.gov.cn",
    "federalreserve.gov",
    "ecb.europa.eu"
  ],
  allowedSourcePrefixes: ["status:", "security:", "official-breaking:"]
};

const URGENT_SIGNAL_PATTERN =
  /(major\s+outage|service\s+disruption|widespread\s+outage|elevated\s+error|critical\s+vulnerability|zero-day|0-day|CVE-\d{4}-\d{4,}|emergency\s+patch|immediate\s+action|大范围中断|服务中断|高危漏洞|零日漏洞|紧急修复|立即处置|突发通告|紧急停服|立即退役)/i;

const EXCLUDED_NOISE_PATTERN =
  /(scheduled\s+maintenance|planned\s+maintenance|计划内维护|例行维护|娱乐|八卦|明星|融资|榜单冲高|热搜|限时免费|限时促销|限时折扣|免费领取|邀请返利|抽奖送|优惠券|喜加一|giveaway|promo\s+code)/i;

export interface BreakingEvaluationResult {
  qualified: boolean;
  reason: string;
  factHash: string;
  candidateKey: string;
}

/**
 * Server 端重大快讯硬规则过滤器：
 * 必须同时满足“受信任白名单来源 + 紧迫影响信号 + 非排除噪音”，防止频繁唤醒 Codex 消耗额度。
 */
export function evaluateBreakingCandidate(
  article: ArticleCandidate,
  config: BreakingWhitelistRuleConfig = DEFAULT_BREAKING_WHITELIST
): BreakingEvaluationResult {
  const factHash = sha256Hex(`${article.title.trim()}|${article.canonicalUrl}`);
  const candidateKey = `brk-${factHash.slice(0, 16)}`;

  let host = "";
  try {
    host = new URL(article.canonicalUrl).hostname.toLowerCase();
  } catch {
    return { qualified: false, reason: "invalid_url", factHash, candidateKey };
  }

  const hostTrusted = config.allowedHosts.some(
    (allowed) => host === allowed || host.endsWith(`.${allowed}`)
  );
  const sourceTrusted = config.allowedSourcePrefixes.some((prefix) =>
    article.sourceId.startsWith(prefix)
  );

  if (!hostTrusted && !sourceTrusted) {
    return { qualified: false, reason: "source_not_in_whitelist", factHash, candidateKey };
  }

  const combinedText = `${article.title}\n${article.summary ?? ""}`;
  if (EXCLUDED_NOISE_PATTERN.test(combinedText)) {
    return { qualified: false, reason: "matched_excluded_noise", factHash, candidateKey };
  }

  if (!URGENT_SIGNAL_PATTERN.test(combinedText)) {
    return { qualified: false, reason: "no_urgent_signal", factHash, candidateKey };
  }

  return {
    qualified: true,
    reason: "whitelist_and_urgent_signal_matched",
    factHash,
    candidateKey
  };
}

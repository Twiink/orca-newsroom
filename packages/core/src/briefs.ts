export interface BriefTriageInput {
  source: string;
  channel: string;
  issueId: string;
  revision: number;
  title: string;
  receivedAt: string;
  rawMarkdown: string;
}

export interface ParsedBriefBullet {
  headline: string;
  detail: string;
  text: string;
}

export interface BriefPromotionCandidate {
  source: string;
  channel: string;
  issueId: string;
  headline: string;
  detail: string;
  vaultLink?: string;
}

export interface TriagedBriefChannel {
  source: string;
  channel: string;
  issueId: string;
  revision: number;
  title: string;
  vaultLink?: string;
  keptItems: Array<{ headline: string; detail: string }>;
  skipped: {
    previousEdition: number;
    mainPool: number;
    crossChannel: number;
  };
}

export interface BriefTriageResult {
  promotionCandidates: BriefPromotionCandidate[];
  channels: TriagedBriefChannel[];
  stats: {
    totalBriefs: number;
    totalItems: number;
    keptItems: number;
    skippedPreviousEdition: number;
    skippedMainPool: number;
    skippedCrossChannel: number;
    promotionCandidateCount: number;
  };
}

const PRIORITY_PROMOTION_CHANNELS = new Set([
  "开发",
  "人工智能",
  "安全",
  "科技",
  "政务",
  "财经",
  "综合",
  "OpenAI",
  "Google",
  "苹果",
  "华为",
  "腾讯",
  "阿里巴巴"
]);

const POLITICAL_MACRO_SIGNAL =
  /(?:中央(?:经济工作|政治局|财经|金融|农村工作)|全国人大|全国政协|国务院(?:常务会议|办公厅|关税|食安办)|中共中央|全会|两会|十五五|财政部|发改委|央行|中国人民银行|商务部|外交部|网信办|工信部|税务总局|医保局|市场监管|消费税|关税|降准|降息|赤字|国债|就业优先|民营经济|体制改革|立法|峰会|中美|中欧|地缘|制裁|停火|大选)/;

const LATIN_STOPWORDS = new Set([
  "ai",
  "api",
  "app",
  "com",
  "org",
  "net",
  "www",
  "http",
  "https",
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "new",
  "news",
  "data",
  "tech",
  "code",
  "dev",
  "pro",
  "max",
  "plus",
  "beta",
  "2024",
  "2025",
  "2026",
  "2027"
]);

const CJK_STOP_PHRASES = [
  "人工智能",
  "开发者",
  "表示",
  "宣布",
  "发布",
  "推出",
  "升级",
  "正式",
  "上线",
  "显示",
  "支持",
  "推进",
  "关注",
  "问题",
  "工作",
  "研究",
  "技术",
  "领域",
  "用户",
  "数据",
  "模型",
  "系统",
  "功能",
  "市场",
  "行业",
  "企业",
  "公司",
  "中国",
  "美国",
  "全球",
  "最新",
  "重大",
  "持续",
  "相关",
  "服务",
  "产品",
  "平台",
  "进行",
  "实现",
  "提供",
  "提高",
  "增强",
  "推动",
  "发展",
  "应用",
  "影响",
  "分析",
  "介绍",
  "分享",
  "经验",
  "探索",
  "计划",
  "预计",
  "成为",
  "有望",
  "指出",
  "强调",
  "引发",
  "助力",
  "进一步",
  "标志",
  "会议",
  "政策",
  "明确",
  "部署",
  "落实",
  "措施",
  "举措",
  "部门",
  "重点",
  "协同",
  "印发",
  "通知",
  "提出",
  "要求",
  "加强",
  "促进",
  "意见",
  "方案",
  "开展",
  "加快",
  "深化",
  "完善",
  "优化",
  "聚焦",
  "围绕",
  "召开",
  "传达",
  "学习",
  "贯彻",
  "精神",
  "落地",
  "全面"
];

const GENERIC_PROMOTION_NOISE =
  /^(?:AI\s*在.+中的(?:应用|挑战|整合探讨)|人工智能引发的|成为\s+.+\s+的经验总结|.+融资动态)/i;

interface TextFeatures {
  quotedTitles: Set<string>;
  strongLatin: Set<string>;
  latin: Set<string>;
  cjkBigrams: Set<string>;
  all: Set<string>;
}

function stripMarkdownFormatting(input: string): string {
  return input
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, "$1")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractFeatures(raw: string): TextFeatures {
  const clean = stripMarkdownFormatting(raw);
  const quotedTitles = new Set<string>();
  for (const m of clean.matchAll(/《([^《》]{3,40})》/g)) {
    const t = m[1]?.trim().toLowerCase();
    if (t) quotedTitles.add(t);
  }

  const latin = new Set<string>();
  const strongLatin = new Set<string>();
  for (const m of clean.matchAll(/[a-z0-9][a-z0-9._+-]{1,30}/gi)) {
    const token = m[0].toLowerCase().replace(/^[._+-]+|[._+-]+$/g, "");
    if (token.length < 2 || LATIN_STOPWORDS.has(token)) continue;
    // Skip plain small integers like 1, 2, 10 unless they carry decimals or letters
    if (/^\d{1,2}$/.test(token)) continue;
    latin.add(token);
    const hasLetter = /[a-z]/.test(token);
    const hasDigit = /\d/.test(token);
    if (
      /^cve-\d{4}-\d{4,}$/i.test(token) ||
      (hasLetter && token.length >= 5) ||
      (hasLetter && hasDigit && token.length >= 2)
    ) {
      strongLatin.add(token);
    }
  }

  let cjkSource = clean;
  for (const phrase of CJK_STOP_PHRASES) {
    cjkSource = cjkSource.split(phrase).join(" ");
  }
  const cjkBigrams = new Set<string>();
  for (const m of cjkSource.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0];
    for (let i = 0; i < seg.length - 1; i++) {
      cjkBigrams.add(seg.slice(i, i + 2));
    }
  }

  const all = new Set<string>([...latin, ...cjkBigrams]);
  return { quotedTitles, strongLatin, latin, cjkBigrams, all };
}

function isLikelyDuplicate(candidate: TextFeatures, reference: TextFeatures): boolean {
  for (const qt of candidate.quotedTitles) {
    if (reference.quotedTitles.has(qt)) return true;
  }

  let sharedStrongLatin = 0;
  for (const tok of candidate.strongLatin) {
    if (reference.strongLatin.has(tok) || reference.latin.has(tok)) {
      if (/^cve-\d{4}-\d{4,}$/i.test(tok)) return true;
      sharedStrongLatin += 1;
    }
  }

  let sharedLatin = 0;
  for (const tok of candidate.latin) {
    if (reference.latin.has(tok)) sharedLatin += 1;
  }

  let sharedCjk = 0;
  for (const bg of candidate.cjkBigrams) {
    if (reference.cjkBigrams.has(bg)) sharedCjk += 1;
  }

  const sharedTotal = sharedLatin + sharedCjk;
  if (sharedStrongLatin >= 2) return true;
  if (sharedStrongLatin >= 1 && (sharedCjk >= 2 || sharedLatin >= 2)) return true;
  if (sharedCjk >= 4) return true;

  const denom = Math.min(candidate.all.size, reference.all.size);
  if (denom >= 4 && sharedTotal >= 3 && sharedTotal / denom >= 0.45) {
    return true;
  }
  return false;
}

/**
 * 解析 iDaily / AIHOT 原始简报中的要点条目（兼容 `- **标题**：正文` 与普通列表行）。
 */
export function parseBriefBullets(rawMarkdown: string): ParsedBriefBullet[] {
  const bullets: ParsedBriefBullet[] = [];
  const lines = rawMarkdown.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(?:[-*+]\s+|\d+\.\s+)(.+)$/);
    if (!match?.[1]) continue;
    const itemText = match[1].trim();
    if (!itemText || itemText.startsWith("[AIHOT 原文]")) continue;

    const boldMatch = itemText.match(/^\*\*([^*]{2,120})\*\*\s*[：:·—-]?\s*(.*)$/);
    if (boldMatch?.[1]) {
      const headline = stripMarkdownFormatting(boldMatch[1]);
      const detail = stripMarkdownFormatting(boldMatch[2] ?? "");
      if (headline) {
        bullets.push({
          headline,
          detail,
          text: detail ? `${headline}：${detail}` : headline
        });
      }
      continue;
    }

    const colonMatch = itemText.match(/^([^：:]{2,80})[：:]\s*(.+)$/);
    if (colonMatch?.[1] && !/^https?$/i.test(colonMatch[1])) {
      const headline = stripMarkdownFormatting(colonMatch[1]);
      const detail = stripMarkdownFormatting(colonMatch[2] ?? "");
      if (headline) {
        bullets.push({
          headline,
          detail,
          text: detail ? `${headline}：${detail}` : headline
        });
      }
      continue;
    }

    const clean = stripMarkdownFormatting(itemText);
    if (clean.length >= 4) {
      bullets.push({ headline: clean.slice(0, 80), detail: clean.length > 80 ? clean : "", text: clean });
    }
  }

  return bullets;
}

function extractReportSegments(markdown: string): TextFeatures[] {
  const segments: TextFeatures[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("---") || line.startsWith("> [!") || line.startsWith("> [[")) continue;
    const clean = stripMarkdownFormatting(line.replace(/^#{1,6}\s+/, "").replace(/^[-*+]\s+/, ""));
    if (clean.length < 8) continue;
    // Split long paragraphs by Chinese/English sentence breaks for higher precision matching
    for (const piece of clean.split(/[。！？；]/)) {
      const p = piece.trim();
      if (p.length >= 8) {
        segments.push(extractFeatures(p));
      }
    }
  }
  return segments;
}

function promotionSignalScore(bullet: ParsedBriefBullet, channel: string): number {
  if (GENERIC_PROMOTION_NOISE.test(bullet.headline)) return -1;
  let score = 0;
  if (["开发", "安全", "人工智能", "科技", "政务"].includes(channel)) score += 3;
  else if (channel === "财经") score += 2;
  else score += 1;

  const text = bullet.text;
  if (/(?:CVE-\d{4}-\d+|漏洞|紧急状态|攻击|罚款|重罚|收购|开源|停止|停更|维护|集成|发布|推出|协议|条例|出口|芯片|融资|亿|万|%|\d+\.\d+)/i.test(text)) {
    score += 3;
  }
  if (POLITICAL_MACRO_SIGNAL.test(text)) {
    score += 3;
  }
  if (/[A-Z][A-Za-z0-9.+_-]{2,}/.test(bullet.headline)) {
    score += 2;
  }
  if (bullet.detail.length >= 24) {
    score += 1;
  }
  return score;
}

/**
 * 对当期收到的原始简报执行三层预处理：
 * 1. 过滤与上一期归档报告高度重合的隔夜/回放旧闻；
 * 2. 标出已被当期主文章池覆盖的条目；
 * 3. 消除同批次 iDaily 频道间的重复条目，并从重点频道筛出“主库遗漏、适合反查一手原文晋升主栏”的候选线索。
 */
export function triageBriefs(params: {
  briefs: BriefTriageInput[];
  mainPoolHeadlines?: string[];
  previousReportMarkdown?: string;
  vaultLinkByIssueId?: Map<string, string>;
  maxPromotionCandidates?: number;
}): BriefTriageResult {
  const prevFeatures = params.previousReportMarkdown
    ? extractReportSegments(params.previousReportMarkdown)
    : [];
  const mainPoolFeatures = (params.mainPoolHeadlines ?? [])
    .map((h) => stripMarkdownFormatting(h))
    .filter((h) => h.length >= 6)
    .map((h) => extractFeatures(h));

  // Process core topic channels first so cross-channel dedupe prefers topic channels over company/general channels
  const channelPriority = (channel: string): number => {
    const idx = ["开发", "安全", "人工智能", "科技", "政务", "财经", "汽车", "医疗", "数字货币"].indexOf(channel);
    return idx === -1 ? 99 : idx;
  };
  const orderedBriefs = [...params.briefs].sort(
    (a, b) => channelPriority(a.channel) - channelPriority(b.channel) || a.channel.localeCompare(b.channel)
  );

  const seenKeptFeatures: TextFeatures[] = [];
  const channels: TriagedBriefChannel[] = [];
  const scoredPromotions: Array<{ score: number; candidate: BriefPromotionCandidate }> = [];

  let totalItems = 0;
  let keptItemsTotal = 0;
  let skippedPreviousEdition = 0;
  let skippedMainPool = 0;
  let skippedCrossChannel = 0;

  for (const brief of orderedBriefs) {
    const bullets = parseBriefBullets(brief.rawMarkdown);
    const vaultLink = params.vaultLinkByIssueId?.get(brief.issueId);
    const keptItems: Array<{ headline: string; detail: string }> = [];
    const skipped = { previousEdition: 0, mainPool: 0, crossChannel: 0 };

    for (const bullet of bullets) {
      totalItems += 1;
      const headlineFeat = extractFeatures(bullet.headline);
      const fullFeat = extractFeatures(bullet.text);

      if (prevFeatures.some((ref) => isLikelyDuplicate(headlineFeat, ref) || isLikelyDuplicate(fullFeat, ref))) {
        skipped.previousEdition += 1;
        skippedPreviousEdition += 1;
        continue;
      }

      if (mainPoolFeatures.some((ref) => isLikelyDuplicate(headlineFeat, ref) || isLikelyDuplicate(fullFeat, ref))) {
        skipped.mainPool += 1;
        skippedMainPool += 1;
        continue;
      }

      if (seenKeptFeatures.some((ref) => isLikelyDuplicate(headlineFeat, ref) || isLikelyDuplicate(fullFeat, ref))) {
        skipped.crossChannel += 1;
        skippedCrossChannel += 1;
        continue;
      }

      seenKeptFeatures.push(fullFeat);
      keptItems.push({ headline: bullet.headline, detail: bullet.detail });
      keptItemsTotal += 1;

      if (brief.source === "iDaily" && PRIORITY_PROMOTION_CHANNELS.has(brief.channel)) {
        const score = promotionSignalScore(bullet, brief.channel);
        if (score >= 4) {
          scoredPromotions.push({
            score,
            candidate: {
              source: brief.source,
              channel: brief.channel,
              issueId: brief.issueId,
              headline: bullet.headline,
              detail: bullet.detail,
              ...(vaultLink ? { vaultLink } : {})
            }
          });
        }
      }
    }

    channels.push({
      source: brief.source,
      channel: brief.channel,
      issueId: brief.issueId,
      revision: brief.revision,
      title: brief.title,
      ...(vaultLink ? { vaultLink } : {}),
      keptItems,
      skipped
    });
  }

  const maxPromos = params.maxPromotionCandidates ?? 22;
  const promotionCandidates = scoredPromotions
    .sort((a, b) => b.score - a.score)
    .slice(0, maxPromos)
    .map((entry) => entry.candidate);

  return {
    promotionCandidates,
    channels,
    stats: {
      totalBriefs: orderedBriefs.length,
      totalItems,
      keptItems: keptItemsTotal,
      skippedPreviousEdition,
      skippedMainPool,
      skippedCrossChannel,
      promotionCandidateCount: promotionCandidates.length
    }
  };
}

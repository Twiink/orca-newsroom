import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DeliveryChannel, EditionId, NewsroomConfig } from "@orca-newsroom/contracts";
import type { NewsroomServerClient } from "@orca-newsroom/client-sdk";
import { formatEditionId, Handoff, type HealthAlert } from "@orca-newsroom/core";
import type { DeliveryResult } from "./delivery.js";

const execFileAsync = promisify(execFile);

const ALERT_STATE_KEY = "alerts-state";
const MAX_ERROR_LOG_BYTES = 512 * 1024;
const DEFAULT_PUBLISH_SLA_MINUTES = 15;
const DEFAULT_WORKING_GRACE_MINUTES = 15;
const DEFAULT_MISSED_WINDOW_MINUTES = 360; // 6 hours
const DEFAULT_STUCK_DELIVERY_MINUTES = 10;
const DEFAULT_COOLDOWN_MINUTES = 120;
const DEFAULT_PRECHECK_FAILURE_THRESHOLD = 3;

export interface ErrorLogEntry {
  ts: string;
  command: string;
  message: string;
  editionId?: EditionId;
  key?: string;
}

export interface AlertSentRecord {
  lastNotifiedAt: string;
  count: number;
  title: string;
  kind: HealthAlert["kind"];
}

export interface AlertState {
  sent: Record<string, AlertSentRecord>;
  pending: HealthAlert[];
  consecutiveFailures: Record<string, number>;
}

export interface OutOfBandDispatchOptions {
  disableOutOfBand?: boolean;
  fetchImpl?: typeof fetch;
  execFileImpl?: (
    file: string,
    args: string[],
    options?: { timeout?: number }
  ) => Promise<{ stdout: string; stderr: string }>;
  webhookUrl?: string;
  webhookToken?: string;
  enableDesktopNotify?: boolean;
}

export interface HealthCheckOptions extends OutOfBandDispatchOptions {
  nowImpl?: () => Date;
  publishSlaMinutes?: number;
  workingGraceMinutes?: number;
  stuckDeliveryMinutes?: number;
  cooldownMinutes?: number;
}

function emptyAlertState(): AlertState {
  return { sent: {}, pending: [], consecutiveFailures: {} };
}

export function sanitizeAlertText(raw: string): string {
  return raw
    .replace(/\r?\n+/g, " ")
    .replace(/\b(?:https?|s3|postgres(?:ql)?):\/\/\S+/gi, "[已隐藏地址]")
    .replace(/(?:bearer|token|secret|password|apikey|api_key)\s*[=:]\s*\S+/gi, "[已脱敏]")
    .trim();
}

function getZonedParts(date: Date, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dateYmd: string;
} {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const year = Number(map.get("year") ?? "2026");
  const month = Number(map.get("month") ?? "1");
  const day = Number(map.get("day") ?? "1");
  const rawHour = Number(map.get("hour") ?? "0");
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.get("minute") ?? "0");
  const dateYmd = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { year, month, day, hour, minute, dateYmd };
}

function shiftDateYmd(dateYmd: string, deltaDays: number): string {
  const [y, m, d] = dateYmd.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function parseHhmmMinutes(hhmm: string, fallbackMinutes: number): number {
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMinutes;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return fallbackMinutes;
  }
  return h * 60 + min;
}

/**
 * 找出在当前时区下已过发布 SLA 但仍在监控回看窗口内的期次及逾期分钟数。
 */
export function findDueEditions(
  config: NewsroomConfig,
  now: Date,
  slaMinutes = DEFAULT_PUBLISH_SLA_MINUTES,
  maxWindowMinutes = DEFAULT_MISSED_WINDOW_MINUTES
): Array<{ editionId: EditionId; overdueMinutes: number; scheduledPublish: string }> {
  const zoned = getZonedParts(now, config.general.timezone);
  const nowMinutes = zoned.hour * 60 + zoned.minute;
  const morningMin = parseHhmmMinutes(config.schedule.morningPublish, 9 * 60);
  const eveningMin = parseHhmmMinutes(config.schedule.eveningPublish, 21 * 60);
  const yesterday = shiftDateYmd(zoned.dateYmd, -1);

  const candidates: Array<{
    editionId: EditionId;
    minutesSinceScheduled: number;
    scheduledPublish: string;
  }> = [
    {
      editionId: formatEditionId(zoned.dateYmd, "AM"),
      minutesSinceScheduled: nowMinutes - morningMin,
      scheduledPublish: config.schedule.morningPublish
    },
    {
      editionId: formatEditionId(zoned.dateYmd, "PM"),
      minutesSinceScheduled: nowMinutes - eveningMin,
      scheduledPublish: config.schedule.eveningPublish
    },
    {
      editionId: formatEditionId(yesterday, "PM"),
      minutesSinceScheduled: nowMinutes + 24 * 60 - eveningMin,
      scheduledPublish: config.schedule.eveningPublish
    }
  ];

  return candidates
    .filter((c) => c.minutesSinceScheduled >= slaMinutes && c.minutesSinceScheduled <= maxWindowMinutes)
    .map((c) => ({
      editionId: c.editionId,
      overdueMinutes: c.minutesSinceScheduled,
      scheduledPublish: c.scheduledPublish
    }));
}

export async function readAlertState(dataDir: string): Promise<AlertState> {
  const handoff = new Handoff(dataDir);
  const stored = await handoff.read<Partial<AlertState>>(ALERT_STATE_KEY);
  return {
    sent: stored?.sent && typeof stored.sent === "object" ? stored.sent : {},
    pending: Array.isArray(stored?.pending) ? stored.pending : [],
    consecutiveFailures:
      stored?.consecutiveFailures && typeof stored.consecutiveFailures === "object"
        ? stored.consecutiveFailures
        : {}
  };
}

export async function writeAlertState(dataDir: string, state: AlertState): Promise<void> {
  const handoff = new Handoff(dataDir);
  await handoff.write(ALERT_STATE_KEY, state);
}

export async function appendErrorLog(dataDir: string, entry: ErrorLogEntry): Promise<void> {
  const logsDir = path.join(dataDir, "logs");
  await fs.mkdir(logsDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(logsDir, "errors.jsonl");
  try {
    const stat = await fs.stat(logFile);
    if (stat.size >= MAX_ERROR_LOG_BYTES) {
      const prevFile = path.join(logsDir, "errors.prev.jsonl");
      await fs.rm(prevFile, { force: true });
      await fs.rename(logFile, prevFile);
    }
  } catch {
    // New log file
  }
  const safeEntry: ErrorLogEntry = {
    ...entry,
    message: sanitizeAlertText(entry.message)
  };
  await fs.appendFile(logFile, `${JSON.stringify(safeEntry)}\n`, { mode: 0o600 });
}

export async function readRecentErrors(dataDir: string, limit = 10): Promise<ErrorLogEntry[]> {
  const logFile = path.join(dataDir, "logs", "errors.jsonl");
  try {
    const raw = await fs.readFile(logFile, "utf8");
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return lines
      .slice(-Math.max(1, limit))
      .reverse()
      .map((line) => {
        try {
          return JSON.parse(line) as ErrorLogEntry;
        } catch {
          return { ts: "", command: "unknown", message: line };
        }
      });
  } catch {
    return [];
  }
}

export function formatAlertMarkdown(alert: HealthAlert): string {
  const level = alert.severity === "error" ? "异常告警" : "状态提醒";
  return [
    `${level}｜${alert.title}`,
    "",
    alert.detail,
    "",
    `建议操作：${alert.suggestion}`
  ].join("\n");
}

function isOutOfBandDisabled(options?: OutOfBandDispatchOptions): boolean {
  if (options?.disableOutOfBand) return true;
  if (process.env["NEWSROOM_DISABLE_ALERTS"] === "1") return true;
  if (process.env["VITEST"] && !options?.fetchImpl && !options?.execFileImpl) return true;
  return false;
}

/**
 * 兜底带外通知（桌面通知 + 可选外部 Webhook），专用于预检失败/进程崩掉或双重保险通知。
 * 任何外部通道异常均静默吸收，绝不遮盖主错误或拖垮流程。
 */
export async function dispatchOutOfBandAlerts(
  alerts: HealthAlert[],
  options: OutOfBandDispatchOptions = {}
): Promise<{ webhookSent: number; desktopSent: number }> {
  if (alerts.length === 0 || isOutOfBandDisabled(options)) {
    return { webhookSent: 0, desktopSent: 0 };
  }

  let webhookSent = 0;
  let desktopSent = 0;

  const webhookUrl = options.webhookUrl ?? process.env["NEWSROOM_ALERT_WEBHOOK_URL"];
  const webhookToken = options.webhookToken ?? process.env["NEWSROOM_ALERT_WEBHOOK_TOKEN"];
  const fetchImpl = options.fetchImpl ?? fetch;

  if (webhookUrl?.trim()) {
    const combinedText = alerts.map(formatAlertMarkdown).join("\n\n---\n\n");
    const isFeishu = /open\.feishu\.cn|larksuite\.com/i.test(webhookUrl);
    const payload = isFeishu
      ? {
          msg_type: "interactive",
          card: {
            header: {
              title: { tag: "plain_text", content: `知讯异常告警（${alerts.length} 项）` },
              template: "red"
            },
            elements: [{ tag: "markdown", content: combinedText }]
          }
        }
      : {
          source: "orca-newsroom",
          type: "health_alert",
          count: alerts.length,
          alerts,
          markdown: combinedText
        };
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (webhookToken?.trim() && !isFeishu) {
      headers["authorization"] = `Bearer ${webhookToken.trim()}`;
    }
    try {
      const res = await fetchImpl(webhookUrl.trim(), {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) webhookSent += 1;
    } catch {
      // Best-effort out-of-band notification
    }
  }

  const desktopEnabled =
    options.enableDesktopNotify ??
    (process.platform === "linux" &&
      process.env["NEWSROOM_DISABLE_DESKTOP_NOTIFY"] !== "1" &&
      Boolean(
        process.env["DBUS_SESSION_BUS_ADDRESS"] ||
          process.env["DISPLAY"] ||
          process.env["XDG_RUNTIME_DIR"]
      ));

  if (desktopEnabled) {
    const execImpl = options.execFileImpl ?? execFileAsync;
    const summaryTitle =
      alerts.length === 1 ? `知讯异常：${alerts[0]!.title}` : `知讯异常（${alerts.length} 项）`;
    const bodyText = alerts
      .slice(0, 3)
      .map((a) => `${a.title}：${a.detail}`)
      .join("\n")
      .slice(0, 400);
    try {
      await execImpl(
        "notify-send",
        ["-u", "critical", "-a", "知讯", summaryTitle, bodyText],
        { timeout: 3000 }
      );
      desktopSent += 1;
    } catch {
      // notify-send unavailable or headless session
    }
  }

  return { webhookSent, desktopSent };
}

export async function clearCommandFailures(dataDir: string, command: string): Promise<void> {
  const state = await readAlertState(dataDir);
  if ((state.consecutiveFailures[command] ?? 0) === 0) return;
  state.consecutiveFailures[command] = 0;
  await writeAlertState(dataDir, state);
}

/**
 * 在 CLI 命令（check-primary / check-breaking --process / sync / verify-proposals）执行失败时调用：
 * 1. 写入脱敏 errors.jsonl；
 * 2. 累计连续失败次数；
 * 3. 对关键命令立即触发带外通知，并将告警写入 pending 队列，待恢复连通后补推到 Home Chat。
 */
export async function recordCommandFailure(
  dataDir: string,
  command: string,
  error: unknown,
  options: OutOfBandDispatchOptions & { nowImpl?: () => Date; cooldownMinutes?: number } = {}
): Promise<{ alerted: boolean; alert?: HealthAlert }> {
  const now = options.nowImpl ? options.nowImpl() : new Date();
  const nowIso = now.toISOString();
  const rawMessage = error instanceof Error ? error.message.split("\n")[0] ?? error.message : String(error);
  const safeMessage = sanitizeAlertText(rawMessage || "执行失败");

  await appendErrorLog(dataDir, {
    ts: nowIso,
    command,
    message: safeMessage
  });

  const state = await readAlertState(dataDir);
  const nextCount = (state.consecutiveFailures[command] ?? 0) + 1;
  state.consecutiveFailures[command] = nextCount;

  // check-primary / sync / verify-proposals 失败即告警；每 2 分钟的 check-breaking 连续失败 >=3 次（约 6 分钟）告警。
  const threshold = command === "check-breaking" ? DEFAULT_PRECHECK_FAILURE_THRESHOLD : 1;
  const kind: HealthAlert["kind"] = command === "sync" ? "sync_failed" : "precheck_failed";
  const alertId = `${kind}:${command}`;
  const cooldownMs = (options.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES) * 60_000;

  if (nextCount < threshold) {
    await writeAlertState(dataDir, state);
    return { alerted: false };
  }

  const prevSent = state.sent[alertId];
  const prevMs = prevSent ? Date.parse(prevSent.lastNotifiedAt) : 0;
  if (prevSent && Number.isFinite(prevMs) && now.getTime() - prevMs < cooldownMs) {
    await writeAlertState(dataDir, state);
    return { alerted: false };
  }

  const commandLabel =
    command === "check-primary"
      ? "早晚报预检（check-primary）"
      : command === "check-breaking"
        ? "快讯与回执轮询（check-breaking --process）"
        : command === "sync"
          ? "归档同步（sync）"
          : `命令 ${command}`;

  const alert: HealthAlert = {
    id: alertId,
    kind,
    severity: "error",
    title: `${commandLabel}执行失败`,
    detail: `最近一次错误（连续第 ${nextCount} 次）：${safeMessage}。${
      command === "check-primary" ? "本次定时早晚报已被跳过，需要核查后补发。" : ""
    }`.trim(),
    suggestion: "请运行 zhixun-newsroom status 与 zhixun-newsroom doctor 检查网络、服务端与主力机租约状态。",
    detectedAt: nowIso
  };

  state.sent[alertId] = {
    lastNotifiedAt: nowIso,
    count: (prevSent?.count ?? 0) + 1,
    title: alert.title,
    kind: alert.kind
  };
  state.pending = [...state.pending.filter((a) => a.id !== alert.id), alert].slice(-20);
  await writeAlertState(dataDir, state);

  await dispatchOutOfBandAlerts([alert], options);
  return { alerted: true, alert };
}

/**
 * 在 processPending() 结尾执行的健康看门狗：
 * - 检测逾期未定稿/未归档的早晚报（如被聊天打断或预检跳过）；
 * - 检测投递/回执卡死超时的队列项（如早报摘要或快讯长时间停在 awaiting_chat / unknown / partial / failed）；
 * - 检测被冲突阻塞的暂存稿；
 * - 合并此前离线/预检失败积压的 pending 告警，并执行指纹冷却去重与自动消警。
 */
export async function evaluateHealthAlerts(params: {
  config: NewsroomConfig;
  client: NewsroomServerClient;
  channel: DeliveryChannel;
  deliveries: DeliveryResult[];
  blocked: EditionId[];
  options?: HealthCheckOptions;
}): Promise<{ activeAlerts: HealthAlert[]; dueAlerts: HealthAlert[] }> {
  const { config, client, channel, deliveries, blocked, options = {} } = params;
  const now = options.nowImpl ? options.nowImpl() : new Date();
  const nowIso = now.toISOString();
  const slaMinutes = options.publishSlaMinutes ?? DEFAULT_PUBLISH_SLA_MINUTES;
  const workingGrace = options.workingGraceMinutes ?? DEFAULT_WORKING_GRACE_MINUTES;
  const stuckMinutes = options.stuckDeliveryMinutes ?? DEFAULT_STUCK_DELIVERY_MINUTES;
  const cooldownMs = (options.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES) * 60_000;

  const activeAlerts: HealthAlert[] = [];

  // 1. 逾期未出刊检查（只检查服务端已冻结但未完成归档的近期期次）
  const dueEditions = findDueEditions(config, now, slaMinutes);
  let cachedChatState: "working" | "done" | "unknown" | undefined;
  for (const due of dueEditions) {
    let record;
    try {
      record = await client.getEdition(due.editionId);
    } catch {
      continue;
    }
    if (record.archiveStatus === "archived") continue;

    if (cachedChatState === undefined) {
      cachedChatState = channel.getChatState ? await channel.getChatState() : "unknown";
    }
    if (cachedChatState === "working" && due.overdueMinutes < slaMinutes + workingGrace) {
      continue;
    }

    const periodName = due.editionId.endsWith("-AM") ? "早报" : "晚报";
    activeAlerts.push({
      id: `missed_edition:${due.editionId}`,
      kind: "missed_edition",
      severity: "error",
      title: `${due.editionId} ${periodName}逾期未完成定稿`,
      detail: `当期已在截稿窗口冻结，但已超过预定出刊时间（${due.scheduledPublish}）${due.overdueMinutes} 分钟仍未归档（archiveStatus=${record.archiveStatus}，deliveryStatus=${record.deliveryStatus}，会话状态=${cachedChatState}）。常见原因是定时任务在 Home Chat 被插话打断、预检失败被跳过或写稿中途异常退出。`,
      suggestion: `请直接回复“现在补上 ${due.editionId} ${periodName}并定稿发布”，或运行 zhixun-newsroom status 查看详情。`,
      detectedAt: nowIso,
      editionId: due.editionId
    });
  }

  // 2. 投递与回执卡死超时检查
  for (const d of deliveries) {
    if (d.status === "delivered" || d.status === "cancelled") continue;
    const age = d.ageMinutes ?? 0;
    const isImmediateFailure = d.status === "failed" || d.status === "partial";
    if (!isImmediateFailure && age < stuckMinutes) continue;

    const statusDesc =
      d.status === "awaiting_chat"
        ? `已等待 Home Chat 回执确认 ${age} 分钟仍未匹配成功`
        : d.status === "unknown"
          ? `投递状态未知已持续 ${age} 分钟，为防重复已暂停自动重发`
          : d.status === "partial"
            ? `分段投递仅部分送达（停在第 ${d.segment ?? "?"} 段）`
            : "通道投递明确失败";

    const suggestion =
      d.status === "awaiting_chat"
        ? `若聊天中确认已看到完整消息，运行 zhixun-newsroom process --confirm-sent ${d.key} 完成记账；若确实缺失，运行 zhixun-newsroom process --retry-unknown ${d.key} 触发补发。`
        : `核对目标通道实际送达情况后，运行 zhixun-newsroom process --confirm-sent ${d.key} 或 --retry-unknown ${d.key}。`;

    activeAlerts.push({
      id: `stuck_delivery:${d.key}:${d.status}`,
      kind: "stuck_delivery",
      severity: isImmediateFailure ? "error" : "warning",
      title: `${d.reference} 投递回执异常（${d.status}）`,
      detail: `${d.reference}（key=${d.key}）${statusDesc}。`,
      suggestion,
      detectedAt: nowIso,
      deliveryKey: d.key
    });
  }

  // 3. 暂存稿冲突阻塞检查
  for (const id of blocked) {
    activeAlerts.push({
      id: `blocked_draft:${id}`,
      kind: "blocked_draft",
      severity: "error",
      title: `${id} 暂存稿归档受阻`,
      detail: `${id} 的定稿在校验归档时发生冲突或元数据异常，已保留原件并暂缓覆盖。`,
      suggestion: `请运行 zhixun-newsroom sync --edition ${id} 查看具体冲突并处理。`,
      detectedAt: nowIso,
      editionId: id
    });
  }

  // 4. 冷却去重、自动消警与合并 pending 离线告警
  const state = await readAlertState(config.client.dataDir);
  const activeIds = new Set(activeAlerts.map((a) => a.id));
  const pendingAlerts = state.pending;

  // 已恢复的实时告警自动从冷却表清除，便于下次复发立即报警；保留离线失败类冷却记录
  for (const key of Object.keys(state.sent)) {
    const entry = state.sent[key]!;
    if (
      (entry.kind === "missed_edition" || entry.kind === "stuck_delivery" || entry.kind === "blocked_draft") &&
      !activeIds.has(key)
    ) {
      delete state.sent[key];
    }
  }

  const dueAlerts: HealthAlert[] = [];
  const emittedIds = new Set<string>();

  for (const alert of pendingAlerts) {
    if (emittedIds.has(alert.id)) continue;
    emittedIds.add(alert.id);
    dueAlerts.push(alert);
  }
  state.pending = [];

  for (const alert of activeAlerts) {
    if (emittedIds.has(alert.id)) continue;
    const prev = state.sent[alert.id];
    const prevMs = prev ? Date.parse(prev.lastNotifiedAt) : 0;
    if (prev && Number.isFinite(prevMs) && now.getTime() - prevMs < cooldownMs) {
      continue;
    }
    state.sent[alert.id] = {
      lastNotifiedAt: nowIso,
      count: (prev?.count ?? 0) + 1,
      title: alert.title,
      kind: alert.kind
    };
    emittedIds.add(alert.id);
    dueAlerts.push(alert);
  }

  await writeAlertState(config.client.dataDir, state);

  if (dueAlerts.length > 0) {
    await dispatchOutOfBandAlerts(dueAlerts, options);
  }

  return { activeAlerts, dueAlerts };
}

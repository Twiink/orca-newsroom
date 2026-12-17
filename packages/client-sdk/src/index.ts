export * from "./config.js";

import type {
  ArchiveStatus,
  ArticleCandidate,
  BriefDocument,
  ClientLease,
  DeliveryMode,
  DeliveryStatus,
  EditionId,
  EditionManifest,
  EditorialCandidate,
  EditorialSection,
  EditorialStats,
  RankingBoardSnapshot,
  SourceDescriptor
} from "@orca-newsroom/contracts";

export interface NewsroomClientOptions {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

export interface ServerEditionRecord {
  editionId: EditionId;
  manifest: EditionManifest;
  draftRevision: number;
  draftSha256: string | null;
  preferenceRevision: string | null;
  archiveStatus: ArchiveStatus;
  deliveryStatus: DeliveryStatus;
  deliveryMode: DeliveryMode;
  finalizedAt: string | null;
  publishedAt: string | null;
  updatedAt: string;
}

export interface ServerBriefRecord extends BriefDocument {
  syncedAt: string | null;
}

export interface ServerBreakingCandidate {
  candidateKey: string;
  sourceId: string;
  title: string;
  canonicalUrl: string;
  factHash: string;
  detectedAt: string;
  status: "pending" | "dispatched" | "dismissed" | "superseded";
  eventId?: string | null;
  payload: Record<string, unknown>;
}

function isTransientFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_|socket|network|timeout/i.test(
    error.message
  );
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export class NewsroomServerClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;

  constructor(options: NewsroomClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.retries = options.retries ?? (options.fetchImpl ? 0 : 2);
    this.retryDelayMs = options.retryDelayMs ?? 500;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/json"
    };
    if (this.token) {
      h["authorization"] = `Bearer ${this.token}`;
    }
    return h;
  }

  private async request<T>(
    method: string,
    pathAndQuery: string,
    body?: unknown,
    options?: { retryable?: boolean }
  ): Promise<T> {
    const allowRetry = options?.retryable ?? method === "GET";
    const maxAttempts = allowRetry ? this.retries + 1 : 1;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${pathAndQuery}`, {
          method,
          headers: this.headers(),
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: this.timeoutMs > 0 ? AbortSignal.timeout(this.timeoutMs) : undefined
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          const err = new Error(`${method} ${pathAndQuery} failed with HTTP ${res.status}: ${text}`);
          if (attempt + 1 < maxAttempts && isRetryableHttpStatus(res.status)) {
            lastError = err;
            const delay = this.retryDelayMs * (attempt + 1);
            if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
            continue;
          }
          throw err;
        }
        return (await res.json()) as T;
      } catch (err) {
        lastError = err;
        if (attempt + 1 < maxAttempts && isTransientFetchError(err)) {
          const delay = this.retryDelayMs * (attempt + 1);
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  async healthCheck(): Promise<{ ok: boolean; service: string; version: string }> {
    return await this.request("GET", "/healthz");
  }

  async listSources(): Promise<{ sources: SourceDescriptor[]; count: number }> {
    return await this.request("GET", "/api/v1/sources");
  }

  async searchArticles(params: {
    q?: string;
    sourceId?: string;
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ items: ArticleCandidate[]; total: number }> {
    const query = new URLSearchParams();
    if (params.q) query.set("q", params.q);
    if (params.sourceId) query.set("sourceId", params.sourceId);
    if (params.since) query.set("since", params.since);
    if (params.until) query.set("until", params.until);
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.offset !== undefined) query.set("offset", String(params.offset));
    const qs = query.toString();
    return await this.request("GET", `/api/v1/articles${qs ? `?${qs}` : ""}`);
  }

  async getArticle(adapter: string, externalId: string): Promise<{ article: ArticleCandidate }> {
    return await this.request(
      "GET",
      `/api/v1/articles/${encodeURIComponent(adapter)}/${encodeURIComponent(externalId)}`
    );
  }

  async searchEditorial(params: {
    editionId?: EditionId; since?: string; until?: string; section?: EditorialSection;
    q?: string; sourceId?: string; limit?: number; offset?: number;
  }): Promise<{ items: EditorialCandidate[]; total: number; preview: boolean; editionId?: EditionId; stats?: EditorialStats }> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) query.set(key, String(value));
    }
    return await this.request("GET", `/api/v1/editorial?${query}`);
  }

  async getEdition(editionId: EditionId): Promise<ServerEditionRecord> {
    return await this.request("GET", `/api/v1/editions/${encodeURIComponent(editionId)}`);
  }

  async listEditions(limit = 30, before?: EditionId): Promise<{ editions: ServerEditionRecord[]; count: number }> {
    const suffix = before ? `&before=${encodeURIComponent(before)}` : "";
    return await this.request("GET", `/api/v1/editions?limit=${limit}${suffix}`);
  }

  async freezeEdition(input: {
    editionId: EditionId;
    timezone?: string;
    windowStart: string;
    windowEnd: string;
  }): Promise<ServerEditionRecord> {
    return await this.request("POST", "/api/v1/editions/freeze", input);
  }

  async updateEditionState(
    editionId: EditionId,
    patch: Partial<{
      draftRevision: number;
      draftSha256: string;
      preferenceRevision: string;
      archiveStatus: ArchiveStatus;
      deliveryStatus: DeliveryStatus;
      deliveryMode: DeliveryMode;
      finalizedAt: string;
      publishedAt: string;
    }>
  ): Promise<ServerEditionRecord> {
    return await this.request("PATCH", `/api/v1/editions/${encodeURIComponent(editionId)}/state`, patch);
  }

  async getRankings(params: {
    editionId?: EditionId;
    boardId?: string;
    limit?: number;
  } = {}): Promise<{ snapshots: RankingBoardSnapshot[]; count: number }> {
    const query = new URLSearchParams();
    if (params.editionId) query.set("editionId", params.editionId);
    if (params.boardId) query.set("boardId", params.boardId);
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    const qs = query.toString();
    return await this.request("GET", `/api/v1/rankings${qs ? `?${qs}` : ""}`);
  }

  async listBriefs(params: {
    source?: string;
    channel?: string;
    unsyncedOnly?: boolean;
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ briefs: ServerBriefRecord[]; count: number; hasMore?: boolean; nextOffset?: number }> {
    const query = new URLSearchParams();
    if (params.source) query.set("source", params.source);
    if (params.channel) query.set("channel", params.channel);
    if (params.unsyncedOnly) query.set("unsyncedOnly", "true");
    if (params.since) query.set("since", params.since);
    if (params.until) query.set("until", params.until);
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.offset !== undefined) query.set("offset", String(params.offset));
    const qs = query.toString();
    return await this.request("GET", `/api/v1/briefs${qs ? `?${qs}` : ""}`);
  }

  async ackBriefSync(input: {
    source: string;
    channel: string;
    issueId: string;
    revision: number;
  }): Promise<{ ok: boolean }> {
    return await this.request("POST", "/api/v1/briefs/ack-sync", input);
  }

  async getPrimaryLease(): Promise<{ lease: ClientLease | null }> {
    return await this.request("GET", "/api/v1/leases/primary");
  }

  async claimPrimaryLease(
    lease: Omit<ClientLease, "claimedAt" | "lastHeartbeatAt">
  ): Promise<ClientLease> {
    return await this.request("POST", "/api/v1/leases/claim", lease);
  }

  async heartbeatLease(clientId: string): Promise<{ ok: boolean; activeClientId: string | null }> {
    return await this.request("POST", "/api/v1/leases/heartbeat", { clientId });
  }

  async listPendingBreakingCandidates(
    limit = 10
  ): Promise<{ candidates: ServerBreakingCandidate[]; count: number }> {
    return await this.request("GET", `/api/v1/breaking/pending?limit=${limit}`);
  }

  async recordBreakingDelivery(input: {
    candidateKey?: string;
    eventId: string;
    factHash: string;
    channel: string;
    summary: string;
    evidenceUrls: string[];
  }): Promise<{ deduplicated: boolean }> {
    return await this.request("POST", "/api/v1/breaking/deliveries", input);
  }

  async dismissBreakingCandidate(candidateKey: string): Promise<{ ok: boolean }> {
    return this.request("POST", "/api/v1/breaking/status", { candidateKey, status: "dismissed" });
  }
}

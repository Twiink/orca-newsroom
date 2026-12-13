import type { ClientLease, EditionId, EditionManifest } from "@orca-newsroom/contracts";

export interface NewsroomClientOptions {
  baseUrl: string;
  token?: string;
}

export class NewsroomServerClient {
  private readonly baseUrl: string;
  private readonly token?: string;

  constructor(options: NewsroomClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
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

  async healthCheck(): Promise<{ ok: boolean; service: string; version: string }> {
    const res = await fetch(`${this.baseUrl}/healthz`, {
      method: "GET",
      headers: this.headers()
    });
    if (!res.ok) {
      throw new Error(`Health check failed with status ${res.status}`);
    }
    return (await res.json()) as { ok: boolean; service: string; version: string };
  }

  async getEditionManifest(editionId: EditionId): Promise<EditionManifest> {
    const res = await fetch(`${this.baseUrl}/api/v1/editions/${encodeURIComponent(editionId)}`, {
      method: "GET",
      headers: this.headers()
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch edition ${editionId}: HTTP ${res.status}`);
    }
    return (await res.json()) as EditionManifest;
  }

  async claimPrimaryLease(lease: Omit<ClientLease, "claimedAt" | "lastHeartbeatAt">): Promise<ClientLease> {
    const res = await fetch(`${this.baseUrl}/api/v1/leases/claim`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(lease)
    });
    if (!res.ok) {
      throw new Error(`Failed to claim primary lease: HTTP ${res.status}`);
    }
    return (await res.json()) as ClientLease;
  }
}

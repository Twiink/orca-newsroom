import type { SourceAdapter, SourceDescriptor } from "@orca-newsroom/contracts";

export * from "./miniflux.js";
export * from "./hacker-news.js";
export * from "./newsnow.js";
export * from "./dailyhot.js";
export type { RankingBoardConfig } from "./ranking-feed.js";
export * from "./follow-builders.js";
export * from "./aihot.js";
export * from "./official-cn.js";

export class SourceRegistry {
  private readonly adapters = new Map<string, SourceAdapter>();

  register(adapter: SourceAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): SourceAdapter | undefined {
    return this.adapters.get(id);
  }

  list(): SourceAdapter[] {
    return [...this.adapters.values()];
  }

  listIds(): string[] {
    return [...this.adapters.keys()];
  }

  async describeAll(): Promise<SourceDescriptor[]> {
    const results: SourceDescriptor[] = [];
    for (const adapter of this.adapters.values()) {
      const descriptors = await adapter.describe();
      results.push(...descriptors);
    }
    return results;
  }
}

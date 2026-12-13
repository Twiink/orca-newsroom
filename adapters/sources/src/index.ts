import type { SourceAdapter, SourceDescriptor } from "@orca-newsroom/contracts";

export class SourceRegistry {
  private readonly adapters = new Map<string, SourceAdapter>();

  register(adapter: SourceAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): SourceAdapter | undefined {
    return this.adapters.get(id);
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

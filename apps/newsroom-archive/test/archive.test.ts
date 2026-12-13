import path from "node:path";
import { describe, expect, it } from "vitest";
import { expandHomeDir, loadTomlConfig } from "../src/doctor.js";

describe("newsroom-archive config", () => {
  it("parses newsroom.example.toml cleanly", async () => {
    const examplePath = path.resolve(process.cwd(), "config/newsroom.example.toml");
    const parsed = await loadTomlConfig(examplePath);
    expect((parsed["general"] as Record<string, unknown>)["timezone"]).toBe("Asia/Shanghai");
    expect((parsed["vault"] as Record<string, unknown>)["unicode_normalization"]).toBe("NFC");
    expect((parsed["channel"] as Record<string, unknown>)["adapter"]).toBe("orca-chat");
  });

  it("expands tilde paths", () => {
    expect(expandHomeDir("~/Documents/Vault")).not.toContain("~");
  });
});

// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const viteConfig = readFileSync("vite.config.ts", "utf8");
const webSession = readFileSync("src/features/auth/webSession.ts", "utf8");
const nginx = readFileSync("deploy/web/beatgaler.com.conf", "utf8");

describe("Issue #97 startup reveal architecture", () => {
  it("keeps productive Web auth on the same-origin proxy and clears remembered legacy endpoints", () => {
    expect(webSession).toContain('if (!sameOriginProxy) throw new Error("Could not resolve BeatGaler Cloud API.");');
    expect(webSession).toContain('if (remembered && remembered !== sameOriginProxy) localStorage.removeItem(API_KEY);');
    expect(webSession).toContain('if (platform.kind === "web") return sameOriginProxyApi() || "";');
    expect(viteConfig).not.toContain('code.replace(unsafeCloudResolver');
  });

  it("serves WebAssembly with the streaming MIME type", () => {
    expect(nginx).toContain("types { application/wasm wasm; }");
    expect(nginx).toContain("default_type application/wasm;");
  });
});

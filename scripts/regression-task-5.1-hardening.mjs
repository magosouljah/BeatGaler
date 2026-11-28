import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = rel => readFileSync(path.join(root, rel), "utf8");
const fail = message => { throw new Error(`Task 5.1 hardening regression: ${message}`); };

if (!process.argv.includes("--v1")) {
  const webSession = read("src/features/auth/webSession.ts");
  if (!webSession.includes('const LOCAL_API = import.meta.env.DEV ? "http://127.0.0.1:4000" : null;')) fail("Desktop-only development Cloud fallback is no longer build-gated");
  const tauri = JSON.parse(read("src-tauri/tauri.conf.json"));
  const capabilities = JSON.parse(read("src-tauri/capabilities/default.json"));
  const csp = String(tauri?.app?.security?.csp || "");
  if (!csp) fail("Tauri CSP is disabled");
  if (!csp.includes("script-src 'self'")) fail("Tauri CSP permits non-self scripts");
  if (!csp.includes("object-src 'none'")) fail("Tauri CSP does not disable object embedding");
  if (!csp.includes("frame-ancestors 'none'")) fail("Tauri CSP does not deny framing");

  const permissions = new Set(capabilities.permissions || []);
  for (const required of ["fs:allow-write-file", "fs:allow-read-dir", "fs:allow-remove", "fs:allow-mkdir", "fs:scope-app-recursive"]) {
    if (!permissions.has(required)) fail(`drop-staging permission disappeared: ${required}`);
  }
  for (const forbidden of ["fs:default", "fs:allow-create", "fs:allow-rename", "fs:allow-exists", "fs:allow-stat", "fs:allow-app-write-recursive"]) {
    if (permissions.has(forbidden)) fail(`unnecessary filesystem permission returned: ${forbidden}`);
  }
  console.log("PASS Task 5.1 Desktop hardening: CSP and reduced Tauri FS scopes");
}
if (!process.argv.includes("--desktop")) {
  const vite = read("vite.config.ts");
  const main = read("src/main.tsx");
  const webSession = read("src/features/auth/webSession.ts");
  const tempAuthBoundary = read("cloud-server/productive-temp-auth-boundary.js");

  if (!vite.includes("beatgaler-productive-trust-boundary")) fail("productive Vite trust-boundary transform is missing");
  if (vite.includes("unsafeCloudConstants") || vite.includes("safeCloudConstants") || vite.includes("unsafeResolver") || vite.includes("safeResolver")) fail("Cloud-origin policy drifted back into a build-only Vite source rewrite");
  if (!vite.includes('"/beatgaler-api": {') || !vite.includes('target: process.env.STAGE1_CLOUD_URL || "http://127.0.0.1:4000"')) fail("development same-origin Cloud proxy is missing");
  if (!vite.includes("safeId3Loader") || !vite.includes("unsafeId3Loader")) fail("remote ID3 loader stripping is missing");
  if (!main.includes('browserId3Reader') || !main.includes('(window as any).jsmediatags = browserId3Reader')) fail("local browser ID3 parser is not installed before app render");

  if (!webSession.includes('if (platform.kind === "web") return sameOriginProxyApi() || "";')) fail("synchronous Web Cloud base is not fixed to the same-origin proxy");
  if (!webSession.includes("if (remembered && remembered !== sameOriginProxy) localStorage.removeItem(API_KEY);")) fail("Web no longer discards remembered cross-origin Cloud choices");
  const resolverStart = webSession.indexOf("export async function resolveBeatGalerCloudApi(): Promise<string> {");
  const getterStart = webSession.indexOf("export function getResolvedCloudApiBase(): string {", resolverStart);
  const resolver = resolverStart >= 0 && getterStart > resolverStart ? webSession.slice(resolverStart, getterStart) : "";
  if (!resolver) fail("Cloud API resolver source could not be located");
  const webStart = resolver.indexOf('if (platform.kind === "web") {');
  const desktopStart = resolver.indexOf("if (trustedRememberedApi(remembered)", webStart);
  if (webStart < 0 || desktopStart < 0) fail("Web/Desktop Cloud resolver boundary is missing");
  const webResolver = resolver.slice(webStart, desktopStart);
  if (!webResolver.includes("sameOriginProxy") || !webResolver.includes("throw new Error")) fail("Web resolver does not fail closed on the same-origin proxy");
  if (webResolver.includes("LOCAL_API") || webResolver.includes("REMOTE_API")) fail("Web resolver can still discover a direct Desktop/remote Cloud origin");

  // CORS allow-list and API security headers: behaviour test cloud-server/tests/cloud-cors-security-headers.test.cjs (runs the real Cloud).

  if (!tempAuthBoundary.includes('const cacheKey = `${transportId}:${credentialVersion}`') ||
      !tempAuthBoundary.includes('permanentByTransport.set(cacheKey, promise)')) fail("per-bot permanent authorization coalescing is missing");
  if (!tempAuthBoundary.includes("const { credential_refresh: refresh, ...safeBody } = body")) fail("credential refresh is no longer stripped before safe reconstruction");
  const noMetadataBranch = tempAuthBoundary.slice(
    tempAuthBoundary.indexOf("if (!metadata) {", tempAuthBoundary.indexOf("async function transformTransportBody")),
    tempAuthBoundary.indexOf("return {", tempAuthBoundary.indexOf("if (!metadata) {", tempAuthBoundary.indexOf("async function transformTransportBody")) + 20),
  );
  if (noMetadataBranch.includes("credential_refresh")) fail("refresh without temp metadata can expose a nullable/unsafe credential_refresh field");

  const dist = path.join(root, "dist");
  if (existsSync(dist)) {
    const pending = [dist];
    while (pending.length) {
      const current = pending.pop();
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) pending.push(full);
        else if (/\.(?:js|html)$/i.test(entry.name)) {
          const built = readFileSync(full, "utf8");
          if (built.includes("http://127.0.0.1:4000")) fail(`compiled frontend still discovers local Cloud at ${entry.name}`);
          if (built.includes("cdn.jsdelivr.net/npm/jsmediatags")) fail(`compiled frontend still contains remote ID3 JavaScript loader at ${entry.name}`);
        }
      }
    }
  }

  console.log("PASS Task 5.1 hardening: source-level Web Cloud origin, local ID3, safe refresh, and per-bot permanent auth coalescing");
}

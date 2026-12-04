import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = rel => readFileSync(path.join(root, rel), "utf8");
const fail = message => { throw new Error(`Task 5.1 hardening regression: ${message}`); };

const vite = read("vite.config.ts");
const browserImport = read("src/features/import/webId3Metadata.ts");
const tempAuthBoundary = read("cloud-server/productive-temp-auth-boundary.js");

if (!vite.includes("beatgaler-productive-trust-boundary")) fail("productive Vite trust-boundary transform is missing");
if (vite.includes("unsafeCloudConstants") || vite.includes("safeCloudConstants") || vite.includes("unsafeResolver") || vite.includes("safeResolver")) fail("Cloud-origin policy drifted back into a build-only Vite source rewrite");
if (!vite.includes('"/beatgaler-api": {') || !vite.includes('target: process.env.STAGE1_CLOUD_URL || "http://127.0.0.1:4000"')) fail("development same-origin Cloud proxy is missing");
if (!vite.includes("about:blank#beatgaler-local-id3")) fail("compiled remote ID3 loader stripping is missing");
if (!browserImport.includes("id3BrowserParser")) fail("Web metadata import stopped using the local ID3 parser");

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

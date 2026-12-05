// @vitest-environment jsdom
// P-1: lo que el Publisher habla con Google (permiso y subida) con un Google de mentira, y su entrada en la tarjeta.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";

const read = "https://www.googleapis.com/auth/youtube.readonly";
const upload = "https://www.googleapis.com/auth/youtube.upload";
const both = `${read} ${upload}`;

afterEach(() => {
  delete (window as { google?: unknown }).google;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function access({ enabled = "true", clientId = "test-client" } = {}) {
  vi.resetModules();
  vi.stubEnv("VITE_YOUTUBE_OAUTH_CLIENT_ID", clientId);
  vi.stubEnv("VITE_PUBLISHER_DEV", enabled);
  let config: { scope: string; callback(response: unknown): Promise<void> | void } | undefined;
  const requestAccessToken = vi.fn();
  const revoke = vi.fn((_token: string, done: (r: { successful: boolean }) => void) => done({ successful: true }));
  (window as { google?: unknown }).google = { accounts: { oauth2: { initTokenClient: (value: typeof config) => { config = value; return { requestAccessToken }; }, revoke } } };
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [{ id: "UCtest", snippet: { title: "Test" } }], pageInfo: { totalResults: 1 } }) });
  vi.stubGlobal("fetch", fetcher);
  const api = await import("../../src/features/publishing/youtubeAccess");
  const asked = () => vi.waitFor(() => expect(requestAccessToken).toHaveBeenCalled());
  return { api, fetcher, revoke, requestAccessToken, asked, callback: (r: unknown) => config!.callback(r), scopes: () => config!.scope };
}

describe("permiso de Google para YouTube", () => {
  it("pide exactamente dos permisos y lee solo la identificación del canal", async () => {
    const s = await access();
    const pending = s.api.connectYouTube(new AbortController().signal);
    await s.asked();
    await s.callback({ access_token: "temporary", expires_in: 3600, scope: both });
    const session = await pending;
    expect(s.scopes()).toBe(both);
    expect(session.channel).toEqual({ id: "UCtest", name: "Test", avatarUrl: null });
    expect(session.expiresAt).toBeGreaterThan(Date.now());
    const [url, init] = s.fetcher.mock.calls[0];
    expect(url).toContain("https://www.googleapis.com/youtube/v3/channels?");
    expect(url).toContain("fields=items(id,snippet(title,thumbnails(default(url))))");
    expect(init.headers.Authorization).toBe("Bearer temporary");
    await s.api.revokeYouTube(session.token);
    expect(s.revoke).toHaveBeenCalledWith("temporary", expect.any(Function));
  });
  it("rechaza un consentimiento incompleto sin leer datos del canal", async () => {
    const s = await access();
    const pending = s.api.connectYouTube(new AbortController().signal);
    const assertion = expect(pending).rejects.toThrow("Grant both");
    await s.asked();
    await s.callback({ access_token: "temporary", expires_in: 3600, scope: upload });
    await assertion;
    expect(s.fetcher).not.toHaveBeenCalled();
  });
  it("rechaza un permiso caducado o inválido antes de llamar a Google", async () => {
    const s = await access();
    const pending = s.api.connectYouTube(new AbortController().signal);
    const assertion = expect(pending).rejects.toThrow("invalid session expiry");
    await s.asked();
    await s.callback({ access_token: "temporary", expires_in: 0, scope: both });
    await assertion;
    expect(s.fetcher).not.toHaveBeenCalled();
  });
  it("rechaza una cuenta de Google sin un único canal", async () => {
    const s = await access();
    s.fetcher.mockResolvedValue({ ok: true, json: async () => ({ items: [], pageInfo: { totalResults: 0 } }) });
    const pending = s.api.connectYouTube(new AbortController().signal);
    const assertion = expect(pending).rejects.toThrow("exactly one accessible YouTube channel");
    await s.asked();
    await s.callback({ access_token: "temporary", expires_in: 3600, scope: both });
    await assertion;
  });
  it("ignora la respuesta de Google que llega después de cancelar", async () => {
    const s = await access();
    const controller = new AbortController();
    const pending = s.api.connectYouTube(controller.signal);
    const assertion = expect(pending).rejects.toThrow("cancelled");
    await s.asked();
    controller.abort();
    await assertion;
    await s.callback({ access_token: "temporary", expires_in: 3600, scope: both });
    expect(s.fetcher).not.toHaveBeenCalled();
  });
  it("con el interruptor apagado o sin cliente de Google no abre nada", async () => {
    for (const options of [{ enabled: "false" }, { clientId: "" }]) {
      const s = await access(options);
      await expect(s.api.connectYouTube(new AbortController().signal)).rejects.toThrow("not available in this environment");
      await expect(s.api.prepareYouTubeAccess()).rejects.toThrow("not available in this environment");
      expect(s.requestAccessToken).not.toHaveBeenCalled();
      expect(document.querySelector('script[src*="accounts.google.com"]')).toBeNull();
    }
  });
  it("fuera de una compilación de desarrollo el interruptor no enciende el Publisher", async () => {
    vi.resetModules();
    vi.stubEnv("VITE_PUBLISHER_DEV", "true");
    vi.stubEnv("DEV", false);
    expect((await import("../../src/features/publishing/publisherSwitch")).publisherDevEnabled).toBe(false);
    vi.resetModules();
    vi.stubEnv("DEV", true);
    expect((await import("../../src/features/publishing/publisherSwitch")).publisherDevEnabled).toBe(true);
  });
});

describe("subida del vídeo a YouTube", () => {
  const video = new Blob(["0123456789"], { type: "video/webm" });
  const details = { title: "Mi beat", description: "Texto", tags: ["trap"], visibility: "unlisted" as const, publishAt: null };
  const session = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=xyz";
  const opened = (location: string | null = session) => ({ ok: true, headers: new Headers(location ? { Location: location } : {}) });
  const done = (id: unknown = "abc_-123") => ({ ok: true, json: async () => ({ id }) });
  async function run(responses: unknown[], over: Partial<typeof details> & { publishAt?: string | null } = {}) {
    const fetcher = vi.fn();
    for (const response of responses) fetcher.mockResolvedValueOnce(response);
    vi.stubGlobal("fetch", fetcher);
    const { uploadYouTubeVideo } = await import("../../src/features/publishing/youtubeUpload");
    const result = uploadYouTubeVideo({ ...details, ...over }, video, "tok", new AbortController().signal);
    return { fetcher, result };
  }

  it("abre la subida con los datos del vídeo y envía los bytes solo a Google", async () => {
    const { fetcher, result } = await run([opened(), done()]);
    expect(await result).toBe("https://www.youtube.com/watch?v=abc_-123");
    const [startUrl, start] = fetcher.mock.calls[0];
    expect(new URL(startUrl).origin + new URL(startUrl).pathname).toBe("https://www.googleapis.com/upload/youtube/v3/videos");
    expect(start.headers).toMatchObject({ Authorization: "Bearer tok", "X-Upload-Content-Type": "video/webm", "X-Upload-Content-Length": "10" });
    expect(JSON.parse(start.body)).toEqual({ snippet: { title: "Mi beat", description: "Texto", tags: ["trap"], categoryId: "10" }, status: { privacyStatus: "unlisted" } });
    const [target, put] = fetcher.mock.calls[1];
    expect(String(target)).toBe(session);
    expect(put).toMatchObject({ method: "PUT", body: video });
  });
  it("un vídeo público programado se sube privado con su fecha de publicación", async () => {
    const when = new Date(Date.now() + 86_400_000).toISOString();
    const { fetcher, result } = await run([opened(), done()], { visibility: "public", publishAt: when });
    await result;
    expect(JSON.parse(fetcher.mock.calls[0][1].body).status).toEqual({ privacyStatus: "private", publishAt: when });
  });
  it("rechaza una fecha pasada sin llamar a Google", async () => {
    const { fetcher, result } = await run([], { visibility: "public", publishAt: new Date(Date.now() - 60_000).toISOString() });
    await expect(result).rejects.toThrow("Choose a future publication time.");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("no envía el permiso ni el vídeo a una dirección que no sea la de subida de Google", async () => {
    for (const location of ["https://evil.example/upload/youtube/v3/videos", "http://www.googleapis.com/upload/youtube/v3/videos", "https://www.googleapis.com/other", null]) {
      const { fetcher, result } = await run([opened(location)]);
      await expect(result).rejects.toThrow(/upload session/);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });
  it("cuenta el motivo que da YouTube cuando rechaza, y avisa si no confirma el vídeo", async () => {
    const refused = await run([{ ok: false, status: 403, json: async () => ({ error: { errors: [{ reason: "quotaExceeded" }] } }) }]);
    await expect(refused.result).rejects.toThrow("YouTube API HTTP 403 (quotaExceeded)");
    const unconfirmed = await run([opened(), done(null)]);
    await expect(unconfirmed.result).rejects.toThrow("did not confirm a video ID");
  });
});

describe("entrada «Upload to YouTube» de la tarjeta", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  class FakeIO { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
  const beat = { id: "beat-1", name: "Mi Beat", bpm: "120", key: "Cm", tags: ["trap"], rating: 3, cloud_status: "SYNCED", path: "", added_at: 1 } as unknown as Beat;
  const fn = () => undefined;

  async function menuLabels(onUpload?: (beat: Beat) => void) {
    vi.stubGlobal("IntersectionObserver", FakeIO);
    const { CatalogBeatCard } = await import("../../src/features/library/catalog/CatalogBeatCards");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => { root.render(<CatalogBeatCard beat={beat} playbackInteractive tagFrequency={new Map()} showIncompleteWarnings playing={false} selected={false} selectedCount={0} selectMode={false} networkOnline
      onBulkEdit={fn} onBulkDelete={fn} onPlay={fn} onWarm={fn} onDetail={fn} onEdit={fn} onDelete={fn} onAddToQueue={fn} onCloudFiles={fn} onToggleSelect={fn} onUpload={onUpload} />); });
    await act(async () => { host.querySelector('[data-beat-card-id="beat-1"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
    const items = [...document.body.querySelectorAll("div")].filter((node) => !node.children.length && node.style.cursor === "pointer");
    const labels = items.map((node) => node.textContent);
    const click = async (label: string) => { await act(async () => { items.find((node) => node.textContent === label)!.click(); }); };
    return { labels, click, done: async () => { await act(async () => { root.unmount(); }); host.remove(); } };
  }

  it("no aparece donde el Publisher no está disponible", async () => {
    const menu = await menuLabels();
    expect(menu.labels).toContain("Download");
    expect(menu.labels).not.toContain("Upload to YouTube");
    await menu.done();
  });
  it("aparece cuando el Publisher está disponible y abre la publicación de ese beat", async () => {
    const onUpload = vi.fn();
    const menu = await menuLabels(onUpload);
    expect(menu.labels).toContain("Upload to YouTube");
    await menu.click("Upload to YouTube");
    expect(onUpload).toHaveBeenCalledExactlyOnceWith(beat);
    await menu.done();
  });
});

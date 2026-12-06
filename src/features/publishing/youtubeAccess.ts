// Google access for the Publisher: a short-lived token that lives only in this tab's memory. It is never stored and
// never sent to BeatGaler's servers (see the privacy policy, "Google and YouTube user data").
import { publisherDevEnabled, youtubeClientId } from "./publisherSwitch";

type TokenResponse = { access_token?: string; expires_in?: number | string; error?: string; scope?: string };
type OAuth = {
  initTokenClient(config: {
    client_id: string; scope: string; include_granted_scopes: boolean;
    callback: (response: TokenResponse) => void;
    error_callback: (error: { type?: string }) => void;
  }): { requestAccessToken(options: { prompt: string }): void };
  revoke(token: string, callback: (response: { successful?: boolean }) => void): void;
};

export interface YouTubeChannel { readonly id: string; readonly name: string; readonly avatarUrl: string | null }
export interface YouTubeSession { readonly channel: YouTubeChannel; readonly token: string; readonly expiresAt: number }

const CHANNEL_URL = "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true&fields=items(id,snippet(title,thumbnails(default(url)))),pageInfo(totalResults),nextPageToken";
const REQUIRED_SCOPES = ["https://www.googleapis.com/auth/youtube.readonly", "https://www.googleapis.com/auth/youtube.upload"];
const oauth = () => (window as Window & { google?: { accounts?: { oauth2?: OAuth } } }).google?.accounts?.oauth2;
let loading: Promise<OAuth> | undefined;

/** Google Identity Services, loaded once. Rejects where the Publisher is off. */
function load(): Promise<OAuth> {
  if (!publisherDevEnabled) return Promise.reject(new Error("YouTube publishing is not available in this environment."));
  const ready = oauth();
  if (ready) return Promise.resolve(ready);
  loading ??= new Promise<OAuth>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    const timer = window.setTimeout(() => fail(), 15_000);
    const fail = () => { window.clearTimeout(timer); script.remove(); reject(new Error("Could not load Google Identity Services.")); };
    script.onload = () => { window.clearTimeout(timer); const api = oauth(); if (api) resolve(api); else fail(); };
    script.onerror = fail;
    document.head.appendChild(script);
  }).catch((error) => { loading = undefined; throw error; });
  return loading;
}

/** Loads Google's sign-in ahead of the click that opens it, so the browser does not block its window. */
export function prepareYouTubeAccess(): Promise<void> { return load().then(() => undefined); }

/**
 * Asks for both permissions and identifies the single channel of the chosen Google account. `again` reconnects a
 * channel this browser already connected: Google does not ask to choose the account unless it has to.
 */
export async function connectYouTube(signal: AbortSignal, again = false): Promise<YouTubeSession> {
  const api = await load();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => fail("Google connection timed out."), 120_000);
    const cleanup = () => { settled = true; window.clearTimeout(timer); signal.removeEventListener("abort", abort); };
    const fail = (message: string) => { if (settled) return; cleanup(); reject(new Error(message)); };
    const abort = () => fail("Google connection cancelled.");
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    try {
      api.initTokenClient({
        client_id: youtubeClientId,
        scope: REQUIRED_SCOPES.join(" "),
        include_granted_scopes: false,
        error_callback: (error) => fail(error.type === "popup_closed" ? "Google sign-in was cancelled." : "Could not open Google sign-in."),
        callback: async (response) => {
          if (signal.aborted || settled) return;
          if (response.error || !response.access_token) { fail("Google did not grant YouTube access."); return; }
          const granted = new Set(response.scope?.split(/\s+/).filter(Boolean) ?? []);
          if (REQUIRED_SCOPES.some((scope) => !granted.has(scope))) { fail("Grant both YouTube channel and upload permissions to continue."); return; }
          const token = response.access_token;
          const expiresIn = Number(response.expires_in);
          if (!Number.isFinite(expiresIn) || expiresIn <= 0) { fail("Google returned an invalid session expiry."); return; }
          const expiresAt = Date.now() + expiresIn * 1000;
          try {
            const result = await fetch(CHANNEL_URL, { headers: { Authorization: `Bearer ${token}` }, signal, cache: "no-store" });
            if (!result.ok) throw new Error(`YouTube API returned HTTP ${result.status}. Check API activation and permissions.`);
            const data = await result.json();
            const item = Array.isArray(data.items) && data.items.length === 1 ? data.items[0] : null;
            if (!item?.id || !item?.snippet?.title || data.nextPageToken || data.pageInfo?.totalResults !== 1) throw new Error("Select a Google account with exactly one accessible YouTube channel.");
            if (signal.aborted || settled) return;
            if (expiresAt <= Date.now()) { fail("Google session expired. Connect again."); return; }
            cleanup();
            resolve({ token, expiresAt, channel: { id: item.id, name: item.snippet.title, avatarUrl: item.snippet.thumbnails?.default?.url ?? null } });
          } catch (error) { fail(error instanceof Error ? error.message : "Could not read YouTube channel."); }
        },
      }).requestAccessToken({ prompt: again ? "" : "select_account" });
    } catch { fail("Could not start Google authorization."); }
  });
}

/** Asks Google to revoke the token. The caller forgets it either way. */
export function revokeYouTube(token: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const api = oauth();
    if (!api) { reject(new Error("Google authorization service is unavailable.")); return; }
    const timer = window.setTimeout(() => reject(new Error("Google revocation timed out.")), 15_000);
    api.revoke(token, (response) => {
      window.clearTimeout(timer);
      if (response.successful) resolve(); else reject(new Error("Google could not revoke access."));
    });
  });
}

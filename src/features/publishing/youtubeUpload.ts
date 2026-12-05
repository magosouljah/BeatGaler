// Upload of a finished video, from the browser straight to Google. One request opens the upload with the video's
// details and a second one sends the bytes. Resuming and retrying arrive with P-5.
export type YouTubeVisibility = "public" | "unlisted" | "private";
export interface YouTubeVideoDetails {
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly visibility: YouTubeVisibility;
  /** ISO date of a scheduled publication. Only a public video can be scheduled. */
  readonly publishAt: string | null;
}

const START_URL = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&fields=id";
const MUSIC_CATEGORY = "10";

async function responseError(response: Response): Promise<Error> {
  const data = await response.json().catch(() => null);
  const reason = data?.error?.errors?.[0]?.reason;
  return new Error(`YouTube API HTTP ${response.status}${typeof reason === "string" && /^[a-zA-Z0-9_-]+$/.test(reason) ? ` (${reason})` : ""}`);
}

/** Uploads `video` with `details` and returns the link of the new YouTube video. */
export async function uploadYouTubeVideo(details: YouTubeVideoDetails, video: Blob, token: string, signal: AbortSignal): Promise<string> {
  const status: { privacyStatus: string; publishAt?: string } = { privacyStatus: details.visibility };
  if (details.visibility === "public" && details.publishAt) {
    const date = new Date(details.publishAt);
    if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) throw new Error("Choose a future publication time.");
    // YouTube schedules a video by keeping it private until publishAt.
    status.privacyStatus = "private"; status.publishAt = date.toISOString();
  }
  const contentType = video.type || "video/webm";
  const start = await fetch(START_URL, {
    method: "POST", signal,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Upload-Content-Type": contentType, "X-Upload-Content-Length": String(video.size) },
    body: JSON.stringify({ snippet: { title: details.title, description: details.description, tags: details.tags, categoryId: MUSIC_CATEGORY }, status }),
  });
  if (!start.ok) throw await responseError(start);
  const location = start.headers.get("Location");
  if (!location) throw new Error("YouTube did not return an upload session URL.");
  const target = new URL(location);
  // The token only ever travels to Google's upload endpoint.
  if (target.protocol !== "https:" || target.hostname !== "www.googleapis.com" || !target.pathname.startsWith("/upload/youtube/")) throw new Error("Invalid YouTube upload session.");
  const result = await fetch(target, { method: "PUT", signal, headers: { Authorization: `Bearer ${token}`, "Content-Type": contentType }, body: video });
  if (!result.ok) throw await responseError(result);
  const data = await result.json();
  if (typeof data.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(data.id)) throw new Error("YouTube did not confirm a video ID. Check YouTube Studio before retrying.");
  return `https://www.youtube.com/watch?v=${data.id}`;
}

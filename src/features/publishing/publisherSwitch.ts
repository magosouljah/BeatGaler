// P-1: the web Publisher exists only in a development build that names a Google client. Production never includes it.
export const youtubeClientId = import.meta.env.DEV ? String(import.meta.env.VITE_YOUTUBE_OAUTH_CLIENT_ID ?? "").trim() : "";
export const publisherDevEnabled = youtubeClientId !== "";

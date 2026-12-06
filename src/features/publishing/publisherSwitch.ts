// P-1: the web Publisher exists only in a development build that names a Google client. Production never includes it.
export const youtubeClientId = import.meta.env.DEV ? String(import.meta.env.VITE_YOUTUBE_OAUTH_CLIENT_ID ?? "").trim() : "";
export const publisherDevEnabled = youtubeClientId !== "";
/** The Publisher needs a wide screen: on a phone the gallery says so instead of opening it. */
export const PUBLISHER_NEEDS_COMPUTER = { title: "Open BeatGaler on a computer", message: "Publishing to YouTube is available on a computer." };
export const publisherFitsScreen = () => typeof window.matchMedia !== "function" || !window.matchMedia("(max-width: 760px)").matches;

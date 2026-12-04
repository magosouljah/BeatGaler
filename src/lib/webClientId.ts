const WEB_CLIENT_ID_KEY = "beatgaler:web-client-id:v1";

function createClientId(): string {
  const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `beatgaler-web-${suffix}`;
}

let fallbackClientId: string | null = null;

/** Browser installation identity without requiring the full Web adapter. Stable while a session lives in this browser. */
export function getWebClientId(): string {
  if (typeof window === "undefined") {
    fallbackClientId ||= createClientId();
    return fallbackClientId;
  }

  try {
    const existing = window.localStorage.getItem(WEB_CLIENT_ID_KEY);
    if (existing) return existing;
    const created = createClientId();
    window.localStorage.setItem(WEB_CLIENT_ID_KEY, created);
    return created;
  } catch {
    fallbackClientId ||= createClientId();
    return fallbackClientId;
  }
}

/**
 * Starts a new browser installation identity, as clearing the browser data would. Called when this browser's session
 * ends (sign-out, revoked or expired session): the server keeps the old installation bound to its previous account, so
 * the next sign-in, with any account, starts on a free installation instead of reusing one another account owns.
 */
export function rotateWebClientId(): string {
  const created = createClientId();
  fallbackClientId = created;
  if (typeof window !== "undefined") {
    try { window.localStorage.setItem(WEB_CLIENT_ID_KEY, created); } catch { /* fallbackClientId keeps it */ }
  }
  return created;
}

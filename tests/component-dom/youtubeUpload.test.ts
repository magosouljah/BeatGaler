// P-5: la subida del vídeo por trozos, contra un YouTube de mentira que sigue el protocolo reanudable de Google:
// guarda lo que recibe, contesta cuánto tiene y se le pueden provocar cortes de red y rechazos.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createYouTubeUpload } from "../../src/features/publishing/youtubeUpload";

const MB = 1024 * 1024;
const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=xyz";
const LINK = "https://www.youtube.com/watch?v=abc_-123";
const details = { title: "Mi beat", description: "Texto", tags: ["trap"], visibility: "unlisted" as const, publishAt: null as string | null };
const videoOf = (bytes: number) => new Blob([new Uint8Array(bytes)], { type: "video/mp4" });

/** Lo que le pasa a una petición. null: nada. "cut": la red se corta sin que llegue nada. { stored }: llegan esos bytes
 *  y se corta antes de la respuesta. "stall": YouTube contesta sin haber guardado nada. { status }: YouTube rechaza. */
type Fault = null | "cut" | "stall" | { stored: number } | { status: number; reason?: string };

function fakeYouTube({ location = SESSION as string | null, id = "abc_-123" as unknown } = {}) {
  /** Por tipo de petición y en orden: la primera petición de ese tipo sufre el primer elemento, y así. */
  const faults: Record<"open" | "ask" | "piece", Fault[]> = { open: [], ask: [], piece: [] };
  const seen = { opens: [] as RequestInit[], asks: 0, pieces: [] as string[], targets: [] as string[], tokens: [] as string[] };
  let held = 0;
  // jsdom's Headers silently drops "Range", so the answers carry their own minimal reader.
  const answer = (status: number, headers: Record<string, string> = {}, body: unknown = null) =>
    ({ status, ok: status >= 200 && status < 300, headers: { get: (name: string) => headers[name] ?? null }, json: async () => body });
  const cut = () => { throw new TypeError("Failed to fetch"); };
  const fetcher = vi.fn(async (input: string | URL, init: RequestInit) => {
    init.signal?.throwIfAborted();
    const headers = init.headers as Record<string, string>;
    seen.targets.push(String(input));
    seen.tokens.push(headers.Authorization);
    const kind = init.method === "POST" ? "open" : init.body ? "piece" : "ask";
    const [, range = "", total = ""] = /^bytes (.+)\/(\d+)$/.exec(headers["Content-Range"] ?? "") ?? [];
    if (kind === "open") seen.opens.push(init);
    else if (kind === "ask") seen.asks++;
    else seen.pieces.push(range);
    const fault = faults[kind].shift() ?? null;
    if (fault === "cut") cut();
    if (fault && typeof fault === "object" && "status" in fault) return answer(fault.status, {}, { error: { errors: [{ reason: fault.reason }] } });
    if (kind === "open") {
      held = 0;
      return answer(200, location ? { Location: location } : {});
    }
    if (kind === "piece") {
      const [first, last] = range.split("-").map(Number);
      // Google only accepts the bytes that follow the ones it holds.
      if (first !== held || (init.body as Blob).size !== last - first + 1) return answer(400, {}, { error: { errors: [{ reason: "invalidRange" }] } });
      if (fault && typeof fault === "object") { held += fault.stored; cut(); }
      if (fault !== "stall") held = last + 1;
    }
    return held === Number(total) ? answer(200, {}, { id }) : answer(308, held ? { Range: `bytes=0-${held - 1}` } : {});
  });
  vi.stubGlobal("fetch", fetcher);
  return { faults, seen, fetcher };
}

/** Deja que la subida llegue a su final, esperas incluidas. */
async function settle<T>(running: Promise<T>): Promise<{ value?: T; error?: Error }> {
  const outcome = running.then((value) => ({ value }), (error: Error) => ({ error }));
  await vi.runAllTimersAsync();
  return outcome;
}
const send = (upload: ReturnType<typeof createYouTubeUpload>, token = "tok", progress: (percent: number) => void = () => {}) =>
  settle(upload.send(token, new AbortController().signal, progress));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("subida del vídeo a YouTube por trozos", () => {
  it("abre la subida con los datos del vídeo, envía los trozos en orden solo a Google y cuenta el avance", async () => {
    const youtube = fakeYouTube();
    const progress: number[] = [];
    const { value } = await send(createYouTubeUpload(details, videoOf(5 * MB)), "tok", (percent) => progress.push(percent));
    expect(value).toBe(LINK);
    const start = youtube.seen.opens[0];
    expect(start.headers).toMatchObject({ Authorization: "Bearer tok", "X-Upload-Content-Type": "video/mp4", "X-Upload-Content-Length": String(5 * MB) });
    expect(JSON.parse(start.body as string)).toEqual({ snippet: { title: "Mi beat", description: "Texto", tags: ["trap"], categoryId: "10" }, status: { privacyStatus: "unlisted" } });
    expect(youtube.seen.pieces).toEqual(["0-2097151", "2097152-4194303", "4194304-5242879"]);
    expect(progress).toEqual([0, 40, 80, 100]);
    expect(youtube.seen.asks).toBe(0);
    expect(new URL(youtube.seen.targets[0]).origin + new URL(youtube.seen.targets[0]).pathname).toBe("https://www.googleapis.com/upload/youtube/v3/videos");
    expect(youtube.seen.targets.slice(1)).toEqual([SESSION, SESSION, SESSION]);
  });
  it("si la red se corta a mitad de un trozo, pregunta cuánto llegó y sigue desde ahí", async () => {
    const youtube = fakeYouTube();
    youtube.faults.piece = [null, { stored: MB }];
    const { value } = await send(createYouTubeUpload(details, videoOf(5 * MB)));
    expect(value).toBe(LINK);
    expect(youtube.seen.pieces).toEqual(["0-2097151", "2097152-4194303", "3145728-5242879"]);
    expect(youtube.seen.asks).toBe(1);
    expect(youtube.seen.opens).toHaveLength(1);
  });
  it("si se pierde la respuesta del último trozo, recoge el enlace sin enviar el vídeo otra vez", async () => {
    const youtube = fakeYouTube();
    youtube.faults.piece = [{ stored: 2 * MB }];
    const { value } = await send(createYouTubeUpload(details, videoOf(2 * MB)));
    expect(value).toBe(LINK);
    expect(youtube.seen.pieces).toEqual(["0-2097151"]);
    expect(youtube.seen.asks).toBe(1);
  });
  it("reintenta un fallo temporal de YouTube al abrir y al enviar", async () => {
    const youtube = fakeYouTube();
    youtube.faults.open = [{ status: 503 }];
    youtube.faults.piece = [{ status: 500 }, "stall"];
    const { value } = await send(createYouTubeUpload(details, videoOf(MB)));
    expect(value).toBe(LINK);
    expect(youtube.seen.opens).toHaveLength(2);
    expect(youtube.seen.pieces).toEqual(["0-1048575", "0-1048575", "0-1048575"]);
  });
  it("tras cinco esperas sin avanzar se detiene, y al enviar de nuevo continúa la misma subida", async () => {
    const youtube = fakeYouTube();
    youtube.faults.piece = [null, "cut", "cut", "cut", "cut", "cut", "cut"];
    const upload = createYouTubeUpload(details, videoOf(5 * MB));
    const startedAt = Date.now();
    const failed = await send(upload);
    expect(failed.error?.message).toBe("The upload was interrupted. Check your connection and publish again: it continues where it stopped.");
    expect(Date.now() - startedAt).toBe(1000 + 2000 + 4000 + 8000 + 16000);
    const resumed = await send(upload);
    expect(resumed.value).toBe(LINK);
    expect(youtube.seen.opens).toHaveLength(1);
    expect(youtube.seen.pieces.slice(-2)).toEqual(["2097152-4194303", "4194304-5242879"]);
  });
  it("con el permiso caducado conserva la subida y la continúa con el permiso nuevo", async () => {
    const youtube = fakeYouTube();
    youtube.faults.piece = [null, { status: 401 }];
    const upload = createYouTubeUpload(details, videoOf(5 * MB));
    const refused = await send(upload);
    expect(refused.error?.message).toMatch(/^Your Google session expired\. Connect again and publish/);
    const resumed = await send(upload, "tok2");
    expect(resumed.value).toBe(LINK);
    expect(youtube.seen.opens).toHaveLength(1);
    expect(youtube.seen.asks).toBe(1);
    expect(youtube.seen.pieces).toEqual(["0-2097151", "2097152-4194303", "2097152-4194303", "4194304-5242879"]);
    expect(youtube.seen.tokens.at(-1)).toBe("Bearer tok2");
  });
  it("si YouTube ya no reconoce la subida, la siguiente empieza de nuevo", async () => {
    const youtube = fakeYouTube();
    youtube.faults.piece = [{ status: 404 }];
    const upload = createYouTubeUpload(details, videoOf(MB));
    expect((await send(upload)).error?.message).toBe("YouTube no longer has this upload. Publish again to start it over.");
    expect((await send(upload)).value).toBe(LINK);
    expect(youtube.seen.opens).toHaveLength(2);
    expect(youtube.seen.asks).toBe(0);
  });
  it("cancelar durante una espera detiene la subida, y enviar de nuevo la continúa", async () => {
    const youtube = fakeYouTube();
    youtube.faults.piece = ["cut"];
    const upload = createYouTubeUpload(details, videoOf(MB));
    const controller = new AbortController();
    const running = upload.send("tok", controller.signal, () => {}).then(() => null, (error: Error) => error);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    expect((await running)?.name).toBe("AbortError");
    const requests = youtube.fetcher.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(youtube.fetcher).toHaveBeenCalledTimes(requests);
    expect((await send(upload)).value).toBe(LINK);
    expect(youtube.seen.opens).toHaveLength(1);
    expect(youtube.seen.asks).toBe(1);
  });
  it("una vez publicado no vuelve a enviar nada", async () => {
    const youtube = fakeYouTube();
    const upload = createYouTubeUpload(details, videoOf(MB));
    await send(upload);
    const requests = youtube.fetcher.mock.calls.length;
    expect((await send(upload)).value).toBe(LINK);
    expect(youtube.fetcher).toHaveBeenCalledTimes(requests);
  });
  it("un vídeo público programado se sube privado con su fecha de publicación", async () => {
    const youtube = fakeYouTube();
    const when = new Date(Date.now() + 86_400_000).toISOString();
    await send(createYouTubeUpload({ ...details, visibility: "public", publishAt: when }, videoOf(MB)));
    expect(JSON.parse(youtube.seen.opens[0].body as string).status).toEqual({ privacyStatus: "private", publishAt: when });
  });
  it("rechaza una fecha pasada sin llamar a Google", async () => {
    const youtube = fakeYouTube();
    const { error } = await send(createYouTubeUpload({ ...details, visibility: "public", publishAt: new Date(Date.now() - 60_000).toISOString() }, videoOf(MB)));
    expect(error?.message).toBe("Choose a future publication time.");
    expect(youtube.fetcher).not.toHaveBeenCalled();
  });
  it("no envía el permiso ni el vídeo a una dirección que no sea la de subida de Google", async () => {
    for (const location of ["https://evil.example/upload/youtube/v3/videos", "http://www.googleapis.com/upload/youtube/v3/videos", "https://www.googleapis.com/other", null]) {
      const youtube = fakeYouTube({ location });
      const { error } = await send(createYouTubeUpload(details, videoOf(MB)));
      expect(error?.message).toMatch(/upload session/);
      expect(youtube.fetcher).toHaveBeenCalledTimes(1);
    }
  });
  it("cuenta el motivo que da YouTube cuando rechaza, y avisa si no confirma el vídeo", async () => {
    const refused = fakeYouTube();
    refused.faults.open = [{ status: 403, reason: "quotaExceeded" }];
    expect((await send(createYouTubeUpload(details, videoOf(MB)))).error?.message).toBe("YouTube API HTTP 403 (quotaExceeded)");
    fakeYouTube({ id: null });
    expect((await send(createYouTubeUpload(details, videoOf(MB)))).error?.message).toMatch(/did not confirm a video ID/);
  });
});

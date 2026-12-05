// P-1 / P-5: el estado de una publicación y de dónde salen el audio y la portada, con dobles (sin Google ni Telegram).
import { describe, expect, it, vi } from "vitest";
import { createPublishSession, type PublishSessionPorts } from "../../src/features/publishing/publishSession";
import { loadPublisherSources } from "../../src/features/publishing/publisherSources";
import type { CatalogBeatFile } from "../../src/features/library/catalog/catalogCommandsApi";

const audio = new Blob(["audio"]);
const cover = new Blob(["cover"]);
const video = new Blob(["video-bytes"], { type: "video/mp4" });
const published = "https://www.youtube.com/watch?v=abc";
type Send = (token: string, signal: AbortSignal, progress: (percent: number) => void) => Promise<string>;
const details = { title: "Beat", description: "", tags: [], visibility: "private" as const, publishAt: null };
const channel = { id: "UC1", name: "Canal", avatarUrl: null };

function setup({ send: sending, ...over }: Partial<PublishSessionPorts> & { send?: Send } = {}) {
  let clock = 1_000;
  const send = vi.fn<Send>(sending ?? (async (_token, _signal, progress) => { progress(50); return published; }));
  const ports = {
    loadSources: vi.fn(async () => ({ audio, artwork: cover as Blob | null })),
    render: vi.fn(async (_a: Blob, _i: Blob, _s: AbortSignal, progress: (p: number) => void) => { progress(40); clock += 8_000; return video; }),
    connect: vi.fn(async () => ({ channel, token: "tok", expiresAt: clock + 3_600_000 })),
    startUpload: vi.fn(() => ({ send })),
    revoke: vi.fn(async () => {}),
    now: () => clock,
    ...over,
  };
  return { ports, send, session: createPublishSession(ports), advance: (ms: number) => { clock += ms; } };
}

describe("publicación: generar, conectar y publicar", () => {
  it("genera con la portada del beat y deja el vídeo listo, sin subir nada", async () => {
    const { ports, session } = setup();
    const seen: number[] = [];
    session.subscribe(() => seen.push(session.getSnapshot().progress));
    await session.generate();
    expect(ports.render.mock.calls[0].slice(0, 2)).toEqual([audio, cover]);
    expect(session.getSnapshot()).toMatchObject({ stage: "ready", progress: 100, video: { blob: video, generatedInMs: 8_000 }, error: null });
    expect(seen).toContain(40);
    expect(ports.startUpload).not.toHaveBeenCalled();
    expect(ports.connect).not.toHaveBeenCalled();
  });
  it("usa la imagen elegida antes que la portada, y pide una si el beat no tiene", async () => {
    const chosen = new Blob(["otra"]);
    const withImage = setup();
    await withImage.session.generate(chosen);
    expect(withImage.ports.render.mock.calls[0][1]).toBe(chosen);
    const bare = setup({ loadSources: async () => ({ audio, artwork: null }) });
    await bare.session.generate();
    expect(bare.session.getSnapshot()).toMatchObject({ stage: "idle", video: null, error: "Choose an image before generating the video." });
    expect(bare.ports.render).not.toHaveBeenCalled();
  });
  it("no publica sin vídeo ni sin canal conectado", async () => {
    const { ports, session } = setup();
    await session.publish(details);
    expect(ports.startUpload).not.toHaveBeenCalled();
    await session.generate();
    await session.publish(details);
    expect(ports.startUpload).not.toHaveBeenCalled();
    expect(session.getSnapshot()).toMatchObject({ stage: "ready", error: "Connect your YouTube channel first." });
  });
  it("publica solo al pedirlo: sube el vídeo generado con el permiso del canal y devuelve el enlace", async () => {
    const { ports, send, session } = setup();
    await session.generate();
    await session.connect();
    expect(session.getSnapshot().channel).toEqual(channel);
    expect(ports.startUpload).not.toHaveBeenCalled();
    const seen: number[] = [];
    session.subscribe(() => { const { stage, progress } = session.getSnapshot(); if (stage === "uploading") seen.push(progress); });
    await session.publish(details);
    expect(ports.startUpload).toHaveBeenCalledExactlyOnceWith(details, video);
    expect(send).toHaveBeenCalledExactlyOnceWith("tok", expect.any(AbortSignal), expect.any(Function));
    expect(seen).toEqual([0, 50]);
    expect(session.getSnapshot()).toMatchObject({ stage: "published", url: published, error: null });
  });
  it("si la subida falla conserva el vídeo, y publicar de nuevo continúa la misma subida sin generar otra vez", async () => {
    const send = vi.fn<Send>().mockRejectedValueOnce(new Error("YouTube API HTTP 500")).mockResolvedValueOnce(published);
    const { ports, session } = setup({ send });
    await session.generate();
    await session.connect();
    await session.publish(details);
    expect(session.getSnapshot()).toMatchObject({ stage: "ready", video: { blob: video }, error: "YouTube API HTTP 500" });
    await session.publish(details);
    expect(session.getSnapshot().stage).toBe("published");
    expect(ports.render).toHaveBeenCalledTimes(1);
    expect(ports.startUpload).toHaveBeenCalledTimes(1);
  });
  it("con otros datos o con otro vídeo no continúa la subida anterior: abre una nueva", async () => {
    const send = vi.fn<Send>().mockRejectedValue(new Error("sin red"));
    const { ports, session } = setup({ send });
    await session.generate();
    await session.connect();
    await session.publish(details);
    await session.publish({ ...details, title: "Otro título" });
    expect(ports.startUpload).toHaveBeenCalledTimes(2);
    expect(ports.startUpload).toHaveBeenLastCalledWith({ ...details, title: "Otro título" }, video);
    await session.generate();
    await session.publish({ ...details, title: "Otro título" });
    expect(ports.startUpload).toHaveBeenCalledTimes(3);
  });
  it("con el permiso de Google caducado pide conectar de nuevo y no sube", async () => {
    const { ports, session, advance } = setup();
    await session.generate();
    await session.connect();
    advance(3_600_001);
    await session.publish(details);
    expect(ports.startUpload).not.toHaveBeenCalled();
    expect(session.getSnapshot()).toMatchObject({ stage: "ready", channel: null, error: "Your Google session expired. Connect again." });
  });
  it("cancelar la generación vuelve al principio sin error", async () => {
    const render = vi.fn((_a: Blob, _i: Blob, signal: AbortSignal) => new Promise<Blob>((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("Video generation cancelled."))); }));
    const { session } = setup({ render });
    const running = session.generate();
    await vi.waitFor(() => expect(render).toHaveBeenCalled());
    session.cancel();
    await running;
    expect(session.getSnapshot()).toMatchObject({ stage: "idle", video: null, error: null });
  });
  it("cancelar la subida conserva el vídeo", async () => {
    const send = vi.fn<Send>((_token, signal) => new Promise<string>((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted"))); }));
    const { session } = setup({ send });
    await session.generate();
    await session.connect();
    const running = session.publish(details);
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    session.cancel();
    await running;
    expect(session.getSnapshot()).toMatchObject({ stage: "ready", video: { blob: video }, error: null });
  });
  it("desconectar olvida el canal y pide a Google retirar el permiso", async () => {
    const { ports, session } = setup({ revoke: vi.fn(async () => { throw new Error("sin red"); }) });
    await session.connect();
    await session.disconnect();
    expect(ports.revoke).toHaveBeenCalledExactlyOnceWith("tok");
    expect(session.getSnapshot()).toMatchObject({ channel: null, error: null });
  });
  it("cerrar detiene el trabajo y olvida el vídeo y el permiso", async () => {
    const { ports, session } = setup();
    await session.generate();
    await session.connect();
    session.close();
    expect(session.getSnapshot()).toMatchObject({ stage: "idle", video: null, channel: null });
    await session.publish(details);
    await session.generate();
    expect(ports.startUpload).not.toHaveBeenCalled();
    expect(ports.render).toHaveBeenCalledTimes(1);
  });
});

describe("audio y portada del beat para el Publisher", () => {
  const file = (over: Partial<CatalogBeatFile>) => ({ fileId: "f", role: "MASTER", current: true, status: "ACTIVE", ...over }) as CatalogBeatFile;
  const blobs: Record<string, Blob> = { audio: new Blob(["a"]), portada: new Blob(["p"]) };
  const media = { downloadFile: vi.fn(async (fileId: string) => ({ blob: blobs[fileId] })) };

  it("descarga el audio vigente y la portada vigente, no versiones antiguas ni borradas", async () => {
    media.downloadFile.mockClear();
    const mutations = { listBeatFiles: async () => [
      file({ fileId: "viejo", current: false }), file({ fileId: "audio" }),
      file({ fileId: "portada-borrada", role: "ARTWORK", status: "DELETED" }), file({ fileId: "portada", role: "ARTWORK" }),
      file({ fileId: "proyecto", role: "PROJECT" }),
    ] };
    const sources = await loadPublisherSources("beat-1", { mutations, media });
    expect(sources).toEqual({ audio: blobs.audio, artwork: blobs.portada });
    expect(sources.audio).toBe(blobs.audio);
    expect(sources.artwork).toBe(blobs.portada);
    expect(media.downloadFile.mock.calls.map(([id]) => id).sort()).toEqual(["audio", "portada"]);
  });
  it("sin portada devuelve solo el audio; sin audio no descarga nada", async () => {
    media.downloadFile.mockClear();
    const only = await loadPublisherSources("beat-1", { mutations: { listBeatFiles: async () => [file({ fileId: "audio" })] }, media });
    expect(only.artwork).toBeNull();
    media.downloadFile.mockClear();
    await expect(loadPublisherSources("beat-1", { mutations: { listBeatFiles: async () => [file({ fileId: "portada", role: "ARTWORK" })] }, media })).rejects.toThrow("This beat has no available audio.");
    expect(media.downloadFile).not.toHaveBeenCalled();
  });
});

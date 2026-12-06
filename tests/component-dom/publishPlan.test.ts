// P-4: el plan de una publicación sin interfaz: textos con variables, calendario de varios beats y lo que recibe YouTube.
import { describe, expect, it } from "vitest";
import {
  chronological, dayAfter, fillVariables, followsInterval, initialJobs, jobProblem, localDay, publishTiming, spreadEvery, tagList, videoDetails, zoneLabel,
  type BeatJob, type PublisherBeat,
} from "../../src/features/publishing/publishPlan";

const beat = (over: Partial<PublisherBeat> = {}): PublisherBeat => ({ id: "b1", title: "Vanta", bpm: "98", key: "D minor", tags: ["Trap", "Dark"], ...over });
const beats = [beat(), beat({ id: "b2", title: "Lumen", tags: [] }), beat({ id: "b3", title: "Kairo" })];

describe("plan de publicación", () => {
  it("empieza con un beat por día desde el primero, a la misma hora, públicos y con sus etiquetas", () => {
    const jobs = initialJobs(beats, "2026-12-30");
    expect(jobs.map((job) => job.date)).toEqual(["2026-12-30", "2026-12-31", "2027-01-01"]);
    expect(new Set(jobs.map((job) => job.time))).toEqual(new Set(["18:00"]));
    expect(jobs.map((job) => job.visibility)).toEqual(["Public", "Public", "Public"]);
    expect(jobs.map((job) => job.tags)).toEqual(["Trap, Dark", "", "Trap, Dark"]);
    expect(followsInterval(jobs, [0, 1, 2], 1)).toBe(true);
  });
  it("el día local no depende de la hora universal, y sumar días cruza meses y años bisiestos", () => {
    expect(localDay(new Date(2026, 11, 5, 23, 59))).toBe("2026-12-05");
    expect(localDay(new Date(2026, 0, 1, 0, 0))).toBe("2026-01-01");
    expect(dayAfter("2028-02-28", 1)).toBe("2028-02-29");
    expect(dayAfter("2026-12-31", 1)).toBe("2027-01-01");
    expect(dayAfter("no es una fecha", 3)).toBe("no es una fecha");
  });
  it("reparte los beats cada N días en el orden dado, desde la fecha y la hora del primero", () => {
    const jobs = initialJobs(beats, "2026-12-01").map((job, index) => (index === 2 ? { ...job, time: "09:15" } : job));
    const spread = spreadEvery(jobs, [2, 0], 7);
    expect(spread[2]).toMatchObject({ date: "2026-12-03", time: "09:15" });
    expect(spread[0]).toMatchObject({ date: "2026-12-10", time: "09:15" });
    expect(spread[1]).toBe(jobs[1]);
    expect(followsInterval(spread, [2, 0], 7)).toBe(true);
    expect(followsInterval(spread, [0, 2], 7)).toBe(false);
  });
  it("ordena por fecha y hora, y los empates conservan su orden", () => {
    const at = (date: string, time: string): BeatJob => ({ title: "", description: "", tags: "", preset: "", date, time, visibility: "Public" });
    const jobs = [at("2026-12-02", "18:00"), at("2026-12-01", "18:00"), at("2026-12-02", "09:00"), at("2026-12-02", "18:00")];
    expect(chronological([3, 0, 1, 2], jobs)).toEqual([1, 2, 3, 0]);
  });
  it("sustituye las variables por los datos del beat y el usuario, y deja el resto del texto igual", () => {
    expect(fillVariables("{{title}} — {{bpm}} BPM {{key}} by {{username}} {{otra}} {{title}}", beat(), "purp")).toBe("Vanta — 98 BPM D minor by @purp {{otra}} Vanta");
    expect(fillVariables("by {{username}}", beat(), "")).toBe("by ");
  });
  it("separa las etiquetas por comas o saltos de línea, sin vacías", () => {
    expect(tagList(" trap, dark ,,\n type beat \r\n")).toEqual(["trap", "dark", "type beat"]);
    expect(tagList("")).toEqual([]);
  });
  it("avisa de un título vacío o demasiado largo una vez sustituidas las variables", () => {
    const [job] = initialJobs([beat()], "2026-12-01");
    expect(jobProblem(job, beat(), "purp")).toBeNull();
    expect(jobProblem({ ...job, title: "  " }, beat(), "purp")).toBe("Add a title for Vanta");
    expect(jobProblem({ ...job, title: "{{title}}" }, beat({ title: "x".repeat(101) }), "purp")).toMatch(/longer than 100 characters/);
  });
  it("YouTube recibe los textos ya rellenos; un vídeo público con fecha futura se programa en la hora local elegida", () => {
    const [job] = initialJobs([beat()], "2026-12-10");
    const before = new Date(2026, 11, 10, 17, 0).getTime();
    expect(videoDetails({ ...job, title: " {{title}} type beat ", description: "{{bpm}} BPM", tags: "trap, dark" }, beat(), "purp", before)).toEqual({
      title: "Vanta type beat", description: "98 BPM", tags: ["trap", "dark"], visibility: "public",
      publishAt: new Date(2026, 11, 10, 18, 0).toISOString(),
    });
  });
  it("con la fecha ya pasada, o si no es público, se publica al momento", () => {
    const [job] = initialJobs([beat()], "2026-12-10");
    const after = new Date(2026, 11, 10, 18, 0).getTime();
    expect(videoDetails(job, beat(), "purp", after)).toMatchObject({ visibility: "public", publishAt: null });
    const before = new Date(2026, 11, 1).getTime();
    expect(videoDetails({ ...job, visibility: "Unlisted" }, beat(), "purp", before)).toMatchObject({ visibility: "unlisted", publishAt: null });
    expect(videoDetails({ ...job, visibility: "Private" }, beat(), "purp", before)).toMatchObject({ visibility: "private", publishAt: null });
  });
  it("un día anterior a hoy ya no vale; una hora de hoy que ya pasó se publica al momento; lo público que aún no llega queda programado", () => {
    const [job] = initialJobs([beat()], "2026-12-10");
    expect(publishTiming(job, new Date(2026, 11, 10, 17, 59))).toBe("scheduled");
    expect(publishTiming(job, new Date(2026, 11, 10, 18, 4))).toBe("now");
    expect(publishTiming(job, new Date(2026, 11, 10, 23, 59))).toBe("now");
    expect(publishTiming(job, new Date(2026, 11, 11, 0, 0))).toBe("expired");
    expect(publishTiming({ ...job, visibility: "Private" }, new Date(2026, 11, 9, 12, 0))).toBe("now");
    expect(publishTiming({ ...job, visibility: "Private" }, new Date(2026, 11, 11, 0, 0))).toBe("expired");
  });
  it("la hora se lee en la zona del navegador, también al otro lado de un cambio de hora", () => {
    const [job] = initialJobs([beat()], "2026-07-01");
    const offset = -new Date(2026, 6, 1, 18, 0).getTimezoneOffset();
    const rest = Math.abs(offset) % 60;
    expect(zoneLabel(job)).toBe(`GMT${offset < 0 ? "-" : "+"}${Math.floor(Math.abs(offset) / 60)}${rest ? `:${String(rest).padStart(2, "0")}` : ""}`);
    // Las 18:00 del día elegido son las 18:00 de ese día, sea verano o invierno.
    for (const date of ["2026-01-15", "2026-07-15"]) {
      const at = new Date(videoDetails({ ...job, date }, beat(), "purp", 0).publishAt!);
      expect([localDay(at), at.getHours(), at.getMinutes()]).toEqual([date, 18, 0]);
    }
  });
});

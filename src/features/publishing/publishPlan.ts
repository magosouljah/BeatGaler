// What is going to be published, with no interface: each beat's title, description, tags, date and visibility, the
// variables those texts may carry, the schedule of several beats, and the details YouTube finally receives.
import type { YouTubeVideoDetails } from "./youtubeUpload";

export interface PublisherBeat {
  readonly id: string;
  readonly title: string;
  readonly bpm: string;
  readonly key: string;
  readonly tags: readonly string[];
}
type PlanVisibility = "Public" | "Unlisted" | "Private";
export interface BeatMetadata {
  readonly title: string;
  readonly description: string;
  /** Comma separated. */
  readonly tags: string;
  /** Name of the preset these texts came from, or "". */
  readonly preset: string;
}
export interface BeatJob extends BeatMetadata {
  /** Local calendar day, YYYY-MM-DD. */
  readonly date: string;
  /** Local time, HH:MM. */
  readonly time: string;
  readonly visibility: PlanVisibility;
}

/** The variables a title or a description may carry, written `{{name}}` in the text. */
export const PLAN_VARIABLES = [
  { key: "title", label: "Beat title" },
  { key: "bpm", label: "BPM" },
  { key: "key", label: "Key" },
  { key: "username", label: "@Username" },
] as const;
export type PlanVariable = (typeof PLAN_VARIABLES)[number]["key"];
export const PLAN_VARIABLE_PATTERN = /\{\{(title|bpm|key|username)\}\}/g;

const DEFAULT_TITLE = "{{title}}";
const DEFAULT_DESCRIPTION = "Produced by {{username}}\nBPM: {{bpm}} | Key: {{key}}";
const DEFAULT_TIME = "18:00";
const YOUTUBE_TITLE_LENGTH = 100;

const two = (value: number) => String(value).padStart(2, "0");
/** The local calendar day of `moment`, YYYY-MM-DD. */
export const localDay = (moment: Date) => `${moment.getFullYear()}-${two(moment.getMonth() + 1)}-${two(moment.getDate())}`;
/** The calendar day `days` after `date`. */
export function dayAfter(date: string, days: number): string {
  const day = new Date(`${date}T12:00:00Z`);
  if (!Number.isFinite(day.valueOf())) return date;
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

/** One job per beat, in the order given: the first on `firstDay` and the rest on the following days. */
export function initialJobs(beats: readonly PublisherBeat[], firstDay: string): BeatJob[] {
  return beats.map((beat, index) => ({
    title: DEFAULT_TITLE, description: DEFAULT_DESCRIPTION, tags: beat.tags.join(", "), preset: "",
    date: dayAfter(firstDay, index), time: DEFAULT_TIME, visibility: "Public",
  }));
}

const moment = (job: BeatJob) => `${job.date}T${job.time}`;
/** `order` (indexes into `jobs`) sorted by date and time; ties keep the order they had. */
export function chronological(order: readonly number[], jobs: readonly BeatJob[]): number[] {
  return order.map((id, position) => ({ id, position }))
    .sort((a, b) => moment(jobs[a.id]).localeCompare(moment(jobs[b.id])) || a.position - b.position)
    .map((entry) => entry.id);
}
/** The jobs of `order` spread every `days` days from the first one's date, all at the first one's time. */
export function spreadEvery(jobs: readonly BeatJob[], order: readonly number[], days: number): BeatJob[] {
  const first = jobs[order[0]];
  return jobs.map((job, id) => {
    const position = order.indexOf(id);
    return position < 0 ? job : { ...job, date: dayAfter(first.date, position * days), time: first.time };
  });
}
/** Whether the jobs of `order` are exactly `days` days apart at the same time. */
export function followsInterval(jobs: readonly BeatJob[], order: readonly number[], days: number): boolean {
  const first = jobs[order[0]];
  return order.every((id, position) => jobs[id].date === dayAfter(first.date, position * days) && jobs[id].time === first.time);
}

/**
 * When a job would go out if it were published at `now`: "expired" if its day is already over (it needs a new date),
 * "scheduled" if it is public and still ahead (YouTube publishes it then), "now" otherwise. A time earlier today is "now".
 */
export function publishTiming(job: BeatJob, now: Date): "expired" | "now" | "scheduled" {
  if (job.date < localDay(now)) return "expired";
  return job.visibility === "Public" && new Date(moment(job)).getTime() > now.getTime() ? "scheduled" : "now";
}

/** The time zone the job's date and time are read in — the browser's, on that day: "GMT-5", "GMT+5:30". */
export function zoneLabel(job: BeatJob): string {
  const minutes = -new Date(moment(job)).getTimezoneOffset();
  if (!Number.isFinite(minutes)) return "";
  const rest = Math.abs(minutes) % 60;
  return `GMT${minutes < 0 ? "-" : "+"}${Math.floor(Math.abs(minutes) / 60)}${rest ? `:${two(rest)}` : ""}`;
}

/** `text` with its variables replaced by this beat's values. */
export function fillVariables(text: string, beat: PublisherBeat, username: string): string {
  const values: Record<PlanVariable, string> = { title: beat.title, bpm: beat.bpm, key: beat.key, username: username ? `@${username}` : "" };
  return text.replace(PLAN_VARIABLE_PATTERN, (_match, key: PlanVariable) => values[key]);
}
export const tagList = (tags: string) => tags.split(/[,\n\r]+/).map((tag) => tag.trim()).filter(Boolean);

/** What stops this job from being published, in words for the user, or null. */
export function jobProblem(job: BeatJob, beat: PublisherBeat, username: string): string | null {
  const title = fillVariables(job.title, beat, username).trim();
  if (!title) return `Add a title for ${beat.title}`;
  if (title.length > YOUTUBE_TITLE_LENGTH) return `The title of ${beat.title} is longer than ${YOUTUBE_TITLE_LENGTH} characters`;
  return null;
}

/** The details YouTube receives for this job. A public video dated after `now` is scheduled; any other is published at once. */
export function videoDetails(job: BeatJob, beat: PublisherBeat, username: string, now: number): YouTubeVideoDetails {
  const at = new Date(moment(job));
  const scheduled = job.visibility === "Public" && at.getTime() > now;
  return {
    title: fillVariables(job.title, beat, username).trim(),
    description: fillVariables(job.description, beat, username),
    tags: tagList(job.tags),
    visibility: job.visibility === "Public" ? "public" : job.visibility === "Unlisted" ? "unlisted" : "private",
    publishAt: scheduled ? at.toISOString() : null,
  };
}

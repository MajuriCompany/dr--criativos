import { redis } from "./upstash";
import { audioDir } from "./syncBatch";

export type JobType = "tts" | "cut_silence" | "sync" | "cut_and_sync" | "sync_from_capcut" | "pipeline" | "add_voice" | "delete_voice";
export type JobStatus = "pending" | "running" | "done" | "error";

export interface JobParams {
  ad_folder?: string;
  audio_filename?: string;
  expert_folder?: string;
  subfolder?: string;
  generate_capcut_draft?: boolean;
  capcut_append_to?: string;
  capcut_draft_name?: string;
  ad_name?: string;
  // Sent by the Sincronizar queue: the worker cuts the audio first if it
  // was never cut, names the video {audio}_SINCRONIZADO.mp4 next to the
  // audio (instead of the shared final_sincronizado.mp4) and skips CapCut.
  batch?: boolean;
  // Cortar Silêncio / Sincronizar: whose cut settings to use. When set, the
  // worker redoes the cut from the original audio even if one exists.
  cut_voice_id?: string;
  tts?: {
    text: string;
    voice_id: string;
    speed: number;
    emotion?: string;
    language_boost?: string;
    filename?: string;
  };
  voice?: {
    name: string;
    voice_id: string;
  };
  delete_voice_id?: string;
}

export interface Job {
  id: string;
  type: JobType;
  status: JobStatus;
  created_at: string;
  updated_at?: string;
  params: JobParams;
  progress?: { step: string; message: string };
  result?: { artifacts: string[] };
  error?: { step: string; message: string; detail: string };
}

const RECENT_CAP = 20;

function newJobId(): string {
  return `job_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export async function createJob(type: JobType, params: JobParams): Promise<Job> {
  const job: Job = {
    id: newJobId(),
    type,
    status: "pending",
    created_at: new Date().toISOString(),
    params,
  };
  await redis.set(`job:${job.id}`, JSON.stringify(job));
  await redis.rpush("jobs:queue", job.id);
  return job;
}

export async function getJob(id: string): Promise<Job | null> {
  const raw = await redis.get<string | Job>(`job:${id}`);
  if (!raw) return null;
  // @upstash/redis auto-parses JSON-looking strings for some clients; handle both shapes.
  return typeof raw === "string" ? (JSON.parse(raw) as Job) : (raw as Job);
}

export async function listRecentJobs(): Promise<Job[]> {
  const ids = await redis.lrange("jobs:recent", 0, RECENT_CAP - 1);
  const jobs = await Promise.all(ids.map((id) => getJob(id)));
  return jobs.filter((j): j is Job => j !== null);
}

// Jobs sent through a batch form (Fluxo Completo or Sincronizar), oldest
// first. Separate from jobs:recent because that one only gets an ID when the
// worker claims it (so nothing still waiting would show) and is capped at 20.
const TRACKED_KEY = "jobs:tracked";
const FINISHED_TO_KEEP = 20;

export type TrackedJobType = "pipeline" | "sync";
const TRACKED_TYPES: JobType[] = ["pipeline", "sync"];

export interface TrackedAd {
  id: string;
  type: JobType;
  name: string;
  folder: string;
  status: JobStatus;
  position: number | null;
  progress: Job["progress"] | null;
  artifacts: string[];
  error: Job["error"] | null;
}

function parseJob(raw: string | Job | null): Job | null {
  if (!raw) return null;
  return typeof raw === "string" ? (JSON.parse(raw) as Job) : raw;
}

async function getJobs(ids: string[]): Promise<(Job | null)[]> {
  if (ids.length === 0) return [];
  const raws = await redis.mget<(string | Job | null)[]>(...ids.map((id) => `job:${id}`));
  return raws.map(parseJob);
}

// One RPUSH for the whole list: the batch stays in form order and contiguous
// in the queue, and a batch sent later can only land after it.
export async function createTrackedBatch(type: TrackedJobType, paramsList: JobParams[]): Promise<void> {
  const jobs: Job[] = paramsList.map((params) => ({
    id: newJobId(),
    type,
    status: "pending",
    created_at: new Date().toISOString(),
    params,
  }));
  await redis.mset(Object.fromEntries(jobs.map((job) => [`job:${job.id}`, JSON.stringify(job)])));

  const ids = jobs.map((job) => job.id);
  const tx = redis.multi();
  tx.rpush("jobs:queue", ...ids);
  tx.rpush(TRACKED_KEY, ...ids);
  await tx.exec();

  // The jobs are already queued, so a failure here must not read as a failed
  // send — that would invite sending the whole batch a second time.
  await pruneTrackedAds().catch(() => {});
}

async function pruneTrackedAds(): Promise<void> {
  const ids = await redis.lrange(TRACKED_KEY, 0, -1);
  const jobs = await getJobs(ids);
  const finished = ids.filter((_, i) => {
    const status = jobs[i]?.status;
    return status !== "pending" && status !== "running";
  });
  const excess = finished.slice(0, Math.max(0, finished.length - FINISHED_TO_KEEP));
  if (excess.length === 0) return;
  const pipe = redis.pipeline();
  for (const id of excess) pipe.lrem(TRACKED_KEY, 0, id);
  await pipe.exec();
}

export async function listTrackedAds(): Promise<TrackedAd[]> {
  const [ids, queue] = await Promise.all([
    redis.lrange(TRACKED_KEY, 0, -1),
    redis.lrange("jobs:queue", 0, -1),
  ]);
  const jobs = await getJobs(ids);
  const ads: TrackedAd[] = [];
  for (const job of jobs) {
    if (!job) continue;
    const position = queue.indexOf(job.id);
    ads.push({
      id: job.id,
      type: job.type,
      name: job.params.ad_name ?? job.params.tts?.filename ?? job.id,
      // A sync job has no subfolder: its output lands next to the audio.
      folder: [job.params.ad_folder, job.params.subfolder ?? audioDir(job.params.audio_filename ?? "")]
        .filter(Boolean)
        .join("/"),
      status: job.status,
      position: position >= 0 ? position + 1 : null,
      progress: job.progress ?? null,
      artifacts: job.result?.artifacts ?? [],
      error: job.error ?? null,
    });
  }
  return ads;
}

export type RetryResult = "ok" | "not_found" | "not_failed";

// Same job ID back at the end of the queue, so its row stays in place. The
// NX lock stops a double click from queueing it twice.
export async function retryTrackedJob(id: string): Promise<RetryResult> {
  const lock = `job:${id}:retry`;
  const acquired = await redis.set(lock, "1", { nx: true, ex: 30 });
  if (!acquired) return "not_failed";
  try {
    const job = await getJob(id);
    if (!job) return "not_found";
    if (job.status !== "error" || !TRACKED_TYPES.includes(job.type)) return "not_failed";

    const fresh: Job = { ...job, status: "pending", updated_at: new Date().toISOString() };
    delete fresh.error;
    delete fresh.result;
    delete fresh.progress;

    const tx = redis.multi();
    tx.set(`job:${id}`, JSON.stringify(fresh));
    tx.rpush("jobs:queue", id);
    await tx.exec();
    return "ok";
  } finally {
    await redis.del(lock);
  }
}

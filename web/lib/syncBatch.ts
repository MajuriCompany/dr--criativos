// Shared by the Sincronizar queue form (live preview) and
// /api/jobs/sync-batch (the authoritative check), so they never disagree.

export interface SyncBatchItem {
  ad_folder: string;
  audio_filename: string;
}

export interface SyncBatchRequest {
  expert_folder: string;
  // Absent: keep each audio's existing cut.
  cut_voice_id?: string;
  items: SyncBatchItem[];
}

function splitPath(audioFilename: string): { dir: string; stem: string } {
  const slash = audioFilename.lastIndexOf("/");
  const file = audioFilename.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  return { dir: slash >= 0 ? audioFilename.slice(0, slash) : "", stem: dot > 0 ? file.slice(0, dot) : file };
}

// Mirrors the worker's _clean_stem: "AD14_CORTADO.mp3" is the cut copy of
// "AD14.mp3", so both name the same video.
const CUT_SUFFIX = "_CORTADO";

export function audioStem(audioFilename: string): string {
  const { stem } = splitPath(audioFilename);
  return stem.endsWith(CUT_SUFFIX) && stem.length > CUT_SUFFIX.length ? stem.slice(0, -CUT_SUFFIX.length) : stem;
}

export function audioDir(audioFilename: string): string {
  return splitPath(audioFilename).dir;
}

// Same name the worker gives the video: next to the audio, {stem}_SINCRONIZADO.mp4.
export function syncVideoName(audioFilename: string): string {
  return `${audioStem(audioFilename)}_SINCRONIZADO.mp4`;
}

// Two items with this same key would write the same video. Windows paths are
// case-insensitive, so "AD1.mp3" and "ad1.wav" collide.
export function syncOutputKey(item: SyncBatchItem): string {
  return [item.ad_folder, audioDir(item.audio_filename), audioStem(item.audio_filename)]
    .filter(Boolean)
    .join("/")
    .toLowerCase();
}

export function syncItemProblem(item: SyncBatchItem): string | null {
  const parts = [item.ad_folder, ...item.audio_filename.split("/")];
  if (!item.ad_folder || !item.audio_filename) return "falta a pasta ou o arquivo";
  if (parts.some((p) => p === "" || p === "." || p === "..")) return "caminho inválido";
  return null;
}

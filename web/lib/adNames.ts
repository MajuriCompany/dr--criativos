// Turns the name typed on an ad card into what actually lands on disk. Plain
// functions with no server imports, so the form (live preview/validation)
// and /api/jobs/batch (the authoritative check) can never disagree.
//
// Folder names are forced to plain ASCII with no apostrophes on purpose:
// cut_silence.py and render.py write ffmpeg concat lists in the system
// encoding (cp1252) inside single quotes, so an accent or apostrophe
// anywhere in the path fails the cut step — after MiniMax and ElevenLabs
// were already paid for.

const MAX_NAME_LENGTH = 80;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const UNSAFE_PATH_CHARS_RE = /[^\x20-\x7e]|['<>:"\\|?*]/;

export function adFolderName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['"`]/g, "")
    .replace(/[<>:/\\|?*]/g, " ")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "");
}

// Sent as tts.filename. Already matches the worker's _sanitize_filename, and
// has no dots — that function runs Path(name).stem first, which would cut
// "Oferta 1.2" down to "Oferta_1".
export function adFileStem(name: string): string {
  return adFolderName(name)
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// Windows paths are case-insensitive, so "AD1" and "ad1" are the same folder.
export function adFolderKey(name: string): string {
  return adFolderName(name).toLowerCase();
}

export function adNameProblem(name: string): string | null {
  const folder = adFolderName(name);
  if (!adFileStem(name)) return "Use letras ou números no nome.";
  if (folder.length > MAX_NAME_LENGTH) return `Nome longo demais (máximo ${MAX_NAME_LENGTH} caracteres).`;
  if (WINDOWS_RESERVED_RE.test(folder.split(".")[0])) return "Esse nome é reservado pelo Windows.";
  if (folder.toLowerCase() === "edit") return "\"edit\" é a pasta de trabalho do sistema — use outro nome.";
  return null;
}

export function destinationProblem(path: string): string | null {
  for (const segment of path.split("/").filter(Boolean)) {
    if (segment === "." || segment === ".." || UNSAFE_PATH_CHARS_RE.test(segment) || /[. ]$/.test(segment)) {
      return `A pasta "${segment}" não pode ser usada: tire acentos, apóstrofos e símbolos do nome dela, senão o corte falha.`;
    }
  }
  return null;
}

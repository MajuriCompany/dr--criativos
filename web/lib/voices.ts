// Same prefix as VOICE_PREFIX in worker/pipeline/inworld.py: it's how the
// worker knows which service generates a voice.
const INWORLD_PREFIX = "inworld:";

export function isInworldVoice(voiceId: string): boolean {
  return voiceId.startsWith(INWORLD_PREFIX);
}

// "I chose, and it's none of these", as opposed to "" (nothing chosen yet).
export const NO_VOICE = "none";

// Inworld refuses speeds above 1.5; MiniMax goes to 2.
export function maxSpeed(voiceId: string): number {
  return isInworldVoice(voiceId) ? 1.5 : 2;
}

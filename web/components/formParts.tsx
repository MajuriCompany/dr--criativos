import type { Voice } from "@/app/api/catalog/route";
import { NO_VOICE, isInworldVoice } from "@/lib/voices";

export const EMOTIONS = ["happy", "sad", "angry", "fearful", "disgusted", "surprised", "calm", "fluent", "whisper"];

// MiniMax t2a_v2's own "language_boost" enum — hints the model at the
// text's real language instead of letting it guess, which is what this
// exists for (auto-detect was mis-guessing Spanish as Portuguese, or
// another language, often enough to be worth exposing this like MiniMax's
// own plan does). Values are exactly what the API expects.
export const LANGUAGES: { value: string; label: string }[] = [
  { value: "auto", label: "Automático (detectar sozinho)" },
  { value: "Portuguese", label: "Português" },
  { value: "Spanish", label: "Espanhol" },
  { value: "English", label: "Inglês" },
  { value: "French", label: "Francês" },
  { value: "Italian", label: "Italiano" },
  { value: "German", label: "Alemão" },
  { value: "Dutch", label: "Holandês" },
  { value: "Russian", label: "Russo" },
  { value: "Arabic", label: "Árabe" },
  { value: "Chinese", label: "Chinês" },
  { value: "Chinese,Yue", label: "Chinês (Yue/Cantonês)" },
  { value: "Japanese", label: "Japonês" },
  { value: "Korean", label: "Coreano" },
  { value: "Turkish", label: "Turco" },
  { value: "Ukrainian", label: "Ucraniano" },
  { value: "Vietnamese", label: "Vietnamita" },
  { value: "Indonesian", label: "Indonésio" },
  { value: "Thai", label: "Tailandês" },
  { value: "Polish", label: "Polonês" },
  { value: "Romanian", label: "Romeno" },
  { value: "Greek", label: "Grego" },
  { value: "Czech", label: "Tcheco" },
  { value: "Finnish", label: "Finlandês" },
  { value: "Hindi", label: "Hindi" },
  { value: "Bulgarian", label: "Búlgaro" },
  { value: "Danish", label: "Dinamarquês" },
  { value: "Hebrew", label: "Hebraico" },
  { value: "Malay", label: "Malaio" },
  { value: "Persian", label: "Persa" },
  { value: "Slovak", label: "Eslovaco" },
  { value: "Swedish", label: "Sueco" },
  { value: "Croatian", label: "Croata" },
  { value: "Filipino", label: "Filipino" },
  { value: "Hungarian", label: "Húngaro" },
  { value: "Norwegian", label: "Norueguês" },
  { value: "Slovenian", label: "Esloveno" },
  { value: "Catalan", label: "Catalão" },
  { value: "Nynorsk", label: "Norueguês (Nynorsk)" },
  { value: "Tamil", label: "Tâmil" },
  { value: "Afrikaans", label: "Africâner" },
];

export const inputClass =
  "w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none transition focus:border-orange-500 focus:ring-4 focus:ring-orange-500/20";

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-semibold tracking-wide text-slate-400">{label}</span>
      {children}
    </label>
  );
}

export function VoiceSelect({
  voices,
  value,
  onChange,
  noVoiceLabel,
}: {
  voices: Voice[];
  value: string;
  onChange: (voiceId: string) => void;
  // Adds an explicit "none of these" choice (NO_VOICE).
  noVoiceLabel?: string;
}) {
  const groups = [
    { label: "Inworld", voices: voices.filter((v) => isInworldVoice(v.voice_id)) },
    { label: "MiniMax", voices: voices.filter((v) => !isInworldVoice(v.voice_id)) },
  ].filter((g) => g.voices.length > 0);
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={inputClass}>
      <option value="">selecione...</option>
      {noVoiceLabel && <option value={NO_VOICE}>{noVoiceLabel}</option>}
      {groups.map((g) => (
        <optgroup key={g.label} label={g.label}>
          {g.voices.map((v) => (
            <option key={v.voice_id} value={v.voice_id}>
              {v.name} ({g.label})
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

export function AdFolderField({
  ads,
  value,
  onChange,
  isNew,
  onToggleNew,
  label = "Pasta do anúncio",
}: {
  ads: string[];
  value: string;
  onChange: (value: string) => void;
  isNew: boolean;
  onToggleNew: () => void;
  label?: string;
}) {
  return (
    <Field label={label}>
      <div className="flex gap-2">
        {!isNew ? (
          <select value={value} onChange={(e) => onChange(e.target.value)} className={inputClass}>
            <option value="">selecione...</option>
            {ads.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        ) : (
          <input
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder="ex. ad03"
            className={inputClass}
          />
        )}
        <button
          type="button"
          onClick={onToggleNew}
          className="whitespace-nowrap rounded-lg border border-slate-700 px-2 text-xs text-slate-400 transition hover:bg-slate-800"
        >
          {isNew ? "escolher existente" : "nova pasta"}
        </button>
      </div>
    </Field>
  );
}

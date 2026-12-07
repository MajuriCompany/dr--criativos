"use client";

import { useMemo, useState } from "react";
import { adNameProblem } from "@/lib/adNames";
import { SPLIT_MAX, SPLIT_MIN, splitScript } from "@/lib/splitScript";
import { Field, inputClass } from "./formParts";

export function partName(baseName: string, index: number): string {
  return `${baseName.trim()}-PARTE-${index + 1}`;
}

const formatCount = (n: number) => n.toLocaleString("pt-BR");

// Paste a whole script, get one ad card per part. The cards are created by
// the parent (onSplit); this only previews and validates the split.
export default function ScriptSplitter({ onSplit }: { onSplit: (baseName: string, parts: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [baseName, setBaseName] = useState("");
  const [text, setText] = useState("");
  const [lastSplit, setLastSplit] = useState<number | null>(null);

  const parts = useMemo(() => splitScript(text), [text]);
  const base = baseName.trim();
  // The longest name is the one that can break the length limit.
  const nameProblem = base ? adNameProblem(partName(base, Math.max(parts.length, 1) - 1)) : null;
  const tooLong = parts.map((p, i) => (p.tooLong ? i + 1 : 0)).filter(Boolean);
  const canSplit = parts.length > 0 && !!base && !nameProblem;

  function split() {
    onSplit(base, parts.map((p) => p.text));
    setLastSplit(parts.length);
    setText("");
    setOpen(false);
  }

  if (!open) {
    return (
      <div>
        <button
          type="button"
          onClick={() => {
            setOpen(true);
            setLastSplit(null);
          }}
          className="w-full rounded-lg border border-dashed border-slate-700 px-3 py-2 text-sm text-slate-300 transition hover:bg-slate-800"
        >
          ✂ Colar um texto longo e dividir em partes
        </button>
        {lastSplit !== null && (
          <p className="mt-1 text-xs text-emerald-400">
            {lastSplit === 1 ? "1 parte adicionada" : `${lastSplit} partes adicionadas`} abaixo, com a voz e o expert do
            anúncio 1. Confira e clique em Gerar.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-xl border border-dashed border-slate-700 bg-slate-950/40 p-4">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium text-slate-100">Dividir texto longo</p>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="text-xs font-medium text-slate-500 hover:text-slate-200"
        >
          fechar
        </button>
      </div>

      <div>
        <Field label="Nome base das partes">
          <input
            value={baseName}
            onChange={(e) => setBaseName(e.target.value)}
            placeholder="ex. CHIA-VSL-1"
            className={inputClass}
          />
        </Field>
        {base && !nameProblem && (
          <p className="mt-1 text-xs text-slate-500">
            anúncios: <span className="font-medium">{partName(base, 0)}</span>
            {parts.length > 1 && (
              <>
                {" "}até <span className="font-medium">{partName(base, parts.length - 1)}</span>
              </>
            )}
          </p>
        )}
        {nameProblem && <p className="mt-1 text-xs text-red-400">{nameProblem}</p>}
      </div>

      <Field label="Texto completo">
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={12} className={inputClass} />
      </Field>
      <p className="text-xs text-slate-500">
        Corta só em fim de linha, buscando partes de {formatCount(SPLIT_MIN)} a {formatCount(SPLIT_MAX)} caracteres —
        nunca no meio de uma frase. Uma linha só com <span className="font-mono text-slate-300">---</span> força o corte
        ali.
      </p>

      {parts.length > 0 && (
        <div className="text-xs">
          <p className="text-slate-400">
            {formatCount(text.trim().length)} caracteres → {parts.length === 1 ? "1 parte" : `${parts.length} partes`}:
          </p>
          <p className="mt-1 flex flex-wrap gap-x-2 gap-y-1">
            {parts.map((p, i) => (
              <span
                key={i}
                title={p.text.slice(0, 120)}
                className={
                  p.tooLong ? "text-red-400" : p.length < SPLIT_MIN ? "text-amber-400" : "text-slate-200"
                }
              >
                {i + 1}: {formatCount(p.length)}
              </span>
            ))}
          </p>
          {parts.some((p) => !p.tooLong && p.length < SPLIT_MIN) && (
            <p className="mt-1 text-slate-500">
              Em amarelo: abaixo de {formatCount(SPLIT_MIN)} — por causa de um <span className="font-mono">---</span>,
              do fim do texto, ou de linhas longas demais para fechar a conta sem cortar no meio.
            </p>
          )}
          {tooLong.length > 0 && (
            <p className="mt-1 text-red-400">
              {tooLong.length === 1 ? `A parte ${tooLong[0]} tem` : `As partes ${tooLong.join(", ")} têm`} uma frase sozinha com
              mais de {formatCount(SPLIT_MAX)} caracteres — coloque um ponto ou quebre a linha nela.
            </p>
          )}
        </div>
      )}

      <button
        type="button"
        onClick={split}
        disabled={!canSplit}
        className="w-full rounded-lg bg-slate-700 px-3 py-2 text-sm font-medium text-white transition hover:bg-slate-600 disabled:opacity-50"
      >
        {parts.length > 1 ? `Dividir em ${parts.length} partes` : "Dividir"}
      </button>
      {!base && parts.length > 0 && <p className="text-xs text-slate-500">Falta o nome base.</p>}
    </div>
  );
}

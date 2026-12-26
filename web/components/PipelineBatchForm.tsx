"use client";

import { useMemo, useState } from "react";
import type { AudioTreeNode, UseCatalogResult } from "@/lib/useCatalog";
import type { TrackedAd } from "@/lib/jobs";
import type { BatchRequest } from "@/app/api/jobs/batch/route";
import { adFileStem, adFolderKey, adFolderName, adNameProblem, destinationProblem } from "@/lib/adNames";
import { isInworldVoice, maxSpeed } from "@/lib/voices";
import { AdFolderField, EMOTIONS, Field, LANGUAGES, VoiceSelect, inputClass } from "./formParts";
import ManageVoices from "./ManageVoices";
import SubfolderPicker from "./SubfolderPicker";
import ScriptSplitter, { partName } from "./ScriptSplitter";

interface AdSettings {
  voiceId: string;
  language: string;
  emotion: string;
  speed: number;
  expertFolder: string;
}

interface AdCard {
  key: number;
  name: string;
  text: string;
  // Reads ad 1's settings live while true, so changing ad 1 afterwards
  // reaches every card still marked "mesma voz". Never true on ad 1 itself.
  inherit: boolean;
  settings: AdSettings;
}

const DEFAULT_SETTINGS: AdSettings = {
  voiceId: "",
  language: "auto",
  emotion: "fluent",
  speed: 1.0,
  expertFolder: "",
};

const EMPTY_TREE: AudioTreeNode = { files: [], dirs: {} };

let nextCardKey = 0;

function newCard(settings: AdSettings, inherit: boolean): AdCard {
  nextCardKey += 1;
  return { key: nextCardKey, name: "", text: "", inherit, settings };
}

function folderExists(adTree: Record<string, AudioTreeNode>, path: string): boolean {
  let dirs = adTree;
  for (const segment of path.split("/")) {
    const match = Object.keys(dirs).find((d) => d.toLowerCase() === segment.toLowerCase());
    if (!match) return false;
    dirs = dirs[match].dirs;
  }
  return true;
}

function SettingsFields({
  value,
  onChange,
  catalog,
  showManageVoices,
}: {
  value: AdSettings;
  onChange: (patch: Partial<AdSettings>) => void;
  catalog: UseCatalogResult;
  showManageVoices: boolean;
}) {
  return (
    <>
      <Field label="Voz">
        <VoiceSelect
          voices={catalog.voices}
          value={value.voiceId}
          onChange={(voiceId) => onChange({ voiceId, speed: Math.min(value.speed, maxSpeed(voiceId)) })}
        />
      </Field>
      {showManageVoices && <ManageVoices voices={catalog.voices} onAdded={() => catalog.refresh()} />}
      <Field label="Idioma do texto">
        <select value={value.language} onChange={(e) => onChange({ language: e.target.value })} className={inputClass}>
          {LANGUAGES.map((l) => (
            <option key={l.value} value={l.value}>
              {l.label}
            </option>
          ))}
        </select>
      </Field>
      <div className="flex gap-3">
        <Field label={`Velocidade (${value.speed.toFixed(2)}x)`}>
          <input
            type="range"
            min={0.5}
            max={maxSpeed(value.voiceId)}
            step={0.05}
            value={value.speed}
            onChange={(e) => onChange({ speed: parseFloat(e.target.value) })}
            className="w-full"
          />
        </Field>
        {!isInworldVoice(value.voiceId) && (
          <Field label="Entonação">
            <select value={value.emotion} onChange={(e) => onChange({ emotion: e.target.value })} className={inputClass}>
              {EMOTIONS.map((em) => (
                <option key={em} value={em}>
                  {em}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
      <Field label="Expert / avatar">
        <select
          value={value.expertFolder}
          onChange={(e) => onChange({ expertFolder: e.target.value })}
          className={inputClass}
        >
          <option value="">selecione...</option>
          {catalog.experts.map((ex) => (
            <option key={ex} value={ex}>
              {ex}
            </option>
          ))}
        </select>
      </Field>
    </>
  );
}

export default function PipelineBatchForm({
  catalog,
  trackedAds,
  onSent,
}: {
  catalog: UseCatalogResult;
  trackedAds: TrackedAd[];
  onSent: () => void;
}) {
  const [adFolder, setAdFolder] = useState("");
  const [newAdFolder, setNewAdFolder] = useState(false);
  const [subfolder, setSubfolder] = useState("");
  const [cards, setCards] = useState<AdCard[]>(() => [newCard(DEFAULT_SETTINGS, false)]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");

  const effectiveAdFolder = newAdFolder ? adFolder.trim() : adFolder;
  const parentPath = [effectiveAdFolder, subfolder.trim()].filter(Boolean).join("/");
  const destProblem = effectiveAdFolder ? destinationProblem(parentPath) : null;
  const firstSettings = cards[0].settings;

  function settingsOf(card: AdCard): AdSettings {
    return card.inherit ? firstSettings : card.settings;
  }

  function updateCard(key: number, patch: Partial<AdCard>) {
    setCards((prev) => prev.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  }

  function updateSettings(card: AdCard, patch: Partial<AdSettings>) {
    updateCard(card.key, { settings: { ...card.settings, ...patch } });
  }

  function removeCard(key: number) {
    setCards((prev) => {
      const next = prev.filter((c) => c.key !== key);
      // Ad 1 removed: the new first card keeps what it was effectively using,
      // and the cards still inheriting now follow it — so nobody's voice changes.
      if (prev[0].key === key) {
        next[0] = { ...next[0], inherit: false, settings: next[0].inherit ? prev[0].settings : next[0].settings };
      }
      return next;
    });
  }

  // One card per part, after any card already filled in (empty ones are
  // dropped). Every part follows ad 1's voice/expert — chosen before or after.
  function addParts(baseName: string, parts: string[]) {
    setCards((prev) => {
      const firstOwn = prev[0].settings;
      const kept = prev.filter((c) => c.name.trim() || c.text.trim());
      const added = parts.map((text, i) => ({ ...newCard(firstOwn, true), name: partName(baseName, i), text }));
      const next = [...kept, ...added];
      // Ad 1 must hold its own settings, since the inheriting cards read them.
      if (next[0] !== prev[0]) {
        next[0] = { ...next[0], inherit: false, settings: next[0].inherit ? firstOwn : next[0].settings };
      }
      return next;
    });
  }

  function changeAdFolder(value: string) {
    setAdFolder(value);
    setSubfolder("");
  }

  const problems = useMemo(() => {
    const keyCounts = new Map<string, number>();
    for (const card of cards) {
      if (card.name.trim()) {
        const key = adFolderKey(card.name);
        keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
      }
    }

    return cards.map((card) => {
      const name = card.name.trim();
      if (!name) return { error: null, warning: null };

      const invalid = adNameProblem(name);
      if (invalid) return { error: invalid, warning: null };

      const folder = adFolderName(name);
      if ((keyCounts.get(adFolderKey(name)) ?? 0) > 1) {
        return { error: `Outro anúncio deste lote também usa a pasta "${folder}" — troque um dos nomes.`, warning: null };
      }
      if (!effectiveAdFolder) return { error: null, warning: null };

      // The catalog alone isn't enough here: it only knows what the worker
      // last scanned, not what is queued or finished since then.
      const destination = `${parentPath}/${folder}`;
      const tracked = trackedAds.filter((ad) => ad.folder.toLowerCase() === destination.toLowerCase());
      if (tracked.some((ad) => ad.status === "pending" || ad.status === "running")) {
        return {
          error: null,
          warning: `Já tem um anúncio na fila usando a pasta "${folder}" neste destino — os arquivos de mesmo nome serão substituídos.`,
        };
      }
      if (tracked.length > 0 || folderExists(catalog.ad_tree, destination)) {
        return {
          error: null,
          warning: `Já existe uma pasta "${folder}" neste destino — os arquivos de mesmo nome serão substituídos.`,
        };
      }
      return { error: null, warning: null };
    });
  }, [cards, effectiveAdFolder, parentPath, trackedAds, catalog.ad_tree]);

  const missing: string[] = [];
  if (!effectiveAdFolder) missing.push("a pasta");
  if (cards.some((c) => !c.name.trim())) missing.push("o nome");
  if (cards.some((c) => !c.text.trim())) missing.push("o texto");
  if (cards.some((c) => !settingsOf(c).voiceId)) missing.push("a voz");
  if (cards.some((c) => !settingsOf(c).expertFolder)) missing.push("o expert");
  const canSubmit = missing.length === 0 && !destProblem && problems.every((p) => !p.error);

  async function submit() {
    setSubmitting(true);
    setSubmitError("");
    try {
      const body: BatchRequest = {
        ad_folder: effectiveAdFolder,
        subfolder: subfolder.trim(),
        ads: cards.map((card) => {
          const s = settingsOf(card);
          return {
            name: card.name.trim(),
            text: card.text,
            voice_id: s.voiceId,
            speed: s.speed,
            emotion: isInworldVoice(s.voiceId) ? "" : s.emotion,
            language_boost: s.language,
            expert_folder: s.expertFolder,
          };
        }),
      };
      const res = await fetch("/api/jobs/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setSubmitError(data?.error ?? "Não foi possível enviar o lote — nada foi para a fila, tente de novo.");
        return;
      }
      setCards([newCard(firstSettings, false)]);
      setAdFolder("");
      setNewAdFolder(false);
      setSubfolder("");
      onSent();
    } catch {
      setSubmitError("Sem conexão com o painel — nada foi limpo, confira a fila antes de enviar de novo.");
    } finally {
      setSubmitting(false);
    }
  }

  const voiceName = (id: string) => catalog.voices.find((v) => v.voice_id === id)?.name ?? "—";
  const languageName = (value: string) => LANGUAGES.find((l) => l.value === value)?.label ?? value;

  return (
    <div className="space-y-3">
      <AdFolderField
        label="Pasta do lote"
        ads={catalog.ads}
        value={adFolder}
        onChange={changeAdFolder}
        isNew={newAdFolder}
        onToggleNew={() => {
          setNewAdFolder((v) => !v);
          changeAdFolder("");
        }}
      />

      <Field label="Subpasta de destino (opcional)">
        {effectiveAdFolder ? (
          <SubfolderPicker
            key={effectiveAdFolder}
            tree={catalog.ad_tree[effectiveAdFolder] ?? EMPTY_TREE}
            value={subfolder}
            onChange={setSubfolder}
          />
        ) : (
          <p className="text-xs text-slate-500">escolha a pasta do lote primeiro</p>
        )}
        <p className="mt-1 text-xs text-slate-500">
          Cada anúncio cria a própria pasta aqui dentro, com o áudio gerado, o cortado
          ({"{nome}"}_CORTADO) e o vídeo sincronizado ({"{nome}"}_SINCRONIZADO).
        </p>
      </Field>

      {destProblem && <p className="text-xs text-red-400">{destProblem}</p>}

      <ScriptSplitter onSplit={addParts} />

      {cards.map((card, i) => {
        const name = card.name.trim();
        const { error, warning } = problems[i];
        const s = settingsOf(card);
        return (
          <div key={card.key} className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/40 p-4">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium text-slate-100">Anúncio {i + 1}</p>
              {cards.length > 1 && (
                <button
                  type="button"
                  onClick={() => removeCard(card.key)}
                  className="text-xs font-medium text-slate-500 hover:text-red-400"
                >
                  remover
                </button>
              )}
            </div>

            <div>
              <Field label="Nome do anúncio">
                <input
                  value={card.name}
                  onChange={(e) => updateCard(card.key, { name: e.target.value })}
                  placeholder="ex. AD14 Gancho A"
                  className={inputClass}
                />
              </Field>
              {name && !error && (
                <p className="mt-1 text-xs text-slate-500">
                  pasta: <span className="font-medium">{adFolderName(name)}</span> · arquivos:{" "}
                  <span className="font-medium">{adFileStem(name)}</span>
                </p>
              )}
              {error && <p className="mt-1 text-xs text-red-400">{error}</p>}
              {warning && <p className="mt-1 text-xs text-amber-400">{warning}</p>}
            </div>

            <Field label="Texto">
              <textarea
                value={card.text}
                onChange={(e) => updateCard(card.key, { text: e.target.value })}
                rows={5}
                className={inputClass}
              />
              <p className="mt-1 text-right text-xs text-slate-500">{card.text.length} caracteres</p>
            </Field>

            {i > 0 && (
              <label className="flex items-center gap-2 text-xs text-slate-400">
                <input
                  type="checkbox"
                  checked={card.inherit}
                  onChange={(e) =>
                    updateCard(card.key, { inherit: e.target.checked, settings: { ...firstSettings } })
                  }
                  className="accent-orange-600"
                />
                Mesma voz, idioma, entonação, velocidade e expert do anúncio 1
              </label>
            )}

            {card.inherit ? (
              <p className="text-xs text-slate-500">
                {voiceName(s.voiceId)} · {languageName(s.language)} ·{" "}
                {isInworldVoice(s.voiceId) ? "" : `${s.emotion} · `}
                {s.speed.toFixed(2)}x ·{" "}
                {s.expertFolder || "—"}
              </p>
            ) : (
              <SettingsFields
                value={card.settings}
                onChange={(patch) => updateSettings(card, patch)}
                catalog={catalog}
                showManageVoices={i === 0}
              />
            )}
          </div>
        );
      })}

      <button
        type="button"
        onClick={() => setCards((prev) => [...prev, newCard(firstSettings, true)])}
        className="w-full rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-300 transition hover:bg-slate-800"
      >
        + Adicionar anúncio
      </button>

      {submitError && <p className="text-xs text-red-400">{submitError}</p>}

      <button
        onClick={submit}
        disabled={!canSubmit || submitting}
        className="w-full rounded-lg bg-orange-600 px-3 py-2.5 text-sm font-medium text-white transition hover:bg-orange-500 disabled:opacity-50"
      >
        {submitting ? "Enviando..." : cards.length === 1 ? "Gerar 1 anúncio" : `Gerar os ${cards.length} anúncios`}
      </button>

      {missing.length > 0 && <p className="text-xs text-slate-500">Falta preencher: {missing.join(", ")}.</p>}
    </div>
  );
}

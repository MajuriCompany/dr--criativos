"use client";

import { useState } from "react";
import type { AudioTreeNode, UseCatalogResult } from "@/lib/useCatalog";
import type { TrackedAd } from "@/lib/jobs";
import { syncOutputKey, syncVideoName, type SyncBatchItem, type SyncBatchRequest } from "@/lib/syncBatch";
import AudioFilePicker from "./AudioFilePicker";
import { NO_VOICE } from "@/lib/voices";
import { Field, VoiceSelect, inputClass } from "./formParts";

const EMPTY_TREE: AudioTreeNode = { files: [], dirs: {} };

function sameItem(a: SyncBatchItem, b: SyncBatchItem): boolean {
  return a.ad_folder === b.ad_folder && a.audio_filename === b.audio_filename;
}

export default function SyncBatchForm({
  catalog,
  trackedAds,
  onSent,
}: {
  catalog: UseCatalogResult;
  trackedAds: TrackedAd[];
  onSent: () => void;
}) {
  const [adFolder, setAdFolder] = useState("");
  const [expertFolder, setExpertFolder] = useState("");
  const [cutVoiceId, setCutVoiceId] = useState("");
  // Kept across folder changes, so one send can mix audios from several folders.
  const [items, setItems] = useState<SyncBatchItem[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");

  function toggle(audioFilename: string) {
    const item = { ad_folder: adFolder, audio_filename: audioFilename };
    setItems((prev) => (prev.some((i) => sameItem(i, item)) ? prev.filter((i) => !sameItem(i, item)) : [...prev, item]));
  }

  // Audios already waiting or running in the queue: sending them again would
  // just render the same video twice.
  const inQueue = new Set(
    trackedAds
      .filter((ad) => ad.type === "sync" && (ad.status === "pending" || ad.status === "running"))
      .map((ad) => [ad.folder, ad.name].filter(Boolean).join("/").toLowerCase()),
  );

  const keyCounts = new Map<string, number>();
  for (const item of items) keyCounts.set(syncOutputKey(item), (keyCounts.get(syncOutputKey(item)) ?? 0) + 1);
  const hasCollision = [...keyCounts.values()].some((n) => n > 1);

  const missing: string[] = [];
  if (items.length === 0) missing.push("os áudios");
  if (!cutVoiceId) missing.push("a voz do corte");
  if (!expertFolder) missing.push("o expert");
  const canSubmit = missing.length === 0 && !hasCollision;

  async function submit() {
    setSubmitting(true);
    setSubmitError("");
    try {
      const body: SyncBatchRequest = {
        expert_folder: expertFolder,
        ...(cutVoiceId !== NO_VOICE ? { cut_voice_id: cutVoiceId } : {}),
        items,
      };
      const res = await fetch("/api/jobs/sync-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setSubmitError(data?.error ?? "Não foi possível enviar — nada foi para a fila, tente de novo.");
        return;
      }
      setItems([]);
      onSent();
    } catch {
      setSubmitError("Sem conexão com o painel — nada foi limpo, confira a fila antes de enviar de novo.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-3">
      <Field label="Pasta do anúncio">
        <select value={adFolder} onChange={(e) => setAdFolder(e.target.value)} className={inputClass}>
          <option value="">selecione...</option>
          {catalog.ads.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
      </Field>

      <Field label="Áudios a sincronizar">
        {adFolder ? (
          <AudioFilePicker
            tree={catalog.ad_tree[adFolder] ?? EMPTY_TREE}
            value=""
            onChange={toggle}
            isSelected={(path) => items.some((i) => sameItem(i, { ad_folder: adFolder, audio_filename: path }))}
          />
        ) : (
          <p className="text-xs text-slate-500">escolha a pasta do anúncio primeiro</p>
        )}
        <p className="mt-1 text-xs text-slate-500">
          Clique em quantos áudios quiser, inclusive de pastas diferentes. Cada um vira um vídeo{" "}
          {"{nome}"}_SINCRONIZADO.mp4 na mesma pasta do áudio. A
          fila não cria draft no CapCut.
        </p>
      </Field>

      {items.length > 0 && (
        <div className="rounded-xl border border-slate-800 bg-slate-950/40 p-3">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-semibold tracking-wide text-slate-400">
              {items.length === 1 ? "1 áudio selecionado" : `${items.length} áudios selecionados`}
            </p>
            <button
              type="button"
              onClick={() => setItems([])}
              className="text-xs font-medium text-slate-500 hover:text-red-400"
            >
              limpar
            </button>
          </div>
          <ul className="space-y-1">
            {items.map((item) => {
              const key = syncOutputKey(item);
              const collision = (keyCounts.get(key) ?? 0) > 1;
              const queued = inQueue.has(key);
              return (
                <li key={`${item.ad_folder}/${item.audio_filename}`} className="text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-slate-200" title={`${item.ad_folder}/${item.audio_filename}`}>
                      {item.ad_folder}/{item.audio_filename}
                    </span>
                    <button
                      type="button"
                      onClick={() => setItems((prev) => prev.filter((i) => !sameItem(i, item)))}
                      className="shrink-0 font-medium text-slate-500 hover:text-red-400"
                    >
                      remover
                    </button>
                  </div>
                  {collision && (
                    <p className="text-red-400">
                      Outro áudio selecionado geraria o mesmo vídeo &quot;{syncVideoName(item.audio_filename)}&quot; — remova um dos dois.
                    </p>
                  )}
                  {!collision && queued && <p className="text-amber-400">Esse áudio já está na fila.</p>}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <Field label="Voz do áudio (define o corte)">
        <VoiceSelect
          voices={catalog.voices}
          value={cutVoiceId}
          onChange={setCutVoiceId}
          noVoiceLabel="Não refazer o corte (usa o que já existe)"
        />
        <p className="mt-1 text-xs text-slate-500">
          {cutVoiceId === NO_VOICE
            ? "Usa o corte atual de cada áudio. Se algum ainda não foi cortado, corta no ajuste padrão."
            : "Refaz o corte a partir do áudio original, com o ajuste dessa voz, e substitui o _CORTADO e o _SINCRONIZADO que já existirem. Vale para todos os áudios selecionados."}
        </p>
      </Field>

      <Field label="Expert / avatar">
        <select value={expertFolder} onChange={(e) => setExpertFolder(e.target.value)} className={inputClass}>
          <option value="">selecione...</option>
          {catalog.experts.map((ex) => (
            <option key={ex} value={ex}>
              {ex}
            </option>
          ))}
        </select>
      </Field>

      {submitError && <p className="text-xs text-red-400">{submitError}</p>}

      <button
        onClick={submit}
        disabled={!canSubmit || submitting}
        className="w-full rounded-lg bg-orange-600 px-3 py-2.5 text-sm font-medium text-white transition hover:bg-orange-500 disabled:opacity-50"
      >
        {submitting
          ? "Enviando..."
          : items.length <= 1
            ? "Sincronizar 1 áudio"
            : `Sincronizar os ${items.length} áudios`}
      </button>

      {missing.length > 0 && <p className="text-xs text-slate-500">Falta escolher: {missing.join(", ")}.</p>}
    </div>
  );
}

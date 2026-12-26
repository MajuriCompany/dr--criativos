"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useCatalog } from "@/lib/useCatalog";
import { useJobStatus } from "@/lib/useJobStatus";
import { useTrackedAds } from "@/lib/useTrackedAds";
import type { JobType } from "@/lib/jobs";
import JobStatusPanel from "./JobStatusPanel";
import AudioFilePicker from "./AudioFilePicker";
import ManageVoices from "./ManageVoices";
import PipelineBatchForm from "./PipelineBatchForm";
import BatchQueuePanel from "./BatchQueuePanel";
import SyncBatchForm from "./SyncBatchForm";
import { AdFolderField, EMOTIONS, Field, LANGUAGES, VoiceSelect, inputClass } from "./formParts";
import { NO_VOICE, isInworldVoice, maxSpeed } from "@/lib/voices";

const TABS: { id: JobType; label: string }[] = [
  { id: "tts", label: "Gerar Áudio" },
  { id: "cut_silence", label: "Cortar Silêncio" },
  { id: "sync", label: "Sincronizar" },
  { id: "pipeline", label: "Fluxo Completo" },
];

export default function Dashboard() {
  const router = useRouter();
  const catalog = useCatalog();
  const [tab, setTab] = useState<JobType>("tts");
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useJobStatus(jobId);
  const tracked = useTrackedAds();

  const [adFolder, setAdFolder] = useState("");
  const [newAdFolder, setNewAdFolder] = useState(false);
  const [expertFolder, setExpertFolder] = useState("");
  const [audioFilename, setAudioFilename] = useState("");
  const [ttsFilename, setTtsFilename] = useState("");
  const [text, setText] = useState("");
  const [voiceId, setVoiceId] = useState("");
  const [speed, setSpeed] = useState(1.0);
  const [emotion, setEmotion] = useState("fluent");
  const [language, setLanguage] = useState("auto");
  const [generateCapcutDraft, setGenerateCapcutDraft] = useState(true);
  const [capcutMode, setCapcutMode] = useState<"new" | "append">("new");
  const [capcutAppendTo, setCapcutAppendTo] = useState("");
  const [cutVoiceId, setCutVoiceId] = useState("");
  const [cutAlsoSync, setCutAlsoSync] = useState(false);
  const [syncSource, setSyncSource] = useState<"audio" | "capcut">("audio");
  const [syncCapcutDraft, setSyncCapcutDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const effectiveAdFolder = newAdFolder ? adFolder.trim() : adFolder;
  const audioTreeInFolder = catalog.ad_tree[effectiveAdFolder] ?? { files: [], dirs: {} };

  // An ad that just finished is a new folder on disk: re-read what the worker
  // last reported, so the batch form's "pasta já existe" warning sees it.
  const finishedAds = tracked.ads.filter((ad) => ad.status === "done" || ad.status === "error").length;
  const { reload: reloadCatalog } = catalog;
  useEffect(() => {
    if (finishedAds > 0) reloadCatalog();
  }, [finishedAds, reloadCatalog]);

  async function submit(tabType: JobType) {
    setSubmitting(true);
    try {
      // "Cortar Silêncio" tab submits as "cut_and_sync" (not the plain
      // "cut_silence" job) when the user opted in to also sync right
      // after cutting — same underlying two steps as the batch "pipeline" job,
      // just skipping the TTS step since the audio already exists.
      // "Sincronizar" tab submits as "sync_from_capcut" instead of "sync"
      // when syncing straight onto audio already cut inside an existing
      // CapCut project, rather than an audio file tracked by the panel.
      const syncFromCapcut = tabType === "sync" && syncSource === "capcut";
      const type: JobType = tabType === "cut_silence" && cutAlsoSync
        ? "cut_and_sync"
        : syncFromCapcut
          ? "sync_from_capcut"
          : tabType;
      const combinedCutSync = type === "cut_and_sync";

      const params: Record<string, unknown> = {};
      if (syncFromCapcut) {
        params.capcut_draft_name = syncCapcutDraft;
        params.expert_folder = expertFolder;
      } else {
        params.ad_folder = effectiveAdFolder;
        if (type === "cut_silence" || type === "sync" || combinedCutSync) {
          params.audio_filename = audioFilename;
        }
        if ((type === "cut_silence" || combinedCutSync) && cutVoiceId !== NO_VOICE) {
          params.cut_voice_id = cutVoiceId;
        }
        if (type === "tts") {
          params.tts = { text, voice_id: voiceId, speed, emotion: isInworldVoice(voiceId) ? "" : emotion, language_boost: language, filename: ttsFilename.trim() };
        }
        if (type === "sync" || combinedCutSync) {
          params.expert_folder = expertFolder;
        }
        if (combinedCutSync) {
          params.generate_capcut_draft = generateCapcutDraft;
          if (generateCapcutDraft && capcutMode === "append") {
            params.capcut_append_to = capcutAppendTo;
          }
        }
      }

      const res = await fetch("/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, params }),
      });
      const created = await res.json();
      setJobId(created.id);
    } finally {
      setSubmitting(false);
    }
  }

  async function logout() {
    await fetch("/api/logout", { method: "POST" });
    router.push("/login");
  }

  const syncFromCapcutMode = tab === "sync" && syncSource === "capcut";
  // "Áudio do painel" syncs go through the queue form (SyncBatchForm), which
  // has its own fields and button.
  const syncBatchMode = tab === "sync" && syncSource === "audio";
  const needsTts = tab === "tts";
  const needsExpert = syncFromCapcutMode || (tab === "cut_silence" && cutAlsoSync);
  const needsAudioFilename = tab === "cut_silence";
  const showsCapcutOptions = tab === "cut_silence" && cutAlsoSync;
  const canSubmit = syncFromCapcutMode
    ? !!syncCapcutDraft && !!expertFolder
    : !!effectiveAdFolder &&
      (!needsTts || (text.trim() && voiceId && ttsFilename.trim())) &&
      (!needsExpert || expertFolder) &&
      (!needsAudioFilename || (audioFilename && cutVoiceId)) &&
      (tab !== "tts" || true) &&
      (!showsCapcutOptions || !generateCapcutDraft || capcutMode !== "append" || capcutAppendTo);

  return (
    <div className="mx-auto max-w-2xl px-4 py-10">
      <div className="mb-6 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-orange-600 text-white">
            <svg viewBox="0 0 24 24" fill="none" className="h-5 w-5">
              <path d="M4 7h16M4 12h10M4 17h13" stroke="currentColor" strokeWidth={2} strokeLinecap="round" />
            </svg>
          </div>
          <h1 className="text-lg font-semibold text-slate-100">
            Painel de Corte e Sincronização
          </h1>
        </div>
        <div className="flex items-center gap-4">
          <button
            onClick={() => catalog.refresh()}
            disabled={catalog.refreshing}
            className="text-xs font-medium text-orange-400 hover:text-orange-300 disabled:opacity-50"
          >
            {catalog.refreshing ? "atualizando..." : "atualizar catálogo"}
          </button>
          <button onClick={logout} className="text-xs font-medium text-slate-500 hover:text-slate-200">
            sair
          </button>
        </div>
      </div>

      {catalog.updated_at === null && (
        <p className="mb-4 rounded-lg border border-amber-800 bg-amber-950/40 p-3 text-xs text-amber-400">
          Catálogo ainda não recebido do worker local — confirme que o worker está rodando
          (start_worker.bat) e aguarde ele reportar as pastas/vozes.
        </p>
      )}

      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
        <div className="mb-5 flex gap-1 rounded-xl bg-slate-950/60 p-1">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => {
                setTab(t.id);
                setJobId(null);
              }}
              className={`flex-1 rounded-lg px-3 py-2 text-sm transition ${
                tab === t.id
                  ? "bg-orange-600 font-medium text-white shadow-sm"
                  : "text-slate-400 hover:text-slate-100"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

      <div className={tab === "pipeline" ? "" : "hidden"}>
        <PipelineBatchForm catalog={catalog} trackedAds={tracked.ads} onSent={tracked.refresh} />
      </div>

      {tab !== "pipeline" && (
      <div className="space-y-3">
        {tab === "sync" && (
          <div className="flex gap-3 text-xs text-slate-400">
            <label className="flex items-center gap-1">
              <input
                type="radio"
                name="syncSource"
                checked={syncSource === "audio"}
                onChange={() => setSyncSource("audio")}
                className="accent-orange-600"
              />
              Áudio do painel
            </label>
            <label className="flex items-center gap-1">
              <input
                type="radio"
                name="syncSource"
                checked={syncSource === "capcut"}
                onChange={() => setSyncSource("capcut")}
                className="accent-orange-600"
              />
              Projeto do CapCut (áudio já cortado lá)
            </label>
          </div>
        )}

        {syncFromCapcutMode && (
          <Field label="Projeto do CapCut">
            <select
              value={syncCapcutDraft}
              onChange={(e) => setSyncCapcutDraft(e.target.value)}
              className={inputClass}
            >
              <option value="">selecione...</option>
              {catalog.capcut_drafts.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-slate-500">
              Lê o áudio JÁ CORTADO nesse projeto (pode ser vários arquivos concatenados) e
              adiciona a sincronia de vídeo direto nele — não mexe no áudio, não gera .mp4
              separado. Exporte o vídeo final pelo próprio CapCut depois.
            </p>
          </Field>
        )}

        {syncBatchMode && <SyncBatchForm catalog={catalog} trackedAds={tracked.ads} onSent={tracked.refresh} />}

        {!syncFromCapcutMode && !syncBatchMode && (
          <AdFolderField
            ads={catalog.ads}
            value={adFolder}
            onChange={setAdFolder}
            isNew={newAdFolder}
            onToggleNew={() => setNewAdFolder((v) => !v)}
          />
        )}

        {needsAudioFilename && (
          <Field label="Arquivo de áudio a cortar">
            {effectiveAdFolder ? (
              <AudioFilePicker
                tree={audioTreeInFolder}
                value={audioFilename}
                onChange={setAudioFilename}
              />
            ) : (
              <p className="text-xs text-slate-500">escolha a pasta do anúncio primeiro</p>
            )}
          </Field>
        )}

        {tab === "cut_silence" && (
          <Field label="Voz do áudio (define o corte)">
            <VoiceSelect
              voices={catalog.voices}
              value={cutVoiceId}
              onChange={setCutVoiceId}
              noVoiceLabel="Outra voz (corte padrão)"
            />
            {cutVoiceId !== NO_VOICE && (
              <p className="mt-1 text-xs text-slate-500">
                Corta o áudio original com o ajuste dessa voz e salva como {"{nome}"}_CORTADO.mp3 ao lado
                dele, substituindo o corte anterior.
              </p>
            )}
          </Field>
        )}

        {tab === "cut_silence" && (
          <label className="flex items-center gap-2 text-xs text-slate-400">
            <input
              type="checkbox"
              checked={cutAlsoSync}
              onChange={(e) => setCutAlsoSync(e.target.checked)}
              className="accent-orange-600"
            />
            Também sincronizar com um expert/avatar logo em seguida
          </label>
        )}

        {needsTts && (
          <>
            <Field label="Nome do arquivo de áudio a gerar">
              <input
                value={ttsFilename}
                onChange={(e) => setTtsFilename(e.target.value)}
                placeholder="ex. roteiro_v1"
                className={inputClass}
              />
            </Field>
            <Field label="Texto">
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={5}
                className={inputClass}
              />
              <p className="mt-1 text-right text-xs text-slate-500">{text.length} caracteres</p>
            </Field>
            <Field label="Voz">
              <VoiceSelect
                voices={catalog.voices}
                value={voiceId}
                onChange={(id) => {
                  setVoiceId(id);
                  setSpeed((s) => Math.min(s, maxSpeed(id)));
                }}
              />
            </Field>
            <ManageVoices voices={catalog.voices} onAdded={() => catalog.refresh()} />
            <Field label="Idioma do texto">
              <select value={language} onChange={(e) => setLanguage(e.target.value)} className={inputClass}>
                {LANGUAGES.map((l) => (
                  <option key={l.value} value={l.value}>
                    {l.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-slate-500">
                Ajuda a voz a não confundir o idioma (ex. achar que espanhol é português) —
                deixe em Automático se não estiver tendo esse problema.
              </p>
            </Field>
            <div className="flex gap-3">
              <Field label={`Velocidade (${speed.toFixed(2)}x)`}>
                <input
                  type="range"
                  min={0.5}
                  max={maxSpeed(voiceId)}
                  step={0.05}
                  value={speed}
                  onChange={(e) => setSpeed(parseFloat(e.target.value))}
                  className="w-full"
                />
              </Field>
              {!isInworldVoice(voiceId) && (
                <Field label="Entonação">
                  <select value={emotion} onChange={(e) => setEmotion(e.target.value)} className={inputClass}>
                    {EMOTIONS.map((e) => (
                      <option key={e} value={e}>
                        {e}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
            </div>
          </>
        )}

        {needsExpert && (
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
        )}

        {showsCapcutOptions && (
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-xs text-slate-400">
              <input
                type="checkbox"
                checked={generateCapcutDraft}
                onChange={(e) => setGenerateCapcutDraft(e.target.checked)}
                className="accent-orange-600"
              />
              Criar também o draft no CapCut (áudio cortado + sincronia como clipes editáveis)
            </label>

            {generateCapcutDraft && (
              <div className="ml-5 space-y-2">
                <div className="flex gap-3 text-xs text-slate-400">
                  <label className="flex items-center gap-1">
                    <input
                      type="radio"
                      name="capcutMode"
                      checked={capcutMode === "new"}
                      onChange={() => setCapcutMode("new")}
                      className="accent-orange-600"
                    />
                    Criar do zero
                  </label>
                  <label className="flex items-center gap-1">
                    <input
                      type="radio"
                      name="capcutMode"
                      checked={capcutMode === "append"}
                      onChange={() => setCapcutMode("append")}
                      className="accent-orange-600"
                    />
                    Adicionar em projeto existente
                  </label>
                </div>
                {capcutMode === "append" && (
                  <Field label="Draft do CapCut a continuar">
                    <select
                      value={capcutAppendTo}
                      onChange={(e) => setCapcutAppendTo(e.target.value)}
                      className={inputClass}
                    >
                      <option value="">selecione...</option>
                      {catalog.capcut_drafts.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </select>
                    <p className="mt-1 text-xs text-slate-500">
                      Adiciona esse novo trecho DEPOIS do que já existe nesse draft — não
                      sobrescreve, não recria.
                    </p>
                  </Field>
                )}
              </div>
            )}
          </div>
        )}

        {!syncBatchMode && (
          <button
            onClick={() => submit(tab)}
            disabled={!canSubmit || submitting}
            className="w-full rounded-lg bg-orange-600 px-3 py-2.5 text-sm font-medium text-white transition hover:bg-orange-500 disabled:opacity-50"
          >
            {submitting ? "Enviando..." : "Executar"}
          </button>
        )}
      </div>
      )}
      </div>

      <JobStatusPanel job={job} />
      {(tab === "pipeline" || tab === "sync") && <BatchQueuePanel ads={tracked.ads} onChanged={tracked.refresh} />}
    </div>
  );
}

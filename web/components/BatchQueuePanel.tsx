"use client";

import { useState } from "react";
import type { TrackedAd } from "@/lib/jobs";
import { STATUS_BG, STATUS_BORDER, STATUS_COLOR } from "./JobStatusPanel";

const PIPELINE_STEP_LABEL: Record<string, string> = {
  tts: "Etapa 1 de 3: gerar áudio",
  cut_silence: "Etapa 2 de 3: cortar silêncio",
  sync: "Etapa 3 de 3: sincronizar",
};

// A queued sync only cuts when the audio was never cut, so no "1 de 2" here.
const SYNC_STEP_LABEL: Record<string, string> = {
  cut_silence: "Cortando o silêncio",
  sync: "Sincronizando",
};

function stepLabel(ad: TrackedAd, step: string): string {
  const labels = ad.type === "sync" ? SYNC_STEP_LABEL : PIPELINE_STEP_LABEL;
  return labels[step] ?? step;
}

const GENERIC_ERROR_PREFIX = "Erro inesperado";

const STATUS_RANK: Record<TrackedAd["status"], number> = { running: 0, pending: 1, error: 2, done: 3 };

function statusText(ad: TrackedAd): string {
  if (ad.status === "done") return "Pronto";
  if (ad.status === "error") {
    return `Falhou — ${stepLabel(ad, ad.error?.step ?? "")}`;
  }
  if (ad.status === "pending") {
    return ad.position ? `Na fila — posição ${ad.position}` : "Iniciando...";
  }
  if (!ad.progress) return "Iniciando...";
  return `${stepLabel(ad, ad.progress.step)} — ${ad.progress.message}`;
}

// The worker only has friendly text for a few known errors. For everything
// else, the traceback's last line is the closest thing to the actual reason.
function failureReason(ad: TrackedAd): string {
  const message = ad.error?.message ?? "";
  if (!message.startsWith(GENERIC_ERROR_PREFIX)) return message;
  return ad.error?.detail.trim().split("\n").pop() || message;
}

function AdRow({ ad, onRetried }: { ad: TrackedAd; onRetried: () => void }) {
  const [showDetail, setShowDetail] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");

  async function retry() {
    setRetrying(true);
    setRetryError("");
    try {
      const res = await fetch(`/api/jobs/${ad.id}/retry`, { method: "POST" });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setRetryError(data?.error ?? "Não foi possível colocar de volta na fila.");
      }
      onRetried();
    } catch {
      setRetryError("Sem conexão com o painel — tente de novo.");
    } finally {
      setRetrying(false);
    }
  }

  const video = ad.artifacts.find((a) => a.endsWith("_SINCRONIZADO.mp4"));

  return (
    <li className={`rounded-lg border ${STATUS_BORDER[ad.status]} ${STATUS_BG[ad.status]} p-3`}>
      <p className="font-medium text-slate-100">
        {ad.name}
        {ad.type === "sync" && <span className="ml-2 text-xs font-normal text-slate-500">sincronizar</span>}
      </p>
      <p className={`text-xs ${STATUS_COLOR[ad.status]}`}>{statusText(ad)}</p>

      {ad.status === "done" && (
        <p className="mt-1 break-all font-mono text-xs text-slate-300">{video ?? ad.folder}</p>
      )}

      {ad.status === "error" && (
        <div className="mt-1">
          <p className="break-words text-xs text-red-400">{failureReason(ad)}</p>
          <div className="mt-2 flex items-center gap-3">
            <button
              onClick={retry}
              disabled={retrying}
              className="rounded-lg bg-orange-600 px-3 py-1 text-xs font-medium text-white transition hover:bg-orange-500 disabled:opacity-50"
            >
              {retrying ? "Enviando..." : "Tentar de novo"}
            </button>
            <button onClick={() => setShowDetail((v) => !v)} className="text-xs text-slate-500 underline">
              {showDetail ? "ocultar detalhes técnicos" : "ver detalhes técnicos"}
            </button>
          </div>
          {retryError && <p className="mt-1 text-xs text-red-400">{retryError}</p>}
          {showDetail && (
            <pre className="mt-1 max-h-48 overflow-auto rounded-lg bg-slate-950 p-2 text-xs text-slate-400">
              {ad.error?.detail}
            </pre>
          )}
        </div>
      )}
    </li>
  );
}

export default function BatchQueuePanel({ ads, onChanged }: { ads: TrackedAd[]; onChanged: () => void }) {
  if (ads.length === 0) return null;

  // Finished ads newest first; the tracked list itself is oldest first.
  const sorted = ads
    .map((ad, index) => ({ ad, index }))
    .sort((a, b) => {
      const rank = STATUS_RANK[a.ad.status] - STATUS_RANK[b.ad.status];
      if (rank !== 0) return rank;
      if (a.ad.status === "pending") return (a.ad.position ?? 0) - (b.ad.position ?? 0);
      return b.index - a.index;
    })
    .map(({ ad }) => ad);

  return (
    <div className="mt-4 rounded-2xl border border-slate-800 bg-slate-900 p-4 text-sm">
      <p className="mb-3 text-xs font-semibold tracking-wide text-slate-400">Fila</p>
      <ul className="space-y-2">
        {sorted.map((ad) => (
          <AdRow key={ad.id} ad={ad} onRetried={onChanged} />
        ))}
      </ul>
    </div>
  );
}

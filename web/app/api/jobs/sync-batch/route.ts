import { NextRequest, NextResponse } from "next/server";
import { createTrackedBatch, JobParams } from "@/lib/jobs";
import { requireSession } from "@/lib/auth";
import { audioStem, syncItemProblem, syncOutputKey, syncVideoName, SyncBatchRequest } from "@/lib/syncBatch";

function badRequest(error: string) {
  return NextResponse.json({ error }, { status: 400 });
}

export async function POST(req: NextRequest) {
  const unauthorized = await requireSession();
  if (unauthorized) return unauthorized;

  const { expert_folder, cut_voice_id, items } = (await req.json()) as SyncBatchRequest;
  const expertFolder = (expert_folder ?? "").trim();
  if (!expertFolder) return badRequest("escolha o expert / avatar");
  if (!Array.isArray(items) || items.length === 0) return badRequest("nenhum áudio selecionado");

  const seen = new Set<string>();
  const paramsList: JobParams[] = [];
  for (const raw of items) {
    const item = { ad_folder: (raw.ad_folder ?? "").trim(), audio_filename: (raw.audio_filename ?? "").trim() };
    const problem = syncItemProblem(item);
    if (problem) return badRequest(`Áudio "${item.audio_filename || "?"}": ${problem}.`);
    const key = syncOutputKey(item);
    if (seen.has(key)) {
      return badRequest(`Dois áudios do lote gerariam o mesmo vídeo "${syncVideoName(item.audio_filename)}".`);
    }
    seen.add(key);

    paramsList.push({
      ad_folder: item.ad_folder,
      audio_filename: item.audio_filename,
      expert_folder: expertFolder,
      ad_name: audioStem(item.audio_filename),
      batch: true,
      ...(cut_voice_id ? { cut_voice_id } : {}),
    });
  }

  await createTrackedBatch("sync", paramsList);
  return NextResponse.json({ ok: true, count: paramsList.length });
}

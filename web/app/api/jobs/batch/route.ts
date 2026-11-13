import { NextRequest, NextResponse } from "next/server";
import { createTrackedBatch, listTrackedAds, JobParams } from "@/lib/jobs";
import { requireSession } from "@/lib/auth";
import { adFileStem, adFolderKey, adFolderName, adNameProblem, destinationProblem } from "@/lib/adNames";

export interface BatchAd {
  name: string;
  text: string;
  voice_id: string;
  speed: number;
  emotion: string;
  language_boost: string;
  expert_folder: string;
}

export interface BatchRequest {
  ad_folder: string;
  subfolder: string;
  ads: BatchAd[];
}

function badRequest(error: string) {
  return NextResponse.json({ error }, { status: 400 });
}

export async function POST(req: NextRequest) {
  const unauthorized = await requireSession();
  if (unauthorized) return unauthorized;

  const { ad_folder, subfolder, ads } = (await req.json()) as BatchRequest;
  const adFolder = (ad_folder ?? "").trim();
  const parent = (subfolder ?? "").trim().replace(/^\/+|\/+$/g, "");

  if (!adFolder) return badRequest("escolha a pasta do lote");
  const destProblem = destinationProblem(`${adFolder}/${parent}`);
  if (destProblem) return badRequest(destProblem);
  if (!Array.isArray(ads) || ads.length === 0) return badRequest("nenhum anúncio no lote");

  const seen = new Set<string>();
  const paramsList: JobParams[] = [];
  for (const ad of ads) {
    const name = (ad.name ?? "").trim();
    const label = name ? `"${name}"` : "sem nome";
    const nameProblem = adNameProblem(name);
    if (nameProblem) return badRequest(`Anúncio ${label}: ${nameProblem}`);
    if (seen.has(adFolderKey(name))) return badRequest(`Dois anúncios do lote usam a pasta "${adFolderName(name)}".`);
    seen.add(adFolderKey(name));
    if (!ad.text?.trim() || !ad.voice_id || !ad.expert_folder) {
      return badRequest(`Anúncio ${label}: falta texto, voz ou expert.`);
    }

    paramsList.push({
      ad_folder: adFolder,
      subfolder: [parent, adFolderName(name)].filter(Boolean).join("/"),
      ad_name: name,
      expert_folder: ad.expert_folder,
      generate_capcut_draft: false,
      tts: {
        text: ad.text,
        voice_id: ad.voice_id,
        speed: ad.speed,
        emotion: ad.emotion,
        language_boost: ad.language_boost,
        filename: adFileStem(name),
      },
    });
  }

  await createTrackedBatch("pipeline", paramsList);
  return NextResponse.json({ ok: true, count: paramsList.length });
}

export async function GET() {
  const unauthorized = await requireSession();
  if (unauthorized) return unauthorized;

  return NextResponse.json(await listTrackedAds());
}

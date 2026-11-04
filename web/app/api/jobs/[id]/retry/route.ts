import { NextResponse } from "next/server";
import { retryPipelineJob } from "@/lib/jobs";
import { requireSession } from "@/lib/auth";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const unauthorized = await requireSession();
  if (unauthorized) return unauthorized;

  const { id } = await params;
  const result = await retryPipelineJob(id);
  if (result === "not_found") {
    return NextResponse.json({ error: "job não encontrado" }, { status: 404 });
  }
  if (result === "not_failed") {
    return NextResponse.json({ error: "esse anúncio já voltou para a fila" }, { status: 409 });
  }
  return NextResponse.json({ ok: true });
}

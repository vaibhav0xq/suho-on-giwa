import { NextResponse } from "next/server";
import { readActivityIndexStats } from "../../../../lib/activity-index";
import { syncGuardedSendsByBlockCursor } from "../../../../lib/guarded-send-sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function parseBlockSpan(value: string | null) {
  if (!value) return undefined;
  const parsed = /^\d+$/.test(value) ? BigInt(value) : 0n;
  if (parsed <= 0n || parsed > 20_000n) throw new RangeError("Block span must be between 1 and 20000.");
  return parsed;
}

export async function POST(request: Request) {
  try {
    const url = new URL(request.url);
    const before = await readActivityIndexStats();
    const result = await syncGuardedSendsByBlockCursor(before.guardedSendLastSyncedBlock, parseBlockSpan(url.searchParams.get("blockSpan")));
    const after = await readActivityIndexStats();

    return NextResponse.json({
      sync: {
        fromBlock: result.fromBlock.toString(),
        toBlock: result.toBlock.toString(),
        latestBlock: result.latestBlock.toString(),
        eventCount: result.eventCount,
        advanced: result.advanced
      },
      stats: after
    });
  } catch (error) {
    if (error instanceof RangeError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error("Activity sync failed", error);
    return NextResponse.json({ error: "Could not read guarded sends from GIWA." }, { status: 502 });
  }
}

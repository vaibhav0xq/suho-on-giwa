import { createPublicClient, http } from "viem";
import deployments from "../deployments.json";
import { contracts, guardedSendAbi } from "./app-contracts";
import { upsertGuardedSends } from "./activity-index";
import { GIWA_RPC_URL, GIWA_SEPOLIA } from "./giwa";

// GIWA limits requests per second, so contract reads share one multicall and refused requests wait longer.
const client = createPublicClient({
  chain: GIWA_SEPOLIA,
  transport: http(GIWA_RPC_URL, { retryCount: 5, retryDelay: 300 }),
  batch: { multicall: { batchSize: 8_192 } }
});
const guardedDeploymentBlock = BigInt(deployments.contracts.GuardedSend.blockNumber);
const DEFAULT_SYNC_BLOCK_SPAN = 4_000n;
/** GIWA Sepolia rejects eth_getLogs over more than 10,000 blocks. */
const MAX_EVENT_BLOCK_SPAN = 10_000n;
const GIWA_BLOCK_SECONDS = 1n;
const EVENT_SEARCH_MARGIN = 60n;
const READ_BATCH_SIZE = 200;
const LOG_BATCH_SIZE = 3;
const recallWindow = BigInt(deployments.contracts.GuardedSend.recallWindow);

type PendingTuple = readonly [`0x${string}`, `0x${string}`, bigint, bigint, boolean, boolean];

type PendingObject = {
  sender: `0x${string}`;
  recipient: `0x${string}`;
  amount: bigint;
  releaseAt: bigint;
  claimed: boolean;
  cancelled: boolean;
};

type SentEventRow = {
  id: bigint;
  sender: `0x${string}`;
  recipient: `0x${string}`;
  amount: bigint;
  releaseAt: bigint;
  transactionHash: `0x${string}`;
};

function isPendingTuple(value: PendingTuple | PendingObject): value is PendingTuple {
  return Array.isArray(value);
}

function normalizePending(raw: PendingTuple | PendingObject) {
  return isPendingTuple(raw)
    ? {
        sender: raw[0],
        recipient: raw[1],
        amount: raw[2],
        releaseAt: raw[3],
        claimed: raw[4],
        cancelled: raw[5]
      }
    : raw;
}

function serializePending(id: bigint, row: PendingObject, transactionHash?: `0x${string}`) {
  return {
    id: id.toString(),
    sender: row.sender,
    recipient: row.recipient,
    amount: row.amount.toString(),
    releaseAt: row.releaseAt.toString(),
    claimed: row.claimed,
    cancelled: row.cancelled,
    transactionHash,
    status: row.cancelled ? "cancelled" as const : row.claimed ? "claimed" as const : "active" as const
  };
}

async function readSend(id: bigint) {
  const row = (await client.readContract({
    address: contracts.guardedSend,
    abi: guardedSendAbi,
    functionName: "sendAt",
    args: [id]
  })) as PendingTuple | PendingObject;
  return normalizePending(row);
}

async function readFromSentEvent(eventRow: SentEventRow) {
  const liveRow = await readSend(eventRow.id);
  // The contract zeroes the amount once a send is claimed or cancelled, so the event amount is the real one.
  return serializePending(eventRow.id, { ...liveRow, amount: eventRow.amount }, eventRow.transactionHash);
}

async function mapInBatches<T, R>(items: readonly T[], size: number, run: (item: T) => Promise<R>) {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += size) {
    results.push(...await Promise.all(items.slice(start, start + size).map(run)));
  }
  return results;
}

/** Closed sends never change, so a warm server keeps them instead of reading them again. */
const closedSends = new Map<bigint, PendingObject>();
const sentEvents = new Map<bigint, Pick<SentEventRow, "amount" | "transactionHash">>();

async function readSendCached(id: bigint) {
  const known = closedSends.get(id);
  if (known) return known;
  const row = await readSend(id);
  if (row.claimed || row.cancelled) closedSends.set(id, row);
  return row;
}

/** GIWA makes one block per second and releaseAt is send time plus recall window, so the send block is known. */
function sentBlock(row: PendingObject, latest: { number: bigint; timestamp: bigint }) {
  const block = latest.number - (latest.timestamp - (row.releaseAt - recallWindow)) / GIWA_BLOCK_SECONDS;
  if (block < guardedDeploymentBlock) return guardedDeploymentBlock;
  return block > latest.number ? latest.number : block;
}

/** Loads Sent events for these sends. Sends made close together share one log request. */
async function loadSentEvents(sends: { id: bigint; row: PendingObject }[]) {
  const missing = sends.filter(({ id }) => !sentEvents.has(id));
  if (missing.length === 0) return;

  const latest = await client.getBlock();
  const located = missing
    .map(({ id, row }) => ({ id, block: sentBlock(row, latest) }))
    .sort((a, b) => Number(a.block - b.block));

  const groups: { ids: bigint[]; first: bigint; last: bigint }[] = [];
  for (const { id, block } of located) {
    const group = groups.at(-1);
    if (group && block - group.first + EVENT_SEARCH_MARGIN * 2n < MAX_EVENT_BLOCK_SPAN) {
      group.ids.push(id);
      group.last = block;
    } else {
      groups.push({ ids: [id], first: block, last: block });
    }
  }

  await mapInBatches(groups, LOG_BATCH_SIZE, async ({ ids, first, last }) => {
    const logs = await client.getContractEvents({
      address: contracts.guardedSend,
      abi: guardedSendAbi,
      eventName: "Sent",
      args: { id: ids },
      fromBlock: first > EVENT_SEARCH_MARGIN ? first - EVENT_SEARCH_MARGIN : 0n,
      toBlock: last + EVENT_SEARCH_MARGIN > latest.number ? latest.number : last + EVENT_SEARCH_MARGIN
    });
    for (const log of logs) {
      if (typeof log.args.id !== "bigint" || typeof log.args.amount !== "bigint") continue;
      sentEvents.set(log.args.id, { amount: log.args.amount, transactionHash: log.transactionHash });
    }
  });
}

async function syncLogs(args: {
  fromBlock: bigint;
  toBlock: bigint;
}) {
  const latestBlock = args.toBlock;
  const logs = [];
  let fromBlock = args.fromBlock;

  while (fromBlock <= latestBlock) {
    const toBlock = fromBlock + MAX_EVENT_BLOCK_SPAN - 1n > latestBlock
      ? latestBlock
      : fromBlock + MAX_EVENT_BLOCK_SPAN - 1n;
    const chunk = await client.getContractEvents({
      address: contracts.guardedSend,
      abi: guardedSendAbi,
      eventName: "Sent",
      fromBlock,
      toBlock
    });
    logs.push(...chunk);
    fromBlock = toBlock + 1n;
  }

  const eventRows = logs
    .map((log) => ({ ...log.args, transactionHash: log.transactionHash }))
    .filter((logArgs): logArgs is SentEventRow => typeof logArgs.id === "bigint" && Boolean(logArgs.sender && logArgs.recipient && logArgs.transactionHash) && typeof logArgs.amount === "bigint" && typeof logArgs.releaseAt === "bigint");

  const rows = await Promise.all(eventRows.map((row) => readFromSentEvent(row)));
  return { rows, eventCount: rows.length };
}

/** Reads current sends from contract state, so it does not depend on how far back the RPC can search. */
export async function readGuardedSendsFromChain(address: `0x${string}`, role: "sender" | "recipient") {
  let ids: readonly bigint[];
  if (role === "sender") {
    ids = await client.readContract({ address: contracts.guardedSend, abi: guardedSendAbi, functionName: "pendingOf", args: [address] });
  } else {
    const count = await client.readContract({ address: contracts.guardedSend, abi: guardedSendAbi, functionName: "sendCount" });
    ids = Array.from({ length: Number(count) }, (_, index) => BigInt(index));
  }

  const sends = await mapInBatches(ids, READ_BATCH_SIZE, async (id) => ({ id, row: await readSendCached(id) }));
  const matching = sends.filter(({ row }) => row[role].toLowerCase() === address.toLowerCase());
  if (matching.length === 0) return [];

  try {
    await loadSentEvents(matching);
  } catch (error) {
    console.error("Sent event read failed", error);
  }
  return matching.map(({ id, row }) => {
    const event = sentEvents.get(id);
    return serializePending(id, { ...row, amount: event?.amount ?? row.amount }, event?.transactionHash);
  });
}

export async function syncGuardedSendsForAddress(address: `0x${string}`, role: "sender" | "recipient") {
  const rows = await readGuardedSendsFromChain(address, role);
  try {
    await upsertGuardedSends(rows);
  } catch {
    // Hosted serverless runtimes may not provide writable project storage. The rows are already complete.
  }
  return rows;
}

export async function syncGuardedSendsByBlockCursor(lastSyncedBlock?: string | undefined, blockSpan = DEFAULT_SYNC_BLOCK_SPAN) {
  const latestBlock = await client.getBlockNumber();
  const previousBlock = lastSyncedBlock ? BigInt(lastSyncedBlock) : guardedDeploymentBlock - 1n;
  const fromBlock = previousBlock + 1n;

  if (fromBlock > latestBlock) {
    return { fromBlock, toBlock: latestBlock, latestBlock, eventCount: 0, advanced: false };
  }

  const toBlock = fromBlock + blockSpan - 1n > latestBlock ? latestBlock : fromBlock + blockSpan - 1n;
  const result = await syncLogs({ fromBlock, toBlock });
  try {
    await upsertGuardedSends(result.rows, toBlock);
  } catch {
    // Hosted serverless runtimes may not provide writable project storage.
  }

  return { fromBlock, toBlock, latestBlock, eventCount: result.eventCount, advanced: true };
}

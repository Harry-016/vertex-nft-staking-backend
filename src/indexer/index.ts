import { ethers } from "ethers";
import { db, isMongoConnected } from "../storage/db";

const STAKING_ABI = [
    "function nextPositionId() view returns (uint256)",
    "function plans(uint256) view returns (uint256 duration, uint256 rewardPerWeight, uint256 earlyPenaltyBps)",
    "function positions(uint256) view returns (address user, address collection, uint256 tokenId, uint256 amount, uint256 planId, uint256 weight, uint256 reward, uint256 startTime, bool withdrawn)",
    "event AssetStaked(address indexed user, uint256 indexed positionId, address indexed collection, uint256 tokenId, uint256 amount, uint256 planId, uint256 weight, uint256 reward)",
    "event AssetUnstaked(address indexed user, uint256 indexed positionId, address indexed collection, uint256 tokenId, uint256 amount, uint256 reward, uint256 penalty)",
    "event RewardPaid(address indexed user, uint256 indexed positionId, uint256 amount)"
];

const DEFAULT_PLAN_DURATIONS: Record<number, number> = {
    1: 86400,
    2: 7 * 86400,
    3: 30 * 86400,
    4: 180 * 86400,
    5: 365 * 86400
};

let planDurationsCache: Record<number, number> | null = null;
let isSyncing = false;

function getRpcAndContract() {
    const rpcUrl = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
    const contractAddress = process.env.NFT_STAKING_PROXY_ADDRESS || process.env.NEXT_PUBLIC_NFT_STAKING_PROXY_ADDRESS || "";
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const contract = new ethers.Contract(contractAddress, STAKING_ABI, provider);
    return { provider, contract, contractAddress };
}

export async function getPlanDurations(contract: ethers.Contract): Promise<Record<number, number>> {
    if (planDurationsCache) return planDurationsCache;
    const map: Record<number, number> = { ...DEFAULT_PLAN_DURATIONS };
    try {
        await Promise.all([1, 2, 3, 4, 5].map(async (id) => {
            const p = await contract.plans(id);
            if (Number(p[0]) > 0) {
                map[id] = Number(p[0]);
            }
        }));
        planDurationsCache = map;
    } catch {
        // Fallback to default plan durations
    }
    return map;
}

export async function syncOnChainState(): Promise<void> {
    if (isSyncing) return;

    const { provider, contract, contractAddress } = getRpcAndContract();
    if (!contractAddress) return;

    isSyncing = true;
    try {
        // 1. Direct smart contract storage sync (100% immune to RPC log pruning)
        const durations = await getPlanDurations(contract);
        const nextIdBig = await contract.nextPositionId();
        const nextId = Number(nextIdBig);

        const posIds: number[] = [];
        for (let i = 1; i < nextId; i++) posIds.push(i);

        const rawPositions = await Promise.all(
            posIds.map(async (id) => {
                const p = await contract.positions(id);
                return { id, p };
            })
        );

        for (const { id, p } of rawPositions) {
            const user = String(p[0]);
            if (user === ethers.ZeroAddress) continue;

            const collectionAddress = String(p[1]);
            const tokenId = Number(p[2]);
            const amount = Number(p[3]) || 1;
            const planId = Number(p[4]);
            const weight = Number(p[5]);
            const reward = p[6].toString();
            const startTime = Number(p[7]);
            const withdrawn = Boolean(p[8]);
            const duration = durations[planId] || DEFAULT_PLAN_DURATIONS[planId] || 86400;
            const endTime = startTime + duration;

            await db.upsertPosition({
                positionId: id,
                user,
                collectionAddress,
                tokenId,
                amount,
                planId,
                weight,
                reward,
                startTime,
                endTime,
                withdrawn
            });

            const existingStakeTx = await db.findTransactionByPosAndType(id, "STAKE");
            if (!existingStakeTx) {
                await db.upsertTransaction({
                    transactionHash: `onchain-stake-pos-${id}`,
                    blockNumber: 0,
                    logIndex: 0,
                    type: "STAKE",
                    user,
                    positionId: id,
                    amount: amount.toString(),
                    timestamp: startTime,
                    planId
                });
            }

            if (withdrawn) {
                const existingUnstakeTx = await db.findTransactionByPosAndType(id, "UNSTAKE");
                if (!existingUnstakeTx) {
                    const nowTs = Math.floor(Date.now() / 1000);
                    await db.upsertTransaction({
                        transactionHash: `onchain-unstake-pos-${id}`,
                        blockNumber: 0,
                        logIndex: 0,
                        type: "UNSTAKE",
                        user,
                        positionId: id,
                        amount: amount.toString(),
                        timestamp: nowTs,
                        planId
                    });
                }
                const existingRewardTx = await db.findTransactionByPosAndType(id, "REWARD");
                if (!existingRewardTx && BigInt(reward) > 0n) {
                    const nowTs = Math.floor(Date.now() / 1000);
                    await db.upsertTransaction({
                        transactionHash: `onchain-reward-pos-${id}`,
                        blockNumber: 0,
                        logIndex: 1,
                        type: "REWARD",
                        user,
                        positionId: id,
                        amount: reward,
                        timestamp: nowTs,
                        planId
                    });
                }
            }
        }

        // 2. Sync recent unpruned event logs for exact transaction hashes
        const latestBlock = await provider.getBlockNumber();
        const lastBlock = await db.getLastBlock(contractAddress);
        const minUnprunedBlock = Math.max(0, latestBlock - 6000);
        const fromBlock = lastBlock !== null ? Math.max(lastBlock + 1, minUnprunedBlock) : minUnprunedBlock;

        if (fromBlock <= latestBlock) {
            const chunkSize = 2000;
            for (let i = fromBlock; i <= latestBlock; i += chunkSize) {
                const endBlock = Math.min(i + chunkSize - 1, latestBlock);
                try {
                    const [pastStaked, pastUnstaked, pastReward] = await Promise.all([
                        contract.queryFilter("AssetStaked", i, endBlock),
                        contract.queryFilter("AssetUnstaked", i, endBlock),
                        contract.queryFilter("RewardPaid", i, endBlock)
                    ]);

                    for (const event of pastStaked) {
                        const e = event as any;
                        const block = await e.getBlock();
                        const posId = Number(e.args[1]);
                        await db.deleteTransactionByHash(`onchain-stake-pos-${posId}`);
                        await db.upsertTransaction({
                            transactionHash: e.transactionHash,
                            blockNumber: e.blockNumber,
                            logIndex: e.index,
                            type: "STAKE",
                            user: e.args[0],
                            positionId: posId,
                            amount: e.args[4].toString(),
                            timestamp: block ? block.timestamp : Math.floor(Date.now() / 1000),
                            planId: Number(e.args[5])
                        });
                    }

                    for (const event of pastUnstaked) {
                        const e = event as any;
                        const block = await e.getBlock();
                        const posId = Number(e.args[1]);
                        await db.deleteTransactionByHash(`onchain-unstake-pos-${posId}`);
                        await db.upsertTransaction({
                            transactionHash: e.transactionHash,
                            blockNumber: e.blockNumber,
                            logIndex: e.index,
                            type: "UNSTAKE",
                            user: e.args[0],
                            positionId: posId,
                            amount: e.args[4].toString(),
                            timestamp: block ? block.timestamp : Math.floor(Date.now() / 1000)
                        });
                    }

                    for (const event of pastReward) {
                        const e = event as any;
                        const block = await e.getBlock();
                        const posId = Number(e.args[1]);
                        await db.deleteTransactionByHash(`onchain-reward-pos-${posId}`);
                        await db.upsertTransaction({
                            transactionHash: e.transactionHash,
                            blockNumber: e.blockNumber,
                            logIndex: e.index,
                            type: "REWARD",
                            user: e.args[0],
                            positionId: posId,
                            amount: e.args[2].toString(),
                            timestamp: block ? block.timestamp : Math.floor(Date.now() / 1000)
                        });
                    }

                    await db.updateLastBlock(contractAddress, endBlock);
                } catch {
                    // Ignore pruned chunks
                }
            }
        }
    } catch (err: any) {
        console.error("Indexer sync warning:", err?.shortMessage || err?.message || err);
    } finally {
        isSyncing = false;
    }
}

export async function startIndexer() {
    console.log(
        `Starting Vertex ERC-1155 Staking Indexer (${isMongoConnected() ? "MongoDB Atlas" : "Persistent Disk + Sepolia On-Chain Sync"})...`
    );
    await syncOnChainState();
    console.log("Initial Sepolia on-chain position & event sync complete. Polling every 15s...");

    setInterval(() => {
        syncOnChainState().catch((e) => console.error("Periodic sync error:", e?.message || e));
    }, 15000);
}

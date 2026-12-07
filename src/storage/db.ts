import fs from "fs";
import path from "path";
import mongoose from "mongoose";
import { Position } from "../models/Position";
import { Transaction } from "../models/Transaction";
import { IndexerState } from "../models/IndexerState";

export interface PositionRecord {
    positionId: number;
    user: string;
    collectionAddress: string;
    tokenId: number;
    amount: number;
    planId: number;
    weight: number;
    reward: string;
    startTime: number;
    endTime: number;
    withdrawn: boolean;
}

export interface TransactionRecord {
    transactionHash: string;
    blockNumber: number;
    logIndex: number;
    type: "STAKE" | "UNSTAKE" | "REWARD" | "PENALTY" | "FUND";
    user: string;
    positionId?: number;
    amount?: string;
    timestamp: number;
    planId?: number;
}

interface DiskStore {
    positions: Record<string, PositionRecord>;
    transactions: Record<string, TransactionRecord>;
    indexerBlocks: Record<string, number>;
}

const DATA_DIR = path.resolve(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "ledger.json");

let memStore: DiskStore | null = null;

function ensureStore(): DiskStore {
    if (memStore) return memStore;
    try {
        if (!fs.existsSync(DATA_DIR)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
        }
        if (fs.existsSync(STORE_PATH)) {
            const raw = fs.readFileSync(STORE_PATH, "utf-8");
            memStore = JSON.parse(raw);
            return memStore!;
        }
    } catch {
        // Initialize fresh store if unreadable
    }
    memStore = { positions: {}, transactions: {}, indexerBlocks: {} };
    saveStore();
    return memStore;
}

function saveStore() {
    if (!memStore) return;
    try {
        if (!fs.existsSync(DATA_DIR)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
        }
        fs.writeFileSync(STORE_PATH, JSON.stringify(memStore, null, 2), "utf-8");
    } catch (e) {
        console.error("Disk store write error:", e);
    }
}

export function isMongoConnected(): boolean {
    return mongoose.connection.readyState === 1;
}

export const db = {
    async upsertPosition(pos: PositionRecord): Promise<void> {
        if (isMongoConnected()) {
            await Position.findOneAndUpdate({ positionId: pos.positionId }, pos, { upsert: true, new: true });
            return;
        }
        const store = ensureStore();
        store.positions[String(pos.positionId)] = pos;
        saveStore();
    },

    async getAllPositions(): Promise<PositionRecord[]> {
        if (isMongoConnected()) {
            const docs = await Position.find().sort({ positionId: -1 }).lean();
            return docs as unknown as PositionRecord[];
        }
        const store = ensureStore();
        return Object.values(store.positions).sort((a, b) => b.positionId - a.positionId);
    },

    async getPositionsByUser(wallet: string): Promise<PositionRecord[]> {
        const lower = wallet.toLowerCase();
        if (isMongoConnected()) {
            const docs = await Position.find({ user: new RegExp(`^${lower}$`, "i") })
                .sort({ positionId: -1 })
                .lean();
            return docs as unknown as PositionRecord[];
        }
        const store = ensureStore();
        return Object.values(store.positions)
            .filter((p) => p.user.toLowerCase() === lower)
            .sort((a, b) => b.positionId - a.positionId);
    },

    async findTransactionByPosAndType(positionId: number, type: string): Promise<TransactionRecord | null> {
        if (isMongoConnected()) {
            const doc = await Transaction.findOne({ positionId, type } as any).lean();
            return (doc as unknown as TransactionRecord) || null;
        }
        const store = ensureStore();
        return (
            Object.values(store.transactions).find(
                (t) => t.positionId === positionId && t.type === type
            ) || null
        );
    },

    async deleteTransactionByHash(txHash: string): Promise<void> {
        if (isMongoConnected()) {
            await Transaction.deleteMany({ transactionHash: txHash });
            return;
        }
        const store = ensureStore();
        let changed = false;
        for (const k of Object.keys(store.transactions)) {
            if (store.transactions[k].transactionHash === txHash) {
                delete store.transactions[k];
                changed = true;
            }
        }
        if (changed) saveStore();
    },

    async upsertTransaction(tx: TransactionRecord): Promise<void> {
        if (isMongoConnected()) {
            await Transaction.findOneAndUpdate(
                { transactionHash: tx.transactionHash, logIndex: tx.logIndex },
                tx,
                { upsert: true }
            );
            return;
        }
        const store = ensureStore();
        const key = `${tx.transactionHash.toLowerCase()}-${tx.logIndex}`;
        store.transactions[key] = tx;
        saveStore();
    },

    async getTransactionsByUser(wallet: string): Promise<TransactionRecord[]> {
        const lower = wallet.toLowerCase();
        if (isMongoConnected()) {
            const docs = await Transaction.find({ user: new RegExp(`^${lower}$`, "i") })
                .sort({ timestamp: -1 })
                .lean();
            return docs as unknown as TransactionRecord[];
        }
        const store = ensureStore();
        return Object.values(store.transactions)
            .filter((t) => (t.user || "").toLowerCase() === lower)
            .sort((a, b) => b.timestamp - a.timestamp);
    },

    async getRecentTransactions(limit = 25): Promise<{ items: TransactionRecord[]; total: number }> {
        if (isMongoConnected()) {
            const [items, total] = await Promise.all([
                Transaction.find().sort({ timestamp: -1 }).limit(limit).lean(),
                Transaction.countDocuments()
            ]);
            return { items: items as unknown as TransactionRecord[], total };
        }
        const store = ensureStore();
        const all = Object.values(store.transactions).sort((a, b) => b.timestamp - a.timestamp);
        return { items: all.slice(0, limit), total: all.length };
    },

    async getLastBlock(contractAddress: string): Promise<number | null> {
        const key = contractAddress.toLowerCase();
        if (isMongoConnected()) {
            const state = await IndexerState.findOne({ contractAddress }).lean();
            return state ? Number((state as any).lastBlock) : null;
        }
        const store = ensureStore();
        return store.indexerBlocks[key] ?? null;
    },

    async updateLastBlock(contractAddress: string, blockNumber: number): Promise<void> {
        const key = contractAddress.toLowerCase();
        if (isMongoConnected()) {
            await IndexerState.findOneAndUpdate(
                { contractAddress },
                { $max: { lastBlock: blockNumber } },
                { upsert: true }
            );
            return;
        }
        const store = ensureStore();
        store.indexerBlocks[key] = Math.max(store.indexerBlocks[key] || 0, blockNumber);
        saveStore();
    }
};

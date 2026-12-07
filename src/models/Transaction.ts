import mongoose from "mongoose";

const transactionSchema = new mongoose.Schema({
    transactionHash: { type: String, required: true },
    blockNumber: { type: Number, required: true, index: true },
    logIndex: { type: Number, required: true },
    type: { type: String, required: true, enum: ["STAKE", "UNSTAKE", "REWARD", "PENALTY", "FUND"] },
    user: { type: String, index: true },
    positionId: { type: Number },
    amount: { type: String }, // Store as string to handle BigInts
    timestamp: { type: Number, required: true },
    planId: { type: Number }
});

// Ensure idempotency for indexer
transactionSchema.index({ transactionHash: 1, logIndex: 1 }, { unique: true });

export const Transaction = mongoose.model("Transaction", transactionSchema);

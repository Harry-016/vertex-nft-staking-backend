import mongoose from "mongoose";

const indexerStateSchema = new mongoose.Schema({
    contractAddress: { type: String, required: true, unique: true },
    lastBlock: { type: Number, required: true }
});

export const IndexerState = mongoose.model("IndexerState", indexerStateSchema);

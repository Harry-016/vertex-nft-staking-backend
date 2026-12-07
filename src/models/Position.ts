import mongoose, { Schema, Document } from "mongoose";

export interface IPosition extends Document {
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

const PositionSchema: Schema = new Schema({
    positionId: { type: Number, required: true, unique: true },
    user: { type: String, required: true, index: true },
    collectionAddress: { type: String, required: true },
    tokenId: { type: Number, required: true },
    amount: { type: Number, required: true, default: 1 },
    planId: { type: Number, required: true },
    weight: { type: Number, required: true },
    reward: { type: String, required: true },
    startTime: { type: Number, required: true },
    endTime: { type: Number, required: true },
    withdrawn: { type: Boolean, default: false }
}, {
    timestamps: true
});

export const Position = mongoose.model<IPosition>("Position", PositionSchema);

import express from "express";
import mongoose from "mongoose";
import cors from "cors";
import dotenv from "dotenv";
dotenv.config({ path: ".env", override: true });

import { apiRouter } from "./routes/api";
import { startIndexer } from "./indexer/index";

const app = express();
app.use(cors());
app.use(express.json());

process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
    // Do not exit process
});

app.get("/api/health", (req, res) => res.json({ status: "ok" }));
app.use("/api", apiRouter);

const PORT = process.env.PORT || 5000;
const MONGODB_URI = process.env.MONGODB_URI || "mongodb://localhost:27017/harrystake";

async function main() {
    console.log("Connecting to MongoDB...");
    try {
        await mongoose.connect(MONGODB_URI, {
            serverSelectionTimeoutMS: 5000 // Timeout after 5s instead of hanging
        });
        console.log("MongoDB connected");
    } catch (e: any) {
        console.error("MongoDB connection failed (it may be paused/asleep):", e?.message || e);
        // We will continue starting the server anyway so the frontend doesn't get ECONNREFUSED
    }

    try {
        app.listen(PORT, () => {
            console.log(`Backend server running on port ${PORT}`);
        });

        // Start indexer
        startIndexer();
    } catch (error) {
        console.error("Startup error:", error);
        process.exit(1);
    }
}

main();

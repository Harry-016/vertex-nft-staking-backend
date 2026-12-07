import { Router } from "express";
import { 
    getUserPositions, 
    getUserHistory, 
    getAdminStats, 
    getAdminNonce, 
    loginAdmin, 
    getUserNFTs,
    getStakedNFTs,
    getStats,
    syncStakingNow,
    STRICT_ADMIN_WALLET
} from "../controllers/apiController";
import jwt from "jsonwebtoken";

export const apiRouter = Router();
const JWT_SECRET = process.env.JWT_SECRET || "default_secret";

// User & Protocol routes
apiRouter.get("/staking/:wallet/positions", getUserPositions);
apiRouter.get("/staking/:wallet/history", getUserHistory);
apiRouter.get("/staking/stats", getStats);
apiRouter.post("/staking/sync", syncStakingNow);

apiRouter.get("/nfts/:wallet", getUserNFTs);
apiRouter.get("/nfts/:wallet/staked", getStakedNFTs);

// Admin Auth
apiRouter.get("/admin/nonce/:wallet", getAdminNonce);
apiRouter.post("/admin/login", loginAdmin);

// Strict Admin middleware (verifies both JWT signature and exact admin wallet)
function requireAdmin(req: any, res: any, next: any) {
    const auth = req.headers.authorization;
    if (!auth) return res.status(401).json({ error: "No token" });
    const token = auth.split(" ")[1];
    try {
        const decoded = jwt.verify(token, JWT_SECRET) as any;
        if (decoded.role !== "admin" || String(decoded.wallet || "").toLowerCase() !== STRICT_ADMIN_WALLET) {
            return res.status(403).json({ error: "Restricted to Protocol Administrator" });
        }
        next();
    } catch {
        res.status(401).json({ error: "Invalid or expired admin session" });
    }
}

apiRouter.get("/admin/stats", requireAdmin, getAdminStats);

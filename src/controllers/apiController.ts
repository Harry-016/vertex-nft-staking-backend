import { Request, Response } from "express";
import { db } from "../storage/db";
import { syncOnChainState } from "../indexer/index";
import { ethers } from "ethers";
import jwt from "jsonwebtoken";

export const STRICT_ADMIN_WALLET = "0x8A92eE482620685d24Ea0DB581677e9379Cd2390".toLowerCase();
const JWT_SECRET = process.env.JWT_SECRET || "default_secret";

const nonces: { [wallet: string]: string } = {};

const PLAN_DURATIONS: Record<number, number> = {
    1: 86400,
    2: 7 * 86400,
    3: 30 * 86400,
    4: 180 * 86400,
    5: 365 * 86400
};

// In-memory metadata cache for immutable ERC-1155 token URIs
const metadataCache = new Map<string, { name: string; description: string; image: string }>();
const collectionConfigCache = new Map<string, { ts: number; active: boolean; weight: number; maxStake: number; name: string }>();

async function fetchWithTimeout(url: string, timeoutMs = 2500): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function resolveTokenMetadata(
    contract: ethers.Contract,
    collectionAddress: string,
    collectionName: string,
    tokenId: string,
    hintMeta?: any,
    hintImage?: string | null
): Promise<{ name: string; description: string; image: string }> {
    const cacheKey = `${collectionAddress.toLowerCase()}-${tokenId}`;
    const cached = metadataCache.get(cacheKey);
    if (cached && cached.image) return cached;

    let name = hintMeta?.name || `${collectionName} #${tokenId}`;
    let description = hintMeta?.description || "";
    let image = hintImage || hintMeta?.image || "";

    if (!image) {
        try {
            let tokenUri: string = await contract.uri(tokenId);
            if (tokenUri) {
                // ERC-1155 {id} substitution standard
                if (tokenUri.includes("{id}")) {
                    const hexId = BigInt(tokenId).toString(16).padStart(64, "0");
                    tokenUri = tokenUri.replace("{id}", hexId);
                }

                if (tokenUri.startsWith("data:application/json;base64,")) {
                    const base64Str = tokenUri.split(",")[1];
                    const jsonStr = Buffer.from(base64Str, "base64").toString("utf-8");
                    const metaJson = JSON.parse(jsonStr);
                    if (metaJson.name) name = metaJson.name;
                    if (metaJson.description) description = metaJson.description;
                    if (metaJson.image) image = metaJson.image;
                } else if (tokenUri.startsWith("data:application/json,")) {
                    const jsonStr = decodeURIComponent(tokenUri.slice("data:application/json,".length));
                    const metaJson = JSON.parse(jsonStr);
                    if (metaJson.name) name = metaJson.name;
                    if (metaJson.description) description = metaJson.description;
                    if (metaJson.image) image = metaJson.image;
                } else if (tokenUri.startsWith("http") || tokenUri.startsWith("ipfs://")) {
                    const url = tokenUri.replace("ipfs://", "https://ipfs.io/ipfs/");
                    // Skip broken localhost URLs from old sessions
                    if (!url.includes("localhost:")) {
                        const metaJson = await fetchWithTimeout(url, 2500);
                        if (metaJson) {
                            if (metaJson.name) name = metaJson.name;
                            if (metaJson.description) description = metaJson.description;
                            if (metaJson.image) image = String(metaJson.image).replace("ipfs://", "https://ipfs.io/ipfs/");
                        }
                    }
                }
            }
        } catch {
            // Ignore contract URI errors
        }
    }

    if (image && image.startsWith("ipfs://")) {
        image = image.replace("ipfs://", "https://ipfs.io/ipfs/");
    }

    const result = { name, description, image };
    if (image) {
        metadataCache.set(cacheKey, result);
    }
    return result;
}

function enrichPosition(p: any) {
    const duration = PLAN_DURATIONS[p.planId] || 86400;
    const endTime = p.endTime || (p.startTime + duration);
    return {
        ...p,
        amount: p.amount || 1,
        endTime
    };
}

export async function getUserPositions(req: Request, res: Response) {
    try {
        const wallet = String(req.params.wallet).toLowerCase();
        const positions = await db.getPositionsByUser(wallet);
        res.json(positions.map(enrichPosition));
    } catch (e) {
        res.status(500).json({ error: "Internal server error" });
    }
}

export async function getUserHistory(req: Request, res: Response) {
    try {
        const wallet = String(req.params.wallet).toLowerCase();
        const txs = await db.getTransactionsByUser(wallet);
        res.json(txs);
    } catch (e) {
        res.status(500).json({ error: "Internal server error" });
    }
}

export async function syncStakingNow(req: Request, res: Response) {
    try {
        const { txHash, blockNumber, type, wallet, positionId, amount, planId } = req.body || {};
        if (txHash && wallet && type) {
            if (positionId) {
                await db.deleteTransactionByHash(`onchain-${String(type).toLowerCase()}-pos-${positionId}`);
            }
            await db.upsertTransaction({
                transactionHash: txHash,
                blockNumber: Number(blockNumber) || 0,
                logIndex: 0,
                type,
                user: wallet,
                positionId: positionId ? Number(positionId) : undefined,
                amount: amount ? String(amount) : "1",
                timestamp: Math.floor(Date.now() / 1000),
                planId: planId ? Number(planId) : undefined
            });
        }
        await syncOnChainState();
        res.json({ ok: true });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || "Sync error" });
    }
}

export async function getAdminNonce(req: Request, res: Response) {
    try {
        const wallet = String(req.params.wallet).toLowerCase();
        if (wallet !== STRICT_ADMIN_WALLET) {
            return res.status(403).json({ error: "Access Restricted: You are a User, not the Protocol Administrator." });
        }
        const nonce = Math.floor(100000 + Math.random() * 900000).toString();
        nonces[wallet] = nonce;
        res.json({ nonce });
    } catch (e) {
        res.status(500).json({ error: "Internal server error" });
    }
}

export async function loginAdmin(req: Request, res: Response) {
    try {
        const { wallet, signature } = req.body;
        if (!wallet || !signature) {
            return res.status(400).json({ error: "Missing wallet or signature" });
        }
        const normalizedWallet = String(wallet).toLowerCase();
        if (normalizedWallet !== STRICT_ADMIN_WALLET) {
            return res.status(403).json({ error: "Access Restricted: Only 0x8A92...2390 is authorized as Admin." });
        }

        const nonce = nonces[normalizedWallet];
        if (!nonce) {
            return res.status(400).json({ error: "Nonce expired or not found. Please try again." });
        }

        const message = `Sign this message to authenticate as Admin. Nonce: ${nonce}`;
        const recoveredAddress = ethers.verifyMessage(message, signature).toLowerCase();

        if (recoveredAddress !== STRICT_ADMIN_WALLET) {
            return res.status(401).json({ error: "Invalid cryptographic signature" });
        }

        delete nonces[normalizedWallet];

        const token = jwt.sign({ role: "admin", wallet: STRICT_ADMIN_WALLET }, JWT_SECRET, { expiresIn: "4h" });
        res.json({ token, adminWallet: STRICT_ADMIN_WALLET });
    } catch (e) {
        res.status(500).json({ error: "Internal server error" });
    }
}

export async function getAdminStats(req: Request, res: Response) {
    try {
        await syncOnChainState();

        const rpcUrl = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
        const stakingAddr = process.env.NFT_STAKING_PROXY_ADDRESS || "0x21a7Ae9fC18c148C3F5F147E75F6E3AE8023E68B";
        const htAddr = process.env.HT_TOKEN_ADDRESS || "0x38354310A07Af298503693B4202415a3369cEcfC";
        const supportedCols = (process.env.SUPPORTED_NFT_COLLECTIONS || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);

        const provider = new ethers.JsonRpcProvider(rpcUrl);
        const stakingContract = new ethers.Contract(
            stakingAddr,
            [
                "function platformFee() view returns (uint256)",
                "function feeTreasury() view returns (address)",
                "function collections(address) view returns (bool active, uint256 weight, uint256 maxStakePerWallet)"
            ],
            provider
        );
        const htContract = new ethers.Contract(
            htAddr,
            ["function balanceOf(address) view returns (uint256)"],
            provider
        );

        const [
            allPositionsRaw,
            txResult,
            platformFeeWei,
            feeTreasury,
            vaultHTWei,
            adminHTWei,
            treasuryETHWei
        ] = await Promise.all([
            db.getAllPositions(),
            db.getRecentTransactions(25),
            stakingContract.platformFee().catch(() => 0n),
            stakingContract.feeTreasury().catch(() => STRICT_ADMIN_WALLET),
            htContract.balanceOf(stakingAddr).catch(() => 0n),
            htContract.balanceOf(STRICT_ADMIN_WALLET).catch(() => 0n),
            provider.getBalance(STRICT_ADMIN_WALLET).catch(() => 0n)
        ]);
        const recentTransactions = txResult.items;
        const totalTxs = txResult.total;

        const allPositions = allPositionsRaw.map(enrichPosition);
        const uniqueUsers = new Set(allPositions.map((p) => p.user.toLowerCase()));
        const activeList = allPositions.filter((p) => !p.withdrawn);
        const withdrawnList = allPositions.filter((p) => p.withdrawn);
        const nowSec = Math.floor(Date.now() / 1000);
        const maturedReadyCount = activeList.filter((p) => nowSec >= p.endTime).length;

        const totalActiveNFTCopies = activeList.reduce((acc, p) => acc + Number(p.amount || 1), 0);
        const totalHistoricNFTCopies = allPositions.reduce((acc, p) => acc + Number(p.amount || 1), 0);

        const totalRewardsPaid = withdrawnList
            .reduce((acc, p) => acc + BigInt(p.reward || "0"), 0n)
            .toString();
        const totalPendingRewards = activeList
            .reduce((acc, p) => acc + BigInt(p.reward || "0"), 0n)
            .toString();

        const collectionsInfo = await Promise.all(
            supportedCols.map(async (addr) => {
                try {
                    const cfg = await stakingContract.collections(addr);
                    return {
                        address: addr,
                        active: Boolean(cfg[0]),
                        weight: Number(cfg[1]),
                        maxStakePerWallet: Number(cfg[2])
                    };
                } catch {
                    return { address: addr, active: false, weight: 0, maxStakePerWallet: 0 };
                }
            })
        );

        res.json({
            totalUsers: uniqueUsers.size,
            activePositions: activeList.length,
            maturedPositions: withdrawnList.length,
            maturedReadyCount,
            totalTxs,
            totalStaked: allPositions.length,
            totalActiveNFTCopies,
            totalHistoricNFTCopies,
            totalRewardsPaid,
            totalPendingRewards,
            rewardPoolHT: vaultHTWei.toString(),
            adminWalletHT: adminHTWei.toString(),
            platformFeeETH: ethers.formatEther(platformFeeWei),
            feeTreasury,
            treasuryETHBalance: ethers.formatEther(treasuryETHWei),
            stakingContractAddress: stakingAddr,
            htTokenAddress: htAddr,
            collections: collectionsInfo,
            allPositions,
            recentTransactions
        });
    } catch (e) {
        console.error("getAdminStats error:", e);
        res.status(500).json({ error: "Internal server error" });
    }
}

// Fetch ALL ERC-1155 NFTs owned by the wallet on Sepolia (both protocol collections + any wallet ERC-1155s)
export async function getUserNFTs(req: Request, res: Response) {
    try {
        const walletParam = req.params.wallet;
        if (!walletParam || !ethers.isAddress(walletParam)) {
            return res.json([]);
        }
        const wallet = ethers.getAddress(walletParam);
        const supportedCollections = (process.env.SUPPORTED_NFT_COLLECTIONS || "")
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean);
        const rpcUrl = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
        const stakingAddr = process.env.NFT_STAKING_PROXY_ADDRESS || "0x21a7Ae9fC18c148C3F5F147E75F6E3AE8023E68B";

        const provider = new ethers.JsonRpcProvider(rpcUrl);
        const erc1155Abi = [
            "function balanceOf(address owner, uint256 id) view returns (uint256)",
            "function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])",
            "function getAllTokens() view returns (uint256[])",
            "function uri(uint256 tokenId) view returns (string)",
            "function name() view returns (string)"
        ];
        const stakingContract = new ethers.Contract(
            stakingAddr,
            ["function collections(address) view returns (bool active, uint256 weight, uint256 maxStakePerWallet)"],
            provider
        );

        async function getCollectionConfig(colAddr: string) {
            const key = colAddr.toLowerCase();
            const now = Date.now();
            const cached = collectionConfigCache.get(key);
            if (cached && now - cached.ts < 20000) return cached;

            const colContract = new ethers.Contract(colAddr, erc1155Abi, provider);
            const [cfg, colName] = await Promise.all([
                stakingContract.collections(colAddr).catch(() => [false, 1n, 0n]),
                colContract.name().catch(() => "")
            ]);
            const entry = {
                ts: now,
                active: Boolean(cfg[0]),
                weight: Number(cfg[1]) || 1,
                maxStake: Number(cfg[2]) || 0,
                name: colName || (key === "0x0f0ab55bbff74417391d74752d9d174052483caa" ? "Vertex Genesis 1155" : "ERC-1155 Collection")
            };
            collectionConfigCache.set(key, entry);
            return entry;
        }

        const nftMap = new Map<string, any>();

        // 1. Query all configured ERC-1155 collections directly on-chain using fast batch calls
        await Promise.all(
            supportedCollections.map(async (colAddrRaw) => {
                try {
                    const colAddr = ethers.getAddress(colAddrRaw);
                    const contract = new ethers.Contract(colAddr, erc1155Abi, provider);
                    const colInfo = await getCollectionConfig(colAddr);

                    let tokenIds: bigint[] = [];
                    try {
                        const all = await contract.getAllTokens();
                        tokenIds = Array.from(new Set(all.map((t: any) => BigInt(t))));
                    } catch {
                        // Collection doesn't implement getAllTokens(); check IDs 1..10 via batch as fallback
                        tokenIds = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n, 10n];
                    }

                    if (tokenIds.length === 0) return;

                    const owners = tokenIds.map(() => wallet);
                    const balances: bigint[] = await contract.balanceOfBatch(owners, tokenIds);

                    const ownedTokenIds = tokenIds.filter((_, idx) => balances[idx] > 0n);
                    await Promise.all(
                        ownedTokenIds.map(async (tid) => {
                            const idx = tokenIds.indexOf(tid);
                            const bal = balances[idx];
                            const tidStr = tid.toString();
                            const meta = await resolveTokenMetadata(contract, colAddr, colInfo.name, tidStr);
                            const mapKey = `${colAddr.toLowerCase()}-${tidStr}`;
                            nftMap.set(mapKey, {
                                tokenId: tidStr,
                                collection: colAddr,
                                collectionName: colInfo.name,
                                name: meta.name,
                                description: meta.description,
                                image: meta.image,
                                amount: bal.toString(),
                                stakable: colInfo.active,
                                weight: colInfo.weight
                            });
                        })
                    );
                } catch (err) {
                    console.error(`On-chain collection scan warning (${colAddrRaw}):`, err);
                }
            })
        );

        const result = Array.from(nftMap.values())
            .filter((item) => Boolean(item.image))
            .sort((a, b) => Number(a.tokenId) - Number(b.tokenId));

        res.json(result);
    } catch (e) {
        console.error("getUserNFTs error:", e);
        res.status(500).json({ error: "Internal server error" });
    }
}

export async function getStakedNFTs(req: Request, res: Response) {
    try {
        const wallet = String(req.params.wallet).toLowerCase();
        const positions = (await db.getPositionsByUser(wallet)).filter((p) => !p.withdrawn);
        res.json(positions.map(enrichPosition));
    } catch (e) {
        res.status(500).json({ error: "Internal server error" });
    }
}

export async function getStats(req: Request, res: Response) {
    try {
        const allPositions = await db.getAllPositions();
        const activeList = allPositions.filter((p) => !p.withdrawn);
        const withdrawnList = allPositions.filter((p) => p.withdrawn);

        const activePositions = activeList.length;
        const totalNFTsStaked = activeList.reduce((acc, p) => acc + Number(p.amount || 1), 0);
        const totalHistoricNFTs = allPositions.reduce((acc, p) => acc + Number(p.amount || 1), 0);
        const totalRewardsPaid = withdrawnList
            .reduce((acc, p) => acc + BigInt(p.reward || "0"), 0n)
            .toString();
        const pendingRewards = activeList
            .reduce((acc, p) => acc + BigInt(p.reward || "0"), 0n)
            .toString();

        res.json({
            activePositions,
            totalNFTsStaked,
            totalHistoricNFTs,
            totalRewardsPaid,
            pendingRewards
        });
    } catch (e) {
        res.status(500).json({ error: "Internal server error" });
    }
}

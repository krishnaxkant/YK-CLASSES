import { createClient } from "redis";

function getRedisUrl() {
    return (process.env.REDIS_URL || "").trim();
}

let client = null;
let lastErrorLoggedAt = 0;

function logRedisError(context, err) {
    const now = Date.now();
    // Throttle repetitive reconnect errors to once every 30 seconds.
    if (now - lastErrorLoggedAt < 30_000) return;
    lastErrorLoggedAt = now;
    console.warn(`[Redis] ${context}:`, err?.message || err);
}

export async function initRedis() {
    const redisUrl = getRedisUrl();
    if (!redisUrl) {
        console.log("[Redis] Disabled (REDIS_URL not set). Running with direct PostgreSQL + in-memory fallback.");
        return false;
    }

    if (client?.isOpen) {
        return client.isReady;
    }

    client = createClient({
        url: redisUrl,
        socket: {
            connectTimeout: 5000,
            reconnectStrategy: (retries) => Math.min(retries * 250, 5000)
        }
    });

    client.on("ready", () => {
        console.log("[Redis] Connected and ready.");
    });

    client.on("error", (err) => {
        logRedisError("Connection error", err);
    });

    client.on("end", () => {
        console.log("[Redis] Connection closed.");
    });

    try {
        await client.connect();
        return true;
    } catch (err) {
        logRedisError("Initial connect failed (will keep retrying in background)", err);
        return false;
    }
}

export async function closeRedis() {
    if (!client) return;
    try {
        if (client.isOpen) {
            await client.quit();
        }
    } catch (err) {
        try {
            client.disconnect();
        } catch {
            // Ignore shutdown errors.
        }
    } finally {
        client = null;
    }
}

export function getRedisStatus() {
    return {
        enabled: Boolean(getRedisUrl()),
        connected: Boolean(client?.isReady)
    };
}

export async function cacheGetJson(key) {
    if (!client?.isReady) return null;
    try {
        const raw = await client.get(key);
        if (raw == null) return null;
        return JSON.parse(raw);
    } catch (err) {
        logRedisError(`GET ${key} failed`, err);
        return null;
    }
}

export async function cacheSetJson(key, value, ttlSeconds = 60) {
    if (!client?.isReady) return false;
    try {
        await client.set(key, JSON.stringify(value), {
            EX: Math.max(1, Math.floor(ttlSeconds))
        });
        return true;
    } catch (err) {
        logRedisError(`SET ${key} failed`, err);
        return false;
    }
}

export async function cacheDel(...keys) {
    if (!client?.isReady) return 0;
    const flatKeys = keys.flat().filter(Boolean);
    if (!flatKeys.length) return 0;
    try {
        return await client.del(flatKeys);
    } catch (err) {
        logRedisError(`DEL ${flatKeys.join(",")} failed`, err);
        return 0;
    }
}

export async function withCache(key, ttlSeconds, loader) {
    const cached = await cacheGetJson(key);
    if (cached !== null) {
        return { data: cached, cacheHit: true };
    }

    const fresh = await loader();
    if (fresh !== null && fresh !== undefined) {
        void cacheSetJson(key, fresh, ttlSeconds);
    }
    return { data: fresh, cacheHit: false };
}

export async function checkRateLimit(key, limit, windowSeconds, fallbackCheck) {
    if (!client?.isReady) {
        return fallbackCheck();
    }

    const redisKey = `yk:rl:${key}`;
    try {
        const count = await client.incr(redisKey);
        if (count === 1) {
            await client.expire(redisKey, windowSeconds);
        } else {
            const ttl = await client.ttl(redisKey);
            if (ttl === -1) {
                await client.expire(redisKey, windowSeconds);
            }
        }
        return count <= limit;
    } catch (err) {
        logRedisError(`RateLimit ${key} failed`, err);
        return fallbackCheck();
    }
}

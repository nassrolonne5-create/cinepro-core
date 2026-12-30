import crypto from 'node:crypto';

export interface DurableMediaContext {
    type: 'movie' | 'tv';
    tmdbId: string;
    season?: number;
    episode?: number;
}

export interface DurableProxyTarget {
    url: string;
    headers: Record<string, string>;
}

interface DurableLatestTarget extends DurableProxyTarget {
    expiresAt: number | null;
    updatedAt: number;
}

export interface DurableEntry extends DurableMediaContext {
    id: string;
    key: string;
    mediaKey: string;
    media: DurableMediaContext;
    providerId: string;
    providerName: string;
    server: string;
    url: string;
    headers: Record<string, string>;
    expiresAt: number | null;
    lastSyncedAt: number;
    lastRefreshAttemptAt: number;
}

const EXPIRY_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const IMMINENT_EXPIRY_MS = 30 * 1000;
const MEDIA_REFRESH_COOLDOWN_MS = 45 * 1000;
const ENTRY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DURABLE_ENTRIES = 50000;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;

const entries = new Map<string, DurableEntry>();
const entriesByKey = new Map<string, Set<string>>();
const latestTargets = new Map<string, DurableLatestTarget>();
const mediaRefreshInFlight = new Map<string, Promise<void>>();
const mediaRefreshLastAttempt = new Map<string, number>();
let mediaRefresher: ((media: DurableMediaContext) => Promise<unknown>) | null = null;
let lastPruneAt = 0;

function sanitizeHeaders(raw?: Record<string, any>): Record<string, string> {
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [k, v] of Object.entries(raw)) {
        if (v === undefined || v === null) continue;
        const keyLow = k.toLowerCase();
        if (keyLow === 'host' || keyLow === 'content-length' || keyLow === 'connection' || keyLow === 'accept-encoding' || keyLow === 'range') {
            continue;
        }
        const val = String(v).trim();
        if (val) out[k] = val;
    }
    return out;
}

function normalizeEpochMs(value: number): number | null {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1e12 ? value * 1000 : value;
    const now = Date.now();
    if (ms < now - 24 * 60 * 60 * 1000 || ms > now + 30 * 24 * 60 * 60 * 1000) {
        return null;
    }
    return ms;
}

function parseExpiryFromJsonValue(value: any): number | null {
    if (value == null) return null;
    if (typeof value === 'number' || (typeof value === 'string' && /^\d{10,13}$/.test(value))) {
        return normalizeEpochMs(Number(value));
    }
    return null;
}

function decodeTokenJson(rawToken: string): any | null {
    const parts = rawToken.split('.');
    // Try payload part first for JWT-style tokens, then the raw token itself (Polaris-style base64 JSON).
    const candidates = parts.length > 1 ? [parts[1], parts[0]] : [parts[0]];
    for (const part of candidates) {
        if (!part) continue;
        try {
            const padded = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
            const jsonText = Buffer.from(padded, 'base64').toString('utf8');
            if (!jsonText || (!jsonText.startsWith('{') && !jsonText.startsWith('['))) continue;
            return JSON.parse(jsonText);
        } catch {}
    }
    return null;
}

/**
 * Extracts the expiry timestamp embedded in a signed stream URL when present.
 * Supports query params (Expires/expires/exp), base64url/JWT tokens (e.g. Polaris),
 * and epoch path segments (e.g. LMScript AES URLs).
 */
export function inferUrlExpiryMs(rawUrl: string): number | null {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    try {
        const parsed = new URL(rawUrl);
        const expiryKeys = new Set(['expires', 'expire', 'expiry', 'exp', 'expires_at', 'valid_to']);
        for (const [key, raw] of parsed.searchParams.entries()) {
            if (expiryKeys.has(key.toLowerCase()) && /^\d{10,13}$/.test(raw)) {
                const ms = normalizeEpochMs(Number(raw));
                if (ms) return ms;
            }
        }
        const tokenKeys = new Set(['token', 't', 'token_data', 'auth', 'sig', 'signature']);
        for (const [key, raw] of parsed.searchParams.entries()) {
            if (!tokenKeys.has(key.toLowerCase()) || !raw) continue;
            const json = decodeTokenJson(raw);
            const exp = json?.expires ?? json?.expire ?? json?.exp ?? json?.expiry ?? json?.valid_to ?? json?.data?.expires;
            const ms = parseExpiryFromJsonValue(exp);
            if (ms) return ms;
        }
        for (const seg of parsed.pathname.split('/')) {
            if (/^\d{10,13}$/.test(seg)) {
                const ms = normalizeEpochMs(Number(seg));
                if (ms) return ms;
            }
        }
    } catch {}
    return null;
}

function mediaKeyOf(media: DurableMediaContext): string {
    if (media.type === 'tv') {
        const season = Number(media.season || 1) || 1;
        const episode = Number(media.episode || 1) || 1;
        return `tv:${String(media.tmdbId)}:s${season}:e${episode}`;
    }
    return `movie:${String(media.tmdbId)}`;
}

function targetKeyOf(mediaKey: string, providerId: string, server: string): string {
    return `${mediaKey}|${providerId}|${server}`;
}

function pruneDurableEntries(now: number) {
    if (now - lastPruneAt < PRUNE_INTERVAL_MS && entries.size <= MAX_DURABLE_ENTRIES) return;
    lastPruneAt = now;
    for (const [id, entry] of entries) {
        if (now - entry.lastSyncedAt > ENTRY_RETENTION_MS) {
            entries.delete(id);
            const ids = entriesByKey.get(entry.key);
            if (ids) {
                ids.delete(id);
                if (ids.size === 0) entriesByKey.delete(entry.key);
            }
        }
    }
    if (entries.size > MAX_DURABLE_ENTRIES) {
        const sorted = Array.from(entries.values()).sort((a, b) => a.lastSyncedAt - b.lastSyncedAt);
        const removeCount = entries.size - MAX_DURABLE_ENTRIES;
        for (let i = 0; i < removeCount; i++) {
            const entry = sorted[i];
            if (!entry) continue;
            entries.delete(entry.id);
            const ids = entriesByKey.get(entry.key);
            if (ids) {
                ids.delete(entry.id);
                if (ids.size === 0) entriesByKey.delete(entry.key);
            }
        }
    }
    for (const [key, latest] of latestTargets) {
        if (now - latest.updatedAt > 7 * 24 * 60 * 60 * 1000) {
            latestTargets.delete(key);
        }
    }
}

export function setDurableMediaRefresher(fn: ((media: DurableMediaContext) => Promise<unknown>) | null) {
    mediaRefresher = fn;
}

/**
 * Registers an upstream target and returns a stable durable proxy id.
 * The id for a given media/provider/server is reused across re-scrapes and updated in place,
 * so links already handed to clients keep working after tokens expire or URLs rotate.
 */
export function registerDurableSource(args: {
    media: DurableMediaContext;
    providerId: string;
    providerName?: string;
    server: string;
    url: string;
    headers?: Record<string, any>;
}): string {
    const now = Date.now();
    const media: DurableMediaContext = {
        type: args.media.type === 'tv' ? 'tv' : 'movie',
        tmdbId: String(args.media.tmdbId),
        ...(args.media.type === 'tv'
            ? { season: Number(args.media.season || 1) || 1, episode: Number(args.media.episode || 1) || 1 }
            : {})
    };
    const mediaKey = mediaKeyOf(media);
    const providerId = String(args.providerId || 'unknown');
    const server = String(args.server || 'Server');
    const key = targetKeyOf(mediaKey, providerId, server);
    const headers = sanitizeHeaders(args.headers);
    const expiresAt = inferUrlExpiryMs(args.url);
    const latest: DurableLatestTarget = {
        url: args.url,
        headers,
        expiresAt,
        updatedAt: now
    };
    latestTargets.set(key, latest);

    const existingIds = entriesByKey.get(key);
    let canonicalId = '';
    if (existingIds) {
        for (const existingId of existingIds) {
            const existing = entries.get(existingId);
            if (!existing) continue;
            existing.url = args.url;
            existing.headers = { ...headers };
            existing.expiresAt = expiresAt;
            existing.lastSyncedAt = now;
            if (!canonicalId) canonicalId = existingId;
        }
    }
    if (canonicalId) {
        pruneDurableEntries(now);
        return canonicalId;
    }

    let id = '';
    do {
        id = crypto.randomBytes(9).toString('base64url');
    } while (entries.has(id));

    const entry: DurableEntry = {
        id,
        key,
        mediaKey,
        media,
        ...media,
        providerId,
        providerName: String(args.providerName || args.providerId || 'Server'),
        server,
        url: args.url,
        headers: { ...headers },
        expiresAt,
        lastSyncedAt: now,
        lastRefreshAttemptAt: 0
    };
    entries.set(id, entry);
    if (!existingIds) {
        entriesByKey.set(key, new Set([id]));
    } else {
        existingIds.add(id);
    }
    pruneDurableEntries(now);
    return id;
}

export function getDurableEntry(id: string): DurableEntry | undefined {
    return entries.get(id);
}

/**
 * Returns the directory URL that relative references in a manifest are resolved against.
 * Variants/segments under this base stay durable across token or UUID rotations.
 */
export function durableBaseUrl(masterUrl: string): string {
    try {
        const parsed = new URL(masterUrl);
        const basePath = parsed.pathname.endsWith('/')
            ? parsed.pathname
            : parsed.pathname.replace(/[^/]*$/, '');
        return `${parsed.origin}${basePath || '/'}`;
    } catch {
        return masterUrl;
    }
}

/** Resolves a durable relative manifest path against the freshly refreshed master URL. */
export function resolveDurableSubpath(masterUrl: string, relativePath: string): string {
    if (!relativePath) return masterUrl;
    const base = durableBaseUrl(masterUrl);
    try {
        // Strip any accidental leading slash so p= never escapes the master directory.
        const cleanRel = relativePath.replace(/^\/+/, '');
        return new URL(cleanRel, base).toString();
    } catch {
        return masterUrl;
    }
}

function applyLatestTarget(entry: DurableEntry, now: number): boolean {
    const latest = latestTargets.get(entry.key);
    if (!latest) return false;
    const latestExpiry = latest.expiresAt ?? inferUrlExpiryMs(latest.url);
    const latestExpired = latestExpiry != null && latestExpiry <= now + 60 * 1000;
    if (latestExpired) return false;
    // Only apply if another refresh actually produced a newer target; never treat an unchanged entry as refreshed.
    if (latest.updatedAt <= entry.lastSyncedAt && latest.url === entry.url) return false;
    entry.url = latest.url;
    entry.headers = { ...latest.headers };
    entry.expiresAt = latestExpiry;
    entry.lastSyncedAt = now;
    return true;
}

async function refreshEntry(entry: DurableEntry, force: boolean): Promise<boolean> {
    const now = Date.now();
    if (applyLatestTarget(entry, now)) return true;

    let job = mediaRefreshInFlight.get(entry.mediaKey);
    if (!job) {
        if (!mediaRefresher) return false;
        if (now - entry.lastRefreshAttemptAt < (force ? 5 * 1000 : 20 * 1000)) return false;
        const lastMediaAttempt = mediaRefreshLastAttempt.get(entry.mediaKey) || 0;
        if (now - lastMediaAttempt < MEDIA_REFRESH_COOLDOWN_MS) return false;

        entry.lastRefreshAttemptAt = now;
        mediaRefreshLastAttempt.set(entry.mediaKey, now);
        job = (async () => {
            try {
                await mediaRefresher!(entry.media);
            } catch {}
        })();
        mediaRefreshInFlight.set(entry.mediaKey, job);
        job.finally(() => {
            if (mediaRefreshInFlight.get(entry.mediaKey) === job) {
                mediaRefreshInFlight.delete(entry.mediaKey);
            }
        });
    }

    try {
        await new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(finish, 16000);
            job!.then(finish, finish);
        });
    } catch {}

    const after = Date.now();
    if (applyLatestTarget(entry, after)) return true;
    // If the refreshed target now matches the stored entry (same signed URL), the entry was still updated.
    return after - entry.lastSyncedAt < 60 * 1000;
}

export async function resolveDurableProxyTarget(id: string): Promise<DurableProxyTarget> {
    const entry = entries.get(id);
    if (!entry) {
        const err: any = new Error('Durable source not found or expired');
        err.statusCode = 404;
        err.code = 'DURABLE_SOURCE_NOT_FOUND';
        throw err;
    }

    const now = Date.now();
    const expiresAt = entry.expiresAt ?? inferUrlExpiryMs(entry.url);
    if (expiresAt != null && expiresAt <= now + IMMINENT_EXPIRY_MS) {
        await refreshEntry(entry, false);
    } else if (expiresAt != null && expiresAt <= now + EXPIRY_REFRESH_MARGIN_MS) {
        // Refresh in the background while the still-valid URL serves the current request.
        void refreshEntry(entry, false).catch(() => {});
    }
    return { url: entry.url, headers: { ...entry.headers } };
}

export async function forceRefreshDurableProxyTarget(id: string, failedUrl?: string): Promise<DurableProxyTarget> {
    const entry = entries.get(id);
    if (!entry) {
        const err: any = new Error('Durable source not found or expired');
        err.statusCode = 404;
        err.code = 'DURABLE_SOURCE_NOT_FOUND';
        throw err;
    }
    if (!failedUrl || entry.url === failedUrl) {
        await refreshEntry(entry, true);
    }
    return { url: entry.url, headers: { ...entry.headers } };
}

// Test helpers
export function __resetDurableSourcesForTest() {
    entries.clear();
    entriesByKey.clear();
    latestTargets.clear();
    mediaRefreshInFlight.clear();
    mediaRefreshLastAttempt.clear();
    mediaRefresher = null;
    lastPruneAt = 0;
}

export function __getDurableStatsForTest() {
    return {
        entries: entries.size,
        keys: entriesByKey.size,
        latestTargets: latestTargets.size
    };
}

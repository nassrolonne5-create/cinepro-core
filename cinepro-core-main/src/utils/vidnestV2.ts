import crypto from 'node:crypto';
import type { ProviderMediaObject, Source, Subtitle } from '@omss/framework';
import { rivestream, purstream, lmscript, configure } from 'kaizoku-core';
import { getSourceType } from './streamType.js';
import { unwrapAndBuildProxyUrl } from '../providers/rivestream/rivestream.js';
import { decryptMeowTvPayload } from './meowNative.js';

// Ensure kaizoku-core always has a valid TMDB API key configured
try {
    const envKey = process.env.TMDB_API_KEY;
    const tmdbApiKey = (envKey && envKey !== 'fake_key' && envKey !== 'your_tmdb_api_key_here')
        ? envKey
        : '5201b54eb0968700e693a30576d7d4dc';
    configure({ tmdbApiKey });
} catch {}

const PLAYABLE_CACHE_TTL_MS = 2 * 60 * 1000;
const playableCache = new Map<string, { ok: boolean; expiresAt: number }>();
const playableInFlight = new Map<string, Promise<boolean>>();

/**
 * Evicts an upstream URL from the playability cache when the live proxy observes
 * an expired token or terminal HTTP failure (401/403/404/410).
 */
export function invalidatePlayableCache(url: string): void {
    if (!url) return;
    playableCache.delete(url);
}

function hasVideoWrapperSignature(buf: Buffer): boolean {
    if (buf.length < 4) return false;
    // MPEG-TS sync stride or byte 0
    if (buf[0] === 0x47) return true;
    const maxScan = Math.min(buf.length - 189, 512);
    for (let i = 0; i <= maxScan; i++) {
        if (buf[i] === 0x47 && buf[i + 188] === 0x47) return true;
    }
    // Check common PNG wrapper offsets for short chunks
    for (const off of [64, 70, 120]) {
        if (buf.length > off + 1 && buf[0] === 0x89 && buf[1] === 0x50 && buf[off] === 0x47) return true;
    }
    // fMP4 box (ftyp / styp / moof / sidx / moov)
    const maxMp4Scan = Math.min(buf.length - 8, 512);
    for (let i = 0; i <= maxMp4Scan; i++) {
        const tag = buf.toString('ascii', i + 4, i + 8);
        if (tag === 'ftyp' || tag === 'styp' || tag === 'moof' || tag === 'sidx' || tag === 'moov') {
            const boxSize = buf.readUInt32BE(i);
            if (boxSize >= 8 && boxSize <= 64 * 1024 * 1024) return true;
        }
    }
    // Matroska / WebM EBML header
    for (let i = 0; i <= Math.min(buf.length - 4, 64); i++) {
        if (buf[i] === 0x1a && buf[i + 1] === 0x45 && buf[i + 2] === 0xdf && buf[i + 3] === 0xa3) return true;
    }
    return false;
}

async function readBoundedPrefix(res: Response, maxBytes: number = 65536): Promise<Buffer> {
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (total < maxBytes) {
            const { done, value } = await reader.read();
            if (done || !value) break;
            chunks.push(value);
            total += value.byteLength;
            if (total >= maxBytes) {
                try { await reader.cancel(); } catch {}
                break;
            }
        }
    } catch {
        // Return whatever was read before close
    }
    return Buffer.concat(chunks, Math.min(total, maxBytes));
}

/**
 * Verifies in 1–3 hops that an upstream stream or HLS playlist actually yields playable media bytes.
 * Rejects 403/404/410/428/5xx, HTML/JSON error pages, and <= 512B dummy PNGs.
 */
export async function verifyPlayableStream(
    url: string,
    headers: Record<string, string> = {},
    timeoutMs: number = 3500
): Promise<boolean> {
    if (!url || !isCleanEnglishStream(url)) return false;
    const now = Date.now();
    const cached = playableCache.get(url);
    if (cached && cached.expiresAt > now) return cached.ok;
    if (playableInFlight.has(url)) return playableInFlight.get(url)!;

    let transientFailure = false;
    const job = (async () => {
        const reqHeaders: Record<string, string> = {
            'User-Agent': DEFAULT_UA,
            ...headers
        };
        const effectiveTimeout = Math.max(timeoutMs, 4800);
        const controller = new AbortController();
        const timer = setTimeout(() => {
            transientFailure = true;
            controller.abort();
        }, effectiveTimeout);

        const fetchOnceRetry = async (target: string, init: RequestInit): Promise<Response> => {
            try {
                const first = await fetch(target, { ...init, redirect: 'follow', signal: controller.signal });
                if (first.status === 429 || first.status >= 500) {
                    try { await first.body?.cancel(); } catch {}
                    await new Promise((r) => setTimeout(r, 150));
                    return await fetch(target, { ...init, redirect: 'follow', signal: controller.signal });
                }
                return first;
            } catch (err: any) {
                if (err?.name === 'AbortError' || controller.signal.aborted) throw err;
                await new Promise((r) => setTimeout(r, 120));
                return await fetch(target, { ...init, redirect: 'follow', signal: controller.signal });
            }
        };

        try {
            const looksPlaylist = /\.(m3u8|mpd)(\?|$)|master\.txt|index\.txt|playlist\.txt/i.test(url);
            let res = await fetchOnceRetry(url, {
                headers: looksPlaylist ? reqHeaders : { ...reqHeaders, Range: 'bytes=0-4096' }
            });
            if (res.status === 416 && !looksPlaylist) {
                try { await res.body?.cancel(); } catch {}
                res = await fetchOnceRetry(url, { headers: reqHeaders });
            }
            if (!res.ok) {
                if (res.status === 429 || res.status >= 500) transientFailure = true;
                try { await res.body?.cancel(); } catch {}
                return false;
            }
            const ctype = (res.headers.get('content-type') || '').toLowerCase();

            const buf = await readBoundedPrefix(res, 32768);
            if (buf.length === 0) {
                transientFailure = true;
                return false;
            }

            const headStr = buf.subarray(0, 64).toString('utf8');
            if (headStr.includes('<html') || headStr.includes('<!DOCTYPE') || headStr.includes('WRONG HASH')) {
                return false;
            }

            // Check if HLS playlist -> follow master -> variant -> 1st segment
            if (headStr.trimStart().startsWith('#EXT')) {
                let text = buf.toString('utf8');
                let baseUrl = res.url || url;

                if (text.includes('#EXT-X-STREAM-INF')) {
                    const variantLine = text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
                    if (!variantLine) return false;
                    const variantUrl = new URL(variantLine, baseUrl).toString();
                    if (!isCleanEnglishStream(variantUrl)) return false;
                    const vRes = await fetchOnceRetry(variantUrl, { headers: reqHeaders });
                    if (!vRes.ok) {
                        if (vRes.status === 429 || vRes.status >= 500) transientFailure = true;
                        try { await vRes.body?.cancel(); } catch {}
                        return false;
                    }
                    const vBuf = await readBoundedPrefix(vRes, 16384);
                    text = vBuf.toString('utf8');
                    baseUrl = vRes.url || variantUrl;
                    if (!text.includes('#EXT')) return false;
                }

                // Follow first segment (or init map) from media playlist; use Range header so 4K fMP4 segments respond fast
                let segLine = text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
                if (!segLine) {
                    const mapMatch = text.match(/#EXT-X-MAP:[^\n]*URI="([^"]+)"/i);
                    if (mapMatch?.[1]) segLine = mapMatch[1];
                }
                if (!segLine) return false;
                const segUrl = new URL(segLine, baseUrl).toString();
                if (!isCleanEnglishStream(segUrl)) return false;

                let sRes = await fetchOnceRetry(segUrl, { headers: { ...reqHeaders, Range: 'bytes=0-4096' } });
                if (sRes.status === 416) {
                    try { await sRes.body?.cancel(); } catch {}
                    sRes = await fetchOnceRetry(segUrl, { headers: reqHeaders });
                }
                if (!sRes.ok) {
                    if (sRes.status === 429 || sRes.status >= 500) transientFailure = true;
                    try { await sRes.body?.cancel(); } catch {}
                    return false;
                }
                const sType = (sRes.headers.get('content-type') || '').toLowerCase();
                if (sType.includes('text/html') || sType.includes('application/json')) {
                    try { await sRes.body?.cancel(); } catch {}
                    return false;
                }
                const sBuf = await readBoundedPrefix(sRes, 2048);
                if (sBuf.length <= 512 && sBuf[0] === 0x89 && sBuf[1] === 0x50 && !hasVideoWrapperSignature(sBuf)) {
                    return false;
                }
                return sBuf.length > 0;
            }

            if (ctype.includes('text/html') || ctype.includes('application/json')) {
                return false;
            }

            // Reject 70-byte / small dummy PNGs or fake HTML pages on direct binary endpoints
            if (buf.length <= 512 && buf[0] === 0x89 && buf[1] === 0x50 && !hasVideoWrapperSignature(buf)) {
                return false;
            }
            return true;
        } catch {
            transientFailure = true;
            return false;
        } finally {
            clearTimeout(timer);
        }
    })();

    playableInFlight.set(url, job);
    try {
        const ok = await job;
        // Never poison negative cache on transient timeouts, network errors, or 429/5xx bursts
        if (ok || !transientFailure) {
            playableCache.set(url, {
                ok,
                expiresAt: Date.now() + (ok ? PLAYABLE_CACHE_TTL_MS : 20 * 1000)
            });
        }
        return ok;
    } finally {
        playableInFlight.delete(url);
    }
}

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const ENC_DEC_API = 'https://enc-dec.app/api';

const VIDNEST_V2_SECRET = 'K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2';
const VIDNEST_BASE = 'https://promox.vidnest.fun';
const VIDNEST_HEADERS = {
    'User-Agent': DEFAULT_UA,
    'Accept': 'application/json, */*',
    'Origin': 'https://vidnest.fun',
    'Referer': 'https://vidnest.fun/'
};

const CACHE_TTL_MS = 150 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const upstreamCache = new Map<string, { data: any; expiresAt: number }>();
const negativeCache = new Map<string, number>();
const inFlightMap = new Map<string, Promise<any>>();
const inFlightPartialMap = new Map<string, any>();

/**
 * Clears cached resolver output for a title so a durable-proxy refresh obtains newly signed URLs.
 * Also clears verification memoization to avoid accepting an expired URL from the positive cache.
 */
export function invalidateResolverCachesForMedia(media: { tmdbId?: string | number; type?: string }): void {
    const id = String(media?.tmdbId || '').trim();
    if (!id) return;
    const type = media?.type === 'tv' ? 'tv' : 'movie';
    const needles = [`${type}:${id}`, `${type}/${id}`, `/${type}/${id}`, `:${id}`];
    for (const key of Array.from(upstreamCache.keys())) {
        if (needles.some((needle) => key.includes(needle))) upstreamCache.delete(key);
    }
    for (const key of Array.from(negativeCache.keys())) {
        if (needles.some((needle) => key.includes(needle))) negativeCache.delete(key);
    }
    for (const key of Array.from(inFlightPartialMap.keys())) {
        if (needles.some((needle) => key.includes(needle))) inFlightPartialMap.delete(key);
    }
    playableCache.clear();
}

function getOrCreateSharedPartial<P>(key: string, create: () => P): P {
    let existing = inFlightPartialMap.get(key);
    if (!existing) {
        existing = create();
        inFlightPartialMap.set(key, existing);
    }
    return existing as P;
}

async function cachedSingleFlight<T>(
    key: string,
    fetcher: () => Promise<T>,
    shouldCache: (val: T) => boolean,
    ttlMs: number = CACHE_TTL_MS
): Promise<T> {
    const now = Date.now();
    const cached = upstreamCache.get(key);
    if (cached && cached.expiresAt > now) {
        return cached.data as T;
    }
    const negUntil = negativeCache.get(key);
    if (negUntil && negUntil > now) {
        return null as unknown as T;
    }
    if (inFlightMap.has(key)) {
        return inFlightMap.get(key)! as Promise<T>;
    }
    const promise = (async () => {
        try {
            const result = await fetcher();
            if (shouldCache(result)) {
                upstreamCache.set(key, { data: result, expiresAt: Date.now() + ttlMs });
                negativeCache.delete(key);
            }
            return result;
        } finally {
            inFlightMap.delete(key);
            inFlightPartialMap.delete(key);
        }
    })();
    inFlightMap.set(key, promise);
    return promise;
}

export function getMediaSeasonEpisode(media: ProviderMediaObject): { season: number; episode: number } {
    const season = Number((media as any).season || (media as any).s || 1) || 1;
    const episode = Number((media as any).episode || (media as any).e || 1) || 1;
    (media as any).season = season;
    (media as any).episode = episode;
    (media as any).s = season;
    (media as any).e = episode;
    return { season, episode };
}

export function withVidnestNonce(url: string): string {
    const nonce = crypto.randomBytes(16).toString('base64url');
    return `${url}${url.includes('?') ? '&' : '?'}_n=${encodeURIComponent(nonce)}`;
}

export function decryptVidnestV2(d: string, n: string): any {
    const key = crypto.createHash('sha256').update(`${n}|${VIDNEST_V2_SECRET}`).digest();
    const raw = Buffer.from(d, 'base64url');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const ciphertext = raw.subarray(12, raw.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(dec);
}

const VIDNEST_ALPHABET = 'RB0fpH8ZEyVLkv7c2i6MAJ5u3IKFDxlS1NTsnGaqmXYdUrtzjwObCgQP94hoeW+/=';
const LEGACY_MAP: Record<string, number> = {};
for (let i = 0; i < VIDNEST_ALPHABET.length; i++) LEGACY_MAP[VIDNEST_ALPHABET[i]] = i;

function decodeLegacyVidnestBase64(input: string): string {
    let padded = input;
    const mod = padded.length % 4;
    if (mod !== 0) padded += '='.repeat(4 - mod);
    const bytes: number[] = [];
    for (let i = 0; i < padded.length; i += 4) {
        const chunk = padded.slice(i, i + 4);
        const c0 = LEGACY_MAP[chunk[0]] ?? 64;
        const c1 = LEGACY_MAP[chunk[1]] ?? 64;
        const c2 = chunk[2] === '=' ? 64 : (LEGACY_MAP[chunk[2]] ?? 64);
        const c3 = chunk[3] === '=' ? 64 : (LEGACY_MAP[chunk[3]] ?? 64);
        bytes.push(((c0 << 2) | (c1 >> 4)) & 0xff);
        if (c2 !== 64) bytes.push((((c1 & 0x0f) << 4) | (c2 >> 2)) & 0xff);
        if (c3 !== 64) bytes.push((((c2 & 0x03) << 6) | c3) & 0xff);
    }
    return Buffer.from(bytes).toString('utf8');
}

export function isCleanEnglishStream(url: string, server: string = '', quality: string = ''): boolean {
    const u = (url || '').toLowerCase();
    const s = (server || '').toLowerCase();
    const q = (quality || '').toLowerCase();
    if (!u || (!u.startsWith('http://') && !u.startsWith('https://'))) return false;
    const isHlsTxt = u.includes('master.txt') || u.includes('index.txt') || u.includes('playlist.txt') || u.includes('/hls');
    if (
        u.includes('boomchick') ||
        u.includes('cf.streamflixserver') ||
        u.includes('goodstream.cc') ||
        u.includes('cheaptruckrepairs') ||
        u.includes('rousav.tech') ||
        u.includes('onlinevisibilitysystem.site') ||
        u.includes('highperformanceread.com') ||
        u.includes('aoneroom.com') ||
        u.includes('animanga.fun') ||
        u.includes('tiktoks') ||
        u.includes('480ptvseries') ||
        u.includes('neward.cyou') ||
        u.includes('4pa.top') ||
        u.includes('professionaladvisory.sbs') ||
        u.includes('staticreverie.site') ||
        u.includes('halcyoncreative.site') ||
        u.includes('homechefrecipes.sbs') ||
        u.includes('individualbranding.cyou') ||
        u.includes('1pew8ds6mlrojkhtyw9.shop') ||
        u.includes('onlinecoursecreator.sbs') ||
        u.includes('aurorionacademy.site') ||
        u.includes('boltx.stream') ||
        u.includes('bestx.stream') ||
        u.includes('appnumber.top') ||
        u.includes('steman.cyou') ||
        u.includes('.ngcloud.app') ||
        u.includes('hakunaymatata.com') ||
        u.includes('suprox.xpass.top') ||
        u.includes('m4mb.1x2.space') ||
        u.includes('cfbw.p2l.workers.dev') ||
        u.includes('fetch8.flixcloud.cc') ||
        u.includes('vercetti.org') ||
        u.includes('wetki450sit.com') ||
        u.includes('workerscloud32.workers.dev') ||
        u.includes('paretocdn.site') ||
        u.includes('willowgrovelearning.store') ||
        u.includes('maplebrookdesignstudio.shop') ||
        u.includes('hlnom.com') ||
        u.includes('klnwm.com') ||
        u.includes('ailok.pe') ||
        u.includes('fzmovies.net') ||
        ((u.endsWith('.txt') || u.includes('.txt?')) && !isHlsTxt) ||
        s.includes('vanguard') ||
        s.includes('apogee') ||
        q.includes('hindi') || q.includes('tamil') || q.includes('telugu') || q.includes('punjabi') || q.includes('dublado') || q.includes('latino') || q.includes('kannada') || q.includes('bengali') ||
        s.includes('hindi') || s.includes('tamil') || s.includes('telugu') || s.includes('punjabi') || s.includes('dublado') || s.includes('latino') || s.includes('kannada') || s.includes('bengali')
    ) {
        return false;
    }
    return true;
}

export function mergeProviderSources(...sourceLists: Array<Source[] | undefined | null>): Source[] {
    const out: Source[] = [];
    const seen = new Set<string>();
    for (const list of sourceLists) {
        if (!Array.isArray(list)) continue;
        for (const src of list) {
            if (!src?.url) continue;
            const key = `${src.url}::${src.server || ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(src);
        }
    }
    return out;
}

/**
 * Runs stream verification checks concurrently and collects every passing item
 * completed before `maxWaitMs`, preventing one slow CDN check from discarding fast ones.
 */
export async function collectVerifiedSources<T>(
    checks: Array<Promise<T | null | undefined>>,
    maxWaitMs: number = 4500
): Promise<T[]> {
    if (checks.length === 0) return [];
    const verified: T[] = [];
    const wrapped = checks.map((p) =>
        Promise.resolve(p)
            .then((item) => {
                if (item) verified.push(item);
            })
            .catch(() => {})
    );
    const effectiveWait = Math.max(maxWaitMs, 4500);
    await Promise.race([
        Promise.allSettled(wrapped),
        new Promise<void>((resolve) => setTimeout(resolve, effectiveWait))
    ]);
    return verified;
}

/**
 * Runs multiple async source-producing tasks concurrently up to `timeoutMs`,
 * incrementally collecting every task that completes before the deadline
 * instead of discarding partial results when one slow engine times out.
 */
export async function collectProviderTasks(
    tasks: Array<Promise<{ sources?: Source[]; subtitles?: Subtitle[] } | Source[] | null | undefined>>,
    timeoutMs: number = 7500
): Promise<{ sources: Source[]; subtitles: Subtitle[]; diagnostics: any[] }> {
    const sourceBatches: Source[][] = [];
    const subtitles: Subtitle[] = [];
    const seenSubs = new Set<string>();

    const wrapped = tasks.map((task) =>
        Promise.resolve(task)
            .then((res) => {
                if (!res) return;
                if (Array.isArray(res)) {
                    if (res.length > 0) sourceBatches.push(res);
                    return;
                }
                if (Array.isArray(res.sources) && res.sources.length > 0) {
                    sourceBatches.push(res.sources);
                }
                if (Array.isArray(res.subtitles)) {
                    for (const sub of res.subtitles) {
                        if (sub?.url && !seenSubs.has(sub.url)) {
                            seenSubs.add(sub.url);
                            subtitles.push(sub);
                        }
                    }
                }
            })
            .catch(() => {})
    );

    const effectiveTimeout = Math.max(timeoutMs, 7500);
    await Promise.race([
        Promise.allSettled(wrapped),
        new Promise<void>((resolve) => setTimeout(resolve, effectiveTimeout))
    ]);

    return {
        sources: mergeProviderSources(...sourceBatches),
        subtitles,
        diagnostics: []
    };
}

export interface VidnestBackendSpec {
    name: string;
    path: string;
}

// Verified HTTP 200/206 playable promox.vidnest.fun backends
export const DEFAULT_VIDNEST_BACKENDS: VidnestBackendSpec[] = [
    { name: 'FlixHQ', path: 'flixhq' },
    { name: 'Direct MKV', path: 'vidzee' }
];

const HEALTHY_FALLBACK_PATHS = ['flixhq', 'vidzee'] as const;

export function normalizeVidnestBackendPath(path: string, providerId: string): string {
    // rpmvid, moviesapi, nextgencloudfabric, onehd, hollymoviehd, yflix return 502;
    // ophim wraps blocked hakunaymatata/aoneroom (429); vidlink returns dead ailok.pe/hakunaymatata; allmovies is Hindi; rogflix is promo; klikxxi is non-English
    if (
        path === 'rpmvid' ||
        path === 'ophim' ||
        path === 'nextgencloudfabric' ||
        path === 'onehd' ||
        path === 'vidlink' ||
        path === 'hollymoviehd' ||
        path === 'allmovies' ||
        path === 'moviesapi' ||
        path === 'yflix' ||
        path === 'rogflix' ||
        path === 'klikxxi'
    ) {
        let hash = 0;
        for (let i = 0; i < providerId.length; i++) {
            hash = ((hash << 5) - hash + providerId.charCodeAt(i)) | 0;
        }
        return HEALTHY_FALLBACK_PATHS[Math.abs(hash) % HEALTHY_FALLBACK_PATHS.length];
    }
    return path;
}

async function fetchVidnestBackendRaw(path: string, segment: string, timeoutMs: number): Promise<any | null> {
    const cacheKey = `vidnestv2:${path}:${segment}`;
    const sharedPromise = cachedSingleFlight(
        cacheKey,
        async () => {
            for (let attempt = 0; attempt < 2; attempt++) {
                if (attempt > 0) {
                    await new Promise((r) => setTimeout(r, 120));
                }
                try {
                    const reqUrl = withVidnestNonce(`${VIDNEST_BASE}/${path}/${segment}`);
                    const res = await fetch(reqUrl, {
                        headers: VIDNEST_HEADERS,
                        signal: AbortSignal.timeout(attempt === 0 ? 4500 : 2800)
                    });
                    if (!res.ok) {
                        // Cache only permanent 403/404/410; retry transient 5xx without poisoning negativeCache
                        if (res.status === 404 || res.status === 410 || res.status === 403) {
                            negativeCache.set(cacheKey, Date.now() + NEGATIVE_CACHE_TTL_MS);
                            return null;
                        }
                        continue;
                    }
                    const json = (await res.json()) as any;
                    if (!json) continue;

                    let data: any = json;
                    if (json.v === 2 && typeof json.d === 'string' && typeof json.n === 'string') {
                        data = decryptVidnestV2(json.d, json.n);
                    } else if (json.encrypted && typeof json.data === 'string') {
                        const raw = decodeLegacyVidnestBase64(json.data);
                        data = typeof raw === 'string' ? JSON.parse(raw) : raw;
                    } else if (json.data) {
                        data = typeof json.data === 'string' ? JSON.parse(json.data) : json.data;
                    }
                    if (data && typeof data === 'object' && (data.url || (Array.isArray(data.streams) && data.streams.length > 0) || (Array.isArray(data.sources) && data.sources.length > 0))) {
                        return data;
                    }
                } catch {}
            }
            return null;
        },
        (val) => Boolean(val && (val.url || (Array.isArray(val.streams) && val.streams.length > 0) || (Array.isArray(val.sources) && val.sources.length > 0)))
    );

    const callerTimeout = Math.min(Math.max(timeoutMs, 5000), 7000);
    return Promise.race([
        sharedPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), callerTimeout))
    ]);
}

/**
 * Resolves streams from new.vidnest.fun using v2 nonce signing & AES-256-GCM decryption.
 */
export async function resolveVidnestV2(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    backends: VidnestBackendSpec[] = DEFAULT_VIDNEST_BACKENDS,
    timeoutMs: number = 5500
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segment = media.type === 'tv'
        ? `tv/${media.tmdbId}/${season}/${episode}`
        : `movie/${media.tmdbId}`;

    const sources: Source[] = [];
    const subtitles: Subtitle[] = [];
    const seenUrls = new Set<string>();

    const normalizedBackends: VidnestBackendSpec[] = [];
    const seenPaths = new Set<string>();
    for (const b of backends) {
        const mappedPath = normalizeVidnestBackendPath(b.path, providerId);
        if (seenPaths.has(mappedPath)) continue;
        seenPaths.add(mappedPath);
        normalizedBackends.push({ name: b.name, path: mappedPath });
    }
    // Ensure flixhq (4K/1080p/720p packed HLS on Movies & TV) and vidzee (Direct MKV on Movies) are queried
    if (!seenPaths.has('flixhq')) {
        seenPaths.add('flixhq');
        normalizedBackends.push({ name: 'FlixHQ', path: 'flixhq' });
    }
    if (media.type === 'movie' && !seenPaths.has('vidzee')) {
        seenPaths.add('vidzee');
        normalizedBackends.push({ name: 'Direct MKV', path: 'vidzee' });
    }

    const backendWork = Promise.allSettled(normalizedBackends.map(async (b) => {
        try {
            const data = await fetchVidnestBackendRaw(b.path, segment, timeoutMs);
            if (!data || typeof data !== 'object') return;

            if (Array.isArray(data.subtitles)) {
                for (const sub of data.subtitles) {
                    if (sub?.url && typeof sub.url === 'string' && sub.url.startsWith('http')) {
                        subtitles.push({
                            url: sub.url,
                            language: (sub.lang || sub.language || 'en').slice(0, 2).toLowerCase(),
                            label: sub.lang || sub.label || 'English',
                            format: sub.url.endsWith('.srt') ? 'srt' : 'vtt'
                        } as Subtitle);
                    }
                }
            }

            const hasPackedVariantList = (packedUrl: string): boolean => {
                if (!packedUrl.includes('/hls/')) return false;
                try {
                    const b64Part = packedUrl.split('/hls/')[1]?.split('/')[0];
                    if (!b64Part) return false;
                    const decodedInner = JSON.parse(Buffer.from(b64Part, 'base64url').toString('utf8'));
                    return Array.isArray(decodedInner?.v) && decodedInner.v.length > 0;
                } catch {
                    return false;
                }
            };

            const pushPackedHlsVariants = async (packedUrl: string) => {
                if (!packedUrl.includes('/hls/')) return;
                try {
                    const b64Part = packedUrl.split('/hls/')[1]?.split('/')[0];
                    if (!b64Part) return;
                    const decodedInner = JSON.parse(Buffer.from(b64Part, 'base64url').toString('utf8'));
                    const innerHeaders = decodedInner?.h || {};
                    if (Array.isArray(decodedInner?.v)) {
                        await Promise.allSettled(decodedInner.v.map(async (v: any) => {
                            if (v?.u && isCleanEnglishStream(v.u, b.name, v.q) && !seenUrls.has(v.u)) {
                                seenUrls.add(v.u);
                                if (!(await verifyPlayableStream(v.u, innerHeaders, 2800))) return;
                                const qLabel = v.q === '2160p' ? '4K' : (v.q || '1080p');
                                const sLabel = `${b.name} ${qLabel}`;
                                const proxied = createProxyFn(v.u, innerHeaders);
                                sources.push({
                                    url: proxied,
                                    quality: qLabel,
                                    type: 'hls',
                                    server: sLabel,
                                    audioTracks: [{ language: 'en', label: 'English' }],
                                    provider: {
                                        name: `${providerName} (${sLabel})`,
                                        id: `${providerId}-${b.path}-${qLabel.toLowerCase()}`
                                    }
                                });
                            }
                        }));
                    }
                } catch {}
            };

            if (typeof data.url === 'string' && isCleanEnglishStream(data.url, b.name, data.quality)) {
                const isPacked = hasPackedVariantList(data.url);
                const tasks: Array<Promise<any>> = [pushPackedHlsVariants(data.url)];
                if (!isPacked && !seenUrls.has(data.url)) {
                    seenUrls.add(data.url);
                    tasks.push((async () => {
                        const ok = await verifyPlayableStream(data.url, data.headers || {}, 3400);
                        if (ok) {
                            const forceMimeProxy = /money-\d+\.workers\.dev|hscow\.com|fcxmb\.com|cursed\.st|ferb\.st|lightspeed\.st|bright67\.online|1x2\.space/i.test(data.url);
                            const finalUrl = (!data.url.toLowerCase().includes('streamflixserver.site') && (forceMimeProxy || (data.headers && Object.keys(data.headers).length > 0)))
                                ? createProxyFn(data.url, data.headers || {})
                                : data.url;
                            sources.push({
                                url: finalUrl,
                                quality: data.quality && data.quality !== 'auto' ? data.quality : '1080p',
                                type: getSourceType(data.url, data.type === 'hls' || data.url.includes('.m3u8') || data.url.includes('/hls/')),
                                server: b.name,
                                audioTracks: [{ language: 'en', label: 'English' }],
                                provider: {
                                    name: `${providerName} (${b.name})`,
                                    id: `${providerId}-${b.path}`
                                }
                            });
                        }
                    })());
                }
                await Promise.allSettled(tasks);
            }

            const streamArr = Array.isArray(data.streams)
                ? data.streams
                : (Array.isArray(data.sources) ? data.sources : []);

            await Promise.allSettled(streamArr.map(async (s: any, rawIdx: number) => {
                const rawUrl = s?.url || s?.file || s?.link;
                const q = s?.quality || s?.language || '1080p';
                if (!rawUrl || !isCleanEnglishStream(rawUrl, b.name, q)) return;
                const isPacked = hasPackedVariantList(rawUrl);
                const tasks: Array<Promise<any>> = [pushPackedHlsVariants(rawUrl)];
                if (!isPacked && !seenUrls.has(rawUrl)) {
                    seenUrls.add(rawUrl);
                    tasks.push((async () => {
                        const sHeaders = s.headers || data.headers || {};
                        if (await verifyPlayableStream(rawUrl, sHeaders, 3400)) {
                            const forceMimeProxy = /money-\d+\.workers\.dev|hscow\.com|fcxmb\.com|cursed\.st|ferb\.st|lightspeed\.st|bright67\.online|1x2\.space/i.test(rawUrl);
                            const finalUrl = (!rawUrl.toLowerCase().includes('streamflixserver.site') && (forceMimeProxy || Object.keys(sHeaders).length > 0))
                                ? createProxyFn(rawUrl, sHeaders)
                                : rawUrl;
                            const sLabel = rawIdx === 0 ? b.name : `${b.name} ${rawIdx + 1}`;
                            sources.push({
                                url: finalUrl,
                                quality: q === 'auto' ? '1080p' : q,
                                type: getSourceType(rawUrl, s.type === 'hls' || rawUrl.includes('.m3u8') || rawUrl.includes('/hls/')),
                                server: sLabel,
                                audioTracks: [{ language: 'en', label: 'English' }],
                                provider: {
                                    name: `${providerName} (${sLabel})`,
                                    id: `${providerId}-${b.path}-${rawIdx + 1}`
                                }
                            });
                        }
                    })());
                }
                await Promise.allSettled(tasks);
            }));
        } catch {}
    }));

    const deadlineMs = Math.min(Math.max(timeoutMs, 6800), 7500);
    await Promise.race([
        backendWork,
        new Promise<void>((resolve) => setTimeout(resolve, deadlineMs))
    ]);

    return { sources: [...sources], subtitles: [...subtitles] };
}

/**
 * Resolves native fast VidLink streams (vidlink.pro/api/b/ via enc-vidlink, ~150ms).
 */
export async function resolveVidlinkNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 3200
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const VL_HEADERS = {
        'User-Agent': DEFAULT_UA,
        'Referer': 'https://vidlink.pro/',
        'Origin': 'https://vidlink.pro'
    };

    const sharedPromise = cachedSingleFlight(
        `vidlink:${segmentKey}`,
        async () => {
            for (let attempt = 0; attempt < 2; attempt++) {
                if (attempt > 0) {
                    await new Promise((r) => setTimeout(r, 150));
                }
                try {
                    const encRes = await fetch(`${ENC_DEC_API}/enc-vidlink?text=${encodeURIComponent(String(media.tmdbId))}`, {
                        headers: VL_HEADERS,
                        signal: AbortSignal.timeout(3000)
                    });
                    if (!encRes.ok) continue;
                    const encData = (await encRes.json()) as any;
                    const encId = encData?.result;
                    if (!encId) continue;

                    const endpoint = media.type === 'tv'
                        ? `https://vidlink.pro/api/b/tv/${encId}/${season}/${episode}`
                        : `https://vidlink.pro/api/b/movie/${encId}`;

                    const streamRes = await fetch(endpoint, {
                        headers: VL_HEADERS,
                        signal: AbortSignal.timeout(3500)
                    });
                    if (!streamRes.ok) continue;
                    const data = (await streamRes.json()) as any;
                    if (data?.stream && (data.stream.qualities || data.stream.playlist)) {
                        return data.stream;
                    }
                } catch {}
            }
            return null;
        },
        (val) => Boolean(val && (val.qualities || val.playlist))
    );

    const stream = await Promise.race([
        sharedPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 2400), 4500)))
    ]);

    const sources: Source[] = [];
    const subtitles: Subtitle[] = [];
    if (!stream) return { sources, subtitles };

    const candidateChecks: Array<Promise<Source | null>> = [];

    if (stream.qualities && typeof stream.qualities === 'object') {
        const entries = Object.entries(stream.qualities) as [string, any][];
        entries.sort((a, b) => (parseInt(b[0], 10) || 0) - (parseInt(a[0], 10) || 0));
        for (const [q, details] of entries) {
            if (details?.url && isCleanEnglishStream(details.url, 'Direct', q)) {
                candidateChecks.push((async () => {
                    const ok = await verifyPlayableStream(details.url, VL_HEADERS, 2200);
                    if (!ok) return null;
                    const qLabel = q.includes('p') ? q : `${q}p`;
                    return {
                        url: details.url,
                        quality: qLabel,
                        type: getSourceType(details.url, details.type === 'hls' || details.url.includes('.m3u8')),
                        server: `Direct ${qLabel}`,
                        audioTracks: [{ language: 'en', label: 'English' }],
                        provider: {
                            name: `${providerName} (Direct ${qLabel})`,
                            id: `${providerId}-direct-${qLabel.toLowerCase()}`
                        }
                    } as Source;
                })());
            }
        }
    }

    if (typeof stream.playlist === 'string' && isCleanEnglishStream(stream.playlist, 'HLS Master')) {
        const plUrl = stream.playlist;
        candidateChecks.push((async () => {
            const ok = await verifyPlayableStream(plUrl, VL_HEADERS, 2200);
            if (!ok) return null;
            return {
                url: createProxyFn(plUrl, VL_HEADERS),
                quality: '1080p',
                type: 'hls',
                server: 'HLS Master',
                audioTracks: [{ language: 'en', label: 'English' }],
                provider: {
                    name: `${providerName} (HLS Master)`,
                    id: `${providerId}-hls`
                }
            } as Source;
        })());
    }

    const settledSources = await Promise.all(candidateChecks);
    for (const s of settledSources) {
        if (s) sources.push(s);
    }

    if (Array.isArray(stream.captions)) {
        for (const sub of stream.captions) {
            if (sub?.url && typeof sub.url === 'string' && sub.url.startsWith('http')) {
                subtitles.push({
                    url: sub.url,
                    language: (sub.language || 'en').slice(0, 2).toLowerCase(),
                    label: sub.language || 'English',
                    format: sub.type === 'srt' || sub.url.endsWith('.srt') ? 'srt' : 'vtt'
                } as Subtitle);
            }
        }
    }

    return { sources, subtitles };
}

/**
 * Resolves native CineJoy / Wing.st 4K/1080p HLS streams (Light, Nebula, Sirius, Polaris).
 */
let cachedCinejoyServers: { list: Array<{ name: string; is4k: boolean }>; expiresAt: number } | null = null;

async function getCinejoyServerList(): Promise<Array<{ name: string; is4k: boolean }>> {
    const now = Date.now();
    if (cachedCinejoyServers && cachedCinejoyServers.expiresAt > now) {
        return cachedCinejoyServers.list;
    }
    const fallback = [
        { name: 'Solara', is4k: false },
        { name: 'Light', is4k: true },
        { name: 'Nebula', is4k: false },
        { name: 'Polaris', is4k: false }
    ];
    try {
        const res = await fetch('https://api2.wing.st/servers', {
            headers: {
                'Accept': '*/*',
                'Origin': 'https://cinejoy.pk',
                'Referer': 'https://cinejoy.pk/',
                'User-Agent': DEFAULT_UA
            },
            signal: AbortSignal.timeout(2500)
        });
        if (res.ok) {
            const json = (await res.json()) as any;
            const rawList = Array.isArray(json) ? json : (Array.isArray(json?.servers) ? json.servers : []);
            if (rawList.length > 0) {
                const list = rawList
                    .filter((s: any) => s?.name && s.status !== 'down')
                    .map((s: any) => ({ name: String(s.name), is4k: Boolean(s['4k']) }));
                if (list.length > 0) {
                    cachedCinejoyServers = { list, expiresAt: now + 15 * 60 * 1000 };
                    return list;
                }
            }
        }
    } catch {}
    cachedCinejoyServers = { list: fallback, expiresAt: now + 5 * 60 * 1000 };
    return fallback;
}

// Native Cinejoy (api2.wing.st) request sealing via their public crush.wasm + AES-256-GCM response decryption.
// This replaces the flaky third-party enc-dec.app dependency and resolves in ~150-500ms.
let cinejoyWasmPromise: Promise<any> | null = null;

async function getCinejoyWasm(): Promise<any> {
    if (!cinejoyWasmPromise) {
        cinejoyWasmPromise = (async () => {
            const res = await fetch('https://api2.wing.st/crush.wasm', {
                headers: {
                    'Accept': '*/*',
                    'Origin': 'https://cinejoy.pk',
                    'Referer': 'https://cinejoy.pk/',
                    'User-Agent': DEFAULT_UA
                },
                signal: AbortSignal.timeout(6000)
            });
            if (!res.ok) throw new Error(`crush.wasm HTTP ${res.status}`);
            const bytes = new Uint8Array(await res.arrayBuffer());
            const WB = (globalThis as any).WebAssembly;
            const instantiated = await WB.instantiate(bytes, {});
            const exportsObj = instantiated?.instance?.exports || instantiated?.exports;
            if (
                !exportsObj ||
                typeof exportsObj.alloc !== 'function' ||
                typeof exportsObj.dealloc !== 'function' ||
                typeof exportsObj.seal_request !== 'function' ||
                !exportsObj.memory
            ) {
                throw new Error('Invalid Cinejoy wasm exports');
            }
            return exportsObj;
        })().catch((err) => {
            cinejoyWasmPromise = null;
            throw err;
        });
    }
    return cinejoyWasmPromise;
}

function sealCinejoyRequest(wasm: any, payloadObj: any): {
    sealed: Buffer;
    rk: Buffer;
    keyId: number;
    eph: Buffer;
    body: Buffer;
} {
    const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    const key = crypto.randomBytes(44);
    const outLen = payload.length + 512;
    const pp = wasm.alloc(payload.length);
    const kp = wasm.alloc(key.length);
    const op = wasm.alloc(outLen);
    try {
        let view = new Uint8Array(wasm.memory.buffer);
        view.set(payload, pp);
        view.set(key, kp);
        const sealedLen = wasm.seal_request(pp, payload.length, kp, key.length, op, outLen);
        if (!sealedLen || sealedLen < 98) throw new Error(`Cinejoy seal failed (${sealedLen})`);
        view = new Uint8Array(wasm.memory.buffer);
        const sealed = Buffer.from(view.subarray(op, op + sealedLen));
        const rk = sealed.subarray(0, 32);
        const keyId = sealed[32];
        const eph = sealed.subarray(33, 98);
        const body = sealed.subarray(98);
        return { sealed, rk, keyId, eph, body };
    } finally {
        wasm.dealloc(pp, payload.length);
        wasm.dealloc(kp, key.length);
        wasm.dealloc(op, outLen);
    }
}

function decryptCinejoyResponse(resp: Buffer, rk: Buffer, keyId: number, eph: Buffer): any {
    if (resp.length < 28) throw new Error('Cinejoy response too short');
    const iv = resp.subarray(0, 12);
    const tag = resp.subarray(resp.length - 16);
    const ct = resp.subarray(12, resp.length - 16);
    const prefix = Buffer.from('lumen-gate-v2');
    const aad = Buffer.concat([prefix, Buffer.from([0, 2, keyId]), eph]);
    const decipher = crypto.createDecipheriv('aes-256-gcm', rk, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    return JSON.parse(dec);
}

export async function resolveCinejoyNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 14000
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const CJ_HEADERS = {
        'Accept': '*/*',
        'Origin': 'https://cinejoy.pk',
        'Referer': 'https://cinejoy.pk/',
        'User-Agent': DEFAULT_UA
    };

    const rawItemsPromise = (async () => {
        const cacheKey = `cinejoy:${segmentKey}`;
        const now = Date.now();
        const cached = upstreamCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
            return cached.data as Array<{ serverName: string; url: string; quality: string; captions: any[] }>;
        }

        const sharedPartial = getOrCreateSharedPartial<Array<{ serverName: string; url: string; quality: string; captions: any[] }>>(
            cacheKey,
            () => []
        );
        const fullJob = cachedSingleFlight(
            cacheKey,
            async () => {
                const list: Array<{ serverName: string; url: string; quality: string; captions: any[] }> = [];
                try {
                    const title = String(media.title || media.tmdbId || 'Movie');
                    const year = String((media as any).year || (media as any).releaseYear || '');
                    const imdb = String((media as any).imdbId || '');
                    const tmdb = String(media.tmdbId);
                    const [rawServers, wasm] = await Promise.all([
                        getCinejoyServerList(),
                        getCinejoyWasm().catch(() => null)
                    ]);
                    if (!wasm) return list;

                    const order = ['Solara', 'Light', 'Nebula', 'Polaris', 'Sirius'];
                    const servers = [...rawServers].sort((a, b) => {
                        const ia = order.indexOf(a.name);
                        const ib = order.indexOf(b.name);
                        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
                    });

                    await Promise.allSettled(servers.map(async (srv) => {
                        try {
                            const payload = media.type === 'tv'
                                ? { tmdb, season: String(season), episode: String(episode), imdb, year, title }
                                : { tmdb, imdb, year, title };
                            const sealedReq = sealCinejoyRequest(wasm, {
                                path: `/${srv.name}/${media.type === 'tv' ? 'series' : 'movie'}`,
                                payload
                            });

                            const gRes = await fetch('https://api2.wing.st/g', {
                                method: 'POST',
                                body: sealedReq.body,
                                headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...CJ_HEADERS },
                                signal: AbortSignal.timeout(Math.min(Math.max(timeoutMs, 4000), 8000))
                            });
                            if (!gRes.ok) return;
                            const gBuf = Buffer.from(await gRes.arrayBuffer());
                            if (gBuf.length === 0) return;

                            const decJson = decryptCinejoyResponse(gBuf, sealedReq.rk, sealedReq.keyId, sealedReq.eph);
                            const streamArr = decJson?.data?.stream;
                            if (!Array.isArray(streamArr) || streamArr.length === 0) return;

                            const primary = streamArr[0];
                            const playlist = primary?.playlist || primary?.url;
                            if (!playlist || typeof playlist !== 'string' || !isCleanEnglishStream(playlist, srv.name)) {
                                return;
                            }
                            const playable = await verifyPlayableStream(playlist, CJ_HEADERS, 3600);
                            if (!playable) return;
                            const resolvedItem = {
                                serverName: srv.name,
                                url: playlist,
                                quality: srv.is4k ? '4K' : '1080p',
                                captions: Array.isArray(primary.captions) ? primary.captions : []
                            };
                            list.push(resolvedItem);
                            sharedPartial.push(resolvedItem);
                        } catch {}
                    }));
                } catch {}
                return list;
            },
            (val) => Array.isArray(val) && val.length > 0
        );

        const settled = await Promise.race([
            fullJob,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 10000), 17000)))
        ]);
        if (Array.isArray(settled) && settled.length > 0) {
            return settled;
        }
        return [...sharedPartial];
    })();

    const rawItems = await rawItemsPromise;

    const sources: Source[] = [];
    const subtitles: Subtitle[] = [];
    const seenSub = new Set<string>();

    for (const item of rawItems) {
        for (const c of item.captions) {
            if (c?.url && typeof c.url === 'string' && c.url.startsWith('http') && !seenSub.has(c.url)) {
                seenSub.add(c.url);
                subtitles.push({
                    url: c.url,
                    language: (c.language || c.id || 'en').slice(0, 2).toLowerCase(),
                    label: c.label || c.language || 'English',
                    format: c.type === 'srt' || c.url.endsWith('.srt') ? 'srt' : 'vtt'
                } as Subtitle);
            }
        }

        const proxiedUrl = createProxyFn(item.url, {
            'User-Agent': DEFAULT_UA,
            'Referer': 'https://cinejoy.pk/',
            'Origin': 'https://cinejoy.pk'
        });

        sources.push({
            url: proxiedUrl,
            quality: item.quality,
            type: getSourceType(item.url, true),
            server: item.serverName,
            audioTracks: [{ language: 'en', label: 'English' }],
            provider: {
                name: `${providerName} (${item.serverName})`,
                id: `${providerId}-${item.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
            }
        });
    }

    return { sources, subtitles };
}

/**
 * Resolves native Hexa.su / Flixer.su HLS streams (Alpha, Bravo, Delta, Echo) using cached Cap PoW token.
 */
let hexaCapState: { token: string; remainingUses: number; expiresAt: number } | null = null;
let hexaCapInFlight: Promise<string | null> | null = null;

async function getHexaCapToken(): Promise<string | null> {
    const now = Date.now();
    if (hexaCapState && hexaCapState.remainingUses > 0 && hexaCapState.expiresAt > now) {
        hexaCapState.remainingUses--;
        return hexaCapState.token;
    }
    if (hexaCapInFlight) {
        return hexaCapInFlight;
    }
    hexaCapInFlight = (async () => {
        try {
            const chHeaders = {
                'accept-language': 'en-US,en;q=0.9',
                'origin': 'https://hexa.su',
                'referer': 'https://hexa.su/',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 OPR/129.0.0.0 (Edition std-2)'
            };
            const challengeRes = await fetch('https://cap.hexa.su/15d2cf0395/challenge', {
                method: 'POST',
                headers: chHeaders,
                signal: AbortSignal.timeout(3000)
            });
            if (!challengeRes.ok) return null;
            const challenge = await challengeRes.json();

            const encRes = await fetch(`${ENC_DEC_API}/enc-hexa`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ challenge_data: challenge }),
                signal: AbortSignal.timeout(3000)
            });
            if (!encRes.ok) return null;
            const encJson = (await encRes.json()) as any;
            if (encJson?.status !== 200 || !encJson?.result) return null;

            const redeemRes = await fetch('https://cap.hexa.su/15d2cf0395/redeem', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...chHeaders },
                body: JSON.stringify(encJson.result),
                signal: AbortSignal.timeout(3000)
            });
            if (!redeemRes.ok) return null;
            const redeem = (await redeemRes.json()) as any;
            if (typeof redeem?.token === 'string' && redeem.token.length > 0) {
                hexaCapState = {
                    token: redeem.token,
                    remainingUses: 14,
                    expiresAt: Date.now() + 4 * 60 * 1000
                };
                return redeem.token;
            }
        } catch {}
        return null;
    })();

    try {
        return await hexaCapInFlight;
    } finally {
        hexaCapInFlight = null;
    }
}

export async function resolveHexaNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 4200
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;

    const cacheKey = `hexa:${segmentKey}`;
    const cachedHexa = upstreamCache.get(cacheKey);
    let rawItems: Array<{ serverName: string; url: string; quality: string }>;

    if (cachedHexa && cachedHexa.expiresAt > Date.now()) {
        rawItems = cachedHexa.data;
    } else {
        const sharedPartial = getOrCreateSharedPartial<Array<{ serverName: string; url: string; quality: string }>>(
            cacheKey,
            () => []
        );
        const fullJob = cachedSingleFlight(
            cacheKey,
            async () => {
                const list: Array<{ serverName: string; url: string; quality: string }> = [];
                try {
                    const capToken = await getHexaCapToken();
                    if (!capToken) return list;

                    const apiKey = crypto.randomBytes(32).toString('hex');
                    const endpoint = media.type === 'tv'
                        ? `https://theemoviedb.hexa.su/api/tmdb/tv/${media.tmdbId}/season/${season}/episode/${episode}/images`
                        : `https://theemoviedb.hexa.su/api/tmdb/movie/${media.tmdbId}/images`;

                    const encRes = await fetch(endpoint, {
                        headers: {
                            'User-Agent': DEFAULT_UA,
                            'Referer': 'https://hexa.su/',
                            'Origin': 'https://hexa.su',
                            'Accept': 'text/plain',
                            'X-Fingerprint-Lite': 'e9136c41504646444',
                            'X-Cap-Token': capToken,
                            'X-Api-Key': apiKey
                        },
                        signal: AbortSignal.timeout(4500)
                    });
                    if (!encRes.ok) {
                        if (encRes.status === 403 || encRes.status === 401) {
                            hexaCapState = null;
                        }
                        return list;
                    }
                    const encText = await encRes.text();
                    if (!encText) return list;

                    const decRes = await fetch(`${ENC_DEC_API}/dec-hexa`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ text: encText, key: apiKey }),
                        signal: AbortSignal.timeout(3000)
                    });
                    if (!decRes.ok) return list;
                    const decJson = (await decRes.json()) as any;
                    const rawSources = decJson?.result?.sources;
                    if (!Array.isArray(rawSources)) return list;

                    const hexHeaders = {
                        'User-Agent': DEFAULT_UA,
                        'Referer': 'https://hexa.su/',
                        'Origin': 'https://hexa.su'
                    };
                    await Promise.allSettled(rawSources.map(async (s: any) => {
                        if (!s?.url || typeof s.url !== 'string') return;
                        const srvRaw = String(s.server || s.name || 'Alpha');
                        const srvName = srvRaw.charAt(0).toUpperCase() + srvRaw.slice(1);
                        if (!isCleanEnglishStream(s.url, srvName, s.quality)) return;
                        const ok = await verifyPlayableStream(s.url, hexHeaders, 2500);
                        if (!ok) return;
                        const item = {
                            serverName: srvName,
                            url: s.url,
                            quality: s.quality && s.quality !== 'auto' ? String(s.quality) : '1080p'
                        };
                        list.push(item);
                        sharedPartial.push(item);
                    }));
                } catch {}
                return list;
            },
            (val) => Array.isArray(val) && val.length > 0
        );

        const settled = await Promise.race([
            fullJob,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 6800), 7500)))
        ]);
        rawItems = Array.isArray(settled) && settled.length > 0 ? settled : [...sharedPartial];
    }

    const sources: Source[] = [];
    for (const item of rawItems) {
        const proxiedUrl = createProxyFn(item.url, {
            'User-Agent': DEFAULT_UA,
            'Referer': 'https://hexa.su/',
            'Origin': 'https://hexa.su'
        });
        sources.push({
            url: proxiedUrl,
            quality: item.quality,
            type: getSourceType(item.url, true),
            server: item.serverName,
            audioTracks: [{ language: 'en', label: 'English' }],
            provider: {
                name: `${providerName} (${item.serverName})`,
                id: `${providerId}-${item.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
            }
        });
    }

    return { sources, subtitles: [] };
}

/**
 * Resolves native 2-stage encrypted streams from vidup.to (Euro, CineX, Zenith, Premier, Eclipse)
 */
export async function resolveVidupNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 4600
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const BASE = 'https://vidup.to';

    const vidupKey = `vidup:${segmentKey}`;
    const vidupPartial = getOrCreateSharedPartial<Array<{ serverName: string; url: string; mp4: boolean; is4k: boolean; tracks: any[] }>>(
        vidupKey,
        () => []
    );
    const reqHeaders = {
        'User-Agent': DEFAULT_UA,
        'Referer': `${BASE}/`,
        'Origin': BASE
    };

    const rawItemsPromise = cachedSingleFlight(
        vidupKey,
        async () => {
            const list: Array<{ serverName: string; url: string; mp4: boolean; is4k: boolean; tracks: any[] }> = [];
            try {
                const embedUrl = media.type === 'tv'
                    ? `${BASE}/tv/${media.tmdbId}/${season}/${episode}/`
                    : `${BASE}/movie/${media.tmdbId}/`;

                const pageRes = await fetch(embedUrl, {
                    headers: { 'User-Agent': DEFAULT_UA, 'Referer': `${BASE}/` },
                    signal: AbortSignal.timeout(4000)
                });
                if (!pageRes.ok) return list;

                const html = await pageRes.text();
                const token = (
                    html.match(/\\"en\\":\\"([a-zA-Z0-9_-]+)\\"/) ||
                    html.match(/"en":"([a-zA-Z0-9_-]+)"/) ||
                    html.match(/"en":"([^"]+)"/)
                )?.[1];
                if (!token) return list;

                const xhrHeaders = {
                    'User-Agent': DEFAULT_UA,
                    'Referer': `${BASE}/`,
                    'X-Requested-With': 'XMLHttpRequest'
                };

                const s1Res = await fetch(`${ENC_DEC_API}/enc-vidup?text=${encodeURIComponent(token)}&stage=1`, {
                    signal: AbortSignal.timeout(3500)
                });
                const s1Json = (await s1Res.json()) as any;
                if (s1Json.status !== 200 || !s1Json.result?.stage1) return list;

                const { stage1: stage1Url, token: token1 } = s1Json.result;
                const p1Res = await fetch(stage1Url, {
                    method: 'POST',
                    headers: { ...xhrHeaders, 'X-CSRF-Token': token1 },
                    signal: AbortSignal.timeout(3500)
                });
                if (!p1Res.ok) {
                    if (p1Res.status === 404 || p1Res.status === 403) {
                        negativeCache.set(vidupKey, Date.now() + 2 * 60 * 1000);
                    }
                    return list;
                }
                const text1 = await p1Res.text();
                if (!text1) return list;

                const s2Res = await fetch(`${ENC_DEC_API}/enc-vidup?text=${encodeURIComponent(text1)}&stage=2`, {
                    signal: AbortSignal.timeout(3500)
                });
                const s2Json = (await s2Res.json()) as any;
                if (s2Json.status !== 200 || !s2Json.result?.servers) return list;

                const { servers: serversUrl, stream: streamUrl, token: token2 } = s2Json.result;
                const srvRes = await fetch(serversUrl, {
                    method: 'POST',
                    headers: { ...xhrHeaders, 'X-CSRF-Token': token2 },
                    signal: AbortSignal.timeout(3500)
                });
                const serversEnc = await srvRes.text();

                const decSrvRes = await fetch(`${ENC_DEC_API}/dec-vidup`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text: serversEnc }),
                    signal: AbortSignal.timeout(3500)
                });
                const decSrvJson = (await decSrvRes.json()) as any;
                const servers = Array.isArray(decSrvJson.result) ? decSrvJson.result.slice(0, 8) : [];

                await Promise.allSettled(servers.map(async (srv: any) => {
                    if (!srv?.data) return;
                    try {
                        const strRes = await fetch(`${streamUrl}/${srv.data}`, {
                            method: 'POST',
                            headers: { ...xhrHeaders, 'X-CSRF-Token': token2 },
                            signal: AbortSignal.timeout(3800)
                        });
                        const strEnc = await strRes.text();
                        const decStrRes = await fetch(`${ENC_DEC_API}/dec-vidup`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ text: strEnc }),
                            signal: AbortSignal.timeout(3500)
                        });
                        const streamData = (await decStrRes.json()) as any;
                        const res = streamData?.result;
                        if (!res?.url || !isCleanEnglishStream(res.url, srv.name)) return;
                        const ok = await verifyPlayableStream(String(res.url), reqHeaders, 3400);
                        if (!ok) return;
                        const item = {
                            serverName: srv.name || 'Euro',
                            url: String(res.url),
                            mp4: Boolean(res.mp4),
                            is4k: Boolean(res['4kAvailable']),
                            tracks: Array.isArray(res.tracks) ? res.tracks : []
                        };
                        list.push(item);
                        vidupPartial.push(item);
                    } catch {}
                }));
            } catch {}
            return list;
        },
        (val) => Array.isArray(val) && val.length > 0
    );

    const settledVidup = await Promise.race([
        rawItemsPromise,
        new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 7000), 8000))
        )
    ]);
    const verifiedItems = Array.isArray(settledVidup) && settledVidup.length > 0 ? settledVidup : [...vidupPartial];

    const sources: Source[] = [];
    const subtitles: Subtitle[] = [];
    for (const item of verifiedItems) {
        for (const t of item.tracks) {
            if (t?.file && typeof t.file === 'string' && t.file.startsWith('http')) {
                subtitles.push({
                    url: t.file,
                    language: (t.label || 'en').slice(0, 2).toLowerCase(),
                    label: t.label || 'English',
                    format: 'vtt'
                } as Subtitle);
            }
        }
    }

    for (const item of verifiedItems) {
        if (!item) continue;
        let finalUrl = item.url;
        if (
            !item.mp4 ||
            finalUrl.includes('goldenkite.top') ||
            finalUrl.includes('zenoak.top') ||
            finalUrl.includes('peakpine.top')
        ) {
            finalUrl = createProxyFn(finalUrl, reqHeaders);
        }

        const quality = item.is4k || item.serverName.includes('4K') ? '4K' : '1080p';
        sources.push({
            url: finalUrl,
            quality,
            type: getSourceType(item.url, !item.mp4),
            server: item.serverName,
            audioTracks: [{ language: 'en', label: 'English' }],
            provider: {
                name: `${providerName} (${item.serverName})`,
                id: `${providerId}-${item.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
            }
        });
    }

    return { sources, subtitles };
}

const RIVE_V2_SECRETS = [
    'k9Vx2mQp7LzR4nWt', 'bH8cY3jFs6KdP1qN', 'wE5tG9uMx2ZaC7vB', 'pJ4rN8yHk1WqL6sD',
    'mT7zX3bVc9FnQ2gK', 'dR6vP1wMs8LhY4jZ', 'nC9kB5fGt2QxJ7pW', 'qL3sW8dNy6ZmH1vR',
    'gM2hJ7pKc4VbT9xF', 'zF4qD6nRx1PwK8mL', 'xN8wT2kVb5YcG3hJ', 'vK1pM6zQs9RdF4nW',
    'jP5yL9hBc3XtN7mK', 'cW7gR4vKf2MnZ8qP', 'hZ3nQ8xJm6KpD1sV', 'tB6fK1cWp9HvL4yN',
    'rY9dM4sGx7JqP2wC', 'sQ2vN7bTz5LkW8fH', 'fX4mH9kPd1ZcR6jB', 'yG8pC3wVn4QtM7sK',
    'uD5jW2fLq8BxN9rT', 'aV1zR6nKg3HpY5mC', 'eK7tB4yMx9WsF2qL', 'iN3cP8vJd6QrH1wZ',
    'oS6xG1mKt4ZbV7pN', 'lH9wF5qRc2YnK8dM', 'mZ4bT7pNx1VkJ6sG', 'pQ8kL3dWv6CfR9hY',
    'nR2vY6jHs5MxB4tK', 'wG5cM9zQp8LdN1xF', 'kD7fH2nWr4PqT6vB', 'bJ1xK8sVm3ZcL9yP',
    'tM6qW4gNd7RpH2fC', 'vC9pZ1kTx5JnY8wS', 'hL3rF7vMb2QdK6nG', 'zP8yN4cJx9WtB1mR',
    'xS2dV6hKq3GfM7pL', 'qT5mR9wBc1ZpN4kY', 'gK1nJ7fPx8HvC3sW', 'dW4zB2tLm6YqR9vN',
    'rF8hQ5pKd3MxT1cJ', 'sN6vC1yWg9ZpL4bM', 'fB3kM8xRt2QnH7wP', 'yP7jD4nVs5KcF9gL',
    'uQ9wT6mZb1RxN3hK', 'aM2cL5pGf8JdV4yS', 'eR4xH1kWn7BtP6qZ', 'iV8fK3sYq2MpC9nD',
    'oW5nG7vJc4LzT1rB', 'lZ1pS9dKm6YxH8fQ', 'cN7tR3bWx5QpM2vJ', 'jK4mF8yHc1VnD6sL',
    'wB9qP2gZt7RfK3xM', 'nY6hV4kNs8CdL1pW', 'pD3zM7wGx2TqJ9fR', 'kX8cB5nKp4VmH6yT',
    'bS1rL9vQd3WfN7jC', 'tF5yK2mPx6ZnG4hV', 'vH7wJ6cRb9LpQ1sM', 'hQ2dN4fMt8YxK5zP',
    'zG6pW1sVc3JnR8kB', 'xC9mT5hKf7QdM2yL', 'qJ3vB8nZy1WpF4gS', 'gR5kH7dLx9CtN6wV'
];

// Verified live RiveStream v2 services (pruned dead/null/500/hanging riven, auris, horizon, riona, astron)
const RIVE_V2_SERVICES = [
    'kismet',
    'fortress',
    'faye',
    'asiacloud',
    'citadel'
] as const;

export function generateRiveKeyV2(id?: string | number, nowMs: number = Date.now()): string {
    const n = id == null || String(id).length === 0 ? '__rive_global__' : String(id);
    const bytes = Buffer.from(n, 'utf8');
    let t = 2166136261;
    for (let i = 0; i < bytes.length; i++) {
        t ^= bytes[i];
        t = Math.imul(t, 16777619) >>> 0;
    }
    const idx = (t >>> 0) % RIVE_V2_SECRETS.length;
    const day = Math.floor(nowMs / 86400000);
    const derivedKey = crypto
        .createHmac('sha256', 'rv_ppr_9f4c2e8a71b0d635_prod_v2')
        .update(`rive-key-v2:${day}:${RIVE_V2_SECRETS[idx]}`)
        .digest();
    const sig = crypto
        .createHmac('sha256', derivedKey)
        .update(`${day}:${n.length}:${n}`)
        .digest()
        .subarray(0, 18);
    return sig.toString('base64url');
}

/**
 * Resolves clean, unwrapped English streams from RiveStream v2 (rive-key-v2 HMAC signing) with strict filtering and single-flight caching.
 */
export async function resolveRiveStreamClean(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 3800
): Promise<Source[]> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const cacheKey = `rivestream:${segmentKey}`;

    const cached = upstreamCache.get(cacheKey);
    let verifiedItems: Array<{ rawUrl: string; probeUrl: string; probeHeaders: Record<string, string>; server: string; quality: string; isM3U8: boolean }>;

    if (cached && cached.expiresAt > Date.now()) {
        verifiedItems = cached.data;
    } else {
        const sharedPartial = getOrCreateSharedPartial<typeof verifiedItems>(cacheKey, () => []);
        const fullJob = cachedSingleFlight(
            cacheKey,
            async () => {
                const list: typeof verifiedItems = [];
                const seen = new Set<string>();
                try {
                    const tmdbId = String(media.tmdbId);
                    const idKey = generateRiveKeyV2(tmdbId);
                    const isTv = media.type === 'tv';
                    const reqId = isTv ? 'tvVideoProvider' : 'movieVideoProvider';
                    const tvParams = isTv ? `&season=${season}&episode=${episode}` : '';

                    const verifyAndPushItem = async (
                        rawUrl: string,
                        probeUrl: string,
                        probeHeaders: Record<string, string>,
                        serverLabel: string,
                        qualityLabel: string,
                        isM3U8: boolean
                    ) => {
                        if (!probeUrl || seen.has(probeUrl)) return;
                        seen.add(probeUrl);
                        if (!isCleanEnglishStream(probeUrl, serverLabel, qualityLabel)) return;
                        const ok = await verifyPlayableStream(probeUrl, probeHeaders, 3400);
                        if (!ok) return;
                        const item = {
                            rawUrl,
                            probeUrl,
                            probeHeaders,
                            server: serverLabel,
                            quality: qualityLabel,
                            isM3U8
                        };
                        list.push(item);
                        sharedPartial.push(item);
                    };

                    await Promise.allSettled(
                        RIVE_V2_SERVICES.map(async (svc) => {
                            try {
                                const cb = svc === 'citadel' ? `&cb=${Math.floor(Date.now() / 3e6)}` : '';
                                const url = `https://www.rivestream.app/api/backendfetch?requestID=${reqId}&id=${encodeURIComponent(tmdbId)}${tvParams}&service=${svc}${cb}&secretKey=${encodeURIComponent(idKey)}&proxyMode=undefined`;
                                const res = await fetch(url, {
                                    headers: {
                                        'User-Agent': DEFAULT_UA,
                                        'Referer': 'https://www.rivestream.app/',
                                        'Accept': 'application/json'
                                    },
                                    signal: AbortSignal.timeout(4500)
                                });
                                if (!res.ok) return;
                                const json = (await res.json()) as any;
                                const sourcesArr = json?.data?.sources;
                                if (!Array.isArray(sourcesArr) || sourcesArr.length === 0) return;

                                await Promise.allSettled(
                                    sourcesArr.slice(0, 4).map(async (src: any, idx: number) => {
                                        const rawUrl = String(src?.url || '');
                                        if (!rawUrl) return;
                                        const rawQual = String(src?.quality || '1080p');
                                        const baseServer = String(src?.source || (svc.charAt(0).toUpperCase() + svc.slice(1)));
                                        if (!isCleanEnglishStream(rawUrl, baseServer, rawQual)) return;

                                        let probeUrl = rawUrl;
                                        let probeHeaders: Record<string, string> = {
                                            'User-Agent': DEFAULT_UA,
                                            'Referer': 'https://www.rivestream.app/'
                                        };
                                        try {
                                            const parsed = new URL(rawUrl);
                                            if (
                                                (parsed.hostname.includes('valhallastream.com') || parsed.hostname.includes('corsflix.net')) &&
                                                parsed.searchParams.get('url')
                                            ) {
                                                probeUrl = parsed.searchParams.get('url')!;
                                                const rawInnerH = parsed.searchParams.get('headers');
                                                if (probeUrl.includes('cine4k.mpddash.workers.dev')) {
                                                    probeHeaders = { 'User-Agent': DEFAULT_UA };
                                                } else if (rawInnerH) {
                                                    try {
                                                        probeHeaders = JSON.parse(rawInnerH);
                                                    } catch {}
                                                }
                                            }
                                        } catch {}

                                        // Unpack multi-resolution /hls/<base64> playlists (e.g. Riven & AsiaCloud earn-*.workers.dev)
                                        if (probeUrl.includes('/hls/')) {
                                            try {
                                                const b64Part = probeUrl.split('/hls/')[1]?.split('/')[0];
                                                if (b64Part) {
                                                    const decodedInner = JSON.parse(Buffer.from(b64Part, 'base64url').toString('utf8'));
                                                    const innerHeaders = decodedInner?.h || {};
                                                    if (Array.isArray(decodedInner?.v) && decodedInner.v.length > 0) {
                                                        await Promise.allSettled(
                                                            decodedInner.v.map(async (v: any) => {
                                                                if (!v?.u) return;
                                                                const qLabel = v.q === '2160p' ? '4K' : (v.q || '1080p');
                                                                await verifyAndPushItem(
                                                                    v.u,
                                                                    v.u,
                                                                    innerHeaders,
                                                                    `${baseServer} ${qLabel}`,
                                                                    qLabel,
                                                                    true
                                                                );
                                                            })
                                                        );
                                                        return;
                                                    }
                                                }
                                            } catch {}
                                        }

                                        const cleanQual =
                                            rawQual.includes('4K') || rawQual.includes('2160')
                                                ? '4K'
                                                : rawQual.includes('1080')
                                                    ? '1080p'
                                                    : rawQual.includes('720')
                                                        ? '720p'
                                                        : rawQual.includes('480')
                                                            ? '480p'
                                                            : '1080p';
                                        const serverLabel = sourcesArr.length > 1 ? `${baseServer} ${idx + 1}` : baseServer;
                                        await verifyAndPushItem(
                                            rawUrl,
                                            probeUrl,
                                            probeHeaders,
                                            serverLabel,
                                            cleanQual,
                                            Boolean(src.isM3U8 || src.format === 'hls' || probeUrl.includes('.m3u8') || probeUrl.includes('/segment/'))
                                        );
                                    })
                                );
                            } catch {}
                        })
                    );
                } catch {}
                return list;
            },
            (val) => Array.isArray(val) && val.length > 0
        );

        const settled = await Promise.race([
            fullJob,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 4200), 6200)))
        ]);
        verifiedItems = Array.isArray(settled) && settled.length > 0 ? settled : [...sharedPartial];
    }

    return verifiedItems.map((it) => {
        const unwrappedUrl = unwrapAndBuildProxyUrl(
            it.rawUrl,
            it.probeHeaders,
            createProxyFn
        );
        return {
            url: unwrappedUrl,
            quality: it.quality,
            type: getSourceType(it.probeUrl, it.isM3U8),
            server: it.server,
            audioTracks: [{ language: 'en', label: 'English' }],
            provider: {
                name: `${providerName} (${it.server})`,
                id: `${providerId}-${it.server.toLowerCase().replace(/[^a-z0-9]/g, '')}`
            }
        } as Source;
    });
}

/**
 * Resolves Icefy (play.xpass.top) encrypted server lists incrementally with single-flight caching.
 */
export async function resolveIcefyNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 3800
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const BASE = 'https://play.xpass.top';
    const DEFAULT_BUILD_ID = 'spv3-build-1787821613-50e5fc97c9dce367';
    const embedPath = media.type === 'tv'
        ? `/e/tv/${media.tmdbId}/${season}/${episode}?autostart=true`
        : `/e/movie/${media.tmdbId}?autostart=true`;
    const cacheKey = `icefy:${segmentKey}`;

    const cached = upstreamCache.get(cacheKey);
    let resolvedPayload: { items: Array<{ serverName: string; file: string }>; subs: Subtitle[] };

    if (cached && cached.expiresAt > Date.now()) {
        resolvedPayload = cached.data;
    } else {
        const sharedPartial = getOrCreateSharedPartial<{ items: Array<{ serverName: string; file: string }>; subs: Subtitle[] }>(
            cacheKey,
            () => ({ items: [], subs: [] })
        );
        const fullJob = cachedSingleFlight(
            cacheKey,
            async () => {
                const items: Array<{ serverName: string; file: string }> = [];
                const subs: Subtitle[] = [];
                try {
                    const embedRes = await fetch(`${BASE}${embedPath}`, {
                        headers: { 'User-Agent': DEFAULT_UA, 'Referer': 'https://embed.icefy.top/' },
                        signal: AbortSignal.timeout(5200)
                    });
                    if (!embedRes.ok) return { items, subs };
                    const embedHtml = await embedRes.text();
                    const dataUrl = embedHtml.match(/var\s+dataUrl\s*=\s*"([^"]+)"/)?.[1];
                    const buildId = embedHtml.match(/spv3-build-[a-z0-9-]+/i)?.[0] || DEFAULT_BUILD_ID;

                    const subUrl = embedHtml.match(/var\s+suburl\s*=\s*"([^"]+)"/)?.[1];
                    if (subUrl) {
                        fetch(subUrl, { signal: AbortSignal.timeout(2200) })
                            .then((r) => (r.ok ? r.json() : null))
                            .then((arr: any) => {
                                if (!Array.isArray(arr)) return;
                                for (const s of arr) {
                                    if (s?.url && s?.language) {
                                        const u = s.url.startsWith('http') ? s.url : `https://sub.1x2.space${s.url}`;
                                        const entry = { url: u, label: s.label || s.language || 'English', format: 'vtt' as const };
                                        subs.push(entry);
                                        sharedPartial.subs.push(entry);
                                    }
                                }
                            })
                            .catch(() => {});
                    }

                    if (!dataUrl) return { items, subs };
                    const dataRes = await fetch(`${BASE}${dataUrl}`, {
                        headers: { 'User-Agent': DEFAULT_UA, 'Referer': `${BASE}${embedPath}` },
                        signal: AbortSignal.timeout(4200)
                    });
                    if (!dataRes.ok) return { items, subs };
                    const encryptedText = (await dataRes.text()).trim();
                    const parsedDataUrl = new URL(dataUrl, 'https://data.invalid');
                    const token = parsedDataUrl.searchParams.get('token');
                    if (!token || encryptedText.length <= 28) return { items, subs };

                    const hashInput = `spv3-data-response|${buildId}|${parsedDataUrl.pathname}|${token}`;
                    const key = crypto.createHash('sha256').update(hashInput).digest();
                    let b64 = encryptedText.replace(/-/g, '+').replace(/_/g, '/');
                    while (b64.length % 4 !== 0) b64 += '=';
                    const rawBuffer = Buffer.from(b64, 'base64');
                    const decipher = crypto.createDecipheriv('aes-256-gcm', key, rawBuffer.subarray(0, 12));
                    decipher.setAuthTag(rawBuffer.subarray(rawBuffer.length - 16));
                    const serverList = JSON.parse(decipher.update(rawBuffer.subarray(12, rawBuffer.length - 16), undefined, 'utf8') + decipher.final('utf8'));

                    if (!Array.isArray(serverList)) return { items, subs };
                    const targets = serverList
                        .filter((s: any) => s?.url && /^(TOK|TIK|LUL|WIS|FIL|ARA)/i.test(String(s.name || '')))
                        .sort((a: any, b: any) => {
                            const score = (n: string) => (/^(TOK|TIK|LUL)/i.test(n) ? 0 : /^(WIS|ARA)/i.test(n) ? 1 : 2);
                            return score(String(a.name)) - score(String(b.name));
                        })
                        .slice(0, 16);

                    const streamCheckHeaders = {
                        'User-Agent': DEFAULT_UA,
                        'Referer': `${BASE}/`
                    };
                    const seenFiles = new Set<string>();
                    await Promise.allSettled(targets.map(async (srv: any) => {
                        try {
                            const plRes = await fetch(`${BASE}${srv.url}`, {
                                headers: { 'User-Agent': DEFAULT_UA, 'Referer': `${BASE}${embedPath}` },
                                signal: AbortSignal.timeout(3800)
                            });
                            if (!plRes.ok) return;
                            const plData = (await plRes.json()) as any;
                            const file = plData?.playlist?.[0]?.sources?.[0]?.file || plData?.sources?.[0]?.file || plData?.file;
                            if (!file || typeof file !== 'string' || !file.startsWith('http')) return;
                            if (seenFiles.has(file) || !isCleanEnglishStream(file, srv.name)) return;
                            seenFiles.add(file);

                            const playable = await verifyPlayableStream(file, streamCheckHeaders, 3400);
                            if (!playable) return;

                            const entry = { serverName: String(srv.name || 'HD'), file };
                            items.push(entry);
                            sharedPartial.items.push(entry);
                        } catch {}
                    }));
                } catch {}
                return { items, subs };
            },
            (val) => Boolean(val && Array.isArray(val.items) && val.items.length > 0)
        );

        const settled = await Promise.race([
            fullJob,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 6800), 7500)))
        ]);
        resolvedPayload = settled && settled.items.length > 0
            ? settled
            : { items: [...sharedPartial.items], subs: [...sharedPartial.subs] };
    }

    const streamHeaders = {
        'User-Agent': DEFAULT_UA,
        'Referer': `${BASE}/`
    };
    const sources: Source[] = [];
    const seen = new Set<string>();
    for (const it of resolvedPayload.items) {
        if (seen.has(it.file)) continue;
        seen.add(it.file);
        const isM3U8 = it.file.includes('.m3u8') || it.file.includes('master.txt') || it.file.includes('index.txt') || it.file.includes('/playlist/') || it.file.includes('/proxy2/');
        sources.push({
            url: createProxyFn(it.file, streamHeaders),
            quality: '1080p',
            type: isM3U8 ? 'hls' : getSourceType(it.file, isM3U8),
            server: it.serverName,
            audioTracks: [{ language: 'en', label: 'English' }],
            provider: {
                name: `${providerName} (${it.serverName})`,
                id: `${providerId}-${it.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
            }
        });
    }
    return { sources, subtitles: resolvedPayload.subs };
}

/**
 * Resolves native CinemaArmy (now cinema.bz) Baker streams with single-flight caching.
 */
const CA_HMAC_SECRET = 'a2cfc9eaa2a3690b5d4f6b5f958dbdeae52a097283d375bd253ee7c7062524f5';
const CA_XOR_KEY = 'f16a6b92fcd6eed3e9476297f893f2505c32f79bc6efef9b6c95496aa5914548';
const CA_BASE_URL = 'https://cinema.bz';

export async function resolveCinemaArmyNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    timeoutMs: number = 3600
): Promise<Source[]> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const tmdbId = String(media.tmdbId);
    const isTv = media.type === 'tv';
    const segmentKey = isTv ? `tv:${tmdbId}:${season}:${episode}` : `movie:${tmdbId}`;
    const cacheKey = `cinemaarmy:${segmentKey}`;

    const cached = upstreamCache.get(cacheKey);
    let items: Array<{ name: string; url: string }>;

    if (cached && cached.expiresAt > Date.now()) {
        items = cached.data;
    } else {
        const sharedPartial = getOrCreateSharedPartial<Array<{ name: string; url: string }>>(cacheKey, () => []);
        const sharedPromise = cachedSingleFlight(
            cacheKey,
            async () => {
                const list: Array<{ name: string; url: string }> = [];
                try {
                    const token = crypto.createHmac('sha256', CA_HMAC_SECRET).update(`${tmdbId}:${Math.floor(Date.now() / 60000)}`).digest('hex');
                    // Query the verified Baker endpoint directly (old cinema.army IPCloud/DCloud routes are gone)
                    const targets = isTv
                        ? [{ name: 'Baker', method: 'POST', endpoint: `/cookiebakers/tv/${tmdbId}/${season}/${episode}` }]
                        : [{ name: 'Baker', method: 'POST', endpoint: `/cookiebakers/movie/${tmdbId}` }];
                    const referer = isTv
                        ? `${CA_BASE_URL}/watch?id=${tmdbId}&type=tv&season=${season}&episode=${episode}`
                        : `${CA_BASE_URL}/watch?id=${tmdbId}&type=movie`;

                    await Promise.allSettled(targets.map(async (t) => {
                        try {
                            const res = await fetch(`${CA_BASE_URL}/api${t.endpoint}`, {
                                method: t.method,
                                headers: {
                                    'Accept': 'application/json',
                                    'User-Agent': DEFAULT_UA,
                                    'Origin': CA_BASE_URL,
                                    'X-Stream-Token': token,
                                    'Referer': referer
                                },
                                signal: AbortSignal.timeout(5000)
                            });
                            if (!res.ok) return;
                            const json = (await res.json()) as any;
                            const rawUrl = json?.stream?.url;
                            if (!rawUrl || typeof rawUrl !== 'string') return;

                            let decodedUrl = rawUrl;
                            if (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://')) {
                                const raw = Buffer.from(rawUrl, 'base64').toString('binary');
                                let out = '';
                                for (let i = 0; i < raw.length; i++) {
                                    out += String.fromCharCode(raw.charCodeAt(i) ^ CA_XOR_KEY.charCodeAt(i % 64));
                                }
                                decodedUrl = out;
                            }
                            if (!decodedUrl.startsWith('http') || !isCleanEnglishStream(decodedUrl, t.name)) return;
                            const playable = await verifyPlayableStream(decodedUrl, { 'User-Agent': DEFAULT_UA }, 3500);
                            if (!playable) return;
                            const entry = { name: t.name, url: decodedUrl };
                            list.push(entry);
                            sharedPartial.push(entry);
                        } catch {}
                    }));
                } catch {}
                return list;
            },
            (val) => Array.isArray(val) && val.length > 0
        );

        const settled = await Promise.race([
            sharedPromise,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 6500), 7500)))
        ]);
        items = Array.isArray(settled) && settled.length > 0 ? settled : [...sharedPartial];
    }

    return items.map((t) => ({
        url: t.url,
        quality: '1080p',
        type: 'hls',
        server: t.name,
        audioTracks: [{ language: 'en', label: 'English' }],
        provider: {
            name: `${providerName} (${t.name})`,
            id: `${providerId}-${t.name.toLowerCase()}`
        }
    } as Source));
}

/**
 * Resolves native MeowTV streams (api.meowtv.ru ticket + dec-meowtv + rezesubs VTT).
 */
export async function resolveMeowTvNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 14000
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const MT_BASE = 'https://api.meowtv.ru';
    const MT_HEADERS = {
        'User-Agent': DEFAULT_UA,
        'Origin': 'https://meowtv.ru',
        'Referer': 'https://meowtv.ru/'
    };
    const cacheKey = `meowtv:${segmentKey}`;
    const cached = upstreamCache.get(cacheKey);
    let payload: { items: Array<{ serverName: string; url: string; headers: Record<string, string> }>; subs: Subtitle[] };

    if (cached && cached.expiresAt > Date.now()) {
        payload = cached.data;
    } else {
        const sharedPartial = getOrCreateSharedPartial<{ items: Array<{ serverName: string; url: string; headers: Record<string, string> }>; subs: Subtitle[] }>(
            cacheKey,
            () => ({ items: [], subs: [] })
        );

        const rawPayloadPromise = cachedSingleFlight(
            cacheKey,
            async () => {
                const items: Array<{ serverName: string; url: string; headers: Record<string, string> }> = [];
                const subs: Subtitle[] = [];
                const serverIds = ['english', 'peak'];
                const streamPath = media.type === 'tv'
                    ? `/streams/tv/${media.tmdbId}/${season}/${episode}`
                    : `/streams/movie/${media.tmdbId}`;
                const subPath = media.type === 'tv'
                    ? `/subs/tv/${media.tmdbId}/${season}/${episode}`
                    : `/subs/movie/${media.tmdbId}`;

                const subsTask = fetch(`${MT_BASE}${subPath}`, {
                    headers: MT_HEADERS,
                    signal: AbortSignal.timeout(2200)
                })
                    .then((r) => (r.ok ? r.json() : null))
                    .then((arr: any) => {
                        if (!Array.isArray(arr)) return;
                        const seenSub = new Set<string>();
                        for (const s of arr) {
                            if (!s?.file || typeof s.file !== 'string' || !s.file.startsWith('http') || seenSub.has(s.file)) continue;
                            seenSub.add(s.file);
                            const entry = {
                                url: s.file,
                                language: String(s.label || 'English').slice(0, 2).toLowerCase(),
                                label: s.label || 'English',
                                format: s.file.endsWith('.srt') ? 'srt' : 'vtt'
                            } as Subtitle;
                            subs.push(entry);
                            sharedPartial.subs.push(entry);
                        }
                    })
                    .catch(() => {});

                const serverTasks = serverIds.map(async (srv) => {
                    try {
                        let ticket = '';
                        for (let attempt = 0; attempt < 2; attempt++) {
                            try {
                                const tRes = await fetch(`${MT_BASE}/streams/ticket`, {
                                    method: 'POST',
                                    headers: MT_HEADERS,
                                    signal: AbortSignal.timeout(6500)
                                });
                                if (!tRes.ok) continue;
                                const tJson = (await tRes.json()) as any;
                                if (tJson?.ticket) {
                                    ticket = String(tJson.ticket);
                                    break;
                                }
                            } catch {}
                        }
                        if (!ticket) return;

                        const sRes = await fetch(`${MT_BASE}${streamPath}?s=${encodeURIComponent(srv)}`, {
                            headers: { ...MT_HEADERS, 'x-stream-ticket': ticket },
                            signal: AbortSignal.timeout(7000)
                        });
                        if (!sRes.ok) return;
                        const encData = await sRes.json();

                        let candidate: any = await decryptMeowTvPayload(encData);
                        if (candidate && Array.isArray(candidate.streams)) {
                            candidate = candidate.streams[0] || null;
                        }
                        if (!candidate?.url) {
                            // Fallback to enc-dec.app if MeowTV rotates their client deobfuscation module.
                            try {
                                const decRes = await fetch(`${ENC_DEC_API}/dec-meowtv`, {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ data: encData }),
                                    signal: AbortSignal.timeout(11500)
                                });
                                if (decRes.ok) {
                                    const decJson = (await decRes.json()) as any;
                                    candidate = decJson?.result?.streams?.[0] || decJson?.result;
                                }
                            } catch {}
                        }
                        const streamUrl = candidate?.url;
                        if (!streamUrl || typeof streamUrl !== 'string') return;
                        const srvLabel = srv === 'english' ? 'Meow English' : 'Meow Peak';
                        if (!isCleanEnglishStream(streamUrl, srvLabel)) return;

                        // planetaryodyssey.xyz (Meow Peak) rejects requests without Origin/Referer: meowtv.ru with HTTP 403
                        const streamHeaders: Record<string, string> = {
                            'User-Agent': DEFAULT_UA,
                            'Origin': 'https://meowtv.ru',
                            'Referer': 'https://meowtv.ru/',
                            ...(candidate?.headers || {})
                        };
                        const playable = await verifyPlayableStream(streamUrl, streamHeaders, 4800);
                        if (!playable) return;

                        const entry = {
                            serverName: srvLabel,
                            url: streamUrl,
                            headers: streamHeaders
                        };
                        items.push(entry);
                        sharedPartial.items.push(entry);
                    } catch {}
                });

                await Promise.allSettled([subsTask, ...serverTasks]);
                return { items, subs };
            },
            (val) => Boolean(val && Array.isArray(val.items) && val.items.length > 0)
        );

        const settled = await Promise.race([
            rawPayloadPromise,
            new Promise<null>((resolve) =>
                setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 10500), 16000))
            )
        ]);
        payload = settled && settled.items.length > 0
            ? settled
            : { items: [...sharedPartial.items], subs: [...sharedPartial.subs] };
    }

    const sources: Source[] = (payload?.items || []).map((it) => ({
        url: createProxyFn(it.url, it.headers),
        quality: '1080p',
        type: getSourceType(it.url, true),
        server: it.serverName,
        audioTracks: [{ language: 'en', label: 'English' }],
        provider: {
            name: `${providerName} (${it.serverName})`,
            id: `${providerId}-${it.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
        }
    }));

    return { sources, subtitles: payload?.subs || [] };
}

/**
 * Single-flight verified wrapper around PurStream (free.finepulfe.xyz HLS/TS).
 */
export async function resolvePurstreamNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 4000
): Promise<Source[]> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const cacheKey = `purstream:${segmentKey}`;
    const cached = upstreamCache.get(cacheKey);
    let items: Array<{ serverName: string; url: string; quality: string; isM3U8: boolean; headers: Record<string, string> }>;

    if (cached && cached.expiresAt > Date.now()) {
        items = cached.data;
    } else {
        const sharedPartial = getOrCreateSharedPartial<typeof items>(cacheKey, () => []);
        const rawItemsPromise = cachedSingleFlight(
            cacheKey,
            async () => {
                const list: typeof items = [];
                const seenPurUrls = new Set<string>();
                try {
                    const verifyAndPush = async (src: any, fallbackHdrs: Record<string, string>) => {
                        if (!src?.url || seenPurUrls.has(src.url) || !isCleanEnglishStream(src.url, src.server, src.quality)) return;
                        seenPurUrls.add(src.url);
                        const ok = await verifyPlayableStream(src.url, src.headers || fallbackHdrs, 3400);
                        if (!ok) return;
                        const item = {
                            serverName: src.server || 'PurStream HD',
                            url: src.url,
                            quality: src.quality || '1080p',
                            isM3U8: Boolean(src.isM3U8 || src.url.includes('.m3u8')),
                            headers: src.headers || fallbackHdrs
                        };
                        list.push(item);
                        sharedPartial.push(item);
                    };

                    const directApiTask = (async () => {
                        const mediaTitle = String(media.title || '').trim();
                        if (!mediaTitle || mediaTitle === String(media.tmdbId)) return;
                        const PUR_HEADERS = {
                            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                            'Accept': 'application/json, text/plain, */*',
                            'Referer': 'https://purstream.bot/',
                            'Origin': 'https://purstream.bot',
                            'X-Requested-With': 'XMLHttpRequest'
                        };
                        const matchKey = `purstream:match:${media.type}:${media.tmdbId}`;
                        let matchId = upstreamCache.get(matchKey)?.expiresAt! > Date.now()
                            ? upstreamCache.get(matchKey)!.data
                            : null;
                        if (!matchId) {
                            const sRes = await fetch(
                                `https://api.purstream.bot/api/v1/search-bar/search/${encodeURIComponent(mediaTitle)}`,
                                { headers: PUR_HEADERS, signal: AbortSignal.timeout(3200) }
                            );
                            if (sRes.ok) {
                                const sJson = (await sRes.json()) as any;
                                const itemsList = sJson?.data?.items?.movies?.items || [];
                                const norm = (str: string) => str.replace(/[^a-z0-9]+/gi, ' ').trim().toLowerCase();
                                const normTarget = norm(mediaTitle);
                                const exact = itemsList.find((it: any) => it?.type === media.type && norm(String(it?.title || '')) === normTarget)
                                    || itemsList.find((it: any) => it?.type === media.type);
                                if (exact?.id) {
                                    matchId = exact.id;
                                    upstreamCache.set(matchKey, { data: matchId, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
                                }
                            }
                        }
                        if (matchId) {
                            const stUrl = media.type === 'tv'
                                ? `https://api.purstream.bot/api/v1/stream/${matchId}/episode?season=${season}&episode=${episode}`
                                : `https://api.purstream.bot/api/v1/stream/${matchId}`;
                            const stRes = await fetch(stUrl, { headers: PUR_HEADERS, signal: AbortSignal.timeout(3200) });
                            if (stRes.ok) {
                                const stJson = (await stRes.json()) as any;
                                const sourcesList = stJson?.data?.items?.sources;
                                if (stJson?.type === 'success' && Array.isArray(sourcesList) && sourcesList.length > 0) {
                                    const hdrs = { 'User-Agent': PUR_HEADERS['User-Agent'], 'Referer': 'https://purstream.bot/', 'Origin': 'https://purstream.bot' };
                                    await Promise.allSettled(
                                        sourcesList
                                            .filter((src: any) => src?.stream_url)
                                            .map((src: any) => verifyAndPush({
                                                url: src.stream_url,
                                                isM3U8: String(src.stream_url).includes('.m3u8') || src.format === 'hls',
                                                quality: src.source_name || 'Auto',
                                                server: 'purstream'
                                            }, hdrs))
                                    );
                                }
                            }
                        }
                    })().catch(() => {});

                    const kaizokuTask = (async () => {
                        const data: any = await Promise.race([
                            purstream.fetchSources(media.tmdbId, media.type, season, episode),
                            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 4800))
                        ]);
                        const hdrs = data?.headers || {};
                        await Promise.allSettled((data?.sources || []).map((src: any) => verifyAndPush(src, hdrs)));
                    })().catch(() => {});

                    await Promise.allSettled([directApiTask, kaizokuTask]);
                } catch {}
                return list;
            },
            (val) => Array.isArray(val) && val.length > 0
        );

        const settled = await Promise.race([
            rawItemsPromise,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 6500), 7500)))
        ]);
        items = Array.isArray(settled) && settled.length > 0 ? settled : [...sharedPartial];
    }

    return items.map((it) => ({
        url: Object.keys(it.headers).length > 0 ? createProxyFn(it.url, it.headers) : it.url,
        quality: it.quality,
        type: getSourceType(it.url, it.isM3U8),
        server: it.serverName,
        audioTracks: [{ language: 'en', label: 'English' }],
        provider: {
            name: `${providerName} (${it.serverName})`,
            id: `${providerId}-${it.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
        }
    } as Source));
}

/**
 * Single-flight verified wrapper around LMScript (movie AES HLS).
 */
export async function resolveLmscriptNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 3800
): Promise<Source[]> {
    if (media.type === 'tv') return [];
    const { season, episode } = getMediaSeasonEpisode(media);
    const cacheKey = `lmscript:movie:${media.tmdbId}`;
    const cached = upstreamCache.get(cacheKey);
    let items: Array<{ serverName: string; url: string; quality: string; isM3U8: boolean; headers: Record<string, string> }>;

    if (cached && cached.expiresAt > Date.now()) {
        items = cached.data;
    } else {
        const sharedPartial = getOrCreateSharedPartial<typeof items>(cacheKey, () => []);
        const rawItemsPromise = cachedSingleFlight(
            cacheKey,
            async () => {
                const list: typeof items = [];
                try {
                    const data: any = await Promise.race([
                        lmscript.fetchSources(media.tmdbId, media.type, season, episode),
                        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 5500))
                    ]);
                    const hdrs = data?.headers || {};
                    await Promise.allSettled((data?.sources || []).map(async (src: any, idx: number) => {
                        if (!src?.url || !isCleanEnglishStream(src.url, src.server, src.quality)) return;
                        const ok = await verifyPlayableStream(src.url, src.headers || hdrs, 3400);
                        if (!ok) return;
                        const item = {
                            serverName: src.server || `AES Stream ${idx + 1}`,
                            url: src.url,
                            quality: src.quality || '1080p',
                            isM3U8: Boolean(src.isM3U8 || src.url.includes('.m3u8')),
                            headers: src.headers || hdrs
                        };
                        list.push(item);
                        sharedPartial.push(item);
                    }));
                } catch {}
                return list;
            },
            (val) => Array.isArray(val) && val.length > 0
        );

        const settled = await Promise.race([
            rawItemsPromise,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 6500), 7500)))
        ]);
        items = Array.isArray(settled) && settled.length > 0 ? settled : [...sharedPartial];
    }

    return items.map((it, idx) => ({
        url: Object.keys(it.headers).length > 0 ? createProxyFn(it.url, it.headers) : it.url,
        quality: it.quality,
        type: getSourceType(it.url, it.isM3U8),
        server: it.serverName,
        audioTracks: [{ language: 'en', label: 'English' }],
        provider: {
            name: `${providerName} (${it.serverName})`,
            id: `${providerId}-${it.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}-${idx + 1}`
        }
    } as Source));
}

// Prewarm Hexa Cap PoW token & CineJoy server list at startup to cut cold latency
getHexaCapToken().catch(() => {});
getCinejoyServerList().catch(() => {});

export function prewarmSharedUpstreams(media: {
    tmdbId: string;
    type: 'movie' | 'tv';
    season?: number;
    episode?: number;
    title?: string;
    year?: number | string;
    imdbId?: string;
}): void {
    const season = Number(media.season || 1) || 1;
    const episode = Number(media.episode || 1) || 1;
    const segment = media.type === 'tv'
        ? `tv/${media.tmdbId}/${season}/${episode}`
        : `movie/${media.tmdbId}`;
    const mediaStub = {
        tmdbId: media.tmdbId,
        type: media.type,
        season,
        episode,
        s: season,
        e: episode,
        title: media.title || '',
        year: media.year || '',
        imdbId: media.imdbId || ''
    } as any;

    // Prewarm the fastest verified high-yield core upstreams so outbound sockets never saturate on cold bursts
    fetchVidnestBackendRaw('flixhq', segment, 5500).catch(() => {});
    if (media.type === 'movie') {
        fetchVidnestBackendRaw('vidzee', segment, 5500).catch(() => {});
    }
    resolvePurstreamNative(mediaStub, 'prewarm', 'Prewarm', (u) => u, 6500).catch(() => {});
    resolveMeowTvNative(mediaStub, 'prewarm', 'Prewarm', (u) => u, 6500).catch(() => {});
    resolveCinemaArmyNative(mediaStub, 'prewarm', 'Prewarm', 6500).catch(() => {});
}

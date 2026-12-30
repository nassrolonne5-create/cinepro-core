export interface ProxyHeaderMap {
    [key: string]: string;
}

export const DEFAULT_PROXY_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

const STRIPPED_REQUEST_HEADERS = new Set([
    'host',
    'content-length',
    'connection',
    'accept-encoding',
    'transfer-encoding',
    'upgrade',
    'keep-alive',
    'te',
    'trailer'
]);

const STRIPPED_MANIFEST_CHILD_HEADERS = new Set([
    ...STRIPPED_REQUEST_HEADERS,
    'range',
    'if-range',
    'if-none-match',
    'if-modified-since'
]);

/**
 * Returns true if the URL is clearly an HLS or DASH manifest rather than a direct binary video file.
 */
export function looksLikeManifestUrl(url: string): boolean {
    if (!url) return false;
    return (
        /\.(m3u8|mpd)(\?|$)/i.test(url) ||
        /(?:master|index|playlist)\.txt(\?|$)/i.test(url) ||
        /\/m3u8(?:\?|$)/i.test(url) ||
        /\/movy\/pl\//i.test(url)
    );
}

/**
 * Normalizes upstream headers, strips hop-by-hop headers, and auto-pairs Origin <-> Referer
 * when one is present without the other (prevents 403s on strict CDNs like planetaryodyssey.xyz).
 */
export function sanitizeUpstreamHeaders(
    rawHeaders?: Record<string, any>,
    options: { stripRange?: boolean } = {}
): ProxyHeaderMap {
    const blocked = options.stripRange ? STRIPPED_MANIFEST_CHILD_HEADERS : STRIPPED_REQUEST_HEADERS;
    const clean: ProxyHeaderMap = {};
    let originKey: string | null = null;
    let refererKey: string | null = null;
    let hasUa = false;
    let hasAccept = false;

    if (rawHeaders && typeof rawHeaders === 'object') {
        for (const [k, v] of Object.entries(rawHeaders)) {
            if (v === undefined || v === null) continue;
            const low = k.toLowerCase();
            if (blocked.has(low)) continue;
            const val = String(v).trim();
            if (!val) continue;
            clean[k] = val;
            if (low === 'origin') originKey = k;
            else if (low === 'referer') refererKey = k;
            else if (low === 'user-agent') hasUa = true;
            else if (low === 'accept') hasAccept = true;
        }
    }

    if (!hasUa) {
        clean['User-Agent'] = DEFAULT_PROXY_UA;
    }
    if (!hasAccept) {
        clean['Accept'] = '*/*';
    }

    // Auto-pair Origin <-> Referer when only one is supplied
    if (refererKey && !originKey) {
        try {
            const refOrigin = new URL(clean[refererKey]).origin;
            if (refOrigin && refOrigin !== 'null') {
                clean['Origin'] = refOrigin;
            }
        } catch {}
    } else if (originKey && !refererKey) {
        try {
            const orig = new URL(clean[originKey]).origin;
            if (orig && orig !== 'null') {
                clean['Referer'] = `${orig}/`;
            }
        } catch {}
    }

    return clean;
}

/**
 * RFC 3986 safe URL resolution for HLS/DASH manifests.
 * Unlike naive lastIndexOf('/') parsing, this handles query parameters containing slashes
 * and post-redirect base URLs accurately.
 */
export function resolveManifestUrl(baseUrl: string, targetUrl: string): string {
    const trimmed = targetUrl.trim();
    if (!trimmed) return trimmed;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    try {
        return new URL(trimmed, baseUrl).toString();
    } catch {
        return trimmed;
    }
}

/**
 * Rewrites all HLS playlist URIs (every non-comment line per RFC 8216 + all URI="..." tag attributes)
 * against the post-redirect effectiveBaseUrl, with Range and hop-by-hop headers stripped from child URLs.
 */
export function rewriteHlsManifest(
    content: string,
    effectiveBaseUrl: string,
    rawHeaders: Record<string, any> | undefined,
    createProxyUrl: (resolvedUrl: string, headers: ProxyHeaderMap) => string
): string {
    const childHeaders = sanitizeUpstreamHeaders(rawHeaders, { stripRange: true });
    const lines = content.split(/\r?\n/);
    const out: string[] = [];

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
            out.push(line);
            continue;
        }

        if (trimmed.startsWith('#')) {
            if (/URI\s*=\s*["']([^"']+)["']/i.test(line)) {
                const rewrittenTag = line.replace(/URI\s*=\s*["']([^"']+)["']/gi, (match, capturedUrl) => {
                    const resolved = resolveManifestUrl(effectiveBaseUrl, capturedUrl);
                    const proxied = createProxyUrl(resolved, childHeaders);
                    const quote = match.includes('"') ? '"' : "'";
                    return `URI=${quote}${proxied}${quote}`;
                });
                out.push(rewrittenTag);
            } else {
                out.push(line);
            }
            continue;
        }

        // Per RFC 8216, every non-empty non-comment line in an HLS playlist is a URI
        // (including extensionless CDN chunk IDs such as "chunk_042" or "?seg=1").
        const resolved = resolveManifestUrl(effectiveBaseUrl, trimmed);
        const proxied = createProxyUrl(resolved, childHeaders);
        const indent = line.match(/^\s*/)?.[0] ?? '';
        out.push(indent + proxied);
    }

    return out.join('\n');
}

/**
 * Builds targeted fallback header sets when an upstream CDN responds with HTTP 401/403.
 * 1) Cross-origin strip: if Referer/Origin point to a different host than the segment CDN,
 *    retrying without them fixes CDNs (CloudFront/R2/Fastly) that reject foreign referers.
 * 2) Self-origin pairing: retrying with targetUrl's own origin/referer fixes CDNs that enforce
 *    same-origin hotlink checks.
 */
export function build403HeaderFallbacks(
    targetUrl: string,
    currentHeaders: ProxyHeaderMap
): ProxyHeaderMap[] {
    const fallbacks: ProxyHeaderMap[] = [];
    let targetOrigin = '';
    try {
        targetOrigin = new URL(targetUrl).origin;
    } catch {
        return fallbacks;
    }

    const getHeaderCI = (map: ProxyHeaderMap, name: string): string | undefined => {
        const key = Object.keys(map).find((k) => k.toLowerCase() === name.toLowerCase());
        return key ? map[key] : undefined;
    };

    const stripOriginReferer = (map: ProxyHeaderMap): ProxyHeaderMap => {
        const next: ProxyHeaderMap = {};
        for (const [k, v] of Object.entries(map)) {
            const low = k.toLowerCase();
            if (low === 'origin' || low === 'referer') continue;
            next[k] = v;
        }
        return next;
    };

    const curOrigin = getHeaderCI(currentHeaders, 'origin') || '';
    const curReferer = getHeaderCI(currentHeaders, 'referer') || '';
    const hasOriginOrReferer = Boolean(curOrigin || curReferer);

    // Fallback 1: Strip foreign Origin/Referer
    if (hasOriginOrReferer) {
        let isForeign = false;
        try {
            if (curOrigin && new URL(curOrigin).origin !== targetOrigin) isForeign = true;
            if (curReferer && new URL(curReferer).origin !== targetOrigin) isForeign = true;
        } catch {
            isForeign = true;
        }
        if (isForeign) {
            fallbacks.push(stripOriginReferer(currentHeaders));
        }
    }

    // Fallback 2: Same-origin Origin + Referer
    if (curOrigin !== targetOrigin || curReferer !== `${targetOrigin}/`) {
        const sameOrigin = stripOriginReferer(currentHeaders);
        sameOrigin['Origin'] = targetOrigin;
        sameOrigin['Referer'] = `${targetOrigin}/`;
        fallbacks.push(sameOrigin);
    }

    // Fallback 3: Plain bare UA-only request if same-origin was already sent
    if (hasOriginOrReferer && fallbacks.length < 2) {
        const bare = stripOriginReferer(currentHeaders);
        const alreadyQueued = fallbacks.some((f) => !f['Origin'] && !f['Referer']);
        if (!alreadyQueued) {
            fallbacks.push(bare);
        }
    }

    return fallbacks;
}

/**
 * Decodes proxy query parameters tolerantly:
 * - Standard ?data=<uriEncodedJson>
 * - Double-encoded ?data=%257B...
 * - Direct ?url=<httpUrl>&headers=<json>&referer=<ref>
 */
export function decodeFlexibleProxyQuery(query: Record<string, any> | undefined): {
    url: string;
    headers: ProxyHeaderMap;
} | null {
    if (!query || typeof query !== 'object') return null;

    if (typeof query.data === 'string' && query.data.trim()) {
        let candidate = query.data.trim();
        for (let i = 0; i < 3; i++) {
            try {
                const parsed = JSON.parse(candidate);
                if (parsed && typeof parsed.url === 'string' && parsed.url.trim()) {
                    return {
                        url: parsed.url.trim(),
                        headers: parsed.headers && typeof parsed.headers === 'object' ? parsed.headers : {}
                    };
                }
            } catch {}
            try {
                const next = decodeURIComponent(candidate);
                if (next === candidate) break;
                candidate = next;
            } catch {
                break;
            }
        }
    }

    if (typeof query.url === 'string' && query.url.trim()) {
        let rawUrl = query.url.trim();
        if (rawUrl.includes('%3A%2F%2F') || rawUrl.includes('%3a%2f%2f')) {
            try {
                rawUrl = decodeURIComponent(rawUrl);
            } catch {}
        }
        let headers: ProxyHeaderMap = {};
        if (typeof query.headers === 'string' && query.headers.trim()) {
            try {
                const parsedH = JSON.parse(decodeURIComponent(query.headers));
                if (parsedH && typeof parsedH === 'object') headers = parsedH;
            } catch {
                try {
                    const parsedH = JSON.parse(query.headers);
                    if (parsedH && typeof parsedH === 'object') headers = parsedH;
                } catch {}
            }
        }
        if (typeof query.referer === 'string' && query.referer.trim()) {
            headers['Referer'] = query.referer.trim();
        }
        if (typeof query.origin === 'string' && query.origin.trim()) {
            headers['Origin'] = query.origin.trim();
        }
        return { url: rawUrl, headers };
    }

    return null;
}

/**
 * Extracts the real upstream URL from either a /v1/proxy?data=... URL or a direct URL.
 */
export function extractUpstreamUrlFromProxy(url: string): string {
    if (!url) return '';
    try {
        const parsed = new URL(url, 'http://localhost:3000');
        const data = parsed.searchParams.get('data');
        if (data) {
            const decoded = decodeFlexibleProxyQuery({ data });
            if (decoded?.url) return decoded.url;
        }
        const direct = parsed.searchParams.get('url');
        if (direct && /^https?:\/\//i.test(direct)) return direct;
        return url;
    } catch {
        return url;
    }
}

interface HostHealthBucket {
    ok: number;
    fail: number;
    windowStart: number;
}

/**
 * Tracks live proxy playback outcomes so expired/failing URLs are quarantined immediately
 * and degraded hosts are automatically demoted below healthy hosts in API responses.
 */
export class ProxyHealthTracker {
    private readonly hostBuckets = new Map<string, HostHealthBucket>();
    private readonly quarantinedUrls = new Map<string, number>();
    private readonly urlFailCounts = new Map<string, number>();
    private readonly childToParent = new Map<string, string>();
    private readonly windowMs: number;
    private readonly quarantineMs: number;
    private readonly maxLinks: number = 5000;

    constructor(windowMs: number = 3 * 60 * 1000, quarantineMs: number = 3 * 60 * 1000) {
        this.windowMs = windowMs;
        this.quarantineMs = quarantineMs;
    }

    private extractHost(rawUrl: string): string | null {
        try {
            return new URL(extractUpstreamUrlFromProxy(rawUrl)).hostname.toLowerCase();
        } catch {
            return null;
        }
    }

    private getBucket(host: string, now: number): HostHealthBucket {
        let bucket = this.hostBuckets.get(host);
        if (!bucket || now - bucket.windowStart > this.windowMs) {
            bucket = { ok: 0, fail: 0, windowStart: now };
            this.hostBuckets.set(host, bucket);
        }
        return bucket;
    }

    /**
     * Links a rewritten HLS variant or segment URL back to its parent manifest URL
     * so a failing child segment immediately quarantines the parent across all mirrors.
     */
    linkChildToParent(childUrl: string, parentUrl: string): void {
        const child = extractUpstreamUrlFromProxy(childUrl);
        const parent = extractUpstreamUrlFromProxy(parentUrl);
        if (!child || !parent || child === parent) return;
        if (this.childToParent.size >= this.maxLinks && !this.childToParent.has(child)) {
            const oldest = this.childToParent.keys().next().value;
            if (oldest !== undefined) this.childToParent.delete(oldest);
        }
        this.childToParent.set(child, parent);
    }

    private quarantineWithParents(upstream: string, now: number): void {
        let cur: string | undefined = upstream;
        const visited = new Set<string>();
        let hops = 0;
        while (cur && hops < 4 && !visited.has(cur)) {
            visited.add(cur);
            this.quarantinedUrls.set(cur, now + this.quarantineMs);
            cur = this.childToParent.get(cur);
            hops++;
        }
        if (this.quarantinedUrls.size > 2000) {
            for (const [k, exp] of this.quarantinedUrls.entries()) {
                if (exp <= now) this.quarantinedUrls.delete(k);
            }
        }
    }

    recordSuccess(rawUrl: string, now: number = Date.now()): void {
        const upstream = extractUpstreamUrlFromProxy(rawUrl);
        this.quarantinedUrls.delete(upstream);
        this.urlFailCounts.delete(upstream);
        const host = this.extractHost(upstream);
        if (!host) return;
        const bucket = this.getBucket(host, now);
        bucket.ok++;
    }

    recordFailure(rawUrl: string, statusCode: number, now: number = Date.now()): void {
        const upstream = extractUpstreamUrlFromProxy(rawUrl);
        const isTerminal =
            statusCode === 401 ||
            statusCode === 403 ||
            statusCode === 404 ||
            statusCode === 410 ||
            statusCode === 451;

        const prevFails = this.urlFailCounts.get(upstream) ?? 0;
        const nextFails = prevFails + 1;
        this.urlFailCounts.set(upstream, nextFails);
        if (this.urlFailCounts.size > 2000) {
            const oldest = this.urlFailCounts.keys().next().value;
            if (oldest !== undefined) this.urlFailCounts.delete(oldest);
        }

        if (isTerminal || (statusCode >= 500 && nextFails >= 3)) {
            this.quarantineWithParents(upstream, now);
        }

        const host = this.extractHost(upstream);
        if (!host) return;
        const bucket = this.getBucket(host, now);
        bucket.fail++;
    }

    isUrlQuarantined(rawUrl: string, now: number = Date.now()): boolean {
        const upstream = extractUpstreamUrlFromProxy(rawUrl);
        let cur: string | undefined = upstream;
        const visited = new Set<string>();
        let hops = 0;
        while (cur && hops < 4 && !visited.has(cur)) {
            visited.add(cur);
            const until = this.quarantinedUrls.get(cur);
            if (until) {
                if (until <= now) {
                    this.quarantinedUrls.delete(cur);
                } else {
                    return true;
                }
            }
            cur = this.childToParent.get(cur);
            hops++;
        }
        return false;
    }

    /**
     * Returns a negative score adjustment for hosts currently failing in live playback.
     */
    getHostScorePenalty(rawUrl: string, now: number = Date.now()): number {
        const host = this.extractHost(rawUrl);
        if (!host) return 0;
        const bucket = this.hostBuckets.get(host);
        if (!bucket || now - bucket.windowStart > this.windowMs) return 0;
        const total = bucket.ok + bucket.fail;
        if (bucket.fail < 2 || total === 0) return 0;
        const failRate = bucket.fail / total;
        if (failRate >= 0.75) return -220;
        if (failRate >= 0.5) return -120;
        return 0;
    }

    getStats(now: number = Date.now()): { quarantinedUrls: number; trackedParents: number; trackedHosts: number } {
        let active = 0;
        for (const [k, exp] of this.quarantinedUrls.entries()) {
            if (exp <= now) this.quarantinedUrls.delete(k);
            else active++;
        }
        return {
            quarantinedUrls: active,
            trackedParents: this.childToParent.size,
            trackedHosts: this.hostBuckets.size
        };
    }
}

export const sharedProxyHealth = new ProxyHealthTracker();

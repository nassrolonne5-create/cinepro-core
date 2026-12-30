import test from 'node:test';
import assert from 'node:assert/strict';
import {
    countUniqueUpstreamHosts,
    isRichCachedResponse,
    mergeSources,
    formatAndNamespaceSources
} from './threePillars.js';
import {
    DEFAULT_VIDNEST_BACKENDS,
    normalizeVidnestBackendPath,
    collectProviderTasks,
    generateRiveKeyV2,
    isCleanEnglishStream
} from './utils/vidnestV2.js';
import { unwrapAndBuildProxyUrl } from './providers/rivestream/rivestream.js';

test('DEFAULT_VIDNEST_BACKENDS keeps healthy flixhq/vidzee and remaps dead rpmvid/ophim', () => {
    const paths = DEFAULT_VIDNEST_BACKENDS.map((b) => b.path);
    assert.ok(paths.includes('flixhq'));
    assert.ok(paths.includes('vidzee'));
    assert.ok(!paths.includes('ophim'));
    assert.ok(!paths.includes('rpmvid'));
    assert.equal(normalizeVidnestBackendPath('flixhq', 'vidsrc'), 'flixhq');
    const mappedRpm = normalizeVidnestBackendPath('rpmvid', 'vidsrc');
    const mappedOphim = normalizeVidnestBackendPath('ophim', 'vidsrc');
    assert.ok(mappedRpm === 'flixhq' || mappedRpm === 'vidzee');
    assert.ok(mappedOphim === 'flixhq' || mappedOphim === 'vidzee');
});

test('isRichCachedResponse rejects small unhydrated partial caches and accepts rich or hydrated caches', () => {
    const makeSource = (i: number, host: string) => ({
        url: `https://${host}/stream-${i}.m3u8`,
        server: `Prov${i} (Mirror)`,
        provider: { id: `prov-${i}`, name: `Prov${i}` }
    });

    const partial23 = {
        sources: Array.from({ length: 23 }, (_, i) => makeSource(i, i % 2 === 0 ? 'hosta.com' : 'hostb.com'))
    };
    assert.equal(isRichCachedResponse(partial23), false);

    const hydrated30 = {
        _hydrated: true,
        sources: Array.from({ length: 30 }, (_, i) => makeSource(i, i % 2 === 0 ? 'hosta.com' : 'hostb.com'))
    };
    assert.equal(isRichCachedResponse(hydrated30), true);

    const rich90 = {
        sources: Array.from({ length: 90 }, (_, i) => makeSource(i, `host${i % 4}.com`))
    };
    assert.equal(isRichCachedResponse(rich90), true);
});

test('countUniqueUpstreamHosts unwraps /v1/proxy payloads accurately', () => {
    const proxiedA = `http://localhost:3000/v1/proxy?data=${encodeURIComponent(JSON.stringify({ url: 'https://cdn-a.example.com/master.m3u8' }))}`;
    const proxiedB = `http://localhost:3000/v1/proxy?data=${encodeURIComponent(JSON.stringify({ url: 'https://cdn-b.example.com/index.m3u8' }))}`;
    const directC = 'https://cdn-c.example.com/video.mp4';
    assert.equal(countUniqueUpstreamHosts([{ url: proxiedA }, { url: proxiedB }, { url: directC }]), 3);
});

test('mergeSources and formatAndNamespaceSources preserve distinct provider servers without collapsing them', () => {
    const formatted = formatAndNamespaceSources([
        { url: 'https://cdn1.example.com/a.m3u8', server: 'FlixHQ 4K', quality: '4K', provider: { id: 'vidsrc', name: 'VidSrc' } },
        { url: 'https://cdn1.example.com/a.m3u8', server: 'FlixHQ 4K', quality: '4K', provider: { id: 'vidrock', name: 'VidRock' } },
        { url: 'https://cdn2.example.com/b.m3u8', server: 'FlixHQ 1080p', quality: '1080p', provider: { id: 'vidsrc', name: 'VidSrc' } }
    ]);
    assert.equal(formatted.length, 3);
    const merged = mergeSources(formatted.slice(0, 1), formatted.slice(1));
    assert.equal(merged.length, 3);
});

test('collectProviderTasks resolves immediately when all tasks finish fast', async () => {
    const t0 = Date.now();
    const res = await collectProviderTasks([
        Promise.resolve({
            sources: [{ url: 'https://cdn.example.com/1.m3u8', quality: '1080p', type: 'hls', server: 'A' } as any]
        }),
        Promise.resolve({
            sources: [{ url: 'https://cdn.example.com/2.m3u8', quality: '4K', type: 'hls', server: 'B' } as any]
        })
    ], 4800);
    assert.equal(res.sources.length, 2);
    assert.ok(Date.now() - t0 < 1000);
});

test('generateRiveKeyV2 produces deterministic 24-char base64url HMAC signature', () => {
    const fixedTime = 1796515200000;
    const key1 = generateRiveKeyV2('299536', fixedTime);
    const key2 = generateRiveKeyV2('299536', fixedTime);
    const globalKey = generateRiveKeyV2(undefined, fixedTime);
    assert.equal(key1, key2);
    assert.equal(key1.length, 24);
    assert.match(key1, /^[A-Za-z0-9_-]{24}$/);
    assert.notEqual(key1, globalKey);
});

test('unwrapAndBuildProxyUrl unwraps cors.corsflix.net and preserves inner headers', () => {
    const innerUrl = 'https://67.rivo.st/m3u8-proxy.m3u8?p=test';
    const innerHeaders = { Origin: 'https://f.rivo.st', Referer: 'https://f.rivo.st/' };
    const wrapped = `https://cors.corsflix.net/m3u8?url=${encodeURIComponent(innerUrl)}&headers=${encodeURIComponent(JSON.stringify(innerHeaders))}`;
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> | undefined;
    const out = unwrapAndBuildProxyUrl(wrapped, undefined, (u, h) => {
        capturedUrl = u;
        capturedHeaders = h;
        return `http://localhost:3000/v1/proxy?url=${encodeURIComponent(u)}`;
    });
    assert.equal(capturedUrl, innerUrl);
    assert.deepEqual(capturedHeaders, innerHeaders);
    assert.ok(out.includes(encodeURIComponent(innerUrl)));
});

test('formatAndNamespaceSources is idempotent and normalizes space-prefixed provider labels', () => {
    const first = formatAndNamespaceSources([
        { url: 'https://cdn1.example.com/a.mkv', server: 'Icefy MKV', quality: '1080p', type: 'mkv', provider: { id: 'icefy', name: 'Icefy' } },
        { url: 'https://cdn2.example.com/b.m3u8', server: 'FlixHQ 480p', quality: '480p', type: 'hls', provider: { id: 'flixhq', name: 'FlixHQ' } }
    ]);
    assert.equal(first[0].server, 'Icefy (MKV)');
    assert.equal(first[0].provider.name, 'Icefy (MKV)');
    assert.equal(first[0].type, 'mp4');
    assert.equal(first[1].server, 'FlixHQ (480p)');

    const second = formatAndNamespaceSources(first);
    assert.equal(second[0].server, 'Icefy (MKV)');
    assert.equal(second[0].provider.name, 'Icefy (MKV)');
    assert.equal(second[1].server, 'FlixHQ (480p)');
    assert.equal(second[1].provider.name, 'FlixHQ (480p)');
});

test('isCleanEnglishStream rejects dead ailok.pe, fzmovies.net, and ngcloud.app hosts', () => {
    assert.equal(isCleanEnglishStream('https://cdn.ailok.pe/stream.m3u8', 'VidLink'), false);
    assert.equal(isCleanEnglishStream('https://dl.fzmovies.net/movie.mp4', 'VidLink'), false);
    assert.equal(isCleanEnglishStream('https://cdn2.ngcloud.app/index.m3u8', 'DCloud'), false);
    assert.equal(isCleanEnglishStream('https://planetaryodyssey.xyz/master.m3u8', 'Meow Peak'), true);
});

test('knownThirdPartyProxies preserves encrypted ?url= token on stream.animeparadise.moe', async () => {
    const { knownThirdPartyProxies } = await import('./thirdPartyProxies.js');
    const url = 'https://stream.animeparadise.moe/m3u8?url=RQJO4M2jGqMQgTXmnRBbVvoAKiogsU7D';
    const patterns = knownThirdPartyProxies['https://stream.animeparadise.moe'] || [];
    assert.ok(patterns.length > 0);
    const match = url.match(patterns[0]);
    assert.equal(match?.[1], url);
});

test('rewriteHlsManifest strips Range, pairs Origin/Referer, resolves query-with-slash base URLs, and rewrites extensionless segments', async () => {
    const { rewriteHlsManifest, resolveManifestUrl } = await import('./utils/proxyHardening.js');

    // RFC 3986 resolution even when base URL query contains slashes
    assert.equal(
        resolveManifestUrl('https://edge42.cdn.net/hls/abc/master.m3u8?ref=https://foo.com/bar/baz', 'chunk_001?tok=xyz'),
        'https://edge42.cdn.net/hls/abc/chunk_001?tok=xyz'
    );

    const manifest = [
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        '#EXT-X-KEY:METHOD=AES-128,URI="enc.key?id=1"',
        '#EXTINF:6.0,',
        'chunk_001',
        '#EXTINF:6.0,',
        'seg002?token=abc'
    ].join('\n');

    const captured: Array<{ url: string; headers: Record<string, string> }> = [];
    const rewritten = rewriteHlsManifest(
        manifest,
        'https://edge42.cdn.net/hls/abc/index.m3u8?sig=999',
        { Referer: 'https://meowtv.ru/', Range: 'bytes=0-4095', range: 'bytes=0-4095' },
        (u, h) => {
            captured.push({ url: u, headers: h });
            return `/v1/proxy?data=${encodeURIComponent(JSON.stringify({ url: u, headers: h }))}`;
        }
    );

    assert.equal(captured.length, 3);
    assert.equal(captured[0].url, 'https://edge42.cdn.net/hls/abc/enc.key?id=1');
    assert.equal(captured[1].url, 'https://edge42.cdn.net/hls/abc/chunk_001');
    assert.equal(captured[2].url, 'https://edge42.cdn.net/hls/abc/seg002?token=abc');
    for (const item of captured) {
        assert.equal(item.headers.Range, undefined);
        assert.equal(item.headers.range, undefined);
        assert.equal(item.headers.Origin, 'https://meowtv.ru');
        assert.equal(item.headers.Referer, 'https://meowtv.ru/');
    }
    assert.ok(!rewritten.includes('bytes=0-4095'));
});

test('build403HeaderFallbacks strips foreign Referer/Origin first and then tries same-origin pairing', async () => {
    const { build403HeaderFallbacks } = await import('./utils/proxyHardening.js');
    const fallbacks = build403HeaderFallbacks('https://seg-cdn.example.net/v/1.ts', {
        'User-Agent': 'UA',
        Origin: 'https://player.other.site',
        Referer: 'https://player.other.site/'
    });
    assert.equal(fallbacks.length, 2);
    assert.equal(fallbacks[0].Origin, undefined);
    assert.equal(fallbacks[0].Referer, undefined);
    assert.equal(fallbacks[1].Origin, 'https://seg-cdn.example.net');
    assert.equal(fallbacks[1].Referer, 'https://seg-cdn.example.net/');
});

test('decodeFlexibleProxyQuery handles standard, double-encoded ?data=, and direct ?url= params', async () => {
    const { decodeFlexibleProxyQuery } = await import('./utils/proxyHardening.js');
    const payload = JSON.stringify({ url: 'https://cdn.example.com/a.m3u8', headers: { Referer: 'https://ref.example/' } });
    const doubleEncoded = encodeURIComponent(encodeURIComponent(payload));

    const resDouble = decodeFlexibleProxyQuery({ data: doubleEncoded });
    assert.equal(resDouble?.url, 'https://cdn.example.com/a.m3u8');
    assert.equal(resDouble?.headers.Referer, 'https://ref.example/');

    const resDirect = decodeFlexibleProxyQuery({ url: 'https://cdn.example.com/b.m3u8', referer: 'https://meowtv.ru/' });
    assert.equal(resDirect?.url, 'https://cdn.example.com/b.m3u8');
    assert.equal(resDirect?.headers.Referer, 'https://meowtv.ru/');
});

test('ProxyHealthTracker quarantines terminal failures and penalizes failing hosts until recovered', async () => {
    const { ProxyHealthTracker } = await import('./utils/proxyHardening.js');
    const tracker = new ProxyHealthTracker(60_000, 30_000);
    const t0 = 1_000_000;
    const urlA = 'https://flaky.cdn.test/a.m3u8';
    const urlB = 'https://flaky.cdn.test/b.m3u8';
    const proxiedA = `http://localhost:3000/v1/proxy/video.mp4?data=${encodeURIComponent(JSON.stringify({ url: urlA }))}`;

    tracker.recordFailure(proxiedA, 403, t0);
    assert.equal(tracker.isUrlQuarantined(proxiedA, t0 + 1000), true);
    assert.equal(tracker.isUrlQuarantined(proxiedA, t0 + 31_000), false);

    tracker.recordFailure(urlB, 404, t0 + 2000);
    assert.equal(tracker.getHostScorePenalty(proxiedA, t0 + 3000), -220);

    // Recovery after successes reduces penalty
    tracker.recordSuccess(urlA, t0 + 4000);
    tracker.recordSuccess(urlB, t0 + 4100);
    tracker.recordSuccess(urlB, t0 + 4200);
    assert.equal(tracker.getHostScorePenalty(proxiedA, t0 + 5000), 0);
});

test('getCircuitBreakerSnapshot tracks open breakers accurately', async () => {
    const {
        recordProviderFailure,
        recordProviderSuccess,
        isProviderCircuitOpen,
        getCircuitBreakerSnapshot
    } = await import('./threePillars.js');

    const key = 'test-durability-provider:movie';
    recordProviderFailure(key);
    recordProviderFailure(key);
    assert.equal(isProviderCircuitOpen(key), false);
    recordProviderFailure(key);
    assert.equal(isProviderCircuitOpen(key), true);

    const snapOpen = getCircuitBreakerSnapshot();
    assert.ok(snapOpen.open.includes(key));

    recordProviderSuccess(key);
    assert.equal(isProviderCircuitOpen(key), false);
    const snapClosed = getCircuitBreakerSnapshot();
    assert.ok(!snapClosed.open.includes(key));
});

test('raceWithTimeout resolves fast value and returns fallback on timeout without hanging', async () => {
    const { raceWithTimeout, getUpstreamCacheStats } = await import('./utils/vidnestV2.js');
    const fast = await raceWithTimeout(Promise.resolve('ok'), 5000, 'fallback');
    assert.equal(fast, 'ok');

    const slow = await raceWithTimeout(
        new Promise<string>(() => {}),
        30,
        'fallback'
    );
    assert.equal(slow, 'fallback');

    const stats = getUpstreamCacheStats();
    assert.equal(typeof stats.upstream, 'number');
    assert.equal(typeof stats.negative, 'number');
    assert.equal(typeof stats.playable, 'number');
    assert.equal(typeof stats.inFlight, 'number');
});

test('ProxyHealthTracker propagates child segment failures to parent manifest across mirrors and escalates 5xx', async () => {
    const { ProxyHealthTracker } = await import('./utils/proxyHardening.js');
    const tracker = new ProxyHealthTracker(60_000, 60_000);
    const t0 = 2_000_000;
    const master = 'https://cdn.example.net/movie/master.m3u8';
    const variant = 'https://cdn.example.net/movie/1080p/index.m3u8';
    const seg = 'https://edge.example.net/movie/1080p/seg-001.ts';
    const mirroredMasterA = `http://localhost:3000/v1/proxy?data=${encodeURIComponent(JSON.stringify({ url: master, headers: { Referer: 'https://a.test/' } }))}`;
    const mirroredMasterB = `http://localhost:3000/v1/proxy?data=${encodeURIComponent(JSON.stringify({ url: master, headers: { Referer: 'https://b.test/' } }))}`;

    tracker.linkChildToParent(variant, master);
    tracker.linkChildToParent(seg, variant);

    // Child segment 403 immediately quarantines variant AND parent master across all mirrors
    tracker.recordFailure(seg, 403, t0);
    assert.equal(tracker.isUrlQuarantined(seg, t0 + 1000), true);
    assert.equal(tracker.isUrlQuarantined(variant, t0 + 1000), true);
    assert.equal(tracker.isUrlQuarantined(mirroredMasterA, t0 + 1000), true);
    assert.equal(tracker.isUrlQuarantined(mirroredMasterB, t0 + 1000), true);

    // Repeated 502s (3+) escalate into quarantine
    const origin5xx = 'https://origin-down.example.net/stream.m3u8';
    tracker.recordFailure(origin5xx, 502, t0);
    tracker.recordFailure(origin5xx, 502, t0 + 100);
    assert.equal(tracker.isUrlQuarantined(origin5xx, t0 + 200), false);
    tracker.recordFailure(origin5xx, 502, t0 + 200);
    assert.equal(tracker.isUrlQuarantined(origin5xx, t0 + 300), true);

    const hStats = tracker.getStats(t0 + 500);
    assert.ok(hStats.quarantinedUrls >= 4);
    assert.equal(hStats.trackedParents, 2);
});


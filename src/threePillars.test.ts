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


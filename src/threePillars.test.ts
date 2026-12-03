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
    collectProviderTasks
} from './utils/vidnestV2.js';

test('DEFAULT_VIDNEST_BACKENDS includes flixhq alongside ophim, rpmvid, and vidzee', () => {
    const paths = DEFAULT_VIDNEST_BACKENDS.map((b) => b.path);
    assert.ok(paths.includes('flixhq'));
    assert.ok(paths.includes('ophim'));
    assert.ok(paths.includes('rpmvid'));
    assert.ok(paths.includes('vidzee'));
    assert.equal(normalizeVidnestBackendPath('flixhq', 'vidsrc'), 'flixhq');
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

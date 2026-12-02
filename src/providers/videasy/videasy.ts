import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source,
    Subtitle
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveCinejoyNative,
    resolveLmscriptNative,
    resolvePurstreamNative,
    resolveVidnestV2,
    resolveRiveStreamClean,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class VideasyProvider extends BaseProvider {
    readonly id = 'videasy';
    readonly name = 'Videasy';
    readonly enabled = true;
    readonly BASE_URL = 'https://player.videasy.net';
    readonly HEADERS = {};

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5500)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5500)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        const [cjSettled, lmSettled, purSettled, v2Settled, riveSettled] = await Promise.allSettled([
            resolveCinejoyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            ),
            resolveLmscriptNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3400
            ),
            resolvePurstreamNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3400
            ),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Neon Lamda', path: 'ophim' },
                    { name: 'Cypher Prime', path: 'rpmvid' },
                    { name: 'Neon MKV', path: 'vidzee' }
                ],
                3000
            ),
            resolveRiveStreamClean(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                2400
            )
        ]);

        const cjSources = cjSettled.status === 'fulfilled' ? cjSettled.value.sources : ([] as Source[]);
        const cjSubs = cjSettled.status === 'fulfilled' ? cjSettled.value.subtitles : ([] as Subtitle[]);
        const lmSources = lmSettled.status === 'fulfilled' ? lmSettled.value : ([] as Source[]);
        const purSources = purSettled.status === 'fulfilled' ? purSettled.value : ([] as Source[]);
        const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : ([] as Source[]);
        const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : ([] as Subtitle[]);
        const riveSources = riveSettled.status === 'fulfilled' ? riveSettled.value : ([] as Source[]);

        return {
            sources: mergeProviderSources(cjSources, lmSources, purSources, v2Sources, riveSources),
            subtitles: [...cjSubs, ...v2Subs],
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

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
    resolveHexaNative,
    resolveCinejoyNative,
    resolveVidnestV2,
    resolveRiveStreamClean,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class VidgodProvider extends BaseProvider {
    readonly id = 'vidgod';
    readonly name = 'VidGod';
    readonly enabled = true;
    readonly BASE_URL = '';
    readonly HEADERS = {};

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5800)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5800)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        const [hexaSettled, cjSettled, v2Settled, riveSettled] = await Promise.allSettled([
            resolveHexaNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            ),
            resolveCinejoyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            ),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Pulsar Lamda', path: 'ophim' },
                    { name: 'Orion Prime', path: 'rpmvid' },
                    { name: 'Pulsar MKV', path: 'vidzee' }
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

        const hexaSources = hexaSettled.status === 'fulfilled' ? hexaSettled.value.sources : ([] as Source[]);
        const cjSources = cjSettled.status === 'fulfilled' ? cjSettled.value.sources : ([] as Source[]);
        const cjSubs = cjSettled.status === 'fulfilled' ? cjSettled.value.subtitles : ([] as Subtitle[]);
        const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : ([] as Source[]);
        const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : ([] as Subtitle[]);
        const riveSources = riveSettled.status === 'fulfilled' ? riveSettled.value : ([] as Source[]);

        const merged = mergeProviderSources(hexaSources, cjSources, v2Sources, riveSources);
        return { sources: merged, subtitles: [...cjSubs, ...v2Subs], diagnostics: [] };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

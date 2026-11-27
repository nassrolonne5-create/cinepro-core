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
    resolveVidnestV2,
    resolveRiveStreamClean,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class CinecatProvider extends BaseProvider {
    readonly id = 'cinecat';
    readonly name = 'CineCat';
    readonly enabled = true;
    readonly BASE_URL = 'https://beta.cinecat.eu';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://beta.cinecat.eu/',
        'Origin': 'https://beta.cinecat.eu'
    };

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

        const [cjSettled, v2Settled, riveSettled] = await Promise.allSettled([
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
                    { name: 'Zephyr Prime', path: 'rpmvid' },
                    { name: 'Zephyr Lamda', path: 'ophim' },
                    { name: 'Zephyr MKV', path: 'vidzee' }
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
        const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : ([] as Source[]);
        const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : ([] as Subtitle[]);
        const riveSources = riveSettled.status === 'fulfilled' ? riveSettled.value : ([] as Source[]);

        return {
            sources: mergeProviderSources(cjSources, v2Sources, riveSources),
            subtitles: [...cjSubs, ...v2Subs],
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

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
    resolveMeowTvNative,
    resolveVidupNative,
    resolveVidnestV2,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class EmbedSuProvider extends BaseProvider {
    readonly id = 'embedsu';
    readonly name = 'EmbedSU';
    readonly enabled = true;
    readonly BASE_URL = 'https://embed.su';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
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

        const [meowSettled, upSettled, v2Settled] = await Promise.allSettled([
            resolveMeowTvNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4000
            ),
            resolveVidupNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4600
            ),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Viper Prime', path: 'rpmvid' },
                    { name: 'Astra Lamda', path: 'ophim' },
                    { name: 'Direct MKV', path: 'vidzee' }
                ],
                3000
            )
        ]);

        const meowSources = meowSettled.status === 'fulfilled' ? meowSettled.value.sources : ([] as Source[]);
        const meowSubs = meowSettled.status === 'fulfilled' ? meowSettled.value.subtitles : ([] as Subtitle[]);
        const upSources = upSettled.status === 'fulfilled' ? upSettled.value.sources : ([] as Source[]);
        const upSubs = upSettled.status === 'fulfilled' ? upSettled.value.subtitles : ([] as Subtitle[]);
        const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : ([] as Source[]);
        const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : ([] as Subtitle[]);

        return {
            sources: mergeProviderSources(meowSources, upSources, v2Sources),
            subtitles: [...meowSubs, ...upSubs, ...v2Subs],
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

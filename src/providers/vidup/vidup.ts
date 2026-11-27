import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveVidupNative,
    resolveIcefyNative,
    resolveCinemaArmyNative,
    resolveVidnestV2,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class VidupProvider extends BaseProvider {
    readonly id = 'vidup';
    readonly name = 'VidUp';
    readonly enabled = true;
    readonly BASE_URL = 'https://vidup.to';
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

        const [nativeSettled, icefySettled, caSettled, v2Settled] = await Promise.allSettled([
            resolveVidupNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3200
            ),
            resolveIcefyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4000
            ),
            resolveCinemaArmyNative(media, this.id, this.name, 3800),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Prime HD', path: 'rpmvid' },
                    { name: 'Up Lamda', path: 'ophim' },
                    { name: 'Direct MKV', path: 'vidzee' }
                ],
                3000
            )
        ]);

        const nativeSources = nativeSettled.status === 'fulfilled' ? nativeSettled.value.sources : [];
        const nativeSubs = nativeSettled.status === 'fulfilled' ? nativeSettled.value.subtitles : [];
        const icefySources = icefySettled.status === 'fulfilled' ? icefySettled.value.sources : [];
        const icefySubs = icefySettled.status === 'fulfilled' ? icefySettled.value.subtitles : [];
        const caSources = caSettled.status === 'fulfilled' ? caSettled.value : [];
        const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : [];
        const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : [];

        return {
            sources: mergeProviderSources(nativeSources, icefySources, caSources, v2Sources),
            subtitles: [...nativeSubs, ...icefySubs, ...v2Subs],
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

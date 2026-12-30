import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveMeowTvNative,
    resolveVidupNative,
    resolveVidnestV2,
    collectProviderTasks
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
        return this.fetchSources(media);
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.fetchSources(media);
    }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        return collectProviderTasks([
            resolveMeowTvNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                14000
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
        ], 14500);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

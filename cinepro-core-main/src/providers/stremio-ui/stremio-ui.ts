import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolvePurstreamNative,
    resolveVidnestV2,
    resolveCinejoyNative,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class StremioUIProvider extends BaseProvider {
    readonly id = 'stremio';
    readonly name = 'Stremio';
    readonly enabled = true;
    readonly BASE_URL = 'https://v3-cinemeta.strem.io';
    readonly HEADERS = {};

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
            resolvePurstreamNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3600
            ),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'WebStreamr Lamda', path: 'ophim' },
                    { name: 'Nuvio Prime', path: 'rpmvid' },
                    { name: 'Stremio MKV', path: 'vidzee' }
                ],
                3000
            ),
            resolveCinejoyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            )
        ], 4800);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

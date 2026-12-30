import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveVidnestV2,
    resolveVidlinkNative,
    resolveCinejoyNative,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class ConsumetFlixHQProvider extends BaseProvider {
    readonly id = 'consumet-flixhq';
    readonly name = 'FlixHQ';
    readonly enabled = true;
    readonly BASE_URL = 'https://flixhq.to';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://flixhq.to/'
    };

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['tv', 'movies']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.extractSources(media);
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.extractSources(media);
    }

    private async extractSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        return collectProviderTasks([
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'UpCloud Lamda', path: 'ophim' },
                    { name: 'VidCloud Prime', path: 'rpmvid' },
                    { name: 'Direct MKV', path: 'vidzee' }
                ],
                3000
            ),
            resolveVidlinkNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3600
            ),
            resolveCinejoyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                15000
            )
        ], 15500);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

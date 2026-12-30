import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveVidnestV2,
    resolveIcefyNative,
    resolveMeowTvNative,
    resolvePurstreamNative,
    resolveCinejoyNative,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class VidRiftProvider extends BaseProvider {
    readonly id = 'vidrift';
    readonly name = 'VidRift';
    readonly enabled = true;
    readonly BASE_URL = 'https://embed.vidrift.in';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://embed.vidrift.in/',
        'Origin': 'https://embed.vidrift.in'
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
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Rift Lamda', path: 'ophim' },
                    { name: 'Rift Prime', path: 'rpmvid' },
                    { name: 'Rift MKV', path: 'vidzee' }
                ],
                4000
            ),
            resolveCinejoyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            ),
            resolvePurstreamNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4000
            ),
            resolveIcefyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4200
            ),
            resolveMeowTvNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4200
            )
        ], 4800);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

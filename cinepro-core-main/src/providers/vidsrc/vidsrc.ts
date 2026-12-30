import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveCinejoyNative,
    resolveMeowTvNative,
    resolveVidnestV2,
    resolveRiveStreamClean,
    resolveIcefyNative,
    resolvePurstreamNative,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class VidSrcProvider extends BaseProvider {
    readonly id = 'vidsrc';
    readonly name = 'VidSrc';
    readonly enabled = true;
    readonly BASE_URL = 'https://vidsrc.me';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Origin': 'https://vidnest.fun',
        'Referer': 'https://vidnest.fun/'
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
            resolveCinejoyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            ),
            resolveMeowTvNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4200
            ),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'CloudStream Lamda', path: 'ophim' },
                    { name: 'SuperEmbed Prime', path: 'rpmvid' },
                    { name: 'Direct MKV', path: 'vidzee' }
                ],
                4000
            ),
            resolveIcefyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4200
            ),
            resolvePurstreamNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4000
            ),
            resolveRiveStreamClean(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3600
            )
        ], 4800);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

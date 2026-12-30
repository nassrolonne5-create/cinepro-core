import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source
} from '@omss/framework';
import { trendimovies } from 'kaizoku-core';
import {
    getMediaSeasonEpisode,
    isCleanEnglishStream,
    verifyPlayableStream,
    resolveVidnestV2,
    resolveCinejoyNative,
    resolveHexaNative,
    resolveRiveStreamClean,
    collectVerifiedSources,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class ConsumetSFlixProvider extends BaseProvider {
    readonly id = 'consumet-sflix';
    readonly name = 'SFlixLine';
    readonly enabled = true;
    readonly BASE_URL = 'https://dsflix.win';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://dsflix.win/'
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
        const { season, episode } = getMediaSeasonEpisode(media);

        const trendiTask = (async () => {
            try {
                const downloads: any = await Promise.race([
                    (trendimovies as any).getDownloads(media.tmdbId, media.type, season, episode),
                    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 1800))
                ]);
                if (Array.isArray(downloads) && downloads.length > 0) {
                    const checks = downloads.map(async (item: any) => {
                        if (!item?.url || item.active === false) return null;
                        const q = item.quality || 'HD';
                        if (!isCleanEnglishStream(item.url, q, q)) return null;
                        if (!(await verifyPlayableStream(item.url, {}, 2200))) return null;
                        const serverName = `${this.name} (${q})`;
                        return {
                            url: item.url,
                            quality: q,
                            type: item.url.includes('.m3u8') ? 'hls' : 'mp4',
                            server: serverName,
                            audioTracks: [{ language: 'en', label: 'English' }],
                            provider: {
                                name: serverName,
                                id: `${this.id}-${q.toLowerCase().replace(/[^a-z0-9]/g, '')}`
                            }
                        } as Source;
                    });
                    return await collectVerifiedSources(checks, 2400);
                }
            } catch {}
            return [] as Source[];
        })();

        return collectProviderTasks([
            trendiTask,
            resolveCinejoyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                14000
            ),
            resolveHexaNative(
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
                    { name: 'UpCloud Lamda', path: 'ophim' },
                    { name: 'VidCloud Prime', path: 'rpmvid' },
                    { name: 'Direct MKV', path: 'vidzee' }
                ],
                4000
            ),
            resolveRiveStreamClean(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3600
            )
        ], 8000);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

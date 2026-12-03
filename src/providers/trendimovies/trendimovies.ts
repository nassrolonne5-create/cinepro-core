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
    resolveCinemaArmyNative,
    resolveVidlinkNative,
    resolveVidnestV2,
    resolveRiveStreamClean,
    collectVerifiedSources,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class TrendiMoviesProvider extends BaseProvider {
    readonly id = 'trendimovies';
    readonly name = 'TrendiMovies';
    readonly enabled = true;
    readonly BASE_URL = 'https://trendimovies.com';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://trendimovies.com/'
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
        const { season, episode } = getMediaSeasonEpisode(media);

        const directTask = (async () => {
            try {
                const links: any = await Promise.race([
                    (trendimovies as any).getDownloads(media.tmdbId, media.type, season, episode),
                    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 1800))
                ]);

                if (Array.isArray(links)) {
                    const checks = links.map(async (item: any) => {
                        if (!item?.url || item.active === false) return null;
                        const quality = item.quality || '1080p';
                        if (!isCleanEnglishStream(item.url, `Direct ${quality}`, quality)) return null;
                        if (!(await verifyPlayableStream(item.url, {}, 2200))) return null;
                        const isM3U8 = item.url.includes('.m3u8');
                        const serverName = `Direct ${quality}`;
                        return {
                            url: item.url,
                            quality,
                            type: isM3U8 ? 'hls' : 'mp4',
                            server: serverName,
                            audioTracks: [{ language: 'en', label: 'English' }],
                            provider: {
                                name: `${this.name} (${quality})`,
                                id: `${this.id}-${quality.toLowerCase().replace(/[^a-z0-9]/g, '')}`
                            }
                        } as Source;
                    });
                    return await collectVerifiedSources(checks, 2400);
                }
            } catch {}
            return [] as Source[];
        })();

        const caTask = resolveCinemaArmyNative(media, this.id, this.name, 4000).catch(() => [] as Source[]);

        const vlTask = resolveVidlinkNative(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            3800
        ).catch(() => ({ sources: [] as Source[], subtitles: [] }));

        const v2Task = resolveVidnestV2(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            [
                { name: 'Trendi Lamda', path: 'ophim' },
                { name: 'Trendi Prime', path: 'rpmvid' },
                { name: 'Trendi MKV', path: 'vidzee' }
            ],
            4000
        ).catch(() => ({ sources: [] as Source[], subtitles: [] }));

        const riveTask = resolveRiveStreamClean(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            3600
        ).catch(() => [] as Source[]);

        return collectProviderTasks([directTask, caTask, vlTask, v2Task, riveTask], 4800);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

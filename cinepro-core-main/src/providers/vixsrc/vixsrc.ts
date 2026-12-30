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
    resolveIcefyNative,
    resolveVidnestV2,
    resolveRiveStreamClean,
    collectVerifiedSources,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class VixsrcProvider extends BaseProvider {
    readonly id = 'vixsrc';
    readonly name = 'VixSrc';
    readonly enabled = true;
    readonly BASE_URL = 'https://vixsrc.to';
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
        const { season, episode } = getMediaSeasonEpisode(media);

        const directTask = (async () => {
            try {
                const downloads: any = await Promise.race([
                    (trendimovies as any).getDownloads(media.tmdbId, media.type, season, episode),
                    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 1800))
                ]);
                if (Array.isArray(downloads) && downloads.length > 0) {
                    const checks = downloads.map(async (l: any) => {
                        if (!l?.url || l.active === false) return null;
                        const q = l.quality || 'HD';
                        if (!isCleanEnglishStream(l.url, `Direct ${q}`, q)) return null;
                        if (!(await verifyPlayableStream(l.url, {}, 2200))) return null;
                        const serverName = `Direct ${q}`;
                        return {
                            url: l.url,
                            quality: q,
                            type: l.url.includes('.m3u8') ? 'hls' : 'mp4',
                            server: serverName,
                            audioTracks: [{ language: 'en', label: 'English' }],
                            provider: {
                                name: `${this.name} (${q})`,
                                id: `${this.id}-${q.toLowerCase().replace(/[^a-z0-9]/g, '')}`
                            }
                        } as Source;
                    });
                    return await collectVerifiedSources(checks, 2400);
                }
            } catch {}
            return [] as Source[];
        })();

        const icefyTask = resolveIcefyNative(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            4200
        ).catch(() => ({ sources: [] as Source[], subtitles: [] }));

        const v2Task = resolveVidnestV2(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            [
                { name: 'Vix Lamda', path: 'ophim' },
                { name: 'Vix Prime', path: 'rpmvid' },
                { name: 'Vix MKV', path: 'vidzee' }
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

        return collectProviderTasks([directTask, icefyTask, v2Task, riveTask], 4800);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

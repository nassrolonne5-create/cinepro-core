import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source
} from '@omss/framework';
import { vidrock } from 'kaizoku-core';
import {
    getMediaSeasonEpisode,
    isCleanEnglishStream,
    verifyPlayableStream,
    resolveVidnestV2,
    resolvePurstreamNative,
    resolveIcefyNative,
    resolveCinejoyNative,
    resolveMeowTvNative,
    collectVerifiedSources,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class VidrockProvider extends BaseProvider {
    readonly id = 'vidrock';
    readonly name = 'VidRock';
    readonly enabled = true;
    readonly BASE_URL = '';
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
        const timeout = (ms: number) => new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));

        const nativeTask = (async () => {
            try {
                const data: any = await Promise.race([
                    vidrock.fetchSources(media.tmdbId, media.type, season, episode),
                    timeout(3200)
                ]);
                const headers = data?.headers || {};
                const seen = new Set<string>();

                const checks = (data?.sources || []).map(async (src: any) => {
                    if (!src?.url || seen.has(src.url) || !isCleanEnglishStream(src.url, src.server, src.quality)) return null;
                    seen.add(src.url);
                    const srcHeaders = src.headers || headers;
                    const ok = await verifyPlayableStream(src.url, srcHeaders, 2800);
                    if (!ok) return null;
                    const srvName = src.server || 'Orion';
                    const srvId = `${this.id}-${srvName.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
                    const forceMimeProxy = /money-\d+\.workers\.dev|hscow\.com|fcxmb\.com|cursed\.st|ferb\.st|lightspeed\.st|bright67\.online|1x2\.space/i.test(src.url);
                    const url = (forceMimeProxy || Object.keys(srcHeaders).length > 0) ? this.createProxyUrl(src.url, srcHeaders) : src.url;
                    return {
                        url,
                        quality: src.quality || '1080p',
                        type: src.isM3U8 || src.url.includes('.m3u8') ? 'hls' : 'mp4',
                        server: srvName,
                        audioTracks: [{ language: 'en', label: 'English' }],
                        provider: {
                            name: `${this.name} (${srvName})`,
                            id: srvId
                        }
                    } as Source;
                });

                return await collectVerifiedSources<Source>(checks, 2800);
            } catch {}
            return [] as Source[];
        })();

        const v2Task = resolveVidnestV2(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            [
                { name: 'Atlas Lamda', path: 'ophim' },
                { name: 'Orion Prime', path: 'rpmvid' },
                { name: 'Astra MKV', path: 'vidzee' }
            ],
            4000
        ).catch(() => ({ sources: [] as Source[], subtitles: [] }));

        const purTask = resolvePurstreamNative(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            4000
        ).catch(() => [] as Source[]);

        const iceTask = resolveIcefyNative(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            4200
        ).catch(() => ({ sources: [] as Source[], subtitles: [] }));

        const cineTask = resolveCinejoyNative(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            4400
        ).catch(() => ({ sources: [] as Source[], subtitles: [] }));

        const meowTask = resolveMeowTvNative(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            4200
        ).catch(() => ({ sources: [] as Source[], subtitles: [] }));

        return collectProviderTasks([nativeTask, v2Task, purTask, iceTask, cineTask, meowTask], 4800);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

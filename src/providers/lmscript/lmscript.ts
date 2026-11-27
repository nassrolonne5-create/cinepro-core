import { getSourceType } from '../../utils/streamType.js';
import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source,
    Subtitle
} from '@omss/framework';
import { lmscript } from 'kaizoku-core';
import {
    getMediaSeasonEpisode,
    isCleanEnglishStream,
    resolveVidnestV2,
    resolveVidlinkNative,
    resolveRiveStreamClean,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class LmscriptProvider extends BaseProvider {
    readonly id = 'lmscript';
    readonly name = 'LMScript';
    readonly enabled = true;
    readonly BASE_URL = 'https://lmscript.xyz';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36'
    };

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5500)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5500)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        const { season, episode } = getMediaSeasonEpisode(media);

        const nativeTask = (async () => {
            const sources: Source[] = [];
            if (media.type === 'tv') {
                return sources;
            }
            try {
                const data: any = await Promise.race([
                    lmscript.fetchSources(media.tmdbId, media.type, season, episode),
                    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 3200))
                ]);
                if (Array.isArray(data?.sources) && data.sources.length > 0) {
                    const headers = data.headers || {};
                    const seen = new Set<string>();
                    let idx = 0;
                    for (const src of data.sources) {
                        if (!src?.url || seen.has(src.url) || !isCleanEnglishStream(src.url, src.server, src.quality)) continue;
                        seen.add(src.url);
                        idx++;
                        const proxiedUrl = Object.keys(headers).length > 0
                            ? this.createProxyUrl(src.url, headers)
                            : src.url;
                        const sLabel = src.server || `AES Stream ${idx}`;
                        sources.push({
                            url: proxiedUrl,
                            quality: src.quality || '1080p',
                            type: getSourceType(src.url, src.isM3U8),
                            server: sLabel,
                            audioTracks: [{ language: 'en', label: 'English' }],
                            provider: {
                                name: `${this.name} (${sLabel})`,
                                id: `${this.id}-${idx}`
                            }
                        });
                    }
                }
            } catch {}
            return sources;
        })();

        const v2Task = resolveVidnestV2(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            [
                { name: 'Script Lamda', path: 'ophim' },
                { name: 'Script Prime', path: 'rpmvid' },
                { name: 'Script MKV', path: 'vidzee' }
            ],
            2800
        ).catch(() => ({ sources: [] as Source[], subtitles: [] as Subtitle[] }));

        const vlTask = resolveVidlinkNative(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            3600
        ).catch(() => ({ sources: [] as Source[], subtitles: [] as Subtitle[] }));

        const riveTask = resolveRiveStreamClean(
            media,
            this.id,
            this.name,
            (u, h) => this.createProxyUrl(u, h),
            2400
        ).catch(() => [] as Source[]);

        const [nativeSources, v2, vl, riveSources] = await Promise.all([nativeTask, v2Task, vlTask, riveTask]);
        const merged = mergeProviderSources(nativeSources, vl.sources, v2.sources, riveSources);
        const subtitles = v2.subtitles.length > 0 ? v2.subtitles : vl.subtitles;

        return { sources: merged, subtitles, diagnostics: [] };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

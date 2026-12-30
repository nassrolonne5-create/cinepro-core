import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    isCleanEnglishStream,
    verifyPlayableStream,
    resolvePurstreamNative,
    resolveVidnestV2,
    resolveHexaNative,
    resolveRiveStreamClean,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class VidVaultProvider extends BaseProvider {
    readonly id = 'vidvault';
    readonly name = 'VidVault';
    readonly enabled = true;
    readonly BASE_URL = 'https://vidvault.to';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://vidvault.to/',
        'Origin': 'https://vidvault.to'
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

        const vaultTask = (async () => {
            try {
                const endpoint = media.type === 'tv'
                    ? `${this.BASE_URL}/api/tv/${Number(media.tmdbId)}/${season}/${episode}`
                    : `${this.BASE_URL}/api/movie/${Number(media.tmdbId)}`;
                const res = await fetch(endpoint, {
                    headers: {
                        ...this.HEADERS,
                        'Accept': 'application/json'
                    },
                    signal: AbortSignal.timeout(2600)
                });
                if (!res.ok) return [] as Source[];
                const data = (await res.json()) as any;
                const files = Array.isArray(data?.files) ? data.files : [];
                const checks = files.map(async (file: any) => {
                    const rawUrl = typeof file?.url === 'string' ? file.url : '';
                    const quality = String(file?.quality || '1080p');
                    const language = String(file?.language || 'English');
                    if (!rawUrl || !isCleanEnglishStream(rawUrl, 'Master HD', quality)) return null;
                    if (language && !language.toLowerCase().includes('english')) return null;
                    if (!(await verifyPlayableStream(rawUrl, this.HEADERS, 2200))) return null;
                    const proxied = this.createProxyUrl(rawUrl, this.HEADERS);
                    return {
                        url: proxied,
                        quality,
                        type: rawUrl.includes('.m3u8') ? 'hls' : 'mp4',
                        server: `Master HD ${quality}`,
                        audioTracks: [{ language: 'en', label: 'English' }],
                        provider: {
                            name: `${this.name} (Master HD ${quality})`,
                            id: `${this.id}-masterhd-${quality.toLowerCase().replace(/[^a-z0-9]/g, '')}`
                        }
                    } as Source;
                });
                const settled = await Promise.allSettled(checks);
                return settled
                    .map((r) => (r.status === 'fulfilled' ? r.value : null))
                    .filter((s): s is Source => Boolean(s));
            } catch {
                return [] as Source[];
            }
        })();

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
                    { name: 'Vault Lamda', path: 'ophim' },
                    { name: 'Vault Prime', path: 'rpmvid' },
                    { name: 'Vault MKV', path: 'vidzee' }
                ],
                3000
            ),
            resolveHexaNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            ),
            vaultTask,
            resolveRiveStreamClean(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                2400
            )
        ], 4800);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

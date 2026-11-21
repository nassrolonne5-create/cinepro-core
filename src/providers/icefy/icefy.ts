import crypto from 'node:crypto';
import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source,
    Subtitle
} from '@omss/framework';
import { getSourceType } from '../../utils/streamType.js';
import {
    getMediaSeasonEpisode,
    isCleanEnglishStream,
    resolveVidnestV2,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class IcefyProvider extends BaseProvider {
    readonly id = 'Icefy';
    readonly name = 'Icefy';
    readonly enabled = true;
    readonly BASE_URL = 'https://play.xpass.top';
    readonly EMBED_URL = 'https://embed.icefy.top';
    readonly DEFAULT_BUILD_ID = 'spv3-build-1787821613-50e5fc97c9dce367';
    readonly HEADERS: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://embed.icefy.top/'
    };

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.getSources(media);
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.getSources(media);
    }

    private async fetchNativeXpass(media: ProviderMediaObject): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
        const sources: Source[] = [];
        const subtitles: Subtitle[] = [];
        const { season, episode } = getMediaSeasonEpisode(media);

        try {
            const embedPath = media.type === 'tv'
                ? `/e/tv/${media.tmdbId}/${season}/${episode}?autostart=true`
                : `/e/movie/${media.tmdbId}?autostart=true`;

            const embedRes = await fetch(`${this.BASE_URL}${embedPath}`, {
                headers: {
                    'User-Agent': this.HEADERS['User-Agent'],
                    'Referer': `${this.EMBED_URL}/`
                },
                signal: AbortSignal.timeout(3500)
            });

            if (embedRes.ok) {
                const embedHtml = await embedRes.text();
                const dataUrlMatch = embedHtml.match(/var\s+dataUrl\s*=\s*"([^"]+)"/);
                const buildId = embedHtml.match(/spv3-build-[a-z0-9-]+/i)?.[0] || this.DEFAULT_BUILD_ID;

                const subPromise = (async () => {
                    const subUrlMatch = embedHtml.match(/var\s+suburl\s*=\s*"([^"]+)"/);
                    if (!subUrlMatch?.[1]) return;
                    try {
                        const subRes = await fetch(subUrlMatch[1], { signal: AbortSignal.timeout(2000) });
                        if (subRes.ok) {
                            const subJson = (await subRes.json()) as any[];
                            if (Array.isArray(subJson)) {
                                for (const sub of subJson) {
                                    if (sub?.url && sub?.language) {
                                        const fullSubUrl = sub.url.startsWith('http') ? sub.url : `https://sub.1x2.space${sub.url}`;
                                        subtitles.push({
                                            url: fullSubUrl,
                                            label: sub.label || sub.language || 'English',
                                            format: 'vtt'
                                        });
                                    }
                                }
                            }
                        }
                    } catch {}
                })();

                if (dataUrlMatch && dataUrlMatch[1]) {
                    const dataUrl = dataUrlMatch[1];
                    const dataRes = await fetch(`${this.BASE_URL}${dataUrl}`, {
                        headers: {
                            'User-Agent': this.HEADERS['User-Agent'],
                            'Referer': `${this.BASE_URL}${embedPath}`
                        },
                        signal: AbortSignal.timeout(3200)
                    });

                    if (dataRes.ok) {
                        const encryptedText = (await dataRes.text()).trim();
                        const parsedDataUrl = new URL(dataUrl, 'https://data.invalid');
                        const pathname = parsedDataUrl.pathname;
                        const token = parsedDataUrl.searchParams.get('token');

                        if (token && encryptedText.length > 28) {
                            const hashInput = `spv3-data-response|${buildId}|${pathname}|${token}`;
                            const key = crypto.createHash('sha256').update(hashInput).digest();

                            let b64 = encryptedText.replace(/-/g, '+').replace(/_/g, '/');
                            while (b64.length % 4 !== 0) b64 += '=';
                            const rawBuffer = Buffer.from(b64, 'base64');

                            const iv = rawBuffer.subarray(0, 12);
                            const tag = rawBuffer.subarray(rawBuffer.length - 16);
                            const ciphertext = rawBuffer.subarray(12, rawBuffer.length - 16);

                            const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
                            decipher.setAuthTag(tag);
                            const decryptedStr = decipher.update(ciphertext, undefined, 'utf8') + decipher.final('utf8');
                            const serverList = JSON.parse(decryptedStr);

                            if (Array.isArray(serverList)) {
                                // Query top working streaming servers in parallel across TIK, VIP, FIL, WIS, BOX, FEB, ARA
                                const targetServers = serverList.filter((s: any) =>
                                    s?.url && /^(TIK|VIP|FIL|WIS|BOX|FEB|ARA)/i.test(String(s.name || ''))
                                ).slice(0, 8);

                                const plPromises = targetServers.map(async (srv: any) => {
                                    try {
                                        const plRes = await fetch(`${this.BASE_URL}${srv.url}`, {
                                            headers: {
                                                'User-Agent': this.HEADERS['User-Agent'],
                                                'Referer': `${this.BASE_URL}${embedPath}`
                                            },
                                            signal: AbortSignal.timeout(3200)
                                        });
                                        if (!plRes.ok) return null;
                                        const plData = (await plRes.json()) as any;
                                        const file = plData?.playlist?.[0]?.sources?.[0]?.file || plData?.sources?.[0]?.file || plData?.file;
                                        if (file && typeof file === 'string' && isCleanEnglishStream(file, srv.name)) {
                                            return {
                                                serverName: srv.name || 'HD',
                                                file
                                            };
                                        }
                                    } catch {}
                                    return null;
                                });

                                const resolved = await Promise.allSettled(plPromises);
                                const seen = new Set<string>();
                                for (const r of resolved) {
                                    if (r.status === 'fulfilled' && r.value) {
                                        const { serverName, file } = r.value;
                                        if (seen.has(file)) continue;
                                        seen.add(file);
                                        const isM3U8 = file.includes('.m3u8') || file.includes('master.txt') || file.includes('index.txt') || file.includes('/playlist/') || file.includes('/proxy2/');
                                        const streamHeaders = {
                                            'User-Agent': this.HEADERS['User-Agent'],
                                            'Referer': `${this.BASE_URL}/`
                                        };
                                        const proxiedUrl = this.createProxyUrl(file, streamHeaders);
                                        const srvSlug = serverName.toLowerCase().replace(/[^a-z0-9]/g, '');

                                        sources.push({
                                            url: proxiedUrl,
                                            quality: '1080p',
                                            type: isM3U8 ? 'hls' : getSourceType(file, isM3U8),
                                            server: serverName,
                                            audioTracks: [{ language: 'en', label: 'English' }],
                                            provider: {
                                                name: `${this.name} (${serverName})`,
                                                id: `${this.id.toLowerCase()}-${srvSlug}`
                                            }
                                        });
                                    }
                                }
                            }
                        }
                    }
                }

                await Promise.race([subPromise, new Promise((r) => setTimeout(r, 800))]);
            }
        } catch {}

        return { sources, subtitles };
    }

    private async getSources(media: ProviderMediaObject): Promise<ProviderResult> {
        // Run native play.xpass.top decryption in parallel with verified secondary backends
        const [nativeRes, v2Res] = await Promise.all([
            this.fetchNativeXpass(media).catch(() => ({ sources: [] as Source[], subtitles: [] as Subtitle[] })),
            resolveVidnestV2(
                media,
                this.id.toLowerCase(),
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Icefy Lamda', path: 'ophim' },
                    { name: 'Icefy Prime', path: 'rpmvid' }
                ],
                2600
            ).catch(() => ({ sources: [] as Source[], subtitles: [] as Subtitle[] }))
        ]);

        const merged = mergeProviderSources(nativeRes.sources, v2Res.sources);
        return {
            sources: merged,
            subtitles: nativeRes.subtitles.length > 0 ? nativeRes.subtitles : v2Res.subtitles,
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}

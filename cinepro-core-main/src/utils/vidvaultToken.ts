let cachedToken: string | null = null;
let tokenExpiry = 0;
let failedUntil = 0;
let pendingPromise: Promise<string | null> | null = null;

export async function getVidVaultToken(): Promise<string | null> {
    const now = Date.now();
    if (cachedToken && now < tokenExpiry) {
        return cachedToken;
    }
    if (now < failedUntil) {
        return null;
    }
    if (pendingPromise) {
        return pendingPromise;
    }

    pendingPromise = (async () => {
        try {
            const res = await fetch('https://vidvault.to/api/get-token', {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
                    'Referer': 'https://vidvault.ru/'
                },
                signal: AbortSignal.timeout(5000)
            });
            if (res.ok) {
                const data = (await res.json()) as any;
                if (data?.t) {
                    cachedToken = data.t;
                    tokenExpiry = Date.now() + 15 * 60 * 1000; // 15 minutes
                    failedUntil = 0;
                    return cachedToken;
                }
            } else if (res.status === 404 || res.status === 403 || res.status === 410) {
                // Endpoint removed or blocked; back off to avoid spamming dead requests
                failedUntil = Date.now() + 10 * 60 * 1000;
                return null;
            }
            failedUntil = Date.now() + 60 * 1000;
        } catch {
            // Fail gracefully with short backoff
            failedUntil = Date.now() + 60 * 1000;
        } finally {
            pendingPromise = null;
        }
        return cachedToken;
    })();

    return pendingPromise;
}

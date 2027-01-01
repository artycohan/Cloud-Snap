import { NextRequest, NextResponse } from 'next/server';

export const runtime = "nodejs";

interface TgApiResponse {
    ok?: boolean;
    result?: Record<string, unknown>;
    description?: string;
}

async function tg(token: string, method: string, body?: Record<string, unknown>): Promise<{ status: number; json: TgApiResponse | null }> {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => null)) as TgApiResponse | null;
    return { status: res.status, json };
}

export async function POST(request: NextRequest) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!token || !secret) {
        return NextResponse.json({ error: 'TELEGRAM_BOT_TOKEN / TELEGRAM_WEBHOOK_SECRET are not set' }, { status: 500 });
    }

    let action = 'set';
    try {
        const body = (await request.json()) as { action?: string };
        if (body && typeof body.action === 'string') action = body.action;
    } catch {
        // empty body = set webhook
    }

    if (action === 'info') {
        const info = await tg(token, 'getWebhookInfo');
        return NextResponse.json({ getWebhookInfo: info.json });
    }

    if (action === 'delete') {
        const del = await tg(token, 'deleteWebhook', { drop_pending_updates: true });
        return NextResponse.json({ deleteWebhook: del.json });
    }

    if (action === 'diag') {
        const out: Record<string, unknown> = {
            hasRaindropToken: !!process.env.RAINDROP_TOKEN,
            raindropTokenLength: (process.env.RAINDROP_TOKEN || '').length,
            raindropCollection: process.env.RAINDROP_COLLECTION ?? null,
            githubRepo: process.env.GITHUB_REPO ?? null,
        };
        const rdToken = process.env.RAINDROP_TOKEN;
        if (rdToken) {
            try {
                const res = await fetch('https://api.raindrop.io/rest/v1/raindrop', {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${rdToken}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        link: 'https://cloud-snap.arty-cohan.workers.dev/',
                        title: 'cloudsnap-diag-test',
                        collection: { $id: -1 },
                        tags: ['telegram'],
                        pleaseParse: {},
                    }),
                });
                const data = (await res.json().catch(() => null)) as { result?: boolean; errorMessage?: string; item?: { _id?: number } } | null;
                out.raindropStatus = res.status;
                out.raindropResult = data?.result ?? null;
                out.raindropId = data?.item?._id ?? null;
                out.raindropError = data?.errorMessage ?? null;
            } catch (err) {
                out.raindropFetchError = err instanceof Error ? err.message : String(err);
            }
        }
        try {
            const mod = await import('@opennextjs/cloudflare');
            const getCtx = mod.getCloudflareContext as unknown as (opts?: { async?: boolean }) => Promise<{ env?: Record<string, unknown> }>;
            const ctx = await getCtx({ async: true });
            const env = ctx ? ctx.env : undefined;
            const kv = env ? (env.TELEGRAM_KV as { put?: unknown; get?: unknown; delete?: unknown } | undefined) : undefined;
            out.kvPresent = !!(kv && typeof kv.put === 'function' && typeof kv.get === 'function');
            if (kv && typeof kv.put === 'function' && typeof kv.get === 'function' && typeof kv.delete === 'function') {
                const k = 'tg:diag';
                await (kv.put as (key: string, value: string) => Promise<void>)(k, 'ping');
                out.kvGet = await (kv.get as (key: string) => Promise<string | null>)(k);
                await (kv.delete as (key: string) => Promise<void>)(k);
                out.kvDeleted = true;
            }
        } catch (err) {
            out.kvError = err instanceof Error ? err.message : String(err);
        }
        return NextResponse.json(out);
    }

    const origin = request.nextUrl.origin;
    const url = `${origin}/api/telegram`;

    const me = await tg(token, 'getMe');
    const set = await tg(token, 'setWebhook', {
        url,
        secret_token: secret,
        allowed_updates: ['message'],
        drop_pending_updates: true,
    });

    const botResult = me.json?.result;
    return NextResponse.json({
        url,
        bot: botResult
            ? { id: botResult.id, username: botResult.username, first_name: botResult.first_name }
            : me.json,
        setWebhook: set.json,
    });
}

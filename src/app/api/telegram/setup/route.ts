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

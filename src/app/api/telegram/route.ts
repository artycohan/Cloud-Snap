import { NextRequest, NextResponse } from 'next/server';

export const runtime = "nodejs";

const TELEGRAM_API = 'https://api.telegram.org';
const GITHUB_API = 'https://api.github.com';
const MAX_TELEGRAM_DOWNLOAD = 20 * 1024 * 1024;

const HELP_TEXT = [
    '<b>CloudSnap Telegram</b>',
    '',
    'Отправьте фото, видео, аудио или документ — бот загрузит файл в хранилище и пришлёт постоянную CDN-ссылку.',
    '',
    'Все файлы загружаются в папку <code>telegram</code>.',
    '',
    'Можно прислать ссылку текстом — бот запомнит её и добавит в «Заметку» закладки Raindrop для следующего фото/видео.',
    '',
    'Команды:',
    '/folders — список папок',
    '/newfolder имя — создать папку',
    '/delete путь — удалить файл',
    '/help — эта справка',
].join('\n');

interface TgKv {
    get(key: string): Promise<string | null>;
    put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
    delete(key: string): Promise<void>;
}

const LINK_KEY_PREFIX = 'tg:lastlink:';
const LINK_TTL_SECONDS = 86400;

async function getKv(): Promise<TgKv | null> {
    try {
        const mod = await import('@opennextjs/cloudflare');
        const getCtx = mod.getCloudflareContext as unknown as (opts?: { async?: boolean }) => Promise<{ env?: Record<string, unknown> }>;
        const ctx = await getCtx({ async: true });
        const env = ctx ? ctx.env : undefined;
        const kv = env ? env.TELEGRAM_KV : undefined;
        if (kv && typeof (kv as TgKv).get === 'function') return kv as TgKv;
    } catch (err) {
        console.error('tg kv init error:', err);
    }
    return null;
}

async function rememberLink(userId: string, link: string): Promise<void> {
    const kv = await getKv();
    if (!kv) return;
    try {
        await kv.put(LINK_KEY_PREFIX + userId, link, { expirationTtl: LINK_TTL_SECONDS });
    } catch (err) {
        console.error('tg kv put error:', err);
    }
}

async function takeSavedLink(userId: string): Promise<string> {
    const kv = await getKv();
    if (!kv) return '';
    try {
        const value = await kv.get(LINK_KEY_PREFIX + userId);
        return typeof value === 'string' ? value : '';
    } catch (err) {
        console.error('tg kv get error:', err);
        return '';
    }
}

async function clearSavedLink(userId: string): Promise<void> {
    const kv = await getKv();
    if (!kv) return;
    try {
        await kv.delete(LINK_KEY_PREFIX + userId);
    } catch (err) {
        console.error('tg kv delete error:', err);
    }
}

interface TgResponse<T = unknown> {
    ok?: boolean;
    result?: T;
    description?: string;
}

interface TgFileInfo {
    file_id?: string;
    file_path?: string;
    file_size?: number;
}

interface TgFileRef {
    file_id?: string;
    file_name?: string;
    mime_type?: string;
    title?: string;
    performer?: string;
    duration?: number;
}

interface TgMessage {
    message_id?: number;
    chat?: { id: number };
    from?: { id?: number | string };
    text?: string;
    caption?: string;
    photo?: TgFileRef[];
    video?: TgFileRef;
    document?: TgFileRef;
    audio?: TgFileRef;
    voice?: TgFileRef;
}

interface TgUpdate {
    update_id?: number;
    message?: TgMessage;
}

interface GhFileEntry {
    type?: string;
    name?: string;
    sha?: string;
}

interface GhPutResponse {
    message?: string;
    commit?: { sha?: string };
}

type GhData = Record<string, unknown> | GhFileEntry[] | null;

function esc(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const TRANSLIT: Record<string, string> = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
    к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
    х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function transliterate(input: string): string {
    return input
        .split('')
        .map((ch) => {
            const lower = ch.toLowerCase();
            const tr = TRANSLIT[lower];
            if (tr === undefined) return ch;
            return ch === lower ? tr : tr.charAt(0).toUpperCase() + tr.slice(1);
        })
        .join('');
}

function sanitizePath(input: string): string {
    return transliterate(input)
        .replace(/\\/g, '/')
        .replace(/[^a-zA-Z0-9_\-/]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/\/{2,}/g, '/')
        .replace(/^[-/]+|[-/]+$/g, '');
}

// Имена, которые Telegram подставляет вместо настоящих (например «audio.mp3»).
const GENERIC_MEDIA_BASES = new Set([
    'audio', 'audiofile', 'audio file', 'audio_file', 'track', 'voice', 'file', 'untitled',
    'recording', 'sound', 'music', 'media', 'new audio', 'video',
]);

function cleanNamePart(input: string): string {
    return transliterate(input)
        .replace(/[^a-zA-Z0-9_.\-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '');
}

function isGenericMediaName(name: string): boolean {
    const base = name.replace(/\.[^.]+$/, '').trim().toLowerCase();
    return GENERIC_MEDIA_BASES.has(base);
}

// Имя трека из метаданных Telegram (title/performer) — для аудио без настоящего file_name.
function audioMetaName(a: TgFileRef): string {
    const title = typeof a.title === 'string' ? a.title.trim() : '';
    const performer = typeof a.performer === 'string' ? a.performer.trim() : '';
    if (performer && title) {
        return title.toLowerCase().includes(performer.toLowerCase()) ? title : `${performer} - ${title}`;
    }
    return title || performer;
}

function extFromMime(mime: string | undefined): string {
    if (!mime) return 'bin';
    const m = mime.toLowerCase();
    // audio
    if (m === 'audio/mpeg' || m === 'audio/mp3') return 'mp3';
    if (m.includes('audio/ogg')) return 'ogg';
    if (m.includes('audio/opus')) return 'opus';
    if (m.includes('audio/wav') || m.includes('audio/x-wav')) return 'wav';
    if (m.includes('audio/flac')) return 'flac';
    if (m.includes('audio/aac')) return 'aac';
    if (m.includes('audio/amr')) return 'amr';
    if (m.includes('audio/mp4') || m.includes('audio/x-m4a') || m.includes('audio/m4a')) return 'm4a';
    if (m.includes('audio/webm')) return 'webm';
    // images & video
    if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
    if (m.includes('png')) return 'png';
    if (m.includes('webp')) return 'webp';
    if (m.includes('gif')) return 'gif';
    if (m.includes('bmp')) return 'bmp';
    if (m.includes('svg')) return 'svg';
    if (m.includes('mp4')) return 'mp4';
    if (m.includes('webm')) return 'webm';
    if (m.includes('quicktime')) return 'mov';
    if (m.includes('mpeg')) return 'mpg';
    if (m.includes('ogg')) return 'ogv';
    if (m.includes('x-matroska')) return 'mkv';
    // documents
    if (m.includes('pdf')) return 'pdf';
    if (m.includes('zip')) return 'zip';
    if (m.includes('json')) return 'json';
    if (m.includes('markdown')) return 'md';
    if (m.includes('text/plain')) return 'txt';
    if (m.includes('msword')) return 'doc';
    if (m.includes('wordprocessingml')) return 'docx';
    if (m.includes('ms-excel')) return 'xls';
    if (m.includes('spreadsheetml')) return 'xlsx';
    if (m.includes('ms-powerpoint')) return 'ppt';
    if (m.includes('presentationml')) return 'pptx';
    if (m.includes('csv')) return 'csv';
    if (m.includes('xml')) return 'xml';
    if (m.includes('rtf')) return 'rtf';
    if (m.includes('gzip') || m.includes('x-gzip')) return 'gz';
    if (m.includes('rar')) return 'rar';
    if (m.includes('7z')) return '7z';
    return 'bin';
}

async function tgCall<T = unknown>(token: string, method: string, body?: Record<string, unknown>): Promise<TgResponse<T> | null> {
    try {
        const res = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined,
        });
        return (await res.json().catch(() => null)) as TgResponse<T> | null;
    } catch (err) {
        console.error(`Telegram ${method} error:`, err);
        return null;
    }
}

async function sendMessage(token: string, chatId: number, text: string, replyMarkup?: Record<string, unknown>): Promise<void> {
    const payload: Record<string, unknown> = {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
    };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    await tgCall(token, 'sendMessage', payload);
}

async function ghRequest<T = unknown>(method: string, path: string, body?: Record<string, unknown>): Promise<{ status: number; data: T | null }> {
    const token = process.env.GITHUB_TOKEN || '';
    const res = await fetch(`${GITHUB_API}${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'cloudsnap-telegram-bot',
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => null)) as T | null;
    return { status: res.status, data };
}

function encodePath(repoPath: string): string {
    return repoPath.split('/').map(encodeURIComponent).join('/');
}

async function createRaindropBookmark(token: string, payload: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
    try {
        const res = await fetch('https://api.raindrop.io/rest/v1/raindrop', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
        });
        const data = (await res.json().catch(() => null)) as { result?: boolean; errorMessage?: string } | null;
        if (res.ok && data?.result !== false) return { ok: true };
        return { ok: false, error: data?.errorMessage || `HTTP ${res.status}` };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'ошибка сети' };
    }
}

async function handleCommand(token: string, chatId: number, text: string): Promise<void> {
    const parts = text.trim().split(/\s+/);
    const cmd = (parts[0] || '').split('@')[0].toLowerCase();
    const arg = parts.slice(1).join(' ').trim();

    const owner = process.env.GITHUB_OWNER || '';
    const repo = process.env.GITHUB_REPO || '';
    const branch = process.env.GITHUB_BRANCH || 'main';

    if (cmd === '/start' || cmd === '/help') {
        await sendMessage(token, chatId, HELP_TEXT);
        return;
    }

    if (cmd === '/folders') {
        const res = await ghRequest<GhFileEntry[] | GhPutResponse>('GET', `/repos/${owner}/${repo}/contents/src/assets?ref=${encodeURIComponent(branch)}`);
        if (res.status === 404) {
            await sendMessage(token, chatId, 'Папок пока нет.');
            return;
        }
        if (res.status !== 200 || !Array.isArray(res.data)) {
            await sendMessage(token, chatId, `⚠️ Не удалось получить папки (GitHub ${res.status}).`);
            return;
        }
        const dirs = res.data.filter((x) => x.type === 'dir').map((x) => String(x.name));
        if (!dirs.length) {
            await sendMessage(token, chatId, 'Папок пока нет.');
            return;
        }
        await sendMessage(token, chatId, '<b>Папки:</b>\n' + dirs.map((d) => `<code>${esc(d)}</code>`).join('\n'));
        return;
    }

    if (cmd === '/newfolder') {
        const clean = sanitizePath(arg);
        if (!clean) {
            await sendMessage(token, chatId, 'Использование: <code>/newfolder имя</code>');
            return;
        }
        const repoPath = `src/assets/${clean}/.gitkeep`;
        const res = await ghRequest<GhPutResponse>('PUT', `/repos/${owner}/${repo}/contents/${encodePath(repoPath)}`, {
            message: `Create folder: ${clean}`,
            content: Buffer.from('\n').toString('base64'),
            branch,
        });
        if (res.status === 200 || res.status === 201) {
            await sendMessage(token, chatId, `✅ Папка <code>${esc(clean)}</code> создана.`);
        } else {
            await sendMessage(token, chatId, `⚠️ Не удалось создать папку: ${esc(String(res.data?.message || res.status))}`);
        }
        return;
    }

    if (cmd === '/delete') {
        const clean = sanitizePath(arg);
        if (!clean) {
            await sendMessage(token, chatId, 'Использование: <code>/delete папка/файл</code>');
            return;
        }
        const repoPath = `src/assets/${clean}`;
        const encoded = encodePath(repoPath);
        const info = await ghRequest<GhFileEntry | GhFileEntry[]>('GET', `/repos/${owner}/${repo}/contents/${encoded}?ref=${encodeURIComponent(branch)}`);
        if (info.status !== 200 || !info.data || Array.isArray(info.data)) {
            await sendMessage(token, chatId, '⚠️ Файл не найден.');
            return;
        }
        const del = await ghRequest<GhPutResponse>('DELETE', `/repos/${owner}/${repo}/contents/${encoded}`, {
            message: `Delete file via Telegram: ${clean}`,
            sha: info.data.sha,
            branch,
        });
        if (del.status === 200) {
            await sendMessage(token, chatId, `🗑 Удалено: <code>${esc(clean)}</code>`);
        } else {
            await sendMessage(token, chatId, `⚠️ Не удалось удалить: ${esc(String(del.data?.message || del.status))}`);
        }
        return;
    }

    await sendMessage(token, chatId, 'Неизвестная команда. /help — список команд.');
}

async function handleMedia(token: string, chatId: number, message: TgMessage): Promise<void> {
    let fileId: string | undefined;
    let fileName: string | undefined;
    let nameFromMeta = false;
    let mime: string | undefined;

    if (Array.isArray(message.photo) && message.photo.length > 0) {
        fileId = message.photo[message.photo.length - 1].file_id;
        mime = 'image/jpeg';
    } else if (message.video) {
        fileId = message.video.file_id;
        fileName = message.video.file_name;
        mime = message.video.mime_type || 'video/mp4';
    } else if (message.audio) {
        fileId = message.audio.file_id;
        mime = message.audio.mime_type || 'audio/mpeg';
        const rawAudioName = typeof message.audio.file_name === 'string' ? message.audio.file_name.trim() : '';
        if (rawAudioName && !isGenericMediaName(rawAudioName)) {
            fileName = rawAudioName;
        } else {
            // Telegram часто присылает обобщённое «audio.mp3» — берём название/исполнителя из метаданных.
            const metaName = audioMetaName(message.audio);
            if (metaName) {
                fileName = metaName;
                nameFromMeta = true;
            }
        }
    } else if (message.voice) {
        fileId = message.voice.file_id;
        mime = message.voice.mime_type || 'audio/ogg';
    } else if (message.document) {
        const doc = message.document;
        fileId = doc.file_id;
        fileName = doc.file_name;
        mime = doc.mime_type;
    } else {
        return;
    }
    if (!fileId) return;

    const owner = process.env.GITHUB_OWNER || '';
    const repo = process.env.GITHUB_REPO || '';
    const branch = process.env.GITHUB_BRANCH || 'main';

    const folder = sanitizePath(process.env.TELEGRAM_DEFAULT_FOLDER || 'telegram') || 'telegram';

    const gf = await tgCall<TgFileInfo>(token, 'getFile', { file_id: fileId });
    if (!gf?.ok || !gf.result?.file_path) {
        await sendMessage(token, chatId, `⚠️ Не удалось скачать файл из Telegram: ${esc(String(gf?.description || 'ошибка'))}`);
        return;
    }
    const fileSize = Number(gf.result.file_size || 0);
    if (fileSize > MAX_TELEGRAM_DOWNLOAD) {
        await sendMessage(token, chatId, '⚠️ Файл больше 20 МБ — Bot API не позволяет скачать такой файл.');
        return;
    }

    const fileRes = await fetch(`${TELEGRAM_API}/file/bot${token}/${gf.result.file_path}`);
    if (!fileRes.ok) {
        await sendMessage(token, chatId, `⚠️ Не удалось скачать файл (Telegram ${fileRes.status}).`);
        return;
    }
    const buffer = Buffer.from(await fileRes.arrayBuffer());

    let finalName = '';
    const fallbackBase = `tg-${message.from?.id || 'user'}-${message.message_id || Date.now()}`;
    const mimeExt = extFromMime(mime);
    if (fileName) {
        if (nameFromMeta) {
            const cleanMeta = cleanNamePart(fileName.replace(/\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|amr|webm|mp4)$/i, ''));
            if (/[a-zA-Z0-9]/.test(cleanMeta)) finalName = `${cleanMeta}.${mimeExt}`;
        } else {
            const cleanName = cleanNamePart(fileName);
            if (/[a-zA-Z0-9]/.test(cleanName)) {
                finalName = /\.[a-zA-Z0-9]{1,8}$/.test(cleanName) ? cleanName : `${cleanName}.${mimeExt}`;
            }
        }
    }
    if (!finalName) finalName = `${fallbackBase}.${mimeExt}`;

    let repoPath = `src/assets/${folder}/${finalName}`;
    const existing = await ghRequest<GhFileEntry | GhFileEntry[]>('GET', `/repos/${owner}/${repo}/contents/${encodePath(repoPath)}?ref=${encodeURIComponent(branch)}`);
    if (existing.status === 200) {
        const dot = finalName.lastIndexOf('.');
        const base = dot > 0 ? finalName.slice(0, dot) : finalName;
        const ext = dot > 0 ? finalName.slice(dot) : '';
        const suffix = String(message.message_id || Date.now());
        let candidate = `${base}-${suffix}${ext}`;
        repoPath = `src/assets/${folder}/${candidate}`;
        let n = 1;
        while (n < 20) {
            const chk = await ghRequest<GhFileEntry | GhFileEntry[]>('GET', `/repos/${owner}/${repo}/contents/${encodePath(repoPath)}?ref=${encodeURIComponent(branch)}`);
            if (chk.status !== 200) break;
            n += 1;
            candidate = `${base}-${suffix}-${n}${ext}`;
            repoPath = `src/assets/${folder}/${candidate}`;
        }
        finalName = candidate;
    }
    const put = await ghRequest<GhPutResponse>('PUT', `/repos/${owner}/${repo}/contents/${encodePath(repoPath)}`, {
        message: `Telegram upload: ${folder}/${finalName}`,
        content: buffer.toString('base64'),
        branch,
    });
    if (put.status !== 200 && put.status !== 201) {
        await sendMessage(token, chatId, `⚠️ GitHub: ${esc(String(put.data?.message || ('ошибка ' + put.status)))}`);
        return;
    }

    const commitSha = put.data?.commit?.sha;
    const cdnCommit = commitSha ? `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${commitSha}/${repoPath}` : '';
    const rawCommit = commitSha ? `https://raw.githubusercontent.com/${owner}/${repo}/${commitSha}/${repoPath}` : '';

    let raindropLine = '';
    const raindropToken = process.env.RAINDROP_TOKEN;
    if (raindropToken && commitSha && cdnCommit) {
        const userId = String(message.from?.id ?? '');
        const captionText = typeof message.caption === 'string' ? message.caption.trim() : '';
        const linkMatch = captionText.match(/https?:\/\/\S+/i);
        let originalLink = linkMatch ? linkMatch[0] : '';
        const savedLink = originalLink ? '' : await takeSavedLink(userId);
        if (!originalLink && savedLink) originalLink = savedLink;
        const collectionNum = Number(process.env.RAINDROP_COLLECTION || '-1');
        const payload: Record<string, unknown> = {
            link: cdnCommit,
            title: finalName,
            collection: { $id: Number.isFinite(collectionNum) ? collectionNum : -1 },
            pleaseParse: {},
        };
        if (originalLink) payload.note = originalLink;
        console.log('tg raindrop', JSON.stringify({ originalLink, savedLink: savedLink || null, caption: captionText.slice(0, 300), note: payload.note ?? null }));
        const rd = await createRaindropBookmark(raindropToken, payload);
        console.log('tg raindrop result', JSON.stringify({ ok: rd.ok, error: rd.error ?? null }));
        if (rd.ok) await clearSavedLink(userId);
        raindropLine = rd.ok ? '📑 Закладка в Raindrop создана.' : `⚠️ Raindrop: ${esc(rd.error || 'ошибка')}`;
    }

    const lines = [
        '<b>✅ Загружено</b>',
        `<code>${esc(repoPath)}</code>`,
        '',
    ];
    if (cdnCommit) {
        lines.push(`<b>CDN (постоянная):</b>\n<code>${esc(cdnCommit)}</code>`, '', `<b>Raw (постоянная):</b>\n<code>${esc(rawCommit)}</code>`);
    }
    if (raindropLine) lines.push('', raindropLine);
    await sendMessage(
        token,
        chatId,
        lines.join('\n'),
        cdnCommit ? { inline_keyboard: [[{ text: 'Открыть CDN', url: cdnCommit }]] } : undefined
    );
}

export async function POST(request: NextRequest) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!token || !secret) {
        return NextResponse.json({ ok: false, error: 'Telegram bot is not configured' }, { status: 500 });
    }

    const headerSecret = request.headers.get('x-telegram-bot-api-secret-token');
    if (headerSecret !== secret) {
        return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    let update: TgUpdate;
    try {
        update = (await request.json()) as TgUpdate;
    } catch {
        return NextResponse.json({ ok: true });
    }

    const message = update?.message;
    if (!message || !message.chat || !message.from) {
        return NextResponse.json({ ok: true });
    }

    const chatId = Number(message.chat.id);
    const userId = String(message.from.id);
    const allowed = (process.env.TELEGRAM_ALLOWED_USERS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    if (!allowed.includes(userId)) {
        await sendMessage(token, chatId, '⛔ Доступ запрещён.');
        return NextResponse.json({ ok: true });
    }

    console.log('tg message', JSON.stringify({
        from: userId,
        hasPhoto: Array.isArray(message.photo) && message.photo.length > 0,
        hasVideo: !!message.video,
        hasDocument: !!message.document,
        hasAudio: !!message.audio,
        hasVoice: !!message.voice,
        audio: message.audio
            ? {
                fileName: typeof message.audio.file_name === 'string' ? message.audio.file_name : null,
                title: typeof message.audio.title === 'string' ? message.audio.title : null,
                performer: typeof message.audio.performer === 'string' ? message.audio.performer : null,
            }
            : null,
        fileName: typeof message.document?.file_name === 'string' ? message.document.file_name : null,
        text: typeof message.text === 'string' ? message.text.slice(0, 300) : null,
        caption: typeof message.caption === 'string' ? message.caption.slice(0, 300) : null,
    }));

    try {
        const textMsg = typeof message.text === 'string' ? message.text.trim() : '';
        if (textMsg.startsWith('/')) {
            await handleCommand(token, chatId, textMsg);
        } else if (Array.isArray(message.photo) || message.video || message.document || message.audio || message.voice) {
            await handleMedia(token, chatId, message);
        } else if (/https?:\/\/\S+/i.test(textMsg)) {
            const linkMatch = textMsg.match(/https?:\/\/\S+/i);
            const link = linkMatch ? linkMatch[0] : '';
            await rememberLink(userId, link);
            await sendMessage(token, chatId, `🔗 Ссылка сохранена: <code>${esc(link)}</code>\nПришлите фото или видео — она попадёт в «Заметку» закладки Raindrop.`);
        } else {
            await sendMessage(token, chatId, 'Пришлите фото, видео, аудио или документ. /help — справка.');
        }
    } catch (err) {
        console.error('Telegram webhook error:', err);
        await sendMessage(token, chatId, `⚠️ Ошибка: ${esc(err instanceof Error ? err.message : 'неизвестная')}`);
    }

    return NextResponse.json({ ok: true });
}

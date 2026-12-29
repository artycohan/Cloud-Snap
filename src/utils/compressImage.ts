export interface CompressionResult {
    buffer: Buffer;
    filename: string;
    mimeType: string;
    size: number;
}

/**
 * Image compression via sharp (native module) is not available in the
 * Cloudflare Workers runtime, so the original file is returned unchanged.
 * Callers treat compression failure as non-fatal.
 */
export async function compressImage(
    fileBuffer: Buffer,
    originalFilename: string,
    _quality: number = 82,
    _maxDim: number = 2048
): Promise<CompressionResult> {
    const parts = originalFilename.split('.');
    const ext = parts.length > 1 ? '.' + parts.pop()?.toLowerCase() : '';
    return {
        buffer: fileBuffer,
        filename: originalFilename,
        mimeType: getMimeType(ext),
        size: fileBuffer.length
    };
}

function getMimeType(ext: string): string {
    switch (ext) {
        case '.jpg':
        case '.jpeg':
            return 'image/jpeg';
        case '.png':
            return 'image/png';
        case '.webp':
            return 'image/webp';
        case '.bmp':
            return 'image/bmp';
        case '.tiff':
            return 'image/tiff';
        default:
            return 'application/octet-stream';
    }
}

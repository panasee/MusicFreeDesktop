import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';

async function audioStamp(path: string) {
    const info = await stat(path, { bigint: true });
    if (!info.isFile()) throw new Error('Expected local audio file');
    return {
        size: Number(info.size),
        stamp: [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(':'),
    };
}

async function hashAudio(path: string) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
}

export { audioStamp, hashAudio };

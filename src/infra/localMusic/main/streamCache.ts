import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { setTimeout as delay } from 'timers/promises';

export interface StreamFile {
    key: string;
    size: number;
    url: string;
    duration?: number;
}
export type Resolve = () => Promise<StreamFile>;
export const blockSize = 512 * 1024;
export const digest = (input: string) => createHash('sha256').update(input).digest('hex');

// Only complete, verified HTTP ranges reach disk. Never store signed URLs.
export class StreamCache {
    private entries = new Map<string, number>();
    private queue = Promise.resolve();
    private ready = false;
    constructor(
        private dir: string,
        private limit = 512 * 1024 * 1024,
    ) {}
    clear() {
        return this.run(() => this.trim(0));
    }
    usage() {
        return this.run(async () => this.size);
    }
    async block(file: StreamFile, offset: number, resolve: Resolve, signal?: AbortSignal) {
        const start = Math.floor(offset / blockSize) * blockSize;
        const end = Math.min(file.size, start + blockSize) - 1;
        const name = digest(JSON.stringify([file.key, file.size, start, end]));
        const target = path.join(this.dir, name);
        const hit = await this.run(async () => {
            if (!this.entries.has(name)) return;
            const data = await fs.readFile(target);
            if (data.length !== end - start + 1) throw new Error('Invalid cached audio block');
            const now = new Date();
            await fs.utimes(target, now, now);
            this.entries.delete(name);
            this.entries.set(name, data.length);
            return data;
        });
        if (hit) return hit;
        const request = () =>
            fetch(file.url, {
                headers: { Range: 'bytes=' + start + '-' + end, 'Accept-Encoding': 'identity' },
                redirect: 'error',
                signal: signal
                    ? AbortSignal.any([signal, AbortSignal.timeout(30000)])
                    : AbortSignal.timeout(30000),
            });
        let res = await request();
        if (res.status === 401 || res.status === 403) {
            await res.body?.cancel();
            const next = await resolve();
            if (next.key !== file.key || next.size !== file.size)
                throw new Error('Remote audio changed');
            file.url = next.url;
            res = await request();
        }
        const range = 'bytes ' + start + '-' + end + '/' + file.size;
        if (
            res.status !== 206 ||
            res.headers.get('content-range') !== range ||
            (res.headers.get('content-encoding') ?? 'identity') !== 'identity' ||
            !res.body
        ) {
            await res.body?.cancel();
            throw new Error('Expected matching HTTP 206');
        }
        const reader = res.body.getReader();
        const data = Buffer.alloc(end - start + 1);
        let used = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (used + value.length > data.length) {
                await reader.cancel();
                throw new Error('Oversized range');
            }
            data.set(value, used);
            used += value.length;
        }
        if (used !== data.length) throw new Error('Incomplete range');
        await this.run(async () => {
            if (this.entries.has(name)) return;
            await this.trim(this.limit - used);
            await fs.writeFile(target + '.part', data);
            await fs.rename(target + '.part', target);
            this.entries.set(name, used);
        });
        return data;
    }
    private run<T>(fn: () => Promise<T>) {
        const result = this.queue.then(async () => {
            if (!this.ready) {
                await fs.mkdir(this.dir, { recursive: true });
                const list = [];
                for (const name of await fs.readdir(this.dir)) {
                    if (/^[a-f0-9]{64}\.part$/.test(name)) {
                        await fs.rm(path.join(this.dir, name), { force: true });
                        continue;
                    }
                    if (!/^[a-f0-9]{64}$/.test(name)) continue;
                    const stat = await fs.lstat(path.join(this.dir, name));
                    if (stat.isFile()) list.push({ name, time: stat.mtimeMs, size: stat.size });
                }
                for (const { name, size } of list.sort((a, b) => a.time - b.time))
                    this.entries.set(name, size);
                await this.trim(this.limit);
                this.ready = true;
            }
            return fn();
        });
        // A failed operation rejects its caller but must not poison the queue.
        this.queue = result.then(
            () => {},
            () => {},
        );
        return result;
    }
    get size() {
        return [...this.entries.values()].reduce((a, b) => a + b, 0);
    }
    private async trim(limit: number) {
        let bytes = this.size;
        for (const [name, n] of this.entries) {
            if (bytes <= limit) break;
            await fs.rm(path.join(this.dir, name), { force: true });
            this.entries.delete(name);
            bytes -= n;
        }
    }
}

export function streamResponse(
    req: Request,
    file: StreamFile,
    resolve: Resolve,
    cache: StreamCache,
    mime: string,
    session?: AbortSignal,
) {
    const range = req.headers.get('range');
    const match = range?.match(/^bytes=(\d*)-(\d*)$/);
    const { size } = file;
    let pos = match && !match[1] ? Math.max(0, size - Number(match[2])) : Number(match?.[1] || 0);
    const end = match?.[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if ((range && !match) || pos > end)
        return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
    const headers = new Headers({
        'Accept-Ranges': 'bytes',
        'Content-Type': mime,
        'Content-Length': String(end - pos + 1),
        'Cache-Control': 'no-store',
    });
    if (range) headers.set('Content-Range', 'bytes ' + pos + '-' + end + '/' + size);
    const abort = new AbortController();
    const signal = session ? AbortSignal.any([session, abort.signal]) : abort.signal;
    // Chromium can eagerly drain a whole open-ended response. Burst for header/seek,
    // then pace read-ahead to twice the average bit rate (at least 1 MiB/s).
    const rate = Math.max(2 * blockSize, file.duration > 0 ? (2 * size) / file.duration : 0);
    let nextRead = 0;
    const body =
        req.method === 'HEAD'
            ? null
            : new ReadableStream<Uint8Array>({
                  async pull(controller) {
                      if (nextRead > Date.now())
                          await delay(nextRead - Date.now(), undefined, { signal });
                      signal.throwIfAborted();
                      const started = Date.now();
                      const data = await cache.block(file, pos, resolve, signal);
                      signal.throwIfAborted();
                      const from = pos % blockSize;
                      const bytes = data.subarray(from, from + end - pos + 1);
                      nextRead = started + (1000 * bytes.length) / rate;
                      pos += bytes.length;
                      controller.enqueue(bytes);
                      if (pos > end) controller.close();
                  },
                  cancel() {
                      abort.abort();
                  },
              });
    return new Response(body, { headers, status: range ? 206 : 200 });
}

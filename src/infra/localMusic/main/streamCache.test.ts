import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { StreamCache, blockSize, streamResponse } from './streamCache';
import { allowed } from '../common/storage';
import { fileState } from './windowsFiles';

test('only OneDrive sync entries can be pinned or released', () => {
    for (const [flags, download, release] of [
        [32, false, false],
        [1056, false, true],
        [0x1400, true, false],
        [0x400400, true, false],
        [-1, false, false],
    ] as const) {
        assert.equal(allowed(fileState(flags), 'download'), download);
        assert.equal(allowed(fileState(flags), 'release'), release);
    }
    for (const state of ['busy', 'unavailable'] as const) {
        assert.equal(allowed(state, 'download'), false);
        assert.equal(allowed(state, 'release'), false);
    }
});

test('seek, reuse across URL rotation and restart, bounded LRU and version isolation', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'music-stream-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = { key: 'v1', size: blockSize * 3 + 7, url: 'https://test.invalid/one' };
    const resolve = async () => file;
    const calls: number[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
        const range = new Headers(init.headers).get('range')!;
        const [start, end] = range.slice(6).split('-').map(Number);
        calls.push(start);
        return new Response(Buffer.alloc(end - start + 1, start / blockSize), {
            status: 206,
            headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + file.size },
        });
    });
    let cache = new StreamCache(dir, 2 * blockSize);
    const request = (range: string) =>
        streamResponse(
            new Request('https://test.invalid/', { headers: { Range: range } }),
            file,
            resolve,
            cache,
            'audio/flac',
        );
    assert.equal(request('bytes=999999999-').status, 416);
    const span = request('bytes=' + (blockSize - 1) + '-' + blockSize);
    assert.equal(span.status, 206);
    assert.deepEqual([...new Uint8Array(await span.arrayBuffer())], [0, 1]);
    file.url = 'https://test.invalid/two';
    cache = new StreamCache(dir, 2 * blockSize);
    await request('bytes=0-12').arrayBuffer();
    assert.deepEqual(calls, [0, blockSize]);
    assert.equal((await request('bytes=-7').arrayBuffer()).byteLength, 7);
    await request('bytes=0-1').arrayBuffer();
    await request('bytes=' + blockSize + '-' + (blockSize + 1)).arrayBuffer();
    assert.deepEqual(calls, [0, blockSize, 3 * blockSize, blockSize]);
    file.key = 'v2';
    await request('bytes=0-3').arrayBuffer();
    assert.equal(calls.length, 5);
    assert.ok(cache.size <= blockSize * 2);
    await cache.clear();
    assert.equal(cache.size, 0);
});

test('turning off streaming aborts an active range request', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'musix-stop-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const cache = new StreamCache(dir);
    const session = new AbortController();
    const file = { key: 'v1', size: 4, url: 'https://test.invalid/' };
    const request = t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
        session.abort();
        init.signal!.throwIfAborted();
        throw new Error('Network request was not cancelled');
    });
    const response = streamResponse(
        new Request(file.url),
        file,
        async () => file,
        cache,
        'audio/flac',
        session.signal,
    );
    await assert.rejects(response.arrayBuffer(), { name: 'AbortError' });
    assert.equal(request.mock.calls.length, 1);
    assert.equal(cache.size, 0);
});

test('reject full response, bad range, truncation and changed version after expiry', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'music-ranges-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const cache = new StreamCache(dir);
    const file = { key: 'v1', size: 4, url: 'https://test.invalid/' };
    const resolve = async () => ({ ...file, key: 'v2' });
    const responses = [
        new Response('full'),
        new Response('bad!', { status: 206, headers: { 'Content-Range': 'bytes 1-4/5' } }),
        new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 0-3/4' } }),
        new Response(null, { status: 403 }),
    ];
    t.mock.method(globalThis, 'fetch', async () => responses.shift());
    for (const error of [/206/, /206/, /Incomplete/, /changed/])
        await assert.rejects(cache.block(file, 0, resolve), error);
    assert.equal(cache.size, 0);
});

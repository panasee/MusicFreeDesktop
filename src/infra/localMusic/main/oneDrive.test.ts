import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import electron from 'electron';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { createRequire } from 'module';
import {
    cancelOneDriveLogin,
    connected,
    connectOneDrive,
    disconnectOneDrive,
    resolveOneDrive,
} from './oneDrive';
import * as windows from './windowsFiles';

test('OneDrive login reports browser errors, timeout and denial and can cancel a missing callback', async (t) => {
    const original = { ...process.env };
    const dir = await mkdtemp(path.join(tmpdir(), 'musix-cancel-'));
    process.env.LOCALAPPDATA = dir;
    delete process.env.MUSIX_ONEDRIVE_CLIENT_ID;
    t.after(async () => {
        process.env = original;
        await rm(dir, { recursive: true, force: true });
    });
    let open: (url: string) => Promise<void> = async () => {
        throw new Error('failed to launch');
    };
    Object.assign(electron, {
        safeStorage: { isAsyncEncryptionAvailable: async () => true },
        shell: { openExternal: (url: string) => open(url) },
    });
    await assert.rejects(connectOneDrive(), /ONEDRIVE_BROWSER/);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    open = async () => t.mock.timers.tick(180000);
    await assert.rejects(connectOneDrive(), /ONEDRIVE_TIMEOUT/);
    t.mock.timers.reset();
    let callback: URL;
    open = async (url) => {
        const auth = new URL(url);
        callback = new URL(auth.searchParams.get('redirect_uri')!);
        assert.match(callback.href, /^http:\/\/localhost:\d+\/$/);
        callback.searchParams.set('state', auth.searchParams.get('state')!);
        cancelOneDriveLogin();
    };
    await connectOneDrive();
    assert.equal(connected(), false);
    await assert.rejects(fetch(callback!), /fetch failed/);
    open = async (url) => {
        const auth = new URL(url);
        const next = new URL(auth.searchParams.get('redirect_uri')!);
        next.searchParams.set('state', auth.searchParams.get('state')!);
        next.searchParams.set('error', 'access_denied');
        await fetch(next);
    };
    await assert.rejects(connectOneDrive(), /ONEDRIVE_DENIED/);
    assert.equal(connected(), false);
});

test('OneDrive checks PKCE and account identity, restores encrypted opt-in and forgets it on disconnect', async (t) => {
    const isolated = await mkdtemp(path.join(tmpdir(), 'musix-login-'));
    const original = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = isolated;
    t.after(async () => {
        if (original === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = original;
        await rm(isolated, { recursive: true, force: true });
    });
    const load = createRequire(__filename);
    function restart(): typeof import('./oneDrive') {
        delete load.cache[load.resolve('./oneDrive')];
        return load('./oneDrive');
    }
    const client = process.env.MUSIX_ONEDRIVE_CLIENT_ID;
    t.after(() => {
        if (client) process.env.MUSIX_ONEDRIVE_CLIENT_ID = client;
        else delete process.env.MUSIX_ONEDRIVE_CLIENT_ID;
    });
    const cid = '1234567890abcdef';
    let local = cid;
    let owner = 'aaaaaaaaaaaaaaaa';
    let driveType = 'personal';
    let itemDrive = 'opaque-drive';
    t.mock.method(windows, 'personalCid', async () => local);
    process.env.MUSIX_ONEDRIVE_CLIENT_ID = 'invalid';
    assert.equal(connected(), false);
    await assert.rejects(resolveOneDrive('music/song.flac'), /ONEDRIVE_DISABLED/);
    await assert.rejects(connectOneDrive(), /CLIENT_ID/);
    await assert.rejects(resolveOneDrive('../song.flac'), /Invalid/);
    delete process.env.MUSIX_ONEDRIVE_CLIENT_ID;
    const realFetch = globalThis.fetch;
    let challenge: string;
    let requests = 0;
    let expires = 3600;
    let available = false;
    let onEncrypt: (() => void) | undefined;
    const secrets = new Map<string, string>();
    Object.assign(electron, {
        safeStorage: {
            isAsyncEncryptionAvailable: async () => available,
            async encryptStringAsync(value: string) {
                const key = 'ciphertext-' + secrets.size;
                secrets.set(key, value);
                onEncrypt?.();
                return Buffer.from(key);
            },
            async decryptStringAsync(value: Buffer) {
                return { result: secrets.get(value.toString()) };
            },
        },
        shell: {
            async openExternal(url: string) {
                requests++;
                const auth = new URL(url);
                assert.equal(auth.hostname, 'login.microsoftonline.com');
                assert.equal(
                    auth.searchParams.get('client_id'),
                    process.env.MUSIX_ONEDRIVE_CLIENT_ID ?? '99d8805d-b477-467b-88f8-d31fb425ffec',
                );
                assert.equal(
                    auth.searchParams.get('scope'),
                    'https://graph.microsoft.com/Files.Read offline_access',
                );
                assert.equal(auth.searchParams.get('prompt'), 'select_account');
                assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
                challenge = auth.searchParams.get('code_challenge')!;
                const callback = new URL(auth.searchParams.get('redirect_uri')!);
                assert.equal(callback.hostname, 'localhost');
                callback.searchParams.set('code', 'test-code');
                assert.equal((await realFetch(callback)).status, 400);
                callback.searchParams.set('state', auth.searchParams.get('state')!);
                assert.equal((await realFetch(callback)).status, 200);
            },
        },
    });
    await assert.rejects(connectOneDrive(), /ONEDRIVE_STORAGE/);
    assert.equal(requests, 0);
    available = true;
    let round = 0;
    let refreshes = 0;
    let revoked = false;
    let offline = false;
    let issueRefresh = false;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        if (url.endsWith('/token')) {
            const body = init.body as URLSearchParams;
            if (body.get('grant_type') === 'refresh_token') {
                assert.equal(body.get('refresh_token'), 'test-refresh-' + refreshes);
                if (offline) throw new Error('offline');
                if (revoked) return Response.json({ error: 'invalid_grant' }, { status: 400 });
                return Response.json({
                    access_token: 'test-session',
                    refresh_token: 'test-refresh-' + ++refreshes,
                    expires_in: expires,
                });
            }
            assert.equal(body.get('code'), 'test-code');
            assert.equal(
                createHash('sha256').update(body.get('code_verifier')!).digest('base64url'),
                challenge,
            );
            return Response.json({
                access_token: 'test-session',
                refresh_token: issueRefresh ? 'test-refresh-0' : undefined,
                expires_in: expires,
            });
        }
        assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer test-session');
        if (url === 'https://graph.microsoft.com/v1.0/me/drive?$select=id,driveType,owner')
            return Response.json({ id: 'opaque-drive', driveType, owner: { user: { id: owner } } });
        assert.equal(
            url,
            'https://graph.microsoft.com/v1.0/me/drive/root:/music/' +
                encodeURIComponent('晴天 #1.flac'),
        );
        return Response.json({
            file: {},
            size: 123,
            id: 'i',
            parentReference: { driveId: itemDrive },
            cTag: 'v1',
            '@microsoft.graph.downloadUrl': 'https://invalid.test/song?sig=' + ++round,
        });
    });
    const resolve = () => resolveOneDrive('music/晴天 #1.flac');
    await assert.rejects(connectOneDrive(), /Missing OneDrive token/);
    assert.equal(connected(), false);
    issueRefresh = true;
    // A wrong account must not even receive the relative music path.
    await assert.rejects(connectOneDrive(), /ONEDRIVE_ACCOUNT/);
    owner = '';
    await assert.rejects(connectOneDrive(), /ONEDRIVE_ACCOUNT/);
    owner = cid.toUpperCase();
    driveType = 'business';
    await assert.rejects(connectOneDrive(), /ONEDRIVE_ACCOUNT/);
    assert.equal(round, 0);
    assert.equal(connected(), false);
    driveType = 'personal';
    process.env.MUSIX_ONEDRIVE_CLIENT_ID = '11111111-1111-1111-1111-111111111111';
    await connectOneDrive();
    cancelOneDriveLogin();
    assert.equal(connected(), true);
    const first = await resolve();
    const second = await resolveOneDrive('music/晴天 #1.flac');
    assert.notEqual(first.url, second.url);
    assert.equal(first.key, second.key);
    itemDrive = 'another-drive';
    await assert.rejects(resolve(), /ONEDRIVE_ACCOUNT/);
    local = 'ffffffffffffffff';
    await assert.rejects(resolve(), /ONEDRIVE_ACCOUNT/);
    assert.equal(round, 3);
    assert.equal(connected(), true);
    const logins = requests;
    const record = path.join(isolated, 'MusicFree', 'musix-auth', 'onedrive.bin');
    const blob = await readFile(record, 'utf8');
    assert.equal(blob, 'ciphertext-0');
    assert.deepEqual(JSON.parse(secrets.get(blob)!), {
        client: process.env.MUSIX_ONEDRIVE_CLIENT_ID,
        cid,
        drive: 'opaque-drive',
        refresh: 'test-refresh-0',
    });
    const restored = restart();
    assert.equal(restored.connected(), true);
    const play = () => restored.resolveOneDrive('music/晴天 #1.flac');
    await assert.rejects(play(), /ONEDRIVE_ACCOUNT/);
    assert.equal(refreshes, 0);
    local = cid;
    itemDrive = 'opaque-drive';
    expires = 30;
    await Promise.all([play(), play()]);
    assert.equal(refreshes, 1);
    expires = 3600;
    await play();
    assert.equal(refreshes, 2);
    const reopened = restart();
    offline = true;
    await assert.rejects(reopened.resolveOneDrive('music/晴天 #1.flac'), /offline/);
    assert.equal(reopened.connected(), true);
    offline = false;
    revoked = true;
    await assert.rejects(reopened.resolveOneDrive('music/晴天 #1.flac'), /ONEDRIVE_REAUTH/);
    assert.equal(reopened.connected(), true);
    assert.equal(requests, logins);
    revoked = false;
    onEncrypt = reopened.disconnectOneDrive;
    await assert.rejects(reopened.resolveOneDrive('music/晴天 #1.flac'), /abort/i);
    assert.equal(reopened.connected(), false);
    const off = restart();
    assert.equal(off.connected(), false);
    await assert.rejects(off.resolveOneDrive('music/晴天 #1.flac'), /ONEDRIVE_DISABLED/);
    assert.equal(requests, logins);
    onEncrypt = undefined;
    await connectOneDrive();
    disconnectOneDrive();
    assert.equal(restart().connected(), false);
    assert.equal(requests, logins + 1);
});

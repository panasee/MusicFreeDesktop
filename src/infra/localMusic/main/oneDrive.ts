import { createHash, randomBytes } from 'crypto';
import { createServer } from 'http';
import { once } from 'events';
import type { AddressInfo } from 'net';
import { shell } from 'electron';
import type { StreamFile } from './streamCache';
import { personalCid } from './windowsFiles';
import {
    type Credential,
    forgetCredential,
    hasCredential,
    readCredential,
    requireEncryption,
    saveCredential,
} from './oneDriveCredentials';

const authority = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/';
const random = () => randomBytes(32).toString('base64url');
const defaultClient = '99d8805d-b477-467b-88f8-d31fb425ffec';
type Session = Credential & { access: string; until: number };
let session: Session | undefined;
let pending: Promise<Session> | undefined;
let connection = new AbortController();

export function connected() {
    return !!session || hasCredential();
}

export function disconnectOneDrive() {
    forgetCredential();
    resetConnection();
}

export function cancelOneDriveLogin() {
    // A late cancel must never erase a completed login or abort a silent refresh.
    if (pending && !connected()) resetConnection();
}

function resetConnection() {
    session = undefined;
    connection.abort();
    connection = new AbortController();
    pending = undefined;
}

async function verifyDrive(access: string, cid: string, signal: AbortSignal) {
    const res = await fetch(
        'https://graph.microsoft.com/v1.0/me/drive?$select=id,driveType,owner',
        {
            headers: { Authorization: 'Bearer ' + access },
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        },
    );
    if (!res.ok) throw new Error('OneDrive HTTP ' + res.status);
    const { id, owner, driveType } = await res.json();
    // Graph drive IDs can be opaque. Only compare an exact personal CID, never a display name.
    const ownerId = owner?.user?.id;
    if (
        driveType !== 'personal' ||
        typeof id !== 'string' ||
        !id ||
        (ownerId ? String(ownerId).toLowerCase() : id.toLowerCase()) !== cid
    )
        throw new Error('MUSIX_ONEDRIVE_ACCOUNT');
    return id;
}

async function authorize(client: string, signal: AbortSignal) {
    const verifier = random();
    const state = random();
    const server = createServer();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening', { signal });
        signal.throwIfAborted();
        const port = (server.address() as AddressInfo).port;
        const redirect = 'http://localhost:' + port + '/';
        const params = new URLSearchParams({
            client_id: client,
            response_type: 'code',
            prompt: 'select_account',
            redirect_uri: redirect,
            scope: 'https://graph.microsoft.com/Files.Read offline_access',
            state,
            code_challenge_method: 'S256',
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        });
        const code = await new Promise<string>((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('MUSIX_ONEDRIVE_TIMEOUT')), 180000);
            const cancel = () => reject(signal.reason);
            signal.addEventListener('abort', cancel, { once: true });
            server.once('close', () => signal.removeEventListener('abort', cancel));
            server.on('request', (req, res) => {
                const url = new URL(
                    'http://localhost' + (req.url?.startsWith('/?') ? req.url : '/invalid'),
                );
                if (
                    req.method !== 'GET' ||
                    req.headers.host !== 'localhost:' + port ||
                    url.pathname !== '/' ||
                    url.searchParams.get('state') !== state
                ) {
                    res.writeHead(400).end();
                    return;
                }
                const value = url.searchParams.get('code');
                res.writeHead(200, {
                    'Content-Type': 'text/plain',
                    'Cache-Control': 'no-store',
                }).end('Return to MusicFree.');
                if (value) resolve(value);
                else if (url.searchParams.get('error') === 'access_denied')
                    reject(new Error('MUSIX_ONEDRIVE_DENIED'));
                else reject(new Error('OneDrive authorization failed'));
            });
            shell
                .openExternal(authority + 'authorize?' + params)
                .catch(() => reject(new Error('MUSIX_ONEDRIVE_BROWSER')));
        });
        return {
            grant_type: 'authorization_code',
            code,
            code_verifier: verifier,
            redirect_uri: redirect,
        };
    } finally {
        clearTimeout(timer);
        server.close();
    }
}

// Only a click in Settings may open the browser. Playback can only refresh an existing session.
export async function connectOneDrive() {
    if (connected()) return;
    const signal = connection.signal;
    try {
        await acquire(true);
    } catch (error) {
        // A cancelled interactive request finishes with the current status, without an error toast.
        if (!signal.aborted) throw error;
    }
}

function acquire(interactive: boolean) {
    if (pending) return pending;
    const signal = connection.signal;
    pending = login(interactive, signal).finally(() => {
        if (!signal.aborted) pending = undefined;
    });
    return pending;
}

async function login(interactive: boolean, signal: AbortSignal) {
    const client = process.env.MUSIX_ONEDRIVE_CLIENT_ID ?? defaultClient;
    if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(client))
        throw new Error('MUSIX_ONEDRIVE_CLIENT_ID');
    await requireEncryption();
    signal.throwIfAborted();
    const previous = interactive ? undefined : (session ?? (await readCredential()));
    if (previous && previous.client !== client) throw new Error('MUSIX_ONEDRIVE_REAUTH');
    if (previous && previous.cid !== (await personalCid()))
        throw new Error('MUSIX_ONEDRIVE_ACCOUNT');
    const grant: Record<string, string> = previous
        ? { grant_type: 'refresh_token', refresh_token: previous.refresh }
        : await authorize(client, signal);
    signal.throwIfAborted();
    const res = await fetch(authority + 'token', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        body: new URLSearchParams({ client_id: client, ...grant }),
    });
    if (!res.ok) {
        if (previous && res.status === 400 && (await res.json()).error === 'invalid_grant')
            throw new Error('MUSIX_ONEDRIVE_REAUTH');
        throw new Error('OneDrive token request failed');
    }
    const data = await res.json();
    const refresh = data.refresh_token ?? previous?.refresh;
    if (
        !data.access_token ||
        typeof refresh !== 'string' ||
        !refresh ||
        !Number.isFinite(data.expires_in)
    )
        throw new Error('Missing OneDrive token or lifetime');
    const cid = await personalCid();
    const drive = await verifyDrive(data.access_token, cid, signal);
    signal.throwIfAborted();
    if (previous && (previous.cid !== cid || previous.drive !== drive))
        throw new Error('MUSIX_ONEDRIVE_ACCOUNT');
    const credential = { client, cid, drive, refresh };
    await saveCredential(credential, signal);
    signal.throwIfAborted();
    session = {
        ...credential,
        access: data.access_token,
        until: Date.now() + (data.expires_in - 60) * 1000,
    };
    return session;
}

export async function resolveOneDrive(relative: string): Promise<StreamFile> {
    const segments = relative.split(/[\\/]/);
    if (segments.some((p) => !p || p === '.' || p === '..' || p.includes(':')))
        throw new Error('Invalid cloud path');
    let current = session;
    if (!connected()) throw new Error('MUSIX_ONEDRIVE_DISABLED');
    const signal = connection.signal;
    if (!current || current.until <= Date.now()) {
        current = await acquire(false);
    } else if ((await personalCid()) !== current.cid) {
        session = undefined;
        throw new Error('MUSIX_ONEDRIVE_ACCOUNT');
    }
    const res = await fetch(
        'https://graph.microsoft.com/v1.0/me/drive/root:/' +
            segments.map(encodeURIComponent).join('/'),
        {
            headers: { Authorization: 'Bearer ' + current.access },
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        },
    );
    if (res.status === 401 && current === session) session = undefined;
    if (!res.ok) throw new Error('OneDrive HTTP ' + res.status);
    const item = await res.json();
    signal.throwIfAborted();
    const url = item['@microsoft.graph.downloadUrl'];
    const drive = item.parentReference?.driveId;
    if (drive !== current.drive) throw new Error('MUSIX_ONEDRIVE_ACCOUNT');
    const version = item.cTag || item.eTag;
    if (
        !item.file ||
        !version ||
        !item.id ||
        !Number.isSafeInteger(item.size) ||
        item.size <= 0 ||
        new URL(url).protocol !== 'https:'
    )
        throw new Error('Invalid OneDrive file');
    return {
        url,
        size: item.size,
        key: JSON.stringify(['onedrive', drive, item.id, version, 'original']),
    };
}

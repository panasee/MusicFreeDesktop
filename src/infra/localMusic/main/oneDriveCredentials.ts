import { safeStorage } from 'electron';
import {
    existsSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'fs';
import path from 'path';
import { localDir } from './windowsFiles';

export type Credential = { client: string; cid: string; drive: string; refresh: string };

const file = () => path.join(localDir('musix-auth'), 'onedrive.bin');
const storageError = 'MUSIX_ONEDRIVE_STORAGE';

// The encrypted record itself is the opt-in. Checking status never decrypts it or contacts Graph.
export function hasCredential() {
    return existsSync(file());
}

export function forgetCredential() {
    const target = file();
    rmSync(target + '.tmp', { force: true });
    rmSync(target, { force: true });
}

export async function requireEncryption() {
    if (!(await safeStorage?.isAsyncEncryptionAvailable?.())) throw new Error(storageError);
}

export async function readCredential(): Promise<Credential> {
    const encrypted = readFileSync(file());
    try {
        const { result } = await safeStorage.decryptStringAsync(encrypted);
        const { client, cid, drive, refresh } = JSON.parse(result);
        if ([client, cid, drive, refresh].every((v) => typeof v === 'string' && v.length > 0))
            return { client, cid, drive, refresh };
    } catch {
        // Never forward decryption or JSON errors containing credential material through IPC.
        throw new Error('MUSIX_ONEDRIVE_REAUTH');
    }
    throw new Error('MUSIX_ONEDRIVE_REAUTH');
}

export async function saveCredential(credential: Credential, signal: AbortSignal) {
    const target = file();
    const dir = path.dirname(target);
    try {
        const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(credential));
        // No await between the cancellation check and publish: disconnect must win over refresh.
        signal.throwIfAborted();
        mkdirSync(dir, { recursive: true });
        if (realpathSync.native(dir).toLowerCase() !== dir.toLowerCase())
            throw new Error(storageError);
        const temp = target + '.tmp';
        rmSync(temp, { force: true }); // Discard an interrupted, unpublished write.
        try {
            writeFileSync(temp, encrypted, { flag: 'wx' });
            renameSync(temp, target);
        } finally {
            rmSync(temp, { force: true });
        }
    } catch {
        signal.throwIfAborted();
        throw new Error(storageError);
    }
}

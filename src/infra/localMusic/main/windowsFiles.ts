import { execFile } from 'child_process';
import path from 'path';
import { promisify } from 'util';

const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

export function relativeCloudPath(file: string, root = process.env.OneDriveConsumer) {
    if (process.platform !== 'win32' || !root || !path.isAbsolute(file)) return;
    const rel = path.relative(root, file);
    if (
        rel &&
        !path.isAbsolute(rel) &&
        !rel.startsWith('..' + path.sep) &&
        rel !== '..' &&
        !/[:*?]/.test(rel)
    )
        return rel;
}

export function localDir(name: string) {
    const base = process.env.LOCALAPPDATA;
    if (!base || !path.isAbsolute(base)) throw new Error('Local data directory required');
    const dir = path.join(base, 'MusicFree', name);
    const root = process.env.OneDriveConsumer;
    if (relativeCloudPath(dir) || (root && !path.relative(root, dir)))
        throw new Error('Local data directory required');
    return dir;
}

export function fileState(flags: number): 'missing' | 'online' | 'resident' | 'ordinary' {
    if (flags === -1) return 'missing';
    // OFFLINE, RECALL_ON_OPEN, RECALL_ON_DATA_ACCESS. Do not open a placeholder to test it.
    if (flags & (0x1000 | 0x40000 | 0x400000)) return 'online';
    return flags & 0x400 ? 'resident' : 'ordinary';
}

export async function attributes(files: string[]): Promise<number[]> {
    if (!files.length) return [];
    // Pass paths as data, including paths containing quotes and non-ASCII characters.
    const script = `$ErrorActionPreference='Stop'
    $json=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
    foreach($file in (ConvertFrom-Json -InputObject $json)){
      try{[int][IO.File]::GetAttributes($file)}
      catch [IO.FileNotFoundException]{-1}
      catch [IO.DirectoryNotFoundException]{-1}
    }`;
    const output = await new Promise<string>((resolve, reject) => {
        const child = execFile(
            path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
            ['-NoProfile', '-NonInteractive', '-Command', script],
            { windowsHide: true, timeout: 30000 },
            (err, stdout) => (err ? reject(err) : resolve(stdout)),
        );
        child.stdin!.on('error', reject);
        child.stdin!.end(Buffer.from(JSON.stringify(files)).toString('base64'));
    });
    const result = output.trim().split(/\s+/).map(Number);
    if (!output.trim() || result.length !== files.length || !result.every(Number.isInteger))
        throw new Error('Cannot inspect file attributes');
    return result;
}

// Coalesce concurrent menu and metadata checks into one attribute query.
let waiting: {
    file: string;
    resolve: (value: number) => void;
    reject: (error: unknown) => void;
}[] = [];
export function attribute(file: string) {
    return new Promise<number>((resolve, reject) => {
        waiting.push({ file, resolve, reject });
        if (waiting.length > 1) return;
        setTimeout(() => {
            const batch = waiting;
            waiting = [];
            attributes(batch.map((row) => row.file)).then(
                (flags) => batch.forEach((row, i) => row.resolve(flags[i])),
                (error) => batch.forEach((row) => row.reject(error)),
            );
        }, 15);
    });
}

export async function onlineFiles(files: string[]) {
    const candidates = files.filter((f) => relativeCloudPath(f));
    const flags =
        candidates.length === 1 ? [await attribute(candidates[0])] : await attributes(candidates);
    return new Set(candidates.filter((_, i) => fileState(flags[i]) === 'online'));
}

// Only return the personal CID if the shell's sync root is still the registered folder.
// The registry layout is a Windows client detail. Unknown layouts must not authorize streaming.
export async function personalCid(): Promise<string> {
    const script = `$ErrorActionPreference='Stop'
    $account=Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\OneDrive\\Accounts\\Personal' -ErrorAction SilentlyContinue
    if ($env:OneDriveConsumer -and $account.UserFolder -eq $env:OneDriveConsumer -and
        $account.cid -match '^[0-9a-f]{16}$') { [string]$account.cid }`;
    const { stdout } = await promisify(execFile)(
        path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 10000 },
    );
    const cid = stdout.trim().toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(cid)) throw new Error('MUSIX_ONEDRIVE_ACCOUNT');
    return cid;
}

export async function changePin(file: string, download: boolean) {
    if (!relativeCloudPath(file)) throw new Error('Outside sync root');
    await personalCid();
    const { stdout, stderr } = await promisify(execFile)(
        path.join(system, 'attrib.exe'),
        [...(download ? ['-U', '+P'] : ['-P', '+U']), file],
        { windowsHide: true, timeout: 30000 },
    );
    if (stdout.trim() || stderr.trim()) throw new Error('OneDrive could not change file status');
}

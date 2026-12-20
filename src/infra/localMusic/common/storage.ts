export type CloudSessionAction = 'status' | 'connect' | 'cancel' | 'disconnect';
export type StorageAction = 'download' | 'release';
export type StorageState = 'ordinary' | 'resident' | 'online' | 'missing' | 'busy' | 'unavailable';

export function allowed(state: StorageState, action: StorageAction) {
    return action === 'download' ? state === 'online' : state === 'resident';
}

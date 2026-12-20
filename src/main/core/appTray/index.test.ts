import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import electron from 'electron';
import type { IAppConfig } from '@appTypes/infra/appConfig';
import type { IWindowManager } from '@appTypes/main/windowManager';
import appConfig from '@infra/appConfig/main';
import NativeTrayMenu from './nativeTrayMenu';
import appTray from './index';

test('tray stops handling clicks and pending refreshes before the native menu is released', async (t) => {
    const tray = Object.assign(new EventEmitter(), {
        destroy: t.mock.fn(),
        setToolTip: t.mock.fn(),
    });
    Object.assign(electron, {
        Tray: function () {
            return tray;
        },
        nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
        Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
    });
    Object.assign(electron.app, { getName: () => 'MusicFree' });
    Object.assign(globalContext, { isWin10OrAbove: true });
    t.mock.method(appConfig, 'getConfigByKey', () => true);
    const menu = {
        showAt: t.mock.fn(),
        update: t.mock.fn(),
        destroy: t.mock.fn(),
    };
    t.mock.method(NativeTrayMenu, 'create', async () => menu);
    const windows = Object.assign(new EventEmitter(), { showWindow: t.mock.fn() });
    await appTray.setup(windows as unknown as IWindowManager);
    tray.emit('right-click');
    assert.equal(menu.showAt.mock.callCount(), 1);

    appTray.dispose();
    tray.emit('right-click');
    tray.emit('click');
    tray.emit('double-click');
    windows.emit('close', { windowType: 'minimode' });
    await delay(0);
    appTray.dispose();
    assert.equal(menu.showAt.mock.callCount(), 1);
    assert.equal(windows.showWindow.mock.callCount(), 0);
    assert.equal(tray.setToolTip.mock.callCount(), 0);
    assert.equal(menu.update.mock.callCount(), 0);
    assert.equal(menu.destroy.mock.callCount(), 1);
    assert.equal(tray.destroy.mock.callCount(), 1);
});

test('a pending cover refresh cannot write to a destroyed Windows menu', async (t) => {
    const binding = {
        destroy: t.mock.fn(),
        updateNowPlaying: t.mock.fn(),
        setMenuItems: t.mock.fn(),
    };
    const menu: NativeTrayMenu = Reflect.construct(NativeTrayMenu, [binding, {}]);
    Object.assign(menu, {
        getDefaultCoverResult: async () => ({ data: Buffer.alloc(4), width: 1, height: 1 }),
    });
    const pending = menu.update({}, {} as IAppConfig);
    menu.destroy();
    await pending;
    assert.equal(binding.destroy.mock.callCount(), 1);
    assert.equal(binding.updateNowPlaying.mock.callCount(), 0);
    assert.equal(binding.setMenuItems.mock.callCount(), 0);
});

import { useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@common/cn';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Badge } from '@renderer/mainWindow/components/ui/Badge';
import { CheckboxGroup } from '@renderer/mainWindow/components/ui/CheckboxGroup';
import { syncKV } from '@renderer/common/kvStore';
import type { IUpdateInfo } from '@appTypes/infra/systemUtil';
import { pickChangeLog, splitChangeLogTag } from './changeLog';
import './index.scss';

export interface UpdateModalProps {
    close: () => void;
    /** 更新详情（version / changeLog / changeLogEn / download） */
    updateInfo: NonNullable<IUpdateInfo['update']>;
}

/**
 * UpdateModal — 软件更新提示弹窗（业务组件）
 *
 * 启动时检测到新版本后弹出，仅展示上游版本号和更新日志。
 * 用户可勾选"不再提示此版本"，将版本号写入 localStorage，
 * 下次启动时跳过该版本（及更低版本）的提示。
 */
export default function UpdateModal({ close, updateInfo }: UpdateModalProps) {
    const { t, i18n } = useTranslation();
    const { version } = updateInfo;
    const changeLog = pickChangeLog(updateInfo, i18n.language);

    const [skipChecked, setSkipChecked] = useState(
        () => syncKV.get('update.skipVersion') === version,
    );

    const handleSkipChange = useCallback(
        (value: string[]) => {
            const checked = value.includes('skip');
            setSkipChecked(checked);
            if (checked) {
                syncKV.set('update.skipVersion', version);
            } else {
                syncKV.remove('update.skipVersion');
            }
        },
        [version],
    );

    return (
        <Modal
            open
            onClose={close}
            title={t('app.new_version_found', { version })}
            size="sm"
            footer={
                <div className="update-modal__footer">
                    <CheckboxGroup
                        value={skipChecked ? ['skip'] : []}
                        options={[{ value: 'skip', label: t('app.skip_version') }]}
                        onChange={handleSkipChange}
                    />
                    <Button variant="primary" size="sm" onClick={close}>
                        {t('common.close')}
                    </Button>
                </div>
            }
        >
            {changeLog.length > 0 && (
                <ul className="update-modal__changelog">
                    {changeLog.map((item, i) => {
                        const { tag, text } = splitChangeLogTag(item);
                        return (
                            // li 是 display: contents，Electron 22 的无障碍树会丢掉它的列表项角色，显式补上
                            <li key={i} role="listitem" className="update-modal__changelog-item">
                                {tag && (
                                    <Badge className="update-modal__changelog-tag">{tag}</Badge>
                                )}
                                <span
                                    className={cn(
                                        'update-modal__changelog-text',
                                        !tag && 'update-modal__changelog-text--full',
                                    )}
                                >
                                    {text}
                                </span>
                            </li>
                        );
                    })}
                </ul>
            )}
        </Modal>
    );
}

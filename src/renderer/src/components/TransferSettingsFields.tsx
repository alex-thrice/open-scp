import { useTranslation } from 'react-i18next';
import type { TransferSettings } from '@shared/models/transfer-settings';

export const TransferSettingsFields = ({
  value,
  update,
  disabled = false,
  hint = 'ui.transferSettingsHint',
}: {
  readonly value: TransferSettings;
  readonly update: (settings: TransferSettings) => void;
  readonly disabled?: boolean;
  readonly hint?: string;
}) => {
  const { t } = useTranslation();
  return (
    <>
      <h4>SFTP</h4>
      <p className="muted">{t(hint)}</p>
      {(['sftpUploadConcurrency', 'sftpDownloadConcurrency'] as const).map((setting) => (
        <label key={setting}>
          {t(`ui.${setting}`)}
          <input
            type="number"
            min={1}
            max={128}
            step={1}
            disabled={disabled}
            value={Number.isNaN(value[setting]) ? '' : value[setting]}
            onChange={(event) => update({ ...value, [setting]: event.currentTarget.valueAsNumber })}
          />
        </label>
      ))}
      <p className="muted">{t('ui.transferSettingsDefaults')}</p>
    </>
  );
};

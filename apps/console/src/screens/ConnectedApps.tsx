import { useState } from 'react';
import { oauth } from '../api/endpoints';
import type { ConnectedApp } from '../api/types';
import { Dialog } from '../components/Dialog';
import { Icon } from '../components/Icon';
import { PageHeader, Shell } from '../components/Shell';
import { Button, Empty, ErrorState, Loading, errorMessage } from '../components/ui';
import { useI18n } from '../i18n';
import { shortDate } from '../lib/format';
import { useResource, useTitle } from '../lib/hooks';

export function ConnectedApps() {
  const { t, lang } = useI18n();
  const list = useResource(() => oauth.tokens(), []);
  const [target, setTarget] = useState<ConnectedApp | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useTitle(t.connectedApps.title);

  const close = () => {
    setTarget(null);
    setError(null);
  };
  const revoke = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      await oauth.revoke(target.id);
      setTarget(null);
      list.reload();
    } catch (e) {
      setError(errorMessage(e, t));
    } finally {
      setBusy(false);
    }
  };

  let body;
  if (list.error) body = <ErrorState error={list.error} onRetry={list.reload} />;
  else if (list.loading && !list.data) body = <Loading />;
  else if (!list.data?.length)
    body = (
      <Empty title={t.connectedApps.emptyTitle}>
        <p>{t.connectedApps.emptyLead}</p>
      </Empty>
    );
  else
    body = (
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">{t.connectedApps.colClient}</th>
              <th scope="col">{t.connectedApps.colAdmin}</th>
              <th scope="col">{t.connectedApps.colCreated}</th>
              <th scope="col">{t.connectedApps.colLastUsed}</th>
              <th scope="col">
                <span className="sr-only">{t.connectedApps.colActions}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((a) => (
              <tr key={a.id}>
                <td data-label={t.connectedApps.colClient}>{a.clientName}</td>
                <td data-label={t.connectedApps.colAdmin}>{a.adminEmail}</td>
                <td className="tnum" data-label={t.connectedApps.colCreated}>
                  {shortDate(a.createdAt, lang)}
                </td>
                <td className="tnum" data-label={t.connectedApps.colLastUsed}>
                  {a.lastUsedAt ? shortDate(a.lastUsedAt, lang) : t.connectedApps.never}
                </td>
                <td>
                  <Button variant="ghost" onClick={() => setTarget(a)} aria-label={t.connectedApps.revokeLabel(a.clientName)}>
                    {t.connectedApps.revoke}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );

  return (
    <Shell>
      <PageHeader title={t.connectedApps.title} />
      <div className="pad">
        <p className="section-lead">{t.connectedApps.lead}</p>
        {body}
      </div>
      <Dialog
        open={target !== null}
        onClose={close}
        title={t.connectedApps.confirmTitle}
        footer={
          <>
            <Button variant="ghost" onClick={close}>
              {t.common.cancel}
            </Button>
            <Button variant="danger" onClick={revoke} busy={busy}>
              {t.connectedApps.confirm}
            </Button>
          </>
        }
      >
        <p>{target ? t.connectedApps.confirmLead(target.clientName) : ''}</p>
        {error && (
          <p className="form-error" role="alert">
            <Icon name="alert" />
            {error}
          </p>
        )}
      </Dialog>
    </Shell>
  );
}

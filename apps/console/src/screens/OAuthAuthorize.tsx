import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { ApiError } from '../api/client';
import { oauth } from '../api/endpoints';
import type { AuthorizeParams } from '../api/types';
import { BrandMark } from '../components/BrandMark';
import { Icon } from '../components/Icon';
import { Button, Loading } from '../components/ui';
import { useI18n } from '../i18n';
import { useResource, useTitle } from '../lib/hooks';

/** OAuth consent screen: the authorization server sends the browser here. */
export function OAuthAuthorize() {
  const { t } = useI18n();
  const [q] = useSearchParams();
  const params: AuthorizeParams = {
    client_id: q.get('client_id') ?? '',
    redirect_uri: q.get('redirect_uri') ?? '',
    response_type: q.get('response_type') ?? '',
    code_challenge: q.get('code_challenge') ?? '',
    code_challenge_method: q.get('code_challenge_method') ?? '',
    ...(q.get('state') !== null ? { state: q.get('state')! } : {}),
    ...(q.get('scope') !== null ? { scope: q.get('scope')! } : {}),
  };
  const info = useResource(() => oauth.authorizeInfo(params), [q.toString()]);
  const [busy, setBusy] = useState<'allow' | 'deny' | null>(null);
  const [error, setError] = useState<string | null>(null);
  useTitle(t.oauth.title);

  const decide = async (decision: 'allow' | 'deny') => {
    setBusy(decision);
    setError(null);
    try {
      const { redirectTo } = await oauth.authorize(params, decision);
      window.location.href = redirectTo;
    } catch (e) {
      setBusy(null);
      setError(e instanceof ApiError && e.status === 400 ? t.oauth.invalid : t.common.genericError(String((e as Error).message)));
    }
  };

  let body;
  if (info.loading && !info.data) body = <Loading />;
  else if (info.error || !info.data) {
    // An invalid request is never redirected anywhere: only an error, no Allow.
    body = (
      <p className="form-error" role="alert">
        <Icon name="alert" />
        {info.error instanceof ApiError && info.error.status === 400 ? t.oauth.invalid : t.oauth.loadError}
      </p>
    );
  } else {
    const d = info.data;
    body = (
      <>
        <p className="login-lead">
          {t.oauth.question[0]}
          <strong>{d.clientName}</strong>
          {t.oauth.question[1]}
          <strong>{d.redirectHost}</strong>
          {t.oauth.question[2]}
          <strong>{d.adminEmail}</strong>
          {t.oauth.question[3]}
        </p>
        <p className="hint">{t.oauth.scopeNote}</p>
        {error && (
          <p className="form-error" role="alert">
            <Icon name="alert" />
            {error}
          </p>
        )}
        <div className="row">
          <Button onClick={() => decide('allow')} busy={busy === 'allow'} disabled={busy !== null}>
            {t.oauth.allow}
          </Button>
          <Button variant="ghost" onClick={() => decide('deny')} busy={busy === 'deny'} disabled={busy !== null}>
            {t.oauth.deny}
          </Button>
        </div>
      </>
    );
  }

  return (
    <div className="login">
      <aside className="login-rail">
        <span className="brand">
          <BrandMark />
          {t.common.brand}
        </span>
      </aside>
      <main className="login-main" id="main">
        <div className="login-head">
          <h1>{t.oauth.title}</h1>
        </div>
        <div className="login-body">{body}</div>
      </main>
    </div>
  );
}

import { useState } from 'react';

import type { ViewError } from '../hooks/useOpenReplayApp';

export type LoginState =
  | { status: 'idle' }
  // `message` is why the last code was not accepted; `busy` while a code is being checked.
  | { status: 'waiting'; authorizeUrl: string; message?: string; busy?: boolean }
  | { status: 'failed'; message: string };

interface ErrorViewProps {
  error: ViewError;
  login: LoginState;
  onLogin: () => void;
  onCancelLogin: () => void;
  onSubmitCode: (code: string) => void;
  onOpenLink: (url: string) => void;
  onRetry?: () => void;
  onDismiss?: () => void;
}

function ErrorView({ error, login, onLogin, onCancelLogin, onSubmitCode, onOpenLink, onRetry, onDismiss }: ErrorViewProps) {
  const [code, setCode] = useState('');
  if (error.isAuth) {
    return (
      <div className="notice notice--auth">
        <div className="notice-title">Sign in to OpenReplay</div>
        {login.status === 'waiting' ? (
          <>
            <div className="notice-text">
              Approve the request in the browser tab that opened (if no tab opened, use the link). The page then
              shows an approval code: enter it here to finish.
            </div>
            <form
              className="notice-actions"
              onSubmit={(e) => {
                e.preventDefault();
                if (code.trim()) onSubmitCode(code.trim());
              }}
            >
              <input
                className="notice-input"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="Approval code"
                aria-label="Approval code"
                autoComplete="off"
                spellCheck={false}
                disabled={login.busy}
              />
              <button type="submit" className="notice-btn" disabled={login.busy || !code.trim()}>
                {login.busy ? 'Finishing…' : 'Finish sign-in'}
              </button>
            </form>
            {login.message && <div className="notice-text">{login.message}</div>}
            <div className="notice-actions">
              <button type="button" className="notice-btn" onClick={() => onOpenLink(login.authorizeUrl)}>
                Open sign-in page
              </button>
              <button type="button" className="notice-btn notice-btn--ghost" onClick={onCancelLogin}>
                Cancel
              </button>
            </div>
            <div className="notice-link">{login.authorizeUrl}</div>
          </>
        ) : (
          <>
            <div className="notice-text">
              {login.status === 'failed' ? login.message : error.message} You can also ask the assistant to log in.
            </div>
            <div className="notice-actions">
              <button type="button" className="notice-btn" onClick={onLogin}>
                Sign in
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="notice notice--error">
      <div className="notice-title">Couldn't load this</div>
      <div className="notice-text">{error.message}</div>
      {(onRetry || onDismiss) && (
        <div className="notice-actions">
          {onRetry && (
            <button type="button" className="notice-btn" onClick={onRetry}>
              Retry
            </button>
          )}
          {onDismiss && (
            <button type="button" className="notice-btn notice-btn--ghost" onClick={onDismiss}>
              Dismiss
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default ErrorView;

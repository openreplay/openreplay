import type { ViewError } from '../hooks/useOpenReplayApp';

export type LoginState =
  | { status: 'idle' }
  | { status: 'waiting'; authorizeUrl: string }
  | { status: 'failed'; message: string };

interface ErrorViewProps {
  error: ViewError;
  login: LoginState;
  onLogin: () => void;
  onCancelLogin: () => void;
  onOpenLink: (url: string) => void;
  onRetry?: () => void;
  onDismiss?: () => void;
}

function ErrorView({ error, login, onLogin, onCancelLogin, onOpenLink, onRetry, onDismiss }: ErrorViewProps) {
  if (error.isAuth) {
    return (
      <div className="notice notice--auth">
        <div className="notice-title">Sign in to OpenReplay</div>
        {login.status === 'waiting' ? (
          <>
            <div className="notice-text">
              Approve the request in the browser tab that opened. If no tab opened, use the link.
            </div>
            <div className="notice-actions">
              <button type="button" className="notice-btn" onClick={() => onOpenLink(login.authorizeUrl)}>
                Open sign-in page
              </button>
              <button type="button" className="notice-btn notice-btn--ghost" onClick={onCancelLogin}>
                Cancel
              </button>
              <span className="notice-wait">Waiting for approval…</span>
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

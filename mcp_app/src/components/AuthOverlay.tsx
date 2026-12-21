import { useState } from 'react';

interface AuthOverlayProps {
  authError: string | null;
  appUrl: string;
  setAppUrl: (url: string) => void;
  onBrowserLogin: (appUrl: string) => Promise<void>;
  // Set once a browser login was started: the link to approve it.
  authorizeUrl: string | null;
  // Finishes the login with the approval code the page showed after approving.
  onSubmitCode: (code: string) => Promise<void>;
}

function AuthOverlay({
  authError,
  appUrl,
  setAppUrl,
  onBrowserLogin,
  authorizeUrl,
  onSubmitCode,
}: AuthOverlayProps) {
  const [approvalCode, setApprovalCode] = useState('');
  const [codePending, setCodePending] = useState(false);
  const [browserLoginPending, setBrowserLoginPending] = useState(false);

  const handleBrowserLogin = async () => {
    setBrowserLoginPending(true);
    try {
      await onBrowserLogin(appUrl);
    } finally {
      setBrowserLoginPending(false);
    }
  };

  const handleSubmitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setCodePending(true);
    try {
      await onSubmitCode(approvalCode.trim());
    } finally {
      setCodePending(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        background: 'rgba(0, 0, 0, 0.5)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
      }}
    >
      <div
        style={{
          background: 'var(--color-background, white)',
          padding: '32px',
          borderRadius: '12px',
          maxWidth: '500px',
          width: '90%',
          boxShadow: '0 10px 40px rgba(0, 0, 0, 0.2)',
        }}
      >
        <h2 style={{ marginBottom: '16px', fontSize: '1.5rem', fontWeight: 600 }}>
          Sign in to OpenReplay
        </h2>

        <p style={{ marginBottom: '16px', fontSize: '0.875rem', color: 'var(--color-text-secondary, #6b7280)' }}>
          Log in through your browser to connect this app to your OpenReplay account.
        </p>

        {authError && (
          <div className="error-message" style={{ marginBottom: '16px' }}>
            {authError}
          </div>
        )}

        <div className="form-group" style={{ marginBottom: '16px' }}>
          <label htmlFor="appUrl">OpenReplay URL</label>
          <input
            id="appUrl"
            type="url"
            value={appUrl}
            onChange={(e) => setAppUrl(e.target.value)}
            placeholder="https://app.openreplay.com"
            required
            style={{ width: '100%' }}
          />
        </div>

        <button
          type="button"
          className="play-button"
          style={{ width: '100%', justifyContent: 'center' }}
          disabled={browserLoginPending}
          onClick={handleBrowserLogin}
        >
          {browserLoginPending ? 'Preparing login...' : authorizeUrl ? 'Get a new login link' : 'Login with Browser'}
        </button>

        {authorizeUrl && (
          <form onSubmit={handleSubmitCode} style={{ marginTop: '12px' }}>
            <p style={{ fontSize: '0.875rem', color: 'var(--color-text-secondary, #6b7280)', marginBottom: '8px' }}>
              Open this link in your browser, log in and click Authorize. The page then shows an approval code: enter it below.
            </p>
            <p
              style={{
                fontFamily: 'var(--font-mono, monospace)',
                fontSize: '0.75rem',
                wordBreak: 'break-all',
                userSelect: 'all',
                marginBottom: '12px',
              }}
            >
              {authorizeUrl}
            </p>
            <div className="form-group" style={{ marginBottom: '12px' }}>
              <label htmlFor="approvalCode">Approval code</label>
              <input
                id="approvalCode"
                type="text"
                value={approvalCode}
                onChange={(e) => setApprovalCode(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                required
                style={{ width: '100%', fontFamily: 'var(--font-mono, monospace)' }}
              />
            </div>
            <button
              type="submit"
              className="play-button"
              style={{ width: '100%', justifyContent: 'center' }}
              disabled={codePending || !approvalCode.trim()}
            >
              {codePending ? 'Finishing login...' : 'Finish login'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export default AuthOverlay;

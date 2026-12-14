import { Button } from '@/ui/actions/button';
import { toast } from '@/ui/overlays/toast';
import React from 'react';
import { useTranslation } from 'react-i18next';

import { client, useStore } from 'App/mstore';
import { sessions, withSiteId } from 'App/routes';
import { useLocation, useNavigate } from 'App/routing';

import AuthScreen from '../Auth/AuthScreen';

// First MCP app version that sends the approval code. A link from an older
// app (or with no app_version at all) can be approved but never collected,
// so it is refused here with a prompt to update. This only picks the message:
// the API requires the code whatever the link says.
const MIN_APP_VERSION = [1, 2, 0];

export function isSupportedAppVersion(version: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!match) return false;
  for (let i = 0; i < MIN_APP_VERSION.length; i++) {
    const part = Number(match[i + 1]);
    if (part !== MIN_APP_VERSION[i]) return part > MIN_APP_VERSION[i];
  }
  return true;
}

function McpAuthorize() {
  const { t } = useTranslation();
  const { userStore, loginStore, projectsStore } = useStore();
  const accountName = userStore.account.name;
  const location = useLocation();
  const navigate = useNavigate();
  const [authorized, setAuthorized] = React.useState(false);
  // shown only here, to the person who approved: their MCP app needs it to
  // collect the token, so a link written by someone else is not enough
  const [approvalCode, setApprovalCode] = React.useState('');

  const searchParams = new URLSearchParams(location.search);
  const state = searchParams.get('state');
  const clientId = searchParams.get('client_id');
  const appOutdated = !isSupportedAppVersion(searchParams.get('app_version'));

  const openRoot = () => {
    navigate(withSiteId(sessions(), projectsStore.activeSiteId));
  };
  const handleAuthorize = async () => {
    try {
      const response = await client.post('/v1/mcp/authorize', {
        state,
        clientId,
      });
      const data = await response.json();
      if (data?.data?.success && data.data.code) {
        setApprovalCode(data.data.code);
        setAuthorized(true);
      } else if (data?.errors?.length) {
        toast.error(data.errors[0]);
      }
    } catch (e: any) {
      toast.error(e.message || 'Something went wrong');
    }
  };

  const handleLogout = () => {
    loginStore.invalidateSpotJWT();
    window.postMessage({ type: 'orspot:invalidate' }, '*');
    void userStore.logout();
  };

  return (
    <AuthScreen other={null} step={authorized ? 'done' : 'ask'}>
      <div className="m-auth__form">
        <header className="m-auth__head">
          <h1 className="m-auth__title" id="m-auth-title">
            {authorized ? t('Connected') : t('Connect the MCP app')}
          </h1>
          <p className="m-auth__lede">
            {authorized
              ? t(
                  'Approved. Enter this code in your MCP app to finish signing in.',
                )
              : t(
                  'Openreplay MCP Application would like to connect to your account',
                )}
          </p>
        </header>
        <div className="m-auth__fields">
          {authorized ? (
            <>
              <p className="text-xs text-content-muted">{t('Approval code')}</p>
              <p
                className="m-mono select-all text-lg font-medium text-content-primary"
                data-testid="mcp-approval-code"
              >
                {approvalCode}
              </p>
              <p className="text-xs text-content-muted">
                {t(
                  'Only enter this code in the MCP app where you started this login. Never send it to anyone.',
                )}
              </p>
            </>
          ) : (
            <>
              <p className="text-sm font-medium text-content-primary">
                {accountName}
              </p>
              {/* say who is asking: the request comes from a link, so the
                  person approving should see the client it names */}
              <p className="text-xs text-content-muted">
                {t('Requesting client')}:{' '}
                <span className="m-mono text-content-primary">
                  {clientId || t('unknown')}
                </span>
              </p>
            </>
          )}
          {!authorized && appOutdated ? (
            <p className="text-sm text-content-primary" data-testid="mcp-app-outdated">
              {t(
                'Your MCP app is out of date and cannot finish this login. Update it, then start the login again.',
              )}
            </p>
          ) : null}
          <div className="flex flex-col gap-2">
            {authorized ? null : (
              <>
                <Button
                  variant="primary"
                  size="md"
                  className="w-full"
                  onClick={handleAuthorize}
                  // a link without a client and state has nothing to authorize
                  disabled={!clientId || !state || appOutdated}
                >
                  {t('Authorize')}
                </Button>
                <Button size="md" className="w-full" onClick={handleLogout}>
                  {t('Log out')}
                </Button>
              </>
            )}
            <Button variant="subtle" className="w-full" onClick={openRoot}>
              {t('Back to OpenReplay')}
            </Button>
          </div>
        </div>
      </div>
    </AuthScreen>
  );
}

export default McpAuthorize;

import Logo from '@/layout/Logo';
import { Button, Card } from 'antd';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-toastify';

import { client, useStore } from 'App/mstore';
import { sessions, withSiteId } from 'App/routes';
import { useLocation, useNavigate } from 'App/routing';

// First MCP app version that sends the approval code. A link from an older
// app (or with no app_version at all) is still accepted, but that app collects
// the token without the code, so the page asks for the app to be updated.
// This only picks the message: the API decides whether a code is required.
const MIN_APP_VERSION = [1, 0, 4];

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
  const updateWarning = appOutdated ? (
    <div
      className="text-center text-sm color-red"
      data-testid="mcp-app-outdated"
    >
      {t(
        'Your MCP app is out of date and uses a less secure login. Please update it.',
      )}
    </div>
  ) : null;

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

  if (!userStore.isEnterprise) {
    return (
      <div className="flex items-center justify-center bg-gray-lightest fixed top-0 bottom-0 left-0 right-0">
        <Card style={{ width: 400 }}>
          <div className="flex flex-col items-center gap-4">
            <Logo siteId={projectsStore.activeSiteId} />
            <div className="text-center">
              <div>
                {t(
                  'This page is only available for Enterprise Edition of Open Replay',
                )}
              </div>
            </div>
            <div className="link mt-2" onClick={openRoot}>
              {t('Back to Openreplay')}
            </div>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-center bg-gray-lightest fixed top-0 bottom-0 left-0 right-0">
      <Card style={{ width: 400 }}>
        <div className="flex flex-col items-center gap-4">
          <Logo siteId={projectsStore.activeSiteId} />
          {authorized ? (
            <div className="flex flex-col items-center gap-4">
              {appOutdated ? (
                // an outdated app collects the token by itself and has
                // nowhere to enter a code, so none is shown
                <>
                  <div className="text-center">
                    {t(
                      'Authorization successful. You can close this page now.',
                    )}
                  </div>
                  {updateWarning}
                </>
              ) : (
                <>
                  <div className="text-center">
                    {t(
                      'Approved. Enter this code in your MCP app to finish signing in.',
                    )}
                  </div>
                  <div
                    className="font-mono select-all text-lg font-semibold"
                    data-testid="mcp-approval-code"
                  >
                    {approvalCode}
                  </div>
                  <div className="text-center text-sm color-gray-medium">
                    {t(
                      'Only enter this code in the MCP app where you started this login. Never send it to anyone.',
                    )}
                  </div>
                </>
              )}
              <div className="link" onClick={openRoot}>
                {t('Back to Openreplay')}
              </div>
            </div>
          ) : (
            <>
              <div className="text-center">
                <div>
                  {t(
                    'Openreplay MCP Application would like to connect to your account',
                  )}
                </div>
                <div className="font-semibold mt-1">{accountName}</div>
                {/* say who is asking: the request comes from a link, so the
                    person approving should see the client it names */}
                <div className="text-sm color-gray-medium mt-1">
                  {t('Requesting client')}:{' '}
                  <span className="font-mono">{clientId || t('unknown')}</span>
                </div>
              </div>
              {updateWarning}
              <div className="flex flex-col items-center gap-2 w-full mt-2">
                <Button
                  type="primary"
                  block
                  onClick={handleAuthorize}
                  // a link without a client and state has nothing to authorize
                  disabled={!clientId || !state}
                >
                  {t('Authorize')}
                </Button>
                <Button block onClick={handleLogout}>
                  {t('Logout')}
                </Button>
                <div className="link mt-2" onClick={openRoot}>
                  {t('Back to Openreplay')}
                </div>
              </div>
            </>
          )}
        </div>
      </Card>
    </div>
  );
}

export default McpAuthorize;

import { Loader } from '@/ui/feedback/Loader';
import { observer } from 'mobx-react-lite';
import React, { Suspense, lazy, useEffect } from 'react';

import { useStore } from 'App/mstore';
import * as routes from 'App/routes';
import { Navigate, Route, StableRoutes } from 'App/routing';
import { hasSignInCode } from 'App/utils/split-utils';

const LOGIN_PATH = routes.login();
const SIGNUP_PATH = routes.signup();
const FORGOT_PASSWORD = routes.forgotPassword();
const SPOT_PATH = routes.spot();

// These were the only eager imports here, so their whole component trees rode
// in the entry chunk next to the lazy routes they sit beside.
const Signup = lazy(() => import('Components/Signup/Signup'));
const Login = lazy(() => import('Components/Login/Login'));
const ForgotPassword = lazy(
  () => import('Components/ForgotPassword/ForgotPassword'),
);
const Spot = lazy(() => import('Components/Spots/SpotPlayer/SpotPlayer'));
const SignInCode = lazy(() => import('Components/Auth/SignInCode'));

function PublicRoutes() {
  const { userStore, loginStore } = useStore();
  const { authDetails } = userStore.authStore;
  const [loading, setLoading] = React.useState(true);

  useEffect(() => {
    if (hasSignInCode) void import('Components/Auth/SignInCode');
    if (authDetails && !authDetails.tenants) {
      userStore.authStore.fetchTenants().then(() => setLoading(false));
    } else {
      setLoading(false);
    }
  }, []);

  return (
    <Loader loading={loading} className="flex-1">
      <Suspense fallback={<Loader loading className="flex-1" />}>
        <StableRoutes>
          <Route path={SPOT_PATH} element={<Spot />} />
          <Route path={FORGOT_PASSWORD} element={<ForgotPassword />} />
          {/* the code step sits here, not in Login: the saas repo overlays Login */}
          <Route
            path={LOGIN_PATH}
            element={
              hasSignInCode && loginStore.challenge ? <SignInCode /> : <Login />
            }
          />
          <Route path={SIGNUP_PATH} element={<Signup />} />
          <Route path="*" element={<Navigate to={LOGIN_PATH} replace />} />
        </StableRoutes>
      </Suspense>
    </Loader>
  );
}

export default observer(PublicRoutes);

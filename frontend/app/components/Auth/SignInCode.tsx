import { Button } from '@/ui/actions/button';
import { Notice } from '@/ui/feedback/Notice';
import { Field } from '@/ui/inputs/Field';
import { Input } from '@/ui/inputs/input';
import { observer } from 'mobx-react-lite';
import React, { type FormEvent, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useStore } from 'App/mstore';
import type { CodeError, CodeRestart } from 'App/mstore/loginStore';
import AuthScreen from 'Components/Auth/AuthScreen';

const CODE_LENGTH = 6;

/** The second step of a password sign-in: the code sent by email. */
function SignInCode() {
  const { t } = useTranslation();
  const { loginStore, userStore } = useStore();
  const { challenge, codeError } = loginStore;
  const [code, setCode] = useState('');
  const [now, setNow] = useState(Date.now);
  const [resending, setResending] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const busy = loginStore.loading;

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    ref.current?.focus();
  }, [challenge?.sentAt]);

  useEffect(() => {
    if (!codeError) return;
    ref.current?.focus();
    ref.current?.select();
  }, [codeError]);

  if (!challenge) return null;

  const restart = ({ restart: message }: CodeRestart) => {
    userStore.syntheticLoginError([message]);
    loginStore.clearChallenge();
  };

  const verify = (value: string) => {
    void loginStore.verifyCode(value).then((r) => {
      if (!r) return;
      if ('restart' in r) return restart(r);
      userStore.syntheticLogin(r.login);
      userStore.updateJwt({ jwt: r.login.jwt, spotJwt: r.login.spotJwt });
    });
  };

  const type = (raw: string) => {
    const next = raw.replace(/\D/g, '').slice(0, CODE_LENGTH);
    setCode(next);
    if (next.length === CODE_LENGTH && next !== code) verify(next);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (code.length === CODE_LENGTH) verify(code);
  };

  const resend = () => {
    setCode('');
    setResending(true);
    void loginStore.resendCode().then((r) => {
      setResending(false);
      if (r) restart(r);
    });
  };

  const errorText = (e: CodeError) =>
    e.kind === 'expired'
      ? t('That code has expired. Send a new one.')
      : e.kind === 'wrong'
        ? t('That code is not right. Check the email and try again.')
        : e.message;

  const left = Math.min(
    challenge.resendAfter,
    Math.max(
      0,
      Math.ceil((challenge.sentAt + challenge.resendAfter * 1000 - now) / 1000),
    ),
  );
  const wait = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  const resent = challenge.sends > 1 && !codeError;

  return (
    <AuthScreen other="back" step="code" onBack={loginStore.clearChallenge}>
      <form className="m-auth__form" onSubmit={submit} noValidate>
        <header className="m-auth__head">
          <h1 className="m-auth__title" id="m-auth-title">
            {t('Check your email')}
          </h1>
          <p className="m-auth__lede">
            {t('We sent a 6-digit code to')} <strong>{challenge.email}</strong>.
          </p>
        </header>
        <div className="m-auth__fields">
          <Field label={t('Code')} htmlFor="auth-code">
            <Input
              ref={ref}
              id="auth-code"
              className="m-auth__code"
              size="md"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="one-time-code"
              autoFocus
              maxLength={CODE_LENGTH}
              placeholder={'0'.repeat(CODE_LENGTH)}
              value={code}
              readOnly={busy}
              aria-busy={busy || undefined}
              aria-invalid={codeError ? true : undefined}
              onChange={(e) => type(e.target.value)}
            />
          </Field>
          {codeError ? (
            <Notice kind="danger">{errorText(codeError)}</Notice>
          ) : null}
          {resent ? (
            <p className="m-auth__aside m-auth__code-sent" role="status">
              {t('A new code is on its way. The earlier one no longer works.')}
            </p>
          ) : null}
          <Button
            type="submit"
            variant="primary"
            size="md"
            className="m-auth__submit"
            loading={busy && !resending}
            disabled={code.length !== CODE_LENGTH}
          >
            {busy && !resending ? t('Checking…') : t('Continue')}
          </Button>
        </div>
        <div className="m-auth__sso m-auth__code-foot">
          {left > 0 ? (
            <span className="m-auth__code-wait">
              {t('New code available in {{wait}}', { wait })}
            </span>
          ) : (
            <Button
              type="button"
              variant="subtle"
              loading={resending}
              disabled={busy}
              onClick={resend}
            >
              {t('Send a new code')}
            </Button>
          )}
        </div>
      </form>
    </AuthScreen>
  );
}

export default observer(SignInCode);

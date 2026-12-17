import { loginService } from '@/services';
import { toast } from '@/ui/overlays/toast';
import { makeAutoObservable, runInAction } from 'mobx';

import { handleSpotJWT, isTokenExpired } from 'App/utils';
import { hasSignInCode } from 'App/utils/split-utils';

const spotTokenKey = '___$or_spotToken$___';

/** `/login` answers this when the password needs a code by email. */
interface CodeChallengeResponse {
  verificationRequired: true;
  challengeId: string;
  expiresIn?: number;
  resendAfter?: number;
}

export interface CodeChallenge {
  id: string;
  email: string;
  sentAt: number;
  /** seconds the code lives */
  expiresIn: number;
  /** seconds before a new code can be asked for */
  resendAfter: number;
  /** codes sent since the password was accepted */
  sends: number;
}

export type CodeError =
  { kind: 'wrong' } | { kind: 'expired' } | { kind: 'other'; message: string };

/** Ends the code step: the message goes back to the sign-in form. */
export type CodeRestart = { restart: string };

const isCodeChallenge = (data: any): data is CodeChallengeResponse =>
  hasSignInCode && data?.verificationRequired === true && !!data.challengeId;

const BAD_CODE = 'Invalid or expired code.';

class LoginStore {
  email = '';

  password = '';

  captchaResponse?: string;

  spotJWT?: string;

  loading = false;

  challenge: CodeChallenge | null = null;

  codeError: CodeError | null = null;

  constructor() {
    makeAutoObservable(this);
    const token = localStorage.getItem(spotTokenKey);
    if (token && !isTokenExpired(token)) {
      this.spotJWT = token;
    }
  }

  setEmail = (email: string) => {
    this.email = email;
  };

  setPassword = (password: string) => {
    this.password = password;
  };

  setCaptchaResponse = (captchaResponse: string) => {
    this.captchaResponse = captchaResponse;
  };

  setSpotJWT = (spotJWT: string) => {
    this.spotJWT = spotJWT;
    localStorage.setItem(spotTokenKey, spotJWT);
    handleSpotJWT(spotJWT);
  };

  spotJwtPending = false;

  setSpotJwtPending = (pending: boolean) => {
    this.spotJwtPending = pending;
  };

  /** Resolves empty when the password was right but a code went by email. */
  generateJWT = async () => {
    if (this.spotJwtPending) {
      return;
    }
    this.setSpotJwtPending(true);
    this.loading = true;
    try {
      const resp = await loginService.login({
        email: this.email,
        password: this.password,
        captchaResponse: this.captchaResponse,
      });

      if (isCodeChallenge(resp.data)) {
        this.startChallenge(resp.data);
        return;
      }
      this.setSpotJWT(resp.spotJwt);
      return resp;
    } catch (e: any) {
      toast.error(e.message || 'An unexpected error occurred.');
      throw e;
    } finally {
      this.setSpotJwtPending(false);
      this.loading = false;
    }
  };

  startChallenge = (data: CodeChallengeResponse) => {
    this.challenge = {
      id: data.challengeId,
      email: this.email,
      sentAt: Date.now(),
      expiresIn: data.expiresIn ?? 600,
      resendAfter: data.resendAfter ?? 60,
      sends: 1,
    };
    this.codeError = null;
    this.password = '';
  };

  clearChallenge = () => {
    this.challenge = null;
    this.codeError = null;
  };

  /** A 401 other than a bad code, or any "sign in again", ends the attempt. */
  private failCode = (e: any): CodeRestart | undefined => {
    const message: string = e?.message || 'An unexpected error occurred.';
    const status = e?.cause?.status;
    if (message === BAD_CODE && this.challenge) {
      const expiresAt = this.challenge.sentAt + this.challenge.expiresIn * 1000;
      this.codeError = { kind: Date.now() > expiresAt ? 'expired' : 'wrong' };
      return;
    }
    if (status === 401 || /sign in again/i.test(message)) {
      return { restart: message };
    }
    this.codeError = { kind: 'other', message };
  };

  /** Resolves with the usual login response; a refusal lands in `codeError`.
      Nothing comes back once "Back to sign in" has ended the attempt. */
  verifyCode = async (
    code: string,
  ): Promise<{ login: any } | CodeRestart | undefined> => {
    const id = this.challenge?.id;
    if (!id || this.loading) return;
    this.loading = true;
    this.codeError = null;
    try {
      const resp = await loginService.verifyCode({ challengeId: id, code });
      return runInAction(() => {
        this.loading = false;
        if (this.challenge?.id !== id) return;
        if (resp.spotJwt) this.setSpotJWT(resp.spotJwt);
        this.clearChallenge();
        return { login: resp };
      });
    } catch (e: any) {
      return runInAction(() => {
        this.loading = false;
        return this.challenge?.id === id ? this.failCode(e) : undefined;
      });
    }
  };

  resendCode = async (): Promise<CodeRestart | undefined> => {
    const id = this.challenge?.id;
    if (!id || this.loading) return;
    this.loading = true;
    this.codeError = null;
    try {
      const { data } = await loginService.resendCode(id);
      runInAction(() => {
        this.loading = false;
        if (!this.challenge || this.challenge.id !== id) return;
        this.challenge = {
          ...this.challenge,
          sentAt: Date.now(),
          expiresIn: data?.expiresIn ?? this.challenge.expiresIn,
          resendAfter: data?.resendAfter ?? this.challenge.resendAfter,
          sends: this.challenge.sends + 1,
        };
      });
    } catch (e: any) {
      return runInAction(() => {
        this.loading = false;
        return this.challenge?.id === id ? this.failCode(e) : undefined;
      });
    }
  };

  invalidateSpotJWT = () => {
    this.spotJWT = undefined;
    localStorage.removeItem(spotTokenKey);
  };
}

export default LoginStore;

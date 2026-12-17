import BaseService from './BaseService';

export default class LoginService extends BaseService {
  public async login({
    email,
    password,
    captchaResponse,
  }: {
    email: string;
    password: string;
    captchaResponse?: string;
  }) {
    const response = await this.client.post('/login', {
      email: email.trim(),
      password,
      'g-recaptcha-response': captchaResponse,
    });

    const responseData = await response.json();

    // if (responseData.errors) {
    //   throw new Error(responseData.errors[0] || 'An unexpected error occurred.');
    // }

    return responseData || {};
  }

  public async verifyCode({
    challengeId,
    code,
  }: {
    challengeId: string;
    code: string;
  }) {
    const response = await this.client.post('/login/verify', {
      challengeId,
      code,
    });
    const responseData = await response.json();
    if (responseData?.errors?.length) throw new Error(responseData.errors[0]);
    return responseData || {};
  }

  public async resendCode(challengeId: string) {
    const response = await this.client.post('/login/resend', { challengeId });
    const responseData = await response.json();
    if (responseData?.errors?.length) throw new Error(responseData.errors[0]);
    return responseData || {};
  }
}

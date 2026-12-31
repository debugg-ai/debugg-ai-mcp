/**
 * Hosted transport: ask the backend who a bearer token belongs to before any
 * MCP request is dispatched. Nothing is cached, so a revoked token stops at once.
 */

import { AxiosTransport } from './axiosTransport.js';
import { config } from '../config/index.js';

export type TokenVerdict = 'valid' | 'invalid' | 'unavailable';
export type TokenVerifier = (token: string) => Promise<TokenVerdict>;

/** Only a 2xx JSON answer is valid; anything that is not a clear rejection is 'unavailable'. */
export const verifyHostedToken: TokenVerifier = async (token) => {
  try {
    const transport = new AxiosTransport({ baseUrl: config.api.baseUrl, apiKey: token, tokenType: config.api.tokenType });
    const res = await transport.axios.get('api/v1/users/me/', { timeout: 10_000, maxRedirects: 0, validateStatus: () => true });
    if (res.status === 401 || res.status === 403) return 'invalid';
    return res.status >= 200 && res.status < 300 && typeof res.data === 'object' && res.data !== null ? 'valid' : 'unavailable';
  } catch {
    return 'unavailable';
  }
};

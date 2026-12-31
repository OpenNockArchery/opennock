import {ApiFailure,ApiTransportFailure} from './api';

/** Availability failures can open an existing, password-protected device vault.
 * Rejected credentials, identity checks and cancellation are never reclassified
 * as loss of connectivity, and this grants no new server session. */
export function canUsePreparedScoring(error:unknown):boolean {
 return error instanceof ApiTransportFailure&&error.kind!=='cancelled'
  ||error instanceof ApiFailure&&(error.status===429||error.status>=500&&error.status<=599);
}

/** Without a connection only the password that last opened this device works. */
export const savedWorkPassword='That password doesn’t open the work saved on this device. If your password was reset, use your old one here, or connect to the internet and sign in with the new one.';

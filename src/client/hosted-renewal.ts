import {ApiFailure} from './api';

/** Delivery pauses after the workspace explicitly rejects its session. The
 * application API supplies a UUID request ID on JSON errors; transport and
 * non-application responses do not. This marker identifies the response shape,
 * not its reason: a 401 may mean a changed account, not an expired lease.
 * This gate never locks storage, changes an outbox, or starts navigation. */
export class HostedRenewalGate {
  required=false;
  failed(error:unknown,hosted:boolean):boolean {
    if(hosted&&error instanceof ApiFailure&&error.status===401&&typeof error.requestId==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(error.requestId))this.required=true;
    return this.required;
  }
  allows(explicitRetry=false){return !this.required||explicitRetry;}
  succeeded(){this.required=false;}
}

import {z} from 'zod';

const workspace=z.object({id:z.string().min(1).max(200),siteId:z.string().min(1).max(200),name:z.string().min(1).max(100)}).strict();
export const workspaceAuthSchema=z.discriminatedUnion('mode',[
 z.object({version:z.literal(1),mode:z.literal('local')}).strict(),
 z.object({version:z.literal(1),mode:z.literal('hosted'),workspace,
  signInPath:z.literal('/api/hosted/sign-in'),accountSecurityPath:z.literal('/api/hosted/account'),directoryPath:z.literal('/api/hosted/workspaces'),
  deviceIdentity:z.object({userId:z.string().min(1).max(200),loginIdentifier:z.string().min(1).max(254)}).strict().optional(),
 }).strict(),
]);
/** Public navigation/device context, never an authentication credential. Keep
 * the verified descriptor in the encrypted bootstrap for offline reopening. */
export type WorkspaceAuthContext=z.infer<typeof workspaceAuthSchema>;
export interface WorkspaceDestination {id:string;siteId:string;name:string;origin:string}

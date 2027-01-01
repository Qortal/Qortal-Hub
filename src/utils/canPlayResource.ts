import type { ResourceStatus } from '../types/resources';

/**
 * Whether the node can serve this video now: it has all of it, or it says
 * that it has enough to play while the rest is still downloading. A node that
 * can't do the latter leaves `streamable` out.
 *
 * Only for players. Saving a file needs all of it: wait for READY there.
 */
export const canPlayResource = (
  status: Partial<ResourceStatus> | null | undefined
) => status?.status === 'READY' || status?.streamable === true;

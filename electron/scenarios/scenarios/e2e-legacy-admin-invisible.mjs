/**
 * The same as e2e-admin-invisible, with a member's and an admin's Hub on an
 * older build (QCHAT_LEGACY_BUILD, e.g. 3.0.3) linked to Alice: they get no
 * admins-only event, no wire or file that names one, and still take the
 * members' events. Without QCHAT_LEGACY_BUILD it is skipped.
 */

import { runAdminInvisible } from './admin-invisible-support.mjs';

export default {
  name: 'e2e-legacy-admin-invisible',
  delivery: 'resource',
  needsLegacyBuild: true,
  timeoutMs: 300_000,

  async run(ctx) {
    await runAdminInvisible(ctx, { group: 7262, legacyBuild: ctx.legacyBuild });
  },
};

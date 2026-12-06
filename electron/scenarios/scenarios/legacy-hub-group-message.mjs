/**
 * A group message between this checkout's Hub and an older Hub, both ways.
 *
 * Alice runs this checkout's build; Bob runs the older build
 * `QCHAT_LEGACY_BUILD` names (for example Hub 3.0.3's compiled `electron/src`).
 * Without that variable the scenario is skipped.
 *
 * What it proves: the two builds still agree on the signed event, the notice
 * and the resource handshake well enough to store each other's messages.
 */

import { ReticulumChatManager } from '../manager.mjs';
import { runGroupMessageBothWays } from './both-ways-support.mjs';

export default {
  name: 'legacy-hub-group-message',
  delivery: 'resource',
  needsLegacyBuild: true,
  timeoutMs: 60_000,

  async run(ctx) {
    await runGroupMessageBothWays(ctx, {
      bobBuild: ctx.legacyBuild,
      checkManagers: ({ aliceManager, bobManager, bob }) =>
        ctx.check('bob runs the older build, alice this one', () => {
          if (aliceManager.scenarioBuild.dir === ctx.legacyBuild.dir) {
            throw new Error(
              `QCHAT_LEGACY_BUILD names this checkout's own build (${ctx.legacyBuild.dir})`
            );
          }
          // The class each manager was made from, not only the build it was
          // given: two builds are two module graphs, so their classes differ.
          const legacyClass = ctx.legacyBuild.ReticulumChatManager;
          if (
            Object.getPrototypeOf(bobManager) !== legacyClass.prototype ||
            bobManager instanceof ReticulumChatManager
          ) {
            throw new Error('bob was not made from QCHAT_LEGACY_BUILD');
          }
          if (
            Object.getPrototypeOf(aliceManager) !==
              ReticulumChatManager.prototype ||
            aliceManager instanceof legacyClass
          ) {
            throw new Error("alice was not made from this checkout's build");
          }
          if (bob.scenarioBuild !== ctx.legacyBuild) {
            throw new Error("bob doesn't sign with the older build's code");
          }
          return ctx.legacyBuild.dir;
        }),
    });
  },
};

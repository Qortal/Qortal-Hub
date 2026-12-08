import { afterAll, describe, expect, it } from 'vitest';
import i18n from '../../i18n/i18n';

// The Explorer's counted sentences say their number in every form of every
// language: a language's "one" form can cover 21 or 101 too (Russian), so
// the case of exactly one has a sentence of its own. And each language has
// its own form for each number: without it, i18next shows the English one.

const LANGUAGES = [
  'ar',
  'de',
  'en',
  'es',
  'et',
  'fi',
  'fr',
  'it',
  'ja',
  'pt',
  'ru',
  'zh',
];
const COUNTS = [2, 3, 5, 11, 21, 22, 25, 101, 111, 500];

/** Plural keys and the option that holds the number shown. */
const COUNTED: Array<[string, string]> = [
  ['explorer:activity.all', 'shown'],
  ['explorer:activity.counts', 'shown'],
  ['explorer:activity.counts_kinds', 'shown'],
  ['explorer:activity.mark.level_away_many', 'shown'],
  ['explorer:activity.mark.level_in_many', 'shown'],
  ['explorer:activity.mark.registered_many', 'shown'],
  ['explorer:activity.mark.registered_many_more', 'shown'],
  ['explorer:activity.newest', 'shown'],
  ['explorer:activity.newest_since', 'shown'],
  ['explorer:activity.period_count', 'shown'],
  ['explorer:activity.period_title', 'shown'],
  ['explorer:activity.read_older', 'shown'],
  ['explorer:activity.reading', 'shown'],
  ['explorer:activity.show_all', 'shown'],
  ['explorer:activity.show_all_marks', 'shown'],
  ['explorer:compare.common.left_ats', 'shown'],
  ['explorer:compare.common.left_busy', 'shown'],
  ['explorer:compare.common.payments', 'shown'],
  ['explorer:compare.common.sponsor_count', 'shown'],
  ['explorer:compare.common.sponsor_count_more', 'shown'],
  ['explorer:compare.portal.trades', 'shown'],
  ['explorer:compare.portal.when_some_unknown', 'shown'],
  ['explorer:compare.say.portal_sold', 'trades'],
  ['explorer:compare.say.side_primary_more', 'others'],
  ['explorer:compare.say.side_primary_more_plus', 'others'],
  ['explorer:compare.side.accounts', 'shown'],
  ['explorer:compare.side.accounts_more', 'shown'],
  ['explorer:compare.side.blocks', 'shown'],
  ['explorer:compare.side.no_primary', 'shown'],
  ['explorer:compare.side.no_primary_more', 'shown'],
  ['explorer:compare.timeline.blocks_later', 'blocks'],
  ['explorer:connections.coverage.minting_all', 'shown'],
  ['explorer:connections.coverage.minting_newest', 'shown'],
  ['explorer:connections.coverage.names_all', 'shown'],
  ['explorer:connections.coverage.names_newest', 'shown'],
  ['explorer:connections.coverage.payments_all', 'shown'],
  ['explorer:connections.coverage.payments_newest', 'shown'],
  ['explorer:connections.coverage.trades_all', 'shown'],
  ['explorer:connections.coverage.trades_fills_cut', 'shown'],
  ['explorer:connections.coverage.trades_newest', 'shown'],
  ['explorer:connections.evidence.orders', 'shown'],
  ['explorer:connections.evidence.payments', 'shown'],
  ['explorer:connections.evidence.transactions', 'shown'],
  ['explorer:connections.payments.other_way_received', 'shown'],
  ['explorer:connections.payments.other_way_sent', 'shown'],
  ['explorer:connections.payments.show_more', 'shown'],
  ['explorer:connections.say.exchange.received', 'payments'],
  ['explorer:connections.say.exchange.received_maybe', 'payments'],
  ['explorer:connections.say.exchange.received_more', 'payments'],
  ['explorer:connections.say.exchange.sent', 'payments'],
  ['explorer:connections.say.exchange.sent_maybe', 'payments'],
  ['explorer:connections.say.exchange.sent_more', 'payments'],
  ['explorer:connections.say.paid', 'payments'],
  ['explorer:connections.say.received', 'payments'],
  ['explorer:connections.say.siblings', 'others'],
  ['explorer:connections.say.siblings_more', 'others'],
  ['explorer:connections.say.sponsees', 'accounts'],
  ['explorer:connections.say.sponsees_more', 'accounts'],
  ['explorer:connections.say.sponsor.for_blocks', 'blocks'],
  ['explorer:connections.say.trade.many', 'trades'],
  ['explorer:connections.search.found', 'shown'],
  ['explorer:connections.search.names_capped', 'shown'],
  ['explorer:connections.show_all', 'shown'],
  ['explorer:connections.trades_left_out', 'shown'],
  ['explorer:direct_links.all', 'shown'],
  ['explorer:direct_links.all_more', 'shown'],
  ['explorer:facts.blocks_to_level', 'blocks'],
  ['explorer:facts.days_to_level', 'count'],
  ['explorer:facts.flows_all', 'shown'],
  ['explorer:facts.history_reading', 'shown'],
  ['explorer:facts.history_waiting', 'shown'],
  ['explorer:facts.in_groups', 'groups'],
  ['explorer:facts.orders_too_many', 'shown'],
  ['explorer:facts.payments_all', 'payments'],
  ['explorer:facts.payments_newest', 'payments'],
  ['explorer:funded.ats', 'shown'],
  ['explorer:funded.check_failed', 'shown'],
  ['explorer:funded.check_more', 'shown'],
  ['explorer:funded.paid', 'shown'],
  ['explorer:funded.read_all', 'shown'],
  ['explorer:funded.read_ceiling', 'shown'],
  ['explorer:funded.read_first', 'shown'],
  ['explorer:funded.result_all', 'shown'],
  ['explorer:funded.result_some', 'shown'],
  ['explorer:groups.members', 'members'],
  ['explorer:groups.show_all', 'shown'],
  ['explorer:minting.show_all', 'count'],
  ['explorer:name_page.changes_found', 'shown'],
  ['explorer:name_page.changes_since', 'shown'],
  ['explorer:name_page.owners', 'shown'],
  ['explorer:names.coverage', 'shown'],
  ['explorer:names.coverage_without', 'shown'],
  ['explorer:names.had_note_partial', 'shown'],
  ['explorer:names.note.invisible', 'count'],
  ['explorer:names.show_all_of', 'count'],
  ['explorer:names.show_more', 'shown'],
  ['explorer:names.truncated', 'shown'],
  ['explorer:notes.name_invisible', 'count'],
  ['explorer:notes.names', 'shown'],
  ['explorer:notes.names_listed', 'shown'],
  ['explorer:notes.other_names', 'shown'],
  ['explorer:notes.other_names_listed', 'shown'],
  ['explorer:set_checks.done', 'shown'],
  ['explorer:set_checks.failed', 'shown'],
  ['explorer:set_checks.first.none', 'shown'],
  ['explorer:set_checks.first.other', 'shown'],
  ['explorer:set_checks.start', 'shown'],
  ['explorer:set_checks.went.ats', 'shown'],
  ['explorer:set_checks.went.beyond', 'shown'],
  ['explorer:sets.say.first_payer', 'total'],
  ['explorer:sets.say.went_to', 'total'],
  ['explorer:sponsees.minting_now', 'shown'],
  ['explorer:sponsees.row.removed', 'blocks'],
  ['explorer:sponsees.row.shares', 'shown'],
  ['explorer:sponsees.row.shares_read', 'shown'],
  ['explorer:sponsees.summary', 'shown'],
  ['explorer:sponsees.summary_more', 'shown'],
  ['explorer:summary.owns_names', 'shown'],
  ['explorer:summary.owns_names_more', 'shown'],
  ['explorer:transactions.all', 'shown'],
  ['explorer:transactions.all_kind', 'shown'],
  ['explorer:transactions.listed_cap', 'shown'],
  ['explorer:transactions.newest', 'shown'],
  ['explorer:transactions.newest_kind', 'shown'],
  ['explorer:tx.say.multi.in', 'accounts'],
  ['explorer:tx.say.multi.none', 'accounts'],
  ['explorer:tx.say.multi.out', 'accounts'],
  ['explorer:tx.show_all', 'count'],
  // Connections as a circle, and the Account report.
  ['explorer:circle.figure_label', 'shown'],
  ['explorer:circle.figure_label_found', 'shown'],
  ['explorer:circle.found', 'shown'],
  ['explorer:circle.node.both', 'shown'],
  ['explorer:circle.node.in', 'shown'],
  ['explorer:circle.node.in_amount', 'shown'],
  ['explorer:circle.node.other', 'shown'],
  ['explorer:circle.node.out', 'shown'],
  ['explorer:circle.node.out_amount', 'shown'],
  ['explorer:circle.node.traded', 'shown'],
  ['explorer:circle.node.way_received', 'shown'],
  ['explorer:circle.node.way_received_amount', 'shown'],
  ['explorer:circle.node.way_sent', 'shown'],
  ['explorer:circle.node.way_sent_amount', 'shown'],
  ['explorer:circle.see_list_more_count', 'shown'],
  ['explorer:circle.see_list_more_qort', 'shown'],
  ['explorer:circle.side_accounts', 'shown'],
  ['explorer:circle.side_found', 'shown'],
  ['explorer:circle.side_more', 'shown'],
  ['explorer:report.history_reading', 'shown'],
  ['explorer:report.history_waiting', 'shown'],
  ['explorer:report.md.history.ceiling', 'shown'],
  ['explorer:report.md.history.partial', 'shown'],
  ['explorer:report.md.history.refreshing', 'shown'],
  ['explorer:report.md.history.whole', 'shown'],
  ['explorer:report.whole_read', 'shown'],
  // Transactions on Qortal.
  ['explorer:chain.blocks.latest', 'blocks'],
  ['explorer:chain.blocks.span_blocks', 'blocks'],
  ['explorer:chain.cover.all', 'shown'],
  ['explorer:chain.cover.all_block', 'shown'],
  ['explorer:chain.cover.newest', 'shown'],
  ['explorer:chain.cover.newest_block', 'shown'],
  ['explorer:chain.cover.oldest', 'shown'],
  ['explorer:chain.cover.oldest_block', 'shown'],
  ['explorer:chain.start.none', 'blocks'],
  ['explorer:chain.wider', 'blocks'],
  // Q-Assets and trades.
  ['explorer:assets.overview.all', 'shown'],
  ['explorer:assets.search.found', 'shown'],
  ['explorer:assets.show_more', 'shown'],
  ['explorer:assets.summary.holds_count', 'shown'],
  ['explorer:assets.summary.owns_count', 'shown'],
  ['explorer:assets.summary.priced_some', 'shown'],
  ['explorer:assets.summary.sales_all', 'shown'],
  ['explorer:assets.summary.sales_failed', 'shown'],
  ['explorer:assets.summary.sales_none', 'shown'],
  ['explorer:assets.summary.sales_part', 'shown'],
  ['explorer:assets.summary.split_others', 'shown'],
  ['explorer:assets.truncated', 'shown'],
  ['explorer:assets.window.rank', 'shown'],
  ['explorer:assets.window.rank_biggest', 'shown'],
  ['explorer:assets.window.rank_none_biggest', 'shown'],
  ['explorer:trades.chart.side', 'shown'],
  ['explorer:trades.chart.untimed', 'shown'],
  ['explorer:trades.chart.side_coin', 'shown'],
  ['explorer:trades.chart.side_coins', 'shown'],
  ['explorer:trades.highlights.over_purchases', 'shown'],
  ['explorer:trades.highlights.over_sales', 'shown'],
  ['explorer:trades.highlights.partners_top', 'shown'],
  ['explorer:trades.lists.self_left_out', 'shown'],
  ['explorer:trades.lists.show_more', 'shown'],
  ['explorer:trades.offers.coin_line', 'shown'],
  ['explorer:trades.offers.count_completed', 'shown'],
  ['explorer:trades.offers.count_ended', 'shown'],
  ['explorer:trades.offers.count_open', 'shown'],
  ['explorer:trades.offers.count_unknown', 'shown'],
  ['explorer:trades.offers.total', 'shown'],
  ['explorer:trades.offers.total_newest', 'shown'],
  ['explorer:trades.offers.unknown_note', 'shown'],
  ['explorer:trades.summary.partners', 'shown'],
  ['explorer:trades.summary.trades', 'shown'],
  ['explorer:tx.fills.more', 'shown'],
  ['explorer:tx.fills.partly', 'shown'],
  ['explorer:tx.fills.title', 'shown'],
];

const original = i18n.language;
afterAll(() => i18n.changeLanguage(original));

describe('explorer plurals', () => {
  it.each(LANGUAGES)(
    "%s: every counted sentence shows its number, in the language's own form",
    async (language) => {
      await i18n.changeLanguage(language);
      const forms = new Intl.PluralRules(language);
      for (const [key, shown] of COUNTED) {
        const [ns, path] = key.split(':');
        for (const count of COUNTS) {
          const own = `${path}_${forms.select(count)}`;
          expect(
            i18n.getResource(language, ns, own),
            `${language} ${ns}:${own}`
          ).toEqual(expect.any(String));
          // `count` picks the form; a separate option, when there is one, is what shows.
          const marker = shown === 'count' ? String(count) : `#${count}#`;
          const text = i18n.t(key, {
            count,
            ...(shown === 'count' ? {} : { [shown]: marker }),
            level: 8,
            name: 'Publisher',
          });
          expect(text, `${language} ${key} ${count}`).toContain(marker);
        }
      }
    }
  );
});

describe('the limit of what Funded reads', () => {
  it.each(LANGUAGES)(
    '%s: every form of its sentence says the number it is given, never one of its own',
    async (language) => {
      await i18n.changeLanguage(language);
      const funded = i18n.getResourceBundle(language, 'explorer').funded;
      const forms = Object.keys(funded).filter((key) =>
        key.startsWith('read_ceiling_')
      );
      expect(forms.length, language).toBeGreaterThan(1);
      for (const form of forms) {
        expect(funded[form], `${language} ${form}`).toContain('{{max}}');
        expect(funded[form], `${language} ${form}`).not.toMatch(/\d/);
      }
      for (const count of COUNTS) {
        const text = i18n.t('explorer:funded.read_ceiling', {
          count,
          shown: `#${count}#`,
          max: '#max#',
        });
        expect(text, `${language} ${count}`).toContain('#max#');
      }
    }
  );

  it.each(LANGUAGES)(
    '%s: so does “Where their QORT went”, which reads the same payments',
    async (language) => {
      await i18n.changeLanguage(language);
      const went = i18n.getResourceBundle(language, 'explorer').set_checks.went;
      const keys = Object.keys(went).filter(
        (key) => key === 'about' || key.startsWith('beyond_')
      );
      expect(keys.length, language).toBeGreaterThan(2);
      for (const key of keys) {
        expect(went[key], `${language} ${key}`).toContain('{{max}}');
        // No limit of its own (other numbers, as the two accounts at a
        // time in Japanese, may stay).
        expect(went[key], `${language} ${key}`).not.toMatch(
          /\d[ .,\u00a0\u202f]?\d{3}/
        );
      }
      expect(
        i18n.t('explorer:set_checks.went.about', { max: '#max#' }),
        language
      ).toContain('#max#');
      for (const count of COUNTS) {
        const text = i18n.t('explorer:set_checks.went.beyond', {
          count,
          shown: `#${count}#`,
          max: '#max#',
        });
        expect(text, `${language} ${count}`).toContain('#max#');
      }
    }
  );
});

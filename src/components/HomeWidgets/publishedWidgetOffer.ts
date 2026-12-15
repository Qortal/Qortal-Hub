import { atom, type PrimitiveAtom } from 'jotai';

/**
 * A widget just published from the publish form, which Home offers to add.
 * The form's tab closes and Home shows (AppPublish); Home then asks
 * (PublishedWidgetOffer). It is the publishing account's: another account
 * signed in meanwhile is not asked.
 */
export type PublishedWidgetOffer = {
  address: string;
  name: string;
  identifier: string | null;
  title: string;
};

// Typed as written: without strict null checks, `atom<T | null>(null)` would
// be taken for a read-only atom.
export const publishedWidgetOfferAtom = atom<PublishedWidgetOffer | null>(
  null
) as PrimitiveAtom<PublishedWidgetOffer | null>;

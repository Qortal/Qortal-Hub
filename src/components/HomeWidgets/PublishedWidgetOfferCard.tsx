import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import WidgetsRoundedIcon from '@mui/icons-material/WidgetsRounded';
import { useAtom, useAtomValue } from 'jotai';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { userInfoAtom } from '../../atoms/global';
import { QDN_CARD_DONE_MS, QdnSettingsCard } from '../Save/QdnSettingsCard';
import {
  type PublishedWidgetOffer,
  publishedWidgetOfferAtom,
} from './publishedWidgetOffer';
import { useWidgetOnHome } from './useWidgetOnHome';

/** What the card says: asked as things stood when Home showed. */
type OfferState = 'add' | 'added' | 'on_home' | 'full';

const capital = { postProcess: 'capitalizeFirstChar' };

/**
 * After a widget is published, the publish form's tab closes and Home shows
 * (AppPublish): this card then offers to add the widget to Home. A widget
 * already on Home (an update) is only said to be there, and a full Home says
 * so, with its limit.
 */
export const PublishedWidgetOfferCard = ({ active }: { active: boolean }) => {
  const { t } = useTranslation(['core', 'group']);
  const address: string | undefined = useAtomValue(userInfoAtom)?.address;
  const [offer, setOffer] = useAtom(publishedWidgetOfferAtom);
  const mine = offer && address && offer.address === address ? offer : null;
  // The widget the card is about, kept while it goes.
  const [shown, setShown] = useState<{
    widget: PublishedWidgetOffer;
    state: OfferState;
  } | null>(null);
  const [open, setOpen] = useState(false);
  const home = useWidgetOnHome(mine ?? shown?.widget ?? null);

  // Another account signed in: the offer was not for it.
  useEffect(() => {
    if (offer && offer.address !== address) setOffer(null);
  }, [address, offer, setOffer]);
  useEffect(() => {
    setOpen(false);
  }, [address]);

  // Asked once Home shows.
  useEffect(() => {
    if (!active || !mine) return;
    setShown({
      widget: mine,
      state: home.onHome ? 'on_home' : home.canAdd ? 'add' : 'full',
    });
    setOpen(true);
    setOffer(null);
  }, [active, home.canAdd, home.onHome, mine, setOffer]);

  // A card that only says something goes by itself.
  // Each card gets its whole time, also one that follows another at once.
  const state = shown?.state;
  useEffect(() => {
    if (!open || (state !== 'added' && state !== 'on_home')) return;
    const timer = window.setTimeout(() => setOpen(false), QDN_CARD_DONE_MS);
    return () => window.clearTimeout(timer);
  }, [open, state, shown]);

  if (!shown) return null;
  const title = shown.widget.title;
  const close = {
    label: t('core:action.close', capital),
    onClick: () => setOpen(false),
  };

  if (state === 'added' || state === 'on_home') {
    return (
      <QdnSettingsCard
        icon={CheckRoundedIcon}
        open={open}
        text={
          state === 'on_home'
            ? t('core:publish_widget.offer_on_home', capital)
            : undefined
        }
        title={
          state === 'added'
            ? t('core:widgets.added_to_home', { title, ...capital })
            : t('core:publish_widget.offer_title', { title, ...capital })
        }
        tone="success"
      />
    );
  }

  return (
    <QdnSettingsCard
      icon={WidgetsRoundedIcon}
      open={open}
      primary={
        state === 'add'
          ? {
              label: t('core:widgets.add_to_home', capital),
              onClick: () => {
                const change = home.add();
                setShown((current) =>
                  current && change === 'added'
                    ? { ...current, state: 'added' }
                    : current && change === 'full'
                      ? { ...current, state: 'full' }
                      : current
                );
                if (change === 'unchanged') setOpen(false);
              },
            }
          : undefined
      }
      secondary={
        state === 'add'
          ? {
              label: t('core:publish_widget.not_now', capital),
              onClick: () => setOpen(false),
            }
          : close
      }
      text={
        state === 'add'
          ? t('core:publish_widget.offer_add', capital)
          : t('group:home_widgets.limit', { max: home.limit, ...capital })
      }
      title={t('core:publish_widget.offer_title', { title, ...capital })}
    />
  );
};

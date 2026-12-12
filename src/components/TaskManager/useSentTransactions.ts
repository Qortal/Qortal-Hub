/**
 * Every transaction the node takes from Hub goes on Hub's task list
 * (`txListAtom`), so the ongoing transactions window shows it: a payment, a
 * QDN publish, a vote, whatever Hub or a Q-App sent (the send points announce
 * it: transactions/sentTransactions.ts). Hub's own windows already put the
 * ones they send there, with their own words; those come first, and the
 * announced one is added only when no record has its signature after a short
 * wait. TaskManager marks it done once it is in a block.
 */
import { useEffect, useRef } from 'react';
import type { TFunction } from 'i18next';
import { useAtomValue, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { txListAtom, userInfoAtom } from '../../atoms/global';
import { SENT_TRANSACTION_EVENT } from '../../transactions/sentTransactions';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';
import {
  CORE_TYPE_KEY,
  SENT_KIND,
  serviceOf,
  shortAddress,
  signatureOf,
  type TaskRecord,
} from './txWindowData';

/** How long Hub's own window gets to put its record of a send first. */
export const SENT_ADD_DELAY_MS = 1_500;

const cap = { postProcess: 'capitalizeFirstChar' } as const;

/** An amount in the reader's language, never as `1e-8`. */
const amountText = (value: unknown, language?: string) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? '');
  const options = { maximumFractionDigits: 8 };
  try {
    return new Intl.NumberFormat(language, options).format(number);
  } catch {
    return new Intl.NumberFormat(undefined, options).format(number);
  }
};

const textOf = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value : null;

/** What a sent transaction is, in words, from the node's answer. */
export function sentTransactionLabel(
  tx: Record<string, any>,
  t: TFunction,
  language?: string
) {
  const type = String(tx?.type ?? '');
  const recipient = textOf(tx?.recipient);
  switch (type) {
    case 'PAYMENT':
      if (recipient)
        return t('core:tx_window.sent.payment', {
          amount: amountText(tx.amount, language),
          recipient: shortAddress(recipient),
          ...cap,
        });
      break;
    case 'TRANSFER_ASSET':
      if (recipient)
        return t('core:tx_window.sent.transfer_asset', {
          amount: amountText(tx.amount, language),
          asset: String(tx.assetId ?? ''),
          recipient: shortAddress(recipient),
          ...cap,
        });
      break;
    case 'ARBITRARY': {
      const service = serviceOf(tx.service);
      const name = textOf(tx.name);
      if (service && name)
        return t('core:tx_window.sent.qdn_publish', { name, service, ...cap });
      if (service)
        return t('core:tx_window.sent.qdn_publish_service', {
          service,
          ...cap,
        });
      break;
    }
    case 'VOTE_ON_POLL':
      if (textOf(tx.pollName))
        return t('core:tx_window.sent.vote', { poll: tx.pollName, ...cap });
      break;
    case 'CREATE_POLL':
      if (textOf(tx.pollName))
        return t('core:tx_window.sent.poll', { poll: tx.pollName, ...cap });
      break;
  }
  const key = CORE_TYPE_KEY[type];
  const subject =
    textOf(tx?.name) ??
    textOf(tx?.groupName) ??
    textOf(tx?.newName) ??
    (recipient ? shortAddress(recipient) : null);
  if (!subject) return key ? t(`core:tx_window.type.${key}`, cap) : type;
  return t('core:tx_window.sent.with_subject', {
    subject,
    type: key ? t(`core:tx_window.type.${key}`) : type,
    ...cap,
  });
}

/** The task record of a sent transaction. */
export function sentTransactionRecord(
  tx: Record<string, any>,
  t: TFunction,
  language?: string
): TaskRecord {
  const label = sentTransactionLabel(tx, t, language);
  return {
    ...tx,
    type: SENT_KIND,
    txType: tx.type,
    label,
    labelDone: label,
    done: false,
  };
}

/** How many finished sends the list keeps (the newest), so Done stays short. */
export const SENT_DONE_KEPT = 20;

/** The list with only the newest finished sends kept; the rest as it was. */
export function keepRecentSent(list: TaskRecord[]) {
  let kept = 0;
  return list.filter((record) => {
    if (record?.type !== SENT_KIND || !record.done) return true;
    kept += 1;
    return kept <= SENT_DONE_KEPT;
  });
}

/**
 * Puts every announced send on the task list. Mounted once, where Hub is
 * signed in (the nav bar). A send of another account, one that doesn't say
 * whose it is, or one announced before the account changed, isn't added.
 */
export function useSentTransactions() {
  const store = useStore();
  const { t, i18n } = useTranslation(['core']);
  const tRef = useRef(t);
  tRef.current = t;
  const languageRef = useRef(i18n.language);
  languageRef.current = i18n.language;

  useEffect(() => {
    const timers = new Set<number>();
    const accountNow = () => store.get(userInfoAtom)?.address ?? null;
    const onSent = (event: Event) => {
      const tx = (event as CustomEvent).detail?.tx;
      const signature = signatureOf(tx);
      if (!signature) return;
      const account = accountNow();
      if (!account) return;
      // Only this account's own: a publish still under way when the account
      // changed is announced in the next account's session.
      if (textOf(tx.creatorAddress) !== account) return;
      const timer = window.setTimeout(() => {
        timers.delete(timer);
        if (accountNow() !== account) return;
        store.set(txListAtom, (current: TaskRecord[]) =>
          (current || []).some((record) => record?.signature === signature)
            ? current
            : keepRecentSent([
                sentTransactionRecord(tx, tRef.current, languageRef.current),
                ...(current || []),
              ])
        );
      }, SENT_ADD_DELAY_MS);
      timers.add(timer);
    };
    subscribeToEvent(SENT_TRANSACTION_EVENT, onSent);
    return () => {
      unsubscribeFromEvent(SENT_TRANSACTION_EVENT, onSent);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [store]);

  // A Hub window's own record of the same send, put later, takes its place.
  const txList = useAtomValue(txListAtom);
  useEffect(() => {
    const list = (txList || []) as TaskRecord[];
    const ownSignatures = new Set(
      list
        .filter((record) => record?.type !== SENT_KIND && record?.signature)
        .map((record) => record.signature)
    );
    if (
      list.some(
        (record) =>
          record?.type === SENT_KIND && ownSignatures.has(record.signature)
      )
    )
      store.set(txListAtom, (current: TaskRecord[]) =>
        (current || []).filter(
          (record) =>
            !(record?.type === SENT_KIND && ownSignatures.has(record.signature))
        )
      );
  }, [store, txList]);
}

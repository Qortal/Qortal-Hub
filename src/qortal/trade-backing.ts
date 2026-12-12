import { atomicAmount } from '../lib/foreign-wallet/send';
import { createEndpoint } from '../background/background';
import i18n from 'i18next';

export function tradePath(address: string) {
  if (typeof address !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(address))
    throw unsafeOffer();
  return '/crosschain/trade/' + address;
}

export function unsafeOffer(): Error {
  return new Error(i18n.t('question:message.error.unsafe_offer'));
}

// Require the node's execution-state check as well as comparing atomic amounts
// locally. A stale or legacy node that cannot attest backing fails closed.
export function checkOffer(offer: any, address: string) {
  try {
    if (
      typeof address !== 'string' ||
      !address ||
      offer.qortalAtAddress !== address ||
      offer.mode !== 'OFFERING' ||
      offer.atFinished !== false ||
      offer.backingValid !== true ||
      atomicAmount(offer.qortBalance) <= atomicAmount(offer.qortAmount)
    )
      throw unsafeOffer();
    atomicAmount(offer.expectedForeignAmount);
  } catch {
    throw unsafeOffer();
  }
}

export async function recheckOffers(offers: any[]) {
  await Promise.all(
    offers.map(async (offer) => {
      const address = offer.qortalAtAddress;
      const url = await createEndpoint(tradePath(address));
      const response = await fetch(url, {
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw unsafeOffer();
      const fresh = await response.json();
      checkOffer(fresh, address);
      if (
        fresh.foreignBlockchain !== offer.foreignBlockchain ||
        atomicAmount(fresh.qortAmount) !== atomicAmount(offer.qortAmount) ||
        atomicAmount(fresh.expectedForeignAmount) !==
          atomicAmount(offer.expectedForeignAmount) ||
        fresh.creatorForeignPKH !== offer.creatorForeignPKH ||
        fresh.tradeTimeout !== offer.tradeTimeout
      )
        throw unsafeOffer();
    })
  );
}

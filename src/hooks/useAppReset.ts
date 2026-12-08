import { useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useResetAtom } from 'jotai/utils';
import { clearMemberGroupsPolling } from '../subscriptions/useInitializeMySubscriptions';
import { forgetGroupAvatarSearches } from '../components/Group/groupAvatarName';
import { forgetGroupPictures } from '../components/Group/groupAvatarPicture';
import {
  addressInfoControllerAtom,
  blobControllerAtom,
  canSaveSettingToQdnAtom,
  enabledDevModeAtom,
  fullScreenAtom,
  globalDownloadsAtom,
  groupAnnouncementsAtom,
  groupAvatarAdminNamesAtom,
  groupChatTimestampsAtom,
  groupInvitesCacheAtom,
  groupsOwnerNamesAtom,
  groupsPropertiesAtom,
  hasSettingsChangedAtom,
  isDisabledEditorEnterAtom,
  isOpenBlockedModalAtom,
  isRunningPublicNodeAtom,
  joinRequestsCacheAtom,
  lastPaymentSeenTimestampAtom,
  managedSubscriptionsAtom,
  managedSubscriptionsLoadingAtom,
  memberGroupsAtom,
  myGroupsWhereIAmAdminAtom,
  myMemberGroupsAtom,
  myMemberGroupsLastFetchedAtom,
  mySubscriptionsAtom,
  navigationControllerAtom,
  notificationsByAddressAtom,
  oldPinnedAppsAtom,
  promotionTimeIntervalAtom,
  promotionsAtom,
  qMailLastEnteredTimestampAtom,
  quitterDashboardFeedCacheAtom,
  reticulumChatSummariesAtom,
  reticulumDirectSummariesAtom,
  notificationSettingsCacheAtom,
  resourceDownloadControllerAtom,
  selectedGroupIdAtom,
  settingsLocalLastUpdatedAtom,
  settingsQDNLastUpdatedAtom,
  sortablePinnedAppsAtom,
  subscriptionsLoadingAtom,
  timestampEnterDataAtom,
  txListAtom,
  isUsingImportExportSettingsAtom,
} from '../atoms/global';
import {
  appCategoryFilterAtom,
  appSearchQueryAtom,
  appSortAtom,
  appStatusFilterAtom,
  currentAppsTabAtom,
} from '../atoms/appsAtoms';

/**
 * Encapsulates all atom resets and global-downloads cleanup.
 * Returns a stable resetAllRecoil callback to avoid unnecessary re-renders.
 */
export function useAppReset() {
  const globalDownloadsValue = useAtomValue(globalDownloadsAtom);

  const setGroupInvitesCache = useSetAtom(groupInvitesCacheAtom);
  const setJoinRequestsCache = useSetAtom(joinRequestsCacheAtom);

  const resetAtomSortablePinnedAppsAtom = useResetAtom(sortablePinnedAppsAtom);
  const resetAtomCanSaveSettingToQdnAtom = useResetAtom(
    canSaveSettingToQdnAtom
  );
  const resetAtomSettingsQDNLastUpdatedAtom = useResetAtom(
    settingsQDNLastUpdatedAtom
  );
  const resetAtomSettingsLocalLastUpdatedAtom = useResetAtom(
    settingsLocalLastUpdatedAtom
  );
  const resetAtomOldPinnedAppsAtom = useResetAtom(oldPinnedAppsAtom);
  const resetAtomIsUsingImportExportSettingsAtom = useResetAtom(
    isUsingImportExportSettingsAtom
  );
  const resetAtomQMailLastEnteredTimestampAtom = useResetAtom(
    qMailLastEnteredTimestampAtom
  );
  const resetGroupPropertiesAtom = useResetAtom(groupsPropertiesAtom);
  const setLastPaymentSeenTimestamp = useSetAtom(lastPaymentSeenTimestampAtom);
  const resetLastPaymentSeenTimestampAtom = useCallback(
    () => setLastPaymentSeenTimestamp(null),
    [setLastPaymentSeenTimestamp]
  );
  const resetGroupsOwnerNamesAtom = useResetAtom(groupsOwnerNamesAtom);
  const resetGroupAvatarAdminNamesAtom = useResetAtom(
    groupAvatarAdminNamesAtom
  );
  const resetGroupAnnouncementsAtom = useResetAtom(groupAnnouncementsAtom);
  const resetGroupChatTimestampsAtom = useResetAtom(groupChatTimestampsAtom);
  const resetReticulumChatSummariesAtom = useResetAtom(
    reticulumChatSummariesAtom
  );
  const resetReticulumDirectSummariesAtom = useResetAtom(
    reticulumDirectSummariesAtom
  );
  const resetNotificationSettingsCacheAtom = useResetAtom(
    notificationSettingsCacheAtom
  );
  const resetTimestampEnterAtom = useResetAtom(timestampEnterDataAtom);
  const resettxListAtomAtom = useResetAtom(txListAtom);
  const resetmemberGroupsAtomAtom = useResetAtom(memberGroupsAtom);
  const resetMyGroupsWhereIAmAdminAtom = useResetAtom(
    myGroupsWhereIAmAdminAtom
  );
  const resetMyMemberGroupsAtom = useResetAtom(myMemberGroupsAtom);
  const resetMyMemberGroupsLastFetchedAtom = useResetAtom(
    myMemberGroupsLastFetchedAtom
  );
  const resetMySubscriptionsAtom = useResetAtom(mySubscriptionsAtom);
  const resetManagedSubscriptionsAtom = useResetAtom(managedSubscriptionsAtom);
  const resetSubscriptionsLoadingAtom = useResetAtom(subscriptionsLoadingAtom);
  const resetManagedSubscriptionsLoadingAtom = useResetAtom(
    managedSubscriptionsLoadingAtom
  );
  const resetResourceDownloadControllerAtom = useResetAtom(
    resourceDownloadControllerAtom
  );
  const resetGlobalDownloadsAtom = useResetAtom(globalDownloadsAtom);

  const resetAddressInfoControllerAtom = useResetAtom(
    addressInfoControllerAtom
  );
  const resetBlobControllerAtom = useResetAtom(blobControllerAtom);
  const resetNavigationControllerAtom = useResetAtom(navigationControllerAtom);
  const resetNotificationsByAddressAtom = useResetAtom(
    notificationsByAddressAtom
  );
  const resetEnabledDevModeAtom = useResetAtom(enabledDevModeAtom);
  const resetFullScreenAtom = useResetAtom(fullScreenAtom);
  const resetHasSettingsChangedAtom = useResetAtom(hasSettingsChangedAtom);
  const resetIsDisabledEditorEnterAtom = useResetAtom(
    isDisabledEditorEnterAtom
  );
  const resetIsOpenBlockedModalAtom = useResetAtom(isOpenBlockedModalAtom);
  const resetIsRunningPublicNodeAtom = useResetAtom(isRunningPublicNodeAtom);
  const resetSelectedGroupIdAtom = useResetAtom(selectedGroupIdAtom);
  const resetPromotionsAtom = useResetAtom(promotionsAtom);
  const resetPromotionTimeIntervalAtom = useResetAtom(
    promotionTimeIntervalAtom
  );
  const resetQuitterDashboardFeedCacheAtom = useResetAtom(
    quitterDashboardFeedCacheAtom
  );

  const resetAppSortAtom = useResetAtom(appSortAtom);
  const resetAppCategoryFilterAtom = useResetAtom(appCategoryFilterAtom);
  const resetAppStatusFilterAtom = useResetAtom(appStatusFilterAtom);
  const resetAppSearchQueryAtom = useResetAtom(appSearchQueryAtom);
  const resetCurrentAppsTabAtom = useResetAtom(currentAppsTabAtom);

  const resetAllRecoil = useCallback(() => {
    if (globalDownloadsValue && typeof globalDownloadsValue === 'object') {
      Object.values(globalDownloadsValue).forEach((entry: any) => {
        if (entry?.cancel) entry.cancel();
        if (entry?.interval) clearInterval(entry.interval);
        if (entry?.timeout) clearTimeout(entry.timeout);
        if (entry?.retryTimeout) clearTimeout(entry.retryTimeout);
      });
    }
    setGroupInvitesCache(null);
    setJoinRequestsCache(null);
    resetAtomSortablePinnedAppsAtom();
    resetAtomCanSaveSettingToQdnAtom();
    resetAtomSettingsQDNLastUpdatedAtom();
    resetAtomSettingsLocalLastUpdatedAtom();
    resetAtomOldPinnedAppsAtom();
    resetAtomIsUsingImportExportSettingsAtom();
    resetAtomQMailLastEnteredTimestampAtom();
    resetGroupPropertiesAtom();
    resetLastPaymentSeenTimestampAtom();
    resetGroupsOwnerNamesAtom();
    resetGroupAvatarAdminNamesAtom();
    forgetGroupAvatarSearches();
    forgetGroupPictures();
    resetGroupAnnouncementsAtom();
    resetGroupChatTimestampsAtom();
    resetReticulumChatSummariesAtom();
    resetReticulumDirectSummariesAtom();
    resetNotificationSettingsCacheAtom();
    resetTimestampEnterAtom();
    resettxListAtomAtom();
    resetmemberGroupsAtomAtom();
    resetMyGroupsWhereIAmAdminAtom();
    resetMyMemberGroupsAtom();
    resetMyMemberGroupsLastFetchedAtom();
    resetMySubscriptionsAtom();
    resetManagedSubscriptionsAtom();
    resetSubscriptionsLoadingAtom();
    resetManagedSubscriptionsLoadingAtom();
    clearMemberGroupsPolling();
    resetResourceDownloadControllerAtom();
    resetGlobalDownloadsAtom();
    resetAddressInfoControllerAtom();
    resetBlobControllerAtom();
    resetNavigationControllerAtom();
    resetNotificationsByAddressAtom();
    resetEnabledDevModeAtom();
    resetFullScreenAtom();
    resetHasSettingsChangedAtom();
    resetIsDisabledEditorEnterAtom();
    resetIsOpenBlockedModalAtom();
    resetIsRunningPublicNodeAtom();
    resetSelectedGroupIdAtom();
    resetPromotionsAtom();
    resetPromotionTimeIntervalAtom();
    resetQuitterDashboardFeedCacheAtom();
    resetAppSortAtom();
    resetAppCategoryFilterAtom();
    resetAppStatusFilterAtom();
    resetAppSearchQueryAtom();
    resetCurrentAppsTabAtom();
  }, [
    globalDownloadsValue,
    setGroupInvitesCache,
    setJoinRequestsCache,
    resetAtomSortablePinnedAppsAtom,
    resetAtomCanSaveSettingToQdnAtom,
    resetAtomSettingsQDNLastUpdatedAtom,
    resetAtomSettingsLocalLastUpdatedAtom,
    resetAtomOldPinnedAppsAtom,
    resetAtomIsUsingImportExportSettingsAtom,
    resetAtomQMailLastEnteredTimestampAtom,
    resetGroupPropertiesAtom,
    resetLastPaymentSeenTimestampAtom,
    resetGroupsOwnerNamesAtom,
    resetGroupAvatarAdminNamesAtom,
    resetGroupAnnouncementsAtom,
    resetGroupChatTimestampsAtom,
    resetReticulumChatSummariesAtom,
    resetReticulumDirectSummariesAtom,
    resetNotificationSettingsCacheAtom,
    resetTimestampEnterAtom,
    resettxListAtomAtom,
    resetmemberGroupsAtomAtom,
    resetMyGroupsWhereIAmAdminAtom,
    resetMyMemberGroupsAtom,
    resetMyMemberGroupsLastFetchedAtom,
    resetMySubscriptionsAtom,
    resetManagedSubscriptionsAtom,
    resetSubscriptionsLoadingAtom,
    resetManagedSubscriptionsLoadingAtom,
    resetResourceDownloadControllerAtom,
    resetGlobalDownloadsAtom,
    resetAddressInfoControllerAtom,
    resetBlobControllerAtom,
    resetNavigationControllerAtom,
    resetNotificationsByAddressAtom,
    resetEnabledDevModeAtom,
    resetFullScreenAtom,
    resetHasSettingsChangedAtom,
    resetIsDisabledEditorEnterAtom,
    resetIsOpenBlockedModalAtom,
    resetIsRunningPublicNodeAtom,
    resetSelectedGroupIdAtom,
    resetPromotionsAtom,
    resetPromotionTimeIntervalAtom,
    resetQuitterDashboardFeedCacheAtom,
    resetAppSortAtom,
    resetAppCategoryFilterAtom,
    resetAppStatusFilterAtom,
    resetAppSearchQueryAtom,
    resetCurrentAppsTabAtom,
  ]);

  return { resetAllRecoil };
}

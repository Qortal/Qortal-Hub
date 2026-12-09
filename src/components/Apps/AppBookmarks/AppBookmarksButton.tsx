import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import {
  Box,
  Button,
  ButtonBase,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  FormControlLabel,
  IconButton,
  InputAdornment,
  Menu,
  MenuItem,
  Popover,
  Select,
  Switch,
  TextField,
  Tooltip,
  Typography,
  useTheme,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import ArrowBackIosNewRoundedIcon from '@mui/icons-material/ArrowBackIosNewRounded';
import BookmarkAddOutlinedIcon from '@mui/icons-material/BookmarkAddOutlined';
import BookmarkIcon from '@mui/icons-material/Bookmark';
import BookmarkBorderIcon from '@mui/icons-material/BookmarkBorder';
import BookmarkBorderRoundedIcon from '@mui/icons-material/BookmarkBorderRounded';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import BookmarkAddedIcon from '@mui/icons-material/BookmarkAdded';
import CreateNewFolderOutlinedIcon from '@mui/icons-material/CreateNewFolderOutlined';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import DriveFileMoveOutlinedIcon from '@mui/icons-material/DriveFileMoveOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import MoreVertRoundedIcon from '@mui/icons-material/MoreVertRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ShortUniqueId from 'short-unique-id';
import { atomWithStorage } from 'jotai/utils';
import { useAtom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { sortablePinnedAppsAtom } from '../../../atoms/global';
import {
  executeEvent,
  subscribeToEvent,
  unsubscribeFromEvent,
} from '../../../utils/events';
import type { PinnedApp } from '../../../utils/pinnedAppsSettings';
import { useAppsBarSettings } from '../../Desktop/AppsBar/useAppsBar';
import { useOpenLauncherPin } from '../AppsLauncher/LauncherPinTile';
import type {
  AppBookmark,
  AppBookmarkFolder,
  AppBookmarksForAddress,
  BookmarkableAppTab,
} from './bookmarkTypes';
import {
  APP_BOOKMARKS_CHANGED_EVENT,
  buildBookmarkLink,
  findBookmarkForCandidate,
  getBookmarkCandidateFromTab,
  loadBookmarksForAddress,
  parseBookmarkLink,
  removeBookmark,
  removeFolder,
  saveBookmarksForAddress,
  upsertBookmark,
  upsertFolder,
} from './bookmarkStorage';
import {
  BOOKMARK_SEARCH_FROM,
  bookmarkSubtitle,
  bookmarksInFolder,
  folderPictures,
  searchBookmarks,
  searchFolders,
} from './bookmarkList';
import { BookmarkFolderRow, BookmarkRow } from './BookmarkRow';
import {
  findPinnedPrivateApp,
  isPrivateAppBookmark,
  type PrivateAppBookmarkTarget,
  privateAppOfBookmark,
} from './privateAppBookmarks';

const uid = new ShortUniqueId({ length: 10 });
const BOOKMARK_VIEW_STORAGE_KEY = 'qortal_app_bookmark_view_by_address';
const bookmarkViewByAddressAtom = atomWithStorage<
  Record<string, string | null>
>(BOOKMARK_VIEW_STORAGE_KEY, {});

type AppBookmarksButtonProps = {
  address?: string | null;
  buttonSx?: object;
  chromeBackground?: string;
  selectedTab: BookmarkableAppTab | null;
  tooltipSlotProps?: any;
  tooltipTitle?: (text: string) => React.ReactNode;
};

type BookmarkFormState = {
  id?: string;
  name: string;
  link: string;
  folderId: string | null;
  createdAt?: number;
  /**
   * A private app's bookmark keeps where it points: it has no link to edit,
   * and what decrypts it goes with it.
   */
  privateTarget?: PrivateAppBookmarkTarget | null;
};

/** Where a private app's bookmark, or a private tab's candidate, points. */
const privateTargetOf = (
  bookmark:
    | Pick<AppBookmark, 'appName' | 'identifier' | 'privateApp' | 'service'>
    | null
    | undefined
): PrivateAppBookmarkTarget | null =>
  bookmark && isPrivateAppBookmark(bookmark)
    ? {
        service: bookmark.service,
        appName: bookmark.appName,
        identifier: bookmark.identifier ?? '',
        path: '',
        privateApp: bookmark.privateApp,
      }
    : null;

const emptyData: AppBookmarksForAddress = {
  folders: [],
  bookmarks: [],
  updatedAt: Date.now(),
};

function increaseBackgroundOpacity(color: string): string {
  return color.replace(
    /rgba\(([^,]+),([^,]+),([^,]+),\s*([^)]+)\)/,
    (_match, red, green, blue) => `rgba(${red},${green},${blue}, 0.99)`
  );
}

export function AppBookmarksButton({
  address,
  buttonSx,
  chromeBackground,
  selectedTab,
  tooltipSlotProps,
  tooltipTitle,
}: AppBookmarksButtonProps) {
  const theme = useTheme();
  const { t } = useTranslation(['core']);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [data, setData] = useState<AppBookmarksForAddress>(emptyData);
  const [hasLoaded, setHasLoaded] = useState(false);
  /** Bumped by every read and write: an older read's answer is dropped. */
  const latestLoadRef = useRef(0);
  const [isLoading, setIsLoading] = useState(false);
  const [form, setForm] = useState<BookmarkFormState | null>(null);
  const [bookmarkNameError, setBookmarkNameError] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [query, setQuery] = useState('');
  const [showCreateFolder, setShowCreateFolder] = useState(false);
  const [renamingFolder, setRenamingFolder] =
    useState<AppBookmarkFolder | null>(null);
  const [deleteFolderTarget, setDeleteFolderTarget] =
    useState<AppBookmarkFolder | null>(null);
  const [menuAnchorEl, setMenuAnchorEl] = useState<HTMLElement | null>(null);
  const [menuAnchorPosition, setMenuAnchorPosition] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const [moveMenuAnchorEl, setMoveMenuAnchorEl] = useState<HTMLElement | null>(
    null
  );
  const [menuTarget, setMenuTarget] = useState<
    | { type: 'bookmark'; bookmark: AppBookmark }
    | { type: 'folder'; folder: AppBookmarkFolder }
    | null
  >(null);
  const [viewByAddress, setViewByAddress] = useAtom(bookmarkViewByAddressAtom);
  // The apps bar shows these same bookmarks, and the pinned apps, in the
  // title bar. It is turned on from here.
  const { settings: appsBarSettings, change: changeAppsBar } =
    useAppsBarSettings(address);
  const pinnedApps = useAtomValue(sortablePinnedAppsAtom);
  const openPin = useOpenLauncherPin();

  /**
   * The private app a bookmark is of, opened decrypted: the pinned app, with
   * its logo, when the pin names its group, or one made from the bookmark.
   * Null for a page, and for a private app's bookmark that doesn't name its
   * app.
   */
  const privateAppOf = (bookmark: AppBookmark): PinnedApp | null =>
    isPrivateAppBookmark(bookmark)
      ? (findPinnedPrivateApp(pinnedApps as PinnedApp[], bookmark) ??
        privateAppOfBookmark(bookmark))
      : null;

  const currentFolderId = address ? viewByAddress[address] || null : null;

  const candidate = useMemo(
    () => getBookmarkCandidateFromTab(selectedTab),
    [selectedTab]
  );
  const existingBookmark = useMemo(
    () => findBookmarkForCandidate(data.bookmarks, candidate),
    [candidate, data.bookmarks]
  );
  const isBookmarked = !!existingBookmark;
  const isOpen = Boolean(anchorEl);
  const isDark = theme.palette.mode === 'dark';
  const currentFolder =
    data.folders.find((folder) => folder.id === currentFolderId) || null;
  const bookmarkChromeBackground = increaseBackgroundOpacity(
    chromeBackground || (isDark ? 'rgb(33, 36, 42)' : 'rgb(223, 228, 235)')
  );
  const bookmarkFieldBackground = isDark
    ? 'rgba(28, 31, 37, 0.98)'
    : 'rgba(232, 236, 241, 0.96)';
  const bookmarkHoverBackground = isDark
    ? 'rgba(255, 255, 255, 0.07)'
    : 'rgba(0, 0, 0, 0.06)';
  const bookmarkInsetBackground = isDark
    ? 'rgba(28, 31, 37, 0.82)'
    : 'rgba(232, 236, 241, 0.88)';
  const panelBorderColor = isDark
    ? alpha('#A9BCD8', 0.18)
    : theme.palette.divider;
  const bookmarkMenuPaperSx = {
    backgroundColor: bookmarkChromeBackground,
    backgroundImage: 'none',
    border: `1px solid ${theme.palette.border.subtle}`,
    borderRadius: '8px',
    color: theme.palette.text.primary,
    boxShadow:
      theme.palette.mode === 'dark'
        ? '0 16px 34px rgba(0,0,0,0.44)'
        : '0 16px 34px rgba(28,38,52,0.16)',
    minWidth: 174,
    p: 0.5,
    '.MuiList-root': {
      p: 0,
    },
  } as const;
  const bookmarkMenuItemSx = {
    borderRadius: '7px',
    color: theme.palette.text.primary,
    fontSize: 13,
    fontWeight: 500,
    gap: 1,
    minHeight: 36,
    px: 1.15,
    py: 0.75,
    '& .MuiSvgIcon-root': {
      color: theme.palette.text.secondary,
      flexShrink: 0,
      fontSize: 18,
      mr: 0,
    },
    '&:hover, &.Mui-focusVisible, &.Mui-selected, &.Mui-selected:hover': {
      backgroundColor: bookmarkHoverBackground,
    },
  } as const;
  const bookmarkMenuDangerItemSx = {
    ...bookmarkMenuItemSx,
    color: isDark ? '#F2C1C1' : theme.palette.error.main,
    '& .MuiSvgIcon-root': {
      color: isDark ? '#F2C1C1' : theme.palette.error.main,
      flexShrink: 0,
      fontSize: 18,
      mr: 0,
    },
  } as const;
  const bookmarkTextFieldSx = {
    '.MuiInputBase-root': {
      backgroundColor: bookmarkFieldBackground,
      borderRadius: '8px',
      fontSize: 13,
    },
    '.MuiOutlinedInput-notchedOutline': {
      borderColor: theme.palette.border.subtle,
    },
    '&:hover .MuiOutlinedInput-notchedOutline': {
      borderColor: theme.palette.border.main,
    },
    '& .Mui-focused .MuiOutlinedInput-notchedOutline': {
      borderColor:
        theme.palette.mode === 'dark'
          ? 'rgba(130, 185, 255, 0.42)'
          : 'rgba(41, 121, 218, 0.32)',
    },
    '& .MuiOutlinedInput-root.Mui-error .MuiOutlinedInput-notchedOutline': {
      borderColor: theme.palette.error.main,
    },
    '& .MuiOutlinedInput-root.Mui-error:hover .MuiOutlinedInput-notchedOutline':
      {
        borderColor: theme.palette.error.main,
      },
    '& .MuiOutlinedInput-root.Mui-error.Mui-focused .MuiOutlinedInput-notchedOutline':
      {
        borderColor: theme.palette.error.main,
      },
  } as const;
  const bookmarkFieldLabelSx = {
    color: theme.palette.text.secondary,
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: '0.04em',
    lineHeight: 1,
    textTransform: 'uppercase',
  } as const;

  useEffect(() => {
    if (!address || !currentFolderId || !hasLoaded) return;
    const stillExists = data.folders.some(
      (folder) => folder.id === currentFolderId
    );
    if (!stillExists) {
      setViewByAddress((prev) => ({ ...prev, [address]: null }));
    }
  }, [address, currentFolderId, data.folders, hasLoaded, setViewByAddress]);

  const setCurrentFolderId = (folderId: string | null) => {
    if (!address) return;
    setViewByAddress((prev) => ({ ...prev, [address]: folderId }));
    setQuery('');
    setForm(null);
    setBookmarkNameError(false);
    setShowCreateFolder(false);
    setRenamingFolder(null);
  };

  // The store changed elsewhere (the launcher, or the account's settings
  // taken in from QDN): what is shown, and changed from here, is read again,
  // so a change made here never writes an old list back.
  useEffect(() => {
    if (!address || !hasLoaded) return;
    const onChanged = (event: CustomEvent<{ address?: string }>) => {
      if (event.detail?.address !== address) return;
      const loadId = ++latestLoadRef.current;
      loadBookmarksForAddress(address)
        .then((loaded) => {
          if (loadId === latestLoadRef.current) setData(loaded);
        })
        .catch((error) => console.error(error));
    };
    subscribeToEvent(APP_BOOKMARKS_CHANGED_EVENT, onChanged);
    return () => unsubscribeFromEvent(APP_BOOKMARKS_CHANGED_EVENT, onChanged);
  }, [address, hasLoaded]);

  const persist = async (nextData: AppBookmarksForAddress) => {
    if (!address) {
      setData(nextData);
      return;
    }
    latestLoadRef.current += 1;
    const saved = await saveBookmarksForAddress(address, nextData);
    setData(saved);
  };

  const openPopover = async (event: MouseEvent<HTMLElement>) => {
    setAnchorEl(event.currentTarget);
    if (!address) return;

    setIsLoading(true);
    latestLoadRef.current += 1;
    try {
      const loaded = await loadBookmarksForAddress(address);
      setData(loaded);
      setHasLoaded(true);
      const nextExisting = findBookmarkForCandidate(
        loaded.bookmarks,
        candidate
      );
      if (candidate && !nextExisting) {
        setBookmarkNameError(false);
        setForm({
          name: '',
          link: candidate.link,
          folderId: null,
          privateTarget: privateTargetOf(candidate),
        });
      }
    } finally {
      setIsLoading(false);
    }
  };

  const closePopover = () => {
    setAnchorEl(null);
    setQuery('');
    setForm(null);
    setBookmarkNameError(false);
    setFolderName('');
    setShowCreateFolder(false);
    setRenamingFolder(null);
    setMenuAnchorEl(null);
    setMenuAnchorPosition(null);
    setMoveMenuAnchorEl(null);
    setMenuTarget(null);
  };

  const openBookmark = (bookmark: AppBookmark) => {
    if (isPrivateAppBookmark(bookmark)) {
      // A private app opens decrypted, as its pin does; a bookmark that
      // doesn't name its app opens nothing, never a page.
      const privateApp = privateAppOf(bookmark);
      if (!privateApp) return;
      closePopover();
      void openPin(privateApp).then((opened) => {
        if (opened) executeEvent('open-apps-mode', {});
      });
      return;
    }
    executeEvent('addTab', {
      data: {
        service: bookmark.service,
        name: bookmark.appName,
        identifier: bookmark.identifier,
        path: bookmark.path,
      },
    });
    executeEvent('open-apps-mode', {});
    closePopover();
  };

  const startAddCurrent = () => {
    if (!candidate) return;
    setBookmarkNameError(false);
    setForm({
      name: '',
      link: candidate.link,
      folderId: currentFolderId,
      privateTarget: privateTargetOf(candidate),
    });
  };

  const startEdit = (bookmark: AppBookmark) => {
    setBookmarkNameError(false);
    setForm({
      id: bookmark.id,
      name: bookmark.name,
      link: bookmark.link || buildBookmarkLink(bookmark),
      folderId: bookmark.folderId,
      createdAt: bookmark.createdAt,
      privateTarget: privateTargetOf(bookmark),
    });
  };

  const saveBookmark = async () => {
    if (!form) return;

    // A private app's bookmark keeps where it points; any other is where its
    // link says.
    const parsed = form.privateTarget ?? parseBookmarkLink(form.link);
    if (!form.name.trim()) {
      setBookmarkNameError(true);
      return;
    }
    if (!parsed) return;

    const now = Date.now();
    const bookmark: AppBookmark = {
      id: form.id || uid.rnd(),
      name: form.name.trim(),
      service: parsed.service,
      appName: parsed.appName,
      identifier: parsed.identifier,
      path: parsed.path,
      link: buildBookmarkLink(parsed),
      folderId: form.folderId,
      createdAt: form.createdAt || now,
      updatedAt: now,
      ...(form.privateTarget
        ? { privateApp: form.privateTarget.privateApp }
        : {}),
    };

    await persist(upsertBookmark(data, bookmark));
    setForm(null);
    setBookmarkNameError(false);
  };

  const removeBookmarkById = async (bookmarkId: string) => {
    await persist(removeBookmark(data, bookmarkId));
    if (form?.id === bookmarkId) {
      setForm(null);
      setBookmarkNameError(false);
    }
  };

  const saveFolder = async () => {
    const trimmed = folderName.trim();
    if (!trimmed) return;

    const now = Date.now();
    await persist(
      upsertFolder(data, {
        id: uid.rnd(),
        name: trimmed,
        createdAt: now,
        updatedAt: now,
      })
    );
    setFolderName('');
    setShowCreateFolder(false);
  };

  const saveFolderRename = async () => {
    if (!renamingFolder) return;
    const trimmed = renamingFolder.name.trim();
    if (!trimmed) return;

    await persist(
      upsertFolder(data, {
        ...renamingFolder,
        name: trimmed,
        updatedAt: Date.now(),
      })
    );
    setRenamingFolder(null);
  };

  const moveBookmark = async (bookmark: AppBookmark, folderId: string) => {
    await persist(
      upsertBookmark(data, {
        ...bookmark,
        folderId: folderId || null,
        updatedAt: Date.now(),
      })
    );
  };

  const confirmDeleteFolder = async () => {
    if (!deleteFolderTarget) return;
    await persist(removeFolder(data, deleteFolderTarget.id));
    if (currentFolderId === deleteFolderTarget.id) {
      setCurrentFolderId(null);
    }
    setDeleteFolderTarget(null);
  };

  const deleteFolder = async (folder: AppBookmarkFolder) => {
    const hasBookmarks = data.bookmarks.some(
      (bookmark) => bookmark.folderId === folder.id
    );
    if (hasBookmarks) {
      setDeleteFolderTarget(folder);
      return;
    }
    await persist(removeFolder(data, folder.id));
    if (currentFolderId === folder.id) {
      setCurrentFolderId(null);
    }
  };

  const openItemMenu = (
    event: MouseEvent<HTMLElement>,
    target:
      | { type: 'bookmark'; bookmark: AppBookmark }
      | { type: 'folder'; folder: AppBookmarkFolder }
  ) => {
    event.stopPropagation();
    setMenuAnchorPosition(null);
    setMenuAnchorEl(event.currentTarget);
    setMenuTarget(target);
  };

  const openItemContextMenu = (
    event: MouseEvent<HTMLElement>,
    target:
      | { type: 'bookmark'; bookmark: AppBookmark }
      | { type: 'folder'; folder: AppBookmarkFolder }
  ) => {
    event.preventDefault();
    event.stopPropagation();
    setMoveMenuAnchorEl(null);
    setMenuAnchorEl(null);
    setMenuAnchorPosition({ left: event.clientX + 2, top: event.clientY - 6 });
    setMenuTarget(target);
  };

  const closeItemMenu = () => {
    setMenuAnchorEl(null);
    setMenuAnchorPosition(null);
    setMenuTarget(null);
  };

  const closeMoveMenu = () => {
    setMoveMenuAnchorEl(null);
    setMenuTarget(null);
  };

  const labelOfService = (service: string) =>
    service === 'WEBSITE'
      ? t('core:website', { postProcess: 'capitalizeFirstChar' })
      : t('core:app', { postProcess: 'capitalizeFirstChar' });

  const subtitleOf = (bookmark: AppBookmark) =>
    bookmarkSubtitle(
      bookmark,
      labelOfService,
      t('core:app_private', { postProcess: 'capitalizeFirstChar' })
    );

  const renderBookmarkRow = (
    bookmark: AppBookmark,
    folder?: AppBookmarkFolder | null
  ) => (
    <BookmarkRow
      appName={bookmark.appName}
      badge={<BookmarkIcon sx={{ fontSize: 10 }} />}
      hoverBackground={bookmarkHoverBackground}
      key={bookmark.id}
      moreLabel={t('core:bookmarks.more')}
      name={bookmark.name}
      onClick={() => openBookmark(bookmark)}
      onContextMenu={(event) =>
        openItemContextMenu(event, { type: 'bookmark', bookmark })
      }
      onMore={(event) => openItemMenu(event, { type: 'bookmark', bookmark })}
      privateApp={
        isPrivateAppBookmark(bookmark) ? privateAppOf(bookmark) : undefined
      }
      subtitle={
        // While searching, where it was found matters more than what it is.
        folder
          ? `${folder.name} · ${subtitleOf(bookmark)}`
          : subtitleOf(bookmark)
      }
    />
  );

  const isSearching = query.trim().length > 0;
  const visibleBookmarks = bookmarksInFolder(data.bookmarks, currentFolderId);
  const foundBookmarks = searchBookmarks(
    data.bookmarks,
    data.folders,
    query,
    currentFolderId
  );
  const foundFolders = currentFolder ? [] : searchFolders(data.folders, query);
  // Searching reaches every bookmark, so the whole account's count decides.
  // Anything typed keeps the box: removing a bookmark can take the count
  // under that, and the search would leave with its filter still on, so the
  // bookmarks left would look as though they had gone too.
  const canSearch =
    data.bookmarks.length + data.folders.length >= BOOKMARK_SEARCH_FROM ||
    query.length > 0;
  const hasRows = isSearching
    ? foundBookmarks.length + foundFolders.length > 0
    : visibleBookmarks.length + (currentFolder ? 0 : data.folders.length) > 0;

  const moveOptions =
    menuTarget?.type === 'bookmark'
      ? [
          ...(menuTarget.bookmark.folderId
            ? [{ id: '', name: t('core:bookmarks.top_level') }]
            : []),
          ...data.folders
            .filter((folder) => folder.id !== menuTarget.bookmark.folderId)
            .map((folder) => ({ id: folder.id, name: folder.name })),
        ]
      : [];
  const buttonTitle = isBookmarked
    ? t('core:bookmarks.bookmarked')
    : t('core:bookmarks.title');

  return (
    <>
      <Tooltip
        arrow
        placement="bottom"
        slotProps={tooltipSlotProps}
        title={tooltipTitle ? tooltipTitle(buttonTitle) : buttonTitle}
      >
        <span>
          <ButtonBase
            aria-label={buttonTitle}
            disableRipple
            onClick={openPopover}
            disabled={!address}
            sx={{
              ...buttonSx,
              color: isBookmarked
                ? theme.palette.primary.main
                : theme.palette.text.primary,
              opacity: address ? 1 : 0.32,
            }}
          >
            {isBookmarked ? (
              <BookmarkAddedIcon sx={{ fontSize: 18 }} />
            ) : (
              <BookmarkAddOutlinedIcon sx={{ fontSize: 18 }} />
            )}
          </ButtonBase>
        </span>
      </Tooltip>

      <Popover
        open={isOpen}
        anchorEl={anchorEl}
        onClose={closePopover}
        anchorOrigin={{ horizontal: 'right', vertical: 'bottom' }}
        transformOrigin={{ horizontal: 'right', vertical: 'top' }}
        slotProps={{
          paper: {
            sx: isDark
              ? {
                  background: '#111820',
                  backgroundImage: 'none',
                  border: `1px solid ${panelBorderColor}`,
                  borderRadius: '16px',
                  boxShadow: `0 22px 46px ${alpha('#000', 0.44)}`,
                  mt: 1,
                  overflow: 'hidden',
                  width: 460,
                }
              : {
                  background: theme.palette.background.paper,
                  backgroundImage: 'none',
                  border: `1px solid ${theme.palette.divider}`,
                  borderRadius: '16px',
                  boxShadow: `0 16px 40px ${alpha('#1E3248', 0.1)}`,
                  mt: 1,
                  overflow: 'hidden',
                  width: 460,
                },
          },
        }}
      >
        <Box sx={{ overflowX: 'hidden', p: 2 }}>
          <Box sx={{ alignItems: 'center', display: 'flex', gap: 1 }}>
            {currentFolder && (
              <IconButton size="small" onClick={() => setCurrentFolderId(null)}>
                <ArrowBackIosNewRoundedIcon sx={{ fontSize: 15 }} />
              </IconButton>
            )}
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography sx={{ fontSize: 16, fontWeight: 700 }}>
                {currentFolder?.name || t('core:bookmarks.title')}
              </Typography>
              {currentFolder && (
                <Typography
                  sx={{
                    color: theme.palette.text.secondary,
                    fontSize: 11.5,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {t('core:bookmarks.folder')}
                </Typography>
              )}
            </Box>
            {!currentFolder && (
              <Tooltip title={t('core:bookmarks.create_folder')}>
                <IconButton
                  size="small"
                  onClick={() => {
                    setShowCreateFolder((prev) => !prev);
                    setForm(null);
                  }}
                >
                  <CreateNewFolderOutlinedIcon sx={{ fontSize: 19 }} />
                </IconButton>
              </Tooltip>
            )}
            {candidate && (
              <Button
                disabled={!!form}
                size="small"
                startIcon={
                  isBookmarked ? (
                    <BookmarkAddedIcon />
                  ) : (
                    <BookmarkAddOutlinedIcon />
                  )
                }
                onClick={() =>
                  existingBookmark
                    ? startEdit(existingBookmark)
                    : startAddCurrent()
                }
                sx={{ borderRadius: '8px', textTransform: 'none' }}
                variant={isBookmarked ? 'outlined' : 'contained'}
              >
                {isBookmarked
                  ? t('core:bookmarks.bookmarked')
                  : t('core:bookmarks.add_page')}
              </Button>
            )}
          </Box>

          {!currentFolder && !!address && (
            <Box
              sx={{
                border: `1px solid ${panelBorderColor}`,
                borderRadius: '12px',
                mt: 1.5,
                px: 1.25,
                py: 1,
              }}
            >
              <FormControlLabel
                control={
                  <Switch
                    checked={appsBarSettings.enabled}
                    onChange={(event) =>
                      changeAppsBar({ enabled: event.target.checked })
                    }
                    size="small"
                  />
                }
                label={
                  <Typography sx={{ fontSize: 13.5, fontWeight: 600 }}>
                    {t('core:apps_bar.show')}
                  </Typography>
                }
                sx={{ gap: 1, m: 0 }}
              />
              <Typography
                sx={{
                  color: theme.palette.text.secondary,
                  fontSize: 11.5,
                  lineHeight: 1.45,
                }}
              >
                {appsBarSettings.enabled
                  ? t('core:apps_bar.rename_tip')
                  : t('core:apps_bar.show_hint')}
              </Typography>
              {appsBarSettings.enabled && (
                <FormControlLabel
                  control={
                    <Switch
                      checked={appsBarSettings.showNames}
                      onChange={(event) =>
                        changeAppsBar({ showNames: event.target.checked })
                      }
                      size="small"
                    />
                  }
                  label={
                    <Typography sx={{ fontSize: 12.5 }}>
                      {t('core:apps_bar.show_names')}
                    </Typography>
                  }
                  sx={{ gap: 1, m: 0, mt: 0.5 }}
                />
              )}
            </Box>
          )}

          {isLoading && (
            <Box
              sx={{
                alignItems: 'center',
                display: 'flex',
                flexDirection: 'column',
                gap: 1,
                justifyContent: 'center',
                minHeight: 150,
              }}
            >
              <CircularProgress size={22} />
              <Typography
                sx={{
                  color: alpha(theme.palette.text.secondary, 0.82),
                  fontSize: '0.78rem',
                }}
              >
                {t('core:bookmarks.loading')}
              </Typography>
            </Box>
          )}

          {!isLoading && showCreateFolder && !currentFolder && (
            <Box
              sx={{
                alignItems: 'flex-end',
                display: 'flex',
                gap: 1,
                mt: 2,
              }}
            >
              <Box
                sx={{
                  display: 'flex',
                  flex: 1,
                  flexDirection: 'column',
                  gap: 0.75,
                  minWidth: 0,
                }}
              >
                <Typography sx={bookmarkFieldLabelSx}>
                  {t('core:bookmarks.folder_name')}
                </Typography>
                <TextField
                  autoFocus
                  fullWidth
                  placeholder={t('core:bookmarks.new_folder')}
                  size="small"
                  sx={bookmarkTextFieldSx}
                  value={folderName}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      saveFolder();
                    }
                  }}
                  onChange={(e) => setFolderName(e.target.value)}
                />
              </Box>
              <Tooltip
                title={t('core:action.cancel', {
                  postProcess: 'capitalizeFirstChar',
                })}
              >
                <IconButton
                  onClick={() => {
                    setShowCreateFolder(false);
                    setFolderName('');
                  }}
                  size="small"
                  sx={{
                    border: `1px solid ${theme.palette.border.subtle}`,
                    borderRadius: '8px',
                    height: 40,
                    width: 40,
                  }}
                >
                  <CloseRoundedIcon sx={{ fontSize: 18 }} />
                </IconButton>
              </Tooltip>
              <Button
                onClick={saveFolder}
                sx={{
                  borderRadius: '8px',
                  height: 40,
                  textTransform: 'none',
                }}
                variant="outlined"
              >
                {t('core:bookmarks.create')}
              </Button>
            </Box>
          )}

          {!isLoading && form && (
            <Box
              sx={{
                backgroundColor: bookmarkInsetBackground,
                border: `1px solid ${theme.palette.border.subtle}`,
                borderRadius: '8px',
                display: 'flex',
                flexDirection: 'column',
                gap: 1.5,
                mt: 2,
                p: 1.75,
              }}
            >
              <Box sx={{ alignItems: 'center', display: 'flex', gap: 1 }}>
                <BookmarkBorderIcon
                  sx={{ color: theme.palette.text.secondary, fontSize: 18 }}
                />
                <Box sx={{ minWidth: 0 }}>
                  <Typography sx={{ fontSize: 13.5, fontWeight: 700 }}>
                    {form.id
                      ? t('core:bookmarks.edit_bookmark')
                      : t('core:bookmarks.add_bookmark')}
                  </Typography>
                  <Typography
                    sx={{
                      color: theme.palette.text.secondary,
                      fontSize: 11.5,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {t('core:bookmarks.save_location_without_query')}
                  </Typography>
                </Box>
              </Box>

              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
                <Typography sx={bookmarkFieldLabelSx}>
                  {t('core:bookmarks.name')}
                </Typography>
                <TextField
                  error={bookmarkNameError}
                  fullWidth
                  placeholder={t('core:bookmarks.bookmark_name_placeholder')}
                  size="small"
                  sx={bookmarkTextFieldSx}
                  value={form.name}
                  onChange={(e) => {
                    if (e.target.value.trim()) setBookmarkNameError(false);
                    setForm({ ...form, name: e.target.value });
                  }}
                />
              </Box>

              {/* A private app has no link: it opens decrypted. */}
              {!form.privateTarget && (
                <Box
                  sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}
                >
                  <Typography sx={bookmarkFieldLabelSx}>
                    {t('core:bookmarks.qortal_link')}
                  </Typography>
                  <TextField
                    fullWidth
                    placeholder={t('core:bookmarks.qortal_link_placeholder')}
                    size="small"
                    sx={bookmarkTextFieldSx}
                    value={form.link}
                    onChange={(e) => setForm({ ...form, link: e.target.value })}
                  />
                </Box>
              )}

              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
                <Typography sx={bookmarkFieldLabelSx}>
                  {t('core:bookmarks.folder')}
                </Typography>
                <Select
                  displayEmpty
                  fullWidth
                  size="small"
                  sx={{
                    backgroundColor: bookmarkFieldBackground,
                    borderRadius: '8px',
                    fontSize: 13,
                    '.MuiSelect-select': {
                      alignItems: 'center',
                      color: theme.palette.text.primary,
                      display: 'flex',
                      minHeight: '1.4375em',
                      py: '9px',
                    },
                    '.MuiOutlinedInput-notchedOutline': {
                      borderColor: theme.palette.border.subtle,
                    },
                    '&:hover .MuiOutlinedInput-notchedOutline': {
                      borderColor: theme.palette.border.main,
                    },
                    '&.Mui-focused .MuiOutlinedInput-notchedOutline': {
                      borderColor:
                        theme.palette.mode === 'dark'
                          ? 'rgba(130, 185, 255, 0.42)'
                          : 'rgba(41, 121, 218, 0.32)',
                    },
                  }}
                  value={form.folderId || ''}
                  renderValue={() => {
                    const selectedFolder = form.folderId
                      ? data.folders.find(
                          (folder) => folder.id === form.folderId
                        )
                      : null;
                    return (
                      <Box
                        sx={{ alignItems: 'center', display: 'flex', gap: 1 }}
                      >
                        <FolderOutlinedIcon
                          sx={{
                            color: theme.palette.text.secondary,
                            fontSize: 17,
                          }}
                        />
                        <Typography sx={{ fontSize: 13, fontWeight: 500 }}>
                          {selectedFolder?.name ||
                            t('core:bookmarks.top_level')}
                        </Typography>
                      </Box>
                    );
                  }}
                  onChange={(e) =>
                    setForm({ ...form, folderId: e.target.value || null })
                  }
                >
                  <MenuItem value="">{t('core:bookmarks.top_level')}</MenuItem>
                  {data.folders.map((folder) => (
                    <MenuItem key={folder.id} value={folder.id}>
                      {folder.name}
                    </MenuItem>
                  ))}
                </Select>
              </Box>

              <Divider sx={{ borderColor: theme.palette.border.subtle }} />

              <Box sx={{ display: 'flex', gap: 1, justifyContent: 'flex-end' }}>
                {form.id && (
                  <Button
                    color="error"
                    startIcon={<DeleteOutlineIcon />}
                    onClick={() => removeBookmarkById(form.id!)}
                    size="small"
                    sx={{
                      borderRadius: '8px',
                      mr: 'auto',
                      textTransform: 'none',
                    }}
                    variant="outlined"
                  >
                    {t('core:bookmarks.remove')}
                  </Button>
                )}
                <Button
                  onClick={() => {
                    setForm(null);
                    setBookmarkNameError(false);
                  }}
                  size="small"
                  sx={{
                    borderRadius: '8px',
                    color: theme.palette.text.secondary,
                    textTransform: 'none',
                  }}
                >
                  {t('core:action.cancel', {
                    postProcess: 'capitalizeFirstChar',
                  })}
                </Button>
                <Button
                  onClick={saveBookmark}
                  size="small"
                  sx={{
                    borderRadius: '8px',
                    minWidth: 72,
                    textTransform: 'none',
                  }}
                  variant="contained"
                >
                  {t('core:action.save', {
                    postProcess: 'capitalizeFirstChar',
                  })}
                </Button>
              </Box>
            </Box>
          )}

          {!isLoading && hasLoaded && (
            <>
              {canSearch && (
                <TextField
                  fullWidth
                  inputProps={{ 'aria-label': t('core:bookmarks.search') }}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t('core:bookmarks.search')}
                  size="small"
                  slotProps={{
                    input: {
                      startAdornment: (
                        <InputAdornment position="start">
                          <SearchRoundedIcon
                            sx={{
                              color: theme.palette.text.secondary,
                              fontSize: 18,
                            }}
                          />
                        </InputAdornment>
                      ),
                      endAdornment: isSearching ? (
                        <InputAdornment position="end">
                          <Tooltip title={t('core:launcher.clear_search')}>
                            <IconButton
                              aria-label={t('core:launcher.clear_search')}
                              onClick={() => setQuery('')}
                              size="small"
                            >
                              <CloseRoundedIcon sx={{ fontSize: 16 }} />
                            </IconButton>
                          </Tooltip>
                        </InputAdornment>
                      ) : null,
                    },
                  }}
                  sx={{ ...bookmarkTextFieldSx, mt: 2 }}
                  value={query}
                />
              )}

              <Divider sx={{ my: 1.5 }} />

              <Box
                sx={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 0.25,
                  maxHeight: 340,
                  overflowY: 'auto',
                  scrollbarColor: `${theme.palette.divider} transparent`,
                  scrollbarWidth: 'thin',
                }}
              >
                {(isSearching
                  ? foundFolders
                  : currentFolder
                    ? []
                    : data.folders
                ).map((folder) => {
                  const count = data.bookmarks.filter(
                    (bookmark) => bookmark.folderId === folder.id
                  ).length;
                  const isRenaming = renamingFolder?.id === folder.id;
                  return (
                    <BookmarkFolderRow
                      hoverBackground={bookmarkHoverBackground}
                      key={folder.id}
                      moreLabel={t('core:bookmarks.more')}
                      name={
                        isRenaming ? (
                          <TextField
                            autoFocus
                            fullWidth
                            onClick={(event) => event.stopPropagation()}
                            onKeyDown={(event) => {
                              event.stopPropagation();
                              if (event.key === 'Enter') saveFolderRename();
                              if (event.key === 'Escape') {
                                setRenamingFolder(null);
                              }
                            }}
                            onChange={(e) =>
                              setRenamingFolder({
                                ...renamingFolder,
                                name: e.target.value,
                              })
                            }
                            size="small"
                            sx={bookmarkTextFieldSx}
                            value={renamingFolder.name}
                          />
                        ) : (
                          folder.name
                        )
                      }
                      onClick={() =>
                        isRenaming
                          ? saveFolderRename()
                          : setCurrentFolderId(folder.id)
                      }
                      onContextMenu={(event) =>
                        openItemContextMenu(event, { type: 'folder', folder })
                      }
                      onMore={(event) =>
                        openItemMenu(event, { type: 'folder', folder })
                      }
                      pictures={folderPictures(
                        folder,
                        data.bookmarks,
                        privateAppOf
                      )}
                      subtitle={t('core:bookmarks.bookmark_count', { count })}
                    />
                  );
                })}

                {isSearching
                  ? foundBookmarks.map((result) =>
                      renderBookmarkRow(result.bookmark, result.folder)
                    )
                  : visibleBookmarks.map((bookmark) =>
                      renderBookmarkRow(bookmark)
                    )}

                {!hasRows && (
                  <Box
                    sx={{
                      alignItems: 'center',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 0.75,
                      py: 3,
                      px: 2,
                      textAlign: 'center',
                    }}
                  >
                    <BookmarkBorderRoundedIcon
                      sx={{
                        color: alpha(theme.palette.text.secondary, 0.5),
                        fontSize: 28,
                      }}
                    />
                    <Typography
                      sx={{ color: theme.palette.text.secondary, fontSize: 13 }}
                    >
                      {isSearching
                        ? t('core:launcher.no_matches', { query: query.trim() })
                        : currentFolder
                          ? t('core:bookmarks.no_bookmarks_folder')
                          : t('core:bookmarks.no_bookmarks')}
                    </Typography>
                    {!isSearching && (
                      <Typography
                        sx={{
                          color: alpha(theme.palette.text.secondary, 0.75),
                          fontSize: 11.5,
                        }}
                      >
                        {t('core:bookmarks.no_bookmarks_hint')}
                      </Typography>
                    )}
                  </Box>
                )}
              </Box>
            </>
          )}
        </Box>
      </Popover>

      <Menu
        anchorEl={menuAnchorEl}
        anchorPosition={menuAnchorPosition || undefined}
        anchorReference={menuAnchorPosition ? 'anchorPosition' : 'anchorEl'}
        open={Boolean(menuAnchorEl) || Boolean(menuAnchorPosition)}
        onClose={closeItemMenu}
        slotProps={{
          paper: {
            sx: bookmarkMenuPaperSx,
          },
        }}
      >
        {menuTarget?.type === 'bookmark' && [
          <MenuItem
            key="edit"
            sx={bookmarkMenuItemSx}
            onClick={() => {
              startEdit(menuTarget.bookmark);
              closeItemMenu();
            }}
          >
            <EditOutlinedIcon />
            {t('core:bookmarks.edit')}
          </MenuItem>,
          ...(moveOptions.length > 0
            ? [
                <MenuItem
                  key="move"
                  sx={bookmarkMenuItemSx}
                  onClick={(event) => {
                    setMoveMenuAnchorEl(event.currentTarget);
                    setMenuAnchorEl(null);
                  }}
                >
                  <DriveFileMoveOutlinedIcon />
                  {t('core:bookmarks.move')}
                </MenuItem>,
              ]
            : []),
          <MenuItem
            key="delete"
            sx={bookmarkMenuDangerItemSx}
            onClick={() => {
              removeBookmarkById(menuTarget.bookmark.id);
              closeItemMenu();
            }}
          >
            <DeleteOutlineIcon />
            {t('core:bookmarks.delete')}
          </MenuItem>,
        ]}
        {menuTarget?.type === 'folder' && [
          <MenuItem
            key="rename"
            sx={bookmarkMenuItemSx}
            onClick={() => {
              setRenamingFolder(menuTarget.folder);
              closeItemMenu();
            }}
          >
            <EditOutlinedIcon />
            {t('core:bookmarks.rename')}
          </MenuItem>,
          <MenuItem
            key="delete"
            sx={bookmarkMenuDangerItemSx}
            onClick={() => {
              deleteFolder(menuTarget.folder);
              closeItemMenu();
            }}
          >
            <DeleteOutlineIcon />
            {t('core:bookmarks.delete')}
          </MenuItem>,
        ]}
      </Menu>

      <Menu
        anchorEl={moveMenuAnchorEl}
        open={Boolean(moveMenuAnchorEl)}
        onClose={closeMoveMenu}
        slotProps={{
          paper: {
            sx: bookmarkMenuPaperSx,
          },
        }}
      >
        {menuTarget?.type === 'bookmark' &&
          moveOptions.map((option) => (
            <MenuItem
              key={option.id || 'root'}
              sx={bookmarkMenuItemSx}
              onClick={() => {
                moveBookmark(menuTarget.bookmark, option.id);
                closeMoveMenu();
              }}
            >
              {option.name}
            </MenuItem>
          ))}
      </Menu>

      <Dialog
        open={!!deleteFolderTarget}
        onClose={() => setDeleteFolderTarget(null)}
        aria-labelledby="delete-bookmark-folder-title"
        aria-describedby="delete-bookmark-folder-description"
        PaperProps={{
          sx: isDark
            ? {
                bgcolor: '#111820',
                backgroundImage: 'none',
                border: `1px solid ${alpha('#A9BCD8', 0.18)}`,
                borderRadius: '18px',
                boxShadow: `0 24px 58px ${alpha('#000', 0.42)}`,
                maxWidth: 360,
                width: 'calc(100% - 40px)',
              }
            : {
                bgcolor: theme.palette.background.paper,
                backgroundImage: 'none',
                border: `1px solid ${theme.palette.border.subtle}`,
                borderRadius: '18px',
                boxShadow: `0 22px 48px ${alpha('#000', 0.09)}, 0 0 0 1px ${alpha(theme.palette.divider, 0.45)}`,
                color: theme.palette.text.primary,
                maxWidth: 360,
                width: 'calc(100% - 40px)',
              },
        }}
      >
        <DialogTitle
          id="delete-bookmark-folder-title"
          sx={{
            color: theme.palette.text.primary,
            fontSize: '1.08rem',
            fontWeight: 650,
            pb: 0.8,
            pt: 2.3,
            textAlign: 'center',
          }}
        >
          {t('core:bookmarks.delete_folder_title')}
        </DialogTitle>
        <DialogContent>
          <DialogContentText
            id="delete-bookmark-folder-description"
            sx={{
              color: isDark
                ? alpha(theme.palette.text.secondary, 0.9)
                : theme.palette.text.secondary,
              fontSize: '0.88rem',
              lineHeight: 1.48,
              textAlign: 'center',
            }}
          >
            {t('core:bookmarks.delete_folder_message')}
          </DialogContentText>
        </DialogContent>
        <DialogActions
          sx={{ gap: 1, justifyContent: 'center', px: 2.3, pb: 2.3 }}
        >
          <Button
            onClick={() => setDeleteFolderTarget(null)}
            sx={
              isDark
                ? {
                    border: `1px solid ${alpha('#A9BCD8', 0.16)}`,
                    borderRadius: '10px',
                    color: theme.palette.text.secondary,
                    fontWeight: 600,
                    minWidth: 116,
                    textTransform: 'none',
                    '&:hover': {
                      bgcolor: alpha('#FFFFFF', 0.045),
                    },
                  }
                : {
                    border: `1px solid ${theme.palette.border.main}`,
                    borderRadius: '10px',
                    color: theme.palette.text.primary,
                    fontWeight: 600,
                    minWidth: 116,
                    textTransform: 'none',
                    '&:hover': {
                      bgcolor: theme.palette.action.hover,
                      borderColor: theme.palette.border.main,
                    },
                  }
            }
          >
            {t('core:action.cancel', {
              postProcess: 'capitalizeFirstChar',
            })}
          </Button>
          <Button
            onClick={confirmDeleteFolder}
            variant="contained"
            sx={{
              bgcolor: theme.palette.error.main,
              borderRadius: '10px',
              color: theme.palette.error.contrastText,
              fontWeight: 600,
              minWidth: 116,
              textTransform: 'none',
              '&:hover': {
                bgcolor: theme.palette.error.dark,
              },
            }}
          >
            {t('core:bookmarks.delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

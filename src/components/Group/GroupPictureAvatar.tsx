import { Avatar, type AvatarProps } from '@mui/material';
import { useGroupAvatarPicture } from './groupAvatarPicture';

type GroupPictureAvatarProps = Omit<AvatarProps, 'src'> & {
  /** The group picture's address; none shows the Avatar's children. */
  url: string | null | undefined;
};

/**
 * MUI's Avatar for a group's picture, loaded as `groupAvatarPicture.ts`
 * says: tried again while Core still builds it, shared with every other view
 * of the same picture.
 */
export const GroupPictureAvatar = ({
  url,
  ...props
}: GroupPictureAvatarProps) => (
  <Avatar {...props} src={useGroupAvatarPicture(url)} />
);

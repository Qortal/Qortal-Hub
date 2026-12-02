import { Box, useTheme } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { hasInvisibleCharacters } from '../../utils/hasInvisibleCharacters';

/**
 * A group member shown by the name they use, with their primary name small
 * in brackets after it: "Chosen Name (Primary Name)".
 */
export const MemberNameWithPrimary = ({
  chosenName,
  primaryName,
}: {
  chosenName: string;
  primaryName: string;
}) => {
  const theme = useTheme();
  const { t } = useTranslation(['group']);
  const struckIfUnsafe = (name: string) =>
    hasInvisibleCharacters(name)
      ? {
          textDecorationColor: theme.palette.error.main,
          textDecorationLine: 'line-through',
          textDecorationThickness: '2px',
        }
      : {};

  return (
    <>
      <Box component="span" sx={struckIfUnsafe(chosenName)}>
        {chosenName}
      </Box>{' '}
      <Box
        component="span"
        sx={{
          color: 'text.secondary',
          fontSize: '0.82em',
          fontWeight: 500,
          ...struckIfUnsafe(primaryName),
        }}
      >
        {t('group:member_name.primary_in_brackets', { name: primaryName })}
      </Box>
    </>
  );
};

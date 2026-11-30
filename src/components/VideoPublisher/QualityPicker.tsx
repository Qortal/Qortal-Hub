import {
  Box,
  FormControlLabel,
  Slider,
  Switch,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
  useTheme,
} from '@mui/material';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import {
  VIDEO_CRF_DEFAULT,
  VIDEO_CRF_MAX,
  VIDEO_CRF_MIN,
  type VideoJobQuality,
} from '../../../electron/src/video-tool-types';
import { formatBytes, formatConvertTime } from './format';
import { SectionHeading } from './FormParts';
import type { WindowQuality, WindowQualityChoice } from './qualityOptions';

export const qualityLabel = (t: TFunction, id: VideoJobQuality): string =>
  id === 'keep'
    ? t('core:video_publisher.quality.keep')
    : t('core:video_publisher.quality.step', { lines: id });

/** The ticked videos' size and time in all, or 'working' until all are in. */
export type EstimateTotal = { bytes: number; seconds: number } | 'working';

/**
 * The slider's CRFs in words, from the finest: the lowest CRF of each one
 * (Good holds the default).
 */
const CRF_NAMES = [
  { from: VIDEO_CRF_MIN, name: 'best' },
  { from: 25, name: 'better' },
  { from: VIDEO_CRF_DEFAULT, name: 'good' },
  { from: 31, name: 'medium' },
  { from: 33, name: 'low' },
] as const;

export type CrfName = (typeof CRF_NAMES)[number]['name'];

/** The word for a CRF: best (22–24), better, good, medium, low (33–35). */
export const crfName = (crf: number): CrfName =>
  [...CRF_NAMES].reverse().find((band) => crf >= band.from)?.name ?? 'best';

/**
 * The slider's bubble ("Low (CRF 35)") over its thumb, leaning the way the
 * thumb has gone (centred in the middle, wholly to the left at 35, to the
 * right at 22), its arrow on the thumb: so it never reaches past the
 * slider's ends, where the window's pane would cut it off.
 */
export function crfBubbleSx(crf: number) {
  const share = Math.min(
    1,
    Math.max(0, (crf - VIDEO_CRF_MIN) / (VIDEO_CRF_MAX - VIDEO_CRF_MIN))
  );
  const shift = `translate(${-share * 100}%, -100%)`;
  return {
    '& .MuiSlider-valueLabel': {
      left: '50%',
      transform: `${shift} scale(0)`,
      transformOrigin: `${share * 100}% 100%`,
      '&::before': { left: `${share * 100}%` },
    },
    '& .MuiSlider-valueLabel.MuiSlider-valueLabelOpen': {
      transform: `${shift} scale(1)`,
    },
  };
}

/** "Good (CRF 28)". */
export const crfLabel = (t: TFunction, crf: number): string =>
  t('core:video_publisher.quality.crf_value', {
    crf,
    name: t(`core:video_publisher.quality.crf_names.${crfName(crf)}`),
  });

/**
 * The quality, the one place it's chosen. By default each video keeps its
 * own size up to 1080p, at the default CRF. Advanced shows the largest size
 * (greyed above every video's own: it would only make the file bigger),
 * Keep as is when a video could keep its file, and the CRF, with each
 * video's size and time estimated as they change. No choice makes a file
 * bigger than its original.
 */
export const QualitySettings = ({
  advanced,
  choices,
  converts,
  crf,
  disabled,
  onAdvanced,
  onCrf,
  onQuality,
  steppedDownCount,
  total,
  value,
}: {
  advanced: boolean;
  choices: readonly WindowQualityChoice[];
  /**
   * A ticked video is converted (not every one kept as it is): the CRF is
   * theirs, also while Keep as is is picked for those that can be kept.
   */
  converts: boolean;
  crf: number;
  disabled: boolean;
  onAdvanced: (advanced: boolean) => void;
  onCrf: (crf: number) => void;
  onQuality: (quality: WindowQuality) => void;
  /** Videos too long for it under the limit, which get a smaller size. */
  steppedDownCount: number;
  /** Advanced: what the ticked videos come to, at this size and CRF. */
  total: EstimateTotal | null;
  /** The size shown as picked (shownWindowQuality). */
  value: WindowQuality | null;
}) => {
  const theme = useTheme();
  const { i18n, t } = useTranslation(['core']);
  const locale = i18n.language;
  const steps = choices.filter((choice) => choice.id !== 'keep');
  const keep = choices.find((choice) => choice.id === 'keep');
  const greyed = steps.some((choice) => !choice.available);
  const largest = steps.find((choice) => choice.available);
  const change = (_event: unknown, next: WindowQuality | null) =>
    next && onQuality(next);
  const buttonSx = {
    fontWeight: 600,
    textTransform: 'none',
    '&.Mui-disabled': { opacity: 0.45 },
  } as const;
  const noteSx = { color: theme.palette.text.secondary, fontSize: '0.75rem' };
  const subheadingSx = {
    color: theme.palette.text.primary,
    fontSize: '0.8rem',
    fontWeight: 650,
  };
  const steppedDown = steppedDownCount
    ? t('core:video_publisher.quality.stepped_down_count', {
        count: steppedDownCount,
      })
    : '';
  return (
    <Box sx={{ display: 'grid', gap: 1 }}>
      <SectionHeading
        end={
          <FormControlLabel
            control={
              <Switch
                checked={advanced}
                disabled={disabled}
                onChange={(event) => onAdvanced(event.target.checked)}
                size="small"
              />
            }
            label={t('core:video_publisher.quality.advanced')}
            labelPlacement="start"
            slotProps={{ typography: { sx: { fontSize: '0.8rem' } } }}
            sx={{ mr: 0 }}
          />
        }
        id="video-publisher-quality"
      >
        {t('core:video_publisher.quality.section')}
      </SectionHeading>
      {!advanced ? (
        <Typography sx={noteSx}>
          {[
            t('core:video_publisher.quality.auto_hint'),
            steppedDown,
            t('core:video_publisher.quality.never_bigger'),
          ]
            .filter(Boolean)
            .join(' ')}
        </Typography>
      ) : (
        <>
          <Typography id="video-publisher-max-resolution" sx={subheadingSx}>
            {t('core:video_publisher.quality.heading')}
          </Typography>
          <ToggleButtonGroup
            aria-labelledby="video-publisher-max-resolution"
            disabled={disabled}
            exclusive
            fullWidth
            onChange={change}
            size="small"
            value={value}
          >
            {steps.map((choice) => (
              <ToggleButton
                disabled={disabled || !choice.available}
                key={choice.id}
                sx={buttonSx}
                value={choice.id}
              >
                {qualityLabel(t, choice.id)}
              </ToggleButton>
            ))}
          </ToggleButtonGroup>
          {keep ? (
            <ToggleButtonGroup
              aria-labelledby="video-publisher-max-resolution"
              disabled={disabled}
              exclusive
              fullWidth
              onChange={change}
              size="small"
              value={value}
            >
              <ToggleButton
                disabled={disabled || !keep.available}
                sx={{ ...buttonSx, display: 'grid', gap: 0.1 }}
                value="keep"
              >
                <span>{qualityLabel(t, 'keep')}</span>
                <Box
                  component="span"
                  sx={{ fontSize: '0.7rem', fontWeight: 400, opacity: 0.8 }}
                >
                  {t('core:video_publisher.quality.keep_desc')}
                </Box>
              </ToggleButton>
            </ToggleButtonGroup>
          ) : null}
          <Typography sx={noteSx}>
            {[
              greyed && largest
                ? t('core:video_publisher.quality.greyed', {
                    quality: qualityLabel(t, largest.id),
                  })
                : '',
              steppedDown || t('core:video_publisher.quality.hint'),
            ]
              .filter(Boolean)
              .join(' ')}
          </Typography>
          <Box
            sx={{
              alignItems: 'baseline',
              display: 'flex',
              gap: 1,
              justifyContent: 'space-between',
              mt: 1,
            }}
          >
            <Typography id="video-publisher-crf" sx={subheadingSx}>
              {t('core:video_publisher.quality.crf')}
            </Typography>
            <Typography
              sx={{
                color: converts
                  ? theme.palette.text.primary
                  : theme.palette.text.disabled,
                fontSize: '0.8rem',
              }}
            >
              {crfLabel(t, crf)}
            </Typography>
          </Box>
          {/* Room above for the bubble, off the heading's own line. */}
          <Box sx={{ pt: 2.5, px: 1.25 }}>
            <Slider
              aria-labelledby="video-publisher-crf"
              disabled={disabled || !converts}
              getAriaValueText={(crfValue) => crfLabel(t, crfValue)}
              marks
              max={VIDEO_CRF_MAX}
              min={VIDEO_CRF_MIN}
              onChange={(_event, next) =>
                typeof next === 'number' && onCrf(next)
              }
              size="small"
              step={1}
              sx={crfBubbleSx(crf)}
              value={crf}
              valueLabelDisplay="auto"
              valueLabelFormat={(crfValue) => crfLabel(t, crfValue)}
            />
            <Box
              sx={{
                ...noteSx,
                display: 'flex',
                gap: 1,
                justifyContent: 'space-between',
                mt: -0.5,
              }}
            >
              <span>{t('core:video_publisher.quality.crf_sharper')}</span>
              <span>{t('core:video_publisher.quality.crf_smaller')}</span>
            </Box>
          </Box>
          {total ? (
            <Typography
              aria-live="polite"
              sx={{ fontSize: '0.8rem', fontWeight: 600 }}
            >
              {total === 'working'
                ? t('core:video_publisher.estimate.total_working')
                : t('core:video_publisher.estimate.total', {
                    size: formatBytes(total.bytes, locale),
                    time: formatConvertTime(t, total.seconds),
                  })}
            </Typography>
          ) : null}
          <Typography sx={noteSx}>
            {[
              t('core:video_publisher.quality.crf_hint', {
                quality: crfLabel(t, VIDEO_CRF_DEFAULT),
              }),
              t('core:video_publisher.quality.never_bigger'),
            ].join(' ')}
          </Typography>
        </>
      )}
    </Box>
  );
};

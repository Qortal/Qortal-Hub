import {
  alpha,
  decomposeColor,
  hslToRgb,
  recomposeColor,
  type Theme,
} from '@mui/material/styles';
import { toneOf } from '../NodeManager/nodeManagerLook';
import type { TxFamily, TxStatus } from './txWindowData';

/**
 * The ongoing transactions window's colours, all from the theme: each
 * kind's icon circle in the hues the Explorer gives the same families
 * (payments green, groups the theme's blue, names pink, minting gold, QDN
 * and group keys cyan, trading orange, the rest grey), and each status in
 * the Node Manager's tones (blue on its way, green in a block, rose when
 * something is wrong).
 */

/** `color` turned to another hue, keeping its saturation and lightness. */
export function withHue(color: string, hue: number): string {
  const { values } = decomposeColor(color);
  const [r, g, b] = values.slice(0, 3).map((v) => Number(v) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  return hslToRgb(
    recomposeColor({
      type: 'hsl',
      values: [hue, Math.round(s * 100), Math.round(l * 100)],
    })
  );
}

export function familyAccent(theme: Theme, family: TxFamily): string {
  const p = theme.palette;
  switch (family) {
    case 'payments':
      return p.other.positive;
    case 'groups':
      return p.primary.main;
    case 'names':
      return withHue(p.info.main, 320);
    case 'minting':
      return p.other.minting;
    case 'keys':
    case 'qdn':
      return withHue(p.info.main, 188);
    case 'trading':
      return withHue(p.info.main, 22);
    default:
      return p.text.secondary;
  }
}

/** The icon's soft circle. */
export const familyCircleSx = (theme: Theme, family: TxFamily) => {
  const accent = familyAccent(theme, family);
  return {
    alignItems: 'center',
    backgroundColor: alpha(accent, theme.palette.mode === 'dark' ? 0.16 : 0.12),
    borderRadius: '50%',
    color: accent,
    display: 'flex',
    flexShrink: 0,
    height: 32,
    justifyContent: 'center',
    width: 32,
    '& > svg': { fontSize: 18 },
  } as const;
};

/** The colour of a status's words. */
export function statusColor(theme: Theme, status: TxStatus): string {
  switch (status.kind) {
    case 'confirmed':
      return toneOf(theme, 'active').accent;
    case 'failed':
    case 'unknown':
    case 'dropped':
      return toneOf(theme, 'inactive').accent;
    case 'checking':
      return theme.palette.text.secondary;
    default:
      return toneOf(theme, 'syncing').accent;
  }
}

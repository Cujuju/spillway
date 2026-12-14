import ArrowLeftRight from 'lucide-solid/icons/arrow-left-right';
import Ban from 'lucide-solid/icons/ban';
import Download from 'lucide-solid/icons/download';
import Power from 'lucide-solid/icons/power';
import RotateCcw from 'lucide-solid/icons/rotate-ccw';
import TriangleAlert from 'lucide-solid/icons/triangle-alert';
import type { NoticeIcon } from '@cujuju/electron-notices/renderer';
import type { SpillwayNoticeKind } from '@shared/notice';

/** Spillway's icon per notice kind; spillwayNotice() sets each notice's icon key to its kind. */
export const NOTICE_ICONS: Record<SpillwayNoticeKind, NoticeIcon> = {
  limitHit: Ban,
  limitReset: RotateCcw,
  accountSwitched: ArrowLeftRight,
  proxyStopped: Power,
  updateFound: Download,
  clientDrift: TriangleAlert,
  captureIssue: TriangleAlert,
  windowCrashed: TriangleAlert,
};

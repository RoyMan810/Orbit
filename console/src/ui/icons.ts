// Словарь иконок: одно значение, одна иконка на всех экранах. Экраны берут иконки только отсюда.
import {
  IconAlertOctagon, IconAlertTriangle, IconArchive, IconArrowBackUp, IconArrowDown, IconArrowUp, IconCheck, IconCircleCheck, IconCircleMinus, IconClockExclamation, IconCloudDownload, IconCopy, IconDownload,
  IconExternalLink, IconFileImport, IconFileText, IconHandStop, IconHelpCircle, IconHistory, IconHourglassLow, IconInfoCircle, IconLayoutDashboard, IconListCheck, IconLogout, IconMoon, IconPencil, IconPlayerPlay, IconPlayerSkipForward,
  IconPlus, IconPower, IconPuzzle, IconRefresh, IconRoute, IconServer2, IconSettings, IconShieldCheck, IconSitemap, IconSun, IconTrash, IconUpload, IconUrgent, IconWall, type TablerIcon,
} from '@tabler/icons-react';

export type Icon = TablerIcon;

/** Размер и толщина линий у всех иконок одни и те же. */
export const iconProps = { size: 18, stroke: 1.75, 'aria-hidden': true } as const;

export const icons = {
  // разделы
  overview: IconLayoutDashboard, incidents: IconUrgent, journal: IconHistory, servers: IconServer2, topology: IconSitemap, modules: IconPuzzle, cascades: IconRoute, firewall: IconWall, plan: IconListCheck,
  updates: IconCloudDownload, backups: IconArchive, settings: IconSettings,
  // статусы
  ok: IconCircleCheck, fail: IconAlertOctagon, warn: IconAlertTriangle, unknown: IconHelpCircle, stale: IconClockExclamation, skipped: IconPlayerSkipForward, disabled: IconCircleMinus, running: IconHourglassLow, info: IconInfoCircle,
  // действия
  draft: IconPencil, apply: IconPlayerPlay, check: IconShieldCheck, save: IconCheck, refresh: IconRefresh, add: IconPlus, remove: IconTrash, undo: IconArrowBackUp, restart: IconPower, danger: IconHandStop, copy: IconCopy,
  download: IconDownload, upload: IconUpload, fetch: IconFileImport, up: IconArrowUp, down: IconArrowDown, external: IconExternalLink, file: IconFileText, logout: IconLogout, light: IconSun, dark: IconMoon,
} satisfies Record<string, Icon>;

export type IconName = keyof typeof icons;

import type { SVGProps } from 'react';

/** One icon set for the whole app. Names describe the use, so a set can be swapped here only. */
export {
  ArrowCounterClockwise as RotateCcw,
  ArrowLeft,
  ArrowUp as Send,
  ArrowUpRight,
  ArrowsClockwise as RefreshCw,
  BookOpenText as BookOpen,
  Cards,
  CaretRight,
  ChartBar as BarChart3,
  ChatCircle as MessageSquare,
  Check,
  CloudArrowUp as CloudUpload,
  Cpu,
  DownloadSimple as Download,
  Eye,
  EyeSlash,
  FileArrowUp as FileUp,
  FileCode as FileCode2,
  FloppyDisk as Save,
  FolderOpen,
  FolderOpen as FolderSearch,
  GearSix as Settings,
  ImageSquare as ImagePlus,
  MagnifyingGlass as Search,
  MagnifyingGlassPlus as ZoomIn,
  PencilSimple as Edit,
  Play,
  PlugsConnected as PlugZap,
  Plus,
  PuzzlePiece as Puzzle,
  ShieldCheck,
  SpeakerHigh as Volume2,
  Stack as Layers,
  TextAa as Type,
  Trash as Trash2,
  Tray as Inbox,
  TreeStructure as Outline,
  WarningCircle as AlertCircle,
  X,
} from '@phosphor-icons/react';

export function SidebarIcon({ size = 16, ...rest }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden {...rest}>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="3.25" strokeWidth="1.1" />
      <path d="M6 5.4v5.2" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  );
}

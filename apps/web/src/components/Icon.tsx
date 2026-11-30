import type { LucideProps } from "lucide-react";
import { Search } from "lucide-react";
import Activity from "lucide-react/icons/activity";
import Archive from "lucide-react/icons/archive";
import ArrowDown from "lucide-react/icons/arrow-down";
import ArrowLeft from "lucide-react/icons/arrow-left";
import ArrowLeftRight from "lucide-react/icons/arrow-left-right";
import ArrowUp from "lucide-react/icons/arrow-up";
import ArrowUpRight from "lucide-react/icons/arrow-up-right";
import ChartNoAxesColumn from "lucide-react/icons/chart-no-axes-column";
import Check from "lucide-react/icons/check";
import ChevronRight from "lucide-react/icons/chevron-right";
import Copy from "lucide-react/icons/copy";
import DatabaseBackup from "lucide-react/icons/database-backup";
import Folder from "lucide-react/icons/folder";
import FolderOpen from "lucide-react/icons/folder-open";
import FolderPlus from "lucide-react/icons/folder-plus";
import FolderTree from "lucide-react/icons/folder-tree";
import Globe from "lucide-react/icons/globe";
import House from "lucide-react/icons/house";
import Languages from "lucide-react/icons/languages";
import LayoutDashboard from "lucide-react/icons/layout-dashboard";
import Leaf from "lucide-react/icons/leaf";
import ListTodo from "lucide-react/icons/list-todo";
import LogOut from "lucide-react/icons/log-out";
import MessageCircle from "lucide-react/icons/message-circle";
import Monitor from "lucide-react/icons/monitor";
import Moon from "lucide-react/icons/moon";
import MoreHorizontal from "lucide-react/icons/more-horizontal";
import PanelsTopLeft from "lucide-react/icons/panels-top-left";
import Pencil from "lucide-react/icons/pencil";
import PlugZap from "lucide-react/icons/plug-zap";
import Plus from "lucide-react/icons/plus";
import RefreshCw from "lucide-react/icons/refresh-cw";
import RotateCcw from "lucide-react/icons/rotate-ccw";
import Settings from "lucide-react/icons/settings";
import ShieldCheck from "lucide-react/icons/shield-check";
import Sparkles from "lucide-react/icons/sparkles";
import Sun from "lucide-react/icons/sun";
import Trash2 from "lucide-react/icons/trash-2";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import X from "lucide-react/icons/x";

export type IconName =
  | "activity"
  | "archive"
  | "arrow-down"
  | "arrow-left"
  | "arrow-left-right"
  | "arrow-up"
  | "arrow-up-right"
  | "attention"
  | "check"
  | "chevron"
  | "close"
  | "conversation"
  | "copy"
  | "database-backup"
  | "disconnect"
  | "edit"
  | "folder"
  | "folder-open"
  | "folder-plus"
  | "folder-tree"
  | "globe"
  | "house"
  | "languages"
  | "leaf"
  | "monitor"
  | "moon"
  | "more"
  | "panels"
  | "plug"
  | "plus"
  | "queue"
  | "refresh"
  | "reset"
  | "search"
  | "settings"
  | "shield-check"
  | "spark"
  | "sun"
  | "trash"
  | "tree"
  | "usage"
  | "workbench";

const icons = {
  activity: Activity,
  archive: Archive,
  "arrow-down": ArrowDown,
  "arrow-left": ArrowLeft,
  "arrow-left-right": ArrowLeftRight,
  "arrow-up": ArrowUp,
  "arrow-up-right": ArrowUpRight,
  attention: TriangleAlert,
  check: Check,
  chevron: ChevronRight,
  close: X,
  conversation: MessageCircle,
  copy: Copy,
  "database-backup": DatabaseBackup,
  disconnect: LogOut,
  edit: Pencil,
  folder: Folder,
  "folder-open": FolderOpen,
  "folder-plus": FolderPlus,
  "folder-tree": FolderTree,
  globe: Globe,
  house: House,
  languages: Languages,
  leaf: Leaf,
  monitor: Monitor,
  moon: Moon,
  more: MoreHorizontal,
  panels: PanelsTopLeft,
  plug: PlugZap,
  plus: Plus,
  queue: ListTodo,
  refresh: RefreshCw,
  reset: RotateCcw,
  search: Search,
  settings: Settings,
  "shield-check": ShieldCheck,
  spark: Sparkles,
  sun: Sun,
  trash: Trash2,
  tree: FolderTree,
  usage: ChartNoAxesColumn,
  workbench: LayoutDashboard,
} as const;

export function Icon({
  name,
  size = 18,
  ...props
}: { readonly name: IconName; readonly size?: number } & Omit<
  LucideProps,
  "children"
>) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" size={size} strokeWidth={1.8} {...props} />;
}

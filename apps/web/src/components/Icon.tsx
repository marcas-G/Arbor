import {
  Activity,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowUp,
  ArrowUpRight,
  ChartNoAxesColumn,
  Check,
  ChevronRight,
  Copy,
  DatabaseBackup,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  House,
  Languages,
  LayoutDashboard,
  Leaf,
  ListTodo,
  LogOut,
  type LucideProps,
  MessageCircle,
  Monitor,
  Moon,
  MoreHorizontal,
  Network,
  PanelsTopLeft,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";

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
  tree: Network,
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

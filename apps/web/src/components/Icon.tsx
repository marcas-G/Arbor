import {
  Activity,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowUp,
  ArrowUpRight,
  ChartNoAxesColumn,
  Check,
  ChevronRight,
  Copy,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  House,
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
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  Sun,
  TriangleAlert,
  X,
} from "lucide-react";

export type IconName =
  | "activity"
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
  | "disconnect"
  | "folder"
  | "folder-open"
  | "folder-plus"
  | "globe"
  | "house"
  | "leaf"
  | "monitor"
  | "moon"
  | "more"
  | "queue"
  | "refresh"
  | "reset"
  | "search"
  | "settings"
  | "spark"
  | "sun"
  | "tree"
  | "usage"
  | "workbench";

const icons = {
  activity: Activity,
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
  disconnect: LogOut,
  folder: Folder,
  "folder-open": FolderOpen,
  "folder-plus": FolderPlus,
  globe: Globe,
  house: House,
  leaf: Leaf,
  monitor: Monitor,
  moon: Moon,
  more: MoreHorizontal,
  queue: ListTodo,
  refresh: RefreshCw,
  reset: RotateCcw,
  search: Search,
  settings: Settings,
  spark: Sparkles,
  sun: Sun,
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

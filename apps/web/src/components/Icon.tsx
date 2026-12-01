import {
  Activity,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  ChartNoAxesColumn,
  Check,
  ChevronRight,
  Copy,
  CornerDownLeft,
  Folder,
  FolderOpen,
  Globe,
  Home,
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
  Settings,
  Sparkles,
  Sun,
  TriangleAlert,
  X,
} from "lucide-react";

export type IconName =
  | "activity"
  | "arrow-down"
  | "arrow-up"
  | "attention"
  | "check"
  | "chevron"
  | "close"
  | "conversation"
  | "copy"
  | "disconnect"
  | "folder"
  | "folder-open"
  | "globe"
  | "home"
  | "leaf"
  | "monitor"
  | "moon"
  | "more"
  | "queue"
  | "refresh"
  | "reset"
  | "send"
  | "settings"
  | "spark"
  | "sun"
  | "swap"
  | "tree"
  | "usage"
  | "workbench";

const icons = {
  activity: Activity,
  "arrow-down": ArrowDown,
  "arrow-up": ArrowUp,
  attention: TriangleAlert,
  check: Check,
  chevron: ChevronRight,
  close: X,
  conversation: MessageCircle,
  copy: Copy,
  disconnect: LogOut,
  folder: Folder,
  "folder-open": FolderOpen,
  globe: Globe,
  home: Home,
  leaf: Leaf,
  monitor: Monitor,
  moon: Moon,
  more: MoreHorizontal,
  queue: ListTodo,
  refresh: RefreshCw,
  reset: RotateCcw,
  send: CornerDownLeft,
  settings: Settings,
  spark: Sparkles,
  sun: Sun,
  swap: ArrowLeftRight,
  tree: Network,
  usage: ChartNoAxesColumn,
  workbench: LayoutDashboard,
} as const;

export function Icon({
  name,
  size = 16,
  ...props
}: { readonly name: IconName; readonly size?: number } & Omit<
  LucideProps,
  "children"
>) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" size={size} strokeWidth={1.65} {...props} />;
}

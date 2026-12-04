import {
  Activity,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  ChartNoAxesColumn,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleX,
  Code2,
  Copy,
  CornerDownLeft,
  Download,
  Eye,
  FileDiff,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  Home,
  Image,
  Inbox,
  Layers,
  LayoutDashboard,
  Leaf,
  ListTodo,
  LoaderCircle,
  LogOut,
  type LucideProps,
  Maximize2,
  MessageCircle,
  Mic,
  Monitor,
  Moon,
  MoreHorizontal,
  Network,
  PanelLeft,
  PanelRight,
  Paperclip,
  Pencil,
  Plug,
  Plus,
  Quote,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  Sun,
  Terminal,
  TriangleAlert,
  WrapText,
  X,
} from "lucide-react";

export type IconName =
  | "activity"
  | "arrow-down"
  | "arrow-up"
  | "attention"
  | "check"
  | "chevron"
  | "chevron-down"
  | "chevron-up"
  | "close"
  | "code"
  | "command"
  | "conversation"
  | "copy"
  | "diff"
  | "disconnect"
  | "download"
  | "edit"
  | "eye"
  | "file"
  | "fit"
  | "folder"
  | "folder-open"
  | "globe"
  | "home"
  | "image"
  | "inbox"
  | "layers"
  | "leaf"
  | "loader"
  | "mic"
  | "monitor"
  | "moon"
  | "more"
  | "panel-left"
  | "panel-right"
  | "paperclip"
  | "plug"
  | "plus"
  | "queue"
  | "quote"
  | "refresh"
  | "reset"
  | "send"
  | "settings"
  | "shield"
  | "sliders"
  | "spark"
  | "square"
  | "sun"
  | "swap"
  | "terminal"
  | "tree"
  | "usage"
  | "workbench"
  | "wrap"
  | "x-circle";

const icons = {
  activity: Activity,
  "arrow-down": ArrowDown,
  "arrow-up": ArrowUp,
  attention: TriangleAlert,
  check: Check,
  chevron: ChevronRight,
  "chevron-down": ChevronDown,
  "chevron-up": ChevronUp,
  close: X,
  code: Code2,
  command: Search,
  conversation: MessageCircle,
  copy: Copy,
  diff: FileDiff,
  disconnect: LogOut,
  download: Download,
  edit: Pencil,
  eye: Eye,
  file: FileText,
  fit: Maximize2,
  folder: Folder,
  "folder-open": FolderOpen,
  globe: Globe,
  home: Home,
  image: Image,
  inbox: Inbox,
  layers: Layers,
  leaf: Leaf,
  loader: LoaderCircle,
  mic: Mic,
  monitor: Monitor,
  moon: Moon,
  more: MoreHorizontal,
  "panel-left": PanelLeft,
  "panel-right": PanelRight,
  paperclip: Paperclip,
  plug: Plug,
  plus: Plus,
  queue: ListTodo,
  quote: Quote,
  refresh: RefreshCw,
  reset: RotateCcw,
  send: CornerDownLeft,
  settings: Settings,
  shield: ShieldCheck,
  sliders: SlidersHorizontal,
  spark: Sparkles,
  square: Square,
  sun: Sun,
  swap: ArrowLeftRight,
  terminal: Terminal,
  tree: Network,
  usage: ChartNoAxesColumn,
  workbench: LayoutDashboard,
  wrap: WrapText,
  "x-circle": CircleX,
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
  return <Glyph aria-hidden="true" size={size} strokeWidth={1.45} {...props} />;
}

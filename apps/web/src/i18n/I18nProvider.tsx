import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { enMessages } from "./locales/en/index.js";
import { zhCNMessages } from "./locales/zh-CN/index.js";
import {
  LOCALE_STORAGE_KEY,
  type Locale,
  type MessageKey,
  type Messages,
  type TranslateFn,
  type TranslationParams,
} from "./types.js";

const DICTIONARIES: Readonly<Record<Locale, Messages>> = {
  "zh-CN": zhCNMessages,
  en: enMessages,
};

function isLocale(value: unknown): value is Locale {
  return value === "zh-CN" || value === "en";
}

export function detectBrowserLocale(): Locale {
  if (typeof navigator === "undefined") {
    return "zh-CN";
  }
  const lang = navigator.language?.toLowerCase() ?? "";
  return lang.startsWith("zh") ? "zh-CN" : "en";
}

function readStoredLocale(): Locale {
  try {
    if (typeof window !== "undefined" && window.localStorage !== undefined) {
      const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
      if (isLocale(stored)) {
        return stored;
      }
    }
  } catch {
    // Ignore storage read errors in restricted contexts.
  }
  return detectBrowserLocale();
}

export function formatMessage(
  messages: Messages,
  key: MessageKey,
  params?: TranslationParams,
): string {
  const segments = key.split(".");
  let cursor: unknown = messages;
  for (const segment of segments) {
    if (
      typeof cursor !== "object" ||
      cursor === null ||
      !Object.hasOwn(cursor, segment)
    ) {
      return key;
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (typeof cursor !== "string") {
    return key;
  }
  if (params === undefined) {
    return cursor;
  }
  return cursor.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
}

export interface I18nContextValue {
  readonly locale: Locale;
  readonly messages: Messages;
  readonly t: TranslateFn;
  readonly setLocale: (next: Locale) => void;
}

const DEFAULT_VALUE: I18nContextValue = {
  locale: "zh-CN",
  messages: zhCNMessages,
  t: (key, params) => formatMessage(zhCNMessages, key, params),
  setLocale: () => {},
};

const I18nContext = createContext<I18nContextValue>(DEFAULT_VALUE);

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => readStoredLocale());

  useLayoutEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      if (typeof window !== "undefined" && window.localStorage !== undefined) {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
      }
    } catch {
      // Ignore storage write errors in restricted contexts.
    }
    if (typeof document !== "undefined") {
      document.documentElement.lang = next;
    }
  }, []);

  const value = useMemo<I18nContextValue>(() => {
    const messages = DICTIONARIES[locale];
    return {
      locale,
      messages,
      t: (key, params) => formatMessage(messages, key, params),
      setLocale,
    };
  }, [locale, setLocale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

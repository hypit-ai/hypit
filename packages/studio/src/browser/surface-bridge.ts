import {
  HOST_ORIGINS_META_NAME,
  SURFACE_BRIDGE_PROTOCOL,
  SURFACE_HOST_GLOBAL,
  isAllowedOrigin,
  parseAllowedOrigins,
  parseShellToSurfaceMessage,
  parseSurfaceHandshakeMessage,
  type ShellNavigateMessage,
  type SurfaceAccountAction,
  type SurfaceHostTransport,
  type SurfacePromptMessage,
  type SurfaceReadyMessage,
  type SurfaceTheme,
  type SurfaceThemeTransition,
  type SurfaceToShellMessage,
} from "@hypit/application/bridge";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { getTabSurfaceId } from "./api.js";

export type SurfaceRouteReport = {
  readonly route: string;
  readonly title: string;
  readonly projectId?: string;
  readonly mode?: string;
};

export type SurfacePromptInput = Omit<SurfacePromptMessage, "protocol" | "type">;

export type SurfaceBridgeContextValue = {
  /** True once the external shell (Desktop preload or trusted Web iframe host) completed `shell.hello`. */
  readonly embedded: boolean;
  /** Transient theme pushed by the external shell (`shell.hello` / `shell.context`), never written to settings.json. */
  readonly shellTheme: SurfaceTheme | undefined;
  /** Transient locale pushed by the external shell (`shell.hello` / `shell.context`), never written to settings.json. */
  readonly shellLocale: string | undefined;
  /** Latest theme transition metadata from `shell.context`. */
  readonly shellThemeTransition: SurfaceThemeTransition | undefined;
  /** Forward a prompt/feedback payload to the external shell's Agent composer. Returns false when standalone. */
  readonly sendPrompt: (input: SurfacePromptInput) => boolean;
  /** Delegate a managed account action (`signIn`, `billing`, `topUp`) to the external shell. Returns false when standalone. */
  readonly requestAccountAction: (action: SurfaceAccountAction) => boolean;
  /** Notify the external shell of the current semantic route and title (`surface.route`). */
  readonly reportRoute: (input: SurfaceRouteReport) => void;
  /** Subscribe to incoming `shell.navigate` commands (replays any queued command received before mount). */
  readonly subscribeNavigate: (listener: (message: ShellNavigateMessage) => void) => () => void;
};

type DetectedTransport =
  | { readonly kind: "preload"; readonly host: SurfaceHostTransport }
  | { readonly kind: "parent"; readonly allowedOrigins: readonly string[] }
  | { readonly kind: "none" };

function detectSurfaceTransport(): DetectedTransport {
  if (typeof window === "undefined") return { kind: "none" };
  const candidate = (window as unknown as Record<string, unknown>)[SURFACE_HOST_GLOBAL];
  if (candidate !== null && typeof candidate === "object") {
    const host = candidate as Partial<SurfaceHostTransport>;
    if (typeof host.postMessage === "function" && typeof host.onMessage === "function") {
      return {
        kind: "preload",
        host: {
          postMessage: (message) => host.postMessage!.call(candidate, message),
          onMessage: (listener) => host.onMessage!.call(candidate, listener),
        },
      };
    }
  }
  try {
    if (window.parent && window.parent !== window && typeof document !== "undefined") {
      const meta = document.querySelector<HTMLMetaElement>(`meta[name="${HOST_ORIGINS_META_NAME}"]`)?.content;
      const allowedOrigins = parseAllowedOrigins(meta);
      if (allowedOrigins.length > 0) {
        return { kind: "parent", allowedOrigins };
      }
    }
  } catch {
    // Ignore cross-origin window.parent access errors.
  }
  return { kind: "none" };
}

const defaultBridgeValue: SurfaceBridgeContextValue = {
  embedded: false,
  shellTheme: undefined,
  shellLocale: undefined,
  shellThemeTransition: undefined,
  sendPrompt: () => false,
  requestAccountAction: () => false,
  reportRoute: () => undefined,
  subscribeNavigate: () => () => undefined,
};

const SurfaceBridgeContext = createContext<SurfaceBridgeContextValue>(defaultBridgeValue);

export function SurfaceBridgeProvider({ children }: { readonly children: ReactNode }) {
  const surfaceId = useMemo(() => getTabSurfaceId(), []);
  const transportRef = useRef<DetectedTransport | undefined>(undefined);
  if (transportRef.current === undefined) {
    transportRef.current = detectSurfaceTransport();
  }
  const verifiedParentOriginRef = useRef<string | undefined>(undefined);
  const embeddedRef = useRef(false);
  const lastRouteKeyRef = useRef<string | undefined>(undefined);
  const navigateListenersRef = useRef(new Set<(message: ShellNavigateMessage) => void>());
  const queuedNavigateRef = useRef<ShellNavigateMessage | undefined>(undefined);

  const [embedded, setEmbedded] = useState(false);
  const [shellTheme, setShellTheme] = useState<SurfaceTheme | undefined>(undefined);
  const [shellLocale, setShellLocale] = useState<string | undefined>(undefined);
  const [shellThemeTransition, setShellThemeTransition] = useState<SurfaceThemeTransition | undefined>(undefined);

  const postRaw = useCallback((message: SurfaceToShellMessage | SurfaceReadyMessage): boolean => {
    const transport = transportRef.current;
    if (transport === undefined || transport.kind === "none") return false;
    if (transport.kind === "preload") {
      try {
        transport.host.postMessage(message);
        return true;
      } catch {
        return false;
      }
    }
    const targetOrigin = verifiedParentOriginRef.current;
    if (targetOrigin !== undefined) {
      try {
        window.parent.postMessage(message, targetOrigin);
        return true;
      } catch {
        return false;
      }
    }
    if (message.type !== "surface.ready") return false;
    let sent = false;
    for (const origin of transport.allowedOrigins) {
      try {
        window.parent.postMessage(message, origin);
        sent = true;
      } catch {
        // Ignore disallowed target origins while probing the allowed origin list.
      }
    }
    return sent;
  }, []);

  useEffect(() => {
    const transport = transportRef.current;
    if (transport === undefined || transport.kind === "none") return;

    const handleIncoming = (raw: unknown, origin?: string) => {
      const handshake = parseSurfaceHandshakeMessage(raw);
      if (handshake?.type === "shell.hello") {
        if (origin !== undefined) verifiedParentOriginRef.current = origin;
        embeddedRef.current = true;
        setEmbedded(true);
        setShellTheme(handshake.theme);
        setShellLocale(handshake.locale);
        setShellThemeTransition(undefined);
        return;
      }
      const command = parseShellToSurfaceMessage(raw);
      if (command === undefined) return;
      if (origin !== undefined) verifiedParentOriginRef.current = origin;
      if (command.type === "shell.context") {
        embeddedRef.current = true;
        setEmbedded(true);
        setShellTheme(command.theme);
        setShellLocale(command.locale);
        setShellThemeTransition(command.transition);
        return;
      }
      if (command.type === "shell.navigate") {
        if (navigateListenersRef.current.size === 0) {
          queuedNavigateRef.current = command;
          return;
        }
        for (const listener of navigateListenersRef.current) {
          listener(command);
        }
      }
    };

    let unsubscribe: () => void;
    if (transport.kind === "preload") {
      unsubscribe = transport.host.onMessage((raw) => handleIncoming(raw));
    } else {
      const onWindowMessage = (event: MessageEvent) => {
        if (event.source !== window.parent) return;
        if (!isAllowedOrigin(event.origin, transport.allowedOrigins)) return;
        handleIncoming(event.data, event.origin);
      };
      window.addEventListener("message", onWindowMessage);
      unsubscribe = () => window.removeEventListener("message", onWindowMessage);
    }

    const sendReady = () => {
      const ready: SurfaceReadyMessage = {
        protocol: SURFACE_BRIDGE_PROTOCOL,
        type: "surface.ready",
        surfaceId,
        route: typeof location !== "undefined" ? location.pathname : "/new-tab",
      };
      postRaw(ready);
    };

    // Idempotent handshake: send immediately and retry briefly until `shell.hello` arrives.
    sendReady();
    const retryTimers = [150, 600].map((delayMs) =>
      window.setTimeout(() => {
        if (!embeddedRef.current) sendReady();
      }, delayMs),
    );

    return () => {
      for (const timer of retryTimers) window.clearTimeout(timer);
      unsubscribe();
    };
  }, [postRaw, surfaceId]);

  const sendPrompt = useCallback((input: SurfacePromptInput): boolean => {
    if (!embeddedRef.current || input.text.length === 0) return false;
    return postRaw({
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "surface.prompt",
      ...input,
    });
  }, [postRaw]);

  const requestAccountAction = useCallback((action: SurfaceAccountAction): boolean => {
    if (!embeddedRef.current) return false;
    return postRaw({
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "surface.account",
      action,
    });
  }, [postRaw]);

  const reportRoute = useCallback((input: SurfaceRouteReport): void => {
    if (!embeddedRef.current) return;
    const key = JSON.stringify([input.route, input.title, input.projectId ?? "", input.mode ?? ""]);
    if (key === lastRouteKeyRef.current) return;
    lastRouteKeyRef.current = key;
    postRaw({
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "surface.route",
      surfaceId,
      route: input.route,
      title: input.title,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(input.mode === undefined ? {} : { mode: input.mode }),
    });
  }, [postRaw, surfaceId]);

  const subscribeNavigate = useCallback((listener: (message: ShellNavigateMessage) => void): (() => void) => {
    navigateListenersRef.current.add(listener);
    if (queuedNavigateRef.current !== undefined) {
      const pending = queuedNavigateRef.current;
      queuedNavigateRef.current = undefined;
      listener(pending);
    }
    return () => {
      navigateListenersRef.current.delete(listener);
    };
  }, []);

  const value = useMemo<SurfaceBridgeContextValue>(() => ({
    embedded,
    shellTheme,
    shellLocale,
    shellThemeTransition,
    sendPrompt,
    requestAccountAction,
    reportRoute,
    subscribeNavigate,
  }), [
    embedded,
    shellTheme,
    shellLocale,
    shellThemeTransition,
    sendPrompt,
    requestAccountAction,
    reportRoute,
    subscribeNavigate,
  ]);

  return createElement(SurfaceBridgeContext.Provider, { value }, children);
}

export function useSurfaceBridge(): SurfaceBridgeContextValue {
  return useContext(SurfaceBridgeContext);
}

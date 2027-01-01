import { Turnstile, type TurnstileInstance } from "@marsidev/react-turnstile";
import * as React from "react";

const VERIFY_TIMEOUT_MS = 20_000;

const BLOCKED =
  "The browser check could not load. Allow challenges.cloudflare.com in your ad or script blocker, then reload.";
const FAILED = "Cloudflare could not verify this browser. Try again, or reload the page.";
const TIMED_OUT = "The browser check took too long. Try again, or reload the page.";

export class VerificationCancelled extends Error {}

export type TurnstileGateHandle = {
  verify: () => Promise<string>;
  cancel: () => void;
};

type PendingCheck = {
  resolve: (token: string) => void;
  reject: (error: Error) => void;
  timer: number;
};

export function TurnstileGate({
  siteKey,
  ref,
}: {
  siteKey: string;
  ref: React.Ref<TurnstileGateHandle>;
}) {
  const widget = React.useRef<TurnstileInstance>(undefined);
  const pending = React.useRef<PendingCheck | null>(null);
  const loaded = React.useRef(false);
  const blocked = React.useRef(false);
  const used = React.useRef(false);

  const take = React.useCallback(() => {
    const check = pending.current;
    pending.current = null;
    if (check) window.clearTimeout(check.timer);
    return check;
  }, []);

  const fail = React.useCallback((message: string) => take()?.reject(new Error(message)), [take]);

  const execute = React.useCallback(() => {
    if (used.current) widget.current?.reset();
    used.current = true;
    widget.current?.execute();
  }, []);

  React.useImperativeHandle(
    ref,
    () => ({
      verify: () => {
        take()?.reject(new VerificationCancelled());
        if (blocked.current) return Promise.reject(new Error(BLOCKED));

        return new Promise<string>((resolve, reject) => {
          const timer = window.setTimeout(
            () => fail(loaded.current ? TIMED_OUT : BLOCKED),
            VERIFY_TIMEOUT_MS,
          );
          pending.current = { resolve, reject, timer };
          // execute() is a silent no-op before the widget loads; onWidgetLoad picks the check up.
          if (loaded.current) execute();
        });
      },
      cancel: () => take()?.reject(new VerificationCancelled()),
    }),
    [execute, fail, take],
  );

  const scriptOptions = React.useMemo(
    () => ({
      onError: () => {
        blocked.current = true;
        fail(BLOCKED);
      },
    }),
    [fail],
  );

  return (
    <Turnstile
      ref={widget}
      className="mx-auto mt-3"
      siteKey={siteKey}
      scriptOptions={scriptOptions}
      options={{
        size: "flexible",
        execution: "execute",
        appearance: "interaction-only",
        retry: "never",
        theme: "auto",
      }}
      onWidgetLoad={() => {
        loaded.current = true;
        if (pending.current) execute();
      }}
      onBeforeInteractive={() => window.clearTimeout(pending.current?.timer)}
      onSuccess={(token) => take()?.resolve(token)}
      onError={() => fail(FAILED)}
      onTimeout={() => fail(TIMED_OUT)}
      onUnsupported={() => fail(FAILED)}
    />
  );
}

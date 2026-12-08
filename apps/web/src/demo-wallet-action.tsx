"use client";

import { type ReactNode, useEffect, useState } from "react";
import { createPortal } from "react-dom";

export function DemoWalletAction({
  children,
  target,
}: {
  children: ReactNode;
  target:
    | "demo-transfer-actions"
    | "demo-swap-actions"
    | "demo-external-actions";
}) {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setContainer(document.getElementById(target));
  }, [target]);
  return container ? createPortal(children, container) : null;
}

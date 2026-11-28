"use client";

import dynamic from "next/dynamic";

export const AgentsEntry = dynamic(() => import("./agents-client").then((mod) => mod.AgentsClient), {
  ssr: false,
  loading: () => <div className="h-dvh bg-background" />,
});

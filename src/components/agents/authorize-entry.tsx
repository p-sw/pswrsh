"use client";

import dynamic from "next/dynamic";

export const AuthorizeEntry = dynamic(() => import("./authorize-client").then((mod) => mod.AuthorizeClient), {
  ssr: false,
  loading: () => <div className="h-dvh bg-background" />,
});

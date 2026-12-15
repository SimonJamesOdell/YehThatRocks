import type { Metadata } from "next";

import { TrendingLoader } from "@/components/trending-loader";
import { getShellRequestAuthState, getShellRequestVideoState } from "@/lib/shell-request-state";

export const metadata: Metadata = {
  title: "Trending This Week | YehThatRocks",
  description: "The rock and metal videos the community is favouriting right now.",
  alternates: { canonical: "/trending" },
};

export default async function TrendingPage() {
  const [{ hasAccessToken: isAuthenticated }, { hiddenVideoIds }] = await Promise.all([
    getShellRequestAuthState(),
    getShellRequestVideoState(),
  ]);

  return (
    <TrendingLoader
      isAuthenticated={isAuthenticated}
      hiddenVideoIds={Array.from(hiddenVideoIds)}
    />
  );
}

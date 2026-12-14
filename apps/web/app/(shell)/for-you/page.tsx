import type { Metadata } from "next";

import { ForYouLoader } from "@/components/for-you-loader";
import { getShellRequestAuthState, getShellRequestVideoState } from "@/lib/shell-request-state";

export const metadata: Metadata = {
  title: "For You | YehThatRocks",
  description: "Personalised rock and metal recommendations tuned to your taste.",
  alternates: { canonical: "/for-you" },
};

export default async function ForYouPage() {
  const [{ hasAccessToken: isAuthenticated }, { hiddenVideoIds }] = await Promise.all([
    getShellRequestAuthState(),
    getShellRequestVideoState(),
  ]);

  return (
    <ForYouLoader
      isAuthenticated={isAuthenticated}
      hiddenVideoIds={Array.from(hiddenVideoIds)}
    />
  );
}
